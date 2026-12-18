// 提示：語音（優先用裝置內建、離線可用的 zh-TW 語音）或一般提示音。
let ctx = null;
let voice = null;

function pickVoice() {
  const vs = speechSynthesis.getVoices();
  const zh = vs.filter(v => /zh[-_]TW/i.test(v.lang));
  voice = zh.find(v => v.localService) || zh[0] || vs.find(v => /^zh/i.test(v.lang)) || null;
  return voice;
}

// 必須在使用者點擊時呼叫一次，iOS 才允許之後自動發聲。
export function unlockAudio() {
  try {
    ctx ??= new (window.AudioContext || window.webkitAudioContext)();
    ctx.resume?.();
  } catch { /* 忽略 */ }
  if ('speechSynthesis' in window) {
    pickVoice();
    speechSynthesis.addEventListener?.('voiceschanged', pickVoice);
    const u = new SpeechSynthesisUtterance(' ');
    u.volume = 0;
    speechSynthesis.speak(u);
  }
}

export function voiceInfo() {
  if (!('speechSynthesis' in window)) return '不支援語音';
  const v = voice || pickVoice();
  return v ? `${v.name}（${v.lang}${v.localService ? '，離線' : '，可能需要網路'}）` : '找不到中文語音';
}

export function beep(times = 2, freq = 1200) {
  if (!ctx) return;
  const t0 = ctx.currentTime;
  for (let i = 0; i < times; i++) {
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = 'square'; o.frequency.value = freq;
    const s = t0 + i * 0.25;
    g.gain.setValueAtTime(0.0001, s);
    g.gain.exponentialRampToValueAtTime(0.3, s + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, s + 0.18);
    o.connect(g).connect(ctx.destination);
    o.start(s); o.stop(s + 0.2);
  }
}

export function speak(text, interrupt = false) {
  if (!('speechSynthesis' in window)) return false;
  const u = new SpeechSynthesisUtterance(text);
  u.lang = 'zh-TW';
  if (voice || pickVoice()) u.voice = voice;
  u.rate = 1.05;
  if (interrupt) speechSynthesis.cancel();
  speechSynthesis.speak(u);
  return true;
}

// mode: 'voice' | 'beep' | 'off'
export function notify(mode, text, { urgent = false } = {}) {
  if (mode === 'off') return;
  if (mode === 'voice' && speak(text, urgent)) return;
  beep(urgent ? 3 : 2, urgent ? 1600 : 1200);
}
