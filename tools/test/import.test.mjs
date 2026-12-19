// import_anki.py on a tiny fixture collection (built here with node:sqlite, in the shape of Anki's schema), and plan() of import.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { plan } from '../import.mjs';

const SEP = '\x1f';
const HERE = path.dirname(new URL(import.meta.url).pathname);

function fixture(dir) {
  const file = path.join(dir, 'collection.anki2');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE decks (id integer primary key, name text not null);
    CREATE TABLE notetypes (id integer primary key, name text not null);
    CREATE TABLE fields (ntid integer not null, ord integer not null, name text not null);
    CREATE TABLE notes (id integer primary key, mid integer not null, flds text not null);
    CREATE TABLE cards (id integer primary key, nid integer not null, did integer not null);`);
  db.exec(`INSERT INTO decks VALUES (1, 'Friends (text)'), (2, 'Friends (audio)'), (3, 'Other'), (4, 'Don''t Starve (text)');
    INSERT INTO notetypes VALUES (10, 'TypeAnswer'), (11, 'Slang');
    INSERT INTO fields VALUES (10,0,'Origin'),(10,1,'English'),(10,2,'Korean'),(11,0,'Slang'),(11,1,'Meaning');`);
  // Field order differs from English/Korean/Origin on purpose: names must come from the fields table.
  const notes = [
    [100, 10, ['<div>삽: Native Korean.</div><div>Second line</div>', 'shovel', '삽']],
    [101, 10, ['', 'shovel', '삽']], // same word in the other deck: deduped
    [102, 10, ['x', 'not imported', '다른']], // in deck Other
    [103, 11, ['슬랭', 'meaning']], // slang note type has no English/Korean
    [104, 10, ['<div>a&amp;b</div>', 'to&nbsp;dig <b>up</b>', '파다 [sound:x.mp3]']],
  ];
  for (const [id, mid, f] of notes) db.prepare('INSERT INTO notes VALUES (?, ?, ?)').run(id, mid, f.join(SEP));
  const cards = [[1000, 100, 1], [1001, 101, 2], [1002, 102, 3], [1003, 103, 1], [1004, 104, 4]];
  for (const [id, nid, did] of cards) db.prepare('INSERT INTO cards VALUES (?, ?, ?)').run(id, nid, did);
  db.close();
  return file;
}

test('import_anki.py reads the four decks from a copy and never touches the original', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anki-fixture-'));
  const file = fixture(dir);
  const before = fs.readFileSync(file);
  const out = path.join(dir, 'words.json');
  execFileSync('python3', [path.join(HERE, '..', 'import_anki.py'), '--collection', file, '--out', out], { stdio: 'pipe' });
  const words = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.deepEqual(words, [
    { english: 'shovel', korean: '삽', origin: '삽: Native Korean.\nSecond line', deck: 'Friends' },
    { english: 'to dig up', korean: '파다', origin: 'a&b', deck: "Don't Starve" },
  ]);
  assert.ok(before.equals(fs.readFileSync(file)), 'the source collection file must be unchanged');
  fs.rmSync(dir, { recursive: true });
});

test('plan skips known words and phrases unless asked', () => {
  const words = [
    { korean: '삽', english: 'shovel', origin: 'o', deck: 'Friends' },
    { korean: '타다', english: 'to ride', origin: '', deck: 'Friends' },
    { korean: '흐린 눈', english: 'blurry eyes' },
    { korean: '거꾸로 / 뒤로', english: 'backwards' },
  ];
  const p = plan(words, new Set(['타다']));
  assert.deepEqual(p.send, [{ lemma: '삽', english: 'shovel', origin: 'o', deck: 'Friends' }]);
  assert.deepEqual(p.skipped.known, ['타다']);
  assert.equal(p.skipped.phrase.length, 2);
  const all = plan(words, new Set(['타다']), { includeKnown: true, includePhrases: true });
  assert.equal(all.send.length, 4);
  assert.equal(all.send[1].origin, null);
});
