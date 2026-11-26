import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { sanitizeRemoteSummary } from '../lib/private-path.mjs';

const temp = resolve(tmpdir());

test('remote summaries redact bounded drive paths without taking neighboring text', {
  skip: process.platform !== 'win32' || !/^[A-Za-z]:\\/.test(temp),
}, (t) => {
  const root = mkdtempSync(join(temp, 'remote-summary-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, 'sample folder');
  mkdirSync(folder);
  const spaced = join(folder, 'sample note');
  const named = join(folder, 'sample draft.txt');
  const single = join(root, 'note');
  for (const file of [spaced, named, single]) writeFileSync(file, '');

  const quoted = `"${spaced}"`;
  assert.ok(sanitizeRemoteSummary(quoted) === '"[LOCAL_PATH]"', 'standalone quoted path redaction');
  const cases = [
    ['quoted', `Read ${quoted} before continuing.`, 'Read "[LOCAL_PATH]" before continuing.'],
    ['delimited', `See (${spaced}) for details.`, 'See ([LOCAL_PATH]) for details.'],
    ['filename', `Read ${named} before continuing.`, 'Read [LOCAL_PATH] before continuing.'],
  ];
  if (!/\s/.test(single)) {
    cases.push(['single-token', `See ${single} for details.`, 'See [LOCAL_PATH] for details.']);
  }
  for (const [label, input, expected] of cases) {
    assert.ok(sanitizeRemoteSummary(input) === expected, `${label}: text`);
    assert.ok(sanitizeRemoteSummary(input, 3500, { escapeHtml: true }) === expected, `${label}: HTML`);
  }
});

test('remote summaries redact bounded share paths without taking neighboring text', () => {
  const spaced = String.raw`\\example.org\sample share\sample note`;
  const single = String.raw`\\example.org\sample\note`;
  const cases = [
    [`Read "${spaced}", then continue.`, 'Read "[LOCAL_PATH]", then continue.'],
    [`See (${spaced}) for details.`, 'See ([LOCAL_PATH]) for details.'],
    [`From ${spaced}; next field.`, 'From [LOCAL_PATH]; next field.'],
    [`Read ${spaced}.txt before continuing.`, 'Read [LOCAL_PATH] before continuing.'],
    [`See ${single} for details.`, 'See [LOCAL_PATH] for details.'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(sanitizeRemoteSummary(input), expected);
    assert.equal(sanitizeRemoteSummary(input, 3500, { escapeHtml: true }), expected);
  }
});

test('a rejected continuation is removed without consuming wrappers or neighboring text', () => {
  const url = 'http://127.0.0.1:8080/status';
  // A NUL makes the inert note stub fail the anchor safety check.
  const input = `Before {([note](${url}))?note=stub\0value} after & [ok](${url})tail.`;
  const prefix = 'Before {([note]([REDACTED_URL]))} after ';
  assert.equal(sanitizeRemoteSummary(input), `${prefix}& [ok](${url})tail.`);
  assert.equal(sanitizeRemoteSummary(input, 3500, { escapeHtml: true }),
    `${prefix}&amp; [ok](<a href="${url}">${url}</a>)tail.`);
});
