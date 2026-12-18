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
  return { cams, skipped };
}

async function main() {
  let text;
  if (localCsv) text = await readFile(localCsv, 'utf8');
  else {
    const r = await fetch(CSV_URL, { headers: { 'user-agent': 'dashcam-pwa-data-bot' } });
    if (!r.ok) throw new Error(`下載失敗 HTTP ${r.status}`);
    text = await r.text();
  }
  const { cams, skipped } = convert(text);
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
  console.log(`寫入 ${out}：${cams.length} 筆（略過 ${skipped} 列；不分方向 ${unknownDir} 筆）`);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch(e => { console.error(e.message); process.exit(1); });
