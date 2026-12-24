#!/usr/bin/env python3
"""film-pairs.py over a made-up sffilm that writes the fixture's name as its picture.

python3 pion/app/scripts/test_film_pairs.py
"""

import importlib.util
import pathlib
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("film_pairs", HERE / "film-pairs.py")
film_pairs = importlib.util.module_from_spec(spec)
spec.loader.exec_module(film_pairs)


class FilmPairs(unittest.TestCase):
    def faults(self, before: str, after: str, fixtures: list[str]) -> list[str]:
        with tempfile.TemporaryDirectory() as tmp:
            dir = pathlib.Path(tmp)
            films = []
            for name, body in (("before", before), ("after", after)):
                film = dir / name
                film.write_text(f"#!/bin/sh\n{body}\n")
                film.chmod(0o755)
                films.append(str(film))
            return film_pairs.compare(films[0], films[1], dir / "out", [("phone", "390x844")], fixtures, 2)

    draws = 'printf %s "$STILLFAIL_FIXTURE $INVAR_WIN $STILLFAIL_FILM_PLATFORM" > "$STILLFAIL_PICTURE"'

    def test_same_pairs_of_unlike_pages_pass(self):
        self.assertEqual(self.faults(self.draws, self.draws, ["a", "b"]), [])

    def test_a_pair_that_differs_is_said(self):
        self.assertEqual(self.faults(self.draws, self.draws + '; [ $STILLFAIL_FIXTURE = a ] || echo x >> "$STILLFAIL_PICTURE"', ["a", "b"]), ["differs: b.phone"])

    def test_one_picture_for_two_fixtures_does_not_pass(self):
        home = 'printf home > "$STILLFAIL_PICTURE"'
        self.assertEqual(self.faults(home, home, ["a", "b"]), ["one picture for 2 fixtures at phone: a b"])

    def test_a_picture_not_drawn_does_not_pass(self):
        refuses = "echo still on its way >&2; exit 1"
        self.assertEqual(self.faults(self.draws, refuses, ["a"]), ["not drawn: a.phone after: still on its way"])


if __name__ == "__main__":
    unittest.main()
