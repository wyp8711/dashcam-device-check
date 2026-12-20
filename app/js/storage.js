// 記錄區：OPFS（所有瀏覽器）或使用者選的單一資料夾（支援 showDirectoryPicker 的瀏覽器）。
// 子資料夾 daily/ 放日常影像，event/ 放事故影像，dataset/ 放訓練資料畫面。檔名以時間開頭，排序即新舊順序。

const KINDS = ['daily', 'event', 'dataset']; // dataset：行車中蒐集的訓練畫面（collect.js）

// ---- 很小的 IndexedDB 鍵值表，用來記住使用者選的資料夾 ----
function idb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('dashcam', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function kvGet(k) {
  const db = await idb();
  return new Promise((res, rej) => {
    const q = db.transaction('kv').objectStore('kv').get(k);
    q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error);
  });
}
async function kvSet(k, v) {
  const db = await idb();
  return new Promise((res, rej) => {
    const t = db.transaction('kv', 'readwrite');
    t.objectStore('kv').put(v, k);
    t.oncomplete = () => res(); t.onerror = () => rej(t.error);
  });
}

export const canPickFolder = typeof window.showDirectoryPicker === 'function';

export class Store {
  constructor() {
    this.backend = 'opfs';
    this.root = null;
    this.dirs = {};
    this.index = { daily: new Map(), event: new Map(), dataset: new Map() }; // name -> size
    this.queue = Promise.resolve();
    this.worker = null;
  }

  get label() {
    return this.backend === 'dir' ? `資料夾「${this.root?.name ?? ''}」` : '瀏覽器內部儲存（OPFS）';
  }

  // 使用者選資料夾。必須在點擊事件內呼叫。
  async pickFolder() {
    const h = await window.showDirectoryPicker({ id: 'dashcam', mode: 'readwrite' });
    await kvSet('folder', h);
    return h;
  }
  async savedFolder() {
    try { return await kvGet('folder'); } catch { return null; }
  }

  // backend: 'opfs' 或 'dir'。'dir' 需要在點擊事件內呼叫（可能要重新授權）。
  async open(backend) {
    this.backend = 'opfs';
    this.root = await navigator.storage.getDirectory();
    if (backend === 'dir' && canPickFolder) {
      let h = await this.savedFolder();
      if (!h) h = await this.pickFolder();
      let p = await h.queryPermission({ mode: 'readwrite' });
      if (p !== 'granted') p = await h.requestPermission({ mode: 'readwrite' });
      if (p !== 'granted') throw new Error('資料夾寫入權限被拒，改用瀏覽器內部儲存');
      this.root = h;
      this.backend = 'dir';
    }
    for (const k of KINDS) this.dirs[k] = await this.root.getDirectoryHandle(k, { create: true });
    this.canStream = await this.#probeStream();
    await this.rescan();
  }

  // 能不能邊錄邊寫（createWritable 加指定位置寫入）。舊版 Safari 的 OPFS 沒有 createWritable。
  async #probeStream() {
    const name = '.probe';
    try {
      const fh = await this.dirs.daily.getFileHandle(name, { create: true });
      if (typeof fh.createWritable !== 'function') return false;
      const w = await fh.createWritable();
      await w.write({ type: 'write', position: 0, data: new Uint8Array(4) });
      await w.write({ type: 'write', position: 0, data: new Uint8Array([1]) });
      await w.close();
      return (await fh.getFile()).size === 4;
    } catch { return false; } finally {
      await this.dirs.daily.removeEntry(name).catch(() => {});
    }
  }

  // 串流寫檔用：回傳可指定位置寫入的 writable。寫完 close() 後呼叫 refresh() 更新容量統計。
  async openWritable(kind, name) {
    const fh = await this.dirs[kind].getFileHandle(name, { create: true });
    return fh.createWritable();
  }
  async refresh(kind, name) {
    const f = await (await this.dirs[kind].getFileHandle(name)).getFile();
    this.index[kind].set(name, f.size);
  }

  async rescan() {
    for (const k of KINDS) {
      const m = new Map();
      for await (const [name, h] of this.dirs[k].entries()) {
        if (h.kind !== 'file' || name.startsWith('.')) continue;
        try { m.set(name, (await h.getFile()).size); } catch { /* 檔案正在寫入 */ }
      }
      this.index[k] = m;
    }
  }

  used(kind) {
    let s = 0;
    for (const v of this.index[kind].values()) s += v;
    return s;
  }

  list(kind) {
    return [...this.index[kind].entries()].map(([name, size]) => ({ name, size })).sort((a, b) => b.name.localeCompare(a.name));
  }

  async file(kind, name) {
    const h = await this.dirs[kind].getFileHandle(name);
    return h.getFile();
  }

  async remove(kind, name) {
    await this.dirs[kind].removeEntry(name);
    this.index[kind].delete(name);
  }

  // 依序寫入（避免同時開兩個寫入串流）。回傳寫入完成的 Promise。
  write(kind, name, data) {
    const job = this.queue.then(() => this.#write(kind, name, data));
    this.queue = job.catch(() => {});
    return job;
  }

  async #write(kind, name, data) {
    const blob = data instanceof Blob ? data : new Blob([data]);
    const fh = await this.dirs[kind].getFileHandle(name, { create: true });
    if (typeof fh.createWritable === 'function') {
      const w = await fh.createWritable();
      await w.write(blob);
      await w.close();
    } else if (this.backend === 'opfs') {
      // 舊版 Safari：OPFS 只能在 Worker 裡用 SyncAccessHandle 寫入。
      await this.#workerWrite(kind, name, await blob.arrayBuffer());
    } else {
      throw new Error('這個瀏覽器不能寫入選定的資料夾');
    }
    this.index[kind].set(name, blob.size);
  }

  #workerWrite(kind, name, buf) {
    if (!this.worker) this.worker = new Worker(new URL('./opfs-writer.js', import.meta.url));
    return new Promise((res, rej) => {
      const id = Math.random().toString(36).slice(2);
      const on = e => {
        if (e.data.id !== id) return;
        this.worker.removeEventListener('message', on);
        e.data.error ? rej(new Error(e.data.error)) : res();
      };
      this.worker.addEventListener('message', on);
      this.worker.postMessage({ id, kind, name, buf }, [buf]);
    });
  }

  // 日常影像超過配額時，從最舊的開始刪（循環錄影）。影片和它的 _sensors.json 一起刪。回傳刪掉的影片數。
  async enforceDaily(quotaBytes) {
    let n = 0;
    const videos = this.list('daily').filter(f => !f.name.endsWith('_sensors.json')).reverse(); // 舊 → 新
    while (this.used('daily') > quotaBytes && videos.length > 1) {
      const f = videos.shift();
      try { await this.remove('daily', f.name); n++; } catch { /* 忽略 */ }
      const side = f.name.replace(/\.[^.]+$/, '_sensors.json');
      if (this.index.daily.has(side)) await this.remove('daily', side).catch(() => {});
    }
    // 沒有影片的感測紀錄（例如影片被手動刪掉）也清掉
    for (const name of [...this.index.daily.keys()]) {
      if (name.endsWith('_sensors.json') && !this.index.daily.has(name.replace(/_sensors\.json$/, '.mp4')) && this.used('daily') > quotaBytes) {
        await this.remove('daily', name).catch(() => {});
      }
    }
    return n;
  }
}

export async function storageEstimate() {
  try { return await navigator.storage.estimate(); } catch { return null; }
}
