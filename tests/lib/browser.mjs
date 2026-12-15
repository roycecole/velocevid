// 瀏覽器測試的共用工具：用暫時的設定檔開無頭 Chrome，透過 DevTools Protocol（CDP）操作，不需要安裝任何套件。
// 每個測試檔自己開一個本機伺服器（scripts/serve.py）和一個 Chrome，結束時全部關掉、刪掉暫存資料。
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const WEB = join(ROOT, 'web');
export const MEDIA = join(ROOT, 'tests', 'media');
export const OUT = join(ROOT, 'tests', 'out');
export const SAMPLE = join(WEB, 'sample', 'sample.mp4');
export const FULL = process.argv.includes('--full') || process.env.TEST_FULL === '1';
export const sleep = ms => new Promise(r => setTimeout(r, ms));
export const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
export const READY = `window.__app?.engine.state === 'ready'`;

const CHROME = process.env.CHROME_PATH || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].find(p => existsSync(p));

/**
 * 開一個測試環境。
 * @param {object} o
 * @param {string} o.site      要提供的資料夾（預設 web/）
 * @param {number} o.port      本機伺服器的連接埠
 * @param {number} o.debugPort Chrome 的除錯連接埠
 * @param {boolean} o.pages    模擬 GitHub Pages（不送 COOP/COEP 標頭）
 */
export async function session({ site = WEB, port, debugPort, pages = false }){
  if (!CHROME) throw new Error('找不到 Chrome，請設定 CHROME_PATH');
  const URL0 = `http://localhost:${port}/`;
  const prof = mkdtempSync(join(tmpdir(), 'v2a-chrome-'));
  const results = [], consoleErrors = [], handlers = [];
  let server = null, ws = null, seq = 0;
  const pending = new Map();

  const s = {
    URL0, results, consoleErrors, handlers,
    startServer(){
      server = spawn('python3', [join(ROOT, 'scripts/serve.py'), site, '--port', String(port), ...(pages ? ['--pages'] : [])], { stdio: 'ignore' });
      return sleep(800);
    },
    stopServer(){ server?.kill(); server = null; return sleep(500); },
    send(method, params = {}){
      const id = ++seq;
      ws.send(JSON.stringify({ id, method, params }));
      return new Promise((res, rej) => pending.set(id, { res, rej, method }));
    },
    async ev(expr){
      const r = await s.send('Runtime.evaluate', { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error('eval: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
      return r.result.value;
    },
    async waitFor(expr, ms = 60000, label = expr){
      const t0 = Date.now();
      while (Date.now() - t0 < ms){
        try { const v = await s.ev(`return (${expr})`); if (v) return v; } catch {}
        await sleep(300);
      }
      throw new Error('等待逾時：' + label);
    },
    async goto(url){ await s.send('Page.navigate', { url }); await sleep(1500); },
    async setFiles(selector, files){
      const { root } = await s.send('DOM.getDocument', { depth: 1 });
      const { nodeId } = await s.send('DOM.querySelector', { nodeId: root.nodeId, selector });
      await s.send('DOM.setFileInputFiles', { nodeId, files });
    },
    offline(on){ return s.send('Network.emulateNetworkConditions', { offline: on, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }); },
    viewport(width, height, mobile = false){ return s.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile }); },
    check(name, ok, info = ''){ results.push([ok ? 'PASS' : 'FAIL', name, info]); log(ok ? 'PASS' : 'FAIL', name, info); },
    /** 匯出目前的時間軸或檔案。save 時把結果存到 tests/out/（分段傳回，避免一次傳太大斷線） */
    async exportAs(fmt, opts = {}, save = null){
      const r = await s.ev(`
        const A = __app;
        Object.assign(A.state.opts, ${JSON.stringify(opts)});
        document.querySelector('input[name=fmt][value="${fmt}"]').click();
        const t0 = performance.now();
        document.querySelector('#b-export').click();
        await new Promise(r => { const c = () => !A.state.exporting && !document.querySelector('#exp-done').hidden ? r() : setTimeout(c, 300); c(); });
        const res = A.state.results[0];
        const out = { status: res.status, name: res.name, size: res.blob?.size, sec: +((performance.now() - t0) / 1000).toFixed(1), err: String(res.error || ''), notes: res.notes };
        if (res.blob){
          const m = document.createElement(res.kind === 'video' ? 'video' : 'audio'); m.src = URL.createObjectURL(res.blob);
          out.playDur = await new Promise(r => { m.onloadedmetadata = () => r(m.duration); m.onerror = () => r('err ' + m.error?.code); setTimeout(() => r('timeout'), 10000); });
          window.__out = res.blob;
        }
        document.querySelector('#b-done').click();
        return out;`);
      if (save && r.status === 'ok'){
        const parts = [], CH = 512 * 1024;
        for (let off = 0; off < r.size; off += CH){
          const b64 = await s.ev(`const b = window.__out.slice(${off}, ${off + CH}); return await new Promise(r => { const fr = new FileReader(); fr.onload = () => r(fr.result.split(',')[1] || ''); fr.readAsDataURL(b); });`);
          parts.push(Buffer.from(b64, 'base64'));
        }
        r.file = join(OUT, `${save}.${r.name.split('.').pop()}`);
        writeFileSync(r.file, Buffer.concat(parts));
      }
      return r;
    },
    /** 結束：關掉 Chrome 和伺服器、刪掉暫存設定檔，印出結果；有失敗時結束碼是 1 */
    async finish(){
      try { ws?.close(); } catch {}
      chrome.kill(); await s.stopServer(); await sleep(500);
      rmSync(prof, { recursive: true, force: true });
      const fail = results.filter(r => r[0] === 'FAIL').length;
      console.log(`\n${results.length - fail} 通過，${fail} 失敗`);
      process.exit(fail ? 1 : 0);
    },
  };

  const chrome = spawn(CHROME, [
    '--headless=new', `--user-data-dir=${prof}`, `--remote-debugging-port=${debugPort}`, '--no-first-run', '--no-default-browser-check',
    '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  chrome.stderr.on('data', d => { const t = String(d); if (/FATAL|Check failed/.test(t)) log('chrome:', t.slice(0, 300)); });

  for (let i = 0; i < 75 && !ws; i++){
    try {
      const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
      const page = list.find(t => t.type === 'page');
      if (page) ws = new WebSocket(page.webSocketDebuggerUrl);
    } catch {}
    if (!ws) await sleep(200);
  }
  if (!ws) throw new Error('連不上 Chrome');
  await new Promise(r => ws.addEventListener('open', r, { once: true }));
  ws.addEventListener('close', () => { for (const p of pending.values()) p.rej(new Error('CDP 連線中斷：' + p.method)); pending.clear(); });
  ws.addEventListener('message', ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)){ const p = pending.get(m.id); pending.delete(m.id); m.error ? p.rej(new Error(p.method + ': ' + m.error.message)) : p.res(m.result); }
    else if (m.method) handlers.forEach(h => h(m));
  });
  await s.send('Page.enable'); await s.send('Runtime.enable'); await s.send('DOM.enable'); await s.send('Network.enable');
  handlers.push(m => {
    if (m.method === 'Runtime.exceptionThrown') consoleErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') consoleErrors.push(m.params.args.map(a => a.value ?? a.description).join(' '));
  });
  return s;
}

/** 執行一個測試：例外也記成失敗，最後一定會收拾乾淨 */
export async function runTest(opts, body){
  let s;
  try {
    s = await session(opts);
    await body(s);
  } catch (err){
    if (!s){ console.error(err); process.exit(1); }
    s.check('測試流程', false, err.stack);
  } finally {
    await s?.finish();
  }
}
