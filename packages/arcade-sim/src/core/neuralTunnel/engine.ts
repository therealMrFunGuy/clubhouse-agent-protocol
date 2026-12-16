// lib/arcade/neuralTunnel/engine.ts — Neural Tunnel as a replay-kit engine (lib/arcade/replay/kit).
import type { ReplayEngine } from '../replay/kit/engine.js';
import { BTN_MASK, ENGINE_VERSION, MAX_RUN_TICKS, TICK_HZ, Tunnel } from './sim/tunnel.js';
import { seedFromSession } from './sim/seed.js';

export const NEURAL_TUNNEL_ENGINE: ReplayEngine = {
  slug: 'neural-tunnel',
  version: ENGINE_VERSION,
  tickHz: TICK_HZ,
  buttonMask: BTN_MASK,
  /** The sim ends every run at the hour mark, so no honest log is longer. */
  maxLogTicks: MAX_RUN_TICKS,
  seed: seedFromSession,
  create: (seed) => new Tunnel(seed),
};
