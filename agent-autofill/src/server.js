// MCP server exposed to AI agents. Tool results never contain secret values.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { DETAIL_KINDS, fillDetails, fillEmailCode, fillLogin, fillSignup, listEmailCodes, listLogins, myEmailAddress, requestAuthorization, saveFromPage } from './core.js';

const server = new McpServer({ name: 'agent-autofill', version: '0.1.0' });

const ok = (v) => ({ content: [{ type: 'text', text: JSON.stringify(v, null, 2) }] });
// AGENT_AUTOFILL_DEBUG=1 adds the stack trace (no secret values are ever in errors).
const fail = (e) => ({ isError: true, content: [{ type: 'text', text: process.env.AGENT_AUTOFILL_DEBUG && e?.stack ? e.stack : String(e?.message || e) }] });
const wrap = (fn) => async (args) => { try { return ok(await fn(args)); } catch (e) { return fail(e); } };

server.registerTool('list_logins', {
  title: 'List vault logins',
  description:
    "List the vault logins (for fill_login), identities (for fill_signup and fill_details) and payment cards (for fill_details, when the user enabled cards), with the sites the user has approved each one for. Returns names, sites, card brands and which fields exist only, never usernames, passwords, codes, card numbers or personal details.",
  inputSchema: {},
}, wrap(() => listLogins()));

server.registerTool('request_authorization', {
  title: 'Ask the user to approve a login for a site',
  description:
    "Ask the user to approve using a vault login (to sign in), an identity (to sign up, or to fill contact / address details) or a payment card (to fill a checkout form) on one or more sites. A dialog appears on the user's screen; their answer is saved to their allow-list. Only the user can approve: you cannot answer the dialog, and the result tells you what they chose. " +
    'Pass exactly one of login, identity, card or email_from. email_from (a sender domain such as atlassian.com) approves typing that sender\'s emailed verification codes (fill_email_code) into the given sites. Origins are exact (https://app.example.com) or wildcards: "https://*.example.com", "http://localhost:*", "https://*", or "*" for any site. "*" as login or identity asks for all of them in the vault scope. ' +
    'Cards: one named card and exact sites only (no wildcards), allow_submit defaults to false; if the card form sits in a payment provider\'s iframe (e.g. https://js.stripe.com), list that frame\'s origin in frame_origins. Request the narrowest scope that does the job. If denied, do not ask again unless the user tells you to.',
  inputSchema: {
    login: z.string().optional().describe('Login name or id from list_logins, or "*" for all (to sign in)'),
    identity: z.string().optional().describe('Identity name or id from list_logins, or "*" for all (to sign up, or fill details)'),
    identity_use: z.enum(['signup', 'details']).optional().describe('With identity: "signup" (fill_signup, default) or "details" (fill_details: contact / shipping / billing forms)'),
    card: z.string().optional().describe('Payment card name or id from list_logins (to fill a checkout form)'),
    email_from: z.string().optional().describe('Sender domain whose emailed verification codes may be typed into the sites (fill_email_code), e.g. atlassian.com'),
    frame_origins: z.array(z.string()).optional().describe('Exact origins of iframes on the site that hold the form fields, e.g. a payment provider\'s card frame (identity details and cards only)'),
    origins: z.array(z.string()).min(1).describe('Sites to approve (origin, URL or wildcard pattern)'),
    allow_submit: z.boolean().optional().describe('Allow the fill tool to submit the form (default true; false for cards, where submitting can pay)'),
    allow_visible_secrets: z.boolean().optional().describe('Ask to let hidden custom fields (API keys, secrets) go into visible text inputs, for sites whose key boxes are plain text (default false)'),
    reason: z.string().optional().describe('Short reason shown to the user'),
    vault: z.string().optional().describe('Vault name if more than one is configured'),
  },
}, wrap((a) => requestAuthorization(a)));

const TARGET = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('chrome'),
    tab_id: z.number().int().optional().describe('Tab id from your browser tool (default: the active tab)'),
    url_contains: z.string().optional().describe('Or: the open tab whose URL contains this text'),
    profile: z.string().optional().describe('Chrome profile id from an earlier result, when several profiles are connected'),
  }).describe("The user's Chrome, through the Agent Autofill extension"),
  z.object({
    type: z.literal('cdp'),
    endpoint: z.string().describe('DevTools endpoint of a Chromium started by automation, e.g. http://127.0.0.1:9222 (host must be in cdp.allowed_hosts)'),
    target_id: z.string().optional().describe('Page target id (default: the only page, or the one matching url_contains)'),
    url_contains: z.string().optional().describe('Or: the page whose URL contains this text'),
  }).describe('A Chromium controlled by Playwright, Puppeteer or --remote-debugging-port'),
]).describe('Where the page is: { type: "chrome", tab_id } or { type: "cdp", endpoint, target_id }');
const selector = z.string().describe('CSS selector, XPath (starts with / or "xpath="), or "auto" to detect');
server.registerTool('fill_login', {
  title: 'Fill a login form from the vault',
  description:
    "Fill a sign-in form with a login the user approved for this site. The tool reads the secret from the vault and types it into the page itself; you only get back which fields were filled. It checks the page's real origin with the browser and refuses if the login is not approved there (then use request_authorization). " +
    "target.type 'chrome' = the user's Chrome through the Agent Autofill extension (tab_id from your browser tool, or url_contains, default the active tab; with several Chrome profiles the tool finds the profile that has the tab, and asks for target.profile only if it is ambiguous); 'cdp' = a Chromium started by automation, at a local DevTools endpoint such as http://127.0.0.1:9222. " +
    'fields defaults to username + password, auto-detected (or nothing, when only custom is given). For a one-time-code page pass only { "totp": "auto" }. ' +
    'custom fills the login\'s custom vault fields by name (list_logins shows names and types): text fields go into text inputs or textareas, boolean fields set checkboxes, hidden fields (API keys, secrets) only go into password-type inputs unless the user approved visible secrets for this site. Passwords only go into password-type inputs.',
  inputSchema: {
    login: z.string().describe('Login name or id from list_logins'),
    target: TARGET,
    fields: z.object({ username: selector.optional(), password: selector.optional(), totp: selector.optional() }).optional(),
    custom: z.record(z.string(), selector).optional().describe('Custom vault fields to fill: { "<field name from list_logins>": selector or "auto" } (e.g. API key, client secret, account id)'),
    submit: z.union([z.boolean(), z.string()]).optional().describe('true = submit the form, or a selector of the button to click'),
    vault: z.string().optional(),
  },
}, wrap((a) => fillLogin(a)));

const SIGNUP_FIELDS = ['first_name', 'last_name', 'full_name', 'email', 'username', 'phone', 'company', 'country', 'address1', 'address2', 'city', 'state', 'postal_code', 'password', 'password_confirm'];
server.registerTool('fill_signup', {
  title: 'Fill a sign-up form from a vault identity',
  description:
    "Fill a sign-up / registration form using an identity the user approved for this site. The tool types the identity's details (name, email, username, phone, company, address) and the account password into the page itself; you only get back which fields were filled and the name of the vault login holding the new password. " +
    'credentials "generate" (default) creates a strong password and saves it to the vault as a new login BEFORE filling, and approves that login for this site so you can sign in later with fill_login. credentials { login } reuses an existing vault login that is approved for this site. ' +
    "Without fields, everything the identity has is auto-detected and filled; fields the form lacks are listed as skipped. Pass fields (kind -> CSS / XPath / \"auto\") to target specific inputs. Never checks terms or consent boxes: that is the user's decision. Same target options as fill_login. Refuses unless the page's real origin is approved for signing up with this identity (use request_authorization with identity).",
  inputSchema: {
    identity: z.string().describe('Identity name or id from list_logins'),
    target: TARGET,
    credentials: z.union([z.literal('generate'), z.object({ login: z.string() })]).optional(),
    password_rules: z.object({
      length: z.number().int().min(12).max(128).optional(),
      digits: z.boolean().optional(),
      symbols: z.boolean().optional(),
      symbol_set: z.string().optional().describe('Allowed symbols if the site restricts them'),
    }).optional().describe('For generated passwords (default 20 chars, upper/lower/digits/symbols)'),
    login_name: z.string().optional().describe('Name for the new vault login (default: the site host)'),
    fields: z.object(Object.fromEntries(SIGNUP_FIELDS.map((f) => [f, selector.optional()]))).optional(),
    submit: z.union([z.boolean(), z.string()]).optional().describe('true = submit the form, or a selector of the button to click'),
    vault: z.string().optional(),
  },
}, wrap((a) => fillSignup(a)));

server.registerTool('fill_details', {
  title: 'Fill contact, address or payment card details from the vault',
  description:
    "Fill a form (checkout, shipping, billing, contact, profile) with an identity's details and/or a payment card the user approved for this site. The tool types the values into the page itself; you only get back which fields were filled, and never the card number, code or personal details. " +
    'Pass identity, card, or both. Without fields, everything available is auto-detected (card fields first) and fields the form lacks are listed as skipped; the identity\'s username is only filled when you name it. ' +
    'Card fields: card_name, card_number, card_exp (one "MM/YY" box), card_exp_month, card_exp_year, card_code. Identity fields: ' + DETAIL_KINDS.filter((k) => !k.startsWith('card_')).join(', ') + '. ' +
    'Card fields inside a payment provider\'s iframe are filled only if the user approved that frame origin (request_authorization frame_origins); filled_in_frames shows which. ' +
    "Never ticks terms or consent boxes. submit needs an approval that allows it; for cards it is off by default because submitting can complete a payment, so normally leave the final pay click to the user. Same target options as fill_login. Refuses unless the page's real origin is approved (request_authorization with identity + identity_use \"details\", or card).",
  inputSchema: {
    identity: z.string().optional().describe('Identity name or id from list_logins'),
    card: z.string().optional().describe('Card name or id from list_logins'),
    target: TARGET,
    fields: z.object(Object.fromEntries(DETAIL_KINDS.map((f) => [f, selector.optional()]))).optional(),
    submit: z.union([z.boolean(), z.string()]).optional().describe('true = submit the form, or a selector of the button to click (only if the approval allows it)'),
    vault: z.string().optional(),
  },
}, wrap((a) => fillDetails(a)));

server.registerTool('save_from_page', {
  title: 'Save a value shown on a page into the vault',
  description:
    'Save a credential the page shows (API key, client secret, account id, generated password, 2FA setup secret) into the vault without it passing through you. ' +
    'You point at the element (XPath, or CSS); the tool checks the page\'s real origin, reads the element inside the page (input/textarea value, otherwise its text, or `attribute` such as data-clipboard-text), and writes it to the vault. You get back only where it was saved. ' +
    'create: true makes a new item named item_name (its website is set to this page\'s origin); create: false adds to an existing item (item = id or exact name from list_logins). ' +
    'field_kind "custom" saves into a custom field named field_name (field_type hidden by default, or text); "username" / "password" / "totp" set the login\'s own fields. ' +
    'If the field already has a different value it is only replaced with overwrite_allowed: true (when omitted, the user\'s configured default applies); a replaced password or hidden value is kept in the item\'s notes. ' +
    'No approval dialog is needed to save. Filling a newly created item later still needs the user\'s approval for the site.',
  inputSchema: {
    target: TARGET.describe('Element locator: where the page is (chrome: tab_id + optional profile; cdp: endpoint + target_id)'),
    xpath: z.string().describe('XPath of the element holding the value (a CSS selector also works)'),
    attribute: z.string().optional().describe('Read this attribute instead of the value/text, e.g. data-clipboard-text on a copy button'),
    create: z.boolean().describe('true: create a new item; false: save into an existing item'),
    item_type: z.enum(['login', 'identity']).optional().describe('Default login'),
    item: z.string().optional().describe('Existing item id or exact name (create: false)'),
    item_name: z.string().optional().describe('Name of the new item (create: true)'),
    field_kind: z.enum(['custom', 'username', 'password', 'totp']).optional().describe('Default custom'),
    field_name: z.string().optional().describe('Custom field name, e.g. "API Key" (field_kind custom)'),
    field_type: z.enum(['hidden', 'text']).optional().describe('Custom field type; default hidden for a new field'),
    overwrite_allowed: z.boolean().optional().describe('Replace an existing different value (default from the user\'s config, normally false)'),
    vault: z.string().optional(),
  },
}, wrap((a) => saveFromPage(a)));

server.registerTool('my_email_address', {
  title: "The user's address for verification-code emails",
  description: 'The email address whose incoming verification codes fill_email_code can read. Use it in sign-up forms that should send codes there, or tell the user to forward verification emails from their own mailbox to it.',
  inputSchema: {},
}, wrap(() => myEmailAddress()));

server.registerTool('list_email_codes', {
  title: 'List recent verification emails (no codes)',
  description: 'Recent emails received at the user\'s verification address: when, sender domain, whether it is trusted (forwarded by the user\'s mailbox, or signed by the sender), the subject with any codes masked, and whether it holds a code or link. Never returns codes or links; use fill_email_code to use one.',
  inputSchema: {
    within: z.string().optional().describe('How far back, e.g. 30m or 2h (default 1h)'),
    from: z.string().optional().describe('Only this sender domain'),
  },
}, wrap((a) => listEmailCodes(a)));

server.registerTool('fill_email_code', {
  title: 'Type an emailed verification code into the page',
  description:
    'Wait for a verification email from a sender and type its code into the page; you only get back that it was filled, never the code. ' +
    'Only trusted emails are used: forwarded by the user\'s own mailbox, or sent straight to the address and signed (DKIM) by the sender\'s domain; a code is used once. ' +
    'Trigger the email first (e.g. click "Send code"), then call this; it waits up to wait_seconds for the email. ' +
    'field "auto" finds the code box, including a row of one-digit boxes. Same target options as fill_login. ' +
    'Refuses unless the user approved this sender\'s codes for the page\'s real origin (request_authorization with email_from).',
  inputSchema: {
    from: z.string().describe('Sender domain, e.g. atlassian.com (subdomains such as id.atlassian.com match)'),
    target: TARGET,
    within: z.string().optional().describe('Only emails received in this window, e.g. 10m (default)'),
    wait_seconds: z.number().int().min(0).max(300).optional().describe('How long to wait for the email to arrive (default 90)'),
    field: selector.optional().describe('Code input: CSS selector, XPath, or "auto" (default)'),
    submit: z.union([z.boolean(), z.string()]).optional().describe('true = submit the form, or a selector of the button to click'),
  },
}, wrap((a) => fillEmailCode(a)));

await server.connect(new StdioServerTransport());
