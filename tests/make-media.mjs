// 產生測試用的媒體檔（放在 tests/media/，不進版本控制）。已經存在的檔案會跳過。
//   node tests/make-media.mjs          小檔：iPhone HEVC .mov、Android WebM、3 分鐘 m4a（幾秒鐘）
//   node tests/make-media.mjs --full   再加 1 小時 720p 演講影片（約 410 MB）和 2.4 GB 的大檔（要幾分鐘）
// 聲音模擬講話：每 60 秒裡最後 8 秒是靜音，用來測靜音壓縮。需要安裝 ffmpeg（含 libx265、libvpx、libopus）。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MEDIA, FULL } from './lib/browser.mjs';

const SPEECH = "aevalsrc='if(lt(mod(t\\,60)\\,52)\\,0.4*sin(2*PI*220*t)*(0.55+0.45*sin(2*PI*3*t))\\,0)|if(lt(mod(t\\,60)\\,52)\\,0.4*sin(2*PI*330*t)*(0.55+0.45*sin(2*PI*2.5*t))\\,0)':s=48000";
const video = (size, rate, d) => ['-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=${rate}:duration=${d}`, '-f', 'lavfi', '-i', `${SPEECH}:d=${d}`];

const FILES = [
  ['iphone-hevc-20s.mov', [...video('1920x1080', 30, 20), '-c:v', 'libx265', '-preset', 'ultrafast', '-tag:v', 'hvc1', '-x265-params', 'log-level=error', '-c:a', 'aac', '-b:a', '160k', '-shortest']],
  ['android-20s.webm', [...video('1280x720', 30, 20), '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '2M', '-c:a', 'libopus', '-b:a', '96k', '-shortest']],
  ['speech-3min.m4a', ['-f', 'lavfi', '-i', `${SPEECH}:d=180`, '-c:a', 'aac', '-b:a', '128k']],
  ...(FULL ? [['big-1.2gb.mp4', [...video('1920x1080', 30, 480), '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '20M', '-maxrate', '20M', '-bufsize', '20M', '-g', '60', '-c:a', 'aac', '-b:a', '160k', '-shortest']]] : []),
  // 超過 2 GB：把 1.2 GB 的檔案接兩次（不重新編碼）
  ...(FULL ? [['big-2.4gb.mp4', ['-f', 'concat', '-safe', '0', '-i', join(MEDIA, 'concat.txt'), '-c', 'copy']]] : []),
  ...(FULL ? [['lecture-60min-720p.mp4', [...video('1280x720', 25, 3600), '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', '800k', '-g', '250', '-c:a', 'aac', '-b:a', '128k', '-shortest']]] : []),
];

mkdirSync(MEDIA, { recursive: true });
writeFileSync(join(MEDIA, 'concat.txt'), `file 'big-1.2gb.mp4'\nfile 'big-1.2gb.mp4'\n`);
for (const [name, args] of FILES){
  const dest = join(MEDIA, name);
  if (existsSync(dest)) continue;
  console.log('產生', name, '…');
  const tmp = join(MEDIA, 'tmp-' + name);
  const r = spawnSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', ...args, tmp], { stdio: 'inherit' });
  if (r.error || r.status !== 0){ console.error(`產生 ${name} 失敗${r.error ? '：' + r.error.message : ''}（需要 ffmpeg）`); process.exit(1); }
  renameSync(tmp, dest);
}
