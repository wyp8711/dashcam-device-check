// 行車感測紀錄：GPS 與加速度。錄影時持續累積，每存一段日常影片就把同一段時間的紀錄
// 另存成同名的 _sensors.json（事故錄影則併進 _info.json）。沒有某種感測器就不記那一種。
//
// 時間一律用 performance.now() 的微秒（和影片的 timestamp 相同），輸出時換成「相對影片開頭的毫秒」與 ISO 時間。

const ACC_STEP_US = 100_000; // 加速度每 0.1 秒存一筆（該 0.1 秒內的峰值 g，與當下 x/y/z）

export class SensorLog {
  constructor(keepUs = 40 * 60e6) {
    this.keepUs = keepUs;
    this.gps = [];   // { t, lat, lon, speed(m/s), heading, acc(m) }
    this.accel = []; // { t, g, ax, ay, az, src }
    this.bin = null; // 正在累積的 0.1 秒
  }

  addGps(p) {
    this.gps.push({ t: p.t, lat: p.lat, lon: p.lon, speed: p.speed, heading: p.heading, acc: p.acc, src: p.src });
    this.#trim(this.gps, p.t);
  }

  // g：扣掉重力後的合成加速度（g）；ax..az：m/s²（可省略）；src：'device' 或 'phone'
  addAccel(g, { ax = null, ay = null, az = null, src = 'device' } = {}, t = Math.round(performance.now() * 1000)) {
    const b = this.bin;
    if (b && t - b.t < ACC_STEP_US && b.src === src) {
      if (g > b.g) Object.assign(b, { g, ax, ay, az });
      return;
    }
    if (b) this.accel.push(b);
    this.bin = { t, g, ax, ay, az, src };
    this.#trim(this.accel, t);
  }

  #trim(arr, now) {
    let i = 0;
    while (i < arr.length && arr[i].t < now - this.keepUs) i++;
    if (i) arr.splice(0, i);
  }

  #range(arr, fromUs, toUs) {
    return arr.filter(p => p.t >= fromUs && p.t <= toUs);
  }

  // 取出一段時間的紀錄；沒有任何資料時回傳 null
  slice(fromUs, toUs) {
    const acc = this.#range(this.bin ? [...this.accel, this.bin] : this.accel, fromUs, toUs);
    const gps = this.#range(this.gps, fromUs - 2e6, toUs);
    if (!acc.length && !gps.length) return null;
    const ms = t => Math.round((t - fromUs) / 1000);
    const iso = t => new Date(performance.timeOrigin + t / 1000).toISOString();
    const r = v => (v == null || Number.isNaN(v) ? null : v);
    const out = { start: iso(fromUs), end: iso(toUs) };
    if (gps.length) {
      out.gps = {
        fields: ['ms', 'time', 'lat', 'lon', 'kmh', 'heading', 'accuracy_m', 'source'],
        rows: gps.map(p => [ms(p.t), iso(p.t), +p.lat.toFixed(6), +p.lon.toFixed(6),
          p.speed != null && !Number.isNaN(p.speed) ? +(p.speed * 3.6).toFixed(1) : null,
          p.heading != null && !Number.isNaN(p.heading) ? Math.round(p.heading) : null,
          p.acc != null ? Math.round(p.acc) : null, p.src ?? null]),
      };
    }
    if (acc.length) {
      const peak = acc.reduce((m, a) => (a.g > m.g ? a : m), acc[0]);
      out.accel = {
        note: '每 0.1 秒一筆；g 為該 0.1 秒內扣除重力後的合成加速度峰值，ax/ay/az 為峰值當下各軸（m/s²，裝置座標）',
        peak_g: +peak.g.toFixed(3), peak_ms: ms(peak.t),
        fields: ['ms', 'g', 'ax', 'ay', 'az', 'source'],
        rows: acc.map(a => [ms(a.t), +a.g.toFixed(3), r(a.ax) != null ? +a.ax.toFixed(2) : null,
          r(a.ay) != null ? +a.ay.toFixed(2) : null, r(a.az) != null ? +a.az.toFixed(2) : null, a.src]),
      };
    }
    return out;
  }
}
