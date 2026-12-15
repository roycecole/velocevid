// M0：驗證 ffmpeg.wasm 能不能撐起「影片轉音檔」的需求
// 引擎、測試素材都從本機載入，不連任何 CDN。
import { FFmpeg } from './vendor/ffmpeg/index.js';
import { toBlobURL } from './vendor/util/index.js';

const $ = s => document.querySelector(s);
const params = new URLSearchParams(location.search);
const MT = !params.has('st') && self.crossOriginIsolated;   // ?st=1 強制單執行緒
const CORE = MT ? 'core-mt' : 'core';
const base = new URL('vendor/', location.href).href;

let ff = null;
const logLines = [];
let capture = null;                         // 收集某次 exec 的完整輸出
const results = [];
window.M0 = { results, run, running: false, env: {} };

/* ---------------- 引擎 ---------------- */
async function loadEngine(){
  const t0 = performance.now();
  ff = new FFmpeg();
  ff.on('log', ({ message }) => {
    if (capture) capture.push(message);
    logLines.push(message); if (logLines.length > 200) logLines.shift();
  });
  // 多執行緒核心直接用路徑載入會卡住（M0 實測），要先轉成同源的 blob: 網址（官方範例的做法）
  const url = async (f, type) => MT ? toBlobURL(`${base}${CORE}/${f}`, type) : `${base}${CORE}/${f}`;
  await ff.load({
    coreURL: await url('ffmpeg-core.js', 'text/javascript'),
    wasmURL: await url('ffmpeg-core.wasm', 'application/wasm'),
    ...(MT ? { workerURL: await url('ffmpeg-core.worker.js', 'text/javascript') } : {}),
  });
  return performance.now() - t0;
}
async function reloadEngine(){ try { ff.terminate(); } catch {} await loadEngine(); }

async function execCapture(args, timeout = -1){
  capture = [];
  // 多執行緒核心遇到 scale 濾鏡會卡死，而且 timeout 不會觸發（M0 實測）；濾鏡改成單執行緒就正常
  const code = await ff.exec(MT ? ['-filter_threads', '1', ...args] : args, timeout);
  const out = capture; capture = null;
  return { code, out };
}
async function probeDuration(path){
  await ff.ffprobe(['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', path, '-o', '/dur.txt']);
  const s = await ff.readFile('/dur.txt', 'utf8'); await ff.deleteFile('/dur.txt');
  return parseFloat(s);
}

/* ---------------- 能力檢查 ---------------- */
const NEED = {
  encoders: ['libmp3lame', 'aac', 'libopus', 'libvorbis', 'flac', 'pcm_s16le', 'libx264', 'libvpx', 'libvpx-vp9'],
  decoders: ['h264', 'hevc', 'vp8', 'vp9', 'aac', 'opus', 'mp3'],
  filters: ['silenceremove', 'concat', 'atrim', 'trim', 'loudnorm', 'scale', 'aresample'],
  demuxers: ['mov', 'matroska', 'concat', 'mp3', 'wav', 'flac', 'ogg'],
  muxers: ['mp3', 'ipod', 'adts', 'opus', 'ogg', 'wav', 'flac', 'mp4', 'webm'],
};
async function checkCaps(){
  const caps = {};
  for (const kind of Object.keys(NEED)){
    const { out } = await execCapture(['-hide_banner', `-${kind}`]);
    const text = out.join('\n');
    for (const name of NEED[kind]){
      // 編碼器一行像「 A....D libmp3lame …」，容器格式一行像「 D  mov,mp4,m4a …」
      const re = new RegExp(`^\\s*[A-Z.]{1,8}\\s+(\\S+,)*${name.replace(/[-]/g, '\\-')}(,\\S+)*\\s`, 'm');
      caps[`${kind}:${name}`] = re.test(text);
    }
  }
  $('#caps').innerHTML = Object.entries(caps).map(([k, ok]) => `<span class="cap ${ok ? '' : 'no'}">${ok ? '✓' : '✗'} ${k}</span>`).join('');
  window.M0.caps = caps;
  return caps;
}

/* ---------------- 輸入：整個讀進記憶體 vs. 掛載（不複製） ---------------- */
const blobCache = new Map();
async function getBlob(name){
  if (!blobCache.has(name)){
    if (name === 'big-2.4gb.mp4'){
      // 2.4GB 無法整塊放進瀏覽器的 Blob 儲存區。改成分塊串流寫進 OPFS（存在硬碟上），
      // 再用 getFile() 取得一個硬碟上的 File，跟使用者從 <input type=file> 選到的檔案一樣
      const root = await navigator.storage.getDirectory();
      const fh = await root.getFileHandle(name, { create: true });
      const have = await fh.getFile();
      if (have.size !== 2417300778){
        const w = await fh.createWritable();
        for (const s of ['aa', 'ab', 'ac', 'ad']){
          const r = await fetch(`media/big-2.4gb.part.${s}`);
          if (!r.ok) throw new Error(`找不到 part ${s}`);
          await r.body.pipeTo(w, { preventClose: true });
        }
        await w.close();
      }
      blobCache.set(name, await fh.getFile());
      return blobCache.get(name);
    }
    const r = await fetch(`media/${name}`);
    if (!r.ok) throw new Error(`找不到 media/${name}`);
    blobCache.set(name, await r.blob());
  }
  return blobCache.get(name);
}
async function stage(name, mode){
  const blob = await getBlob(name);
  if (mode === 'mount'){
    try { await ff.createDir('/in'); } catch {}
    await ff.mount('WORKERFS', { blobs: [{ name, data: blob }] }, '/in');
    return { path: `/in/${name}`, size: blob.size, cleanup: async () => { try { await ff.unmount('/in'); } catch {} } };
  }
  const data = new Uint8Array(await blob.arrayBuffer());
  await ff.writeFile(name, data);
  return { path: name, size: blob.size, cleanup: async () => { try { await ff.deleteFile(name); } catch {} } };
}

/* ---------------- 共用參數 ---------------- */
const SIL = 'silenceremove=start_periods=1:start_silence=3:start_threshold=-50dB:stop_periods=-1:stop_duration=3:stop_threshold=-50dB';
const AUDIO = {
  mp3:  { ext: 'mp3',  args: ['-c:a', 'libmp3lame', '-q:a', '2'] },
  m4a:  { ext: 'm4a',  args: ['-c:a', 'copy'] },
  aac:  { ext: 'aac',  args: ['-c:a', 'aac', '-b:a', '192k'] },
  opus: { ext: 'opus', args: ['-c:a', 'opus', '-strict', '-2', '-b:a', '96k'] },   // libopus 立體聲會當掉（M0 實測）
  ogg:  { ext: 'ogg',  args: ['-c:a', 'libvorbis', '-q:a', '5'] },
  wav:  { ext: 'wav',  args: ['-c:a', 'pcm_s16le'] },
  flac: { ext: 'flac', args: ['-c:a', 'flac', '-compression_level', '5'] },
};

/* ---------------- 測試清單 ---------------- */
// src：素材檔；dur：素材的媒體長度（算速度用）；expect：預期輸出長度
const C1 = 'clip-1080p-1min.mp4', HEVC = 'iphone-hevc-20s.mov', WEBM = 'android-20s.webm';
const LEC = 'lecture-60min-720p.mp4', BIG1 = 'big-1.2gb.mp4', BIG2 = 'big-2.4gb.mp4';
const TESTS = [
  ...Object.entries(AUDIO).map(([k, f]) => ({ id: `a-${k}`, group: 'quick', name: `1 分鐘 1080p → ${k.toUpperCase()}`, src: C1, mode: 'mount', dur: 60, expect: 60,
    build: p => [['-i', p, '-vn', ...f.args, `out.${f.ext}`]], out: `out.${f.ext}` })),
  // 中間的靜音：和原生 ffmpeg 一致（3 分鐘語音 165.07 秒，誤差 0.03 秒）
  { id: 'sil-speech', group: 'quick', name: '靜音壓縮 3 分鐘語音 → MP3（對照原生 165.07 秒）', src: 'speech-3min.m4a', mode: 'mount', dur: 180, expect: 165.07,
    build: p => [['-i', p, '-af', SIL, '-c:a', 'libmp3lame', '-q:a', '2', 'out.mp3']], out: 'out.mp3' },
  // 片尾的靜音：ffmpeg 5.1 會整段刪掉，原生 9.1 會留 3 秒（原生 55.02，這裡 52.06）
  { id: 'sil-1min', group: 'quick', name: '靜音壓縮（片尾 8 秒靜音）→ MP3', src: C1, mode: 'mount', dur: 60, expect: 52.06,
    build: p => [['-i', p, '-vn', '-af', SIL, '-c:a', 'libmp3lame', '-q:a', '2', 'out.mp3']], out: 'out.mp3' },
  { id: 'multi-audio', group: 'quick', name: '多段剪接 3 段 → MP3（atrim + concat）', src: C1, mode: 'mount', dur: 60, expect: 10 + 15 + 5,
    build: p => [['-i', p, '-filter_complex',
      '[0:a]atrim=5:15,asetpts=PTS-STARTPTS[a0];[0:a]atrim=30:45,asetpts=PTS-STARTPTS[a1];[0:a]atrim=50:55,asetpts=PTS-STARTPTS[a2];[a0][a1][a2]concat=n=3:v=0:a=1[a]',
      '-map', '[a]', '-c:a', 'libmp3lame', '-q:a', '2', 'out.mp3']], out: 'out.mp3' },
  { id: 'multi-audio-sil', group: 'quick', name: '多段剪接 + 靜音壓縮 → Opus', src: C1, mode: 'mount', dur: 60, expect: null,
    build: p => [['-i', p, '-filter_complex',
      `[0:a]atrim=0:20,asetpts=PTS-STARTPTS[a0];[0:a]atrim=45:60,asetpts=PTS-STARTPTS[a1];[a0][a1]concat=n=2:v=0:a=1,${SIL}[a]`,
      '-map', '[a]', '-c:a', 'opus', '-strict', '-2', '-b:a', '96k', 'out.opus']], out: 'out.opus' },
  { id: 'v-fast-1', group: 'quick', name: 'MP4 快速裁剪 1 段（20 秒，-c copy）', src: C1, mode: 'mount', dur: 20, expect: 20,
    build: p => [['-ss', '10', '-to', '30', '-i', p, '-c', 'copy', '-avoid_negative_ts', 'make_zero', 'out.mp4']], out: 'out.mp4' },
  { id: 'v-fast-3', group: 'quick', name: 'MP4 快速剪接 3 段（copy + concat demuxer）', src: C1, mode: 'mount', dur: 30, expect: 30,
    build: p => [
      ['-ss', '5', '-to', '15', '-i', p, '-c', 'copy', '-avoid_negative_ts', 'make_zero', 'p0.mp4'],
      ['-ss', '30', '-to', '40', '-i', p, '-c', 'copy', '-avoid_negative_ts', 'make_zero', 'p1.mp4'],
      ['-ss', '45', '-to', '55', '-i', p, '-c', 'copy', '-avoid_negative_ts', 'make_zero', 'p2.mp4'],
      ['-f', 'concat', '-safe', '0', '-i', 'list.txt', '-c', 'copy', 'out.mp4']],
    pre: async () => ff.writeFile('list.txt', new TextEncoder().encode("file 'p0.mp4'\nfile 'p1.mp4'\nfile 'p2.mp4'\n")),
    extraFiles: ['p0.mp4', 'p1.mp4', 'p2.mp4', 'list.txt'], out: 'out.mp4' },
  { id: 'v-precise-1080', group: 'quick', name: 'MP4 精準 10 秒，1080p 原尺寸（x264 ultrafast）', src: C1, mode: 'mount', dur: 10, expect: 10,
    build: p => [['-ss', '10', '-i', p, '-t', '10', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', '-c:a', 'aac', '-b:a', '160k', 'out.mp4']], out: 'out.mp4' },
  { id: 'v-precise-720', group: 'quick', name: 'MP4 精準 10 秒，縮成 720p', src: C1, mode: 'mount', dur: 10, expect: 10,
    build: p => [['-ss', '10', '-i', p, '-t', '10', '-vf', 'scale=-2:720', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', '-c:a', 'aac', '-b:a', '160k', 'out.mp4']], out: 'out.mp4' },
  { id: 'v-precise-3seg', group: 'quick', name: 'MP4 精準剪接 3 段共 15 秒，720p（trim + concat 濾鏡）', src: C1, mode: 'mount', dur: 15, expect: 15,
    build: p => [['-i', p, '-filter_complex',
      '[0:v]trim=5:10,setpts=PTS-STARTPTS[v0];[0:a]atrim=5:10,asetpts=PTS-STARTPTS[a0];' +
      '[0:v]trim=30:35,setpts=PTS-STARTPTS[v1];[0:a]atrim=30:35,asetpts=PTS-STARTPTS[a1];' +
      '[0:v]trim=50:55,setpts=PTS-STARTPTS[v2];[0:a]atrim=50:55,asetpts=PTS-STARTPTS[a2];' +
      '[v0][a0][v1][a1][v2][a2]concat=n=3:v=1:a=1[v][a];[v]scale=-2:720[vs]',
      '-map', '[vs]', '-map', '[a]', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', '-c:a', 'aac', '-b:a', '160k', 'out.mp4']], out: 'out.mp4' },
  // VP9（libvpx-vp9）在這版核心會當掉或卡住，WebM 改用 VP8（M0 實測）
  { id: 'v-webm-vp8', group: 'quick', name: 'WebM 精準 5 秒，720p（VP8 realtime + Vorbis）', src: C1, mode: 'mount', dur: 5, expect: 5,
    build: p => [['-ss', '10', '-i', p, '-t', '5', '-vf', 'scale=-2:720', '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '2M', '-c:a', 'libvorbis', '-q:a', '5', 'out.webm']], out: 'out.webm' },
  { id: 'v-webm-vp8-opus', group: 'quick', name: 'WebM 精準 5 秒，720p（VP8 realtime + 內建 Opus）', src: C1, mode: 'mount', dur: 5, expect: 5,
    build: p => [['-ss', '10', '-i', p, '-t', '5', '-vf', 'scale=-2:720', '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '2M', '-c:a', 'opus', '-strict', '-2', '-b:a', '96k', 'out.webm']], out: 'out.webm' },
  { id: 'v-webm-fast', group: 'quick', name: 'WebM 快速裁剪（Android 錄影，-c copy）', src: WEBM, mode: 'mount', dur: 10, expect: 10,
    build: p => [['-ss', '5', '-to', '15', '-i', p, '-c', 'copy', 'out.webm']], out: 'out.webm' },
  { id: 'in-hevc', group: 'quick', name: 'iPhone HEVC .mov → MP3', src: HEVC, mode: 'mount', dur: 20, expect: 20,
    build: p => [['-i', p, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', 'out.mp3']], out: 'out.mp3' },
  { id: 'in-webm', group: 'quick', name: 'Android WebM（Opus）→ MP3', src: WEBM, mode: 'mount', dur: 20, expect: 20,
    build: p => [['-i', p, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', 'out.mp3']], out: 'out.mp3' },
  { id: 'mem-1min', group: 'quick', name: '1 分鐘 1080p → MP3（整個讀進記憶體）', src: C1, mode: 'mem', dur: 60, expect: 60,
    build: p => [['-i', p, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', 'out.mp3']], out: 'out.mp3' },

  { id: 'lec-mp3', group: 'long', name: '60 分鐘 720p 演講 → MP3', src: LEC, mode: 'mount', dur: 3600, expect: 3600,
    build: p => [['-i', p, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', 'out.mp3']], out: 'out.mp3' },
  { id: 'lec-m4a', group: 'long', name: '60 分鐘演講 → M4A（直接取出）', src: LEC, mode: 'mount', dur: 3600, expect: 3600,
    build: p => [['-i', p, '-vn', '-c:a', 'copy', 'out.m4a']], out: 'out.m4a' },
  { id: 'lec-sil', group: 'long', name: '60 分鐘演講 → MP3 + 靜音壓縮', src: LEC, mode: 'mount', dur: 3600, expect: 3298.2,   // 原生 3301.18，差的是片尾那 3 秒
    build: p => [['-i', p, '-vn', '-af', SIL, '-c:a', 'libmp3lame', '-q:a', '2', 'out.mp3']], out: 'out.mp3' },
  { id: 'lec-mem', group: 'long', name: '60 分鐘演講 → MP3（整個讀進記憶體）', src: LEC, mode: 'mem', dur: 3600, expect: 3600,
    build: p => [['-i', p, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', 'out.mp3']], out: 'out.mp3' },
  { id: 'big1-mount', group: 'long', name: '1.2GB 1080p → MP3（掛載）', src: BIG1, mode: 'mount', dur: 480, expect: 480,
    build: p => [['-i', p, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', 'out.mp3']], out: 'out.mp3' },
  { id: 'big1-mem', group: 'long', name: '1.2GB 1080p → MP3（整個讀進記憶體）', src: BIG1, mode: 'mem', dur: 480, expect: 480,
    build: p => [['-i', p, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', 'out.mp3']], out: 'out.mp3' },
  { id: 'big2-mount', group: 'long', name: '2.4GB 1080p → MP3（掛載）', src: BIG2, mode: 'mount', dur: 960, expect: 960,
    build: p => [['-i', p, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', 'out.mp3']], out: 'out.mp3' },
  { id: 'big2-fast', group: 'long', name: '2.4GB 快速裁剪最後 60 秒（掛載，-c copy）', src: BIG2, mode: 'mount', dur: 60, expect: 60,
    build: p => [['-ss', '880', '-to', '940', '-i', p, '-c', 'copy', '-avoid_negative_ts', 'make_zero', 'out.mp4']], out: 'out.mp4' },
  { id: 'big2-mem', group: 'long', name: '2.4GB 1080p → MP3（整個讀進記憶體）', src: BIG2, mode: 'mem', dur: 960, expect: 960,
    build: p => [['-i', p, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', 'out.mp3']], out: 'out.mp3' },
];

/* ---------------- 執行 ---------------- */
const fmtMs = ms => ms < 1000 ? `${Math.round(ms)} ms` : ms < 60000 ? `${(ms/1000).toFixed(1)} s` : `${Math.floor(ms/60000)} 分 ${Math.round(ms%60000/1000)} 秒`;
const fmtB = b => b == null ? '—' : b >= 1e9 ? (b/1e9).toFixed(2) + ' GB' : b >= 1e6 ? (b/1e6).toFixed(1) + ' MB' : (b/1e3).toFixed(0) + ' KB';
function render(){
  $('#rows').innerHTML = results.map((r, i) => `<tr>
    <td>${i+1}</td><td>${r.name}</td><td>${r.mode === 'mount' ? '掛載' : r.mode === 'mem' ? '讀進記憶體' : '—'}</td>
    <td class="${r.status}">${{ ok: '✓ 成功', fail: '✗ 失敗', run: '執行中…' }[r.status] || r.status}</td>
    <td>${r.ms != null ? fmtMs(r.ms) : ''}${r.stageMs != null ? `<br><small class="muted">載入 ${fmtMs(r.stageMs)}</small>` : ''}</td>
    <td>${r.speed ? r.speed.toFixed(1) + '×' : ''}</td><td>${fmtB(r.size)}</td>
    <td>${r.outDur != null ? r.outDur.toFixed(2) + ' s' : ''}</td><td>${r.expect != null ? r.expect + ' s' : ''}</td>
    <td>${r.note || ''}</td></tr>`).join('');
  $('#log').textContent = logLines.join('\n');
}
async function runTest(t){
  const r = { id: t.id, name: t.name, mode: t.mode, status: 'run', expect: t.expect, srcDur: t.dur };
  results.push(r); render();
  let st = null;
  try {
    const s0 = performance.now();
    st = await stage(t.src, t.mode);
    r.stageMs = performance.now() - s0; r.inSize = st.size;
    if (t.pre) await t.pre();
    const t0 = performance.now();
    for (const args of t.build(st.path)){
      const { code, out } = await execCapture(['-hide_banner', '-y', ...args]);
      if (code !== 0) throw new Error(`exit ${code}: ` + out.filter(l => /error|invalid|failed|not|unable/i.test(l)).slice(-3).join(' | '));
    }
    r.ms = performance.now() - t0;
    r.speed = t.dur / (r.ms / 1000);
    const data = await ff.readFile(t.out); r.size = data.length;
    r.outDur = await probeDuration(t.out);
    r.status = 'ok';
    if (t.expect != null && Math.abs(r.outDur - t.expect) > 1.5) r.note = `長度和預期差 ${(r.outDur - t.expect).toFixed(2)} 秒`;
    for (const f of [t.out, ...(t.extraFiles || [])]) { try { await ff.deleteFile(f); } catch {} }
    await st.cleanup();
  } catch (e) {
    r.status = 'fail'; r.note = String(e?.message || e).slice(0, 300);
    // 記憶體不足等錯誤會讓 worker 壞掉，重新載入引擎再繼續
    await reloadEngine().catch(err => { r.note += ` ／ 重載失敗：${err}`; });
  }
  render();
  return r;
}
async function run(group){
  if (window.M0.running) return;
  window.M0.running = true; $('#b-quick').disabled = $('#b-long').disabled = true;
  try {
    for (const t of TESTS.filter(t => group === 'all' || t.group === group || (Array.isArray(group) && group.includes(t.id)))) await runTest(t);
  } finally {
    window.M0.running = false; $('#b-quick').disabled = $('#b-long').disabled = false;
    // 大檔快取會吃瀏覽器記憶體，跑完就放掉
    for (const k of [...blobCache.keys()]) if (/big|lecture/.test(k)) blobCache.delete(k);
  }
}

/* 除錯用：在主控台執行任意指令，例如
   await M0.cmd('clip-1080p-1min.mp4', p => ['-i', p, '-vn', 'out.mp3'], 'out.mp3') */
window.M0.cmd = async (src, argsFn, out, timeout = -1) => {
  const st = src ? await stage(src, 'mount') : { path: null, cleanup: async () => {} };
  const t0 = performance.now();
  let res;
  try { res = await execCapture(['-hide_banner', '-y', ...argsFn(st.path)], timeout); }
  catch (e) { await st.cleanup().catch(() => {}); await reloadEngine(); return { crash: String(e) }; }
  const ms = Math.round(performance.now() - t0);
  let dur = null, size = null;
  if (res.code === 0 && out){ size = (await ff.readFile(out)).length; dur = await probeDuration(out); await ff.deleteFile(out); }
  await st.cleanup();
  return { code: res.code, ms, dur, size, tail: res.out.slice(-12) };
};
window.M0.version = async () => (await execCapture(['-version'])).out.slice(0, 2);

/* 使用者自己的檔案：掛載後轉 MP3 */
$('#own').addEventListener('change', async e => {
  const f = e.target.files[0]; if (!f) return;
  blobCache.set(f.name, f);
  await runTest({ id: 'own', name: `自己的檔案：${f.name}`, src: f.name, mode: 'mount', dur: NaN, expect: null,
    build: p => [['-i', p, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', 'out.mp3']], out: 'out.mp3' });
});

/* ---------------- 啟動 ---------------- */
(async () => {
  const ua = navigator.userAgent.match(/(Chrome|Firefox|Version)\/[\d.]+/)?.[0] || '';
  const loadMs = await loadEngine();
  window.M0.env = { mt: MT, isolated: self.crossOriginIsolated, cores: navigator.hardwareConcurrency, ua, loadMs: Math.round(loadMs) };
  $('#env').textContent = `引擎：${MT ? '多執行緒（core-mt）' : '單執行緒（core）'} · cross-origin isolated：${self.crossOriginIsolated} · CPU 核心：${navigator.hardwareConcurrency} · 引擎載入 ${fmtMs(loadMs)} · ${ua}`;
  await checkCaps();
  $('#b-quick').disabled = $('#b-long').disabled = $('#own').disabled = false;
  $('#b-quick').onclick = () => run('quick');
  $('#b-long').onclick = () => run('long');
  window.M0.ready = true;
})().catch(e => { $('#env').textContent = '引擎載入失敗：' + e; window.M0.loadError = String(e); });

/* 除錯用：可以把自己組好的 Blob 放進快取，再用 M0.cmd(名稱, …) 測試 */
window.M0._blobCache = blobCache;
