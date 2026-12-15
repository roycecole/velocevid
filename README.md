# 影片轉音檔

把影片轉成音檔的工具，有兩個版本：

| 版本 | 位置 | 說明 |
|---|---|---|
| 命令列 | [`video2mp3`](video2mp3) | bash 腳本，需要 ffmpeg。`./video2mp3 -h` 看用法 |
| 網頁 | [`web/`](web/) | 純靜態網頁，用 ffmpeg.wasm 在瀏覽器裡轉檔，檔案不會上傳 |

規格：[SPEC.md](SPEC.md)；技術驗證結果：[m0/RESULTS.md](m0/RESULTS.md)；畫面原型：[mockup/index.html](mockup/index.html)。

## 網頁版開發

需要 Node.js（只用來複製 ffmpeg.wasm）和 Python 3（本機伺服器）。

```bash
npm install          # 下載 ffmpeg.wasm 套件
npm run vendor       # 複製到 web/vendor/（約 65 MB，網站自己託管，不走 CDN）
npm run serve        # http://localhost:8080/
```

本機伺服器會送出 COOP/COEP 標頭，所以會用多執行緒引擎。網址加上 `?st=1` 可以強制單執行緒。

### 離線與 Service Worker

- 網頁的檔案由 `web/sw.js` 快取，離線也能開；轉檔引擎第一次載入後另外存起來（只存用得到的那一種，約 32 MB）。
- GitHub Pages 不能設 COOP/COEP 標頭，改由 Service Worker 補上：第一次開啟時會自動重新整理一次，之後就是多執行緒。
  用 `npm run serve:pages` 可以在本機模擬這個情況（不送標頭）。
- 開發伺服器每次都會即時產生 `sw.js` 的檔案清單和版本號。改了檔案、重新整理後會出現「有新版本」提示，按「重新整理」就換成新版。
- **部署前一定要執行 `npm run stamp`**：先把語系檔的繁體中文預填進 `index.html`（第一個畫面不用等 JS，版面不會跳動），再把目前的檔案清單和版本號寫進 `web/sw.js`。沒執行的話，使用者不會收到新版。
- 改了 `i18n/zh-Hant.json` 之後也執行一次 `npm run stamp`，`index.html` 的預設文字才會同步。

### 自動測試

需要 Chrome 和 ffmpeg（產生測試影片、檢查輸出檔、和命令列版比對）。不需要另外安裝測試套件。

```bash
npm test             # 約 1 分鐘：單元測試、離線與 PWA、鍵盤與無障礙、9 種格式與靜音壓縮
npm run test:full    # 再加 1 小時 412 MB 影片（第一次會先產生測試影片，要幾分鐘）
node tests/run.mjs pwa   # 只跑其中一組：unit、pwa、a11y、export
```

- 每組測試各自開一個本機伺服器（8191～8193）和一個暫時設定檔的無頭 Chrome，結束後自動關掉、刪掉。
- 測試影片放在 `tests/media/`、匯出結果放在 `tests/out/`，都不進版本控制。
- Chrome 不在預設位置時，用 `CHROME_PATH=/path/to/chrome npm test` 指定。

### 用手機測試

```bash
npm run serve:lan    # 終端機會印出手機要開的網址（手機和電腦要在同一個 Wi-Fi）
```

手機用 `http://區網IP` 連線時不是安全連線，瀏覽器會停用多執行緒，所以測到的是單執行緒的速度。
M0 測試頁：`python3 scripts/serve.py m0 --port 8787 --lan`。

### 檔案結構

```
web/
  index.html        頁面結構
  css/app.css       樣式（沿用原型）
  js/app.js         介面：匯入、素材清單、匯出設定、匯出流程、手機分頁
  js/timeline.js    時間軸：片段編輯、把手、快捷鍵、連續播放（手機是垂直時間軸）
  js/media.js       時間軸的縮圖和波形
  js/recorder.js    錄製：麥克風測試、錄音、錄影、OPFS 暫存與復原
  js/rec-worker.js  錄製時在背景把資料寫進 OPFS
  js/pwa.js         PWA：註冊 Service Worker、新版提示、安裝、分享和「打開方式」傳進來的檔案、可離線狀態
  js/storage.js     要求永久儲存、查剩餘空間
  sw.js             Service Worker：離線快取、補 COOP/COEP 標頭、接收 Android 分享（清單由 npm run stamp 產生）
  manifest.webmanifest  安裝資訊：名稱、圖示、分享選單、檔案打開方式
  icons/            App 圖示（icon.svg 是原稿，PNG 用 rsvg-convert 轉出）
  sample/sample.mp4 「用範例試試看」的 20 秒範例影片（ffmpeg 產生：測試畫面＋聲音和靜音交替）
  js/engine.js      轉檔引擎：載入、掛載檔案、進度、取消、卡死偵測
  js/formats.js     9 種格式的 ffmpeg 參數；時間軸接檔（音訊、影片快速和精準）
  js/zip.js         批次下載用的 zip 打包
  js/i18n.js        中英切換
  i18n/*.json       文字
  vendor/           ffmpeg.wasm（npm run vendor 產生）
tests/
  run.mjs           執行全部測試（npm test）
  lib/browser.mjs   共用工具：開無頭 Chrome、本機伺服器、匯出並取回檔案
  unit.test.mjs     不用瀏覽器的測試：指令組裝、靜音區間、zip、語系檔
  pwa.test.mjs      離線、安裝、更新、分享、省數據、永久儲存、空間不足
  a11y.test.mjs     只用鍵盤操作、無障礙檢查
  export.test.mjs   9 種格式、靜音壓縮和命令列版比對、1 小時影片（--full）
  make-media.mjs    產生測試影片（npm run test:media）
```
