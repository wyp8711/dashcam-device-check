// 物件辨識：依裝置挑選模型與推論引擎（2026-12-18 三台實測定案），並動態調整辨識頻率。
//   iPhone／iPad：MediaPipe EfficientDet-Lite0（GPU）。ONNX Runtime 的 WebGPU 在 iPhone Safari 長時間跑會當機。
//   Android 手機：YOLOX-Nano 416，ONNX Runtime WASM 多執行緒（Seeker 的 Mali GPU 走 WebGPU 反而較慢）。
//   電腦：YOLOX-S 640，ONNX Runtime WebGPU；沒有 WebGPU 時退回 YOLOX-Nano WASM。
// 模型與執行檔都在 app/ai/，由 Service Worker 第一次使用時快取，之後可離線。
// 授權：YOLOX Apache-2.0、EfficientDet-Lite0 Apache-2.0、MediaPipe Apache-2.0、ONNX Runtime MIT。

const BASE = new URL('../ai/', import.meta.url).href;
const SCORE = 0.35;

// 只保留行車相關的類別（模型類別名稱 → 顯示名稱）。speed_camera、police_car 只有自訓模型（training/）才有。
export const LABELS = {
  person: '行人', bicycle: '自行車', car: '汽車', motorcycle: '機車', bus: '公車', truck: '貨車',
  'traffic light': '紅綠燈', 'stop sign': '停車標誌', speed_camera: '測速照相', police_car: '警車',
};

// ---------- 自訓模型：使用者從檔案匯入，存在瀏覽器內部儲存（OPFS），離線可用 ----------
// 需要兩個檔案：training/tools/export_onnx.py 輸出的 .onnx 與同名 .json（類別名稱、輸入尺寸）。
const CUSTOM_DIR = 'ai-custom';
async function customDir(create = false) {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(CUSTOM_DIR, { create });
}
export async function customModelInfo() {
  try {
    const d = await customDir();
    const meta = JSON.parse(await (await (await d.getFileHandle('model.json')).getFile()).text());
    const f = await (await d.getFileHandle('model.onnx')).getFile();
    return { ...meta, bytes: f.size };
  } catch { return null; }
}
export async function importCustomModel(files) {
  const list = [...files];
  const onnx = list.find(f => /\.onnx$/i.test(f.name)), json = list.find(f => /\.json$/i.test(f.name));
  if (!onnx || !json) throw new Error('請同時選取 .onnx 與同名的 .json 兩個檔案');
  const meta = JSON.parse(await json.text());
  if (meta.format !== 'yolox' || !Array.isArray(meta.names) || !meta.size) throw new Error('.json 格式不對（需要 format、names、size）');
  const d = await customDir(true);
  for (const [name, blob] of [['model.onnx', onnx], ['model.json', new Blob([JSON.stringify({ ...meta, file: onnx.name, imported: new Date().toISOString() })])]]) {
    const w = await (await d.getFileHandle(name, { create: true })).createWritable();
    await w.write(blob); await w.close();
  }
  return customModelInfo();
}
export async function removeCustomModel() {
  try { await (await navigator.storage.getDirectory()).removeEntry(CUSTOM_DIR, { recursive: true }); } catch { /* 沒有就算了 */ }
}
async function customModelBuffer() {
  const d = await customDir();
  return (await (await d.getFileHandle('model.onnx')).getFile()).arrayBuffer();
}

export const PROFILES = {
  'mp-effdet0-gpu': { name: 'EfficientDet-Lite0 · GPU', engine: 'mp', model: 'models/effdet0_fp16.tflite', hz: 5, boostHz: 5 },
  'ort-yolox-nano-wasm': { name: 'YOLOX-Nano · CPU', engine: 'ort', ep: 'wasm', model: 'models/yolox_nano.onnx', size: 416, hz: 2, boostHz: 5 },
  'ort-yolox-nano-webgpu': { name: 'YOLOX-Nano · GPU', engine: 'ort', ep: 'webgpu', model: 'models/yolox_nano.onnx', size: 416, hz: 10, boostHz: 10, fallback: 'ort-yolox-nano-wasm' },
  'ort-yolox-s-webgpu': { name: 'YOLOX-S · GPU', engine: 'ort', ep: 'webgpu', model: 'models/yolox_s.onnx', size: 640, hz: 10, boostHz: 10, fallback: 'ort-yolox-nano-wasm' },
};

export const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export function pickProfile() {
  if (isIOS()) return 'mp-effdet0-gpu';
  if (/Android|Mobi/i.test(navigator.userAgent)) return 'ort-yolox-nano-wasm';
  return navigator.gpu ? 'ort-yolox-s-webgpu' : 'ort-yolox-nano-wasm';
}

// ---------- ONNX Runtime：在 Worker 裡推論 ----------
class OrtEngine {
  constructor(p) { this.p = p; this.seq = 0; this.wait = new Map(); }
  async init() {
    let modelData = null;
    if (this.p.custom) modelData = await customModelBuffer();
    this.w = new Worker(new URL('./detect-worker.js', import.meta.url), { type: 'module' });
    this.w.onmessage = e => { const { id, ok, r, error } = e.data; const h = this.wait.get(id); if (!h) return; this.wait.delete(id); ok ? h[0](r) : h[1](new Error(error)); };
    this.w.onerror = e => { for (const [, h] of this.wait) h[1](new Error(e.message || 'Worker 錯誤')); this.wait.clear(); };
    this.info = await this.call('init', { base: BASE, ep: this.p.ep, model: this.p.model, modelData, names: this.p.names, size: this.p.size, score: SCORE }, modelData ? [modelData] : []);
  }
  call(type, data, transfer = []) {
    return new Promise((res, rej) => { const id = ++this.seq; this.wait.set(id, [res, rej]); this.w.postMessage({ id, type, data }, transfer); });
  }
  async detect(video) {
    const vw = video.videoWidth, vh = video.videoHeight, S = this.p.size;
    const r = Math.min(S / vw, S / vh);
    const bitmap = await createImageBitmap(video, { resizeWidth: Math.round(vw * r), resizeHeight: Math.round(vh * r), resizeQuality: 'medium' });
    return this.call('frame', { bitmap }, [bitmap]);
  }
  close() { this.w?.terminate(); for (const [, h] of this.wait) h[1](new Error('已停止')); this.wait.clear(); }
}

// ---------- MediaPipe：iPhone 上在主執行緒跑（實測穩定） ----------
class MpEngine {
  constructor(p) { this.p = p; this.ts = 0; }
  async init() {
    const mp = await import(BASE + 'mediapipe/vision_bundle.mjs');
    const files = await mp.FilesetResolver.forVisionTasks(BASE + 'mediapipe/wasm');
    this.det = await mp.ObjectDetector.createFromOptions(files, {
      baseOptions: { modelAssetPath: BASE + this.p.model, delegate: 'GPU' },
      runningMode: 'VIDEO', scoreThreshold: SCORE, maxResults: 30,
    });
    this.info = { threads: 1, isolated: !!window.crossOriginIsolated };
  }
  async detect(video) {
    const t = performance.now();
    this.ts = Math.max(this.ts + 1, Math.round(t));
    const r = this.det.detectForVideo(video, this.ts);
    const ms = performance.now() - t, vw = video.videoWidth, vh = video.videoHeight;
    return {
      ms, dets: r.detections.map(d => {
        const b = d.boundingBox, c = d.categories[0];
        return { label: c?.categoryName, score: c?.score ?? 0, box: [b.originX / vw, b.originY / vh, b.width / vw, b.height / vh] };
      }),
    };
  }
  close() { try { this.det?.close(); } catch { /* 忽略 */ } }
}

// ---------- 控制器 ----------
export class Detector extends EventTarget {
  constructor() {
    super();
    this.running = false; this.boost = false;
    this.profileId = null; this.engine = null;
    this.hz = 0; this.targetHz = 0; this.avgMs = 0; this.last = null; this.error = null;
  }
  get profile() { return PROFILES[this.profileId]; }

  get classes() { return this.profile?.names || null; }
  hasClass(name) { return !!this.profile?.names?.includes(name); }

  // useCustom：有匯入自訓模型時，用它取代 ONNX Runtime 的預設模型（同一個執行方式：WebGPU 或 WASM）
  async start(video, profileId = pickProfile(), useCustom = true) {
    if (this.running) return;
    this.video = video; this.error = null;
    const custom = useCustom ? await customModelInfo() : null;
    if (custom && PROFILES[profileId].engine === 'ort') {
      const base = PROFILES[profileId];
      const c = { custom: true, size: custom.size, names: custom.names, model: null };
      // 自訓模型 WebGPU 失敗時先改用同一個模型的 CPU（WASM）版，再不行才回到內建模型
      PROFILES['custom-wasm'] = { ...PROFILES['ort-yolox-nano-wasm'], ...c, name: `${custom.name || '自訓模型'} · CPU`, fallback: profileId };
      PROFILES.custom = base.ep === 'webgpu'
        ? { ...base, ...c, name: `${custom.name || '自訓模型'} · GPU`, fallback: 'custom-wasm' }
        : PROFILES['custom-wasm'];
      profileId = 'custom';
    }
    this.fallbackNote = '';
    for (let id = profileId; id; id = PROFILES[id].fallback) {
      try { await this.#load(id); break; }
      catch (e) {
        console.warn('辨識模型載入失敗', id, e);
        this.#close(); this.error = e;
        if (!PROFILES[id].fallback) throw e;
        if (id.startsWith('custom') && !PROFILES[id].fallback?.startsWith('custom')) this.fallbackNote = `（自訓模型載入失敗：${e.message}，改用內建模型）`;
      }
    }
    this.error = null;
    // 暖機並量測速度，決定實際可用的頻率上限
    const ms = [];
    for (let i = 0; i < 4; i++) { await this.#ready(); const r = await this.engine.detect(video); if (i) ms.push(r.ms); }
    this.avgMs = ms.reduce((a, b) => a + b, 0) / ms.length;
    this.hz = Math.min(this.profile.hz, this.#maxHz());
    this.running = true;
    this.#loop();
    this.dispatchEvent(new CustomEvent('state'));
  }

  async #load(id) {
    this.profileId = id;
    const p = PROFILES[id];
    if (p.engine === 'ort' && p.ep === 'webgpu' && !navigator.gpu) throw new Error('沒有 WebGPU');
    this.engine = p.engine === 'mp' ? new MpEngine(p) : new OrtEngine(p);
    await this.engine.init();
  }
  // 辨識最多佔用 40% 的時間，留給錄影與畫面
  #maxHz() { return Math.max(0.5, 0.4 * 1000 / Math.max(1, this.avgMs)); }
  async #ready() {
    for (let i = 0; i < 100 && !(this.video.videoWidth && this.video.readyState >= 2); i++) await new Promise(r => setTimeout(r, 50));
    if (!this.video.videoWidth) throw new Error('鏡頭畫面尚未就緒');
  }

  async #loop() {
    while (this.running) {
      const t0 = performance.now();
      this.targetHz = this.boost ? this.profile.boostHz : this.profile.hz;
      try {
        if (this.video.videoWidth && !document.hidden) {
          const r = await this.engine.detect(this.video);
          if (!this.running) break;
          this.avgMs = this.avgMs * 0.8 + r.ms * 0.2;
          this.last = { t: Date.now(), dets: r.dets.filter(d => LABELS[d.label]), ms: r.ms };
          this.dispatchEvent(new CustomEvent('result', { detail: this.last }));
        }
      } catch (e) {
        if (!this.running) break;
        this.error = e; this.dispatchEvent(new CustomEvent('state'));
      }
      // 動態頻率：太忙（例如手機發熱、推論變慢）就降低，有餘裕再慢慢回到目標
      const cap = this.#maxHz();
      if (this.hz > cap) this.hz = Math.max(0.5, Math.min(cap, this.hz * 0.8));
      else this.hz = Math.min(this.targetHz, cap, this.hz < this.targetHz ? this.hz + 0.5 : this.targetHz);
      const wait = 1000 / this.hz - (performance.now() - t0);
      await new Promise(r => setTimeout(r, Math.max(0, wait)));
    }
  }

  stop() {
    this.running = false; this.last = null;
    this.#close();
    this.dispatchEvent(new CustomEvent('state'));
  }
  #close() { this.engine?.close(); this.engine = null; }

  summary() {
    if (!this.running) return this.error ? `辨識失敗：${this.error.message}` : '';
    const i = this.engine?.info;
    return `${this.profile.name}${i?.threads > 1 ? ` ×${i.threads}` : ''} · ${this.hz.toFixed(1)} 次/秒 · ${Math.round(this.avgMs)} ms${this.fallbackNote || ''}`;
  }
}
