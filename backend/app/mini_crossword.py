"""Compact mini-crossword layouts for a handful of route words.

Given up to seven words (typically 3-15 letters each), builds a small grid in
which words cross at matching letters. Words that share no letters with the
rest are parked as island rows below the main block, so a layout is always
produced. The layout runs on the backend so unsolved word texts never reach
the client: the API only publishes coordinates, lengths and clue texts.
"""
from __future__ import annotations

import random
import zlib
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from itertools import permutations
from typing import Literal

MiniDirection = Literal["across", "down"]

_Rng = Callable[[], float]


def _norm(text: str) -> str:
    """Uppercase comparison form; Ё shares a cell with Е."""
    return text.upper().replace("Ё", "Е")


@dataclass(frozen=True)
class MiniWord:
    """A word to lay out with an opaque payload passed through to the result."""

    text: str
    payload: object | None = None


@dataclass(frozen=True)
class PlacedMiniWord:
    text: str
    payload: object | None
    x: int
    y: int
    direction: MiniDirection
    length: int


@dataclass(frozen=True)
class MiniCrosswordLayout:
    width: int
    height: int
    words: list[PlacedMiniWord]
    crossings: int
    islands: int


@dataclass(frozen=True)
class _Spot:
    x: int
    y: int
    direction: MiniDirection
    crossings: int = 0


def _try_place(
    grid: dict[tuple[int, int], str],
    chars: str,
    anchor_x: int,
    anchor_y: int,
    anchor_direction: MiniDirection,
    anchor_index: int,
    word_index: int,
) -> _Spot | None:
    """Validate placing the word perpendicular to the anchor through a shared letter."""
    direction: MiniDirection = "down" if anchor_direction == "across" else "across"
    cell_x = anchor_x + anchor_index if anchor_direction == "across" else anchor_x
    cell_y = anchor_y if anchor_direction == "across" else anchor_y + anchor_index
    x = cell_x - word_index if direction == "across" else cell_x
    y = cell_y if direction == "across" else cell_y - word_index

    crossings = 0
    for index, char in enumerate(chars):
        gx = x + index if direction == "across" else x
        gy = y if direction == "across" else y + index
        occupied = grid.get((gx, gy))
        if occupied is not None:
            if occupied != char:
                return None
            crossings += 1
        elif direction == "across":
            if (gx, gy - 1) in grid or (gx, gy + 1) in grid:
                return None
        elif (gx - 1, gy) in grid or (gx + 1, gy) in grid:
            return None
    if crossings == len(chars):
        return None  # would fully overlay another word
    head = (x - 1, y) if direction == "across" else (x, y - 1)
    tail = (x + len(chars), y) if direction == "across" else (x, y + len(chars))
    if head in grid or tail in grid:
        return None
    return _Spot(x=x, y=y, direction=direction, crossings=crossings)


def _bbox(grid: dict[tuple[int, int], str]) -> tuple[int, int, int, int]:
    xs = [x for x, _ in grid]
    ys = [y for _, y in grid]
    return min(xs), max(xs), min(ys), max(ys)


def _layout_order(items: Sequence[MiniWord]) -> MiniCrosswordLayout:
    grid: dict[tuple[int, int], str] = {}
    placed: list[tuple[MiniWord, _Spot]] = []

    def place(item: MiniWord, spot: _Spot) -> None:
        chars = _norm(item.text)
        for index, char in enumerate(chars):
            x = spot.x + index if spot.direction == "across" else spot.x
            y = spot.y if spot.direction == "across" else spot.y + index
            grid[(x, y)] = char
        placed.append((item, spot))

    def spans(spot: _Spot, length: int) -> tuple[int, int, int, int]:
        last_x = spot.x + length - 1 if spot.direction == "across" else spot.x
        last_y = spot.y if spot.direction == "across" else spot.y + length - 1
        return spot.x, last_x, spot.y, last_y

    place(items[0], _Spot(x=0, y=0, direction="across"))

    unplaced: list[MiniWord] = []
    for item in items[1:]:
        chars = _norm(item.text)
        min_x, max_x, min_y, max_y = _bbox(grid)
        width = max_x - min_x + 1
        height = max_y - min_y + 1
        best: _Spot | None = None
        best_score = float("-inf")
        for anchor_item, anchor_spot in placed:
            anchor_chars = _norm(anchor_item.text)
            for anchor_index, anchor_char in enumerate(anchor_chars):
                for word_index, char in enumerate(chars):
                    if anchor_char != char:
                        continue
                    spot = _try_place(
                        grid, chars,
                        anchor_spot.x, anchor_spot.y, anchor_spot.direction,
                        anchor_index, word_index,
                    )
                    if spot is None:
                        continue
                    n_min_x, n_max_x, n_min_y, n_max_y = spans(spot, len(chars))
                    n_min_x = min(min_x, n_min_x)
                    n_max_x = max(max_x, n_max_x)
                    n_min_y = min(min_y, n_min_y)
                    n_max_y = max(max_y, n_max_y)
                    growth = (n_max_x - n_min_x + 1) * (n_max_y - n_min_y + 1) - width * height
                    aspect = abs((n_max_x - n_min_x) - (n_max_y - n_min_y)) - abs(width - height)
                    score = spot.crossings * 10 - growth * 2 - max(aspect, 0)
                    if score > best_score:
                        best = spot
                        best_score = score
        if best is not None:
            place(item, best)
        else:
            unplaced.append(item)

    if unplaced:
        min_x, max_x, _, max_y = _bbox(grid)
        row_x = min_x
        row_y = max_y + 2
        for item in unplaced:
            length = len(_norm(item.text))
            if row_x > min_x and row_x + length - 1 > max_x:
                row_x = min_x
                row_y += 2
            place(item, _Spot(x=row_x, y=row_y, direction="across"))
            row_x += length + 1

    claims: dict[tuple[int, int], int] = {}
    for item, spot in placed:
        for index in range(len(_norm(item.text))):
            x = spot.x + index if spot.direction == "across" else spot.x
            y = spot.y if spot.direction == "across" else spot.y + index
            claims[(x, y)] = claims.get((x, y), 0) + 1

    crossings = sum(1 for count in claims.values() if count > 1)
    islands = 0
    for item, spot in placed:
        shared = any(
            claims[(
                spot.x + index if spot.direction == "across" else spot.x,
                spot.y if spot.direction == "across" else spot.y + index,
            )]
            > 1
            for index in range(len(_norm(item.text)))
        )
        if not shared:
            islands += 1

    min_x, _, min_y, _ = _bbox(grid)
    words = [
        PlacedMiniWord(
            text=item.text,
            payload=item.payload,
            x=spot.x - min_x,
            y=spot.y - min_y,
            direction=spot.direction,
            length=len(_norm(item.text)),
        )
        for item, spot in placed
    ]
    width = max(word.x + (word.length - 1 if word.direction == "across" else 0) for word in words) + 1
    height = max(word.y + (word.length - 1 if word.direction == "down" else 0) for word in words) + 1
    return MiniCrosswordLayout(
        width=width,
        height=height,
        words=words,
        crossings=crossings,
        islands=islands,
    )


def build_mini_crossword(
    words: Sequence[str | MiniWord],
    *,
    rng: _Rng | None = None,
    tries: int = 400,
) -> MiniCrosswordLayout:
    """Build the most compact layout found, preferring crossings over islands.

    With up to six words every placement order is tried, so the result is
    optimal for the scoring function; longer inputs fall back to two
    deterministic orders plus ``tries`` random ones.
    """
    items = [word if isinstance(word, MiniWord) else MiniWord(text=word) for word in words]
    if not items:
        return MiniCrosswordLayout(width=0, height=0, words=[], crossings=0, islands=0)

    next_float = rng or random.random
    by_length = sorted(items, key=lambda item: len(_norm(item.text)), reverse=True)
    if len(items) <= 6:
        orders: list[tuple[MiniWord, ...]] = list(permutations(by_length))
    else:
        orders = [tuple(by_length), tuple(reversed(by_length))]
        for _ in range(tries):
            orders.append(tuple(sorted(items, key=lambda _: next_float())))

    best: MiniCrosswordLayout | None = None
    best_score = float("-inf")
    for order in orders:
        layout = _layout_order(order)
        score = (
            layout.crossings * 8
            - layout.width * layout.height
            - abs(layout.width - layout.height) * 2
            - layout.islands * 5
        )
        if score > best_score:
            best = layout
            best_score = score
    assert best is not None
    return best


def bundle_route_ids(
    route_ids: Sequence[int],
    start_route_id: int,
    word_counts: Mapping[int, int],
    min_words: int,
) -> list[int]:
    """Segment bundle for the mini-crossword: from the clicked segment forward
    along the route until ``min_words`` words accumulate. Segments stay whole,
    and whatever remains at the route's end is taken as is (short tail bundles
    are allowed)."""
    ordered = [int(route_id) for route_id in route_ids]
    if start_route_id not in ordered:
        return [start_route_id]
    bundle: list[int] = []
    total = 0
    for route_id in ordered[ordered.index(start_route_id):]:
        bundle.append(route_id)
        total += word_counts.get(route_id, 0)
        if total >= min_words:
            break
    return bundle


def stable_rng(seed_text: str) -> _Rng:
    """Deterministic LCG: the same seed text always yields the same layout."""
    state = zlib.crc32(seed_text.encode("utf-8"))

    def next_float() -> float:
        nonlocal state
        state = (state * 1664525 + 1013904223) % 2**32
        return state / 2**32

    return next_float


def render_ascii(layout: MiniCrosswordLayout) -> str:
    """Debug helper: the layout as text rows, ``·`` marking empty cells."""
    cells: dict[tuple[int, int], str] = {}
    for word in layout.words:
        chars = _norm(word.text)
        for index, char in enumerate(chars):
            x = word.x + index if word.direction == "across" else word.x
            y = word.y if word.direction == "across" else word.y + index
            cells[(x, y)] = char
    return "\n".join(
        "".join(cells.get((x, y), "·") for x in range(layout.width))
        for y in range(layout.height)
    )
