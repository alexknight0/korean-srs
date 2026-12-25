import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { decode, measure, needsTrim, trimClip, trimSilence } from '../trim.mjs';

/** hiss (ms at -40 dB), then a 600 ms "voice" (a 220 Hz tone with a soft 40 ms ramp-in), then silence (ms), as an mp3. */
function clip({ lead, trail, hiss = true }) {
  const g = (ms) => (hiss ? `anoisesrc=d=${ms / 1000}:r=24000:a=0.01:c=white` : `anullsrc=r=24000:cl=mono:d=${ms / 1000}`);
  const filter = `${g(lead)}[a];sine=f=220:d=0.6:r=24000,volume=6,afade=t=in:d=0.04[b];${g(trail)}[c];[a][b][c]concat=n=3:v=0:a=1,aformat=sample_rates=24000:channel_layouts=mono`;
  return execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-filter_complex', filter, '-c:a', 'libmp3lame', '-b:a', '32k', '-f', 'mp3', 'pipe:1'], { maxBuffer: 1 << 24 });
}

test('hiss and silence around the voice are cut, the voice is kept whole', () => {
  const mp3 = clip({ lead: 700, trail: 400 });
  const before = measure(decode(mp3));
  assert.ok(before.leadMs >= 650 && before.trailMs >= 350, JSON.stringify(before));
  const r = trimClip(mp3);
  assert.equal(r.changed, true);
  assert.ok(r.after.leadMs <= 80 && r.after.trailMs <= 160, JSON.stringify(r.after));
  // the voice is as long as before (600 ms, give or take the 10 ms windows and the encoder)
  assert.ok(Math.abs((r.after.endMs - r.after.startMs) - (before.endMs - before.startMs)) <= 40);
  assert.ok(Math.abs(r.after.durMs - (r.after.leadMs + 600 + r.after.trailMs)) <= 40);
});

test('cutting is idempotent: a cut clip is left alone, and cutting it again changes nothing', () => {
  const once = trimClip(clip({ lead: 700, trail: 400 }));
  assert.equal(needsTrim(once.after), false);
  const twice = trimClip(once.audio);
  assert.equal(twice.changed, false);
  assert.equal(twice.audio, once.audio); // the very same bytes: never re-encoded
});

test('a clip with only a little silence is not touched', () => {
  const mp3 = clip({ lead: 30, trail: 60, hiss: false });
  const r = trimClip(mp3);
  assert.equal(r.changed, false);
  assert.equal(trimSilence(mp3), mp3);
});

test('a silent clip is never emptied', () => {
  const mp3 = execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=24000:cl=mono', '-t', '1', '-c:a', 'libmp3lame', '-b:a', '32k', '-f', 'mp3', 'pipe:1']);
  assert.equal(trimClip(mp3).changed, false);
});

test('every place that makes sentence audio cuts it (generate.mjs is the only one that calls Chirp)', async () => {
  const { readdirSync, readFileSync } = await import('node:fs');
  for (const f of readdirSync(new URL('..', import.meta.url)).filter((n) => n.endsWith('.mjs') && n !== 'tts.mjs')) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    if (/\bsynthesize\(/.test(src)) assert.match(src, /trimSilence\(await synthesize\(/, `${f} must cut the audio it synthesizes`);
  }
});
