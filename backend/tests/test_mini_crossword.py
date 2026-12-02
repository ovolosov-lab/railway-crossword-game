import unittest
from uuid import uuid4

from pydantic import ValidationError

from app.continuous_schemas import MiniCrosswordWord
from app.mini_crossword import (
    MiniCrosswordLayout,
    MiniWord,
    PlacedMiniWord,
    bundle_route_ids,
    build_mini_crossword,
    render_ascii,
    stable_rng,
)


def seeded_rng(seed: int):
    state = seed

    def next_float() -> float:
        nonlocal state
        state = (state * 1664525 + 1013904223) % 2**32
        return state / 2**32

    return next_float


def norm(text: str) -> str:
    return text.upper().replace("Ё", "Е")


def check_invariants(test: unittest.TestCase, layout: MiniCrosswordLayout, words: list[str]) -> None:
    cells = {}
    for word in layout.words:
        chars = norm(word.text)
        for index, char in enumerate(chars):
            x = word.x + index if word.direction == "across" else word.x
            y = word.y if word.direction == "across" else word.y + index
            test.assertEqual(cells.get((x, y), char), char)
            cells[(x, y)] = char
    test.assertEqual(len(layout.words), len(words))
    for word in layout.words:
        chars = norm(word.text)
        head = (word.x - 1, word.y) if word.direction == "across" else (word.x, word.y - 1)
        tail = (
            (word.x + len(chars), word.y)
            if word.direction == "across"
            else (word.x, word.y + len(chars))
        )
        test.assertNotIn(head, cells, f"cell before {word.text} must stay empty")
        test.assertNotIn(tail, cells, f"cell after {word.text} must stay empty")
    test.assertEqual(layout.width, max(x for x, _ in cells) + 1)
    test.assertEqual(layout.height, max(y for _, y in cells) + 1)


class MiniCrosswordLayoutTest(unittest.TestCase):
    def test_packs_rail_words_with_crossings(self):
        words = ["ПОЕЗД", "ВОКЗАЛ", "РЕЛЬСЫ", "МАРШРУТ", "ГОРОД"]
        layout = build_mini_crossword(words, rng=seeded_rng(42))
        check_invariants(self, layout, words)
        self.assertGreaterEqual(layout.crossings, 3)
        self.assertLessEqual(layout.islands, 1)

    def test_payload_passes_through(self):
        layout = build_mini_crossword(
            [MiniWord(text="ОЗЕРО", payload={"id": 7}), MiniWord(text="ЛЕС", payload={"id": 8})]
        )
        self.assertEqual(
            {word.payload["id"] for word in layout.words},
            {7, 8},
        )

    def test_islands_when_no_letters_are_shared(self):
        words = ["АААА", "БББ", "ВВВВВ"]
        layout = build_mini_crossword(words, rng=seeded_rng(2))
        check_invariants(self, layout, words)
        self.assertEqual(layout.crossings, 0)
        self.assertEqual(layout.islands, 3)
        self.assertGreaterEqual(layout.height, 3)

    def test_yo_matches_ye_at_crossings(self):
        words = ["ЁЛКА", "ЕНОТ", "ЛЕС"]
        layout = build_mini_crossword(words, rng=seeded_rng(3))
        check_invariants(self, layout, words)
        self.assertGreaterEqual(layout.crossings, 1)

    def test_empty_input(self):
        self.assertEqual(
            build_mini_crossword([]),
            MiniCrosswordLayout(width=0, height=0, words=[], crossings=0, islands=0),
        )

    def test_seeded_rng_is_reproducible(self):
        words = ["СТАНЦИЯ", "МОСТ", "БИЛЕТ", "ПАССАЖИР", "ДЕПО", "ПУТЬ"]
        first = build_mini_crossword(words, rng=seeded_rng(11))
        second = build_mini_crossword(words, rng=seeded_rng(11))
        self.assertEqual(
            [(w.text, w.x, w.y, w.direction) for w in first.words],
            [(w.text, w.x, w.y, w.direction) for w in second.words],
        )

    def test_stable_rng_lays_out_identically_for_the_same_seed(self):
        words = ["САМОВАР", "ВЕЛОСИПЕД", "ТЕЛЕСКОП", "РАКЕТА", "ЗЕНИТ", "МАЯК", "КОМПАС"]
        first = build_mini_crossword(words, rng=stable_rng("session-id:route-7"))
        second = build_mini_crossword(words, rng=stable_rng("session-id:route-7"))
        self.assertEqual(
            [(w.text, w.x, w.y, w.direction) for w in first.words],
            [(w.text, w.x, w.y, w.direction) for w in second.words],
        )
        self.assertEqual((first.width, first.height), (second.width, second.height))

    def test_bundle_route_ids_accumulates_forward_until_min_words(self):
        routes = [11, 12, 13, 14]
        counts = {11: 2, 12: 3, 13: 10, 14: 1}
        self.assertEqual(bundle_route_ids(routes, 11, counts, 6), [11, 12, 13])
        self.assertEqual(bundle_route_ids(routes, 12, counts, 6), [12, 13])
        self.assertEqual(bundle_route_ids(routes, 13, counts, 6), [13])

    def test_bundle_route_ids_takes_the_route_tail_as_is(self):
        routes = [21, 22, 23]
        counts = {21: 4, 22: 2, 23: 1}
        self.assertEqual(bundle_route_ids(routes, 22, counts, 6), [22, 23])
        self.assertEqual(bundle_route_ids(routes, 23, counts, 6), [23])

    def test_bundle_route_ids_single_route_when_unknown_or_min_one(self):
        self.assertEqual(bundle_route_ids([31, 32], 99, {31: 5}, 6), [99])
        self.assertEqual(bundle_route_ids([31, 32], 31, {31: 2, 32: 9}, 1), [31])

    def test_ascii_render_shape(self):
        layout = build_mini_crossword(["ПОЕЗД", "ГОРОД", "ДОМ"], rng=seeded_rng(5))
        rows = render_ascii(layout).split("\n")
        self.assertEqual(len(rows), layout.height)
        for row in rows:
            self.assertEqual(len(row), layout.width)

    def test_seven_words_stay_fast_and_valid(self):
        words = ["САМОВАР", "ВЕЛОСИПЕД", "ТЕЛЕСКОП", "РАКЕТА", "ЗЕНИТ", "МАЯК", "КОМПАС"]
        layout = build_mini_crossword(words, rng=seeded_rng(7))
        check_invariants(self, layout, words)
        self.assertEqual(len(layout.words), 7)


class MiniCrosswordWordSchemaTest(unittest.TestCase):
    def _word(self, **overrides: object) -> MiniCrosswordWord:
        values: dict[str, object] = {
            "placement_id": uuid4(),
            "x": 0,
            "y": 0,
            "direction": "across",
            "letter_count": 5,
            "definition": "Clue",
            "is_guessed": True,
            "guessed_by_me": True,
            "word_text": "ПОЕЗД",
        }
        values.update(overrides)
        return MiniCrosswordWord(**values)

    def test_solved_word_reveals_text(self):
        word = self._word()
        self.assertEqual(word.word_text, "ПОЕЗД")

    def test_unsolved_word_must_not_reveal_text(self):
        with self.assertRaises(ValidationError):
            self._word(is_guessed=False, guessed_by_me=False)

    def test_unsolved_word_without_text_is_allowed(self):
        word = self._word(is_guessed=False, guessed_by_me=False, word_text=None)
        self.assertIsNone(word.word_text)


if __name__ == "__main__":
    unittest.main()
