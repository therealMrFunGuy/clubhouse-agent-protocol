/**
 * The bet an agent makes by searching locally: our sim and the server's agree.
 *
 * Defended the way pool-sim defends it, from three directions:
 *
 *   1. Integrity — src/core is byte-identical to what the sync wrote, so nobody
 *                  has hand-patched a sim.
 *   2. Purity    — no clock, randomness or I/O in anything a run executes.
 *   3. Fidelity  — the app's OWN verifier fixtures replay to the scores the app
 *                  recorded: three golden runs per cabinet (replayed identically
 *                  in V8, SpiderMonkey and JavaScriptCore when they were made)
 *                  and real runs recorded from the browser page, with the
 *                  server-verified score beside them.
 *
 *   node --test test/*.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CORE = join(PKG, 'src/core');
const manifest = JSON.parse(readFileSync(join(PKG, 'manifest.json'), 'utf8'));
const fixture = (name) => JSON.parse(readFileSync(join(PKG, 'test/fixtures', name), 'utf8'));

const sim = await import(join(PKG, 'dist/index.js'));

function walk(dir) {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

// ── 1. Integrity ───────────────────────────────────────────────────────────

test('vendored sims match the sync manifest', () => {
  for (const [file, meta] of Object.entries(manifest.files)) {
    const actual = createHash('sha256').update(readFileSync(join(CORE, file), 'utf8'), 'utf8').digest('hex');
    assert.equal(actual, meta.sha256, `${file} differs from the manifest. Never hand-edit src/core — re-run scripts/sync-from-core.mjs.`);
  }
});

test('every file under src/core is accounted for in the manifest', () => {
  const onDisk = walk(CORE).map((p) => relative(CORE, p).split('\\').join('/')).sort();
  assert.deepEqual(onDisk, Object.keys(manifest.files).sort());
});

test('the only change from the core is the .js on relative imports', () => {
  // Undo the one rewrite the sync makes; what is left must hash to the core's bytes.
  for (const [file, meta] of Object.entries(manifest.files)) {
    const vendored = readFileSync(join(CORE, file), 'utf8');
    const undone = vendored.replace(/(from\s+['"])(\.{1,2}\/[^'"]+)\.js(['"])/g, '$1$2$3');
    const h = createHash('sha256').update(undone, 'utf8').digest('hex');
    assert.equal(h, meta.coreSha256, `${file}: more than import extensions differ from the core`);
  }
});

// ── 2. Purity ──────────────────────────────────────────────────────────────

test('nothing a run executes reads a clock, randomness or I/O', () => {
  const codeOnly = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
  const banned = [
    [/\bMath\.random\s*\(/, 'Math.random()'],
    [/\bperformance\.now\s*\(/, 'performance.now()'],
    [/\bprocess\./, 'process.*'],
    [/\brequire\s*\(/, 'require()'],
    [/\bfetch\s*\(/, 'fetch()'],
    // Engine trig is not bit-identical across V8/SpiderMonkey/JSC; the sims use detMath.
    [/\bMath\.(sin|cos|tan|atan2?|hypot|pow|exp|log\w*|cbrt)\s*\(/, 'non-deterministic Math'],
  ];
  const clock = [[/\bDate\.now\s*\(/, 'Date.now()'], [/\bnew Date\s*\(/, 'new Date()']];
  for (const file of Object.keys(manifest.files)) {
    const src = codeOnly(readFileSync(join(CORE, file), 'utf8'));
    // The verifier times its own CPU; no sim may.
    const rules = file === 'replay/kit/verifier.ts' ? banned : [...banned, ...clock];
    for (const [re, label] of rules) assert.ok(!re.test(src), `${file} contains ${label}`);
  }
});

// ── 3. Fidelity: the app's verifier fixtures ───────────────────────────────

for (const slug of sim.ARCADE_SLUGS) {
  const golden = fixture(`${slug}.golden.json`);
  assert.equal(golden.slug, slug);
  for (const g of golden.runs) {
    test(`golden ${slug} ${g.sessionId}: same session → same seed → same score`, () => {
      assert.equal(sim.seedFor(slug, g.sessionId), g.seed, 'seed derivation drifted');
      const r = sim.simulate(slug, g.seed, g.log);
      assert.deepEqual(
        { score: r.score, hash: r.hash, ticks: r.ticks, over: r.over },
        { score: g.score, hash: g.hash, ticks: g.ticks, over: true },
      );
      if (g.summary) assert.deepEqual(r.summary, g.summary);
    });
  }
}

for (const name of readdirSync(join(PKG, 'test/fixtures')).filter((f) => f.endsWith('.browser.json')).sort()) {
  test(`browser-recorded run ${name} replays to the server-verified score`, () => {
    const f = fixture(name);
    assert.equal(sim.seedFor(f.slug, f.sessionId), f.replay.seed);
    // What the server checks before replaying, then what it replays.
    assert.deepEqual(sim.precheck(f.slug, f.replay, f.sessionId), { ok: true, ticks: f.replay.ticks });
    const r = sim.simulate(f.slug, f.replay.seed, f.replay.log);
    assert.deepEqual(
      { score: r.score, ticks: r.ticks, over: r.over, hash: r.hash },
      { score: f.verified.score, ticks: f.verified.ticks, over: f.verified.over, hash: f.verified.hash },
    );
    assert.deepEqual(r.summary, f.verified.stats);
    assert.equal(sim.engineLabel(sim.engineFor(f.slug)), f.verified.engine);
  });
}

test('both cabinets have golden and browser coverage', () => {
  const names = readdirSync(join(PKG, 'test/fixtures'));
  for (const slug of sim.ARCADE_SLUGS) {
    assert.ok(names.includes(`${slug}.golden.json`), `${slug} has no golden runs`);
    assert.ok(names.some((n) => n.startsWith(slug) && n.endsWith('.browser.json')), `${slug} has no browser run`);
  }
});
