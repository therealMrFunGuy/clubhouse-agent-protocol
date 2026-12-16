// lib/arcade/blockHopper/sim/hopper.ts — Block Hopper's game, as a deterministic fixed-tick simulation.
//
// THE SCORE THAT COUNTS IS THE SERVER'S REPLAY OF THIS CODE. Ported line by line from the original
// public/games/block-hopper/index.html: same hops, enemies, spawn timings, levels and points. What
// changed is only how time and chance are kept:
//   - performance.now() → the tick clock in exact integer units (geometry.ts: 1 unit = 1/3 ms, so a
//     300 ms hop is 900 units and lands on the 18th tick, as it does on a 60 Hz display);
//   - Math.random() → one seeded stream (createPrng), drawn in the original's order;
//   - setTimeout(1800) for the next chain → a game-time countdown;
//   - SCORE_CAP (5,000,000) is gone: there is no ceiling, the replay's score is the score.
// Everything the player only sees (hop arcs, fall drop, particles, sounds, flashes, disk bob) stays on
// the page; the sim reports what happened as `fx` events and never calls the page.
//
// Points (unchanged, including the Phase 0 fix "re-hop score farm closed"): a cube pays 25 for each
// state it reaches and 100 when it is confirmed, each at most once per level (`paidState`); a disk
// pays 500 (each disk once per level); clearing a pyramid pays 1000 + 200 × level.

import { hashNumbers } from '../../replay/kit/engine.js';
import { createPrng, type Prng } from '../../replay/kit/detMath.js';
import {
  BTN_MASK, DIRS, ROWS, TICK_HZ, TICK_UNITS, TOTAL_BLOCKS, UNITS_PER_MS, blockPos, diskScreenPos,
  offPyramidLanding, type Pt,
} from './geometry.js';

/** Bump whenever a change would re-score a recorded run (and give the cabinet a new score epoch). */
export const ENGINE_VERSION = 1;
/** A run ends by itself after an hour of game time (dodging on the bottom row could go on forever). */
export const MAX_RUN_TICKS = 60 * 60 * TICK_HZ;

const ms = (n: number) => n * UNITS_PER_MS;
/** The player's hop (HOP_MS = 300). */
export const HOP_UNITS = ms(300);
/** Falling off the pyramid takes 700 ms before the life is lost. */
export const FALL_UNITS = ms(700);
/** "CHAIN CONFIRMED!" pause before the next pyramid (the original's setTimeout(1800)). */
export const CLEAR_PAUSE_UNITS = ms(1800);
/** A drop-in from above starts 200 ms into its hop. */
const DROP_IN_UNITS = ms(200);
const GREEN_LIFE_UNITS = ms(4500);

export const POINTS = { STEP: 25, CONFIRM: 100, DISK: 500, CLEAR_BASE: 1000, CLEAR_PER_LEVEL: 200 } as const;

export interface Block { state: number; confirmed: boolean; paidState: number; /** time of the last change (render flash) */ flash: number }
export type EnemyKind = 'red' | 'coily' | 'green';
export interface Enemy {
  kind: EnemyKind; row: number; col: number;
  hopping: boolean; hopStart: number; hopFrom: Pt; hopTo: Pt; nextHopAt: number; hopMs: number;
  life: number; born: number; dead: boolean;
}
export interface Disk { side: 'L' | 'R'; row: number; used: boolean; x: number; y: number }
export interface Player {
  row: number; col: number;
  hopping: boolean; hopStart: number; hopFrom: Pt; hopTo: Pt; hopDir: { dr: number; dc: number };
  falling: boolean; fallStart: number; dead: boolean;
}
export type Fx =
  | { t: 'hop' }
  | { t: 'confirm'; row: number; col: number }
  | { t: 'warp' }
  | { t: 'bonk' }
  | { t: 'clear'; bonus: number }
  | { t: 'level'; level: number }
  | { t: 'over' };

const KIND_CODE: Record<EnemyKind, number> = { red: 1, coily: 2, green: 3 };

export class BlockHopper {
  /** Ticks stepped so far. */
  tick = 0;
  /** Game time of the current tick, in units (TICK_UNITS per tick). */
  now = 0;
  score = 0;
  lives = 3;
  level = 1;
  blocksConfirmed = 0;
  pyramidsCleared = 0;
  enemiesDodged = 0;
  blocks: Block[][] = [];
  maxState = 1;
  reverseMode = false;
  /** False during the pause after a cleared pyramid, and once the game is over. */
  running = true;
  gameOver = false;
  /** When the next pyramid starts (during the clear pause), else -1. */
  clearResumeAt = -1;
  player: Player = {
    row: 0, col: 0, hopping: false, hopStart: 0, hopFrom: { x: 0, y: 0 }, hopTo: { x: 0, y: 0 },
    hopDir: { dr: 0, dc: 0 }, falling: false, fallStart: 0, dead: false,
  };
  enemies: Enemy[] = [];
  nextEnemySpawnAt = 0;
  coilyStage: 'none' | 'snake' = 'none';
  coilySpawnAt = 0;
  coily2Stage: 'none' | 'snake' = 'none';
  coily2SpawnAt = 0;
  disks: Disk[] = [];
  /** Events since the page last drained them (only collected when collectFx is on). */
  fx: Fx[] = [];
  collectFx = false;
  private rng: Prng;

  constructor(seed: number) {
    this.rng = createPrng(seed >>> 0);
    // beginGame()
    this.setupLevel(1);
  }

  get isOver(): boolean { return this.gameOver; }

  private emit(e: Fx) { if (this.collectFx) this.fx.push(e); }
  private addScore(n: number) { this.score += n; }

  /** Advance one tick with the buttons held this tick. */
  step(mask: number, _events?: readonly unknown[]): void {
    if (this.gameOver) return;
    this.tick++;
    const now = (this.now = this.tick * TICK_UNITS);
    // The clear pause's timer fires between frames, before this tick's input and update.
    if (this.clearResumeAt >= 0 && now >= this.clearResumeAt) {
      this.clearResumeAt = -1;
      this.setupLevel(this.level + 1);
      this.running = true;
    }
    // Input: keydowns arrive between frames. One hop request per tick (tryHop refuses it during the
    // chain pause); every later bit of the same tick would have been refused anyway (already hopping).
    const m = mask & BTN_MASK;
    if (m !== 0) {
      for (const d of DIRS) if (m & d.bit) { this.tryHop(d.dr, d.dc); break; }
    }
    this.update(now);
    if (!this.gameOver && this.tick >= MAX_RUN_TICKS) this.endGame();
  }

  // ─── Game lifecycle ──────────────────────────────────────────────────
  private buildPyramid() {
    this.blocks = [];
    for (let r = 0; r < ROWS; r++) {
      const row: Block[] = [];
      // paidState: the highest state this cube has paid for this level. A cube pays its 25s and its
      // 100 once per level.
      for (let c = 0; c <= r; c++) row.push({ state: 0, confirmed: false, paidState: 0, flash: -1e9 });
      this.blocks.push(row);
    }
    this.blocksConfirmed = 0;
  }

  private setupLevel(level: number) {
    const now = this.now;
    this.level = level;
    this.maxState = level === 1 ? 1 : (level === 2 ? 2 : 3);
    this.reverseMode = level >= 3;
    this.buildPyramid();
    const p = this.player;
    p.row = 0; p.col = 0;
    p.hopping = false; p.falling = false; p.dead = false;
    p.hopTo = blockPos(0, 0);
    this.enemies = [];
    this.nextEnemySpawnAt = now + Math.max(ms(1500), ms(4500) - level * ms(400));
    this.coilyStage = 'none';
    this.coily2Stage = 'none';
    // Coily appears earlier on higher levels; the L5+ second coily drops in a few seconds after the first.
    this.coilySpawnAt = now + Math.max(ms(4000), ms(9000) - level * ms(700));
    this.coily2SpawnAt = now + Math.max(ms(7000), ms(13000) - level * ms(700));
    // Disks: one each side, at row 1 (off the pyramid).
    this.disks = (['L', 'R'] as const).map((side) => ({ side, row: 1, used: false, ...diskScreenPos(side, 1) }));
    this.emit({ t: 'level', level });
  }

  private endGame() {
    this.running = false;
    this.gameOver = true;
    this.emit({ t: 'over' });
  }

  // ─── Input ───────────────────────────────────────────────────────────
  // Diagonal hops in (row, col) deltas: up-left (-1,-1), up-right (-1,0), down-left (+1,0), down-right (+1,+1).
  private tryHop(dr: number, dc: number) {
    if (!this.running || this.gameOver) return;
    const p = this.player;
    if (p.hopping || p.falling || p.dead) return;
    const fromR = p.row, fromC = p.col;
    const toR = fromR + dr;
    const toC = fromC + dc;
    const from = blockPos(fromR, fromC);
    const to = toR >= 0 && toR < ROWS && toC >= 0 && toC <= toR ? blockPos(toR, toC) : offPyramidLanding(fromR, fromC, dr, dc);
    p.hopping = true;
    p.hopStart = this.now;
    p.hopFrom = from;
    p.hopTo = to;
    p.hopDir = { dr, dc };
    // Tentatively move the logical position; the landing validates it.
    p.row = toR;
    p.col = toC;
    this.emit({ t: 'hop' });
  }

  // ─── Player landing ──────────────────────────────────────────────────
  private onPlayerLand() {
    const p = this.player;
    const r = p.row, c = p.col;
    const offPyramid = r < 0 || r >= ROWS || c < 0 || c > r;
    if (offPyramid) {
      // Side disks catch hops off the LEFT (c < 0) or RIGHT (c > r) slope. r >= ROWS fell off the bottom.
      let usedDisk: Disk | null = null;
      const fellOffLeft = c < 0 && r >= 0;
      const fellOffRight = r >= 0 && r < ROWS && c > r;
      if (fellOffLeft && this.disks[0] && !this.disks[0].used) usedDisk = this.disks[0];
      if (fellOffRight && this.disks[1] && !this.disks[1].used) usedDisk = this.disks[1];
      if (usedDisk) { this.useDisk(usedDisk); return; }
      // No disk → fall to death.
      p.falling = true;
      p.fallStart = this.now;
      return;
    }
    const block = this.blocks[r][c];
    if (this.reverseMode) {
      // Each landing advances the state by 1 mod (maxState+1); only state === maxState is confirmed, and
      // over-hopping wraps back to 0 (losing the confirmation). Points follow paidState, not the hop: a
      // cube pays only for progress it has never reached this level (re-hopping a confirmed cube round
      // its cycle used to pay 25+25+25+100 every lap).
      const wasConfirmed = block.state === this.maxState;
      block.state = (block.state + 1) % (this.maxState + 1);
      if (wasConfirmed && block.state !== this.maxState) {
        // Lost the confirmation (over-hop). Pays nothing.
        this.blocksConfirmed -= 1;
        block.confirmed = false;
        block.flash = this.now;
      } else {
        block.flash = this.now;
        const fresh = block.state > block.paidState;
        if (fresh) block.paidState = block.state;
        if (block.state === this.maxState && !block.confirmed) {
          block.confirmed = true;
          this.blocksConfirmed += 1;
          if (fresh) this.addScore(POINTS.CONFIRM);
          this.emit({ t: 'confirm', row: r, col: c });
        } else if (fresh) {
          this.addScore(POINTS.STEP);
        }
      }
    } else if (!block.confirmed) {
      block.state = Math.min(this.maxState, block.state + 1);
      block.paidState = Math.max(block.paidState, block.state);
      block.flash = this.now;
      if (block.state >= this.maxState) {
        block.confirmed = true;
        this.blocksConfirmed += 1;
        this.addScore(POINTS.CONFIRM);
        this.emit({ t: 'confirm', row: r, col: c });
      } else {
        this.addScore(POINTS.STEP);
      }
    }
    if (this.blocksConfirmed >= TOTAL_BLOCKS) this.onPyramidClear();
  }

  private useDisk(d: Disk) {
    d.used = true;
    this.addScore(POINTS.DISK);
    this.emit({ t: 'warp' });
    // Warp to the top, then a brief "drop" arc back onto the top block (which lands like any hop).
    const p = this.player;
    const top = blockPos(0, 0);
    p.row = 0; p.col = 0;
    p.falling = false;
    p.hopping = true;
    p.hopStart = this.now;
    p.hopFrom = { x: top.x, y: top.y - 80 };
    p.hopTo = top;
    p.hopDir = { dr: 0, dc: 0 };
  }

  private onPyramidClear() {
    this.pyramidsCleared += 1;
    const bonus = POINTS.CLEAR_BASE + POINTS.CLEAR_PER_LEVEL * this.level;
    this.addScore(bonus);
    this.emit({ t: 'clear', bonus });
    // Lock controls, then the next level after the pause.
    this.running = false;
    this.clearResumeAt = this.now + CLEAR_PAUSE_UNITS;
  }

  private loseLife() {
    this.lives -= 1;
    this.emit({ t: 'bonk' });
    if (this.lives <= 0) { this.endGame(); return; }
    // Respawn at the top.
    const p = this.player;
    p.row = 0; p.col = 0;
    p.hopping = false; p.falling = false; p.dead = false;
    p.hopTo = blockPos(0, 0);
  }

  // ─── Enemies ─────────────────────────────────────────────────────────
  // Red ball: drops in at the top, hops down in a random direction. Coily: chases the player.
  // Green validator: friendly — reaching the player's block confirms it, then it vanishes.
  private maybeSpawnEnemy(now: number) {
    if (now < this.nextEnemySpawnAt) return;
    this.nextEnemySpawnAt = now + Math.max(ms(1800), ms(4500) - this.level * ms(400)) + this.rng.next() * ms(1200);
    // 60% red ball, 25% green, 15% nothing.
    const roll = this.rng.next();
    if (roll < 0.60) this.spawn('red', now + ms(600), Math.max(ms(280), ms(480) - this.level * ms(15)));
    else if (roll < 0.85) this.spawn('green', now + ms(800), ms(400));
  }

  private spawn(kind: EnemyKind, nextHopAt: number, hopMs: number) {
    const pos = blockPos(0, 0);
    this.enemies.push({
      kind, row: 0, col: 0, hopping: true, hopStart: this.now - DROP_IN_UNITS,
      hopFrom: { x: pos.x, y: pos.y - 80 }, hopTo: pos, nextHopAt, hopMs,
      life: kind === 'green' ? GREEN_LIFE_UNITS : 0, born: this.now, dead: false,
    });
  }

  private spawnCoily(now: number) {
    this.spawn('coily', now + ms(800), Math.max(ms(380), ms(600) - this.level * ms(30)));
  }

  private maybeSpawnCoily(now: number) {
    // First coily (all levels), one-shot — no respawn once it's gone.
    if (this.coilyStage === 'none' && now >= this.coilySpawnAt) {
      this.coilyStage = 'snake';
      this.spawnCoily(now);
    }
    // Late-game escalation: a second coily from L5+.
    if (this.level >= 5 && this.coily2Stage === 'none' && now >= this.coily2SpawnAt) {
      this.coily2Stage = 'snake';
      this.spawnCoily(now);
    }
  }

  private stepEnemy(e: Enemy, now: number) {
    if (e.hopping) return;
    if (now < e.nextHopAt) return;
    let dr = 0, dc = 0;
    if (e.kind === 'red' || e.kind === 'green') {
      if (this.rng.next() < 0.5) { dr = 1; dc = 0; } else { dr = 1; dc = 1; }
    } else {
      // Coily chases the player (its logical square: the target of a hop in flight).
      const p = this.player;
      const goalR = p.row, goalC = p.col;
      if (goalR > e.row) {
        if (goalC <= e.col) { dr = 1; dc = 0; } else { dr = 1; dc = 1; }
      } else if (goalR < e.row) {
        if (goalC < e.col) { dr = -1; dc = -1; } else { dr = -1; dc = 0; }
      } else {
        // Same row — hop sideways via a down-up zigzag.
        if (goalC < e.col) { dr = 1; dc = 0; }
        else if (goalC > e.col) { dr = 1; dc = 1; }
        else { dr = 1; dc = this.rng.next() < 0.5 ? 0 : 1; }
      }
    }
    const toR = e.row + dr;
    const toC = e.col + dc;
    // Off the pyramid: enemies fall.
    if (toR < 0 || toR >= ROWS || toC < 0 || toC > toR) {
      e.dead = true;
      this.enemiesDodged += 1;
      return;
    }
    const from = blockPos(e.row, e.col);
    const to = blockPos(toR, toC);
    e.row = toR;
    e.col = toC;
    e.hopping = true;
    e.hopStart = now;
    e.hopFrom = from;
    e.hopTo = to;
  }

  private tickEnemies(now: number) {
    const p = this.player;
    for (let i = 0; i < this.enemies.length; i++) {
      const e = this.enemies[i];
      if (e.dead) continue;
      if (e.hopping) {
        if (now - e.hopStart >= e.hopMs) {
          e.hopping = false;
          e.nextHopAt = now + Math.max(ms(120), e.hopMs * 0.4);
          this.onEnemyLand(e);
          if (this.gameOver) return;
        }
      } else {
        this.stepEnemy(e, now);
      }
      // Green creature lifespan.
      if (e.kind === 'green' && now - e.born > e.life) e.dead = true;
      // Collision with the player (only when both are grounded on the same block).
      if (!e.dead && !e.hopping && !p.hopping && !p.dead && e.row === p.row && e.col === p.col) {
        if (e.kind === 'red' || e.kind === 'coily') {
          this.loseLife();
          return; // (the original returned here, before pruning the dead)
        }
        this.healBlock(p.row, p.col);
        e.dead = true;
      }
    }
    this.enemies = this.enemies.filter((e) => !e.dead);
  }

  private onEnemyLand(e: Enemy) {
    const p = this.player;
    if (!p.hopping && !p.dead && e.row === p.row && e.col === p.col) {
      if (e.kind === 'red' || e.kind === 'coily') {
        this.loseLife();
      } else {
        this.healBlock(p.row, p.col);
        e.dead = true;
      }
    }
  }

  /** Green validator payoff: instantly complete + confirm a block. */
  private healBlock(r: number, c: number) {
    const b = this.blocks[r][c];
    if (b.confirmed) return;
    b.state = this.maxState;
    b.confirmed = true;
    this.blocksConfirmed += 1;
    // A cube already confirmed once this level (lost to an over-hop) does not pay its 100 again.
    if (b.paidState < this.maxState) this.addScore(POINTS.CONFIRM);
    b.paidState = this.maxState;
    b.flash = this.now;
    this.emit({ t: 'confirm', row: r, col: c });
    if (this.blocksConfirmed >= TOTAL_BLOCKS) this.onPyramidClear();
  }

  // ─── Main update (the original's update(now), score-deciding parts) ─
  private update(now: number) {
    if (!this.running) return;
    const p = this.player;
    if (p.hopping) {
      if (now - p.hopStart >= HOP_UNITS) {
        p.hopping = false;
        this.onPlayerLand();
      }
    } else if (p.falling) {
      if (now - p.fallStart >= FALL_UNITS) {
        p.falling = false;
        this.loseLife();
      }
    }
    // Once the game is over nothing else may move the score (the original posted it at this moment).
    if (this.gameOver) return;
    this.maybeSpawnEnemy(now);
    this.maybeSpawnCoily(now);
    this.tickEnemies(now);
  }

  summary(): Record<string, number> {
    return {
      blocksConfirmed: this.blocksConfirmed + this.pyramidsCleared * TOTAL_BLOCKS,
      pyramidsCleared: this.pyramidsCleared,
      level: this.level,
      enemiesDodged: this.enemiesDodged,
    };
  }

  hash(): string {
    const p = this.player;
    const v: number[] = [
      this.tick, this.score, this.lives, this.level, this.blocksConfirmed, this.pyramidsCleared, this.enemiesDodged,
      this.maxState, this.running ? 1 : 0, this.gameOver ? 1 : 0, this.clearResumeAt,
      p.row, p.col, p.hopping ? 1 : 0, p.hopStart, p.falling ? 1 : 0, p.fallStart,
      this.nextEnemySpawnAt, this.coilyStage === 'snake' ? 1 : 0, this.coilySpawnAt,
      this.coily2Stage === 'snake' ? 1 : 0, this.coily2SpawnAt, this.rng.getState(),
    ];
    for (const row of this.blocks) for (const b of row) v.push(b.state, b.confirmed ? 1 : 0, b.paidState);
    for (const d of this.disks) v.push(d.used ? 1 : 0);
    v.push(this.enemies.length);
    for (const e of this.enemies) v.push(KIND_CODE[e.kind], e.row, e.col, e.hopping ? 1 : 0, e.hopStart, e.nextHopAt, e.hopMs, e.born);
    return hashNumbers(v);
  }
}
