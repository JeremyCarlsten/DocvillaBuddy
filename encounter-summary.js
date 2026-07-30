/**
 * Encounter Summary content script for DV Invoice Downloader
 *
 * Scrapes every encounter GUID for the patient currently open on the
 * PatientProfile / Encounters view, fetches DocVilla's bulk encounter
 * summary PDFs (5 encounters per request, the server's hard limit), and
 * merges them into a single chronological PDF for faxing.
 *
 * Approach mirrors the invoice tool: we never touch the checkboxes or the
 * "Generate Bulk Summary" button. We hit the same URL that button opens:
 *   .../PatientUpdate/bulkEncounterSummaryPrint?patientID=<guid>&encidstr=<id1|id2|...>
 */

const ENC = "[DV Encounter Summary]";
const OPEN_DOCS_FLAG = "dvOpenDocsAfterReload";

let encStopRequested = false;
let encIsProcessing = false;

/**
 * Runs on every page load. If we just uploaded a document and reloaded, click
 * the Documents nav item so the user lands on the (now-populated) Documents
 * list. We navigate by clicking rather than via ?active=documents, which loads
 * blank on a cold page.
 */
(function openDocumentsAfterReload() {
  let flagged = false;
  try {
    flagged = sessionStorage.getItem(OPEN_DOCS_FLAG) === "1";
    if (flagged) sessionStorage.removeItem(OPEN_DOCS_FLAG);
  } catch (e) {
    return;
  }
  if (!flagged) return;

  let tries = 0;
  const timer = setInterval(() => {
    tries++;
    const link = document.getElementById("documentsLink");
    if (link) {
      clearInterval(timer);
      link.click();
    } else if (tries > 40) {
      clearInterval(timer); // give up after ~20s
    }
  }, 500);
})();

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === "startEncounterSummary" && !encIsProcessing) {
    console.log(`${ENC} Starting`, message);
    encStopRequested = false;
    runEncounterSummary(message)
      .catch((error) => {
        console.error(`${ENC} Fatal error:`, error);
        encUpdateStatus(`Error: ${error.message}`, { error: error.message });
      })
      .finally(() => {
        encIsProcessing = false;
      });
    sendResponse({ status: "started" });
    return true;
  }

  if (message.action === "stopEncounterSummary") {
    console.log(`${ENC} Stop requested`);
    encStopRequested = true;
    sendResponse({ status: "stopped" });
    return true;
  }

  if (message.action === "checkEncounterPage") {
    sendResponse({ present: isEncounterPage() });
    return true;
  }
});

/**
 * Is the encounters table present on this page?
 */
function isEncounterPage() {
  return (
    !!document.getElementById("getBulkEncSummaryDocBtn") ||
    !!document.querySelector('tr[id^="patenc_"]')
  );
}

/**
 * Main flow.
 */
async function runEncounterSummary(opts) {
  encIsProcessing = true;

  if (!isEncounterPage()) {
    throw new Error(
      "No encounters table found. Open the patient's Encounters view first."
    );
  }

  if (!opts.upload && !opts.download) {
    throw new Error("Choose upload, local download, or both.");
  }

  const patientID = getPatientId();
  if (!patientID) {
    throw new Error("Could not determine the patient ID from the page URL.");
  }

  // Bounds for filtering. All dates are compared at local midnight.
  const today = atMidnight(new Date());
  const startBound = opts.allTime ? null : parseInputDate(opts.startDate);
  const endBoundRaw = opts.allTime ? null : parseInputDate(opts.endDate);
  const endBound = endBoundRaw ? atEndOfDay(endBoundRaw) : null;

  if (!opts.allTime && (!startBound || !endBound)) {
    throw new Error("Please provide both a start and end date, or choose All time.");
  }

  encUpdateStatus("Loading all encounters...");
  await setPageSizeToMax();

  const allRows = await collectAllEncounterRows();
  console.log(`${ENC} Scraped ${allRows.length} encounter rows total`);

  if (allRows.length === 0) {
    throw new Error("No encounters found for this patient.");
  }

  // Filter: within range (if any), never future-dated.
  const filtered = allRows.filter((r) => {
    if (!r.date) return false;
    if (r.date > today) return false; // exclude future
    if (startBound && r.date < startBound) return false;
    if (endBound && r.date > endBound) return false;
    return true;
  });

  // Oldest -> newest.
  filtered.sort((a, b) => a.date - b.date);

  if (filtered.length === 0) {
    throw new Error(
      "No encounters match the selected date range (future-dated encounters are excluded)."
    );
  }

  console.log(`${ENC} ${filtered.length} encounters after filtering`);

  // Chunk into batches of 5 (server limit).
  const batches = [];
  for (let i = 0; i < filtered.length; i += 5) {
    batches.push(filtered.slice(i, i + 5));
  }

  encUpdateStatus(
    `Fetching ${filtered.length} encounters in ${batches.length} batch(es)...`,
    { count: 0, total: batches.length }
  );

  // Fetch each batch as PDF bytes. Fail loud on any unrecoverable batch.
  const batchBuffers = [];
  for (let i = 0; i < batches.length; i++) {
    if (encStopRequested) {
      throw new Error("Stopped by user. No file was created.");
    }

    const batch = batches[i];
    encUpdateStatus(`Fetching batch ${i + 1}/${batches.length}...`, {
      count: i,
      total: batches.length,
    });

    try {
      const buf = await fetchBatchPdf(patientID, batch);
      batchBuffers.push(buf);
    } catch (error) {
      const dates = batch.map((e) => e.label).join(", ");
      throw new Error(
        `Failed to fetch the batch containing: ${dates}. ` +
          `No merged file was created so records stay complete. (${error.message})`
      );
    }
  }

  // Merge chronologically into a single PDF.
  encUpdateStatus("Merging into a single PDF...", {
    count: batches.length,
    total: batches.length,
  });
  const mergedBytes = await mergePdfs(batchBuffers);

  // Build filename: [PatientName]_Records_[start]_to_[end].pdf
  const patientName = getPatientName() || patientID;
  const startLabel = formatDate(filtered[0].date);
  const endLabel = formatDate(filtered[filtered.length - 1].date);
  const filename = `${sanitizeFilename(patientName)}_Records_${startLabel}_to_${endLabel}.pdf`;

  const progress = { count: batches.length, total: batches.length };

  // Local download first (when requested), so it acts as a safety net.
  if (opts.download) {
    await downloadMergedPdf(mergedBytes, filename);
  }

  // Upload the merged PDF to the patient's Documents (the default action).
  if (opts.upload) {
    const startMDY = formatMDY(filtered[0].date);
    const endMDY = formatMDY(filtered[filtered.length - 1].date);
    const description = `All Encounters from ${startMDY} to ${endMDY}`;

    encUpdateStatus("Uploading to Documents...", progress);

    try {
      await uploadToDocuments(patientID, mergedBytes, filename, description);
    } catch (error) {
      if (opts.download) {
        // A local copy exists, so this is a partial success, not a hard fail.
        encUpdateStatus(
          `PDF saved as ${filename}, but the upload to Documents FAILED ` +
            `(${error.message}). Upload it manually.`,
          { ...progress, completed: true }
        );
      } else {
        // Nothing was saved anywhere — surface as an error so it gets retried.
        encUpdateStatus(
          `Upload to Documents FAILED (${error.message}). Nothing was saved — ` +
            `try again, or tick "Also download a local copy".`,
          { ...progress, error: error.message }
        );
      }
      return;
    }

    const savedSuffix = opts.download ? ` and saved locally as ${filename}` : "";
    encUpdateStatus(
      `Done. Merged ${filtered.length} encounters and uploaded to Documents` +
        `${savedSuffix}. Opening the Documents page...`,
      { ...progress, completed: true }
    );
    // Reload so the uploaded document appears, then (after reload) the
    // openDocumentsAfterReload routine clicks into the Documents tab. The
    // delay lets the status message reach the popup and any download flush.
    try {
      sessionStorage.setItem(OPEN_DOCS_FLAG, "1");
    } catch (e) {
      /* sessionStorage unavailable; we'll just reload */
    }
    setTimeout(() => window.location.reload(), 1200);
    return;
  }

  // Download-only.
  encUpdateStatus(
    `Done. Merged ${filtered.length} encounters into ${filename}.`,
    { ...progress, completed: true }
  );
}

/**
 * Upload the merged PDF to the patient's Documents (category "Other" = 125).
 */
async function uploadToDocuments(patientID, bytes, filename, description) {
  const form = new FormData();
  form.append("category", "125");
  form.append("description", description);
  form.append("patientID", patientID);
  form.append("visibleToPatient", "0");
  form.append(
    "uploadedFile",
    new Blob([bytes], { type: "application/pdf" }),
    filename
  );

  const res = await fetch(
    "https://app.docvilla.com/Dashboard/Doctors/PatientUpdate/uploadPatientDocument",
    {
      method: "POST",
      credentials: "include",
      body: form,
    }
  );

  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText}`);
  }
}

/**
 * Extract the patient GUID from the current URL.
 * e.g. .../PatientProfile/<guid>?active=profile
 */
function getPatientId() {
  const match = window.location.href.match(
    /PatientProfile\/([0-9a-fA-F-]{36})/
  );
  if (match) return match[1];
  // Fallback: any GUID in the path.
  const any = window.location.pathname.match(/([0-9a-fA-F-]{36})/);
  return any ? any[1] : null;
}

/**
 * Read the patient's name from the profile label (pipe-delimited, name first).
 */
function getPatientName() {
  const label = document.getElementById("patientBasicInfoLbl");
  if (!label) return null;
  const first = label.textContent.split("|")[0].trim();
  return first || null;
}

/**
 * Locate the DataTables wrapper that owns the encounters table.
 */
function getEncounterWrapper() {
  const row = document.querySelector('tr[id^="patenc_"]');
  if (row) {
    const wrapper = row.closest(".dataTables_wrapper");
    if (wrapper) return wrapper;
    const table = row.closest("table");
    if (table && table.parentElement) return table.parentElement;
  }
  const btn = document.getElementById("getBulkEncSummaryDocBtn");
  if (btn) {
    const wrapper = btn.parentElement
      ? btn.parentElement.querySelector(".dataTables_wrapper")
      : null;
    if (wrapper) return wrapper;
  }
  return document.querySelector(".dataTables_wrapper");
}

/**
 * Set the "Show N entries" length menu to its maximum (100) so we scrape
 * as few pages as possible.
 */
async function setPageSizeToMax() {
  const wrapper = getEncounterWrapper();
  const select = wrapper
    ? wrapper.querySelector(".dataTables_length select, select")
    : null;
  if (!select) {
    console.log(`${ENC} No length menu found, using default page size`);
    return;
  }

  // Pick the largest available option (<= 100 per DocVilla's UI).
  let best = null;
  for (const opt of select.options) {
    const val = parseInt(opt.value, 10);
    if (!isNaN(val) && (best === null || val > best)) best = val;
  }
  if (best === null) return;

  if (select.value !== String(best)) {
    select.value = String(best);
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await wait(1500);
  }
}

/**
 * Scrape every encounter row across all pages of the encounters table.
 * Returns [{ guid, date, label }].
 */
async function collectAllEncounterRows() {
  const byGuid = new Map();

  const scrapeCurrent = () => {
    const rows = document.querySelectorAll('tr[id^="patenc_"]');
    rows.forEach((row) => {
      const guid = row.id.replace(/^patenc_/, "");
      if (!guid || byGuid.has(guid)) return;
      const date = parseEncounterDate(row.textContent);
      byGuid.set(guid, {
        guid,
        date,
        label: date ? formatDate(date) : "unknown date",
      });
    });
  };

  scrapeCurrent();

  const wrapper = getEncounterWrapper();
  const maxPage = getMaxPage(wrapper);

  for (let page = 2; page <= maxPage; page++) {
    if (encStopRequested) break;
    const moved = await goToPage(wrapper, page);
    if (!moved) break;
    await wait(1200);
    scrapeCurrent();
  }

  return Array.from(byGuid.values());
}

function getMaxPage(wrapper) {
  const scope = wrapper || document;
  let max = 1;
  scope
    .querySelectorAll(".paginate_button:not(.next):not(.previous)")
    .forEach((el) => {
      const n = parseInt(el.textContent.trim(), 10);
      if (!isNaN(n) && n > max) max = n;
    });
  return max;
}

async function goToPage(wrapper, page) {
  const scope = wrapper || document;
  const buttons = scope.querySelectorAll(
    ".paginate_button:not(.next):not(.previous)"
  );
  for (const btn of buttons) {
    if (btn.textContent.trim() === String(page)) {
      if (btn.classList.contains("current")) return true;
      btn.click();
      return true;
    }
  }
  // Fall back to the Next button.
  const next = scope.querySelector(".paginate_button.next");
  if (next && !next.classList.contains("disabled")) {
    next.click();
    return true;
  }
  return false;
}

/**
 * Pull a "Month D, YYYY" date out of an encounter row's text.
 */
function parseEncounterDate(text) {
  const match = text.match(
    /(January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s+\d{4}/
  );
  if (!match) return null;
  const d = new Date(match[0]);
  return isNaN(d.getTime()) ? null : atMidnight(d);
}

/**
 * Fetch one batch (<=5 encounters) as PDF bytes, with retries.
 * Throws if it never yields a valid PDF.
 */
async function fetchBatchPdf(patientID, batch, retries = 3) {
  const encidstr = batch.map((e) => e.guid).join("|");
  const url =
    `https://app.docvilla.com/Dashboard/Doctors/PatientUpdate/bulkEncounterSummaryPrint` +
    `?patientID=${encodeURIComponent(patientID)}&encidstr=${encodeURIComponent(
      encidstr
    )}`;

  let lastError = null;
  for (let attempt = 1; attempt <= retries; attempt++) {
    if (encStopRequested) throw new Error("Stopped by user.");
    try {
      const res = await fetch(url, {
        method: "GET",
        credentials: "include",
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`);
      }
      const buf = await res.arrayBuffer();
      if (!isPdf(buf)) {
        throw new Error(
          "Server did not return a PDF (session may have expired)."
        );
      }
      return buf;
    } catch (error) {
      lastError = error;
      console.warn(`${ENC} Batch attempt ${attempt}/${retries} failed:`, error);
      if (attempt < retries) await wait(2000);
    }
  }
  throw lastError || new Error("Unknown fetch error");
}

/**
 * Validate that a buffer starts with the %PDF magic bytes.
 */
function isPdf(buffer) {
  if (!buffer || buffer.byteLength < 5) return false;
  const bytes = new Uint8Array(buffer, 0, 5);
  // %PDF-
  return (
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  );
}

/**
 * Merge an ordered list of PDF ArrayBuffers into one PDF.
 * Returns a Uint8Array.
 */
async function mergePdfs(buffers) {
  if (typeof PDFLib === "undefined") {
    throw new Error("pdf-lib failed to load; cannot merge PDFs.");
  }
  const { PDFDocument } = PDFLib;
  const merged = await PDFDocument.create();

  for (const buf of buffers) {
    const doc = await PDFDocument.load(buf, { ignoreEncryption: true });
    const pages = await merged.copyPages(doc, doc.getPageIndices());
    pages.forEach((p) => merged.addPage(p));
  }

  return await merged.save();
}

/**
 * Send the merged PDF to the background script for download (Save As dialog).
 */
async function downloadMergedPdf(bytes, filename) {
  const blob = new Blob([bytes], { type: "application/pdf" });
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });

  await new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(
      {
        action: "downloadBase64Pdf",
        pdfBase64: dataUrl,
        filename,
        saveAs: true,
      },
      (response) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        if (response && response.success) resolve();
        else reject(new Error(response ? response.error : "Unknown error"));
      }
    );
  });
}

/**
 * Post a status update to the popup (reuses the shared updateStatus channel).
 */
function encUpdateStatus(status, extra = {}) {
  console.log(`${ENC} ${status}`);
  chrome.runtime
    .sendMessage({
      action: "updateStatus",
      status,
      downloadCount: extra.count,
      totalCount: extra.total,
      completed: !!extra.completed,
      error: extra.error,
    })
    .catch(() => {
      /* popup may be closed */
    });
}

/* ---------- small date/string helpers ---------- */

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function atMidnight(d) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0);
}

function atEndOfDay(d) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999);
}

/**
 * Parse a YYYY-MM-DD value from an <input type="date"> as a local date.
 */
function parseInputDate(value) {
  if (!value) return null;
  const parts = value.split("-").map((n) => parseInt(n, 10));
  if (parts.length !== 3 || parts.some(isNaN)) return null;
  return new Date(parts[0], parts[1] - 1, parts[2], 0, 0, 0, 0);
}

function formatDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * M/D/YYYY (no leading zeros) — matches DocVilla's document description style.
 */
function formatMDY(d) {
  return `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`;
}

function sanitizeFilename(name) {
  return name
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/\s+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
}
