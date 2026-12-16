// lib/arcade/neuralTunnel/sim/tunnel.ts — one Neural Tunnel run, tick by tick.
//
// A run is (seed, input log). The browser steps this at 60 Hz with the buttons the player held; the
// server steps it again with the recorded log and records the score IT produces. Same code, same
// bits, so an honest run replays to the same score and a forged number has nothing to stand on.
//
// Rules for this file: no engine trig, no Math.random, no clocks. Randomness comes only from
// `this.rng` (seeded from the paid session), drawn in the original's order. Sound, explosions and
// flashes are emitted as `fx` events for the page to show; the sim never touches the DOM or the speakers.
//
// Ported line for line from the original page (public/games/neural-tunnel/index.html before the
// replay conversion). The gameplay is unchanged, except:
//   - the 5,000,000 in-game score clamp is gone (a replayed score is a real score);
//   - dt is the fixed 1/60 s tick (the old page ran one variable-dt update per animation frame);
//   - the two setTimeouts (the 2.4 s wave-clear pause, the zapper's 50 ms re-check) are tick counts
//     (the re-check is the end-of-tick checkWaveClear, which the old page also ran every frame);
//   - when the last life goes, the tick stops there: the old page posted the score at that moment
//     and ignored anything the rest of that frame did;
//   - a run ends by itself after an hour of play (a player who only dodges never clears a wave).
// The tube's screen geometry (shapes, rotation, positions) is drawing only: no rule reads it, so it
// stays on the page.

import { TWO_PI, createPrng, sinr, type Prng } from '../../replay/kit/detMath.js';
import { hashNumbers } from '../../replay/kit/engine.js';

export const TICK_HZ = 60;
/** One tick of game time, in seconds (the old page's `dt`). */
export const STEP = 1 / TICK_HZ;

export const LANES = 16;
/** Far end of the tube (depth 1). */
export const Z_MAX = 1.0;
/** The rim, where the player rides (depth 0). */
export const Z_MIN = 0.0;
export const SHAPES = ['circle', 'square', 'star', 'loop'] as const;
export type Shape = (typeof SHAPES)[number];

export type EnemyType = 'flipper' | 'pulsar' | 'tanker' | 'fuseball';
export const ENEMY: Readonly<Record<EnemyType, { color: string; score: number; speed: number; hp: number; size: number }>> = {
  flipper:  { color: '#ff00ff', score:  50, speed: 0.060, hp: 1, size: 18 },
  pulsar:   { color: '#ff77ff', score: 100, speed: 0.055, hp: 1, size: 20 },
  tanker:   { color: '#c084fc', score: 150, speed: 0.045, hp: 2, size: 26 },
  fuseball: { color: '#fb7185', score: 200, speed: 0.075, hp: 1, size: 16 },
};

/** Button bits the sim reads. Nothing else about the keyboard or touch screen reaches it. */
export const BTN = {
  LEFT: 1 << 0,   // press: one lane left; hold: glide
  RIGHT: 1 << 1,  // press: one lane right; hold: glide
  FIRE: 1 << 2,   // press: one shot; hold: auto-fire
  ZAP: 1 << 3,    // press: superzapper (one per wave)
} as const;
export const BTN_MASK = 0x0f;

export const ENGINE_VERSION = 1;
/** A run ends by itself after 60 minutes of play (far beyond any real run). */
export const MAX_RUN_TICKS = 60 * 60 * TICK_HZ;
/** The pause between a cleared wave and the next (the old page's setTimeout(…, 2400)). */
export const WAVE_CLEAR_TICKS = Math.round(2.4 * TICK_HZ);

export interface Enemy {
  type: EnemyType; lane: number; laneFrac: number; targetLane: number; z: number; hp: number;
  speed: number; pulsePhase: number; flipTimer: number; shield: number;
}
export interface RimWalker {
  type: EnemyType; lane: number; laneFrac: number; hp: number; pulsePhase: number; walkDir: number; walkSpeed: number;
}
export interface Bullet { lane: number; z: number; life: number }

/** What the page shows/plays; `x` is a lane position (lane + laneFrac), `z` the depth. */
export type Fx =
  | { t: 'shot' }
  | { t: 'boom'; x: number; z: number }   // a kill: explosion + sound
  | { t: 'spark'; x: number; z: number }  // a shield/tanker hit or a zapped enemy: explosion, no sound of its own
  | { t: 'zap' }
  | { t: 'clear' }
  | { t: 'hurt' }
  | { t: 'wave'; wave: number }
  | { t: 'over' };

export class Tunnel {
  score = 0;
  wave = 1;
  lives = 3;
  zappers = 1;
  combo = 1;                // 1..3
  comboKills = 0;           // consecutive kills since the last hit
  enemiesKilled = 0;
  wavesCleared = 0;
  perfectWaves = 0;
  maxCombo = 1;
  lostLifeThisWave = false;
  playerLane = 0;           // 0..LANES-1
  moveLeft = false;
  moveRight = false;
  moveCooldown = 0;         // seconds before the held glide moves again
  firingHeld = false;
  fireCooldown = 0;
  bullets: Bullet[] = [];
  enemies: Enemy[] = [];
  rimWalkers: RimWalker[] = [];
  toSpawn = 0;
  spawnTimer = 0;           // ms
  spawnInterval = 600;      // ms
  tubeShape: Shape = 'circle';
  /** Drawing only (the tube's slow spin); no rule reads it. */
  tubeRotation = 0;
  /** Drawing only (the "WAVE N" splash fade). */
  waveTransition = 0;
  /** A wave was cleared; the next starts when clearTicks runs out (the old _waveClearing guard). */
  waveClearing = false;
  clearTicks = 0;
  over = false;
  /** Ticks stepped so far. */
  ticks = 0;
  /** Every enemy that ever entered the tube (spawns, splits, tanker fuseballs). Tests read it. */
  spawnedTotal = 0;
  /** Events from the last step, for the page to show (cleared at the start of each step). */
  fx: Fx[] = [];
  private rng: Prng;
  private prevMask = 0;

  constructor(seed: number) {
    this.rng = createPrng(seed >>> 0);
    this.startWave(1);
  }

  get isOver(): boolean { return this.over; }

  // ── Game flow ──────────────────────────────────────────────────
  private startWave(n: number) {
    this.wave = n;
    this.lostLifeThisWave = false;
    this.zappers = 1;
    const count = Math.min(60, 30 + (n - 1) * 4);
    this.toSpawn = count;
    this.spawnTimer = 0;
    this.spawnInterval = Math.max(220, 600 - n * 18);
    // pick shape based on wave block of 8
    this.tubeShape = SHAPES[Math.floor((n - 1) / 8) % SHAPES.length];
    this.waveTransition = 2.0;
    this.tubeRotation = ((n - 1) * 0.14) % TWO_PI;
    this.fx.push({ t: 'wave', wave: n });
  }

  private endGame() {
    this.over = true;
    this.fx.push({ t: 'over' });
  }

  private checkWaveClear() {
    // Exactly ONE bonus per wave: the condition stays true for the whole pause, so the flag guards it.
    if (this.waveClearing) return;
    if (this.toSpawn <= 0 && this.enemies.length === 0 && this.rimWalkers.length === 0 && !this.over) {
      this.waveClearing = true;
      this.clearTicks = WAVE_CLEAR_TICKS;
      this.wavesCleared++;
      const bonus = 500 * this.wave;
      let total = bonus;
      if (!this.lostLifeThisWave) {
        this.perfectWaves++;
        total += 1000;
      }
      this.addScore(total);
      this.fx.push({ t: 'clear' });
    }
  }

  private addScore(n: number) {
    this.score += n;
  }

  // ── Spawning ───────────────────────────────────────────────────
  private spawnEnemy() {
    const rnd = this.rng.next;
    const lane = Math.floor(rnd() * LANES);
    const types = enemyTypesForWave(this.wave);
    const type = types[Math.floor(rnd() * types.length)];
    const def = ENEMY[type];
    const speed = def.speed * (0.85 + rnd() * 0.3) * (1 + (this.wave - 1) * 0.04);
    const pulsePhase = rnd() * TWO_PI;
    const flipTimer = 1.5 + rnd() * 1.0;
    // From wave 8 on, weak (1-hp) entities may carry a single-hit shield.
    const shield = (this.wave >= 8 && def.hp <= 1 && rnd() < 0.3) ? 1 : 0;
    this.enemies.push({ type, lane, laneFrac: 0, targetLane: lane, z: Z_MAX, hp: def.hp, speed, pulsePhase, flipTimer, shield });
    this.spawnedTotal++;
    this.toSpawn--;
  }

  // ── Player firing ──────────────────────────────────────────────
  private fireBullet() {
    this.bullets.push({ lane: this.playerLane, z: Z_MIN, life: 1.0 });
    this.fx.push({ t: 'shot' });
  }

  private zapper() {
    if (this.zappers <= 0) return;
    this.zappers--;
    // kill everything on screen at 50% score
    const killList = [...this.enemies, ...this.rimWalkers];
    for (const e of killList) {
      const def = ENEMY[e.type];
      this.addScore(Math.round(def.score * 0.5));
      this.fx.push({ t: 'spark', x: e.lane + e.laneFrac, z: 'z' in e ? e.z : 0 }); // the zap has its own sound
      this.enemiesKilled++;
    }
    this.enemies.length = 0;
    this.rimWalkers.length = 0;
    this.fx.push({ t: 'zap' });
    // reset combo (zapper does not chain)
    this.comboKills = 0;
    this.combo = 1;
  }

  // ── Hit handling ───────────────────────────────────────────────
  private killEnemy(e: { type: EnemyType; lane: number; laneFrac: number; z: number }, splitAllowed = true) {
    const def = ENEMY[e.type];
    this.comboKills++;
    if (this.comboKills >= 6) this.combo = 3;
    else if (this.comboKills >= 3) this.combo = 2;
    else this.combo = 1;
    if (this.combo > this.maxCombo) this.maxCombo = this.combo;
    this.addScore(def.score * this.combo);
    this.enemiesKilled++;
    this.fx.push({ t: 'boom', x: e.lane + e.laneFrac, z: e.z });

    // Flipper splits on death if alive >= mid-tube and wave > 1
    if (splitAllowed && e.type === 'flipper' && this.wave > 1 && e.z > 0.35 && this.rng.next() < 0.4) {
      const def2 = ENEMY.flipper;
      for (let i = 0; i < 2; i++) {
        const newLane = (e.lane + (i === 0 ? -1 : 1) + LANES) % LANES;
        this.enemies.push({ type: 'flipper', lane: newLane, laneFrac: 0, targetLane: newLane, z: e.z * 0.85, hp: 1, speed: def2.speed * 1.1, pulsePhase: 0, flipTimer: 2, shield: 0 });
        this.spawnedTotal++;
      }
    }
    // Tanker spawns fuseballs in adjacent lanes
    if (e.type === 'tanker') {
      for (let i = 0; i < 2; i++) {
        const newLane = (e.lane + (i === 0 ? -1 : 1) + LANES) % LANES;
        const def2 = ENEMY.fuseball;
        this.enemies.push({ type: 'fuseball', lane: newLane, laneFrac: 0, targetLane: newLane, z: e.z, hp: 1, speed: def2.speed * 1.1, pulsePhase: 0, flipTimer: 0.3, shield: 0 });
        this.spawnedTotal++;
      }
    }
  }

  private hitPlayer() {
    this.lives--;
    this.lostLifeThisWave = true;
    this.combo = 1;
    this.comboKills = 0;
    this.fx.push({ t: 'hurt' });
    // clear rim-walkers so player doesn't immediately die again
    this.rimWalkers.length = 0;
    if (this.lives <= 0) this.endGame();
  }

  private movePlayer(dir: number, immediate: boolean) {
    this.playerLane = (this.playerLane + dir + LANES) % LANES;
    if (immediate) this.moveCooldown = 0.16; // brief pause before glide auto-fires
  }

  /** Advance one tick with the buttons held this tick. */
  step(mask: number): void {
    if (this.over) return;
    this.fx.length = 0;
    const m = mask & BTN_MASK;
    const pressed = m & ~this.prevMask;
    this.prevMask = m;

    // The wave-clear pause ends (the old setTimeout fired between frames, before the next update).
    if (this.waveClearing && --this.clearTicks <= 0) {
      this.waveClearing = false;
      this.startWave(this.wave + 1);
    }

    // Key presses (the old keydown handlers; held keys never repeat).
    if (pressed & BTN.LEFT) this.movePlayer(-1, true);
    if (pressed & BTN.RIGHT) this.movePlayer(1, true);
    if (pressed & BTN.FIRE) { this.fireBullet(); this.fireCooldown = 0.12; }
    if (pressed & BTN.ZAP) this.zapper();
    this.moveLeft = (m & BTN.LEFT) !== 0;
    this.moveRight = (m & BTN.RIGHT) !== 0;
    this.firingHeld = (m & BTN.FIRE) !== 0;

    this.update(STEP);

    this.ticks++;
    if (!this.over && this.ticks >= MAX_RUN_TICKS) this.endGame();
  }

  private update(dt: number) {
    // Background tube slowly rotates (drawing only)
    this.tubeRotation += dt * 0.05;
    // Wave intro fade (drawing only)
    if (this.waveTransition > 0) this.waveTransition = Math.max(0, this.waveTransition - dt * 0.8);

    // Player glide while held
    this.moveCooldown = Math.max(0, this.moveCooldown - dt);
    if (this.moveCooldown <= 0) {
      if (this.moveLeft && !this.moveRight) {
        this.movePlayer(-1, false);
        this.moveCooldown = 0.10;
      } else if (this.moveRight && !this.moveLeft) {
        this.movePlayer(1, false);
        this.moveCooldown = 0.10;
      }
    }

    // Auto-fire while held
    this.fireCooldown = Math.max(0, this.fireCooldown - dt);
    if (this.firingHeld && this.fireCooldown <= 0) {
      this.fireBullet();
      this.fireCooldown = 0.14;
    }

    // Spawn enemies
    this.spawnTimer += dt * 1000;
    while (this.toSpawn > 0 && this.spawnTimer >= this.spawnInterval) {
      this.spawnEnemy();
      this.spawnTimer -= this.spawnInterval;
    }

    // Update bullets
    const bullets = this.bullets, enemies = this.enemies;
    for (let i = bullets.length - 1; i >= 0; i--) {
      const b = bullets[i];
      b.z += dt * 1.5;
      if (b.z >= Z_MAX) {
        bullets.splice(i, 1);
        continue;
      }
      // Swept collision: does the enemy's z fall anywhere in the interval the bullet swept this tick?
      const bPrevZ = b.z - dt * 1.5;
      for (let j = enemies.length - 1; j >= 0; j--) {
        const e = enemies[j];
        if (e.lane === b.lane && e.z >= bPrevZ - 0.03 && e.z <= b.z + 0.03) {
          if (e.shield > 0) {
            // shield absorbs a single hit
            e.shield--;
            this.fx.push({ t: 'spark', x: e.lane + e.laneFrac, z: e.z });
            bullets.splice(i, 1);
            break;
          }
          e.hp--;
          if (e.hp <= 0) {
            enemies.splice(j, 1);
            this.killEnemy(e);
          } else {
            // tanker hit, sparks
            this.fx.push({ t: 'spark', x: e.lane + e.laneFrac, z: e.z });
          }
          bullets.splice(i, 1);
          break;
        }
      }
    }

    // Update enemies
    for (let i = enemies.length - 1; i >= 0; i--) {
      const e = enemies[i];
      e.pulsePhase += dt * 4;
      e.z -= e.speed * dt;

      // Fuseball lane-jitter
      if (e.type === 'fuseball') {
        e.flipTimer -= dt;
        if (e.flipTimer <= 0) {
          e.targetLane = (e.lane + (this.rng.next() < 0.5 ? -1 : 1) + LANES) % LANES;
          e.flipTimer = 0.4 + this.rng.next() * 0.4;
        }
        // glide laneFrac toward targetLane
        const diff = ((e.targetLane - e.lane + LANES + LANES / 2) % LANES) - LANES / 2;
        e.laneFrac += Math.sign(diff) * dt * 3;
        if (Math.abs(e.laneFrac) >= 1) {
          e.lane = (e.lane + Math.sign(e.laneFrac) + LANES) % LANES;
          e.laneFrac = 0;
          e.targetLane = e.lane;
        }
      }

      // Pulsar pulsing damage when in the player's lane and close (z < 0.35), even off the rim
      if (e.type === 'pulsar') {
        const pulseOn = sinr(e.pulsePhase) > 0.65;
        if (pulseOn && e.lane === this.playerLane && e.z < 0.35) {
          enemies.splice(i, 1);
          this.hitPlayer();
          if (this.over) return;
          continue;
        }
      }

      // Reached rim → becomes a rim-walker
      if (e.z <= Z_MIN) {
        enemies.splice(i, 1);
        // immediate hit if it lands on the player's lane
        if (e.lane === this.playerLane) {
          this.hitPlayer();
          if (this.over) return;
          continue;
        }
        this.rimWalkers.push({
          type: e.type, lane: e.lane, laneFrac: 0, hp: e.hp, pulsePhase: e.pulsePhase,
          walkDir: (((this.playerLane - e.lane + LANES) % LANES) <= LANES / 2) ? 1 : -1,
          walkSpeed: 0.55, // lanes per second
        });
      }
    }

    // Update rim-walkers
    const walkers = this.rimWalkers;
    for (let i = walkers.length - 1; i >= 0; i--) {
      const r = walkers[i];
      r.pulsePhase += dt * 4;
      // Step toward player along the rim
      const moveAmt = r.walkSpeed * dt;
      r.laneFrac += r.walkDir * moveAmt;
      if (r.laneFrac >= 1) {
        r.lane = (r.lane + 1 + LANES) % LANES;
        r.laneFrac -= 1;
      } else if (r.laneFrac <= -1) {
        r.lane = (r.lane - 1 + LANES) % LANES;
        r.laneFrac += 1;
      }
      // re-aim direction toward player now and then
      if (this.rng.next() < 0.04) {
        r.walkDir = (((this.playerLane - r.lane + LANES) % LANES) <= LANES / 2) ? 1 : -1;
      }
      // collision with player
      if (r.lane === this.playerLane && Math.abs(r.laneFrac) < 0.5) {
        walkers.splice(i, 1);
        this.hitPlayer();
        if (this.over) return;
        // hitPlayer cleared every walker. (The old page `continue`d here and read the emptied array:
        // a TypeError that stopped its animation loop, freezing the game mid-run with nothing posted.)
        break;
      }
      // A bullet hits a rim-walker only point-blank: same lane, bullet still near the rim
      for (let bi = bullets.length - 1; bi >= 0; bi--) {
        const b = bullets[bi];
        if (b.lane === r.lane && b.z < 0.08) {
          walkers.splice(i, 1);
          this.killEnemy({ type: r.type, lane: r.lane, laneFrac: r.laneFrac, z: 0 }, false);
          bullets.splice(bi, 1);
          break;
        }
      }
    }

    this.checkWaveClear();
  }

  /** What the run proved, for the score row (the old page's metadata, plus the wave reached). */
  summary() {
    return {
      wave: this.wave, wavesCleared: this.wavesCleared, enemiesKilled: this.enemiesKilled,
      perfectWaves: this.perfectWaves, maxCombo: this.maxCombo,
    };
  }

  /** FNV-1a over the state that decides the score: two runs that agree here played the same game. */
  hash(): string {
    const n: number[] = [
      this.ticks, this.score, this.wave, this.lives, this.zappers, this.combo, this.comboKills, this.enemiesKilled,
      this.wavesCleared, this.perfectWaves, this.maxCombo, this.lostLifeThisWave ? 1 : 0, this.playerLane,
      this.moveCooldown, this.fireCooldown, this.toSpawn, this.spawnTimer, this.waveClearing ? 1 : 0, this.clearTicks,
      this.over ? 1 : 0, this.prevMask, this.rng.getState(), this.bullets.length, this.enemies.length, this.rimWalkers.length,
    ];
    for (const b of this.bullets) n.push(b.lane, b.z);
    for (const e of this.enemies) n.push(TYPE_ID[e.type], e.lane, e.laneFrac, e.targetLane, e.z, e.hp, e.speed, e.pulsePhase, e.flipTimer, e.shield);
    for (const r of this.rimWalkers) n.push(TYPE_ID[r.type], r.lane, r.laneFrac, r.hp, r.walkDir);
    return hashNumbers(n);
  }
}

const TYPE_ID: Readonly<Record<EnemyType, number>> = { flipper: 1, pulsar: 2, tanker: 3, fuseball: 4 };

export function enemyTypesForWave(w: number): EnemyType[] {
  if (w === 1) return ['flipper'];
  if (w === 2) return ['flipper', 'flipper', 'pulsar'];
  if (w === 3) return ['flipper', 'flipper', 'pulsar', 'tanker'];
  // Past wave 8 the threat mix skews toward tougher, faster entities.
  if (w >= 9) return ['flipper', 'pulsar', 'pulsar', 'tanker', 'tanker', 'fuseball', 'fuseball'];
  return ['flipper', 'flipper', 'pulsar', 'tanker', 'fuseball'];
}

