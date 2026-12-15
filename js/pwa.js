// M4 PWA：註冊 Service Worker、第一次開啟時切換成多執行緒、新版提示、安裝、
// 從其他 App 分享或「打開方式」傳進來的檔案、「可離線使用」狀態。
import { t } from './i18n.js';
import { CORE_FILES, UNUSED_CORE_DIR } from './engine.js';
import { requestPersist } from './storage.js';

const $ = (s, r = document) => r.querySelector(s);
const sw = navigator.serviceWorker;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

let ctx = null;          // { toast, addFiles(files), hasWork(), isExporting(), onChange() }
let reg = null;
let deferredPrompt = null;
let wantUpdate = false;

export const pwa = {
  /** 網頁和轉檔引擎都已存在這台裝置上，離線也能用 */
  offlineReady: false,
  /** 這個瀏覽器能不能用 Service Worker（file:// 或 http 區網 IP 都不行） */
  supported: !!sw && window.isSecureContext,
};

/**
 * 啟動。回傳 true 表示馬上要重新整理（第一次開啟、切換成多執行緒），這時先不要載入轉檔引擎。
 */
export async function initPWA(c){
  ctx = c;
  initInstall();
  if (!pwa.supported){ readLaunchQueue(); return false; }
  try { reg = await sw.register('./sw.js', { scope: './' }); }
  catch { readLaunchQueue(); return false; }

  sw.addEventListener('message', e => { if (e.data?.type === 'coreCached') checkOffline(); });
  sw.addEventListener('controllerchange', () => { if (wantUpdate) location.reload(); });
  watchUpdates();

  // GitHub Pages 不能設 COOP/COEP 標頭，要等 Service Worker 接手、補上標頭之後重新整理一次，才能用多執行緒。
  // 每個分頁只試一次（sessionStorage），瀏覽器不支援時不會一直重新整理。
  if (!self.crossOriginIsolated && !sessionStorage.getItem('v2a.coi')){
    sessionStorage.setItem('v2a.coi', '1');
    const controlled = sw.controller ? true : await Promise.race([
      new Promise(r => sw.addEventListener('controllerchange', () => r(true), { once: true })), sleep(8000).then(() => false),
    ]);
    // 使用者已經開始操作（匯入、錄製）就不重新整理，下次開啟再用多執行緒
    if (controlled && !ctx.hasWork()){ location.reload(); return true; }
  }
  await readShared();
  readLaunchQueue();
  checkOffline();
  return false;
}

/* ================= 可離線使用 ================= */
/** 轉檔引擎載入完成後呼叫：請 Service Worker 確認引擎存進快取（第一次開啟時引擎可能還沒經過它） */
export async function engineLoaded(){
  if (!pwa.supported || !reg) return;
  const r = await sw.ready;
  r.active?.postMessage({ type: 'cacheCore', files: CORE_FILES, drop: UNUSED_CORE_DIR });
}
async function checkOffline(){
  if (!window.caches || !sw?.controller){ set(false); return; }
  try {
    const page = await caches.match(new URL('./index.html', location.href).href);
    const core = await Promise.all(CORE_FILES.map(f => caches.match(f)));
    set(!!page && core.every(Boolean));
  } catch { set(false); }
  function set(v){
    if (pwa.offlineReady === v) return;
    pwa.offlineReady = v; ctx.onChange();
    // 已安裝成 App：引擎存好之後要求永久儲存，避免被瀏覽器清掉（不會跳出詢問）
    if (v && standalone()) requestPersist().then(() => ctx.onChange());
  }
}

/* ================= 新版本 ================= */
function watchUpdates(){
  const show = () => { if (reg.waiting && sw.controller) $('#update-bar').hidden = false; };
  show();
  reg.addEventListener('updatefound', () => {
    const w = reg.installing;
    w?.addEventListener('statechange', () => { if (w.state === 'installed') show(); });
  });
  // 一直開著的分頁：回到前景時檢查新版，最多一小時一次
  let last = Date.now();
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && navigator.onLine && Date.now() - last > 3600_000){ last = Date.now(); reg.update().catch(() => {}); }
  });
  $('#update-now').addEventListener('click', () => {
    if (ctx.isExporting()){ ctx.toast(t('updateAfterExport')); return; }
    if (ctx.hasWork() && !confirm(t('updateLoseWork'))) return;
    if (!reg.waiting){ location.reload(); return; }
    wantUpdate = true;
    reg.waiting.postMessage({ type: 'skipWaiting' });
  });
  $('#update-x').addEventListener('click', () => { $('#update-bar').hidden = true; });
}

/* ================= 安裝 ================= */
function initInstall(){
  const btn = $('#install-btn');
  const render = () => { btn.hidden = standalone() || !(deferredPrompt || (isIOS && pwa.supported)); };
  addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferredPrompt = e; render(); });
  addEventListener('appinstalled', () => { deferredPrompt = null; render(); ctx.toast(t('installedToast')); requestPersist().then(() => ctx.onChange()); });
  btn.addEventListener('click', async () => {
    if (deferredPrompt){
      const p = deferredPrompt; deferredPrompt = null;
      await p.prompt();
      await p.userChoice.catch(() => {});
      render();
    } else if (isIOS) $('#dlg-ios').showModal();
  });
  render();
}

/* ================= 從其他 App 傳進來的檔案 ================= */
/** Android「分享」：Service Worker 已把檔案放進快取，這裡讀出來加入素材 */
async function readShared(){
  const p = new URLSearchParams(location.search);
  if (!p.has('shared')) return;
  history.replaceState(null, '', location.pathname);
  if (p.get('shared') === 'error'){ ctx.toast(t('sharedFail')); return; }
  try {
    const c = await caches.open('v2a-share');
    const files = [];
    for (const req of await c.keys()){
      const r = await c.match(req);
      const blob = await r.blob();
      files.push(new File([blob], decodeURIComponent(r.headers.get('X-Name') || 'shared'), { type: blob.type }));
      await c.delete(req);
    }
    if (files.length) ctx.addFiles(files);
  } catch { ctx.toast(t('sharedFail')); }
}
/** 桌機「打開方式」選這個 App（File Handling API） */
function readLaunchQueue(){
  if (!('launchQueue' in window)) return;
  window.launchQueue.setConsumer(async params => {
    if (!params.files?.length) return;
    if (ctx.isExporting()){ ctx.toast(t('busyImport')); return; }
    const files = await Promise.all(params.files.map(h => h.getFile()));
    ctx.addFiles(files);
  });
}
