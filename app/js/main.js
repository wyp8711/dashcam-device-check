import { Store, canPickFolder, storageEstimate } from './storage.js';
import { Recorder, QUALITY } from './recorder.js';
import { SpeedCams, HeadingTracker, distance } from './speedcam.js';
import { unlockAudio, notify, voiceInfo } from './alerts.js';
import { Detector, LABELS, customModelInfo, importCustomModel, removeCustomModel } from './detect.js';
import { VisionAlerts } from './fusion.js';
import { Collector } from './collect.js';
import { analyzeVideo, TrafficLightTracker, describe as describeLight } from './traffic-light.js';
import { SerialGps } from './serial-gps.js';
import { PhoneLink } from './phone-link.js';
import { makeZip } from './zip.js';
import { SensorLog } from './sensor-log.js';

const VERSION = '2026-12-21.1';
const $ = s => document.querySelector(s);
const GB = 1024 ** 3;
const fmtBytes = b => b >= GB ? (b / GB).toFixed(2) + ' GB' : (b / 1024 ** 2).toFixed(1) + ' MB';

// ---------- 設定 ----------
const DEFAULTS = {
  cameraId: '', eventQuality: 'max', dailyWidth: 320, dailyFps: 15, segmentMinutes: 3, preSeconds: 10,
  eventPartMinutes: 1, gThreshold: 2, storage: 'opfs', dailyQuotaGB: 2, eventQuotaGB: 4,
  alertMode: 'voice', speedWarn: true, aiMode: 'auto', aiBoxes: true,
  visionAlerts: true, collect: false, datasetQuotaGB: 2, gpsSource: 'browser', gpsBaud: 9600,
  phoneAddr: '', phoneKey: '', logSensors: true, tlRecog: true, tlGreenAlert: false,
};
const NUMERIC = ['gpsBaud', 'dailyWidth', 'dailyFps', 'segmentMinutes', 'preSeconds', 'gThreshold', 'dailyQuotaGB', 'eventQuotaGB', 'datasetQuotaGB'];
let S = { ...DEFAULTS, ...JSON.parse(localStorage.getItem('dashcam.settings') || '{}') };
const derived = () => ({ ...S, dailyQuotaBytes: S.dailyQuotaGB * GB, eventQuotaBytes: S.eventQuotaGB * GB });
function saveSettings() { localStorage.setItem('dashcam.settings', JSON.stringify(S)); }

const form = $('#settingsForm');
const qSel = form.querySelector('[name=eventQuality]');
for (const [k, v] of Object.entries(QUALITY)) qSel.add(new Option(v.label, k));
if (!canPickFolder) {
  form.querySelector('[name=storage] option[value=dir]').disabled = true;
  if (S.storage === 'dir') S.storage = 'opfs';
}
function fillForm() {
  for (const el of form.querySelectorAll('[name]')) {
    if (el.type === 'checkbox') el.checked = !!S[el.name];
    else el.value = String(S[el.name]);
  }
  $('#btnPickFolder').hidden = S.storage !== 'dir';
}
form.addEventListener('change', async e => {
  const el = e.target;
  if (!el.name) return;
  S[el.name] = el.type === 'checkbox' ? el.checked : NUMERIC.includes(el.name) ? Number(el.value) : el.value;
  saveSettings();
  if (el.name === 'storage') {
    $('#btnPickFolder').hidden = S.storage !== 'dir';
    await openStore(true);
  }
  if (rec.running && ['cameraId', 'eventQuality', 'dailyWidth', 'dailyFps', 'segmentMinutes', 'preSeconds'].includes(el.name)) {
    showMsg('畫質相關的設定會在下次開始錄影時生效。');
  }
  if (el.name === 'aiMode' && rec.running) {
    detector.stop(); clearBoxes();
    if (S.aiMode !== 'off') startDetector();
  }
  if (el.name === 'aiBoxes' || el.name === 'tlRecog') clearBoxes();
  if (el.name === 'collect' || el.name === 'datasetQuotaGB') syncCollect();
  if (['gpsSource', 'gpsBaud', 'phoneAddr', 'phoneKey'].includes(el.name)) restartGps();
  rec.settings = derived();
  refreshQuota();
});

// ---------- 訊息 ----------
function showMsg(t, err = false) {
  const m = $('#msg');
  m.textContent = t; m.className = 'msg' + (err ? ' err' : '');
  clearTimeout(showMsg.t);
  if (t) showMsg.t = setTimeout(() => { m.textContent = ''; }, err ? 15000 : 6000);
}

// ---------- 儲存 ----------
const store = new Store();
async function openStore(fromClick = false) {
  try {
    if (S.storage === 'dir' && !fromClick) {
      // 重新取得資料夾權限需要點擊，先用 OPFS 顯示，開始錄影時再切換
      await store.open('opfs');
    } else {
      await store.open(S.storage);
    }
  } catch (e) {
    showMsg(e.message, true);
    S.storage = 'opfs'; saveSettings(); fillForm();
    await store.open('opfs');
  }
  $('#storageHint').textContent = `目前記錄區：${store.label}` + (canPickFolder ? '。只能選一個資料夾，日常與事故影像會分別放在其中的 daily／event 子資料夾。' : '。這個瀏覽器不能選資料夾（例如 iPhone）。');
  $('#streamHint').textContent = store.canStream ? '' : '⚠ 這個瀏覽器不能邊錄邊寫檔，整段日常影片會先放在記憶體：320 寬 15fps 的 30 分鐘約 65MB，解析度或幀率調高時建議片段改短（例如 1280 寬 30 分鐘約 450MB，手機可能因記憶體不足而重新載入）。';
  refreshQuota(); renderFiles();
}
$('#btnPickFolder').addEventListener('click', async () => {
  try { await store.pickFolder(); await openStore(true); } catch (e) { if (e.name !== 'AbortError') showMsg(e.message, true); }
});

async function refreshQuota() {
  const est = await storageEstimate();
  const d = store.used('daily'), ev = store.used('event');
  let t = `已用：日常 ${fmtBytes(d)} / ${S.dailyQuotaGB} GB，事故 ${fmtBytes(ev)} / ${S.eventQuotaGB} GB。`;
  if (store.backend === 'opfs' && est) {
    t += ` 瀏覽器可用空間約 ${fmtBytes(est.quota - est.usage)}。`;
    if ((S.dailyQuotaGB + S.eventQuotaGB) * GB > est.quota) t += ' ⚠ 兩個配額加起來超過瀏覽器給的空間。';
  }
  $('#quotaInfo').textContent = t;
}

// ---------- 影片清單 ----------
// 可勾選多個檔案（全選、依日期與類型篩選、Shift 連選）後一次複製到資料夾、打包 ZIP、逐一下載、分享或刪除。
let fileKind = 'event';
const selected = new Set();   // 目前分頁勾選的檔名
let lastClicked = null;       // Shift 連選的起點
let bulkAbort = null;         // 進行中的批次作業
const MAX_ROWS = 500;
const dateOf = name => { const m = name.match(/(\d{4})(\d{2})(\d{2})/); return m ? `${m[1]}-${m[2]}-${m[3]}` : ''; };
const extOf = name => (name.match(/\.[^.]+$/)?.[0] ?? '').toLowerCase();
const mimeOf = name => name.endsWith('.json') ? 'application/json' : name.endsWith('.jpg') ? 'image/jpeg' : 'video/mp4';

document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => {
  if (bulkAbort) return;
  fileKind = b.dataset.kind;
  selected.clear(); lastClicked = null;
  $('#fltDate').value = ''; $('#fltType').value = '';
  document.querySelectorAll('.tabs button').forEach(x => x.classList.toggle('sel', x === b));
  renderFiles();
}));
$('#fltDate').addEventListener('change', renderFiles);
$('#fltType').addEventListener('change', renderFiles);

function filteredFiles() {
  const d = $('#fltDate').value, t = $('#fltType').value;
  return store.list(fileKind).filter(f => (!d || dateOf(f.name) === d) && (!t || extOf(f.name) === t));
}
function selectedFiles() {
  return store.list(fileKind).filter(f => selected.has(f.name));
}

function renderFiles() {
  const all = store.list(fileKind);
  const quota = fileKind === 'daily' ? S.dailyQuotaGB : fileKind === 'dataset' ? S.datasetQuotaGB : S.eventQuotaGB;
  const used = store.used(fileKind);
  $('#fileUsage').innerHTML = `${all.length} 個檔案，${fmtBytes(used)} / ${quota} GB<div class="bar"><i style="width:${Math.min(100, used / (quota * GB) * 100)}%"></i></div>`;

  // 已被刪除（例如循環錄影）的檔案從勾選中移除
  const names = new Set(all.map(f => f.name));
  for (const n of [...selected]) if (!names.has(n)) selected.delete(n);

  // 日期選單（保留目前選擇）
  const dSel = $('#fltDate'), dVal = dSel.value;
  const counts = new Map();
  for (const f of all) { const d = dateOf(f.name) || '其他'; counts.set(d, (counts.get(d) || 0) + 1); }
  dSel.innerHTML = '';
  dSel.add(new Option('全部日期', ''));
  for (const [d, n] of counts) if (d !== '其他') dSel.add(new Option(`${d}（${n}）`, d));
  dSel.value = counts.has(dVal) ? dVal : '';

  const list = filteredFiles();
  const tb = $('#fileTable');
  tb.innerHTML = '';
  list.slice(0, MAX_ROWS).forEach((f, i) => {
    const tr = tb.insertRow();
    const c = tr.insertCell(); c.className = 'chk';
    const cb = Object.assign(document.createElement('input'), { type: 'checkbox', checked: selected.has(f.name) });
    cb.setAttribute('aria-label', '勾選 ' + f.name);
    cb.addEventListener('click', e => {
      if (e.shiftKey && lastClicked != null) {
        const [a, b] = [Math.min(lastClicked, i), Math.max(lastClicked, i)];
        for (const g of list.slice(a, b + 1)) cb.checked ? selected.add(g.name) : selected.delete(g.name);
        lastClicked = i; renderFiles(); return;
      }
      cb.checked ? selected.add(f.name) : selected.delete(f.name);
      lastClicked = i; updateSelInfo();
    });
    c.append(cb);
    tr.insertCell().textContent = f.name;
    tr.insertCell().textContent = fmtBytes(f.size);
    const a = tr.insertCell(); a.className = 'act';
    const mk = (t, fn) => { const b = document.createElement('button'); b.textContent = t; b.onclick = fn; a.append(b); };
    mk('下載', () => downloadOne(f.name));
    mk('刪除', async () => {
      if (!confirm(`刪除 ${f.name}？`)) return;
      await store.remove(fileKind, f.name); selected.delete(f.name); renderFiles(); refreshQuota();
    });
  });
  $('#fileMore').textContent = list.length > MAX_ROWS ? `只列出最新的 ${MAX_ROWS} 個；「全選」會選取篩選後的全部 ${list.length} 個。` : '';
  updateSelInfo();
}

function updateSelInfo() {
  const list = filteredFiles();
  const sel = selectedFiles();
  const inView = list.filter(f => selected.has(f.name)).length;
  const all = $('#chkAll');
  all.checked = list.length > 0 && inView === list.length;
  all.indeterminate = inView > 0 && inView < list.length;
  $('#selInfo').textContent = sel.length ? `已選 ${sel.length} 個，共 ${fmtBytes(sel.reduce((s, f) => s + f.size, 0))}` : '尚未勾選';
  const busy = !!bulkAbort;
  for (const id of ['#btnCopyDir', '#btnZip', '#btnDlEach', '#btnShareSel', '#btnDelSel']) $(id).disabled = busy || !sel.length;
  $('#btnCopyDir').hidden = !window.showDirectoryPicker;
  $('#btnShareSel').hidden = !navigator.canShare;
  $('#btnCancelBulk').hidden = !busy;
  if (!busy) $('#bulkHint').textContent = bulkHintText();
}
function bulkHintText() {
  const t = [];
  if (window.showDirectoryPicker) t.push('「複製到資料夾」最快，也不佔記憶體；同名同大小的檔案會跳過，可中斷後再接著複製。');
  t.push('「打包成 ZIP」會先讀過一次檔案計算校驗碼，再下載成一個不壓縮的 ZIP（影片本來就壓縮過）。');
  if (navigator.canShare) t.push('iPhone 建議用「分享」→「儲存到檔案」一次存多個，或用 ZIP。');
  if (store.backend === 'dir') t.push(`目前記錄區是${store.label}，檔案本來就在它的 ${fileKind}/ 子資料夾，也可以直接用檔案總管複製。`);
  return t.join(' ');
}
$('#chkAll').addEventListener('change', e => {
  for (const f of filteredFiles()) e.target.checked ? selected.add(f.name) : selected.delete(f.name);
  renderFiles();
});

async function downloadOne(name) {
  const file = await store.file(fileKind, name);
  saveBlob(file, name);
}
function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 120e3);
}

// 批次作業共用：鎖住按鈕、顯示進度、可取消
async function runBulk(label, fn) {
  if (bulkAbort) return;
  bulkAbort = new AbortController();
  updateSelInfo();
  const progress = t => { $('#bulkHint').textContent = `${label}：${t}`; };
  try {
    const msg = await fn(progress, bulkAbort.signal);
    if (msg) showMsg(msg);
  } catch (e) {
    if (e.name === 'AbortError') showMsg(label + '已取消。');
    else showMsg(label + '失敗：' + e.message, true);
  } finally {
    bulkAbort = null;
    renderFiles(); refreshQuota();
  }
}
$('#btnCancelBulk').addEventListener('click', () => bulkAbort?.abort());
const checkAbort = signal => { if (signal.aborted) throw new DOMException('已取消', 'AbortError'); };
const pct = (a, b) => b ? Math.floor(a / b * 100) + '%' : '';

$('#btnCopyDir').addEventListener('click', async () => {
  const files = selectedFiles();
  let dir;
  try { dir = await window.showDirectoryPicker({ id: 'dashcam-export', mode: 'readwrite' }); }
  catch (e) { if (e.name !== 'AbortError') showMsg('無法開啟資料夾：' + e.message, true); return; }
  runBulk('複製', async (progress, signal) => {
    const total = files.reduce((s, f) => s + f.size, 0);
    let done = 0, copied = 0, skipped = 0, missing = 0;
    for (const [i, f] of files.entries()) {
      checkAbort(signal);
      progress(`${i + 1}/${files.length}　${pct(done, total)}　${f.name}`);
      let src;
      try { src = await store.file(fileKind, f.name); } catch { missing++; done += f.size; continue; } // 例如已被循環錄影刪掉
      const fh = await dir.getFileHandle(f.name, { create: true });
      const existing = await fh.getFile();
      if (existing.size === src.size && src.size > 0) { skipped++; done += f.size; continue; }
      const w = await fh.createWritable();
      const counter = new TransformStream({ transform(chunk, c) { done += chunk.byteLength; progress(`${i + 1}/${files.length}　${pct(done, total)}　${f.name}`); c.enqueue(chunk); } });
      try { await src.stream().pipeThrough(counter).pipeTo(w, { signal }); }
      catch (e) { await w.abort?.().catch(() => {}); await dir.removeEntry(f.name).catch(() => {}); throw e; }
      copied++;
    }
    return `已複製 ${copied} 個檔案到「${dir.name}」${skipped ? `，${skipped} 個已存在而跳過` : ''}${missing ? `，${missing} 個已不存在` : ''}。確認後可在這裡勾選刪除以釋放空間。`;
  });
});

$('#btnZip').addEventListener('click', () => {
  const files = selectedFiles();
  runBulk('打包 ZIP', async (progress, signal) => {
    const items = [];
    for (const f of files) { try { items.push({ name: f.name, blob: await store.file(fileKind, f.name) }); } catch { /* 已被刪除 */ } }
    if (!items.length) return '勾選的檔案已不存在。';
    const zip = await makeZip(items, { signal, onProgress: (d, t) => progress(`計算校驗碼 ${pct(d, t)}`) });
    const dates = [...new Set(files.map(f => dateOf(f.name).replaceAll('-', '')).filter(Boolean))].sort();
    const range = dates.length ? (dates.length > 1 ? `${dates[0]}-${dates.at(-1)}` : dates[0]) : 'files';
    saveBlob(zip, `dashcam_${fileKind}_${range}_${items.length}files.zip`);
    return `ZIP 已開始下載（${fmtBytes(zip.size)}）。下載完成前請不要刪除這些檔案。`;
  });
});

$('#btnDlEach').addEventListener('click', () => {
  const files = selectedFiles();
  runBulk('逐一下載', async (progress, signal) => {
    for (const [i, f] of files.entries()) {
      checkAbort(signal);
      progress(`${i + 1}/${files.length}　${f.name}`);
      saveBlob(await store.file(fileKind, f.name), f.name);
      await new Promise(r => setTimeout(r, 700)); // 太快連續觸發，瀏覽器會丟掉部分下載
    }
    return `已送出 ${files.length} 個下載。若瀏覽器詢問「下載多個檔案」，請選允許；有漏掉的可再勾選重下。`;
  });
});

$('#btnShareSel').addEventListener('click', async () => {
  const files = selectedFiles();
  try {
    const list = [];
    for (const f of files) list.push(new File([await store.file(fileKind, f.name)], f.name, { type: mimeOf(f.name) }));
    if (!navigator.canShare({ files: list })) { showMsg('這些檔案不能一起分享（可能太多或格式不支援），請改用 ZIP 或少選幾個。', true); return; }
    await navigator.share({ files: list });
  } catch (e) { if (e.name !== 'AbortError') showMsg('分享失敗：' + e.message, true); }
});

$('#btnDelSel').addEventListener('click', () => {
  const files = selectedFiles();
  if (!confirm(`刪除勾選的 ${files.length} 個檔案（${fmtBytes(files.reduce((s, f) => s + f.size, 0))}）？刪除後無法復原。`)) return;
  runBulk('刪除', async (progress, signal) => {
    let n = 0;
    for (const f of files) {
      checkAbort(signal);
      try { await store.remove(fileKind, f.name); selected.delete(f.name); n++; } catch { /* 檔案可能正在寫入 */ }
      if (n % 20 === 0) progress(`${n}/${files.length}`);
    }
    return `已刪除 ${n} 個檔案。`;
  });
});
$('#secFiles').addEventListener('toggle', renderFiles);

// ---------- 錄影 ----------
const video = $('#video');
const rec = new Recorder(video, store);
let gps = null;          // 最新定位 {lat, lon, speed(m/s), heading, acc}
const track = [];        // 最近 15 分鐘的 GPS 軌跡（事故資訊用）
const sensorLog = new SensorLog();
rec.sensorLog = sensorLog;
rec.gpsTrack = sinceUs => track.filter(p => p.t >= sinceUs - 2e6).map(p => ({ time: new Date(performance.timeOrigin + p.t / 1000).toISOString(), lat: p.lat, lon: p.lon, kmh: p.speed != null ? +(p.speed * 3.6).toFixed(1) : null, heading: p.heading, acc: p.acc }));
const pad = n => String(n).padStart(2, '0');
function clockText(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
rec.getOverlay = () => clockText() + (gps?.speed != null ? `  ${Math.round(gps.speed * 3.6)} km/h` : '') + (gps ? `  ${gps.lat.toFixed(5)},${gps.lon.toFixed(5)}` : '');

rec.addEventListener('event', e => {
  const d = e.detail;
  $('#hudEvt').hidden = !d.active;
  const b = $('#btnEvt');
  b.classList.toggle('on', d.active);
  b.textContent = d.active ? '停止事故錄影' : '事故錄影';
  if (d.active) showMsg(`事故錄影開始（${d.reason}），含事發前 ${d.preSeconds.toFixed(1)} 秒。`);
  else showMsg(`事故錄影結束：${d.reason}`);
});
rec.addEventListener('saved', e => {
  if (e.detail.removed) console.info('循環錄影刪除', e.detail.removed, '個舊檔');
  if ($('#secFiles').open) renderFiles();
  refreshQuota();
});
rec.addEventListener('error', e => showMsg(e.detail.message, true));

let wakeLock = null;
async function keepAwake() {
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { wakeLock = null; }
}
let resumeOnVisible = false;
document.addEventListener('visibilitychange', async () => {
  if (document.hidden) {
    if (rec.running) { resumeOnVisible = true; await stopRecording(true); }
  } else {
    if (resumeOnVisible) { resumeOnVisible = false; await startRecording(false); }
  }
});

async function startRecording(fromClick = true) {
  const btn = $('#btnRec');
  btn.disabled = true;
  try {
    if (fromClick) {
      unlockAudio();
      await requestMotion();
      if (S.storage === 'dir' && store.backend !== 'dir') await openStore(true);
    }
    startGps();
    await rec.openCamera(S);
    await rec.start(derived());
    await keepAwake();
    startDetector();
    syncCollect();
    btn.textContent = '停止錄影'; btn.classList.add('on');
    $('#btnEvt').disabled = false;
    $('#hudRec').hidden = false;
    await listCameras();
  } catch (e) {
    showMsg('無法開始錄影：' + (e.message || e.name), true);
    rec.closeCamera();
  } finally { btn.disabled = false; }
}
async function stopRecording(auto = false) {
  detector.stop(); clearBoxes(); collector.stop(); syncCollect();
  await rec.stop();
  rec.closeCamera();
  try { await wakeLock?.release(); } catch { /* 忽略 */ }
  wakeLock = null;
  const btn = $('#btnRec');
  btn.textContent = '開始錄影'; btn.classList.remove('on');
  $('#btnEvt').disabled = true;
  $('#hudRec').hidden = true;
  if (auto) showMsg('畫面切到背景，已停止錄影並存檔；回到畫面會自動繼續。');
  renderFiles(); refreshQuota();
}
$('#btnRec').addEventListener('click', () => rec.running ? stopRecording() : startRecording());
$('#btnEvt').addEventListener('click', () => {
  if (rec.event) rec.stopEvent('手動停止');
  else rec.triggerEvent('手動', { location: gps && { lat: gps.lat, lon: gps.lon } });
});

async function listCameras() {
  const sel = form.querySelector('[name=cameraId]');
  try {
    const devs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
    sel.length = 1;
    devs.forEach((d, i) => sel.add(new Option(d.label || `鏡頭 ${i + 1}`, d.deviceId)));
    sel.value = S.cameraId;
  } catch { /* 忽略 */ }
}

// ---------- 加速度 ----------
let lastG = 0, peakG = 0, hasMotion = false;
async function requestMotion() {
  if (typeof DeviceMotionEvent === 'undefined') return;
  if (typeof DeviceMotionEvent.requestPermission === 'function') {
    try { await DeviceMotionEvent.requestPermission(); } catch { /* 被拒 */ }
  }
}
// 加速度來源：這台裝置自己的感測器（手機），或手機 App 經藍牙／區域網路送來的（筆電）
function onG(g, axes = {}) {
  hasMotion = true;
  sensorLog.addAccel(g, axes);
  lastG = g; peakG = Math.max(peakG, g);
  if (S.gThreshold > 0 && g >= S.gThreshold && rec.running) {
    if (rec.triggerEvent('加速度異常', { g: +g.toFixed(2), location: gps && { lat: gps.lat, lon: gps.lon } })) {
      notify(S.alertMode === 'off' ? 'beep' : S.alertMode, '偵測到撞擊，開始事故錄影', { urgent: true });
    }
  }
}
window.addEventListener('devicemotion', e => {
  let g, axes;
  const a = e.acceleration;
  if (a && a.x != null) { g = Math.hypot(a.x, a.y, a.z) / 9.81; axes = { ax: a.x, ay: a.y, az: a.z }; }
  else {
    const b = e.accelerationIncludingGravity;
    if (!b || b.x == null) return;
    g = Math.abs(Math.hypot(b.x, b.y, b.z) - 9.81) / 9.81;
    axes = {}; // 含重力的各軸值不能直接當撞擊方向，只記合成 g
  }
  // 有手機 App 送加速度時以手機為準（筆電本身的感測值，若有，常是螢幕轉向用的，不可靠）
  if (serialGps.hasMotion || phoneLink.hasMotion) return;
  onG(g, { ...axes, src: 'device' });
});

// ---------- GPS 與測速點 ----------
const cams = new SpeedCams();
const headingT = new HeadingTracker();
let gpsWatch = null, ahead = null, lastSpeedWarn = 0;
const serialGps = new SerialGps();
function onFix(fix, src) {
  const pos = { ...fix, src, t: Math.round(performance.now() * 1000) };
  // 有些裝置不回報速度：用前一點推算
  const prev = track.at(-1);
  if ((pos.speed == null || Number.isNaN(pos.speed)) && prev && pos.t > prev.t) pos.speed = distance(prev, pos) / ((pos.t - prev.t) / 1e6);
  pos.heading = headingT.update(pos);
  gps = pos;
  track.push(pos);
  sensorLog.addGps(pos);
  while (track.length && track[0].t < pos.t - 15 * 60e6) track.shift();
  onPosition(pos);
}
const phoneLink = new PhoneLink();
for (const [src, name] of [[serialGps, 'serial'], [phoneLink, 'phone']]) {
  src.addEventListener('position', e => onFix(e.detail, src === serialGps && serialGps.isBluetooth ? 'phone-bt' : name));
  src.addEventListener('motion', e => { const d = e.detail; onG(d.g, { ax: d.ax, ay: d.ay, az: d.az, src: 'phone' }); });
}
serialGps.addEventListener('error', e => showMsg('序列埠 GPS：' + e.detail.message, true));
// 藍牙手機斷線（例如手機離開太遠）：每 5 秒試著接回
serialGps.addEventListener('closed', () => {
  showMsg('序列埠 GPS 連線中斷，嘗試重新連接…', true);
  const retry = async () => {
    if (!rec.running || S.gpsSource !== 'serial' || serialGps.running) return;
    try { await serialGps.start(S.gpsBaud); showMsg('序列埠 GPS 已重新連接。'); } catch { setTimeout(retry, 5000); }
  };
  setTimeout(retry, 3000);
});
phoneLink.addEventListener('error', () => showMsg(`連不上手機（${phoneLink.addr}）。請按設定裡的「信任手機憑證」，並確認配對碼、兩邊在同一個網路、Chrome 的區域網路存取權限沒被封鎖。`, true));
phoneLink.addEventListener('open', () => showMsg('已連上手機。'));
async function startGps() {
  if (S.gpsSource === 'serial' && SerialGps.supported) {
    if (serialGps.running) return;
    try { await serialGps.start(S.gpsBaud); } catch (e) { showMsg('序列埠 GPS 無法啟動，改用瀏覽器定位：' + e.message, true); }
    if (serialGps.running) return;
  }
  if (S.gpsSource === 'phone') {
    if (phoneLink.running) return;
    try { phoneLink.start(S.phoneAddr, S.phoneKey); return; } catch (e) { showMsg('手機連線：' + e.message + '，改用瀏覽器定位', true); }
  }
  if (gpsWatch != null || !navigator.geolocation) return;
  gpsWatch = navigator.geolocation.watchPosition(p => {
    const c = p.coords;
    onFix({ lat: c.latitude, lon: c.longitude, speed: c.speed, heading: c.heading, acc: c.accuracy }, 'browser');
  }, err => showMsg('定位失敗：' + err.message, true), { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
}
async function restartGps() {
  if (gpsWatch != null) { navigator.geolocation.clearWatch(gpsWatch); gpsWatch = null; }
  await serialGps.stop();
  await phoneLink.stop();
  if (rec.running) await startGps();
}
$('#btnSerialGps').addEventListener('click', async () => {
  try {
    await serialGps.stop();
    await serialGps.pick();
    S.gpsSource = 'serial'; saveSettings(); fillForm();
    await serialGps.start(S.gpsBaud);
    if (gpsWatch != null) { navigator.geolocation.clearWatch(gpsWatch); gpsWatch = null; }
    showMsg(serialGps.isBluetooth ? '藍牙手機已連接。' : '序列埠 GPS 已連接，第一次定位可能要 30 秒到幾分鐘。');
  } catch (e) { if (e.name !== 'NotFoundError') showMsg('連接失敗：' + e.message, true); }
});
$('#btnPhoneTrust').addEventListener('click', () => {
  const addr = PhoneLink.normalize(S.phoneAddr);
  if (!addr) { showMsg('請先填手機 App 畫面上的 IP:埠號。', true); return; }
  window.open(`https://${addr}/?k=${encodeURIComponent(S.phoneKey || '')}`, '_blank');
});
$('#btnPhoneLan').addEventListener('click', async () => {
  S.gpsSource = 'phone'; saveSettings(); fillForm();
  await serialGps.stop(); await phoneLink.stop();
  if (gpsWatch != null) { navigator.geolocation.clearWatch(gpsWatch); gpsWatch = null; }
  try { phoneLink.start(S.phoneAddr, S.phoneKey); showMsg('連線中…（錄影時會持續連著手機）'); }
  catch (e) { showMsg(e.message, true); }
});
function onPosition(pos) {
  if (!cams.cams.length) return;
  const r = cams.check(pos);
  ahead = r.ahead;
  detector.boost = !!ahead && ahead.distance < r.alertDist + 300;
  for (const a of r.alerts) {
    const lim = a.cam.limit ? `，速限 ${a.cam.limit}` : '';
    notify(S.alertMode, `前方 ${Math.round(a.distance / 50) * 50 || 50} 公尺${a.cam.section ? '區間' : ''}測速照相${lim}`);
  }
  const kmh = (pos.speed ?? 0) * 3.6;
  if (S.speedWarn && ahead?.cam.limit && ahead.distance <= r.alertDist && kmh > ahead.cam.limit + 1 && Date.now() - lastSpeedWarn > 15000) {
    lastSpeedWarn = Date.now();
    notify(S.alertMode, `已超速，速限 ${ahead.cam.limit}`);
  }
}
async function loadCams(manual = false) {
  try {
    const m = await cams.load();
    const when = m.updated ? new Date(m.updated).toLocaleDateString('zh-TW') : '未知';
    $('#camsInfo').textContent = m.count
      ? `測速點 ${m.count} 筆，資料日期 ${when}${m.fromCache ? '（離線，使用上次下載的資料）' : ''}。`
      : '測速點資料尚未產生（等待每日自動更新）。';
    if (manual) showMsg('測速點資料已更新。');
  } catch (e) {
    $('#camsInfo').textContent = '測速點資料載入失敗：' + e.message;
  }
}
$('#btnUpdateCams').addEventListener('click', () => loadCams(true));
$('#btnTestAlert').addEventListener('click', () => { unlockAudio(); notify(S.alertMode === 'off' ? 'beep' : S.alertMode, '前方 300 公尺測速照相，速限 60'); $('#voiceHint').textContent = '語音：' + voiceInfo(); });

// ---------- AI 辨識 ----------
const detector = new Detector();
const vision = new VisionAlerts();
const collector = new Collector(store, video);
const freshDets = () => detector.last && Date.now() - detector.last.t < 600 ? detector.last.dets : [];
// 紅綠燈燈號與倒數秒數（traffic-light.js）：每次辨識結果出來時，分析框到的紅綠燈
const lights = new TrafficLightTracker();
let light = null; // 目前穩定的燈號 { color, arrows, countdown, since }

// 行車中蒐集訓練資料
function syncCollect() {
  const want = S.collect && rec.running;
  if (want && !collector.on) collector.start(S.datasetQuotaGB * GB, () => ({ gps, ahead, dets: freshDets(), light }));
  if (!want && collector.on) collector.stop();
  collector.quotaBytes = S.datasetQuotaGB * GB;
  $('#btnMark').hidden = !want;
}
function markPolice() {
  if (collector.markManual()) showMsg('已標記：存下前 3 秒與之後 2 秒的畫面，之後在標註頁把警車框起來。');
}
$('#btnMark').addEventListener('click', markPolice);
window.addEventListener('keydown', e => {
  if ((e.key === 'p' || e.key === 'P') && !e.target.closest?.('input,select,textarea')) markPolice();
});

// 自訓模型
async function showCustom() {
  const m = await customModelInfo();
  $('#customInfo').textContent = m
    ? `已匯入：${m.name || m.file}（${(m.bytes / 1e6).toFixed(1)} MB，${m.names.length} 類，輸入 ${m.size}）。電腦與 Android 會優先使用它。`
    : '尚未匯入，使用內建模型（不含測速照相與警車）。';
  $('#btnRemoveModel').hidden = !m;
}
$('#customFile').addEventListener('change', async e => {
  try {
    const m = await importCustomModel(e.target.files);
    showMsg(`已匯入自訓模型：${m.name}，${m.names.length} 類。` + (rec.running ? '下次開始錄影時生效。' : ''));
  } catch (err) { showMsg('匯入失敗：' + err.message, true); }
  e.target.value = '';
  showCustom();
});
$('#btnRemoveModel').addEventListener('click', async () => { await removeCustomModel(); showMsg('已移除自訓模型。'); showCustom(); });
const aiCanvas = $('#aiCanvas'), aiG = aiCanvas.getContext('2d');
async function startDetector() {
  if (S.aiMode === 'off' || detector.running) return;
  $('#aiInfo').textContent = '載入辨識模型中…';
  try {
    await detector.start(video, S.aiMode === 'auto' ? undefined : S.aiMode);
    $('#aiInfo').textContent = `使用 ${detector.summary()}`;
  } catch (e) {
    $('#aiInfo').textContent = '辨識無法啟動：' + e.message;
    showMsg('AI 辨識無法啟動，錄影不受影響：' + e.message, true);
  }
}
function clearBoxes() { aiG.clearRect(0, 0, aiCanvas.width, aiCanvas.height); $('#hudAI').hidden = true; $('#hudLight').hidden = true; lights.reset(); light = null; }
detector.addEventListener('result', e => {
  const { dets } = e.detail;
  if (S.visionAlerts && (detector.hasClass('speed_camera') || detector.hasClass('police_car'))) {
    for (const a of vision.update(dets, { ahead, alerted: i => cams.alerted.has(i), gps })) { notify(S.alertMode, a.text); showMsg(a.text); }
  }
  if (S.tlRecog) updateLight(dets);
  collector.tick({ gps, ahead, dets, light });
  const count = {};
  for (const d of dets) count[LABELS[d.label]] = (count[LABELS[d.label]] || 0) + 1;
  const hud = $('#hudAI');
  hud.hidden = !dets.length;
  hud.textContent = Object.entries(count).map(([k, v]) => v > 1 ? `${k}×${v}` : k).join(' · ');
  if (!S.aiBoxes) return;
  // 畫布尺寸只在改變時才重設（每次重設都會重新配置記憶體）
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const cw = Math.round(aiCanvas.clientWidth * dpr), ch = Math.round(aiCanvas.clientHeight * dpr);
  if (aiCanvas.width !== cw || aiCanvas.height !== ch) { aiCanvas.width = cw; aiCanvas.height = ch; }
  aiG.clearRect(0, 0, cw, ch);
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw) return;
  const k = Math.min(cw / vw, ch / vh), ox = (cw - vw * k) / 2, oy = (ch - vh * k) / 2; // object-fit: contain
  aiG.lineWidth = 2 * dpr; aiG.font = `${13 * dpr}px system-ui`; aiG.textBaseline = 'top';
  for (const d of dets) {
    const x = ox + d.box[0] * vw * k, y = oy + d.box[1] * vh * k, w = d.box[2] * vw * k, h = d.box[3] * vh * k;
    aiG.strokeStyle = d.label === 'person' ? '#ffb020' : d.label === 'traffic light' ? '#3ecf8e' : d.label === 'speed_camera' ? '#ff4d6d' : d.label === 'police_car' ? '#c77dff' : '#4da3ff';
    if (d.tl?.color) aiG.strokeStyle = TL_STROKE[d.tl.color];
    aiG.strokeRect(x, y, w, h);
    const t = `${LABELS[d.label]}${d.tl?.color ? ' ' + describeLight({ color: d.tl.color, arrows: d.tl.lamps.filter(l => l.color === 'green' && l.shape !== 'circle').map(l => l.shape), countdown: d.tl.countdown?.value }) : ''} ${Math.round(d.score * 100)}%`;
    aiG.fillStyle = 'rgba(0,0,0,.6)'; aiG.fillRect(x, y, aiG.measureText(t).width + 6 * dpr, 17 * dpr);
    aiG.fillStyle = '#fff'; aiG.fillText(t, x + 3 * dpr, y + 2 * dpr);
  }
});
const TL_STROKE = { red: '#ff3b5c', yellow: '#ffc233', green: '#2ee6b0' };
function updateLight(dets) {
  // 最多分析 3 個紅綠燈框（分數高的優先）；分析結果掛在框上，畫框時顯示
  const tls = dets.filter(d => d.label === 'traffic light').sort((a, b) => b.score - a.score).slice(0, 3);
  const res = [];
  for (const d of tls) {
    try { const r = analyzeVideo(video, d); if (r) { d.tl = r; res.push(r); } } catch (e) { console.warn('紅綠燈分析失敗', e); }
  }
  const prev = light;
  light = lights.update(res);
  const el = $('#hudLight');
  el.hidden = !light;
  if (light) {
    el.className = 'light ' + light.color;
    el.textContent = describeLight(light);
  }
  // 停車等紅燈超過 3 秒後轉綠燈 → 提醒（設定可關；沒有 GPS 時只看燈號）
  const ch = light?.changed;
  if (S.tlGreenAlert && ch && ch.from === 'red' && ch.to === 'green' && ch.held >= 3000 && (gps?.speed ?? 0) * 3.6 < 5 && prev) {
    notify(S.alertMode, '綠燈了');
  }
}
detector.addEventListener('state', () => { if (detector.error) $('#aiInfo').textContent = '辨識錯誤：' + detector.error.message; });

// ---------- 畫面更新 ----------
setInterval(() => {
  $('#hudClock').textContent = clockText();
  $('#hudSpeed').firstChild.textContent = gps?.speed != null ? Math.round(gps.speed * 3.6) : '--';
  const hc = $('#hudCam');
  if (ahead && ahead.distance < 1000) {
    hc.hidden = false;
    hc.textContent = `測速 ${Math.round(ahead.distance)} m${ahead.cam.limit ? ` · 限 ${ahead.cam.limit}` : ''}${vision.isConfirmed(ahead.cam.i) ? ' · 已目視確認' : ''}`;
    hc.classList.toggle('over', !!ahead.cam.limit && (gps?.speed ?? 0) * 3.6 > ahead.cam.limit);
  } else hc.hidden = true;
  const st = rec.stats();
  const parts = [];
  if (rec.running) {
    parts.push(`鏡頭 <b>${rec.cam.width}×${rec.cam.height}@${Math.round(rec.cam.fps)}</b>`);
    parts.push(`日常 <b>${st.daily.w}×${st.daily.h}@${st.daily.fps}</b>`);
    parts.push(`事前緩衝 <b>${st.buffered.toFixed(1)} 秒</b>`);
    if (st.hi.dropped + st.daily.dropped) parts.push(`掉格 ${st.hi.dropped}/${st.daily.dropped}`);
    if (st.event) parts.push(`事故錄影 <b>${Math.round(st.event.seconds)} 秒</b>`);
    $('#hudInfo').textContent = st.event ? `事故 ${Math.round(st.event.seconds)}s` : `緩衝 ${st.buffered.toFixed(0)}s`;
  } else $('#hudInfo').textContent = '';
  if (detector.running || detector.error) parts.push(`辨識 <b>${detector.summary()}</b>`);
  if (collector.on) parts.push(`蒐集訓練資料 <b>${collector.count} 張${collector.full ? '（已滿）' : ''}</b>`);
  parts.push(`記錄區 <b>${store.backend === 'dir' ? '資料夾' : '內部'}</b>`);
  parts.push(`GPS <b>${gps ? `±${Math.round(gps.acc)}m` : '未定位'}</b>${serialGps.running ? `（${serialGps.isBluetooth ? '藍牙手機' : 'USB'}：${serialGps.status}）` : ''}${phoneLink.running ? `（手機：${phoneLink.status}）` : ''}`);
  if (hasMotion) { parts.push(`加速度 <b>${lastG.toFixed(2)} g</b>（峰值 ${peakG.toFixed(2)}）`); }
  parts.push(`螢幕常亮 <b>${wakeLock && !wakeLock.released ? '是' : '否'}</b>`);
  $('#status').innerHTML = parts.join(' · ');
}, 500);

// ---------- 啟動 ----------
$('#version').textContent = `版本 ${VERSION}`;
fillForm();
showCustom();
if (!SerialGps.supported) {
  $('#btnSerialGps').disabled = true;
  form.querySelector('[name=gpsSource] option[value=serial]').disabled = true;
}
$('#voiceHint').textContent = '';
if (!('VideoEncoder' in window)) showMsg('這個瀏覽器不支援 WebCodecs，無法錄影。請更新瀏覽器。', true);
openStore();
loadCams();
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(e => console.warn('SW', e));
  // Service Worker 會加上 COOP/COEP 標頭，讓頁面進入跨來源隔離，辨識才能用多執行緒。第一次安裝後重新載入一次。
  navigator.serviceWorker.ready.then(() => {
    if (!window.crossOriginIsolated && !sessionStorage.getItem('dashcam.coi')) { sessionStorage.setItem('dashcam.coi', '1'); if (!rec.running) location.reload(); }
  });
}
navigator.storage?.persist?.().catch(() => {});
