// 不壓縮（store）的 ZIP 打包，專為大影片設計：
// - 檔案內容不讀進記憶體：結果是由原始 File 參照與小段標頭組成的 Blob，瀏覽器下載時才從磁碟讀。
// - 只為了算 CRC32 會串流讀過一次每個檔案。
// - 單檔或總大小超過 4 GB 時自動用 ZIP64。
// 自行撰寫，不依賴第三方套件（閉源可用）。

const CRC_TABLE = (() => {
  const t = new Uint32Array(256 * 8);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  // slicing-by-8 表，速度約為單表的 3–4 倍
  for (let n = 0; n < 256; n++) {
    let c = t[n];
    for (let k = 1; k < 8; k++) { c = t[c & 0xFF] ^ (c >>> 8); t[k * 256 + n] = c >>> 0; }
  }
  return t;
})();

export function crc32Update(crc, u8) {
  const T = CRC_TABLE;
  let c = ~crc >>> 0, i = 0;
  const n = u8.length, end8 = n - (n % 8);
  for (; i < end8; i += 8) {
    const a = (u8[i] | (u8[i + 1] << 8) | (u8[i + 2] << 16) | (u8[i + 3] << 24)) ^ c;
    c = T[1792 + (a & 0xFF)] ^ T[1536 + ((a >>> 8) & 0xFF)] ^ T[1280 + ((a >>> 16) & 0xFF)] ^ T[1024 + (a >>> 24)]
      ^ T[768 + u8[i + 4]] ^ T[512 + u8[i + 5]] ^ T[256 + u8[i + 6]] ^ T[u8[i + 7]];
  }
  for (; i < n; i++) c = T[(c ^ u8[i]) & 0xFF] ^ (c >>> 8);
  return ~c >>> 0;
}

async function crcOfBlob(blob, onBytes, signal) {
  let crc = 0;
  const reader = blob.stream().getReader();
  for (;;) {
    if (signal?.aborted) { reader.cancel().catch(() => {}); throw new DOMException('已取消', 'AbortError'); }
    const { done, value } = await reader.read();
    if (done) break;
    crc = crc32Update(crc, value);
    onBytes?.(value.length);
  }
  return crc;
}

function dosDateTime(ms) {
  const d = new Date(ms || Date.now());
  const y = Math.max(1980, d.getFullYear());
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

const MAX32 = 0xFFFFFFFF;
const enc = new TextEncoder();

class Buf {
  constructor(n) { this.u8 = new Uint8Array(n); this.v = new DataView(this.u8.buffer); this.p = 0; }
  u16(x) { this.v.setUint16(this.p, x, true); this.p += 2; return this; }
  u32(x) { this.v.setUint32(this.p, x >>> 0, true); this.p += 4; return this; }
  u64(x) { this.v.setBigUint64(this.p, BigInt(x), true); this.p += 8; return this; }
  bytes(b) { this.u8.set(b, this.p); this.p += b.length; return this; }
}

/**
 * files: [{ name, blob }]（blob 可以是 File）。
 * onProgress(doneBytes, totalBytes)；signal 可取消。forceZip64 只供測試。
 * 回傳 Blob（application/zip）。
 */
export async function makeZip(files, { onProgress, signal, forceZip64 = false } = {}) {
  const total = files.reduce((s, f) => s + f.blob.size, 0);
  let done = 0;
  const parts = [], central = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name);
    const size = f.blob.size;
    const crc = await crcOfBlob(f.blob, n => { done += n; onProgress?.(done, total); }, signal);
    const { time, date } = dosDateTime(f.blob.lastModified);
    const big = forceZip64 || size >= MAX32;
    const ver = big ? 45 : 20;
    // 本地檔頭
    const lh = new Buf(30 + name.length + (big ? 20 : 0));
    lh.u32(0x04034b50).u16(ver).u16(0x0800).u16(0).u16(time).u16(date).u32(crc)
      .u32(big ? MAX32 : size).u32(big ? MAX32 : size).u16(name.length).u16(big ? 20 : 0).bytes(name);
    if (big) lh.u16(0x0001).u16(16).u64(size).u64(size);
    parts.push(lh.u8, f.blob);
    // 中央目錄項（ZIP64 額外欄位只放超出 32 位元的值，依規格順序：原始大小、壓縮大小、檔頭位置）
    const offBig = forceZip64 || offset >= MAX32;
    const z64 = (big ? 16 : 0) + (offBig ? 8 : 0);
    const ch = new Buf(46 + name.length + (z64 ? 4 + z64 : 0));
    ch.u32(0x02014b50).u16(ver).u16(ver).u16(0x0800).u16(0).u16(time).u16(date).u32(crc)
      .u32(big ? MAX32 : size).u32(big ? MAX32 : size).u16(name.length).u16(z64 ? 4 + z64 : 0).u16(0)
      .u16(0).u16(0).u32(0).u32(offBig ? MAX32 : offset).bytes(name);
    if (z64) {
      ch.u16(0x0001).u16(z64);
      if (big) ch.u64(size).u64(size);
      if (offBig) ch.u64(offset);
    }
    central.push(ch.u8);
    offset += lh.u8.length + size;
  }
  const cdOffset = offset;
  const cdSize = central.reduce((s, c) => s + c.length, 0);
  const n = files.length;
  const need64 = forceZip64 || n >= 0xFFFF || cdOffset >= MAX32 || cdSize >= MAX32;
  const tail = [];
  if (need64) {
    const z = new Buf(56 + 20);
    z.u32(0x06064b50).u64(44).u16(45).u16(45).u32(0).u32(0).u64(n).u64(n).u64(cdSize).u64(cdOffset);
    z.u32(0x07064b50).u32(0).u64(cdOffset + cdSize).u32(1);
    tail.push(z.u8);
  }
  const e = new Buf(22);
  e.u32(0x06054b50).u16(0).u16(0).u16(need64 ? 0xFFFF : n).u16(need64 ? 0xFFFF : n)
    .u32(need64 ? MAX32 : cdSize).u32(need64 ? MAX32 : cdOffset).u16(0);
  tail.push(e.u8);
  return new Blob([...parts, ...central, ...tail], { type: 'application/zip' });
}
