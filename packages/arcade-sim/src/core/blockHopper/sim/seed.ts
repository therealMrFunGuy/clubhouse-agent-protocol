// lib/arcade/blockHopper/sim/seed.ts — a run's enemy rolls come from the paid session
// (lib/arcade/replay/kit/engine.ts seedFromSession; the prefix keeps it independent of other cabinets).
import { seedFromSession as kitSeed } from '../../replay/kit/engine.js';

export function seedFromSession(sessionId: string): number {
  return kitSeed('block-hopper-v1:', sessionId);
}
