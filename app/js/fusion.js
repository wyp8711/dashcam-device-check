// 實拍辨識與 GPS 測速點資料庫的協同判斷（只有自訓模型含 speed_camera / police_car 類別時才會作用）。
//
// 原則：
// 1. 測速照相以 GPS 資料庫為主：資料庫的提醒照舊（speedcam.js），畫面辨識只用來「確認」或「補漏」。
//    - 資料庫前方有測速點，畫面也連續看到相機箱 → 標成「已目視確認」，不重複語音。
//    - 畫面連續看到相機箱，但前方 600 公尺內資料庫沒有測速點 → 提醒「疑似測速照相」，並記下位置。
//      注意：路邊有不少備用空桿或沒在執法的相機箱（例如臺東縣公告 15 支、民眾數到 27 支，警方說其餘是備用桿），
//      所以用「疑似」，也不會因此觸發超速提醒。
// 2. 警車沒有資料庫，只靠畫面：連續看到才提醒，並有冷卻時間，避免一直講話。
// 3. 「連續看到」= 最近 1.5 秒內至少 3 次辨識命中（電腦每秒辨識 10 次約 0.3 秒就能確認；手機頻率低時改成 2 次）。

const THR = { speed_camera: 0.5, police_car: 0.55 };
const WINDOW_MS = 1500;
const COOLDOWN = { police: 90e3, unknownCam: 60e3 };

export class VisionAlerts {
  constructor() {
    this.hits = { speed_camera: [], police_car: [] }; // 命中時間
    this.runs = [];                                    // 最近辨識的時間
    this.last = { police: 0, unknownCam: 0 };
    this.confirmed = new Map();                        // 測速點 index → 目視確認時間
    this.unknown = JSON.parse(localStorage.getItem('dashcam.unknownCams') || '[]');
  }

  // dets：辨識結果；ctx：{ ahead：前方最近的資料庫測速點, alerted(i)：資料庫是否已提醒過, gps }
  // 回傳要發出的提醒 [{ text, kind }]
  update(dets, ctx, now = Date.now()) {
    this.runs.push(now);
    this.runs = this.runs.filter(t => now - t < WINDOW_MS);
    const need = this.runs.length >= 5 ? 3 : 2;
    const out = [];
    const seen = {};
    for (const c of Object.keys(this.hits)) {
      if (dets.some(d => d.label === c && d.score >= THR[c])) this.hits[c].push(now);
      this.hits[c] = this.hits[c].filter(t => now - t < WINDOW_MS);
      seen[c] = this.hits[c].length >= need;
    }

    if (seen.speed_camera) {
      const a = ctx.ahead;
      if (a && a.distance < 600) {
        if (!this.confirmed.has(a.cam.i)) {
          this.confirmed.set(a.cam.i, now);
          // 資料庫的提醒還沒講（例如 GPS 延遲），由畫面先講
          if (!ctx.alerted(a.cam.i)) out.push({ kind: 'cam', text: '前方測速照相' });
        }
      } else if (now - this.last.unknownCam > COOLDOWN.unknownCam) {
        this.last.unknownCam = now;
        out.push({ kind: 'unknownCam', text: '前方疑似測速照相' });
        if (ctx.gps) {
          this.unknown.push({ t: new Date(now).toISOString(), lat: +ctx.gps.lat.toFixed(6), lon: +ctx.gps.lon.toFixed(6), heading: ctx.gps.heading != null ? Math.round(ctx.gps.heading) : null });
          this.unknown = this.unknown.slice(-300);
          localStorage.setItem('dashcam.unknownCams', JSON.stringify(this.unknown));
        }
      }
    }
    if (seen.police_car && now - this.last.police > COOLDOWN.police) {
      this.last.police = now;
      out.push({ kind: 'police', text: '注意，附近有警車' });
    }
    for (const [i, t] of this.confirmed) if (now - t > 600e3) this.confirmed.delete(i);
    return out;
  }

  isConfirmed(i) { return this.confirmed.has(i); }
}
