// 下載警政署「測速執法設置點」CSV（政府資料開放平臺 dataset 7320），轉成 App 用的精簡 JSON。
// 用法：node scripts/build-speedcams.mjs [輸出路徑] [--csv 本機檔案]
// 資料沒變時不改寫檔案（updated 只在內容變動時更新），避免每天產生無意義的 commit。
import { readFile, writeFile } from 'node:fs/promises';

const SOURCE_PAGE = 'https://data.gov.tw/dataset/7320';
const CSV_URL = 'https://opdadm.moi.gov.tw/api/v1/no-auth/resource/api/dataset/EA5E6FCD-B82D-43B7-A5CF-E9893253187E/resource/B13B8ED8-6870-4ACF-9987-65A62BB09D24/download';

const args = process.argv.slice(2);
const out = args.find(a => !a.startsWith('--') && args[args.indexOf(a) - 1] !== '--csv') || 'app/data/speedcams.json';
const localCsv = args.includes('--csv') ? args[args.indexOf('--csv') + 1] : null;

// RFC 4180 CSV 解析（支援引號內的逗號與換行）
export function parseCsv(text) {
  const rows = []; let row = []; let f = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(f); f = ''; rows.push(row); row = [];
    } else f += c;
  }
  if (f || row.length) { row.push(f); rows.push(row); }
  return rows.filter(r => r.some(x => x.trim()));
}

const DIRS = { 東北: 45, 東南: 135, 西南: 225, 西北: 315, 北: 0, 東: 90, 南: 180, 西: 270 };
const D = '(東北|東南|西南|西北|北|東|南|西)';

// 「拍攝方向」→ 車輛行進方向（度，北=0 順時針）；無法確定或雙向時回傳 null（不分方向都提醒）
export function parseHeading(raw) {
  const t = String(raw || '').replace(/\s/g, '').replace(/[（(][^）)]*[）)]/g, '');
  if (!t || /雙向|多向|單向/.test(t)) return null;
  let m;
  if ((m = t.match(new RegExp(`^${D}(?:向|往|至|到)${D}(?:方向)?$`)))) return DIRS[m[2]];
  if ((m = t.match(new RegExp(`^往${D}(?:方向)?$`)))) return DIRS[m[1]];
  if ((m = t.match(/^(北上|南下|東行|西行)(?:方向)?$/))) return { 北上: 0, 南下: 180, 東行: 90, 西行: 270 }[m[1]];
  // 「北向」「南向」這類寫法可能指行車方向也可能指鏡頭朝向，無法確定 → 不分方向
  return null;
}

export function convert(csvText) {
  const rows = parseCsv(csvText.replace(/^\uFEFF/, ''));
  const head = rows[0].map(h => h.trim());
  const col = n => head.indexOf(n);
  const need = ['CityName', 'RegionName', 'Address', 'Longitude', 'Latitude', 'direct', 'limit'];
  for (const n of need) if (col(n) < 0) throw new Error(`CSV 缺少欄位 ${n}，實際欄位：${head.join(',')}`);
  const cams = [];
  let skipped = 0;
  const seen = new Set();
  for (const r of rows.slice(1)) {
    const lat = parseFloat(r[col('Latitude')]), lon = parseFloat(r[col('Longitude')]);
    // 第二列是中文欄名；經緯度不合理（台灣澎金馬範圍外）的也略過
    if (!(lat > 21 && lat < 27 && lon > 116 && lon < 123)) { skipped++; continue; }
    const dir = (r[col('direct')] || '').trim();
    const limitRaw = (r[col('limit')] || '').trim();
    const limit = /^\d+$/.test(limitRaw) ? Number(limitRaw) : null;
    const addr = `${(r[col('CityName')] || '').trim()}${(r[col('Address')] || '').trim()}`;
    const k = `${lat.toFixed(5)},${lon.toFixed(5)},${dir}`;
    if (seen.has(k)) continue;
    seen.add(k);
    cams.push([+lat.toFixed(6), +lon.toFixed(6), limit, parseHeading(dir), addr, /區間/.test(dir) ? 1 : 0]);
  }
  cams.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const fixed = fixFreewayHeadings(cams);
  return { cams, skipped, fixed };
}

// 國道的「北向／南向／東向／西向」是路線方向（北上、南下），不是羅盤方位：
// 例如國道一號汐止段、新竹段、國道三號北部多段的北上車道實際朝東北東，跟「正北」差 60～90 度，
// App 用正北比對行進方向就會把它當成對向車道，整段不提醒。
// 這裡用同一條國道相鄰測速點的公里數推算該路段實際的行車方位：
// 國道的里程從北往南、從西往東增加（國一、國三、國五從北端起算；國二、四、六、八、十、三甲從西端起算），
// 所以「南向／東向」= 里程增加的方向，「北向／西向」= 里程減少的方向。
// 推不出來（附近沒有其他測速點、里程對不上距離）就改成不分方向，寧可多提醒也不漏報。
const R = 6371000;
const rad = d => d * Math.PI / 180;
function dist(a, b) {
  const dLat = rad(b[0] - a[0]), dLon = rad(b[1] - a[1]);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}
function bearing(a, b) {
  const y = Math.sin(rad(b[1] - a[1])) * Math.cos(rad(b[0]));
  const x = Math.cos(rad(a[0])) * Math.sin(rad(b[0])) - Math.sin(rad(a[0])) * Math.cos(rad(b[0])) * Math.cos(rad(b[1] - a[1]));
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}
const angleDiff = (a, b) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };

export function fixFreewayHeadings(cams) {
  const routes = new Map();
  for (const c of cams) {
    const m = String(c[4]).match(/^(國道[^國]+?)國道.*?([\d.]+)\s*公里/);
    if (!m) continue;
    c._route = m[1]; c._km = Number(m[2]);
    if (!routes.has(m[1])) routes.set(m[1], []);
    routes.get(m[1]).push(c);
  }
  let fixed = 0;
  // 地址括號裡明寫「（往東）」之類，卻跟方向欄差 60 度以上（例如台64線地址寫往東、方向欄是南向）→ 資料互相矛盾，改成不分方向
  for (const c of cams) {
    const m = String(c[4]).match(/[（(]往(東|西|南|北)[）)]/);
    if (m && c[3] != null && angleDiff(DIRS[m[1]], c[3]) > 60) { c[3] = null; fixed++; }
  }
  for (const list of routes.values()) {
    for (const c of list) {
      if (![0, 90, 180, 270].includes(c[3])) continue;
      // 最近的相鄰里程（排除同一處的對向相機），且直線距離要跟里程差大致相符，避免里程寫錯
      let best = null;
      for (const o of list) {
        const dk = Math.abs(o._km - c._km);
        if (dk < 0.3 || dk > 8) continue;
        const d = dist(c, o);
        if (d < dk * 1000 * 0.6 || d > dk * 1000 * 1.25) continue;
        if (!best || dk < best.dk) best = { o, dk };
      }
      let h = null;
      if (best) {
        const inc = best.o._km > c._km ? bearing(c, best.o) : bearing(best.o, c); // 里程增加的方位
        h = Math.round(c[3] === 180 || c[3] === 90 ? inc : (inc + 180) % 360);
        if (angleDiff(h, c[3]) > 100) h = null; // 跟標示的方向差太多，資料可疑
      }
      if (h !== c[3]) fixed++;
      c[3] = h;
    }
  }
  for (const c of cams) { delete c._route; delete c._km; }
  return fixed;
}

async function main() {
  let text;
  if (localCsv) text = await readFile(localCsv, 'utf8');
  else {
    const r = await fetch(CSV_URL, { headers: { 'user-agent': 'dashcam-pwa-data-bot' } });
    if (!r.ok) throw new Error(`下載失敗 HTTP ${r.status}`);
    text = await r.text();
  }
  const { cams, skipped, fixed } = convert(text);
  if (cams.length < 100) throw new Error(`只解析到 ${cams.length} 筆，疑似資料異常，不覆寫舊檔`);
  let old = null;
  try { old = JSON.parse(await readFile(out, 'utf8')); } catch { /* 第一次 */ }
  if (old && JSON.stringify(old.cams) === JSON.stringify(cams)) {
    console.log(`資料未變動（${cams.length} 筆），不改寫 ${out}`);
    return;
  }
  const json = { updated: new Date().toISOString(), source: SOURCE_PAGE, count: cams.length, fields: ['lat', 'lon', 'limit', 'heading', 'address', 'section'], cams };
  await writeFile(out, JSON.stringify(json) + '\n');
  const unknownDir = cams.filter(c => c[3] === null).length;
  console.log(`寫入 ${out}：${cams.length} 筆（略過 ${skipped} 列；不分方向 ${unknownDir} 筆；國道方向依里程修正 ${fixed} 筆）`);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch(e => { console.error(e.message); process.exit(1); });
