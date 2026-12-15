// 不用瀏覽器的快速測試：指令組裝、靜音區間、zip、語系檔。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { WEB } from './lib/browser.mjs';
import * as F from '../web/js/formats.js';
import { crc32 } from '../web/js/zip.js';

const INFO = { duration: 20, hasAudio: true, hasVideo: true, acodec: 'aac', vcodec: 'h264', channels: 2, height: 360 };

test('讀出靜音區間：一般和片尾', () => {
  const lines = ['frame:0 pts:240000 pts_time:5', 'lavfi.silence_start=5', 'lavfi.silence_end=9.99998', 'lavfi.silence_duration=4.99998', 'lavfi.silence_start=15', ''];
  assert.deepEqual(F.parseSilences(lines), [[5, 9.99998], [15, Infinity]]);
  assert.deepEqual(F.parseSilences(['silence_start: -0.01', 'silence_end: 4']), [[0, 4]]);
  assert.deepEqual(F.parseSilences([]), []);
});

test('靜音壓縮濾鏡：每段留前後各一半，片尾留整段', () => {
  assert.equal(F.squeezeFilter([[5, 9.99998], [15, Infinity]], 3),
    'asetnsamples=n=960:p=0,aselect=not(between(t\\,6.52\\,8.48)+gte(t\\,18.02)),asetpts=N/SR/TB');
  assert.equal(F.squeezeFilter([[5, 8.01]], 3), 'anull');   // 只比保留秒數多一點點：不剪
  assert.equal(F.squeezeFilter([], 3), 'anull');
});

test('音訊 + 靜音壓縮：兩段式，第一段只分析不輸出', () => {
  const p = F.plan(INFO, 'mp3', { ...F.DEFAULT_OPTS, silence: true });
  assert.equal(p.steps.length, 2);
  assert.deepEqual(p.temps, ['silence.txt']);
  assert.equal(p.steps[0].result, 'silence.txt');
  const a1 = p.steps[0].args(['/in/a.mp4']).join(' ');
  assert.match(a1, /silencedetect=n=-50dB:d=3,ametadata=mode=print:file=silence\.txt/);
  assert.match(a1, /-f null null\.out$/);
  const a2 = p.steps[1].args(['/in/a.mp4'], ['lavfi.silence_start=5', 'lavfi.silence_end=10']).join(' ');
  assert.match(a2, /aselect=not\(between\(t\\,6\.52\\,8\.48\)\)/);
  assert.match(a2, /out\.mp3$/);
});

test('音訊不壓縮靜音：一段，M4A 直接取出 AAC', () => {
  const p = F.plan(INFO, 'm4a', { ...F.DEFAULT_OPTS, silence: false });
  assert.equal(p.steps.length, 1);
  assert.deepEqual(p.temps, []);
  assert.deepEqual(p.notes, ['copied']);
  assert.match(p.steps[0].args(['/in/a.mp4']).join(' '), /-c:a copy out\.m4a$/);
});

test('沒有聲音的影片不能轉音檔', () => {
  assert.equal(F.plan({ ...INFO, hasAudio: false }, 'mp3', F.DEFAULT_OPTS).skip, 'noAudio');
});

test('輸出檔名重複時自動加編號', () => {
  const used = new Set();
  assert.equal(F.outputName('a.mp4', 'mp3', used), 'a.mp3');
  assert.equal(F.outputName('a.mov', 'mp3', used), 'a (2).mp3');
  assert.equal(F.outputName('A.webm', 'mp3', used), 'A (3).mp3');
});

test('zip 的 CRC32', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')) >>> 0, 0xCBF43926);
});

test('中英語系檔的鍵一致，網頁用到的鍵都存在', () => {
  const zh = JSON.parse(readFileSync(join(WEB, 'i18n/zh-Hant.json'), 'utf8'));
  const en = JSON.parse(readFileSync(join(WEB, 'i18n/en.json'), 'utf8'));
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  const html = readFileSync(join(WEB, 'index.html'), 'utf8');
  const used = [...html.matchAll(/data-i18n(?:-html|-aria|-title)?="(\w+)"/g)].map(m => m[1]);
  assert.deepEqual(used.filter(k => !(k in zh)), []);
  const js = ['app.js', 'recorder.js', 'pwa.js', 'timeline.js'].map(f => readFileSync(join(WEB, 'js', f), 'utf8')).join('\n');
  const inJs = [...js.matchAll(/\bt\('(\w+)'/g)].map(m => m[1]);
  assert.deepEqual([...new Set(inJs.filter(k => !(k in zh)))], []);
});

test('網頁的預設文字和語系檔同步（部署前要執行 npm run stamp）', () => {
  const zh = JSON.parse(readFileSync(join(WEB, 'i18n/zh-Hant.json'), 'utf8'));
  const html = readFileSync(join(WEB, 'index.html'), 'utf8');
  const stale = [...html.matchAll(/data-i18n="(\w+)"[^<>]*>([^<]*)</g)]
    .filter(([, k, v]) => k in zh && v.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>') !== zh[k]).map(m => m[1]);
  assert.deepEqual(stale, []);
});

test('Service Worker 的快取清單：每個檔案都存在，沒有網站不提供的檔案', () => {
  const sw = readFileSync(join(WEB, 'sw.js'), 'utf8');
  const block = sw.slice(sw.indexOf('// ASSETS-START'), sw.indexOf('// ASSETS-END'));
  const files = [...block.matchAll(/'\.\/([^']*)'/g)].map(m => m[1]).filter(Boolean);
  assert.ok(files.length > 20, `清單只有 ${files.length} 個檔案`);
  assert.deepEqual(files.filter(f => !existsSync(join(WEB, f))), []);
  assert.deepEqual(files.filter(f => /(^|\/)(CNAME|\.[^/]+)$/.test(f)), []);
});
