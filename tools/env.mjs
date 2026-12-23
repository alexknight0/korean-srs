// Credentials for the tools. Every override is an environment variable (set by the GitHub workflow) and the old
// Mac file is the default, so nothing changes on the Mac.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const read = (file) => fs.readFileSync(file, 'utf8').trim();

export function workerToken(env = process.env, home = os.homedir()) {
  return env.KOREAN_SRS_TOKEN?.trim() || read(env.KOREAN_SRS_TOKEN_FILE || path.join(home, '.config/korean-srs/api-token'));
}
export function vocabToken(env = process.env, home = os.homedir()) {
  return env.VOCAB_API_TOKEN?.trim() || read(path.join(home, '.config/vocab-api/api-token'));
}
export function geminiKey(env = process.env, home = os.homedir()) {
  return env.GEMINI_API_KEY?.trim() || read(path.join(home, 'Documents/gemini-api-key.txt'));
}
