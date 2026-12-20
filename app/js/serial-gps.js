// USB GPS 接收器（NMEA 序列埠）：筆電通常沒有 GPS，Windows 版 Chrome 的定位會退回 Wi-Fi／IP，開車時不準也沒有車速。
// 用 Web Serial API（電腦版 Chrome／Edge 89 以上）直接讀 USB GPS 送出的 NMEA 句子（$GPRMC/$GNRMC、$GPGGA/$GNGGA）。
// 常見的 u-blox 系列 USB GPS 預設 9600 bps。
// 手機上的「行車感測器傳送」App 也送同樣的 NMEA，外加自訂加速度句 $PDCAC；可走藍牙 SPP（這裡的 Web Serial）或區域網路（phone-link.js）。

const KNOT = 0.514444;

function checksumOk(line) {
  const star = line.lastIndexOf('*');
  if (star < 0) return true; // 沒有校驗碼的句子也接受
  let c = 0;
  for (let i = 1; i < star; i++) c ^= line.charCodeAt(i);
  return c === parseInt(line.slice(star + 1, star + 3), 16);
}
function coord(v, hemi, degLen) {
  if (!v) return null;
  const d = Number(v.slice(0, degLen)), m = Number(v.slice(degLen));
  const x = d + m / 60;
  return hemi === 'S' || hemi === 'W' ? -x : x;
}

// 解析一行 NMEA；回傳 { type, ... } 或 null
export function parseNmea(line) {
  line = line.trim();
  if (!line.startsWith('$') || !checksumOk(line)) return null;
  const f = line.split('*')[0].split(',');
  const type = f[0].slice(3);
  if (type === 'RMC') {
    if (f[2] !== 'A') return { type, valid: false };
    return {
      type, valid: true,
      lat: coord(f[3], f[4], 2), lon: coord(f[5], f[6], 3),
      speed: f[7] !== '' ? Number(f[7]) * KNOT : null,
      heading: f[8] !== '' ? Number(f[8]) : null,
    };
  }
  if (f[0] === '$PDCAC') {
    // 手機 App 的加速度句：$PDCAC,時間ms,ax,ay,az,峰值g,樣本數（ax..az 為 m/s²，已扣重力）
    const g = Number(f[5]);
    if (!Number.isFinite(g)) return null;
    return { type: 'ACC', t: Number(f[1]), ax: Number(f[2]), ay: Number(f[3]), az: Number(f[4]), g, n: Number(f[6] || 0) };
  }
  if (type === 'GGA') {
    return { type, fix: Number(f[6] || 0), sats: Number(f[7] || 0), hdop: f[8] !== '' ? Number(f[8]) : null };
  }
  return null;
}

// 共用的 NMEA 處理：把一行行文字轉成 position／motion 事件
export class NmeaSource extends EventTarget {
  constructor() { super(); this.hdop = null; this.sats = null; this.status = '未連接'; this.lastMotion = 0; }

  handleLine(line) { this.#handle(parseNmea(line)); }

  #handle(m) {
    if (!m) return;
    if (m.type === 'ACC') {
      this.lastMotion = performance.now();
      this.dispatchEvent(new CustomEvent('motion', { detail: m }));
      return;
    }
    if (m.type === 'GGA') { this.hdop = m.fix ? m.hdop : null; this.sats = m.sats; return; }
    if (m.type !== 'RMC') return;
    if (!m.valid) { this.status = '已連接，尚未定位（請放在看得到天空的位置）'; return; }
    this.status = `定位中${this.sats ? `，${this.sats} 顆衛星` : ''}`;
    // 精度：HDOP × 約 5 公尺（一般消費級接收器的粗估，推論值；手機 App 送的 HDOP 是 Android 精度 ÷ 5，乘回去就是原值）
    const acc = this.hdop != null ? Math.max(3, this.hdop * 5) : 10;
    this.dispatchEvent(new CustomEvent('position', { detail: { lat: m.lat, lon: m.lon, speed: m.speed, heading: m.speed != null && m.speed > 1 ? m.heading : null, acc } }));
  }

  // 有沒有在收到加速度（手機 App 才有）
  get hasMotion() { return performance.now() - this.lastMotion < 3000; }
}

// 藍牙 SPP 的標準服務 UUID：手機 App 用這個，Chrome 117 以上可在選單直接列出已配對手機的 SPP 服務
export const SPP_UUID = '00001101-0000-1000-8000-00805f9b34fb';

export class SerialGps extends NmeaSource {
  constructor() { super(); this.port = null; this.running = false; }
  static get supported() { return 'serial' in navigator; }

  // 第一次必須在點擊事件裡呼叫（選擇序列埠）；之後可用 reconnect() 自動接回已授權的埠
  async pick() {
    try { this.port = await navigator.serial.requestPort({ allowedBluetoothServiceClassIds: [SPP_UUID] }); }
    catch (e) { if (e.name !== 'TypeError') throw e; this.port = await navigator.serial.requestPort(); } // 舊版不認得這個選項
    return this.port;
  }
  async reconnect() {
    const ports = await navigator.serial.getPorts();
    this.port = ports[0] || null;
    return !!this.port;
  }
  get isBluetooth() { return !!this.port?.getInfo?.().bluetoothServiceClassId; }

  async start(baudRate = 9600) {
    if (this.running) return;
    if (!this.port && !(await this.reconnect())) throw new Error('沒有已授權的序列埠，請先按「連接 USB GPS／藍牙手機」');
    await this.port.open({ baudRate });
    this.running = true;
    this.status = '已連接，等待定位';
    this.#loop();
  }

  async #loop() {
    const dec = new TextDecoder();
    let buf = '';
    while (this.running && this.port?.readable) {
      this.reader = this.port.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await this.reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i); buf = buf.slice(i + 1);
            this.handleLine(line);
          }
          if (buf.length > 4096) buf = '';
        }
      } catch (e) {
        this.status = '讀取錯誤：' + e.message;
        this.dispatchEvent(new CustomEvent('error', { detail: e }));
        // 藍牙斷線後 readable 會變 null，迴圈結束；交給上層重新連線
      } finally { this.reader.releaseLock(); }
    }
    if (this.running) {
      this.running = false;
      try { await this.port?.close(); } catch { /* 忽略 */ }
      this.status = '連線中斷';
      this.dispatchEvent(new CustomEvent('closed'));
    }
  }

  async stop() {
    this.running = false;
    try { await this.reader?.cancel(); } catch { /* 忽略 */ }
    try { await this.port?.close(); } catch { /* 忽略 */ }
    this.status = '未連接';
  }
}
