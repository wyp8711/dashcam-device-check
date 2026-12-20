// 行車中蒐集訓練資料：把原始解析度的畫面存成 JPEG，旁邊放同名 .json（GPS、測速點、當下的辨識結果）。
// 格式和 training/tools/common.py 的標註檔相同，可以直接用 /label/ 標註頁確認後拿去訓練。
//
// 什麼時候存：
//   speedcam：前方 15–250 公尺有資料庫測速點時，每 0.5 秒一張（測速相機的正樣本候選）
//   vision  ：模型看到測速照相或警車（分數 ≥ 0.3）時，每秒最多一張（用來找誤判與補標）
//   manual  ：按「標記警車」或鍵盤 P：存按下前 3 秒與之後 2 秒的畫面
//   light   ：模型看到紅綠燈（分數 ≥ 0.35）時，每 2 秒最多一張（紅綠燈燈號與倒數秒數的訓練／測試資料）
//   random  ：每 30 秒一張一般畫面（背景／負樣本，降低誤報）
// 存在記錄區的 dataset/ 子資料夾，檔名「段落_時間_原因.jpg」。超過配額就停止蒐集，不會刪除。

const pad = (n, w = 2) => String(n).padStart(w, '0');
const stamp = d => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;

export class Collector {
  constructor(store, video) {
    this.store = store; this.video = video;
    this.on = false; this.session = null; this.count = 0;
    this.ring = [];            // 最近 3 秒的畫面（手動標記用）
    this.pendingManual = 0;    // 手動標記後還要存到什麼時候
    this.last = { speedcam: 0, vision: 0, light: 0, random: 0, ring: 0 };
    this.busy = false;
    this.quotaBytes = 2 * 1024 ** 3;
    this.full = false;
  }

  // getCtx()：回傳目前的 { gps, ahead, dets }。自己每 0.25 秒檢查一次，不依賴辨識頻率（辨識關閉時也能蒐集）
  start(quotaBytes, getCtx) {
    this.on = true; this.quotaBytes = quotaBytes; this.full = false;
    this.session = stamp(new Date()); this.count = 0; this.ring = [];
    clearInterval(this.timer);
    this.timer = setInterval(() => this.tick(getCtx()), 250);
  }
  stop() { this.on = false; this.ring = []; clearInterval(this.timer); }

  markManual() {
    if (!this.on) return false;
    const now = Date.now();
    for (const f of this.ring) this.#save(f, 'manual').catch(e => console.warn('存檔失敗', e));
    this.ring = [];
    this.pendingManual = now + 2000;
    return true;
  }

  // 定時呼叫；辨識結果出來時也會呼叫一次（讓「模型看到」的畫面和辨識結果對得上）
  // ctx：{ gps, ahead, dets, light }
  async tick(ctx) {
    if (!this.on || this.busy || !this.video.videoWidth) return;
    const now = Date.now();
    if (this.store.used('dataset') > this.quotaBytes) { this.full = true; return; }
    let reason = null;
    const camD = ctx.ahead?.distance;
    if (now < this.pendingManual && now - this.last.ring >= 500) reason = 'manual';
    else if (camD != null && camD >= 15 && camD <= 250 && now - this.last.speedcam >= 500) reason = 'speedcam';
    else if (ctx.dets?.some(d => (d.label === 'speed_camera' || d.label === 'police_car') && d.score >= 0.3) && now - this.last.vision >= 1000) reason = 'vision';
    else if (ctx.dets?.some(d => d.label === 'traffic light' && d.score >= 0.35) && now - this.last.light >= 2000) reason = 'light';
    else if (now - this.last.random >= 30000) reason = 'random';
    const wantRing = now - this.last.ring >= 500;
    if (!reason && !wantRing) return;
    this.busy = true;
    try {
      const f = await this.#grab(ctx, now);
      if (!f) { this.skippedBlack = (this.skippedBlack || 0) + 1; return; }
      if (wantRing || reason === 'manual') {
        this.last.ring = now;
        this.ring.push(f);
        while (this.ring.length && now - this.ring[0].t > 3000) this.ring.shift();
      }
      if (reason) {
        this.last[reason === 'manual' ? 'ring' : reason] = now;
        if (reason === 'manual') this.ring = this.ring.filter(x => x !== f);
        await this.#save(f, reason);
      }
    } catch (e) {
      console.warn('蒐集畫面失敗', e);
    } finally { this.busy = false; }
  }

  async #grab(ctx, now) {
    const v = this.video, w = v.videoWidth, h = v.videoHeight;
    this.canvas ??= new OffscreenCanvas(w, h);
    if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
    const g = this.canvas.getContext('2d', { willReadFrequently: true });
    g.drawImage(v, 0, 0, w, h);
    // 全黑畫面不存：鏡頭剛開還沒出畫面、或鏡頭暫時沒送影格（2026-12-21 夜間資料有 6 張亮度剛好為 0）。
    // 真實夜景即使很暗也會有路燈、雜訊，最亮的點不會是 0。
    const d = g.getImageData(0, 0, w, h).data;
    let max = 0;
    for (let i = 0; i < d.length; i += 4 * 97) { const y = d[i] + d[i + 1] + d[i + 2]; if (y > max) max = y; }
    if (max < 12) return null;
    const blob = await this.canvas.convertToBlob({ type: 'image/jpeg', quality: 0.9 });
    const gps = ctx.gps, a = ctx.ahead;
    return {
      t: now, blob, w, h,
      meta: {
        session: this.session, time: new Date(now).toISOString(),
        lat: gps?.lat ?? null, lon: gps?.lon ?? null, kmh: gps?.speed != null ? +(gps.speed * 3.6).toFixed(1) : null,
        heading: gps?.heading != null ? Math.round(gps.heading) : null, acc: gps?.acc != null ? Math.round(gps.acc) : null,
        cam: a ? { id: a.cam.i, dist: Math.round(a.distance), limit: a.cam.limit, addr: a.cam.addr, lat: a.cam.lat, lon: a.cam.lon } : null,
        dets: (ctx.dets || []).map(d => ({
          label: d.label, score: +d.score.toFixed(3), box: d.box.map(x => +x.toFixed(4)),
          // 紅綠燈：App 當下判斷的燈號、箭頭、倒數（規則式，未經人工確認）
          ...(d.tl ? { tl: { color: d.tl.color, lamps: d.tl.lamps.map(l => ({ color: l.color, shape: l.shape })), countdown: d.tl.countdown?.value ?? null } } : {}),
        })),
        light: ctx.light ? { color: ctx.light.color, arrows: ctx.light.arrows, countdown: ctx.light.countdown } : null,
      },
    };
  }

  async #save(f, reason) {
    const d = new Date(f.t);
    const name = `${this.session}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}${pad(d.getMilliseconds(), 3)}_${reason}`;
    const label = { w: f.w, h: f.h, boxes: [], reviewed: false, meta: { ...f.meta, reason } };
    await this.store.write('dataset', name + '.jpg', f.blob);
    await this.store.write('dataset', name + '.json', new Blob([JSON.stringify(label)], { type: 'application/json' }));
    this.count++;
  }
}
