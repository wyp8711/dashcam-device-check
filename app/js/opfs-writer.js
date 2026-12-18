// 只給沒有 createWritable 的瀏覽器用：在 Worker 裡用 SyncAccessHandle 把檔案寫進 OPFS。
self.onmessage = async e => {
  const { id, kind, name, buf } = e.data;
  let h;
  try {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle(kind, { create: true });
    const fh = await dir.getFileHandle(name, { create: true });
    h = await fh.createSyncAccessHandle();
    h.truncate(0);
    h.write(new Uint8Array(buf), { at: 0 });
    h.flush();
    self.postMessage({ id });
  } catch (err) {
    self.postMessage({ id, error: String(err?.message || err) });
  } finally {
    try { h?.close(); } catch { /* 忽略 */ }
  }
};
