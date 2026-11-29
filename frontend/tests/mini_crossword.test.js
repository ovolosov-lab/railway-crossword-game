import test from "node:test";
import assert from "node:assert/strict";
import { buildMiniCrossword, renderMiniCrosswordAscii } from "../static/mini_crossword.js";

// Deterministic PRNG so layout results are reproducible in tests.
const seededRng = (seed) => () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 2 ** 32;
};

const norm = (word) => String(word).toUpperCase().replace(/Ё/g, "Е");

function checkInvariants(layout, input) {
  const map = new Map(layout.cells.map((c) => [`${c.x},${c.y}`, c.ch]));
  // 1. Every input word is placed exactly once.
  assert.equal(layout.words.length, input.length, "all words placed");
  // 2. Word letters match grid cells.
  for (const w of layout.words) {
    const chars = [...norm(w.word)];
    for (let i = 0; i < chars.length; i++) {
      const x = w.dir === "h" ? w.x + i : w.x;
      const y = w.dir === "v" ? w.y + i : w.y;
      assert.equal(map.get(`${x},${y}`), chars[i], `letter ${i} of ${w.word}`);
    }
  }
  // 3. No filled cell directly before or after any word (no accidental merges).
  for (const w of layout.words) {
    const len = norm(w.word).length;
    const before = w.dir === "h" ? `${w.x - 1},${w.y}` : `${w.x},${w.y - 1}`;
    const after = w.dir === "h" ? `${w.x + len},${w.y}` : `${w.x},${w.y + len}`;
    assert.equal(map.has(before), false, `cell before ${w.word} must be empty`);
    assert.equal(map.has(after), false, `cell after ${w.word} must be empty`);
  }
  // 4. Grid dimensions match cell extents.
  const xs = layout.cells.map((c) => c.x);
  const ys = layout.cells.map((c) => c.y);
  assert.equal(layout.width, Math.max(...xs) + 1);
  assert.equal(layout.height, Math.max(...ys) + 1);
}

test("packs five rail words with crossings", () => {
  const words = ["ПОЕЗД", "ВОКЗАЛ", "РЕЛЬСЫ", "МАРШРУТ", "ГОРОД"];
  const layout = buildMiniCrossword(words, { rng: seededRng(42) });
  checkInvariants(layout, words);
  assert.ok(layout.crossings >= 3, `expected several crossings, got ${layout.crossings}`);
  assert.ok(layout.islands <= 1, `at most one island expected, got ${layout.islands}`);
});

test("keeps clues and ids with placed words", () => {
  const words = [
    { word: "ОЗЕРО", clue: "clue A", id: 7 },
    { word: "ЛЕС", clue: "clue B" },
  ];
  const layout = buildMiniCrossword(words, { rng: seededRng(1) });
  checkInvariants(layout, words);
  const withId = layout.words.find((w) => w.word === "ОЗЕРО");
  assert.equal(withId.clue, "clue A");
  assert.equal(withId.id, 7);
});

test("islands allowed when no letters are shared", () => {
  const words = ["АААА", "БББ", "ВВВВВ"];
  const layout = buildMiniCrossword(words, { rng: seededRng(2) });
  checkInvariants(layout, words);
  assert.equal(layout.crossings, 0);
  assert.equal(layout.islands, 3);
  assert.ok(layout.height >= 3, "islands stacked in separate rows");
});

test("Ё matches Е at crossings", () => {
  const words = ["ЁЛКА", "ЕНОТ", "ЛЕС"];
  const layout = buildMiniCrossword(words, { rng: seededRng(3) });
  checkInvariants(layout, words);
  assert.ok(layout.crossings >= 1, "Ё/Е should let ЁЛКА cross ЕНОТ or ЛЕС");
});

test("empty input yields an empty layout", () => {
  const layout = buildMiniCrossword([], { rng: seededRng(4) });
  assert.deepEqual(layout, { width: 0, height: 0, words: [], cells: [], crossings: 0, islands: 0 });
});

test("ascii render matches layout width and height", () => {
  const layout = buildMiniCrossword(["ПОЕЗД", "ГОРОД", "ДОМ"], { rng: seededRng(5) });
  const ascii = renderMiniCrosswordAscii(layout).split("\n");
  assert.equal(ascii.length, layout.height);
  assert.ok(ascii.every((row) => row.length === layout.width));
});
