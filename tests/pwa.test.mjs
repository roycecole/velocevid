// 離線與 PWA：模擬 GitHub Pages（不送 COOP/COEP），全新設定檔第一次開啟，中途關掉伺服器、切成離線。
// 另外測：省數據時不自動下載引擎、錄製時要求永久儲存、空間不足時的提醒。
import { cpSync, mkdtempSync, symlinkSync, appendFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTest, WEB, MEDIA, READY, sleep, log } from './lib/browser.mjs';

// 這個測試會改檔案（模擬新版），所以用一份複本；轉檔引擎很大，用連結
const SITE = mkdtempSync(join(tmpdir(), 'v2a-site-'));
cpSync(WEB, SITE, { recursive: true, filter: src => !/[\\/]vendor[\\/]core(-mt)?$/.test(src) });
for (const d of ['core', 'core-mt']) symlinkSync(join(WEB, 'vendor', d), join(SITE, 'vendor', d));

const CORE = 'v2a-core-0.12.10';
const STATUS = `return { iso: crossOriginIsolated, mt: __app.engine.mt, state: __app.engine.state, net: document.querySelector('#net-txt').textContent,
  engine: document.querySelector('.engine-txt').textContent, online: navigator.onLine,
  core: (await (await caches.open('${CORE}')).keys()).map(r => new URL(r.url).pathname) }`;
// 模擬省數據模式＋行動網路（Android Chrome 的 navigator.connection）
const METERED = `Object.defineProperty(navigator, 'connection', { configurable: true, get: () => ({ saveData: true, type: 'cellular', effectiveType: '4g', addEventListener(){}, removeEventListener(){} }) });`;

const recordFor = (mode, ms = 3000) => `
  document.querySelector('.mat-actions [data-act=rec-${mode}]').click();
  await new Promise(r => setTimeout(r, 1500));
  document.querySelector('#rec-main').click();
  await new Promise(r => setTimeout(r, ${ms}));
  document.querySelector('#rec-done').click();
  await new Promise(r => { const c = () => !document.querySelector('#dlg-rec').open ? r() : setTimeout(c, 200); c(); });
  const it = __app.state.items.at(-1);
  await new Promise(r => { const c = () => it.status !== 'probing' ? r() : setTimeout(c, 200); c(); });
  return { name: it.name, status: it.status, dur: it.info?.duration, v: it.info?.vcodec, err: document.querySelector('#rec-err-txt').textContent };`;

await runTest({ site: SITE, port: 8191, debugPort: 9431, pages: true }, async s => {
  const { check, ev, waitFor, goto, send } = s;
  let wasmRequests = 0;
  s.handlers.push(m => { if (m.method === 'Network.requestWillBeSent' && m.params.request.url.endsWith('ffmpeg-core.wasm')) wasmRequests++; });
  await send('Browser.grantPermissions', { origin: s.URL0.slice(0, -1), permissions: ['audioCapture', 'videoCapture'] });
  const { identifier: meteredId } = await send('Page.addScriptToEvaluateOnNewDocument', { source: METERED });
  await s.startServer();

  // 1. 第一次開啟（省數據、行動網路）：Service Worker 接手後重新整理一次變成多執行緒；引擎先不下載
  log('第一次開啟（省數據）');
  await goto(s.URL0);
  await waitFor(`crossOriginIsolated && window.__app && !document.querySelector('#home .engine-get').hidden`, 30000, 'deferred');
  await sleep(2000);
  let st = await ev(STATUS);
  check('省數據時不自動下載引擎', st.state === 'idle' && wasmRequests === 0 && /行動網路/.test(st.engine), `${st.state}、下載 ${wasmRequests} 次 | ${st.engine}`);
  await ev(`document.querySelector('#home .engine-get').click(); return 1`);
  const toast = await waitFor(`document.querySelector('#toast').textContent`, 5000, 'toast');
  await waitFor(`crossOriginIsolated && ${READY}`, 90000, 'isolated + engine ready');
  check('按「立即下載」後下載引擎', wasmRequests > 0, toast);
  const nav = await ev(`return performance.getEntriesByType('navigation')[0].type`);
  await waitFor(`(async () => (await (await caches.open('${CORE}')).keys()).length >= 3 && document.querySelector('#net-txt').textContent === '可離線使用')()`, 60000, 'core cached');
  st = await ev(STATUS);
  check('第一次開啟自動切換成多執行緒', st.iso && st.mt && nav === 'reload', JSON.stringify({ iso: st.iso, mt: st.mt, nav }));
  check('只快取多執行緒核心', st.core.length === 3 && st.core.every(p => p.includes('/core-mt/')), st.core.join(', '));
  check('顯示可離線使用', st.net === '可離線使用' && /可離線使用/.test(st.engine), `${st.net} | ${st.engine}`);

  // 引擎已經存在這台裝置上：省數據也照常自動載入（不會再下載）
  const before = wasmRequests;
  await goto(s.URL0 + '?again=1');
  await waitFor(READY, 30000, 'auto ready when cached');
  const fromNet = await ev(`return performance.getEntriesByType('resource').filter(e => e.name.endsWith('ffmpeg-core.wasm') && e.transferSize > 0).length`);
  check('省數據但引擎已存起來：照常自動載入', fromNet === 0, `wasm 請求 ${wasmRequests - before} 次，從網路下載 ${fromNet} 次`);
  await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: meteredId });

  // 2. 安裝條件（manifest）
  const man = await send('Page.getAppManifest');
  const inst = await send('Page.getInstallabilityErrors').catch(e => ({ installabilityErrors: [{ errorId: e.message }] }));
  check('manifest 沒有錯誤', !man.errors?.length, JSON.stringify(man.errors || []));
  check('可以安裝', !inst.installabilityErrors?.length, JSON.stringify(inst.installabilityErrors || []));

  // 3. 離線：關掉伺服器、切成離線，重新開啟
  log('離線測試');
  await s.stopServer();
  await s.offline(true);
  await goto(s.URL0);
  await waitFor(READY, 60000, 'engine ready offline');
  st = await ev(STATUS);
  check('離線開啟網頁、載入引擎', st.iso && st.mt && !st.online, JSON.stringify({ iso: st.iso, mt: st.mt, online: st.online }));
  check('離線狀態文字', st.net === '離線中 · 功能照常', st.net);
  await s.setFiles('#file-in', [join(MEDIA, 'iphone-hevc-20s.mov')]);
  await waitFor(`__app.state.items[0]?.status === 'ready'`, 60000, 'probe');
  let r = await s.exportAs('mp3');
  check('離線匯入並轉成 MP3', r.status === 'ok' && r.size > 100000, JSON.stringify(r));

  // 空間不足：不開始錄製；空間不多：提醒還能錄幾分鐘
  // 記下 App 有沒有要求永久儲存（無頭 Chrome 自己的判斷不固定，所以只看有沒有呼叫）
  r = await ev(`
    window.__persistCalls = 0;
    navigator.storage.persisted = async () => false;
    navigator.storage.persist = async () => { window.__persistCalls++; return true; };
    window.__est = navigator.storage.estimate.bind(navigator.storage);
    navigator.storage.estimate = async () => ({ quota: 1e8, usage: 99e6 });
    document.querySelector('.mat-actions [data-act=rec-audio]').click();
    const main = document.querySelector('#rec-main');
    await new Promise(r => { const c = () => !main.disabled ? r() : setTimeout(c, 100); c(); });
    const calls0 = window.__persistCalls;
    main.click();
    await new Promise(r => { let n = 0; const c = () => !document.querySelector('#rec-err').hidden || ++n > 30 ? r() : setTimeout(c, 100); c(); });
    return { calls0, err: document.querySelector('#rec-err').hidden ? '' : document.querySelector('#rec-err-txt').textContent, label: main.getAttribute('aria-label') };`);
  check('空間不足時不開始錄製', /空間不足/.test(r.err) && r.label === '開始錄製', JSON.stringify(r));
  const persistCalls0 = r.calls0;
  r = await ev(`
    navigator.storage.estimate = async () => ({ quota: 1e8, usage: 0 });
    document.querySelector('#rec-main').click();
    await new Promise(r => setTimeout(r, 800));
    const toast = document.querySelector('#toast').textContent, err = document.querySelector('#rec-err').hidden;
    await new Promise(r => setTimeout(r, 2500));
    document.querySelector('#rec-done').click();
    await new Promise(r => { const c = () => !document.querySelector('#dlg-rec').open ? r() : setTimeout(c, 200); c(); });
    const it = __app.state.items.at(-1);
    await new Promise(r => { const c = () => it.status !== 'probing' ? r() : setTimeout(c, 200); c(); });
    navigator.storage.estimate = window.__est;
    return { toast, errHidden: err, name: it.name, status: it.status, dur: it.info?.duration, calls: window.__persistCalls };`);
  check('空間不多時提醒還能錄幾分鐘', /約可再錄 \d+ 分鐘/.test(r.toast) && r.errHidden, r.toast);
  check('離線錄音', r.status === 'ready' && r.dur > 2, JSON.stringify(r));
  check('按下錄製時要求永久儲存（每次開啟只問一次）', persistCalls0 === 0 && r.calls === 1, `開啟錄製視窗時 ${persistCalls0} 次，錄製後 ${r.calls} 次`);
  r = await ev(recordFor('video'));
  check('離線錄影', r.status === 'ready' && r.dur > 2 && r.v, JSON.stringify(r));
  r = await ev(`
    const A = __app;
    A.state.opts.vMode = 'precise';
    document.querySelector('input[name=fmt][value="mp4"]').click();
    document.querySelector('#b-export').click();
    await new Promise(r => { const c = () => !A.state.exporting && !document.querySelector('#exp-done').hidden ? r() : setTimeout(c, 300); c(); });
    const res = A.state.results[0];
    document.querySelector('#b-done').click();
    return { segs: A.tl.segments.length, status: res.status, size: res.blob?.size, err: String(res.error || '') };`);
  check('離線多段剪接匯出 MP4', r.status === 'ok' && r.segs === 3, JSON.stringify(r));

  // 4. 引擎還沒下載就離線（用「清掉核心快取」模擬）
  await ev(`await caches.delete('${CORE}'); return 1`);
  await goto(s.URL0);
  await waitFor(`window.__app && __app.engine.state === 'error'`, 30000, 'engine error offline');
  st = await ev(STATUS);
  check('沒有引擎又離線：提示需要連線一次', /需要連線一次/.test(st.engine) && st.net === '離線中', `${st.net} | ${st.engine}`);

  // 5. 回到線上：自動重新下載引擎
  await s.startServer();
  await s.offline(false);
  await ev(`dispatchEvent(new Event('online')); return 1`);
  await waitFor(READY, 60000, 'engine ready after online');
  await waitFor(`document.querySelector('#net-txt').textContent === '可離線使用'`, 30000, 'offline ready again');
  check('恢復連線後自動重新下載引擎', true);

  // 6. 新版本：改一個檔案，檢查提示，按下重新整理
  log('新版本測試');
  appendFileSync(join(SITE, 'css/app.css'), `\n/* test ${Date.now()} */\n`);
  await ev(`const r = await navigator.serviceWorker.getRegistration(); await r.update(); return 1`);
  await waitFor(`!document.querySelector('#update-bar').hidden`, 30000, 'update bar');
  const shellBefore = await ev(`return (await caches.keys()).find(k => k.startsWith('v2a-shell-'))`);
  await ev(`window.confirm = () => true; window.__marker = 1; document.querySelector('#update-now').click(); return 1`);
  await waitFor(`!window.__marker && ${READY}`, 60000, 'reloaded after update');
  const after = await ev(`return (await caches.keys()).filter(k => k.startsWith('v2a-shell-'))`);
  const coreKept = await ev(`return (await (await caches.open('${CORE}')).keys()).length`);
  check('有新版時提示，按下後換成新版', after.length === 1 && after[0] !== shellBefore, `${shellBefore} → ${after}`);
  check('更新網頁不用重新下載引擎', coreKept === 3, String(coreKept));

  // 7. Android 分享進來（模擬分享選單送出的 POST）
  log('分享測試');
  await ev(`
    const f = document.createElement('form'); f.method = 'POST'; f.action = './share-target'; f.enctype = 'multipart/form-data';
    const i = document.createElement('input'); i.type = 'file'; i.name = 'media'; i.id = 'share-in'; i.multiple = true; f.append(i); document.body.append(f); return 1`);
  await s.setFiles('#share-in', [join(MEDIA, 'speech-3min.m4a'), join(MEDIA, 'android-20s.webm')]);
  await ev(`window.__marker = 1; document.querySelector('#share-in').form.submit(); return 1`);
  await waitFor(`!window.__marker && window.__app && __app.state.items.length === 2 && __app.state.items.every(i => i.status === 'ready')`, 60000, 'shared files imported');
  r = await ev(`return { names: __app.state.items.map(i => i.name), url: location.href, left: (await (await caches.open('v2a-share')).keys()).length }`);
  check('從分享選單加入檔案', r.names.join() === 'speech-3min.m4a,android-20s.webm' && !r.url.includes('shared') && r.left === 0, JSON.stringify(r));

  // 8. 版面：1440、768、375 沒有橫向捲軸
  for (const [w, h, mobile] of [[1440, 900, false], [768, 1024, true], [375, 812, true]]){
    await s.viewport(w, h, mobile);
    await sleep(500);
    for (const tab of mobile && w < 768 ? ['media', 'edit', 'export'] : [null]){
      if (tab) await ev(`document.querySelector('#tabbar [data-tab=${tab}]').click(); return 1`);
      await sleep(200);
      const o = await ev(`return { sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }`);
      check(`寬度 ${w}${tab ? ' ' + tab : ''} 沒有橫向捲軸`, o.sw <= o.cw, JSON.stringify(o));
    }
  }
  // 手機直放各種寬度：剪輯分頁的預覽和時間軸都要撐滿（內容少時也不能縮成內容寬度）
  for (const w of [360, 390, 430, 460]){
    await s.viewport(w, 900, true);
    await ev(`document.querySelector('#tabbar [data-tab=edit]').click(); return 1`); await sleep(300);
    r = await ev(`const e = document.querySelector('.editor').getBoundingClientRect().width, f = s => document.querySelector(s).getBoundingClientRect().width;
      return { editor: Math.round(e), pv: Math.round(f('.panel-pv')), tl: Math.round(f('.panel-tl')) }`);
    check(`寬度 ${w} 剪輯分頁滿版`, r.editor - r.pv <= 30 && r.editor - r.tl <= 30, JSON.stringify(r));
  }
  // 手機橫放：剪輯分頁剛好一個畫面（預覽＋時間軸），錄影的按鈕都在畫面內
  await s.viewport(812, 375, true);
  await ev(`document.querySelector('#tabbar [data-tab=edit]').click(); return 1`); await sleep(500);
  r = await ev(`const tb = document.querySelector('#tabbar').getBoundingClientRect(), tl = document.querySelector('#tl-scroll').getBoundingClientRect();
    return { sw: document.documentElement.scrollWidth, sh: document.documentElement.scrollHeight, vh: innerHeight, rail: Math.round(tb.width), tlBottom: Math.round(tl.bottom) }`);
  check('手機橫放：剪輯分頁一個畫面放得下、分頁列在側邊', r.sw <= 812 && r.sh <= r.vh && r.rail < 120 && r.tlBottom <= r.vh, JSON.stringify(r));
  r = await ev(`document.querySelector('.mat-actions [data-act=rec-video]').click(); await new Promise(r => setTimeout(r, 1200));
    const d = document.querySelector('#dlg-rec'), b = ['rec-main', 'rec-done', 'rec-pause'].map(id => document.getElementById(id).getBoundingClientRect().bottom);
    const out = { sh: d.scrollHeight, ch: d.clientHeight, maxBottom: Math.round(Math.max(...b)) }; document.querySelector('#rec-x').click(); return out;`);
  check('手機橫放：錄影按鈕都在畫面內', r.sh <= r.ch && r.maxBottom <= 375, JSON.stringify(r));
  check('主控台沒有錯誤', s.consoleErrors.length === 0, s.consoleErrors.slice(0, 5).join(' | '));
});
rmSync(SITE, { recursive: true, force: true });
