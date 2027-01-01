import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { entryShardName } from '../dict.mjs';

// A tiny fake korean-dict data directory (en/ and e/ shards) for the rivals and audit tests.
export function fakeDictDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rivals-'));
  const write = (kind, name, data) => {
    const f = path.join(dir, kind, `${name}.json.gz`);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const cur = fs.existsSync(f) ? JSON.parse(zlib.gunzipSync(fs.readFileSync(f))) : (kind === 'en' ? [] : {});
    fs.writeFileSync(f, zlib.gzipSync(JSON.stringify(kind === 'en' ? [...cur, ...data] : { ...cur, ...data })));
  };
  // English -> Korean rows [english part, key, display, 1? = 우리말샘 only]
  write('en', 'ana', [['analysis', '분석', '분석'], ['analysis', '해부학적분석', '해부학적 분석', 1], ['analysis', '정밀검사', '정밀 검사'], ['analysis', '해석', '해석']]);
  write('en', 'int', [['interpretation', '통역', '통역'], ['interpretation', '해석', '해석']]);
  const level = (key, lv) => write('e', entryShardName(key), { [key]: { kr: [{ w: key, level: lv }] } });
  level('분석', '중급'); level('정밀검사', '고급'); level('통역', '고급'); level('해부학적분석', '중급');
  return dir;
}
