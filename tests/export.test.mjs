// 匯出：9 種格式、靜音壓縮（和命令列版 video2mp3 比對長度），--full 時再加 1 小時 412 MB 影片。
// 輸出檔存在 tests/out/，用 ffprobe 檢查、完整解碼一次，確定一般播放器能播。
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTest, ROOT, MEDIA, OUT, SAMPLE, READY, FULL, log } from './lib/browser.mjs';

mkdirSync(OUT, { recursive: true });
const has = cmd => !spawnSync(cmd, ['-version'], { stdio: 'ignore' }).error;
const FF = has('ffmpeg') && has('ffprobe');
const duration = f => +spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f], { encoding: 'utf8' }).stdout.trim();
/** 完整解碼一次，回傳錯誤訊息（空字串表示沒問題）和解碼出來的長度 */
function decode(f){
  const r = spawnSync('ffmpeg', ['-hide_banner', '-v', 'error', '-stats', '-i', f, '-f', 'null', '-'], { encoding: 'utf8' });
  const times = [...r.stderr.matchAll(/time=(\d+):(\d+):([\d.]+)/g)].at(-1);
  const err = r.stderr.split('\n').filter(l => l && !/^(size|frame)=|time=/.test(l.trim())).join(' ');
  return { err, dur: times ? +times[1] * 3600 + +times[2] * 60 + +times[3] : NaN };
}
/** 命令列版：video2mp3 -s 3（留 3 秒靜音），回傳輸出長度 */
function cli(file){
  const dir = mkdtempSync(join(tmpdir(), 'v2a-cli-'));
  try {
    const r = spawnSync(join(ROOT, 'video2mp3'), ['-s', '3', '-f', '-o', dir, file], { stdio: 'ignore' });
    if (r.status !== 0) return NaN;
    return duration(join(dir, readdirSync(dir).find(n => n.endsWith('.mp3'))));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

await runTest({ port: 8193, debugPort: 9433 }, async s => {
  const { check, ev, waitFor } = s;
  await s.viewport(1440, 900);
  await s.startServer();
  await s.goto(s.URL0);
  await waitFor(READY, 90000);
  await ev(`document.querySelector('#home [data-act=demo]').click(); return 1`);
  await waitFor(`__app.state.items[0]?.status === 'ready'`, 30000, 'sample');
  const it = await ev(`const i = __app.state.items[0]; return { name: i.name, dur: i.info.duration, v: i.info.vcodec, a: i.info.acodec, segs: __app.tl.segments.length }`);
  check('用範例試試看', it.dur === 20 && it.segs === 1, JSON.stringify(it));

  for (const fmt of ['mp3', 'm4a', 'aac', 'opus', 'ogg', 'wav', 'flac', 'mp4', 'webm']){
    const r = await s.exportAs(fmt, { silence: false }, `fmt-${fmt}`);
    let info = '';
    if (r.status === 'ok' && FF){
      const d = decode(r.file);
      info = `解碼 ${d.dur.toFixed(2)} 秒${d.err ? '，錯誤：' + d.err.slice(0, 120) : ''}`;
      r.ok = !d.err && Math.abs(d.dur - 20) < 0.2;
    } else r.ok = r.status === 'ok';
    check(`匯出 ${fmt}`, r.ok, `${r.size} 位元組，${r.sec} 秒；${info || r.err}`);
  }

  const cliSample = FF ? cli(SAMPLE) : NaN;
  const sil = await s.exportAs('mp3', { silence: true }, 'silence-sample');
  const webSample = FF ? duration(sil.file) : sil.playDur;
  check('靜音壓縮和命令列版一樣長（誤差 0.1 秒內）', sil.status === 'ok' && (FF ? Math.abs(webSample - cliSample) < 0.1 : Math.abs(webSample - 16) < 0.15),
    `網頁版 ${webSample} 秒，命令列版 ${FF ? cliSample : '（沒有 ffmpeg，跳過）'} 秒`);

  // 再加一次範例：時間軸變成兩段
  await s.setFiles('#file-in', [SAMPLE]);
  await waitFor(`__app.tl.segments.length === 2 && __app.state.items.every(i => i.status === 'ready')`, 30000, 'two clips');
  const s2 = await s.exportAs('mp3', { silence: true });
  check('靜音壓縮：時間軸兩段（預期約 32 秒）', s2.status === 'ok' && Math.abs(s2.playDur - 32.08) < 0.2, JSON.stringify(s2));
  const s3 = await s.exportAs('opus', { silence: false });
  check('靜音壓縮關掉時長度不變', s3.status === 'ok' && Math.abs(s3.playDur - 40) < 0.1, JSON.stringify(s3));

  if (FULL){
    log('1 小時影片');
    const lecture = join(MEDIA, 'lecture-60min-720p.mp4');
    await s.goto(s.URL0 + '?big=1');
    await waitFor(READY, 60000);
    await s.setFiles('#file-in', [lecture]);
    await waitFor(`__app.state.items[0]?.status === 'ready'`, 60000, 'lecture probe');
    const big = await s.exportAs('mp3', { silence: false });
    check('1 小時 412 MB 影片轉 MP3', big.status === 'ok' && Math.abs(big.playDur - 3600) < 2, `${big.sec} 秒，長度 ${big.playDur}`);
    const bigS = await s.exportAs('mp3', { silence: true }, 'silence-lecture');
    const cliLecture = FF ? cli(lecture) : NaN;
    const webLecture = FF ? duration(bigS.file) : bigS.playDur;
    check('1 小時影片 + 靜音壓縮，和命令列版一樣長', bigS.status === 'ok' && (!FF || Math.abs(webLecture - cliLecture) < 0.2),
      `${bigS.sec} 秒；網頁版 ${webLecture} 秒，命令列版 ${cliLecture} 秒`);
  }
  if (FULL){
    log('2.4 GB 影片');
    await s.goto(s.URL0 + '?huge=1');
    await waitFor(READY, 60000);
    await s.setFiles('#file-in', [join(MEDIA, 'big-2.4gb.mp4')]);
    await waitFor(`__app.state.items[0]?.status === 'ready' || __app.state.items[0]?.status === 'error'`, 120000, 'huge probe');
    const item = await ev(`const i = __app.state.items[0]; return { status: i.status, size: i.size, dur: i.info?.duration }`);
    check('匯入 2.4 GB 影片（沒有大小限制）', item.status === 'ready' && item.size > 2.1e9 && Math.abs(item.dur - 960) < 2, JSON.stringify(item));
    const huge = await s.exportAs('mp3', { silence: false });
    check('2.4 GB 影片轉 MP3（讀到 2 GB 之後的部分）', huge.status === 'ok' && Math.abs(huge.playDur - 960) < 2, `${huge.sec} 秒，長度 ${huge.playDur}`);
  }
  check('主控台沒有錯誤', s.consoleErrors.length === 0, s.consoleErrors.slice(0, 5).join(' | '));
});
