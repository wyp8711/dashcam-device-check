// 紅綠燈燈號與倒數秒數（第一版：不需要另外訓練的影像規則）
//
// 流程：
//   1. 物件辨識模型（COCO 的 traffic light 類別）先框出紅綠燈。
//   2. 從鏡頭原始畫面裁出框附近的小區域（框的左右各多 3 倍、上下各多 2 倍短邊，倒數計時器通常裝在燈頭旁邊或下方）。
//   3. 找出「亮且有顏色」的像素，連成區塊：
//      - 在框內的區塊 = 燈。依色相判斷紅／黃／綠；依形狀判斷圓燈或箭頭（左轉、直行、右轉）。
//      - 在框外、同為紅或綠、像數字的區塊 = 倒數計時器。用七段顯示器的位置取樣讀出 0–9。
//   4. TrafficLightTracker 把最近約 1.5 秒的結果投票，連續一致才顯示；倒數秒數要兩次讀數對得上
//      （扣掉經過的時間）才採用，之後按時間往下數，直到下一次讀數更新。
//
// 色相依 YP 2026-12-21 夜間畫面實測：綠燈拍起來偏青色（色相約 175–205°），紅燈偏桃紅（約 310–355°）；
// 燈芯常常過曝成白色，所以顏色從燈芯外圈的光暈取。
// 已知限制（推論，待實車驗證）：
//   - 倒數數字在畫面上要約 10 像素高以上才讀得到；720p 鏡頭大約只在 30–50 公尺內。
//   - 白天陽光直射、燈罩反光、紅色煞車燈、紅色招牌可能誤判；所以只在模型框到紅綠燈時才分析。
//   - 箭頭形狀在燈很小（< 10 像素）時分不出來，只回報顏色。
//   - 這是規則式的第一版；蒐集到足夠的畫面後，可換成小型分類器（見 training/traffic_light/README.md）。

export const COLORS = { red: '紅燈', yellow: '黃燈', green: '綠燈' };
export const SHAPES = { circle: '', left: '左轉', straight: '直行', right: '右轉' };

// ---------- 色彩 ----------
// 回傳 [色相 0–360, 飽和度 0–1, 亮度 0–255]
function hsv(r, g, b) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0;
  if (d) {
    if (mx === r) h = ((g - b) / d) % 6;
    else if (mx === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60; if (h < 0) h += 360;
  }
  return [h, mx ? d / mx : 0, mx];
}
export function hueColor(h) {
  if (h >= 295 || h < 18) return 'red';
  if (h >= 18 && h < 65) return 'yellow';
  if (h >= 140 && h < 220) return 'green';
  return null;
}

// ---------- 核心：分析一塊裁切畫面 ----------
// rgba：Uint8ClampedArray（寬 w、高 h），lamp：紅綠燈框在這塊畫面裡的 [x, y, 寬, 高]（像素）
// 回傳 { lamps: [{ color, shape, area, box }], color, countdown: { value, color, digits } | null }
export function analyzeCrop(rgba, w, h, lamp, { minDigit = 8 } = {}) {
  const n = w * h;
  const H = new Float32Array(n), Sa = new Float32Array(n), V = new Uint8Array(n);
  let vmax = 0;
  for (let i = 0; i < n; i++) {
    const [hh, s, v] = hsv(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]);
    H[i] = hh; Sa[i] = s; V[i] = v; if (v > vmax) vmax = v;
  }
  if (vmax < 90) return { lamps: [], color: null, countdown: null };
  // 「亮」：相對門檻（夜間燈很亮、背景很暗；白天整體亮，門檻跟著提高）
  const vt = Math.max(110, vmax * 0.55);
  const lit = new Uint8Array(n);
  for (let i = 0; i < n; i++) if (V[i] >= vt && (Sa[i] >= 0.3 || V[i] >= 235)) lit[i] = 1;

  const comps = components(lit, w, h);
  const [lx, ly, lw, lh] = lamp;
  const inLamp = c => {
    const cx = c.x0 + c.w / 2, cy = c.y0 + c.h / 2;
    return cx >= lx - lw * 0.1 && cx <= lx + lw * 1.1 && cy >= ly - lh * 0.1 && cy <= ly + lh * 1.1;
  };
  const minSide = Math.min(lw, lh);
  const lamps = [], others = [];
  for (const c of comps) {
    c.color = compColor(c, H, Sa, V, w, h);
    if (!c.color) continue;
    if (inLamp(c) && c.area >= Math.max(3, minSide * minSide * 0.02) && lampLike(c, V)) lamps.push(c);
    else if (!inLamp(c)) others.push(c);
  }
  lamps.sort((a, b) => b.area - a.area);
  // 同一個燈頭裡最多同時亮 3 個（例如紅燈＋左轉、直行箭頭）；比最大的小太多的當雜訊
  const keep = lamps.filter(c => c.area >= lamps[0]?.area * 0.15).slice(0, 3);
  for (const c of keep) c.shape = shapeOf(c, lit, w);
  // 主燈號：有紅或黃圓燈就以它為準（紅燈＋綠色箭頭 = 紅燈，但箭頭方向可行）
  const main = keep.find(c => c.color !== 'green' && c.shape === 'circle') || keep.find(c => c.shape === 'circle') || keep[0];

  const countdown = readCountdown(others, lit, w, Math.max(lw, lh), minDigit);
  return {
    lamps: keep.map(c => ({ color: c.color, shape: c.shape, area: c.area, box: [c.x0, c.y0, c.w, c.h] })),
    color: main?.color || null,
    countdown,
  };
}

// 像燈嗎：亮著的燈接近圓形（箭頭約 1.3:1），而且燈芯很亮。
// 排除夜間被車燈照亮的綠色反光標誌（YP 2026-12-21 夜間畫面裡，老師模型把直立的綠白反光牌框成紅綠燈：長寬比 0.5、
// 另一塊平均亮度 162、沒有過曝像素；真正的燈長寬比 0.8–1.0、平均亮度 200 以上、兩成以上像素 ≥ 240）
function lampLike(c, V) {
  if (Math.min(c.w, c.h) < 6) return true; // 太小看不出形狀
  const ar = c.w / c.h;
  if (ar < 0.6 || ar > 1.7) return false;
  let sum = 0, hi = 0;
  for (const p of c.px) { sum += V[p]; if (V[p] >= 240) hi++; }
  return sum / c.area >= 185 || hi / c.area >= 0.05;
}

// 4 連通區塊
function components(mask, w, h) {
  const lab = new Int32Array(w * h), out = [], stack = [];
  let id = 0;
  for (let s = 0; s < w * h; s++) {
    if (!mask[s] || lab[s]) continue;
    id++;
    const c = { id, x0: w, y0: h, x1: 0, y1: 0, area: 0, sx: 0, sy: 0, px: [] };
    stack.push(s); lab[s] = id;
    while (stack.length) {
      const p = stack.pop(), x = p % w, y = (p - x) / w;
      c.area++; c.sx += x; c.sy += y; c.px.push(p);
      if (x < c.x0) c.x0 = x; if (x > c.x1) c.x1 = x; if (y < c.y0) c.y0 = y; if (y > c.y1) c.y1 = y;
      if (x > 0 && mask[p - 1] && !lab[p - 1]) { lab[p - 1] = id; stack.push(p - 1); }
      if (x < w - 1 && mask[p + 1] && !lab[p + 1]) { lab[p + 1] = id; stack.push(p + 1); }
      if (y > 0 && mask[p - w] && !lab[p - w]) { lab[p - w] = id; stack.push(p - w); }
      if (y < h - 1 && mask[p + w] && !lab[p + w]) { lab[p + w] = id; stack.push(p + w); }
    }
    c.w = c.x1 - c.x0 + 1; c.h = c.y1 - c.y0 + 1; c.cx = c.sx / c.area; c.cy = c.sy / c.area;
    out.push(c);
  }
  return out;
}

// 區塊顏色：區塊本身與外圍 2 像素內、夠飽和的像素投票（燈芯過曝成白色時靠光暈）
function compColor(c, H, Sa, V, w, h) {
  const vote = { red: 0, yellow: 0, green: 0 };
  let total = 0;
  const x0 = Math.max(0, c.x0 - 2), x1 = Math.min(w - 1, c.x1 + 2), y0 = Math.max(0, c.y0 - 2), y1 = Math.min(h - 1, c.y1 + 2);
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    const i = y * w + x;
    if (Sa[i] < 0.3 || V[i] < 70) continue;
    const k = hueColor(H[i]);
    const wgt = Sa[i] * V[i];
    total += wgt;
    if (k) vote[k] += wgt;
  }
  if (!total) return null;
  const best = Object.entries(vote).sort((a, b) => b[1] - a[1])[0];
  return best[1] / total >= 0.55 ? best[0] : null;
}

// 形狀：圓燈的填滿率約 0.7 以上。箭頭較空：箭頭（三角形）最寬的地方在指向的那一側，箭桿較窄。
// 先看外框長寬比決定水平或垂直，再看最寬的那一列／行落在哪一半。
function shapeOf(c, mask, w) {
  if (Math.min(c.w, c.h) < 9) return 'circle'; // 太小分不出來，當圓燈
  if (c.area / (c.w * c.h) >= 0.68) return 'circle';
  const rowW = new Array(c.h).fill(0), colH = new Array(c.w).fill(0);
  for (const p of c.px) { const x = p % w, y = (p - x) / w; rowW[y - c.y0]++; colH[x - c.x0]++; }
  // 最寬處位置（0–1）與「最寬 / 中位數」的比值（箭頭明顯 > 1.4，圓形接近 1.2）
  const peak = a => {
    const sm = a.map((v, i) => (a[i - 1] ?? v) + v + (a[i + 1] ?? v));
    const mx = Math.max(...sm), at = sm.indexOf(mx);
    const sorted = [...sm].sort((x, y) => x - y), med = sorted[sorted.length >> 1] || 1;
    return { pos: (at + 0.5) / a.length, ratio: mx / med };
  };
  const ar = c.w / c.h, pc = peak(colH), pr = peak(rowW);
  const horiz = ar > 1.15 ? true : ar < 0.87 ? false : pc.ratio >= pr.ratio;
  const p = horiz ? pc : pr;
  if (p.ratio < 1.3 || Math.abs(p.pos - 0.5) < 0.06) return 'circle';
  if (horiz) return p.pos < 0.5 ? 'left' : 'right';
  return p.pos < 0.5 ? 'straight' : 'circle'; // 臺灣沒有向下箭頭
}

// ---------- 倒數數字 ----------
// 七段顯示器：a 上、b 右上、c 右下、d 下、e 左下、f 左上、g 中
// 取樣區只取每一段的中段，避開轉角（點矩陣 LED 的轉角點會被兩段共用，例如把 5 看成 9）
const SEG = {
  a: [0.3, 0.0, 0.7, 0.18], b: [0.68, 0.15, 1.0, 0.38], c: [0.68, 0.62, 1.0, 0.85], d: [0.3, 0.82, 0.7, 1.0],
  e: [0.0, 0.62, 0.32, 0.85], f: [0.0, 0.15, 0.32, 0.38], g: [0.3, 0.41, 0.7, 0.59],
};
const DIGITS = {
  abcdef: 0, bc: 1, abdeg: 2, abcdg: 3, bcfg: 4, acdfg: 5, acdefg: 6, abc: 7, abcdefg: 8, abcdfg: 9,
  abcf: 7, // 有些計時器的 7 多一畫
};

export function readDigit(mask, w, b) {
  const [x0, y0, bw, bh] = b;
  if (bw / bh < 0.38) { // 細長 = 1，但要真的是一條亮的直線
    let s = 0;
    for (let y = y0; y < y0 + bh; y++) for (let x = x0; x < x0 + bw; x++) s += mask[y * w + x] ? 1 : 0;
    return s / (bw * bh) >= 0.5 ? { d: 1 } : null;
  }
  let on = '';
  for (const [k, r] of Object.entries(SEG)) {
    const ax = Math.floor(x0 + r[0] * bw), bx = Math.max(ax + 1, Math.ceil(x0 + r[2] * bw));
    const ay = Math.floor(y0 + r[1] * bh), by = Math.max(ay + 1, Math.ceil(y0 + r[3] * bh));
    let s = 0, t = 0;
    for (let y = ay; y < by; y++) for (let x = ax; x < bx; x++) { s += mask[y * w + x] ? 1 : 0; t++; }
    const f = s / t;
    if (f >= 0.45) on += k;
    else if (f > 0.2) return null; // 半亮半暗：不確定就不讀
  }
  // 只接受完全吻合：0–9 之間很多只差一段（5/6/9/8、0/8、1/7），容錯反而會讀錯；讀不到就不顯示秒數
  return DIGITS[on] !== undefined ? { d: DIGITS[on] } : null;
}

// 在燈框外面找排成一列、高度相近、同顏色的數字。
// 點矩陣 LED 的每個點會各自成一塊，所以先把紅／綠色的亮點畫到另一張遮罩、膨脹幾個像素把點連起來，再找字。
// 一列裡只要有一個字讀不出來就整個放棄（寧可不顯示，也不要少讀一位變成錯的秒數）。
function readCountdown(comps, lit, w, lampSize, minDigit) {
  const h = lit.length / w;
  const src = new Uint8Array(w * h);
  let any = false;
  for (const c of comps) {
    if ((c.color !== 'red' && c.color !== 'green') || c.area < 2) continue;
    const v = c.color === 'red' ? 1 : 2;
    for (const p of c.px) src[p] = v;
    any = true;
  }
  if (!any) return null;
  const r = 1; // 裁切時已把燈框短邊放大到約 32 像素，數字約 20–40 像素高，膨脹 1 像素足以連起 LED 點
  const dil = dilate(src, w, h, r);
  const glyphs = components(dil, w, h).map(g => {
    let red = 0, green = 0;
    for (const p of g.px) { if (src[p] === 1) red++; else if (src[p] === 2) green++; }
    // 膨脹讓外框各邊多了 r 像素，縮回來
    const x0 = g.x0 + r, y0 = g.y0 + r, x1 = g.x1 - r, y1 = g.y1 - r;
    return { x0, y0, x1, y1, w: x1 - x0 + 1, h: y1 - y0 + 1, color: red >= green ? 'red' : 'green', touch: g.x0 === 0 || g.y0 === 0 || g.x1 === w - 1 || g.y1 === h - 1 };
  }).filter(g => g.w > 0 && g.h > 0);
  // 數字高度：至少 minDigit 像素、不超過燈框的 2.5 倍；碰到裁切邊緣的不算（多半是旁邊另一顆燈被切到一半）
  const digits = glyphs.filter(g => !g.touch && g.h >= minDigit && g.h <= lampSize * 2.5 && g.w / g.h <= 0.85);
  if (!digits.length) return null;
  // 找一列：以最高的字為基準，同高度（±25%）、同顏色、垂直重疊、間距不超過字高
  digits.sort((a, b) => b.h - a.h);
  const ref = digits[0];
  const row = glyphs.filter(g => g.color === ref.color && Math.abs(g.h - ref.h) <= ref.h * 0.25 && overlapY(g, ref) > 0.6).sort((a, b) => a.x0 - b.x0);
  const at = row.indexOf(ref);
  let i0 = at, i1 = at;
  while (i0 > 0 && row[i0].x0 - row[i0 - 1].x1 <= ref.h * 0.8) i0--;
  while (i1 < row.length - 1 && row[i1 + 1].x0 - row[i1].x1 <= ref.h * 0.8) i1++;
  const line = row.slice(i0, i1 + 1);
  if (line.length > 3 || line.some(g => g.touch || g.w / g.h > 0.85)) return null;
  // 同一列左右還有同顏色、沒被當成數字的亮點（例如斷掉的 1）→ 可能少讀一位，放棄
  const lx0 = line[0].x0 - ref.h * 0.8, lx1 = line.at(-1).x1 + ref.h * 0.8;
  if (glyphs.some(g => !line.includes(g) && g.color === ref.color && g.x1 >= lx0 && g.x0 <= lx1 && overlapY(g, ref) > 0.3)) return null;
  let s = '';
  for (const g of line) {
    const d = readDigit(dil, w, [g.x0, g.y0, g.w, g.h]);
    if (!d) return null;
    s += d.d;
  }
  const value = Number(s);
  if (!(value >= 0 && value <= 199)) return null;
  return { value, color: ref.color, digits: line.length, height: ref.h };
}
function dilate(m, w, h, r) {
  const t = new Uint8Array(w * h), o = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let v = 0;
    for (let k = Math.max(0, x - r); k <= Math.min(w - 1, x + r) && !v; k++) v = m[y * w + k] ? 1 : 0;
    t[y * w + x] = v;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let v = 0;
    for (let k = Math.max(0, y - r); k <= Math.min(h - 1, y + r) && !v; k++) v = t[k * w + x];
    o[y * w + x] = v;
  }
  return o;
}
function overlapY(a, b) { const t = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) + 1; return t / Math.min(a.h, b.h); }
function merge(g, c) {
  g.x0 = Math.min(g.x0, c.x0); g.y0 = Math.min(g.y0, c.y0); g.x1 = Math.max(g.x1, c.x1); g.y1 = Math.max(g.y1, c.y1);
  g.w = g.x1 - g.x0 + 1; g.h = g.y1 - g.y0 + 1; g.area += c.area;
}

// ---------- 從影片畫面裁切並分析 ----------
const MAX_CROP = 256;
const MIN_DIGIT_SRC = 13; // 裁切後最長邊（像素）；燈框很大時縮小，省時間
let cv = null, cg = null;
export function analyzeVideo(video, det) {
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw) return null;
  const [bx, by, bw, bh] = [det.box[0] * vw, det.box[1] * vh, det.box[2] * vw, det.box[3] * vh];
  if (bw < 3 || bh < 3) return null;
  // 倒數計時器裝在燈頭旁邊或下方，大小與燈頭短邊相近：左右各多 3 倍、上下各多 2 倍短邊
  const m = Math.min(bw, bh);
  const sx = Math.max(0, Math.floor(bx - m * 3)), sy = Math.max(0, Math.floor(by - m * 2));
  const ex = Math.min(vw, Math.ceil(bx + bw + m * 3)), ey = Math.min(vh, Math.ceil(by + bh + m * 2));
  const sw = ex - sx, sh = ey - sy;
  // 小燈放大到燈框短邊約 32 像素（最多 3 倍），大燈縮到 MAX_CROP
  let k = Math.min(3, Math.max(1, 32 / m));
  k = Math.min(k, MAX_CROP / Math.max(sw, sh));
  const dw = Math.max(1, Math.round(sw * k)), dh = Math.max(1, Math.round(sh * k));
  cv ??= new OffscreenCanvas(dw, dh);
  if (cv.width < dw || cv.height < dh) { cv.width = Math.max(cv.width, dw); cv.height = Math.max(cv.height, dh); cg = null; }
  cg ??= cv.getContext('2d', { willReadFrequently: true });
  cg.imageSmoothingEnabled = true;
  cg.drawImage(video, sx, sy, sw, sh, 0, 0, dw, dh);
  const img = cg.getImageData(0, 0, dw, dh);
  // 數字在原始畫面要有 MIN_DIGIT_SRC 像素高才讀（放大後的小字常被讀成殘缺的 1、7）
  const r = analyzeCrop(img.data, dw, dh, [(bx - sx) * k, (by - sy) * k, bw * k, bh * k], { minDigit: Math.max(8, MIN_DIGIT_SRC * k) });
  r.det = det;
  return r;
}

// ---------- 時間上的穩定化 ----------
const WINDOW = 1500;
export class TrafficLightTracker {
  constructor() { this.reset(); }
  reset() { this.hist = []; this.cd = null; this.reads = []; this.state = null; this.since = 0; this.prevSince = 0; this.lastSeen = 0; }

  // results：這一次辨識所有紅綠燈的分析結果。挑一個「主要」紅綠燈：在畫面中間 70% 寬度內、最大的那個
  update(results, now = Date.now()) {
    const valid = results.filter(r => r && r.color);
    const center = valid.filter(r => r.det.box[0] + r.det.box[2] / 2 > 0.15 && r.det.box[0] + r.det.box[2] / 2 < 0.85);
    const pick = (center.length ? center : valid).sort((a, b) => b.det.box[2] * b.det.box[3] - a.det.box[2] * a.det.box[3])[0];
    this.hist.push({ t: now, color: pick?.color || null, arrows: pick ? pick.lamps.filter(l => l.shape !== 'circle' && l.color === 'green').map(l => l.shape) : [] });
    this.hist = this.hist.filter(x => now - x.t < WINDOW);
    if (pick) this.lastSeen = now;

    // 燈號：視窗內至少 2 次（或一半以上）同一個顏色
    const cnt = {};
    for (const x of this.hist) if (x.color) cnt[x.color] = (cnt[x.color] || 0) + 1;
    const top = Object.entries(cnt).sort((a, b) => b[1] - a[1])[0];
    const need = Math.max(2, Math.ceil(this.hist.length * 0.5));
    const color = top && top[1] >= need ? top[0] : (now - this.lastSeen < 2500 ? this.state?.color ?? null : null);
    const prev = this.state?.color ?? null;
    if (color !== prev) this.since = now;
    // 箭頭：視窗內出現過一半以上
    const arrowCnt = {};
    for (const x of this.hist) for (const a of new Set(x.arrows)) arrowCnt[a] = (arrowCnt[a] || 0) + 1;
    const arrows = Object.entries(arrowCnt).filter(([, n]) => n >= need).map(([a]) => a);

    // 倒數：讀數要和目前的倒數吻合（扣掉經過時間，相差 1.5 秒內）才更新；
    // 和目前倒數對不上（或還沒有倒數）時，要最近 2 秒內另外至少 2 次讀數彼此吻合才換成新的數字，避免偶爾讀錯一次就跳號
    if (color !== prev) { this.cd = null; this.reads = []; }
    const c = pick?.countdown;
    // 單獨一個「0」或「1」只在已經在倒數時才接受（避免把細長的燈光、桿子看成 1）
    if (c && (c.value > 1 || this.cd)) {
      const fits = (x, v, t) => x.color === c.color && Math.abs((x.v - (t - x.t) / 1000) - v) <= 1.5;
      if (this.cd && fits(this.cd, c.value, now)) { this.cd = { v: c.value, t: now, color: c.color }; this.reads = []; }
      else {
        this.reads = this.reads.filter(x => now - x.t < 2000);
        if (this.reads.filter(x => fits(x, c.value, now)).length >= 2) { this.cd = { v: c.value, t: now, color: c.color }; this.reads = []; }
        else this.reads.push({ t: now, v: c.value, color: c.color });
      }
    }
    let countdown = null;
    if (this.cd) {
      const left = this.cd.v - (now - this.cd.t) / 1000;
      // 沒有新讀數超過 3 秒、或已經數到 0 以下 1 秒、或顏色不一致就不顯示
      if (now - this.cd.t < 3000 && left > -1 && (!color || this.cd.color === color || this.cd.color === 'green' && color === 'yellow')) countdown = Math.max(0, Math.ceil(left));
      else if (now - this.cd.t >= 3000) this.cd = null;
    }
    // changed：燈號改變時附上前一個燈號與它維持了多久（例如停等紅燈後轉綠燈的提醒）
    const changed = color !== prev ? { from: prev, to: color, held: now - (this.prevSince || now) } : null;
    if (color !== prev) this.prevSince = now;
    this.state = color ? { color, arrows, countdown, since: this.since, changed } : null;
    return this.state;
  }
}

export function describe(s) {
  if (!s) return '';
  const arrows = s.arrows?.length ? `＋${s.arrows.map(a => SHAPES[a]).join('、')}箭頭` : '';
  return `${COLORS[s.color]}${arrows}${s.countdown != null ? ` ${s.countdown} 秒` : ''}`;
}
