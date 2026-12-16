// lib/arcade/blockHopper/sim/geometry.ts — the pyramid, its clock and its buttons. Shared by the sim and
// the page's renderer (ported from public/games/block-hopper/index.html, unchanged).

/** Ticks per second of game time. */
export const TICK_HZ = 60;
/** Seconds per tick (the page's fixed-step accumulator). */
export const STEP = 1 / TICK_HZ;
/**
 * Game time is kept in exact integers: one unit is 1/3 ms, so a 60 Hz tick is exactly 50 units and every
 * millisecond constant of the original page (300 ms hop, 1800 ms clear pause…) is a whole number.
 */
export const UNITS_PER_MS = 3;
export const TICK_UNITS = 50;

/**
 * One bit per diagonal. The page sets a bit for exactly ONE tick per keydown (auto-repeat included),
 * which is what the original's keydown handler did: every keydown called tryHop once.
 */
export const BTN = { UP_LEFT: 1, UP_RIGHT: 2, DOWN_LEFT: 4, DOWN_RIGHT: 8 } as const;
export const BTN_MASK = 0x0f;
/** (row, col) deltas per button, in the order a tick's bits are tried. */
export const DIRS: readonly { bit: number; dr: number; dc: number }[] = [
  { bit: BTN.UP_LEFT, dr: -1, dc: -1 },
  { bit: BTN.UP_RIGHT, dr: -1, dc: 0 },
  { bit: BTN.DOWN_LEFT, dr: 1, dc: 0 },
  { bit: BTN.DOWN_RIGHT, dr: 1, dc: 1 },
];

// 7 rows of cubes: row 0 = top (1 cube), row 6 = bottom (7 cubes). blocks[row][col], col in 0..row.
export const ROWS = 7;
export const TOTAL_BLOCKS = 1 + 2 + 3 + 4 + 5 + 6 + 7; // 28

export const LOGICAL_W = 480;
export const LOGICAL_H = 720;
export const CUBE_W = 56;
export const CUBE_H = 28;
export const CUBE_SIDE_H = 28;
export const PYRAMID_TOP_X = LOGICAL_W / 2;
export const PYRAMID_TOP_Y = 130;
export const ROW_DROP_Y = CUBE_H + CUBE_SIDE_H;

export interface Pt { x: number; y: number }

/** Centre of a cube's top face. */
export function blockPos(row: number, col: number): Pt {
  return { x: PYRAMID_TOP_X + (col - row / 2) * CUBE_W, y: PYRAMID_TOP_Y + row * ROW_DROP_Y };
}

/** Where a hop off the pyramid visually ends (a short projection; the landing then catches or falls). */
export function offPyramidLanding(fromR: number, fromC: number, dr: number, dc: number): Pt {
  const from = blockPos(fromR, fromC);
  let ox = 0, oy = 0;
  if (dr === -1 && dc === -1) { ox = -CUBE_W / 2; oy = -ROW_DROP_Y * 0.7; }
  if (dr === -1 && dc === 0) { ox = CUBE_W / 2; oy = -ROW_DROP_Y * 0.7; }
  if (dr === 1 && dc === 0) { ox = -CUBE_W / 2; oy = ROW_DROP_Y * 0.7; }
  if (dr === 1 && dc === 1) { ox = CUBE_W / 2; oy = ROW_DROP_Y * 0.7; }
  return { x: from.x + ox, y: from.y + oy };
}

/** A disk sits beside row `row`, just off the pyramid on its side. */
export function diskScreenPos(side: 'L' | 'R', row: number): Pt {
  const pivot = blockPos(row, side === 'L' ? -1 : row + 1);
  return { x: pivot.x, y: pivot.y - 6 };
}
