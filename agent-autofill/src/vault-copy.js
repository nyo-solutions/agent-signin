// Copies the latest trusted email code from a sender into a vault item, so the vault's own apps
// (Bitwarden browser extension, phone app) can show or fill it. Opt-in per sender, runs on this Mac
// (it needs the vault session), never in AWS.
//
// policy.yaml:
//   mail:
//     vault_copy:
//       - from: atlassian.com          # sender domain (subdomains match)
//         item: Atlassian              # vault login name or id (must exist in the vault scope)
//         field: Latest email code     # custom field (text), default "Latest email code"
//         vault: bitwarden             # optional; default vault otherwise
//         clear_after_minutes: 10      # optional; the field is blanked this long after the email (0 = never)
//
// The field is a plain text field and is overwritten with each new email: a short-lived code doesn't need
// the "previous value" history that hidden fields keep. It is blanked once the code has probably expired,
// so it only ever shows a fresh code or nothing. Bitwarden apps show changes after they sync.
import fs from 'node:fs';
import path from 'node:path';
import { withLock } from './lock.js';
import { normDomain, sameOrSub, trustReason } from './mail.js';
import { RUN_DIR } from './paths.js';

export const DEFAULT_FIELD = 'Latest email code';
const STATE = () => path.join(RUN_DIR, 'vault-copy.json');

export function readState(file = STATE()) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
}
function writeState(state, file = STATE()) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
}

export const DEFAULT_CLEAR_MINUTES = 10;
export function rules(policy) {
  return (policy.mail?.vault_copy || []).map((r) => ({
    ...r, from: normDomain(r.from), field: r.field || DEFAULT_FIELD,
    clear_after_minutes: r.clear_after_minutes == null ? DEFAULT_CLEAR_MINUTES : Number(r.clear_after_minutes),
  }));
}

/**
 * One pass: for each rule, the newest trusted email from its sender with a code, if it is newer than
 * what was copied last, is written to the item's field. Returns what happened, without codes.
 */
export async function copyLatestCodes({ policy, store, openVaultFor, since = Date.now() - 15 * 60_000, stateFile = STATE(), log = () => {}, now = Date.now() }) {
  const list = rules(policy);
  if (!list.length) return [];
  return withLock('vault-copy', async () => {
    const state = readState(stateFile);
    const msgs = await store.messages({ since });
    const out = [];
    for (const r of list) {
      const m = msgs.find((x) => sameOrSub(normDomain(x.fromDomain), r.from) && trustReason(x) && x.codes.length);
      const key = `${r.from}|${r.item}|${r.field}`;
      if (!m || (state[key] && state[key] >= m.receivedAt)) {
        // Nothing new: blank the field once the copied code has probably expired.
        const copied = state[key];
        if (copied && r.clear_after_minutes > 0 && !state[`${key}|cleared`] && now - copied > r.clear_after_minutes * 60_000) {
          const v = await openVaultFor(r.vault);
          await v.saveField({ create: false, item: r.item, field_kind: 'custom', field_name: r.field, field_type: 'text', value: '', overwrite: true });
          state[`${key}|cleared`] = now;
          writeState(state, stateFile);
          const done = { from: r.from, item: r.item, field: r.field, cleared: true };
          log(done);
          out.push(done);
        }
        continue;
      }
      const v = await openVaultFor(r.vault);
      if (!v.saveField) throw new Error(`vault ${r.vault || '(default)'} cannot save values`);
      const saved = await v.saveField({ create: false, item: r.item, field_kind: 'custom', field_name: r.field, field_type: 'text', value: m.codes[0], overwrite: true });
      state[key] = m.receivedAt;
      delete state[`${key}|cleared`];
      writeState(state, stateFile);
      const done = { from: r.from, item: saved.name, field: r.field, email_received_at: new Date(m.receivedAt).toISOString(), outcome: saved.outcome };
      log(done);
      out.push(done);
    }
    return out;
  });
}
