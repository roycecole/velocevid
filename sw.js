// Service Worker：離線快取、補上多執行緒需要的 COOP/COEP 標頭、接收 Android「分享」進來的檔案。
// 網頁的檔案清單和版本號由 scripts/stamp-sw.py 產生，部署前執行一次（開發伺服器會自動產生）。
// ASSETS-START
const VERSION = '0b89d66a2600';
const ASSETS = [
  './CNAME',
  './css/app.css',
  './i18n/en.json',
  './i18n/zh-Hant.json',
  './icons/apple-touch-icon.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon.svg',
  './icons/maskable-512.png',
  './index.html',
  './js/app.js',
  './js/engine.js',
  './js/formats.js',
  './js/i18n.js',
  './js/media.js',
  './js/pwa.js',
  './js/rec-worker.js',
  './js/recorder.js',
  './js/storage.js',
  './js/timeline.js',
  './js/zip.js',
  './manifest.webmanifest',
  './sample/sample.mp4',
  './vendor/ffmpeg/classes.js',
  './vendor/ffmpeg/const.js',
  './vendor/ffmpeg/empty.mjs',
  './vendor/ffmpeg/errors.js',
  './vendor/ffmpeg/index.js',
  './vendor/ffmpeg/types.js',
  './vendor/ffmpeg/utils.js',
  './vendor/ffmpeg/worker.js',
  './vendor/util/const.js',
  './vendor/util/errors.js',
  './vendor/util/index.js',
  './vendor/util/types.js',
];
// ASSETS-END

const SHELL = `v2a-shell-${VERSION}`;
/** 轉檔引擎很大（約 32 MB），獨立一個快取，網頁改版時不用重新下載；引擎升級時改這個名字 */
const CORE = 'v2a-core-0.12.10';
const SHARE = 'v2a-share';
const isCore = url => /\/vendor\/core(-mt)?\//.test(url.pathname);

self.addEventListener('install', e => {
  // 用 cache: 'reload' 跳過瀏覽器的 HTTP 快取，確保拿到這一版的檔案
  e.waitUntil(caches.open(SHELL).then(c => c.addAll(ASSETS.map(u => new Request(u, { cache: 'reload' })))));
  // 不自動 skipWaiting：有新版時由使用者按「重新整理」，免得打斷正在轉的檔案
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys())
      if ((k.startsWith('v2a-shell-') && k !== SHELL) || (k.startsWith('v2a-core-') && k !== CORE)) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('message', e => {
  const m = e.data || {};
  if (m.type === 'skipWaiting') self.skipWaiting();
  // 頁面載入引擎後通知：確保用得到的核心存進快取，用不到的那一個刪掉
  if (m.type === 'cacheCore') e.waitUntil(cacheCore(m.files, m.drop).then(ok => e.source?.postMessage({ type: 'coreCached', ok })));
});

async function cacheCore(files, drop){
  const c = await caches.open(CORE);
  if (drop) for (const req of await c.keys()) if (req.url.startsWith(drop)) await c.delete(req);
  try {
    for (const f of files) if (!(await c.match(f))){
      const r = await fetch(f);
      if (!r.ok) return false;
      await c.put(f, r);
    }
    return true;
  } catch { return false; }
}

/** 補上跨來源隔離的標頭：GitHub Pages 不能自己設，沒有這些就不能用多執行緒 */
function isolate(r){
  if (!r || r.status === 0 || r.type === 'opaqueredirect') return r;
  const h = new Headers(r.headers);
  h.set('Cross-Origin-Opener-Policy', 'same-origin');
  h.set('Cross-Origin-Embedder-Policy', 'require-corp');
  h.set('Cross-Origin-Resource-Policy', 'same-origin');
  return new Response(r.body, { status: r.status, statusText: r.statusText, headers: h });
}

self.addEventListener('fetch', e => {
  const req = e.request, url = new URL(req.url);
  if (url.origin !== location.origin) return;
  if (req.method === 'POST' && url.pathname.endsWith('/share-target')){ e.respondWith(receiveShare(req)); return; }
  if (req.method !== 'GET') return;
  e.respondWith(respond(req, url).then(isolate));
});

async function respond(req, url){
  if (req.mode === 'navigate'){
    // 網頁本身：先用快取（離線也能開），沒有才連網
    return (await caches.match(new URL('./index.html', self.registration.scope).href, { cacheName: SHELL })) || fetch(req);
  }
  if (isCore(url)){
    const c = await caches.open(CORE);
    const hit = await c.match(req);
    if (hit) return hit;
    const r = await fetch(req);
    if (r.status === 200) await c.put(req, r.clone()).catch(() => {});
    return r;
  }
  return (await caches.match(req, { cacheName: SHELL })) || fetch(req);
}

/** Android 從相簿「分享」進來：先把檔案放進快取，再轉到首頁，由頁面讀出來加入素材 */
async function receiveShare(req){
  const scope = self.registration.scope;
  try {
    const form = await req.formData();
    const files = form.getAll('media').filter(f => f && typeof f !== 'string');
    const c = await caches.open(SHARE);
    let i = 0;
    for (const f of files){
      await c.put(`${scope}shared/${Date.now()}-${i++}`, new Response(f, { headers: {
        'Content-Type': f.type || 'application/octet-stream', 'X-Name': encodeURIComponent(f.name || `shared-${i}`),
      } }));
    }
    return Response.redirect(`${scope}?shared=${files.length}`, 303);
  } catch {
    return Response.redirect(`${scope}?shared=error`, 303);
  }
}
