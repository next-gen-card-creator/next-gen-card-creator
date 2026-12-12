# What the add-on does with the collection: read it for the page, add its media and add the
# reviewed cards. Everything here is handed the collection and imports only `anki`, never `aqt`,
# so addon/tests can run it on a collection of their own (npm run test:addon).

import hashlib
import re

from anki.collection import AddNoteRequest
from anki.consts import MODEL_CLOZE

UNDO_NAME = "Add cards from Next-gen Card Creator"


def is_cloze(first_field: str) -> bool:
    """A cloze note, by its first field (as lib/style.ts isCloze tells them apart)."""
    return "{{c" in first_field


def read_collection(col) -> dict:
    """Deck names and existing cloze notes, for the deck list, duplicate check and style examples,
    and the deck selected in Anki, which new cards go to unless the user picks another."""
    names = {m.id: m.name for m in col.models.all_names_and_ids()}
    notes = []
    for nid, mid, flds in col.db.all("select id, mid, flds from notes order by mod desc"):
        text = flds.split("\x1f", 1)[0]
        if is_cloze(text):
            notes.append({"id": nid, "text": text, "notetype": names.get(mid, "")})
    decks = sorted(d.name for d in col.decks.all_names_and_ids())
    current = col.decks.current()
    # The Default deck (id 1) is where cards land when nobody chose; the page picks its own name instead.
    return {"decks": decks, "currentDeck": "" if current["id"] == 1 else current["name"], "clozeNotes": notes}


def media_name(data: bytes, ext: str) -> str:
    """Named by content, as lib/apkg.ts mediaName() names them, so a picture is in Anki only once."""
    return f"cardmaker-{hashlib.sha1(data).hexdigest()[:20]}.{ext}"


def add_media(col, data: bytes, ext: str) -> str:
    """Copies a slide or card picture into Anki's media folder; returns the name it has there."""
    return col.media.write_data(media_name(data, ext), data)


def usable(notetype) -> bool:
    return bool(notetype) and notetype["type"] == MODEL_CLOZE and {"Text", "Back Extra"} <= {
        f["name"] for f in notetype["flds"]
    }


def notetype_for(col, spec):
    """The note type the cards use: the one an .apkg export brings (same id) or one of the same
    name, if it has the fields; otherwise a new copy of it."""
    mm = col.models
    names = [spec["name"], f"{spec['name']} 2"]
    for notetype in [mm.get(spec["id"])] + [mm.by_name(n) for n in names]:
        if usable(notetype):
            return notetype
    notetype = mm.new(next(n for n in names if not mm.by_name(n)))
    notetype["type"] = MODEL_CLOZE
    notetype["css"] = spec["css"]
    for name in spec["fields"]:
        mm.add_field(notetype, mm.new_field(name))
    template = mm.new_template("Cloze")
    template["qfmt"], template["afmt"] = spec["qfmt"], spec["afmt"]
    mm.add_template(notetype, template)
    return mm.get(mm.add_dict(notetype).id)


def anki_tag(tag: str) -> str:
    """Anki splits tags on spaces, as lib/apkg.ts does when it writes them."""
    return re.sub(r"\s+", "_", tag)


def add_notes(col, arg):
    """Adds the reviewed cards (lib/notes.ts) as one undo step. A note with the same guid,
    from an earlier export, is updated in place and its cards stay where they are."""
    # Before the undo step: adding a note type clears Anki's undo history, so a new collection's
    # first add would otherwise fail to merge ("target undo op not found") after adding the notes.
    notetype = notetype_for(col, arg["notetype"])
    undo = col.add_custom_undo_entry(UNDO_NAME)
    deck = arg["deck"]
    deck_id = col.decks.id_for_name(deck) or col.decks.add_normal_deck_with_name(deck).id
    # Saved in two batches, not note by note: Anki keeps only about 30 undo steps, so a lecture's
    # worth of single adds pushed the step above out ("target undo op not found") after adding them.
    to_update, to_add, unchanged = [], [], 0
    for n in arg["notes"]:
        tags = [anki_tag(t) for t in n.get("tags") or []]
        note_id = col.db.scalar("select id from notes where guid = ?", n["guid"])
        if note_id:
            note = col.get_note(note_id)
            before = (list(note.fields), list(note.tags))
            if "Text" in note and "Back Extra" in note:
                note["Text"], note["Back Extra"] = n["text"], n["backExtra"]
            else:
                note.fields[0], note.fields[1] = n["text"], n["backExtra"]
            note.tags += [t for t in tags if t not in note.tags]
            if (list(note.fields), list(note.tags)) == before:
                unchanged += 1
            else:
                to_update.append(note)
        else:
            note = col.new_note(notetype)
            note["Text"], note["Back Extra"] = n["text"], n["backExtra"]
            note.tags = tags
            note.guid = n["guid"]
            to_add.append(AddNoteRequest(note=note, deck_id=deck_id))
    if to_update:
        col.update_notes(to_update)
    if to_add:
        col.add_notes(to_add)
    # `step` and `noteIds` are what undo_add needs to take this back.
    return col.merge_undo_entries(undo), {
        "added": len(to_add),
        "updated": len(to_update),
        "unchanged": unchanged,
        "step": undo,
        "noteIds": [r.note.id for r in to_add],
    }


def undo_add(col, arg):
    """Takes back an add_notes. While it is still Anki's latest undo step, Anki's own undo does it
    exactly (notes it updated get their old text back). After anything else in Anki, that would
    undo the wrong thing, so the notes it added are removed instead and updated ones stay as they are."""
    status = col.undo_status()
    if status.undo == UNDO_NAME and status.last_step == arg["step"]:
        return col.undo(), {"removed": len(arg["noteIds"]), "restored": arg["updated"]}
    still_there = [i for i in arg["noteIds"] if col.db.scalar("select 1 from notes where id = ?", i)]
    return col.remove_notes(still_there), {"removed": len(still_there), "restored": 0}
