# DV Invoice Downloader

A Chrome extension that automates downloading invoices with balance due greater than $0.00 from DocVilla.

## Features

- Automatically sorts table by Balance Due
- Processes invoices across multiple pages
- Downloads only invoices with balance greater than $0.00
- Shows progress and provides status updates
- Works with DocVilla's patient table interface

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