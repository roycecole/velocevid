#!/usr/bin/env python3
"""開發用的本機伺服器。

會送出 COOP/COEP 標頭，讓多執行緒版 ffmpeg.wasm 能用 SharedArrayBuffer
（正式上線的 GitHub Pages 不能設標頭，之後由 Service Worker 補上）。

用法：
  python3 scripts/serve.py web            # http://localhost:8080/
  python3 scripts/serve.py m0 --port 8787 # M0 測試頁
  python3 scripts/serve.py web --lan      # 讓同一個 Wi-Fi 的手機也能連
  python3 scripts/serve.py web --pages    # 模擬 GitHub Pages：不送 COOP/COEP，由 Service Worker 補上

注意：手機用 http://區網IP 連線時不是「安全連線」，瀏覽器會停用多執行緒、
Service Worker、相機和麥克風，所以只能測單執行緒的轉檔速度。

/sw.js 每次都即時填入檔案清單和版本號（和 scripts/stamp-sw.py 相同），
所以改了檔案、重新整理後會看到「有新版本」的提示，按下去就換成新版。
"""
import argparse, functools, http.server, importlib.util, os, pathlib, socket

_spec = importlib.util.spec_from_file_location('stamp_sw', os.path.join(os.path.dirname(os.path.abspath(__file__)), 'stamp-sw.py'))
stamp_sw = importlib.util.module_from_spec(_spec); _spec.loader.exec_module(stamp_sw)

class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map,
                      '.wasm': 'application/wasm', '.js': 'text/javascript', '.mjs': 'text/javascript',
                      '.json': 'application/json', '.webmanifest': 'application/manifest+json'}

    isolation = True

    def end_headers(self):
        if self.isolation:
            self.send_header('Cross-Origin-Opener-Policy', 'same-origin')
            self.send_header('Cross-Origin-Embedder-Policy', 'require-corp')
            self.send_header('Cross-Origin-Resource-Policy', 'same-origin')
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()

    def do_GET(self):
        # 模擬 GitHub Pages：CNAME 是給它看的設定，不會對外提供
        if not self.isolation and self.path.split('?')[0] == '/CNAME':
            self.send_error(404); return
        sw = pathlib.Path(self.directory) / 'sw.js'
        if self.path.split('?')[0] == '/sw.js' and sw.exists() and '// ASSETS-START' in sw.read_text(encoding='utf-8'):
            body = stamp_sw.stamped(pathlib.Path(self.directory)).encode('utf-8')
            self.send_response(200)
            self.send_header('Content-Type', 'text/javascript; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        super().do_GET()

    def log_message(self, fmt, *args):
        if not self.path.startswith('/media/'):
            super().log_message(fmt, *args)

def lan_ip():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(('10.255.255.255', 1))   # 不會真的送出封包，只是讓系統選出對外的網卡
        return s.getsockname()[0]
    except OSError:
        return None
    finally:
        s.close()

ap = argparse.ArgumentParser()
ap.add_argument('root', nargs='?', default='web', help='要提供的資料夾（相對專案根目錄）')
ap.add_argument('--port', type=int, default=8080)
ap.add_argument('--lan', action='store_true', help='開放給區網內的其他裝置（例如手機）')
ap.add_argument('--pages', action='store_true', help='像 GitHub Pages 一樣不送 COOP/COEP 標頭')
a = ap.parse_args()
Handler.isolation = not a.pages

project = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
root = os.path.normpath(os.path.join(project, a.root))
host = '0.0.0.0' if a.lan else '127.0.0.1'
# 預設只排 5 個連線，瀏覽器同時載入很多模組檔時會被重設（ERR_CONNECTION_RESET），頁面就停在一半
http.server.ThreadingHTTPServer.request_queue_size = 128
with http.server.ThreadingHTTPServer((host, a.port), functools.partial(Handler, directory=root)) as srv:
    print(f'提供 {root}')
    print(f'  這台電腦：http://localhost:{a.port}/')
    if a.lan:
        ip = lan_ip()
        print(f'  手機（同一個 Wi-Fi）：http://{ip}:{a.port}/' if ip else '  找不到區網 IP')
    srv.serve_forever()
