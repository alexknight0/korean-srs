#!/usr/bin/env python3
"""Read Alex's Anki vocab decks (a COPY of the collection, read-only) into tools/out/anki-words.json.

Never writes to the real collection: the collection and its -wal file are copied to a temp
dir and opened from there. Anki need not be closed (unsaved changes may be missing if it is open).

Usage: python3 tools/import_anki.py [--collection PATH] [--out PATH]
"""
import argparse
import html
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile

COLLECTION = os.path.expanduser("~/Library/Application Support/Anki2/User 1/collection.anki2")
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "out", "anki-words.json")
DECKS = ["Friends (text)", "Friends (audio)", "Don't Starve (text)", "Don't Starve (audio)"]
SEP = "\x1f"  # Anki separates a note's fields with this character


def plain(field):
    """HTML field -> plain text on one line."""
    field = re.sub(r"\[sound:[^\]]*\]", " ", field)
    field = re.sub(r"<[^>]+>", " ", field)
    return re.sub(r"\s+", " ", html.unescape(field).replace("\xa0", " ")).strip()


def plain_lines(field):
    """Origin HTML -> plain text with one line per <div>/<br>/<p>."""
    field = re.sub(r"(?i)<br\s*/?>|</div>|</p>|</li>", "\n", field)
    field = re.sub(r"<[^>]+>", "", field)
    lines = [re.sub(r"[ \t\xa0]+", " ", l).strip() for l in html.unescape(field).split("\n")]
    return "\n".join(l for l in lines if l)


def unicase(a, b):
    """Stand-in for Anki's `unicase` collation (the schema names it; sqlite needs it registered)."""
    a, b = a.lower(), b.lower()
    return (a > b) - (a < b)


def open_copy(path):
    """Copy the collection (and the -wal file of an open Anki) to a temp dir, open it read-only."""
    tmp = tempfile.mkdtemp(prefix="anki-copy-")
    for suffix in ("", "-wal"):
        if os.path.exists(path + suffix):
            shutil.copy(path + suffix, os.path.join(tmp, os.path.basename(path) + suffix))
    db = sqlite3.connect("file:" + os.path.join(tmp, os.path.basename(path)) + "?mode=ro", uri=True)
    db.create_collation("unicase", unicase)
    return db, tmp


def read_words(db, decks=DECKS):
    """Notes in `decks` that have English and Korean fields -> deduped list of words."""
    # Field names come from the fields table, never guessed by position.
    fields = {}
    for ntid, ord_, name in db.execute("SELECT ntid, ord, name FROM fields"):
        fields.setdefault(ntid, {})[name] = ord_
    marks = ",".join("?" * len(decks))
    rows = db.execute(
        f"""SELECT DISTINCT d.name, n.mid, n.id, n.flds FROM cards c
            JOIN notes n ON n.id = c.nid JOIN decks d ON d.id = c.did
            WHERE d.name IN ({marks}) ORDER BY n.id""", decks).fetchall()
    words = {}
    for deck, mid, _nid, flds in rows:
        idx = fields.get(mid, {})
        if "English" not in idx or "Korean" not in idx:
            continue  # e.g. a Korean Slang note: different fields, not a vocabulary word
        parts = flds.split(SEP)
        korean = plain(parts[idx["Korean"]])
        english = plain(parts[idx["English"]])
        if not korean or not english:
            continue
        origin = plain_lines(parts[idx["Origin"]]) if "Origin" in idx else ""
        group = deck.split(" (")[0]  # Friends / Don't Starve
        w = words.setdefault(korean, {"english": english, "korean": korean, "origin": origin, "deck": group})
        if not w["origin"] and origin:
            w["origin"] = origin
    return list(words.values())


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--collection", default=COLLECTION)
    ap.add_argument("--out", default=OUT)
    args = ap.parse_args()
    if subprocess.run(["pgrep", "-x", "Anki"], capture_output=True).returncode == 0:
        print("warning: Anki is running; changes not yet saved to disk will be missing from this copy", file=sys.stderr)
    db, tmp = open_copy(args.collection)
    try:
        words = read_words(db)
    finally:
        db.close()
        shutil.rmtree(tmp, ignore_errors=True)
    os.makedirs(os.path.dirname(args.out), exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(words, f, ensure_ascii=False, indent=1)
    print(f"{len(words)} unique words -> {args.out}")


if __name__ == "__main__":
    main()
