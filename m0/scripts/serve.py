#!/usr/bin/env python3
"""M0 本機伺服器：送出 COOP/COEP 標頭，讓多執行緒版 ffmpeg.wasm 可以用 SharedArrayBuffer。

用法：python3 scripts/serve.py [port]   （預設 8787，根目錄是 m0/）
加上 ?st=1 的網址會用單執行緒核心，方便比較。
"""
import http.server, os, sys, functools

class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map,
                      '.wasm': 'application/wasm', '.js': 'text/javascript', '.mjs': 'text/javascript'}

    def end_headers(self):
        self.send_header('Cross-Origin-Opener-Policy', 'same-origin')
        self.send_header('Cross-Origin-Embedder-Policy', 'require-corp')
        self.send_header('Cross-Origin-Resource-Policy', 'same-origin')
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()

    def log_message(self, fmt, *args):
        if not self.path.startswith('/media/'):
            super().log_message(fmt, *args)

root = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
port = int(sys.argv[1]) if len(sys.argv) > 1 else 8787
with http.server.ThreadingHTTPServer(('127.0.0.1', port), functools.partial(Handler, directory=root)) as srv:
    print(f'M0 server: http://localhost:{port}/')
    srv.serve_forever()
