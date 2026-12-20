// fill_email_code end to end: real MCP server over stdio, a file-backed mail store (the
// shape the AgentMail table holds), Playwright's Chromium over CDP, local code pages.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { maskCodes, verifiedFrom } from '../src/mail.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PW = path.join(os.homedir(), 'Library/Caches/ms-playwright');
const chromium = fs.existsSync(PW) && fs.readdirSync(PW).filter((d) => /^chromium-\d+$/.test(d)).sort()
  .map((d) => path.join(PW, d, 'chrome-mac/Chromium.app/Contents/MacOS/Chromium')).find(fs.existsSync);

const page = (b) => `<!doctype html><meta charset=utf-8><title>t</title>${b}`;
const ONE = page('<form><label for=c>Verification code</label><input id=c name=c inputmode=numeric><button>Verify</button></form>');
const SPLIT = page(`<form><div class=boxes>${[1, 2, 3, 4, 5, 6].map((i) => `<input id=d${i} maxlength=1 inputmode=numeric>`).join('')}</div><button>Go</button></form>`);

const msg = (o) => ({ id: o.id, receivedAt: Date.now() - (o.ago || 0), from: `no-reply@${o.domain || 'id.shop.example'}`, fromDomain: o.domain || 'id.shop.example',
  subject: o.subject || `${o.code} is your code`, signedBy: o.signed === false ? [] : [o.signer || 'shop.example'], fromAligned: o.signed !== false, codes: [o.code], links: [] });

test('verifiedFrom: forwarded by the user\'s mailbox, or signed by the sender', () => {
  assert.equal(verifiedFrom({ ...msg({ code: '1', signed: false }), trustedVia: 'nyo.example' }, 'shop.example'), true, 'forwarded by the user');
  assert.equal(verifiedFrom({ ...msg({ code: '1', signed: false, domain: 'other.example' }), trustedVia: 'nyo.example' }, 'shop.example'), false, 'still must be from the asked sender');
  assert.equal(verifiedFrom(msg({ code: '1', signer: 'shop.example' }), 'shop.example'), true);
  assert.equal(verifiedFrom(msg({ code: '1', signed: false }), 'shop.example'), false);
  assert.equal(verifiedFrom(msg({ code: '1', domain: 'evil.example', signer: 'evil.example' }), 'shop.example'), false);
  assert.equal(verifiedFrom({ ...msg({ code: '1', signer: 'sendgrid.net' }), fromAligned: false }, 'shop.example'), false);
  assert.equal(maskCodes('482913 is your code', ['482913']), '•••••• is your code');
});

async function launch(dir) {
  const proc = spawn(chromium, [`--user-data-dir=${dir}`, '--headless=new', '--remote-debugging-port=0', '--no-first-run', 'about:blank'], { stdio: 'ignore' });
  const f = path.join(dir, 'DevToolsActivePort');
  for (let i = 0; i < 100 && !fs.existsSync(f); i++) await new Promise((r) => setTimeout(r, 100));
  return { proc, endpoint: `http://127.0.0.1:${fs.readFileSync(f, 'utf8').split('\n')[0]}` };
}
async function evalIn(endpoint, urlPart, expr) {
  const t = (await (await fetch(`${endpoint}/json/list`)).json()).find((x) => x.type === 'page' && x.url.includes(urlPart));
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  const v = await new Promise((r) => { ws.onmessage = (e) => r(JSON.parse(e.data).result?.result?.value); ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true } })); });
  ws.close();
  return v;
}
async function open(endpoint, url) {
  await fetch(`${endpoint}/json/new?${encodeURI(url)}`, { method: 'PUT' });
  for (let i = 0; i < 50; i++) { if ((await evalIn(endpoint, url, 'document.readyState').catch(() => '')) === 'complete') return; await new Promise((r) => setTimeout(r, 100)); }
}

test('fill_email_code', { skip: !chromium && 'Playwright Chromium not installed', timeout: 90_000 }, async (t) => {
  const srv = http.createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end(req.url.startsWith('/split') ? SPLIT : ONE); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aam-'));
  const home = path.join(tmp, 'h');
  const store = path.join(tmp, 'mail.json');
  fs.mkdirSync(home, { recursive: true });
  // An unsigned "shop" email arrives after the real one; only the signed one may be used.
  fs.writeFileSync(store, JSON.stringify([msg({ id: 'real', code: '482913', ago: 20_000 }), msg({ id: 'forged', code: '000000', ago: 5_000, signed: false })]));
  fs.writeFileSync(path.join(home, 'policy.yaml'), `vaults:\n  ci:\n    type: env\nmail:\n  type: file\n  path: ${JSON.stringify(store)}\n  domain: in.example.test\n  address: abcdefgh2345kq\ngrants:\n  - kind: email\n    vault: mail\n    item: shop.example\n    origins: ["http://127.0.0.1:*"]\n`);
  const b = await launch(path.join(tmp, 'chrome'));
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({ command: path.join(REPO, 'bin/agent-autofill-mcp'), env: { ...process.env, AGENT_AUTOFILL_HOME: home, AGENT_AUTOFILL_NO_DIALOG: '1' } }));
  t.after(async () => { await client.close(); b.proc.kill(); srv.close(); });
  const call = async (name, args) => {
    const r = await client.callTool({ name, arguments: args });
    const text = r.content[0].text;
    for (const c of ['482913', '000000', '771204']) assert.ok(!text.includes(c), `${name} leaked a code: ${text}`);
    return { error: r.isError ? text : null, value: r.isError ? null : JSON.parse(text) };
  };

  await t.test('address and listing never show codes', async () => {
    assert.equal((await call('my_email_address', {})).value.address, 'abcdefgh2345kq@in.example.test');
    const { value } = await call('list_email_codes', {});
    assert.deepEqual(value.emails.map((e) => [e.trusted, e.has_code, e.subject]), [[false, true, '•••••• is your code'], ['signed by the sender', true, '•••••• is your code']]);
  });

  await open(b.endpoint, `${base}/one`);
  const target = { type: 'cdp', endpoint: b.endpoint, url_contains: '/one' };

  await t.test('types the signed code, never the forged newer one', async () => {
    const { value, error } = await call('fill_email_code', { from: 'shop.example', target, wait_seconds: 0 });
    assert.equal(error, null);
    assert.deepEqual(value.filled, ['otp']);
    assert.equal(await evalIn(b.endpoint, '/one', 'document.getElementById("c").value'), '482913');
  });

  await t.test('a code is used once; the error names the ignored forgery', async () => {
    const { error } = await call('fill_email_code', { from: 'shop.example', target, wait_seconds: 0 });
    assert.match(error, /no new code from shop\.example.*1 email\(s\) from shop\.example were ignored: not forwarded by your mailbox/);
  });

  await t.test('another sender is not approved for this site', async () => {
    const { error } = await call('fill_email_code', { from: 'other.example', target, wait_seconds: 0 });
    assert.match(error, /codes from other\.example are not approved for http:\/\/127\.0\.0\.1:\d+.*request_authorization with email_from/);
  });

  await t.test('waits for a new email and fills one-digit boxes', async () => {
    await open(b.endpoint, `${base}/split`);
    setTimeout(() => {
      const cur = JSON.parse(fs.readFileSync(store, 'utf8'));
      fs.writeFileSync(store, JSON.stringify([msg({ id: 'second', code: '771204' }), ...cur]));
    }, 1500);
    const { value, error } = await call('fill_email_code', { from: 'shop.example', target: { type: 'cdp', endpoint: b.endpoint, url_contains: '/split' }, wait_seconds: 15 });
    assert.equal(error, null);
    assert.deepEqual(value.filled, ['otp']);
    assert.equal(await evalIn(b.endpoint, '/split', '[...document.querySelectorAll("input")].map((i) => i.value).join("")'), '771204');
  });

  const log = fs.readFileSync(path.join(home, 'audit.log'), 'utf8');
  for (const c of ['482913', '000000', '771204']) assert.ok(!log.includes(c), 'code in audit log');
  assert.match(log, /"action":"email_code".*"result":"filled"/);
});

test('cli: allow --email <sender> <origin> (the documented form)', async () => {
  const { execFileSync } = await import('node:child_process');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aam-cli-'));
  fs.writeFileSync(path.join(home, 'policy.yaml'), 'vaults:\n  ci:\n    type: env\n');
  const out = execFileSync(process.execPath, [path.join(REPO, 'src/cli.js'), 'allow', '--email', 'shop.example', 'https://id.shop.example'], { env: { ...process.env, AGENT_AUTOFILL_HOME: home }, encoding: 'utf8' });
  assert.match(out, /approved email codes from shop\.example for https:\/\/id\.shop\.example/);
  assert.match(fs.readFileSync(path.join(home, 'policy.yaml'), 'utf8'), /kind: email[\s\S]*item: shop\.example/);
});
