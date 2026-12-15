// 轉檔引擎：包一層 ffmpeg.wasm，處理載入、掛載檔案、進度、取消和「卡死偵測」。
// M0 驗證過的規則（見 m0/RESULTS.md）：
//  1. 一律傳入本機的核心網址，不然 ffmpeg.wasm 會去 CDN 下載
//  2. 多執行緒核心要先轉成 blob: 網址再載入，直接給路徑會卡住
//  3. 多執行緒時每個指令都加 -filter_threads 1，不然 scale 濾鏡會卡死
//  4. 輸入檔用 WORKERFS 掛載，不複製進記憶體（超過 2GB 也能讀）
//  5. 卡死時 exec 的 timeout 不會觸發，要自己偵測，terminate() 後重新載入
import { FFmpeg } from '../vendor/ffmpeg/index.js';
import { toBlobURL } from '../vendor/util/index.js';

const params = new URLSearchParams(location.search);
/** 有跨來源隔離時用多執行緒核心；?st=1 可以強制單執行緒 */
export const MT = self.crossOriginIsolated === true && !params.has('st');
const CORE_DIR = new URL(`../vendor/${MT ? 'core-mt' : 'core'}/`, import.meta.url).href;
/** 這台裝置用得到的核心檔案（離線快取用）；另一種核心用不到，不快取 */
export const CORE_FILES = [`${CORE_DIR}ffmpeg-core.js`, `${CORE_DIR}ffmpeg-core.wasm`, ...(MT ? [`${CORE_DIR}ffmpeg-core.worker.js`] : [])];
export const UNUSED_CORE_DIR = new URL(`../vendor/${MT ? 'core' : 'core-mt'}/`, import.meta.url).href;
/** 超過這麼久沒有任何輸出就當成卡死 */
const STALL_MS = 60_000;

export class CancelledError extends Error { constructor(){ super('cancelled'); this.name = 'CancelledError'; } }
export class EngineError extends Error {
  constructor(message, log = []){ super(message); this.name = 'EngineError'; this.log = log; }
}

const listeners = new Set();
export const engine = {
  mt: MT,
  /** idle → loading → ready；載入失敗是 error */
  state: 'idle',
  /** 第一次下載核心的進度（0～1），已快取時很快就到 1 */
  downloaded: 0,
  error: null,
  subscribe(fn){ listeners.add(fn); fn(engine); return () => listeners.delete(fn); },
};
const emit = () => listeners.forEach(fn => fn(engine));

let ff = null;
let urls = null;            // 核心的 blob: 網址，重新載入時沿用，不再下載
let loading = null;
let onLog = null;           // 目前這個工作的記錄處理函式
let lastActivity = 0;

/**
 * 下載核心並回報進度。不用 @ffmpeg/util 的進度功能：伺服器壓縮傳送（Cloudflare、GitHub Pages）時沒有 Content-Length，
 * 它會先讀完串流再讀一次而失敗。沒有總大小時用未壓縮的大小（約 32 MB）估計。
 */
const WASM_BYTES = 32e6;
async function fetchWithProgress(url, type){
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const len = +res.headers.get('Content-Length') || 0;
  const total = len && !res.headers.get('Content-Encoding') ? len : WASM_BYTES;
  if (!res.body) return URL.createObjectURL(new Blob([await res.arrayBuffer()], { type }));
  const reader = res.body.getReader(), parts = [];
  let received = 0;
  for (;;){
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); received += value.length;
    engine.downloaded = Math.min(0.99, received / total); emit();
  }
  return URL.createObjectURL(new Blob(parts, { type }));
}

async function coreURLs(){
  if (urls) return urls;
  const js = `${CORE_DIR}ffmpeg-core.js`, wasm = `${CORE_DIR}ffmpeg-core.wasm`;
  const wasmURL = await fetchWithProgress(wasm, 'application/wasm');
  urls = {
    coreURL: MT ? await toBlobURL(js, 'text/javascript') : js,
    wasmURL,
    ...(MT ? { workerURL: await toBlobURL(`${CORE_DIR}ffmpeg-core.worker.js`, 'text/javascript') } : {}),
  };
  engine.downloaded = 1;
  return urls;
}

async function boot(){
  const inst = new FFmpeg();
  inst.on('log', ({ message }) => { lastActivity = Date.now(); onLog?.(message); });
  await inst.load(await coreURLs());
  ff = inst;
}

/** 確保引擎可以用；第一次呼叫時開始下載和載入 */
export function ready(){
  if (engine.state === 'ready') return Promise.resolve();
  if (!loading){
    engine.state = 'loading'; engine.error = null; emit();
    loading = boot().then(() => { engine.state = 'ready'; emit(); }, err => {
      engine.state = 'error'; engine.error = err; loading = null; emit(); throw err;
    });
  }
  return loading;
}

/** 當掉、卡死或取消之後：整個 worker 丟掉，重新載入 */
async function restart(){
  try { ff?.terminate(); } catch {}
  ff = null; loading = null; engine.state = 'idle';
  await ready();
}

// 一次只跑一個工作（ffmpeg.wasm 本身也只能一次一個指令）
let queue = Promise.resolve();
function enqueue(task){
  const p = queue.then(task, task);
  queue = p.catch(() => {});
  return p;
}

const safeExt = name => (/\.([a-z0-9]{1,5})$/i.exec(name)?.[1] || 'bin').toLowerCase();

/** 把一個或多個檔案掛載到 /in（不複製進記憶體），回傳各自的路徑 */
async function mount(files){
  const blobs = files.map((file, i) => ({ name: `input${i}.${safeExt(file.name)}`, data: file }));
  try { await ff.createDir('/in'); } catch {}
  await ff.mount('WORKERFS', { blobs }, '/in');
  return blobs.map(b => `/in/${b.name}`);
}
async function unmount(){ try { await ff.unmount('/in'); } catch {} }

/** 讀取媒體資訊（ffprobe），回傳整理過的欄位 */
export function probe(file){
  return enqueue(async () => {
    await ready();
    const [path] = await mount([file]);
    try {
      const code = await ff.ffprobe(['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', path, '-o', '/probe.json']);
      let json = {};
      try { json = JSON.parse(await ff.readFile('/probe.json', 'utf8')); await ff.deleteFile('/probe.json'); } catch {}
      if (code !== 0 && !json.format) throw new EngineError('probe failed');
      return summarize(json);
    } finally { await unmount(); }
  });
}

function summarize({ format = {}, streams = [] }){
  const v = streams.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const a = streams.find(s => s.codec_type === 'audio');
  const duration = parseFloat(format.duration) || parseFloat(v?.duration) || parseFloat(a?.duration) || 0;
  // 手機直拍的影片常是「橫的畫面 + 旋轉 90 度」，ffmpeg 解碼時會轉正，所以寬高要對調
  const rot = Math.abs(parseFloat(v?.tags?.rotate ?? v?.side_data_list?.find(d => d.rotation != null)?.rotation ?? 0)) % 180;
  const [w, h] = rot === 90 ? [v?.height, v?.width] : [v?.width, v?.height];
  return {
    duration,
    container: format.format_name || '',
    hasVideo: !!v, hasAudio: !!a,
    vcodec: v?.codec_name || null, width: w || 0, height: h || 0,
    acodec: a?.codec_name || null, channels: a?.channels || 0, sampleRate: +a?.sample_rate || 0,
  };
}

const TIME_RE = /time=\s*(-?\d+):(\d+):(\d+(?:\.\d+)?)/;
const SPEED_RE = /speed=\s*([\d.]+)x/;

/**
 * 執行一次轉檔工作。
 * 簡單用法：{ file, args: path => [...], out, duration }
 * 多檔、多步驟：{ files, steps: [{ args: paths => [...], duration }, { write: ['list.txt', '...'] }], out, temps }
 *   - files 會一起掛載，args 收到每個檔案的路徑
 *   - 每個步驟依 duration 分配進度
 *   - temps 是中間產物，結束時刪掉
 * @returns {Promise<Uint8Array>} out 的內容
 */
export function run({ file, files, args, steps, out, temps = [], duration = 0, onProgress, signal }){
  files ||= file ? [file] : [];
  steps ||= [{ args: p => args(p[0]), duration }];
  return enqueue(async () => {
    if (signal?.aborted) throw new CancelledError();
    await ready();
    const log = [];
    let paths = [], timer = 0, stalled = false, mounted = false;
    const total = steps.reduce((s, st) => s + (st.duration || 0), 0) || 1;
    let before = 0, cur = null;
    let prevLines = [];   // 步驟設了 result 時，把那個檔案的內容（逐行）交給下一步，例如靜音壓縮第一段的分析結果
    const onAbort = () => { try { ff.terminate(); } catch {} };
    onLog = msg => {
      log.push(msg); if (log.length > 60) log.shift();
      const m = TIME_RE.exec(msg);
      if (m && onProgress && cur){
        const time = +m[1] * 3600 + +m[2] * 60 + +m[3];
        const speed = parseFloat(SPEED_RE.exec(msg)?.[1]) || 0;
        const r = cur.duration > 0 ? Math.min(1, Math.max(0, time / cur.duration)) : 0;
        onProgress({ ratio: (before + r * (cur.duration || 0)) / total, time, speed });
      }
    };
    const flags = ['-hide_banner', '-y', ...(MT ? ['-filter_threads', '1', '-filter_complex_threads', '1'] : [])];
    try {
      if (files.length){ paths = await mount(files); mounted = true; }
      lastActivity = Date.now();
      timer = setInterval(() => {
        if (Date.now() - lastActivity > STALL_MS){ stalled = true; onAbort(); }
      }, 2000);
      signal?.addEventListener('abort', onAbort, { once: true });
      for (const st of steps){
        if (signal?.aborted) throw new CancelledError();
        if (st.write){ await ff.writeFile(st.write[0], st.write[1]); continue; }
        cur = st; lastActivity = Date.now();
        const code = await ff.exec([...flags, ...st.args(paths, prevLines)]);
        if (code !== 0) throw new EngineError(lastError(log), log);
        // 分析結果寫在檔案裡讀回來，不從記錄抓：多執行緒時記錄會比「指令完成」晚到，可能少幾行
        prevLines = st.result ? new TextDecoder().decode(await ff.readFile(st.result).catch(() => new Uint8Array())).split('\n') : [];
        before += st.duration || 0;
      }
      const data = await ff.readFile(out);
      return data;
    } catch (err){
      // 取消、卡死、當掉（memory access out of bounds 之類）之後，這個引擎不能再用
      const broken = signal?.aborted || stalled || !(err instanceof EngineError);
      if (broken) await restart().catch(() => {});
      if (signal?.aborted) throw new CancelledError();
      if (stalled) throw new EngineError('stalled', log);
      throw err instanceof EngineError ? err : new EngineError(String(err?.message || err), log);
    } finally {
      clearInterval(timer);
      signal?.removeEventListener('abort', onAbort);
      onLog = null;
      if (ff && engine.state === 'ready'){
        for (const f of [out, ...temps]) await ff.deleteFile(f).catch(() => {});
        if (mounted) await unmount();
      }
    }
  });
}

function lastError(log){
  const bad = log.filter(l => /error|invalid|failed|not supported|could not/i.test(l));
  return (bad.at(-1) || log.at(-1) || 'ffmpeg failed').trim();
}
