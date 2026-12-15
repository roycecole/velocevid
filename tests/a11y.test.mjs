// 只用鍵盤操作（匯入 → 分割 → 刪除一段 → 匯出），以及自製的無障礙檢查（Lighthouse 主要項目）：
// 控制項名稱、文字對比、重複 id、標題順序、圖片替代文字、焦點框。各畫面、深淺主題、手機版面、英文都檢查。
import { runTest, READY, SAMPLE, sleep } from './lib/browser.mjs';

const KEYS = { Tab: 9, Enter: 13, Escape: 27, Delete: 46, ArrowRight: 39, ArrowLeft: 37, ' ': 32 };
let s;
async function key(k, mods = 0){
  const vk = KEYS[k] ?? k.toUpperCase().charCodeAt(0);
  const code = KEYS[k] ? (k === ' ' ? 'Space' : k) : 'Key' + k.toUpperCase();
  const text = k === 'Enter' ? '\r' : k.length === 1 ? k : undefined;
  await s.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key: k, code, windowsVirtualKeyCode: vk, modifiers: mods, ...(text ? { text } : {}) });
  await s.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, modifiers: mods });
  await sleep(60);
}
const ACTIVE = `(() => { const a = document.activeElement; if (!a || a === document.body) return 'body';
  const cs = getComputedStyle(a); const vis = (cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0) || cs.boxShadow !== 'none';
  return { id: a.id, act: a.dataset.act || '', tag: a.tagName, name: (a.getAttribute('aria-label') || a.textContent || a.value || '').trim().slice(0, 30), vis }; })()`;
async function tabTo(test, max = 120){
  const noRing = [];
  for (let i = 1; i <= max; i++){
    await key('Tab');
    const a = await s.ev(`return ${ACTIVE}`);
    if (a !== 'body' && !a.vis) noRing.push(a.id || a.act || a.name);
    if (await s.ev(`return (${test})`)) return { tabs: i, noRing };
  }
  throw new Error('Tab 找不到：' + test);
}

// 自製的無障礙檢查（Lighthouse 主要檢查項目）
const AUDIT = `
  const out = { contrast: [], dupIds: [], headings: [], imgs: [] };
  const parse = c => { const m = c.match(/rgba?\\(([^)]+)\\)/); if (!m) return null; const p = m[1].split(/[ ,\\/]+/).filter(Boolean).map(Number); return { r: p[0], g: p[1], b: p[2], a: p[3] ?? 1 }; };
  const lum = ({ r, g, b }) => { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  const mix = (c, base) => ({ r: c.r * c.a + base.r * (1 - c.a), g: c.g * c.a + base.g * (1 - c.a), b: c.b * c.a + base.b * (1 - c.a) });
  const bgOf = el => { const layers = [];
    for (let e = el; e; e = e.parentElement){ const cs = getComputedStyle(e);
      if (cs.backgroundImage !== 'none' && !/^url/.test(cs.backgroundImage)) return null;
      const c = parse(cs.backgroundColor); if (c && c.a > 0){ layers.push(c); if (c.a >= 1) break; }
      if (e.tagName === 'DIALOG' && e.open) break; }
    let base = { r: 255, g: 255, b: 255 }; for (const c of layers.reverse()) base = mix(c, base); return base; };
  const modal = document.querySelector('dialog[open]');
  for (const el of (modal || document).querySelectorAll('*')){
    if (!modal && el.closest('dialog')) continue;
    const txt = [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join('').trim();
    if (!txt || !el.getClientRects().length || el.closest('[hidden],[aria-hidden=true],.sr') || el.closest(':disabled')) continue;
    const cs = getComputedStyle(el); if (cs.visibility === 'hidden' || +cs.opacity === 0) continue;
    const bg = bgOf(el); if (!bg) continue;
    const fg = mix(parse(cs.color), bg);
    const L1 = lum(fg), L2 = lum(bg), ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
    const size = parseFloat(cs.fontSize), bold = +cs.fontWeight >= 700;
    const need = size >= 24 || (size >= 18.66 && bold) ? 3 : 4.5;
    if (ratio < need) out.contrast.push(txt.slice(0, 24) + ' ' + ratio.toFixed(2) + '/' + need + ' ' + (el.id || el.className || el.tagName));
  }
  const ids = {}; document.querySelectorAll('[id]').forEach(e => ids[e.id] = (ids[e.id] || 0) + 1);
  out.dupIds = Object.keys(ids).filter(k => ids[k] > 1);
  let prev = 0; document.querySelectorAll('h1,h2,h3,h4').forEach(h => { if (!h.getClientRects().length) return; const l = +h.tagName[1]; if (prev && l > prev + 1) out.headings.push(h.tagName + ' ' + h.textContent.trim()); prev = l; });
  document.querySelectorAll('img:not([alt])').forEach(i => out.imgs.push(i.src.slice(0, 40)));
  out.lang = document.documentElement.lang; out.title = document.title;
  return out;`;
const ROLES = new Set(['button', 'link', 'checkbox', 'radio', 'slider', 'combobox', 'textbox', 'spinbutton', 'switch', 'tab', 'listbox', 'menuitem', 'progressbar', 'meter']);
async function audit(label){
  const a = await s.ev(AUDIT);
  const { nodes } = await s.send('Accessibility.getFullAXTree');
  const noName = [];
  for (const n of nodes){
    if (n.ignored || !ROLES.has(n.role?.value)) continue;
    if (n.name?.value?.trim()) continue;
    let desc = n.role.value;
    try { const d = await s.send('DOM.describeNode', { backendNodeId: n.backendDOMNodeId }); const at = d.node.attributes || []; const g = k => at[at.indexOf(k) + 1]; desc += ' ' + d.node.nodeName + (at.includes('id') ? '#' + g('id') : '') + (at.includes('class') ? '.' + g('class') : ''); } catch {}
    noName.push(desc);
  }
  const ok = !a.contrast.length && !a.dupIds.length && !a.headings.length && !a.imgs.length && !noName.length && a.lang && a.title;
  s.check(`無障礙：${label}`, ok, JSON.stringify({ noName, contrast: a.contrast.slice(0, 8), nContrast: a.contrast.length, dupIds: a.dupIds, headings: a.headings, imgs: a.imgs }));
}

await runTest({ port: 8192, debugPort: 9432 }, async session => {
  s = session;
  await s.send('Accessibility.enable');
  await s.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await s.startServer();
  await s.goto(s.URL0);
  await s.waitFor(READY, 60000);
  await s.ev(`localStorage.setItem('v2a.theme', 'dark'); return 1`);

  // ---- 只用鍵盤：匯入 → 分割 → 刪除一段 → 匯出 ----
  await s.send('Page.setInterceptFileChooserDialog', { enabled: true });
  let chooser = null; s.handlers.push(m => { if (m.method === 'Page.fileChooserOpened') chooser = m.params; });
  let r = await tabTo(`document.activeElement?.dataset.act === 'choose' && document.activeElement.closest('#home')`);
  await key('Enter');
  await sleep(500);
  s.check('鍵盤：Enter 開啟選擇檔案', !!chooser, `Tab ${r.tabs} 次`);
  await s.send('DOM.setFileInputFiles', { files: [SAMPLE], backendNodeId: chooser.backendNodeId });
  await s.waitFor(`__app.state.items[0]?.status === 'ready' && __app.tl.segments.length === 1`, 30000, 'imported');
  await sleep(800);
  for (let i = 0; i < 8; i++) await key('ArrowRight', 8);   // Shift + → 每次 1 秒
  const ph = await s.ev(`return __app.tl.playhead`);
  await key('s');
  const afterSplit = await s.ev(`return __app.tl.segments.map(s => [s.in, s.out])`);
  await key('Delete');
  const afterDel = await s.ev(`return __app.tl.segments.map(s => [s.in, s.out])`);
  s.check('鍵盤：Shift+→ 移動播放頭、S 分割、Delete 刪除', afterSplit.length === 2 && afterDel.length === 1 && Math.abs(ph - 8) < 0.05,
    JSON.stringify({ ph, afterSplit, afterDel }));
  // 復原／重做：⌘/Ctrl+Z 把刪掉的片段加回來，⌘/Ctrl+Shift+Z 再刪掉
  const SEGS = `return __app.tl.segments.map(s => [s.in, s.out])`;
  await key('z', 2); const afterUndo = await s.ev(SEGS);
  await key('z', 2); const afterUndo2 = await s.ev(SEGS);
  await key('z', 2 | 8); await key('z', 2 | 8); const afterRedo = await s.ev(SEGS);
  s.check('鍵盤：Ctrl+Z 復原、Ctrl+Shift+Z 重做', afterUndo.length === 2 && afterUndo2.length === 1 && afterUndo2[0][1] === 20 && JSON.stringify(afterRedo) === JSON.stringify(afterDel),
    JSON.stringify({ afterUndo, afterUndo2, afterRedo }));
  r = await tabTo(`document.activeElement?.id === 'b-export'`);
  const tabsToExport = r.tabs;
  await key('Enter');
  await s.waitFor(`!__app.state.exporting && !document.querySelector('#exp-done').hidden`, 60000, 'export done');
  const res = await s.ev(`return { status: __app.state.results[0].status, inDialog: !!document.activeElement.closest('#dlg-export, dialog[open]'), focus: ${ACTIVE} }`);
  s.check('鍵盤：Tab 到匯出按鈕、Enter 匯出', res.status === 'ok', `Tab ${tabsToExport} 次；完成後焦點 ${JSON.stringify(res.focus)}`);
  await audit('匯出完成對話框（深色）');
  await key('Escape');
  await sleep(300);
  s.check('鍵盤：Esc 關閉對話框', await s.ev(`return !document.querySelector('dialog[open]')`));
  // 所有 Tab 停留點都要看得到焦點框
  await s.ev(`document.activeElement.blur(); window.scrollTo(0, 0); return 1`);
  r = await tabTo(`document.activeElement?.id === 'b-zin'`, 200);
  s.check('鍵盤：每個 Tab 停留點都有焦點框', !r.noRing.length, JSON.stringify(r.noRing));

  // ---- 無障礙檢查：各畫面、兩種主題 ----
  await audit('編輯器（深色）');
  await s.ev(`document.querySelector('#theme-btn').click(); return 1`); await sleep(300);
  await audit('編輯器（淺色）');
  await s.ev(`document.querySelector('.mat-actions [data-act=mic-test]').click(); return 1`); await sleep(1500);
  await audit('麥克風測試（淺色）');
  await s.ev(`document.querySelector('#dlg-mic').close(); document.querySelector('.mat-actions [data-act=rec-audio]').click(); return 1`); await sleep(1500);
  await audit('錄音（淺色）');
  await s.ev(`document.querySelector('#dlg-rec').close(); return 1`); await sleep(300);
  for (const tab of ['media', 'edit', 'export']){
    await s.send('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: true });
    await s.ev(`document.querySelector('#tabbar [data-tab=${tab}]').click(); return 1`); await sleep(300);
    await audit(`手機 ${tab}（淺色）`);
  }
  await s.ev(`document.querySelector('#theme-btn').click(); return 1`); await sleep(300);
  await audit('手機 export（深色）');
  await s.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await s.goto(s.URL0 + '?x=1');
  await s.waitFor(READY, 60000);
  await audit('首頁（深色）');
  await s.ev(`document.querySelector('#theme-btn').click(); return 1`); await sleep(300);
  await audit('首頁（淺色）');
  await s.ev(`document.querySelector('#lang-btn').click(); return 1`); await sleep(300);
  await audit('首頁（英文、淺色）');
  await s.ev(`document.querySelector('#theme-btn').click(); document.querySelector('#lang-btn').click(); return 1`);
  s.check('主控台沒有錯誤', s.consoleErrors.length === 0, s.consoleErrors.slice(0, 5).join(' | '));
});
