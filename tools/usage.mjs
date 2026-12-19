// Usage counters for the paid APIs (Gemini, Chirp TTS): appended to out/usage.jsonl, summed at the end of a run.
import fs from 'node:fs';
import path from 'node:path';

export const OUT_DIR = path.join(path.dirname(new URL(import.meta.url).pathname), 'out');
export const USAGE_FILE = path.join(OUT_DIR, 'usage.jsonl');

// This process's own totals (so a run can print what it spent, apart from earlier runs).
const run = { gemini_requests: 0, gemini_input_tokens: 0, gemini_output_tokens: 0, tts_requests: 0, tts_characters: 0, tts_cache_hits: 0 };

export function logUsage(entry) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.appendFileSync(USAGE_FILE, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
  if (entry.kind === 'gemini') {
    run.gemini_requests++;
    run.gemini_input_tokens += entry.input_tokens || 0;
    run.gemini_output_tokens += entry.output_tokens || 0;
  } else if (entry.kind === 'tts') {
    run.tts_requests++;
    run.tts_characters += entry.characters || 0;
  }
}

export function noteCacheHit() {
  run.tts_cache_hits++;
}

export const runTotals = () => ({ ...run });

/** Totals over every line ever written to usage.jsonl. */
export function allTimeTotals() {
  const t = { gemini_requests: 0, gemini_input_tokens: 0, gemini_output_tokens: 0, tts_requests: 0, tts_characters: 0 };
  if (!fs.existsSync(USAGE_FILE)) return t;
  for (const line of fs.readFileSync(USAGE_FILE, 'utf8').split('\n').filter(Boolean)) {
    const e = JSON.parse(line);
    if (e.kind === 'gemini') { t.gemini_requests++; t.gemini_input_tokens += e.input_tokens || 0; t.gemini_output_tokens += e.output_tokens || 0; }
    if (e.kind === 'tts') { t.tts_requests++; t.tts_characters += e.characters || 0; }
  }
  return t;
}
