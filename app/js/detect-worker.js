// 物件辨識 Worker（ONNX Runtime Web + YOLOX）。
// 在背景執行緒跑推論，避免拖慢錄影與預覽。主執行緒傳來已縮小的 ImageBitmap，
// 這裡補灰邊成正方形（letterbox）、推論、解碼與 NMS，回傳以原畫面為基準的 0–1 座標。
const COCO = ['person','bicycle','car','motorcycle','airplane','bus','train','truck','boat','traffic light','fire hydrant','stop sign','parking meter','bench','bird','cat','dog','horse','sheep','cow','elephant','bear','zebra','giraffe','backpack','umbrella','handbag','tie','suitcase','frisbee','skis','snowboard','sports ball','kite','baseball bat','baseball glove','skateboard','surfboard','tennis racket','bottle','wine glass','cup','fork','knife','spoon','bowl','banana','apple','sandwich','orange','broccoli','carrot','hot dog','pizza','donut','cake','chair','couch','potted plant','bed','dining table','toilet','tv','laptop','mouse','remote','keyboard','cell phone','microwave','oven','toaster','sink','refrigerator','book','clock','vase','scissors','teddy bear','hair drier','toothbrush'];

let ort, sess, S, canvas, g, threshold = 0.35, names = COCO;

async function init({ base, ep, model, modelData, names: n, size, score }) {
  const mod = await import(base + (ep === 'webgpu' ? 'ort/ort.webgpu.min.mjs' : 'ort/ort.wasm.min.mjs'));
  ort = mod.default?.InferenceSession ? mod.default : mod;
  ort.env.wasm.wasmPaths = base + 'ort/';
  ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1)) : 1;
  ort.env.logLevel = 'error';
  names = n || COCO;
  sess = await ort.InferenceSession.create(modelData ? new Uint8Array(modelData) : base + model, { executionProviders: [ep], graphOptimizationLevel: 'all' });
  S = size; threshold = score ?? threshold;
  canvas = new OffscreenCanvas(S, S);
  g = canvas.getContext('2d', { willReadFrequently: true });
  return { threads: ort.env.wasm.numThreads, isolated: !!self.crossOriginIsolated };
}

function iou(a, b) {
  const x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]), x2 = Math.min(a[0] + a[2], b[0] + b[2]), y2 = Math.min(a[1] + a[3], b[1] + b[3]);
  const i = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  return i / (a[2] * a[3] + b[2] * b[3] - i + 1e-6);
}
function nms(c) {
  c.sort((a, b) => b.score - a.score);
  const k = [];
  for (const d of c) if (!k.some(e => e.cls === d.cls && iou(e.box, d.box) > 0.45)) { k.push(d); if (k.length >= 50) break; }
  return k;
}

async function frame({ bitmap }) {
  const w = bitmap.width, h = bitmap.height;
  const px = Math.floor((S - w) / 2), py = Math.floor((S - h) / 2);
  g.fillStyle = 'rgb(114,114,114)'; g.fillRect(0, 0, S, S);
  g.drawImage(bitmap, px, py);
  bitmap.close();
  const d = g.getImageData(0, 0, S, S).data, n = S * S, x = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) { x[i] = d[i * 4 + 2]; x[i + n] = d[i * 4 + 1]; x[i + 2 * n] = d[i * 4]; } // YOLOX：BGR、0–255
  const t = performance.now();
  const out = await sess.run({ [sess.inputNames[0]]: new ort.Tensor('float32', x, [1, 3, S, S]) });
  const ms = performance.now() - t;
  const o = out[sess.outputNames[0]].data;
  // YOLOX 輸出未解碼：依 stride 8/16/32 的格點還原。每格 5 + 類別數 個值（COCO 80 類或自訓 82 類）
  const nc = names.length, D = 5 + nc;
  const res = []; let i = 0;
  for (const st of [8, 16, 32]) {
    const gs = S / st;
    for (let gy = 0; gy < gs; gy++) for (let gx = 0; gx < gs; gx++, i++) {
      const b = i * D, obj = o[b + 4];
      if (obj < threshold) continue;
      let best = 0, bc = 0;
      for (let c = 0; c < nc; c++) { const v = o[b + 5 + c]; if (v > best) { best = v; bc = c; } }
      const s = obj * best;
      if (s < threshold) continue;
      const cx = (o[b] + gx) * st, cy = (o[b + 1] + gy) * st, bw = Math.exp(o[b + 2]) * st, bh = Math.exp(o[b + 3]) * st;
      res.push({ cls: bc, score: s, box: [(cx - bw / 2 - px) / w, (cy - bh / 2 - py) / h, bw / w, bh / h] });
    }
  }
  return { ms, dets: nms(res).map(r => ({ label: names[r.cls], score: r.score, box: r.box })) };
}

self.onmessage = async e => {
  const { id, type, data } = e.data;
  try {
    const r = type === 'init' ? await init(data) : type === 'frame' ? await frame(data) : null;
    self.postMessage({ id, ok: true, r });
  } catch (err) {
    data?.bitmap?.close?.();
    self.postMessage({ id, ok: false, error: `${err?.name || 'Error'}: ${err?.message || err}` });
  }
};
