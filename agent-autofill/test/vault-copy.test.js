// The latest trusted code from a sender is copied into a vault login's text field, once per email.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { copyLatestCodes } from '../src/vault-copy.js';

const msg = (o) => ({ id: o.id, receivedAt: o.at, fromDomain: o.from || 'id.shop.example', codes: [o.code], links: [], signedBy: [], fromAligned: false, ...(o.trusted !== false && { trustedVia: 'nyo.example' }) });

test('copies the newest trusted code into a text field, once per email', async () => {
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-vc-')), 'state.json');
  let msgs = [msg({ id: 'a', at: 1000, code: '111111' }), msg({ id: 'f', at: 3000, code: '999999', trusted: false })];
  const saves = [];
  const store = { messages: async () => [...msgs].sort((x, y) => y.receivedAt - x.receivedAt) };
  const vault = { saveField: async (a) => { saves.push(a); return { name: 'Shop', id: 'i1', outcome: 'replaced' }; } };
  const policy = { mail: { vault_copy: [{ from: 'shop.example', item: 'Shop', clear_after_minutes: 0 }] } };
  const run = () => copyLatestCodes({ policy, store, openVaultFor: async () => vault, since: 0, stateFile });

  const first = await run();
  assert.equal(saves.length, 1);
  assert.deepEqual({ ...saves[0] }, { create: false, item: 'Shop', field_kind: 'custom', field_name: 'Latest email code', field_type: 'text', value: '111111', overwrite: true });
  assert.ok(!JSON.stringify(first).includes('111111'), 'results never contain the code');

  await run();
  assert.equal(saves.length, 1, 'the same email is not copied twice; the untrusted newer one is ignored');

  msgs = [msg({ id: 'b', at: 2000, code: '222222' }), ...msgs];
  await run();
  assert.equal(saves.at(-1).value, '222222');
});

test('no rules, no work', async () => {
  assert.deepEqual(await copyLatestCodes({ policy: { mail: {} }, store: { messages: async () => { throw new Error('should not read'); } }, openVaultFor: async () => ({}) }), []);
});

test('the field is blanked once the code has probably expired, and refilled by the next email', async () => {
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-vc-')), 'state.json');
  let msgs = [msg({ id: 'a', at: 1_000_000, code: '111111' })];
  const saves = [];
  const store = { messages: async () => [...msgs].sort((x, y) => y.receivedAt - x.receivedAt) };
  const vault = { saveField: async (a) => { saves.push(a.value); return { name: 'Shop', id: 'i1', outcome: 'replaced' }; } };
  const policy = { mail: { vault_copy: [{ from: 'shop.example', item: 'Shop', clear_after_minutes: 10 }] } };
  const run = (now) => copyLatestCodes({ policy, store, openVaultFor: async () => vault, since: 0, stateFile, now });
  await run(1_000_000 + 60_000);
  await run(1_000_000 + 5 * 60_000);
  assert.deepEqual(saves, ['111111'], 'still fresh at 5 minutes');
  await run(1_000_000 + 11 * 60_000);
  await run(1_000_000 + 12 * 60_000);
  assert.deepEqual(saves, ['111111', ''], 'blanked once after 10 minutes');
  msgs = [msg({ id: 'b', at: 1_000_000 + 13 * 60_000, code: '222222' }), ...msgs];
  await run(1_000_000 + 13 * 60_000 + 5_000);
  assert.deepEqual(saves, ['111111', '', '222222'], 'a new email fills it again');
});
