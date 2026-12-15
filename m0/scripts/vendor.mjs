// 把 ffmpeg.wasm 從 node_modules 複製到 vendor/，網站自己託管，不走 CDN（離線也能用）
import { cpSync, rmSync, mkdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const nm = join(root, 'node_modules', '@ffmpeg');
const out = join(root, 'vendor');
const map = {
  'ffmpeg/dist/esm': 'ffmpeg',   // 主執行緒用的 API（FFmpeg class）與 worker
  'util/dist/esm': 'util',       // fetchFile 等工具
  'core/dist/esm': 'core',       // 單執行緒核心
  'core-mt/dist/esm': 'core-mt', // 多執行緒核心（需要 cross-origin isolation）
};
rmSync(out, { recursive: true, force: true });
mkdirSync(out);
for (const [from, to] of Object.entries(map)) {
  cpSync(join(nm, from), join(out, to), { recursive: true, filter: s => !s.endsWith('.d.ts') && !s.endsWith('.d.mts') });
  console.log(`vendor/${to} ← @ffmpeg/${from}`);
}
for (const f of ['core/ffmpeg-core.wasm', 'core-mt/ffmpeg-core.wasm'])
  console.log(`${f}: ${(statSync(join(out, f)).size / 1e6).toFixed(1)} MB`);
