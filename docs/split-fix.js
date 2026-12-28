// "Fix word split": the pure logic of the dialog that corrects how a listening sentence is cut into words
// (발 + 밑 -> 발밑). The same rules as the Worker (server/src/split.js) and Android's SplitEdit.kt: a chunk is a run of the
// sentence without whitespace, edge punctuation stripped; a join/split toggle sits between every two neighbouring characters.

const PUNCT = /[\s.,!?'"~…·:;()“”‘’]/;
export const MAX_FIX_SEGS = 20;
export const MAX_LEMMA = 40;

/** The chunks of `ko`: [{start, end, core}] (offsets into ko, end exclusive; empty ones left out). */
export function chunksOf(ko) {
  const out = [];
  const re = /\S+/g;
  for (let m; (m = re.exec(ko));) {
    let s = m.index, e = m.index + m[0].length;
    while (s < e && PUNCT.test(ko[s])) s++;
    while (e > s && PUNCT.test(ko[e - 1])) e--;
    if (e > s) out.push({ start: s, end: e, core: ko.slice(s, e) });
  }
  return out;
}

/** Editing the split of one `chunk`. `segs` = the sentence's [a, b, lemma] segs (sentence offsets; those inside the chunk count). */
export class SplitEdit {
  constructor(chunk, segs) {
    this.chunk = chunk;
    this.length = chunk.end - chunk.start;
    this.orig = [];
    let prev = 0;
    for (const [a0, b0, lemma] of [...(segs ?? [])].sort((x, y) => x[0] - y[0])) {
      const a = Math.max(a0 - chunk.start, prev), b = Math.min(b0 - chunk.start, this.length);
      if (b > a) { this.orig.push([a, b, lemma]); prev = b; }
    }
    this.initial = this.#joinedFrom();
    this.joined = [...this.initial];
    this.lemmas = new Map(); // "a-b" -> lemma typed by hand
  }

  #joinedFrom() {
    const j = new Array(Math.max(this.length - 1, 0)).fill(false);
    for (const [a, b] of this.orig) for (let i = a; i < b - 1; i++) j[i] = true;
    return j;
  }

  isJoined(i) { return this.joined[i]; }
  toggle(i) { this.joined[i] = !this.joined[i]; }
  /** Back to Kiwi's split (typed lemmas dropped too). */
  reset() { this.joined = [...this.initial]; this.lemmas.clear(); }
  get untouched() { return this.joined.every((v, i) => v === this.initial[i]); }
  get dirty() { return !this.untouched || this.lemmas.size > 0; }
  setLemma(run, lemma) { this.lemmas.set(`${run.a}-${run.b}`, lemma); }
  text(run) { return this.chunk.core.slice(run.a, run.b); }

  /** The runs in order: {a, b, lemma (blank = not a word), edited (not one of the original words: shown with a text field)}. */
  runs() {
    const out = [];
    let a = 0;
    for (let i = 0; i < this.length; i++) if (i === this.length - 1 || !this.joined[i]) { out.push(this.#run(a, i + 1)); a = i + 1; }
    return out;
  }

  #run(a, b) {
    const exact = this.orig.find((s) => s[0] === a && s[1] === b);
    const over = this.orig.filter((s) => s[0] < b && s[1] > a);
    let def;
    if (exact) def = exact[2];
    else if (!over.length) def = "";
    else if (over.every((s) => s[0] >= a && s[1] <= b)) def = over.map((s) => s[2]).join(""); // joined words: 발 + 밑 -> 발밑
    else def = this.chunk.core.slice(a, b); // a word was cut: its own text, to be edited
    const edited = !exact && (over.length > 0 || b - a > 1);
    return { a, b, lemma: this.lemmas.get(`${a}-${b}`) ?? def, edited };
  }

  /** Why the split cannot be saved, or null. */
  problem() {
    const words = this.runs().filter((r) => r.lemma.trim() !== "");
    if (!words.length) return "Keep at least one word.";
    if (words.length > MAX_FIX_SEGS) return "Too many words in one chunk.";
    if (words.some((r) => r.lemma.trim().length > MAX_LEMMA || /\s/.test(r.lemma.trim()))) return `A word is 1 to ${MAX_LEMMA} characters without spaces.`;
    return null;
  }

  /** The segs to send ([a, b, lemma], offsets into the sentence; every run that makes a word, the chunk's untouched words included). */
  toSegs() {
    return this.runs().filter((r) => r.lemma.trim() !== "").map((r) => [this.chunk.start + r.a, this.chunk.start + r.b, r.lemma.trim()]);
  }
}

/** One SplitEdit per chunk of the sentence. */
export const editsFor = (ko, segs) => chunksOf(ko).map((c) => new SplitEdit(c, segs));
