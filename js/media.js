// 時間軸用的縮圖和波形
import { run } from './engine.js';

const FRAME_H = 72;
const toURL = c => new Promise((ok, bad) => c.toBlob(b => b ? ok(URL.createObjectURL(b)) : bad(new Error('blob')), 'image/jpeg', 0.6));
/** 縮圖用的是 blob 網址（字串短，時間軸重畫比較快）；移除素材時要釋放 */
export const freeFrames = frames => frames?.forEach(f => URL.revokeObjectURL(f.src));   // 縮圖高度（px）；時間軸的影片軌高 56px，留一點給高解析度螢幕

/** 要抽幾張縮圖：大約每 3 秒一張，最少 4 張、最多 48 張 */
const frameCount = dur => Math.max(4, Math.min(48, Math.round(dur / 3)));

/**
 * 用瀏覽器內建的播放器抽縮圖。
 * @returns {Promise<{t:number, src:string}[]>} 失敗（例如瀏覽器不支援這個格式）時 reject
 */
export function browserFrames(url, dur, signal){
  return new Promise((resolve, reject) => {
    const v = document.createElement('video');
    v.muted = true; v.preload = 'auto'; v.playsInline = true;
    const n = frameCount(dur);
    const times = Array.from({ length: n }, (_, k) => (k + 0.5) * dur / n);
    const frames = [];
    let canvas, g, k = 0;
    const done = err => {
      clearTimeout(timer); v.onloadeddata = v.onseeked = v.onerror = null;
      v.removeAttribute('src'); v.load();
      if (err) freeFrames(frames);
      err ? reject(err) : resolve(frames);
    };
    // 每張最多等 8 秒；整體太久就放棄，改用轉檔引擎
    let timer = setTimeout(() => done(new Error('timeout')), 15000);
    const next = () => {
      if (signal?.aborted) return done(new Error('aborted'));
      if (k >= n) return done();
      clearTimeout(timer); timer = setTimeout(() => done(new Error('timeout')), 8000);
      v.currentTime = times[k];
    };
    v.onloadeddata = () => {
      if (!v.videoWidth) return done(new Error('no-video'));
      const ar = v.videoWidth / v.videoHeight;
      canvas = document.createElement('canvas');
      canvas.height = FRAME_H; canvas.width = Math.round(FRAME_H * ar);
      g = canvas.getContext('2d');
      next();
    };
    v.onseeked = async () => {
      try {
        g.drawImage(v, 0, 0, canvas.width, canvas.height);
        frames.push({ t: times[k], src: await toURL(canvas) });
      } catch (e){ freeFrames(frames); frames.length = 0; return done(e); }
      k++; next();
    };
    v.onerror = () => { freeFrames(frames); frames.length = 0; done(new Error('decode')); };
    v.src = url;
  });
}

/** 瀏覽器不能播的格式（例如 AVI）：用轉檔引擎只解關鍵影格，拼成一張長圖再切開 */
export async function engineFrames(file, info, signal){
  const dur = info.duration || 1;
  const n = frameCount(dur);
  const ar = info.width && info.height ? info.width / info.height : 16 / 9;
  const w = Math.max(2, Math.round(FRAME_H * ar / 2) * 2);
  const data = await run({
    file, out: 'strip.jpg', duration: dur, signal,
    args: p => ['-skip_frame', 'nokey', '-i', p, '-an', '-sn', '-dn',
      '-vf', `fps=${n}/${dur.toFixed(3)},scale=${w}:${FRAME_H},tile=${n}x1`, '-frames:v', '1', '-q:v', '6', 'strip.jpg'],
  });
  const img = await createImageBitmap(new Blob([data], { type: 'image/jpeg' }));
  const c = document.createElement('canvas'); c.width = w; c.height = FRAME_H;
  const g = c.getContext('2d');
  const frames = [];
  for (let k = 0; k < n; k++){
    g.clearRect(0, 0, w, FRAME_H);
    g.drawImage(img, k * w, 0, w, FRAME_H, 0, 0, w, FRAME_H);
    frames.push({ t: (k + 0.5) * dur / n, src: await toURL(c) });
  }
  img.close?.();
  return frames;
}

/** 波形：每秒幾個峰值 */
export const PEAK_RATE = 20;
const SAMPLE_RATE = 4000;

/**
 * 用轉檔引擎把音軌解成 4 kHz 單聲道 8 位元，再算出每 50 毫秒的峰值（0～255）。
 * 1 小時的音訊約 14 MB 暫存，算完就丟掉。
 */
export async function waveform(file, info, signal){
  const data = await run({
    file, out: 'wave.raw', duration: info.duration, signal,
    args: p => ['-i', p, '-map', '0:a:0', '-vn', '-sn', '-dn', '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 'u8', '-c:a', 'pcm_u8', 'wave.raw'],
  });
  const per = SAMPLE_RATE / PEAK_RATE;
  const peaks = new Uint8Array(Math.ceil(data.length / per));
  for (let i = 0; i < peaks.length; i++){
    let m = 0;
    const end = Math.min(data.length, (i + 1) * per);
    for (let j = i * per; j < end; j++){ const a = Math.abs(data[j] - 128); if (a > m) m = a; }
    peaks[i] = Math.min(255, m * 2);
  }
  // 依整體音量放大，安靜的錄音也看得出起伏
  let top = 0; for (const p of peaks) if (p > top) top = p;
  if (top > 0 && top < 200){ const k = 230 / top; for (let i = 0; i < peaks.length; i++) peaks[i] = Math.min(255, peaks[i] * k); }
  return peaks;
}
