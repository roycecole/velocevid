#!/usr/bin/env python3
"""把 web/index.html 裡 data-i18n 的元素先填好繁體中文（預設語言）。

為什麼：頁面原本要等 JS 讀完語系檔才有文字，文字一出現版面就跳動（Lighthouse 的 CLS 扣分），
手機上也要等比較久才看得到內容。先填好之後，第一個畫面就是完整的。
文字的來源仍然是 web/i18n/zh-Hant.json；改了語系檔後執行一次即可（npm run stamp 會自動執行）。

  python3 scripts/prefill-html.py
"""
import html, json, pathlib, re, sys

web = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else pathlib.Path(__file__).resolve().parent.parent / 'web')
zh = json.loads((web / 'i18n/zh-Hant.json').read_text(encoding='utf-8'))
page = (web / 'index.html').read_text(encoding='utf-8')
n = 0

def text(m):
    global n
    key = m.group(2)
    if key not in zh: return m.group(0)
    n += 1
    return f'{m.group(1)}{html.escape(zh[key], quote=False)}{m.group(3)}'

def raw(m):
    global n
    key = m.group(2)
    if key not in zh: return m.group(0)
    n += 1
    return f'{m.group(1)}{zh[key]}{m.group(3)}'

def attr(name):
    def fn(m):
        global n
        tag, key = m.group(0), m.group(1)
        if key not in zh: return tag
        n += 1
        val = html.escape(zh[key], quote=True)
        tag = re.sub(rf'\s{name}="[^"]*"', '', tag)
        return re.sub(r'\s*/?>$', lambda e: f' {name}="{val}"{e.group(0)}', tag)
    return fn

# <x data-i18n="key">文字</x>：只換沒有子元素的內容
page = re.sub(r'(<[a-z][^<>]*\sdata-i18n="(\w+)"[^<>]*>)[^<]*(</)', text, page)
page = re.sub(r'(<[a-z][^<>]*\sdata-i18n-html="(\w+)"[^<>]*>).*?(</(?:ol|ul|p|div|span)>)', raw, page, flags=re.S)
# aria-label、title 也先填好（沒有 JS 時螢幕閱讀器也讀得到）
for name, data in (('aria-label', 'data-i18n-aria'), ('title', 'data-i18n-title')):
    page = re.sub(rf'<[a-z][^<>]*\s{data}="(\w+)"[^<>]*>', attr(name), page)

(web / 'index.html').write_text(page, encoding='utf-8')
print(f'index.html：填入 {n} 處預設文字')
