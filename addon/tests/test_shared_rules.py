# The rules the add-on's Python shares with the TypeScript side, against addon/tests/cases.json
# (lib/shared-rules.test.ts checks the same cases).

import json
import os
import unittest

import cards
from pointer import pointer_folder

with open(os.path.join(os.path.dirname(__file__), "cases.json"), encoding="utf-8") as f:
    CASES = json.load(f)


class SharedRules(unittest.TestCase):
    def test_media_names(self) -> None:
        for case in CASES["mediaName"]:
            self.assertEqual(cards.media_name(bytes.fromhex(case["bytesHex"]), case["ext"]), case["name"])

    def test_tags(self) -> None:
        for tag, expected in CASES["ankiTag"]:
            self.assertEqual(cards.anki_tag(tag), expected, repr(tag))

    def test_cloze_notes(self) -> None:
        for text, expected in CASES["isCloze"]:
            self.assertEqual(cards.is_cloze(text), expected, repr(text))

    def test_pointer_folder(self) -> None:
        for case in CASES["pointerFolder"]:
            self.assertEqual(pointer_folder(case["platform"], case["env"], case["home"]), case["folder"], case)


if __name__ == "__main__":
    unittest.main()
