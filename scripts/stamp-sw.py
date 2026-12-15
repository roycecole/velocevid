#!/usr/bin/env python3
"""產生 web/sw.js 的檔案清單和版本號。部署前執行一次：

  python3 scripts/stamp-sw.py

版本號是所有網頁檔案內容的雜湊值：檔案有改，版本號就會變，
已安裝的使用者下次開啟時會看到「有新版本」的提示。
轉檔引擎（vendor/core、vendor/core-mt）不在清單裡，由 Service Worker 另外快取。
"""
import hashlib, pathlib, re, sys

SKIP_DIRS = {'vendor/core', 'vendor/core-mt', 'media'}
SKIP_FILES = {'sw.js', 'CNAME'}   # CNAME 是給 GitHub Pages 看的設定，網站不會提供（404），放進快取會讓整個安裝失敗

def assets(web: pathlib.Path):
    out = []
    for p in sorted(web.rglob('*')):
        rel = p.relative_to(web).as_posix()
        if p.is_dir() or p.name.startswith('.') or rel in SKIP_FILES: continue
        if any(rel == d or rel.startswith(d + '/') for d in SKIP_DIRS): continue
        if p.is_symlink(): continue
        out.append(rel)
    return out

def stamped(web: pathlib.Path) -> str:
    """回傳填好清單和版本號的 sw.js 內容（不寫檔）"""
    files = assets(web)
    h = hashlib.sha256()
    for rel in files:
        h.update(rel.encode()); h.update((web / rel).read_bytes())
    sw = (web / 'sw.js').read_text(encoding='utf-8')
    h.update(re.sub(r'// ASSETS-START.*?// ASSETS-END', '', sw, flags=re.S).encode())
    block = ("// ASSETS-START\n"
             f"const VERSION = '{h.hexdigest()[:12]}';\n"
             "const ASSETS = [\n" + ''.join(f"  './{rel}',\n" for rel in files) + "];\n"
             "// ASSETS-END")
    return re.sub(r'// ASSETS-START.*?// ASSETS-END', lambda _: block, sw, count=1, flags=re.S)

if __name__ == '__main__':
    web = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else pathlib.Path(__file__).resolve().parent.parent / 'web')
    out = stamped(web)
    (web / 'sw.js').write_text(out, encoding='utf-8')
    n = out.count("\n  './")
    ver = re.search(r"VERSION = '(\w+)'", out).group(1)
    print(f'sw.js：{n} 個檔案，版本 {ver}')
