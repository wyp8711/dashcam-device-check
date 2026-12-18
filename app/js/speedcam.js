// 測速照相點：載入 data/speedcams.json（Service Worker 會快取，離線沿用上次的資料），
// 依 GPS 位置、行進方向找出前方的測速點。
// JSON 格式見 scripts/build-speedcams.mjs：cams = [[lat, lon, limit|null, heading|null, 地址, 區間測速?1:0], …]

const R = 6371000;
const rad = d => d * Math.PI / 180;
export function distance(a, b) {
  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}
export function bearing(a, b) {
  const y = Math.sin(rad(b.lon - a.lon)) * Math.cos(rad(b.lat));
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lon - a.lon));
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}
export const angleDiff = (a, b) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };

const CELL = 0.02; // 約 2 公里的格子
const key = (lat, lon) => `${Math.floor(lat / CELL)},${Math.floor(lon / CELL)}`;

export class SpeedCams {
  constructor() {
    this.cams = [];
    this.grid = new Map();
    this.meta = null;
    this.alerted = new Map(); // index -> 時間
  }

  async load(url = 'data/speedcams.json') {
    const r = await fetch(url, { cache: 'no-cache' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    this.meta = { updated: j.updated, count: j.cams.length, source: j.source, fromCache: r.headers.get('x-dashcam-cache') === '1' };
    this.cams = j.cams.map(([lat, lon, limit, heading, addr, section], i) => ({ i, lat, lon, limit, heading, addr, section: !!section }));
    this.grid.clear();
    for (const c of this.cams) {
      const k = key(c.lat, c.lon);
      if (!this.grid.has(k)) this.grid.set(k, []);
      this.grid.get(k).push(c);
    }
    return this.meta;
  }

  near(pos) {
    const out = [];
    const la = Math.floor(pos.lat / CELL), lo = Math.floor(pos.lon / CELL);
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
      const g = this.grid.get(`${la + a},${lo + b}`);
      if (g) out.push(...g);
    }
    return out;
  }

  // pos: {lat, lon, heading|null, speed(m/s)|null}
  // 回傳 { ahead: 最近的前方測速點或 null, alerts: 這次要發出的提醒 }
  check(pos, now = Date.now()) {
    const speed = pos.speed ?? 0;
    const alertDist = Math.min(800, Math.max(300, speed * 25)); // 約 25 秒前提醒
    const headingKnown = pos.heading != null && speed > 2;
    let ahead = null;
    const alerts = [];
    for (const c of this.near(pos)) {
      const d = distance(pos, c);
      if (d > 1500) { if (this.alerted.has(c.i) && now - this.alerted.get(c.i) > 60e3) this.alerted.delete(c.i); continue; }
      if (headingKnown) {
        if (angleDiff(bearing(pos, c), pos.heading) > 35 && d > 40) continue; // 不在前方
        if (c.heading != null && angleDiff(c.heading, pos.heading) > 60) continue; // 拍的是對向車道
      } else if (d > 300) continue;
      const item = { cam: c, distance: d };
      if (!ahead || d < ahead.distance) ahead = item;
      if (d <= alertDist && !this.alerted.has(c.i)) {
        this.alerted.set(c.i, now);
        alerts.push(item);
      }
    }
    // 開過頭 10 分鐘後可再次提醒（例如繞回來）
    for (const [i, t] of this.alerted) if (now - t > 600e3) this.alerted.delete(i);
    return { ahead, alerts, alertDist };
  }
}

// 用前後兩點算行進方向（GPS 沒給 heading 時）
export class HeadingTracker {
  constructor() { this.prev = null; this.heading = null; }
  update(p) {
    if (p.heading != null && !Number.isNaN(p.heading) && (p.speed ?? 0) > 1) { this.heading = p.heading; this.prev = p; return this.heading; }
    if (!this.prev) { this.prev = p; return this.heading; }
    if (distance(this.prev, p) >= 8) { this.heading = bearing(this.prev, p); this.prev = p; }
    return this.heading;
  }
}
