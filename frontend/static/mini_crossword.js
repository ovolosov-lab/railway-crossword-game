// Mini-crossword layout builder.
// Packs a handful of words (typically 3-7, 3-15 letters) into a compact grid
// with letter crossings. Disconnected "islands" are allowed and parked in rows
// below the main block. Pure function, no dependencies.

const norm = (word) => String(word).toUpperCase().replace(/Ё/g, "Е");

const key = (x, y) => `${x},${y}`;
const parseKey = (k) => k.split(",").map(Number);

function tryPlace(grid, chars, anchor, anchorIndex, wordIndex) {
  const dir = anchor.dir === "h" ? "v" : "h";
  const cellX = anchor.dir === "h" ? anchor.x + anchorIndex : anchor.x;
  const cellY = anchor.dir === "h" ? anchor.y : anchor.y + anchorIndex;
  const x = dir === "h" ? cellX - wordIndex : cellX;
  const y = dir === "v" ? cellY - wordIndex : cellY;
  const at = (gx, gy) => grid.get(key(gx, gy));
  let crossings = 0;
  for (let i = 0; i < chars.length; i++) {
    const gx = dir === "h" ? x + i : x;
    const gy = dir === "v" ? y + i : y;
    const occupied = at(gx, gy);
    if (occupied !== undefined) {
      if (occupied !== chars[i]) return null;
      crossings++;
    } else if (dir === "h"
      ? at(gx, gy - 1) !== undefined || at(gx, gy + 1) !== undefined
      : at(gx - 1, gy) !== undefined || at(gx + 1, gy) !== undefined) return null;
  }
  if (crossings === chars.length) return null; // would fully overlay another word
  if (dir === "h"
    ? at(x - 1, y) !== undefined || at(x + chars.length, y) !== undefined
    : at(x, y - 1) !== undefined || at(x, y + chars.length) !== undefined) return null;
  return { x, y, dir, crossings };
}

function bboxOf(grid) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const k of grid.keys()) {
    const [x, y] = parseKey(k);
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  }
  return { minX, maxX, minY, maxY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

function layoutOrder(items) {
  const grid = new Map();
  const placed = [];
  const place = (item, spot) => {
    const chars = [...norm(item.word)];
    for (let i = 0; i < chars.length; i++) {
      grid.set(key(spot.dir === "h" ? spot.x + i : spot.x, spot.dir === "v" ? spot.y + i : spot.y), chars[i]);
    }
    placed.push({ item, spot });
  };

  place(items[0], { x: 0, y: 0, dir: "h" });

  const unplaced = [];
  for (const item of items.slice(1)) {
    const chars = [...norm(item.word)];
    const box = bboxOf(grid);
    let best = null;
    let bestScore = -Infinity;
    for (const anchor of placed) {
      const anchorChars = [...norm(anchor.item.word)];
      for (let ai = 0; ai < anchorChars.length; ai++) {
        for (let wi = 0; wi < chars.length; wi++) {
          if (anchorChars[ai] !== chars[wi]) continue;
          const spot = tryPlace(grid, chars, { ...anchor.spot, dir: anchor.spot.dir }, ai, wi);
          if (!spot) continue;
          const nMinX = Math.min(box.minX, spot.x);
          const nMaxX = Math.max(box.maxX, spot.dir === "h" ? spot.x + chars.length - 1 : spot.x);
          const nMinY = Math.min(box.minY, spot.y);
          const nMaxY = Math.max(box.maxY, spot.dir === "v" ? spot.y + chars.length - 1 : spot.y);
          const growth = (nMaxX - nMinX + 1) * (nMaxY - nMinY + 1) - box.w * box.h;
          const aspect = Math.abs((nMaxX - nMinX) - (nMaxY - nMinY)) - Math.abs(box.w - box.h);
          const score = spot.crossings * 10 - growth * 2 - Math.max(aspect, 0);
          if (score > bestScore) { best = spot; bestScore = score; }
        }
      }
    }
    if (best) place(item, best);
    else unplaced.push(item);
  }

  // Park words that share no letters with anything as island rows below.
  if (unplaced.length) {
    const box = bboxOf(grid);
    let rowX = box.minX;
    let rowY = box.maxY + 2;
    for (const item of unplaced) {
      const len = norm(item.word).length;
      if (rowX > box.minX && rowX + len - 1 > box.maxX) { rowX = box.minX; rowY += 2; }
      place(item, { x: rowX, y: rowY, dir: "h" });
      rowX += len + 1;
    }
  }

  // Normalize to (0,0), collect cells, count crossings and true islands.
  const box = bboxOf(grid);
  const claims = new Map();
  for (const { item, spot } of placed) {
    const chars = [...norm(item.word)];
    for (let i = 0; i < chars.length; i++) {
      const k = key(spot.dir === "h" ? spot.x + i : spot.x, spot.dir === "v" ? spot.y + i : spot.y);
      claims.set(k, (claims.get(k) ?? 0) + 1);
    }
  }
  const crossings = [...claims.values()].filter((n) => n > 1).length;
  let islands = 0;
  for (const { item, spot } of placed) {
    const len = norm(item.word).length;
    let shared = false;
    for (let i = 0; i < len && !shared; i++) {
      const k = key(spot.dir === "h" ? spot.x + i : spot.x, spot.dir === "v" ? spot.y + i : spot.y);
      if (claims.get(k) > 1) shared = true;
    }
    if (!shared) islands++;
  }

  const shiftX = box.minX;
  const shiftY = box.minY;
  const words = placed.map(({ item, spot }) => ({
    word: item.word,
    ...(item.clue !== undefined ? { clue: item.clue } : {}),
    ...(item.id !== undefined ? { id: item.id } : {}),
    x: spot.x - shiftX,
    y: spot.y - shiftY,
    dir: spot.dir,
  }));
  const cells = [...grid.entries()].map(([k, ch]) => {
    const [x, y] = parseKey(k);
    return { x: x - shiftX, y: y - shiftY, ch };
  });

  return {
    width: box.w,
    height: box.h,
    words,
    cells,
    crossings,
    islands,
  };
}

function permutations(list) {
  if (list.length <= 1) return [list];
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const rest = [...list.slice(0, i), ...list.slice(i + 1)];
    for (const tail of permutations(rest)) out.push([list[i], ...tail]);
  }
  return out;
}

function shuffled(list, rng) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// words: string[] or { word, clue?, id? }[]  →  compact layout (see layoutOrder).
export function buildMiniCrossword(words, options = {}) {
  const rng = options.rng ?? Math.random;
  const items = words.map((entry) => (typeof entry === "string" ? { word: entry } : { ...entry }));
  if (items.length === 0) {
    return { width: 0, height: 0, words: [], cells: [], crossings: 0, islands: 0 };
  }

  const byLength = [...items].sort((a, b) => norm(b.word).length - norm(a.word).length);
  let orders;
  if (items.length <= 6) orders = permutations(byLength); // full search, ≤720 orders
  else {
    orders = [byLength, [...byLength].reverse()];
    const tries = options.tries ?? 400;
    for (let i = 0; i < tries; i++) orders.push(shuffled(items, rng));
  }

  let best = null;
  let bestScore = -Infinity;
  for (const order of orders) {
    const layout = layoutOrder(order);
    const score = layout.crossings * 8
      - layout.width * layout.height
      - Math.abs(layout.width - layout.height) * 2
      - layout.islands * 5;
    if (score > bestScore) { best = layout; bestScore = score; }
  }
  return best;
}

// Debug helper: returns the layout as text rows, "·" for empty cells.
export function renderMiniCrosswordAscii(layout) {
  const map = new Map(layout.cells.map((c) => [key(c.x, c.y), c.ch]));
  const rows = [];
  for (let y = 0; y < layout.height; y++) {
    let row = "";
    for (let x = 0; x < layout.width; x++) row += map.get(key(x, y)) ?? "·";
    rows.push(row);
  }
  return rows.join("\n");
}
