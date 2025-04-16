/**
 * Content script for DV Invoice Downloader
 * Handles the extraction of invoice IDs and initiates downloads
 */

// Global variables to track progress
let isProcessing = false;
let stopRequested = false; // Add flag to track if stop is requested
let downloadQueue = [];
let downloadedCount = 0;
let currentPage = 1;
let maxPage = 1;
let hasSortedTable = false;
let useZipMode = true; // Default to ZIP mode
let invoiceDataCollection = []; // For storing PDF data when using ZIP mode

// Listen for messages from popup
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  console.log("[DV Invoice Downloader] Received message:", message);
  
  if (message.action === 'startDownload' && !isProcessing) {
    console.log("[DV Invoice Downloader] Starting download process from message");
    // Set ZIP mode from message
    useZipMode = message.downloadAsZip !== false; // Default to true if not specified
    console.log(`[DV Invoice Downloader] ZIP mode: ${useZipMode}`);
    
    // Clear any previous collection
    invoiceDataCollection = [];
    stopRequested = false; // Reset stop flag
    
    startDownloadProcess();
    sendResponse({ status: 'started' });
  } 
  else if (message.action === 'stopDownload') {
    console.log("[DV Invoice Downloader] Stopping download process from message");
    stopRequested = true;
    isProcessing = false;
    
    // If we have any collected data, finalize the zip with what we have
    if (useZipMode && invoiceDataCollection.length > 0) {
      finalizeZipDownload()
        .then(() => {
          updateStatus('Download stopped by user. Partial ZIP file created with available invoices.', true);
        })
        .catch(error => {
          console.error('[DV Invoice Downloader] Error creating ZIP after stop:', error);
          updateStatus(`Download stopped, but error creating ZIP: ${error.message}`, true);
        });
    } else {
      updateStatus('Download stopped by user.', true);
    }
    
    sendResponse({ status: 'stopped' });
  }
  return true;
});

/**
 * Main function to start the download process
 */
async function startDownloadProcess() {
  console.log("[DV Invoice Downloader] Inside startDownloadProcess");
  isProcessing = true;
  downloadQueue = [];
  downloadedCount = 0;
  currentPage = 1;
  hasSortedTable = false;
  
  updateStatus('Starting download process...');
  
  try {
    // First, sort the table by Balance Due (descending)
    if (!hasSortedTable) {
      console.log("[DV Invoice Downloader] Attempting to sort table");
      await sortTableByBalanceDue();
      hasSortedTable = true;
    }
    
    // Get max page number
    maxPage = getMaxPageNumber();
    console.log(`[DV Invoice Downloader] Found ${maxPage} pages to process`);
    updateStatus(`Found ${maxPage} pages to process`);
    
    // Process current page
    console.log("[DV Invoice Downloader] Processing first page");
    await processCurrentPage();
    
  } catch (error) {
    console.error('Error in download process:', error);
    updateStatus(`Error: ${error.message}`, true);
    isProcessing = false;
  }
}

/**
 * Process the current page of the table
 */
async function processCurrentPage() {
  console.log(`[DV Invoice Downloader] Processing page ${currentPage}`);
  
  // Check if stop was requested
  if (stopRequested) {
    console.log('[DV Invoice Downloader] Stop requested, ending process');
    isProcessing = false;
    return;
  }
  
  // Extract rows with balance > $0.00
  console.log('[DV Invoice Downloader] Extracting rows with balance > $0.00');
  const rowsToProcess = extractRowsWithBalance();
  console.log(`[DV Invoice Downloader] Found ${rowsToProcess.length} rows to process on page ${currentPage}`);
  
  // If no rows with balance > $0.00 were found, stop the process
  if (rowsToProcess.length === 0) {
    console.log('[DV Invoice Downloader] No rows with balance > $0.00 found on current page, stopping process');
    
    // Finalize if we've collected any invoices so far
    if (useZipMode && invoiceDataCollection.length > 0) {
      await finalizeZipDownload();
    }
    
    // If we haven't downloaded anything, show a specific message
    if (downloadedCount === 0) {
      updateStatus('No invoices with balance > $0.00 found. Process stopped.', true);
    } else {
      updateStatus(`Process completed. Downloaded ${downloadedCount} invoices. No more invoices with balance > $0.00 found.`, true);
    }
    
    isProcessing = false;
    return;
  }
  
  // Add to download queue
  const newQueueItems = rowsToProcess.filter(item => 
    !downloadQueue.some(existingItem => existingItem.id === item.id)
  );
  downloadQueue = [...downloadQueue, ...newQueueItems];
  
  // Update total count in storage
  const totalCount = downloadQueue.length;
  console.log(`[DV Invoice Downloader] Setting totalCount to ${totalCount}`);
  chrome.storage.local.set({ totalCount }, () => {
    console.log(`[DV Invoice Downloader] totalCount updated in storage: ${totalCount}`);
  });
  
  updateStatus(`Found ${rowsToProcess.length} invoices on page ${currentPage}. Total to process: ${totalCount}`);
  
  // Start downloading
  const startIndex = downloadedCount; // Start from where we left off
  const endIndex = Math.min(startIndex + rowsToProcess.length, downloadQueue.length);
  const itemsToProcess = downloadQueue.slice(startIndex, endIndex);
  
  console.log(`[DV Invoice Downloader] Starting downloads for ${itemsToProcess.length} invoices on page ${currentPage}`);
  await downloadInvoicesForPage(itemsToProcess);
  
  // Check if stop was requested during download
  if (stopRequested) {
    console.log('[DV Invoice Downloader] Stop requested during download, ending process');
    isProcessing = false;
    return;
  }
  
  // Move to next page if available
  if (currentPage < maxPage) {
    currentPage++;
    updateStatus(`Moving to page ${currentPage}... (${downloadedCount}/${totalCount} downloaded so far)`);
    await navigateToPage(currentPage);
    await processCurrentPage();
  } else {
    if (useZipMode && invoiceDataCollection.length > 0) {
      // In ZIP mode, finalize the ZIP file after all pages are processed
      await finalizeZipDownload();
    }
    
    updateStatus(`Completed processing all pages. Downloaded ${downloadedCount} invoices.`, true);
    isProcessing = false;
  }
}

/**
 * Download invoices for the current page
 * @param {Array} itemsToProcess - Array of items to process for this page
 */
async function downloadInvoicesForPage(itemsToProcess) {
  const totalItems = itemsToProcess.length;
  console.log(`[DV Invoice Downloader] Processing ${totalItems} invoices for current page`);
  
  for (let i = 0; i < totalItems; i++) {
    if (stopRequested) {
      console.log('[DV Invoice Downloader] Stop requested, halting downloads');
      break;
    }
    
    const patientInfo = itemsToProcess[i];
    const overallProgress = downloadedCount + 1;
    const totalInvoices = downloadQueue.length;
    
    console.log(`[DV Invoice Downloader] Processing invoice ${i + 1}/${totalItems} (overall: ${overallProgress}/${totalInvoices}) for patient ${patientInfo.id}`);
    updateStatus(`Downloading invoice ${overallProgress}/${totalInvoices}...`);
    
    try {
      if (useZipMode) {
        await collectInvoiceData(patientInfo);
      } else {
        await downloadInvoice(patientInfo.id);
      }
      
      downloadedCount++;
      console.log(`[DV Invoice Downloader] Successfully processed invoice ${i + 1}/${totalItems}`);
      
      // Update count in storage
      chrome.storage.local.set({ downloadCount: downloadedCount }, () => {
        console.log(`[DV Invoice Downloader] Updated download count to ${downloadedCount} in storage`);
      });
      
      // Small delay between downloads to prevent overwhelming the server
      await new Promise(resolve => setTimeout(resolve, 500));
    } catch (error) {
      console.error(`[DV Invoice Downloader] Error processing invoice ${i + 1}/${totalItems}:`, error);
      updateStatus(`Error downloading invoice ${overallProgress}/${totalInvoices}: ${error.message}`);
    }
  }
  
  console.log(`[DV Invoice Downloader] Completed downloading ${totalItems} invoices for current page`);
}

/**
 * Extract rows with balance > $0.00
 * @returns {Array} Array of objects with patient IDs and names to process
 */
function extractRowsWithBalance() {
  const result = [];
  const rows = document.querySelectorAll('table tbody tr');
  
  console.log(`[DV Invoice Downloader] Examining ${rows.length} rows for non-zero balances`);
  
  if (rows.length === 0) {
    console.log(`[DV Invoice Downloader] No rows found, cannot extract any patients`);
    return result;
  }
  
  // Print a snapshot of the table structure
  console.log(`[DV Invoice Downloader] Table structure sample:`);
  if (rows.length > 0) {
    const sampleRow = rows[0];
    const cells = sampleRow.querySelectorAll('td');
    console.log(`Row has ${cells.length} cells:`);
    cells.forEach((cell, i) => {
      console.log(`Cell ${i}: ${cell.textContent.trim()}`);
    });
  }
  
  for (const row of rows) {
    const patientId = row.id;
    
    // Try multiple selectors for the balance element
    let balanceElement = row.querySelector('.viewOutstandingBalanceLink');
    
    if (!balanceElement) {
      // Try alternative selectors
      balanceElement = row.querySelector('a[href*="OutstandingBalance"]') || 
                        row.querySelector('a[href*="Balance"]') ||
                        row.querySelector('td:nth-child(5) a') || // 5th column is often balance
                        row.querySelector('td:nth-child(5)');     // Try without the anchor
    }
    
    // Default state - don't process this row
    let shouldProcessRow = false;
    let balanceValue = 0;
    let balanceText = '';
    
    if (patientId && balanceElement) {
      balanceText = balanceElement.textContent.trim();
      console.log(`[DV Invoice Downloader] Row ${patientId} balance text: "${balanceText}"`);
      
      try {
        // Handle various currency/number formats
        // Remove currency symbol, commas, and whitespace
        const cleanedText = balanceText.replace(/[$€£¥]/g, '')
                                       .replace(/,/g, '')
                                       .replace(/\s/g, '');
        
        balanceValue = parseFloat(cleanedText);
        console.log(`[DV Invoice Downloader] Parsed balance: ${balanceValue}`);
        
        // Only process if balance is strictly greater than zero
        if (!isNaN(balanceValue) && balanceValue > 0) {
          shouldProcessRow = true;
          console.log(`[DV Invoice Downloader] Balance > 0, will process this row`);
        } else {
          console.log(`[DV Invoice Downloader] Balance <= 0 or NaN, skipping row`);
        }
      } catch (error) {
        console.error(`[DV Invoice Downloader] Error parsing balance for row ${patientId}:`, error);
        // Do not process rows with parsing errors - strict implementation
        shouldProcessRow = false;
      }
    } else {
      console.log(`[DV Invoice Downloader] No valid balance element found for row ${patientId || 'unknown'}, skipping`);
    }
    
    if (shouldProcessRow) {
      // Extract patient name from the row
      let patientName = "";
      
      // Try different ways to get the patient name
      // Try first column (usually name)
      const nameCell = row.querySelector('td:first-child');
      if (nameCell) {
        patientName = nameCell.textContent.trim();
        
        // If the cell has an anchor, use its text instead
        const anchor = nameCell.querySelector('a');
        if (anchor) {
          patientName = anchor.textContent.trim();
        }
      }
      
      // Use patientId as fallback if no name was found or it's empty
      if (!patientName) {
        patientName = patientId || `unknown_${Date.now()}_${result.length}`;
        console.log(`[DV Invoice Downloader] No name found, using ID: ${patientName}`);
      }
      
      // Sanitize the patient name for use in a filename
      patientName = patientName
        .replace(/[\\/:*?"<>|]/g, '_') // Replace illegal filename chars with underscore
        .replace(/\s+/g, '_');         // Replace whitespace with underscore
      
      console.log(`[DV Invoice Downloader] Adding row ${patientId || 'unknown'} with name ${patientName} to queue`);
      result.push({ 
        id: patientId, 
        name: patientName,
        balance: balanceValue,
        balanceText: balanceText
      });
    }
  }
  
  console.log(`[DV Invoice Downloader] Found ${result.length} rows with balance > $0.00`);
  return result;
}

/**
 * Sort table by Balance Due column (descending)
 */
async function sortTableByBalanceDue() {
  // Find the Balance Due header
  const allHeaders = document.querySelectorAll('table thead th');
  console.log(`[DV Invoice Downloader] Found ${allHeaders.length} table headers`);
  
  // Log all headers to help debug
  allHeaders.forEach((header, index) => {
    console.log(`[DV Invoice Downloader] Header ${index}: "${header.textContent.trim()}"`);
  });
  
  // Try different ways to find the Balance Due header
  let balanceDueHeader = null;
  
  // Method 1: Exact match
  balanceDueHeader = Array.from(allHeaders)
    .find(th => th.textContent.trim() === 'Balance Due');
  
  // Method 2: Contains match (case sensitive)
  if (!balanceDueHeader) {
    balanceDueHeader = Array.from(allHeaders)
      .find(th => th.textContent.includes('Balance Due'));
  }
  
  // Method 3: Contains match (case insensitive)
  if (!balanceDueHeader) {
    balanceDueHeader = Array.from(allHeaders)
      .find(th => th.textContent.toLowerCase().includes('balance due'));
  }
  
  // Method 4: Check for partial text
  if (!balanceDueHeader) {
    balanceDueHeader = Array.from(allHeaders)
      .find(th => th.textContent.includes('Balance') || th.textContent.includes('Due'));
  }
  
  if (!balanceDueHeader) {
    console.error('[DV Invoice Downloader] Balance Due column not found in table headers');
    
    // As a backup, try a click on the 5th column which is often the Balance Due column
    if (allHeaders.length >= 5) {
      console.log('[DV Invoice Downloader] Trying to click on 5th column as fallback');
      balanceDueHeader = allHeaders[4]; // 0-based index, so 4 is the 5th column
    } else {
      throw new Error('Balance Due column not found in table and no fallback available');
    }
  }
  
  console.log('[DV Invoice Downloader] Found Balance Due header:', balanceDueHeader.textContent);
  updateStatus('Sorting table by Balance Due (descending)...');
  
  try {
    // Click twice to sort in descending order
    balanceDueHeader.click();
    await new Promise(resolve => setTimeout(resolve, 1500));
    balanceDueHeader.click();
    
    // Wait for sorting to complete
    await new Promise(resolve => setTimeout(resolve, 2000));
    
    console.log('[DV Invoice Downloader] Table sorting completed');
    updateStatus('Table sorted by Balance Due (descending)');
  } catch (error) {
    console.error('[DV Invoice Downloader] Error during table sorting:', error);
    throw new Error(`Error sorting table: ${error.message}`);
  }
}

/**
 * Get the maximum page number from pagination
 * @returns {number} Maximum page number
 */
function getMaxPageNumber() {
  let maxPage = 1;
  
  const paginationElements = document.querySelectorAll('.paginate_button:not(.next):not(.previous)');
  
  paginationElements.forEach(element => {
    const pageNum = parseInt(element.textContent);
    if (!isNaN(pageNum) && pageNum > maxPage) {
      maxPage = pageNum;
    }
  });
  
  return maxPage;
}

/**
 * Navigate to a specific page in the pagination
 * @param {number} pageNumber - The page number to navigate to
 */
async function navigateToPage(pageNumber) {
  console.log(`[DV Invoice Downloader] Attempting to navigate to page ${pageNumber}`);
  
  // Find and click the page number button
  const pageButtons = document.querySelectorAll('.paginate_button:not(.next):not(.previous)');
  console.log(`[DV Invoice Downloader] Found ${pageButtons.length} pagination buttons`);
  
  // Log all page buttons for debugging
  pageButtons.forEach((button, index) => {
    console.log(`[DV Invoice Downloader] Page button ${index}: "${button.textContent.trim()}" (class: ${button.className})`);
  });
  
  // Try to find exact page number
  let buttonFound = false;
  for (const button of pageButtons) {
    if (button.textContent.trim() === pageNumber.toString()) {
      console.log(`[DV Invoice Downloader] Found exact page number button for page ${pageNumber}`);
      buttonFound = true;
      
      // Don't click if already on this page (button has 'current' class)
      if (button.classList.contains('current')) {
        console.log(`[DV Invoice Downloader] Already on page ${pageNumber}, no need to click`);
        return;
      }
      
      try {
        button.click();
        console.log(`[DV Invoice Downloader] Clicked on page ${pageNumber} button`);
        await new Promise(resolve => setTimeout(resolve, 2000)); // Wait longer for page to load
        return;
      } catch (error) {
        console.error(`[DV Invoice Downloader] Error clicking page button:`, error);
        throw new Error(`Error navigating to page ${pageNumber}: ${error.message}`);
      }
    }
  }
  
  // If exact page not found, try alternative methods
  if (!buttonFound) {
    console.log(`[DV Invoice Downloader] Page ${pageNumber} button not found directly, trying alternatives`);
    
    // Method 1: Click Next button if going forward
    if (pageNumber > currentPage) {
      const nextButton = document.querySelector('.paginate_button.next');
      if (nextButton) {
        console.log(`[DV Invoice Downloader] Using Next button to move from page ${currentPage} to ${currentPage + 1}`);
        try {
          nextButton.click();
          await new Promise(resolve => setTimeout(resolve, 2000));
          
          // If we're still not at the target page, recursively call this function
          if (currentPage + 1 < pageNumber) {
            currentPage++;
            return navigateToPage(pageNumber);
          }
          return;
        } catch (error) {
          console.error(`[DV Invoice Downloader] Error clicking Next button:`, error);
        }
      }
    }
    
    // Method 2: Click Previous button if going backward
    if (pageNumber < currentPage) {
      const prevButton = document.querySelector('.paginate_button.previous');
      if (prevButton && !prevButton.classList.contains('disabled')) {
        console.log(`[DV Invoice Downloader] Using Previous button to move from page ${currentPage} to ${currentPage - 1}`);
        try {
          prevButton.click();
          await new Promise(resolve => setTimeout(resolve, 2000));
          
          // If we're still not at the target page, recursively call this function
          if (currentPage - 1 > pageNumber) {
            currentPage--;
            return navigateToPage(pageNumber);
          }
          return;
        } catch (error) {
          console.error(`[DV Invoice Downloader] Error clicking Previous button:`, error);
        }
      }
    }
    
    // Method 3: Try to find a page button close to the target
    // If we want page 10 but can only see buttons 1,2,3...29
    // We might need to click on a higher page first to make the button visible
    if (pageNumber > currentPage) {
      // Find the highest visible page button
      let highestPage = 0;
      let highestButton = null;
      
      for (const button of pageButtons) {
        const buttonPage = parseInt(button.textContent.trim());
        if (!isNaN(buttonPage) && buttonPage > highestPage && buttonPage < pageNumber) {
          highestPage = buttonPage;
          highestButton = button;
        }
      }
      
      if (highestButton) {
        console.log(`[DV Invoice Downloader] Clicking highest visible page (${highestPage}) to get closer to target page ${pageNumber}`);
        try {
          highestButton.click();
          await new Promise(resolve => setTimeout(resolve, 2000));
          currentPage = highestPage;
          return navigateToPage(pageNumber);
        } catch (error) {
          console.error(`[DV Invoice Downloader] Error clicking highest page button:`, error);
        }
      }
    }
  }
  
  console.error(`[DV Invoice Downloader] Could not navigate to page ${pageNumber} using any method`);
  throw new Error(`Could not navigate to page ${pageNumber}`);
}

/**
 * Download a single invoice
 * @param {string} patientId - The patient ID
 */
async function downloadInvoice(patientId) {
  const downloadUrl = `https://app.docvilla.com/Dashboard/Doctors/Patient/printBalanceDueReceipt?patientID=${patientId}&notePrefix=&noteSuffix=`;
  
  console.log(`[DV Invoice Downloader] Downloading invoice for patient ${patientId}`);
  
  // Send message to background script to initiate the download
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(
      { 
        action: 'downloadInvoice', 
        downloadUrl, 
        patientId 
      },
      (response) => {
        console.log(`[DV Invoice Downloader] Download response:`, response);
        if (response && response.success) {
          resolve();
        } else {
          reject(new Error(response ? response.error : 'Unknown error'));
        }
      }
    );
  });
}

/**
 * Collect invoice data for ZIP without downloading
 * @param {Object} patientInfo - Object with patient id and name
 * @param {number} retryCount - Number of retry attempts (internal use)
 */
async function collectInvoiceData(patientInfo, retryCount = 0) {
  const MAX_RETRIES = 3;
  const downloadUrl = `https://app.docvilla.com/Dashboard/Doctors/Patient/printBalanceDueReceipt?patientID=${patientInfo.id}&notePrefix=&noteSuffix=`;
  
  console.log(`[DV Invoice Downloader] Collecting invoice data for patient ${patientInfo.id} (${patientInfo.name}), attempt ${retryCount + 1}`);
  console.log(`[DV Invoice Downloader] Download URL: ${downloadUrl}`);
  
  try {
    // Attempt to fetch the PDF data directly from the content script
    console.log(`[DV Invoice Downloader] Trying direct fetch from content script`);
    
    const response = await fetch(downloadUrl, {
      method: 'GET',
      credentials: 'include', // Include cookies for authenticated requests
    });
    
    console.log(`[DV Invoice Downloader] Fetch response status: ${response.status} ${response.statusText}`);
    
    if (!response.ok) {
      throw new Error(`Failed to fetch invoice: ${response.status} ${response.statusText}`);
    }
    
    // Get the data as ArrayBuffer (suitable for binary files like PDFs)
    const data = await response.arrayBuffer();
    console.log(`[DV Invoice Downloader] Successfully fetched ${data.byteLength} bytes`);
    
    if (data.byteLength === 0) {
      throw new Error('Received empty response from server');
    }
    
    // Add to collection
    console.log(`[DV Invoice Downloader] Adding invoice data to collection`);
    invoiceDataCollection.push({
      patientId: patientInfo.id,
      patientName: patientInfo.name,
      data: data,
      filename: `Invoice_${patientInfo.name}.pdf`
    });
    
    console.log(`[DV Invoice Downloader] Total invoices in collection: ${invoiceDataCollection.length}`);
    return;
  } catch (error) {
    console.error(`[DV Invoice Downloader] Direct fetch error:`, error);
    
    // If we still have retries left, try again
    if (retryCount < MAX_RETRIES) {
      console.log(`[DV Invoice Downloader] Retrying (${retryCount + 1}/${MAX_RETRIES})...`);
      await new Promise(resolve => setTimeout(resolve, 2000)); // Wait 2 seconds before retry
      return collectInvoiceData(patientInfo, retryCount + 1);
    }
    
    // If direct fetching fails, fall back to the background script approach
    console.log(`[DV Invoice Downloader] Direct fetch failed after ${MAX_RETRIES} attempts. Trying background script as fallback...`);
    
    // Fallback to original background script approach
    return new Promise((resolve, reject) => {
      console.log(`[DV Invoice Downloader] Sending fetchInvoiceData message to background script`);
      
      const messageTimeoutMs = 60000; // 60 seconds timeout (increased from 30)
      let hasResponded = false;
      let timeoutId = null;
      
      // Set up timeout for message response
      timeoutId = setTimeout(() => {
        if (!hasResponded) {
          console.error(`[DV Invoice Downloader] Message timeout after ${messageTimeoutMs}ms`);
          hasResponded = true;
          reject(new Error(`Failed to get response from background script after timeout of ${messageTimeoutMs}ms`));
        }
      }, messageTimeoutMs);
      
      chrome.runtime.sendMessage(
        { 
          action: 'fetchInvoiceData', 
          downloadUrl, 
          patientId: patientInfo.id,
          patientName: patientInfo.name
        },
        (response) => {
          hasResponded = true;
          clearTimeout(timeoutId);
          
          // Check for any runtime errors first
          if (chrome.runtime.lastError) {
            const errorMsg = chrome.runtime.lastError.message;
            console.error(`[DV Invoice Downloader] Runtime error in message response: ${errorMsg}`);
            reject(new Error(`Chrome runtime error: ${errorMsg}`));
            return;
          }
          
          console.log(`[DV Invoice Downloader] Fetch response received:`, response ? 'Data received' : 'No data');
          
          if (response && response.success) {
            // Add to collection
            console.log(`[DV Invoice Downloader] Adding invoice data to collection`);
            invoiceDataCollection.push({
              patientId: patientInfo.id,
              patientName: patientInfo.name,
              data: response.data,
              filename: `Invoice_${patientInfo.name}.pdf`
            });
            console.log(`[DV Invoice Downloader] Total invoices in collection: ${invoiceDataCollection.length}`);
            resolve();
          } else {
            const errorMsg = response ? response.error : 'Unknown error fetching invoice data';
            console.error(`[DV Invoice Downloader] Error in fetch response: ${errorMsg}`);
            reject(new Error(errorMsg));
          }
        }
      );
    });
  }
}

/**
 * Finalize the ZIP download after collecting all invoice data
 */
async function finalizeZipDownload() {
  if (invoiceDataCollection.length === 0) {
    console.log(`[DV Invoice Downloader] No invoices to include in ZIP file`);
    return;
  }
  
  console.log(`[DV Invoice Downloader] Creating ZIP file with ${invoiceDataCollection.length} invoices`);
  updateStatus(`Creating ZIP file with ${invoiceDataCollection.length} invoices...`);
  
  try {
    // Check if JSZip is available (it should be since we included it in the manifest)
    if (typeof JSZip === 'undefined') {
      console.log(`[DV Invoice Downloader] JSZip not found, falling back to individual downloads`);
      throw new Error('JSZip not available');
    }
    
    console.log(`[DV Invoice Downloader] JSZip is available, creating ZIP file directly`);
    
    // Create ZIP file directly in the content script
    const zip = new JSZip();
    
    // Add each invoice to the ZIP
    for (const invoice of invoiceDataCollection) {
      console.log(`[DV Invoice Downloader] Adding to ZIP: ${invoice.filename}`);
      zip.file(invoice.filename, invoice.data);
    }
    
    // Generate the ZIP blob
    console.log(`[DV Invoice Downloader] Generating ZIP content...`);
    const zipBlob = await zip.generateAsync({
      type: 'blob',
      compression: 'DEFLATE',
      compressionOptions: { level: 6 }
    });
    
    console.log(`[DV Invoice Downloader] ZIP generated, size: ${zipBlob.size} bytes`);
    
    // Now we need to get this to the background script to download
    // Let's use a different approach to bypass CSP issues - convert to base64
    const reader = new FileReader();
    const zipBase64 = await new Promise((resolve, reject) => {
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(zipBlob);
    });
    
    console.log(`[DV Invoice Downloader] ZIP converted to base64, sending to background for download`);
    
    // Send the base64 data to the background script for download
    await new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({
        action: 'downloadBase64Zip',
        zipBase64: zipBase64,
        zipFilename: `DocVilla_Invoices_${new Date().toISOString().slice(0, 10)}.zip`
      }, (response) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        
        if (response && response.success) {
          console.log(`[DV Invoice Downloader] Background script initiated download successfully`);
          resolve();
        } else {
          reject(new Error(response ? response.error : 'Unknown error'));
        }
      });
    });
    
    console.log(`[DV Invoice Downloader] ZIP file download process completed`);
    
  } catch (error) {
    console.error(`[DV Invoice Downloader] Error creating/downloading ZIP:`, error);
    
    // Fallback to individual downloads
    console.log(`[DV Invoice Downloader] Falling back to individual PDF downloads`);
    updateStatus(`Could not create ZIP file. Downloading individual PDFs...`);
    
    try {
      // Use the background script to download files one by one
      for (let i = 0; i < invoiceDataCollection.length; i++) {
        const invoice = invoiceDataCollection[i];
        
        updateStatus(`Downloading individual PDF ${i+1}/${invoiceDataCollection.length}...`);
        
        // Convert PDF data to base64
        const reader = new FileReader();
        const pdfBase64 = await new Promise((resolve, reject) => {
          reader.onload = () => resolve(reader.result);
          reader.onerror = reject;
          reader.readAsDataURL(new Blob([invoice.data], {type: 'application/pdf'}));
        });
        
        // Send to background script for download
        await new Promise((resolve, reject) => {
          chrome.runtime.sendMessage({
            action: 'downloadBase64Pdf',
            pdfBase64: pdfBase64,
            filename: invoice.filename
          }, (response) => {
            if (chrome.runtime.lastError) {
              reject(new Error(chrome.runtime.lastError.message));
              return;
            }
            
            if (response && response.success) {
              resolve();
            } else {
              reject(new Error(response ? response.error : 'Unknown error'));
            }
          });
        });
        
        // Delay between downloads
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
      
      console.log(`[DV Invoice Downloader] All individual PDFs downloaded successfully`);
      updateStatus(`All ${invoiceDataCollection.length} PDFs downloaded individually.`);
      
    } catch (fallbackError) {
      console.error(`[DV Invoice Downloader] Error downloading individual PDFs:`, fallbackError);
      updateStatus(`Error downloading PDFs: ${fallbackError.message}`, true);
      throw new Error(`Failed to download files: ${fallbackError.message}`);
    }
  }
}

/**
 * Update status message and send to popup
 * @param {string} status - Status message
 * @param {boolean} completed - Whether processing is completed
 */
function updateStatus(status, completed = false) {
  console.log(`[DV Invoice Downloader] ${status}`);
  
  const totalCount = downloadQueue.length;
  
  chrome.runtime.sendMessage({
    action: 'updateStatus',
    status,
    downloadCount: downloadedCount,
    totalCount: totalCount,
    completed
  }, response => {
    console.log('[DV Invoice Downloader] Status update sent to popup', response);
  });
} 