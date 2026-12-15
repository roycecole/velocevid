// M3 錄製：麥克風測試、錄音、錄影
// 錄製中的資料一邊錄一邊寫進 OPFS（瀏覽器的私有儲存空間），頁面當掉或關掉也不會遺失，下次開啟可以加回
import { t } from './i18n.js';
import { run, ready } from './engine.js';
import { requestPersist, freeBytes } from './storage.js';

const $ = (s, r = document) => r.querySelector(s);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const store = {
  get(k){ try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v){ try { localStorage.setItem(k, v); } catch {} },
};
const fmtClock = s => { s = Math.floor(s); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60;
  return (h ? `${h}:${String(m).padStart(2, '0')}` : `${m}`) + `:${String(x).padStart(2, '0')}`; };

let ctx = null;   // { addFiles(files, meta), toast(msg), maxBytes, canRecord() }

/* ================= 權限與錯誤 ================= */
/** 把 getUserMedia 的錯誤翻成使用者看得懂、而且知道怎麼處理的說明 */
function explain(err, kind){
  const d = t(kind === 'video' ? 'devCam' : 'devMic');
  if (!window.isSecureContext) return t('errInsecure', { d });
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) return t('errNoSupport');
  switch (err?.name){
    case 'NotAllowedError': case 'SecurityError': return t('errDenied', { d });
    case 'NotFoundError': case 'OverconstrainedError': return t('errNoDevice', { d });
    case 'NotReadableError': case 'AbortError': return t('errBusy', { d });
    default: return t('recFail', { e: err?.message || err });
  }
}
function audioConstraint(){
  const id = store.get('v2a.mic');
  return id ? { deviceId: { ideal: id } } : true;
}

/* ================= 音量 ================= */
function makeMeter(stream){
  const AC = window.AudioContext || window.webkitAudioContext;
  const ac = new AC();
  const src = ac.createMediaStreamSource(stream);
  const an = ac.createAnalyser(); an.fftSize = 1024; src.connect(an);
  const buf = new Float32Array(an.fftSize);
  return {
    /** 0～1；用 RMS 再放大，一般說話音量大約落在 0.2～0.6 */
    level(){ an.getFloatTimeDomainData(buf); let s = 0; for (const v of buf) s += v * v; return clamp(Math.sqrt(s / buf.length) * 5, 0, 1); },
    close(){ ac.close().catch(() => {}); },
  };
}

/* ================= 錄製格式 ================= */
// Chrome、Firefox 錄 WebM（優先 VP8，轉檔引擎處理起來最穩）；Safari 錄 MP4
const MIME = {
  video: ['video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4'],
  audio: ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'],
};
const pickMime = kind => MIME[kind].find(m => MediaRecorder.isTypeSupported?.(m)) || '';
const extOf = (mime, kind) => /mp4/.test(mime) ? (kind === 'video' ? 'mp4' : 'm4a') : /ogg/.test(mime) ? 'ogg' : 'webm';

/* ================= OPFS 暫存 ================= */
async function recDir(){
  if (!navigator.storage?.getDirectory) return null;
  try { return await (await navigator.storage.getDirectory()).getDirectoryHandle('recordings', { create: true }); }
  catch { return null; }
}
/** 背景寫檔的 worker：每段錄製一個，用完就關 */
function startWriter(name){
  let w;
  try { w = new Worker(new URL('./rec-worker.js', import.meta.url)); } catch { return null; }
  let seq = 0; const waiting = new Map();
  w.onmessage = ({ data }) => { const cb = waiting.get(data.id); waiting.delete(data.id); cb?.(data); };
  w.onerror = () => { for (const cb of waiting.values()) cb({ ok: false, error: 'worker' }); waiting.clear(); };
  const call = (msg, transfer) => new Promise(res => { const id = ++seq; waiting.set(id, res); w.postMessage({ ...msg, id }, transfer || []); });
  return { call, end(){ w.terminate(); }, name };
}
/**
 * 寫入端：有 OPFS 就一邊錄一邊寫進檔案（背景執行緒、直接落地），沒有就留在記憶體。
 * 寫入失敗時自動改回記憶體，錄製不中斷。
 */
async function openSink(name){
  const mem = [];
  let size = 0, chain = Promise.resolve();
  let wr = navigator.storage?.getDirectory ? startWriter(name) : null;
  if (wr && !(await wr.call({ op: 'open', name })).ok){ wr.end(); wr = null; }
  let failed = !wr;
  return {
    get stored(){ return !failed; },
    get size(){ return size; },
    write(blob){
      size += blob.size;
      mem.push(blob);   // 寫進檔案之前先留一份；寫好就丟掉
      if (failed) return;
      chain = chain.then(async () => {
        if (failed) return;
        const r = await wr.call({ op: 'write', buf: await blob.arrayBuffer() });
        if (r.ok) mem.splice(mem.indexOf(blob), 1); else failed = true;
      });
    },
    /** @returns {Promise<{blob: Blob, stored: string|null}>} */
    async close(type){
      await chain;
      if (failed){
        if (wr){ await wr.call({ op: 'discard' }); wr.end(); }
        return { blob: new Blob(mem, { type }), stored: null };
      }
      await wr.call({ op: 'close' }); wr.end();
      const dir = await recDir();
      return { blob: await (await dir.getFileHandle(name)).getFile(), stored: name };
    },
    async discard(){ failed = true; await chain; if (wr){ await wr.call({ op: 'discard' }); wr.end(); } },
  };
}
/** 刪除暫存的錄製檔（素材被移除時） */
export async function discardStored(name){
  if (!name) return;
  const dir = await recDir(); await dir?.removeEntry(name).catch(() => {});
}
async function writeStored(name, data){
  const dir = await recDir(); if (!dir) return null;
  try {
    const h = await dir.getFileHandle(name, { create: true }); const w = await h.createWritable();
    await w.write(data); await w.close(); return await h.getFile();
  } catch { return null; }
}

/**
 * Chrome 錄的 WebM 檔頭沒有總長度、也沒有索引：播放器不知道多長、不能跳轉。
 * 用轉檔引擎重新封裝一次（不重新編碼，幾秒內完成），補上長度和索引。
 */
async function fixWebm(blob, dur){
  if (blob.size > 400e6) return null;   // 太大就不整理（記憶體），交給後面用錄製時間當長度
  try {
    await ready();
    const file = new File([blob], 'rec.webm', { type: blob.type });
    const data = await run({ file, out: 'fixed.webm', duration: dur, args: p => ['-i', p, '-map', '0', '-c', 'copy', 'fixed.webm'] });
    return new Blob([data], { type: blob.type });
  } catch { return null; }
}

/* ================= 麥克風測試 ================= */
const mic = { stream: null, meter: null, raf: 0, heard: false, t0: 0, rec: null, audio: null };
export async function openMicTest(){
  const dlg = $('#dlg-mic');
  if (!dlg.open) dlg.showModal();
  await startMicTest(store.get('v2a.mic'));
}
async function startMicTest(deviceId){
  stopMicTest();
  mic.heard = false; mic.t0 = performance.now();
  setMicStatus('', t('micWait'));
  $('#mic-rec3').disabled = true;
  try {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('no-gum');
    mic.stream = await navigator.mediaDevices.getUserMedia({ audio: deviceId ? { deviceId: { exact: deviceId } } : true });
  } catch (err){
    // 指定的裝置不見了（拔掉耳機）：改用預設裝置再試一次
    if (deviceId && (err.name === 'OverconstrainedError' || err.name === 'NotFoundError')){ store.set('v2a.mic', ''); return startMicTest(); }
    setMicStatus('bad', explain(err, 'audio'), true);
    $('#mic-dev').innerHTML = `<option>${esc(t('micDefault'))}</option>`;
    return;
  }
  if (!$('#dlg-mic').open){ stopMicTest(); return; }
  mic.meter = makeMeter(mic.stream);
  $('#mic-rec3').disabled = !window.MediaRecorder;
  const cur = mic.stream.getAudioTracks()[0]?.getSettings().deviceId;
  const devs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput' && d.deviceId !== 'communications');
  $('#mic-dev').innerHTML = devs.map((d, i) => `<option value="${esc(d.deviceId)}" ${d.deviceId === cur ? 'selected' : ''}>${esc(d.label || `${t('micDefault')} ${i + 1}`)}</option>`).join('')
    || `<option>${esc(t('micDefault'))}</option>`;
  const loop = () => {
    if (!mic.meter) return;
    const lv = mic.meter.level();
    $('#mic-level').style.width = Math.round(lv * 100) + '%';
    $('#mic-meter').setAttribute('aria-valuenow', Math.round(lv * 100));
    if (lv > 0.06 && !mic.heard){ mic.heard = true; setMicStatus('ok', t('micOk')); }
    else if (!mic.heard && performance.now() - mic.t0 > 5000 && !$('#mic-status').classList.contains('bad')) setMicStatus('bad', t('micNone'));
    mic.raf = requestAnimationFrame(loop);
  };
  loop();
}
function setMicStatus(cls, msg, retry = false){
  const el = $('#mic-status');
  el.className = 'mic-status ' + cls;
  el.innerHTML = (cls === 'ok' ? '<svg class="i"><use href="#i-check"/></svg>' : cls === 'bad' ? '<svg class="i"><use href="#i-alert"/></svg>' : '')
    + `<span>${esc(msg)}</span>` + (retry ? ` <button class="link" type="button" id="mic-retry">${esc(t('retry'))}</button>` : '');
}
function stopMicTest(){
  cancelAnimationFrame(mic.raf);
  mic.meter?.close(); mic.meter = null;
  mic.stream?.getTracks().forEach(tr => tr.stop()); mic.stream = null;
  $('#mic-level').style.width = '0';
}
function stopRec3(){
  if (mic.rec && mic.rec.state !== 'inactive'){ mic.rec.onstop = null; mic.rec.stop(); }
  mic.rec = null;
  if (mic.audio){ mic.audio.pause(); URL.revokeObjectURL(mic.audio.src); mic.audio = null; }
  $('#mic-rec3').disabled = !mic.stream; $('#mic-rec3-lbl').textContent = t('micRec3');
}
function rec3(){
  if (!mic.stream) return;
  const b = $('#mic-rec3'), lbl = $('#mic-rec3-lbl');
  b.disabled = true;
  let left = 3;
  const tick = () => { lbl.textContent = t('micRecording', { s: left }); };
  tick();
  const iv = setInterval(() => { left--; if (left > 0) tick(); }, 1000);
  const chunks = [];
  const mime = pickMime('audio');
  mic.rec = new MediaRecorder(mic.stream, mime ? { mimeType: mime } : undefined);
  mic.rec.ondataavailable = e => e.data.size && chunks.push(e.data);
  mic.rec.onstop = () => {
    clearInterval(iv);
    const blob = new Blob(chunks, { type: mic.rec?.mimeType || mime || 'audio/webm' });
    mic.rec = null;
    lbl.textContent = t('micPlaying');
    const a = new Audio(URL.createObjectURL(blob));
    mic.audio = a;
    const finish = () => { if (mic.audio === a) stopRec3(); };
    a.onended = finish; a.onerror = finish;
    a.play().catch(finish);
  };
  mic.rec.start();
  setTimeout(() => { if (mic.rec?.state === 'recording') mic.rec.stop(); }, 3000);
}

/* ================= 錄音、錄影 ================= */
const rec = { mode: 'audio', stream: null, meter: null, recorder: null, sink: null, state: 'idle', elapsed: 0, last: 0, raf: 0, limit: Infinity, spaceLimited: false,
  facing: 'user', bars: [], mime: '', name: '', error: null, busy: false };
const counts = { video: 0, audio: 0 };

export async function openRecorder(mode){
  if (!ctx.canRecord()) return;
  Object.assign(rec, { mode, state: 'idle', elapsed: 0, error: null });
  const dlg = $('#dlg-rec');
  $('#rec-h').textContent = t(mode === 'video' ? 'recVideoTitle' : 'recAudioTitle');
  $('#rec-vf').hidden = mode !== 'video';
  $('#rec-audio-ui').hidden = mode !== 'audio';
  $('#rec-flip').hidden = mode !== 'video';
  $('#rec-wave').innerHTML = Array.from({ length: 32 }, () => '<i></i>').join('');
  rec.bars = [...$('#rec-wave').children];
  rec.bars.forEach(b => { b.dataset.v = 0; });
  updateRecUI();
  if (!dlg.open) dlg.showModal();
  await acquire();
  cancelAnimationFrame(rec.raf); rec.last = performance.now(); loop();
}
async function acquire(){
  releaseStream();
  rec.error = null;
  try {
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) throw new Error('no-support');
    rec.stream = await navigator.mediaDevices.getUserMedia(rec.mode === 'video'
      ? { video: { facingMode: rec.facing, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: audioConstraint() }
      : { audio: audioConstraint() });
  } catch (err){
    rec.error = explain(err, rec.mode);
    updateRecUI(); return;
  }
  if (!$('#dlg-rec').open){ releaseStream(); return; }
  if (rec.stream.getAudioTracks().length) rec.meter = makeMeter(rec.stream);
  if (rec.mode === 'video'){
    const v = $('#rec-video');
    v.srcObject = rec.stream; v.hidden = false;
    // 前鏡頭像照鏡子一樣左右翻轉（只翻預覽，錄下來的檔案不翻）
    v.style.setProperty('--mirror', rec.facing === 'user' ? -1 : 1);
  }
  updateRecUI();
}
function releaseStream(){
  rec.meter?.close(); rec.meter = null;
  rec.stream?.getTracks().forEach(tr => tr.stop()); rec.stream = null;
  const v = $('#rec-video'); v.srcObject = null; v.hidden = true;
}
function loop(){
  const now = performance.now();
  if (rec.state === 'rec') rec.elapsed += (now - rec.last) / 1000;
  rec.last = now;
  for (const el of document.querySelectorAll('.rec-t')) el.textContent = fmtClock(rec.elapsed);
  const canDone = (rec.state === 'rec' || rec.state === 'paused') && rec.elapsed > 0.5 && !rec.busy;
  const done = $('#rec-done'); if (done.disabled === canDone) done.disabled = !canDone;
  if (rec.mode === 'audio'){
    const lv = rec.state === 'paused' || !rec.meter ? 0 : rec.meter.level();
    // 長條由右往左捲動：最右邊是現在的音量
    for (let i = 0; i < rec.bars.length; i++){
      const v = i === rec.bars.length - 1 ? lv : +rec.bars[i + 1].dataset.v;
      rec.bars[i].dataset.v = v; rec.bars[i].style.height = Math.max(6, v * 110) + 'px';
    }
  }
  // 快到單檔上限、或裝置空間快滿時自動停止並保存
  if (rec.state === 'rec' && rec.sink && rec.sink.size > rec.limit){ ctx.toast(t(rec.spaceLimited ? 'recSpaceStop' : 'recLimit'), 5000); finish(); return; }
  rec.raf = requestAnimationFrame(loop);
}
function updateRecUI(){
  const recording = rec.state === 'rec' || rec.state === 'paused';
  $('#rec-body').classList.toggle('recording', rec.state === 'rec');
  $('#rec-err').hidden = !rec.error;
  $('#rec-err-txt').textContent = rec.error || '';
  const main = $('#rec-main');
  main.disabled = !rec.stream || rec.busy;
  main.setAttribute('aria-label', t(recording ? 'stop' : 'start'));
  main.title = t(recording ? 'stop' : 'start');
  $('#rec-pause').disabled = !recording || rec.busy;
  $('#rec-pause-ic').setAttribute('href', rec.state === 'paused' ? '#i-play' : '#i-pause');
  $('#rec-pause-lbl').textContent = t(rec.state === 'paused' ? 'resume' : 'pauseRec');
  $('#rec-pause').setAttribute('aria-label', t(rec.state === 'paused' ? 'resume' : 'pauseRec'));
  $('#rec-done').disabled = !(recording && rec.elapsed > 0.5) || rec.busy;
  $('#rec-flip').disabled = recording || rec.busy;
  $('#rec-status').textContent = rec.busy ? t('recSaving') : rec.state === 'paused' ? t('recPaused') : '';
}
/**
 * 錄製前檢查剩餘空間，算出這次最多能錄多大。空間不到 1 分鐘就不開始；不到 30 分鐘先提醒。
 * 錄製檔一邊錄一邊寫進 OPFS，完成時還要另外寫一份整理好的檔案，所以可用空間除以 2，再留 50 MB 給其他用途。
 */
const SPACE_MARGIN = 50e6;
async function checkSpace(kind){
  rec.limit = ctx.maxBytes * 0.97; rec.spaceLimited = false;
  if (!navigator.storage?.getDirectory) return true;   // 沒有 OPFS：錄在記憶體裡，不佔儲存空間
  const free = await freeBytes();
  if (free === Infinity) return true;
  const rate = (kind === 'video' ? 2_628_000 : 128_000) / 8 * 1.2;   // 位元組／秒，多估 20%
  const room = (free - SPACE_MARGIN) / 2;
  if (room < rate * 60){ rec.error = t('recNoSpace', { free: Math.max(0, Math.round(free / 1e6)) + ' MB' }); updateRecUI(); return false; }
  if (room < rate * 1800) ctx.toast(t('recSpaceLow', { min: Math.floor(room / rate / 60) }), 6000);
  if (room < rec.limit){ rec.limit = room; rec.spaceLimited = true; }
  return true;
}
async function startRecording(){
  if (!rec.stream || rec.starting) return;
  rec.starting = true;
  try { await beginRecording(); } finally { rec.starting = false; }
}
async function beginRecording(){
  const kind = rec.mode;
  rec.error = null; updateRecUI();
  requestPersist();   // 按下錄製時才要求永久儲存（Firefox 會跳出詢問）
  if (!(await checkSpace(kind))) return;
  rec.mime = pickMime(kind);
  const ext = extOf(rec.mime, kind);
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
  rec.name = `${stamp}-${kind}.${ext}`;
  rec.sink = await openSink(rec.name);
  try {
    rec.recorder = new MediaRecorder(rec.stream, {
      ...(rec.mime ? { mimeType: rec.mime } : {}),
      ...(kind === 'video' ? { videoBitsPerSecond: 2_500_000 } : {}), audioBitsPerSecond: 128_000,
    });
  } catch (err){ rec.error = t('recFail', { e: err.message }); updateRecUI(); await rec.sink.discard(); rec.sink = null; return; }
  rec.recorder.ondataavailable = e => { if (e.data.size) rec.sink?.write(e.data); };
  rec.recorder.onerror = e => { rec.error = t('recFail', { e: e.error?.message || 'MediaRecorder' }); finish(); };
  rec.recorder.start(1000);   // 每秒寫一次，當掉最多遺失 1 秒
  rec.elapsed = 0; rec.state = 'rec'; rec.last = performance.now();
  $('#rec-live').textContent = t('recStarted');
  updateRecUI();
}
function stopRecorder(){
  return new Promise(res => {
    const r = rec.recorder;
    if (!r || r.state === 'inactive'){ res(); return; }
    r.onstop = () => res();
    r.stop();
  });
}
/** 停止並加入素材 */
async function finish(){
  if (rec.busy || !rec.recorder) return;
  rec.busy = true; updateRecUI();
  await stopRecorder();
  rec.state = 'idle';
  const kind = rec.mode, dur = rec.elapsed;
  const type = (rec.recorder.mimeType || rec.mime || (kind === 'video' ? 'video/webm' : 'audio/webm')).split(';')[0];
  rec.recorder = null;
  let { blob, stored } = await rec.sink.close(type);
  rec.sink = null;
  if (/webm/.test(type)){
    const fixed = await fixWebm(blob, dur);
    if (fixed){
      // 整理好的檔案寫回 OPFS（換掉原始檔）；寫不進去就用記憶體裡的，原始檔留著備份
      blob = (stored && await writeStored(rec.name, fixed)) || fixed;
    }
  }
  const n = ++counts[kind];
  const name = `${t(kind === 'video' ? 'recName' : 'audioRecName', { n })}.${extOf(type, kind)}`;
  const file = new File([blob], name, { type });
  rec.busy = false;
  $('#rec-live').textContent = t('recStopped');
  closeRecorder();
  $('#dlg-rec').close();
  ctx.addFiles([file], { rec: true, stored, recDur: dur });
}
function closeRecorder(){
  cancelAnimationFrame(rec.raf);
  if (rec.recorder){ rec.recorder.ondataavailable = null; try { rec.recorder.stop(); } catch {} rec.recorder = null; }
  rec.sink?.discard(); rec.sink = null;
  rec.state = 'idle';
  releaseStream();
  updateRecUI();
}

/* ================= 上次留下的錄製 ================= */
/** 開啟時檢查 OPFS 裡有沒有上次的錄製（頁面關掉、當掉、或還沒刪除的素材） */
export async function checkLeftovers(){
  const dir = await recDir(); if (!dir) return;
  const files = [];
  try { for await (const [name, h] of dir.entries()) if (h.kind === 'file') files.push({ name, file: await h.getFile() }); }
  catch { return; }
  const junk = f => !f.file.size || /\.crswap$/.test(f.name);
  const usable = files.filter(f => !junk(f));
  for (const f of files) if (junk(f)) await dir.removeEntry(f.name).catch(() => {});
  if (!usable.length) return;
  const dlg = $('#dlg-recover');
  $('#recover-body').textContent = t('recoverBody', { n: usable.length });
  $('#recover-list').innerHTML = usable.map(f => `<li>${esc(f.name)} <span class="hint num">${(f.file.size / 1e6).toFixed(1)} MB</span></li>`).join('');
  $('#recover-add').onclick = async () => {
    dlg.close();
    for (const f of usable){
      const kind = /-video\./.test(f.name) ? 'video' : 'audio';
      const type = f.file.type || (/\.mp4$/.test(f.name) ? 'video/mp4' : /\.m4a$/.test(f.name) ? 'audio/mp4' : `${kind}/webm`);
      let blob = f.file;
      // 當掉時留下的 WebM 沒有結尾：重新封裝一次才有長度、能跳轉
      if (/webm/.test(type)){ const fixed = await fixWebm(blob, 0); if (fixed) blob = (await writeStored(f.name, fixed)) || fixed; }
      ctx.addFiles([new File([blob], f.name, { type })], { rec: true, stored: f.name });
    }
  };
  $('#recover-del').onclick = async () => {
    dlg.close();
    for (const f of usable) await dir.removeEntry(f.name).catch(() => {});
  };
  dlg.showModal();
}

/* ================= 初始化 ================= */
export function initRecorder(c){
  ctx = c;
  $('#mic-dev').addEventListener('change', e => { store.set('v2a.mic', e.target.value); stopRec3(); startMicTest(e.target.value); });
  $('#mic-rec3').addEventListener('click', rec3);
  $('#dlg-mic').addEventListener('click', e => { if (e.target.id === 'mic-retry') startMicTest(); });
  // close 事件會晚一點才觸發：如果對話框已經又打開了（很快重開），就不要關掉新的麥克風
  $('#dlg-mic').addEventListener('close', e => { if (!e.target.open){ stopRec3(); stopMicTest(); } });

  $('#rec-main').addEventListener('click', () => {
    if (rec.state === 'idle') startRecording();
    else finish();
  });
  $('#rec-pause').addEventListener('click', () => {
    if (rec.state === 'rec'){ rec.state = 'paused'; rec.recorder?.pause(); }
    else if (rec.state === 'paused'){ rec.state = 'rec'; rec.last = performance.now(); rec.recorder?.resume(); }
    updateRecUI();
  });
  $('#rec-done').addEventListener('click', finish);
  $('#rec-flip').addEventListener('click', async () => {
    if (rec.state !== 'idle') return;
    rec.facing = rec.facing === 'user' ? 'environment' : 'user';
    await acquire();
  });
  $('#rec-retry').addEventListener('click', acquire);
  const dlg = $('#dlg-rec');
  // 錄製中關閉（按 × 或 Esc）要先確認，避免誤刪；整理檔案時不能關
  const mayClose = () => !rec.busy && (rec.state === 'idle' || confirm(t('recDiscard')));
  dlg.addEventListener('cancel', e => { if (!mayClose()) e.preventDefault(); });
  $('#rec-x').addEventListener('click', () => { if (mayClose()) dlg.close(); });
  dlg.addEventListener('close', () => { if (!dlg.open) closeRecorder(); });
}
