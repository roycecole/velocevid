// 9 種輸出格式：設定預設值、轉成 ffmpeg 參數、估計大小。
// 指令依 M0 實測結果決定（見 m0/RESULTS.md）。

export const FORMATS = [
  { id: 'mp3',  kind: 'audio', ext: 'mp3',  mime: 'audio/mpeg', label: 'MP3' },
  { id: 'm4a',  kind: 'audio', ext: 'm4a',  mime: 'audio/mp4',  label: 'M4A' },
  { id: 'aac',  kind: 'audio', ext: 'aac',  mime: 'audio/aac',  label: 'AAC' },
  { id: 'opus', kind: 'audio', ext: 'opus', mime: 'audio/ogg',  label: 'Opus', open: true },
  { id: 'ogg',  kind: 'audio', ext: 'ogg',  mime: 'audio/ogg',  label: 'OGG',  open: true },
  { id: 'wav',  kind: 'audio', ext: 'wav',  mime: 'audio/wav',  label: 'WAV' },
  { id: 'flac', kind: 'audio', ext: 'flac', mime: 'audio/flac', label: 'FLAC', open: true },
  { id: 'mp4',  kind: 'video', ext: 'mp4',  mime: 'video/mp4',  label: 'MP4' },
  { id: 'webm', kind: 'video', ext: 'webm', mime: 'video/webm', label: 'WebM', open: true },
];
export const fmtById = id => FORMATS.find(f => f.id === id);

export const DEFAULT_OPTS = {
  mp3Mode: 'vbr', cbr: 192, vbr: 2,
  aacBr: 192, m4aCopy: true,
  opusBr: 96,
  oggQ: 5,
  rate: 44100,              // WAV、FLAC 的取樣率
  flacLevel: 5,
  vMode: 'fast', vRes: 'orig',
  silence: false, keep: 3, th: -50,
};

/**
 * 靜音壓縮（和命令列版 video2mp3 -s 的結果相同：超過 keep 秒的空白都縮短成 keep 秒，包含片頭片尾）。
 * 網頁版的 ffmpeg 是 5.1，它的 silenceremove 和新版不同：每遇到 keep 秒的靜音就砍掉、留下餘數
 * （5 秒空白剩 2 秒、10 秒剩 1 秒），結果跟命令列版對不上。所以分兩段做：
 *   1. silencedetect 找出超過 keep 秒的靜音（只分析，不輸出）
 *   2. 每段靜音只留前後各 keep/2 秒（片尾留前面 keep 秒），用 aselect 把中間丟掉
 */
const SIL_FILE = 'silence.txt';
/** 第一段：找出靜音，結果用 ametadata 寫進檔案（lavfi.silence_start=5 這樣的行） */
export const detectFilter = (keep, th) => `silencedetect=n=${th}dB:d=${keep},ametadata=mode=print:file=${SIL_FILE}`;
/** 讀出靜音區間 [開始, 結束]；片尾的靜音沒有結束時間，用 Infinity */
export function parseSilences(lines){
  const out = []; let start = null;
  for (const l of lines){
    let m = /silence_start[=:] ?(-?[\d.]+)/.exec(l);
    if (m){ start = Math.max(0, +m[1]); continue; }
    m = /silence_end[=:] ?([\d.]+)/.exec(l);
    if (m && start !== null){ out.push([start, +m[1]]); start = null; }
  }
  if (start !== null) out.push([start, Infinity]);
  return out;
}
/**
 * 第二段的濾鏡：切成 20 毫秒一格（960 樣本），把每段靜音中間多出來的部分丟掉。
 * 切點前後各內縮 EDGE 秒：一格一格丟會多丟一格，內縮後每段靜音留下約 keep + 0.02 秒，
 * 和命令列版（新版 silenceremove 有 20 毫秒的偵測視窗）一樣，1 小時 60 段停頓的總長才對得上。
 */
const EDGE = 0.02;
export function squeezeFilter(silences, keep){
  const cuts = silences
    .map(([a, b]) => b === Infinity ? [a + keep + EDGE, null] : [a + keep / 2 + EDGE, b - keep / 2 - EDGE])
    .filter(([a, b]) => b === null || b - a > 0.02);
  if (!cuts.length) return 'anull';
  const expr = cuts.map(([a, b]) => b === null ? `gte(t\\,${n3(a)})` : `between(t\\,${n3(a)}\\,${n3(b)})`).join('+');
  return `asetnsamples=n=960:p=0,aselect=not(${expr}),asetpts=N/SR/TB`;
}
/**
 * 把「產生音訊的指令」包成兩段式靜音壓縮的步驟。
 * @param build (paths, tail) => 參數陣列；tail 是要接在音訊濾鏡最後的濾鏡，或 null（不加）
 */
function withSilence(build, duration, opts, out){
  if (!opts.silence) return [{ duration, args: paths => build(paths, null, out) }];
  return [
    { duration: duration * 0.4, result: SIL_FILE, args: paths => build(paths, detectFilter(opts.keep, opts.th), null) },
    { duration, args: (paths, log) => build(paths, squeezeFilter(parseSilences(log), opts.keep), out) },
  ];
}

// 快速模式（不重新編碼）能直接放進容器的編碼
const MP4_V = ['h264', 'hevc', 'mpeg4', 'av1'];
const MP4_A = ['aac', 'mp3', 'alac', 'ac3', 'eac3'];
const WEBM_V = ['vp8', 'vp9', 'av1'];
const WEBM_A = ['opus', 'vorbis'];

/** 影片能不能用快速模式匯出成指定格式 */
export function canFastCopy(info, fmt){
  if (!info?.hasVideo) return false;
  const [V, A] = fmt === 'webm' ? [WEBM_V, WEBM_A] : [MP4_V, MP4_A];
  return V.includes(info.vcodec) && (!info.hasAudio || A.includes(info.acodec));
}

/** M4A 能不能直接取出 AAC，不重新編碼 */
export const canCopyAac = (info, opts) => opts.m4aCopy && !opts.silence && info?.acodec === 'aac';

/** 音訊格式的編碼參數（不含直接取出） */
export function audioCodec(fmtId, opts, channels = 2){
  const stereo = channels > 2 ? ['-ac', '2'] : [];   // MP3、Opus 編碼器只接受單聲道或立體聲
  switch (fmtId){
    case 'mp3':  return ['-c:a', 'libmp3lame', ...(opts.mp3Mode === 'cbr' ? ['-b:a', `${opts.cbr}k`] : ['-q:a', String(opts.vbr)]), ...stereo];
    case 'm4a':
    case 'aac':  return ['-c:a', 'aac', '-b:a', `${opts.aacBr}k`];
    // libopus 立體聲會當掉（M0），改用 ffmpeg 內建的 opus 編碼器
    case 'opus': return ['-c:a', 'opus', '-strict', '-2', '-b:a', `${opts.opusBr}k`, ...stereo];
    case 'ogg':  return ['-c:a', 'libvorbis', '-q:a', String(opts.oggQ)];
    case 'wav':  return ['-c:a', 'pcm_s16le', '-ar', String(opts.rate)];
    case 'flac': return ['-c:a', 'flac', '-compression_level', String(opts.flacLevel), '-ar', String(opts.rate)];
  }
}
/** 精準模式的影片編碼參數 */
function videoCodec(fmtId, outH){
  if (fmtId === 'mp4') return ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k'];
  // VP9 會當掉或卡住（M0），改用 VP8
  const br = outH >= 1000 ? '4M' : outH >= 700 ? '2M' : '1M';
  return ['-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', br, '-pix_fmt', 'yuv420p', '-c:a', 'libvorbis', '-q:a', '5'];
}

/**
 * 產生一個檔案的轉檔計畫。
 * @returns {{args:(p:string)=>string[], out:string, duration:number, notes:string[]} | {skip:string}}
 */
export function plan(info, fmtId, opts){
  const f = fmtById(fmtId);
  const out = `out.${f.ext}`;
  const notes = [];

  if (f.kind === 'audio'){
    if (!info.hasAudio) return { skip: 'noAudio' };
    let codec;
    if (fmtId === 'm4a' && canCopyAac(info, opts)){ codec = ['-c:a', 'copy']; notes.push('copied'); }
    else codec = audioCodec(fmtId, opts, info.channels);
    // dest 是 null 時是第一段（只分析靜音），不編碼、不輸出檔案
    const build = (paths, tail, dest) => ['-i', paths[0], '-map', '0:a:0', '-vn', '-sn', '-dn',
      ...(tail ? ['-af', tail] : []), ...(dest ? [...codec, dest] : ['-f', 'null', 'null.out'])];
    return { steps: withSilence(build, info.duration, opts, out), out, temps: opts.silence ? [SIL_FILE] : [], duration: info.duration, notes };
  }

  // 影片
  if (!info.hasVideo) return { skip: 'noVideo' };
  const maps = ['-map', '0:v:0', '-map', '0:a:0?'];   // 去掉 iPhone 影片裡的中繼資料軌，免得封裝失敗
  if (opts.vMode === 'fast'){
    if (canFastCopy(info, fmtId)){
      const tag = fmtId === 'mp4' && info.vcodec === 'hevc' ? ['-tag:v', 'hvc1'] : [];  // 讓 Apple 裝置認得 HEVC
      return { args: p => ['-i', p, ...maps, '-c', 'copy', ...tag, out], out, duration: info.duration, notes };
    }
    notes.push('autoPrecise');
  }
  const h = opts.vRes === 'orig' ? 0 : +opts.vRes;
  const vf = h && info.height > h ? ['-vf', `scale=-2:${h}:flags=fast_bilinear`] : [];
  const outH = h && info.height > h ? h : info.height || 720;
  const codec = videoCodec(fmtId, outH);
  return { args: p => ['-i', p, ...maps, ...vf, ...codec, out], out, duration: info.duration, notes };
}

/** 估計輸出大小（位元組） */
export function estimateBytes(info, fmtId, opts){
  const d = info?.duration || 0;
  let kbps;
  switch (fmtId){
    case 'mp3':  kbps = opts.mp3Mode === 'cbr' ? +opts.cbr : [245, 225, 190, 175, 165, 130, 115, 100, 85, 65][opts.vbr]; break;
    case 'm4a':  kbps = canCopyAac(info, opts) ? 160 : +opts.aacBr; break;
    case 'aac':  kbps = +opts.aacBr; break;
    case 'opus': kbps = +opts.opusBr; break;
    case 'ogg':  kbps = [64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 500][opts.oggQ]; break;
    case 'wav':  kbps = opts.rate * 32 / 1000; break;
    case 'flac': kbps = opts.rate * 32 / 1000 * (0.64 - opts.flacLevel * 0.012); break;
    default: {
      if (opts.vMode === 'fast' && canFastCopy(info, fmtId)) return info.size || 0;
      const h = opts.vRes === 'orig' ? info.height : Math.min(info.height || 1080, +opts.vRes);
      kbps = (h >= 1000 ? 5000 : h >= 700 ? 2500 : 1100) * (fmtId === 'webm' ? 0.8 : 1);
    }
  }
  return d * kbps * 125;
}

/** 輸出檔名：原檔名換副檔名；同名時加上 (2)、(3) */
export function outputName(srcName, fmtId, used){
  const base = srcName.replace(/\.[^.]+$/, '') || 'audio';
  const ext = fmtById(fmtId).ext;
  let name = `${base}.${ext}`, n = 2;
  while (used.has(name.toLowerCase())) name = `${base} (${n++}).${ext}`;
  used.add(name.toLowerCase());
  return name;
}

/* ================= 多段剪接（時間軸）================= */

const n3 = v => (Math.round(v * 1000) / 1000).toString();
const even = v => Math.max(2, Math.round(v / 2) * 2);

/** 這些片段能不能用快速模式（不重新編碼）接起來：全部來自編碼參數相同、而且能直接放進容器的素材 */
export function timelineCanFast(segs, fmtId){
  if (!segs.length || !segs.every(s => s.info.hasVideo && canFastCopy(s.info, fmtId))) return false;
  const key = i => [i.vcodec, i.width, i.height, i.acodec, i.sampleRate, i.channels].join('|');
  return new Set(segs.map(s => key(s.info))).size === 1;
}

/** 精準模式輸出的畫面大小：以第一個有影像的片段為準，再依解析度設定縮小 */
function targetSize(segs, opts){
  const v = segs.find(s => s.info.hasVideo)?.info;
  let w = v?.width || 1280, h = v?.height || 720;
  const lim = opts.vRes === 'orig' ? 0 : +opts.vRes;
  if (lim && Math.min(w, h) > lim){ const r = lim / Math.min(w, h); w *= r; h *= r; }
  return [even(w), even(h)];
}

/**
 * 時間軸的匯出計畫。
 * @param {{file:File, info:object, in:number, out:number, key:any}[]} segs  依時間軸順序；key 相同代表同一個素材
 * @returns {{files:File[], steps:object[], out:string, temps:string[], duration:number, notes:string[]} | {skip:string}}
 */
export function planTimeline(segs, fmtId, opts){
  const f = fmtById(fmtId);
  const out = `out.${f.ext}`;
  const notes = [];
  const duration = segs.reduce((s, x) => s + (x.out - x.in), 0);

  // 同一個素材只掛載一次
  const keys = [...new Set(segs.map(s => s.key))];
  const files = keys.map(k => segs.find(s => s.key === k).file);
  const fileIdx = s => keys.indexOf(s.key);

  if (f.kind === 'audio'){
    if (!segs.some(s => s.info.hasAudio)) return { skip: 'noAudio' };
    const build = (paths, tail, dest) => {
        const inputs = [], chains = [];
        segs.forEach((s, k) => {
          const d = n3(s.out - s.in);
          if (s.info.hasAudio){
            inputs.push('-ss', n3(s.in), '-t', d, '-i', paths[fileIdx(s)]);
            chains.push(`[${inputs.filter(x => x === '-i').length - 1}:a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS[a${k}]`);
          } else {
            // 沒有聲音的片段補上等長的靜音，前後才接得起來
            chains.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${d},aformat=sample_fmts=fltp:channel_layouts=stereo[a${k}]`);
          }
        });
        const joined = `${segs.map((_, k) => `[a${k}]`).join('')}concat=n=${segs.length}:v=0:a=1`;
        const graph = [...chains, `${joined}${tail ? ',' + tail : ''}[a]`].join(';');
        return [...inputs, '-filter_complex', graph, '-map', '[a]', ...(dest ? [...audioCodec(fmtId, opts, 2), dest] : ['-f', 'null', 'null.out'])];
    };
    return { files, out, temps: opts.silence ? [SIL_FILE] : [], duration, notes, steps: withSilence(build, duration, opts, out) };
  }

  // 影片
  if (!segs.some(s => s.info.hasVideo)) return { skip: 'noVideo' };
  const ext = f.ext;
  if (opts.vMode === 'fast'){
    if (timelineCanFast(segs, fmtId)){
      const tag = fmtId === 'mp4' && segs[0].info.vcodec === 'hevc' ? ['-tag:v', 'hvc1'] : [];
      const cut = (s, name) => ({ duration: s.out - s.in, args: paths => [
        '-ss', n3(s.in), '-i', paths[fileIdx(s)], '-t', n3(s.out - s.in),
        '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy', '-avoid_negative_ts', 'make_zero', ...tag, name] });
      if (segs.length === 1) return { files, out, temps: [], duration, notes, steps: [cut(segs[0], out)] };
      const parts = segs.map((_, k) => `part${k}.${ext}`);
      return {
        files, out, duration, notes, temps: [...parts, 'list.txt'],
        steps: [
          ...segs.map((s, k) => cut(s, parts[k])),
          { write: ['list.txt', parts.map(n => `file '${n}'`).join('\n') + '\n'] },
          { duration: 0, args: () => ['-f', 'concat', '-safe', '0', '-i', 'list.txt', '-c', 'copy', ...tag, out] },
        ],
      };
    }
    notes.push('autoPrecise');
  }

  const [W, H] = targetSize(segs, opts);
  return {
    files, out, temps: [], duration, notes,
    steps: [{ duration, args: paths => {
      const inputs = [], chains = [];
      let n = 0;
      segs.forEach((s, k) => {
        const d = n3(s.out - s.in);
        let idx = -1;
        if (s.info.hasVideo || s.info.hasAudio){ inputs.push('-ss', n3(s.in), '-t', d, '-i', paths[fileIdx(s)]); idx = n++; }
        chains.push(s.info.hasVideo
          ? `[${idx}:v:0]scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=fast_bilinear,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p,setpts=PTS-STARTPTS[v${k}]`
          : `color=c=black:s=${W}x${H}:r=30:d=${d},format=yuv420p,setsar=1[v${k}]`);   // 純音檔片段：黑畫面
        chains.push(s.info.hasAudio
          ? `[${idx}:a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS[a${k}]`
          : `anullsrc=r=48000:cl=stereo,atrim=duration=${d},aformat=sample_fmts=fltp:channel_layouts=stereo[a${k}]`);
      });
      const graph = [...chains, `${segs.map((_, k) => `[v${k}][a${k}]`).join('')}concat=n=${segs.length}:v=1:a=1[v][a]`].join(';');
      return [...inputs, '-filter_complex', graph, '-map', '[v]', '-map', '[a]', ...videoCodec(fmtId, H), out];
    } }],
  };
}

/** 估計時間軸輸出大小 */
export function estimateTimeline(segs, fmtId, opts){
  if (!segs.length) return 0;
  const duration = segs.reduce((s, x) => s + (x.out - x.in), 0);
  const first = segs.find(s => s.info.hasVideo)?.info || segs[0].info;
  if (fmtById(fmtId).kind === 'video' && opts.vMode === 'fast' && timelineCanFast(segs, fmtId))
    return segs.reduce((s, x) => s + (x.info.size || 0) * (x.out - x.in) / (x.info.duration || 1), 0);
  // 多段剪接一律重新編碼：M4A 不會直接取出
  return estimateBytes({ ...first, duration, acodec: null }, fmtId, { ...opts, vMode: 'precise' });
}
