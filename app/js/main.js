import { Store, canPickFolder, storageEstimate } from './storage.js';
import { Recorder, QUALITY } from './recorder.js';
import { SpeedCams, HeadingTracker, distance } from './speedcam.js';
import { unlockAudio, notify, voiceInfo } from './alerts.js';
import { Detector, LABELS, customModelInfo, importCustomModel, removeCustomModel } from './detect.js';
import { VisionAlerts } from './fusion.js';
import { Collector } from './collect.js';
import { SerialGps } from './serial-gps.js';
import { PhoneLink } from './phone-link.js';

const VERSION = '2026-12-20.1';
const $ = s => document.querySelector(s);
const GB = 1024 ** 3;
const fmtBytes = b => b >= GB ? (b / GB).toFixed(2) + ' GB' : (b / 1024 ** 2).toFixed(1) + ' MB';

// ---------- 設定 ----------
const DEFAULTS = {
  cameraId: '', eventQuality: 'max', dailyWidth: 320, dailyFps: 15, segmentMinutes: 3, preSeconds: 10,
  eventPartMinutes: 1, gThreshold: 2, storage: 'opfs', dailyQuotaGB: 2, eventQuotaGB: 4,
  alertMode: 'voice', speedWarn: true, aiMode: 'auto', aiBoxes: true,
  visionAlerts: true, collect: false, datasetQuotaGB: 2, gpsSource: 'browser', gpsBaud: 9600,
  phoneAddr: '', phoneKey: '',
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
  if (el.name === 'aiBoxes') clearBoxes();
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
let fileKind = 'event';
document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => {
  fileKind = b.dataset.kind;
  document.querySelectorAll('.tabs button').forEach(x => x.classList.toggle('sel', x === b));
  renderFiles();
}));
function renderFiles() {
  const list = store.list(fileKind);
  const quota = fileKind === 'daily' ? S.dailyQuotaGB : fileKind === 'dataset' ? S.datasetQuotaGB : S.eventQuotaGB;
  $('#btnExportDataset').hidden = fileKind !== 'dataset';
  const used = store.used(fileKind);
  $('#fileUsage').innerHTML = `${list.length} 個檔案，${fmtBytes(used)} / ${quota} GB<div class="bar"><i style="width:${Math.min(100, used / (quota * GB) * 100)}%"></i></div>`;
  const tb = $('#fileTable');
  tb.innerHTML = '';
  for (const f of list.slice(0, 300)) {
    const tr = tb.insertRow();
    tr.insertCell().textContent = f.name;
    tr.insertCell().textContent = fmtBytes(f.size);
    const a = tr.insertCell(); a.className = 'act';
    const mk = (t, fn) => { const b = document.createElement('button'); b.textContent = t; b.onclick = fn; a.append(b); };
    mk('下載', () => download(f.name));
    if (navigator.canShare) mk('分享', () => share(f.name));
    mk('刪除', async () => {
      if (!confirm(`刪除 ${f.name}？`)) return;
      await store.remove(fileKind, f.name); renderFiles(); refreshQuota();
    });
  }
}
async function download(name) {
  const file = await store.file(fileKind, name);
  const url = URL.createObjectURL(file);
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60e3);
}
async function share(name) {
  const f = await store.file(fileKind, name);
  const file = new File([f], name, { type: name.endsWith('.json') ? 'application/json' : name.endsWith('.jpg') ? 'image/jpeg' : 'video/mp4' });
  if (navigator.canShare({ files: [file] })) await navigator.share({ files: [file] }).catch(() => {});
  else showMsg('這個檔案不能用分享功能傳送，請改用下載。');
}
$('#secFiles').addEventListener('toggle', renderFiles);
// 訓練資料一次匯出到使用者選的資料夾（記錄區是瀏覽器內部儲存時才需要；選資料夾模式下檔案本來就在 dataset/ 子資料夾）
$('#btnExportDataset').addEventListener('click', async () => {
  if (!window.showDirectoryPicker) { showMsg('這個瀏覽器不能選資料夾，請改用電腦版 Chrome／Edge。', true); return; }
  try {
    const dir = await window.showDirectoryPicker({ id: 'dashcam-dataset', mode: 'readwrite' });
    const list = store.list('dataset');
    let n = 0;
    for (const f of list) {
      const w = await (await dir.getFileHandle(f.name, { create: true })).createWritable();
      await w.write(await store.file('dataset', f.name)); await w.close();
      if (++n % 50 === 0) showMsg(`匯出中 ${n}/${list.length}…`);
    }
    showMsg(`已匯出 ${n} 個檔案到「${dir.name}」。確認後可在這裡刪除以釋放空間。`);
  } catch (e) { if (e.name !== 'AbortError') showMsg('匯出失敗：' + e.message, true); }
});

// ---------- 錄影 ----------
const video = $('#video');
const rec = new Recorder(video, store);
let gps = null;          // 最新定位 {lat, lon, speed(m/s), heading, acc}
const track = [];        // 最近 15 分鐘的 GPS 軌跡（事故資訊用）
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
function onG(g) {
  hasMotion = true;
  lastG = g; peakG = Math.max(peakG, g);
  if (S.gThreshold > 0 && g >= S.gThreshold && rec.running) {
    if (rec.triggerEvent('加速度異常', { g: +g.toFixed(2), location: gps && { lat: gps.lat, lon: gps.lon } })) {
      notify(S.alertMode === 'off' ? 'beep' : S.alertMode, '偵測到撞擊，開始事故錄影', { urgent: true });
    }
  }
}
window.addEventListener('devicemotion', e => {
  let g;
  const a = e.acceleration;
  if (a && a.x != null) g = Math.hypot(a.x, a.y, a.z) / 9.81;
  else {
    const b = e.accelerationIncludingGravity;
    if (!b || b.x == null) return;
    g = Math.abs(Math.hypot(b.x, b.y, b.z) - 9.81) / 9.81;
  }
  // 有手機 App 送加速度時以手機為準（筆電本身的感測值，若有，常是螢幕轉向用的，不可靠）
  if (serialGps.hasMotion || phoneLink.hasMotion) return;
  onG(g);
});

// ---------- GPS 與測速點 ----------
const cams = new SpeedCams();
const headingT = new HeadingTracker();
let gpsWatch = null, ahead = null, lastSpeedWarn = 0;
const serialGps = new SerialGps();
function onFix(fix) {
  const pos = { ...fix, t: Math.round(performance.now() * 1000) };
  // 有些裝置不回報速度：用前一點推算
  const prev = track.at(-1);
  if ((pos.speed == null || Number.isNaN(pos.speed)) && prev && pos.t > prev.t) pos.speed = distance(prev, pos) / ((pos.t - prev.t) / 1e6);
  pos.heading = headingT.update(pos);
  gps = pos;
  track.push(pos);
  while (track.length && track[0].t < pos.t - 15 * 60e6) track.shift();
  onPosition(pos);
}
const phoneLink = new PhoneLink();
for (const src of [serialGps, phoneLink]) {
  src.addEventListener('position', e => onFix(e.detail));
  src.addEventListener('motion', e => onG(e.detail.g));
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
    onFix({ lat: c.latitude, lon: c.longitude, speed: c.speed, heading: c.heading, acc: c.accuracy });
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

// 行車中蒐集訓練資料
function syncCollect() {
  const want = S.collect && rec.running;
  if (want && !collector.on) collector.start(S.datasetQuotaGB * GB, () => ({ gps, ahead, dets: freshDets() }));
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
function clearBoxes() { aiG.clearRect(0, 0, aiCanvas.width, aiCanvas.height); $('#hudAI').hidden = true; }
detector.addEventListener('result', e => {
  const { dets } = e.detail;
  if (S.visionAlerts && (detector.hasClass('speed_camera') || detector.hasClass('police_car'))) {
    for (const a of vision.update(dets, { ahead, alerted: i => cams.alerted.has(i), gps })) { notify(S.alertMode, a.text); showMsg(a.text); }
  }
  collector.tick({ gps, ahead, dets });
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
    aiG.strokeRect(x, y, w, h);
    const t = `${LABELS[d.label]} ${Math.round(d.score * 100)}%`;
    aiG.fillStyle = 'rgba(0,0,0,.6)'; aiG.fillRect(x, y, aiG.measureText(t).width + 6 * dpr, 17 * dpr);
    aiG.fillStyle = '#fff'; aiG.fillText(t, x + 3 * dpr, y + 2 * dpr);
  }
});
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
