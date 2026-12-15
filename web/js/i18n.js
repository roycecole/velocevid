// 中英切換：文字放在 i18n/*.json，HTML 用 data-i18n、data-i18n-aria、data-i18n-title 標記。
const LANGS = { zh: 'zh-Hant', en: 'en' };
const dict = {};
let lang = 'zh';

const stored = () => { try { return localStorage.getItem('v2a.lang'); } catch { return null; } };

export async function initI18n(){
  const [zh, en] = await Promise.all(Object.values(LANGS).map(f =>
    fetch(new URL(`../i18n/${f}.json`, import.meta.url)).then(r => r.json())));
  dict.zh = zh; dict.en = en;
  lang = stored() || ((navigator.language || 'zh').toLowerCase().startsWith('zh') ? 'zh' : 'en');
}

export const getLang = () => lang;
export function setLang(l){
  lang = l;
  try { localStorage.setItem('v2a.lang', l); } catch {}
}

/** 取文字，{name} 會換成 vars.name */
export function t(key, vars){
  let s = dict[lang]?.[key] ?? dict.zh?.[key] ?? key;
  if (vars) s = s.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? '');
  return s;
}

/** 把頁面上標記過的文字換成目前的語言 */
export function applyI18n(root = document){
  document.documentElement.lang = LANGS[lang];
  document.title = t('docTitle');
  document.querySelector('meta[name=description]')?.setAttribute('content', t('metaDesc'));
  root.querySelectorAll('[data-i18n]').forEach(el => { el.textContent = t(el.dataset.i18n); });
  // 語系檔自己寫的固定 HTML（例如步驟清單），不放使用者輸入的內容
  root.querySelectorAll('[data-i18n-html]').forEach(el => { el.innerHTML = t(el.dataset.i18nHtml); });
  root.querySelectorAll('[data-i18n-aria]').forEach(el => el.setAttribute('aria-label', t(el.dataset.i18nAria)));
  root.querySelectorAll('[data-i18n-title]').forEach(el => { el.title = t(el.dataset.i18nTitle); });
}

/** 依語系格式化：時間長度、檔案大小 */
export function fmtDur(sec){
  sec = Math.max(0, Math.round(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}
export function fmtBytes(b){
  const nf = (v, d) => new Intl.NumberFormat(LANGS[lang], { maximumFractionDigits: d }).format(v);
  if (b >= 1e9) return `${nf(b / 1e9, 2)} GB`;
  if (b >= 1e6) return `${nf(b / 1e6, b >= 1e8 ? 0 : 1)} MB`;
  return `${nf(Math.max(1, Math.round(b / 1e3)), 0)} KB`;
}
