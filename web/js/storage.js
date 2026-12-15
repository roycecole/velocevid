// 儲存空間：要求「永久儲存」，以及查詢剩餘空間。
// 沒有永久儲存時，瀏覽器空間不足（或 iPhone Safari 一段時間沒開）可能自動清掉快取的轉檔引擎和錄製暫存檔。

export const storage = {
  /** null：還沒問過；true：瀏覽器不會自動清除；false：可能被清除 */
  persisted: null,
};

let asking = null;
/**
 * 要求永久儲存。Chrome、Safari 不會跳出詢問（由瀏覽器自己判斷，已安裝的 App 通常會同意）；
 * Firefox 會跳出詢問，所以只在使用者按下錄製、或安裝成 App 之後才呼叫。每次開啟只問一次。
 */
export function requestPersist(){
  if (!navigator.storage?.persist) return Promise.resolve(false);
  asking ??= (async () => {
    try { storage.persisted = (await navigator.storage.persisted()) || (await navigator.storage.persist()); }
    catch { storage.persisted = false; }
    return storage.persisted;
  })();
  return asking;
}

/** 讀取目前狀態（不會詢問） */
export async function checkPersisted(){
  try { if (navigator.storage?.persisted) storage.persisted = await navigator.storage.persisted(); } catch {}
  return storage.persisted;
}

/** 這個網站還能用多少空間（位元組）；瀏覽器不支援查詢時回傳 Infinity */
export async function freeBytes(){
  try {
    const { quota, usage } = await navigator.storage.estimate();
    return quota ? Math.max(0, quota - (usage || 0)) : Infinity;
  } catch { return Infinity; }
}
