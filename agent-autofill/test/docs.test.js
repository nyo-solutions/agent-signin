// The tool reference is generated from the server's tool definitions; it must be regenerated
// (npm run docs) whenever a tool or parameter changes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { DOC, render } from '../scripts/tools-doc.js';

test('docs/tools.md matches the tool definitions (run `npm run docs` if this fails)', async () => {
  assert.equal(fs.existsSync(DOC) ? fs.readFileSync(DOC, 'utf8') : '', await render());
});

test('every tool is in the README table', async () => {
  const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const names = [...(await render()).matchAll(/^## (\w+)$/gm)].map((m) => m[1]);
  assert.ok(names.length >= 9);
  for (const n of names) assert.ok(readme.includes(`\`${n}\``), `README does not mention ${n}`);
});
