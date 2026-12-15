// 跑全部測試：npm test（約 2 分鐘）、npm run test:full（再加 1 小時影片，第一次要先產生約 410 MB 的測試檔）。
// 也可以只跑一個：node tests/run.mjs pwa
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { ROOT, FULL } from './lib/browser.mjs';

const SUITES = [
  ['unit', '指令組裝、語系檔', ['--test', 'tests/unit.test.mjs']],
  ['pwa', '離線、安裝、更新、分享、省數據、儲存空間', ['tests/pwa.test.mjs']],
  ['a11y', '只用鍵盤、無障礙', ['tests/a11y.test.mjs']],
  ['export', `9 種格式、靜音壓縮和命令列版比對${FULL ? '、1 小時影片' : ''}`, ['tests/export.test.mjs', ...(FULL ? ['--full'] : [])]],
];
const only = process.argv.slice(2).filter(a => !a.startsWith('--'));
const pick = only.length ? SUITES.filter(([id]) => only.includes(id)) : SUITES;

const media = spawnSync(process.execPath, [join('tests', 'make-media.mjs'), ...(FULL ? ['--full'] : [])], { cwd: ROOT, stdio: 'inherit' });
if (media.status !== 0) process.exit(1);

const summary = [];
for (const [id, label, args] of pick){
  console.log(`\n=== ${id}：${label} ===`);
  const t0 = Date.now();
  const r = spawnSync(process.execPath, args, { cwd: ROOT, stdio: 'inherit' });
  summary.push([id, r.status === 0, ((Date.now() - t0) / 1000).toFixed(0)]);
}
console.log('\n=== 結果 ===');
for (const [id, ok, sec] of summary) console.log(`${ok ? '通過' : '失敗'}  ${id.padEnd(7)} ${sec} 秒`);
process.exit(summary.every(([, ok]) => ok) ? 0 : 1);
