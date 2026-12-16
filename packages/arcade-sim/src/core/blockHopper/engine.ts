// lib/arcade/blockHopper/engine.ts — Block Hopper as a replay-kit engine (lib/arcade/replay/kit).
import type { ReplayEngine } from '../replay/kit/engine.js';
import { BTN_MASK, TICK_HZ } from './sim/geometry.js';
import { BlockHopper, ENGINE_VERSION, MAX_RUN_TICKS } from './sim/hopper.js';
import { seedFromSession } from './sim/seed.js';

export const BLOCK_HOPPER_ENGINE: ReplayEngine = {
  slug: 'block-hopper',
  version: ENGINE_VERSION,
  tickHz: TICK_HZ,
  buttonMask: BTN_MASK,
  /** The sim ends every run at the hour mark, so no honest log is longer. */
  maxLogTicks: MAX_RUN_TICKS,
  seed: seedFromSession,
  create: (seed) => new BlockHopper(seed),
};
