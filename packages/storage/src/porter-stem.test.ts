import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import { porterStem } from "./porter-stem.js";

const WORDS =
  `caresses ponies ties caress cats feed agreed plastered bled motoring sing conflated troubled sized hopping
  tanned falling hissing fizzed failing filing happy sky relational conditional rational valency hesitancy digitizer
  conformably radically differently vilely analogously vietnamization predication operator feudalism decisiveness
  hopefulness callousness formality sensitivity sensibility triplicate formative formalize electricity electrical hopeful
  goodness revival allowance inference airliner gyroscopic adjustable defensible irritant replacement adjustment
  dependent adoption homologous communism activate angularity effective bowdlerize probate rate cease controlling rolling
  connection connected connecting connections connect running runs run ports porter port puppies puppy dogs dog yes yellow
  saying says enjoyed enjoyment geology geologically possibly possible ability abilities memories memory remember
  remembered bees see seeing agree agreement does doing done going goes university universe generalizations oscillators
  a is by the was this us as 45433 v1 node24 x86s`
    .split(/\s+/u)
    .filter(Boolean);

it("stems words exactly as SQLite's porter tokenizer does", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE VIRTUAL TABLE words USING fts5(word, tokenize='porter unicode61')");
    db.exec("CREATE VIRTUAL TABLE vocab USING fts5vocab(words, 'instance')");
    const insert = db.prepare("INSERT INTO words(rowid, word) VALUES (?, ?)");
    WORDS.forEach((word, index) => insert.run(index + 1, word));
    const stems = new Map(
      (db.prepare("SELECT doc, term FROM vocab").all() as Array<{ doc: number; term: string }>).map((row) => [
        Number(row.doc),
        row.term,
      ]),
    );
    const differing = WORDS.map((word, index) => [word, porterStem(word), stems.get(index + 1)]).filter(
      ([, ours, theirs]) => ours !== theirs,
    );
    assert.deepEqual(differing, []);
  } finally {
    db.close();
  }
});
