/**
 * Biller Mode content script for DV Invoice Downloader
 *
 * Takes a biller from one Submit Claim page to the next with one click.
 *
 * "Next" is a live re-scan, never a saved queue, so DocVilla stays the source
 * of truth: a submitted claim flips to "Billed" and drops out on its own.
 *
 *   1. Go to the Encounters page (click the Consults nav tab).
 *   2. Drive DocVilla's own sidebar: provider, Status = Completed, start/end
 *      dates, then the date Search button.
 *   3. Pick the oldest eligible, non-skipped encounter across all pages.
 *   4. Open Consult/openSessionDetails?enid=<id> and click #submitClaimsLink.
 *   5. Stop. The biller reviews and clicks #submitClaimBtn themselves; this
 *      script never submits a claim.
 *
 * Each hop is a full page load, so the step in flight lives in sessionStorage
 * (per tab, so other DocVilla tabs never pick it up). Settings and the skip
 * list live in chrome.storage.local and are shared with the popup.
 *
 * Everything is wrapped in an IIFE: content scripts share one global scope,
 * and encounter-summary.js already declares helpers like wait() and goToPage().
 */
(() => {
  const BM = "[DV Biller Mode]";
  const SETTINGS_KEY = "billerMode";
  const PENDING_KEY = "dvBillerPending";
  const CURRENT_KEY = "dvBillerCurrent";

  const ENCOUNTERS_URL =
    "https://app.docvilla.com/Dashboard/Doctors/CommonLocation/getEncountersPage";
  const SESSION_URL =
    "https://app.docvilla.com/Dashboard/Doctors/Consult/openSessionDetails?enid=";

  // Progress badges that mean "nothing to bill". Anything else is eligible.
  // Compared after normalizeBadge(), so "Pt. Declined Email" matches.
  const EXCLUDED_PROGRESS = [
    "billed",
    "pt declined phone",
    "pt declined text",
    "pt declined email",
    "pt not reachable",
    "lwbs unbilled",
    "office cancelled",
    "no show",
    "late cancellation",
  ];

  const STEP_TIMEOUT_MS = 15000;
  const PENDING_MAX_AGE_MS = 60000;
  const SUBMIT_MAX_TRIES = 3;

  let settings = defaultSettings();
  let busy = false;
  let message = null; // { text, kind: "info" | "error" | "done" }
  let rowCounts = null; // { shown, eligible } for the filter toggle
  let ui = null;

  function defaultSettings() {
    return {
      enabled: false,
      startDate: null, // ISO yyyy-mm-dd; null means "last Mon–Sun"
      endDate: null,
      provider: "", // "" is DocVilla's "All"
      providers: [], // cached [{ value, label }] from the Providers dropdown
      skipped: [],
      filterOn: false,
      collapsed: false,
    };
  }

  // ---------------------------------------------------------------------------
  // Settings (chrome.storage.local) and per-tab state (sessionStorage)
  // ---------------------------------------------------------------------------

  async function loadSettings() {
    const r = await chrome.storage.local.get(SETTINGS_KEY);
    settings = { ...defaultSettings(), ...(r[SETTINGS_KEY] || {}) };
  }

  async function saveSettings(patch) {
    settings = { ...settings, ...patch };
    await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes[SETTINGS_KEY]) return;
    const wasEnabled = settings.enabled;
    settings = {
      ...defaultSettings(),
      ...(changes[SETTINGS_KEY].newValue || {}),
    };
    if (wasEnabled && !settings.enabled) {
      clearPending();
      clearCurrent();
      hideCover();
      message = null;
    }
    render();
    applyRowFilter();
  });

  function getPending() {
    try {
      const p = JSON.parse(sessionStorage.getItem(PENDING_KEY));
      if (!p) return null;
      if (Date.now() - p.at > PENDING_MAX_AGE_MS) {
        clearPending();
        return null;
      }
      return p;
    } catch (e) {
      return null;
    }
  }

  function setPending(step, extra) {
    sessionStorage.setItem(
      PENDING_KEY,
      JSON.stringify({ step, at: Date.now(), ...extra })
    );
  }

  function clearPending() {
    try {
      sessionStorage.removeItem(PENDING_KEY);
    } catch (e) {}
  }

  function getCurrent() {
    try {
      return JSON.parse(sessionStorage.getItem(CURRENT_KEY));
    } catch (e) {
      return null;
    }
  }

  function clearCurrent() {
    try {
      sessionStorage.removeItem(CURRENT_KEY);
    } catch (e) {}
  }

  // ---------------------------------------------------------------------------
  // Dates
  // ---------------------------------------------------------------------------

  /** Last Monday–Sunday, as ISO dates. */
  function lastWeekRange() {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const sinceMonday = (today.getDay() + 6) % 7;
    const start = new Date(today);
    start.setDate(today.getDate() - sinceMonday - 7);
    const end = new Date(start);
    end.setDate(start.getDate() + 6);
    return { start: toIso(start), end: toIso(end) };
  }

  function effectiveRange() {
    const d = lastWeekRange();
    return {
      start: settings.startDate || d.start,
      end: settings.endDate || d.end,
    };
  }

  function toIso(d) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  /** ISO yyyy-mm-dd -> DocVilla's MM/DD/YYYY. */
  function isoToUs(iso) {
    const [y, m, d] = iso.split("-");
    return `${m}/${d}/${y}`;
  }

  function rangeLabel() {
    const { start, end } = effectiveRange();
    return `${isoToUs(start)}–${isoToUs(end)}`;
  }

  /** Parse "September 1, 2026, 9:00 AM (30 min)" from the row's date cell. */
  function parseWhen(text) {
    const m = (text || "").match(
      /(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2}),\s+(\d{4})(?:,?\s+(\d{1,2}):(\d{2})\s*(AM|PM))?/i
    );
    if (!m) return null;
    const month = new Date(`${m[1]} 1, 2000`).getMonth();
    let hours = m[4] ? parseInt(m[4], 10) % 12 : 0;
    if (m[6] && m[6].toUpperCase() === "PM") hours += 12;
    const d = new Date(
      parseInt(m[3], 10),
      month,
      parseInt(m[2], 10),
      hours,
      m[5] ? parseInt(m[5], 10) : 0
    );
    return isNaN(d.getTime()) ? null : d;
  }

  // ---------------------------------------------------------------------------
  // Page detection
  // ---------------------------------------------------------------------------

  function onEncountersPage() {
    return location.pathname
      .toLowerCase()
      .includes("/commonlocation/getencounterspage");
  }

  /** The encounter ID when on the session details page, else null. */
  function sessionEnid() {
    if (!location.pathname.toLowerCase().includes("/consult/opensessiondetails"))
      return null;
    return new URLSearchParams(location.search).get("enid");
  }

  // ---------------------------------------------------------------------------
  // Encounter rows
  // ---------------------------------------------------------------------------

  /**
   * Eligible = "Signed Off" status badge and no excluded progress badge.
   * Returns null for rows that aren't encounters (header, "No data" row).
   */
  function readRow(tr) {
    const nameEl = tr.querySelector(".encSessionsPatientName");
    if (!tr.id || !nameEl) return null;
    const badgeTexts = (sel) =>
      Array.from(tr.querySelectorAll(sel)).map((b) =>
        normalizeBadge(b.textContent)
      );
    const signedOff = badgeTexts(".encounterStatusBadge").includes("signed off");
    const progress = badgeTexts(".encounterProgressBadge");
    const eligible =
      signedOff && !progress.some((p) => EXCLUDED_PROGRESS.includes(p));
    const name = nameEl.textContent.trim();
    const when = parseWhen(tr.cells[2] ? tr.cells[2].textContent : tr.textContent);
    const label = `${name} (${when ? when.toLocaleDateString() : "no date"})`;
    return { id: tr.id, eligible, when, label };
  }

  /** "Pt. Declined  Email " -> "pt declined email" */
  function normalizeBadge(text) {
    return text.toLowerCase().replace(/\./g, "").replace(/\s+/g, " ").trim();
  }

  function findEncounterTable() {
    const cell = document.querySelector(".encSessionsPatientName");
    if (cell) return cell.closest("table");
    return (
      Array.from(document.querySelectorAll("table.dataTable")).find(
        (t) => t.offsetParent !== null
      ) || null
    );
  }

  function tableProcessing(table) {
    const wrapper = table && table.closest(".dataTables_wrapper");
    const el = (wrapper || document).querySelector(".dataTables_processing");
    return !!el && getComputedStyle(el).display !== "none";
  }

  // ---------------------------------------------------------------------------
  // Waiting helpers
  // ---------------------------------------------------------------------------

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /** Poll until fn() is truthy; throw with a readable message on timeout. */
  async function waitFor(fn, what, timeoutMs = STEP_TIMEOUT_MS) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const v = fn();
      if (v) return v;
      await sleep(200);
    }
    throw new Error(`Couldn't find ${what}. Do this one manually.`);
  }

  /** Resolve once the page stops mutating for quietMs (or after maxMs). */
  function settle(quietMs = 700, maxMs = 5000) {
    return new Promise((resolve) => {
      let quietTimer = null;
      const done = () => {
        observer.disconnect();
        clearTimeout(quietTimer);
        clearTimeout(maxTimer);
        resolve();
      };
      const observer = new MutationObserver(() => {
        clearTimeout(quietTimer);
        quietTimer = setTimeout(done, quietMs);
      });
      observer.observe(document.body, { childList: true, subtree: true });
      quietTimer = setTimeout(done, quietMs);
      const maxTimer = setTimeout(done, maxMs);
    });
  }

  /** Row IDs plus the "Showing X to Y of Z" text; changes on any redraw. */
  function tableSignature() {
    const table = findEncounterTable();
    if (!table) return "";
    const wrapper = table.closest(".dataTables_wrapper");
    const info = wrapper && wrapper.querySelector(".dataTables_info");
    const ids = Array.from(table.querySelectorAll("tbody tr"))
      .map((tr) => tr.id)
      .join(",");
    return `${info ? info.textContent : ""}|${ids}`;
  }

  /**
   * Run action() and wait for the encounters table to redraw. Two signals,
   * because DocVilla's tables behave both ways:
   *  - an AJAX search builds new <tr>s, so the rows we marked disappear;
   *  - a client-side page/length change reuses the same <tr> nodes, so the
   *    markers survive but the row IDs and "Showing…" text change.
   */
  async function redrawAfter(action, what) {
    const table = findEncounterTable();
    const scope = table || document;
    scope
      .querySelectorAll("tbody tr")
      .forEach((tr) => tr.setAttribute("data-dvbm-stale", "1"));
    const before = tableSignature();

    action();

    try {
      const deadline = Date.now() + STEP_TIMEOUT_MS;
      while (Date.now() < deadline) {
        await sleep(200);
        const fresh = findEncounterTable();
        if (!fresh || tableProcessing(fresh)) continue;
        const replaced = !document.querySelector('tr[data-dvbm-stale="1"]');
        if (replaced || tableSignature() !== before) {
          await settle(500, 3000);
          return;
        }
      }
      throw new Error(`The encounters table didn't reload after ${what}.`);
    } finally {
      document
        .querySelectorAll('tr[data-dvbm-stale="1"]')
        .forEach((tr) => tr.removeAttribute("data-dvbm-stale"));
    }
  }

  function fire(el, type) {
    el.dispatchEvent(new Event(type, { bubbles: true }));
  }

  // ---------------------------------------------------------------------------
  // Driving the Encounters page
  // ---------------------------------------------------------------------------

  async function applyFilters() {
    const { start, end } = effectiveRange();

    // Let DocVilla's own first load finish before we start changing things.
    await waitFor(
      () => {
        const t = findEncounterTable();
        return t && !tableProcessing(t);
      },
      "the encounters table"
    );
    await settle();

    const providerSel = document.getElementById("providersSelectDropdown");
    if (providerSel && providerSel.value !== settings.provider) {
      const known = Array.from(providerSel.options).some(
        (o) => o.value === settings.provider
      );
      if (!known) {
        throw new Error(
          "The saved provider isn't in DocVilla's Providers list. Pick another in the panel."
        );
      }
      providerSel.value = settings.provider;
      fire(providerSel, "change");
      await settle();
    }

    const completed = document.getElementById("completedStatusRadioBtn");
    if (!completed) throw new Error("Couldn't find the Completed status filter.");
    if (!completed.checked) {
      completed.click();
      await settle();
    }

    const startBox = document.getElementById("encounterSpecificDateStartSelectTxtBox");
    const endBox = document.getElementById("encounterSpecificDateEndSelectTxtBox");
    const search = document.getElementById("searchEncountersByDateBtn");
    if (!startBox || !endBox || !search) {
      throw new Error("Couldn't find the date filters in the sidebar.");
    }
    for (const [box, iso] of [
      [startBox, start],
      [endBox, end],
    ]) {
      box.value = isoToUs(iso);
      fire(box, "input");
      fire(box, "change");
    }

    await redrawAfter(() => search.click(), "the date search");
  }

  function paginateButtons(table) {
    const wrapper = table && table.closest(".dataTables_wrapper");
    return (wrapper || document).querySelectorAll(
      ".paginate_button:not(.next):not(.previous)"
    );
  }

  /** Pick the largest "Show N entries" option so there are fewer pages. */
  async function setPageLengthMax() {
    const table = findEncounterTable();
    if (!table || paginateButtons(table).length <= 1) return;
    const wrapper = table.closest(".dataTables_wrapper");
    const select = wrapper && wrapper.querySelector(".dataTables_length select");
    if (!select) return;

    const values = Array.from(select.options).map((o) => parseInt(o.value, 10));
    const best = values.includes(-1)
      ? -1
      : Math.max(...values.filter((v) => !isNaN(v)));
    if (!isFinite(best) || select.value === String(best)) return;

    await redrawAfter(() => {
      select.value = String(best);
      fire(select, "change");
    }, "changing the page size");
  }

  /** Read every encounter row across all pages. */
  async function collectRows() {
    // Only a speed-up; walking the pages below still covers everything.
    try {
      await setPageLengthMax();
    } catch (err) {
      console.warn(`${BM} Page size change not detected, walking pages`, err);
    }

    const byId = new Map();
    for (let page = 0; page < 50; page++) {
      const table = findEncounterTable();
      if (table) {
        table.querySelectorAll("tbody tr").forEach((tr) => {
          const r = readRow(tr);
          if (r && !byId.has(r.id)) byId.set(r.id, { ...r, order: byId.size });
        });
      }
      const wrapper = table && table.closest(".dataTables_wrapper");
      const next = (wrapper || document).querySelector(".paginate_button.next");
      if (!next || next.classList.contains("disabled")) break;
      await redrawAfter(() => next.click(), "moving to the next page");
    }
    return Array.from(byId.values());
  }

  /** Oldest date of service first; undated rows keep table order at the end. */
  function byDateThenOrder(a, b) {
    if (a.when && b.when) return a.when - b.when || a.order - b.order;
    if (a.when) return -1;
    if (b.when) return 1;
    return a.order - b.order;
  }

  // ---------------------------------------------------------------------------
  // The Next flow
  // ---------------------------------------------------------------------------

  function startNext() {
    if (busy) return;
    clearCurrent();
    setPending("scan");
    showCover("Finding the next claim…");
    setMessage("Finding the next claim…");
    if (onEncountersPage()) {
      runPending();
      return;
    }
    const tab = document.getElementById("mainDVNavBarConsultTab");
    if (tab) tab.click();
    // If the nav tab didn't navigate, go there directly.
    setTimeout(() => {
      if (!onEncountersPage()) location.href = ENCOUNTERS_URL;
    }, tab ? 4000 : 0);
  }

  async function skipCurrent() {
    const id = currentEncounterId();
    if (!id) return;
    if (!settings.skipped.includes(id)) {
      await saveSettings({ skipped: [...settings.skipped, id] });
    }
    startNext();
  }

  function currentEncounterId() {
    const enid = sessionEnid();
    if (enid) return enid;
    const cur = getCurrent();
    return cur ? cur.id : null;
  }

  /** Continue whatever step this tab was in the middle of. */
  async function runPending() {
    const p = getPending();
    if (!p || busy) return;

    // confirmSubmit can run anywhere: its job is to check where we landed.
    const expectEncounters = p.step === "scan";
    const onRightPage =
      p.step === "confirmSubmit" ||
      (expectEncounters ? onEncountersPage() : sameEncounter(p.id));
    if (!onRightPage) {
      clearPending();
      setMessage(
        `Stopped: expected the ${expectEncounters ? "Encounters" : "encounter"} page but landed somewhere else. Log in again if needed, then press Next.`,
        "error"
      );
      return;
    }

    busy = true;
    render();
    try {
      if (p.step === "scan") await scanAndOpen();
      else if (p.step === "openSubmit") await openSubmitClaim(p);
      else if (p.step === "confirmSubmit") await confirmSubmitClaim(p);
    } catch (err) {
      console.error(`${BM}`, err);
      clearPending();
      setMessage(err.message, "error");
    } finally {
      busy = false;
      render();
    }
  }

  async function scanAndOpen() {
    setMessage(`Searching ${rangeLabel()}…`);
    await applyFilters();
    const rows = await collectRows();
    applyRowFilter();

    const skipped = new Set(settings.skipped);
    const candidates = rows
      .filter((r) => r.eligible && !skipped.has(r.id))
      .sort(byDateThenOrder);
    console.log(
      `${BM} ${rows.length} rows, ${candidates.length} eligible and not skipped`
    );

    if (candidates.length === 0) {
      clearPending();
      const skipNote = skipped.size ? ` (${skipped.size} skipped)` : "";
      setMessage(`All caught up for ${rangeLabel()} 🎉${skipNote}`, "done");
      return;
    }

    const next = candidates[0];
    setPending("openSubmit", { id: next.id, label: next.label });
    setMessage(`Opening ${next.label}… (${candidates.length} left)`);
    location.href = SESSION_URL + encodeURIComponent(next.id);
  }

  async function openSubmitClaim(p) {
    sessionStorage.setItem(
      CURRENT_KEY,
      JSON.stringify({ id: p.id, label: p.label })
    );
    setMessage(`Opening Submit Claim for ${p.label}…`);
    const link = await waitFor(
      () => document.getElementById("submitClaimsLink"),
      "the Submit Claim link"
    );
    // Clicking too early sometimes fails to load Submit Claim; let the
    // session page finish loading and binding its handlers first.
    await settle(1000, 5000);

    const attempt = (p.attempts || 0) + 1;
    const next = { id: p.id, label: p.label, attempts: attempt };
    // Saved before the click: it usually navigates, and the Submit Claim page
    // picks this up to confirm it actually loaded.
    setPending("confirmSubmit", next);
    const tries = attempt > 1 ? ` (try ${attempt} of ${SUBMIT_MAX_TRIES})` : "";
    setMessage(`Loading Submit Claim for ${p.label}…${tries}`);
    link.click();
    // If it opened in place instead, confirm right here.
    await confirmSubmitClaim(next);
  }

  /**
   * Finish only once #submitClaimBtn is on the page. If it never shows up,
   * click Submit Claim again (from the session page), up to SUBMIT_MAX_TRIES.
   */
  async function confirmSubmitClaim(p) {
    const deadline = Date.now() + STEP_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (document.getElementById("submitClaimBtn")) {
        clearPending();
        setMessage(null);
        return;
      }
      await sleep(250);
    }

    if (p.attempts >= SUBMIT_MAX_TRIES) {
      throw new Error(
        `Submit Claim didn't load after ${SUBMIT_MAX_TRIES} tries. Click Submit Claim manually.`
      );
    }
    console.warn(`${BM} Submit Claim didn't load (try ${p.attempts}), retrying`);
    if (sameEncounter(p.id) && document.getElementById("submitClaimsLink")) {
      await openSubmitClaim(p);
    } else {
      setPending("openSubmit", p);
      location.href = SESSION_URL + encodeURIComponent(p.id);
    }
  }

  function sameEncounter(id) {
    return (sessionEnid() || "").toLowerCase() === String(id).toLowerCase();
  }

  // ---------------------------------------------------------------------------
  // "Next claim" button on the success modal
  // ---------------------------------------------------------------------------

  function watchSuccessModal() {
    setInterval(() => {
      const existing = document.getElementById("dvBillerNextBtn");
      const modal = document.getElementById("appErrorModal");
      const label = document.getElementById("appErrorModalMsgLabel");
      const visible =
        !!modal &&
        modal.classList.contains("show") &&
        getComputedStyle(modal).display !== "none";
      const success =
        settings.enabled &&
        visible &&
        !!label &&
        /submitted successfully/i.test(label.textContent);

      if (!success) {
        if (existing) existing.parentElement.remove();
        return;
      }
      if (existing) return;

      const okBtn = document.getElementById("dismissAppErrorModalBtn");
      const row = okBtn && okBtn.closest(".row");
      if (!row) return;

      const col = document.createElement("div");
      col.className = "col-md-4";
      col.style.cssText = "margin-left:auto; margin-right:auto";
      const btn = document.createElement("input");
      btn.type = "button";
      btn.id = "dvBillerNextBtn";
      btn.className = "btn btn-success";
      btn.value = "Next claim →";
      btn.style.width = "100%";
      // The claim is already submitted; navigating away dismisses the modal.
      btn.addEventListener("click", () => {
        btn.disabled = true;
        startNext();
      });
      col.appendChild(btn);
      row.appendChild(col);
    }, 400);
  }

  // ---------------------------------------------------------------------------
  // "Show billable only" filter on the Encounters page
  // ---------------------------------------------------------------------------

  function applyRowFilter() {
    if (!onEncountersPage()) return;
    const table = findEncounterTable();
    if (!table) return;
    const hide = settings.enabled && settings.filterOn;
    let shown = 0;
    let eligible = 0;
    table.querySelectorAll("tbody tr").forEach((tr) => {
      const r = readRow(tr);
      if (!r) return;
      shown++;
      if (r.eligible) eligible++;
      const display = hide && !r.eligible ? "none" : "";
      if (tr.style.display !== display) tr.style.display = display;
    });
    rowCounts = { shown, eligible, pages: paginateButtons(table).length };
    render();
  }

  function observeTable() {
    let timer = null;
    new MutationObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(applyRowFilter, 300);
    }).observe(document.body, { childList: true, subtree: true });
  }

  function cacheProviders() {
    const sel = document.getElementById("providersSelectDropdown");
    if (!sel) return;
    const providers = Array.from(sel.options).map((o) => ({
      value: o.value,
      label: o.textContent.trim(),
    }));
    if (JSON.stringify(providers) !== JSON.stringify(settings.providers)) {
      saveSettings({ providers });
    }
  }

  // ---------------------------------------------------------------------------
  // Floating panel (shadow DOM so DocVilla's Bootstrap styles don't leak in)
  // ---------------------------------------------------------------------------

  function setMessage(text, kind = "info") {
    message = text ? { text, kind } : null;
    // Progress shows on the cover; a final result needs the page uncovered.
    if (kind === "info" && text) updateCover(text);
    else hideCover();
    render();
  }

  // ---------------------------------------------------------------------------
  // Cover that hides the page while Next drives it (see biller-overlay.js,
  // which puts the same element up before a page first paints)
  // ---------------------------------------------------------------------------

  function showCover(text) {
    let cover = document.getElementById("dvBillerCover");
    if (!cover) {
      cover = document.createElement("div");
      cover.id = "dvBillerCover";
      cover.style.cssText = [
        "position:fixed",
        "inset:0",
        "z-index:7985",
        "background:#f4f6f9",
        "display:flex",
        "align-items:center",
        "justify-content:center",
        "font:600 18px 'Segoe UI', Tahoma, sans-serif",
        "color:#17a2b8",
      ].join(";");
      document.documentElement.appendChild(cover);
    }
    cover.textContent = text;
  }

  function updateCover(text) {
    const cover = document.getElementById("dvBillerCover");
    if (cover) cover.textContent = text;
  }

  function hideCover() {
    const cover = document.getElementById("dvBillerCover");
    if (cover) cover.remove();
  }

  const PANEL_HTML = `
    <style>
      :host { all: initial; }
      .panel {
        position: fixed; right: 16px; bottom: 16px; z-index: 7990;
        width: 280px; background: #fff; color: #222;
        font: 13px/1.4 'Segoe UI', Tahoma, sans-serif;
        border: 1px solid #c9d3e0; border-radius: 8px;
        box-shadow: 0 6px 20px rgba(0,0,0,.18); overflow: hidden;
      }
      .head {
        display: flex; align-items: center; justify-content: space-between;
        background: #17a2b8; color: #fff; padding: 6px 10px; font-weight: 600;
        cursor: pointer; user-select: none;
      }
      .body { padding: 10px; display: flex; flex-direction: column; gap: 8px; }
      .panel.collapsed .body { display: none; }
      button {
        font: inherit; border: none; border-radius: 4px; padding: 6px 10px;
        cursor: pointer; background: #e9ecef; color: #222;
      }
      button:disabled { opacity: .55; cursor: not-allowed; }
      button.primary { background: #28a745; color: #fff; font-weight: 600; flex: 1; }
      button.link { background: none; padding: 0; color: #0b6efd; text-decoration: underline; }
      .actions { display: flex; gap: 6px; }
      .msg { font-size: 12px; color: #555; }
      .msg.error { color: #c62828; font-weight: 600; }
      .msg.done { color: #2e7d32; font-weight: 600; }
      .current { font-size: 12px; color: #333; }
      details { border-top: 1px solid #eee; padding-top: 6px; }
      summary { cursor: pointer; color: #555; }
      .field { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-top: 6px; }
      .field input, .field select { font: inherit; padding: 2px 4px; max-width: 160px; }
      .filter { display: flex; align-items: center; gap: 6px; border-top: 1px solid #eee; padding-top: 6px; }
      .count { color: #555; font-size: 12px; }
      .foot { display: flex; justify-content: flex-end; }
      [hidden] { display: none !important; }
    </style>
    <div class="panel">
      <div class="head" data-act="collapse">
        <span>Biller Mode</span><span data-el="chevron">▾</span>
      </div>
      <div class="body">
        <div class="current" data-el="current" hidden></div>
        <div class="actions">
          <button class="primary" data-act="next">Next claim →</button>
          <button data-act="skip" data-el="skip" hidden>Skip</button>
        </div>
        <div class="msg" data-el="msg"></div>
        <label class="filter" data-el="filterRow" hidden>
          <input type="checkbox" data-el="filter"> Show billable only
          <span class="count" data-el="count"></span>
        </label>
        <details>
          <summary data-el="summary">Settings</summary>
          <div class="field"><span>From</span><input type="date" data-el="start"></div>
          <div class="field"><span>To</span><input type="date" data-el="end"></div>
          <div class="field"><span></span><button class="link" data-act="lastweek">Reset to last week</button></div>
          <div class="field"><span>Provider</span><select data-el="provider"></select></div>
          <div class="field">
            <span data-el="skipCount"></span>
            <button class="link" data-act="clearskips">Clear skips</button>
          </div>
        </details>
        <div class="foot"><button class="link" data-act="off">Turn off</button></div>
      </div>
    </div>`;

  function mountPanel() {
    const host = document.createElement("div");
    host.id = "dvBillerModeHost";
    const root = host.attachShadow({ mode: "open" });
    root.innerHTML = PANEL_HTML;
    document.documentElement.appendChild(host);

    const el = {};
    root.querySelectorAll("[data-el]").forEach((n) => (el[n.dataset.el] = n));
    el.panel = root.querySelector(".panel");
    ui = { host, el };

    root.addEventListener("click", (e) => {
      const act = e.target.closest("[data-act]");
      if (!act) return;
      switch (act.dataset.act) {
        case "collapse":
          saveSettings({ collapsed: !settings.collapsed });
          break;
        case "next":
          startNext();
          break;
        case "skip":
          skipCurrent();
          break;
        case "lastweek":
          saveSettings({ startDate: null, endDate: null });
          break;
        case "clearskips":
          saveSettings({ skipped: [] });
          break;
        case "off":
          saveSettings({ enabled: false, skipped: [] });
          break;
      }
    });

    el.start.addEventListener("change", () => {
      if (el.start.value) saveSettings({ startDate: el.start.value });
    });
    el.end.addEventListener("change", () => {
      if (el.end.value) saveSettings({ endDate: el.end.value });
    });
    el.provider.addEventListener("change", () =>
      saveSettings({ provider: el.provider.value })
    );
    el.filter.addEventListener("change", async () => {
      await saveSettings({ filterOn: el.filter.checked });
      if (el.filter.checked) {
        setPageLengthMax().catch((err) => setMessage(err.message, "error"));
      }
    });
  }

  function render() {
    if (!ui) return;
    const { host, el } = ui;
    host.style.display = settings.enabled ? "" : "none";
    if (!settings.enabled) return;

    el.panel.classList.toggle("collapsed", !!settings.collapsed);
    el.chevron.textContent = settings.collapsed ? "▴" : "▾";

    const cur = getCurrent();
    const currentId = currentEncounterId();
    el.current.hidden = !cur;
    el.current.textContent = cur ? `Working on: ${cur.label}` : "";
    el.skip.hidden = !currentId;
    el.skip.disabled = busy;
    el.panel.querySelector('[data-act="next"]').disabled = busy;

    const onSubmitPage = !!cur && !!document.getElementById("submitClaimBtn");
    el.msg.textContent = message
      ? message.text
      : onSubmitPage
        ? "Review, then click Submit Claim when ready."
        : `Range: ${rangeLabel()}`;
    el.msg.className = `msg ${message ? message.kind : ""}`;

    el.filterRow.hidden = !onEncountersPage();
    el.filter.checked = !!settings.filterOn;
    el.count.textContent = rowCounts
      ? `${rowCounts.eligible} of ${rowCounts.shown}${rowCounts.pages > 1 ? " on this page" : ""}`
      : "";

    const { start, end } = effectiveRange();
    if (ui.host.shadowRoot.activeElement !== el.start) el.start.value = start;
    if (ui.host.shadowRoot.activeElement !== el.end) el.end.value = end;

    const providers = settings.providers.length
      ? settings.providers
      : [{ value: "", label: "All" }];
    const optsKey = JSON.stringify(providers);
    if (el.provider.dataset.key !== optsKey) {
      el.provider.innerHTML = "";
      providers.forEach((p) => el.provider.add(new Option(p.label, p.value)));
      el.provider.dataset.key = optsKey;
    }
    el.provider.value = settings.provider;

    el.skipCount.textContent = `Skipped: ${settings.skipped.length}`;
    el.summary.textContent = `Settings · ${rangeLabel()}`;
  }

  // ---------------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------------

  (async function init() {
    await loadSettings();
    mountPanel();
    render();
    watchSuccessModal();
    if (onEncountersPage()) {
      cacheProviders();
      observeTable();
    } else if (getCurrent()) {
      // Show the "review" prompt once the Submit Claim button is there.
      waitFor(() => document.getElementById("submitClaimBtn"), "")
        .then(render)
        .catch(() => {});
    }
    if (settings.enabled && getPending()) {
      runPending();
    } else {
      clearPending();
      hideCover();
    }
  })().catch((err) => console.error(`${BM} init failed`, err));
})();
