// 錄製暫存：在背景執行緒用同步存取把資料直接寫進 OPFS 檔案。
// 主執行緒的 createWritable 要等關閉時才寫進檔案（Chrome 先寫到 .crswap），頁面當掉就沒了；這裡每次寫入都會落地。
let handle = null, size = 0, name = '', dir = null;

onmessage = async ({ data: m }) => {
  try {
    if (m.op === 'open'){
      dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('recordings', { create: true });
      name = m.name;
      const fh = await dir.getFileHandle(name, { create: true });
      handle = await fh.createSyncAccessHandle();
      size = handle.getSize();
      postMessage({ id: m.id, ok: true });
    } else if (m.op === 'write'){
      size += handle.write(new Uint8Array(m.buf), { at: size });
      handle.flush();
      postMessage({ id: m.id, ok: true, size });
    } else if (m.op === 'close'){
      handle?.flush(); handle?.close(); handle = null;
      postMessage({ id: m.id, ok: true });
    } else if (m.op === 'discard'){
      handle?.close(); handle = null;
      if (dir && name) await dir.removeEntry(name).catch(() => {});
      postMessage({ id: m.id, ok: true });
    }
  } catch (err){
    postMessage({ id: m.id, ok: false, error: String(err?.message || err) });
  }
};
