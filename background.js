/**
 * Background script for DV Invoice Downloader
 * Handles communication between content script and Chrome APIs
 */

console.log("[DV Invoice Downloader Background] Background script loaded");

// Listen for messages from content script
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  console.log("[DV Invoice Downloader Background] Received message:", message);
  
  if (message.action === 'downloadInvoice') {
    console.log("[DV Invoice Downloader Background] Processing download request for URL:", message.downloadUrl);
    
    handleInvoiceDownload(message.downloadUrl, message.patientId)
      .then(result => {
        console.log("[DV Invoice Downloader Background] Download result:", result);
        sendResponse(result);
      })
      .catch(error => {
        console.error("[DV Invoice Downloader Background] Download error:", error);
        sendResponse({ success: false, error: error.message });
      });
    
    return true; // Indicate that we will respond asynchronously
  }
  
  if (message.action === 'fetchInvoiceData') {
    console.log("[DV Invoice Downloader Background] Fetching invoice data for URL:", message.downloadUrl);
    console.log("[DV Invoice Downloader Background] Patient info:", { id: message.patientId, name: message.patientName });
    
    fetchInvoiceData(message.downloadUrl)
      .then(data => {
        console.log("[DV Invoice Downloader Background] Fetch result: Data received, size:", data.byteLength);
        try {
          sendResponse({ success: true, data });
          console.log("[DV Invoice Downloader Background] Successfully sent response with data");
        } catch (error) {
          console.error("[DV Invoice Downloader Background] Error sending fetch response:", error);
          sendResponse({ success: false, error: "Error sending response: " + error.message });
        }
      })
      .catch(error => {
        console.error("[DV Invoice Downloader Background] Fetch error:", error);
        try {
          sendResponse({ success: false, error: error.message });
          console.log("[DV Invoice Downloader Background] Successfully sent error response");
        } catch (sendError) {
          console.error("[DV Invoice Downloader Background] Error sending error response:", sendError);
        }
      });
    
    return true; // Indicate that we will respond asynchronously
  }
  
  // New handlers for base64 data downloads
  if (message.action === 'downloadBase64Zip') {
    console.log("[DV Invoice Downloader Background] Processing base64 ZIP download");
    
    try {
      const dataUrl = message.zipBase64;
      const filename = message.zipFilename;
      
      // Convert the base64 data URL to a blob URL
      downloadBase64File(dataUrl, filename)
        .then(result => {
          console.log("[DV Invoice Downloader Background] Base64 ZIP download result:", result);
          sendResponse(result);
        })
        .catch(error => {
          console.error("[DV Invoice Downloader Background] Base64 ZIP download error:", error);
          sendResponse({ success: false, error: error.message });
        });
    } catch (error) {
      console.error("[DV Invoice Downloader Background] Error processing base64 ZIP:", error);
      sendResponse({ success: false, error: error.message });
    }
    
    return true; // Indicate that we will respond asynchronously
  }
  
  if (message.action === 'downloadBase64Pdf') {
    console.log("[DV Invoice Downloader Background] Processing base64 PDF download");
    
    try {
      const dataUrl = message.pdfBase64;
      const filename = message.filename;

      // Download the PDF file (saveAs honored when explicitly requested)
      downloadBase64File(dataUrl, filename, message.saveAs)
        .then(result => {
          console.log("[DV Invoice Downloader Background] Base64 PDF download result:", result);
          sendResponse(result);
        })
        .catch(error => {
          console.error("[DV Invoice Downloader Background] Base64 PDF download error:", error);
          sendResponse({ success: false, error: error.message });
        });
    } catch (error) {
      console.error("[DV Invoice Downloader Background] Error processing base64 PDF:", error);
      sendResponse({ success: false, error: error.message });
    }
    
    return true; // Indicate that we will respond asynchronously
  }
  
  // Pass status updates from content script to popup
  if (message.action === 'updateStatus') {
    console.log("[DV Invoice Downloader Background] Forwarding status update:", message);
    // Forward message to popup if it's open
    chrome.runtime.sendMessage(message).catch((error) => {
      console.log("[DV Invoice Downloader Background] Error forwarding status (popup probably closed):", error);
      // Ignore errors - popup might not be open
    });
  }
});

/**
 * Download a file from a base64 data URL
 * @param {string} dataUrl - The base64 data URL
 * @param {string} filename - Name for the file
 * @returns {Promise<object>} - Promise that resolves with the download result
 */
async function downloadBase64File(dataUrl, filename, saveAs) {
  console.log(`[DV Invoice Downloader Background] Downloading base64 file as: ${filename}`);

  try {
    // Ask where to save for ZIP files, or when the caller explicitly requests it.
    const promptForLocation =
      saveAs !== undefined ? !!saveAs : filename.endsWith('.zip');

    // Start the download
    const downloadId = await chrome.downloads.download({
      url: dataUrl,
      filename: filename,
      saveAs: promptForLocation
    });
    
    console.log(`[DV Invoice Downloader Background] Download started with ID: ${downloadId}`);
    
    // Return success response
    return { success: true, downloadId };
  } catch (error) {
    console.error('[DV Invoice Downloader Background] Error downloading file:', error);
    return { success: false, error: error.message };
  }
}

/**
 * Handle downloading an invoice
 * @param {string} downloadUrl - URL to download the invoice from
 * @param {string} patientId - Patient ID for naming the file
 * @returns {Promise<object>} - Promise that resolves with the download result
 */
async function handleInvoiceDownload(downloadUrl, patientId) {
  console.log(`[DV Invoice Downloader Background] Starting download for patient ${patientId}`);
  
  try {
    // Start the download
    const downloadId = await chrome.downloads.download({
      url: downloadUrl,
      filename: `Invoice_${patientId}.pdf`,
      saveAs: false
    });
    
    console.log(`[DV Invoice Downloader Background] Download started with ID: ${downloadId}`);
    
    // Return success response
    return { success: true, downloadId };
  } catch (error) {
    console.error('[DV Invoice Downloader Background] Error downloading invoice:', error);
    return { success: false, error: error.message };
  }
}

/**
 * Fetch invoice data without downloading
 * @param {string} url - URL to fetch the invoice from
 * @returns {Promise<ArrayBuffer>} - Promise that resolves with the invoice data
 */
async function fetchInvoiceData(url) {
  console.log(`[DV Invoice Downloader Background] Fetching data from: ${url}`);
  
  try {
    console.log(`[DV Invoice Downloader Background] Starting fetch request`);
    const response = await fetch(url, {
      method: 'GET',
      credentials: 'include', // Include cookies for authenticated requests
    });
    
    console.log(`[DV Invoice Downloader Background] Fetch response status: ${response.status} ${response.statusText}`);
    
    if (!response.ok) {
      throw new Error(`Failed to fetch invoice: ${response.status} ${response.statusText}`);
    }
    
    // Get the data as ArrayBuffer (suitable for binary files like PDFs)
    console.log(`[DV Invoice Downloader Background] Reading response as ArrayBuffer`);
    const data = await response.arrayBuffer();
    console.log(`[DV Invoice Downloader Background] Successfully fetched ${data.byteLength} bytes`);
    
    if (data.byteLength === 0) {
      throw new Error('Received empty response from server');
    }
    
    return data;
  } catch (error) {
    console.error('[DV Invoice Downloader Background] Error fetching invoice data:', error);
    throw error;
  }
}

// Initialize extension state on install
chrome.runtime.onInstalled.addListener(() => {
  console.log("[DV Invoice Downloader Background] Extension installed/updated");
  
  // Reset download status
  chrome.storage.local.set({
    downloadStatus: 'idle',
    downloadCount: 0,
    totalCount: 0
  }, () => {
    console.log("[DV Invoice Downloader Background] Storage initialized");
  });
}); 