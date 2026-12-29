/**
 * Compares two Playwright JSON reports test-by-test (final outcome after retries).
 * Usage: node test/e2e/compare-playwright.js <baseline.json> <candidate.json>
 * Exit 1 if any test is worse in the candidate (passed/flaky in baseline, failed in candidate).
 */

'use strict';

const fs = require('fs');

function flatten(report) {
  const out = new Map();
  const walk = (suite, trail) => {
    for (const spec of suite.specs || []) {
      for (const t of spec.tests || []) {
        const key = `[${t.projectName}] ${spec.file} › ${[...trail, spec.title].filter(Boolean).join(' › ')}`;
        const last = (t.results || []).at(-1) || {};
        out.set(key, {
          outcome: t.status,                               // expected | unexpected | flaky | skipped
          error: last.error ? String(last.error.message || '').split('\n')[0].slice(0, 160) : null,
        });
      }
    }
    for (const s of suite.suites || []) walk(s, [...trail, s.title]);
  };
  for (const s of report.suites || []) walk(s, []);
  return out;
}

const label = o => ({ expected: 'pass', unexpected: 'FAIL', flaky: 'flaky', skipped: 'skip' }[o] || o);
const rank = o => ({ expected: 0, flaky: 1, skipped: 2, unexpected: 3 }[o] ?? 3);

const [basePath, candPath] = process.argv.slice(2);
const base = flatten(JSON.parse(fs.readFileSync(basePath, 'utf8')));
const cand = flatten(JSON.parse(fs.readFileSync(candPath, 'utf8')));

const count = m => { const c = {}; for (const v of m.values()) c[label(v.outcome)] = (c[label(v.outcome)] || 0) + 1; return c; };
console.log('baseline :', JSON.stringify(count(base)));
console.log('candidate:', JSON.stringify(count(cand)));

let worse = 0;
const rows = [];
for (const key of new Set([...base.keys(), ...cand.keys()])) {
  const b = base.get(key), c = cand.get(key);
  const bo = b ? b.outcome : 'missing', co = c ? c.outcome : 'missing';
  if (bo !== co) {
    const regression = rank(co) > rank(bo) && co === 'unexpected';
    if (regression) worse++;
    rows.push(`${regression ? 'REGRESSION' : 'changed   '}  ${label(bo).padEnd(5)} → ${label(co).padEnd(5)}  ${key}${c && c.error ? `\n              ${c.error}` : ''}`);
  }
}
console.log(rows.length ? rows.join('\n') : 'No test changed outcome.');
const failing = [...cand.entries()].filter(([, v]) => v.outcome === 'unexpected');
if (failing.length) {
  console.log(`\nFailing in candidate (${failing.length}):`);
  for (const [k, v] of failing) console.log(`  ${k}\n      ${v.error}  [baseline: ${base.has(k) ? label(base.get(k).outcome) : 'missing'}]`);
}
process.exit(worse ? 1 : 0);
