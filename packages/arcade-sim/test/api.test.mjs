/**
 * The package surface an agent drives: seed → candidate runs → best one → payload.
 *
 * Every assertion runs the real sim. The property that matters most is the last
 * one in each group: what `buildReplay` produces is accepted by the server's own
 * precheck and replays to the score `simulate` promised.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sim = await import(join(PKG, 'dist/index.js'));

const SESSION = 'agent-session-0001-abcdef';

/** A deterministic, not-very-good policy: cycle the buttons with a stride. */
function policy(slug, stride, ticks) {
  const buttons = slug === 'neural-tunnel' ? [0, 1, 2, 4, 8, 5, 6] : [0, 1, 2, 4, 8];
  return Array.from({ length: ticks }, (_, t) => buttons[Math.floor(t / stride) % buttons.length]);
}

test('only the two Phase 1 cabinets, and an unknown one is refused by name', () => {
  assert.deepEqual(sim.ARCADE_SLUGS, ['neural-tunnel', 'block-hopper']);
  assert.throws(() => sim.seedFor('pinball', SESSION), /Unknown arcade cabinet "pinball"/);
  assert.throws(() => sim.simulate('pong', 1, [0]), /neural-tunnel, block-hopper/);
});

test('seeds are per cabinet and per session, and a uint32', () => {
  const a = sim.seedFor('neural-tunnel', SESSION);
  const b = sim.seedFor('block-hopper', SESSION);
  assert.notEqual(a, b, 'the cabinet prefix must separate seeds for one session');
  assert.notEqual(a, sim.seedFor('neural-tunnel', `${SESSION}x`));
  for (const s of [a, b]) assert.ok(Number.isInteger(s) && s >= 0 && s <= 0xffffffff);
});

for (const slug of ['neural-tunnel', 'block-hopper']) {
  test(`${slug}: masks, encoded log and decoded log all simulate identically`, () => {
    const seed = sim.seedFor(slug, SESSION);
    const masks = policy(slug, 7, 3000);
    const log = sim.encodeMasks(masks);
    const fromMasks = sim.simulate(slug, seed, masks);
    const fromLog = sim.simulate(slug, seed, log);
    const fromDecoded = sim.simulate(slug, seed, sim.decodeLog(log, { maxChars: 1e6, maxChanges: 1e6 }).log);
    assert.deepEqual(fromLog, fromMasks);
    assert.deepEqual(fromDecoded, fromMasks);
    assert.ok(fromMasks.ticks > 0 && fromMasks.ticks <= masks.length);
  });

  test(`${slug}: simulate is pure — the same candidate twice, interleaved with others, scores the same`, () => {
    const seed = sim.seedFor(slug, SESSION);
    const first = sim.simulate(slug, seed, policy(slug, 5, 2000));
    sim.simulate(slug, seed, policy(slug, 9, 2000));
    sim.simulate(slug, seed + 1, policy(slug, 5, 2000));
    assert.deepEqual(sim.simulate(slug, seed, policy(slug, 5, 2000)), first);
  });

  test(`${slug}: the payload buildReplay makes passes the server precheck and replays to the simulated score`, () => {
    const masks = policy(slug, 11, 2500);
    const payload = sim.buildReplay(slug, SESSION, masks);
    assert.deepEqual(Object.keys(payload).sort(), ['log', 'seed', 'table', 'ticks', 'v']);
    assert.equal(payload.table, slug);
    assert.equal(payload.seed, sim.seedFor(slug, SESSION));
    assert.equal(payload.ticks, masks.length);
    assert.deepEqual(sim.precheck(slug, payload, SESSION), { ok: true, ticks: masks.length });
    assert.deepEqual(sim.simulate(slug, payload.seed, payload.log), sim.simulate(slug, payload.seed, masks));
  });

  test(`${slug}: the precheck refuses what the server refuses`, () => {
    const good = sim.buildReplay(slug, SESSION, policy(slug, 3, 600));
    const refuse = (p, sid = SESSION) => sim.precheck(slug, p, sid);
    assert.equal(refuse({ ...good, seed: good.seed + 1 }).reason, 'seed_mismatch');
    assert.equal(refuse(good, 'another-session-id').reason, 'seed_mismatch');
    assert.equal(refuse({ ...good, ticks: good.ticks + 1 }).reason, 'tick_mismatch');
    assert.equal(refuse({ ...good, v: good.v + 1 }).reason, 'bad_version');
    assert.equal(refuse({ ...good, table: 'other' }).reason, 'table_mismatch');
    // A button the cabinet never reads (0x10) is refused, not ignored.
    assert.equal(refuse(sim.buildReplay(slug, SESSION, [0, 0x10, 0])).reason, 'bad_log');
  });
}

test('plausibility: a run cannot hold more game time than the session has existed, plus slack', () => {
  // 60 Hz: 3600 ticks is a minute of play.
  assert.equal(sim.plausibleAfterSec('neural-tunnel', 3600), 60 - sim.WALL_SLACK_SEC);
  assert.equal(sim.plausibleAfterSec('block-hopper', 60), 0);
  assert.equal(sim.isPlausible('neural-tunnel', 3600, 50), true);
  assert.equal(sim.isPlausible('neural-tunnel', 3600, 49), false);
  for (const [t, a] of [[NaN, 60], [60, NaN], [0, 60], [-1, 60], [60, -1]]) {
    assert.equal(sim.isPlausible('neural-tunnel', t, a), false, `ticks=${t} age=${a}`);
  }
});

test('bad inputs are refused rather than coerced', () => {
  assert.throws(() => sim.simulate('neural-tunnel', -1, [0]), /uint32/);
  assert.throws(() => sim.simulate('neural-tunnel', 1.5, [0]), /uint32/);
  assert.throws(() => sim.simulate('neural-tunnel', 1, [0, 1.5]), /non-negative integers/);
  assert.throws(() => sim.simulate('neural-tunnel', 1, '!!!'), /Undecodable log/);
  assert.throws(() => sim.buildReplay('neural-tunnel', SESSION, []), /at least one tick/);
  // A button the cabinet lacks: the server would refuse the log, so no local score for it.
  assert.throws(() => sim.simulate('block-hopper', 1, [0, 0x10]), /does not have/);
  assert.throws(() => sim.simulate('neural-tunnel', 1, [0, 0x40]), /does not have/);
});

test('search works: more candidates never pick a worse best run', () => {
  const slug = 'neural-tunnel';
  const seed = sim.seedFor(slug, SESSION);
  const score = (stride) => sim.simulate(slug, seed, policy(slug, stride, 4000)).score;
  const few = Math.max(...[3, 5].map(score));
  const many = Math.max(...[3, 5, 7, 11, 13, 17].map(score));
  assert.ok(many >= few);
});

test('encodeRun normalises every form to the one log the server takes', () => {
  const masks = policy('block-hopper', 13, 900);
  const log = sim.encodeMasks(masks);
  assert.equal(sim.encodeRun(masks), log);
  assert.equal(sim.encodeRun(log), log);
  assert.equal(sim.encodeRun(sim.decodeLog(log, { maxChars: 1e6, maxChanges: 1e6 }).log), log);
  // A hand-built log with a "change" that changes nothing is refused, as the server refuses it.
  assert.throws(() => sim.encodeRun({ ticks: 10, changes: [{ t: 0, mask: 1 }, { t: 2, mask: 1 }] }), /padded_log/);
});
