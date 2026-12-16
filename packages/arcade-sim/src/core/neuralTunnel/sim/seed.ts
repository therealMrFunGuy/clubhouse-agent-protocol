// lib/arcade/neuralTunnel/sim/seed.ts — a run's seed comes from the paid session
// (lib/arcade/replay/kit/engine.ts seedFromSession; the prefix keeps it independent of other cabinets).
import { seedFromSession as kitSeed } from '../../replay/kit/engine.js';

export function seedFromSession(sessionId: string): number {
  return kitSeed('neural-tunnel-v1:', sessionId);
}
