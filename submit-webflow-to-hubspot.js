/**
 * submit-webflow-to-hubspot-final.js
 *
 * Matches HubSpot form internal field names you provided:
 *  - firstname, lastname, email, company, country, numemployees, phone, mobilephone, destination_port
 *
 * Produces failed_rows.csv with HubSpot error responses for easier debugging.
 *
 * Usage:
 * 1. Place your CSV (webflow_submissions.csv) in this folder
 * 2. npm init -y
 * 3. npm install axios csv-parser dotenv
 * 4. node submit-webflow-to-hubspot-final.js
 *
 * EDIT if needed:
 * - CSV_FILE constant if your filename differs
 * - PORTAL_ID / FORM_GUID if you want to change
 * - THROTTLE_MS or MAX_RETRIES
 */

require('dotenv').config();
const fs = require('fs');
const csv = require('csv-parser');
const axios = require('axios');

const PORTAL_ID = process.env.PORTAL_ID || '6477594';
const FORM_GUID = process.env.FORM_GUID || 'b595d72c-393d-43c4-8975-49d4129c0bf7';
const CSV_FILE = process.env.CSV_FILE || 'webflow_submissions.csv';
const THROTTLE_MS = Number(process.env.THROTTLE_MS || 250);
const MAX_RETRIES = Number(process.env.MAX_RETRIES || 5);
const ENDPOINT = `https://api.hsforms.com/submissions/v3/integration/submit/${PORTAL_ID}/${FORM_GUID}`;
const FAILED_CSV = 'failed_rows.csv';

// Map possible CSV header names -> HubSpot internal field names (from the console output you pasted)
const CSV_TO_HUBSPOT = {
  // emails & names
  "Email Address": "email",
  "email": "email",
  "Email": "email",

  "First Name": "firstname",
  "firstname": "firstname",
  "First": "firstname",

  "Last Name": "lastname",
  "lastname": "lastname",
  "Last": "lastname",

  // company
  "Company": "company",
  "Company name": "company",
  "company": "company",

  // country
  "Country Name": "country",
  "country": "country",
  "Country/Region": "country",

  // num employees -> HubSpot form internal name 'numemployees'
  "Num Employee": "numemployees",
  "No of employees": "numemployees",
  "Number of Employees": "numemployees",
  "numemployees": "numemployees",

  // phone fields
  "Phone Number": "phone",
  "phone": "phone",
  "mobile": "mobilephone",
  "Mobile phone number": "mobilephone",
  "mobilephone": "mobilephone",

  // other
  "Destination port": "destination_port",
  "destination_port": "destination_port",
  "Date": "date",
  "Submission Date": "date"
};

// These are the fields HubSpot requires on the form (from the `*` you showed)
const REQUIRED_HUBSPOT_FIELDS = ["firstname","lastname","email","company","country","numemployees"];

/** Simple email validator */
function isValidEmail(email) {
  if (!email) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}

/** Convert a date string to epoch milliseconds; fallback to now */
function toMillis(dateStr) {
  if (!dateStr) return Date.now();
  const d = new Date(dateStr);
  if (!isNaN(d.getTime())) return d.getTime();
  const alt = Date.parse(dateStr.replace(/-/g, '/'));
  return isNaN(alt) ? Date.now() : alt;
}

/** Ensure failed CSV header exists */
if (!fs.existsSync(FAILED_CSV)) {
  fs.writeFileSync(FAILED_CSV, 'row_index,email,error_message,raw_hs_response\n', 'utf8');
}

async function postWithRetry(payload, attempt = 0) {
  try {
    const res = await axios.post(ENDPOINT, payload, { headers: { 'Content-Type': 'application/json' }, timeout: 20000 });
    return res;
  } catch (err) {
    const status = err.response ? err.response.status : null;
    const body = err.response ? err.response.data : err.message;
    if ((status === 429 || (status && status >= 500)) && attempt < MAX_RETRIES) {
      const wait = Math.pow(2, attempt) * 1000 + Math.floor(Math.random()*200);
      console.warn(`Transient error status=${status}. retry ${attempt+1} in ${wait}ms`);
      await new Promise(r => setTimeout(r, wait));
      return postWithRetry(payload, attempt+1);
    }
    const e = new Error(`HTTP ${status || 'ERR'} - ${JSON.stringify(body)}`);
    e.responseBody = body;
    e.status = status;
    throw e;
  }
}

/** Build fields array for HubSpot submission using CSV row */
function buildFieldsFromRow(row) {
  const fields = [];
  // Use CSV_TO_HUBSPOT to map known headers
  for (const [csvHeader, hubName] of Object.entries(CSV_TO_HUBSPOT)) {
    if (row[csvHeader] !== undefined && String(row[csvHeader]).trim() !== '') {
      fields.push({ name: hubName, value: String(row[csvHeader]).trim() });
    }
  }

  // Additional: If CSV has a generic "Phone Number", map it to both phone and mobilephone if mobilephone not present
  const phoneSources = ["Phone Number","phone","mobile"];
  const phoneVal = phoneSources.map(k => row[k]).find(v => v && String(v).trim() !== '');
  if (phoneVal) {
    // remove leading/trailing whitespace and ensure it's a string
    const pclean = String(phoneVal).trim();
    // add/override phone
    if (!fields.find(f => f.name === 'phone')) fields.push({ name: 'phone', value: pclean });
    // add mobilephone if not present (form has both select + input but API wants single field)
    if (!fields.find(f => f.name === 'mobilephone')) fields.push({ name: 'mobilephone', value: pclean });
  }

  return fields;
}

/** Read CSV and submit rows */
(async () => {
  if (!fs.existsSync(CSV_FILE)) {
    console.error(`CSV file not found: ${CSV_FILE}. Put your CSV in this folder or set CSV_FILE env var.`);
    process.exit(1);
  }

  const rows = [];
  const csvStream = fs.createReadStream(CSV_FILE).pipe(csv());
  csvStream.on('data', data => rows.push(data));
  csvStream.on('end', async () => {
    console.log(`Read ${rows.length} rows from ${CSV_FILE}`);

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];

      // Try to find email by common column names
      const email = (row['Email Address'] || row['email'] || row['Email'] || '').trim();

      if (!isValidEmail(email)) {
        const msg = `Invalid/missing email: "${email}"`;
        console.warn(`Skipping row ${i+1}: ${msg}`);
        fs.appendFileSync(FAILED_CSV, `${i+1},"${email}","${msg}",""\n`);
        continue;
      }

      const fields = buildFieldsFromRow(row);

      // Local required-field check
      const missing = REQUIRED_HUBSPOT_FIELDS.filter(f => !fields.find(x => x.name === f));
      if (missing.length > 0) {
        const msg = `Missing required fields: ${missing.join(',')}`;
        console.warn(`Skipping row ${i+1} (${email}): ${msg}`);
        fs.appendFileSync(FAILED_CSV, `${i+1},"${email}","${msg}",""\n`);
        continue;
      }

      const payload = {
        submittedAt: toMillis(row['Date'] || row['date'] || row['Submission Date'] || null),
        fields,
        context: {
          pageUri: row['pageUrl'] || row['Page URL'] || `Imported from Webflow row ${i+1}`,
          pageName: row['pageName'] || 'Webflow import'
        }
        // If you need legalConsentOptions, we can add it here
      };

      try {
        await postWithRetry(payload);
        console.log(`Submitted ${i+1}/${rows.length}: ${email}`);
      } catch (err) {
        const raw = String(err.responseBody || '').replace(/"/g, '""');
        console.error(`Failed row ${i+1}: ${email} — ${err.message}`);
        fs.appendFileSync(FAILED_CSV, `${i+1},"${email}","${err.message.replace(/"/g, '""')}","${raw}"\n`);
      }

      await new Promise(r => setTimeout(r, THROTTLE_MS));
    }

    console.log('Finished. Check HubSpot -> Marketing -> Lead Capture -> Forms -> Submissions for results.');
    console.log(`If anything failed, inspect ${FAILED_CSV} for full HubSpot error JSON.`);
  });
})();
