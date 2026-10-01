# Docvilla Buddy: Invoice Downloader (ZIP Version)

This Chrome extension automates downloading all invoices with balance due greater than $0.00 from DocVilla as a single ZIP file.

## Setup for ZIP Functionality

To complete the setup for ZIP functionality:

1. Download JSZip library:
   - Visit https://cdnjs.com/libraries/jszip
   - Download the latest version of jszip.min.js (currently 3.10.1)
   - Save it to the extension's `lib` folder as `jszip.min.js`

## Features

- Automatically sorts table by Balance Due
- Processes invoices across multiple pages
- Downloads only invoices with balance greater than $0.00
- Collects all invoices into a single ZIP file
- Shows progress and provides status updates
- Automatically names the ZIP file with the current date

## How It Works

1. The extension identifies all table rows with a balance greater than $0.00
2. Instead of downloading each invoice individually, it collects the PDF data
3. Once all invoices are collected, it creates a single ZIP file containing all invoices
4. The ZIP file is downloaded with a name like `DocVilla_Invoices_2023-04-02.zip`
5. Each PDF in the ZIP is named with its patient ID: `Invoice_[patientID].pdf`

## Usage

1. Install the extension
2. Navigate to the patient table page in DocVilla
3. Click the extension icon
4. Click "Start Downloading Invoices"
5. Wait for the process to complete
6. Choose where to save the ZIP file when prompted

## Troubleshooting

If you encounter issues with the ZIP functionality:

1. Make sure the JSZip library (jszip.min.js) is correctly placed in the lib folder
2. Check the browser console for any error messages
3. Ensure you have sufficient permissions on DocVilla to access invoice PDFs
4. Verify you're on the correct patient listing page with the data table visible 