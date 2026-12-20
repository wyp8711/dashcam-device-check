// 用 synth_test.py 產生的裁切畫面測試 app/js/traffic-light.js 的 analyzeCrop。
// 用法：node test_rules.mjs <synth_test.py 的輸出資料夾>
// 倒數秒數的重點是「讀錯」要接近 0；讀不到（abstain）沒關係，App 會用時間自己往下數。
import fs from 'fs';
import path from 'path';
const dir = process.argv[2];
const m = await import(new URL('../../app/js/traffic-light.js', import.meta.url));
const cases = JSON.parse(fs.readFileSync(path.join(dir, 'cases.json')));
const st = { n: 0, color: 0, shape: 0, cdOk: 0, cdNone: 0, cdWrong: 0 };
for (const c of cases) {
  const rgba = new Uint8ClampedArray(fs.readFileSync(path.join(dir, 'cases', c.name + '.rgba')));
  const r = m.analyzeCrop(rgba, c.w, c.h, c.lamp, { minDigit: Math.max(8, 13 * c.k) });
  const got = `${r.color} ${r.lamps.map(l => l.color + '/' + l.shape).join(',')} 倒數=${r.countdown?.value ?? '-'}`;
  if (!c.expect) { console.log('實拍', c.name, '→', got); continue; }
  const e = c.expect; st.n++;
  st.color += r.color === e.color; st.shape += r.lamps.some(l => l.shape === e.shape);
  if (!r.countdown) st.cdNone++; else if (r.countdown.value === e.value) st.cdOk++; else { st.cdWrong++; console.log('讀錯', c.name, e.value, '→', r.countdown.value); }
}
console.log(`合成 ${st.n} 張：燈色 ${st.color}、形狀 ${st.shape}、倒數 正確 ${st.cdOk}／讀不到 ${st.cdNone}／讀錯 ${st.cdWrong}`);
