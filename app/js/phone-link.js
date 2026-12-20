// 手機 App「行車感測器傳送」的區域網路連線（WebSocket）。
// 這個網頁是 HTTPS，瀏覽器不准連未加密的 ws://（混合內容），所以手機提供 wss://，憑證是手機自己簽的：
// 第一次要在同一個瀏覽器打開 https://手機IP:埠/?k=配對碼，按「進階 → 繼續前往」信任它，之後才連得上。
// 另外新版 Chrome 的「區域網路存取」（Local Network Access）允許 HTTPS 網頁在使用者同意後連私有 IP 的 ws://，
// 不受混合內容限制（https://developer.chrome.com/docs/modern-web-guidance/guides/security/local-network-access）；
// 所以也會試手機的未加密埠（埠號＋1），哪個先通就用哪個。
import { NmeaSource } from './serial-gps.js';

export class PhoneLink extends NmeaSource {
  constructor() { super(); this.ws = null; this.running = false; this.addr = ''; this.key = ''; this.everOpened = false; this.fails = 0; this.mode = 'wss'; this.noWs = false; }

  // addr：「192.168.43.1:8766」這種格式
  static normalize(addr) {
    addr = String(addr || '').trim().replace(/^(wss?|https?):\/\//, '').replace(/\/.*$/, '');
    if (addr && !/:\d+$/.test(addr)) addr += ':8766';
    return addr;
  }
  trustUrl() { return `https://${this.addr}/?k=${encodeURIComponent(this.key)}`; }

  start(addr, key) {
    this.addr = PhoneLink.normalize(addr); this.key = String(key || '').trim();
    if (!this.addr) throw new Error('請先在設定填手機 App 顯示的 IP 與埠號');
    this.running = true; this.fails = 0; this.everOpened = false; this.mode = 'wss';
    this.#connect();
  }

  #connect() {
    if (!this.running) return;
    this.status = '連線中…';
    let ws;
    const [host, port] = [this.addr.replace(/:\d+$/, ''), Number(this.addr.match(/:(\d+)$/)[1])];
    const q = `/?k=${encodeURIComponent(this.key)}`;
    if (this.mode === 'ws' && !this.noWs) {
      try { ws = new WebSocket(`ws://${host}:${port + 1}${q}`); }
      catch { this.noWs = true; this.mode = 'wss'; } // 這個瀏覽器把 ws:// 當混合內容擋掉
    }
    if (!ws) {
      try { ws = new WebSocket(`wss://${host}:${port}${q}`); this.mode = 'wss'; }
      catch (e) { this.status = '網址錯誤：' + e.message; this.running = false; return; }
    }
    this.ws = ws;
    let buf = '';
    ws.onopen = () => {
      this.everOpened = true; this.fails = 0;
      this.status = `已連接（${this.mode}），等待定位`;
      this.dispatchEvent(new CustomEvent('open'));
    };
    ws.onmessage = e => {
      buf += e.data;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { this.handleLine(buf.slice(0, i)); buf = buf.slice(i + 1); }
      if (buf.length > 4096) buf = '';
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (!this.running) return;
      this.fails++;
      if (!this.everOpened && !this.noWs) this.mode = this.mode === 'wss' ? 'ws' : 'wss'; // 還沒連上過就兩種輪流試
      // 從沒連上過：多半是憑證還沒信任、配對碼錯，或不在同一個網路
      this.status = this.everOpened ? '連線中斷，重新連線中…' : '連不上（憑證未信任、配對碼錯誤，或不在同一個網路）';
      if (this.fails === 4 && !this.everOpened) this.dispatchEvent(new CustomEvent('error', { detail: new Error(this.status) }));
      setTimeout(() => this.#connect(), Math.min(10000, 1000 * this.fails));
    };
  }

  get connected() { return this.ws?.readyState === WebSocket.OPEN; }

  async stop() {
    this.running = false;
    const ws = this.ws; this.ws = null;
    try { ws?.close(); } catch { /* 忽略 */ }
    this.status = '未連接';
  }
}
