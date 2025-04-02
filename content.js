/**
 * Content script for DV Invoice Downloader
 * Handles the extraction of invoice IDs and initiates downloads
 */

// Global variables to track progress
let isProcessing = false;
let downloadQueue = [];
let downloadedCount = 0;
let currentPage = 1;
let maxPage = 1;
let hasSortedTable = false;

// Listen for messages from popup
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  console.log("[DV Invoice Downloader] Received message:", message);
  if (message.action === 'startDownload' && !isProcessing) {
    console.log("[DV Invoice Downloader] Starting download process from message");
    startDownloadProcess();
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
  
  // Check if we should stop (all remaining balances are $0.00)
  const shouldContinue = await checkIfPageHasNonZeroBalances();
  console.log(`[DV Invoice Downloader] Should continue: ${shouldContinue}`);
  
  if (!shouldContinue) {
    updateStatus(`Completed processing. All invoices with balance > $0.00 have been downloaded.`, true);
    isProcessing = false;
    return;
  }
  
  // Extract rows with balance > $0.00
  const rowsToProcess = extractRowsWithBalance();
  console.log(`[DV Invoice Downloader] Found ${rowsToProcess.length} rows to process on page ${currentPage}`);
  
  if (rowsToProcess.length === 0) {
    // Move to next page if available
    if (currentPage < maxPage) {
      updateStatus(`No invoices to download on page ${currentPage}. Moving to next page...`);
      currentPage++;
      await navigateToPage(currentPage);
      await processCurrentPage();
    } else {
      updateStatus(`Completed processing all pages. Downloaded ${downloadedCount} invoices.`, true);
      isProcessing = false;
    }
    return;
  }
  
  // Add to download queue
  downloadQueue = [...downloadQueue, ...rowsToProcess];
  
  // Update total count in storage
  console.log(`[DV Invoice Downloader] Setting totalCount to ${downloadQueue.length}`);
  chrome.storage.local.set({ totalCount: downloadQueue.length }, () => {
    console.log(`[DV Invoice Downloader] totalCount updated in storage`);
  });
  
  updateStatus(`Found ${rowsToProcess.length} invoices on page ${currentPage}. Total queue: ${downloadQueue.length}`);
  
  // Start downloading
  console.log(`[DV Invoice Downloader] Starting downloads for ${downloadQueue.length} invoices`);
  await downloadInvoices();
  
  // Move to next page if available
  if (currentPage < maxPage) {
    currentPage++;
    updateStatus(`Moving to page ${currentPage}...`);
    await navigateToPage(currentPage);
    await processCurrentPage();
  } else {
    updateStatus(`Completed processing all pages. Downloaded ${downloadedCount} invoices.`, true);
    isProcessing = false;
  }
}

/**
 * Check if the current page has any non-zero balances
 * @returns {boolean} True if there are non-zero balances, false otherwise
 */
async function checkIfPageHasNonZeroBalances() {
  const rows = document.querySelectorAll('table tbody tr');
  console.log(`[DV Invoice Downloader] Checking if page ${currentPage} has non-zero balances among ${rows.length} rows`);
  
  let hasNonZeroBalance = false;
  
  for (const row of rows) {
    // Try multiple selectors for the balance element
    let balanceElement = row.querySelector('.viewOutstandingBalanceLink');
    
    if (!balanceElement) {
      // Try alternative selectors
      balanceElement = row.querySelector('a[href*="OutstandingBalance"]') || 
                        row.querySelector('a[href*="Balance"]') ||
                        row.querySelector('td:nth-child(5) a') || // 5th column is often balance
                        row.querySelector('td:nth-child(5)');     // Try without the anchor
    }
    
    if (balanceElement) {
      const balanceText = balanceElement.textContent.trim();
      
      try {
        // Handle various currency/number formats
        // Remove currency symbol, commas, and whitespace
        const cleanedText = balanceText.replace(/[$€£¥]/g, '')
                                       .replace(/,/g, '')
                                       .replace(/\s/g, '');
        
        const balance = parseFloat(cleanedText);
        
        if (!isNaN(balance) && balance > 0) {
          console.log(`[DV Invoice Downloader] Found non-zero balance: ${balance}`);
          hasNonZeroBalance = true;
          break;
        }
      } catch (error) {
        console.error(`[DV Invoice Downloader] Error parsing balance:`, error);
      }
    }
  }
  
  // If we're on the first page and no non-zero balances, we're done
  if (currentPage === 1 && !hasNonZeroBalance) {
    console.log(`[DV Invoice Downloader] First page has no non-zero balances, stopping process`);
    return false;
  }
  
  // If we're on a later page, check if there are more pages to process
  const hasMorePages = currentPage < maxPage;
  
  console.log(`[DV Invoice Downloader] Page ${currentPage} has non-zero balances: ${hasNonZeroBalance}, has more pages: ${hasMorePages}`);
  return hasNonZeroBalance || hasMorePages;
}

/**
 * Extract rows with balance > $0.00
 * @returns {Array} Array of patient IDs to process
 */
function extractRowsWithBalance() {
  const result = [];
  const rows = document.querySelectorAll('table tbody tr');
  
  console.log(`[DV Invoice Downloader] Examining ${rows.length} rows for non-zero balances`);
  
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
    
    if (patientId && balanceElement) {
      const balanceText = balanceElement.textContent.trim();
      console.log(`[DV Invoice Downloader] Row ${patientId} balance text: "${balanceText}"`);
      
      try {
        // Handle various currency/number formats
        // Remove currency symbol, commas, and whitespace
        const cleanedText = balanceText.replace(/[$€£¥]/g, '')
                                       .replace(/,/g, '')
                                       .replace(/\s/g, '');
        
        const balance = parseFloat(cleanedText);
        
        console.log(`[DV Invoice Downloader] Parsed balance: ${balance}`);
        
        if (!isNaN(balance) && balance > 0) {
          console.log(`[DV Invoice Downloader] Adding row ${patientId} with balance ${balance} to queue`);
          result.push(patientId);
        }
      } catch (error) {
        console.error(`[DV Invoice Downloader] Error parsing balance for row ${patientId}:`, error);
      }
    } else if (!patientId) {
      console.log(`[DV Invoice Downloader] Row missing ID attribute`);
    } else if (!balanceElement) {
      console.log(`[DV Invoice Downloader] Row ${patientId} missing balance element`);
    }
  }
  
  console.log(`[DV Invoice Downloader] Found ${result.length} rows with non-zero balances`);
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
 * Download invoices for all patients in the queue
 */
async function downloadInvoices() {
  for (let i = 0; i < downloadQueue.length; i++) {
    const patientId = downloadQueue[i];
    
    try {
      await downloadInvoice(patientId);
      downloadedCount++;
      
      // Update storage with progress
      chrome.storage.local.set({ 
        downloadCount: downloadedCount 
      });
      
      updateStatus(`Downloaded invoice ${downloadedCount} of ${downloadQueue.length}`);
      
      // Small delay between downloads to avoid overwhelming the server
      await new Promise(resolve => setTimeout(resolve, 500));
      
    } catch (error) {
      console.error(`Error downloading invoice for patient ${patientId}:`, error);
      updateStatus(`Error downloading invoice for a patient. Continuing...`);
    }
  }
  
  // Clear queue after processing
  downloadQueue = [];
}

/**
 * Download an invoice for a specific patient
 * @param {string} patientId - The patient ID
 */
async function downloadInvoice(patientId) {
  const downloadUrl = `https://app.docvilla.com/Dashboard/Doctors/Patient/printBalanceDueReceipt?patientID=${patientId}&notePrefix=&noteSuffix=`;
  
  console.log(`[DV Invoice Downloader] Attempting to download invoice for patient ${patientId}`);
  
  // Send message to background script to handle the download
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
 * Update status message and send to popup
 * @param {string} status - Status message
 * @param {boolean} completed - Whether processing is completed
 */
function updateStatus(status, completed = false) {
  console.log(`[DV Invoice Downloader] ${status}`);
  
  chrome.runtime.sendMessage({
    action: 'updateStatus',
    status,
    downloadCount: downloadedCount,
    totalCount: downloadQueue.length,
    completed
  }, response => {
    console.log('[DV Invoice Downloader] Status update sent to popup', response);
  });
} 