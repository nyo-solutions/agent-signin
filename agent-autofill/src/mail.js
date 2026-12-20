// Verification-code email: reads what agent-mail (nyo-solutions/agent-sms, AgentMail stack)
// received for this user's address. Codes stay inside this process; agents only learn
// that a code was filled.
//
// policy.yaml:
//   mail:
//     type: aws                  # DynamoDB table written by the AgentMail stack
//     domain: in.example.com     # receiving domain
//     address: <local part>      # this user's address (agent-autofill mail create)
//     table: agent-mail          # default
//     region: us-east-1          # default
//     profile: default           # optional AWS profile; otherwise the usual AWS credential chain
//   or, for tests: type: file, path: /path/to/messages.json   ([{ id, receivedAt, from, fromDomain,
//     subject, signedBy: [..], fromAligned, codes: [..], links: [..] }])
import crypto from 'node:crypto';
import fs from 'node:fs';

const pad = (ms) => String(Math.max(0, Math.trunc(ms))).padStart(13, '0');
const s = (v) => v?.S ?? '';
const list = (v) => (v?.L || []).map((x) => x.S);

export const normDomain = (d) => String(d || '').trim().toLowerCase().replace(/^@/, '').replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.$/, '');
// a is b or one of its subdomains
export const sameOrSub = (a, b) => Boolean(a && b) && (a === b || a.endsWith(`.${b}`));

/**
 * An email from `from` (its From domain is `from` or a subdomain) that can be trusted, because either:
 *  - the user's own mailbox forwarded it (a trusted forwarder, checked on arrival): the user is the one
 *    verifying, whoever sent it originally; or
 *  - it came straight to the address and the sender's own domain signed it (DKIM, aligned with From).
 */
export function trustReason(msg) {
  if (msg.trustedVia) return `forwarded by ${msg.trustedVia}`;
  if (msg.fromAligned && (msg.signedBy || []).some((d) => sameOrSub(normDomain(msg.fromDomain), normDomain(d)))) return 'signed by the sender';
  return null;
}
export function verifiedFrom(msg, from) {
  if (!sameOrSub(normDomain(msg.fromDomain), normDomain(from))) return false;
  return Boolean(trustReason(msg));
}

// Codes can be in the subject; never show them.
export const maskCodes = (text, codes = []) => codes.reduce((t, c) => t.split(c).join('•'.repeat(Math.min(c.length, 8))), String(text || ''))
  .replace(/\b\d{4,8}\b/g, (m) => '•'.repeat(m.length));

export function newLocalPart() {
  // 14 lower-case letters and digits, starting with a letter: hard to guess, easy to type.
  const abc = 'abcdefghijkmnpqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(14);
  return 'abcdefghijkmnpqrstuvwxyz'[bytes[0] % 24] + [...bytes.subarray(1)].map((b) => abc[b % abc.length]).join('');
}

function fileStore(cfg) {
  const read = () => (fs.existsSync(cfg.path) ? JSON.parse(fs.readFileSync(cfg.path, 'utf8')) : []);
  return {
    async messages({ since }) { return read().filter((m) => m.receivedAt >= since).sort((a, b) => b.receivedAt - a.receivedAt); },
    async createAccount() { throw new Error('mail type "file" has fixed test data; use type "aws" to create addresses'); },
    async getAccount() { return { address: cfg.address, forwarders: [] }; },
    async setForwarders() { throw new Error('mail type "file" has fixed test data'); },
    async deleteAccount() {},
  };
}

async function awsStore(cfg) {
  const { DynamoDBClient, QueryCommand, PutItemCommand, GetItemCommand, DeleteItemCommand, UpdateItemCommand } = await import('@aws-sdk/client-dynamodb');
  const db = new DynamoDBClient({ region: cfg.region || 'us-east-1', ...(cfg.profile && { profile: cfg.profile }) });
  const TableName = cfg.table || 'agent-mail';
  return {
    async messages({ since, account = cfg.address }) {
      const out = [];
      let ExclusiveStartKey;
      do {
        const r = await db.send(new QueryCommand({
          TableName, ExclusiveStartKey, ScanIndexForward: false, Limit: 50,
          KeyConditionExpression: 'account = :a AND sk BETWEEN :lo AND :hi',
          ExpressionAttributeValues: { ':a': { S: account }, ':lo': { S: `m#${pad(since)}#` }, ':hi': { S: 'm#9999999999999#~' } },
        }));
        for (const i of r.Items || []) {
          out.push({
            id: s(i.id), receivedAt: Number(i.receivedAt?.N), from: s(i.from), fromDomain: s(i.fromDomain), subject: s(i.subject),
            signedBy: list(i.signedBy), fromAligned: Boolean(i.fromAligned?.BOOL), codes: list(i.codes), links: list(i.links), spam: s(i.spam),
            ...(i.trustedVia && { trustedVia: s(i.trustedVia) }),
          });
        }
        ExclusiveStartKey = r.LastEvaluatedKey;
      } while (ExclusiveStartKey && out.length < 200);
      return out;
    },
    async createAccount({ label, local = newLocalPart() }) {
      await db.send(new PutItemCommand({
        TableName, ConditionExpression: 'attribute_not_exists(account)',
        Item: { account: { S: local }, sk: { S: 'account' }, label: { S: String(label || '') }, createdAt: { S: new Date().toISOString() } },
      }));
      return local;
    },
    async getAccount(local = cfg.address) {
      const { Item } = await db.send(new GetItemCommand({ TableName, Key: { account: { S: local }, sk: { S: 'account' } } }));
      return Item ? {
        address: local, label: s(Item.label), created_at: s(Item.createdAt), forwarders: list(Item.forwarders),
        ...(Item.webhookUrl && { webhook_url: s(Item.webhookUrl), webhook_secret: s(Item.webhookSecret) }),
        bitwarden_fields: (Item.bitwardenFields?.L || []).map((x) => x.M).map((m) => ({
          from: s(m.from), item_id: s(m.item_id), item_name: s(m.item_name), field: s(m.field), clear_after_minutes: Number(m.clear_after_minutes?.N ?? 10),
        })),
      } : null;
    },
    // Bitwarden field rules: the AgentMail stack's function writes trusted codes into these logins.
    async setBitwardenFields(local, rules) {
      await db.send(new UpdateItemCommand({
        TableName, Key: { account: { S: local }, sk: { S: 'account' } }, ConditionExpression: 'attribute_exists(account)',
        ...(rules.length
          ? { UpdateExpression: 'SET bitwardenFields = :r', ExpressionAttributeValues: { ':r': { L: rules.map((r) => ({ M: {
            from: { S: r.from }, item_id: { S: r.item_id }, item_name: { S: r.item_name }, field: { S: r.field }, clear_after_minutes: { N: String(r.clear_after_minutes) },
          } })) } } }
          : { UpdateExpression: 'REMOVE bitwardenFields' }),
      }));
    },
    // Webhook for trusted codes (POSTed by the receiving function, signed with the secret).
    async setWebhook(local, url, secret) {
      await db.send(new UpdateItemCommand({
        TableName, Key: { account: { S: local }, sk: { S: 'account' } }, ConditionExpression: 'attribute_exists(account)',
        ...(url
          ? { UpdateExpression: 'SET webhookUrl = :u, webhookSecret = :s', ExpressionAttributeValues: { ':u': { S: url }, ':s': { S: secret } } }
          : { UpdateExpression: 'REMOVE webhookUrl, webhookSecret' }),
      }));
    },
    // Trusted forwarders ("domain|authserv-id"), see agent-sms lambda-mail/receive.mjs.
    async setForwarders(local, forwarders) {
      await db.send(new UpdateItemCommand({
        TableName, Key: { account: { S: local }, sk: { S: 'account' } }, ConditionExpression: 'attribute_exists(account)',
        UpdateExpression: forwarders.length ? 'SET forwarders = :f' : 'REMOVE forwarders',
        ...(forwarders.length && { ExpressionAttributeValues: { ':f': { L: forwarders.map((f) => ({ S: f })) } } }),
      }));
    },
    async deleteAccount(local) {
      await db.send(new DeleteItemCommand({ TableName, Key: { account: { S: local }, sk: { S: 'account' } } }));
    },
  };
}

export function mailConfig(policy) {
  const m = policy.mail;
  if (!m) throw new Error('email codes are not set up: add a mail section to policy.yaml (see agent-autofill mail --help)');
  if (!['aws', 'file'].includes(m.type || 'aws')) throw new Error(`mail.type must be "aws" or "file", not "${m.type}"`);
  if (!m.domain) throw new Error('mail.domain is missing (the receiving domain, e.g. in.example.com)');
  return { type: 'aws', ...m, domain: normDomain(m.domain), ...(m.address && { address: String(m.address).toLowerCase() }) };
}

export async function openMail(policy) {
  const cfg = mailConfig(policy);
  const store = cfg.type === 'file' ? fileStore(cfg) : await awsStore(cfg);
  return { cfg, store, email: (local = cfg.address) => (local ? `${local}@${cfg.domain}` : null) };
}
