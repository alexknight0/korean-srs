// Finds where the voice starts and ends in a sentence clip and cuts the silence (and the faint noise Chirp sometimes
// puts before the voice) off both ends, so the app's progress bar starts and ends together with the sound.
//
// The voice is "the first / last 10 ms window louder than a threshold". The threshold follows the clip's own loudest
// window (peak - 30 dB), limited to -45...-32 dBFS: a fixed -45 dB missed the ~-40 dB hiss that opens ~10% of clips
// (up to 0.7 s), while anything above -32 dB could eat a soft consonant. A little padding is kept on each side.
// Clips are cut by measurement, so cutting is idempotent: a clip already inside the padding is left alone (never
// re-encoded), and cutting a cut clip finds the same threshold and the same voice, so it can never creep into speech.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const RATE = 24000;
const WIN = RATE / 100; // 10 ms
export const PAD_START_MS = 40; // kept before the voice
export const PAD_END_MS = 120; // kept after it (a word's tail dies away softly)
/** A clip whose silence is no more than the padding plus this is "clean" and is not touched. */
export const TOLERANCE_MS = 40;
const REL_DB = 30, FLOOR_DB = -45, CEIL_DB = -32;

/** The clip as 24 kHz mono 16-bit samples. */
export function decode(mp3) {
  const out = execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-f', 's16le', '-ac', '1', '-ar', String(RATE), '-'],
    { input: mp3, maxBuffer: 64 * 1024 * 1024 });
  return new Int16Array(out.buffer, out.byteOffset, out.length >> 1);
}

/** { durMs, startMs, endMs, leadMs, trailMs, thrDb, peakDb } of the voice in the samples (startMs/endMs = whole clip when silent). */
export function measure(pcm) {
  const n = Math.floor(pcm.length / WIN);
  const db = new Float64Array(n);
  let peak = -Infinity;
  for (let w = 0; w < n; w++) {
    let m = 1;
    for (let i = w * WIN, e = i + WIN; i < e; i++) { const v = Math.abs(pcm[i]); if (v > m) m = v; }
    db[w] = 20 * Math.log10(m / 32768);
    if (db[w] > peak) peak = db[w];
  }
  const durMs = Math.round(pcm.length / RATE * 1000);
  const thrDb = Math.min(Math.max(peak - REL_DB, FLOOR_DB), CEIL_DB);
  let first = -1, last = -1;
  for (let w = 0; w < n; w++) if (db[w] > thrDb) { if (first < 0) first = w; last = w; }
  if (first < 0) return { durMs, startMs: 0, endMs: durMs, leadMs: 0, trailMs: 0, thrDb, peakDb: peak, silent: true };
  const startMs = first * 10, endMs = Math.min((last + 1) * 10, durMs);
  return { durMs, startMs, endMs, leadMs: startMs, trailMs: Math.max(0, durMs - endMs), thrDb, peakDb: peak };
}

/** true when the clip has more silence than the padding allows (so cutting would change it). */
export function needsTrim(m) {
  return !m.silent && (m.leadMs > PAD_START_MS + TOLERANCE_MS || m.trailMs > PAD_END_MS + TOLERANCE_MS);
}

/** Re-encodes the clip without the silence, as Chirp's own format (24 kHz mono 32 kbit/s). Needs ffmpeg. */
export function cut(mp3, m) {
  const from = Math.max(0, m.startMs - PAD_START_MS) / 1000, to = Math.min(m.durMs, m.endMs + PAD_END_MS) / 1000;
  // Written to a file, not a pipe: only a seekable output gets the LAME/Xing header that tells players to skip the
  // encoder's ~50 ms of priming silence.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-'));
  try {
    const out = path.join(dir, 'out.mp3');
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-af', `atrim=start=${from}:end=${to},asetpts=PTS-STARTPTS`,
      '-ar', String(RATE), '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '32k', out], { input: mp3 });
    return fs.readFileSync(out);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** The mp3 with its silence cut; the same bytes back when it has none to cut. For clips straight from Chirp that is
 *  a re-encode only when needed; use [trimClip] to know which happened. */
export function trimSilence(mp3) { return trimClip(mp3).audio; }

/** { audio, changed, before, after } ; `changed` false returns the input untouched. */
export function trimClip(mp3) {
  const before = measure(decode(mp3));
  if (!needsTrim(before)) return { audio: mp3, changed: false, before, after: before };
  const audio = cut(mp3, before);
  return { audio, changed: true, before, after: measure(decode(audio)) };
}
