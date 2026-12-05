/**
 * Popup script for the Docvilla Buddy extension.
 *
 * The popup is page-aware: it shows the Invoice tool and the Bulk SMS launcher
 * on the patients table page and the Encounter Summary tool on a patient's
 * Encounters view.
 */

document.addEventListener('DOMContentLoaded', () => {
  const els = {
    toolTitle: document.getElementById('toolTitle'),
    detecting: document.getElementById('detecting'),
    noTool: document.getElementById('noTool'),
    invoiceTool: document.getElementById('invoiceTool'),
    encounterTool: document.getElementById('encounterTool'),
    // invoice
    startDownload: document.getElementById('startDownload'),
    stopDownload: document.getElementById('stopDownload'),
    invoiceStatus: document.getElementById('invoiceStatus'),
    openBulkSms: document.getElementById('openBulkSms'),
    // encounter
    allTime: document.getElementById('allTime'),
    startDate: document.getElementById('startDate'),
    endDate: document.getElementById('endDate'),
    uploadDoc: document.getElementById('uploadDoc'),
    downloadLocal: document.getElementById('downloadLocal'),
    startEncounter: document.getElementById('startEncounter'),
    stopEncounter: document.getElementById('stopEncounter'),
    encounterStatus: document.getElementById('encounterStatus'),
    // biller mode
    billerRow: document.getElementById('billerRow'),
    billerMode: document.getElementById('billerMode'),
    // shared
    progress: document.getElementById('progress'),
    progressBar: document.getElementById('progressBar'),
    summary: document.getElementById('summary'),
  };

  let activeTool = null; // 'invoice' | 'encounter' | null

  console.log('[DV Popup] Initialized');

  // --- Detect which tool applies to the current page ---
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tab = tabs[0];
    if (!tab || !tab.url || !tab.url.includes('app.docvilla.com')) {
      showNoTool('Please navigate to app.docvilla.com first.');
      return;
    }

    initBillerToggle();

    chrome.scripting
      .executeScript({
        target: { tabId: tab.id },
        func: () => {
          const encountersPresent =
            !!document.getElementById('getBulkEncSummaryDocBtn') ||
            !!document.querySelector('tr[id^="patenc_"]');
          const invoiceTablePresent =
            !!document.querySelector('.viewOutstandingBalanceLink') ||
            (!!document.querySelector('table') &&
              !!document.querySelector('.dataTables_paginate'));
          const encounterRows = document.querySelectorAll(
            'tr[id^="patenc_"]'
          ).length;
          return { encountersPresent, invoiceTablePresent, encounterRows };
        },
      })
      .then((results) => {
        const r = results && results[0] ? results[0].result : null;
        console.log('[DV Popup] Detection:', r);
        if (r && r.encountersPresent) {
          showEncounterTool(r.encounterRows);
        } else if (r && r.invoiceTablePresent) {
          showInvoiceTool();
        } else {
          showNoTool(
            'No DocVilla tool applies here. Open a patient’s Encounters view or the patients table.'
          );
        }
      })
      .catch((err) => {
        console.error('[DV Popup] Detection error:', err);
        showNoTool('Could not inspect this page. Try refreshing.');
      });
  });

  // --- Biller Mode toggle (settings shared with biller-mode.js) ---
  function initBillerToggle() {
    const KEY = 'billerMode';
    els.billerRow.style.display = 'flex';
    chrome.storage.local.get(KEY, (r) => {
      els.billerMode.checked = !!(r[KEY] && r[KEY].enabled);
    });
    els.billerMode.addEventListener('change', () => {
      const on = els.billerMode.checked;
      chrome.storage.local.get(KEY, (r) => {
        const cur = r[KEY] || {};
        // Turning off also clears the skip list.
        const next = on
          ? { ...cur, enabled: true }
          : { ...cur, enabled: false, skipped: [] };
        chrome.storage.local.set({ [KEY]: next });
      });
    });
  }

  function showNoTool(msg) {
    els.detecting.style.display = 'none';
    els.noTool.style.display = 'block';
    els.noTool.textContent = msg;
  }

  function showInvoiceTool() {
    activeTool = 'invoice';
    els.detecting.style.display = 'none';
    els.toolTitle.textContent = 'Invoice Downloader';
    els.invoiceTool.style.display = 'flex';
    restoreInProgressState();
  }

  function showEncounterTool(rowCount) {
    activeTool = 'encounter';
    els.detecting.style.display = 'none';
    els.toolTitle.textContent = 'Encounter Summary';
    els.encounterTool.style.display = 'flex';

    // Default the end date to today (local).
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    els.endDate.value = `${y}-${m}-${d}`;

    els.encounterStatus.textContent =
      typeof rowCount === 'number' && rowCount > 0
        ? `Ready. ${rowCount} encounter(s) visible on this page.`
        : 'Ready to build a merged encounter summary.';
  }

  // --- Invoice tool wiring (unchanged behavior) ---
  els.startDownload.addEventListener('click', () => {
    els.startDownload.disabled = true;
    els.stopDownload.style.display = 'block';
    setStatus('Starting download process...');

    chrome.storage.local.set({
      downloadStatus: 'in_progress',
      downloadCount: 0,
      totalCount: 0,
      lastError: null,
    });

    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      chrome.tabs.sendMessage(
        tabs[0].id,
        { action: 'startDownload', downloadAsZip: true },
        () => {
          if (chrome.runtime.lastError) {
            handleError(
              `Failed to communicate with page: ${chrome.runtime.lastError.message}`
            );
          }
        }
      );
    });
  });

  els.stopDownload.addEventListener('click', () => {
    els.stopDownload.disabled = true;
    setStatus('Stopping...');
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      chrome.tabs.sendMessage(tabs[0].id, { action: 'stopDownload' }, () => {
        setTimeout(() => {
          els.stopDownload.style.display = 'none';
          els.stopDownload.disabled = false;
          els.startDownload.disabled = false;
          setStatus('Download stopped by user.');
          chrome.storage.local.set({ downloadStatus: 'idle' });
        }, 500);
      });
    });
  });

  function restoreInProgressState() {
    chrome.storage.local.get(
      ['downloadStatus', 'downloadCount', 'totalCount', 'lastError'],
      (result) => {
        if (result.downloadStatus === 'in_progress') {
          els.startDownload.disabled = true;
          els.stopDownload.style.display = 'block';
          setStatus(
            `Downloading invoices: ${result.downloadCount || 0} of ${
              result.totalCount || 'unknown'
            }`
          );
          showProgress(result.downloadCount, result.totalCount);
        }
      }
    );
  }

  // --- Bulk SMS: the panel lives on the page (bulk-sms.js) ---
  els.openBulkSms.addEventListener('click', () => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      chrome.tabs.sendMessage(tabs[0].id, { action: 'openBulkSms' }, () => {
        if (chrome.runtime.lastError) {
          setStatus('Could not open Bulk SMS. Try refreshing the page.', true);
          return;
        }
        window.close();
      });
    });
  });

  // --- Encounter tool wiring ---
  els.allTime.addEventListener('change', () => {
    const on = els.allTime.checked;
    els.startDate.disabled = on;
    els.endDate.disabled = on;
  });

  els.startEncounter.addEventListener('click', () => {
    const allTime = els.allTime.checked;
    const startDate = els.startDate.value;
    const endDate = els.endDate.value;

    if (!allTime) {
      if (!startDate || !endDate) {
        setStatus('Please pick both dates, or check "All time".', true);
        return;
      }
      if (startDate > endDate) {
        setStatus('Start date must be on or before end date.', true);
        return;
      }
    }

    if (!els.uploadDoc.checked && !els.downloadLocal.checked) {
      setStatus('Choose upload, local download, or both.', true);
      return;
    }

    els.startEncounter.disabled = true;
    els.stopEncounter.style.display = 'block';
    els.summary.style.display = 'none';
    setStatus('Starting...');

    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      chrome.tabs.sendMessage(
        tabs[0].id,
        {
          action: 'startEncounterSummary',
          allTime,
          startDate,
          endDate,
          upload: els.uploadDoc.checked,
          download: els.downloadLocal.checked,
        },
        () => {
          if (chrome.runtime.lastError) {
            handleError(
              `Failed to communicate with page: ${chrome.runtime.lastError.message}`
            );
          }
        }
      );
    });
  });

  els.stopEncounter.addEventListener('click', () => {
    els.stopEncounter.disabled = true;
    setStatus('Stopping...');
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      chrome.tabs.sendMessage(
        tabs[0].id,
        { action: 'stopEncounterSummary' },
        () => {
          setTimeout(() => {
            els.stopEncounter.style.display = 'none';
            els.stopEncounter.disabled = false;
            els.startEncounter.disabled = false;
          }, 500);
        }
      );
    });
  });

  // --- Shared status channel ---
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.action !== 'updateStatus') return;

    setStatus(message.status);

    if (
      message.downloadCount !== undefined &&
      message.totalCount !== undefined &&
      message.totalCount
    ) {
      showProgress(message.downloadCount, message.totalCount);
    }

    if (message.error) {
      handleError(message.error);
    } else if (message.completed) {
      showSummary(message.status);
      resetButtons();
    }

    sendResponse({ received: true });
    return true;
  });

  // --- Shared UI helpers ---
  function currentStatusEl() {
    return activeTool === 'encounter'
      ? els.encounterStatus
      : els.invoiceStatus;
  }

  function setStatus(text, isError) {
    const el = currentStatusEl();
    el.textContent = text;
    el.style.color = isError ? '#d32f2f' : '#555';
  }

  function showProgress(count, total) {
    els.progress.style.display = 'block';
    if (total > 0) {
      const pct = Math.min(Math.round((count / total) * 100), 100);
      els.progressBar.style.width = `${pct}%`;
    } else {
      els.progressBar.style.width = '0%';
    }
  }

  function showSummary(text) {
    els.summary.style.display = 'block';
    els.summary.textContent = text;
    els.progressBar.style.width = '100%';
    if (activeTool === 'invoice') {
      chrome.storage.local.set({ downloadStatus: 'completed' });
    }
  }

  function resetButtons() {
    els.startDownload.disabled = false;
    els.stopDownload.style.display = 'none';
    els.startEncounter.disabled = false;
    els.stopEncounter.style.display = 'none';
  }

  function handleError(errorMessage) {
    setStatus(`Error: ${errorMessage}`, true);
    resetButtons();
    if (activeTool === 'invoice') {
      chrome.storage.local.set({
        downloadStatus: 'error',
        lastError: errorMessage,
      });
    }
  }
});
