#!/usr/bin/env node
/**
 * Vendor the replay-verified arcade sims out of the private Clubhouse repo.
 *
 * Same discipline as packages/pool-sim/scripts/sync-from-core.mjs, for the same
 * reason: the package is only worth anything while it is byte-for-byte the code
 * the server replays a submitted run through. So this script is the ONLY
 * sanctioned way to change src/core — never hand-edit a vendored file.
 *
 * What it does, per file:
 *   1. reads it from the core (a working tree, or a git ref with --ref),
 *   2. refuses it if it is impure (clock, randomness, I/O, server imports),
 *   3. adds the `.js` extension Node16 ESM needs to each relative import
 *      (the core is bundled and can omit them; a published package cannot),
 *   4. checks every relative import resolves to another vendored file,
 *   5. records the sha256 of BOTH the core's bytes and the vendored bytes.
 *
 * `npm test` re-hashes src/core against manifest.json, so a hand-edit or a
 * partial sync fails loudly. `--check` re-reads the core and fails if it has
 * moved on since the last sync, which is how drift from the server is caught
 * before an agent finds it at the scoreboard.
 *
 * It also copies the app's own verifier fixtures (golden runs and real
 * browser-recorded runs) into test/fixtures, so the golden test here replays
 * exactly the runs the server's suite replays.
 *
 *   node scripts/sync-from-core.mjs [--core /path/to/clubhouse] [--ref origin/main] [--check]
 */

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = resolve(HERE, '..');
const OUT = join(PKG, 'src', 'core');
const SOURCE = 'lib/arcade';

/**
 * Every file the two Phase 1 cabinets execute, relative to lib/arcade.
 * Adding a cabinet means adding its files here AND its engine to src/index.ts.
 */
const FILES = [
  'pinball/sim/detMath.ts',
  'pinball/sim/prng.ts',
  'pinball/sim/inputLog.ts',
  'replay/kit/detMath.ts',
  'replay/kit/engine.ts',
  'replay/kit/eventLog.ts',
  'replay/kit/verifier.ts',
  'neuralTunnel/sim/tunnel.ts',
  'neuralTunnel/sim/seed.ts',
  'neuralTunnel/sim/index.ts',
  'neuralTunnel/engine.ts',
  'blockHopper/sim/geometry.ts',
  'blockHopper/sim/hopper.ts',
  'blockHopper/sim/seed.ts',
  'blockHopper/sim/index.ts',
  'blockHopper/engine.ts',
];

/**
 * The verifier is the one file allowed a clock: `replayCooperativeWith` times
 * its own CPU use and `boardDayOk` reads a UTC day. Neither feeds a sim; the
 * pure `replaySync` and `precheckWith` this package calls read neither.
 */
const CLOCK_ALLOWED = new Set(['replay/kit/verifier.ts']);

const IMPURITY = [
  [/\bDate\.now\s*\(/, 'Date.now()', true],
  [/\bnew Date\s*\(/, 'new Date()', true],
  [/\bperformance\.now\s*\(/, 'performance.now()', false],
  [/\bMath\.random\s*\(/, 'Math.random()', false],
  [/from\s+['"]@\/lib\/(?!arcade\/)/, 'server-only import', false],
  [/\brequire\s*\(/, 'CommonJS require()', false],
  [/\bprocess\.env\b/, 'process.env', false],
  [/\bfetch\s*\(/, 'fetch()', false],
];

/** Fixtures from the app's own verifier tests (relative to the core root). */
const FIXTURES = [
  { from: '__tests__/arcade/neuralTunnel/fixtures/golden.json', to: 'neural-tunnel.golden.json', kind: 'golden', slug: 'neural-tunnel' },
  { from: '__tests__/arcade/blockHopper/fixtures/golden.json', to: 'block-hopper.golden.json', kind: 'golden', slug: 'block-hopper' },
  { from: '__tests__/arcade/classics/fixtures/neural-tunnel.json', to: 'neural-tunnel.browser.json', kind: 'browser' },
  { from: '__tests__/arcade/classics/fixtures/neural-tunnel-new-look.json', to: 'neural-tunnel-new-look.browser.json', kind: 'browser' },
  { from: '__tests__/arcade/classics/fixtures/block-hopper.json', to: 'block-hopper.browser.json', kind: 'browser' },
  { from: '__tests__/arcade/classics/fixtures/block-hopper-new-look.json', to: 'block-hopper-new-look.browser.json', kind: 'browser' },
];

function arg(name) {
  const i = process.argv.indexOf(name);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

const core = arg('--core') ?? process.env.CLUBHOUSE_CORE ?? join(process.env.HOME ?? '', 'clubhouse');
const ref = arg('--ref') ?? null;
const check = process.argv.includes('--check');

/** Read a core file from the working tree, or from `ref` without touching the tree. */
function readCore(rel) {
  if (ref) {
    try {
      return execFileSync('git', ['-C', core, 'show', `${ref}:${rel}`], { encoding: 'utf8', maxBuffer: 64 << 20 });
    } catch {
      return null;
    }
  }
  const p = join(core, rel);
  return existsSync(p) ? readFileSync(p, 'utf8') : null;
}

function coreCommit() {
  try {
    return execFileSync('git', ['-C', core, 'rev-parse', ref ?? 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

/**
 * Code with comments removed, for the purity scan only. The sims document what
 * they replaced ("performance.now() → the tick clock"), and a scan that reads
 * comments refuses the very files that explain their own purity.
 */
function codeOnly(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
}

const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

/** `from './x'` / `from '../y/z'` → with `.js`; non-relative specifiers untouched. */
function addJsExtensions(src) {
  return src.replace(/(from\s+['"])(\.{1,2}\/[^'"]+?)(?<!\.js)(['"])/g, '$1$2.js$3');
}

const VENDORED = new Set(FILES);
let failed = false;
const manifest = {};
const outputs = [];

for (const file of FILES) {
  const original = readCore(`${SOURCE}/${file}`);
  if (original === null) {
    console.error(`  MISSING  ${file}`);
    failed = true;
    continue;
  }
  for (const [re, label, clockish] of IMPURITY) {
    if (clockish && CLOCK_ALLOWED.has(file)) continue;
    if (re.test(codeOnly(original))) {
      console.error(`  IMPURE   ${file} — contains ${label}; refusing to vendor`);
      failed = true;
    }
  }
  const rewritten = addJsExtensions(original);
  // Closure: every relative import must land on a file this script vendors, or
  // the package would compile against something that is not the server's code.
  for (const m of rewritten.matchAll(/from\s+['"](\.{1,2}\/[^'"]+)\.js['"]/g)) {
    const target = posix.normalize(posix.join(posix.dirname(file), `${m[1]}.ts`));
    if (!VENDORED.has(target)) {
      console.error(`  OPEN     ${file} imports ${target}, which is not vendored`);
      failed = true;
    }
  }
  if (/from\s+['"]@\//.test(rewritten)) {
    console.error(`  ALIAS    ${file} — an @/ import remains`);
    failed = true;
  }
  manifest[file] = { coreSha256: sha(original), sha256: sha(rewritten), lines: rewritten.split('\n').length };
  outputs.push([file, rewritten]);
}

/** Only what a replay needs: no page metadata, no recording environment. */
function trimFixture(spec, raw) {
  const data = JSON.parse(raw);
  if (spec.kind === 'golden') {
    return { slug: spec.slug, runs: data.map((g) => ({ sessionId: g.sessionId, seed: g.seed, ticks: g.ticks, log: g.log, score: g.score, hash: g.hash, ...(g.summary ? { summary: g.summary } : {}) })) };
  }
  const v = data.verified;
  return {
    slug: data.replay.table,
    sessionId: data.sessionId,
    replay: data.replay,
    verified: { score: v.score, ticks: v.ticks, over: v.over, hash: v.hash, engine: v.engine, stats: v.stats },
  };
}

const fixtures = [];
for (const spec of FIXTURES) {
  const raw = readCore(spec.from);
  if (raw === null) {
    console.error(`  MISSING  fixture ${spec.from}`);
    failed = true;
    continue;
  }
  fixtures.push([spec.to, `${JSON.stringify(trimFixture(spec, raw), null, 2)}\n`, sha(raw)]);
}

if (failed) {
  console.error('\nSync failed. Nothing was written.');
  process.exit(1);
}

if (check) {
  const current = JSON.parse(readFileSync(join(PKG, 'manifest.json'), 'utf8'));
  const drift = FILES.filter((f) => current.files?.[f]?.coreSha256 !== manifest[f].coreSha256);
  const fixtureDrift = fixtures.filter(([to, , s]) => current.fixtures?.[to] !== s).map(([to]) => to);
  if (drift.length || fixtureDrift.length) {
    console.error(`The core has moved on since the last sync:\n${[...drift, ...fixtureDrift].map((f) => `  ${f}`).join('\n')}`);
    console.error('Re-run without --check, then `npm test`. A changed sim must come with a new ENGINE_VERSION.');
    process.exit(1);
  }
  console.log('In step with the core.');
  process.exit(0);
}

for (const [file, text] of outputs) {
  mkdirSync(dirname(join(OUT, file)), { recursive: true });
  writeFileSync(join(OUT, file), text);
  console.log(`  vendored ${file.padEnd(28)} ${manifest[file].lines} lines`);
}
mkdirSync(join(PKG, 'test', 'fixtures'), { recursive: true });
for (const [to, text] of fixtures) {
  writeFileSync(join(PKG, 'test', 'fixtures', to), text);
  console.log(`  fixture  ${to}`);
}

writeFileSync(
  join(PKG, 'manifest.json'),
  `${JSON.stringify(
    {
      source: SOURCE,
      coreCommit: coreCommit(),
      files: manifest,
      fixtures: Object.fromEntries(fixtures.map(([to, , s]) => [to, s])),
    },
    null,
    2,
  )}\n`,
);

console.log(`\nVendored ${FILES.length} files and ${fixtures.length} fixtures. manifest.json updated.`);
console.log('Run `npm test` to confirm the sims still reproduce the app\'s verifier fixtures.');
