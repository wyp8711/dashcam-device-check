// 錄影核心：鏡頭以事故畫質持續擷取，同時編碼兩路——
//   日常路：縮小（預設寬 320、15fps），切成固定長度片段（1–30 分鐘）存到 daily/；
//          瀏覽器支援 createWritable 時邊錄邊寫進檔案，不把整段放在記憶體。
//          每段另存同名的 _sensors.json（這段時間的 GPS 與加速度，有才記）。
//   高畫質路：事故畫質，平常只放在記憶體的環形緩衝（保留事發前 N 秒），
//            觸發事故時把緩衝接上即時畫面，分段存到 event/，直到手動停止或配額用完。
import { Muxer, ArrayBufferTarget, StreamTarget } from './vendor/mp4-muxer.mjs';

const KEY_US = 1_000_000; // 每秒一個關鍵影格，切段與前置緩衝都以關鍵影格為界

// H.264 level：依每秒 macroblock 數挑最小可用的
const AVC_LEVELS = [
  [0x1e, 40500, 1620], [0x1f, 108000, 3600], [0x20, 216000, 5120], [0x28, 245760, 8192],
  [0x2a, 522240, 8704], [0x33, 983040, 36864], [0x34, 2073600, 36864],
];
function avcLevel(w, h, fps) {
  const fs = Math.ceil(w / 16) * Math.ceil(h / 16);
  const mbps = fs * fps;
  return (AVC_LEVELS.find(([, m, f]) => mbps <= m && fs <= f) || AVC_LEVELS.at(-1))[0];
}
const hex = n => n.toString(16).padStart(2, '0').toUpperCase();
function codecCandidates(w, h, fps) {
  const L = hex(avcLevel(w, h, fps));
  return [
    ['avc', `avc1.6400${L}`], ['avc', `avc1.4D00${L}`], ['avc', `avc1.42E0${L}`],
    ['vp9', 'vp09.00.40.08'], ['vp9', 'vp09.00.10.08'],
  ];
}

const even = n => Math.max(2, Math.round(n / 2) * 2);
export const wallTime = tsUs => new Date(performance.timeOrigin + tsUs / 1000);
export function stamp(d) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// 一路編碼器
class EncStream {
  constructor(name, { width, height, fps, bitrate }) {
    Object.assign(this, { name, width: even(width), height: even(height), fps, bitrate });
    this.lastKey = -Infinity;
    this.frames = 0; this.dropped = 0; this.bytes = 0;
    this.decoderConfig = null;
    this.onChunk = () => {};
  }
  async init() {
    if (typeof VideoEncoder === 'undefined') throw new Error('這個瀏覽器不支援 WebCodecs VideoEncoder');
    for (const [mux, codec] of codecCandidates(this.width, this.height, this.fps)) {
      const cfg = {
        codec, width: this.width, height: this.height, bitrate: this.bitrate,
        framerate: this.fps, latencyMode: 'realtime',
        ...(mux === 'avc' ? { avc: { format: 'avc' } } : {}),
      };
      try {
        const s = await VideoEncoder.isConfigSupported(cfg);
        if (!s.supported) continue;
        this.cfg = cfg; this.muxCodec = mux;
        break;
      } catch { /* 試下一個 */ }
    }
    if (!this.cfg) throw new Error(`找不到可用的編碼設定（${this.width}×${this.height}@${this.fps}）`);
    this.enc = new VideoEncoder({
      output: (chunk, meta) => {
        if (meta?.decoderConfig) this.decoderConfig = meta.decoderConfig;
        this.bytes += chunk.byteLength;
        this.onChunk(chunk);
      },
      error: e => { this.error = e; },
    });
    this.enc.configure(this.cfg);
  }
  encode(frame, ts) {
    if (!this.enc || this.enc.state !== 'configured' || this.enc.encodeQueueSize > 4) { this.dropped++; return; }
    const keyFrame = ts - this.lastKey >= KEY_US;
    if (keyFrame) this.lastKey = ts;
    this.enc.encode(frame, { keyFrame });
    this.frames++;
  }
  async close() {
    if (!this.enc || this.enc.state === 'closed') return;
    try { await this.enc.flush(); } catch { /* 忽略 */ }
    try { this.enc.close(); } catch { /* 忽略 */ }
  }
}

// 把編碼後的片段接成一個個 MP4。每到 maxUs 之後的第一個關鍵影格就換新檔。
// openFile(startTs) 有給時改用串流寫檔：回傳 { name, writable: Promise<FileSystemWritableFileStream> }，
// 影片資料每累積約 4MB 就寫進檔案，記憶體只放索引表；沒給就整段放記憶體，結束時一次交給 onFile。
class Segmenter {
  constructor(stream, maxUs, onFile, openFile = null) {
    Object.assign(this, { stream, maxUs, onFile, openFile });
    this.mux = null; this.bytes = 0; this.start = 0; this.last = 0; this.count = 0;
  }
  add(chunk) {
    if (this.mux && chunk.type === 'key' && chunk.timestamp - this.start >= this.maxUs) this.finish();
    if (!this.mux) {
      if (chunk.type !== 'key' || !this.stream.decoderConfig) return;
      this.start = chunk.timestamp; this.bytes = 0; this.first = true;
      let target, fastStart = 'in-memory';
      this.file = null;
      if (this.openFile) {
        const file = this.file = this.openFile(chunk.timestamp);
        // 寫入依序串成一條 Promise 鏈；任何一步失敗就記下錯誤，之後的寫入略過
        file.chain = file.writable;
        target = new StreamTarget({
          chunked: true, chunkSize: 4 * 1024 * 1024,
          onData: (data, position) => {
            file.chain = file.chain.then(async w => { if (!file.error) await w.write({ type: 'write', position, data }); return w; })
              .catch(e => { file.error ??= e; return file.writable; });
          },
        });
        fastStart = false;
      } else {
        target = this.target = new ArrayBufferTarget();
      }
      this.mux = new Muxer({
        target,
        video: { codec: this.stream.muxCodec, width: this.stream.width, height: this.stream.height, frameRate: Math.round(this.stream.fps) },
        fastStart,
        firstTimestampBehavior: 'offset',
      });
    }
    const meta = this.first ? { decoderConfig: this.stream.decoderConfig } : undefined;
    if (chunk.duration != null) this.mux.addVideoChunk(chunk, meta);
    else {
      // 有些瀏覽器編碼輸出不帶 duration，補上名目影格長度
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      this.mux.addVideoChunkRaw(data, chunk.type, chunk.timestamp, Math.round(1e6 / this.stream.fps), meta);
    }
    this.first = false;
    this.bytes += chunk.byteLength;
    this.last = chunk.timestamp;
  }
  get durationUs() { return this.mux ? this.last - this.start : 0; }
  finish() {
    if (!this.mux) return;
    const mux = this.mux; this.mux = null;
    const info = { start: this.start, end: this.last, index: ++this.count };
    try {
      mux.finalize();
    } catch (e) { console.error('finalize', e); this.count--; return; }
    if (this.file) {
      const file = this.file; this.file = null;
      this.onFile({ ...info, name: file.name, done: file.chain.then(async w => {
        if (file.error) { await w.abort?.().catch(() => {}); throw file.error; }
        await w.close();
      }) });
    } else {
      this.onFile({ ...info, buffer: this.target.buffer });
    }
  }
}

export const QUALITY = {
  max: { label: '裝置上限（≤1080p60）', w: 1920, h: 1080, fps: 60 },
  '1080p60': { label: '1080p 60fps', w: 1920, h: 1080, fps: 60 },
  '1080p30': { label: '1080p 30fps', w: 1920, h: 1080, fps: 30 },
  '720p60': { label: '720p 60fps', w: 1280, h: 720, fps: 60 },
  '720p30': { label: '720p 30fps', w: 1280, h: 720, fps: 30 },
};

export class Recorder extends EventTarget {
  constructor(video, store) {
    super();
    this.video = video;
    this.store = store;
    this.running = false;
    this.event = null;
    this.ring = [];
    this.getOverlay = () => '';
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  async openCamera(settings) {
    this.closeCamera();
    const q = QUALITY[settings.eventQuality] || QUALITY.max;
    const video = {
      width: { ideal: q.w }, height: { ideal: q.h }, frameRate: { ideal: q.fps },
      ...(settings.cameraId ? { deviceId: { exact: settings.cameraId } } : { facingMode: { ideal: 'environment' } }),
    };
    this.stream = await navigator.mediaDevices.getUserMedia({ video, audio: false });
    this.track = this.stream.getVideoTracks()[0];
    this.video.srcObject = this.stream;
    this.video.muted = true;
    await this.video.play().catch(() => {});
    if (!this.video.videoWidth) await new Promise(r => this.video.addEventListener('loadedmetadata', r, { once: true }));
    const s = this.track.getSettings();
    this.cam = {
      width: s.width || this.video.videoWidth, height: s.height || this.video.videoHeight,
      fps: Math.min(s.frameRate || q.fps, q.fps), label: this.track.label,
    };
    return this.cam;
  }

  closeCamera() {
    this.stream?.getTracks().forEach(t => t.stop());
    this.stream = null;
  }

  async start(settings) {
    if (this.running) return;
    this.settings = settings;
    if (!this.stream) await this.openCamera(settings);
    const { width, height, fps } = this.cam;
    // 日常路：寬度依設定，高度維持鏡頭長寬比
    const dw = Math.min(settings.dailyWidth, width);
    const dh = dw * height / width;
    const dfps = Math.min(settings.dailyFps, fps);
    this.daily = new EncStream('daily', { width: dw, height: dh, fps: dfps, bitrate: Math.min(2e6, Math.max(200e3, dw * dh * dfps * 0.25)) });
    this.hi = new EncStream('hi', { width, height, fps, bitrate: Math.min(12e6, Math.max(2e6, width * height * fps * 0.1)) });
    await this.daily.init();
    await this.hi.init();

    this.canvas = document.createElement('canvas');
    this.canvas.width = this.daily.width; this.canvas.height = this.daily.height;
    this.ctx = this.canvas.getContext('2d');

    // 串流寫檔：長片段（最長 30 分鐘）不必整段放記憶體。舊版 Safari 沒有 createWritable，退回記憶體。
    const openFile = this.store.canStream ? startTs => {
      const name = `${stamp(wallTime(startTs))}.mp4`;
      // 先依預估大小騰出空間，避免邊錄邊寫時超出日常配額一整段
      const est = this.daily.bitrate / 8 * settings.segmentMinutes * 60 * 1.1;
      return { name, writable: this.store.enforceDaily(this.settings.dailyQuotaBytes - est).then(() => this.store.openWritable('daily', name)) };
    } : null;
    this.streaming = !!openFile;
    this.dailySeg = new Segmenter(this.daily, settings.segmentMinutes * 60e6, f => this.#saveDaily(f), openFile);
    this.daily.onChunk = c => this.dailySeg.add(c);
    this.hi.onChunk = c => this.#onHiChunk(c);
    this.ring = [];
    this.nextDaily = 0;
    this.lastTs = 0;
    this.running = true;
    this.#pump();
    this.emit('state', { running: true });
  }

  #pump() {
    const v = this.video;
    if (typeof v.requestVideoFrameCallback === 'function') {
      const loop = () => { if (!this.running) return; this.#onFrame(); v.requestVideoFrameCallback(loop); };
      v.requestVideoFrameCallback(loop);
    } else {
      this.timer = setInterval(() => this.running && this.#onFrame(), 1000 / this.cam.fps);
    }
  }

  #onFrame() {
    let ts = Math.round(performance.now() * 1000);
    if (ts <= this.lastTs) ts = this.lastTs + 1;
    this.lastTs = ts;
    try {
      const f = new VideoFrame(this.video, { timestamp: ts, duration: Math.round(1e6 / this.hi.fps) });
      this.hi.encode(f, ts);
      f.close();
    } catch (e) { this.hi.dropped++; }
    if (ts >= this.nextDaily) {
      const period = 1e6 / this.daily.fps;
      this.nextDaily = Math.max(this.nextDaily + period, ts + period * 0.75);
      const { ctx, canvas } = this;
      ctx.drawImage(this.video, 0, 0, canvas.width, canvas.height);
      const text = this.getOverlay();
      if (text) {
        // 字高為畫面高度的 1/32（320×180 約 5.6px），各解析度等比例；5px 以下讀不出來，所以設下限
        const fs = Math.max(5, canvas.height / 32);
        ctx.font = `${fs}px system-ui, sans-serif`;
        ctx.fillStyle = 'rgba(0,0,0,.55)';
        ctx.fillRect(0, canvas.height - fs * 1.5, ctx.measureText(text).width + fs, fs * 1.5);
        ctx.fillStyle = '#fff';
        ctx.fillText(text, fs / 2, canvas.height - fs * 0.4);
      }
      try {
        const f = new VideoFrame(canvas, { timestamp: ts, duration: Math.round(1e6 / this.daily.fps) });
        this.daily.encode(f, ts);
        f.close();
      } catch (e) { this.daily.dropped++; }
    }
  }

  #onHiChunk(c) {
    const preUs = this.settings.preSeconds * 1e6;
    this.ring.push(c);
    // 保留：最前面一定是關鍵影格，且離最新畫面至少 preSeconds 秒
    for (;;) {
      let k = -1;
      for (let i = 1; i < this.ring.length; i++) if (this.ring[i].type === 'key') { k = i; break; }
      if (k < 0 || this.ring[k].timestamp > c.timestamp - preUs) break;
      this.ring.splice(0, k);
    }
    if (this.event) {
      this.event.seg.add(c);
      const pending = this.event.pending + this.event.seg.bytes;
      if (this.store.used('event') + pending + 2e6 >= this.settings.eventQuotaBytes) {
        this.stopEvent('事故影像配額已滿');
      }
    }
  }

  get bufferedSeconds() {
    if (this.ring.length < 2) return 0;
    return (this.ring.at(-1).timestamp - this.ring[0].timestamp) / 1e6;
  }

  // 觸發事故錄影。reason: '手動' / '加速度異常' …；info 會存進同名的 _info.json
  triggerEvent(reason, info = {}) {
    if (!this.running) return false;
    if (this.event) { this.event.triggers.push({ reason, at: new Date().toISOString(), ...info }); return false; }
    const startTs = this.ring[0]?.timestamp ?? Math.round(performance.now() * 1000);
    const id = 'EVT_' + stamp(wallTime(startTs));
    const ev = {
      id, pending: 0, startTs,
      triggers: [{ reason, at: new Date().toISOString(), ...info }],
      files: [],
    };
    ev.seg = new Segmenter(this.hi, this.settings.eventPartMinutes * 60e6, f => this.#saveEvent(ev, f));
    this.event = ev;
    for (const c of this.ring) ev.seg.add(c);
    this.emit('event', { active: true, id, reason, preSeconds: this.bufferedSeconds });
    return true;
  }

  stopEvent(why = '手動停止') {
    const ev = this.event;
    if (!ev) return;
    this.event = null;
    ev.seg.finish();
    ev.stopReason = why;
    ev.endedAt = new Date().toISOString();
    const info = {
      id: ev.id, startedAt: wallTime(ev.startTs).toISOString(), endedAt: ev.endedAt, stopReason: why,
      triggers: ev.triggers, files: ev.files, camera: this.cam, codec: this.hi.cfg.codec,
      gps: this.gpsTrack?.(ev.startTs) ?? [],
      sensors: this.sensorLog?.slice(ev.startTs, Math.round(performance.now() * 1000)) ?? null,
    };
    this.store.write('event', `${ev.id}_info.json`, new Blob([JSON.stringify(info, null, 1)], { type: 'application/json' }))
      .catch(e => this.emit('error', { message: '事故資訊寫入失敗：' + e.message }));
    this.emit('event', { active: false, id: ev.id, reason: why });
  }

  #saveDaily(f) {
    const name = f.name ?? `${stamp(wallTime(f.start))}.mp4`;
    const size = f.buffer?.byteLength ?? 0;
    const written = f.done
      ? f.done.then(() => this.store.refresh('daily', name))
      : this.store.write('daily', name, new Blob([f.buffer], { type: 'video/mp4' }));
    // 同一段時間的 GPS 與加速度（有才存）
    const sensors = this.settings.logSensors ? this.sensorLog?.slice(f.start, f.end) : null;
    written
      .then(async () => {
        if (sensors) {
          const meta = { video: name, ...sensors };
          await this.store.write('daily', name.replace(/\.mp4$/, '_sensors.json'), new Blob([JSON.stringify(meta)], { type: 'application/json' }))
            .catch(e => this.emit('error', { message: '感測紀錄寫入失敗：' + e.message }));
        }
        const removed = await this.store.enforceDaily(this.settings.dailyQuotaBytes);
        this.emit('saved', { kind: 'daily', name, removed });
      })
      .catch(async e => {
        if (f.done) {
          await this.store.remove('daily', name).catch(() => {});
          if (e.name === 'QuotaExceededError') await this.store.enforceDaily(this.store.used('daily') / 2);
          this.emit('error', { message: '日常影像寫入失敗（這一段遺失）：' + e.message });
          return;
        }
        // 裝置空間不足：刪最舊的日常影像再試一次
        if (e.name === 'QuotaExceededError' && (await this.store.enforceDaily(this.store.used('daily') - size * 2)) > 0) {
          return this.#saveDaily(f);
        }
        this.emit('error', { message: '日常影像寫入失敗：' + e.message });
      });
  }

  #saveEvent(ev, f) {
    const name = `${ev.id}_p${String(f.index).padStart(2, '0')}.mp4`;
    ev.files.push(name);
    const size = f.buffer.byteLength;
    ev.pending += size;
    this.store.write('event', name, new Blob([f.buffer], { type: 'video/mp4' }))
      .then(() => this.emit('saved', { kind: 'event', name }))
      .catch(e => {
        this.emit('error', { message: '事故影像寫入失敗：' + e.message });
        if (this.event === ev) this.stopEvent('寫入失敗（可能空間不足）');
      })
      .finally(() => { ev.pending -= size; });
  }

  async stop() {
    if (!this.running) return;
    this.running = false;
    clearInterval(this.timer);
    await Promise.all([this.daily?.close(), this.hi?.close()]);
    if (this.event) this.stopEvent('停止錄影');
    this.dailySeg?.finish();
    this.ring = [];
    this.emit('state', { running: false });
    await this.store.queue;
  }

  stats() {
    return {
      daily: this.daily && { w: this.daily.width, h: this.daily.height, fps: this.daily.fps, frames: this.daily.frames, dropped: this.daily.dropped, codec: this.daily.cfg?.codec },
      hi: this.hi && { w: this.hi.width, h: this.hi.height, fps: this.hi.fps, frames: this.hi.frames, dropped: this.hi.dropped, codec: this.hi.cfg?.codec },
      buffered: this.bufferedSeconds,
      event: this.event && { id: this.event.id, seconds: (performance.now() * 1000 - this.event.startTs) / 1e6 },
    };
  }
}
