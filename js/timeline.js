// M2 多段剪接：時間軸、片段編輯、連續播放
// 片段 = { id, itemId, in, out }，依陣列順序接起來；時間軸上的位置由前面片段的長度決定
import { t } from './i18n.js';
import { PEAK_RATE } from './media.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

export const tl = { segments: [], selected: null, playhead: 0, playing: false, loop: false, zoomIdx: 0, pps: 10, edited: false };
const ZOOMS = [1, 1.5, 2, 3, 4, 6, 8, 12, 16, 24, 32, 48, 64, 96, 128, 192, 256, 384, 512];
const MAX_PPS = 240;   // 最多放大到每秒 240px（約 0.1 秒 24px）
const PAD = 16;
const MIN_SEG = 0.2;   // 片段最短 0.2 秒
let uid = 1;
let ctx = null;        // { getItem(id), toast(msg), onChange(), onCurrent(itemId), canEdit() }

/* ================= 時間計算 ================= */
const segDur = s => s.out - s.in;
export const total = () => tl.segments.reduce((a, s) => a + segDur(s), 0);
const segStarts = () => { let x = 0; return tl.segments.map(s => { const st = x; x += segDur(s); return st; }); };
function segAt(time){
  let x = 0;
  for (let i = 0; i < tl.segments.length; i++){
    const s = tl.segments[i], d = segDur(s);
    if (time < x + d || i === tl.segments.length - 1) return { seg: s, i, start: x, src: s.in + clamp(time - x, 0, d) };
    x += d;
  }
  return null;
}
const selIndex = () => tl.segments.findIndex(s => s.id === tl.selected);
const itemDur = it => it?.info?.duration || it?.guessDur || 0;
const pad2 = n => String(n).padStart(2, '0');
/** 時間碼：m:ss.d 或 h:mm:ss.d（無條件捨去，播放頭不會比畫面快） */
export function fmtTC(sec){
  sec = Math.max(0, sec);
  const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = Math.floor(sec % 60), d = Math.floor(sec * 10 % 10);
  return (h ? `${h}:${pad2(m)}` : `${m}`) + `:${pad2(s)}.${d}`;
}
const fmtShort = sec => fmtTC(sec).replace(/\.\d$/, '');

/* ================= 方向（手機是垂直時間軸） ================= */
const VERT_MQ = matchMedia('(max-width:767px)');
const vert = () => VERT_MQ.matches;
const POS = () => vert() ? 'top' : 'left';
const SIZE = () => vert() ? 'height' : 'width';
const ptr = e => vert() ? e.clientY : e.clientX;
const getScroll = sc => vert() ? sc.scrollTop : sc.scrollLeft;
const setScroll = (sc, v) => { if (vert()) sc.scrollTop = v; else sc.scrollLeft = v; };
const viewLen = sc => vert() ? sc.clientHeight : sc.clientWidth;

/* ================= 對外：加入、移除、更新 ================= */
/** 把整支素材加到最後 */
export function addItem(item, { select = true, seek = false } = {}){
  const d = itemDur(item);
  if (!d) return null;
  const s = { id: uid++, itemId: item.id, in: 0, out: d };
  tl.segments.push(s);
  if (select) tl.selected = s.id;
  if (seek){ pause(); tl.playhead = total() - d; }
  record('add');
  return s;
}
export function removeItem(itemId){
  if (!tl.segments.some(s => s.itemId === itemId)) return;
  if (tl.playing && segAt(tl.playhead)?.seg.itemId === itemId) pause();
  tl.segments = tl.segments.filter(s => s.itemId !== itemId);
  if (!tl.segments.some(s => s.id === tl.selected)) tl.selected = null;
  tl.playhead = clamp(tl.playhead, 0, total());
  // 素材整個移除了：歷史裡也去掉它的片段，復原時不會出現找不到檔案的片段
  for (const h of [...hist.undo, ...hist.redo]) h.segs = h.segs.filter(s => s.itemId !== itemId);
  hist.undo = hist.undo.filter((h, i, a) => i === 0 || !sameSegs(h.segs, a[i - 1].segs));
  base = snap();
}
/** 轉檔引擎讀到的長度和瀏覽器猜的不同：整支的片段跟著改，其他片段夾在新長度內 */
export function itemDurationChanged(item, oldDur){
  const d = itemDur(item);
  for (const s of tl.segments){
    if (s.itemId !== item.id) continue;
    if (s.in === 0 && Math.abs(s.out - oldDur) < 0.05) s.out = d;
    s.out = Math.min(s.out, d);
    s.in = Math.min(s.in, Math.max(0, s.out - MIN_SEG));
  }
  base = snap();   // 自動修正，不算一步編輯
}
export const itemInTimeline = id => tl.segments.some(s => s.itemId === id);
/** 把播放頭移到這個素材的第一個片段 */
export function seekToItem(id){
  const i = tl.segments.findIndex(s => s.itemId === id);
  if (i < 0) return false;
  pause(); tl.selected = tl.segments[i].id; tl.playhead = segStarts()[i];
  render(); scrollToPlayhead();
  return true;
}
export function currentItemId(){ return segAt(tl.playhead)?.seg.itemId ?? null; }

/* ================= 繪製：時間軸 ================= */
/** 影片軌：依片段的來源時間鋪上最接近的縮圖 */
function stripHTML(it, s, len, v){
  if (it.kind === 'audio') return '<div class="strip audio-strip"></div>';
  const fr = it.frames;
  if (!fr?.length) return '<div class="strip real-strip"></div>';
  const ar = clamp((it.info?.width || 16) / (it.info?.height || 9), 0.5, 2.4);
  const tile = v ? 56 : Math.round(56 * ar);
  const n = Math.min(400, Math.ceil(len / tile));
  const dur = itemDur(it) || 1;
  let h = '';
  for (let k = 0; k < n; k++){
    const src = s.in + (k + 0.5) * tile / tl.pps;
    const f = fr[clamp(Math.floor(src / dur * fr.length), 0, fr.length - 1)];
    h += `<img src="${f.src}" alt="" draggable="false" style="${POS()}:${k * tile}px;${SIZE()}:${tile}px">`;
  }
  return `<div class="strip frames">${h}</div>`;
}
/** 音訊軌：一個 path 畫完所有長條 */
function waveHTML(it, s, len, v){
  const p = it.peaks;
  if (!p) return '';
  const step = Math.max(3, len / 3000);
  const bars = Math.floor(len / step);
  const bw = Math.min(2.2, step * 0.7);
  let d = '';
  for (let b = 0; b < bars; b++){
    const t0 = s.in + b * step / tl.pps, t1 = s.in + (b + 1) * step / tl.pps;
    const i0 = Math.floor(t0 * PEAK_RATE), i1 = Math.max(i0 + 1, Math.ceil(t1 * PEAK_RATE));
    let m = 0; for (let i = i0; i < i1 && i < p.length; i++) if (p[i] > m) m = p[i];
    const h = Math.max(1, m / 255 * 32), x = (b * step).toFixed(1), y = ((38 - h) / 2).toFixed(1);
    d += v ? `M${y} ${x}h${h.toFixed(1)}v${bw}h-${h.toFixed(1)}z` : `M${x} ${y}h${bw}v${h.toFixed(1)}h-${bw}z`;
  }
  return `<svg viewBox="${v ? `0 0 38 ${len}` : `0 0 ${len} 38`}" preserveAspectRatio="none" aria-hidden="true"><path d="${d}"/></svg>`;
}

export function render(){ renderTimeline(); renderPreview(); }

function renderTimeline(){
  const panel = $('.panel-tl');
  if (!panel || $('#editor').hidden) return;
  const v = vert();
  panel.classList.toggle('vert', v);
  const sc = $('#tl-scroll'); const w = viewLen(sc); if (!w) return;
  const tot = total();
  const fit = (w - PAD * 2) / Math.max(tot, 10);
  while (tl.zoomIdx > 0 && fit * ZOOMS[tl.zoomIdx - 1] >= MAX_PPS) tl.zoomIdx--;
  tl.pps = fit * ZOOMS[tl.zoomIdx];
  const pps = tl.pps;
  const innerW = Math.max(w, tot * pps + PAD * 2);
  const inner = $('#tl-inner');
  inner.style.width = v ? '' : innerW + 'px';
  inner.style.height = v ? innerW + 'px' : '';
  const steps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
  const step = steps.find(s => s * pps >= (v ? 56 : 84)) || 7200;
  let ticks = '';
  for (let s = 0; PAD + s * pps <= innerW - (v ? 8 : 20); s += step) ticks += `<span class="tick" style="${POS()}:${PAD + s * pps}px">${step < 1 ? fmtTC(s) : fmtShort(s)}</span>`;
  $('#tl-ruler').innerHTML = ticks;
  $('#tl-ruler-r').innerHTML = v ? ticks : '';   // 手機：右側也有一條，右手拇指也能拖
  const starts = segStarts();
  $('#tl-clips').innerHTML = tl.segments.map((s, i) => {
    const it = ctx.getItem(s.itemId);
    const d = segDur(s), cw = Math.max(6, d * pps), sel = s.id === tl.selected;
    const showName = v ? cw > 46 : cw > 70;
    const hasAudio = !it.info || it.info.hasAudio;
    return `<div class="clip ${sel ? 'sel' : ''}" data-id="${s.id}" tabindex="0" role="button" aria-pressed="${sel}"
        aria-label="${esc(t('clipLabel', { i: i + 1, name: it.name, d: fmtShort(d) }))}" style="${POS()}:${PAD + starts[i] * pps}px;${SIZE()}:${cw}px">
      <div class="clip-v">${stripHTML(it, s, cw, v)}
        <div class="clip-label"><span class="clip-n">${i + 1}</span>${showName ? `<span class="clip-name">${esc(it.name)}</span>` : ''}</div></div>
      <div class="clip-a ${hasAudio ? '' : 'mute'}">${hasAudio ? waveHTML(it, s, cw, v) : (cw > (v ? 28 : 60) ? `<span>${t('noAudio')}</span>` : '')}</div>
      ${sel ? handleHTML('l', i, s, it) + handleHTML('r', i, s, it) : ''}
    </div>`;
  }).join('');
  $('#tl-empty').hidden = tl.segments.length > 0;
  $('#tl-count').textContent = t('clips', { n: tl.segments.length });
  $('#tl-total').textContent = t('total', { d: fmtShort(tot) });
  positionPlayhead(); updateTools();
}
function handleHTML(side, i, s, it){
  const val = side === 'l' ? s.in : s.out;
  return `<span class="handle ${side}" data-h="${side}" tabindex="0" role="slider"
    aria-label="${esc(t(side === 'l' ? 'handleStart' : 'handleEnd', { i: i + 1 }))}" aria-valuemin="0" aria-valuemax="${itemDur(it).toFixed(1)}"
    aria-valuenow="${val.toFixed(1)}" aria-valuetext="${fmtTC(val)}"></span>`;
}
function positionPlayhead(){
  const ph = $('#playhead'); ph.style.left = ph.style.top = '';
  ph.style[POS()] = PAD + tl.playhead * tl.pps + 'px';
}
function updateTools(){
  const sel = selIndex();
  const h = segAt(tl.playhead);
  const canSplit = !!h && h.src - h.seg.in > MIN_SEG && h.seg.out - h.src > MIN_SEG;
  const fit = (viewLen($('#tl-scroll')) - PAD * 2) / Math.max(total(), 10);
  $('#b-split').disabled = $('#b-split2').disabled = !canSplit;
  $('#b-del').disabled = $('#b-dup').disabled = sel < 0;
  $('#b-ml').disabled = sel <= 0;
  $('#b-mr').disabled = sel < 0 || sel >= tl.segments.length - 1;
  $('#b-zout').disabled = tl.zoomIdx === 0;
  $('#b-undo').disabled = !hist.undo.length;
  $('#b-redo').disabled = !hist.redo.length;
  $('#b-zin').disabled = tl.zoomIdx >= ZOOMS.length - 1 || fit * ZOOMS[tl.zoomIdx + 1] > MAX_PPS * 1.5;
  $('#b-play').disabled = !tl.segments.length;
}
function scrollToPlayhead(){
  const sc = $('#tl-scroll'); const x = PAD + tl.playhead * tl.pps;
  if (x < getScroll(sc) || x > getScroll(sc) + viewLen(sc) - 40) setScroll(sc, x - 60);
}

/* ================= 繪製：預覽 ================= */
const pv = $('#pv-v');
const failed = new Set();   // 瀏覽器不能播的素材：預覽改用計時器推進播放頭
let lastCurrent;
function renderPreview(){
  const tot = total();
  tl.playhead = clamp(tl.playhead, 0, tot);
  $('#t-cur').textContent = fmtTC(tl.playhead);
  $('#t-tot').textContent = fmtTC(tot);
  const h = segAt(tl.playhead);
  const it = h && ctx.getItem(h.seg.itemId);
  const bad = !!it && failed.has(it.id);
  $('#stage').classList.toggle('playing', tl.playing);
  pv.hidden = !it || bad || it.kind !== 'video';
  $('#pv-art').hidden = !it || bad || it.kind === 'video';
  const msg = $('#pv-msg');
  msg.hidden = !!it && !bad;
  msg.textContent = !it ? t('tlEmpty') : bad ? t('noPreview') : '';
  const cap = $('#pv-cap');
  cap.hidden = !it;
  if (it){
    $('#cap-clip').textContent = t('clipOf', { i: h.i + 1, n: tl.segments.length });
    $('#cap-name').textContent = it.name;
    $('#cap-src').textContent = fmtTC(h.src);
  }
  syncMedia(it, h?.src);
  const cur = it?.id ?? null;
  if (cur !== lastCurrent){ lastCurrent = cur; ctx.onCurrent(cur); }
  positionPlayhead(); updateTools();
}
let pendingSeek = null;
function syncMedia(it, src){
  if (!it || failed.has(it.id)){ if (!pv.paused) pv.pause(); return; }
  if (pv.dataset.id !== String(it.id)){
    pv.dataset.id = it.id; pendingSeek = src;
    pv.src = it.url;
    if (tl.playing) pv.play().catch(() => {});
    return;
  }
  if (pv.readyState < 1){ pendingSeek = src; return; }
  if (tl.playing){
    if (Math.abs(pv.currentTime - src) > 0.35 && !pv.seeking) pv.currentTime = src;
    if (pv.paused) pv.play().catch(() => {});
  } else {
    if (!pv.paused) pv.pause();
    if (Math.abs(pv.currentTime - src) > 0.04) pv.currentTime = src;
  }
}
pv.addEventListener('loadedmetadata', () => {
  if (pendingSeek != null){ pv.currentTime = pendingSeek; pendingSeek = null; }
  if (tl.playing) pv.play().catch(() => {});
});
pv.addEventListener('error', () => {
  const id = +pv.dataset.id; if (!id || !pv.getAttribute('src')) return;
  failed.add(id); pv.removeAttribute('src'); pv.dataset.id = ''; renderPreview();
});
export const forgetItem = id => failed.delete(id);

/* ================= 播放 ================= */
let raf = 0, lastT = 0;
export function play(){
  if (!tl.segments.length) return;
  if (tl.playhead >= total() - 0.05) tl.playhead = 0;
  tl.playing = true; lastT = performance.now();
  $('#play-ic').setAttribute('href', '#i-pause'); $('#b-play').setAttribute('aria-label', t('pause'));
  renderPreview();
  raf = requestAnimationFrame(tick);
}
export function pause(){
  if (!tl.playing) return;
  tl.playing = false; cancelAnimationFrame(raf);
  $('#play-ic').setAttribute('href', '#i-play'); $('#b-play').setAttribute('aria-label', t('play'));
  renderPreview();
}
function tick(now){
  if (!tl.playing) return;
  const dt = Math.min(0.1, (now - lastT) / 1000); lastT = now;
  const h = segAt(tl.playhead);
  if (!h){ pause(); return; }
  const it = ctx.getItem(h.seg.itemId);
  const clock = failed.has(it.id);
  const ready = !clock && pv.dataset.id === String(it.id) && pv.readyState >= 2 && !pv.seeking;
  if (!clock && !ready){ raf = requestAnimationFrame(tick); return; }   // 等影片載入或跳轉完成
  const src = clock ? h.src + dt : pv.currentTime;
  if (src >= h.seg.out - 0.02 || (!clock && pv.ended)){
    const next = tl.segments[h.i + 1];
    if (next) tl.playhead = h.start + segDur(h.seg);
    else if (tl.loop) tl.playhead = 0;
    else { tl.playhead = total(); pause(); return; }
  } else if (src >= h.seg.in - 0.05){
    tl.playhead = h.start + Math.max(0, src - h.seg.in);
  }
  renderPreview();
  const sc = $('#tl-scroll'); const x = PAD + tl.playhead * tl.pps;
  if (x > getScroll(sc) + viewLen(sc) - 40 || x < getScroll(sc)) setScroll(sc, x - 60);
  raf = requestAnimationFrame(tick);
}
export function seek(time){ tl.playhead = clamp(time, 0, total()); renderPreview(); }

/* ================= 復原／重做 ================= */
// 每次編輯完記下「編輯前」的狀態。快照只存片段清單（很小），素材檔案本身不複製。
// 連續的同類小動作（例如用方向鍵一格一格微調把手、一次匯入多個檔案）1 秒內合併成一步。
const HIST_MAX = 100;
const hist = { undo: [], redo: [], key: null, at: 0 };
const snap = () => ({ segs: tl.segments.map(s => ({ ...s })), sel: tl.selected, ph: tl.playhead });
const sameSegs = (a, b) => a.length === b.length && a.every((s, i) => s.id === b[i].id && s.in === b[i].in && s.out === b[i].out);
let base = snap();
function record(key = null){
  const cur = snap(), now = Date.now();
  if (sameSegs(cur.segs, base.segs)){ base = cur; return; }
  const merge = key && key === hist.key && now - hist.at < 1000;
  if (!merge){ hist.undo.push(base); if (hist.undo.length > HIST_MAX) hist.undo.shift(); }
  hist.redo = []; hist.key = key; hist.at = now; base = cur;
}
/** 還原快照：素材已經移除的片段丟掉，長度夾在素材長度內 */
function restore(s){
  tl.segments = s.segs.filter(x => ctx.getItem(x.itemId)).map(x => {
    const max = itemDur(ctx.getItem(x.itemId)) || x.out;
    const out = Math.min(x.out, max);
    return { ...x, out, in: Math.min(x.in, Math.max(0, out - MIN_SEG)) };
  });
  tl.selected = tl.segments.some(x => x.id === s.sel) ? s.sel : null;
  tl.playhead = clamp(s.ph, 0, total());
}
function step(from, to, msg){
  if (!from.length || !ctx.canEdit()) return;
  pause();
  to.push(snap());
  restore(from.pop());
  base = snap(); hist.key = null;
  tl.edited = true; render(); ctx.onChange(); ctx.toast(t(msg));
  scrollToPlayhead();
}
export const undo = () => step(hist.undo, hist.redo, 'undone');
export const redo = () => step(hist.redo, hist.undo, 'redone');
export const canUndo = () => hist.undo.length > 0;
export const canRedo = () => hist.redo.length > 0;

/* ================= 編輯 ================= */
function changed(key){ tl.edited = true; record(key); render(); ctx.onChange(); }
function split(){
  const h = segAt(tl.playhead);
  if (!h || h.src - h.seg.in <= MIN_SEG || h.seg.out - h.src <= MIN_SEG){ ctx.toast(t('splitFail')); return; }
  const b = { id: uid++, itemId: h.seg.itemId, in: h.src, out: h.seg.out };
  h.seg.out = h.src;
  tl.segments.splice(h.i + 1, 0, b); tl.selected = b.id;
  changed(); ctx.toast(t('splitDone'));
}
function del(){
  const i = selIndex(); if (i < 0) return;
  pause();
  tl.segments.splice(i, 1);
  tl.selected = tl.segments[Math.min(i, tl.segments.length - 1)]?.id ?? null;
  changed(); ctx.toast(t('deleted'));
  focusClip();
}
function dup(){
  const i = selIndex(); if (i < 0) return;
  const c = { ...tl.segments[i], id: uid++ };
  tl.segments.splice(i + 1, 0, c); tl.selected = c.id;
  changed(); ctx.toast(t('duplicated')); focusClip();
}
function move(dir){
  const i = selIndex(), j = i + dir; if (i < 0 || j < 0 || j >= tl.segments.length) return;
  pause();
  const a = tl.segments; [a[i], a[j]] = [a[j], a[i]];
  tl.playhead = segStarts()[j];
  changed(); focusClip();
}
function trimTo(which){
  const i = selIndex(); if (i < 0) return;
  const s = tl.segments[i], st = segStarts()[i];
  const local = s.in + (tl.playhead - st);
  if (local < s.in - 1e-6 || local > s.out + 1e-6){ ctx.toast(t('trimOutside')); return; }
  if (which === 'in') s.in = clamp(local, 0, s.out - MIN_SEG);
  else s.out = clamp(local, s.in + MIN_SEG, itemDur(ctx.getItem(s.itemId)));
  tl.playhead = which === 'in' ? st : st + segDur(s) - 0.01;
  changed();
}
function focusClip(){ $(`.clip[data-id="${tl.selected}"]`)?.focus({ preventScroll: false }); }
function zoom(d){
  const sc = $('#tl-scroll');
  tl.zoomIdx = clamp(tl.zoomIdx + d, 0, ZOOMS.length - 1);
  renderTimeline();
  setScroll(sc, PAD + tl.playhead * tl.pps - viewLen(sc) / 2);
}

/* ================= 滑鼠、觸控 ================= */
function timeFromPtr(e){ const r = $('#tl-inner').getBoundingClientRect(); return (ptr(e) - (vert() ? r.top : r.left) - PAD) / tl.pps; }
function startClipDrag(e, el){
  const id = +el.dataset.id; const x0 = ptr(e); let dragging = false; const v = vert();
  const i0 = tl.segments.findIndex(s => s.id === id); const st0 = segStarts()[i0]; const d = segDur(tl.segments[i0]);
  if (tl.selected !== id){ tl.selected = id; renderTimeline(); el = $(`.clip[data-id="${id}"]`); }
  // 垂直時間軸：在片段上滑動是捲動，只有點一下才會移動播放頭；排序用按鈕
  if (!v) el.setPointerCapture(e.pointerId);
  const mv = ev => {
    if (v) return;
    const dx = ptr(ev) - x0;
    if (!dragging && Math.abs(dx) > 6){ dragging = true; el.classList.add('dragging'); pause(); }
    if (dragging) el.style.transform = `translateX(${dx}px)`;
  };
  const up = ev => {
    el.removeEventListener('pointermove', mv); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', up);
    if (ev.type === 'pointercancel'){ el.classList.remove('dragging'); el.style.transform = ''; return; }
    if (dragging){
      const center = st0 + (ptr(ev) - x0) / tl.pps + d / 2;
      const [seg] = tl.segments.splice(i0, 1); const starts = segStarts();
      let ni = tl.segments.findIndex((s, k) => starts[k] + segDur(s) / 2 > center); if (ni < 0) ni = tl.segments.length;
      tl.segments.splice(ni, 0, seg); tl.playhead = segStarts()[ni];
      if (ni !== i0) changed(); else render();
      focusClip();
    } else if (!v || Math.abs(ptr(ev) - x0) < 8){ seek(timeFromPtr(ev)); renderTimeline(); }
  };
  el.addEventListener('pointermove', mv); el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
}
function startHandleDrag(e, h, clip){
  e.preventDefault(); e.stopPropagation();
  pause();
  const s = tl.segments.find(x => x.id === +clip.dataset.id); const max = itemDur(ctx.getItem(s.itemId)); const side = h.dataset.h;
  const x0 = ptr(e), in0 = s.in, out0 = s.out, pps0 = tl.pps;
  // 拖曳時片段會重畫（把手元素會換掉），所以把指標鎖在不會重畫的外層容器上
  const box = $('#tl-inner');
  box.setPointerCapture(e.pointerId);
  const mv = ev => {
    if (ev.pointerId !== e.pointerId) return;
    const dd = (ptr(ev) - x0) / pps0;
    if (side === 'l') s.in = clamp(in0 + dd, 0, s.out - MIN_SEG); else s.out = clamp(out0 + dd, s.in + MIN_SEG, max);
    const st = segStarts()[tl.segments.indexOf(s)];
    tl.playhead = side === 'l' ? st : st + segDur(s) - 0.01;
    renderLight(pps0);
  };
  const up = ev => {
    if (ev.pointerId !== e.pointerId) return;
    box.removeEventListener('pointermove', mv); box.removeEventListener('pointerup', up); box.removeEventListener('pointercancel', up);
    if (ev.type === 'pointerup') mv(ev);   // 放開的位置可能比最後一次移動事件更遠
    changed();
    $(`.clip[data-id="${s.id}"] .handle.${side}`)?.focus({ preventScroll: true });
  };
  box.addEventListener('pointermove', mv); box.addEventListener('pointerup', up); box.addEventListener('pointercancel', up);
}
/** 拖曳把手時縮放比例不變，把手才會跟著手指 */
function renderLight(pps0){
  const sc = $('#tl-scroll'); const keep = getScroll(sc);
  const zi = tl.zoomIdx;
  renderTimeline();
  if (Math.abs(tl.pps - pps0) > 1e-6){
    tl.pps = pps0; tl.zoomIdx = zi;
    renderTimelineAtPps();
  }
  setScroll(sc, keep);
  renderPreview();
}
function renderTimelineAtPps(){
  // 用固定的 pps 重新放置片段（長度改變時，自動縮放會讓畫面跳動）
  const starts = segStarts(); const pps = tl.pps;
  $$('#tl-clips .clip').forEach((el, i) => {
    const s = tl.segments[i];
    el.style[POS()] = PAD + starts[i] * pps + 'px'; el.style[SIZE()] = Math.max(6, segDur(s) * pps) + 'px';
  });
  $('#tl-inner').style[SIZE()] = Math.max(viewLen($('#tl-scroll')), total() * pps + PAD * 2) + 'px';
  positionPlayhead();
}

/* ================= 初始化 ================= */
export function initTimeline(c){
  ctx = c;
  const inner = $('#tl-inner');
  inner.addEventListener('pointerdown', e => {
    if (e.button > 0) return;
    const handle = e.target.closest('.handle'); const clip = e.target.closest('.clip');
    if (handle){ startHandleDrag(e, handle, clip); return; }
    if (clip){ startClipDrag(e, clip); return; }
    // 垂直時間軸：只有拖曳左右兩側的刻度尺才移動播放頭，中間留給手指上下捲動
    if (vert() && !e.target.closest('.ruler, .playhead')) return;
    e.preventDefault(); inner.setPointerCapture(e.pointerId); seek(timeFromPtr(e));
    const mv = ev => seek(timeFromPtr(ev));
    const up = () => { inner.removeEventListener('pointermove', mv); inner.removeEventListener('pointerup', up); inner.removeEventListener('pointercancel', up); };
    inner.addEventListener('pointermove', mv); inner.addEventListener('pointerup', up); inner.addEventListener('pointercancel', up);
  });
  inner.addEventListener('keydown', e => {
    const h = e.target.closest('.handle'); const clip = e.target.closest('.clip');
    if (h && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)){
      e.preventDefault(); e.stopPropagation();
      const s = tl.segments.find(x => x.id === +clip.dataset.id); const max = itemDur(ctx.getItem(s.itemId));
      const d = (e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 1) * (e.shiftKey ? 1 : 0.1);
      const l = h.dataset.h === 'l';
      if (e.key === 'Home'){ if (l) s.in = 0; else s.out = s.in + MIN_SEG; }
      else if (e.key === 'End'){ if (l) s.in = s.out - MIN_SEG; else s.out = max; }
      else if (l) s.in = clamp(s.in + d, 0, s.out - MIN_SEG); else s.out = clamp(s.out + d, s.in + MIN_SEG, max);
      const st = segStarts()[tl.segments.indexOf(s)];
      tl.playhead = l ? st : st + segDur(s) - 0.01;
      changed('key-' + s.id + h.dataset.h); $(`.clip[data-id="${s.id}"] .handle.${h.dataset.h}`)?.focus(); return;
    }
    if (clip && !h && (e.key === 'Enter' || e.key === ' ')){
      e.preventDefault(); e.stopPropagation();
      tl.selected = +clip.dataset.id; seek(segStarts()[selIndex()]); renderTimeline(); focusClip();
    }
  });

  $('#b-play').onclick = () => tl.playing ? pause() : play();
  $('#b-back').onclick = () => seek(tl.playhead - 5);
  $('#b-fwd').onclick = () => seek(tl.playhead + 5);
  $('#b-loop').onclick = e => { tl.loop = !tl.loop; e.currentTarget.setAttribute('aria-pressed', tl.loop); };
  $('#b-split').onclick = $('#b-split2').onclick = split;
  $('#b-del').onclick = del; $('#b-dup').onclick = dup;
  $('#b-undo').onclick = undo; $('#b-redo').onclick = redo;
  $('#b-ml').onclick = () => move(-1); $('#b-mr').onclick = () => move(1);
  $('#b-zin').onclick = () => zoom(1); $('#b-zout').onclick = () => zoom(-1);

  document.addEventListener('keydown', e => {
    if ($('#editor').hidden || document.querySelector('dialog[open]') || !ctx.canEdit()) return;
    const tag = e.target.tagName;
    if (['INPUT', 'SELECT', 'TEXTAREA'].includes(tag) || e.target.isContentEditable || e.target.closest('.handle')) return;
    const mod = e.metaKey || e.ctrlKey, k = e.key.toLowerCase();
    const inForm = e.target.closest('#ex-form, .tabbar');
    if (k === 'z' && mod){ e.preventDefault(); e.shiftKey ? redo() : undo(); }
    else if (k === 'y' && mod){ e.preventDefault(); redo(); }
    else if (e.key === ' ' && tag !== 'BUTTON' && tag !== 'A'){ e.preventDefault(); tl.playing ? pause() : play(); }
    else if (k === 's' && !mod && !e.altKey){ e.preventDefault(); split(); }
    else if ((e.key === 'Delete' || e.key === 'Backspace') && !mod){ e.preventDefault(); del(); }
    else if (k === 'd' && mod){ e.preventDefault(); dup(); }
    else if (k === 'i' && !mod){ trimTo('in'); }
    else if (k === 'o' && !mod){ trimTo('out'); }
    else if (e.altKey && e.key === 'ArrowLeft'){ e.preventDefault(); move(-1); }
    else if (e.altKey && e.key === 'ArrowRight'){ e.preventDefault(); move(1); }
    else if (e.key === 'ArrowLeft' && !inForm){ e.preventDefault(); seek(tl.playhead - (e.shiftKey ? 1 : 0.1)); scrollToPlayhead(); }
    else if (e.key === 'ArrowRight' && !inForm){ e.preventDefault(); seek(tl.playhead + (e.shiftKey ? 1 : 0.1)); scrollToPlayhead(); }
  });
  new ResizeObserver(() => renderTimeline()).observe($('#tl-scroll'));
  VERT_MQ.addEventListener('change', () => render());
}
