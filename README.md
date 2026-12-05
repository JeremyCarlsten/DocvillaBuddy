# Docvilla Buddy

A Chrome extension with four tools for DocVilla. The popup is page-aware and
shows the tool that applies to the page you're on.

## Tools

### Invoice Downloader (patients table page)

- Automatically sorts table by Balance Due
- Processes invoices across multiple pages
- Downloads only invoices with balance greater than $0.00
- Shows progress and provides status updates

### Encounter Summary (patient Encounters view)

Merges a patient's encounter summaries into a single PDF for faxing, removing
the manual "check 5, generate, save, repeat, then merge in Adobe" workflow.

- Pick a date range or "All time" (future-dated encounters are always excluded)
- Scrapes every encounter GUID across all pages (sets page size to 100, then
  page-walks if needed)
- Fetches DocVilla's bulk summary endpoint 5 encounters at a time (the server's
  limit) and merges the results with `pdf-lib`
- Produces one file, ordered oldest-to-newest:
  `[PatientName]_Records_[start]_to_[end].pdf`
- Fails loud: if any batch can't be fetched as a valid PDF, no file is created
  so an incomplete record is never produced silently
- The Documents page is out of scope; append those manually if needed

### Bulk SMS (patients table page)

DocVilla sends one SMS at a time from a patient's profile. Bulk SMS sends the
same message to many patients from the Patients table.

- Open it from the popup on the patients table; a panel appears bottom-left and
  a checkbox is added to each row. Selections are kept by patient, so you can
  page and search between ticks.
- **All active patients (N)** selects every patient whose status is Active
  (not Lead, Archived or Deceased), including ones not on the current table
  page. The list comes from DocVilla's `Patient/searchInternalPatients`. You can
  still untick individual rows afterwards. Ticking it asks for confirmation
  first, with the patient count and a rough cost.
- **Paste rows** selects patients from a spreadsheet, for one-off groups like
  "everyone without a follow-up appointment". Export patients from DocVilla,
  open the file in Google Sheets or Excel, filter it, select all (Ctrl+A) and
  copy (Ctrl+C), then paste (Ctrl+V) into the paste box in the panel. Include
  the header row. "or load a CSV file" reads a saved .csv instead.
  - Rows are matched by **PRN**. A row without a PRN is matched by First
    Name + Last Name + Birth Date, but only if that picks out exactly one
    patient.
  - Loading replaces the current selection (it asks first if anything is
    selected).
  - Rows that match nobody are listed on the review screen and in the log as
    "Not in DocVilla (row N)", and never texted. N counts the header as row
    1 of what was pasted, not the spreadsheet's own row number.
  - Mobile and opt-in still come from each patient's profile, not the file, so
    an old export can't text a changed number or an opted-out patient.
  - Check the "N rows, N matched" line: it should equal the number of rows
    your filter shows.
- Write one message; `{firstName}` and `{lastName}` are filled per patient.
  The panel counts characters and SMS segments.
- **Review recipients** reads each selected patient's profile in the
  background (name, Mobile, and the "agreed to receive system notifications"
  checkbox) and sorts them before anything is sent:
  - ✅ will send: opted in, 10-digit mobile
  - ⛔ not opted in: checkbox unchecked, or not found on the profile
  - ⛔ no mobile / invalid mobile (Home Phone is never used)
  - ⛔ duplicate number: one text per number; the first patient gets it
- The review screen shows the estimated cost, figured at $0.0136 per SMS
  segment (`COST_PER_SEGMENT` in `bulk-sms.js`). Replies are billed too but
  aren't included.
- Sends over 25 messages ask for one more confirmation with the cost.
- **Send N messages** posts one message about every 1.5 seconds to
  `Sms/sendSMSToPatientPhone`. DocVilla files each message in the patient's
  SMS history by phone number. Stop at any time.
- Success is DocVilla's `scode: 0` (its message id is kept). `scode: 7` means
  the login expired, and sending stops.
- **Download log (CSV)** records every selected patient with status, reason,
  time and DocVilla's message id.

### Biller Mode (any DocVilla page)

One click from a submitted claim to the next Submit Claim page. Turn it on
from the popup; a floating panel appears on every DocVilla page.

- **Next claim** (in the panel, and on the "submitted successfully" modal)
  opens the Consults tab, sets Provider, Status = Completed and the date range
  (default: last Monday–Sunday), searches, then opens the oldest eligible
  encounter and clicks "Submit Claim". The biller always clicks
  `#submitClaimBtn` themselves — the extension never submits.
- Eligible = a "Signed Off" status badge and none of these progress badges:
  Billed, Pt Declined Phone, Pt Declined Text, Pt Declined Email,
  Pt Not Reachable, LWBS Unbilled, Office Cancelled, No Show,
  Late Cancellation, Payment Complete.
- **Skip** puts the current encounter on a skip list (cleared when Biller Mode
  is turned off, or with "Clear skips").
- **Show billable only** (Encounters page) hides ineligible rows.
- While Next works, a cover hides the page so it doesn't jump around.
- Every "Next" re-scans DocVilla, so there's no queue to go stale. If anything
  unexpected happens (missing element, table doesn't load in 15s, login page)
  it stops and shows a red message in the panel.

## Installation

1. Download or clone this repository
2. Open Chrome and navigate to `chrome://extensions/`
3. Enable "Developer mode" by clicking the toggle in the top-right corner
4. Click "Load unpacked" and select the extension directory
5. The extension is now installed and ready to use

## Usage

1. Navigate to the patient table page in DocVilla
2. Click the extension icon in the Chrome toolbar
3. Click "Start Downloading Invoices" in the popup
4. The extension will automatically:
   - Sort the table by Balance Due (descending)
   - Identify invoices with balance > $0.00
   - Download each invoice
   - Process all pages until complete
5. Monitor progress in the popup window

## Requirements

- Google Chrome or Chromium-based browser
- Access to DocVilla application

## Permissions

This extension requires the following permissions:
- `activeTab`: To interact with the current tab
- `downloads`: To download invoice files
- `storage`: To store download progress
- `scripting`: To interact with page content

## Notes

- The extension will automatically name downloaded files as `Invoice_{patientID}.pdf`
- Multiple invoice downloads may trigger your browser's download protection - you may need to allow multiple downloads

## Troubleshooting

If you encounter issues:
1. Make sure you're on the correct patient table page
2. Check the JavaScript console for any error messages
3. Ensure your DocVilla account has access to the invoices
4. Try refreshing the page and restarting the extension 