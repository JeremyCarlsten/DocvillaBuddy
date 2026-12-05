/**
 * Biller Mode content script for Docvilla Buddy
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
    "payment complete",
  ];

  const STEP_TIMEOUT_MS = 15000;
  const POLL_MS = 150;
  // How long the table has to hold still before its contents are believable.
  const CONTENT_STABLE_MS = 1200;
  // The first paint of the Encounters page is followed by a full reload.
  const FIRST_LOAD_STABLE_MS = 2500;
  // DocVilla puts up DataTables' "No data available" row while a search runs,
  // for ~3s on a big date range. An empty list is the one answer that ends the
  // scan as "All caught up", so make it hold still a good while longer than a
  // search takes before believing it.
  const EMPTY_STABLE_MS = 5000;
  const PENDING_MAX_AGE_MS = 60000;
  const SUBMIT_MAX_TRIES = 3;

  let settings = defaultSettings();
  let busy = false;
  let message = null; // { text, kind: "info" | "error" | "done" }
  let rowCounts = null; // { shown, eligible } for the filter toggle
  let watchTimer = null; // table-state logging during a scan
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
    const status = badgeTexts(".encounterStatusBadge").join(" + ") || "no status badge";
    const prog = progress.join(" + ") || "no progress badge";
    return { id: tr.id, eligible, when, label, status, progress: prog };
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

  /**
   * Find one of a table's own DataTables control divs (length menu, info text,
   * pager, processing spinner).
   *
   * The Encounters page holds more than one DataTable and DocVilla doesn't
   * always wrap them in .dataTables_wrapper, so a document-wide lookup can
   * hand back another table's controls. A foreign pager reads as "disabled",
   * which ends the page walk after page 1 and makes the scan report "All
   * caught up" while later pages still hold claims. So: resolve from the
   * table's own id (DataTables names the divs <id>_length, <id>_info,
   * <id>_paginate, <id>_processing), then its wrapper, then the nearest
   * ancestor that owns exactly one table. Never guess document-wide.
   */
  function dtPart(table, suffix, selector) {
    if (!table) return null;
    if (table.id) {
      const byId = document.getElementById(`${table.id}_${suffix}`);
      if (byId) return byId;
    }
    const wrapper = table.closest(".dataTables_wrapper");
    if (wrapper) {
      const inWrapper = wrapper.querySelector(selector);
      if (inWrapper) return inWrapper;
    }
    return nearestPart(table, selector);
  }

  /**
   * Walk up from the table until an ancestor holds a matching control div.
   * Only trust it while that ancestor still owns a single table; two tables
   * under one node means the match could belong to either, so give up rather
   * than drive the wrong one.
   */
  function nearestPart(table, selector) {
    for (let node = table.parentElement; node; node = node.parentElement) {
      const found = node.querySelectorAll(selector);
      if (found.length > 1) return null;
      if (found.length === 1) {
        return node.querySelectorAll("table").length === 1 ? found[0] : null;
      }
    }
    return null;
  }

  /** The pager that belongs to this table, or null if it has none. */
  function dtPaginate(table) {
    if (!table) return null;
    const own = dtPart(table, "paginate", ".dataTables_paginate");
    if (own) return own;
    // Buttons carry aria-controls="<table id>" even with no pager container.
    if (table.id) {
      const btn = document.querySelector(
        `.paginate_button[aria-controls="${CSS.escape(table.id)}"]`
      );
      if (btn) return btn.closest(".dataTables_paginate") || btn.parentElement;
    }
    return null;
  }

  /** "Showing 1 to 100 of 812 entries" -> { from: 1, to: 100, total: 812 }. */
  function infoCounts(table) {
    const info = dtPart(table, "info", ".dataTables_info");
    if (!info) return null;
    const text = info.textContent.replace(/,/g, "");
    const full = text.match(/showing\s+(\d+)\s+to\s+(\d+)\s+of\s+(\d+)/i);
    if (full) {
      return {
        from: parseInt(full[1], 10),
        to: parseInt(full[2], 10),
        total: parseInt(full[3], 10),
      };
    }
    const total = text.match(/of\s+(\d+)\s+entr/i);
    return total
      ? { from: null, to: null, total: parseInt(total[1], 10) }
      : null;
  }

  /** How many entries the filtered list holds, or null if the table won't say. */
  function tableTotal(table) {
    const counts = infoCounts(table);
    return counts ? counts.total : null;
  }

  function tableProcessing(table) {
    const el = dtPart(table, "processing", ".dataTables_processing");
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
    const info = dtPart(table, "info", ".dataTables_info");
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
  async function redrawAfter(action, what, expect) {
    // With an expectation ("page 6 should be showing") there's a positive
    // signal to check, so skip the quiet period entirely: the pager, the
    // "Showing X to Y" text and the row count agreeing IS the loaded state.
    if (expect) {
      // Page 5 and page 6 both hold 100 rows, so the counts agreeing isn't
      // enough on its own - the rows themselves have to have changed.
      const before = tableSignature();
      action();
      try {
        return await waitForContent(STEP_TIMEOUT_MS, CONTENT_STABLE_MS, {
          ...expect,
          notSignature: before,
        });
      } catch (err) {
        throw new Error(`The encounters table didn't reload after ${what}.`);
      }
    }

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
          const hasRows = await waitForContent(
            STEP_TIMEOUT_MS + EMPTY_STABLE_MS
          );
          await settle(500, 3000);
          return hasRows;
        }
      }
      throw new Error(`The encounters table didn't reload after ${what}.`);
    } finally {
      document
        .querySelectorAll('tr[data-dvbm-stale="1"]')
        .forEach((tr) => tr.removeAttribute("data-dvbm-stale"));
    }
  }

  /**
   * DocVilla empties the table while its search runs, so "the rows changed"
   * is not the same as "the results are in": for a moment the table has no
   * rows, no pager and reads "0 entries". Reading there is how a full list of
   * claims turns into "All caught up". Wait for real rows, or for DataTables'
   * own "no data" cell, which is the only honest empty.
   *
   * Returns true when there are rows, false on a genuinely empty result.
   */
  async function waitForContent(
    timeoutMs = STEP_TIMEOUT_MS,
    stableMs = CONTENT_STABLE_MS,
    expect = null
  ) {
    const deadline = Date.now() + timeoutMs;
    let lastKey = null;
    let stableSince = Date.now();
    let last = null;

    while (Date.now() < deadline) {
      const snap = tableSnapshot();
      last = snap;
      // Everything the expected page should look like. No quiet period can
      // add to this, so take it and move on.
      const onExpectedPage =
        !expect ||
        expect.page == null ||
        snap.page == null ||
        snap.page === expect.page;
      if (
        expect &&
        expect.page != null &&
        snap.page === expect.page &&
        !snap.processing &&
        !snap.empty &&
        snap.expectRows !== null &&
        snap.rows === snap.expectRows &&
        (expect.notSignature == null || tableSignature() !== expect.notSignature)
      ) {
        return true;
      }

      // Nothing to check against: the page renders once, then replaces
      // itself when the real results land, and a short first render shows
      // fewer rows than "Showing X to Y" promises. Wait for the row count
      // and that text to agree, then for the table to hold still.
      const ready =
        !!snap.tableId &&
        !snap.processing &&
        onExpectedPage &&
        (snap.rows > 0 || snap.empty) &&
        (snap.empty || snap.expectRows === null || snap.rows >= snap.expectRows);

      const key = JSON.stringify(snap);
      const needed = snap.empty ? Math.max(stableMs, EMPTY_STABLE_MS) : stableMs;
      if (!ready || key !== lastKey) {
        lastKey = key;
        stableSince = Date.now();
      } else if (Date.now() - stableSince >= needed) {
        return snap.rows > 0;
      }
      await sleep(POLL_MS);
    }

    console.warn(`${BM} Table never settled. Last state:`, last);
    throw new Error(
      "The encounters list never finished loading. Press Next to try again."
    );
  }

  /**
   * What the encounters table looks like right now, with no patient data in
   * it: element ids, counts, page numbers and DataTables' own "Showing X to Y
   * of Z entries" text. Safe to log.
   */
  function tableSnapshot() {
    const table = findEncounterTable();
    if (!table) return { tableId: null, note: "no encounters table found" };
    const pager = dtPaginate(table);
    const state = pagerState(pager);
    const info = dtPart(table, "info", ".dataTables_info");
    const lengthDiv = dtPart(table, "length", ".dataTables_length");
    const select = lengthDiv && lengthDiv.querySelector("select");
    const counts = infoCounts(table);
    const perPage = select ? parseInt(select.value, 10) : NaN;
    let expectRows = null;
    if (counts && counts.from !== null) expectRows = counts.to - counts.from + 1;
    else if (counts && perPage > 0) expectRows = Math.min(counts.total, perPage);
    return {
      tableId: table.id || "(table has no id)",
      rows: table.querySelectorAll("tbody tr[id]").length,
      expectRows,
      empty: !!table.querySelector(".dataTables_empty"),
      processing: tableProcessing(table),
      info: info ? info.textContent.trim() : "(no info text)",
      total: counts ? counts.total : null,
      page: state ? state.current : null,
      pages: state ? state.last : null,
      pagerId: pager ? pager.id || "(pager has no id)" : "(no pager)",
      pageSize: select ? select.value : "(no length menu)",
    };
  }

  /**
   * Log the table's state whenever it changes, with a stopwatch, so a
   * load-then-reload shows up as two steps instead of one lucky reading.
   */
  function startTableWatch(label) {
    stopTableWatch();
    const t0 = Date.now();
    let prev = null;
    const tick = () => {
      const snap = tableSnapshot();
      const key = JSON.stringify(snap);
      if (key === prev) return;
      prev = key;
      console.log(`${BM} ${label} +${Date.now() - t0}ms`, snap);
    };
    tick();
    watchTimer = setInterval(tick, 200);
  }

  function stopTableWatch() {
    if (watchTimer) clearInterval(watchTimer);
    watchTimer = null;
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
    // It paints, then replaces itself, so wait out a longer quiet period:
    // filters set against the first paint get thrown away by the reload.
    await waitForContent(STEP_TIMEOUT_MS * 2, FIRST_LOAD_STABLE_MS);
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

    return await redrawAfter(() => search.click(), "the date search");
  }

  function paginateButtons(table) {
    const pager = dtPaginate(table);
    if (!pager) return [];
    return pager.querySelectorAll(".paginate_button:not(.next):not(.previous)");
  }

  /** Pick the largest "Show N entries" option so there are fewer pages. */
  async function setPageLengthMax() {
    const table = findEncounterTable();
    if (!table) return;
    const lengthDiv = dtPart(table, "length", ".dataTables_length");
    const select = lengthDiv && lengthDiv.querySelector("select");
    if (!select) return;

    const values = Array.from(select.options).map((o) => parseInt(o.value, 10));
    const best = values.includes(-1)
      ? -1
      : Math.max(...values.filter((v) => !isNaN(v)));
    if (!isFinite(best) || select.value === String(best)) return;

    await redrawAfter(
      () => {
        select.value = String(best);
        fire(select, "change");
      },
      "changing the page size",
      { page: 1 }
    );
  }

  /** Read every encounter row across all pages. */
  async function collectRows(knownHasRows) {
    const hasRows =
      knownHasRows === undefined ? await waitForContent() : knownHasRows;

    // Only a speed-up; walking the pages below still covers everything.
    try {
      await setPageLengthMax();
    } catch (err) {
      console.warn(`${BM} Page size change not detected, walking pages`, err);
    }

    const byId = new Map();
    let total = null;
    let lastPage = null; // the pager's highest page number, e.g. 17
    let visited = 0;
    let unreadable = 0; // rows that don't look like encounters

    for (let page = 0; page < 60; page++) {
      const table = findEncounterTable();
      const pager = dtPaginate(table);
      const state = pagerState(pager);
      if (total === null) total = tableTotal(table);
      if (lastPage === null && state) lastPage = state.last;

      if (table) {
        table.querySelectorAll("tbody tr").forEach((tr) => {
          const r = readRow(tr);
          if (!r) {
            if (tr.id) unreadable++;
            return;
          }
          if (!byId.has(r.id)) byId.set(r.id, { ...r, order: byId.size });
        });
      }
      visited++;
      console.log(
        `${BM} page ${state ? state.current : "?"} of ${
          state ? state.last : "?"
        }: ${byId.size} row(s) read so far`
      );

      const next = pager && pager.querySelector(".paginate_button.next");
      if (!next || next.classList.contains("disabled")) break;
      await redrawAfter(
        () => next.click(),
        "moving to the next page",
        state && state.current ? { page: state.current + 1 } : null
      );

      // The pager's "current" button has to move, or we'd re-read one page
      // until the loop runs out and call that the whole list.
      const after = pagerState(dtPaginate(findEncounterTable()));
      if (state && after && state.current && after.current === state.current) {
        throw new Error(
          `Stuck on page ${state.current} of ${state.last} of encounters. Check the later pages manually.`
        );
      }
    }

    const rows = Array.from(byId.values());
    if (!rows.length && hasRows) {
      throw new Error(
        "Couldn't read any encounters even though the list has rows. Try Next again."
      );
    }
    console.log(
      `${BM} Read ${rows.length} rows over ${visited} page(s); pager said ${
        lastPage === null ? "no page count" : lastPage + " page(s)"
      }, table reports ${total === null ? "no total" : total + " entries"}${
        unreadable ? `, ${unreadable} row(s) unreadable` : ""
      }`
    );

    // Two independent coverage checks, because a missed page shows up as
    // "All caught up" - the worst way for this to fail.
    if (lastPage !== null && visited < lastPage) {
      throw new Error(
        `Only read ${visited} of ${lastPage} pages of encounters. Check the later pages manually.`
      );
    }
    if (total !== null && rows.length + unreadable < total) {
      throw new Error(
        `Only read ${rows.length} of ${total} encounters - couldn't page through them all. Check the later pages manually.`
      );
    }
    return rows;
  }

  /**
   * The pager's current page and highest page number. DataTables' simple_numbers
   * pager always shows the last page button (1 2 3 4 5 … 17), so `last` is the
   * real page count even while the middle numbers shift around.
   */
  function pagerState(pager) {
    if (!pager) return null;
    let current = null;
    let last = 0;
    pager
      .querySelectorAll(".paginate_button:not(.next):not(.previous)")
      .forEach((b) => {
        const n = parseInt(b.textContent.trim(), 10);
        if (isNaN(n)) return;
        if (b.classList.contains("current")) current = n;
        if (n > last) last = n;
      });
    return last ? { current, last } : null;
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
    startTableWatch("table");
    let rows;
    try {
      const hasRows = await applyFilters();
      rows = await collectRows(hasRows);
    } finally {
      stopTableWatch();
    }
    applyRowFilter();

    const skipped = new Set(settings.skipped);
    const candidates = rows
      .filter((r) => r.eligible && !skipped.has(r.id))
      .sort(byDateThenOrder);
    console.log(
      `${BM} ${rangeLabel()}: ${rows.length} rows, ${candidates.length} eligible and not skipped`
    );
    if (candidates.length === 0 && rows.length) {
      // Most often a status/progress badge this script doesn't treat as
      // billable. Count the badge combinations it saw - no patient data.
      const tally = {};
      rows.forEach((r) => {
        const key = `status "${r.status}" | progress "${r.progress}"`;
        tally[key] = (tally[key] || 0) + 1;
      });
      console.log(`${BM} Nothing billable. Badges seen, by row count:`, tally);
    }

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
