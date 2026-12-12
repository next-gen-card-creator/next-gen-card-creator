# Adding a lecture's cards to Anki (addon/cards.py), on a throwaway collection.

import os
import shutil
import tempfile
import unittest

from anki.collection import Collection

import cards

# As lib/notetype.ts has it.
SPEC = {
    "id": 1649116901154,
    "name": "Next-gen Cloze",
    "fields": ["Text", "Back Extra"],
    "qfmt": "{{cloze:Text}}",
    "afmt": "{{cloze:Text}}<br>\n\n{{Back Extra}}",
    "css": ".card { font-family: arial; }",
}


def lecture(n: int, deck: str = "Cardiology", tags=("Acute coronary syndromes",)) -> dict:
    """What the page sends for a lecture of `n` cards (lib/notes.ts)."""
    return {
        "deck": deck,
        "notetype": SPEC,
        "notes": [
            {"guid": f"guid-{i}", "text": f"Card {i}: {{{{c1::answer {i}}}}}", "backExtra": f"Extra {i}", "tags": list(tags)}
            for i in range(n)
        ],
    }


def totals(counts: dict) -> dict:
    """add_notes's counts, without what undo_add needs."""
    return {k: counts[k] for k in ("added", "updated", "unchanged")}


class AddingCards(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = tempfile.mkdtemp()
        self.col = Collection(os.path.join(self.dir, "collection.anki2"))

    def tearDown(self) -> None:
        self.col.close()
        shutil.rmtree(self.dir, ignore_errors=True)

    def note_count(self) -> int:
        return self.col.note_count()

    def test_first_add_on_a_new_collection_can_be_undone(self) -> None:
        """The note type is made, the notes added, and one Undo takes them all away. (af5f0c4's
        "target undo op not found" came from Anki's window; a collection on its own doesn't show it.)"""
        _, counts = cards.add_notes(self.col, lecture(3))
        self.assertEqual(totals(counts), {"added": 3, "updated": 0, "unchanged": 0})
        self.assertIsNotNone(self.col.models.by_name("Next-gen Cloze"))
        self.assertEqual(self.col.undo_status().undo, cards.UNDO_NAME)
        self.col.undo()
        self.assertEqual(self.note_count(), 0)

    def test_a_whole_lecture_is_one_undo_step(self) -> None:
        """Note by note, a lecture pushed its own undo step out of Anki's history."""
        cards.add_notes(self.col, lecture(1))  # the note type exists already
        _, counts = cards.add_notes(self.col, {**lecture(120), "notes": lecture(120)["notes"][1:]})
        self.assertEqual(counts["added"], 119)
        self.assertEqual(self.col.undo_status().undo, cards.UNDO_NAME)
        self.col.undo()
        self.assertEqual(self.note_count(), 1)

    def test_adding_a_lecture_again_updates_instead_of_duplicating(self) -> None:
        cards.add_notes(self.col, lecture(3))
        again = lecture(3)
        again["notes"][1]["text"] = "Card 1: {{c1::a better answer}}"
        _, counts = cards.add_notes(self.col, again)
        self.assertEqual(totals(counts), {"added": 0, "updated": 1, "unchanged": 2})
        self.assertEqual(self.note_count(), 3)
        texts = [self.col.get_note(nid)["Text"] for nid in self.col.find_notes("")]
        self.assertIn("Card 1: {{c1::a better answer}}", texts)

    def test_undo_add_takes_back_the_latest_add_and_restores_updated_notes(self) -> None:
        cards.add_notes(self.col, lecture(2))
        again = lecture(4)
        again["notes"][0]["text"] = "Card 0: {{c1::changed}}"
        _, added = cards.add_notes(self.col, again)
        self.assertEqual(len(added["noteIds"]), 2)
        _, undone = cards.undo_add(self.col, added)
        self.assertEqual(undone, {"removed": 2, "restored": 1})
        self.assertEqual(self.note_count(), 2)
        texts = [self.col.get_note(nid)["Text"] for nid in self.col.find_notes("")]
        self.assertIn("Card 0: {{c1::answer 0}}", texts)

    def test_undo_add_after_something_else_removes_only_the_added_notes(self) -> None:
        cards.add_notes(self.col, lecture(1))
        _, added = cards.add_notes(self.col, {**lecture(3), "notes": lecture(3)["notes"][1:]})
        # Something else done in Anki since: its own undo would now take back this, not the add.
        note = self.col.get_note(self.col.find_notes("")[0])
        note.tags.append("my_own")
        self.col.update_note(note)
        _, undone = cards.undo_add(self.col, added)
        self.assertEqual(undone, {"removed": 2, "restored": 0})
        self.assertEqual(self.note_count(), 1)
        self.assertIn("my_own", self.col.get_note(note.id).tags)

    def test_undo_add_of_cards_already_gone_removes_nothing(self) -> None:
        _, added = cards.add_notes(self.col, lecture(2))
        self.col.undo()  # Edit → Undo in Anki's own window first
        _, undone = cards.undo_add(self.col, added)
        self.assertEqual(undone, {"removed": 0, "restored": 0})

    def test_an_updated_note_keeps_the_tags_the_student_added(self) -> None:
        cards.add_notes(self.col, lecture(1))
        nid = self.col.find_notes("")[0]
        note = self.col.get_note(nid)
        note.tags.append("my_own")
        self.col.update_note(note)
        _, counts = cards.add_notes(self.col, lecture(1, tags=("Acute coronary syndromes", "Week 3")))
        self.assertEqual(counts["updated"], 1)
        self.assertEqual(sorted(self.col.get_note(nid).tags), ["Acute_coronary_syndromes", "Week_3", "my_own"])

    def test_the_note_type_is_made_once_and_reused(self) -> None:
        cards.add_notes(self.col, lecture(1))
        before = len(self.col.models.all_names_and_ids())
        cards.add_notes(self.col, lecture(2, deck="Another deck"))
        self.assertEqual(len(self.col.models.all_names_and_ids()), before)

    def test_a_same_named_type_without_the_fields_gets_a_new_copy(self) -> None:
        mm = self.col.models
        own = mm.new("Next-gen Cloze")
        mm.add_field(own, mm.new_field("Front"))
        template = mm.new_template("Card 1")
        template["qfmt"], template["afmt"] = "{{Front}}", "{{Front}}"
        mm.add_template(own, template)
        mm.add_dict(own)
        cards.add_notes(self.col, lecture(1))
        note = self.col.get_note(self.col.find_notes("")[0])
        self.assertEqual(note.note_type()["name"], "Next-gen Cloze 2")

    def test_cards_go_to_the_named_deck(self) -> None:
        cards.add_notes(self.col, lecture(2, deck="Year 2::Cardiology"))
        self.assertEqual(len(self.col.find_cards('"deck:Year 2::Cardiology"')), 2)


class ReadingTheCollection(unittest.TestCase):
    def setUp(self) -> None:
        self.dir = tempfile.mkdtemp()
        self.col = Collection(os.path.join(self.dir, "collection.anki2"))

    def tearDown(self) -> None:
        self.col.close()
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_only_cloze_notes_and_the_chosen_deck(self) -> None:
        cards.add_notes(self.col, lecture(2))
        basic = self.col.new_note(self.col.models.by_name("Basic"))
        basic["Front"], basic["Back"] = "Not a cloze", "x"
        self.col.add_note(basic, 1)
        read = cards.read_collection(self.col)
        self.assertEqual(len(read["clozeNotes"]), 2)
        self.assertEqual({n["notetype"] for n in read["clozeNotes"]}, {"Next-gen Cloze"})
        self.assertIn("Cardiology", read["decks"])
        self.assertEqual(read["currentDeck"], "")  # Default: the page picks its own name

    def test_a_picture_is_in_anki_once(self) -> None:
        first = cards.add_media(self.col, b"\x89PNG same picture", "png")
        second = cards.add_media(self.col, b"\x89PNG same picture", "png")
        self.assertEqual(first, second)
        self.assertTrue(first.startswith("cardmaker-") and first.endswith(".png"))


if __name__ == "__main__":
    unittest.main()
