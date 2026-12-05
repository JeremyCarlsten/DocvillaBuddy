/**
 * Bulk SMS content script for Docvilla Buddy
 *
 * DocVilla only sends one SMS at a time from a patient's profile. This adds a
 * floating panel to the Patients table:
 *
 *   1. Select   – a checkbox on each row of #patientsSearchTable, and an
 *                 "All active patients" box that pulls the full list from
 *                 Patient/searchInternalPatients (status 1 = Active, as in
 *                 the Patients page's status dropdown). Selections survive
 *                 paging and searching (they're kept by patient GUID).
 *   2. Compose  – one message, with {firstName} / {lastName} placeholders.
 *   3. Review   – each selected patient's profile page is fetched in the
 *                 background and read for first/last name, mobile and the
 *                 "agreed to receive system notifications" checkbox. Nothing
 *                 is sent until the user confirms the exact count.
 *   4. Send     – one POST per patient to Sms/sendSMSToPatientPhone, throttled.
 *                 DocVilla files each message on the chart by phone number.
 *   5. Log      – a CSV of who got what, with DocVilla's message id.
 *
 * Who gets skipped (fail safe: if we can't confirm it, we don't send):
 *   - opt-in checkbox unchecked, or not found on the profile
 *   - mobile blank or not a 10-digit US number (Home Phone is never used)
 *   - mobile already used by another selected patient (one text per number)
 *   - profile couldn't be read
 *
 * sendSMSToPatientPhone always answers HTTP 200. Success is scode 0 with the
 * message id in `data`; scode 7 means the login expired. redirectURL points
 * at the login page on every answer, so it's ignored.
 *
 * Wrapped in an IIFE: content scripts share one global scope with
 * content.js, encounter-summary.js and biller-mode.js.
 */
(() => {
  const LOG = "[DV Bulk SMS]";
  const ORIGIN = "https://app.docvilla.com";
  const PROFILE_URL = `${ORIGIN}/Dashboard/Doctors/Patient/PatientProfile/`;
  const SEND_URL = `${ORIGIN}/Dashboard/Doctors/Sms/sendSMSToPatientPhone`;
  const LIST_URL = `${ORIGIN}/Dashboard/Doctors/Patient/searchInternalPatients`;
  const STATUS_ACTIVE = 1;

  const SEND_GAP_MS = 1500; // pause between messages
  // DocVilla bills per SMS segment, sent or received.
  const COST_PER_SEGMENT = 0.0136;
  // Sends bigger than this get a second "are you sure" with the cost.
  const CONFIRM_SEND_OVER = 25;
  const LOOKUP_CONCURRENCY = 3;
  const SCODE_OK = 0;
  const SCODE_LOGGED_OUT = 7;
  const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const CHECKBOX_CLASS = "dvBulkSmsPick";

  // ---------------------------------------------------------------------------
  // State (in memory; a page reload starts over, which is the safe default)
  // ---------------------------------------------------------------------------

  let open = false;
  let collapsed = false;
  let step = "compose"; // compose | lookup | review | sending | done
  const selected = new Map(); // guid -> name as shown in the table
  let message = "";
  let recipients = []; // see lookupAll()
  let progress = { done: 0, total: 0 };
  let stopRequested = false;
  let notice = null; // { text, kind: "info" | "error" | "done" }
  // All active patients: null until loaded, then [{ guid, name }].
  let activePatients = null;
  let allPatients = null; // every status, for CSV matching
  let activeState = "idle"; // idle | loading | ready | error (the patient list)
  let loadPromise = null;
  // CSV rows that matched no DocVilla patient: [{ row, firstName, lastName, reason }]
  let csvUnmatched = [];
  let csvInfo = ""; // "patients.csv: 212 rows, 210 matched"
  let ui = null;

  // ---------------------------------------------------------------------------
  // Patients table: checkboxes
  // ---------------------------------------------------------------------------

  function findTable() {
    return document.getElementById("patientsSearchTable");
  }

  function patientRows() {
    const table = findTable();
    if (!table) return [];
    return [...table.querySelectorAll("tbody tr")].filter((tr) =>
      GUID_RE.test(tr.id)
    );
  }

  function rowName(tr) {
    const link = tr.querySelector(".viewDetailsLink");
    return (link ? link.textContent : tr.cells[0]?.textContent || "").trim();
  }

  function decorateRows() {
    if (!open) return;
    for (const tr of patientRows()) {
      let box = tr.querySelector(`input.${CHECKBOX_CLASS}`);
      if (!box) {
        box = document.createElement("input");
        box.type = "checkbox";
        box.className = CHECKBOX_CLASS;
        box.title = "Select for Bulk SMS";
        box.style.cssText = "margin-right:6px;vertical-align:middle;cursor:pointer;";
        box.addEventListener("click", (e) => e.stopPropagation());
        box.addEventListener("change", () => {
          if (box.checked) selected.set(tr.id, rowName(tr));
          else selected.delete(tr.id);
          render();
        });
        const cell = tr.cells[0];
        if (!cell) continue;
        cell.insertBefore(box, cell.firstChild);
      }
      box.checked = selected.has(tr.id);
      box.disabled = step !== "compose";
    }
  }

  function undecorateRows() {
    document
      .querySelectorAll(`input.${CHECKBOX_CLASS}`)
      .forEach((box) => box.remove());
  }

  function selectPage(on) {
    for (const tr of patientRows()) {
      if (on) selected.set(tr.id, rowName(tr));
      else selected.delete(tr.id);
    }
    decorateRows();
    render();
  }

  let observer = null;
  function observeTable() {
    if (observer) return;
    let queued = false;
    observer = new MutationObserver(() => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        decorateRows();
        render();
      });
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  // ---------------------------------------------------------------------------
  // Pure helpers
  // ---------------------------------------------------------------------------

  /** 10-digit US number, or null. Accepts "(515) 608-0640", "1-515-...". */
  function normalizePhone(raw) {
    let digits = String(raw || "").replace(/\D/g, "");
    if (digits.length === 11 && digits.startsWith("1")) digits = digits.slice(1);
    return digits.length === 10 ? digits : null;
  }

  /** "jane" / "JANE" -> "Jane"; mixed case is left as the office typed it. */
  function tidyName(name) {
    const s = String(name || "").trim();
    if (!s) return "";
    if (s !== s.toLowerCase() && s !== s.toUpperCase()) return s;
    return s.toLowerCase().replace(/(^|[\s'-])\p{L}/gu, (m) => m.toUpperCase());
  }

  function fillTemplate(template, r) {
    return template
      .replace(/\{firstName\}/gi, tidyName(r.firstName))
      .replace(/\{lastName\}/gi, tidyName(r.lastName));
  }

  /** Characters outside the GSM 7-bit set force 70-char UCS-2 segments. */
  function smsSegments(text) {
    const gsm =
      /^[@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&'()*+,\-./0-9:;<=>?¡A-ZÄÖÑÜ§¿a-zäöñüà^{}\\[~\]|€]*$/;
    const unicode = !gsm.test(text);
    const single = unicode ? 70 : 160;
    const multi = unicode ? 67 : 153;
    const len = [...text].length;
    if (len <= single) return { len, segments: len ? 1 : 0, unicode };
    return { len, segments: Math.ceil(len / multi), unicode };
  }

  function isLoginUrl(url) {
    return /\/Home\/Login/i.test(url || "");
  }

  class LoggedOutError extends Error {
    constructor() {
      super("Your DocVilla login expired. Sign in again, then start over.");
    }
  }

  // ---------------------------------------------------------------------------
  // All active patients
  // ---------------------------------------------------------------------------

  /** Every patient DocVilla has, as the Patients page loads them. */
  async function fetchAllPatients() {
    const res = await fetch(LIST_URL, {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        "X-Requested-With": "XMLHttpRequest",
      },
      body: new URLSearchParams({ getAllPatients: "1" }),
    });
    if (res.redirected && isLoginUrl(res.url)) throw new LoggedOutError();
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    let json;
    try {
      json = await res.json();
    } catch {
      throw new Error("DocVilla's patient list wasn't JSON");
    }
    if (json && json.scode === SCODE_LOGGED_OUT) throw new LoggedOutError();
    const list = Array.isArray(json)
      ? json
      : Array.isArray(json?.data)
        ? json.data
        : Object.values(json || {}).find(Array.isArray);
    if (!list) throw new Error("Couldn't find the patient list in DocVilla's answer");
    return list;
  }

  /**
   * Load every patient once; feeds both "All active patients" and CSV
   * matching. Resolves when done (or failed); safe to call repeatedly.
   */
  function loadPatients() {
    if (activeState === "ready") return Promise.resolve();
    if (activeState === "loading" && loadPromise) return loadPromise;
    activeState = "loading";
    render();
    loadPromise = (async () => {
      try {
        const list = await fetchAllPatients();
        allPatients = list
          .filter((p) => p && GUID_RE.test(p.id || ""))
          .map((p) => {
            const first = p.details?.firstName || "";
            const last = p.details?.lastName || "";
            return {
              guid: p.id,
              name: `${first} ${last}`.trim(),
              first,
              last,
              prn: p.prnValue != null ? String(p.prnValue) : "",
              dob: p.details?.dateOfBirth ? String(p.details.dateOfBirth) : "",
              status: p.status,
            };
          });
        activePatients = allPatients.filter((p) => p.status === STATUS_ACTIVE);
        activeState = "ready";
      } catch (err) {
        console.warn(`${LOG} couldn't load the patient list`, err);
        activeState = "error";
        setNotice(`Couldn't load the patient list: ${err.message}`, "error");
      }
      render();
    })();
    return loadPromise;
  }

  function selectAllActive(on) {
    if (!activePatients) return;
    for (const p of activePatients) {
      if (on) {
        if (!selected.has(p.guid)) selected.set(p.guid, p.name);
      } else {
        selected.delete(p.guid);
      }
    }
    decorateRows();
    render();
  }

  // ---------------------------------------------------------------------------
  // CSV upload (e.g. DocVilla's patient export, filtered in Excel)
  // ---------------------------------------------------------------------------

  /** Parse CSV/TSV text into rows of cells. Handles quotes and CRLF. */
  function parseDelimited(text) {
    text = text.replace(/^﻿/, "");
    const firstLine = text.slice(0, text.search(/\r?\n|$/));
    const delim = [",", "\t", ";"].reduce((best, d) =>
      firstLine.split(d).length > firstLine.split(best).length ? d : best
    );
    const rows = [];
    let row = [];
    let cell = "";
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (c === '"' && text[i + 1] === '"') {
          cell += '"';
          i++;
        } else if (c === '"') {
          quoted = false;
        } else {
          cell += c;
        }
      } else if (c === '"' && cell === "") {
        quoted = true;
      } else if (c === delim) {
        row.push(cell);
        cell = "";
      } else if (c === "\n" || c === "\r") {
        if (c === "\r" && text[i + 1] === "\n") i++;
        row.push(cell);
        rows.push(row);
        row = [];
        cell = "";
      } else {
        cell += c;
      }
    }
    if (cell !== "" || row.length) {
      row.push(cell);
      rows.push(row);
    }
    return rows.filter((r) => r.some((c) => c.trim() !== ""));
  }

  /** "Birth Date" -> "birthdate", "PRN" -> "prn". */
  function headerKey(h) {
    return String(h || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  }

  /** "05/04/1989", "5/4/1989" or "1989-05-04" -> "19890504" (DocVilla's form). */
  function dobKey(raw) {
    const s = String(raw || "").trim();
    let m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
    if (m) return `${m[3]}${m[1].padStart(2, "0")}${m[2].padStart(2, "0")}`;
    m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (m) return `${m[1]}${m[2].padStart(2, "0")}${m[3].padStart(2, "0")}`;
    return "";
  }

  function nameKey(first, last) {
    return `${first}|${last}`.toLowerCase().replace(/[^a-z|]/g, "");
  }

  /**
   * Match CSV rows to DocVilla patients: by PRN (exact), else by first name +
   * last name + birth date when that picks out exactly one patient.
   */
  function matchCsv(rows) {
    const header = rows[0].map(headerKey);
    const col = (...names) => header.findIndex((h) => names.includes(h));
    const cPrn = col("prn", "acct", "acctno", "account", "accountnumber");
    const cFirst = col("firstname", "first");
    const cLast = col("lastname", "last");
    const cDob = col("birthdate", "dateofbirth", "dob");
    if (cPrn < 0 && (cFirst < 0 || cLast < 0 || cDob < 0)) {
      throw new Error(
        "The CSV needs a PRN column, or First Name, Last Name and Birth Date columns."
      );
    }

    const byPrn = new Map(allPatients.map((p) => [p.prn, p]));
    const byNameDob = new Map();
    for (const p of allPatients) {
      const k = `${nameKey(p.first, p.last)}|${p.dob}`;
      byNameDob.set(k, byNameDob.has(k) ? null : p); // null = ambiguous
    }

    const matched = new Map(); // guid -> patient (dedupes repeated rows)
    const unmatched = [];
    rows.slice(1).forEach((cells, i) => {
      const get = (c) => (c >= 0 ? (cells[c] || "").trim() : "");
      const rowNo = i + 2; // 1-based, after the header
      const firstName = get(cFirst);
      const lastName = get(cLast);
      const prn = get(cPrn).replace(/\D/g, "");
      let p = prn ? byPrn.get(prn) : null;
      let reason = prn ? `PRN ${prn} not found` : "";
      if (!p && firstName && lastName && dobKey(get(cDob))) {
        const hit = byNameDob.get(
          `${nameKey(firstName, lastName)}|${dobKey(get(cDob))}`
        );
        if (hit) p = hit;
        else reason = hit === null ? "More than one patient with that name and birth date" : reason || "No patient with that name and birth date";
      }
      if (p) matched.set(p.guid, p);
      else unmatched.push({ row: rowNo, firstName, lastName, reason: reason || "No PRN, name or birth date" });
    });
    return { matched: [...matched.values()], unmatched, rows: rows.length - 1 };
  }

  async function loadCsvFile(file) {
    if (!file) return;
    loadRowsText(await file.text(), file.name);
  }

  /**
   * Select the patients in pasted spreadsheet rows or a CSV file's text.
   * `source` names it in messages ("Pasted rows", "patients.csv").
   * Returns true if the selection was replaced.
   */
  async function loadRowsText(text, source) {
    let replaced = false;
    try {
      const rows = parseDelimited(text);
      if (rows.length < 2) {
        throw new Error("Include the header row and at least one patient row.");
      }
      await loadPatients();
      if (activeState !== "ready") return false; // loadPatients already showed why
      const result = matchCsv(rows);
      if (
        selected.size &&
        !window.confirm(
          `Replace the ${selected.size} patient${selected.size === 1 ? "" : "s"} already selected with the ${result.matched.length} from ${source.toLowerCase() === "pasted rows" ? "the pasted rows" : source}?`
        )
      ) {
        return false;
      }
      selected.clear();
      for (const p of result.matched) selected.set(p.guid, p.name);
      csvUnmatched = result.unmatched;
      csvInfo =
        `${source}: ${result.rows} row${result.rows === 1 ? "" : "s"}, ` +
        `${result.matched.length} matched` +
        (result.unmatched.length ? `, ${result.unmatched.length} not found` : "");
      setNotice(null);
      decorateRows();
      replaced = true;
    } catch (err) {
      setNotice(`Couldn't read ${source}: ${err.message}`, "error");
    }
    render();
    return replaced;
  }

  function clearCsv() {
    csvUnmatched = [];
    csvInfo = "";
  }

  // ---------------------------------------------------------------------------
  // Profile lookup
  // ---------------------------------------------------------------------------

  /**
   * Read name, mobile and opt-in from a patient's profile page.
   * Throws LoggedOutError if DocVilla sent us to the login page.
   */
  async function fetchProfile(guid) {
    const res = await fetch(`${PROFILE_URL}${encodeURIComponent(guid)}?active=profile`, {
      credentials: "include",
    });
    if (res.redirected && isLoginUrl(res.url)) throw new LoggedOutError();
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();
    const doc = new DOMParser().parseFromString(html, "text/html");
    if (doc.querySelector("form[action*='Login' i]") && !doc.getElementById("patientProfileMobile")) {
      throw new LoggedOutError();
    }
    const val = (id) => {
      const el = doc.getElementById(id);
      return el ? el.getAttribute("value") || "" : null;
    };
    const firstName = val("patientProfileFname");
    const lastName = val("patientProfileLname");
    const mobile = val("patientProfileMobile");
    const optIn = doc.getElementById("patientProfileSystemNotifsAllowedChkbox");
    if (firstName === null || mobile === null) {
      throw new Error("Profile page didn't have the expected fields");
    }
    return {
      firstName,
      lastName: lastName || "",
      mobileRaw: mobile,
      optInFound: !!optIn,
      optedIn: !!optIn && optIn.hasAttribute("checked"),
    };
  }

  /** Build the recipient list, one entry per selected patient. */
  async function lookupAll() {
    const queue = [...selected.entries()].map(([guid, tableName]) => ({
      guid,
      tableName,
    }));
    const results = [];
    progress = { done: 0, total: queue.length };
    let loggedOut = null;

    async function worker() {
      while (queue.length && !stopRequested && !loggedOut) {
        const item = queue.shift();
        const r = { ...item, status: null, reason: "", phone: null };
        try {
          Object.assign(r, await fetchProfile(item.guid));
          r.phone = normalizePhone(r.mobileRaw);
          if (!r.optInFound) {
            r.status = "skip";
            r.reason = "Opt-in checkbox not found";
          } else if (!r.optedIn) {
            r.status = "skip";
            r.reason = "Not opted in";
          } else if (!r.phone) {
            r.status = "skip";
            r.reason = r.mobileRaw ? `Invalid mobile (${r.mobileRaw})` : "No mobile";
          } else {
            r.status = "send";
          }
        } catch (err) {
          if (err instanceof LoggedOutError) {
            loggedOut = err;
            return;
          }
          console.warn(`${LOG} lookup failed for ${item.guid}`, err);
          r.status = "skip";
          r.reason = `Couldn't read profile: ${err.message}`;
        }
        results.push(r);
        progress.done++;
        render();
      }
    }

    await Promise.all(
      Array.from({ length: Math.min(LOOKUP_CONCURRENCY, queue.length) }, worker)
    );
    if (loggedOut) throw loggedOut;

    // One text per number: later patients sharing a number ride along.
    const byPhone = new Map();
    const order = [...selected.keys()];
    results.sort((a, b) => order.indexOf(a.guid) - order.indexOf(b.guid));
    for (const r of results) {
      if (r.status !== "send") continue;
      const first = byPhone.get(r.phone);
      if (first) {
        r.status = "skip";
        r.reason = `Same number as ${displayName(first)}`;
        first.sharedWith = [...(first.sharedWith || []), displayName(r)];
      } else {
        byPhone.set(r.phone, r);
      }
    }
    return results;
  }

  function displayName(r) {
    const n = `${tidyName(r.firstName)} ${tidyName(r.lastName)}`.trim();
    return n || r.tableName;
  }

  // ---------------------------------------------------------------------------
  // Sending
  // ---------------------------------------------------------------------------

  async function sendOne(r) {
    const body = new URLSearchParams({
      dstNumber: r.phone,
      dstUsername: `${r.firstName} ${r.lastName}`.trim(),
      message: r.text,
    });
    const res = await fetch(SEND_URL, {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        "X-Requested-With": "XMLHttpRequest",
      },
      body,
    });
    if (res.redirected && isLoginUrl(res.url)) throw new LoggedOutError();
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    let json;
    try {
      json = await res.json();
    } catch {
      throw new Error("DocVilla's answer wasn't JSON");
    }
    if (json.scode === SCODE_LOGGED_OUT) throw new LoggedOutError();
    if (json.scode !== SCODE_OK) {
      throw new Error(json.sdesc || `DocVilla returned scode ${json.scode}`);
    }
    return json.data || "";
  }

  async function sendAll() {
    const queue = recipients.filter((r) => r.status === "send");
    progress = { done: 0, total: queue.length };
    for (let i = 0; i < queue.length; i++) {
      if (stopRequested) break;
      const r = queue[i];
      try {
        r.messageId = await sendOne(r);
        r.status = "sent";
        r.sentAt = new Date();
      } catch (err) {
        r.status = "failed";
        r.reason = err.message;
        if (err instanceof LoggedOutError) {
          setNotice(err.message, "error");
          break;
        }
        console.warn(`${LOG} send failed for ${r.guid}`, err);
      }
      progress.done = i + 1;
      render();
      if (i < queue.length - 1 && !stopRequested) await wait(SEND_GAP_MS);
    }
    for (const r of recipients) {
      if (r.status === "send") {
        r.status = "notsent";
        r.reason = "Stopped before sending";
      }
    }
  }

  /** What sending `list` will cost and how long it will take. */
  function estimate(list) {
    const counts = list.map((r) => smsSegments(r.text).segments);
    const segments = counts.reduce((a, b) => a + b, 0);
    return {
      messages: list.length,
      segments,
      cost: segments * COST_PER_SEGMENT,
      minutes: Math.ceil((list.length * SEND_GAP_MS) / 60000),
    };
  }

  function money(n) {
    return `$${n.toFixed(2)}`;
  }

  function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // ---------------------------------------------------------------------------
  // Flow
  // ---------------------------------------------------------------------------

  async function startReview() {
    if (!selected.size) return setNotice("Select at least one patient.", "error");
    if (!message.trim()) return setNotice("Write a message first.", "error");
    step = "lookup";
    stopRequested = false;
    setNotice(null);
    decorateRows();
    render();
    try {
      recipients = await lookupAll();
      if (stopRequested) {
        step = "compose";
        setNotice("Lookup stopped. Nothing was sent.", "info");
      } else {
        for (const r of recipients) r.text = fillTemplate(message, r);
        // CSV rows we couldn't tie to a patient are listed, never texted.
        for (const u of csvUnmatched) {
          recipients.push({
            guid: "",
            tableName: `Row ${u.row}`,
            firstName: u.firstName,
            lastName: u.lastName,
            status: "skip",
            reason: `Not in DocVilla (row ${u.row}): ${u.reason}`,
          });
        }
        step = "review";
      }
    } catch (err) {
      step = "compose";
      setNotice(err.message, "error");
    }
    decorateRows();
    render();
  }

  async function startSending() {
    const queue = recipients.filter((r) => r.status === "send");
    if (queue.length > CONFIRM_SEND_OVER) {
      const est = estimate(queue);
      const ok = window.confirm(
        `Send ${est.messages} text messages now?\n\n` +
          `Estimated cost: ${money(est.cost)}. Replies cost extra.\n` +
          `Takes about ${est.minutes} minute${est.minutes === 1 ? "" : "s"}; keep this tab open.\n\n` +
          `This can't be undone once messages go out.`
      );
      if (!ok) return;
    }
    step = "sending";
    stopRequested = false;
    setNotice(null);
    render();
    window.addEventListener("beforeunload", warnUnload);
    try {
      await sendAll();
    } finally {
      window.removeEventListener("beforeunload", warnUnload);
    }
    step = "done";
    const sent = recipients.filter((r) => r.status === "sent").length;
    const failed = recipients.filter((r) => r.status === "failed").length;
    if (!notice) {
      setNotice(
        `${sent} sent${failed ? `, ${failed} failed` : ""}${
          stopRequested ? " (stopped early)" : ""
        }.`,
        failed || stopRequested ? "error" : "done"
      );
    }
    render();
  }

  function warnUnload(e) {
    e.preventDefault();
    e.returnValue = "";
  }

  function backToCompose() {
    step = "compose";
    recipients = [];
    setNotice(null);
    decorateRows();
    render();
  }

  function startOver() {
    selected.clear();
    clearCsv();
    message = "";
    if (ui) ui.el.message.value = "";
    backToCompose();
  }

  function setNotice(text, kind = "info") {
    notice = text ? { text, kind } : null;
    render();
  }

  // ---------------------------------------------------------------------------
  // CSV log
  // ---------------------------------------------------------------------------

  function downloadLog() {
    const cell = (v) => {
      const s = String(v ?? "");
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const rows = [
      ["Patient", "Patient ID", "Mobile", "Status", "Reason", "Sent at", "DocVilla message ID", "Message"],
      ...recipients.map((r) => [
        displayName(r),
        r.guid,
        r.phone || r.mobileRaw || "",
        r.status,
        r.reason || (r.sharedWith ? `Also covers ${r.sharedWith.join(", ")}` : ""),
        r.sentAt ? r.sentAt.toLocaleString() : "",
        r.messageId || "",
        r.status === "sent" || r.status === "failed" ? r.text : "",
      ]),
    ];
    const csv = rows.map((row) => row.map(cell).join(",")).join("\r\n");
    const blob = new Blob(["﻿" + csv], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
    a.href = URL.createObjectURL(blob);
    a.download = `Bulk_SMS_log_${stamp}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  // ---------------------------------------------------------------------------
  // Panel
  // ---------------------------------------------------------------------------

  const PANEL_HTML = `
    <style>
      :host { all: initial; }
      .panel {
        position: fixed; left: 16px; bottom: 16px; z-index: 7991;
        width: 380px; max-height: calc(100vh - 32px);
        display: flex; flex-direction: column;
        background: #fff; color: #222;
        font: 13px/1.4 'Segoe UI', Tahoma, sans-serif;
        border: 1px solid #c9d3e0; border-radius: 8px;
        box-shadow: 0 6px 20px rgba(0,0,0,.18); overflow: hidden;
      }
      .head {
        display: flex; align-items: center; justify-content: space-between;
        background: #17a2b8; color: #fff; padding: 6px 10px; font-weight: 600;
        cursor: pointer; user-select: none; flex: none;
      }
      .head .x { cursor: pointer; padding: 0 4px; }
      .body { padding: 10px; display: flex; flex-direction: column; gap: 8px; overflow: auto; min-height: 0; }
      .panel.collapsed .body { display: none; }
      button {
        font: inherit; border: none; border-radius: 4px; padding: 6px 10px;
        cursor: pointer; background: #e9ecef; color: #222;
      }
      button:disabled { opacity: .55; cursor: not-allowed; }
      button.primary { background: #28a745; color: #fff; font-weight: 600; flex: 1; }
      button.danger { background: #d32f2f; color: #fff; font-weight: 600; flex: 1; }
      button.link { background: none; padding: 0; color: #0b6efd; text-decoration: underline; }
      .row { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
      .spread { justify-content: space-between; }
      textarea {
        font: inherit; width: 100%; box-sizing: border-box; min-height: 90px;
        resize: vertical; padding: 6px; border: 1px solid #c9d3e0; border-radius: 4px;
      }
      textarea:disabled { background: #f5f5f5; }
      .hint { font-size: 12px; color: #666; }
      .warn { color: #b26a00; }
      .msg { font-size: 12px; color: #555; }
      .msg.error { color: #c62828; font-weight: 600; }
      .msg.done { color: #2e7d32; font-weight: 600; }
      .bar { height: 6px; background: #eee; border-radius: 3px; overflow: hidden; }
      .bar > div { height: 100%; background: #17a2b8; width: 0; transition: width .2s; }
      .preview {
        background: #f1f8fb; border: 1px solid #d3e9f0; border-radius: 6px;
        padding: 6px 8px; white-space: pre-wrap; word-break: break-word;
      }
      .list { border: 1px solid #eee; border-radius: 4px; max-height: 260px; overflow: auto; }
      .item {
        display: grid; grid-template-columns: 18px minmax(0, 1fr) auto; gap: 6px;
        padding: 4px 6px; border-bottom: 1px solid #f2f2f2; align-items: baseline;
      }
      .item:last-child { border-bottom: none; }
      .item .name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .item .why { font-size: 11px; color: #777; text-align: right; max-width: 170px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .counts { display: flex; gap: 10px; flex-wrap: wrap; font-size: 12px; }
      .rule { font-size: 11px; color: #777; }
      .cost { font-size: 12px; background: #fff8e1; border: 1px solid #ffe08a; border-radius: 6px; padding: 4px 8px; }
      .allActive { background: #f1f8fb; border: 1px solid #d3e9f0; border-radius: 6px; padding: 6px 8px; cursor: pointer; }
      .csvInfo { color: #2e7d32; }
      textarea.paste { min-height: 0; resize: none; font-size: 12px; border-style: dashed; background: #fafcfd; }
      [hidden] { display: none !important; }
    </style>
    <div class="panel">
      <div class="head" data-act="collapse">
        <span>Bulk SMS <span data-el="headCount"></span></span>
        <span><span data-el="chevron">▾</span> <span class="x" data-act="close" title="Close">✕</span></span>
      </div>
      <div class="body">
        <section data-el="compose">
          <div class="row spread">
            <strong data-el="selCount"></strong>
            <span class="row">
              <button class="link" data-act="selectPage">Select page</button>
              <button class="link" data-act="clearPage">Clear page</button>
              <button class="link" data-act="clearAll">Clear all</button>
            </span>
          </div>
          <label class="row allActive">
            <input type="checkbox" data-el="allActive">
            <span>All active patients <span class="hint" data-el="activeCount"></span></span>
            <button class="link" data-el="activeRetry" data-act="activeRetry" hidden>Retry</button>
          </label>
          <textarea class="paste" data-el="paste" rows="2"
            placeholder="Paste rows from a spreadsheet here (Ctrl+V), header row included"></textarea>
          <div class="row spread">
            <span class="hint">Matched by PRN, or First Name + Last Name + Birth Date</span>
            <button class="link" data-act="csv">or load a CSV file</button>
            <input type="file" accept=".csv,.tsv,.txt,text/csv" data-el="csvFile" hidden>
          </div>
          <div class="hint csvInfo" data-el="csvInfo" hidden></div>
          <div class="hint">Or tick patients in the table. Selections stay when you page or search.</div>
          <div class="hint warn" data-el="noTable" hidden>Open the Patients page to pick recipients.</div>
          <textarea data-el="message" placeholder="Hi {firstName}, ..."></textarea>
          <div class="row spread">
            <span class="hint">Placeholders: <code>{firstName}</code> <code>{lastName}</code></span>
            <span class="hint" data-el="charCount"></span>
          </div>
          <div class="row"><button class="primary" data-act="review">Review recipients →</button></div>
        </section>

        <section data-el="lookup" hidden>
          <div data-el="lookupText"></div>
          <div class="bar"><div data-el="lookupBar"></div></div>
          <div class="row"><button data-act="stop">Stop</button></div>
        </section>

        <section data-el="review" hidden>
          <div class="counts" data-el="counts"></div>
          <div class="cost" data-el="cost"></div>
          <div class="rule">Rule applied: only patients whose profile has "agreed to receive system notifications" checked, with a 10-digit mobile. Home Phone is never used.</div>
          <div class="hint">Preview (first recipient):</div>
          <div class="preview" data-el="preview"></div>
          <div class="list" data-el="list"></div>
          <div class="row">
            <button data-act="back">← Back</button>
            <button class="primary" data-el="sendBtn" data-act="send"></button>
          </div>
        </section>

        <section data-el="sending" hidden>
          <div data-el="sendText"></div>
          <div class="bar"><div data-el="sendBar"></div></div>
          <div class="hint">Keep this tab open until it finishes.</div>
          <div class="row"><button class="danger" data-act="stop">Stop sending</button></div>
        </section>

        <section data-el="done" hidden>
          <div class="list" data-el="doneList"></div>
          <div class="row">
            <button class="primary" data-act="log">Download log (CSV)</button>
            <button data-act="again">New message</button>
          </div>
        </section>

        <div class="msg" data-el="notice"></div>
      </div>
    </div>`;

  function mountPanel() {
    if (ui) return;
    const host = document.createElement("div");
    host.id = "dvBulkSmsHost";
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
      e.stopPropagation();
      switch (act.dataset.act) {
        case "collapse":
          collapsed = !collapsed;
          render();
          break;
        case "close":
          closePanel();
          break;
        case "selectPage":
          selectPage(true);
          break;
        case "clearPage":
          selectPage(false);
          break;
        case "activeRetry":
          e.preventDefault();
          activeState = "idle";
          setNotice(null);
          loadPatients();
          break;
        case "csv":
          el.csvFile.value = "";
          el.csvFile.click();
          break;
        case "clearAll":
          selected.clear();
          clearCsv();
          decorateRows();
          render();
          break;
        case "review":
          startReview();
          break;
        case "stop":
          stopRequested = true;
          setNotice("Stopping…");
          break;
        case "back":
          backToCompose();
          break;
        case "send":
          startSending();
          break;
        case "log":
          downloadLog();
          break;
        case "again":
          startOver();
          break;
      }
    });

    el.csvFile.addEventListener("change", () => loadCsvFile(el.csvFile.files[0]));

    // Copying from Google Sheets / Excel puts tab-separated rows on the
    // clipboard (only the rows a filter leaves visible).
    el.paste.addEventListener("paste", (e) => {
      e.preventDefault();
      const text = e.clipboardData?.getData("text/plain") || "";
      el.paste.value = "";
      el.paste.blur();
      loadRowsText(text, "Pasted rows");
    });
    // It's a drop target, not a text box: typing does nothing.
    el.paste.addEventListener("input", () => (el.paste.value = ""));

    el.allActive.addEventListener("change", () => {
      if (el.allActive.checked && activePatients?.length) {
        const n = activePatients.length;
        const per = Math.max(1, smsSegments(message).segments);
        const ok = window.confirm(
          `Select all ${n} active patients?\n\n` +
            `Everyone who's opted in with a mobile will get this message: up to ${n} texts.\n` +
            `Estimated cost: up to ${money(n * per * COST_PER_SEGMENT)}. Replies cost extra.\n\n` +
            `Nothing is sent yet: you'll see the exact list and cost on the review screen.`
        );
        if (!ok) {
          el.allActive.checked = false;
          render();
          return;
        }
      }
      selectAllActive(el.allActive.checked);
    });

    el.message.addEventListener("input", () => {
      message = el.message.value;
      render();
    });
  }

  const ICONS = { send: "✅", skip: "⛔", sent: "✅", failed: "❌", notsent: "⏸" };

  function renderList(container, list) {
    container.innerHTML = "";
    for (const r of list) {
      const item = document.createElement("div");
      item.className = "item";
      const icon = document.createElement("span");
      icon.textContent = ICONS[r.status] || "";
      const name = document.createElement("span");
      name.className = "name";
      name.textContent = displayName(r);
      name.title = r.text || "";
      const why = document.createElement("span");
      why.className = "why";
      why.textContent =
        r.reason ||
        (r.sharedWith ? `also ${r.sharedWith.join(", ")}` : "") ||
        (r.phone ? formatPhone(r.phone) : "");
      why.title = why.textContent;
      item.append(icon, name, why);
      container.append(item);
    }
  }

  function formatPhone(p) {
    return `(${p.slice(0, 3)}) ${p.slice(3, 6)}-${p.slice(6)}`;
  }

  function render() {
    if (!ui) return;
    const { host, el } = ui;
    host.style.display = open ? "" : "none";
    if (!open) return;

    el.panel.classList.toggle("collapsed", collapsed);
    el.chevron.textContent = collapsed ? "▴" : "▾";
    el.headCount.textContent = selected.size ? `· ${selected.size} selected` : "";
    for (const s of ["compose", "lookup", "review", "sending", "done"]) {
      el[s].hidden = step !== s;
    }

    if (step === "compose") {
      el.selCount.textContent = `${selected.size} patient${selected.size === 1 ? "" : "s"} selected`;
      const ready = activeState === "ready";
      const picked = ready ? activePatients.filter((p) => selected.has(p.guid)).length : 0;
      el.allActive.disabled = !ready || !activePatients.length;
      el.allActive.checked = ready && picked > 0 && picked === activePatients.length;
      el.allActive.indeterminate = ready && picked > 0 && picked < activePatients.length;
      el.activeCount.textContent =
        activeState === "loading"
          ? "(loading…)"
          : activeState === "error"
            ? "(couldn't load)"
            : ready
              ? `(${activePatients.length})`
              : "";
      el.activeRetry.hidden = activeState !== "error";
      el.csvInfo.hidden = !csvInfo;
      el.csvInfo.textContent = csvInfo;
      const { len, segments, unicode } = smsSegments(message);
      el.charCount.textContent = `${len} chars · ${segments} SMS${unicode ? " (emoji/special chars)" : ""}`;
      el.charCount.classList.toggle("warn", segments > 1);
      el.compose.querySelector('[data-act="review"]').disabled =
        !selected.size || !message.trim();
      el.noTable.hidden = !!findTable();
    }

    if (step === "lookup") {
      el.lookupText.textContent = `Checking profiles… ${progress.done} of ${progress.total}`;
      el.lookupBar.style.width = pct(progress);
    }

    if (step === "review") {
      const sending = recipients.filter((r) => r.status === "send");
      const skipped = recipients.filter((r) => r.status === "skip");
      el.counts.innerHTML = "";
      const tally = new Map();
      for (const r of skipped) {
        const key = r.reason.startsWith("Same number")
          ? "Duplicate number"
          : r.reason.startsWith("Invalid mobile")
            ? "Invalid mobile"
            : r.reason.startsWith("Couldn't read")
              ? "Couldn't read profile"
              : r.reason.startsWith("Not in DocVilla")
                ? "CSV rows not found"
                : r.reason;
        tally.set(key, (tally.get(key) || 0) + 1);
      }
      const parts = [`✅ ${sending.length} will send`, ...[...tally].map(([k, n]) => `⛔ ${n} ${k.toLowerCase()}`)];
      for (const p of parts) {
        const s = document.createElement("span");
        s.textContent = p;
        el.counts.append(s);
      }
      el.preview.textContent = sending[0] ? sending[0].text : "(nobody to send to)";
      const est = estimate(sending);
      el.cost.hidden = !sending.length;
      el.cost.textContent = `Estimated cost: ${money(est.cost)}. Replies cost extra.`;
      renderList(el.list, [...sending, ...skipped]);
      el.sendBtn.textContent = `Send ${sending.length} message${sending.length === 1 ? "" : "s"}`;
      el.sendBtn.disabled = !sending.length;
    }

    if (step === "sending") {
      el.sendText.textContent = `Sending… ${progress.done} of ${progress.total}`;
      el.sendBar.style.width = pct(progress);
    }

    if (step === "done") {
      const order = { failed: 0, notsent: 1, sent: 2, skip: 3 };
      renderList(
        el.doneList,
        [...recipients].sort((a, b) => order[a.status] - order[b.status])
      );
    }

    el.notice.textContent = notice ? notice.text : "";
    el.notice.className = `msg ${notice ? notice.kind : ""}`;
  }

  function pct({ done, total }) {
    return total ? `${Math.round((done / total) * 100)}%` : "0%";
  }

  // ---------------------------------------------------------------------------
  // Open / close (from the popup)
  // ---------------------------------------------------------------------------

  function openPanel() {
    mountPanel();
    open = true;
    collapsed = false;
    observeTable();
    decorateRows();
    render();
    loadPatients();
  }

  function closePanel() {
    if (step === "sending" || step === "lookup") {
      setNotice("Stop first, then close.", "error");
      return;
    }
    open = false;
    undecorateRows();
    render();
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.action !== "openBulkSms") return;
    openPanel();
    sendResponse({ ok: true, hasTable: !!findTable() });
  });

})();
