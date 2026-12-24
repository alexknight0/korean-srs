// Google Cloud Chirp 3 HD text-to-speech (ko-KR) through the gcloud login, like the anki-korean skill.
// Results are cached on disk by sha1(voice + text); characters sent are logged to out/usage.jsonl.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { OUT_DIR, logUsage, noteCacheHit } from './usage.mjs';
import { isQuiet, errText } from './quiet.mjs';
import { tagSource } from './failures.mjs';

export const DEFAULT_VOICE = 'Leda';
const PROJECT = 'alex-tts-261208';
const URL_ = 'https://texttospeech.googleapis.com/v1/text:synthesize';
/** Waits between tries (a variable so the tests do not wait 15 s). */
export const retry = { networkMs: 5000, statusMs: 15000 };
export const CACHE_DIR = path.join(OUT_DIR, 'tts-cache');

let token = null;
function accessToken() {
  // On GitHub the workflow exports an access token (google-github-actions/auth); on the Mac gcloud's login is used.
  if (!token) {
    try { token = process.env.GOOGLE_OAUTH_ACCESS_TOKEN?.trim() || execFileSync('gcloud', ['auth', 'print-access-token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
    catch (err) { err.ttsAuth = true; throw tagSource(err, 'tts'); } // no login / gcloud missing: "Text-to-speech sign-in failed"
  }
  return token;
}

export const cachePath = (text, voice = DEFAULT_VOICE) =>
  path.join(CACHE_DIR, crypto.createHash('sha1').update(voice + text).digest('hex') + '.mp3');

/** synthesize(text, voice) -> mp3 Buffer. */
export async function synthesize(text, voice = DEFAULT_VOICE) {
  const file = cachePath(text, voice);
  if (fs.existsSync(file) && fs.statSync(file).size > 0) {
    noteCacheHit();
    return fs.readFileSync(file);
  }
  const body = {
    input: { text },
    voice: { languageCode: 'ko-KR', name: `ko-KR-Chirp3-HD-${voice}` },
    audioConfig: { audioEncoding: 'MP3' },
  };
  for (let attempt = 0; ; attempt++) {
    let res;
    const bearer = accessToken(); // (outside the try: a missing login is not a dropped connection)
    try {
      res = await fetch(URL_, {
        method: 'POST',
        headers: { Authorization: `Bearer ${bearer}`, 'x-goog-user-project': PROJECT, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch (err) { // dropped connection (ECONNRESET): try again
      if (attempt >= 9) throw tagSource(err, 'tts');
      console.error(`  TTS ${isQuiet() ? errText(err) : err.cause?.code || err.message}, retrying in 5 s`);
      await new Promise((r) => setTimeout(r, retry.networkMs));
      continue;
    }
    if (res.ok) {
      const audio = Buffer.from((await res.json()).audioContent, 'base64');
      fs.mkdirSync(CACHE_DIR, { recursive: true });
      fs.writeFileSync(file, audio);
      logUsage({ kind: 'tts', voice, characters: [...text].length });
      return audio;
    }
    // 403 USER_PROJECT_DENIED comes and goes for a while after IAM changes, so retry it too.
    if (![403, 429, 500, 503].includes(res.status) || attempt >= 9) {
      const err = new Error(isQuiet() ? `TTS HTTP ${res.status}` : `TTS HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
      err.status = res.status;
      throw tagSource(err, 'tts');
    }
    console.error(`  TTS HTTP ${res.status}, retrying in 15 s`);
    if (res.status === 403) token = null;
    await new Promise((r) => setTimeout(r, retry.statusMs));
  }
}

/** The mp3 with the silence at its start and end cut off (keeping 20 ms before and 60 ms after the voice), so the
 *  sound starts the moment playback does and the app's progress bar matches what is heard. Same format as Chirp's
 *  output (24 kHz mono, 32 kbit/s). Needs ffmpeg. */
export function trimSilence(mp3) {
  const filter = 'silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.02,areverse,' +
    'silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.06,areverse';
  // Written to a file, not a pipe: only a seekable output gets the LAME/Xing header that tells players to skip the
  // encoder's ~50 ms of priming silence.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-'));
  try {
    const out = path.join(dir, 'out.mp3');
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-af', filter,
      '-ar', '24000', '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '32k', out], { input: mp3 });
    return fs.readFileSync(out);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// `node tts.mjs "문장" [Voice]` writes out/sample.mp3
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop()) && process.argv[2]) {
  const audio = await synthesize(process.argv[2], process.argv[3] || DEFAULT_VOICE);
  fs.writeFileSync(path.join(OUT_DIR, 'sample.mp3'), audio);
  console.log('out/sample.mp3', audio.length, 'bytes');
}
