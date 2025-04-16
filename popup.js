/**
 * Popup script for the DV Invoice Downloader extension
 */

document.addEventListener('DOMContentLoaded', () => {
  const startButton = document.getElementById('startDownload');
  const stopButton = document.getElementById('stopDownload');
  const statusElement = document.getElementById('status');
  const progressElement = document.getElementById('progress');
  const progressBarElement = document.getElementById('progressBar');
  const summaryElement = document.getElementById('summary');
  
  console.log('[DV Invoice Downloader Popup] Popup initialized');

  // Check if we're on the correct page
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const currentUrl = tabs[0].url;
    console.log(`[DV Invoice Downloader Popup] Current URL: ${currentUrl}`);
    
    if (!currentUrl.includes('app.docvilla.com')) {
      statusElement.textContent = 'Please navigate to app.docvilla.com first';
      startButton.disabled = true;
      console.log('[DV Invoice Downloader Popup] Not on DocVilla site, disabling button');
    } else {
      console.log('[DV Invoice Downloader Popup] On DocVilla site, checking table presence');
      
      // Inject a script to check if the patient table is present
      chrome.scripting.executeScript({
        target: { tabId: tabs[0].id },
        func: () => {
          const tableExists = !!document.querySelector('table');
          const paginationExists = !!document.querySelector('.dataTables_paginate');
          return { 
            tableExists, 
            paginationExists,
            tableInfo: tableExists ? {
              headerCount: document.querySelectorAll('table thead th').length,
              rowCount: document.querySelectorAll('table tbody tr').length
            } : null
          };
        }
      }).then(results => {
        const result = results[0].result;
        console.log('[DV Invoice Downloader Popup] Table check results:', result);
        
        if (!result.tableExists) {
          statusElement.textContent = 'No patient table found on this page';
          startButton.disabled = true;
        } else {
          statusElement.textContent = `Ready to download invoices with balance due. (${result.tableInfo.rowCount} rows found)`;
        }
      }).catch(err => {
        console.error('[DV Invoice Downloader Popup] Error checking table:', err);
      });
    }
  });

  // Get current download status
  chrome.storage.local.get(['downloadStatus', 'downloadCount', 'totalCount', 'lastError'], (result) => {
    console.log('[DV Invoice Downloader Popup] Retrieved storage data:', result);
    
    if (result.downloadStatus === 'in_progress') {
      startButton.disabled = true;
      stopButton.style.display = 'block';
      statusElement.textContent = `Downloading invoices: ${result.downloadCount || 0} of ${result.totalCount || 'unknown'}`;
      showProgress(result.downloadCount, result.totalCount);
    } else if (result.downloadStatus === 'completed') {
      showSummary(result.downloadCount || 0);
    } else if (result.downloadStatus === 'error' && result.lastError) {
      statusElement.textContent = `Error: ${result.lastError}`;
      statusElement.style.color = '#d32f2f';
      startButton.disabled = false;
    }
  });

  // Start download button click handler
  startButton.addEventListener('click', async () => {
    console.log('[DV Invoice Downloader Popup] Start button clicked');
    startButton.disabled = true;
    stopButton.style.display = 'block';
    statusElement.textContent = 'Starting download process...';
    statusElement.style.color = '#555';
    
    // Reset storage
    await chrome.storage.local.set({
      downloadStatus: 'in_progress',
      downloadCount: 0,
      totalCount: 0,
      lastError: null
    });
    
    console.log('[DV Invoice Downloader Popup] Storage reset, sending message to content script');
    
    // Send message to content script
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      try {
        chrome.tabs.sendMessage(tabs[0].id, { 
          action: 'startDownload',
          downloadAsZip: true // Always use ZIP mode
        }, response => {
          console.log('[DV Invoice Downloader Popup] Message sent to content script, response:', response);
          if (chrome.runtime.lastError) {
            console.error('[DV Invoice Downloader Popup] Error sending message:', chrome.runtime.lastError);
            handleError(`Failed to communicate with page: ${chrome.runtime.lastError.message}`);
          }
        });
      } catch (error) {
        console.error('[DV Invoice Downloader Popup] Error sending message:', error);
        handleError(`Failed to start download: ${error.message}`);
      }
    });
  });

  // Stop download button click handler
  stopButton.addEventListener('click', () => {
    console.log('[DV Invoice Downloader Popup] Stop button clicked');
    stopButton.disabled = true;
    statusElement.textContent = 'Stopping download process...';
    
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      try {
        chrome.tabs.sendMessage(tabs[0].id, { 
          action: 'stopDownload'
        }, response => {
          console.log('[DV Invoice Downloader Popup] Stop message sent to content script, response:', response);
          if (chrome.runtime.lastError) {
            console.error('[DV Invoice Downloader Popup] Error sending stop message:', chrome.runtime.lastError);
          }
          
          // Reset the UI regardless of response
          setTimeout(() => {
            stopButton.style.display = 'none';
            stopButton.disabled = false;
            startButton.disabled = false;
            statusElement.textContent = 'Download stopped by user.';
            
            // Reset storage
            chrome.storage.local.set({
              downloadStatus: 'idle',
              lastError: 'Download stopped by user'
            });
          }, 500);
        });
      } catch (error) {
        console.error('[DV Invoice Downloader Popup] Error sending stop message:', error);
      }
    });
  });

  // Listen for status updates
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    console.log('[DV Invoice Downloader Popup] Received message:', message);
    
    if (message.action === 'updateStatus') {
      statusElement.textContent = message.status;
      
      if (message.downloadCount !== undefined && message.totalCount !== undefined) {
        showProgress(message.downloadCount, message.totalCount);
      }
      
      if (message.completed) {
        showSummary(message.downloadCount || 0);
        startButton.disabled = false;
        stopButton.style.display = 'none';
      }
      
      if (message.error) {
        handleError(message.error);
        stopButton.style.display = 'none';
      }
      
      // Send a response to acknowledge receipt
      sendResponse({ received: true });
    }
    
    return true; // Keep the channel open for async response
  });

  function showProgress(count, total) {
    progressElement.style.display = 'block';
    
    if (total > 0) {
      const percentage = Math.min(Math.round((count / total) * 100), 100);
      progressBarElement.style.width = `${percentage}%`;
      console.log(`[DV Invoice Downloader Popup] Progress: ${count}/${total} (${percentage}%)`);
    } else {
      progressBarElement.style.width = '0%';
    }
  }

  function showSummary(count) {
    summaryElement.style.display = 'block';
    summaryElement.textContent = `Successfully downloaded ${count} invoice(s) as a ZIP file.`;
    
    chrome.storage.local.set({
      downloadStatus: 'completed'
    });
    
    console.log(`[DV Invoice Downloader Popup] Download completed: ${count} invoices as ZIP`);
  }
  
  function handleError(errorMessage) {
    statusElement.textContent = `Error: ${errorMessage}`;
    statusElement.style.color = '#d32f2f';
    startButton.disabled = false;
    stopButton.style.display = 'none';
    
    chrome.storage.local.set({
      downloadStatus: 'error',
      lastError: errorMessage
    });
    
    console.error(`[DV Invoice Downloader Popup] Error: ${errorMessage}`);
  }
}); 