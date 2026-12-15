// 影片轉音檔：匯入、錄製（M3）、預覽、多段剪接（M2）、9 種格式匯出、靜音壓縮、逐檔批次、進度、中英切換
import { initI18n, t, applyI18n, getLang, setLang, fmtDur, fmtBytes } from './i18n.js';
import { engine, ready, probe, run, CancelledError, CORE_FILES } from './engine.js';
import { storage, checkPersisted } from './storage.js';
import { FORMATS, fmtById, DEFAULT_OPTS, plan, planTimeline, estimateBytes, estimateTimeline, timelineCanFast, canFastCopy, outputName } from './formats.js';
import { makeZip, crc32 } from './zip.js';
import { browserFrames, engineFrames, waveform, freeFrames } from './media.js';
import * as TL from './timeline.js';
import { pwa, initPWA, engineLoaded } from './pwa.js';
import { initRecorder, openMicTest, openRecorder, checkLeftovers, discardStored } from './recorder.js';
const { tl } = TL;

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const store = {
  get(k){ try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v){ try { localStorage.setItem(k, v); } catch {} },
};
const phoneLike = () => matchMedia('(pointer:coarse)').matches || innerWidth < 768;

const state = {
  items: [],
  waiting: [],          // 還不知道長度的素材（依匯入順序），知道後才依序放上時間軸
  target: 'timeline',   // 匯出內容：timeline（時間軸接成一個檔）或 batch（逐檔）
  format: fmtById(store.get('v2a.format'))?.id || 'mp3',
  opts: { ...DEFAULT_OPTS, ...safeJSON(store.get('v2a.opts')) },
  theme: store.get('v2a.theme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'),
  exporting: null,
  results: [],
};
function safeJSON(s){ try { return JSON.parse(s) || {}; } catch { return {}; } }
let uid = 1;
const getItem = id => state.items.find(i => i.id === id);

/* ================= 共用 ================= */
let toastTimer;
function toast(msg, ms = 2600){
  const el = $('#toast'); el.textContent = msg; el.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}
function showView(v){
  $('#home').hidden = v !== 'home'; $('#editor').hidden = v !== 'editor'; $('#tabbar').hidden = v !== 'editor';
  if (v !== 'editor') TL.pause();
  else requestAnimationFrame(() => TL.render());
}
function setTab(tab){
  document.body.dataset.tab = tab;
  $$('#tabbar button').forEach(b => b.dataset.tab === tab ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current'));
  requestAnimationFrame(() => TL.render());
}
function applyTheme(){
  document.documentElement.dataset.theme = state.theme;
  $('#theme-ic').setAttribute('href', state.theme === 'dark' ? '#i-sun' : '#i-moon');
  $('meta[name=theme-color]').content = state.theme === 'dark' ? '#17162B' : '#B3B3E3';
}
function updateNet(){
  const on = navigator.onLine, ready = pwa.offlineReady;
  $('#net').classList.toggle('off', !on);
  $('#net').classList.toggle('ready', ready);
  $('#net-txt').textContent = t(on ? (ready ? 'offlineReady' : 'netOnline') : (ready ? 'offlineWorking' : 'netOffline'));
  $('#net').title = t(ready ? 'offlineReadyHint' : pwa.supported ? 'offlineNotYet' : 'offlineUnsupported')
    + (ready && storage.persisted !== null ? '\n' + t(storage.persisted ? 'persistOn' : 'persistOff') : '');
}
function renderLimit(){ $$('.size-limit').forEach(el => { el.textContent = t('sizeLimit', { max: fmtBytes(MAX_FILE_BYTES) }); }); }
function renderAll(){
  updateNet(); renderLimit(); renderEngine(); renderMaterials(); TL.render(); renderExport();
  $('#tl-foot').innerHTML = t('shortcuts');
  $('#b-play').setAttribute('aria-label', t(tl.playing ? 'pause' : 'play'));
}

/* ================= 轉檔引擎狀態 ================= */
function renderEngine(){
  if (engine.state === 'loading' || engine.state === 'ready'){
    if (engineDeferred && engine.state === 'loading') toast(t('engineGetting'));
    engineDeferred = false;
  }
  let txt;
  switch (engineDeferred ? 'deferred' : engine.state){
    case 'deferred': txt = t('engineDeferred'); break;
    case 'loading': txt = engine.downloaded < 1 ? t('engineLoading', { p: Math.round(engine.downloaded * 100) + '%' }) : t('engineStarting'); break;
    case 'ready': txt = t('engineReady', { mode: t(engine.mt ? 'engineMT' : 'engineST') }) + (pwa.offlineReady ? ' · ' + t('engineOffline') : ''); break;
    case 'error': txt = navigator.onLine ? t('engineError', { e: engine.error?.message || engine.error }) : t('engineNeedNet'); break;
    default: txt = t('engineIdle');
  }
  $$('.engine-status').forEach(el => {
    el.classList.toggle('err', engine.state === 'error');
    $('.engine-txt', el).textContent = txt;
    $('.engine-retry', el).hidden = engine.state !== 'error' || engineDeferred;
    $('.engine-get', el).hidden = !engineDeferred;
  });
  renderSummary();
}

/* ================= 省數據：用行動網路時不自動下載引擎 ================= */
const conn = navigator.connection;
/** 省數據模式，或 Android Chrome 回報正在用行動網路（iPhone Safari 沒有這個資訊，一律照常下載） */
const metered = () => !!conn && (conn.saveData === true || conn.type === 'cellular');
let engineDeferred = false;
async function engineCached(){
  if (!window.caches) return false;
  try { return (await Promise.all(CORE_FILES.map(f => caches.match(f)))).every(Boolean); } catch { return false; }
}
/**
 * 一打開就載入轉檔引擎。用行動網路或省數據、而且引擎還沒存在這台裝置上時先不下載（約 32 MB），
 * 等使用者按「立即下載」、匯入檔案（讀取媒體資訊需要引擎），或換成 Wi-Fi。離線時照常嘗試，才會顯示「需要連線一次」。
 */
async function autoLoad(){
  if (engine.state === 'ready' || engine.state === 'loading') return;
  if (navigator.onLine && metered() && !(await engineCached())){ engineDeferred = true; renderEngine(); return; }
  engineDeferred = false;
  ready().catch(() => {});
}
conn?.addEventListener?.('change', () => { if (engineDeferred && !metered()) autoLoad(); });

/* ================= 匯入 ================= */
const AUDIO_EXT = /\.(mp3|m4a|aac|wav|flac|ogg|oga|opus|weba|wma|aiff?)$/i;
const VIDEO_EXT = /\.(mp4|m4v|mov|mkv|webm|avi|3gp|ts|mts|m2ts|wmv|flv)$/i;
const acceptable = f => /^(video|audio)\//.test(f.type) || AUDIO_EXT.test(f.name) || VIDEO_EXT.test(f.name);
/** 單檔大小上限（1.6 GB）。超過的檔案在匯入時就擋下，不交給轉檔引擎 */
export const MAX_FILE_BYTES = 1.6e9;
const tooBig = f => f.size > MAX_FILE_BYTES;

/** @param meta 錄製的檔案：{ rec: true, stored: OPFS 檔名, recDur: 錄製秒數 } */
function importFiles(list, meta = {}){
  const files = [...list];
  const bad = files.filter(f => !acceptable(f));
  const big = files.filter(f => acceptable(f) && tooBig(f));
  const ok = files.filter(f => acceptable(f) && !tooBig(f));
  const names = list => list.map(f => f.name).join(getLang() === 'zh' ? '、' : ', ');
  const problems = [
    bad.length ? t('unsupported', { n: names(bad) }) : '',
    big.length ? t('tooBig', { max: fmtBytes(MAX_FILE_BYTES), n: names(big) }) : '',
  ].filter(Boolean);
  if (problems.length) toast(problems.join(getLang() === 'zh' ? '；' : '; '), 6000);
  if (!ok.length) return;
  for (const f of ok){
    const item = {
      id: uid++, file: f, name: f.name, size: f.size,
      kind: f.type.startsWith('audio') || AUDIO_EXT.test(f.name) ? 'audio' : 'video',
      url: URL.createObjectURL(f), info: null, status: 'probing', checked: true, thumb: null, guessDur: 0,
      frames: null, peaks: null,
      rec: !!meta.rec, stored: meta.stored || null, recDur: meta.recDur || 0,
    };
    state.items.push(item);
    state.waiting.push(item.id);
    quickLook(item);
    probeItem(item);
  }
  if (!problems.length) toast(meta.rec ? t('addedRec', { n: ok[0].name }) : t('added', { n: ok.length }));
  showView('editor');
  if (meta.rec) setTab('edit');
  renderAll();
}

/** 依匯入順序把已知長度的素材放上時間軸（前面的還沒讀到長度時先等） */
function flushWaiting(){
  let added = false;
  while (state.waiting.length){
    const it = getItem(state.waiting[0]);
    if (!it){ state.waiting.shift(); continue; }
    const known = it.info?.duration || it.guessDur;
    if (!known && it.status === 'probing') break;
    state.waiting.shift();
    if (known && it.status !== 'error' && TL.addItem(it, { select: !tl.segments.length })) added = true;
  }
  if (added){ TL.render(); renderExport(); }
}

/** 用瀏覽器內建的播放器先拿到長度和縮圖（不用等轉檔引擎） */
function quickLook(item){
  const el = document.createElement(item.kind === 'audio' ? 'audio' : 'video');
  el.muted = true; el.preload = 'auto'; el.playsInline = true;
  const finish = () => { clearTimeout(timer); el.removeAttribute('src'); el.load(); };
  const timer = setTimeout(finish, 10000);
  el.onloadedmetadata = () => {
    const d = isFinite(el.duration) && el.duration > 0 ? el.duration : item.recDur;
    if (d && !item.info){ item.guessDur = d; renderMaterials(); flushWaiting(); }
    if (item.kind === 'audio' || !el.videoWidth) return finish();
    el.currentTime = Math.min(1, (el.duration || 0) * 0.1);
  };
  el.onseeked = () => {
    try {
      const c = document.createElement('canvas'); c.width = 116; c.height = 80;
      const g = c.getContext('2d');
      const r = Math.max(c.width / el.videoWidth, c.height / el.videoHeight);
      const w = el.videoWidth * r, h = el.videoHeight * r;
      g.drawImage(el, (c.width - w) / 2, (c.height - h) / 2, w, h);
      item.thumb = c.toDataURL('image/jpeg', 0.7);
      renderMaterials();
    } catch {}
    finish();
  };
  el.onerror = finish;
  el.src = item.url;
}

async function probeItem(item){
  const oldDur = item.guessDur;
  try {
    item.info = await probe(item.file);
    item.info.size = item.size;
    // 沒整理過的錄製檔（WebM）檔頭沒有長度：用錄製時間
    if (!(item.info.duration > 0) && item.recDur) item.info.duration = item.recDur;
    item.kind = item.info.hasVideo ? 'video' : 'audio';
    item.status = item.info.duration > 0 && (item.info.hasVideo || item.info.hasAudio) ? 'ready' : 'error';
  } catch (e){
    item.status = 'error'; item.error = e.message;
  }
  if (!getItem(item.id)) return;
  if (item.status === 'error'){
    if (TL.itemInTimeline(item.id)){ TL.removeItem(item.id); toast(t('readFailTl', { n: item.name }), 5000); }
  } else {
    if (oldDur) TL.itemDurationChanged(item, oldDur);
    analyze(item);
  }
  flushWaiting();
  renderMaterials(); TL.render(); renderExport();
}

/* ================= 縮圖、波形（背景分析） ================= */
// 轉檔引擎一次只做一件事：分析排在佇列裡一個一個送，匯出時先中斷、匯出完再繼續
const analysis = { queue: [], running: null };
function analyze(item){
  if (item.info.hasVideo){
    browserFrames(item.url, item.info.duration)
      .then(fr => { if (getItem(item.id)){ item.frames = fr; TL.render(); } else freeFrames(fr); })
      .catch(() => enqueue(item, 'frames'));
  }
  if (item.info.hasAudio) enqueue(item, 'wave');
}
function enqueue(item, kind){ analysis.queue.push({ item, kind }); pumpAnalysis(); }
async function pumpAnalysis(){
  if (analysis.running || state.exporting) return;
  const job = analysis.queue.shift(); if (!job) return;
  const { item, kind } = job;
  if (!getItem(item.id)) return pumpAnalysis();
  const ctrl = new AbortController();
  analysis.running = { job, ctrl };
  try {
    if (kind === 'wave') item.peaks = await waveform(item.file, item.info, ctrl.signal);
    else item.frames = await engineFrames(item.file, item.info, ctrl.signal);
    if (getItem(item.id)) TL.render();
    else if (kind === 'frames') freeFrames(item.frames);
  } catch (e){
    // 被匯出中斷：放回佇列最前面，匯出完再做；其他錯誤就不畫縮圖或波形
    if (e instanceof CancelledError && getItem(item.id)) analysis.queue.unshift(job);
  }
  analysis.running = null;
  pumpAnalysis();
}
function pauseAnalysis(){ analysis.running?.ctrl.abort(); }

function removeItem(id){
  const i = state.items.findIndex(x => x.id === id); if (i < 0) return;
  const [item] = state.items.splice(i, 1);
  TL.removeItem(id); TL.forgetItem(id);
  state.waiting = state.waiting.filter(x => x !== id);
  analysis.queue = analysis.queue.filter(j => j.item.id !== id);
  if (analysis.running?.job.item.id === id) analysis.running.ctrl.abort();
  freeFrames(item.frames);
  URL.revokeObjectURL(item.url);
  discardStored(item.stored);
  toast(t('removed', { n: item.name }));
  if (!state.items.length) showView('home');
  flushWaiting();
  renderAll();
}

/* ================= 素材清單 ================= */
const itemDur = it => it.info?.duration || it.guessDur || 0;
const isBig = it => phoneLike() && it.size > 500e6;   // 桌機已經有 1.6 GB 的上限，只在手機上提醒

function renderMaterials(){
  const batch = state.target === 'batch';
  $('#mat-count').textContent = state.items.length;
  $('#check-all-lbl').hidden = !batch;
  const all = $('#check-all');
  const n = state.items.filter(i => i.checked).length;
  all.checked = n > 0 && n === state.items.length;
  all.indeterminate = n > 0 && n < state.items.length;
  const list = $('#mat-list');
  list.classList.toggle('batch', batch);
  const cur = TL.currentItemId();
  list.innerHTML = state.items.map(it => {
    const thumb = it.thumb ? `<img src="${it.thumb}" alt="">` : `<svg class="i"><use href="#i-${it.kind === 'audio' ? 'music' : 'film'}"/></svg>`;
    const tags = [
      it.status === 'probing' ? `<span>${t('reading')}</span>` : '',
      it.status === 'error' ? `<span class="tag err">${t('readFail')}</span>` : '',
      it.info && it.info.hasVideo && !it.info.hasAudio ? `<span class="tag">${t('noAudio')}</span>` : '',
      isBig(it) ? `<span class="tag" title="${esc(t('bigFileHint'))}">${t('bigFile')}</span>` : '',
      it.rec ? `<span class="tag rec">${t('recorded')}</span>` : '',
    ].join('');
    const dur = itemDur(it);
    return `<li class="mat ${it.id === cur ? 'current' : ''}" data-id="${it.id}">
      <label class="chk"><input type="checkbox" data-check="${it.id}" ${it.checked ? 'checked' : ''} aria-label="${esc(t('selectItem', { n: it.name }))}"></label>
      <span class="thumb">${thumb}</span>
      <div style="min-width:0">
        <button class="mat-name" type="button" data-pick="${it.id}" title="${esc(it.name)}" aria-current="${it.id === cur}">${esc(it.name)}</button>
        <div class="mat-meta num">${dur ? `<span>${fmtDur(dur)}</span><span>·</span>` : ''}<span>${fmtBytes(it.size)}</span>${tags}</div>
      </div>
      <button class="icon-btn add" type="button" data-add="${it.id}" ${dur && it.status !== 'error' ? '' : 'disabled'} aria-label="${esc(t('addToTimelineN', { n: it.name }))}" title="${esc(t('addToTimeline'))}"><svg class="i"><use href="#i-plus"/></svg></button>
      <button class="icon-btn" type="button" data-remove="${it.id}" aria-label="${esc(t('removeItem', { n: it.name }))}" title="${esc(t('removeItem', { n: it.name }))}"><svg class="i"><use href="#i-x"/></svg></button>
    </li>`;
  }).join('');
}
/** 播放頭所在的素材變了：只改標示，不重畫整個清單 */
function markCurrent(id){
  $$('#mat-list .mat').forEach(li => {
    const on = +li.dataset.id === id;
    li.classList.toggle('current', on);
    $('.mat-name', li)?.setAttribute('aria-current', on);
  });
}

$('#mat-list').addEventListener('click', e => {
  if (state.exporting) return;
  const rm = e.target.closest('[data-remove]');
  if (rm){ removeItem(+rm.dataset.remove); return; }
  const add = e.target.closest('[data-add]');
  if (add){
    const it = getItem(+add.dataset.add);
    if (it && TL.addItem(it, { seek: true })){
      tl.edited = true; TL.render(); renderExport(); toast(t('addedToTl', { n: it.name }));
      const sc = $('#tl-scroll'); sc.scrollLeft = sc.scrollTop = 1e9;
    }
    return;
  }
  if (e.target.closest('.chk')) return;
  const li = e.target.closest('.mat');
  if (li){
    const it = getItem(+li.dataset.id);
    if (!TL.seekToItem(it.id)) toast(t('notInTimeline', { n: it.name }));
  }
});
$('#mat-list').addEventListener('change', e => {
  const id = +e.target.dataset.check; const it = getItem(id);
  if (it){ it.checked = e.target.checked; renderMaterials(); renderExport(); $(`[data-check="${id}"]`)?.focus(); }
});
$('#check-all').addEventListener('change', e => {
  state.items.forEach(i => { i.checked = e.target.checked; }); renderMaterials(); renderExport();
});

/* ================= 匯出設定 ================= */
const chosen = () => state.items.filter(i => i.checked);
const isVideoFmt = () => fmtById(state.format).kind === 'video';
/** 時間軸片段 → 匯出計畫用的格式 */
const tlSegs = () => tl.segments.map(s => { const it = getItem(s.itemId); return { key: it.id, item: it, file: it.file, info: it.info, in: s.in, out: s.out }; });

function renderTarget(){
  $$('input[name=target]').forEach(r => { r.checked = r.value === state.target; });
  $('#target-hint').textContent = state.target === 'batch' ? t('targetBatchHint') : t('targetTimelineHint', { n: tl.segments.length });
}
function renderFormats(){
  const chip = f => `<label><input type="radio" name="fmt" value="${f.id}" ${state.format === f.id ? 'checked' : ''}><span>${f.label}${f.open ? `<i class="dot-open" title="${esc(t('openTag'))}"></i>` : ''}</span></label>`;
  $('#fmt-audio').innerHTML = FORMATS.filter(f => f.kind === 'audio').map(chip).join('');
  $('#fmt-video').innerHTML = FORMATS.filter(f => f.kind === 'video').map(chip).join('');
  const f = fmtById(state.format);
  $('#fmt-note').innerHTML = (f.open ? `<span class="tag open">${t('openTag')}</span> ` : '') + esc(t(`${f.id}Note`));
}
const opt = k => state.opts[k];
const sel = (k, vals, label = v => v) => `<select data-opt="${k}" id="o-${k}">${vals.map(v => `<option value="${v}" ${String(opt(k)) === String(v) ? 'selected' : ''}>${label(v)}</option>`).join('')}</select>`;
const range = (k, min, max, out) => `<input type="range" data-opt="${k}" id="o-${k}" min="${min}" max="${max}" step="1" value="${opt(k)}" class="grow"><output for="o-${k}" id="out-${k}">${out(opt(k))}</output>`;
const kbps = v => `${v} kbps`;
const khz = v => `${v / 1000} kHz`;
const OUT_FMT = { vbr: v => `VBR ${v}`, oggQ: v => `q${v}`, flacLevel: v => v, th: v => `${v} dB` };

/** 快速模式下，會自動改用精準模式的提示 */
function fastHint(){
  const f = state.format;
  if (state.target === 'batch'){
    const n = chosen().filter(i => i.info?.hasVideo && !canFastCopy(i.info, f)).length;
    return n ? t('fastFallback', { n, f: fmtById(f).label }) : '';
  }
  const segs = tlSegs();
  if (!segs.length || segs.some(s => !s.info) || !segs.some(s => s.info.hasVideo)) return '';
  return timelineCanFast(segs, f) ? '' : t('tlAutoPrecise');
}
function renderQuality(){
  const f = state.format; let h = '';
  const row = (k, label, ctl) => `<div class="row"><label for="o-${k}">${label}</label><span class="grow"></span>${ctl}</div>`;
  if (f === 'mp3'){
    h = `<legend>${t('quality')}<span class="seg-ctl" style="margin-left:auto" role="radiogroup" aria-label="${esc(t('quality'))}">
        <label><input type="radio" name="mp3Mode" value="cbr" data-opt="mp3Mode" ${opt('mp3Mode') === 'cbr' ? 'checked' : ''}><span>${t('cbr')}</span></label>
        <label><input type="radio" name="mp3Mode" value="vbr" data-opt="mp3Mode" ${opt('mp3Mode') === 'vbr' ? 'checked' : ''}><span>${t('vbr')}</span></label></span></legend>`;
    h += opt('mp3Mode') === 'cbr'
      ? row('cbr', t('bitrate'), sel('cbr', [128, 192, 256, 320], kbps))
      : `<div class="row"><label for="o-vbr" class="sr">VBR</label>${range('vbr', 0, 9, OUT_FMT.vbr)}</div><p class="hint">${t('vbrHint')}</p>`;
  } else if (f === 'm4a' || f === 'aac'){
    h = `<legend>${t('quality')}</legend>${row('aacBr', t('bitrate'), sel('aacBr', [96, 128, 192, 256], kbps))}`;
    if (f === 'm4a') h += `<label class="row" style="align-items:flex-start;gap:8px"><input type="checkbox" data-opt="m4aCopy" ${opt('m4aCopy') ? 'checked' : ''} style="margin-top:2px"><span class="hint" style="margin:0">${t('m4aCopy')}</span></label>`;
  } else if (f === 'opus'){
    h = `<legend>${t('quality')}</legend>${row('opusBr', t('bitrate'), sel('opusBr', [48, 64, 96, 128, 160], kbps))}`;
  } else if (f === 'ogg'){
    h = `<legend>${t('quality')}</legend><div class="row"><label for="o-oggQ">${t('oggQuality')}</label>${range('oggQ', 0, 10, OUT_FMT.oggQ)}</div>`;
  } else if (f === 'wav'){
    h = `<legend>${t('quality')}</legend>${row('rate', t('sampleRate'), sel('rate', [44100, 48000], khz))}`;
  } else if (f === 'flac'){
    h = `<legend>${t('quality')}</legend><div class="row"><label for="o-flacLevel">${t('flacLevel')}</label>${range('flacLevel', 0, 8, OUT_FMT.flacLevel)}</div>
      ${row('rate', t('sampleRate'), sel('rate', [44100, 48000], khz))}`;
  } else {
    h = `<legend>${t('mode')}</legend>
      <label class="radio-card"><input type="radio" name="vMode" value="fast" data-opt="vMode" ${opt('vMode') === 'fast' ? 'checked' : ''}>
        <b>${t('fast')}</b><small>${t('fastDesc')}</small></label>
      <label class="radio-card"><input type="radio" name="vMode" value="precise" data-opt="vMode" ${opt('vMode') === 'precise' ? 'checked' : ''}>
        <b>${t('precise')} <span class="tag">${t('slowOnPhone')}</span></b><small>${t('preciseDesc')}</small></label>`;
    if (opt('vMode') === 'fast'){
      const hint = fastHint();
      if (hint) h += `<p class="hint" style="margin-top:0">${esc(hint)}</p>`;
    } else {
      h += `<p class="warn ${phoneLike() ? 'strong' : ''}" role="note"><svg class="i"><use href="#i-alert"/></svg><span>${t('preciseWarn')}</span></p>
        <div class="row" style="margin-top:10px"><label for="o-vRes">${t('resolution')}</label><span class="grow"></span>${sel('vRes', ['orig', '1080', '720', '480'], v => v === 'orig' ? t('resOriginal') : v + 'p')}</div>`;
    }
  }
  $('#fs-quality').innerHTML = h;
}
function renderSilence(){
  const fs = $('#fs-silence');
  if (isVideoFmt()){ fs.hidden = true; return; }
  fs.hidden = false;
  fs.innerHTML = `<legend><span id="sil-lbl">${t('silence')}</span><span class="switch"><input type="checkbox" role="switch" data-opt="silence" aria-labelledby="sil-lbl" ${opt('silence') ? 'checked' : ''}><span></span></span></legend>
    <p class="hint" style="margin-top:0">${t('silenceDesc')}</p>
    <div ${opt('silence') ? '' : 'hidden'}>
      <div class="row"><label for="o-keep">${t('keep')}</label><span class="grow"></span><input type="number" id="o-keep" data-opt="keep" min="0.5" max="30" step="0.5" value="${opt('keep')}" class="num"></div>
      <div class="row"><label for="o-th" style="white-space:nowrap">${t('threshold')}</label>${range('th', -70, -25, OUT_FMT.th)}</div>
      <p class="hint">${t('thresholdHint')}</p>
    </div>`;
}

/** 這次匯出要做什麼、為什麼不能匯出 */
function exportPlan(){
  const audio = !isVideoFmt();
  let why = '';
  if (state.target === 'timeline'){
    const segs = tlSegs();
    if (!segs.length) why = 'noClips';
    else if (engine.state !== 'ready') why = 'needEngine';
    else if (segs.some(s => s.item.status !== 'ready')) why = 'needProbe';
    else if (audio && !segs.some(s => s.info.hasAudio)) why = 'noAudioOnly';
    else if (!audio && !segs.some(s => s.info.hasVideo)) why = 'needVideo';
    return { mode: 'timeline', segs, why };
  }
  const items = chosen();
  const pending = items.some(i => i.status === 'probing');
  const usable = items.filter(i => i.status === 'ready' && (audio ? i.info.hasAudio : i.info.hasVideo));
  const skipped = items.length - usable.length - items.filter(i => i.status === 'probing').length;
  if (!items.length) why = 'needSelect';
  else if (engine.state !== 'ready') why = 'needEngine';
  else if (pending) why = 'needProbe';
  else if (!usable.length) why = audio ? 'needAudio' : 'needSelect';
  return { mode: 'batch', items, usable, skipped, why };
}
function renderSummary(){
  if ($('#editor').hidden && !state.items.length) return;
  const ep = exportPlan();
  const f = fmtById(state.format);
  const notes = [];
  let rows;
  if (ep.mode === 'timeline'){
    const ok = !ep.why || ep.why === 'needEngine';
    const est = ok && ep.segs.every(s => s.info) ? estimateTimeline(ep.segs, f.id, state.opts) : 0;
    rows = `<dt>${t('sumClips')}</dt><dd>${ep.segs.length}</dd>
      <dt>${t('sumDuration')}</dt><dd>${ep.segs.length ? fmtDur(TL.total()) : '—'}</dd>
      <dt>${t('sumSize')}</dt><dd>${est ? '≈ ' + fmtBytes(est) : '—'}</dd>`;
    $('#export-lbl').textContent = t('exportBtn', { f: f.label });
  } else {
    const dur = ep.usable.reduce((s, i) => s + itemDur(i), 0);
    const est = ep.usable.reduce((s, i) => s + estimateBytes(i.info, f.id, state.opts), 0);
    if (ep.skipped > 0) notes.push(t(isVideoFmt() ? 'sumSkipVideo' : 'sumSkip', { n: ep.skipped }));
    rows = `<dt>${t('sumFiles')}</dt><dd>${ep.usable.length}</dd>
      <dt>${t('sumDuration')}</dt><dd>${ep.usable.length ? fmtDur(dur) : '—'}</dd>
      <dt>${t('sumSize')}</dt><dd>${ep.usable.length ? '≈ ' + fmtBytes(est) : '—'}</dd>`;
    $('#export-lbl').textContent = ep.usable.length > 1 ? t('exportBtnN', { n: ep.usable.length, f: f.label }) : t('exportBtn', { f: f.label });
  }
  if (!isVideoFmt() && opt('silence')) notes.push(t('maybeSmaller'));
  $('#summary').innerHTML = rows + notes.map(n => `<dd class="note">${esc(n)}</dd>`).join('');
  $('#b-export').disabled = !!ep.why;
  $('#export-why').textContent = ep.why ? t(ep.why) : '';
}
function renderExport(){ renderTarget(); renderFormats(); renderQuality(); renderSilence(); renderSummary(); }

function saveSettings(){ store.set('v2a.format', state.format); store.set('v2a.opts', JSON.stringify(state.opts)); }
$('#ex-form').addEventListener('change', e => {
  const el = e.target;
  if (el.name === 'target'){ state.target = el.value; renderMaterials(); renderExport(); $(`input[name=target][value="${el.value}"]`)?.focus(); return; }
  if (el.name === 'fmt'){ state.format = el.value; saveSettings(); renderExport(); $(`input[name=fmt][value="${el.value}"]`)?.focus(); return; }
  const k = el.dataset.opt; if (!k) return;
  const num = typeof DEFAULT_OPTS[k] === 'number';
  state.opts[k] = el.type === 'checkbox' ? el.checked
    : k === 'keep' ? clamp(+el.value || 3, 0.5, 30)
    : num ? +el.value : el.value;
  if (k === 'keep') el.value = state.opts.keep;
  saveSettings();
  if (['mp3Mode', 'vMode', 'silence'].includes(k)){
    renderQuality(); renderSilence();
    (el.id ? $('#' + el.id) : $(`[data-opt="${k}"][value="${el.value}"]`) || $(`[data-opt="${k}"]`))?.focus();
  }
  renderSummary();
});
$('#ex-form').addEventListener('input', e => {
  const el = e.target, k = el.dataset.opt; if (!k || el.type !== 'range') return;
  state.opts[k] = +el.value;
  const out = $('#out-' + k); if (out) out.textContent = OUT_FMT[k](el.value);
  saveSettings(); renderSummary();
});
$('#ex-form').addEventListener('submit', e => { e.preventDefault(); startExport(); });

/* ================= 匯出 ================= */
const dlg = $('#dlg-export');
let wakeLock = null, wentBackground = false;
const fmtLeft = s => s >= 3600 ? fmtDur(s) : s >= 60 ? t('leftMin', { m: Math.floor(s / 60), s: Math.round(s % 60) }) : t('leftSec', { s: Math.max(1, Math.round(s)) });

function clearResults(){
  for (const r of state.results) if (r.url) URL.revokeObjectURL(r.url);
  state.results = [];
}

/**
 * 匯出工作：{ label, name, dur, notes, exec(signal, onProgress) → Uint8Array } 或 { label, skip }
 * 時間軸只有一段、而且是整支素材時，走單檔的轉檔計畫（可以直接取出音訊、套用快速模式）
 */
function timelineJobs(fmt, opts){
  const segs = tlSegs();
  const first = segs[0].item;
  const whole = segs.length === 1 && segs[0].in < 0.01 && segs[0].out >= first.info.duration - 0.05;
  const base = first.name.replace(/\.[^.]+$/, '') + (whole ? '' : t('editSuffix'));
  const label = whole ? first.name : t('timelineJob', { n: segs.length });
  const name = `${base}.x`;
  if (whole){
    const p = plan(first.info, fmt, opts);
    if (p.skip) return [{ label, skip: p.skip }];
    return [{ label, name, dur: first.info.duration, notes: p.notes,
      exec: (signal, onProgress) => run({ file: first.file, args: p.args, steps: p.steps, out: p.out, temps: p.temps, duration: p.duration, signal, onProgress }) }];
  }
  const p = planTimeline(segs, fmt, opts);
  if (p.skip) return [{ label, skip: p.skip }];
  return [{ label, name, dur: p.duration, notes: p.notes,
    exec: (signal, onProgress) => run({ files: p.files, steps: p.steps, out: p.out, temps: p.temps, signal, onProgress }) }];
}
function batchJobs(items, fmt, opts){
  const jobs = items.filter(i => i.status === 'ready').map(it => {
    const p = plan(it.info, fmt, opts);
    if (p.skip) return { label: it.name, skip: p.skip };
    return { label: it.name, name: it.name, dur: it.info.duration || 1, notes: p.notes,
      exec: (signal, onProgress) => run({ file: it.file, args: p.args, steps: p.steps, out: p.out, temps: p.temps, duration: p.duration, signal, onProgress }) };
  });
  for (const it of items.filter(i => i.status === 'error')) jobs.push({ label: it.name, fail: t('readFail') });
  return jobs;
}

async function startExport(){
  const ep = exportPlan();
  if (ep.why || state.exporting) return;
  TL.pause();
  const fmt = state.format, f = fmtById(fmt), opts = { ...state.opts };
  const jobs = ep.mode === 'timeline' ? timelineJobs(fmt, opts) : batchJobs(ep.items, fmt, opts);
  clearResults();
  const ctrl = new AbortController();
  state.exporting = ctrl; wentBackground = false;
  pauseAnalysis();
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch {}

  $('#exp-h').textContent = t('exporting');
  $('#exp-progress').hidden = false; $('#exp-done').hidden = true; $('#exp-x').hidden = true;
  setProgress(0, ''); $('#exp-left').textContent = '';
  if (!dlg.open) dlg.showModal();

  const todo = jobs.filter(j => j.exec);
  const totalDur = todo.reduce((s, j) => s + j.dur, 0) || 1;
  const used = new Set();
  const t0 = performance.now();
  let doneDur = 0, lastSay = -1, k = 0;
  for (const job of jobs){
    if (job.skip){ state.results.push({ label: job.label, status: 'skip', reason: job.skip === 'noAudio' ? 'skipNoAudio' : 'skipNoVideo' }); continue; }
    if (job.fail){ state.results.push({ label: job.label, status: 'fail', error: job.fail }); continue; }
    k++;
    $('#exp-file').textContent = todo.length > 1 ? t('fileOf', { i: k, n: todo.length, name: job.label }) : job.label;
    const started = performance.now();
    try {
      const data = await job.exec(ctrl.signal, ({ ratio, speed }) => {
        const overall = (doneDur + ratio * job.dur) / totalDur;
        const pct = Math.floor(overall * 100);
        setProgress(overall, speed ? t('speedNow', { x: speed >= 10 ? Math.round(speed) : speed.toFixed(1) }) : '');
        const el = (performance.now() - t0) / 1000;
        if (overall > 0.02) $('#exp-left').textContent = t('remaining', { t: fmtLeft(el / overall * (1 - overall)) });
        if (pct >= lastSay + 10){ lastSay = pct - pct % 10; $('#exp-live').textContent = `${lastSay}%`; }
      });
      const blob = new Blob([data], { type: f.mime });
      state.results.push({
        label: job.label, status: 'ok', name: outputName(job.name, fmt, used), blob, crc: crc32(data),
        ms: performance.now() - started, notes: job.notes, kind: f.kind,
      });
    } catch (err){
      if (err instanceof CancelledError) break;
      state.results.push({ label: job.label, status: 'fail', error: failReason(err), hint: t(f.kind === 'video' ? 'failHintVideo' : 'failHintAudio') });
    }
    doneDur += job.dur;
  }
  try { await wakeLock?.release(); } catch {}
  wakeLock = null;
  const cancelled = ctrl.signal.aborted;
  state.exporting = null;
  pumpAnalysis();
  if (cancelled && !state.results.some(r => r.status === 'ok')){ dlg.close(); toast(t('exportCancelled')); return; }
  setProgress(1, '');
  showResults(cancelled);
}

/** 把引擎的錯誤翻成看得懂的原因：記憶體不足最常見（手機、大檔、精準模式） */
function failReason(err){
  const m = String(err?.message || err);
  if (m === 'stalled') return t('stalled');
  if (/memory|out of bounds|OOM|allocation|Aborted\(\)|RangeError|unreachable/i.test(m)) return t('failMemory');
  return m;
}

function setProgress(ratio, side){
  const pct = Math.round(clamp(ratio, 0, 1) * 100);
  $('#exp-bar').value = pct; $('#exp-pct').textContent = `${pct}%`;
  if (side) $('#exp-pct').textContent += ` · ${side}`;
}

function showResults(cancelled){
  const ok = state.results.filter(r => r.status === 'ok');
  const bad = state.results.length - ok.length;
  $('#exp-h').textContent = cancelled ? t('exportCancelled') : bad ? t('doneSome', { ok: ok.length, bad }) : t('done');
  $('#exp-progress').hidden = true; $('#exp-done').hidden = false; $('#exp-x').hidden = false;
  $('#b-zip').hidden = ok.length < 2;
  const canShare = !!navigator.canShare;
  $('#results').innerHTML = state.results.map((r, i) => {
    if (r.status !== 'ok'){
      const icon = r.status === 'skip' ? 'alert' : 'x';
      return `<li class="res ${r.status === 'skip' ? 'skip' : 'bad'}"><span class="big"><svg class="i"><use href="#i-${icon}"/></svg></span>
        <b>${esc(r.label)}</b><small>${esc(r.status === 'skip' ? t(r.reason) : `${t('failed')}${getLang() === 'zh' ? '：' : ': '}${r.error}`)}</small>${r.hint ? `<small class="fail-hint">${esc(r.hint)}</small>` : ''}</li>`;
    }
    r.url ||= URL.createObjectURL(r.blob);
    const notes = r.notes.map(n => t(n === 'copied' ? 'noteCopied' : 'noteAutoPrecise'));
    return `<li class="res" data-i="${i}"><span class="big"><svg class="i"><use href="#i-check"/></svg></span>
      <b>${esc(r.name)}</b>
      <small class="num">${fmtBytes(r.blob.size)} · ${t('tookTime', { t: fmtLeft(r.ms / 1000) })}${notes.length ? ' · ' + esc(notes.join('、')) : ''}</small>
      <div class="acts">
        <button class="btn sm" type="button" data-listen="${i}"><svg class="i fill"><use href="#i-play"/></svg><span>${t('listen')}</span></button>
        ${canShare ? `<button class="btn sm" type="button" data-share="${i}"><svg class="i"><use href="#i-share"/></svg><span>${t('share')}</span></button>` : ''}
        <a class="btn sm primary" href="${r.url}" download="${esc(r.name)}"><svg class="i"><use href="#i-download"/></svg><span>${t('download')}</span></a>
      </div></li>`;
  }).join('');
  ($('#results a[download]') || $('#b-done')).focus();
}

$('#results').addEventListener('click', async e => {
  const li = e.target.closest('.res'); if (!li) return;
  const lb = e.target.closest('[data-listen]');
  if (lb){
    const r = state.results[+lb.dataset.listen];
    const player = $('audio,video', li);
    if (player){ player.remove(); lb.querySelector('span').textContent = t('listen'); lb.querySelector('use').setAttribute('href', '#i-play'); return; }
    const m = document.createElement(r.kind === 'video' ? 'video' : 'audio');
    m.controls = true; m.src = r.url; m.playsInline = true;
    li.append(m); m.play().catch(() => {});
    lb.querySelector('span').textContent = t('stopListen'); lb.querySelector('use').setAttribute('href', '#i-stop');
    return;
  }
  const sb = e.target.closest('[data-share]');
  if (sb){
    const r = state.results[+sb.dataset.share];
    const file = new File([r.blob], r.name, { type: r.blob.type });
    if (!navigator.canShare?.({ files: [file] })){ toast(t('shareFail')); return; }
    try { await navigator.share({ files: [file], title: r.name }); } catch (err){ if (err.name !== 'AbortError') toast(t('shareFail')); }
  }
});
$('#b-zip').addEventListener('click', () => {
  const ok = state.results.filter(r => r.status === 'ok');
  let zip;
  try { zip = makeZip(ok.map(r => ({ name: r.name, blob: r.blob, crc: r.crc }))); }
  catch { toast(t('zipTooLarge')); return; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(zip);
  a.download = `${t('appName')} ${fmtById(state.format).label}.zip`;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
});
$('#exp-cancel').addEventListener('click', () => state.exporting?.abort());
$('#exp-x').addEventListener('click', () => dlg.close());
$('#b-done').addEventListener('click', () => dlg.close());
dlg.addEventListener('cancel', e => { if (state.exporting) e.preventDefault(); });
dlg.addEventListener('close', () => $$('#results audio,#results video').forEach(m => m.pause()));
addEventListener('beforeunload', e => { if (state.exporting){ e.preventDefault(); e.returnValue = ''; } });
document.addEventListener('visibilitychange', () => {
  if (!state.exporting) return;
  if (document.hidden) wentBackground = true;
  else if (wentBackground){ toast(t('backgroundSlow')); wentBackground = false;
    // 回到前景時重新要求螢幕不關閉（切走時瀏覽器會自動釋放）
    navigator.wakeLock?.request('screen').then(l => { wakeLock = l; }).catch(() => {});
  }
});

/* ================= 事件 ================= */
const fileIn = $('#file-in');
document.addEventListener('click', e => {
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (act === 'choose') fileIn.click();
  if (act === 'retry' || act === 'get-engine') ready().catch(() => {});
  if (act === 'rec-video' || act === 'rec-audio'){ TL.pause(); openRecorder(act === 'rec-video' ? 'video' : 'audio'); }
  if (act === 'mic-test') openMicTest();
  if (act === 'sys-cam') $('#cam-in').click();
  if (act === 'demo') loadSample(e.target.closest('[data-act]'));
  const tab = e.target.closest('#tabbar [data-tab]'); if (tab) setTab(tab.dataset.tab);
});
/** 範例影片：20 秒，聲音和靜音交替，可以試剪接和靜音壓縮（離線也能用，Service Worker 有快取） */
async function loadSample(btn){
  btn.disabled = true;
  try {
    const r = await fetch(new URL('../sample/sample.mp4', import.meta.url));
    if (!r.ok) throw new Error(r.status);
    importFiles([new File([await r.blob()], t('sampleName'), { type: 'video/mp4' })]);
  } catch { toast(t('sampleFail')); }
  finally { btn.disabled = false; }
}
fileIn.addEventListener('change', () => { importFiles(fileIn.files); fileIn.value = ''; });
$('#cam-in').addEventListener('change', e => { importFiles(e.target.files); e.target.value = ''; });

let dragDepth = 0;
const hasFiles = e => [...(e.dataTransfer?.types || [])].includes('Files');
addEventListener('dragenter', e => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth++; document.body.classList.add('dragging'); });
addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
addEventListener('dragleave', e => { if (!hasFiles(e)) return; if (--dragDepth <= 0){ dragDepth = 0; document.body.classList.remove('dragging'); } });
addEventListener('drop', e => {
  if (!hasFiles(e)) return;
  e.preventDefault(); dragDepth = 0; document.body.classList.remove('dragging');
  if (!state.exporting) importFiles(e.dataTransfer.files);
});

$('#lang-btn').addEventListener('click', () => { setLang(getLang() === 'zh' ? 'en' : 'zh'); applyI18n(); renderAll(); });
$('#theme-btn').addEventListener('click', () => { state.theme = state.theme === 'dark' ? 'light' : 'dark'; store.set('v2a.theme', state.theme); applyTheme(); });
addEventListener('online', () => { updateNet(); renderEngine(); if (engine.state === 'error') autoLoad(); });
addEventListener('offline', () => { updateNet(); renderEngine(); });
matchMedia('(max-width:767px)').addEventListener('change', () => { renderMaterials(); renderQuality(); });

/* ================= 啟動 ================= */
await initI18n();
applyTheme();
applyI18n();
TL.initTimeline({
  getItem, toast,
  onChange: () => renderExport(),
  onCurrent: markCurrent,
  canEdit: () => !state.exporting,
});
initRecorder({
  addFiles: importFiles, toast, maxBytes: MAX_FILE_BYTES,
  canRecord: () => !state.exporting,
});
engine.subscribe(renderEngine);
renderAll();
const reloading = await initPWA({
  toast, addFiles: files => importFiles(files),
  hasWork: () => state.items.length > 0 || !!state.exporting || $('#dlg-rec').open,
  isExporting: () => !!state.exporting,
  onChange: () => { updateNet(); renderEngine(); },
});
if (!reloading){
  checkLeftovers();
  // 引擎每次載入好（第一次、恢復連線後重試），都請 Service Worker 確認已存起來，之後離線也能用
  let wasReady = false;
  engine.subscribe(e => { const r = e.state === 'ready'; if (r && !wasReady) engineLoaded(); wasReady = r; });
  autoLoad();   // 一打開就開始下載轉檔引擎（用行動網路時例外）
}
checkPersisted().then(updateNet);
window.__app = { state, engine, tl };   // 方便在主控台除錯
