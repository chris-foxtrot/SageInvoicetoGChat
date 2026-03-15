/**
 * Sage Business Cloud → Google Chat  |  Overdue Invoice Bot
 *
 * Posts overdue invoices to a Google Chat space every Friday at 8 AM MT.
 *
 * ─── ONE-TIME SETUP CHECKLIST ──────────────────────────────────────────────
 *  1. Add the OAuth2 library:
 *       Extensions > Libraries > paste ID below > Add
 *       ID: 1B7FSrk5Zi6L1rSxxTDgDEUsPzlukDsi4KGuTMorsTQHhGBzBkMun4iDF
 *
 *  2. Set project timezone:
 *       Project Settings (gear icon) > Time zone > America/Edmonton
 *
 *  3. Set Script Properties:
 *       Project Settings > Script Properties > Add the following:
 *         SAGE_CLIENT_ID      → from Sage Developer Portal (under the API, not the top GUID)
 *         SAGE_CLIENT_SECRET  → from Sage Developer Portal (Reveal the Secret Key)
 *         CHAT_WEBHOOK_URL    → your Google Chat webhook URL
 *
 *  4. Run getRedirectUri() — copy the URL logged. You need it for Sage app registration.
 *
 *  5. After registering your Sage app, run authorize() and open the logged URL.
 *     Note: if you have multiple Sage businesses, authorize under a user that
 *     belongs to only one, or Sage will default to whichever it picks first.
 *
 *  6. Run setupTrigger() once to schedule weekly Friday 8 AM posts.
 *
 *  7. Run sendOverdueReport() manually to test before waiting for Friday.
 * ───────────────────────────────────────────────────────────────────────────
 */

const SAGE_AUTH_URL  = 'https://www.sageone.com/oauth2/auth/central?filter=apiv3.1';
const SAGE_TOKEN_URL = 'https://oauth.accounting.sage.com/token';
const SAGE_API_BASE  = 'https://api.accounting.sage.com/v3.1';

// ─── HELPERS ─────────────────────────────────────────────────────────────────

function getProperty(key) {
  const val = PropertiesService.getScriptProperties().getProperty(key);
  if (!val) throw new Error(`Missing Script Property: "${key}". Add it in Project Settings.`);
  return val;
}

// ─── OAUTH2 SERVICE ──────────────────────────────────────────────────────────

function getSageService() {
  return OAuth2.createService('sage')
    .setAuthorizationBaseUrl(SAGE_AUTH_URL)
    .setTokenUrl(SAGE_TOKEN_URL)
    .setClientId(getProperty('SAGE_CLIENT_ID'))
    .setClientSecret(getProperty('SAGE_CLIENT_SECRET'))
    .setCallbackFunction('authCallback')
    .setPropertyStore(PropertiesService.getScriptProperties())
    .setScope('readonly');
}

/**
 * SETUP STEP 4 — Run this first. Copy the URL it logs into your Sage app registration
 * as the Redirect URI.
 */
function getRedirectUri() {
  const uri = OAuth2.getRedirectUri();
  Logger.log('Your Redirect URI (copy this into Sage app registration):\n' + uri);
}

/**
 * SETUP STEP 5 — Run after registering your Sage app. Opens an auth URL.
 * Copy the URL from the log and open it in your browser to authorize.
 */
function authorize() {
  const service = getSageService();
  if (service.hasAccess()) {
    Logger.log('Already authorized. You\'re good to go.');
    return;
  }
  const url = service.getAuthorizationUrl();
  Logger.log('Open this URL in your browser to authorize Sage:\n' + url);
}

/**
 * Sage redirects here after you approve access. You don't call this manually —
 * the OAuth2 library handles it automatically.
 */
function authCallback(request) {
  const service = getSageService();
  const success = service.handleCallback(request);
  return HtmlService.createHtmlOutput(
    success
      ? '<h2 style="font-family:sans-serif;color:green">✅ Authorized! You can close this tab.</h2>'
      : '<h2 style="font-family:sans-serif;color:red">❌ Authorization failed. Check your Client ID/Secret.</h2>'
  );
}

/**
 * Clears stored OAuth tokens — use this if you need to re-authorize.
 */
function resetAuth() {
  getSageService().reset();
  Logger.log('Auth cleared. Run authorize() to re-authenticate.');
}

// ─── RETRY HELPER ─────────────────────────────────────────────────────────────

/**
 * Wraps UrlFetchApp.fetch with simple retry logic.
 * Retries up to maxAttempts times, waiting RETRY_DELAY_MS between each attempt.
 * Returns the response on success, or throws on final failure.
 */
const RETRY_ATTEMPTS  = 3;
const RETRY_DELAY_MS  = 5000; // 5 seconds between retries

function fetchWithRetry(url, options) {
  let lastError;
  for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt++) {
    try {
      const response = UrlFetchApp.fetch(url, options);
      const code = response.getResponseCode();
      if (code === 200) return response;
      lastError = new Error(`HTTP ${code}: ${response.getContentText()}`);
    } catch (e) {
      lastError = e;
    }
    if (attempt < RETRY_ATTEMPTS) {
      Logger.log(`Attempt ${attempt} failed (${lastError.message}). Retrying in ${RETRY_DELAY_MS / 1000}s...`);
      Utilities.sleep(RETRY_DELAY_MS);
    }
  }
  throw lastError;
}

// ─── SAGE API ─────────────────────────────────────────────────────────────────

/**
 * Fetches all OUTSTANDING sales invoices from Sage.
 *
 * The list endpoint returns stub objects only (id/$path), so we:
 *   1. Page through the list (cursor-based via $next) to collect all IDs.
 *   2. Fetch each full invoice record individually to get due_date etc.
 */
function fetchOutstandingInvoices() {
  const service = getSageService();
  if (!service.hasAccess()) {
    throw new Error('Not authorized with Sage. Run authorize() first.');
  }

  const token   = service.getAccessToken();
  const headers = { 'Authorization': 'Bearer ' + token };

  // ── Step 1: collect IDs — paginate via $next (cursor-based) ─────────────────
  const ids  = [];
  let   page = 1;
  let   more = true;

  while (more) {
    const url = `${SAGE_API_BASE}/sales_invoices?status=OUTSTANDING&items_per_page=200&page=${page}`;

    const response = fetchWithRetry(url, { headers, muteHttpExceptions: true });
    const body = JSON.parse(response.getContentText());
    (body.$items || []).forEach(stub => { if (stub.id) ids.push(stub.id); });

    more = !!body.$next;  // $next is set when another page exists
    page++;
  }

  Logger.log(`Fetched ${ids.length} outstanding invoice IDs. Retrieving full records...`);

  // ── Step 2: fetch full record for each invoice ───────────────────────────────
  const invoices = [];

  for (const id of ids) {
    try {
      const response = fetchWithRetry(`${SAGE_API_BASE}/sales_invoices/${id}`, {
        headers,
        muteHttpExceptions: true
      });
      invoices.push(JSON.parse(response.getContentText()));
    } catch (e) {
      Logger.log(`Warning: could not fetch invoice ${id} after ${RETRY_ATTEMPTS} attempts — ${e.message}`);
    }
  }

  return invoices;
}

/**
 * Filters invoices to those whose due date is before today.
 * Sorted oldest-first so the most overdue appear at the top.
 */
function filterOverdue(invoices) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  return invoices
    .filter(inv => {
      if (!inv.due_date) return false;
      if (inv.outstanding_amount != null && inv.outstanding_amount <= 0) return false;
      return new Date(inv.due_date) < today;
    })
    .sort((a, b) => new Date(a.due_date) - new Date(b.due_date));
}

// ─── MESSAGE FORMATTING ───────────────────────────────────────────────────────

function formatCurrency(amount) {
  return new Intl.NumberFormat('en-CA', {
    style:    'currency',
    currency: 'CAD'
  }).format(amount || 0);
}

function daysOverdue(dueDateStr) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const due  = new Date(dueDateStr);
  return Math.floor((today - due) / (1000 * 60 * 60 * 24));
}

function buildMessage(overdueInvoices) {
  const dateStr = new Date().toLocaleDateString('en-CA', {
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
    timeZone: 'America/Edmonton'
  });

  // ── All-clear message ──────────────────────────────────────────────────────
  if (overdueInvoices.length === 0) {
    return {
      text: `✅ *Overdue Invoice Report — ${dateStr}*\n\nNo overdue invoices. All clear!`
    };
  }

  // ── Group by customer ──────────────────────────────────────────────────────
  const byCustomer = new Map();
  let totalOutstanding = 0;

  for (const inv of overdueInvoices) {
    const customer = (inv.contact && inv.contact.displayed_as) || 'Unknown Customer';
    // parseFloat ensures numeric addition even when Sage returns amounts as strings
    const amount   = parseFloat(inv.outstanding_amount ?? inv.total_amount) || 0;
    const invNum   = inv.invoice_number || inv.displayed_as || '—';
    const days     = daysOverdue(inv.due_date);
    const dueDate  = new Date(inv.due_date).toLocaleDateString('en-CA', {
      month: 'short', day: 'numeric', year: 'numeric'
    });

    totalOutstanding += amount;

    if (!byCustomer.has(customer)) byCustomer.set(customer, []);
    byCustomer.get(customer).push(
      `  ${invNum}  ·  ${formatCurrency(amount)}  ·  Due ${dueDate} _(${days}d overdue)_`
    );
  }

  // ── Build sections ─────────────────────────────────────────────────────────
  const sections = [];
  for (const [customer, lines] of byCustomer) {
    sections.push(`❗ *${customer}*\n${lines.join('\n')}`);
  }

  const invoiceCount  = overdueInvoices.length;
  const customerCount = byCustomer.size;

  return {
    text: [
      `📋 *Overdue Invoice Report — ${dateStr}*`,
      '',
      sections.join('\n\n'),
      '',
      `💰 *Total outstanding: ${formatCurrency(totalOutstanding)}*  ·  ${invoiceCount} invoice${invoiceCount !== 1 ? 's' : ''} from ${customerCount} customer${customerCount !== 1 ? 's' : ''}`
    ].join('\n')
  };
}

// ─── GOOGLE CHAT ──────────────────────────────────────────────────────────────

function postToChat(message) {
  const webhookUrl = getProperty('CHAT_WEBHOOK_URL');

  fetchWithRetry(webhookUrl, {
    method:             'post',
    contentType:        'application/json',
    payload:            JSON.stringify(message),
    muteHttpExceptions: true
  });
}

// ─── MAIN ─────────────────────────────────────────────────────────────────────

/**
 * Main entry point — called by the weekly trigger and safe to run manually.
 */
function sendOverdueReport() {
  try {
    const all     = fetchOutstandingInvoices();
    const overdue = filterOverdue(all);
    const message = buildMessage(overdue);
    postToChat(message);
    Logger.log(`Fetched ${all.length} outstanding invoice(s). ${overdue.length} are overdue.`);
  } catch (err) {
    Logger.log('ERROR: ' + err.message);
    // Notify the chat space if something breaks so it doesn't silently fail
    try {
      postToChat({ text: `⚠️ *Overdue invoice bot error (${new Date().toDateString()}):*\n${err.message}` });
    } catch (_) { /* webhook itself failed — nothing more we can do */ }
  }
}

// ─── TRIGGER SETUP ────────────────────────────────────────────────────────────

/**
 * SETUP STEP 6 — Run this ONCE to create the Friday 8 AM recurring trigger.
 *
 * IMPORTANT: Set your project timezone to America/Edmonton FIRST
 * (Project Settings > Time zone), otherwise the trigger fires in the wrong timezone.
 */
function setupTrigger() {
  // Remove any existing triggers for this function to avoid duplicates
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'sendOverdueReport')
    .forEach(t => ScriptApp.deleteTrigger(t));

  // Apps Script fires time triggers in the project timezone.
  // atHour(8) = 8:00–9:00 AM window. It will fire somewhere in that hour.
  ScriptApp.newTrigger('sendOverdueReport')
    .timeBased()
    .onWeekDay(ScriptApp.WeekDay.FRIDAY)
    .atHour(8)
    .create();

  Logger.log('✅ Trigger created: sendOverdueReport fires every Friday 8–9 AM Mountain Time.');
}

/**
 * Shows all current triggers — useful for debugging.
 */
function listTriggers() {
  ScriptApp.getProjectTriggers().forEach(t => {
    Logger.log(`${t.getHandlerFunction()} | ${t.getEventType()} | ${t.getTriggerSource()}`);
  });
}