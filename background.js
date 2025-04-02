/**
 * Background script for DV Invoice Downloader
 * Handles communication between content script and Chrome APIs
 */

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