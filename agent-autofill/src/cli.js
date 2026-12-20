// agent-autofill CLI for the user (and CI). Not exposed to agents as a tool.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectedProfiles } from './channels/extension.js';
import { addGrant, cardGrantProblem, isWildcard, loadPolicy, normalizeOrigin, parsePattern, pruneExpired, updatePolicy, vaultName } from './policy.js';
import { HOME, NATIVE_HOST_NAME, POLICY_PATH, RUN_DIR } from './paths.js';
import { openVault } from './vaults/index.js';
import { maskCodes, normDomain, openMail, trustReason } from './mail.js';
import { copyLatestCodes, DEFAULT_FIELD, rules as vaultCopyRules } from './vault-copy.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT_DIR = path.join(REPO, 'extension');
const BROWSER_DIRS = {
  chrome: 'Google/Chrome',
  'chrome-beta': 'Google/Chrome Beta',
  chromium: 'Chromium',
  brave: 'BraveSoftware/Brave-Browser',
  edge: 'Microsoft Edge',
};

export function extensionId() {
  const { key } = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8'));
  const hash = crypto.createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex').slice(0, 32);
  return [...hash].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

function flags(args) {
  const out = { _: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=');
      out[k] = v ?? (args[i + 1] && !args[i + 1].startsWith('--') ? args[++i] : true);
    } else out._.push(a);
  }
  return out;
}

// A stable node path: the first `node` on PATH as-is (e.g. /opt/homebrew/bin/node), not the
// versioned target it links to, so upgrading Node doesn't break the native host.
function nodePath() {
  if (process.env.AGENT_AUTOFILL_NODE) return process.env.AGENT_AUTOFILL_NODE;
  for (const dir of (process.env.PATH || '').split(':')) {
    const p = path.join(dir, 'node');
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch {}
  }
  return process.execPath;
}

function install(f) {
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  const wrapper = path.join(HOME, 'native-host.sh');
  fs.writeFileSync(wrapper, `#!/bin/sh\n# Started by the browser for the Agent Autofill extension.\nexport AGENT_AUTOFILL_HOME='${HOME}'\nexec '${nodePath()}' '${path.join(REPO, 'src', 'host.js')}' "$@"\n`, { mode: 0o700 });
  const id = extensionId();
  const manifest = { name: NATIVE_HOST_NAME, description: 'Agent Autofill bridge', path: wrapper, type: 'stdio', allowed_origins: [`chrome-extension://${id}/`] };
  const dirs = f.dir
    ? [f.dir]
    : String(f.browsers || 'chrome').split(',').map((b) => {
      if (!BROWSER_DIRS[b]) throw new Error(`unknown browser ${b} (known: ${Object.keys(BROWSER_DIRS).join(', ')})`);
      return path.join(os.homedir(), 'Library', 'Application Support', BROWSER_DIRS[b], 'NativeMessagingHosts');
    });
  for (const d of dirs) {
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, `${NATIVE_HOST_NAME}.json`), JSON.stringify(manifest, null, 2));
    console.log(`native host registered: ${path.join(d, `${NATIVE_HOST_NAME}.json`)}`);
  }
  if (!f.quiet) {
    console.log(`\nNow load the extension once:\n  1. open chrome://extensions and turn on Developer mode\n  2. Load unpacked -> ${EXT_DIR}\n  3. check the extension ID is ${id}\nThen run: agent-autofill doctor`);
  }
}

async function doctor() {
  let bad = 0;
  const line = (good, msg) => { console.log(`${good ? 'ok  ' : 'FAIL'}  ${msg}`); if (!good) bad++; };
  line(fs.existsSync(POLICY_PATH), `policy file ${POLICY_PATH}`);
  let policy;
  try { policy = loadPolicy(); line(true, `policy parses: ${Object.keys(policy.vaults).length} vault(s), ${policy.grants.length} grant(s)`); } catch (e) { line(false, `policy: ${e.message}`); }
  for (const [name, cfg] of Object.entries(policy?.vaults || {})) {
    try { const v = openVault(name, cfg); const items = await v.list(); line(true, `vault ${name} (${v.scope}): ${items.length} login(s)`); } catch (e) { line(false, `vault ${name}: ${e.message}`); }
  }
  const chromeManifest = path.join(os.homedir(), 'Library', 'Application Support', BROWSER_DIRS.chrome, 'NativeMessagingHosts', `${NATIVE_HOST_NAME}.json`);
  line(fs.existsSync(chromeManifest), `Chrome native host manifest ${chromeManifest}`);
  const profiles = await connectedProfiles();
  if (!profiles.length) line(false, 'Chrome extension is not connected: open Chrome with the Agent Autofill extension enabled');
  for (const p of profiles) line(true, `Chrome profile ${p.profile} connected (extension v${p.version}, id ${extensionId()})`);
  process.exitCode = bad ? 1 : 0;
}

async function allow(f) {
  // `allow --email atlassian.com https://…`: the parser reads the sender as --email's value.
  if (typeof f.email === 'string') f._.unshift(f.email);
  const [login, ...origins] = f._;
  if (!login || !origins.length) throw new Error('usage: agent-autofill allow <login|*> <origin...> [--signup | --details | --card | --email] [--frame origin,...] [--submit | --no-submit] [--visible-secrets] [--vault name] [--hours n]   (--email: the first argument is a sender domain whose emailed codes may be typed into those sites; --signup / --details: the item is an identity, for fill_signup / fill_details; --card: a payment card, exact sites only, no submit unless --submit; --frame: iframes on the site that hold the fields; --visible-secrets: hidden custom fields may go into visible text inputs)');
  if (f.email) {
    // agent-autofill allow --email <sender domain> <origin...>: emailed codes from that sender may be typed there.
    const sender = normDomain(login);
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(sender)) throw new Error('--email takes a sender domain, e.g. atlassian.com');
    const pats = origins.map((o) => (isWildcard(o) ? o : normalizeOrigin(o)));
    pats.forEach(parsePattern);
    await updatePolicy((fresh) => {
      pruneExpired(fresh);
      addGrant(fresh, { kind: 'email', vault: 'mail', item: sender, item_name: sender, origins: pats, allow_submit: !f['no-submit'],
        ...(f.hours && { expires_at: new Date(Date.now() + Number(f.hours) * 3600_000).toISOString() }), approved_at: new Date().toISOString(), approved_via: 'cli' });
    });
    console.log(`approved email codes from ${sender} for ${pats.join(', ')}${f['no-submit'] ? ' [no submit]' : ''}`);
    return;
  }
  const kind = f.card ? 'card' : f.details ? 'identity' : f.signup ? 'signup' : 'login';
  const word = { login: 'login', signup: 'identity', identity: 'identity', card: 'card' }[kind];
  const policy = loadPolicy();
  const vName = vaultName(policy, f.vault);
  const v = openVault(vName, policy.vaults[vName]);
  const item = login === '*' ? null : word === 'identity' ? await v.findIdentity?.(login) : kind === 'card' ? await v.findCard?.(login) : await v.find(login);
  if (login !== '*' && !item) throw new Error(`${word} "${login}" not found in vault ${vName} (${v.scope})`);
  const pats = origins.map((o) => (isWildcard(o) ? o : normalizeOrigin(o)));
  pats.forEach(parsePattern);
  const frames = f.frame ? String(f.frame).split(',').map((o) => { if (isWildcard(o)) throw new Error('--frame takes exact origins'); return normalizeOrigin(o); }) : [];
  if (frames.length && !['identity', 'card'].includes(kind)) throw new Error('--frame only applies with --details or --card');
  if (kind === 'card') { const problem = cardGrantProblem({ item: item ? item.id : '*', origins: pats }); if (problem) throw new Error(problem); }
  const allowSubmit = kind === 'card' ? Boolean(f.submit) : !f['no-submit'];
  await updatePolicy((fresh) => {
  pruneExpired(fresh);
  addGrant(fresh, {
    ...(kind !== 'login' && { kind }),
    ...(frames.length && { frame_origins: frames }),
    ...(f['visible-secrets'] && { allow_visible_secrets: true }),
    vault: vName,
    item: item ? item.id : '*',
    item_name: item ? item.name : `ALL (${v.scope})`,
    origins: pats,
    allow_submit: allowSubmit,
    ...(f.hours && { expires_at: new Date(Date.now() + Number(f.hours) * 3600_000).toISOString() }),
    approved_at: new Date().toISOString(),
    approved_via: 'cli',
  });
  });
  const what = { login: '', signup: 'signing up with ', identity: 'filling details of ', card: 'filling card ' }[kind];
  console.log(`approved ${what}${item ? item.name : `ALL ${word === 'identity' ? 'identities' : 'logins'}`} for ${pats.join(', ')}${frames.length ? ` (frames: ${frames.join(', ')})` : ''}${allowSubmit ? '' : ' [no submit]'}${pats.includes('*') ? '  (WARNING: any site)' : ''}`);
}

async function revoke(f) {
  const [login, origin] = f._;
  if (!login) throw new Error('usage: agent-autofill revoke <login|id|*> [origin-pattern]');
  let changed = false;
  await updatePolicy((policy) => {
  const before = JSON.stringify(policy.grants);
  policy.grants = policy.grants
    .map((g) => {
      if (g.item !== login && g.item_name !== login) return g;
      if (!origin) return null;
      return { ...g, origins: g.origins.filter((o) => o !== origin && o !== (isWildcard(origin) ? origin : normalizeOrigin(origin))) };
    })
    .filter((g) => g && g.origins.length);
  changed = JSON.stringify(policy.grants) !== before;
  return changed;
  });
  console.log(changed ? 'revoked' : 'nothing matched');
}

function list() {
  const policy = loadPolicy();
  if (!policy.grants.length) return console.log(`no approvals yet (${POLICY_PATH})`);
  for (const g of policy.grants) {
    console.log(`${(g.kind || 'login').padEnd(8)}  ${g.vault}  ${g.item_name || g.item}  ->  ${g.origins.join(', ')}${g.frame_origins ? `  [frames ${g.frame_origins.join(', ')}]` : ''}${g.allow_submit ? '' : '  [no submit]'}${g.allow_visible_secrets ? '  [visible secrets]' : ''}${g.expires_at ? `  [until ${g.expires_at}]` : ''}`);
  }
}

// ---- mail: the user's address for verification-code emails ----
const FORWARD_GUIDE = (addr) => `
Forward verification emails to ${addr}

Gmail (web):
  1. Settings (gear) > See all settings > Forwarding and POP/IMAP > Add a forwarding address: ${addr}
  2. Gmail sends a confirmation code there. Run \`agent-autofill mail confirm-gmail\` and enter the code it shows.
  3. Do NOT turn on "Forward a copy of incoming mail" (that forwards everything). Instead create a filter:
     Search options > From: the services you want (e.g. atlassian.com OR id.atlassian.com),
     or Has the words: "verification code" > Create filter > Forward it to: ${addr}

Outlook / Microsoft 365 (web):
  1. Settings > Mail > Rules > Add new rule. Condition: Subject includes code, verif, OTP, one-time, passcode,
     sign in (or From: the services you want). Action: Redirect to ${addr}
     Use Redirect, not Forward: Forward re-sends the email from you, which drops the sender's signature, so the
     code would be ignored. The email stays in your inbox either way.
  2. Microsoft 365 blocks forwarding outside your organization by default. An admin allows it only to this domain:
     Exchange admin center > Remote domains > add ${addr.split('@')[1]} (Allow automatic forwarding), set the
     Default (*) entry to not allow automatic forwarding, then Microsoft Defender > Anti-spam > outbound policy
     (Default) > Automatic forwarding rules: On.

Then register the mailbox you forward from, so its forwarded mail is trusted (it proves the code reached you):
  agent-autofill mail trust-forwarder <your domain | your address>   e.g. example.com, or you@gmail.com for Gmail

You can also enter ${addr} directly in sign-up forms. Only mail signed by the real sender is ever used.
`;

async function mail(f) {
  const [sub, ...args] = f._;
  const policy = loadPolicy();
  const m = await openMail(policy);
  if (sub === 'create') {
    if (m.cfg.address && !f.replace) throw new Error(`you already have ${m.email()}; pass --replace to make a new one (the old address stops working)`);
    const local = await m.store.createAccount({ label: f.label || os.userInfo().username });
    if (m.cfg.address && f.replace) await m.store.deleteAccount(m.cfg.address);
    await updatePolicy((p) => { p.mail = { ...p.mail, address: local }; });
    console.log(`Your address: ${local}@${m.cfg.domain}\n${FORWARD_GUIDE(`${local}@${m.cfg.domain}`)}`);
  } else if (sub === 'address' || sub === 'setup') {
    if (!m.cfg.address) throw new Error('no address yet: run `agent-autofill mail create --label <name>`');
    const acct = await m.store.getAccount(m.cfg.address);
    if (!acct) throw new Error(`${m.email()} is not active on the server (deleted?); run \`agent-autofill mail create --replace\``);
    console.log(sub === 'address' ? m.email() : FORWARD_GUIDE(m.email()));
  } else if (sub === 'list') {
    const msgs = await m.store.messages({ since: Date.now() - (Number(f.hours) || 24) * 3600_000 });
    for (const x of msgs) console.log(`${new Date(x.receivedAt).toISOString()}  ${x.fromDomain.padEnd(28)} ${(trustReason(x) || 'NOT TRUSTED').padEnd(28)}  ${x.codes.length ? 'code' : '    '} ${x.links.length ? 'link' : '    '}  ${maskCodes(x.subject, x.codes)}`);
    if (!msgs.length) console.log('(no mail in that window)');
  } else if (sub === 'confirm-gmail') {
    // Gmail's forwarding confirmation, signed by Google. The one time a code is shown, to the user.
    const until = Date.now() + (Number(f.wait) || 300) * 1000;
    console.log(`Waiting for Gmail's forwarding confirmation at ${m.email()} (up to ${Math.round((until - Date.now()) / 1000)}s)...`);
    for (;;) {
      const msgs = await m.store.messages({ since: Date.now() - 30 * 60_000 });
      const hit = msgs.find((x) => normDomain(x.fromDomain) === 'google.com' && x.fromAligned && x.signedBy.includes('google.com') && /forward/i.test(x.subject) && x.codes.length);
      if (hit) { console.log(`Gmail confirmation code: ${hit.codes[0]}  (received ${new Date(hit.receivedAt).toISOString()})`); break; }
      if (Date.now() > until) throw new Error('no confirmation arrived; check the address you added in Gmail');
      await new Promise((r) => setTimeout(r, 3000));
    }
  } else if (sub === 'forwarders' || sub === 'trust-forwarder' || sub === 'untrust-forwarder') {
    // Mailboxes that rebuild messages when redirecting (Outlook / Microsoft 365) drop the sender's DKIM
    // signature; for your own mailbox domain, the provider's recorded checks are accepted instead.
    if (!m.cfg.address) throw new Error('no address yet: run `agent-autofill mail create --label <name>`');
    const acct = await m.store.getAccount(m.cfg.address);
    if (!acct) throw new Error(`${m.email()} is not active on the server`);
    let list = acct.forwarders || [];
    if (sub !== 'forwarders') {
      // Your own domain (example.com), or on a shared provider your exact address (you@gmail.com).
      const raw = String(args[0] || '').trim().toLowerCase();
      const entry = raw.includes('@') ? raw : normDomain(raw);
      const domainPart = entry.split('@').pop();
      if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domainPart) || (entry.includes('@') && !/^[a-z0-9._%+-]+@/.test(entry))) {
        throw new Error(`usage: agent-autofill mail ${sub} <your domain (example.com) | your address on a shared provider (you@gmail.com)>`);
      }
      const SHARED = ['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com', 'icloud.com', 'me.com', 'aol.com', 'proton.me', 'protonmail.com', 'gmx.com', 'zoho.com'];
      if (sub === 'trust-forwarder' && !entry.includes('@') && SHARED.includes(entry)) {
        throw new Error(`${entry} is shared by everyone who uses it; give your own address instead, e.g. you@${entry}`);
      }
      list = list.filter((x) => x.split('|')[0] !== entry);
      if (sub === 'trust-forwarder') list.push(entry);
      await m.store.setForwarders(m.cfg.address, list);
    }
    console.log(list.length ? list.map((x) => x.split('|')[0]).join('\n') : '(no trusted forwarders)');
  } else if (sub === 'webhook') {
    // POST trusted codes to your own HTTPS endpoint (n8n, a script, another service).
    if (!m.cfg.address) throw new Error('no address yet: run `agent-autofill mail create --label <name>`');
    const [action, url] = args;
    if (action === 'set') {
      if (!/^https:\/\/[^\s]+$/i.test(url || '')) throw new Error('usage: agent-autofill mail webhook set <https://your-endpoint>');
      const secret = crypto.randomBytes(32).toString('hex');
      await m.store.setWebhook(m.cfg.address, url, secret);
      console.log(`Webhook set: ${url}\nSigning secret (shown once; keep it with your endpoint):\n${secret}\n\nEach request: header X-Agent-Mail-Signature: sha256=HMAC-SHA256(secret, "<X-Agent-Mail-Timestamp>.<body>").`);
    } else if (action === 'remove') {
      await m.store.setWebhook(m.cfg.address, null);
      console.log('Webhook removed.');
    } else if (action === 'test') {
      const acct = await m.store.getAccount(m.cfg.address);
      if (!acct?.webhook_url) throw new Error('no webhook set');
      const body = JSON.stringify({ event: 'email.code', test: true, address: m.email(), received_at: new Date().toISOString(), from: 'no-reply@example.com', from_domain: 'example.com', trusted: 'test', subject: 'Test: 123456 is your code', codes: ['123456'], links: [] });
      const ts = Math.floor(Date.now() / 1000);
      const sig = `sha256=${crypto.createHmac('sha256', acct.webhook_secret).update(`${ts}.${body}`).digest('hex')}`;
      const r = await fetch(acct.webhook_url, { method: 'POST', body, headers: { 'content-type': 'application/json', 'user-agent': 'agent-mail-webhook', 'x-agent-mail-timestamp': String(ts), 'x-agent-mail-signature': sig } });
      console.log(`Sent a test event to ${acct.webhook_url}: HTTP ${r.status}`);
    } else {
      const acct = await m.store.getAccount(m.cfg.address);
      console.log(acct?.webhook_url ? `Webhook: ${acct.webhook_url}` : '(no webhook)');
      console.log('usage: agent-autofill mail webhook <set <https-url> | test | remove>');
    }
  } else if (sub === 'vault-copy') {
    const [action, from, item] = args;
    if (action === 'add') {
      if (!from || !item) throw new Error(`usage: agent-autofill mail vault-copy add <sender domain> <vault login name> [--create [--site https://…]] [--field "${DEFAULT_FIELD}"] [--clear-after minutes (default 10, 0 = never)] [--vault name]`);
      const v = openVault(vaultName(policy, f.vault), policy.vaults[vaultName(policy, f.vault)]);
      let found = await v.find(item);
      if (!found && f.create) {
        // A new login item for the codes, with the service's site so the Bitwarden extension shows it there.
        const site = f.site ? String(f.site) : `https://${normDomain(from)}`;
        const saved = await v.saveField({ create: true, item_type: 'login', item_name: item, uris: [site], field_kind: 'custom', field_name: f.field ? String(f.field) : DEFAULT_FIELD, field_type: 'text', value: '-', overwrite: true });
        found = { name: saved.name, id: saved.id };
      }
      if (!found) throw new Error(`login "${item}" is not in the vault scope (${v.scope}); pass --create [--site https://…] to make it`);
      await updatePolicy((p) => {
        p.mail.vault_copy = (p.mail.vault_copy || []).filter((r) => normDomain(r.from) !== normDomain(from));
        p.mail.vault_copy.push({ from: normDomain(from), item: found.name, ...(f.field && { field: String(f.field) }), ...(f.vault && { vault: String(f.vault) }), ...(f['clear-after'] != null && { clear_after_minutes: Number(f['clear-after']) }) });
      });
      console.log(`Codes from ${normDomain(from)} will be copied to "${found.name}" > ${f.field || DEFAULT_FIELD}. Run it with: agent-autofill mail vault-copy run --watch (or install-agent)`);
    } else if (action === 'remove') {
      await updatePolicy((p) => { p.mail.vault_copy = (p.mail.vault_copy || []).filter((r) => normDomain(r.from) !== normDomain(from)); });
      console.log(`No longer copying codes from ${normDomain(from)}.`);
    } else if (action === 'run') {
      const openVaultFor = (name) => { const n = vaultName(policy, name); return openVault(n, policy.vaults[n]); };
      const once = async () => {
        const fresh = loadPolicy();
        await copyLatestCodes({ policy: fresh, store: m.store, openVaultFor, log: (d) => console.log(d.cleared
          ? `${new Date().toISOString()} cleared "${d.item}" > ${d.field} (the ${d.from} code has probably expired)`
          : `${new Date().toISOString()} copied the ${d.from} code from ${d.email_received_at} to "${d.item}" > ${d.field}`) });
      };
      if (!f.watch) { await once(); return; }
      const every = Math.max(Number(f.interval) || 10, 5) * 1000;
      console.log(`Watching for codes every ${every / 1000}s (Ctrl-C to stop)...`);
      for (;;) { try { await once(); } catch (e) { console.error(`${new Date().toISOString()} ${e.message}`); } await new Promise((r) => setTimeout(r, every)); }
    } else if (action === 'install-agent' || action === 'uninstall-agent') {
      const label = 'solutions.nyo.agent-autofill.vault-copy';
      const plist = path.join(os.homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
      const { execFileSync } = await import('node:child_process');
      try { execFileSync('/bin/launchctl', ['bootout', `gui/${process.getuid()}`, plist], { stdio: 'ignore' }); } catch {}
      if (action === 'uninstall-agent') { fs.rmSync(plist, { force: true }); console.log('Stopped and removed the vault-copy agent.'); return; }
      const log = path.join(HOME, 'vault-copy.log');
      fs.writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array><string>${nodePath()}</string><string>${path.join(REPO, 'src', 'cli.js')}</string><string>mail</string><string>vault-copy</string><string>run</string><string>--watch</string></array>
  <key>EnvironmentVariables</key><dict><key>AGENT_AUTOFILL_HOME</key><string>${HOME}</string><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string></dict>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${log}</string><key>StandardErrorPath</key><string>${log}</string>
</dict></plist>
`);
      execFileSync('/bin/launchctl', ['bootstrap', `gui/${process.getuid()}`, plist]);
      console.log(`Installed and started (runs at login). Log: ${log}`);
    } else {
      const list = vaultCopyRules(policy);
      console.log(list.length ? list.map((r) => `${r.from}  ->  "${r.item}" > ${r.field}${r.vault ? `  (vault ${r.vault})` : ''}`).join('\n') : '(no vault copies)');
      console.log('usage: agent-autofill mail vault-copy <add <sender> <login> [--field name] | remove <sender> | run [--watch] | install-agent | uninstall-agent>');
    }
  } else if (sub === 'delete') {
    if (!m.cfg.address) throw new Error('no address to delete');
    await m.store.deleteAccount(m.cfg.address);
    await updatePolicy((p) => { delete p.mail.address; });
    console.log(`Deleted ${m.email()}: mail to it is now dropped.`);
  } else {
    console.log(`usage: agent-autofill mail <create [--label name] [--replace] | address | setup | list [--hours n] | confirm-gmail [--wait s]
                          | forwarders | trust-forwarder <domain|address> | untrust-forwarder <domain|address>
                          | webhook <set <https-url> | test | remove> | vault-copy <add | remove | run [--watch] | install-agent> | delete>

Needs a mail section in ${POLICY_PATH}, e.g.
  mail:
    domain: in.example.com   # the AgentMail stack's receiving domain
    region: us-east-1        # optional
    profile: default         # optional AWS profile`);
  }
}

const [cmd, ...rest] = process.argv.slice(2);
const f = flags(rest);
const cmds = { install, doctor, allow, revoke, list, mail, 'extension-id': () => console.log(extensionId()), paths: () => console.log({ HOME, POLICY_PATH, RUN_DIR, EXT_DIR }) };
if (!cmds[cmd]) {
  console.log('usage: agent-autofill <install [--browsers chrome,chromium,brave,edge] | doctor | list | allow <login|*> <origin...> | revoke <login> [origin] | mail <create|address|setup|list|confirm-gmail|delete> | extension-id | paths>');
  process.exitCode = cmd ? 1 : 0;
} else {
  try { await cmds[cmd](f); } catch (e) { console.error(`error: ${e.message}`); process.exitCode = 1; }
}
