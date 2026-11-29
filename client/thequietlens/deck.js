/* The Quiet Lens: the Bullshift pitch deck (three.js, one file). Served at /thequietlens by vite.config.ts. */
/* three.js is served from our own domain (vendor/three.js), not a CDN: jsDelivr is slow or blocked on some networks and the deck then never starts */
import { THREE, EffectComposer, RenderPass, UnrealBloomPass, ShaderPass, OutputPass, BokehPass, RoomEnvironment, RoundedBoxGeometry, Reflector, MeshSurfaceSampler, GLTFLoader } from "./vendor/three.js";

/* Simplex 3D noise by Ian McEwan, Ashima Arts (MIT License), github.com/ashima/webgl-noise */
const SNOISE = `
vec3 mod289(vec3 x){return x-floor(x*(1./289.))*289.;}
vec4 mod289(vec4 x){return x-floor(x*(1./289.))*289.;}
vec4 permute(vec4 x){return mod289(((x*34.)+1.)*x);}
vec4 taylorInvSqrt(vec4 r){return 1.79284291400159-.85373472095314*r;}
float snoise(vec3 v){
  const vec2 C=vec2(1./6.,1./3.); const vec4 D=vec4(0.,.5,1.,2.);
  vec3 i=floor(v+dot(v,C.yyy)); vec3 x0=v-i+dot(i,C.xxx);
  vec3 g=step(x0.yzx,x0.xyz); vec3 l=1.-g; vec3 i1=min(g.xyz,l.zxy); vec3 i2=max(g.xyz,l.zxy);
  vec3 x1=x0-i1+C.xxx; vec3 x2=x0-i2+C.yyy; vec3 x3=x0-D.yyy;
  i=mod289(i);
  vec4 p=permute(permute(permute(i.z+vec4(0.,i1.z,i2.z,1.))+i.y+vec4(0.,i1.y,i2.y,1.))+i.x+vec4(0.,i1.x,i2.x,1.));
  float n_=.142857142857; vec3 ns=n_*D.wyz-D.xzx;
  vec4 j=p-49.*floor(p*ns.z*ns.z);
  vec4 x_=floor(j*ns.z); vec4 y_=floor(j-7.*x_);
  vec4 x=x_*ns.x+ns.yyyy; vec4 y=y_*ns.x+ns.yyyy; vec4 h=1.-abs(x)-abs(y);
  vec4 b0=vec4(x.xy,y.xy); vec4 b1=vec4(x.zw,y.zw);
  vec4 s0=floor(b0)*2.+1.; vec4 s1=floor(b1)*2.+1.; vec4 sh=-step(h,vec4(0.));
  vec4 a0=b0.xzyw+s0.xzyw*sh.xxyy; vec4 a1=b1.xzyw+s1.xzyw*sh.zzww;
  vec3 p0=vec3(a0.xy,h.x); vec3 p1=vec3(a0.zw,h.y); vec3 p2=vec3(a1.xy,h.z); vec3 p3=vec3(a1.zw,h.w);
  vec4 norm=taylorInvSqrt(vec4(dot(p0,p0),dot(p1,p1),dot(p2,p2),dot(p3,p3)));
  p0*=norm.x; p1*=norm.y; p2*=norm.z; p3*=norm.w;
  vec4 m=max(.6-vec4(dot(x0,x0),dot(x1,x1),dot(x2,x2),dot(x3,x3)),0.); m=m*m;
  return 42.*dot(m*m,vec4(dot(p0,x0),dot(p1,x1),dot(p2,x2),dot(p3,x3)));
}`;
const NOAUTO = location.search.includes("hq");

const W = 1920, H = 1080;
const C = { room:"#070a12", ink:"#e9ecf3", dim:"#7c8499", blue:"#3b6bff", lens:"#5cf08a", red:"#ff5a4f", paper:"#eef1f6", rule:"#f2d27a" };
const F = {
  d: w => `${w} %spx "Bricolage Grotesque","Helvetica Neue",Arial,sans-serif`,
  b: w => `${w} %spx Inter,system-ui,sans-serif`,
  m: w => `${w} %spx "IBM Plex Mono",ui-monospace,Menlo,monospace`,
  a: w => `${w} %spx Arial,Helvetica,sans-serif`,
};
const REDUCED = matchMedia("(prefers-reduced-motion: reduce)").matches;
const rawNow = () => performance.now() / 1000;
let pausedAt = null, pauseOff = 0;   // P pauses everything: one clock drives every animation
const now = () => (pausedAt ?? rawNow()) - pauseOff;
function setPaused(on) { if (on && pausedAt == null) pausedAt = rawNow(); else if (!on && pausedAt != null) { pauseOff += rawNow() - pausedAt; pausedAt = null; } audioPause(on); }

/* ---------- math ---------- */
const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const lerp = (a, b, t) => a + (b - a) * t;
const fract = x => x - Math.floor(x);
const sub = (p, a, b) => clamp((p - a) / (b - a));
const ease = t => t < .5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
const out = t => 1 - Math.pow(1 - t, 3);
/* CSS-style cubic-bezier(x1, y1, x2, y2) easing, solved for x with Newton steps and a bisection fallback */
function cubicBezier(x1, y1, x2, y2) {
  const bx = (t, a, b) => 3 * a * (1 - t) * (1 - t) * t + 3 * b * (1 - t) * t * t + t * t * t;
  const dx = (t, a, b) => 3 * a * (1 - t) * (1 - t) + 6 * (b - a) * (1 - t) * t + 3 * (1 - b) * t * t;
  return x => { if (x <= 0) return 0; if (x >= 1) return 1; let t = x;
    for (let i = 0; i < 6; i++) { const d = dx(t, x1, x2); if (Math.abs(d) < 1e-6) break; t -= (bx(t, x1, x2) - x) / d; }
    if (t < 0 || t > 1 || Math.abs(bx(t, x1, x2) - x) > 1e-4) { let lo = 0, hi = 1; t = x; for (let i = 0; i < 30; i++) { if (bx(t, x1, x2) < x) lo = t; else hi = t; t = (lo + hi) / 2; } }
    return bx(t, y1, y2); };
}
const easeFlight = cubicBezier(.65, 0, .35, 1);
const bez3 = (a, b, c, d, t, o) => { const u = 1 - t; return o.set(
  u * u * u * a.x + 3 * u * u * t * b.x + 3 * u * t * t * c.x + t * t * t * d.x,
  u * u * u * a.y + 3 * u * u * t * b.y + 3 * u * t * t * c.y + t * t * t * d.y,
  u * u * u * a.z + 3 * u * u * t * b.z + 3 * u * t * t * c.z + t * t * t * d.z); };
function bounceOut(x) { const n = 7.5625, d = 2.75; if (x < 1 / d) return n * x * x; if (x < 2 / d) return n * (x -= 1.5 / d) * x + .75; if (x < 2.5 / d) return n * (x -= 2.25 / d) * x + .9375; return n * (x -= 2.625 / d) * x + .984375; }
function rng(seed) { return () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }

/* ---------- 2D drawing helpers (overlay and textures) ---------- */
/* readable from the back of a room: on the stage overlay, small card text is scaled up.
   1920x1080 px = a 960x540 pt slide, so 28 px = 14 pt (minimum labels), 40 px = 20 pt (body). Large type is left alone. */
let TXT_UP = false;
const rs = size => TXT_UP && size < 36 ? Math.max(28, Math.round(size * 1.42)) : size;
function font(kind, w, size) { return F[kind](w).replace("%s", rs(size)); }
const CARD_K = 1.3;   // hand-laid HUD cards grow as a whole: 22 px mono lines become ~29 px, 30 px titles ~39 px
function growBegin(g, ax, ay, k = CARD_K) { g.save(); g.translate(ax, ay); g.scale(k, k); g.translate(-ax, -ay); const was = TXT_UP; TXT_UP = false; return was; }
function growEnd(g, was) { g.restore(); TXT_UP = was; }
function text(g, s, x, y, o = {}) {
  if ((o.alpha ?? 1) <= 0) return;
  g.save();
  g.globalAlpha *= o.alpha ?? 1;
  g.font = font(o.font || "b", o.weight || 400, o.size || 32);
  g.fillStyle = o.color || C.ink;
  g.textAlign = o.align || "left";
  g.textBaseline = o.base || "alphabetic";
  if ("letterSpacing" in g) g.letterSpacing = (o.track || 0) + "px";
  if (o.glow) { g.shadowColor = o.glow; g.shadowBlur = o.blur || 18; }
  g.fillText(s, x, y);
  g.restore();
}
function wrap(g, s, maxW, f) {
  g.save(); g.font = f;
  const words = s.split(" "), lines = []; let line = "";
  for (const w of words) { const t = line ? line + " " + w : w; if (g.measureText(t).width > maxW && line) { lines.push(line); line = w; } else line = t; }
  if (line) lines.push(line); g.restore(); return lines;
}
function para(g, s, x, y, maxW, o = {}) {
  const size = o.size || 32, lh = o.lh || rs(size) * 1.25;
  const lines = wrap(g, s, maxW, font(o.font || "b", o.weight || 400, size));
  lines.forEach((l, i) => text(g, l, x, y + i * lh, o));
  return lines.length * lh;
}
function rrect(g, x, y, w, h, r) { g.beginPath(); g.roundRect ? g.roundRect(x, y, w, h, r) : g.rect(x, y, w, h); }
/* headlines rise in word by word */
const capMem = new Map();
function caption(g, s, a, maxW = 1240) {
  if (a <= 0 || !s || g.globalAlpha < .02) return;   // not "seen" yet: the words rise in when the act title clears
  const tt = now(); let m = capMem.get(s);
  if (!m || tt - m.last > 1.5) { m = { t0: tt }; capMem.set(s, m); }
  m.last = tt;
  const f = font("d", 600, 60), lines = wrap(g, s, maxW, f);
  g.save(); g.font = f; if ("letterSpacing" in g) g.letterSpacing = "-1px";
  const sp = g.measureText(" ").width; let k = 0;
  lines.forEach((line, li) => {
    let x = 120;
    for (const w of line.split(" ")) {
      const e = REDUCED ? 1 : out(sub(tt - m.t0, k * .05, k * .05 + .5));
      text(g, w, x, 150 + li * 70 + (1 - e) * 26, { font: "d", weight: 600, size: 60, alpha: a * e, track: -1 });
      x += g.measureText(w).width + sp; k++;
    }
  });
  g.restore();
}
function eyebrow(g, s, a = 1) { text(g, s.toUpperCase(), 122, 82, { font: "m", weight: 500, size: 20, color: C.dim, alpha: a, track: 3 }); }
function demoTag(g, a = 1) { text(g, "DEMO SCENARIO · SAM LEE, A CLIENT", W - 120, 82, { font: "m", size: 18, color: C.dim, align: "right", alpha: a * .8, track: 2 }); }
/* The Even G2 lens. lines: [{t, size, dim, w}] */
function lens(g, x, y, w, lines, a, jitter = 0) {
  a *= 1 - .92 * youFocus; if (a <= 0.01) return 0;
  const gw = growBegin(g, x < W / 2 ? x : x + w, y);
  let h = 34; lines.forEach(l => h += (l.size || 26) * 1.45); h += 12;
  g.save(); for (const l of lines) { g.font = font("m", l.w ? 500 : 400, l.size || 26); const need = g.measureText(l.t).width + 76; if (need > w) { if (x >= W / 2) x -= need - w; w = need; } } g.restore();
  const e = out(a);
  g.save(); g.globalAlpha *= a;
  g.translate(jitter ? (fract(Math.sin(Math.floor(now() * 24) * 91.7) * 4375.5) - .5) * jitter : 0, (1 - e) * 14);
  cyberFrame(g, x, y, w, h, C.lens, { fill: CARD.hud });
  let cy = y + 28;
  for (const l of lines) {
    const s = l.size || 26, sr = s; cy += sr * 1.1;
    text(g, l.t, x + 36, cy, CARD.hudText({ weight: l.w ? 500 : 400, size: s, alpha: l.dim ? .66 : 1 }));
    cy += sr * .35;
  }
  g.restore(); growEnd(g, gw);
  return h * CARD_K;
}
/* ---------- the deck's cards: one plate and one type scale everywhere ----------
   plate: dark, 8 px corners, no border, no shadow; a 2 px line on the left in the speaker's colour
   (blue: you and your sources, red: Sam, green: the Even G2 lens, gold: your rules).
   type: a mono label, regular-weight body, medium titles, a muted grey for secondary lines. */
const CARD = {
  fill: "rgba(8,12,24,.86)", hud: "rgba(4,15,9,.88)", ink: "#e7ebf4", sub: "#a3abbf",
  label: (color, o = {}) => ({ font: "m", weight: 400, size: 16, color, track: 2.5, ...o }),
  body: (o = {}) => ({ font: "b", weight: 400, size: 28, color: CARD.ink, ...o }),
  title: (o = {}) => ({ font: "b", weight: 500, size: 30, color: "#f2f5fb", ...o }),
  note: (o = {}) => ({ font: "b", weight: 400, size: 19, color: CARD.sub, ...o }),
  hudText: (o = {}) => ({ font: "m", weight: 400, size: 26, color: C.lens, glow: "rgba(92,240,138,.28)", blur: 6, ...o }),
};
/* one focus at a time: while you speak (the subtitle), cards step back and text in 3D dims to background */
let youFocus = 0, youFocusNext = 0;
function cyberFrame(g, x, y, w, h, accent, o = {}) {   // (kept name) the one card plate
  rrect(g, x, y, w, h, 8); g.fillStyle = o.fill || CARD.fill; g.fill();
  if (o.selected) { g.strokeStyle = hexA(accent, .55); g.lineWidth = 1.5; g.stroke(); }
  g.fillStyle = accent; g.fillRect(x + 16, y + 20, 2, h - 40);
}
function texCard(x, w, h, accent, fill = "rgba(8,12,24,.95)") {   // the same plate, drawn into a 3D card's texture
  rrect(x, 4, 4, w - 8, h - 8, 16); x.fillStyle = fill; x.fill();
  x.fillStyle = accent; x.fillRect(30, 30, 4, h - 60);
}
function hexA(hex, a) { if (hex[0] !== "#") return hex; const n = parseInt(hex.slice(1), 16); return `rgba(${n >> 16 & 255},${n >> 8 & 255},${n & 255},${a})`; }
function cyberTitle(g, s, x, y, o) {   // a title with a faint red/cyan split, like a signal
  text(g, s, x - 1.5, y, { ...o, color: "rgba(255,80,90,.35)" }); text(g, s, x + 1.5, y, { ...o, color: "rgba(80,220,255,.35)" }); text(g, s, x, y, o);
}
function bubble(g, s, x, y, maxW, a, o = {}) {   // a quote: dark glass, a coloured accent bar, mono source line
  if (!o.keep) a *= 1 - .92 * youFocus; if (a <= 0.01) return 0;
  const size = Math.min(o.size || 30, 30), lh = rs(size) * 1.38, lines = wrap(g, s, maxW - 76, font("b", 400, size));
  const h = lines.length * lh + 50 + (o.src ? rs(16) + 20 : 0), e = out(a);
  const accent = o.accent || (o.bg === "#ffd9d6" ? "#ff6a5f" : "#6f93ff");
  g.save(); g.globalAlpha *= a; g.translate(0, (1 - e) * 18);
  cyberFrame(g, x, y, maxW, h, accent);
  if (o.src) text(g, o.src.toUpperCase(), x + 38, y + 42, CARD.label(accent));
  lines.forEach((l, i) => text(g, l, x + 38, y + (o.src ? 64 + rs(16) : 52) + i * lh, CARD.body({ size })));
  g.restore();
  return h;
}
function youSay(g, s, prog, a, t) {   // what you say on the call: typed out like the opening line, a bold subtitle on a graphite plate
  if (a <= 0) return; youFocusNext = Math.max(youFocusNext, a);
  const size = 54, lh = 70, f = font("d", 600, size), lines = wrap(g, s, 1480, f), e = out(a);
  g.save(); g.font = f; const widths = lines.map(l => g.measureText(l).width); g.restore();
  const w = Math.max(...widths) + 84, h = lines.length * lh + 46, x = (W - w) / 2, y = 1010 - h;
  let left = Math.ceil(s.length * clamp(prog));
  g.save(); g.globalAlpha *= a; g.translate(0, (1 - e) * 22);
  rrect(g, x, y, w, h, 14); g.fillStyle = "rgba(38,40,46,.9)"; g.fill();
  lines.forEach((l, i) => { const k = Math.max(0, Math.min(l.length, left)); left -= l.length + 1;
    const caret = prog < 1 && k > 0 && k < l.length + 1 && left < 0 && Math.floor(t * 2.4) % 2 ? "▍" : "";
    text(g, l.slice(0, k) + caret, (W - widths[i]) / 2, y + 23 + size * .92 + i * lh, { font: "d", weight: 600, size }); });
  g.restore();
}
function panel(g, x, y, w, h, a, stroke = "rgba(91,132,255,.8)") {   // every panel is the deck's card
  if (a <= 0) return; const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(stroke), acc = m ? "#" + [m[1], m[2], m[3]].map(v => (+v).toString(16).padStart(2, "0")).join("") : stroke;
  g.save(); g.globalAlpha *= a; cyberFrame(g, x, y, w, h, acc); g.restore();
}

/* ---------- sound: everything is synthesized, nothing is loaded ----------
   One key for the whole deck (D major / D minor), so every cue sits in the same harmony as the bed under it.
   Bed = a soft four-voice pad whose chord glides with the act: office hum → Dsus2 (Act I) → Dm(b6) (Act II, with a slow
   heartbeat under the deadline) → Dadd9 (after the meeting) → Dmaj9 (the finale). Master runs through a gentle compressor. */
const AU = { ctx: null, muted: false, nextPulse: 0, lastSet: 0 };
const MASTER = .7;
const HZ = n => 440 * Math.pow(2, (n - 69) / 12);
// D major pentatonic (D E F# A B): free pitches from the scenes snap onto it
const PENTA = [2, 4, 6, 9, 11];
function inKey(f) { const m = 69 + 12 * Math.log2(f / 440), o = Math.floor(m / 12) * 12; let best = 0, bd = 99; for (const s of [...PENTA, 14]) { const d = Math.abs(m - (o + s)); if (d < bd) { bd = d; best = o + s; } } return HZ(best); }
// pad voicings (MIDI): D2 A2 + two colour tones
const MOODS = {
  room:    { n: [38, 45, 50, 57], cut: 260, lvl: .55 },
  calm:    { n: [38, 45, 52, 57], cut: 700, lvl: .8 },
  tense:   { n: [38, 45, 53, 58], cut: 480, lvl: .85 },
  release: { n: [38, 45, 54, 64], cut: 1100, lvl: .8 },
  bright:  { n: [38, 45, 54, 61], cut: 1600, lvl: .9 },
};
const SCENE_MOOD = { office: "room", stakes: "calm", knowledge: "calm", calibration: "calm", anchor: "tense", scope: "tense", friday: "tense", result: "release", reply: "calm", thanks: "bright" };
function audioInit() {
  if (AU.ctx) { if (AU.ctx.state === "suspended" && pausedAt == null) AU.ctx.resume(); return; }
  try {
    const c = new (window.AudioContext || window.webkitAudioContext)(); AU.ctx = c;
    const comp = c.createDynamicsCompressor(); comp.threshold.value = -20; comp.knee.value = 14; comp.ratio.value = 3.5; comp.attack.value = .006; comp.release.value = .25; comp.connect(c.destination);
    AU.master = c.createGain(); AU.master.gain.value = AU.muted ? 0 : MASTER;
    // the "dive": a low-pass on the whole mix. Pulled down, everything goes muffled, as if under water (the Omaha beach landing in Saving Private Ryan, Gravity)
    AU.dive = c.createBiquadFilter(); AU.dive.type = "lowpass"; AU.dive.Q.value = .8; AU.dive.frequency.value = 20000; AU.master.connect(AU.dive); AU.dive.connect(comp);
    // reverb: decorrelated stereo tail that darkens as it decays, 25 ms pre-delay (sounds like a room, not hiss)
    const sr = c.sampleRate, len = Math.floor(sr * 2.4), pre = Math.floor(sr * .025), ir = c.createBuffer(2, len, sr);
    for (let ch = 0; ch < 2; ch++) { const d = ir.getChannelData(ch); let y = 0; for (let i = pre; i < len; i++) { const q = (i - pre) / (len - pre), k = .85 - .7 * q; y += k * ((Math.random() * 2 - 1) - y); d[i] = y * Math.pow(1 - q, 3) * .9; } }
    const conv = c.createConvolver(); conv.buffer = ir; AU.rev = c.createGain(); AU.rev.gain.value = .45; AU.rev.connect(conv); conv.connect(AU.master);
    const nb = c.createBuffer(1, sr * 2, sr), nd = nb.getChannelData(0); for (let i = 0; i < nd.length; i++) nd[i] = Math.random() * 2 - 1; AU.noise = nb;
    // the pad: each voice is a sine and a slightly detuned triangle, through one slowly breathing low-pass
    AU.bedF = c.createBiquadFilter(); AU.bedF.type = "lowpass"; AU.bedF.Q.value = .5; AU.bedF.frequency.value = 300;
    AU.bed = c.createGain(); AU.bed.gain.value = 0; AU.bedF.connect(AU.bed); AU.bed.connect(AU.master);
    const bs = c.createGain(); bs.gain.value = .35; AU.bed.connect(bs); bs.connect(AU.rev);
    AU.voices = MOODS.room.n.map((n, i) => {
      const vg = c.createGain(); vg.gain.value = [.18, .22, .2, .16][i]; vg.connect(AU.bedF);
      const a = c.createOscillator(), b = c.createOscillator(); a.type = "sine"; b.type = "triangle"; b.detune.value = 5 + i * 2;
      const bg = c.createGain(); bg.gain.value = .6; a.connect(vg); b.connect(bg); bg.connect(vg);
      a.frequency.value = b.frequency.value = HZ(n); a.start(); b.start();
      return [a, b];
    });
    // office air: very quiet filtered noise under the room hum
    const ns = c.createBufferSource(); ns.buffer = nb; ns.loop = true; const nf = c.createBiquadFilter(); nf.type = "lowpass"; nf.frequency.value = 420;
    AU.air = c.createGain(); AU.air.gain.value = 0; ns.connect(nf); nf.connect(AU.air); AU.air.connect(AU.master); ns.start();
    AU.mood = "room";
  } catch (e) { AU.ctx = null; }
}
// called every frame: glide the bed to the scene's chord and level, and keep the heartbeat under the deadline
function audioUpdate(sceneId, drone, tension, calm) {
  if (!AU.ctx || AU.ctx.state !== "running") return;
  const c = AU.ctx, t = c.currentTime;
  if (tension > .05 && !AU.muted) {
    if (AU.nextPulse < t) AU.nextPulse = t + .05;
    if (AU.nextPulse < t + .12) { heartbeat(AU.nextPulse, tension); AU.nextPulse += .92; }
  }
  if (AU.raceSeen && t - AU.raceSeen > .2) raceStop(.3);
  // only the reply scene's burst and silence may keep the mix under water; anywhere else (skipping, going back) it surfaces
  if (AU.dive.frequency.value < 15000 && !(sceneId === "reply" && beat <= 2) && t - AU.lastSet >= .1) dive(20000, .4);
  if (t - AU.lastSet < .1) return; AU.lastSet = t;
  let mood = SCENE_MOOD[sceneId] || "calm";
  if (sceneId === "reply" && calm > .5) mood = "release";
  const M = MOODS[mood];
  if (mood !== AU.mood) { AU.mood = mood; AU.voices.forEach(([a, b], i) => { a.frequency.setTargetAtTime(HZ(M.n[i]), t, .6); b.frequency.setTargetAtTime(HZ(M.n[i]), t, .6); }); }
  const breathe = 1 + .18 * Math.sin(t * .23);
  AU.bedF.frequency.setTargetAtTime(M.cut * breathe * (1 - .35 * tension), t, .4);
  AU.bed.gain.setTargetAtTime(.075 * M.lvl * clamp(drone) * (1 - .3 * tension), t, .5);
  AU.air.gain.setTargetAtTime(mood === "room" ? .02 * clamp(drone) : .006 * clamp(drone), t, .5);
}
function heartbeat(t0, k) {
  const c = AU.ctx;
  for (const [dt, gk] of [[0, 1], [.27, .6]]) {
    const o = c.createOscillator(), gn = c.createGain(); o.type = "sine";
    o.frequency.setValueAtTime(62, t0 + dt); o.frequency.exponentialRampToValueAtTime(40, t0 + dt + .18);
    gn.gain.setValueAtTime(0, t0 + dt); gn.gain.linearRampToValueAtTime(.15 * k * gk, t0 + dt + .012); gn.gain.exponentialRampToValueAtTime(.0001, t0 + dt + .3);
    o.connect(gn); gn.connect(AU.master); o.start(t0 + dt); o.stop(t0 + dt + .35);
    for (const [m, hg] of [[2, 1.5], [3, .8]]) { const o2 = c.createOscillator(), g2 = c.createGain(); o2.type = "triangle";
      o2.frequency.setValueAtTime(62 * m, t0 + dt); o2.frequency.exponentialRampToValueAtTime(40 * m, t0 + dt + .18);
      g2.gain.setValueAtTime(0, t0 + dt); g2.gain.linearRampToValueAtTime(.15 * k * gk * hg, t0 + dt + .01); g2.gain.exponentialRampToValueAtTime(.0001, t0 + dt + .2);
      o2.connect(g2); g2.connect(AU.master); o2.start(t0 + dt); o2.stop(t0 + dt + .25); }
  }
}
function audioMute(m) { AU.muted = m; if (AU.master) AU.master.gain.setTargetAtTime(m ? 0 : MASTER, AU.ctx.currentTime, .08); }
function audioPause(on) { if (!AU.ctx) return; if (on) AU.ctx.suspend(); else AU.ctx.resume(); }
const live = () => AU.ctx && !AU.muted && AU.ctx.state === "running";
// pull the whole mix under water (hz ~400) or bring it back up (20000)
function dive(hz, tc = .5, at = 0) { if (!AU.ctx) return; const f = AU.dive.frequency, t = AU.ctx.currentTime + at; if (!at) { f.cancelScheduledValues(t); f.setValueAtTime(f.value, t); } f.setTargetAtTime(hz, t, tc); }
/* the racing clock (after Dunkirk: a ticking watch over an endless Shepard rise).
   race(rate): called every frame while the counter runs, rate = clock seconds per real second.
   Ticks follow the clock up to ~26 a second and climb in pitch; above that the Shepard tone takes over, rising forever without arriving. */
const SHEP_N = 6;
function race(rate) {
  if (!AU.ctx || AU.ctx.state !== "running") return;
  const c = AU.ctx, t = c.currentTime, k = clamp(Math.log(Math.max(1, rate)) / Math.log(4000));
  if (!AU.shep) {
    AU.shepG = c.createGain(); AU.shepG.gain.value = 0; const sf = c.createBiquadFilter(); sf.type = "lowpass"; sf.frequency.value = 2400;
    AU.shepG.connect(sf); sf.connect(AU.master); const rs = c.createGain(); rs.gain.value = .3; sf.connect(rs); rs.connect(AU.rev);
    // each voice: a triangle plus a slightly detuned sine (soft, not a test-tone whistle)
    AU.shep = Array.from({ length: SHEP_N }, () => { const o = c.createOscillator(), o2 = c.createOscillator(), gn = c.createGain(); o.type = "triangle"; o2.type = "sine"; o2.detune.value = 7; gn.gain.value = 0; o.connect(gn); o2.connect(gn); gn.connect(AU.shepG); o.start(); o2.start(); return [o, gn, o2]; });
    AU.shepPh = 0; AU.raceT = t; AU.nextTick = 0;
  }
  const dt = Math.min(.1, t - (AU.raceT || t)); AU.raceT = t; AU.raceSeen = t;
  /* Shepard: octave-spaced voices glide up together. Each voice travels the whole range on its own and jumps back to the bottom
     only at the top edge, where a raised-cosine window has faded it to silence, so the rise never ends and never swoops */
  AU.shepPh = (AU.shepPh + dt * (.05 + .3 * k * k)) % SHEP_N;
  AU.shep.forEach(([o, gn, o2], i) => { const x = ((i + AU.shepPh) % SHEP_N) / SHEP_N, f = 73.4 * Math.pow(2, x * SHEP_N), w = .5 - .5 * Math.cos(2 * Math.PI * x);
    if (f < o.frequency.value * .75) { o.frequency.cancelScheduledValues(t); o2.frequency.cancelScheduledValues(t); o.frequency.setValueAtTime(f, t); o2.frequency.setValueAtTime(f, t); }
    else { o.frequency.setTargetAtTime(f, t, .03); o2.frequency.setTargetAtTime(f, t, .03); }
    gn.gain.setTargetAtTime(w * w * .5, t, .04); });
  AU.shepG.gain.setTargetAtTime(AU.muted ? 0 : .045 * sub(k, .25, 1), t, .2);
  // ticks: rate-locked while countable, capped at 26/s, pitched up and thinned in level as they speed
  if (rate >= 8) {
    const tr = Math.min(26, rate); if (AU.nextTick < t) AU.nextTick = t + .02;
    while (AU.nextTick < t + .1) { const d = AU.nextTick - t; tickTock ^= 1;
      noise(.018, { f: (tickTock ? 4200 : 3100) * (1 + .5 * k), q: 4, gain: .07 * (1 - .45 * k), a: .001, rev: .12, pan: tickTock ? .15 : -.15, delay: d });
      AU.nextTick += (1 / tr) * (.9 + Math.random() * .2); }
  }
}
function raceStop(tc = .05) { if (AU.shepG) AU.shepG.gain.setTargetAtTime(0, AU.ctx.currentTime, tc); AU.raceSeen = 0; }
// hits for the doubt words: never dropped; as they get denser each one is quieter, so the rain stays a rain
let hitLog = [];
function doubtHit(n) {
  if (!live()) return; const t = AU.ctx.currentTime; if (hitLog.length && t - hitLog[hitLog.length - 1] < .06) return;   // at most ~16 a second: a roll, not a smear
  hitLog = hitLog.filter(x => t - x < 1); const dens = hitLog.length; hitLog.push(t);
  const g = 1 / Math.sqrt(1 + dens / 3), notes = [NT.D3, NT.A3, NT.D4, NT.E4, NT.Fs4, NT.A4];
  for (let i = 0; i < Math.min(3, n); i++) { const d = i * .035, pan = rpan(.6);
    tone(95 + Math.random() * 40, .28, { gain: .24 * g, to: 50, glide: .16, a: .002, rev: .25, pan, delay: d, h: 2 });
    noise(.03, { f: 1400 + Math.random() * 900, q: 1.2, gain: .07 * g, a: .001, rev: .2, pan, delay: d });
    tone(notes[Math.floor(Math.random() * notes.length)], .6, { type: "triangle", gain: .05 * g, a: .003, rev: .5, pan, delay: d }); }
}
function route(gn, rev = .2, pan = 0) {
  let out = gn;
  if (pan && AU.ctx.createStereoPanner) { const p = AU.ctx.createStereoPanner(); p.pan.value = pan; gn.connect(p); out = p; }
  out.connect(AU.master); if (rev) { const s = AU.ctx.createGain(); s.gain.value = rev; out.connect(s); s.connect(AU.rev); }
}
function envl(gn, t0, a, peak, d) { gn.gain.setValueAtTime(0, t0); gn.gain.linearRampToValueAtTime(peak, t0 + a); gn.gain.exponentialRampToValueAtTime(.0001, t0 + a + d); }
function tone(f, d, o = {}) {
  if (!live()) return; const c = AU.ctx, t0 = c.currentTime + (o.delay || 0), a = o.a ?? .005;
  const os = c.createOscillator(); os.type = o.type || "sine"; os.frequency.setValueAtTime(f, t0);
  if (o.to) os.frequency.exponentialRampToValueAtTime(o.to, t0 + (o.glide || d));
  const gn = c.createGain(); envl(gn, t0, a, o.gain || .1, d); os.connect(gn); route(gn, o.rev ?? .2, o.pan || 0); os.start(t0); os.stop(t0 + a + d + .05);
  // laptop and projector speakers stop around 100-150 Hz: a low tone also gets its 2nd and 3rd harmonics, so the ear still hears the pitch and the weight there
  if (o.h && f < 160) { const r = o.to ? o.to / f : 1, hk = o.h === true ? 1 : o.h;
    tone(f * 2, d * .8, { ...o, h: 0, to: o.to && f * 2 * r, gain: (o.gain || .1) * .42 * hk, type: "triangle" });
    tone(f * 3, d * .55, { ...o, h: 0, to: o.to && f * 3 * r, gain: (o.gain || .1) * .2 * hk }); }
}
// a soft bell: fundamental plus a quiet octave that dies faster
function bell(f, d, o = {}) { tone(f, d, o); tone(f * 2, d * .45, { ...o, gain: (o.gain || .04) * .25 }); }
function noise(d, o = {}) {
  if (!live()) return; const c = AU.ctx, t0 = c.currentTime + (o.delay || 0), a = o.a ?? .01;
  const src = c.createBufferSource(); src.buffer = AU.noise; src.loop = true;
  const fl = c.createBiquadFilter(); fl.type = o.ft || "bandpass"; fl.frequency.setValueAtTime(o.f || 1000, t0); fl.Q.value = o.q || 1;
  if (o.f2) fl.frequency.exponentialRampToValueAtTime(o.f2, t0 + a + d);
  const gn = c.createGain(); envl(gn, t0, a, o.gain || .1, d); src.connect(fl); fl.connect(gn); route(gn, o.rev ?? .2, o.pan || 0);
  src.start(t0, Math.random()); src.stop(t0 + a + d + .05);
}
const rpan = (w = .35) => (Math.random() * 2 - 1) * w;
const NT = { D3: HZ(50), A3: HZ(57), Bb3: HZ(58), D4: HZ(62), E4: HZ(64), Fs4: HZ(66), A4: HZ(69), Cs5: HZ(73), D5: HZ(74), E5: HZ(76), Fs5: HZ(78), A5: HZ(81), B5: HZ(83), D6: HZ(86), E6: HZ(88), Fs6: HZ(90), A6: HZ(93) };
let tickTock = 0;
const sfx = {
  click() { noise(.015, { ft: "highpass", f: 3200, gain: .02, rev: 0, a: .001 }); },
  // scene change: a short breath of air that follows the camera glide
  whoosh() { noise(.55, { f: 380, f2: 1500, q: .7, gain: .028, a: .28, rev: .35 }); },
  paperfall() { for (let i = 0; i < 6; i++) noise(.07, { ft: "lowpass", f: 1100, gain: .12, a: .002, delay: .45 + i * .16 + Math.random() * .05, rev: .15, pan: rpan(.5) }); noise(1.3, { f: 500, f2: 2000, q: .6, gain: .03, a: .3 }); },
  lights() { tone(NT.D3, 1.3, { gain: .16, to: 55, rev: .4, h: 2.2 }); noise(.22, { ft: "lowpass", f: 650, gain: .16, a: .002 }); },
  shimmer() { [NT.D5, NT.E5, NT.Fs5, NT.A5, NT.B5].forEach((f, i) => bell(f, .9, { gain: .026, delay: i * .12, rev: .6, pan: -.3 + i * .15 })); },
  collapse() { [NT.A5, NT.Fs5, NT.E5, NT.D5, NT.A4].forEach((f, i) => bell(f, .8, { gain: .03, delay: i * .14, rev: .5, pan: .3 - i * .15 })); tone(NT.D3, 1.6, { gain: .1, to: NT.D3 / 2, rev: .3, h: true }); },
  rebuild() { [NT.D4, NT.Fs4, NT.A4, NT.D5, NT.E5, NT.Fs5, NT.A5].forEach((f, i) => bell(f, 1.2, { gain: .026, delay: i * .09, rev: .7, pan: -.3 + i * .1 })); tone(NT.D3 / 2, 2.4, { gain: .1, a: .6, rev: .4, h: .7 }); },
  paper(delay = 0) { noise(.45, { f: 1800, f2: 900, q: .7, gain: .045, a: .05, delay, rev: .2, pan: rpan() }); },
  // things turning to particles: a soft falling sparkle, no hiss
  dissolve() { noise(1.1, { f: 5200, f2: 1800, q: .9, gain: .01, a: .25, rev: .7 }); for (let i = 0; i < 3; i++) bell([NT.Fs6, NT.E6, NT.D6][i], .9, { gain: .012, delay: i * .14, rev: .8, pan: -.3 + i * .3 }); },
  // the clock blows apart: the mix drops under water, a deep hit with a long tail, glass falling, then it slowly surfaces
  clockBurst() { if (!live()) return; raceStop(.02); dive(380, .05); dive(20000, 1.1, 1.6);
    tone(58, 2.6, { gain: .36, to: 30, glide: 1.4, a: .004, rev: .5, h: 1.8 }); noise(1.8, { ft: "lowpass", f: 900, f2: 120, gain: .3, a: .004, rev: .9 });
    tone(NT.D3, 3.2, { type: "triangle", gain: .05, a: .01, rev: .9 }); tone(NT.A3, 3.2, { gain: .04, a: .01, rev: .9 });
    [NT.A5, NT.Fs5, NT.E5, NT.D5, NT.B5, NT.A5].forEach((f, i) => bell(f, 1.4, { gain: .016, delay: .25 + i * .11 + Math.random() * .05, rev: .9, pan: rpan(.7) })); },
  // the silence: an in-breath (a reversed swell) pulls everything into the centre, a soft low thump, then we stay under, quiet
  implode() { if (!live()) return; const c = AU.ctx, t0 = c.currentTime, L = 1.3;
    const src = c.createBufferSource(); src.buffer = AU.noise; src.loop = true; const fl = c.createBiquadFilter(); fl.type = "bandpass"; fl.Q.value = .8;
    fl.frequency.setValueAtTime(300, t0); fl.frequency.exponentialRampToValueAtTime(2600, t0 + L); const gn = c.createGain();
    gn.gain.setValueAtTime(.0001, t0); gn.gain.exponentialRampToValueAtTime(.09, t0 + L); gn.gain.linearRampToValueAtTime(0, t0 + L + .03);
    src.connect(fl); fl.connect(gn); route(gn, .4); src.start(t0, Math.random()); src.stop(t0 + L + .1);
    tone(NT.D3 * .75, 2.2, { gain: .2, to: 48, glide: 1, a: .004, rev: .6, delay: L, h: 2.4 }); bell(NT.D5, 3, { gain: .03, rev: .95, delay: L + .02 });
    dive(650, .35, L); },
  // back up for air: the filter opens and a soft rising breath
  surface() { dive(20000, .7); noise(1, { f: 600, f2: 3000, q: .7, gain: .02, a: .6, rev: .5 }); },
  warm(delay = 0) { bell(NT.D4, 1, { gain: .04, delay, rev: .45 }); tone(NT.A4, 1, { gain: .02, delay: delay + .02, rev: .45 }); },
  blip(f = 880, delay = 0) { bell(inKey(f), .4, { gain: .035, delay, rev: .5, pan: rpan(.25) }); },
  ping() { bell(NT.E6, .8, { gain: .04, rev: .6 }); bell(NT.A6, .6, { gain: .022, delay: .07, rev: .6 }); },
  fall() { noise(.6, { f: 300, f2: 1600, q: 1.2, gain: .06, a: .45 }); },
  impact() { tone(73.4, 1.1, { gain: .36, to: 36, glide: .6, a: .002, rev: .3, h: 2.4 }); noise(.3, { ft: "lowpass", f: 900, gain: .24, a: .002, rev: .3 }); [NT.D3, NT.A3, NT.D4].forEach(f => tone(f, 1.4, { type: "triangle", gain: .025, a: .002, rev: .55 })); },
  knock() { tone(88, .3, { gain: .17, to: 60, rev: .2, h: true }); },
  rattle() { for (let i = 0; i < 10; i++) noise(.05, { ft: "highpass", f: 2800, gain: .035, delay: i * .06 + Math.random() * .03, rev: .2, a: .001, pan: rpan(.5) }); },
  snap() { noise(.18, { f: 2400, q: 2, gain: .12, a: .001, rev: .45 }); bell(NT.B5, .5, { gain: .02, rev: .6 }); for (let i = 0; i < 8; i++) noise(.04, { ft: "highpass", f: 3000, gain: .03, delay: .3 + i * .07 + Math.random() * .05, a: .001, pan: rpan(.6) }); },
  // the contradiction: a dry crack and two notes a semitone apart, rubbing
  crack() { noise(.3, { f: 900, q: 1.5, gain: .14, a: .001, rev: .4 }); tone(NT.A3, 1.3, { type: "triangle", gain: .03, a: .01, rev: .5, pan: -.2 }); tone(NT.Bb3, 1.3, { type: "triangle", gain: .03, a: .01, rev: .5, pan: .2 }); },
  // clock: alternating tick and tock, like a real escapement
  clock() { tickTock ^= 1; noise(.02, { f: tickTock ? 4200 : 3100, q: 4, gain: .07, a: .001, rev: .12, pan: tickTock ? .12 : -.12 }); },
  ghost() { noise(.9, { f: 180, f2: 700, q: .9, gain: .07, a: .35, rev: .5, pan: rpan(.5) }); },
  freeze() { tone(NT.D3, 1, { gain: .14, to: NT.D3 / 2, rev: .5, h: true }); noise(.5, { ft: "lowpass", f: 600, f2: 150, gain: .08 }); },
  key() { noise(.018, { f: 2600 + Math.random() * 1200, q: 2, gain: .035, a: .001, rev: .05, pan: rpan(.2) }); },
  boom() { tone(NT.D3, 2.2, { gain: .14, a: .01, to: 55, rev: .6, h: 2.2 }); },
  land() { noise(.25, { ft: "lowpass", f: 800, gain: .14, a: .002, rev: .3 }); tone(NT.D3, .5, { gain: .12, to: 110 / 1.5, h: true }); },
  chord() { [NT.D4, NT.Fs4, NT.A4, NT.E5].forEach((f, i) => tone(f, 2.6, { gain: .024, a: .15 + i * .05, rev: .7, pan: -.24 + i * .16 })); },
  notify() { bell(NT.B5, .4, { gain: .045, rev: .5 }); bell(NT.E6, .55, { gain: .045, delay: .12, rev: .5 }); },
  press() { noise(.025, { ft: "highpass", f: 2000, gain: .06, a: .001 }); tone(NT.A5, .08, { gain: .025 }); },
  sent() { tone(NT.A4, .32, { to: NT.A5, glide: .2, gain: .035, rev: .45 }); noise(.4, { f: 800, f2: 3000, q: .8, gain: .035, a: .1 }); },
  dark() { tone(NT.D3 / 2, 1.8, { gain: .16, to: 55, rev: .5, h: 1.8 }); },
  swell() { [NT.D4, NT.Fs4, NT.A4, NT.Cs5, NT.E5].forEach((f, i) => tone(f, 4.5, { gain: .028, a: 1.2, rev: .8, type: i % 2 ? "triangle" : "sine", pan: -.3 + i * .15 })); bell(NT.A6, 2, { gain: .01, a: .8, rev: .9 }); },
};

/* ---------- boot guard ---------- */
const glCanvas = document.getElementById("gl"), ov = document.getElementById("ov"), g = ov.getContext("2d");
const ui = document.getElementById("ui");
let renderer;
try { renderer = new THREE.WebGLRenderer({ canvas: glCanvas, antialias: false, powerPreference: "high-performance" }); }
catch (e) { const d = document.createElement("div"); d.className = "nogl"; d.textContent = "This deck needs WebGL. Turn on hardware acceleration in the browser (on Linux: chrome://settings/system, and chrome://flags/#ignore-gpu-blocklist) and reload."; ui.append(d); throw e; }
/* what kind of GPU are we on? Linux often runs WebGL in software */
const GLX = renderer.getContext(), DBG = GLX.getExtension("WEBGL_debug_renderer_info");
const GPU = DBG ? String(GLX.getParameter(DBG.UNMASKED_RENDERER_WEBGL)) : "";
const SOFT = /swiftshader|llvmpipe|softpipe|software|lavapipe/i.test(GPU) || location.search.includes("low");
const FLOATRT = renderer.capabilities.isWebGL2 && !!(GLX.getExtension("EXT_color_buffer_float") || GLX.getExtension("EXT_color_buffer_half_float"));
function showErr(msg) { let d = document.getElementById("err"); if (!d) { d = document.createElement("div"); d.id = "err"; Object.assign(d.style, { position: "fixed", left: "12px", top: "12px", maxWidth: "70vw", padding: "10px 14px", background: "rgba(40,8,8,.92)", color: "#ffb3ad", font: "12px/1.4 ui-monospace,monospace", borderRadius: "6px", zIndex: 9, whiteSpace: "pre-wrap" }); document.body.append(d); } d.textContent = "Deck error: " + msg + "\nGPU: " + (GPU || "unknown"); }
addEventListener("error", e => showErr(e.message || String(e.error)));
addEventListener("unhandledrejection", e => showErr(String(e.reason)));
const TM_AGX = /[?&]tm=agx/.test(location.search) && THREE.AgXToneMapping != null;
renderer.toneMapping = TM_AGX ? THREE.AgXToneMapping : THREE.ACESFilmicToneMapping; renderer.toneMappingExposure = TM_AGX ? 1.25 : 1.05;
renderer.shadowMap.enabled = !SOFT; renderer.shadowMap.type = THREE.PCFSoftShadowMap;

/* ---------- world ---------- */
const world = new THREE.Scene();
world.background = new THREE.Color(C.room);
world.fog = new THREE.FogExp2(0x070a12, 0.05);
const pmrem = new THREE.PMREMGenerator(renderer);
world.environment = pmrem.fromScene(new RoomEnvironment(renderer), .04).texture;
const camera = new THREE.PerspectiveCamera(40, 16 / 9, 0.05, 420);

const YOU = new THREE.Vector3(0, 0, 1.45), SAM = new THREE.Vector3(0, 0, -1.45);
const HEAD = 1.37, TOP = 0.767;
const SCRZ = -130;   // the slide screen sits far back, so the opening pull-back is a long flight
const SAMHEAD = new THREE.Vector3(0, HEAD, SAM.z), YOUHEAD = new THREE.Vector3(0, HEAD, YOU.z);
const rx = v => -1.4 + (v - 12) / 12 * 2.8;           // price ruler: $12k..$24k across the table
const V = (x, y, z) => new THREE.Vector3(x, y, z);
const YAX = V(0, 1, 0);

const items = {}, billboards = [];
function item(name, obj, bb = false) { world.add(obj); obj.visible = false; items[name] = { obj, a: 0, ta: 0 }; if (bb) { billboards.push(obj); obj.userData.wob = Math.random() * 6; } return obj; }
function item0(name) { return items[name].obj; }
function show(name, a = 1) { const it = items[name]; if (it) it.ta = Math.max(it.ta, a); }
function applyAlpha(obj, a) {
  obj.visible = a > .004; if (!obj.visible) return;
  obj.traverse(o => { if (!o.material) return; for (const m of [].concat(o.material)) { const b = m.userData.base ?? 1; if (m.uniforms && m.uniforms.uOpacity) m.uniforms.uOpacity.value = a * b; else m.opacity = a * b; } });
}
const basic = (color, o = {}) => new THREE.MeshBasicMaterial({ color, transparent: true, depthWrite: false, ...o });
const TEXS = [];
function canvasTex(w, h, draw) {
  const c = document.createElement("canvas"); c.width = w; c.height = h; const x = c.getContext("2d");
  draw(x, w, h);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 8;
  TEXS.push({ c, x, t, draw });
  return { c, x, t };
}
function plane(tex, worldW, wpx, hpx, o = {}) { return new THREE.Mesh(new THREE.PlaneGeometry(worldW, worldW * hpx / wpx), basic(0xffffff, { map: tex, ...o })); }

/* room */
const floor = new THREE.Mesh(new THREE.PlaneGeometry(480, 480), new THREE.MeshStandardMaterial({ color: 0x07090f, roughness: .7, metalness: .1, envMapIntensity: .04 }));
floor.rotation.x = -Math.PI / 2; floor.receiveShadow = true; world.add(floor);
const wall = new THREE.Mesh(new THREE.PlaneGeometry(40, 12), new THREE.MeshStandardMaterial({ color: 0x0b0f1c, roughness: .9, envMapIntensity: .02 }));
wall.position.set(0, 4, -6.03); wall.receiveShadow = true; world.add(wall);
const bezel = new THREE.Mesh(new THREE.BoxGeometry(3.34, 1.94, .04), new THREE.MeshStandardMaterial({ color: 0x05070c, roughness: .3, metalness: .6, envMapIntensity: .3 }));
bezel.position.set(0, 1.6, SCRZ - .025); world.add(bezel); bezel.material.envMapIntensity = .05;
const screenC = canvasTex(1920, 1080, () => {});
const screenMat = new THREE.MeshBasicMaterial({ map: screenC.t, fog: false });
const screen = new THREE.Mesh(new THREE.PlaneGeometry(3.2, 1.8), screenMat);
screen.position.set(0, 1.6, SCRZ); world.add(screen);
const SCR = 1.35;   // screen white survives tone mapping

/* table: lacquered top on a metal pedestal */
const tableTop = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, .05, 128), new THREE.MeshPhysicalMaterial({ color: 0x0d1322, roughness: .5, metalness: .1, clearcoat: .8, clearcoatRoughness: .15, envMapIntensity: .45 }));
tableTop.scale.set(1.5, 1, .72); tableTop.position.y = TOP - .025; tableTop.userData.dens = 7000; tableTop.userData.dim = 1; tableTop.userData.fg = true; tableTop.castShadow = tableTop.receiveShadow = true; world.add(tableTop);
const tableLeg = new THREE.Mesh(new THREE.CylinderGeometry(.12, .24, TOP - .05, 48), new THREE.MeshStandardMaterial({ color: 0x1a1f2b, roughness: .3, metalness: .85, envMapIntensity: .6 }));
tableLeg.position.y = (TOP - .05) / 2; tableLeg.castShadow = true; tableLeg.userData.fg = true; world.add(tableLeg);
const rim = new THREE.Mesh(new THREE.TorusGeometry(1, .006, 8, 200), new THREE.MeshBasicMaterial({ color: 0x3b6bff, transparent: true, opacity: .55 }));
rim.rotation.x = Math.PI / 2; rim.scale.set(1.5, .72, 1); rim.position.y = TOP + .002; world.add(rim);

/* lights */
const amb = new THREE.AmbientLight(0x9aa6c4, .3); world.add(amb);
const spot = new THREE.SpotLight(0xe6ecff, 16, 12, .4, .8, 2); spot.position.set(0, 4.4, 0); spot.target.position.set(0, .7, -.2); world.add(spot, spot.target);
spot.castShadow = true; spot.shadow.mapSize.set(2048, 2048); spot.shadow.bias = -.0003; spot.shadow.normalBias = .02; spot.shadow.camera.near = .3; spot.shadow.camera.far = 8;
const redL = new THREE.PointLight(0xff5a4f, 0, 9, 2); redL.position.set(0, 2.2, -.6); world.add(redL);
const scrL = new THREE.PointLight(0xdfe6ff, 0, 8, 2); scrL.position.set(0, 1.6, SCRZ + .8); world.add(scrL);
const samL = new THREE.PointLight(0x3b6bff, .8, 4, 2); samL.position.set(0, 1.3, -1.45); world.add(samL);
const rimL = new THREE.DirectionalLight(0x8fa8ff, .4); rimL.position.set(-3, 2.5, -4); world.add(rimL);


/* ---------- the stage: a dark studio, not a meeting room ---------- */
const std = (color, o = {}) => new THREE.MeshStandardMaterial({ color, roughness: .6, metalness: 0, ...o });
const glow = (hex, k = 1.6) => { const m = new THREE.MeshBasicMaterial({ color: hex }); m.color.multiplyScalar(k); return m; };
const shadowAll = o => o.traverse(m => { if (m.isMesh) { m.castShadow = true; m.receiveShadow = true; } });
const _o3 = new THREE.Object3D();
const ceil = new THREE.Group(); world.add(ceil);
const STEAM = [], FGGLOW = [];
const phoneScr = new THREE.Mesh(new THREE.PlaneGeometry(.001, .001), new THREE.MeshBasicMaterial({ color: 0 }));
let clockStr = "14:00"; const clockC = canvasTex(4, 4, () => {}); const clockDrawn = { s: "" };
const rug = new THREE.Object3D();
/* glossy black floor, no walls */
floor.material = new THREE.MeshStandardMaterial({ color: 0x05070d, roughness: .42, metalness: .45, envMapIntensity: .22 });
wall.visible = false; world.fog.color.setRGB(.010, .014, .03); world.fog.density = .055; world.background.setRGB(.004, .006, .012); tableTop.visible = tableLeg.visible = rim.visible = false;
/* a cyclorama: deep navy near the floor, black above, a soft glow behind Sam */
{ const cyc = new THREE.Mesh(new THREE.CylinderGeometry(190, 190, 90, 180, 1, true), new THREE.ShaderMaterial({
    uniforms: { uTime: { value: 0 } },
    vertexShader: `varying vec3 vW; void main(){ vW = (modelMatrix * vec4(position,1.)).xyz; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.); }`,
    fragmentShader: `varying vec3 vW; void main(){
      float h = clamp(vW.y / 24., 0., 1.);
      vec3 c = mix(vec3(.010, .014, .03), vec3(.002, .003, .006), smoothstep(0., .6, h));
      float back = smoothstep(-40., -240., vW.z) * exp(-pow(vW.x / 70., 2.)) * exp(-pow((vW.y - 6.) / 22., 2.));
      c += vec3(.018, .028, .075) * back;
      gl_FragColor = vec4(c, 1.); }`,
    side: THREE.BackSide, fog: false, depthWrite: false }));
  cyc.position.set(0, 44, -60); cyc.renderOrder = -1; world.add(cyc); }
/* the screen floats as a monolith with a thin lit edge */
{ const em = glow(0x6f93ff, 1.4), W3 = 3.36, H3 = 1.96, T3 = .006;
  for (const [w, h, x, y] of [[W3, T3, 0, H3 / 2], [W3, T3, 0, -H3 / 2], [T3, H3, W3 / 2, 0], [T3, H3, -W3 / 2, 0]]) { const b = new THREE.Mesh(new THREE.BoxGeometry(w, h, .01), em); b.position.set(x, 1.6 + y, SCRZ); world.add(b); } }
/* runway lights from the far screen to the stage: they give the opening flight its speed */
{ const n = 2 * 62, geo = new THREE.InstancedMesh(new THREE.SphereGeometry(.035, 10, 6), glow(0x6f93ff, 2.2), n); let k = 0;
  for (let i = 0; i < 62; i++) for (const x of [-2.2, 2.2]) { _o3.position.set(x, .03, -6 - i * 2.05); _o3.updateMatrix(); geo.setMatrixAt(k++, _o3.matrix); }
  world.add(geo); }
/* hologram projectors under each person: a ring and a pool of light */
const poolMat = (hex, a) => new THREE.ShaderMaterial({ uniforms: { uColor: { value: new THREE.Color(hex) }, uA: { value: a }, uTime: { value: 0 } },
  vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.); }`,
  fragmentShader: `uniform vec3 uColor; uniform float uA; uniform float uTime; varying vec2 vUv;
    float dotR(vec2 uv, float n){ float an = atan(uv.y - .5, uv.x - .5) / 6.2831853 + .5; return smoothstep(.32, .0, abs(fract(an * n + uTime * .05) - .5)); }
    void main(){ float d = length(vUv - .5) * 2.;
    float a = (exp(-d * d * 5.) * .55 + smoothstep(.02, 0., abs(d - .62)) * .9 * dotR(vUv, 150.) + smoothstep(.012, 0., abs(d - .9)) * dotR(vUv, 220.) * .35 * (.6 + .4 * sin(uTime * 2. + d * 20.))) * uA;
    gl_FragColor = vec4(uColor * a, a); }`, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
const POOLS = [];
for (const [pp, hex] of [[YOU, 0x3b6bff], [SAM, 0x9aa6c4]]) { const m = new THREE.Mesh(new THREE.PlaneGeometry(1.5, 1.5), poolMat(hex, .55)); m.rotation.x = -Math.PI / 2; m.position.set(pp.x, .006, pp.z); world.add(m); POOLS.push(m.material);
  const beam = new THREE.Mesh(new THREE.CylinderGeometry(.44, .47, .72, 64, 1, true), new THREE.ShaderMaterial({ uniforms: { uColor: { value: new THREE.Color(hex) }, uTime: { value: 0 }, uA: { value: .5 } },
    vertexShader: `varying vec2 vUv; varying vec3 vN; varying vec3 vV; void main(){ vUv = uv; vec4 mv = modelViewMatrix * vec4(position,1.); vN = normalize(normalMatrix * normal); vV = normalize(-mv.xyz); gl_Position = projectionMatrix * mv; }`,
    fragmentShader: `uniform vec3 uColor; uniform float uTime; uniform float uA; varying vec2 vUv; varying vec3 vN; varying vec3 vV;
      void main(){ float e = pow(clamp(abs(dot(normalize(vN), normalize(vV))), 0., 1.), 1.5); float a = e * pow(clamp(1. - vUv.y, 0., 1.), 1.8) * .22 * uA * (.85 + .15 * sin(uTime * 3. + vUv.x * 40.));
        gl_FragColor = vec4(uColor * a, a); }`, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide }));
  beam.position.set(pp.x, .36, pp.z); world.add(beam); POOLS.push(beam.material); }
/* faint concentric rings: the negotiation floor */
for (const [r0, a] of [[2.3, .07], [3.4, .045], [4.6, .03]]) { const m = new THREE.Mesh(new THREE.RingGeometry(r0, r0 + .008, 160), new THREE.MeshBasicMaterial({ color: 0x6f93ff, transparent: true, opacity: a, depthWrite: false })); m.rotation.x = -Math.PI / 2; m.position.y = .003; world.add(m); }
/* a line of light on the floor between the two of them */
{ const ln = new THREE.Mesh(new THREE.PlaneGeometry(.01, 2.0), new THREE.MeshBasicMaterial({ color: 0x6f93ff, transparent: true, opacity: .25, depthWrite: false, blending: THREE.AdditiveBlending })); ln.rotation.x = -Math.PI / 2; ln.position.y = .004; world.add(ln); }
/* rim lights so the holograms read against the dark */
{ const b1 = new THREE.PointLight(0x5b7cff, 3, 7, 2); b1.position.set(-2.5, 2.4, -3.2); const b2 = new THREE.PointLight(0x8fa8ff, 2, 7, 2); b2.position.set(2.6, 2.2, 3); world.add(b1, b2); }
/* Even G2 on your face; the lenses glow when a hint is up */
const g2Lens = []; let G2G;
{ const fm = std(0x1b1f27, { metalness: .8, roughness: .3, transparent: true }), gp = new THREE.Group();
  for (const sd of [-1, 1]) { const rimG = new THREE.Mesh(new THREE.TorusGeometry(.042, .0045, 8, 40), fm); rimG.scale.set(1, .78, 1); rimG.position.x = sd * .056;
    const ln = new THREE.Mesh(new THREE.CircleGeometry(.04, 32), basic(0x5cf08a, { blending: THREE.AdditiveBlending, side: THREE.DoubleSide })); ln.scale.set(1, .78, 1); ln.position.x = sd * .056; ln.material.userData.base = .1; g2Lens.push(ln.material);
    const tmp = new THREE.Mesh(new THREE.BoxGeometry(.005, .005, .2), fm); tmp.position.set(sd * .1, .005, .1); gp.add(rimG, ln, tmp); }
  const br = new THREE.Mesh(new THREE.TorusGeometry(.016, .0035, 6, 16, Math.PI), fm); br.position.y = .01; gp.add(br);
  gp.position.set(0, HEAD + .045, -.142); G2G = gp; }

/* a visible cone of light over the table, with dust in it */
const cone = new THREE.Mesh(new THREE.CylinderGeometry(.35, 1.7, 4.4, 72, 1, true), new THREE.ShaderMaterial({
  uniforms: { uColor: { value: new THREE.Color(0xbfd0ff) }, uOpacity: { value: 0 }, uTime: { value: 0 } },
  vertexShader: `varying vec3 vN; varying vec3 vV; varying float vH; varying vec3 vW;
    void main(){ vH = (position.y + 2.2) / 4.4; vW = (modelMatrix * vec4(position,1.)).xyz; vec4 mv = modelViewMatrix * vec4(position,1.); vN = normalize(normalMatrix * normal); vV = normalize(-mv.xyz); gl_Position = projectionMatrix * mv; }`,
  fragmentShader: SNOISE + `
    uniform vec3 uColor; uniform float uOpacity; uniform float uTime; varying vec3 vN; varying vec3 vV; varying float vH; varying vec3 vW;
    void main(){ float e = pow(clamp(abs(dot(normalize(vN), normalize(vV))), 0., 1.), 2.2);
      float n = snoise(vW * 1.7 + vec3(0., -uTime * .22, uTime * .05)) * .5 + .5; n += .5 * (snoise(vW * 4.3 + vec3(uTime * .1, -uTime * .4, 0.)) * .5 + .5);
      float a = e * mix(.15, 1., vH) * uOpacity * mix(.35, 1.35, n * .67); gl_FragColor = vec4(uColor * a, a); }`,
  transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
}));
cone.position.set(0, 2.2, 0); world.add(cone);

/* moonlight shafts through the window: crossed noisy slabs */
const RAYS = [];
{ const dir = V(1, -.42, .12).normalize(), Y = V(0, 1, 0);
  const mat = () => new THREE.ShaderMaterial({ uniforms: { uOpacity: { value: 0 }, uTime: { value: 0 } },
    vertexShader: `varying vec2 vUv; varying vec3 vW; void main(){ vUv = uv; vW = (modelMatrix * vec4(position,1.)).xyz; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.); }`,
    fragmentShader: SNOISE + `
      uniform float uOpacity; uniform float uTime; varying vec2 vUv; varying vec3 vW;
      void main(){ float edge = smoothstep(0., .4, vUv.x) * smoothstep(1., .6, vUv.x);
        float n = snoise(vec3(vW.x * .8 + uTime * .06, vW.y * 1.2, vW.z * .8)) * .5 + .5;
        float a = edge * pow(clamp(vUv.y, 0., 1.), 1.6) * (.35 + n) * uOpacity; gl_FragColor = vec4(vec3(.62, .72, 1.) * a, a); }`,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide });
  for (const z of [-4.15, -2.85, -1.55, -.25, 1.05]) for (const rot of [0, Math.PI / 2]) {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(1.05, 6.5), mat());
    m.quaternion.setFromUnitVectors(Y, dir.clone().negate()); m.rotateY(rot);
    m.position.set(-5.45, 2.55, z).addScaledVector(dir, 3.25); world.add(m); RAYS.push(m.material);
  } }

/* planar reflections on the lacquered table and the floor */
const REFL = { uniforms: { color: { value: null }, tDiffuse: { value: null }, textureMatrix: { value: null }, uStrength: { value: .3 } },
  vertexShader: `uniform mat4 textureMatrix; varying vec4 vUv; void main(){ vUv = textureMatrix * vec4(position,1.); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.); }`,
  fragmentShader: `uniform sampler2D tDiffuse; uniform float uStrength; varying vec4 vUv;
    void main(){ vec2 uv = vUv.xy / vUv.w; float o = .0035; vec3 c = texture2D(tDiffuse, uv).rgb * .36;
      c += (texture2D(tDiffuse, uv + vec2(o, 0.)).rgb + texture2D(tDiffuse, uv - vec2(o, 0.)).rgb + texture2D(tDiffuse, uv + vec2(0., o)).rgb + texture2D(tDiffuse, uv - vec2(0., o)).rgb) * .16;
      gl_FragColor = vec4(c * uStrength, 1.); }` };
function reflector(geo, strength) {
  const r = new Reflector(geo, { shader: REFL, textureWidth: Math.round(innerWidth * .6), textureHeight: Math.round(innerHeight * .6), clipBias: .003 });
  r.material.uniforms.uStrength.value = strength; r.material.transparent = true; r.material.blending = THREE.AdditiveBlending; r.material.depthWrite = false;
  r.rotation.x = -Math.PI / 2; world.add(r); return r;
}
/* planar reflectors are off: nested renders with transmission break the viewport on some GPUs */

/* point clouds share one shader */
const PV = `attribute float aSize; attribute float aAlpha; varying vec3 vC; varying float vA; uniform float uPR;
  void main(){ vec4 mv = modelViewMatrix * vec4(position,1.); gl_PointSize = aSize * uPR * (300. / max(.1, -mv.z)); gl_Position = projectionMatrix * mv; vC = color; vA = aAlpha; }`;
const PF = `varying vec3 vC; varying float vA; uniform float uOpacity; uniform float uCalm;
  void main(){ float d = length(gl_PointCoord - .5); float a = smoothstep(.5, .05, d); if (a < .01) discard;
    vec3 c = mix(vC, vec3(.36, .96, .82) * max(max(vC.r, vC.g), vC.b), uCalm); gl_FragColor = vec4(c * (1.3 + uCalm * .5), a * vA * uOpacity); }`;
const PMATS = [];
const DOFU = { uFocus: { value: 4 }, uAper: { value: 0 } };   // shared by every point shader; uAper 0 = all sharp
function addDof(m) {
  if (!m || !m.vertexShader || m.userData.dof) return; m.userData.dof = true;
  m.uniforms.uFocus = DOFU.uFocus; m.uniforms.uAper = DOFU.uAper;
  const vs = m.vertexShader, fs = m.fragmentShader, iv = vs.lastIndexOf("}"), jf = fs.lastIndexOf("}");
  m.vertexShader = "uniform float uFocus; uniform float uAper; varying float vDof;\n" + vs.slice(0, iv) +
    " { float coc = min(abs(-mv.z - uFocus) * uAper, 5.); gl_PointSize *= 1. + coc; vDof = pow(1. + coc, -1.4); }\n" + vs.slice(iv);
  m.fragmentShader = "varying float vDof;\n" + fs.slice(0, jf) + " gl_FragColor *= vDof;\n" + fs.slice(jf);
}
PMATS.push = function (...ms) { ms.forEach(addDof); return Array.prototype.push.apply(this, ms); };
/* foreground motes: big, dim, out-of-focus dust close to the lens; they slide past faster than the room and give the frame depth */
const FGMOTES = (() => {
  const N = 150, P = new Float32Array(N * 3), R = new Float32Array(N), r = rng(77);
  for (let i = 0; i < N; i++) { P.set([(r() - .5) * 11, .3 + r() * 3.6, -3.5 + r() * 10], i * 3); R[i] = r(); }
  const geo = new THREE.BufferGeometry(); geo.setAttribute("position", new THREE.BufferAttribute(P, 3)); geo.setAttribute("aR", new THREE.BufferAttribute(R, 1));
  const mat = new THREE.ShaderMaterial({ uniforms: { uPR: { value: 1 }, uTime: { value: 0 } },
    vertexShader: `attribute float aR; uniform float uPR; uniform float uTime; varying float vA;
      void main(){ vec3 p = position + vec3(sin(uTime * .07 + aR * 40.) * .25, sin(uTime * .05 + aR * 17.) * .15, 0.);
        vec4 mv = modelViewMatrix * vec4(p, 1.); float d = -mv.z;
        vA = smoothstep(.35, .9, d) * (1. - smoothstep(2.5, 4.5, d)) * (.05 + .07 * aR);
        gl_PointSize = (26. + 30. * aR) * uPR / max(.3, d); gl_Position = projectionMatrix * mv; }`,
    fragmentShader: `varying float vA; void main(){ float d = length(gl_PointCoord - .5); float k = smoothstep(.5, .15, d) * (.7 + .3 * smoothstep(.5, .38, d)); gl_FragColor = vec4(vec3(.62, .72, 1.) * vA * k, 1.); }`,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
  const pts = new THREE.Points(geo, mat); pts.frustumCulled = false; world.add(pts); PMATS.push(mat); return mat;
})();
function makePoints(n) {
  const geo = new THREE.BufferGeometry();
  for (const [k, sz] of [["position", 3], ["color", 3], ["aSize", 1], ["aAlpha", 1]]) geo.setAttribute(k, new THREE.BufferAttribute(new Float32Array(n * sz), sz));
  const mat = new THREE.ShaderMaterial({ uniforms: { uPR: { value: 1 }, uOpacity: { value: 1 }, uCalm: { value: 0 } }, vertexShader: PV, fragmentShader: PF, vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
  const pts = new THREE.Points(geo, mat); pts.frustumCulled = false; world.add(pts); PMATS.push(mat);
  return { geo, pts, P: geo.attributes.position.array, Cc: geo.attributes.color.array, Sz: geo.attributes.aSize.array, Al: geo.attributes.aAlpha.array,
    dirty() { for (const k of ["position", "color", "aSize", "aAlpha"]) geo.attributes[k].needsUpdate = true; } };
}
const MOTES = 420, mote = makePoints(MOTES), moteD = (() => { const r = rng(5), a = []; for (let i = 0; i < MOTES; i++) { const y = .1 + r() * 4.1, rr = Math.sqrt(r()) * (.35 + (4.4 - y) / 4.4 * 1.35) * .9; a.push({ y, rr, a0: r() * 7, w: .03 + r() * .08, ph: r() * 7, s: .018 + r() * .02 }); } return a; })();

/* bursts: dust, sparks, chips; simple physics */
const BN = 520, bur = makePoints(BN), bVel = new Float32Array(BN * 3), bLife = new Float32Array(BN), bMax = new Float32Array(BN).fill(1), bGrav = new Float32Array(BN), bA = new Float32Array(BN);
let bIdx = 0;
function burst(at, n, o = {}) {
  const col = new THREE.Color(o.color ?? 0xffffff);
  for (let k = 0; k < n; k++) {
    const i = bIdx++ % BN, sp = (o.speed ?? 1) * (.3 + Math.random() * .7), th = Math.random() * Math.PI * 2;
    bur.P[i * 3] = at.x + (Math.random() - .5) * (o.spread ?? .05); bur.P[i * 3 + 1] = at.y; bur.P[i * 3 + 2] = at.z + (Math.random() - .5) * (o.spread ?? .05);
    bVel[i * 3] = Math.cos(th) * sp; bVel[i * 3 + 1] = (o.up ?? .6) * sp * (.5 + Math.random()); bVel[i * 3 + 2] = Math.sin(th) * sp;
    bLife[i] = bMax[i] = (o.life ?? 1.2) * (.6 + .4 * Math.random()); bGrav[i] = o.grav ?? 3.5; bA[i] = o.alpha ?? 1;
    bur.Cc[i * 3] = col.r; bur.Cc[i * 3 + 1] = col.g; bur.Cc[i * 3 + 2] = col.b; bur.Sz[i] = (o.size ?? .035) * (.6 + .8 * Math.random());
  }
}
function updateBursts(dt) {
  for (let i = 0; i < BN; i++) {
    if (bLife[i] <= 0) { bur.Al[i] = 0; continue; }
    bLife[i] -= dt; const j = i * 3;
    bVel[j + 1] -= bGrav[i] * dt; const dr = 1 - 1.2 * dt; bVel[j] *= dr; bVel[j + 1] *= dr; bVel[j + 2] *= dr;
    bur.P[j] += bVel[j] * dt; bur.P[j + 1] += bVel[j + 1] * dt; bur.P[j + 2] += bVel[j + 2] * dt;
    const fl = .004;
    if (bur.P[j + 1] < fl && bVel[j + 1] < 0) { bur.P[j + 1] = fl; bVel[j + 1] *= -.3; bVel[j] *= .6; bVel[j + 2] *= .6; }
    bur.Al[i] = Math.pow(Math.max(0, bLife[i] / bMax[i]), 1.4) * bA[i];
  }
  bur.dirty();
}
/* shockwave rings on the table */
const SHOCKS = [0, 1, 2].map(() => { const m = new THREE.Mesh(new THREE.CircleGeometry(1, 160), new THREE.ShaderMaterial({
    uniforms: { uColor: { value: new THREE.Color(1, 1, 1) }, uK: { value: 0 } },
    vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.); }`,
    fragmentShader: `uniform vec3 uColor; uniform float uK; varying vec2 vUv;
      float ring(float d, float r, float w){ return exp(-pow((d - r) / w, 2.)); }
      void main(){ float d = length(vUv - .5) * 2., k = uK, fade = pow(clamp(1. - k, 0., 1.), 1.6);
        float a = ring(d, k, .006 + .012 * k) * 1.2 + ring(d, k * .72, .01 + .01 * k) * .45 + ring(d, k * .48, .012) * .25 + exp(-d * 9.) * .35 * (1. - k);
        a *= fade; gl_FragColor = vec4(uColor * a, a); }`,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide }));
  m.rotation.x = -Math.PI / 2; m.visible = false; world.add(m); return { m, t0: -9, size: 1 }; });
let shockI = 0;
function shock(at, color, size = 1.2) { const s = SHOCKS[shockI++ % 3]; s.m.position.copy(at); s.t0 = now(); s.size = size; s.m.material.uniforms.uColor.value.set(color).multiplyScalar(1.4); s.m.scale.setScalar(size); }
let shakeAt = -9, shakeAmp = 0;

/* the two people: frosted glass busts with a lit rim */
const GLASS = [];
function fresnelMat(hex) {
  return new THREE.ShaderMaterial({
    uniforms: { uColor: { value: new THREE.Color(hex) }, uOpacity: { value: 0 }, uCore: { value: .04 }, uHolo: { value: 0 }, uTime: { value: 0 } },
    vertexShader: `varying vec3 vN; varying vec3 vV; varying float vY;
      void main(){ vY = (modelMatrix * vec4(position,1.)).y; vec4 mv = modelViewMatrix * vec4(position,1.); vN = normalize(normalMatrix * normal); vV = normalize(-mv.xyz); gl_Position = projectionMatrix * mv; }`,
    fragmentShader: `uniform vec3 uColor; uniform float uOpacity; uniform float uCore; uniform float uHolo; uniform float uTime; varying vec3 vN; varying vec3 vV; varying float vY;
      void main(){ float f = pow(clamp(1. - abs(dot(normalize(vN), normalize(vV))), 0., 1.), 2.4);
        float scan = step(.5, fract(vY * 90. - uTime * 1.6)) * .8 + .2 * sin(vY * 9. - uTime * 3.);
        float band = smoothstep(.06, 0., abs(fract(vY * .8 - uTime * .35) - .5));
        float core = uCore + uHolo * (.18 * scan + .5 * band);
        vec3 c = uColor * (f * 2.2 + core);
        gl_FragColor = vec4(c, uOpacity * clamp(f + core, 0., 1.)); }`,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
  });
}
/* people as dense point clouds sampled from a smooth signed-distance bust */
const sdEll = (x, y, z, cx, cy, cz, rx_, ry, rz) => { const X = (x - cx) / rx_, Y = (y - cy) / ry, Z = (z - cz) / rz, k0 = Math.hypot(X, Y, Z), k1 = Math.hypot(X / rx_, Y / ry, Z / rz); return k1 ? k0 * (k0 - 1) / k1 : -Math.min(rx_, ry, rz); };
const sdCap = (x, y, z, ax, ay, az, bx, by, bz, r) => { const pax = x - ax, pay = y - ay, paz = z - az, bax = bx - ax, bay = by - ay, baz = bz - az, h = clamp((pax * bax + pay * bay + paz * baz) / (bax * bax + bay * bay + baz * baz)); return Math.hypot(pax - bax * h, pay - bay * h, paz - baz * h) - r; };
const smin = (a, b, k) => { const h = clamp(.5 + .5 * (b - a) / k); return lerp(b, a, h) - k * h * (1 - h); };
const smax = (a, b, k) => -smin(-a, -b, k);
function bustSDF(x, y, z) {   // a clean, proportional silhouette: head, neck, sloped shoulders, tapered chest
  const H = HEAD;
  let d = sdEll(x, y, z, 0, H + .025, .0, .1, .128, .112);                             // head
  d = smin(d, sdCap(x, y, z, 0, H - .2, .008, 0, H - .07, .002, .052), .04);            // neck
  for (const sx of [-1, 1]) d = smin(d, sdCap(x, y, z, 0, H - .21, .01, sx * .19, H - .265, .015, .07), .07); // sloped shoulders
  d = smin(d, sdEll(x, y, z, 0, H - .5, .015, .225, .3, .135), .12);                    // chest, tapering down
  for (const sx of [-1, 1]) d = smin(d, sdEll(x, y, z, sx * .215, H - .44, .015, .068, .19, .072), .07); // upper arms
  return d;
}
function sampleBust(n, seed) {
  const r = rng(seed), pos = [], nor = [], rnd = [], e = .002;
  while (pos.length < n * 3) {
    let x = (r() - .5) * .84, y = .6 + r() * 1.05, z = (r() - .5) * .44, d = 1;
    for (let it = 0; it < 8; it++) {
      d = bustSDF(x, y, z);
      const gx = bustSDF(x + e, y, z) - bustSDF(x - e, y, z), gy = bustSDF(x, y + e, z) - bustSDF(x, y - e, z), gz = bustSDF(x, y, z + e) - bustSDF(x, y, z - e), gl = Math.hypot(gx, gy, gz) || 1;
      x -= gx / gl * d; y -= gy / gl * d; z -= gz / gl * d;
    }
    if (Math.abs(d) > .002 || y < .63) continue;
    const gx = bustSDF(x + e, y, z) - bustSDF(x - e, y, z), gy = bustSDF(x, y + e, z) - bustSDF(x, y - e, z), gz = bustSDF(x, y, z + e) - bustSDF(x, y, z - e), gl = Math.hypot(gx, gy, gz) || 1;
    const inner = r() < .12 ? r() * .03 : 0;   // a few points sit just under the skin, for depth
    pos.push(x - gx / gl * inner, y - gy / gl * inner, z - gz / gl * inner); nor.push(gx / gl, gy / gl, gz / gl); rnd.push(r());
  }
  return { pos: new Float32Array(pos), nor: new Float32Array(nor), rnd: new Float32Array(rnd) };
}
/* a clean scan: horizontal contour slices of the bust, points evenly spaced along each contour */
function sliceBust() {
  const pos = [], nor = [], rnd = [], e = .0015, STEP = .034, GAP = .016, rr = rng(9);
  for (let li = 0, y = .64; y <= 1.575; li++, y += STEP) {
    const ring = []; let prev = .2;
    for (let k = 0; k < 540; k++) {
      const a = k / 540 * Math.PI * 2, dx = Math.cos(a), dz = Math.sin(a), f = r => bustSDF(dx * r, y, dz * r);
      let hi = prev + .09; while (f(hi) < 0 && hi < 1) hi += .05;
      let lo = Math.max(0, prev - .09); while (f(lo) > 0 && lo > 0) lo = Math.max(0, lo - .03);
      if (f(lo) > 0) { prev = .15; continue; }   // no surface on this ray
      for (let it = 0; it < 14; it++) { const m = (lo + hi) / 2; if (f(m) > 0) hi = m; else lo = m; }
      prev = (lo + hi) / 2; ring.push([dx * prev, dz * prev]);
    }
    if (ring.length < 20) continue;
    const major = li % 4 === 0; let acc = 0;
    for (let k = 0; k < ring.length; k++) {
      const [x0, z0] = ring[k], [x1, z1] = ring[(k + 1) % ring.length], seg = Math.hypot(x1 - x0, z1 - z0);
      if (seg > .05) { acc = 0; continue; }
      let d = GAP - acc;
      while (d <= seg) { const t = d / seg, x = x0 + (x1 - x0) * t, z = z0 + (z1 - z0) * t;
        const gx = bustSDF(x + e, y, z) - bustSDF(x - e, y, z), gy = bustSDF(x, y + e, z) - bustSDF(x, y - e, z), gz = bustSDF(x, y, z + e) - bustSDF(x, y, z - e), gl = Math.hypot(gx, gy, gz) || 1;
        pos.push(x, y, z); nor.push(gx / gl, gy / gl, gz / gl); rnd.push(major ? .9 + rr() * .1 : rr() * .55); d += GAP; }
      acc = seg - (d - GAP);
    }
  }
  return { pos: new Float32Array(pos), nor: new Float32Array(nor), rnd: new Float32Array(rnd) };
}
function buildBust() {
  const L = sliceBust(), S2 = sampleBust(7000, 77), r = rng(31), ip = [], inn = [], ir = [], e = .002;
  while (ip.length < 3600 * 3) {
    const x = (r() - .5) * .6, y = .64 + r() * .92, z = (r() - .5) * .34, d = bustSDF(x, y, z);
    if (d > -.012) continue;
    const gx = bustSDF(x + e, y, z) - bustSDF(x - e, y, z), gy = bustSDF(x, y + e, z) - bustSDF(x, y - e, z), gz = bustSDF(x, y, z + e) - bustSDF(x, y, z - e), gl = Math.hypot(gx, gy, gz) || 1;
    ip.push(x, y, z); inn.push(gx / gl || 0, gy / gl || 1, gz / gl || 0); ir.push(r());
  }
  const cat = (...a) => { const n = a.reduce((k, b) => k + b.length, 0), o = new Float32Array(n); let k = 0; for (const b of a) { o.set(b, k); k += b.length; } return o; };
  const typ = cat(new Float32Array(L.rnd.length).fill(1), new Float32Array(S2.rnd.length).fill(0), new Float32Array(ir.length).fill(2));
  return { pos: cat(L.pos, S2.pos, ip), nor: cat(L.nor, S2.nor, inn), rnd: cat(L.rnd, S2.rnd.map(v => v * .8), ir.map(v => v * .8)), typ };
}
/* ---------- model loader: one queue for every external model, with a progress bar; the deck never waits for it ----------
   Models.add(name, url) registers a file (.glb, .gltf, or .json = glTF with an embedded buffer, since artifacts don't serve .glb);
   Models.on(name, fn) runs fn(geometry) once it arrives (merged, world-space, position + normal only); Models.start() loads the queue.
   Anything that fails or times out keeps its built-in fallback shape. */
const Models = (() => {
  const loader = new GLTFLoader(), reg = new Map(), cbs = new Map(), TIMEOUT = 20000;
  let bar = null, fill = null, label = null, done = 0;
  let settle = null; const settled = new Promise(r => settle = r);
  const ui = () => { if (window.__boot) { bar = { remove() {}, classList: { add() {} }, setAttribute() {} }; fill = { style: {} }; label = {}; return; } if (bar) return; bar = document.createElement("div"); bar.className = "mload"; bar.setAttribute("role", "progressbar"); bar.setAttribute("aria-label", "Loading 3D models");
    bar.innerHTML = '<span class="mload-l"></span><span class="mload-t"><span class="mload-f"></span></span>'; label = bar.firstChild; fill = bar.querySelector(".mload-f"); document.getElementById("ui").append(bar); };
  const paint = () => { if (!bar) return; let f = 0; for (const r of reg.values()) f += r.state === "loading" || r.state === "queued" ? r.frac : 1;   // queued counts as not started
    const k = reg.size ? f / reg.size : 1; fill.style.transform = `scaleX(${k.toFixed(3)})`; bar.setAttribute("aria-valuenow", Math.round(k * 100)); if (window.__boot) window.__boot(.15 + .65 * k);
    if (done === reg.size) settle();
    label.textContent = `Loading models ${done}/${reg.size}`;
    if (done === reg.size) { bar.classList.add("mload-done"); setTimeout(() => bar && bar.remove(), 900); } };
  const toGeo = gltf => { gltf.scene.updateMatrixWorld(true); const parts = [];
    gltf.scene.traverse(o => { if (!o.isMesh) return; const g = (o.geometry.index ? o.geometry.toNonIndexed() : o.geometry.clone()).applyMatrix4(o.matrixWorld);
      for (const a of Object.keys(g.attributes)) if (a !== "position" && a !== "normal") g.deleteAttribute(a); if (!g.attributes.normal) g.computeVertexNormals(); parts.push(g); });
    if (!parts.length) throw new Error("no mesh"); if (parts.length === 1) return parts[0];
    const out = new THREE.BufferGeometry(); for (const a of ["position", "normal"]) { const n = parts.reduce((s, g) => s + g.attributes[a].array.length, 0), arr = new Float32Array(n); let o = 0; for (const g of parts) { arr.set(g.attributes[a].array, o); o += g.attributes[a].array.length; } out.setAttribute(a, new THREE.BufferAttribute(arr, 3)); }
    return out; };
  /* the host CSP blocks fetch() of data: URIs, so an embedded glTF buffer is decoded here and the model is rebuilt as an in-memory GLB */
  const toGLB = bytes => {
    if (bytes[0] === 0x67 && bytes[1] === 0x6c && bytes[2] === 0x54 && bytes[3] === 0x46) return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);   // already "glTF" binary
    const j = JSON.parse(new TextDecoder().decode(bytes)), b0 = j.buffers && j.buffers[0];
    if (!b0 || (j.buffers.length !== 1) || !/^data:/.test(b0.uri || "")) throw new Error("expected one embedded buffer");
    const bin = atob(b0.uri.slice(b0.uri.indexOf(",") + 1)), body = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) body[i] = bin.charCodeAt(i);
    delete b0.uri; b0.byteLength = body.length;
    const js = new TextEncoder().encode(JSON.stringify(j)), jl = (js.length + 3) & ~3, bl = (body.length + 3) & ~3, out = new Uint8Array(12 + 8 + jl + 8 + bl), dv = new DataView(out.buffer);
    dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, out.length, true);
    dv.setUint32(12, jl, true); dv.setUint32(16, 0x4e4f534a, true); out.set(js, 20); out.fill(0x20, 20 + js.length, 20 + jl);
    dv.setUint32(20 + jl, bl, true); dv.setUint32(24 + jl, 0x004e4942, true); out.set(body, 28 + jl);
    return out.buffer;
  };
  const fetchOne = async (name, r) => {
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), TIMEOUT);
    try {
      const res = await fetch(r.url, { signal: ctl.signal }); if (!res.ok) throw new Error("HTTP " + res.status);
      const total = +res.headers.get("content-length") || 0, rd = res.body && res.body.getReader(); let bytes;
      if (rd) { const parts = []; let got = 0;
        for (;;) { const { done, value } = await rd.read(); if (done) break; parts.push(value); got += value.length; if (total) { r.frac = Math.min(1, got / total); paint(); } }
        bytes = new Uint8Array(got); let o = 0; for (const p of parts) { bytes.set(p, o); o += p.length; } }
      else bytes = new Uint8Array(await res.arrayBuffer());
      return await new Promise((ok, no) => loader.parse(toGLB(bytes), "", ok, no));
    } finally { clearTimeout(t); }
  };
  return {
    add(name, url) { reg.set(name, { url, state: "queued", frac: 0, geo: null }); return this; },
    on(name, fn) { const r = reg.get(name); if (r && r.geo) fn(r.geo); else (cbs.get(name) || cbs.set(name, []).get(name)).push(fn); return this; },
    get: name => reg.get(name)?.geo || null,
    settled: () => reg.size ? settled : Promise.resolve(),
    start() { if (!reg.size) return; ui(); paint();
      for (const [name, r] of reg) { r.state = "loading";
        fetchOne(name, r).then(toGeo).then(geo => { r.geo = geo; r.state = "ok"; for (const fn of cbs.get(name) || []) { try { fn(geo); } catch (e) { console.warn("model " + name + " swap failed", e); } } })
          .catch(e => { r.state = "failed"; console.warn("model " + name + " failed, keeping the built-in shape", e); })
          .finally(() => { done++; paint(); }); } },
  };
})();
Models.add("bust-you", "models/bust-you-g2.json").add("bust-sam", "models/bust-sam.json").add("bust-sam-press", "models/bust-sam-press.json").add("bust-sam-fold", "models/bust-sam-fold.json").add("g2", "models/g2.json").add("brain", "models/brain.json").add("anchor", "models/anchor.json")
  .add("folder", "models/contract.json");
function fitGeo(geo, h, y0, flip) {   // centre on x/z, stand on y0, scale to height h, optionally turn to face -z
  geo = geo.clone(); geo.computeBoundingBox(); const b = geo.boundingBox, s = h / (b.max.y - b.min.y);
  geo.translate(-(b.min.x + b.max.x) / 2, -b.min.y, -(b.min.z + b.max.z) / 2); geo.scale(s, s, s); if (flip) geo.rotateY(Math.PI); geo.translate(0, y0, 0);
  return geo;
}
function cropBottom(geo, frac) {   // drop a pedestal: every triangle whose centre sits in the bottom `frac` of the height
  geo.computeBoundingBox(); const P = geo.attributes.position.array, Nn = geo.attributes.normal.array, b = geo.boundingBox, cut = b.min.y + (b.max.y - b.min.y) * frac, keep = [], kn = [];
  for (let i = 0; i < P.length; i += 9) if ((P[i + 1] + P[i + 4] + P[i + 7]) / 3 > cut) { for (let j = 0; j < 9; j++) { keep.push(P[i + j]); kn.push(Nn[i + j]); } }
  const g = new THREE.BufferGeometry(); g.setAttribute("position", new THREE.Float32BufferAttribute(keep, 3)); g.setAttribute("normal", new THREE.Float32BufferAttribute(kn, 3)); return g;
}
/* a bust as points: contour slices, skin, interior; fixed counts and a stable order (by height, then angle)
   so any two busts line up point for point and can morph into each other */
const BN_LINE = 13000, BN_SKIN = 17000, BN_IN = 3600;
function meshBust(src, seed, crop = 0) {
  const geo = fitGeo(crop ? cropBottom(src, crop) : src, .92, .63, true), smp = new MeshSurfaceSampler(new THREE.Mesh(geo)).build(), r = rng(seed), p = V(0, 0, 0), n = V(0, 0, 0), STEP = .024, BAND = .0012;
  const groups = [[], [], []];   // each entry: [x, y, z, nx, ny, nz, rnd, sortKey]
  const key = (x, y, z, band) => Math.round(y / band) * 10 + (Math.atan2(z, x) + Math.PI) / (2 * Math.PI) * 9.99;
  for (let i = 0; i < 1500000 && groups[1].length < BN_LINE; i++) {
    smp.sample(p, n); const u = (p.y - .64) / STEP, li = Math.round(u);
    if (li < 0 || Math.abs(u - li) * STEP > BAND) continue;
    const y = li * STEP + .64; groups[1].push([p.x, y, p.z, n.x, n.y, n.z, li % 6 === 0 ? .88 + r() * .12 : r() * .5, key(p.x, y, p.z, STEP)]);
  }
  while (groups[1].length < BN_LINE) groups[1].push(groups[1][Math.floor(r() * groups[1].length)]);   // rare: pad with repeats
  while (groups[0].length < BN_SKIN) { smp.sample(p, n); if (p.y < .63) continue; const d = r() < .12 ? r() * .03 : 0, x = p.x - n.x * d, y = p.y - n.y * d, z = p.z - n.z * d; groups[0].push([x, y, z, n.x, n.y, n.z, r() * .8, key(x, y, z, .012)]); }
  while (groups[2].length < BN_IN) { smp.sample(p, n); const d = .015 + r() * .06, x = p.x - n.x * d, y = p.y - n.y * d, z = p.z - n.z * d; groups[2].push([x, y, z, n.x, n.y, n.z, r() * .8, key(x, y, z, .03)]); }
  geo.dispose();
  const all = [...groups[1].sort((a, b) => a[7] - b[7]).map(e => [e, 1]), ...groups[0].sort((a, b) => a[7] - b[7]).map(e => [e, 0]), ...groups[2].sort((a, b) => a[7] - b[7]).map(e => [e, 2])];
  const N = all.length, pos = new Float32Array(N * 3), nor = new Float32Array(N * 3), rnd = new Float32Array(N), typ = new Float32Array(N);
  all.forEach(([e, t], i) => { pos.set([e[0], e[1], e[2]], i * 3); nor.set([e[3], e[4], e[5]], i * 3); rnd[i] = e[6]; typ[i] = t; });
  return { pos, nor, rnd, typ };
}
const BUST = buildBust();
function bustGeo(D) {
  const geo = new THREE.BufferGeometry();   // own geometry per figure
  geo.setAttribute("position", new THREE.BufferAttribute(D.pos, 3));
  geo.setAttribute("aN", new THREE.BufferAttribute(D.nor, 3));
  geo.setAttribute("aR", new THREE.BufferAttribute(D.rnd, 1));
  geo.setAttribute("aT", new THREE.BufferAttribute(D.typ, 1));
  if (D.lens) geo.setAttribute("aLens", new THREE.BufferAttribute(D.lens, 1));
  return geo;
}
const RIMU = { value: 1 }, CLOUD_THIN = { value: 0 };   // CLOUD_THIN: fewer, fainter loose specks behind text cards
function figure(hex, D = BUST) {
  const geo = bustGeo(D);
  const m = new THREE.ShaderMaterial({
    uniforms: { uColor: { value: new THREE.Color(hex) }, uOpacity: { value: 0 }, uCore: { value: .04 }, uHolo: { value: 0 }, uTime: { value: 0 }, uPR: { value: 1 }, uBuild: { value: 0 }, uCalm: { value: 0 }, uAgit: { value: 0 }, uMorph: { value: 0 }, uLens: { value: 0 }, uPulseY: { value: -9 }, uPulseA: { value: 0 } },
    vertexShader: `attribute vec3 aN; attribute float aR; uniform float uPR; uniform float uTime; uniform float uOpacity; uniform float uCore; uniform float uHolo;
      attribute vec3 aStart; attribute float aDelay; attribute float aT; uniform float uBuild; uniform float uAgit;
      attribute vec3 aTo; attribute vec3 aNTo; uniform float uMorph; attribute float aLens; uniform float uLens; varying float vLens; uniform float uPulseY; uniform float uPulseA;
      varying float vA; varying float vHot; uniform float uRimK; uniform float uThin;
      void main(){
        vec3 P = mix(position, aTo, uMorph), N = normalize(mix(aN, aNTo, uMorph) + vec3(0., 1e-5, 0.));
        float k = clamp((uBuild - aDelay * .5) * 2., 0., 1.); k = k * k * (3. - 2. * k);
        vec3 drift = vec3(sin(uTime * .23 + aR * 40.) * .3, sin(uTime * .31 + aR * 23.) * .18, cos(uTime * .19 + aR * 31.) * .3) * (1. + uAgit * 2.5)
          + uAgit * .12 * vec3(sin(uTime * 3.1 + aR * 90.), cos(uTime * 2.7 + aR * 70.), sin(uTime * 2.3 + aR * 50.));
        float isLine = step(.5, aT) * step(aT, 1.5), isIn = step(1.5, aT);
        vec3 live = sin(vec3(uTime * .7 + aR * 31., uTime * .53 + aR * 17., uTime * .61 + aR * 23.)) * (.004 + isIn * .022 + (1. - isLine - isIn) * .006)
                  + N * sin(uTime * 1.3 + P.y * 9. + aR * 6.) * .005 * (1. - isIn);
        vec3 lp = mix(aStart + drift, P + live, k);
        vec4 wp = modelMatrix * vec4(lp, 1.); vec4 mv = viewMatrix * wp;
        vec3 n = normalize(mat3(modelMatrix) * N); vec3 v = normalize(cameraPosition - wp.xyz);
        float rim = pow(clamp(1. - abs(dot(n, v)), 0., 1.), 2.2);
        float front = clamp(dot(n, v), 0., 1.);
        float rimB = rim * smoothstep(-.2, .8, dot(n, normalize(vec3(.25, .6, -.75)))) * uRimK;   // back light: heads and shoulders catch an edge
        float scan = smoothstep(.035, 0., abs(fract(wp.y * .85 - uTime * .22) - .5));
        float tw = .9 + .1 * sin(uTime * 2.2 + aR * 60.);
        float major = step(.85, aR);
        float b = (1. - .55 * step(1.5, aT)) * (.38 + front * .25 + uCore * 1.6 + rim * .42 * (1. - .7 * max(n.y, 0.)) + scan * (.15 + 1.1 * uHolo) + rimB * .5) * tw * (1. + major * .7);
        vA = uOpacity * mix(.35 + .25 * aR, b * smoothstep(.63, .8, P.y), k);
        vHot = rim + rimB * 1.15 + scan * uHolo; vLens = aLens * uLens; vA *= 1. + vLens * .35;
        float pls = uPulseA * exp(-pow((wp.y - uPulseY) / .05, 2.)); vA *= 1. + pls * 2.2; vHot += pls * 1.4;   // a wave of light running up the body
        gl_PointSize = (1.6 + step(.85, aR) * step(.5, aT) * .7 + fract(aR * 7.) * .6) * (1. + aLens * uLens * .15) * uPR * (2.7 / max(.1, -mv.z));
        gl_Position = projectionMatrix * mv;
        if (fract(aR * 17.3) < uThin * .75 * (1. - k)) gl_Position = vec4(0., 0., 2., 1.);   // scattered: thinned behind cards
        vA *= 1. - uThin * .35 * (1. - k);
      }`,
    fragmentShader: `uniform vec3 uColor; uniform float uCalm; varying float vA; varying float vHot; varying float vLens;
      void main(){ float d = length(gl_PointCoord - .5); float a = smoothstep(.5, .0, d); if (a < .02) discard;
        vec3 c = mix(mix(uColor, vec3(.4, 1., .84), uCalm * .85), vec3(1.), clamp(vHot * .35, 0., .6)); c = mix(c, vec3(.36, .94, .54) * .75, clamp(vLens, 0., 1.)); gl_FragColor = vec4(c * 1.25, a * vA); }`,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
  });
  m.uniforms.uRimK = RIMU; m.uniforms.uThin = CLOUD_THIN; m.userData.base = 1; PMATS.push(m);
  const pts = new THREE.Points(geo, m); pts.frustumCulled = false;
  const grp = new THREE.Group(); grp.add(pts); grp.userData.mat = m; return grp;
}
const you = item("you", figure(0x3b6bff)); you.position.copy(YOU); you.add(G2G);
const sam = item("sam", figure(0xaab6d8)); sam.position.copy(SAM); sam.rotation.y = Math.PI;
function figureCloud(f, seed) {   // each figure gets its own cloud start points, in its local space
  f.updateMatrixWorld(true); const inv = f.matrixWorld.clone().invert(), r = rng(seed), n = f.children[0].geometry.attributes.position.count, st = new Float32Array(n * 3), dl = new Float32Array(n), v = V(0, 0, 0);
  for (let i = 0; i < n; i++) { const u = Math.pow(r(), .55), th = r() * Math.PI * 2, ph = Math.acos(2 * r() - 1);
    v.set(Math.sin(ph) * Math.cos(th) * 3.2 * u, 1.55 + Math.cos(ph) * 1.05 * u, -.4 + Math.sin(ph) * Math.sin(th) * 2.5 * u).applyMatrix4(inv); st.set([v.x, v.y, v.z], i * 3); dl[i] = r(); }
  const pts = f.children[0]; pts.geometry.setAttribute("aStart", new THREE.BufferAttribute(st, 3)); pts.geometry.setAttribute("aDelay", new THREE.BufferAttribute(dl, 1));
}
figureCloud(you, 5); figureCloud(sam, 6);
/* when a sculpted bust arrives, it replaces the SDF one in place */
/* your bust wears the glasses: the points of the frame are found (eye height, front-most) and glow lens-green with every hint */
function lensMask(D, yEye) {
  const P = D.pos, n = P.length / 3, m = new Float32Array(n); let zf = 9;
  for (let i = 0; i < n; i++) if (Math.abs(P[i * 3 + 1] - yEye) < .015) zf = Math.min(zf, P[i * 3 + 2]);
  for (let i = 0; i < n; i++) { const dy = Math.abs(P[i * 3 + 1] - yEye), dz = P[i * 3 + 2] - zf; if (dy < .036 && dz < .13) m[i] = dz < .06 ? 1 : .6; }   // the frame, plus the band it lights across the face
  return m;
}
function addLensPoints(D, src, yEye, n) {   // the eye band is a tiny patch of the surface: give it its own dense points
  const geo = fitGeo(src, .92, .63, true), smp = new MeshSurfaceSampler(new THREE.Mesh(geo)).build(), p = V(0, 0, 0), q = V(0, 0, 0), r = rng(57);
  let zf = 9; for (let i = 0; i < 40000; i++) { smp.sample(p, q); if (Math.abs(p.y - yEye) < .015) zf = Math.min(zf, p.z); }
  const P = [], N = [], R = [];
  for (let i = 0; i < 600000 && R.length < n; i++) { smp.sample(p, q); if (Math.abs(p.y - yEye) < .036 && p.z - zf < .13) { P.push(p.x, p.y, p.z); N.push(q.x, q.y, q.z); R.push(r() * .8); } }
  geo.dispose(); const k = R.length, cat = (a, b) => { const o = new Float32Array(a.length + b.length); o.set(a); o.set(b, a.length); return o; };
  D.pos = cat(D.pos, P); D.nor = cat(D.nor, N); D.rnd = cat(D.rnd, R); D.typ = cat(D.typ, new Float32Array(k)); D.lens = cat(D.lens, new Float32Array(k).fill(1));
}
Models.on("bust-you", src => { const D = meshBust(src, 41); D.lens = lensMask(D, 1.35);   // the frame is the front-most thing at eye height (measured on this model)
  addLensPoints(D, src, 1.35, 2500);
  const pts = you.children[0], old = pts.geometry; pts.geometry = bustGeo(D); old.dispose(); figureCloud(you, 5); });
/* Sam has three poses (calm, pressing, folded); scenes ask for one with samPose() and his points flow from pose to pose */
const SAMPOSE = { base: ["bust-sam", 42, 0], press: ["bust-sam-press", 43, .2], fold: ["bust-sam-fold", 44, 0] };
let samWant = "base";
const POSEQ = new URLSearchParams(location.search).get("pose"), LENSQ = location.search.includes("lens");   // ?lens forces the glasses to glow, for checking
let samAsm = false, samFocusW = 0, samFocusS = 0, samB = 0;   // samFocusS: the applied close-up weight, eased so the target never jumps
const samPose = n => { samWant = n; samAsm = true; };   // asking for a pose also pulls Sam out of the cloud
const samFocus = w => { samFocusW = Math.max(samFocusW, w); };
const SAMCAMP = V(.62, 1.52, -.15), SAMCAML = V(0, 1.3, -1.45);   // a close three-quarter shot of Sam's face
function samSetup() {
  const D = sam.userData.poseCache || (sam.userData.poseCache = {});   // each pose is sampled once
  for (const [k, [name, seed, crop]] of Object.entries(SAMPOSE)) { const g = Models.get(name); if (g && !D[k]) D[k] = meshBust(g, seed, crop); }
  if (sam.userData.poses && D.base) { sam.userData.poses = D; return; }   // base already on screen: new poses just become available
  if (!D.base) return;
  const pts = sam.children[0], old = pts.geometry, geo = bustGeo(D.base);
  geo.setAttribute("aTo", new THREE.BufferAttribute(D.base.pos.slice(), 3)); geo.setAttribute("aNTo", new THREE.BufferAttribute(D.base.nor.slice(), 3));
  pts.geometry = geo; old.dispose(); figureCloud(sam, 6);
  sam.userData.poses = D; sam.userData.ps = { to: "base", u: 1 };
  sam.userData.headC = {}; for (const k of Object.keys(D)) sam.userData.headC[k] = headCentre(D[k].pos);
  sam.userData.headNow = sam.userData.headC.base.clone(); sam.userData.headFrom = sam.userData.headC.base.clone();
  brainSetup();
}
function headCentre(P) {   // the middle of the skull for one pose: centroid of the points between brow and crown
  let y1 = -9, sx = 0, sz = 0, sn = 0; for (let i = 1; i < P.length; i += 3) y1 = Math.max(y1, P[i]);
  for (let i = 0; i < P.length; i += 3) if (P[i + 1] > y1 - .19 && P[i + 1] < y1 - .05) { sx += P[i]; sz += P[i + 2]; sn++; }
  return V(sx / sn, y1, sz / sn);
}
let samPending = 0;
for (const [name] of Object.values(SAMPOSE)) Models.on(name, () => { clearTimeout(samPending); samPending = setTimeout(samSetup, 30); });   // rebuild once per burst of arrivals
/* Even G2, from photos of the real glasses: a hologram that hangs behind the closing line */
const g2fig = item("g2", figure(0xcfdaff, { pos: new Float32Array(3), nor: new Float32Array([0, 1, 0]), rnd: new Float32Array(1), typ: new Float32Array(1) }));
g2fig.position.set(0, .28, .6); g2fig.scale.setScalar(1.05); g2fig.userData.mat.uniforms.uCore.value = .14; g2fig.userData.build = 0; g2fig.userData.calm = 0; figureCloud(g2fig, 7);
function glassesPoints(src) {   // skin only, scaled to 1.7 m wide, centred at y = 1.15 in the group
  const geo = src.clone(); geo.computeBoundingBox(); const b = geo.boundingBox, s = 1.7 / (b.max.x - b.min.x);
  geo.translate(-(b.min.x + b.max.x) / 2, -(b.min.y + b.max.y) / 2, -(b.min.z + b.max.z) / 2); geo.scale(s, s, s); geo.translate(0, 1.15, 0);
  const smp = new MeshSurfaceSampler(new THREE.Mesh(geo)).build(), r = rng(71), p = V(0, 0, 0), n = V(0, 0, 0), M = 26000;
  const pos = new Float32Array(M * 3), nor = new Float32Array(M * 3), rnd = new Float32Array(M), typ = new Float32Array(M);
  for (let i = 0; i < M; i++) { smp.sample(p, n); pos.set([p.x, p.y, p.z], i * 3); nor.set([n.x, n.y, n.z], i * 3); rnd[i] = r(); typ[i] = r() < .3 ? 1 : 0; }
  geo.dispose(); return { pos, nor, rnd, typ };
}
Models.on("g2", src => { const pts = g2fig.children[0], old = pts.geometry; pts.geometry = bustGeo(glassesPoints(src)); old.dispose(); figureCloud(g2fig, 7); });
/* closing line: "It's" -> "your" -> the glasses blow apart and their particles re-form as "third eye." */
function thirdEyeLayout(gx) {   // same metrics the overlay uses, so the particle letters land under the crisp ones
  gx.save(); gx.font = font("d", 600, 128); if ("letterSpacing" in gx) gx.letterSpacing = "-3px";
  const wI = gx.measureText("It's ").width, wY = gx.measureText("your ").width, wT = gx.measureText("third eye.").width; gx.restore();
  const x0 = W / 2 - (wI + wY + wT) / 2; return { x0, xY: x0 + wI, xT: x0 + wI + wY, y: 600 };
}
const EYE_N = 26000, eye = makePoints(EYE_N), eyeS = new Float32Array(EYE_N * 3), eyeT = new Float32Array(EYE_N * 3), eyeO = new Float32Array(EYE_N * 3), eyeD = new Float32Array(EYE_N);
eye.pts.material.userData.base = 1; eye.Al.fill(0); eye.dirty();
let eyeOn = false, eyeSeen = false;
function eyeOff() { if (!eyeOn) return; eyeOn = false; eye.Al.fill(0); eye.dirty(); }
const LENSC = new THREE.Color(C.lens), G2C = new THREE.Color(0xcfdaff);
function eyeCapture() {   // start = where the glasses' points are right now; target = the letters, on a plane 4.5 m in front of the camera
  g2fig.updateMatrixWorld(true); camera.updateMatrixWorld(true);
  const src = g2fig.children[0].geometry.attributes.position, n = src.count, v = V(0, 0, 0), r = rng(91);
  for (let i = 0; i < EYE_N; i++) {
    if (n > 100) v.fromBufferAttribute(src, Math.floor(i * n / EYE_N)).applyMatrix4(g2fig.matrixWorld); else v.set((r() - .5) * 2, 1.3 + (r() - .5), .6);
    eyeS.set([v.x, v.y, v.z], i * 3); eyeO.set([(r() - .5) * 1.4, r() * .9, (r() - .5) * 1.4], i * 3); eyeD[i] = r() * .35;
  }
  const L = thirdEyeLayout(g), c = document.createElement("canvas"); c.width = W; c.height = H; const x = c.getContext("2d");
  x.font = font("d", 600, 128); if ("letterSpacing" in x) x.letterSpacing = "-3px"; x.fillStyle = "#fff"; x.fillText("third eye.", L.xT, L.y);
  const img = x.getImageData(0, 0, W, H).data, hits = [];
  for (let yy = 0; yy < H; yy += 2) for (let xx = 0; xx < W; xx += 2) if (img[(yy * W + xx) * 4 + 3] > 110) hits.push(xx, yy);
  const dir = V(0, 0, 0);
  for (let i = 0; i < EYE_N; i++) {
    const k = Math.floor(r() * hits.length / 2) * 2, px = hits[k] + (r() - .5) * 2, py = hits[k + 1] + (r() - .5) * 2;
    dir.set(px / W * 2 - 1, -(py / H * 2 - 1), .5).unproject(camera).sub(camera.position).normalize();
    v.copy(camera.position).addScaledVector(dir, 4.5); eyeT.set([v.x, v.y, v.z], i * 3);
    eye.Sz[i] = .012 + r() * .01;
  }
}
function eyeDrive(q, glow, t) {   // q: 0 = glasses, 1 = letters
  for (let i = 0; i < EYE_N; i++) {
    const k = clamp((q - eyeD[i]) / .65), e = ease(k), sw = Math.sin(Math.PI * e), j = i * 3;
    for (let a = 0; a < 3; a++) eye.P[j + a] = eyeS[j + a] + (eyeT[j + a] - eyeS[j + a]) * e + eyeO[j + a] * sw;
    if (e >= 1) { eye.P[j] += Math.sin(t * 1.7 + i) * .002; eye.P[j + 1] += Math.cos(t * 1.3 + i * .7) * .002; }
    _c.copy(G2C).lerp(LENSC, clamp(e * 1.4)); eye.Cc[j] = _c.r; eye.Cc[j + 1] = _c.g; eye.Cc[j + 2] = _c.b;
    eye.Al[i] = glow * (e >= 1 ? .45 + .2 * Math.sin(t * 3 + i) : 1);
  }
  eye.dirty();
}
/* Sam's brain: a reddish cloud inside his skull, built a sixth at a time by the six conversation rings in calibration */
const BRAIN_N = 7000, brainPC = makePoints(BRAIN_N), brainL = new Float32Array(BRAIN_N * 3), brainO = new Float32Array(BRAIN_N * 3), brainG = new Uint8Array(BRAIN_N), BRAINC = V(0, 1.42, 0);
item("brain", brainPC.pts); brainPC.pts.material.userData.base = 1; let brainReady = false;
function brainSetup() {
  const src = Models.get("brain"), D = sam.userData.poses && sam.userData.poses.base; if (!src || !D || brainReady) return;
  let x0 = 9, x1 = -9, y1 = -9, z0 = 9, z1 = -9; const P = D.pos;   // the skull: everything above the jaw
  let sx = 0, sz = 0, sn = 0;
  for (let i = 0; i < P.length; i += 3) if (P[i + 1] > 1.33) { x0 = Math.min(x0, P[i]); x1 = Math.max(x1, P[i]); y1 = Math.max(y1, P[i + 1]); z0 = Math.min(z0, P[i + 2]); z1 = Math.max(z1, P[i + 2]); if (P[i + 1] > 1.36 && P[i + 1] < 1.5) { sx += P[i]; sz += P[i + 2]; sn++; } }
  const geo = src.clone(); geo.computeBoundingBox(); const b = geo.boundingBox, s = (x1 - x0) * .58 / (b.max.x - b.min.x);
  geo.translate(-(b.min.x + b.max.x) / 2, -(b.min.y + b.max.y) / 2, -(b.min.z + b.max.z) / 2); geo.scale(s, s, s); geo.rotateY(Math.PI);
  geo.computeBoundingBox(); const hh = geo.boundingBox.max.y - geo.boundingBox.min.y;
  BRAINC.set(sx / sn, y1 - hh / 2 - .055, sz / sn + .01); /* centred on the head's mid-line, well inside the skull */ geo.translate(BRAINC.x, BRAINC.y, BRAINC.z);
  const smp = new MeshSurfaceSampler(new THREE.Mesh(geo)).build(), p = V(0, 0, 0), r = rng(97), tmp = [];
  for (let i = 0; i < BRAIN_N; i++) { smp.sample(p); const d = r() < .25 ? r() * .012 : 0; tmp.push([p.x + (BRAINC.x - p.x) * d * 8, p.y + (BRAINC.y - p.y) * d * 8, p.z + (BRAINC.z - p.z) * d * 8]); }
  tmp.sort((a, c) => a[2] - c[2]);   // built front to back, one slab per ring
  tmp.forEach((q, i) => { brainL.set(q, i * 3); brainG[i] = Math.min(5, Math.floor(i / BRAIN_N * 6)); const a = r() * 6.283, e = .12 + r() * .18; brainO.set([Math.cos(a) * e, (r() - .5) * .2, Math.sin(a) * e], i * 3); brainPC.Sz[i] = .009 + r() * .011; });
  geo.dispose(); brainReady = true; setTimeout(veinSetup, 40);
}
Models.on("brain", () => setTimeout(brainSetup, 60));
function driveBrain(build, vis, tt, flash = 0) {   // build[j]: how far slab j has assembled
  if (!brainReady) return; sam.updateMatrixWorld(true); const m = sam.matrixWorld, v = V(0, 0, 0), off = headOffset();
  for (let i = 0; i < BRAIN_N; i++) { const k = build[brainG[i]], i3 = i * 3, pulse = .5 + .5 * Math.sin(tt * 2.4 - brainL[i3 + 2] * 30);
    v.set(brainL[i3] + brainO[i3] * (1 - k) + off.x, brainL[i3 + 1] + brainO[i3 + 1] * (1 - k) + off.y, brainL[i3 + 2] + brainO[i3 + 2] * (1 - k) + off.z).applyMatrix4(m);
    brainPC.P[i3] = v.x; brainPC.P[i3 + 1] = v.y; brainPC.P[i3 + 2] = v.z;
    brainPC.Cc[i3] = .78 + flash * .25; brainPC.Cc[i3 + 1] = .26 + .08 * pulse + flash * .14; brainPC.Cc[i3 + 2] = .25 + .05 * pulse + flash * .1;   // kept below the bloom threshold: no halo
    brainPC.Al[i] = vis * k * (.4 + .25 * pulse) * (1 + flash * .6); }
  brainPC.dirty();
}
const headOffset = () => sam.userData.headNow ? sam.userData.headNow.clone().sub(sam.userData.headC.base) : V(0, 0, 0);   // how far the visible head sits from the calm pose's
const brainW = () => sam.localToWorld(BRAINC.clone().add(headOffset()));
/* veins: short random walks across the brain's surface points, drawn as threads with impulses running along them */
const VEIN_W = 46, VEIN_S = 26, VEIN_SUB = 4, VEIN_N = VEIN_W * VEIN_S * VEIN_SUB, veinPC = makePoints(VEIN_N), veinL = new Float32Array(VEIN_N * 3), veinT = new Float32Array(VEIN_N);
item("veins", veinPC.pts); veinPC.pts.material.userData.base = 1; let veinsReady = false;
function veinSetup() {
  if (!brainReady || veinsReady) return; const r = rng(131), n = BRAIN_N; let k = 0;
  for (let w = 0; w < VEIN_W; w++) {
    let cur = Math.floor(r() * n), dir = V(r() - .5, r() - .5, r() - .5).normalize(); const path = [cur];
    for (let st = 1; st < VEIN_S; st++) {   // next: a near neighbour roughly ahead
      let best = -1, bs = 9; const cx = brainL[cur * 3], cy = brainL[cur * 3 + 1], cz = brainL[cur * 3 + 2];
      for (let j = 0; j < n; j += 3) { const dx = brainL[j * 3] - cx, dy = brainL[j * 3 + 1] - cy, dz = brainL[j * 3 + 2] - cz, dd = Math.hypot(dx, dy, dz);
        if (dd < .006 || dd > .022) continue; const sc = dd - .012 * (dx * dir.x + dy * dir.y + dz * dir.z) / dd + r() * .004; if (sc < bs) { bs = sc; best = j; } }
      if (best < 0) break; dir.set(brainL[best * 3] - cx, brainL[best * 3 + 1] - cy, brainL[best * 3 + 2] - cz).normalize(); path.push(cur = best);
    }
    for (let st = 0; st + 1 < path.length; st++) for (let u = 0; u < VEIN_SUB && k < VEIN_N; u++, k++) { const a = path[st] * 3, b = path[st + 1] * 3, f = u / VEIN_SUB;
      veinL.set([brainL[a] + (brainL[b] - brainL[a]) * f, brainL[a + 1] + (brainL[b + 1] - brainL[a + 1]) * f, brainL[a + 2] + (brainL[b + 2] - brainL[a + 2]) * f], k * 3); veinT[k] = (st + f) / VEIN_S + w * .137; veinPC.Sz[k] = .013 + r() * .006; }
  }
  for (; k < VEIN_N; k++) veinT[k] = -1;   // unused
  veinsReady = true;
}
function driveVeins(a, tt) {
  if (!veinsReady) return; const m = sam.matrixWorld, v = V(0, 0, 0), off = headOffset();
  for (let i = 0; i < VEIN_N; i++) { const i3 = i * 3; if (veinT[i] < 0) { veinPC.Al[i] = 0; continue; }
    v.set(veinL[i3] + off.x, veinL[i3 + 1] + off.y, veinL[i3 + 2] + off.z).applyMatrix4(m); veinPC.P[i3] = v.x; veinPC.P[i3 + 1] = v.y; veinPC.P[i3 + 2] = v.z;
    const run = Math.pow(.5 + .5 * Math.sin((veinT[i] * 6.283 * 3) - tt * 4), 6);   // impulses flowing along each vein
    veinPC.Cc[i3] = 1.0; veinPC.Cc[i3 + 1] = .06 + .3 * run; veinPC.Cc[i3 + 2] = .08 + .2 * run; veinPC.Al[i] = a * (.55 + .45 * run); }
  veinPC.dirty();
}
function driveSam(dt) {
  const D = sam.userData.poses, st = sam.userData.ps; if (!D) return;
  const want = D[samWant] ? samWant : "base", g = sam.children[0].geometry, mu = sam.userData.mat.uniforms.uMorph;
  if (want !== st.to) {   // bake where we are now into the start pose, then aim at the new one
    const P = g.attributes.position.array, T = g.attributes.aTo.array, Na = g.attributes.aN.array, Nt = g.attributes.aNTo.array, u = mu.value;
    for (let i = 0; i < P.length; i++) { P[i] += (T[i] - P[i]) * u; Na[i] += (Nt[i] - Na[i]) * u; }
    T.set(D[want].pos); Nt.set(D[want].nor);
    for (const a of ["position", "aN", "aTo", "aNTo"]) g.attributes[a].needsUpdate = true;
    st.to = want; st.u = 0; if (sam.userData.headNow) sam.userData.headFrom.copy(sam.userData.headNow);
  }
  st.u = REDUCED ? 1 : Math.min(1, st.u + dt / 1.6); mu.value = ease(st.u);
  if (sam.userData.headC) sam.userData.headNow.lerpVectors(sam.userData.headFrom, sam.userData.headC[st.to] || sam.userData.headC.base, mu.value);
}

/* 212 things Sam said */
const N = 212, KEEP = [45, 120, 196], FILES = new Set([30, 101, 170]), CALLS = new Set([12, 64, 120, 188]);
const COLK = { msg: new THREE.Color("#9aa6c4"), call: new THREE.Color("#e9ecf3"), file: new THREE.Color("#f2d27a") };
const BLUEC = new THREE.Color("#6f93ff");
const SZ = { msg: .07, call: .11, file: .11 };
const SHELLC = V(0, 1.12, SAM.z);
const PD = (() => { const r = rng(11), a = [];
  for (let i = 0; i < N; i++) {
    const frac = i / (N - 1), kind = FILES.has(i) ? "file" : CALLS.has(i) ? "call" : "msg";
    const ang = frac * Math.PI * 6 + r() * .25, rad = .8 + r() * .35;
    const helix = V(Math.sin(ang) * rad, .5 + frac * 1.9 + (r() - .5) * .08, SAM.z + Math.cos(ang) * rad * .85);
    const flo = V(helix.x * 1.5 + (r() - .5) * .6, .025, SAM.z + (helix.z - SAM.z) * 1.5 + (r() - .5) * .6 + .4);
    const y = 1 - 2 * (i + .5) / N, rr = Math.sqrt(1 - y * y), th = i * 2.39996;
    const shell = V(Math.cos(th) * rr * .62, y * .74, Math.sin(th) * rr * .62);
    a.push({ frac, kind, helix, flo, shell, keep: KEEP.indexOf(i), d: r() });
  }
  return a; })();
const dust = makePoints(N);
PD.forEach((d, i) => { dust.P.set([d.helix.x, d.helix.y, d.helix.z], i * 3); const c = COLK[d.kind]; dust.Cc.set([c.r, c.g, c.b], i * 3); dust.Sz[i] = .07; });
const tPos = new Float32Array(N * 3), tCol = new Float32Array(N * 3), tA = new Float32Array(N), tS = new Float32Array(N).fill(.07);
tCol.set(dust.Cc);
function pSet(i, v, c, a, s) { tPos[i * 3] = v.x; tPos[i * 3 + 1] = v.y; tPos[i * 3 + 2] = v.z; tCol[i * 3] = c.r; tCol[i * 3 + 1] = c.g; tCol[i * 3 + 2] = c.b; tA[i] = a; tS[i] = s; }
const _v = V(0, 0, 0), _w = V(0, 0, 0), _u = V(0, 0, 0), _c = new THREE.Color();
const shellW = (i, t, o) => o.copy(PD[i].shell).applyAxisAngle(YAX, t * .12).add(SHELLC);
const keepPos = (k, t, o) => o.set(YOU.x + Math.cos(k * 2.094 + t * .8) * .3, 1.44 + Math.sin(t * 1.3 + k) * .03, YOU.z + Math.sin(k * 2.094 + t * .8) * .3);
function shellAll(t, a) { for (let i = 0; i < N; i++) pSet(i, shellW(i, t, _v), BLUEC, a * (.55 + .45 * PD[i].d), .07); }

/* agenda bullets that fall off the slide */
const PX = 3.2 / 1920;
const AGENDA = ["Problem", "Solution", "Key Features", "Market Opportunity", "Team", "Q&A"];
const PROBLEM = ["Negotiations are stressful", "People forget what was agreed", "Context is scattered across apps", "Pressure tactics still work", "Preparation takes too long"];
const PBUL = PROBLEM.map((s, i) => {
  const tx = canvasTex(1000, 110, (x) => { x.fillStyle = "#fff"; rrect(x, 0, 0, 1000, 110, 6); x.fill(); text(x, "•   " + s, 20, 75, { font: "a", size: 46, color: "#262626" }); });
  const m = item("pb" + i, plane(tx.t, 1000 * PX, 1000, 110, { side: THREE.DoubleSide, fog: false }));
  m.userData.home = V(-1.6 + 630 * PX, 2.5 - (320 + i * 108 - 75 + 55) * PX, SCRZ + .01);
  m.position.copy(m.userData.home);
  return m;
});
const BUL = AGENDA.map((s, i) => {
  const tx = canvasTex(1000, 110, (x) => { x.fillStyle = "#fff"; rrect(x, 0, 0, 1000, 110, 6); x.fill(); text(x, "•   " + s, 20, 75, { font: "a", size: 46, color: "#262626" }); });
  const m = item("b" + i, plane(tx.t, 1000 * PX, 1000, 110, { side: THREE.DoubleSide, fog: false }));
  m.castShadow = true;
  m.userData.home = V(-1.6 + 630 * PX, 2.5 - (320 + i * 108 - 75 + 55) * PX, SCRZ + .01);
  m.position.copy(m.userData.home);
  return m;
});

/* knowledge base: documents, facts, rules */
const DOCS = [["Proposal v3", "Google Drive · PDF"], ["Statement of work v2", "Google Drive · DOCX"], ["Price list", "Uploaded · PDF"]];
DOCS.forEach(([t1, t2], j) => {
  const facts = [[2, 5, 8], [3, 7], [4]][j];
  const tx = canvasTex(600, 780, (x) => {
    x.clearRect(0, 0, 600, 780);
    texCard(x, 600, 780, "#6f93ff", "rgba(8,12,24,.82)");
    // file glyph
    x.strokeStyle = "#9db4ff"; x.lineWidth = 3; x.beginPath(); x.moveTo(46, 52); x.lineTo(78, 52); x.lineTo(94, 68); x.lineTo(94, 108); x.lineTo(46, 108); x.closePath(); x.stroke();
    x.beginPath(); x.moveTo(78, 52); x.lineTo(78, 68); x.lineTo(94, 68); x.stroke();
    text(x, t1, 116, 84, CARD.title({ size: t1.length > 14 ? 36 : 42 }));
    text(x, t2.toUpperCase(), 116, 118, CARD.label("#8fa8ff", { size: 20 }));
    x.fillStyle = "rgba(124,156,255,.35)"; x.fillRect(46, 146, 508, 2);
    for (let k = 0; k < 12; k++) {
      const y = 186 + k * 44, w = k % 4 === 3 ? 260 : 508 - (k * 41) % 120, hot = facts.includes(k);
      x.fillStyle = hot ? "rgba(157,184,255,.95)" : "rgba(124,156,255,.22)"; rrect(x, hot ? 70 : 46, y, hot ? w - 24 : w, hot ? 14 : 10, 5); x.fill();
      if (hot) { x.fillStyle = "#cfdcff"; x.beginPath(); x.arc(52, y + 7, 6, 0, 7); x.fill(); }
    }
    text(x, facts.length + (facts.length > 1 ? " FACTS FOUND" : " FACT FOUND"), 58, 740, CARD.label("#9db4ff", { size: 20 }));
  });
  const m = item("doc" + j, plane(tx.t, .5, 600, 780, { side: THREE.DoubleSide }), true); m.material.color.setScalar(1.1); m.userData.text = true;
});
const FACTS = [
  ["Phase 1: $18,000, fixed", "Proposal v3 · §4 Payment", 0],
  ["Phase 1 is the core app, no SSO", "Proposal v3 · §2.1 Scope", 0],
  ["Phase 2: $22,000, includes SSO", "Proposal v3 · §3 Price", 0],
  ["Scope changes agreed in writing", "Statement of work v2 · §7", 1],
  ["Sam's team sends brand assets by 20 Nov", "Statement of work v2 · §5.2", 1],
  ["Rush work: plus 30%", "Price list · page 1", 2],
];
// two columns, three rows: the cards are large enough to read from the back of a room
const FACT_K = 1.6, FACTPOS = [V(-.78, 2.42, -.3), V(.78, 2.42, -.3), V(-.78, 2.04, -.3), V(.78, 2.04, -.3), V(-.78, 1.66, -.3), V(.78, 1.66, -.3)];
const DOCPOS = [V(-.9, 2.05, -.3), V(0, 2.1, -.3), V(.9, 2.05, -.3)];
FACTS.forEach(([s, src], i) => {
  const tx = canvasTex(1024, 250, (x) => {
    texCard(x, 1024, 250, "#6f93ff");
    text(x, s, 62, 112, CARD.body({ size: s.length > 34 ? 42 : 46 }));
    text(x, src.toUpperCase(), 62, 186, CARD.label("#8fa8ff", { size: 26 }));
  });
  item("fact" + i, plane(tx.t, .86, 1024, 250), true).userData.text = true;
});
const RULES = ["Walk away below $16,000 for phase 1", "Never accept a scope change in the meeting", "Ask who signs off before talking price"];
const RULE_K = 1.4, RULEPOS = [V(-.95, 1.86, 1.0), V(-.95, 1.52, 1.0), V(-.95, 1.18, 1.0)];
RULES.forEach((s, i) => {
  const tx = canvasTex(1024, 210, (x) => {
    texCard(x, 1024, 210, "#f2d27a", "rgba(20,17,9,.9)");
    text(x, "YOUR RULE · ONLY YOU SEE IT", 62, 72, CARD.label("#f2d27a", { size: 24 }));
    text(x, s, 62, 148, CARD.body({ size: 42, color: "#f8eed2" }));
  });
  item("rule" + i, plane(tx.t, .84, 1024, 210), true).userData.text = true;
});

/* calibration: past conversations and the gauges */
const RINGDIR = [V(1, .3, .6), V(-1, .5, .2), V(.4, 1, -.6), V(-.6, -.2, 1), V(.9, -.3, -.9), V(-.3, .8, .9)].map(v => v.normalize());
RINGDIR.forEach((d, j) => { const m = new THREE.Mesh(new THREE.TorusGeometry(.12, .008, 8, 48), basic(0x8fa8ff, { blending: THREE.AdditiveBlending })); m.material.color.multiplyScalar(1.6); item("ring" + j, m); });
/* the six past conversations as rings of particles: they condense out of the rule cards, then fly into Sam's head */
const RING_N = 150, ringPC = makePoints(RINGDIR.length * RING_N), ringL = new Float32Array(RINGDIR.length * RING_N * 3), ringS = new Float32Array(RINGDIR.length * RING_N * 3), ringO = new Float32Array(RINGDIR.length * RING_N * 3);
item("ringpc", ringPC.pts);
{ const r = rng(23); for (let i = 0; i < RINGDIR.length * RING_N; i++) { const a = (i % RING_N) / RING_N * Math.PI * 2 + r() * .01, rr = .15 + (r() - .5) * .045;
    ringL.set([Math.cos(a) * rr, Math.sin(a) * rr, (r() - .5) * .04], i * 3); ringO.set([(r() - .5) * 1.2, r() * .8, (r() - .5) * 1.2], i * 3);
    ringPC.Sz[i] = .03 + r() * .05; ringPC.Cc.set([.55, .66, 1.15], i * 3); } }
const _rq = new THREE.Quaternion(), _re = new THREE.Euler(), _rc = V(0, 0, 0), _rl = V(0, 0, 0);
function ringsFrom() {   // start points: the rule cards beside you (where the knowledge scene ended), scattered a little
  const r = rng(29); for (let i = 0; i < RINGDIR.length * RING_N; i++) { const c = RULEPOS[i % 3]; ringS.set([c.x + (r() - .5) * .7, c.y + (r() - .5) * .18, c.z + (r() - .5) * .1], i * 3); }
}
ringsFrom();
const G0 = .35, GR = .55, TUB = 128, RAD = 6;
class Circle extends THREE.Curve { getPoint(u, tgt = new THREE.Vector3()) { const a = G0 + u * Math.PI * 2; return tgt.set(Math.cos(a) * GR, 0, Math.sin(a) * GR); } }
const GAUGES = [
  ["OPENING OFFER", "Anchors low", "First offers ~18% under the final deal", .82, 1.64],
  ["NEAR A DEADLINE", "Reopens points", "Reopened scope in 3 of 4 deadlines", .75, 1.4],
  ["MOVED BY", "Written proof", "Gave way both times the agreement was shown", 1, 1.16],
  ["DECIDES", "With sign-off", "Mentions the CFO before every price decision", 1, .92],
];
/* gyroscope rings: thin, tilted, spinning; ticks, a filled arc and a bright head */
const GRING = [[.5, .42, .12], [.58, -.3, .38], [.66, .2, -.42], [.74, -.5, -.18]];
const gFill = GAUGES.map((gd, i) => {
  const [r, tx, tz] = GRING[i];
  /* the gauge as an orbit of particles: the filled arc bright, the rest a faint dotted track, a bright head where the reading stops */
  const mat = new THREE.ShaderMaterial({ uniforms: { uFill: { value: 0 }, uTime: { value: 0 }, uOpacity: { value: 0 }, uR: { value: r }, uPR: { value: 1 } },
    vertexShader: `attribute float aU; attribute vec3 aJ; uniform float uFill; uniform float uTime; uniform float uR; uniform float uPR; varying vec3 vC; varying float vA;
      void main(){
        float a = (aU - .5) * 6.2831853, rr = uR + aJ.x;
        float filled = step(aU, uFill), grad = filled * (.3 + .7 * pow(clamp(aU / max(uFill, .001), 0., 1.), 2.));
        float head = exp(-pow((aU - uFill) * 70., 2.)) * step(.002, uFill);
        vec3 p = vec3(cos(a) * rr, sin(a) * rr, aJ.z) + vec3(aJ.y, aJ.x, aJ.z) * head * 2.5;   // the head is a little cluster
        vec4 mv = modelViewMatrix * vec4(p, 1.);
        float tw = .75 + .25 * sin(uTime * 3. + aU * 211.);
        vA = (.2 + grad * 1.25 + head * 1.8) * tw; vC = mix(vec3(.45, .6, 1.), vec3(.95, .97, 1.), clamp(grad * .6 + head, 0., 1.));
        gl_PointSize = (1.5 + head * 2.6 + grad * .5) * uPR * (2.6 / max(.1, -mv.z)); gl_Position = projectionMatrix * mv; }`,
    fragmentShader: `uniform float uOpacity; varying vec3 vC; varying float vA; void main(){ float d = length(gl_PointCoord - .5); float k = smoothstep(.5, .1, d); if (k < .02) discard; gl_FragColor = vec4(vC * vA * uOpacity * k, vA * uOpacity * k); }`,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
  PMATS.push(mat);
  const RN = 900, rr0 = rng(300 + i), U = new Float32Array(RN), J = new Float32Array(RN * 3);
  for (let k = 0; k < RN; k++) { U[k] = (k + rr0() * .6) / RN; J.set([(rr0() - .5) * .016, (rr0() - .5) * .016, (rr0() - .5) * .012], k * 3); }
  const rg = new THREE.BufferGeometry(); rg.setAttribute("position", new THREE.BufferAttribute(new Float32Array(RN * 3), 3)); rg.setAttribute("aU", new THREE.BufferAttribute(U, 1)); rg.setAttribute("aJ", new THREE.BufferAttribute(J, 3));
  const ring = new THREE.Points(rg, mat); ring.frustumCulled = false;
  const grp = new THREE.Group(); grp.position.set(SAM.x, 1.22, SAM.z); grp.rotation.set(-Math.PI / 2 + tx, 0, tz);
  grp.add(ring); item("gauge" + i, grp);
  return { mat, ring, r };
});
/* anchor scene: a lit price scale, a light-beam marker, a pin where the deal was agreed */
const beamMat = hex => new THREE.ShaderMaterial({ uniforms: { uColor: { value: new THREE.Color(hex) }, uOpacity: { value: 0 }, uTime: { value: 0 } },
  vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.); }`,
  fragmentShader: `uniform vec3 uColor; uniform float uOpacity; uniform float uTime; varying vec2 vUv;
    void main(){ float cx = clamp(1. - abs(vUv.x - .5) * 2., 0., 1.); float core = exp(-pow((vUv.x - .5) * 22., 2.));
      float fall = pow(clamp(1. - vUv.y, 0., 1.), 1.5); float scan = .8 + .2 * sin(vUv.y * 90. - uTime * 5.);
      float a = (cx * cx * cx * .12 + core * 1.1) * fall * scan * uOpacity; gl_FragColor = vec4(uColor * a, a); }`,
  transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide });
const gm = (hex, k, base) => { const m = glow(hex, k); m.transparent = true; m.userData.base = base; return m; };
const ruler = new THREE.Group();
{ const lm = gm(0x6f93ff, 1, .75); ruler.add(new THREE.Mesh(new THREE.BoxGeometry(2.86, .0035, .0035), lm));
  for (let v = 12; v <= 24; v++) { const big = v % 2 === 0, t = new THREE.Mesh(new THREE.BoxGeometry(.0035, big ? .05 : .022, .0035), lm); t.position.set(rx(v), big ? .025 : .011, 0); ruler.add(t); } }
ruler.position.set(0, TOP + .003, .1); item("ruler", ruler);
const marker = new THREE.Group();
{ const beam = new THREE.Mesh(new THREE.PlaneGeometry(.5, .55), beamMat(0x6f93ff)); beam.position.y = .275; marker.userData.beam = beam.material;
  const core = new THREE.Mesh(new THREE.BoxGeometry(.004, .55, .004), gm(0xdfe6ff, 2, 1)); core.position.y = .275;
  const dot = new THREE.Mesh(new THREE.SphereGeometry(.016, 16, 12), gm(0xffffff, 2.4, 1));
  marker.add(beam, core, dot); }
marker.position.set(rx(18), TOP, .1); item("marker", marker);
/* the marker is a pillar of rising sparks with a bright knot at its foot; it shares the beam's colour and clock */
{ const N = 900, r = rng(17), P = new Float32Array(N * 3), A = new Float32Array(N * 2);
  for (let i = 0; i < N; i++) { const base = i < 160, gx = (r() + r() + r() - 1.5) * (base ? .018 : .016), gz = (r() + r() + r() - 1.5) * (base ? .018 : .016);
    P.set([gx, base ? (r() * .02) : 0, gz], i * 3); A.set([r(), base ? -1 : .2 + r() * .5], i * 2); }
  const geo = new THREE.BufferGeometry(); geo.setAttribute("position", new THREE.BufferAttribute(P, 3)); geo.setAttribute("aA", new THREE.BufferAttribute(A, 2));
  const bu = marker.userData.beam.uniforms, mat = new THREE.ShaderMaterial({ uniforms: { uColor: bu.uColor, uTime: bu.uTime, uOpacity: { value: 0 }, uPR: { value: 1 } },
    vertexShader: `attribute vec2 aA; uniform float uTime; uniform float uPR; varying float vA; varying float vH;
      void main(){ vec3 p = position; float h = 0.;
        if (aA.y > 0.) { h = fract(aA.x + uTime * aA.y * .35); p.y = h * .62; p.xz *= 1. + h * 1.5; }   // sparks rising up the pillar
        else { p.xz *= 1. + .3 * sin(uTime * 6. + aA.x * 40.); }
        vH = h; vA = aA.y > 0. ? pow(1. - h, 1.2) * (.75 + .25 * sin(uTime * 9. + aA.x * 90.)) : 1.;
        vec4 mv = modelViewMatrix * vec4(p, 1.); gl_PointSize = (aA.y > 0. ? 3.2 : 4.2) * uPR * (2.6 / max(.1, -mv.z)); gl_Position = projectionMatrix * mv; }`,
    fragmentShader: `uniform vec3 uColor; uniform float uOpacity; varying float vA; varying float vH; void main(){ float d = length(gl_PointCoord - .5); float k = smoothstep(.5, .1, d); if (k < .02) discard;
      vec3 c = mix(vec3(1.), uColor, clamp(vH * 1.6, 0., 1.)) * 1.6; gl_FragColor = vec4(c * vA * k * uOpacity, vA * k * uOpacity); }`,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
  PMATS.push(mat); const pts = new THREE.Points(geo, mat); pts.frustumCulled = false; marker.add(pts);
  marker.children.forEach(ch => { if (ch.isMesh) ch.material.visible = false; });   // the old beam, core and dot stay only as data
}
const pin = new THREE.Group();
{ const pm = gm(0x9ab4ff, 1.2, .8); for (let i = 0; i < 13; i++) { const d = new THREE.Mesh(new THREE.BoxGeometry(.003, .016, .003), pm); d.position.y = .02 + i * .033; pin.add(d); }
  const dm = new THREE.Mesh(new THREE.OctahedronGeometry(.02), pm); dm.position.y = .46; pin.add(dm); }
pin.position.set(rx(18), TOP, .1); item("pin", pin);
const iron = new THREE.MeshStandardMaterial({ color: 0x2a2e37, emissive: 0xff5a4f, emissiveIntensity: .45, roughness: .32, metalness: .9, envMapIntensity: 1.1, transparent: true });
const anchor = new THREE.Group();
{ const ring = new THREE.Mesh(new THREE.TorusGeometry(.06, .016, 16, 48), iron); ring.position.y = .44;
  const shank = new THREE.Mesh(new THREE.CylinderGeometry(.018, .022, .78, 24), iron); shank.position.y = .05;
  const stock = new THREE.Mesh(new THREE.CylinderGeometry(.016, .016, .36, 16), iron); stock.rotation.z = Math.PI / 2; stock.position.y = .3;
  const crown = new THREE.Mesh(new THREE.TorusGeometry(.27, .022, 16, 64, Math.PI * .8), iron); crown.rotation.z = Math.PI * 1.1;
  const f1 = new THREE.Mesh(new THREE.ConeGeometry(.05, .13, 16), iron), f2 = f1.clone();
  const ca = Math.PI * 1.1, cb = Math.PI * 1.9;
  f1.position.set(Math.cos(ca) * .27, Math.sin(ca) * .27 + .04, 0); f1.rotation.z = .5;
  f2.position.set(Math.cos(cb) * .27, Math.sin(cb) * .27 + .04, 0); f2.rotation.z = -.5;
  anchor.add(ring, shank, stock, crown, f1, f2); anchor.traverse(o => { o.castShadow = true; }); anchor.scale.setScalar(.75); }
item("anchor", anchor);
const LINKS = 52;
const chainPC = makePoints(LINKS); chainPC.pts.material.userData.base = 1; item("chain", chainPC.pts);
for (let i = 0; i < LINKS; i++) { chainPC.Cc.set([1, .38, .32], i * 3); chainPC.Sz[i] = i % 3 === 0 ? .06 : .035; chainPC.Al[i] = i % 3 === 0 ? 1 : .7; }
const linkP = Array.from({ length: LINKS }, () => V(0, 0, 0)), linkV = Array.from({ length: LINKS }, () => V(0, 0, 0)), _cA = V(0, 0, 0);
function chainOut() { for (let i = 0; i < LINKS; i++) chainPC.P.set([linkP[i].x, linkP[i].y, linkP[i].z], i * 3); chainPC.dirty(); }
function layChain(A, B, t = 0) {
  _cA.set((A.x + B.x) / 2, Math.min(A.y, B.y) - .12, (A.z + B.z) / 2);
  for (let i = 0; i < LINKS; i++) { const u = i / (LINKS - 1), k = 1 - u, w = Math.sin(u * Math.PI) * .006 * Math.sin(t * 6 + u * 20);
    linkP[i].set(k * k * A.x + 2 * k * u * _cA.x + u * u * B.x, k * k * A.y + 2 * k * u * _cA.y + u * u * B.y + w, k * k * A.z + 2 * k * u * _cA.z + u * u * B.z); }
  chainOut();
}
function breakChain() { const mid = LINKS / 2; for (let i = 0; i < LINKS; i++) { const side = i < mid ? -1 : 1; linkV[i].set(side * (.3 + Math.random() * .6), .2 + Math.random() * .5, (Math.random() - .5) * .6); } }
function stepChain(dt) { for (let i = 0; i < LINKS; i++) { const v = linkV[i]; v.y -= 1.2 * dt; v.multiplyScalar(1 - 1.6 * dt); linkP[i].addScaledVector(v, dt); } chainOut(); }

/* sources around Sam */
const SOURCES = ["Telegram", "Google Calendar", "Google Drive", "GBrain", "Even G2 meeting notes"];
const SAMC = V(0, 1.1, SAM.z);
const NODEPOS = SOURCES.map((s, k) => { const a = (-90 + k * 72 + 36) * Math.PI / 180; return V(Math.cos(a) * 1.75, .95, SAM.z + Math.sin(a) * 1.75); });
SOURCES.forEach((s, k) => {
  const n = new THREE.Group(), core = new THREE.Mesh(new THREE.SphereGeometry(.028, 24, 16), basic(0xdfe6ff)); core.material.color.multiplyScalar(1.3);
  const ring = new THREE.Mesh(new THREE.RingGeometry(.07, .076, 64), basic(0x8fa8ff, { side: THREE.DoubleSide })); ring.rotation.x = -Math.PI / 2; ring.material.userData.base = .8;
  n.add(core, ring); n.position.copy(NODEPOS[k]); n.userData.core = core; item("node" + k, n);
  const lg = new THREE.BufferGeometry().setFromPoints([NODEPOS[k], NODEPOS[k]]);
  const l = new THREE.Line(lg, new THREE.LineBasicMaterial({ color: 0x6f93ff, transparent: true })); l.frustumCulled = false; item("thread" + k, l);
  const pu = new THREE.Mesh(new THREE.SphereGeometry(.025, 12, 8), basic(0xbfd0ff, { blending: THREE.AdditiveBlending })); pu.material.color.multiplyScalar(2); item("pulse" + k, pu);
});
let crackAt = -9;
/* the threads from each source to Sam are streams of particles flowing along an arc */
const STREAM_K = 460, stream = makePoints(SOURCES.length * STREAM_K), streamU = new Float32Array(SOURCES.length * STREAM_K), streamJ = new Float32Array(SOURCES.length * STREAM_K * 2);
item("streams", stream.pts);
{ const r = rng(77); for (let i = 0; i < streamU.length; i++) { streamU[i] = r(); streamJ[i * 2] = (r() - .5) * .05; streamJ[i * 2 + 1] = (r() - .5) * .05; stream.Sz[i] = .045 + r() * .045; } }
const STREAMB = new THREE.Color(0x7f9dff), STREAMR = new THREE.Color(0xff5a4f), _sA = V(0, 0, 0), _sM = V(0, 0, 0);
/* the streams don't pour into Sam: each one glides onto a sphere around him along a tangent, fans out a little as it lands,
   and its particles flow on round the sphere on great circles. One continuous path per particle at one constant speed,
   so nothing jumps: while a stream grows, its front simply advances along that same path. */
const S_R = .78, S_SPEED = .5, S_THETA = Math.PI * 1.7, S_C = V(0, 0, 0), _sE = V(0, 0, 0), _sN = V(0, 0, 0), _sT = V(0, 0, 0), _sP1 = V(0, 0, 0), _sP2 = V(0, 0, 0);
const S_LAND = SOURCES.map(() => null), STREAM_FAN = new Float32Array(SOURCES.length * STREAM_K), STREAM_TILT = SOURCES.map((s, k) => [.55, -.35, .2, -.6, .4][k % 5]);
{ const r = rng(91); for (let i = 0; i < STREAM_FAN.length; i++) STREAM_FAN[i] = (r() - .5) * 1.5; }
function bez3To(out, a, b, c, d, u) { const w = 1 - u; return out.set(
  w * w * w * a.x + 3 * w * w * u * b.x + 3 * w * u * u * c.x + u * u * u * d.x,
  w * w * w * a.y + 3 * w * w * u * b.y + 3 * w * u * u * c.y + u * u * u * d.y,
  w * w * w * a.z + 3 * w * w * u * b.z + 3 * w * u * u * c.z + u * u * u * d.z); }
const S_TAIL = 2.6;   // m/s: how fast a stream's tail runs out once its source stops
let S_GEO = null;   // per source: landing point, normal, curve controls, path lengths; per particle: its tangent on the sphere
function streamGeo() {
  S_C.copy(SAMC); S_C.y += .12;
  const src = SOURCES.map((s0, k) => {
    const N = V(0, 0, 0).subVectors(NODEPOS[k], S_C).normalize(), E = N.clone().multiplyScalar(S_R).add(S_C);
    const side = V(0, 0, 0).crossVectors(N, YAX).normalize(), up = V(0, 0, 0).crossVectors(side, N).normalize(), tl = STREAM_TILT[k];
    const tan0 = side.clone().multiplyScalar(Math.cos(tl)).addScaledVector(up, Math.sin(tl));
    const P1 = V(0, 0, 0).lerpVectors(NODEPOS[k], E, .35); P1.y += .28;
    const Lt = NODEPOS[k].distanceTo(E) * 1.15;
    return { N, E, tan0, P1, Lt, total: Lt + S_THETA * S_R };
  });
  const T = new Float32Array(SOURCES.length * STREAM_K * 3), P2 = new Float32Array(SOURCES.length * STREAM_K * 3);
  SOURCES.forEach((s0, k) => { const g0 = src[k]; for (let j = 0; j < STREAM_K; j++) { const i = k * STREAM_K + j, tn = g0.tan0.clone().applyAxisAngle(g0.N, STREAM_FAN[i] * .5);
    T.set([tn.x, tn.y, tn.z], i * 3); const c2 = g0.E.clone().addScaledVector(tn, -.55 * S_R).addScaledVector(g0.N, .12); P2.set([c2.x, c2.y, c2.z], i * 3); } });
  return { src, T, P2 };
}
function driveStreams(grow, t, redK, drainT = -1) {   // grow[k] 0..1: how far stream k has advanced along its whole path (thread, then sphere)
  if (!S_GEO) S_GEO = streamGeo();
  const { src, T, P2 } = S_GEO, P = stream.P, Cc = stream.Cc, Al = stream.Al;
  for (let k = 0; k < SOURCES.length; k++) {
    const g0 = src[k], n0 = NODEPOS[k], N = g0.N, E = g0.E, P1 = g0.P1, Lt = g0.Lt, total = g0.total;
    // the thread reaches the sphere as the stream grows; from then on its front wraps round the sphere at about a metre a second
    if (grow[k] < .01) S_LAND[k] = null; else if (grow[k] > .995 && S_LAND[k] == null) S_LAND[k] = t;
    const head = grow[k] * Lt + (S_LAND[k] == null ? 0 : (t - S_LAND[k]) * 1.05), full = head >= total;
    _c.copy(STREAMB).lerp(STREAMR, k === 0 ? redK : 0); const cr = _c.r, cg = _c.g, cb = _c.b, boost = 1 + (k === 0 ? redK : 0);
    for (let j = 0; j < STREAM_K; j++) {
      const i = k * STREAM_K + j, i3 = i * 3, tx = T[i3], ty = T[i3 + 1], tz = T[i3 + 2];
      const d = (streamU[i] * total + t * S_SPEED) % total;
      let x, y, z, al;
      if (d < Lt) {   // the thread: a cubic arc that arrives along the tangent, so the landing is a curve, not a corner
        const u = d / Lt, w = 1 - u, a0 = w * w * w, a1 = 3 * w * w * u, a2 = 3 * w * u * u, a3 = u * u * u;
        x = a0 * n0.x + a1 * P1.x + a2 * P2[i3] + a3 * E.x; y = a0 * n0.y + a1 * P1.y + a2 * P2[i3 + 1] + a3 * E.y; z = a0 * n0.z + a1 * P1.z + a2 * P2[i3 + 2] + a3 * E.z;
        al = Math.min(1, u * 8);
      } else {   // the sphere: a great circle from the landing point along this particle's tangent
        const th = (d - Lt) / S_R, cth = Math.cos(th) * S_R, sth = Math.sin(th) * S_R;
        x = S_C.x + N.x * cth + tx * sth; y = S_C.y + N.y * cth + ty * sth; z = S_C.z + N.z * cth + tz * sth;
        al = Math.min(1, (S_THETA - th) / (S_THETA * .18));   // fades out softly before the end of its lap
      }
      if (!full) al *= clamp((head - d) / .35);   // the growing front: soft, and nothing behind it moves
      if (drainT >= 0) al *= clamp((d - drainT * S_TAIL) / .35);   // the source has stopped: the tail runs along the path and round the sphere
      const wob = Math.sin(t * 2.3 + i) * .5 + .5, jx = streamJ[i * 2] * .5, jy = streamJ[i * 2 + 1] * .5;
      P[i3] = x + jx * wob; P[i3 + 1] = y + jy * wob; P[i3 + 2] = z + jx * (1 - wob);
      Cc[i3] = cr; Cc[i3 + 1] = cg; Cc[i3 + 2] = cb;
      Al[i] = grow[k] > 0 ? Math.max(0, al) * (.7 + .3 * Math.sin(t * 4 + i)) * boost : 0;
    }
  }
  stream.dirty();
}

/* Friday: the timer and its ghosts */
const timerC = canvasTex(1200, 340, () => {});
const timer = item("timer", plane(timerC.t, 1.5, 1200, 340)); timer.userData.text = true;
timer.material.color.setScalar(1.8); timer.position.set(0, 1.97, -.7); timer.rotation.y = .5;
/* the countdown as particles: each new second the points flow into the new digits; a glitch now and then */
const TIMER_N = 9000, timerPC = (() => {
  const geo = new THREE.BufferGeometry(), P = new Float32Array(TIMER_N * 3), C3 = new Float32Array(TIMER_N * 3), R = new Float32Array(TIMER_N), r = rng(71);
  for (let i = 0; i < TIMER_N; i++) { P.set([(r() - .5) * 1.4, (r() - .5) * .3, (r() - .5) * .2], i * 3); R[i] = r(); }
  geo.setAttribute("position", new THREE.BufferAttribute(P, 3)); geo.setAttribute("color", new THREE.BufferAttribute(C3, 3)); geo.setAttribute("aR", new THREE.BufferAttribute(R, 1));
  const mat = new THREE.ShaderMaterial({ uniforms: { uOpacity: { value: 0 }, uPR: { value: 1 }, uTime: { value: 0 } },
    vertexShader: `attribute float aR; uniform float uPR; uniform float uTime; varying vec3 vC; varying float vA;
      void main(){ vec4 mv = modelViewMatrix * vec4(position, 1.); vC = color; vA = .7 + .3 * sin(uTime * 7. + aR * 60.); gl_PointSize = (2.6 + aR * 1.6) * uPR * (2.6 / max(.1, -mv.z)); gl_Position = projectionMatrix * mv; }`,
    fragmentShader: `uniform float uOpacity; varying vec3 vC; varying float vA; void main(){ float d = length(gl_PointCoord - .5); float k = smoothstep(.5, .1, d); if (k < .02) discard; gl_FragColor = vec4(vC * vA * k * uOpacity, vA * k * uOpacity); }`,
    vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
  PMATS.push(mat); const pts = new THREE.Points(geo, mat); pts.frustumCulled = false; timer.add(pts);
  pts.userData.T = new Float32Array(TIMER_N * 3); pts.userData.str = ""; return pts;
})();
const timerCan = document.createElement("canvas"); timerCan.width = 1200; timerCan.height = 340;
/* each of the 8 character slots ("47:54:42") owns its own particles, so only a digit that changes moves;
   a slot that changes faster than the eye can follow (the racing seconds) switches instantly instead of flying */
const TIMER_SLOTS = 8, TIMER_PER = Math.floor(TIMER_N / TIMER_SLOTS), timerGlyphs = new Map();
const timerSlot = Array.from({ length: TIMER_SLOTS }, () => ({ ch: "", at: -9, prev: -9, dens: 1 }));
function timerGlyph(ch) {   // sample points of one character, in canvas pixels relative to its cell
  if (timerGlyphs.has(ch)) return timerGlyphs.get(ch);
  const x = timerCan.getContext("2d", { willReadFrequently: true }); x.font = font("m", 600, 200); const cw = x.measureText("0").width;
  x.clearRect(0, 0, 1200, 340); x.fillStyle = "#fff"; x.textAlign = "left"; x.fillText(ch, 0, 220);
  const img = x.getImageData(0, 0, Math.ceil(cw), 250).data, w = Math.ceil(cw), pts = [];
  for (let xx = 0; xx < w; xx += 2) for (let yy = 30; yy < 250; yy += 2) if (img[(yy * w + xx) * 4 + 3] > 120) pts.push([xx, yy]);
  const g = { cw, pts: pts.length ? pts : [[cw / 2, 140]] }; timerGlyphs.set(ch, g); return g;
}
function timerTarget(str) {
  if (timerPC.userData.str === str) return; timerPC.userData.str = str;
  const T = timerPC.userData.T, cw = timerGlyph("0").cw, x0 = 600 - cw * TIMER_SLOTS / 2, tt = now();
  for (let s = 0; s < TIMER_SLOTS; s++) {
    const ch = str[s] || " ", sl = timerSlot[s]; if (sl.ch === ch) continue;
    sl.prev = sl.at; sl.at = tt; sl.ch = ch;
    const gp = timerGlyph(ch).pts, n = gp.length; sl.dens = Math.min(1, n / 1400);   // small glyphs (the colons) get dimmer points, not a blown-out blob
    for (let k = 0; k < TIMER_PER; k++) { const i = s * TIMER_PER + k, q = gp[Math.floor(k / TIMER_PER * n)];
      T[i * 3] = ((x0 + s * cw + q[0]) / 1200 - .5) * 1.5; T[i * 3 + 1] = (.5 - q[1] / 340) * (1.5 * 340 / 1200); T[i * 3 + 2] = .004; }
  }
}
function driveTimer(dt, frozen, tt) {
  const P = timerPC.geometry.attributes.position.array, C3 = timerPC.geometry.attributes.color.array, T = timerPC.userData.T, kSlow = 1 - Math.exp(-dt * (frozen ? 4 : 12));
  const gl = !frozen && (tt % 2.3) < .09, band = (Math.floor(tt * 7) % 5) * .05 - .1;   // a brief glitch: one band of the digits slips sideways
  for (let s = 0; s < TIMER_SLOTS; s++) {
    const sl = timerSlot[s], racing = sl.at - sl.prev < .35, k = racing ? 1 : kSlow;   // racing digits snap, slow ones flow
    for (let j = 0; j < TIMER_PER; j++) { const i = s * TIMER_PER + j, i3 = i * 3; let tx = T[i3]; if (gl && Math.abs(T[i3 + 1] - band) < .03) tx += .05;
      P[i3] += (tx - P[i3]) * k; P[i3 + 1] += (T[i3 + 1] - P[i3 + 1]) * k; P[i3 + 2] += (T[i3 + 2] - P[i3 + 2]) * k;
      const d = sl.dens; if (frozen) { C3[i3] = .55 * d; C3[i3 + 1] = .6 * d; C3[i3 + 2] = .78 * d; } else { C3[i3] = 2.1 * d; C3[i3 + 1] = .5 * d; C3[i3 + 2] = .42 * d; } }
  }
  for (let i = TIMER_SLOTS * TIMER_PER; i < TIMER_N; i++) C3.fill(0, i * 3, i * 3 + 3);   // the few spare points stay dark
  timerPC.geometry.attributes.position.needsUpdate = true; timerPC.geometry.attributes.color.needsUpdate = true; timerPC.material.uniforms.uTime.value = tt;
}
const GHOSTS = [["TELEGRAM · 14 OCT", "We can only hold this price until Friday."], ["EVEN G2 CALL NOTES · 2 NOV", "Friday is really the last day for this rate."], ["TELEGRAM · 19 NOV", "Need your answer by Friday or the price goes up."]];
const GHOSTPOS = GHOSTS.map((gh, k) => V(.55 - k * .3, 2.25 - k * .45, -2.3 - k * 1.2));
GHOSTS.forEach(([src, s], k) => {
  const tx = canvasTex(1200, 380, (x) => {
    texCard(x, 1200, 380, "#ff6a5f", "rgba(20,10,13,.9)");
    text(x, src, 66, 84, CARD.label("#ff8a80", { size: 28 }));
    para(x, "“" + s + "”", 66, 170, 1080, CARD.body({ size: 50, color: "#f3e3e1", lh: 66 }));
    text(x, "UNTIL FRIDAY 18:00", 66, 336, CARD.label("#b89a9a", { size: 24 }));
  });
  const m = item("ghost" + k, plane(tx.t, 1.5, 1200, 380)); m.position.copy(GHOSTPOS[k]); m.rotation.y = .32; m.scale.setScalar(1.35); m.userData.text = true;
});

/* the deal, sent: your signature is on it, Sam's is not yet */
const contractC = canvasTex(1000, 640, (x) => {
  x.clearRect(0, 0, 1000, 640);
  texCard(x, 1000, 640, "#6f93ff", "rgba(8,12,24,.86)");
  text(x, "AGREEMENT · 27 NOV · 14:38", 62, 86, CARD.label("#8fa8ff", { size: 24 }));
  text(x, "● SENT · AWAITING SAM", 944, 86, CARD.label("#f2c46b", { size: 22, align: "right" }));
  x.fillStyle = "rgba(124,156,255,.3)"; x.fillRect(56, 120, 888, 2);
  text(x, "PHASE 1 · CORE APP", 62, 190, CARD.label("#8fa8ff", { size: 22 }));
  text(x, "$18,000 fixed", 62, 256, CARD.title({ size: 58 }));
  text(x, "PHASE 2 · SSO", 540, 190, CARD.label("#8fa8ff", { size: 22 }));
  text(x, "$22,000", 540, 256, CARD.title({ size: 58 }));
  for (const [x0, who] of [[62, "SAM LEE"], [540, "YOU"]]) {
    if (who === "YOU") { x.strokeStyle = "rgba(223,230,255,.85)"; x.lineWidth = 3; x.lineCap = "round"; x.beginPath();
      for (let i = 0; i <= 40; i++) { const u = i / 40, xx = x0 + 20 + u * 300, yy = 470 - Math.sin(u * 9 + x0) * 18 * (1 - u * .6) - u * 10; i ? x.lineTo(xx, yy) : x.moveTo(xx, yy); } x.stroke(); }
    else text(x, "awaiting signature", x0 + 4, 486, CARD.note({ size: 26, color: "#8a93a8" }));
    x.fillStyle = "rgba(124,156,255,.5)"; x.fillRect(x0, 510, 400, 2);
    text(x, who, x0, 556, CARD.label("#8fa8ff", { size: 22 }));
  }
});
const contract = item("contract", plane(contractC.t, .95, 1000, 640, { side: THREE.DoubleSide })); contract.material.color.setScalar(1.15);
/* the card also exists as particles, sampled from its own pixels: they assemble while it falls, the crisp card fades in on landing */
const CARD_N = 9000; let cardPC = null;
function makeCardPC() {   // sampled on first use, so the card's fonts have loaded
  const x = contractC.x, img = x.getImageData(0, 0, 1000, 640).data, cand = [];
  for (let yy = 0; yy < 640; yy += 2) for (let xx = 0; xx < 1000; xx += 2) { const o = (yy * 1000 + xx) * 4, a = img[o + 3] / 255, l = (img[o] + img[o + 1] + img[o + 2]) / 765; if (a > .2) cand.push(xx, yy, img[o] / 255, img[o + 1] / 255, img[o + 2] / 255, a * (.25 + l * 1.5)); }
  const r = rng(61), P = new Float32Array(CARD_N * 3), O = new Float32Array(CARD_N * 3), Cc = new Float32Array(CARD_N * 3), D = new Float32Array(CARD_N), Wt = new Float32Array(CARD_N), Hh = .95 * 640 / 1000;
  for (let i = 0; i < CARD_N; i++) {
    let k; for (let tries = 0; tries < 6; tries++) { k = Math.floor(r() * cand.length / 6) * 6; if (r() < cand[k + 5]) break; }   // brighter pixels win more points
    P.set([(cand[k] / 1000 - .5) * .95, (.5 - cand[k + 1] / 640) * Hh, (r() - .5) * .004], i * 3);
    Cc.set([cand[k + 2] * 1.2 + .1, cand[k + 3] * 1.2 + .12, cand[k + 4] * 1.2 + .2], i * 3);
    O.set([(r() - .5) * 1.6, (r() - .5) * 1.2, (r() - .2) * 1.4], i * 3); D[i] = r(); Wt[i] = .7 + r() * .6;
  }
  const geo = new THREE.BufferGeometry(); geo.setAttribute("position", new THREE.BufferAttribute(P, 3)); geo.setAttribute("aOff", new THREE.BufferAttribute(O, 3));
  geo.setAttribute("color", new THREE.BufferAttribute(Cc, 3)); geo.setAttribute("aD", new THREE.BufferAttribute(D, 1)); geo.setAttribute("aW", new THREE.BufferAttribute(Wt, 1));
  const mat = new THREE.ShaderMaterial({ uniforms: { uK: { value: 0 }, uOpacity: { value: 0 }, uPR: { value: 1 }, uTime: { value: 0 } },
    vertexShader: `attribute vec3 aOff; attribute float aD; attribute float aW; uniform float uK; uniform float uPR; uniform float uTime; varying vec3 vC; varying float vA;
      void main(){ float k = clamp((uK - aD * .45) / .55, 0., 1.); k = k * k * (3. - 2. * k);
        vec3 p = position + aOff * (1. - k) + vec3(sin(uTime * 2. + aD * 40.), cos(uTime * 1.7 + aD * 30.), 0.) * .004 * k;
        vec4 mv = modelViewMatrix * vec4(p, 1.); gl_PointSize = aW * 2.2 * uPR * (2.6 / max(.1, -mv.z)); gl_Position = projectionMatrix * mv;
        vC = color; vA = mix(.25, 1., k); }`,
    fragmentShader: `uniform float uOpacity; varying vec3 vC; varying float vA; void main(){ float d = length(gl_PointCoord - .5); float a = smoothstep(.5, .1, d); if (a < .02) discard; gl_FragColor = vec4(vC * 1.3, a * vA * uOpacity); }`,
    vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending });
  mat.userData.base = 1; PMATS.push(mat);
  const pts = new THREE.Points(geo, mat); pts.frustumCulled = false; contract.add(pts); return pts;
}
/* a shock wave made of particles: three rings of sparks running out across the floor */
const PSHOCK_N = 900, pshock = makePoints(PSHOCK_N), pshockA = new Float32Array(PSHOCK_N), pshockJ = new Float32Array(PSHOCK_N);
item("pshock", pshock.pts); pshock.pts.material.userData.base = 1;
{ const r = rng(83); for (let i = 0; i < PSHOCK_N; i++) { pshockA[i] = r() * Math.PI * 2; pshockJ[i] = (r() - .5); pshock.Sz[i] = .02 + r() * .035; } }
let pshockAt = -9; const pshockC = new THREE.Color(0x8fa8ff), PSHOCK_O = V(0, TOP + .004, 0);
function drivePShock(tt, size) {   // returns how alive the wave still is (0..1)
  const q = (tt - pshockAt) / 1.8; if (q < 0 || q > 1) return 0;
  for (let i = 0; i < PSHOCK_N; i++) { const ring = i % 3, sp = [1, .72, .48][ring], rr = out(q) * size * sp * (1 + pshockJ[i] * .04), a = pshockA[i] + pshockJ[i] * .02;
    pshock.P.set([PSHOCK_O.x + Math.cos(a) * rr, PSHOCK_O.y + Math.abs(pshockJ[i]) * .01 * (1 - q), PSHOCK_O.z + Math.sin(a) * rr], i * 3);
    pshock.Cc.set([pshockC.r, pshockC.g, pshockC.b], i * 3); pshock.Al[i] = Math.pow(1 - q, 1.6) * [1, .55, .35][ring] * (.6 + .4 * Math.sin(tt * 9 + i)); }
  pshock.dirty(); return 1 - q;
}


/* Even G2, hero model: rounded rims, glass lenses, a live HUD in the right lens */
function rrCurve(w, h, r) { const pts = []; for (const [cx, cy, a0] of [[w / 2 - r, h / 2 - r, 0], [-(w / 2 - r), h / 2 - r, Math.PI / 2], [-(w / 2 - r), -(h / 2 - r), Math.PI], [w / 2 - r, -(h / 2 - r), Math.PI * 1.5]])
  for (let i = 0; i <= 8; i++) { const a = a0 + i / 8 * Math.PI / 2; pts.push(V(cx + Math.cos(a) * r, cy + Math.sin(a) * r, 0)); } return new THREE.CatmullRomCurve3(pts, true); }
const hudC = canvasTex(512, 320, (x) => {
  x.clearRect(0, 0, 512, 320);
  const L = (t1, y, sz, w, a) => text(x, t1, 26, y, { font: "m", weight: w, size: sz, color: "#5cf08a", alpha: a, glow: "rgba(92,240,138,.8)", blur: 10 });
  L("AGREED", 70, 34, 500, .7); L("$18,000 fixed", 140, 50, 600, 1); L("Proposal v3 · §4", 200, 32, 500, .7); L("Sam opens ~18% low", 260, 32, 500, .7);
});
const hero = new THREE.Group();
{ const fm = std(0x15171c, { metalness: .75, roughness: .26, envMapIntensity: 1.3 }), W2 = .052, H2 = .038;
  const lensG = (() => { const sh = new THREE.Shape(), w = W2 - .004, h = H2 - .004, r = .012; sh.moveTo(-w / 2 + r, -h / 2); sh.lineTo(w / 2 - r, -h / 2); sh.quadraticCurveTo(w / 2, -h / 2, w / 2, -h / 2 + r);
    sh.lineTo(w / 2, h / 2 - r); sh.quadraticCurveTo(w / 2, h / 2, w / 2 - r, h / 2); sh.lineTo(-w / 2 + r, h / 2); sh.quadraticCurveTo(-w / 2, h / 2, -w / 2, h / 2 - r); sh.lineTo(-w / 2, -h / 2 + r); sh.quadraticCurveTo(-w / 2, -h / 2, -w / 2 + r, -h / 2); return new THREE.ShapeGeometry(sh, 12); })();
  const lensM = new THREE.MeshPhysicalMaterial({ color: 0xdff7e8, transmission: 1, roughness: .04, thickness: .004, ior: 1.5, envMapIntensity: 1.5, transparent: true, side: THREE.DoubleSide }); GLASS.push(lensM);
  for (const sd of [-1, 1]) {
    const rim = new THREE.Mesh(new THREE.TubeGeometry(rrCurve(W2, H2, .015), 120, .0032, 12, true), fm); rim.position.x = sd * .058;
    const ln = new THREE.Mesh(lensG, lensM); ln.position.set(sd * .058, 0, 0);
    const temple = new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3([V(sd * .084, .008, 0), V(sd * .088, .008, .05), V(sd * .088, .006, .12), V(sd * .083, -.016, .155)]), 64, .0028, 10), fm);
    const hingeB = new THREE.Mesh(new RoundedBoxGeometry(.008, .01, .014, 2, .002), fm); hingeB.position.set(sd * .084, .008, .004);
    hero.add(rim, ln, temple, hingeB);
  }
  const bridge = new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3([V(-.032, .01, 0), V(0, .017, -.002), V(.032, .01, 0)]), 32, .0028, 10), fm); hero.add(bridge);
  const hud = new THREE.Mesh(new THREE.PlaneGeometry(.044, .0275), new THREE.MeshBasicMaterial({ map: hudC.t, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide }));
  hud.position.set(-.058, 0, -.001); hud.rotation.y = Math.PI; hud.material.color.setScalar(2.2); hud.material.userData.base = 1; hero.add(hud); hero.userData.hud = hud.material;
  shadowAll(hero); }
item("hero", hero);
const HEROPOS = V(0, 1.5, 0), G2START = V(0, HEAD + .025, YOU.z - .185);
const ORB = ["Telegram", "Google Calendar", "Google Drive", "GBrain", "Even G2"];
ORB.forEach((o, k) => { const m = new THREE.Mesh(new THREE.SphereGeometry(.016, 24, 16), basic(0xcfdaff)); m.material.color.multiplyScalar(1.2); item("orb" + k, m); });


/* ---------- the world is made of points: every lit surface is resampled into a cloud ---------- */
const PC_VS = `attribute vec3 aN; attribute vec3 aStart; attribute float aDelay; attribute float aR;
  uniform float uBuild; uniform float uThin; uniform float uTime; uniform float uPR; uniform float uLight; uniform float uRed; uniform float uOpacity; uniform vec3 uLamp; uniform vec3 uMoon; uniform float uCalm; uniform float uAgit;
  varying vec3 vC; varying float vA;
  void main(){
    float k = clamp((uBuild - aDelay * .5) * 2., 0., 1.); k = k * k * (3. - 2. * k);
    vec3 drift = vec3(sin(uTime * .23 + aR * 40.) * .3, sin(uTime * .31 + aR * 23.) * .18, cos(uTime * .19 + aR * 31.) * .3) * (1. + uAgit * 2.5)
      + uAgit * .12 * vec3(sin(uTime * 3.1 + aR * 90.), cos(uTime * 2.7 + aR * 70.), sin(uTime * 2.3 + aR * 50.));
    vec3 p = mix(aStart + drift, position, k);
    float fly = k * (1. - k) * 4.;
    p += fly * .22 * vec3(sin(uTime * 1.7 + aR * 31.), cos(uTime * 1.3 + aR * 17.), sin(uTime * 1.1 + aR * 11.));
    vec4 wp = modelMatrix * vec4(p, 1.); vec4 mv = viewMatrix * wp;
    vec3 n = normalize(mat3(modelMatrix) * aN);
    vec3 L = uLamp - wp.xyz; float dl = max(length(L), .001); float lam = max(dot(n, L / dl), 0.) * 1.9 / (1. + dl * dl * .3);
    float moon = max(dot(n, normalize(uMoon - wp.xyz)), 0.) * .22;
    vec3 V = normalize(cameraPosition - wp.xyz); float rim = pow(clamp(1. - abs(dot(n, V)), 0., 1.), 3.) * .3;
    float b = .15 + (lam + moon) * uLight + rim;
    vec3 cloudC = mix(vec3(.42, .55, .95), vec3(.33, .95, .8), uCalm) * (1. + uCalm * .8) * (.15 + .5 * aR * aR) * (.7 + .3 * sin(uTime * 2. + aR * 50.));
    float near = smoothstep(.8, 3.2, -mv.z), keep = step(.6 + uThin * .28, fract(aR * 13.7));   // uThin: fewer, fainter specks behind text cards
    cloudC *= .55 * near * (1. - uThin * .45);
    vC = mix(cloudC, color * b * (.85 + .3 * aR) + vec3(1., .3, .25) * uRed * lam * .35, k) + vec3(.45, .6, 1.) * fly * .9;
    vA = uOpacity;
    gl_PointSize = max(1., (1.3 + aR * 1.3) * mix(.75, 1., k) * uPR * (2.6 / max(.1, -mv.z)));
    gl_Position = projectionMatrix * mv;
    if (mix(keep, 1., k) < .5) gl_Position = vec4(0., 0., 2., 1.);   // thinned out while scattered
  }`;
const PC_FS = `varying vec3 vC; varying float vA; void main(){ vec2 q = gl_PointCoord - .5; if (dot(q, q) > .25) discard; gl_FragColor = vec4(vC, vA); }`;
const PCMATS = [];
function pcMaterial(fade = false) {
  const m = new THREE.ShaderMaterial({ uniforms: { uThin: CLOUD_THIN, uCalm: { value: 0 }, uAgit: { value: 0 }, uBuild: { value: 1 }, uTime: { value: 0 }, uPR: { value: 1 }, uLight: { value: 1 }, uRed: { value: 0 }, uOpacity: { value: 1 }, uLamp: { value: V(0, 2.62, .1) }, uMoon: { value: V(-8, 3, -1) } },
    vertexShader: PC_VS, fragmentShader: PC_FS, vertexColors: true, transparent: fade, depthWrite: true });
  PMATS.push(m); PCMATS.push(m); return m;
}
const q_pa = V(0, 0, 0), q_pb = V(0, 0, 0), q_pc = V(0, 0, 0), q_sp = V(0, 0, 0), q_sn = V(0, 0, 0), q_m2 = new THREE.Matrix4();
const liftColor = c => { const h = {}; c.getHSL(h); return new THREE.Color().setHSL(h.h, h.s * .7, .3 + h.l * .55); };
function geoArea(g) { const p = g.attributes.position; let a = 0; for (let i = 0; i + 2 < p.count; i += 3) { q_pa.fromBufferAttribute(p, i); q_pb.fromBufferAttribute(p, i + 1).sub(q_pa); q_pc.fromBufferAttribute(p, i + 2).sub(q_pa); a += q_pb.cross(q_pc).length() / 2; } return a; }
function makeAcc() { return { p: [], n: [], c: [], st: [], d: [], r: [] }; }
const PR = rng(404);
function accPush(acc, p, n, col, start, delay) { acc.p.push(p.x, p.y, p.z); acc.n.push(n.x, n.y, n.z); acc.c.push(col.r, col.g, col.b); acc.st.push(start.x, start.y, start.z); acc.d.push(delay); acc.r.push(PR()); }
const ROOMBOX = new THREE.Box3(V(-5.66, -.05, -6.12), V(5.66, 3.76, 4.6)), SCRC = V(0, 1.6, -6);
const fromScreen = (p, out) => { out.set((PR() - .5) * 3.2, .7 + PR() * 1.8, -6.25); return clamp(p.distanceTo(SCRC) / 11) * .7 + PR() * .3; };
function sampleMesh(mesh, acc, matrix, color, startFn, box) {
  let g = mesh.geometry.index ? mesh.geometry.toNonIndexed() : mesh.geometry.clone();
  g.applyMatrix4(matrix); if (!g.attributes.normal) g.computeVertexNormals();
  const area = geoArea(g), dens = mesh.userData.dens || (area > 4 ? 520 : 14000), n = Math.min(26000, Math.max(80, Math.round(area * dens)));
  if (mesh.userData.dim || area > 4) color = color.clone().multiplyScalar(mesh.userData.dim || .6);
  const smp = new MeshSurfaceSampler(new THREE.Mesh(g)).build(), st = V(0, 0, 0);
  for (let i = 0; i < n; i++) { smp.sample(q_sp, q_sn); if (box && !box.containsPoint(q_sp)) continue; const d = startFn(q_sp, st); accPush(acc, q_sp, q_sn, color, st, d); }
  g.dispose();
}
function cloudFrom(acc, mat) {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(acc.p, 3)); geo.setAttribute("aN", new THREE.Float32BufferAttribute(acc.n, 3));
  geo.setAttribute("color", new THREE.Float32BufferAttribute(acc.c, 3)); geo.setAttribute("aStart", new THREE.Float32BufferAttribute(acc.st, 3));
  geo.setAttribute("aDelay", new THREE.Float32BufferAttribute(acc.d, 1)); geo.setAttribute("aR", new THREE.Float32BufferAttribute(acc.r, 1));
  const pts = new THREE.Points(geo, mat); pts.frustumCulled = false; return pts;
}
/* the floating cloud every foreground shape is pulled out of */
const CLOUDC = V(0, 1.55, -.4);
function cloudPoint(out) { const u = Math.pow(PR(), .55), th = PR() * Math.PI * 2, ph = Math.acos(2 * PR() - 1);
  return out.set(CLOUDC.x + Math.sin(ph) * Math.cos(th) * 3.2 * u, CLOUDC.y + Math.cos(ph) * 1.05 * u, CLOUDC.z + Math.sin(ph) * Math.sin(th) * 2.5 * u); }
const fromCloud = (p, out) => { cloudPoint(out); return PR(); };
function pointify() {
  world.updateMatrixWorld(true);
  const fg = makeAcc(), conv = [];
  world.traverse(o => {
    if (!o.isMesh || !o.userData.fg || !o.visible) return;
    const m = o.material; if (Array.isArray(m) || !m.isMeshStandardMaterial) return;
    sampleMesh(o, fg, o.matrixWorld, o.userData.pc ? new THREE.Color(o.userData.pc) : liftColor(m.color), fromCloud, null);
    conv.push(o);
  });
  for (const o of conv) o.visible = false;
  world.add(cloudFrom(fg, pcMaterial()));
  for (const m of FGGLOW) m.transparent = true;
  // the anchor gets its own cloud, assembled while it falls
  const aAcc = makeAcc(), aMeshes = [];
  const aStart = (p, out) => { out.copy(p).add(q_pa.set(PR() - .5, PR() * 1.2, PR() - .5).multiplyScalar(1.6)); return PR(); };
  anchor.children.forEach(ch => { if (ch.isMesh) { ch.updateMatrix(); sampleMesh(ch, aAcc, ch.matrix, new THREE.Color(0xff6a5f), aStart, null); aMeshes.push(ch); } });
  aMeshes.forEach(ch => ch.visible = false);
  const aMat = pcMaterial(true); aMat.userData.base = 1; const aPts = cloudFrom(aAcc, aMat); anchor.add(aPts); anchor.userData.pc = aMat;
  // the sculpted anchor, once loaded, replaces the cloud's points
  Models.on("anchor", src => { const acc = makeAcc(), am = new THREE.Mesh(fitGeo(src, .82, -.29, false)); am.userData.dens = 22000;
    sampleMesh(am, acc, new THREE.Matrix4(), new THREE.Color(0xff6a5f), aStart, null); am.geometry.dispose();
    const old = aPts.geometry; aPts.geometry = cloudFrom(acc, aMat).geometry; old.dispose(); });
}
pointify();
/* props that exist only as Meshy models: an empty cloud until the model arrives, then it assembles on its own build value */
function propCloud(name, hex, h, spread) {
  const grp = new THREE.Group(), mat = pcMaterial(true); mat.userData.base = 1; mat.userData.build = 0;
  const pts = cloudFrom(makeAcc(), mat); grp.add(pts); grp.userData.pc = mat; item(name, grp);
  Models.on(name, src => { const acc = makeAcc(), m = new THREE.Mesh(fitGeo(src, h, -h / 2, false)); m.userData.dens = 26000;
    sampleMesh(m, acc, new THREE.Matrix4(), new THREE.Color(hex), (p, out) => { out.copy(p).add(q_pa.set(PR() - .5, PR() - .5, PR() - .5).multiplyScalar(spread)); return PR(); }, null);
    m.geometry.dispose(); const old = pts.geometry; pts.geometry = cloudFrom(acc, mat).geometry; old.dispose(); });
  return grp;
}
const folder = propCloud("folder", 0x8fa8ff, .5, 1.8); folder.position.set(0, 1.42, -.3);
Models.start();

/* ---------- screen (office slides) ---------- */
let scrState = { mode: "off" }, scrKey = "";
function drawOffice(x, st) {
  x.setTransform(1, 0, 0, 1, 0, 0);
  if (st.mode === "off") {
    x.fillStyle = "#0e1322"; x.fillRect(0, 0, W, H);
    text(x, "Bullshift", W / 2, H / 2 + 20, { font: "a", weight: 700, size: 64, color: "#232a3d", align: "center" }); return;
  }
  x.fillStyle = "#fff"; x.fillRect(0, 0, W, H); x.fillStyle = "#1f4e9a"; x.fillRect(0, H - 46, W, 46);
  text(x, "Bullshift  |  Confidential", 60, H - 16, { font: "a", size: 18, color: "#fff" });
  text(x, "Bullshift", W / 2, 470, { font: "a", weight: 700, size: 104, color: "#000", align: "center", alpha: st.title });
  text(x, "AI-Powered Negotiation Assistant", W / 2, 570, { font: "a", size: 44, color: "#7f7f7f", align: "center", alpha: st.title });
  text(x, "Agenda", 130, 175, { font: "a", weight: 700, size: 80, color: "#000", alpha: st.agenda });
  text(x, "Problem", 130, 175, { font: "a", weight: 700, size: 80, color: "#000", alpha: st.prob || 0 });
}
function updateScreen() {
  const st = scrState, key = st.mode + (st.title ?? 0).toFixed(2) + (st.agenda ?? 0).toFixed(2) + (st.prob ?? 0).toFixed(2);
  if (key !== scrKey) { scrKey = key; drawOffice(screenC.x, st); screenC.t.needsUpdate = true; }
}

/* ---------- post ---------- */
const rt = new THREE.WebGLRenderTarget(4, 4, { type: FLOATRT ? THREE.HalfFloatType : THREE.UnsignedByteType, samples: renderer.capabilities.isWebGL2 && !SOFT ? 4 : 0 });
const composer = new EffectComposer(renderer, rt);
composer.addPass(new RenderPass(world, camera));
/* safety net: one bad pixel (NaN/Inf) must never be smeared over the frame by bloom */
composer.addPass(new ShaderPass({ uniforms: { tDiffuse: { value: null } },
  vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.); }`,
  fragmentShader: `uniform sampler2D tDiffuse; varying vec2 vUv; void main(){ vec4 c = texture2D(tDiffuse, vUv);
    if (any(isnan(c)) || any(isinf(c))) c = vec4(0., 0., 0., 1.); gl_FragColor = vec4(min(c.rgb, vec3(64.)), c.a); }` }));
const bokeh = new BokehPass(world, camera, { focus: 2.8, aperture: .0015, maxblur: .008 }); bokeh.enabled = false; composer.addPass(bokeh);
const bloom = new UnrealBloomPass(new THREE.Vector2(4, 4), .9, .55, .72); composer.addPass(bloom);
const fxPass = new ShaderPass({
  uniforms: { tDiffuse: { value: null }, uAmt: { value: 0 }, uTime: { value: 0 }, uVig: { value: 0 }, uStreak: { value: 1 }, uZoom: { value: 0 }, uDesat: { value: 0 }, uWhip: { value: 0 }, uWhipDir: { value: new THREE.Vector2(1, 0) }, uTint: { value: new THREE.Vector3(1, 1, 1) }, uSat: { value: 1 }, uCon: { value: 1 }, uHal: { value: 1 } },
  vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.); }`,
  fragmentShader: `uniform sampler2D tDiffuse; uniform float uAmt; uniform float uTime; uniform float uVig; uniform float uStreak; uniform float uZoom; uniform float uDesat; uniform float uWhip; uniform vec2 uWhipDir; uniform vec3 uTint; uniform float uSat; uniform float uCon; uniform float uHal; varying vec2 vUv;
    float h(float n){ return fract(sin(n) * 43758.5453); }
    float h2(vec2 p){ return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
    void main(){
      vec2 uv = vUv;
      float band = floor(uv.y * 28. + floor(uTime * 24.));
      uv.x += (h(band) - .5) * uAmt * .07 * step(.72, h(band * 1.7 + floor(uTime * 15.)));
      vec2 dir = vUv - .5;
      float o = uAmt * .01 + .0016 * length(dir) * uVig;
      vec4 c = vec4(texture2D(tDiffuse, uv + dir * o * 2.).r, texture2D(tDiffuse, uv).g, texture2D(tDiffuse, uv - dir * o * 2.).b, 1.);
      if (uZoom > .001) {   // radial motion blur from the camera move
        vec3 zb = vec3(0.); float jit = h2(vUv * 731. + uTime) / 16.;
        for (int i = 0; i < 16; i++) { float f = (float(i) / 16. + jit) * uZoom; zb += vec3(texture2D(tDiffuse, uv - dir * f + dir * f * .012).r, texture2D(tDiffuse, uv - dir * f).g, texture2D(tDiffuse, uv - dir * f * 1.025).b); }
        c.rgb = mix(c.rgb, zb / 16., clamp(uZoom * 9., 0., 1.));
      }
      if (uWhip > .001) {   // whip pan: a strong directional blur, so the eye reads a cut, not a spin
        vec3 wb = vec3(0.); for (int i = 0; i < 16; i++) { float f = (float(i) / 15. - .5) * uWhip; wb += texture2D(tDiffuse, uv + uWhipDir * f).rgb; }
        c.rgb = mix(c.rgb, wb / 16., clamp(uWhip * 18., 0., 1.));
      }
      vec3 st = vec3(0.);
      float sj = h2(vUv * 913. + uTime) - .5; for (int i = -5; i <= 5; i++) { float w = 1. - abs(float(i)) / 6.; st += max(texture2D(tDiffuse, vUv + vec2((float(i) + sj) * .022, 0.)).rgb - 1.1, 0.) * w; }   // jittered taps: a smooth streak, not a row of copies
      c.rgb += st * vec3(.3, .48, 1.) * .12 * uStreak;   // 11 taps at twice the spacing: the same streak for half the cost
      float l = dot(c.rgb, vec3(.2126, .7152, .0722));
      c.rgb = mix(c.rgb * vec3(.9, .97, 1.12), c.rgb * vec3(1.06, 1., .93), smoothstep(.04, .7, l));
      // halation: a tight warm fringe around the brightest points, like light bleeding through film
      vec3 hl = vec3(0.); for (int i = 0; i < 8; i++) { float an = float(i) * .785398; hl += max(texture2D(tDiffuse, vUv + vec2(cos(an) * .0026, sin(an) * .0046)).rgb - .85, 0.); }
      c.rgb += hl * (1. / 8.) * vec3(1., .46, .26) * .55 * uHal;
      // the colour script: each act has its own grade (tint, saturation, contrast around mid-grey)
      float lg = dot(c.rgb, vec3(.2126, .7152, .0722));
      c.rgb = mix(vec3(lg), c.rgb, uSat) * uTint;
      c.rgb = .18 * pow(max(c.rgb, 0.) / .18, vec3(uCon));
      c.rgb = mix(c.rgb, vec3(l) * vec3(.92, .96, 1.04), uDesat);
      c.rgb += (h2(uv * 900. + uTime) - .5) * uAmt * .08;   // glitch noise only: film grain runs after tone mapping
      float v = smoothstep(1.0, .3, length(dir) * 1.15);
      c.rgb *= mix(1., v, uVig);
      gl_FragColor = c;
    }`,
});
composer.addPass(fxPass);
composer.addPass(new OutputPass());
const grainPass = new ShaderPass({
  uniforms: { tDiffuse: { value: null }, uTime: { value: 0 } },
  vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.); }`,
  fragmentShader: `uniform sampler2D tDiffuse; uniform float uTime; varying vec2 vUv;
    float h2(vec2 p){ return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
    void main(){ vec4 c = texture2D(tDiffuse, vUv); float l = dot(c.rgb, vec3(.2126, .7152, .0722));
      float resp = smoothstep(.02, .3, l) * (1. - smoothstep(.7, 1., l));   // mid-tones carry the grain; deep blacks stay black
      float n = h2(floor(vUv * vec2(1920., 1080.)) + fract(uTime * 7.31) * 113.) - .5;
      gl_FragColor = vec4(max(c.rgb + n * (.045 * resp + .004), 0.), c.a); }`,
});
composer.addPass(grainPass);
if (location.search.includes("dbg")) window.__dbg = { get cam() { return { arc: arc && { mode: arc.mode, q: (now() - arc.t0) / arc.dur }, ov: !!camOV, tP: tP.toArray().map(v => +v.toFixed(2)), pos: camPos.toArray().map(v => +v.toFixed(2)), samF: samFocusW, slow: slowS }; }, camera, composer, bloom, fxPass, bokeh, world, renderer, THREE, sam, you, g2fig, Models, stream, items, BRAINC, brainL };

/* ---------- layout ---------- */
let dpr = 1, sc = 1, ox = 0, oy = 0, rLevel = 0;
const RSCALE = [1, .85, .7, .55];
function layout() {
  const w = innerWidth, h = innerHeight;
  sc = Math.min(w / W, h / H); const cw = W * sc, ch = H * sc; ox = (w - cw) / 2; oy = (h - ch) / 2;
  for (const c of [glCanvas, ov]) Object.assign(c.style, { left: ox + "px", top: oy + "px", width: cw + "px", height: ch + "px" });
  dpr = Math.min(rLevel >= 2 ? 1.5 : 2, devicePixelRatio || 1); ov.width = Math.round(cw * dpr); ov.height = Math.round(ch * dpr);   // on a struggling machine the text layer also drops to 1.5x
  const pr = (SOFT ? Math.min(1, dpr) * .75 : Math.min(1.5, dpr)) * RSCALE[rLevel];   // the 3D frame's resolution follows the adaptive level; the text layer stays sharp
  renderer.setPixelRatio(pr); renderer.setSize(cw, ch, false);
  composer.setPixelRatio(pr); composer.setSize(cw, ch);
  for (const m of PMATS) m.uniforms.uPR.value = pr * sc;
}
addEventListener("resize", layout);

function at(v) { const q = _w.copy(v).project(camera); return { x: (q.x + 1) / 2 * W, y: (1 - q.y) / 2 * H, ok: q.z < 1 && q.z > -1 }; }
function label3(s, v, o = {}) { const p = at(v); if (!p.ok) return p; ptxt(o.key || "l3:" + s, s, p.x + (o.dx || 0), p.y + (o.dy || 0), { align: "center", ...o }); return p; }   // scene labels are particle text

/* ---------- env (lights, sound and fx targets, reset every frame) ---------- */
const env = {}, envS = { light: 0, red: 0, scr: 4, bloom: 0, vig: 0, youCore: .04, samCore: .04, cone: 0, drone: 0, tension: 0, dof: 0, lensGlow: .1, phone: 0, rays: 0, holo: 0, motes: 1, build: 0, calm: 0, agit: 0, desat: 0 };
function resetEnv() { Object.assign(env, { light: 1, red: 0, scr: .5, bloom: .8, vig: .6, glitch: 0, youCore: .04, samCore: .04, cone: .16, drone: 1, tension: 0, dof: 0, zoom: 0, calm: 0, agit: 0, desat: 0, noCeil: 0, lensGlow: .1, phone: 0, rays: .55, holo: 0, focus: null, motes: 1, build: 1, aBuild: 1 }); scrState = { mode: "off" }; }

/* ---------- scenes ---------- */
const FS = [0, 1.6, SCRZ + .9 / Math.tan(20 * Math.PI / 180), 0, 1.6, SCRZ];
const POV = [0, 1.37, 1.28, 0, 1.3, -1.45];
const S = [];

/* 0. The boring slides, interrupted: a calendar reminder, then Sam on Telegram */
const OPEN_REPLIES = ["Yes, joining now", "Give me 5 minutes", "Can we move it to 15:00?"];
const CAL = 2, PROB = 3, TG = 4, REP = 5, FLY = 6;
S.push({
  id: "office", noArc: true, noDrift: true, title: "Bullshift", hud: "#7f7f7f", cloud: true,
  beats: [{ dur: .6, cam: FS }, { dur: .9, cam: FS }, { dur: 1.6, cam: FS }, { dur: 1.4, cam: FS }, { dur: 1.6, cam: FS }, { dur: 2.8, cam: FS }, { dur: 13, lock: true, cam: [2.7, 2.3, 3.7, 0, 1.15, -1.3] }],   // the screen flies off: no skipping
  notes: [
    "Hello. This is Bullshift, an AI negotiation assistant.\n(Flatly. Let the slide be boring.)",
    "The agenda: problem, solution, features, market, team.\n(Read two bullets slowly.)",
    "(A reminder lands on the lens.) Meeting with Sam Lee in two minutes.",
    "(Dismiss it.) So, the problem. Negotiations are stressful…",
    "(A message lands.) Oh. Sam, on Telegram: ready?",
    "One press on the glasses. Yes, joining now. Sent. Phone still in my pocket.",
    "Let's skip the slides. Time for the meeting.\n(Let the slide fall apart.)",
  ],
  cues: [[CAL, .05, () => { sfx.blip(784); sfx.blip(1047, .1); }], [PROB, .02, () => { sfx.click(); sfx.paper(); }], [TG, .05, () => sfx.notify()],
    ...[0, 1, 2].map(i => [REP, i * .08 + .05, () => sfx.key()]), [REP, .62, () => sfx.press()], [REP, .72, () => sfx.sent()],
    ...Array.from({ length: 12 }, (_, i) => [FLY, i * .013, () => sfx.key()]), [FLY, .25, () => sfx.paperfall()], [FLY, .26, () => { sfx.ghost(); sfx.boom(); }], [FLY, .42, () => sfx.fall()], [FLY, .82, () => sfx.lights()]],
  update(p, t) {
    const fall = sub(p[FLY], .26, 1);
    const agendaA = sub(p[1], .4, 1) * (1 - sub(p[PROB], 0, .35)), probA = sub(p[PROB], .3, .8);
    scrState = fall > .72 ? { mode: "off" } : { mode: "slide", title: sub(p[0], 0, 1) * (1 - sub(p[1], 0, .5)), agenda: agendaA, prob: probA * (1 - sub(fall, .05, .25)) };
    screenMat.color.setScalar(SCR * (fall > .72 ? sub(fall, .72, .86) * .75 : 1 - sub(fall, .55, .72)));
    BUL.forEach((m, i) => { m.position.copy(m.userData.home); m.rotation.set(0, 0, 0); m.material.color.setScalar(SCR); show("b" + i, agendaA); });
    PBUL.forEach((m, i) => {
      const f = sub(fall, .05 + i * .06, .55 + i * .06), h = m.userData.home, fy = .03 + i * .004;
      m.position.set(h.x + out(f) * (i % 2 ? .35 : -.25), fy + (h.y - fy) * (1 - bounceOut(f)), h.z + out(f) * (.6 + i * .38));
      m.rotation.set(-Math.PI / 2 * out(f), 0, f * (i % 2 ? .45 : -.35));
      m.material.color.setScalar(lerp(SCR, .3, sub(f, 0, .6)));
      show("pb" + i, sub(p[PROB], .35 + i * .08, .7 + i * .08) * (1 - sub(fall, .9, 1) * .5));
    });
    env.light = sub(fall, .45, 1); env.scr = fall > .72 ? .5 : 4 * (1 - sub(fall, .55, .72));
    env.bloom = .8 * sub(fall, .6, 1); env.vig = .6 * sub(fall, .5, 1); env.cone = .16 * sub(fall, .5, .8); env.drone = sub(fall, .5, 1);
    show("you", sub(fall, .8, 1) * .5); show("sam", sub(fall, .8, 1) * .5);
    // cinematic pull-back: hold while the line is typed, a small push in, then a long Bezier flight out
    const q4 = p[FLY];
    if (beat === FLY && q4 <= .17) camOV = { p: V(FS[0], FS[1], FS[2]), l: V(FS[3], FS[4], FS[5]), roll: 0, fov: 40 };
    if (beat === FLY && q4 > .17 && q4 < .9) {
      const P0 = V(FS[0], FS[1], FS[2]), P3 = V(2.7, 2.3, 3.7), P1 = V(-1.5, 5.5, FS[2] + 40), P2 = V(-6, 5.2, 3.7 - 38);
      const L0 = V(FS[3], FS[4], FS[5]), L3 = V(0, 1.15, -1.3);
      const push = sub(q4, .17, .26), k = sub(q4, .26, .86), e = easeFlight(k);
      const pos = bez3(P0, P1, P2, P3, e, V(0, 0, 0)); pos.z -= .3 * Math.sin(push * Math.PI / 2) * (1 - e);
      const lt = e * e * (3 - 2 * e), lw = lt * lt * lt;   // the gaze holds on the screen, then turns late (tried earlier turns and slerps: both read faster here)
      const look = V(0, 0, 0).lerpVectors(L0, L3, lw);
      const sw = Math.sin(e * Math.PI), de = (easeFlight(Math.min(1, k + .01)) - easeFlight(Math.max(0, k - .01))) / .02;
      camOV = { p: pos, l: look, roll: 0, fov: 40 - 2 * push * (1 - e) + 4 * sw };
      env.zoom = k > 0 && k < 1 ? clamp(de * .03, 0, .1) : 0;
      const flash = Math.exp(-Math.pow((q4 - .265) * 70, 2));
      env.bloom += flash * .9; env.glitch = flash * .5 + env.zoom;
      if (q4 > .26 && q4 < .3) { shakeAt = now(); shakeAmp = .015; }
    }
  },
  draw(g, p, t) {
    const LX = 1080, LY = 120, LW = 720, G = C.lens;
    const box = (y, h, a, strong) => { g.save(); g.globalAlpha *= a; cyberFrame(g, LX, y, LW, h, G, { fill: CARD.hud, selected: strong }); g.restore(); };
    const lt = (s2, x, y, o = {}) => text(g, s2, x, y, CARD.hudText({ ...o, weight: o.weight >= 600 ? 500 : 400 }));
    const gwO = growBegin(g, LX + LW, LY - 40);
    // the calendar reminder, then dismissed
    if (p[CAL] > 0 && p[PROB] < .4) {
      const a = out(sub(p[CAL], 0, .3)) * (1 - sub(p[PROB], 0, .3)), y = LY - (1 - out(sub(p[CAL], 0, .3))) * 30, dx = out(sub(p[PROB], 0, .35)) * 120;
      g.save(); g.translate(dx, 0);
      box(y, 170, a, true);
      lt("Google Calendar · in 2 min", LX + 38, y + 46, { size: 22, alpha: .65 * a });
      lt("Meeting with Sam Lee · 14:00", LX + 38, y + 96, { size: 34, weight: 600, alpha: a });
      lt(p[PROB] > 0 ? "Dismissed" : "Press to dismiss", LX + 38, y + 144, { size: 22, alpha: .65 * a * (p[PROB] > 0 ? 1 : Math.sin(t * 4) * .25 + .75) });
      g.restore();
    }
    // the Telegram message and the quick reply
    const vis = 1 - sub(p[FLY], .05, .22);
    if (p[TG] > 0 && vis > 0) {
      g.save(); g.globalAlpha *= vis;
      if (p[REP] === 0) {
        const a = out(sub(p[TG], 0, .3)), y = LY - (1 - a) * 30;
        box(y, 170, a, true);
        lt("Telegram · Sam Lee", LX + 38, y + 46, { size: 22, alpha: .65 * a });
        lt("Ready for our meeting?", LX + 38, y + 96, { size: 34, weight: 600, alpha: a });
        lt("Press to reply", LX + 38, y + 144, { size: 22, alpha: .65 * a * (Math.sin(t * 4) * .25 + .75) });
      } else if (p[REP] < .72) {
        const a = sub(p[REP], 0, .15), press = sub(p[REP], .55, .7);
        lt("Reply to Sam · Telegram", LX + 4, LY + 30, { size: 22, alpha: .7 * a }); lt("1 of 3", LX + LW, LY + 30, { size: 22, align: "right", alpha: .7 * a });
        OPEN_REPLIES.forEach((r, i) => { const y = LY + 52 + i * 84, ai = a * sub(p[REP], i * .08, i * .08 + .15);
          box(y, 68, ai * (i === 0 ? 1 : .7), i === 0);
          if (i === 0 && press > 0) { g.save(); g.globalAlpha *= (1 - press) * .5; rrect(g, LX, y, LW, 68, 8); g.fillStyle = G; g.fill(); g.restore(); }
          lt(r, LX + 38, y + 44, { size: 26, weight: i === 0 ? 600 : 500, alpha: ai * (i === 0 ? 1 : .7) }); });
      } else {
        const a = sub(p[REP], .72, .82);
        lt("Sent to Sam · Telegram", LX + 4, LY + 30, { size: 22, alpha: .75 * a });
        box(LY + 52, 92, a, true);
        lt(OPEN_REPLIES[0], LX + 38, LY + 108, { size: 30, weight: 600, alpha: a });
      }
      g.restore();
    }
    growEnd(g, gwO);
    // the presenter types the next line
    const msg = "Let's skip the slides. It's time for the meeting.", n = Math.ceil(msg.length * sub(p[FLY], 0, .16));
    if (n > 0) {
      const shown = msg.slice(0, n), caret = p[FLY] < .22 && Math.floor(t * 2.4) % 2 ? "▍" : "";
      const fall = sub(p[FLY], .26, 1), dark = fall < .6;
      g.save(); g.font = font("d", 600, 64); const tw = g.measureText(msg).width; g.restore();
      const ty = lerp(560, 176, ease(sub(p[FLY], .26, .55)));
      if (dark) { g.save(); g.globalAlpha = .9 * (1 - sub(fall, .3, .6)); rrect(g, W / 2 - tw / 2 - 40, ty - 72, tw + 80, 100, 14); g.fillStyle = "rgba(7,10,18,.88)"; g.fill(); g.restore(); }
      text(g, shown + caret, W / 2 - tw / 2, ty, { font: "d", weight: 600, size: 64 });
    }
  },
});

/* 1. Stakes: 212 to 3 */
S.push({
  id: "stakes", clock: "13:58", title: "212 to 3", act: "Act I · Before the meeting",
  beats: [{ dur: 2.4, cam: [3.4, 2.2, 3.1, 0, 1.05, -.2] }, { dur: 3.4, cam: [-3.3, 2.1, 2.1, 0, 1.25, -1.0] }, { dur: 3.4, cam: [-1.7, 1.8, 3.4, 0, 1.15, .3] }, { dur: 3, cam: [.3, 3.3, 4.5, 0, 1.2, -1.1] }],
  notes: [
    "This is you. This is Sam, a client. Last meeting before signing: eighteen thousand dollars.",
    "Since September: 212 messages, 3 files, 4 meetings. Every dot is something Sam said.",
    "This is what you actually remember going in: three of them. That's normal.",
    "Bullshift keeps all 212, tied to the person who said them.",
  ],
  cues: [[1, .02, () => sfx.shimmer()], [2, .04, () => sfx.collapse()], [3, .04, () => sfx.rebuild()]],
  update(p, t) {
    show("you", 1); show("sam", sub(p[0], .1, .6));
    env.samCore = .04 + .12 * sub(p[3], .3, 1);
    for (let i = 0; i < N; i++) {
      const d = PD[i];
      if (p[3] > 0) {
        const m = ease(sub(p[3], d.d * .4, d.d * .4 + .55));
        const src = d.keep >= 0 ? keepPos(d.keep, t, _w) : d.flo;
        _v.lerpVectors(src, shellW(i, t, _u), m);
        pSet(i, _v, _c.copy(COLK[d.kind]).lerp(BLUEC, m), lerp(d.keep >= 0 ? 1 : .18, .55 + .45 * d.d, m), lerp(d.keep >= 0 ? .2 : SZ[d.kind], .07, m));
      } else if (p[2] > 0) {
        const m = ease(sub(p[2], d.d * .4, d.d * .4 + .45));
        const dest = d.keep >= 0 ? keepPos(d.keep, t, _w) : d.flo;
        _v.lerpVectors(d.helix, dest, m);
        if (d.keep < 0) _v.y += Math.sin(m * Math.PI) * .25 * (1 - m);
        pSet(i, _v, COLK[d.kind], d.keep >= 0 ? 1 : lerp(1, .18, sub(p[2], d.d * .4 + .2, d.d * .4 + .55)), d.keep >= 0 ? lerp(SZ[d.kind], .2, m) : SZ[d.kind]);
      } else if (p[1] > 0) {
        _v.copy(d.helix); _v.y += Math.sin(t * .8 + i) * .01;
        const a = sub(p[1], d.frac * .75, d.frac * .75 + .2); _v.y -= (1 - out(a)) * .35;
        pSet(i, _v, COLK[d.kind], a, SZ[d.kind]);
      }
    }
  },
  draw(g, p, t) {
    const capA = 1 - sub(p[1], 0, .15), capB = sub(p[1], .15, .35) * (1 - sub(p[2], 0, .15)), capC = sub(p[2], .15, .35) * (1 - sub(p[3], 0, .15)), capD = sub(p[3], .15, .35);
    caption(g, "You run a small dev studio. Sam is your client. Today at 14:00: the last meeting before signing $18,000.", capA, 1500);
    caption(g, "Since September, Sam has sent you 212 messages.", capB);
    caption(g, "You walk into the meeting remembering three.", capC);
    caption(g, "Bullshift keeps all 212, each tied to Sam.", capD);
    if (p[1] < .3) { const lo = 1 - sub(p[1], 0, .2); pLabel("you", "You", V(0, 1.78, YOU.z), { font: "d", weight: 600, size: 34, alpha: sub(p[0], .1, .5) * lo }); pLabel("sam", "Sam Lee · client", V(0, 1.78, SAM.z), { font: "d", weight: 600, size: 34, alpha: sub(p[0], .3, .8) * lo }); }
    if (p[1] > 0) {
      const n = p[3] > 0 ? Math.round(lerp(3, 212, ease(p[3]))) : p[2] > 0 ? Math.round(lerp(212, 3, ease(sub(p[2], .1, .9)))) : Math.round(212 * ease(p[1]));
      const lbl = p[3] > 0 ? "ON RECORD" : p[2] > 0 ? "IN YOUR HEAD" : "SAID";
      ptxt("st:lbl", lbl, W - 120, 920, { font: "m", size: 20, align: "right", color: C.dim });
      ptxt("st:n", String(n), W - 120, 1000, { font: "m", weight: 600, size: 72, align: "right", color: p[3] > 0 ? "#8fa8ff" : C.ink });
      [["#9aa6c4", "message"], [C.ink, "meeting"], ["#f2d27a", "file"]].forEach(([c, s], i) => { g.fillStyle = c; g.beginPath(); g.arc(132 + i * 210, 992, 6, 0, 7); g.fill(); ptxt("st:" + s, s, 148 + i * 210, 999, { font: "m", size: 20, color: C.dim }); });
    }
  },
});

/* 2. Knowledge base */
S.push({
  id: "knowledge", cloud: true, cloudThin: 1, clock: "13:52", title: "Knowledge base", act: "Act I · Knowledge base",
  beats: [{ dur: 2.6, cam: [0, 1.95, 3.3, 0, 1.75, -.2] }, { dur: 3.2, cam: [0, 1.95, 3.05, 0, 1.95, -.3] }, { dur: 2.8, cam: [-1.25, 1.62, 3.55, -1.2, 1.5, .9] }],
  notes: [
    "Before the meeting you drop in what you have: the proposal, the scope, your prices.",
    "Bullshift turns them into short facts the lens can quote, with section numbers.",
    "And your own rules. Walk away below sixteen thousand. Only you see them.",
  ],
  cues: [[0, 0, () => { sfx.paper(0); sfx.paper(.15); sfx.paper(.3); }],
    ...[0, 1, 2].map(j => [1, j * .15 + .12, () => { sfx.dissolve(); burst(item0("doc" + j).position, 46, { speed: .8, up: .4, grav: .25, color: 0x8fa8ff, life: 1.5, size: .045, spread: .3 }); }]),
    ...[0, 1, 2].map(k => [2, .15 + k * .15, () => sfx.warm()])],
  update(p, t) {
    show("you", .45); show("sam", 1); shellAll(t, .4); env.bloom = .35;
    DOCS.forEach((d, j) => {
      const m = item0("doc" + j), fly = out(sub(p[0], j * .15, j * .15 + .6));
      m.position.lerpVectors(_v.set(-.6 + j * .6, 1.6, SCRZ + .2), DOCPOS[j], fly); m.position.y += Math.sin(fly * Math.PI) * .35 + Math.sin(t * .7 + j) * .015;
      m.userData.spin = (1 - fly) * 3;
      const gone = sub(p[1], j * .15, j * .15 + .35);
      m.scale.setScalar(1 - .55 * gone);
      show("doc" + j, sub(p[0], j * .15, j * .15 + .2) * (1 - gone));
    });
    FACTS.forEach((f, i) => {
      const m = item0("fact" + i), k = out(sub(p[1], .1 + i * .08, .5 + i * .08));
      m.position.lerpVectors(DOCPOS[f[2]], FACTPOS[i], k); m.position.y += Math.sin(t * .6 + i) * .01;
      m.scale.setScalar(lerp(.4, FACT_K, k));
      show("fact" + i, sub(p[1], .1 + i * .08, .3 + i * .08) * (p[2] > 0 ? lerp(1, .1, sub(p[2], 0, .3)) : 1));
    });
    RULES.forEach((r, k) => {
      const m = item0("rule" + k), e = out(sub(p[2], .15 + k * .15, .55 + k * .15));
      m.position.lerpVectors(YOUHEAD, RULEPOS[k], e); m.scale.setScalar(lerp(.3, RULE_K, e));
      show("rule" + k, sub(p[2], .15 + k * .15, .35 + k * .15));
    });
    // your files gather into a folder under the documents, then go with them
    folder.userData.pc.userData.build = out(sub(p[0], .05, .7)) * (1 - sub(p[1], .25, .7));
    folder.rotation.y = Math.sin(t * .4) * .25; folder.position.y = 1.42 + Math.sin(t * .8) * .012;
    show("folder", sub(p[0], .05, .25) * (1 - sub(p[1], .35, .7)));
  },
  draw(g, p) {
    caption(g, "Before the meeting, Bullshift reads your proposal, contract and price list.", 1 - sub(p[1], 0, .15));
    caption(g, "Bullshift turns them into facts the lens can quote.", sub(p[1], .15, .35) * (1 - sub(p[2], 0, .15)));
    caption(g, "Plus your own rules. Only you see them.", sub(p[2], .15, .35));
    const n = Math.round(6 * sub(p[1], .1, .9));
    ptxt("kn:lbl", "QUOTABLE FACTS", W - 120, 920, { font: "m", size: 20, align: "right", color: C.dim, alpha: sub(p[1], 0, .2) });
    ptxt("kn:n", String(n) + (p[2] > 0 ? " + " + Math.round(3 * sub(p[2], .15, .8)) + " rules" : ""), W - 120, 1000, { font: "m", weight: 600, size: 72, align: "right", color: "#8fa8ff", alpha: sub(p[1], 0, .2) });
  },
});

/* 3. Calibration */
S.push({
  id: "calibration", clock: "13:56", title: "Calibration", act: "Act I · Calibration",
  beats: [{ dur: 4.5, cam: [1.4, 1.55, -.1, 0, 1.25, -1.45] }, { dur: 4.4, cam: [1.75, 1.42, .35, .25, 1.22, -1.45] }, { dur: 2.4, cam: [2.4, 1.6, 1.1, .35, 1.2, -1.2] }],
  notes: [
    "Then it calibrates to the person: six past conversations with Sam.",
    "Sam opens about eighteen percent low, reopens points near deadlines, and gives way to written proof.",
    "So before you dial in, you know what's coming: a low number, then a deadline.",
  ],
  cues: [...RINGDIR.map((d, j) => [0, j * .04 + .46, () => { sfx.blip(660 + j * 110); burst(SAMHEAD, 10, { speed: .4, up: .2, grav: 0, color: 0x9ab4ff, life: .7, size: .03 }); }]),
    ...GAUGES.map((gd, i) => [1, i * .15 + .1, () => sfx.blip(440 + i * 110)]), [2, .2, () => sfx.ping()]],
  update(p, t) {
    show("you", .35); show("sam", 1); shellAll(t, .35);
    env.samCore = .04 + .1 * sub(p[0], .4, 1); env.bloom = .55; env.dof = .8; env.holo = sub(p[0], .3, .8);
    // arrival: one smooth arc from wherever the camera was (the knowledge scene, usually) to Sam
    if (this.arr !== enterAt) { this.arr = enterAt; this.fromP = camPos.clone(); this.fromL = camLook.clone(); this.orbT = null; }
    const q = clamp((t - enterAt) / 1.4), c0 = this.beats[0].cam, toP = V(c0[0], c0[1], c0[2]), toL = V(c0[3], c0[4], c0[5]);
    if (beat === 0 && !REDUCED && !arc && q >= 1) {   // a slow, constant walk round Sam (~6 deg/s, at most a quarter turn), easing in, like a product orbit
      if (this.orbT == null) this.orbT = t; const ot = t - this.orbT, ang = Math.min(Math.PI / 2, .1 * (ot - (1 - Math.exp(-ot * 1.2)) / 1.2)), ctr = V(SAM.x, toL.y, SAM.z);
      camOV = { p: toP.clone().sub(ctr).applyAxisAngle(YAX, ang).add(ctr), l: toL.clone().sub(ctr).applyAxisAngle(YAX, ang).add(ctr), roll: 0, fov: 40 }; }
    // the six conversations: rule-card particles condense into rings, then each ring flies into Sam's head
    if (beat === 0) {
      RINGDIR.forEach((d, j) => {
        const form = ease(sub(p[0], .015 + j * .017, .2 + j * .017)), k = ease(sub(p[0], .2 + j * .04, .467 + j * .04));
        _rc.copy(d).multiplyScalar(2.4 * (1 - k)).add(brainReady ? brainW() : SAMHEAD); _rq.setFromEuler(_re.set(j + t * .8, j * 1.7 + t * .5, 0)); const sc = lerp(1, .15, k), fade = 1 - sub(k, .85, 1);
        for (let n = 0; n < RING_N; n++) { const i = j * RING_N + n, i3 = i * 3, sw = Math.sin(Math.PI * form);
          _rl.set(ringL[i3], ringL[i3 + 1], ringL[i3 + 2]).multiplyScalar(sc).applyQuaternion(_rq).add(_rc);
          for (let a = 0; a < 3; a++) ringPC.P[i3 + a] = ringS[i3 + a] + ((a ? (a === 1 ? _rl.y : _rl.z) : _rl.x) - ringS[i3 + a]) * form + ringO[i3 + a] * sw;
          ringPC.Al[i] = fade * Math.min(1, .3 + form) * (.35 + .4 * Math.max(0, Math.sin(t * 6 + n * 1.7))); }
      });
      ringPC.dirty(); show("ringpc", 1);
    }
    // each ring that lands builds the next slab of Sam's brain, which then glows faintly red through his head
    const bb = [0, 1, 2, 3, 4, 5].map(j => beat > 0 ? 1 : ease(sub(p[0], .4 + j * .037, .48 + j * .037)));
    // then a wave of light runs up Sam's body into the brain: it flares, and its veins show
    const su = sam.userData.mat.uniforms, bw = brainReady ? brainW() : SAMHEAD;
    const since = beat === 0 ? (p[0] - .7) * this.beats[0].dur : t - enterAt, ph = since / 3.2, cyc = ph - Math.floor(ph), wave = since > 0 ? clamp(cyc * 3.2 / .85) : 0;
    su.uPulseY.value = lerp(.5, bw.y, ease(wave)); su.uPulseA.value = since > 0 && wave < 1 ? Math.sin(Math.PI * wave) * .7 + .2 : 0;
    const land = since > 0 ? clamp((cyc * 3.2 - .8) / .15) * (1 - clamp((cyc * 3.2 - .95) / .9)) : 0;   // each wave lands in the brain and fades
    const flash = land, veinA = since > .8 ? .45 + .45 * land : 0;
    const body = clamp((samB - .55) / .45);   // the brain only shows once Sam's body has formed around it
    driveBrain(bb, (1 - .35 * veinA) * body, vt, flash); show("brain", 1);
    driveVeins(veinA * body, vt); show("veins", veinA > 0 ? 1 : 0);
    GAUGES.forEach((gd, i) => {
      show("gauge" + i, sub(p[1], i * .15, i * .15 + .2));
      const gf = gFill[i]; gf.mat.uniforms.uFill.value = out(sub(p[1], i * .15 + .08, i * .15 + .6)) * gd[3]; gf.mat.uniforms.uTime.value = t;
      gf.ring.rotation.z = t * (.12 + i * .03) * (i % 2 ? 1 : -1);
    });
  },
  draw(g, p) {
    caption(g, "Then it learns how Sam negotiates.", 1 - sub(p[1], 0, .15), 1000);
    caption(g, "From six past conversations.", sub(p[1], .15, .35) * (1 - sub(p[2], 0, .15)), 1000);
    caption(g, "Expect a low number, then a Friday deadline.", sub(p[2], .15, .35), 1000);
    ptxt("cal:conv", "6 CONVERSATIONS · SINCE SEPTEMBER", 122, 1000, { font: "m", size: 20, color: "#8fa8ff", alpha: sub(p[0], .3, .7) * (1 - sub(p[1], 0, .3)) });
    GAUGES.forEach((gd, i) => {   // the readings, styled like every other card in the deck: dark glass, a glowing accent bar, a mono source line
      const a = sub(p[1], i * .15 + .1, i * .15 + .3) * (1 - sub(p[2], 0, .3) * .55);
      if (a <= 0) return;
      const gf = gFill[i], th = (gf.mat.uniforms.uFill.value - .5) * Math.PI * 2;
      const hp = gf.ring.localToWorld(_u.set(Math.cos(th) * gf.r, Math.sin(th) * gf.r, 0)), q = at(hp);
      const x = 1100, y = 150 + i * 150, w = 700, h = 138, e = out(a), cy = y + h / 2;
      // a dotted leader of light running from the head of the orbit to the card
      g.save(); g.globalAlpha = a * .8; const tx = x - 10, n = 26, tt2 = now();
      for (let k = 0; k <= n; k++) { const f = k / n, fx = lerp(q.x, tx, f), fy = lerp(q.y, cy, f), run = Math.pow(.5 + .5 * Math.sin(f * 18 - tt2 * 6 + i), 4);
        g.fillStyle = `rgba(170,195,255,${.45 + .55 * run})`; g.beginPath(); g.arc(fx, fy, 1.6 + run * 1.6, 0, 7); g.fill(); }
      g.shadowColor = "#9ab4ff"; g.shadowBlur = 14; g.fillStyle = "#e6edff"; g.beginPath(); g.arc(q.x, q.y, 4, 0, 7); g.fill(); g.restore();
      g.save(); g.globalAlpha *= a; g.translate((1 - e) * 24, 0);
      cyberFrame(g, x, y, w, h, "#6f93ff", { tag: `0${i + 1} / 04` });
      text(g, gd[0], x + 38, y + 40, CARD.label("#8fa8ff"));
      text(g, gd[1], x + 38, y + 84, CARD.title());
      text(g, gd[2], x + 38, y + 120, CARD.note());
      g.restore();
    });
    const a = sub(p[2], .2, .5);
    if (a > 0) {
      panel(g, 1000, 776, 800, 220, a);
      text(g, "EXPECT ON TODAY'S CALL", 1038, 830, CARD.label("#8fa8ff", { alpha: a }));
      text(g, "1   A low opening number", 1038, 896, CARD.title({ alpha: sub(p[2], .3, .6) }));
      text(g, "2   A deadline, then a reopened point", 1038, 956, CARD.title({ alpha: sub(p[2], .45, .75) }));
    }
  },
});

/* 4. Round 1: price */
const DROP0 = .12, DROP1 = .36, hitAt = x => DROP0 + (DROP1 - DROP0) * x;
const A_G = 13, A_H = 3.6 - (TOP + .235), A_TF = Math.sqrt(2 * A_H / A_G), A_HIT = DROP0 + A_TF / 4.8;   // free fall from 3.6 m: when it lands, as a fraction of beat 2
const SAMX = 1100, SAMY = 230, SAMW = 700;
S.push({
  id: "anchor", cloud: true, clock: "14:06", title: "Round 1 · Price", act: "Act II · In the meeting · 14:06",
  beats: [{ dur: 2, cam: [.75, 1.45, 2.25, -.15, .9, -.25] }, { dur: 4.8, cam: [.65, 1.5, 2.45, -.35, .98, -.4] }, { dur: 2.6, cam: [.65, 1.5, 2.45, -.35, .98, -.4] }, { dur: 4, cam: [.65, 1.5, 2.45, -.35, .98, -.4] }, { dur: 3, cam: [.55, 1.52, 2.5, -.4, 1, -.5] }],
  notes: [
    "Fourteen oh six. The meeting starts. Proposal v3, section four: eighteen thousand, fixed.",
    "Sam opens hard: other studios quote fifteen. Match it, or we're done.",
    "The lens shows what was agreed, where, and that this is Sam's usual opening.",
    "So you answer with the receipt: we agreed eighteen, section four. Scope hasn't changed.",
    "Sam doesn't budge. Fifteen is my number.",
  ],
  cues: [[1, DROP0, () => sfx.fall()],
    [1, A_HIT, () => { sfx.impact(); const a = V(rx(15), TOP + .01, -.05); burst(a, 70, { speed: 1.2, up: .8, grav: 3.5, color: 0xb8c2da, life: 1.4, size: .026 }); burst(a, 200, { speed: 1.9, up: .28, grav: 2.2, color: 0xff7a6f, life: 1.8, size: .04, spread: .2 }); shakeAt = now(); shakeAmp = .035; }],
    [1, A_HIT + .035, () => { sfx.knock(); shakeAt = now(); shakeAmp = .008; }],
    [1, .42, () => sfx.rattle()], [2, 0, () => sfx.ping()],
    ...Array.from({ length: 10 }, (_, i) => [3, i * .055, () => sfx.key()]),
    [3, .62, () => { sfx.snap(); S[4].broken = now(); breakChain(); burst(linkP[Math.floor(LINKS / 2)], 30, { speed: 1, up: .8, color: 0xff8a80, life: .8, size: .025 }); }],
    [4, .05, () => { sfx.knock(); }]],
  update(p, t, dt) {
    samPose("press");   // (no opening close-up: the long glide in is the reveal)
    show("sam", 1); shellAll(t, .25);
    env.lensGlow = .1 + .9 * sub(p[2], 0, .3) * (1 - sub(p[4], 0, .4));
    show("ruler", sub(p[0], 0, .5)); show("marker", sub(p[0], .1, .6));
    const drift = Math.max(easeFlight(sub(p[1], .4, 1)) * (1 - easeFlight(sub(p[3], .55, 1))), .5 * easeFlight(sub(p[4], .15, .8)));
    show("pin", sub(drift, .02, .2)); marker.userData.beam.uniforms.uTime.value = t;
    marker.userData.beam.uniforms.uColor.value.setRGB(.44, .58, 1).lerp(_c.setRGB(1, .4, .35), drift * .8);
    const c = lerp(18, 16.1, drift); this.c = c;
    marker.position.x = rx(c);
    const tau = Math.max(0, p[1] - DROP0) * 4.8, ax = rx(15), rest = TOP + .235, az = -.05, d = clamp(tau / A_TF), t2 = Math.max(0, tau - A_TF);
    const ay = beat < 1 ? 3.6 : tau < A_TF ? 3.6 - .5 * A_G * tau * tau : rest + .05 * Math.exp(-7 * t2) * Math.abs(Math.sin(12 * t2));   // fall, hit, a short heavy settle
    anchor.position.set(ax, ay, az); anchor.rotation.set(0, .4, tau < A_TF ? .3 * (1 - d * d) : .1 * Math.exp(-4.5 * t2) * Math.sin(9 * t2));
    const aa = sub(p[1], .08, .14) * (1 - sub(p[3], .6, 1) * .55 + sub(p[4], .1, .5) * .4); env.aBuild = beatIs(0) ? 0 : sub(p[1], DROP0 - .04, A_HIT - .03);   // solid before it hits
    show("anchor", aa);
    env.red = p[1] > A_HIT ? .35 * (1 - sub(p[3], .5, 1)) + .3 * sub(p[4], .05, .4) : 0;
    if (beat >= 3 && this.broken) stepChain(dt);
    else { this.broken = 0; layChain(_v.set(rx(c), TOP + .3, .1), _w.set(ax, ay + .44 * .75, az), t); }
    const ca = p[1] > A_HIT ? aa : 0;
    show("chain", this.broken ? ca * (1 - sub(now() - this.broken, 1.2, 2)) : ca * (1 - sub(p[3], .6, .75)));
  },
  draw(g, p, t) {
    caption(g, ["14:06. Phase 1 is $18,000, in writing.", "Sam opens low. Hard.", "The lens shows what was agreed.", "You answer with the receipt.", "Sam doesn't budge."][beat], 1, 1000);
    for (let v = 12; v <= 24; v += 2) label3("$" + v + "K", V(rx(v), TOP, .12), { font: "m", size: 18, color: "#7c8db8", track: 2, dy: 30, alpha: sub(p[0], 0, .5) });
    const c = this.c ?? 18, drifting = Math.abs(c - 18) > .05;
    const q = at(V(rx(c), TOP + .58, .1));
    if (q.ok) { const a = sub(p[0], .3, 1);
      ptxt("an:lbl", drifting ? "FEELS FAIR" : "AGREED", q.x, q.y - 60, { font: "m", size: 16, align: "center", color: drifting ? "#ff9a90" : "#8fa8ff", alpha: a });
      ptxt("an:price", "$" + (Math.round(c * 20) * 50).toLocaleString("en-US"), q.x, q.y - 4, { font: "d", weight: 600, size: 34, align: "center", color: drifting ? "#ffd2cc" : "#eef2fb", alpha: a }); }
    if (drifting) label3("AGREED · $18,000", V(rx(18), TOP + .52, .1), { font: "m", size: 16, color: "#9ab4ff", track: 2, dy: -14, alpha: sub(Math.abs(c - 18), .1, .6) * .9 });
    bubble(g, "Other studios quote $15,000 for this. Match it, or we're done.", SAMX, SAMY, SAMW, sub(p[1], 0, .12) * (1 - sub(p[3], 0, .2)), { size: 32, src: "Sam, in the meeting · 14:06", accent: "#ff6a5f" });
    bubble(g, "Proposals change. $15,000 is my number.", SAMX, SAMY, SAMW, sub(p[4], .05, .2), { size: 32, src: "Sam · 14:08", accent: "#ff6a5f" });
    lens(g, 120, 250, 720, [
      { t: "AGREED", size: 22, dim: true },
      { t: "$18,000 fixed · phase 1", size: 34, w: 600 },
      { t: "Proposal v3 · §4 Payment", size: 22, dim: true },
      { t: "Sam usually opens ~18% low", size: 22, dim: true },
    ], sub(p[2], 0, .3) * (1 - sub(p[4], 0, .3)));
    youSay(g, "We agreed $18,000 in Proposal v3, section 4. Nothing in the scope has changed.", sub(p[3], .02, .6), sub(p[3], 0, .08) * (1 - sub(p[4], 0, .12)), t);
  },
});

/* 5. Round 2: scope */
S.push({
  id: "scope", cloud: true, exitHold: 2.8, clock: "14:12", title: "Round 2 · Scope", act: "Act II · In the meeting · 14:12",
  beats: [{ dur: 2.6, cam: [.01, 5.2, 2.0, 0, .8, -.9] }, { dur: 2.6, cam: [.7, 4.7, 2.0, 0, .9, -1.75] }, { dur: 3.4, cam: [.7, 4.7, 2.0, 0, .9, -1.75] }, { dur: 4.4, cam: [.7, 4.7, 2.0, 0, .9, -1.75] }, { dur: 3, cam: [.5, 4.9, 2.3, 0, .9, -1.6] }],
  notes: [
    "Everything Sam sent is tied to Sam: Telegram, Calendar, Drive, GBrain, the meetings.",
    "Twelve minutes in, Sam moves the scope: SSO was always in phase one. Free, in other words.",
    "But on the twelfth of November Sam wrote the opposite: SSO in phase two.",
    "You quote it back.",
    "Sam gives up SSO. Not the price.",
  ],
  cues: [...SOURCES.map((s, k) => [0, k * .1 + .05, () => sfx.blip(523 + k * 90)]), [1, .05, () => sfx.shimmer()],
    [2, .1, () => { sfx.paper(0); sfx.paper(.12); }], [2, .42, () => { sfx.crack(); crackAt = now(); shakeAt = now(); shakeAmp = .012; burst(NODEPOS[0], 30, { speed: .7, up: .5, grav: 1, color: 0xff5a4f, life: 1, size: .04 }); }], [2, .58, () => sfx.ping()],
    ...Array.from({ length: 10 }, (_, i) => [3, i * .055, () => sfx.key()]), [4, .05, () => sfx.knock()]],
  update(p, t) {
    samPose("press");   // (no opening close-up: the long glide in is the reveal)
    show("you", .5); show("sam", 1); shellAll(t, .5);
    const ck = Math.max(0, 1 - (now() - crackAt) / 1.6) * (beatIs(2) ? 1 : 0);
    SOURCES.forEach((s, k) => {
      show("node" + k, sub(p[0], k * .1, k * .1 + .3) * (p[2] > 0 ? 1 - sub(p[2], 0, .3) * .5 : 1));
      const n = item0("node" + k); n.userData.core.material.color.set(k === 0 && ck > 0 ? 0xff5a4f : 0xdfe6ff).multiplyScalar(1.3 + ck); n.scale.setScalar(1 + (k === 0 ? ck * .6 : 0) + Math.sin(t * 2 + k) * .04);
      const gr = out(sub(p[1], k * .08, k * .08 + .4)), pos = item0("thread" + k).geometry.attributes.position;
      _w.copy(SAMC).setY(SAMC.y + .12); _u.subVectors(NODEPOS[k], _w).normalize().multiplyScalar(S_R).add(_w);   // the guide line stops at the sphere too
      _v.lerpVectors(NODEPOS[k], _u, gr); pos.setXYZ(1, _v.x, _v.y, _v.z);
      const dk = exitHold && exitHold.si === si ? clamp((now() - exitHold.at) * S_TAIL / (NODEPOS[k].distanceTo(_u) * 1.15)) : 0;   // the guide line retracts with the stream's tail
      _v.lerpVectors(NODEPOS[k], _u, dk); pos.setXYZ(0, _v.x, _v.y, _v.z); pos.needsUpdate = true;
      item0("thread" + k).material.color.set(k === 0 && ck > 0 ? 0xff5a4f : 0x6f93ff);
      this.grow = this.grow || []; this.grow[k] = gr;
    });
    const drainT = exitHold && exitHold.si === si ? now() - exitHold.at : -1;   // leaving: the sources stop, the streams run out
    driveStreams(this.grow, vt, ck, drainT); show("streams", 1);
    if (beat === 2) { const k = sub(p[2], .42, .47) * (1 - sub(p[2], .8, .87)); if (k > 0) slowMo(k, SAMHEAD, .65 * ease(sub(p[2], .42, .87))); }   // CONTRADICTS: time stops around Sam
    env.samCore = .12; env.red = ck * .5 + .25 * sub(p[4], .05, .4); env.noCeil = 1; env.bloom = .45; env.holo = .6; env.rays = .2; env.lensGlow = .1 + .9 * sub(p[2], .58, .8) * (1 - sub(p[4], 0, .3));
  },
  draw(g, p, t) {
    caption(g, ["Everything Sam ever sent is tied to Sam.", "Then Sam moves SSO into phase 1. For free.", "Sam wrote the opposite on 12 November.", "You quote it back.", "Sam gives up SSO. Not the price."][beat], 1, beat === 0 ? 600 : 1000);   // narrow on the first beat: the top source sits beside the headline
    SOURCES.forEach((s, k) => { const top = at(NODEPOS[k]).y < 330; label3(s, NODEPOS[k], { font: "m", size: 22, color: "#c8d3f0", dx: top ? 34 : 0, dy: top ? 9 : 44, align: top ? "left" : "center", alpha: sub(p[0], k * .1 + .1, k * .1 + .4) * (1 - sub(p[2], 0, .3) * .6) }); });
    pLabel("samScope", "Sam Lee", SAMC, { font: "d", weight: 600, size: 32, dy: -128, alpha: sub(p[0], .2, .6) });
    bubble(g, "And SSO is in phase 1. That was always the deal.", SAMX, SAMY, SAMW, sub(p[1], .1, .25) * (1 - sub(p[2], 0, .15)), { size: 32, src: "Sam, in the meeting · 14:12", accent: "#ff6a5f" });
    const qa = sub(p[2], .1, .35) * (1 - sub(p[3], 0, .2)), la = sub(p[2], .4, .62) * (1 - sub(p[3], 0, .2)), slide = (1 - easeFlight(sub(p[2], .1, .42))) * 220;
    const h1 = bubble(g, "Ship without SSO, add it in phase 2.", 130 - slide, 800, 640, qa, { size: 30, src: "Telegram · 12 Nov, 18:42", accent: "#6f93ff" });
    bubble(g, "SSO was always in phase 1.", 1150 + slide, 800, 640, qa, { size: 30, src: "Sam, in the meeting · today 14:12", accent: "#ff6a5f" });
    if (la > 0) {   // the two quotes are linked by sparks flowing into a flickering red node, tagged like a system alert
      const cy = 800 + (h1 || 140) / 2, x0 = 770, x1 = 1150, mid = (x0 + x1) / 2, reach = out(la), tn = now();
      g.save(); g.globalAlpha = la;
      for (let k = 0; k < 44; k++) { const side = k % 2 ? 1 : -1, u = ((k * .618 + tn * .55) % 1), f = u * reach, xx = side < 0 ? lerp(x0, mid, f) : lerp(x1, mid, f), yy = cy + Math.sin(k * 7.3 + tn * 3) * 3 * (1 - f);
        g.fillStyle = `rgba(255,${110 + 80 * f | 0},${100 + 60 * f | 0},${.35 + .6 * f})`; g.beginPath(); g.arc(xx, yy, 1.3 + f * 1.4, 0, 7); g.fill(); }
      g.shadowColor = "#ff5a4f"; g.shadowBlur = 20; for (let k = 0; k < 14; k++) { const an = k * 2.4 + tn * 2, rr = 4 + (k % 5) * 2.2 * (1 + .3 * Math.sin(tn * 8 + k));
        g.fillStyle = k % 3 ? "#ff8a80" : "#ffe1dc"; g.beginPath(); g.arc(mid + Math.cos(an) * rr, cy + Math.sin(an) * rr * .6, 1.6, 0, 7); g.fill(); }
      g.restore();
      g.save(); g.globalAlpha = la; g.font = font("m", 600, 18); if ("letterSpacing" in g) g.letterSpacing = "4px";
      const tw = g.measureText("CONTRADICTS").width + 44; g.restore();
      const flick = (now() % 1.3) < .07 ? .6 : 1;   // under 1 flash a second, the same on any refresh rate
      g.save(); g.globalAlpha = la * flick; rrect(g, mid - tw / 2, cy - 82, tw, 46, 6); g.fillStyle = "rgba(40,8,10,.94)"; g.fill(); g.strokeStyle = "rgba(255,90,79,.55)"; g.lineWidth = 1.5; g.stroke(); g.restore();
      text(g, "CONTRADICTS", mid + 2, cy - 50, CARD.label("#ff9a90", { size: 18, weight: 600, align: "center", track: 4, alpha: la * flick }));
    }
    lens(g, 1100, 170, 700, [
      { t: "CONTRADICTS", size: 22, dim: true },
      { t: "Telegram · 12 Nov, 18:42", size: 32, w: 600 },
      { t: "Your rule: scope changes in writing", size: 22, dim: true },
    ], sub(p[2], .58, .8) * (1 - sub(p[4], 0, .25)));
    youSay(g, "On 12 November you wrote: ship without SSO, add it in phase 2. Happy to quote it there.", sub(p[3], .02, .6), sub(p[3], 0, .08) * (1 - sub(p[4], 0, .12)), t);
    bubble(g, "Fine. SSO goes to phase 2. But the price stays at $15,000.", SAMX, SAMY, SAMW, sub(p[4], .05, .2), { size: 32, src: "Sam · 14:15", accent: "#ff6a5f" });
  },
});

/* 6. Round 3: the deadline */
S.push({
  id: "friday", cloud: true, cloudThin: .6, clock: "14:24", title: "Round 3 · Friday", act: "Act II · In the meeting · 14:24",
  beats: [{ dur: 3.6, cam: [1.7, 1.6, 2.3, 0, 1.85, -.9] }, { dur: 3.6, cam: [3.6, 2.0, .4, -.6, 1.8, -2.6] }, { dur: 2.4, cam: [3.6, 2.0, .4, -.6, 1.8, -2.6] }, { dur: 4.8, cam: [3.6, 2.0, .4, -.6, 1.8, -2.6] }, { dur: 3, cam: [2.4, 1.8, 1.6, -.3, 1.6, -1.6] }],
  notes: [
    "Then the move the portrait predicted: decide by Friday, or we go elsewhere.",
    "Sam has set this Friday before. Three times.",
    "It's a habit, not a deadline.",
    "So you call it. Eighteen for phase one, SSO in phase two, signed today.",
    "And Sam folds: fine, send me the contract.",
  ],
  cues: [...GHOSTS.map((gh, k) => [1, .1 + k * .22, () => sfx.ghost()]), [2, .15, () => { sfx.freeze(); burst(timer.position, 40, { speed: .5, up: .2, grav: .3, color: 0x9aa6c4, life: 1.2, size: .03, spread: 1 }); }], [2, .22, () => sfx.ping()],
    ...Array.from({ length: 12 }, (_, i) => [3, i * .05, () => sfx.key()]), [4, .1, () => sfx.chord()]],
  update(p, t) {
    if (beat === 2 && !REDUCED) {   // "a habit, not a deadline": a slow push in on Sam (no zoom: the camera itself moves closer)
      const c = this.beats[2].cam, L0 = V(c[3], c[4], c[5]), e = easeFlight(sub(p[2], .05, 1));
      camOV = { p: V(c[0], c[1], c[2]).lerp(L0, .16 * e), l: L0, roll: 0, fov: 40 };
    }
    samPose(p[4] > 0 ? "fold" : "press"); if (p[4] > 0 && p[4] < .55) samFocus(1);
    show("you", .5); show("sam", 1); shellAll(t, .25);
    const frozen = p[2] > .15, red = sub(p[0], 0, .3) * (1 - sub(p[2], .1, .5));
    env.red = red * (1 + (frozen ? 0 : Math.sin(t * 7) * .15)); env.light = .55 + .45 * sub(p[2], .1, .6); env.tension = red; env.cone = .16 + .08 * red;
    show("timer", sub(p[0], 0, .2) * (1 - sub(p[4], 0, .5) * .7)); env.lensGlow = .1 + .9 * sub(p[2], .2, .45) * (1 - sub(p[4], 0, .3));
    GHOSTS.forEach((gh, k) => { const a = sub(p[1], .1 + k * .22, .4 + k * .22) * (1 - sub(p[4], 0, .5)); item0("ghost" + k).position.copy(GHOSTPOS[k]).z -= (1 - out(sub(p[1], .1 + k * .22, .4 + k * .22))) * 3; show("ghost" + k, a * .9); });
    const remain = 47 * 3600 + 59 * 60 + 12 - (frozen ? 9 * 60 + 41 : Math.min(9 * 60 + 41, (p[0] * 3.6 + p[1] * 3.6) * 75));
    const hh = Math.floor(remain / 3600), mm = Math.floor(remain % 3600 / 60), ss = Math.floor(remain % 60);
    const str = `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
    const key = str + frozen;
    if (key !== this.k) { this.k = key; const x = timerC.x; x.clearRect(0, 0, 1200, 340);
      // the digits are particles now; the plate keeps only the caption and two corner brackets
      x.strokeStyle = frozen ? "rgba(122,130,160,.8)" : "rgba(255,106,95,.9)"; x.lineWidth = 4;
      x.beginPath(); x.moveTo(40, 80); x.lineTo(40, 30); x.lineTo(90, 30); x.moveTo(1160, 210); x.lineTo(1160, 260); x.lineTo(1110, 260); x.stroke();
      text(x, (frozen ? "PAUSED · " : "") + "UNTIL FRIDAY 18:00", 600, 312, { font: "m", size: 32, align: "center", color: frozen ? "#9aa3b8" : "#ff9a90", track: 6 }); timerC.t.needsUpdate = true; }
    timerTarget(str); const tdt = Math.min(.05, t - (this.tLast ?? t)); this.tLast = t; driveTimer(tdt || 1 / 60, frozen, t);
    timer.material.color.setScalar(frozen ? 1 : 1.8);
    if (beat === 2) { const k = sub(p[2], .15, .22) * (1 - sub(p[2], .86, .96)); if (k > 0) slowMo(k, timer.position, -.55 * ease(sub(p[2], .15, .96))); }   // the clock stops, and so does everything else
    const sec = Math.floor(t * 1.25); if (!frozen && p[0] > .05 && sec !== this.sec) { this.sec = sec; sfx.clock(); }
  },
  draw(g, p, t) {
    caption(g, ["Then the deadline.", "You've heard this Friday three times.", "It's a habit, not a deadline.", "You call it.", "Sam folds."][beat], 1, 1000);
    bubble(g, "Decide by Friday, or we sign with another studio.", SAMX, SAMY, SAMW, sub(p[0], .1, .25) * (1 - sub(p[1], 0, .2)), { size: 32, src: "Sam, in the meeting · 14:24", accent: "#ff6a5f" });
    lens(g, 120, 196, 640, [
      { t: "SAME DEADLINE, 4TH TIME", size: 22, dim: true },
      { t: "First set 14 Oct · Telegram", size: 32, w: 600 },
      { t: "Sam reopens points near deadlines · 3 of 4", size: 22, dim: true },
    ], sub(p[2], .2, .45) * (1 - sub(p[4], 0, .3)));
    youSay(g, "You've set this same Friday three times. Let's not wait: $18,000 for phase 1, SSO in phase 2, signed today.", sub(p[3], .02, .65), sub(p[3], 0, .08) * (1 - sub(p[4], 0, .12)), t);
    bubble(g, "…Fine. Send me the contract.", SAMX, SAMY, SAMW, sub(p[4], .05, .2), { size: 34, src: "Sam · 14:31", accent: "#5ef0cd" });
  },
});

/* 8. The result */
S.push({
  id: "result", clock: "14:38", title: "Contract sent", act: "Act III · After the meeting",
  beats: [{ dur: 2.8, cam: [2.7, 2.9, 3.1, 0, .9, -.2] }, { dur: 2.6, cam: [0, 3.2, 3.3, 0, .85, -.4] }],
  notes: [
    "Fourteen thirty-eight. Contract sent: eighteen for phase one, SSO in phase two. Now it's Sam's move.",
    "Without the receipts: fifteen, and SSO for free. Same meeting. The difference is what you could see.",
  ],
  cues: [[0, .5, () => { sfx.land(); burst(V(0, TOP + .01, 0), 26, { speed: .35, up: .5, grav: -.05, color: 0x9ab4ff, life: 1.6, size: .02 }); burst(V(0, TOP + .01, 0), 180, { speed: 1.4, up: .25, grav: 2, color: 0x9ab4ff, life: 1.8, size: .035, spread: .5 }); }], [0, .62, () => sfx.chord()], [1, .4, () => sfx.blip(784)]],
  update(p, t) {
    samPose("fold");
    show("you", 1); show("sam", 1); shellAll(t, .4); env.light = 1; env.bloom = .45; env.cone = .22;
    const k = sub(p[0], 0, .55);
    contract.position.set(0, lerp(2.5, TOP + .004, out(k)), lerp(-.6, 0, out(k)));
    contract.rotation.set(lerp(-.2, -Math.PI / 2, out(k)), Math.sin(k * 5) * (1 - k) * .3, lerp(.6, .08, out(k)));
    show("contract", sub(p[0], 0, .15));
    // the card assembles from its own particles on the way down; the crisp card only fades in after it lands
    if (!cardPC) cardPC = makeCardPC();
    cardPC.material.uniforms.uK.value = out(sub(p[0], 0, .5)); cardPC.material.uniforms.uTime.value = t;
    cardPC.material.userData.base = 1 - .75 * sub(p[0], .58, .9); contract.material.userData.base = sub(p[0], .5, .75);
    show("pshock", drivePShock(now(), 1.6) > 0 ? 1 : 0);
  },
  draw(g, p) {
    caption(g, "Contract sent at 14:38.", 1);
    let a = sub(p[0], .5, .8) * (1 - sub(p[1], 0, .3));
    if (a > 0) {
      panel(g, 120, 820, 1100, 150, a);
      text(g, "PHASE 1 · CORE APP", 160, 872, CARD.label("#8fa8ff", { alpha: a })); text(g, "$18,000 fixed", 160, 932, CARD.title({ size: 44, alpha: a }));
      text(g, "PHASE 2 · SSO", 700, 872, CARD.label("#8fa8ff", { alpha: a })); text(g, "$22,000", 700, 932, CARD.title({ size: 44, alpha: a }));
    }
    a = sub(p[1], .1, .4);
    if (a > 0) {
      // the two endings flank the contract (it stays visible in the middle, next to the numbers it explains)
      panel(g, 120, 640, 560, 330, a, "rgba(124,132,153,.6)");
      text(g, "WITHOUT THE RECEIPTS", 160, 700, CARD.label(C.dim, { alpha: a }));
      text(g, "$15,000", 160, 790, CARD.title({ size: 72, color: "#8a91a6", alpha: a }));
      para(g, "SSO for free, decided under a Friday deadline", 160, 856, 480, CARD.note({ size: 22, alpha: a }));
      const b = sub(p[1], .35, .65), n = Math.round(lerp(15000, 18000, out(sub(p[1], .35, .8))));
      panel(g, 1240, 640, 560, 330, b);
      text(g, "WITH BULLSHIFT", 1280, 700, CARD.label("#8fa8ff", { alpha: b }));
      text(g, "$" + n.toLocaleString("en-US"), 1280, 790, CARD.title({ size: 72, alpha: b }));
      para(g, "SSO paid in phase 2 · contract out the same day", 1280, 856, 480, CARD.note({ size: 22, color: "#c8d3f0", alpha: b }));
    }
  },
});

/* ---------- particle type on the overlay: words and numbers drawn as fine dots ---------- */
const GLYPHS = new Map(), glyphCan = document.createElement("canvas"), glyphX = glyphCan.getContext("2d", { willReadFrequently: true });
function glyphPts(str, f, step = 3) {   // dot positions for a string, relative to its left baseline; cached
  const key = f + "|" + step + "|" + str; if (GLYPHS.has(key)) return GLYPHS.get(key);
  glyphX.font = f; const m = glyphX.measureText(str), w = Math.ceil(m.width) + 8, asc = Math.ceil(m.actualBoundingBoxAscent || 120) + 6, dsc = Math.ceil(m.actualBoundingBoxDescent || 30) + 6, h = asc + dsc;
  glyphCan.width = w; glyphCan.height = h; glyphX.font = f; glyphX.fillStyle = "#fff"; glyphX.fillText(str, 4, asc);
  const img = glyphX.getImageData(0, 0, w, h).data, pts = [];
  for (let y = 0; y < h; y += step) for (let x = 0; x < w; x += step) if (img[(y * w + x) * 4 + 3] > 110) pts.push(x - 4, y - asc);
  const out3 = { pts: new Float32Array(pts), n: pts.length / 2, w: m.width }; GLYPHS.set(key, out3); return out3;
}
const PJ = (() => { const r = rng(404), a = new Float32Array(8192 * 3); for (let i = 0; i < a.length; i++) a[i] = r(); return a; })();   // a fixed random table
const DOTSPR = new Map();
function dotSprite(color) {   // a small soft round dot in a given colour, cached
  let c = DOTSPR.get(color); if (c) return c;
  c = document.createElement("canvas"); c.width = c.height = 16; const x = c.getContext("2d"), gr = x.createRadialGradient(8, 8, 0, 8, 8, 8);
  x.fillStyle = color; x.fillRect(0, 0, 1, 1); const d = x.getImageData(0, 0, 1, 1).data; x.clearRect(0, 0, 1, 1); const rgb = `${d[0]},${d[1]},${d[2]}`;
  gr.addColorStop(0, `rgba(${rgb},1)`); gr.addColorStop(.45, `rgba(${rgb},.85)`); gr.addColorStop(1, `rgba(${rgb},0)`); x.fillStyle = gr; x.fillRect(0, 0, 16, 16);
  DOTSPR.set(color, c); return c;
}
class PText {   // a string made of particles; when the string changes, the particles flow into the new one
  constructor(n, f, step = 3) { this.n = n; this.f = f; this.step = step; this.P = new Float32Array(n * 2); this.T = new Float32Array(n * 2); this.str = null; this.w = 0;
    for (let i = 0; i < n; i++) { this.P[i * 2] = (PJ[i * 3] - .5) * 900; this.P[i * 2 + 1] = (PJ[i * 3 + 1] - .5) * 500; } }
  set(str) { if (str === this.str) return; this.str = str; const G = glyphPts(str, this.f, this.step); this.w = G.w; this.dens = Math.min(1, G.n / this.n * 1.6);
    for (let i = 0; i < this.n; i++) { const k = Math.floor(i / this.n * G.n) * 2; this.T[i * 2] = G.pts[k] + (PJ[i * 3 + 2] - .5) * this.step * .6; this.T[i * 2 + 1] = G.pts[k + 1]; } }
  draw(g, x, y, a, color, dt, o = {}) {   // o.align: "left" | "center" | "right"; o.size: dot size
    if (a <= .005 || this.str === null) return; const k = o.snap ? 1 : 1 - Math.exp(-dt * (o.speed || 9)), ox = o.align === "center" ? -this.w / 2 : o.align === "right" ? -this.w : 0, sz = o.size || 2.2, tt = now();
    const spr = o.soft ? dotSprite(color) : null, vb = o.vblur || 0;
    g.save(); g.fillStyle = color; g.globalAlpha = a * (.75 + .25 * (this.dens || 1)) * (1 - .8 * vb);
    for (let i = 0; i < this.n; i++) { const i2 = i * 2; this.P[i2] += (this.T[i2] - this.P[i2]) * k; this.P[i2 + 1] += (this.T[i2 + 1] - this.P[i2 + 1]) * k;
      const j = Math.sin(tt * 3 + i) * .35;
      if (spr) g.drawImage(spr, x + ox + this.P[i2] + j - sz * 1.2, y + this.P[i2 + 1] - sz * 1.2, sz * 2.4, sz * 2.4);
      else if (vb > 0) { const hh = sz + vb * 70, w2 = sz * .7; g.fillRect(x + ox + this.P[i2] + j - w2 / 2, y + this.P[i2 + 1] - hh / 2 + (PJ[(i % 8000) * 3] - .5) * vb * 60, w2, hh); }
      else g.fillRect(x + ox + this.P[i2] + j - sz / 2, y + this.P[i2 + 1] - sz / 2, sz, sz); }
    g.restore();
  }
}
/* every free text in the scene (labels, counters, legends; not captions, cards or subtitles) is made of particles, with one rule:
   it gathers from a loose cloud when it appears, flows into a new value when it changes, and drifts apart as it goes,
   including when its beat or scene ends (ptxtFlush keeps it scattering where it stood). */
const PTX = new Map(); let PTX_FRAME = 0;
function ptxtScatter(L) { L.out = true; const pt = L.pt; for (let i = 0; i < pt.n; i++) { pt.T[i * 2] += (PJ[i * 3 + 2] - .5) * 260; pt.T[i * 2 + 1] += (PJ[i * 3] - .5) * 140 - 40; } }
function ptxt(key, s, x, y, o = {}) {
  const a = (o.alpha ?? 1) * g.globalAlpha, tt = now(), size = o.size || 32, step = size >= 60 ? 3 : 2, f = font(o.font || "b", o.weight || 400, size);
  let L = PTX.get(key);
  if (!L || L.f !== f) { const G = glyphPts(s, f, step); L = { pt: new PText(Math.max(140, Math.min(950, Math.round(G.n * .8))), f, step), f, a: 0, t: -9, out: false }; /* ~0.8 particles per glyph dot: as readable, half the draws */ PTX.set(key, L); }
  const dt = Math.min(.05, Math.max(0, tt - L.t)), fresh = tt - L.t > .25; L.t = tt; L.seen = PTX_FRAME;
  const pt = L.pt, n = pt.n;
  if (a > .02 && (fresh || pt.str === null || L.a <= .02)) {   // appear: a loose cloud gathers into the word
    pt.str = null; pt.set(s); L.out = false;
    for (let i = 0; i < n; i++) { pt.P[i * 2] = pt.T[i * 2] + (PJ[i * 3] - .5) * 300; pt.P[i * 2 + 1] = pt.T[i * 2 + 1] + (PJ[i * 3 + 1] - .5) * 170 - 50; }
  } else if (!L.out && a < L.a - .002) ptxtScatter(L);                     // fading: drift apart
  else if (L.out && a > L.a + .002) { pt.str = null; pt.set(s); L.out = false; }   // back mid-scatter: gather again
  else if (!L.out && s !== pt.str) {                                       // a live value
    const G = glyphPts(s, f, step);
    if (G.n * .8 > pt.n * 1.05) {   // a longer string than the particles allow: grow, keeping where the old ones are
      const np = new PText(Math.min(1400, Math.round(G.n * 1.0)), f, step);
      for (let i = 0; i < np.n; i++) { const j = i % pt.n; np.P[i * 2] = pt.P[j * 2]; np.P[i * 2 + 1] = pt.P[j * 2 + 1]; }
      L.pt = np;
    }
    const reshaped = (L.pt.str || "").length !== s.length;
    L.chg = tt; L.tick = true; L.pt.set(s);   // a new value of the same shape ticks over like a counter (flowing would reshuffle the whole word)
    if (reshaped) {   // a different word, not a new value: it gathers again from a small cloud, like an appearance
      L.tick = false; const q2 = L.pt; for (let i = 0; i < q2.n; i++) { q2.P[i * 2] = q2.T[i * 2] + (PJ[i * 3] - .5) * 140; q2.P[i * 2 + 1] = q2.T[i * 2 + 1] + (PJ[i * 3 + 1] - .5) * 80 - 20; }
    }
  }
  L.a = a; L.x = x; L.y = y; L.color = o.color || "#eef2fb"; L.align = o.align || "left"; L.dot = step === 3 ? 2.6 : 1.9;
  const ticking = !!L.tick; L.tick = false;
  L.pt.draw(g, x, y, a, L.color, dt, { align: L.align, size: L.dot, speed: L.out ? 2.2 : 5, soft: true, snap: ticking && !L.out });
}
function ptxtFlush() {   // texts that were not drawn this frame leave the same way, where they stood
  const tt = now();
  for (const L of PTX.values()) {
    if (L.seen === PTX_FRAME || L.a <= .02) continue;
    const dt = Math.min(.05, Math.max(0, tt - L.t)); L.t = tt;
    if (!L.out) ptxtScatter(L);
    L.a *= Math.exp(-dt * 3.2);
    L.pt.draw(g, L.x, L.y, L.a, L.color, dt, { align: L.align, size: L.dot, speed: 2.2, soft: true });
  }
}
function pLabel(key, s, v, o = {}) { const q = at(v); if (q.ok) ptxt("pl:" + key, s, q.x + (o.dx || 0), q.y + (o.dy || 0), { align: "center", ...o }); return q; }
/* the burst cloud: screen position and size of every particle, so the doubts can be built out of the very same points */
const CLOUD_N = 4 * 900, CLOUD = new Float32Array(CLOUD_N * 3), CLOUD_HELD = new Uint8Array(CLOUD_N), CLOUD_HELD_NEXT = new Uint8Array(CLOUD_N), CLOUD_WORDS = 16;   // a held point is out in a word right now
{ const r = rng(321); for (let i = 0; i < CLOUD_N; i++) CLOUD.set([r() * 1920, 300 + r() * 700, 2 + r() * 6], i * 3); }   // a sensible cloud even when a step is opened directly
const SOFT_DOT = (() => { const c = document.createElement("canvas"); c.width = c.height = 64; const x = c.getContext("2d"), gr = x.createRadialGradient(32, 32, 0, 32, 32, 32);
  gr.addColorStop(0, "rgba(240,244,255,1)"); gr.addColorStop(.22, "rgba(225,232,250,.75)"); gr.addColorStop(.55, "rgba(190,205,240,.18)"); gr.addColorStop(1, "rgba(190,205,240,0)"); x.fillStyle = gr; x.fillRect(0, 0, 64, 64); return c; })();
const SOFT_DOT_TEAL = (() => { const c = document.createElement("canvas"); c.width = c.height = 64; const x = c.getContext("2d"), gr = x.createRadialGradient(32, 32, 0, 32, 32, 32);
  gr.addColorStop(0, "rgba(200,255,240,1)"); gr.addColorStop(.22, "rgba(94,240,205,.75)"); gr.addColorStop(.55, "rgba(94,240,205,.16)"); gr.addColorStop(1, "rgba(94,240,205,0)"); x.fillStyle = gr; x.fillRect(0, 0, 64, 64); return c; })();
PText.prototype.burst = function (g, x, y, e, a, tt, o = {}) {   // the digits blow apart toward the viewer: a fast burst that slows to a drift; near specks grow big and soft
  if (this.str === null) return; const ox = o.align === "right" ? -this.w : o.align === "center" ? -this.w / 2 : 0, cx = x + ox + this.w / 2, cy = y + (o.cy ?? -68);
  const go = 1 - Math.pow(1 - e, 3), seed = o.seed || 0;
  g.save(); g.globalCompositeOperation = "lighter";
  for (let i = 0; i < this.n; i++) { const i2 = i * 2, j = (i + seed) * 3 % 24000, r1 = PJ[j], r2 = PJ[j + 1], r3 = PJ[j + 2];
    const px = x + ox + this.P[i2] - cx, py = y + this.P[i2 + 1] - cy, an = Math.atan2(py, px) + (r1 - .5) * 1.4, sp = 140 + r2 * 520;
    const depth = 1 + go * (.6 + r3 * 2.8);   // how far it comes toward you
    const dx = (px + Math.cos(an) * sp * go) * depth + Math.sin(tt * .7 + r1 * 40) * 14 * go, dy = (py + Math.sin(an) * sp * go * .75) * depth + Math.cos(tt * .6 + r2 * 40) * 10 * go - go * 30 * r3;
    const sz = 2.2 + go * (2 + r3 * r3 * 26), al = a * (e < .08 ? 1 : lerp(1, .32, Math.min(1, (e - .08) / .7))) * Math.min(1, 9 / sz);
    if (o.base !== undefined) { const c = (o.base + i) * 3; CLOUD[c] = cx + dx; CLOUD[c + 1] = cy + dy; CLOUD[c + 2] = sz; if (CLOUD_HELD[o.base + i]) continue; }   // out in a word: it is drawn there
    if (al < .01) continue; g.globalAlpha = al; g.drawImage(SOFT_DOT, cx + dx - sz, cy + dy - sz, sz * 2, sz * 2); }
  g.restore();
};
function particleCluster(g, cx, cy, r, n, color, a, tt, o = {}) {   // a glowing knot of particles (the dot)
  g.save(); g.fillStyle = color; g.shadowColor = color; g.shadowBlur = o.glow ?? 10;
  for (let i = 0; i < n; i++) { const u = Math.sqrt(PJ[i * 3]) * r, an = PJ[i * 3 + 1] * 6.283 + tt * (o.spin || .6) * (PJ[i * 3 + 2] - .5), sz = 1.4 + PJ[i * 3 + 2] * 2;
    g.globalAlpha = a * (.55 + .45 * Math.sin(tt * 6 + i)); g.fillRect(cx + Math.cos(an) * u - sz / 2, cy + Math.sin(an) * u * .95 - sz / 2, sz, sz); }
  g.restore();
}
function dottedRing(g, cx, cy, r, color, a, n = 90) {
  g.save(); g.fillStyle = color; g.globalAlpha = a; for (let i = 0; i < n; i++) { const an = i / n * 6.283; g.fillRect(cx + Math.cos(an) * r - 1, cy + Math.sin(an) * r - 1, 2, 2); } g.restore();
}

/* 9. After the call: silence, doubt, then Sam writes and everything calms down */
const REPLIES = ["Yes, once phase 1 budget is signed", "Let's book a scope call this week", "Phase 2 needs the CFO's OK first", "I'll send the timeline by Friday"];
const W_FPS = 10, W_REAL = 10, W_R = .78, W_TOTAL = 2 * 3600 + 12 * 60, W_HOLD = .8, W_RUN0 = 2.4;   // 10 real seconds, then each tick W_R times the last
const W_RMAX = 4000, W_TC = (1 - 1 / W_RMAX) / (1 - W_R), W_SC = W_REAL + Math.log(1 / W_RMAX) / Math.log(W_R);   // the geometric run tops out at W_RMAX s/s (at W_TC s, second W_SC), then races flat out
const W_ACC = W_TC + (W_TOTAL - W_SC) / W_RMAX, WAIT_D = W_RUN0 + W_REAL + W_ACC + W_HOLD + 1.2, WAIT_IN = 1.6 / WAIT_D, RUN_IN = W_RUN0 / WAIT_D, W_END = (W_RUN0 + W_REAL + W_ACC + W_HOLD) / WAIT_D;   // shows, starts, real seconds for 6 s, then builds to 2:12:00 and breaks   // the counter shows after the transition, holds on "1 MIN" for 2 s, then runs   // the counter waits until the camera has arrived and the scene has settled
function waitSecs(tau) {   // tau: seconds since the clock started. Real seconds up to 10, then a geometric run (tick n lasts W_R^n s) up to a top speed, then flat out to 2:12:00 and a hard stop
  if (tau <= W_REAL) return Math.floor(tau);
  const t1 = tau - W_REAL;
  if (t1 < W_TC) return Math.min(W_TOTAL, W_REAL + Math.floor(Math.log(1 - t1 * (1 - W_R)) / Math.log(W_R)));
  return Math.min(W_TOTAL, Math.floor(W_SC + (t1 - W_TC) * W_RMAX));
}
function waitRate(tau) { if (tau <= W_REAL) return 1; const t1 = tau - W_REAL; return t1 < W_TC ? 1 / (1 - t1 * (1 - W_R)) : W_RMAX; }   // seconds counted per real second right now
const waitStr = sec => { const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s2 = sec % 60; return h + ":" + String(m).padStart(2, "0") + ":" + String(s2).padStart(2, "0"); };
const W_SLOTS = 7, W_PER = 510, waitDig = Array.from({ length: W_SLOTS }, () => new PText(W_PER, "", 3)), waitDigAt = Array(W_SLOTS).fill(-9), waitDigPrev = Array(W_SLOTS).fill(-9), waitUnit = new PText(900, "", 2), waitLabel = new PText(1100, "", 2);
/* the doubt: slow enough to read at first, then faster and faster */
const DOUBT_TEXT = ["So… how did it go?", "Was $18,000 too firm?", "Maybe the hints were wrong.", "Did the app miss something?", "“Another studio”… was that real?",
  "Should I just call Sam?", "Did I talk too much?", "Was the SSO point too harsh?", "Maybe I should have given 10%.", "Why no reply?", "Is the deal off?",
  "Did the CFO say no?", "Should I follow up?", "Too soon to write?", "Did I miss a signal?", "Was the lens right?", "What if they walk?",
  "Should have just agreed.", "Two hours. Nothing.", "Did I lose them?", "Call? Text? Wait?", "Maybe $16k was fine.", "What did I miss?", "Why is it so quiet?",
  "Should I lower it?", "Was it the tone?", "Are they talking to others?", "Did I push too hard?", "Was I rude?", "Too greedy?", "Did I say too much?",
  "Read receipts?", "Are they mad?", "Is it the price?", "Is it me?", "Should I send the deck again?", "Did they forget?", "Busy, or gone?",
  "Wait one more hour?", "Did I oversell?", "Was the timeline wrong?", "They seemed fine…", "Or did they?", "Check Telegram again.", "Nothing.",
  "Still nothing.", "Maybe tomorrow.", "Did legal see it?", "Did I sound desperate?", "Should I offer a discount?", "What would they want?",
  "Did I forget a promise?", "Was it the Friday thing?", "Am I overthinking?", "Probably.", "But what if…", "Refresh.", "Refresh again."];
const DOUBT_DUR = 17;   // includes a 2 s pause before the first thought
/* one after another, never in bursts: a 2 s pause, a few to read, acceleration, then an endless stream at full speed */
const DOUBT_FLOOR = .033;
const DOUBTS = (() => { const r = rng(77), out2 = []; let t0 = 1.0, gap = 1.25, i = 0;
  while (gap > DOUBT_FLOOR) {
    const ang = r() * Math.PI * 2, rad = .35 + r() * .65, k = out2.length;
    out2.push({ s: DOUBT_TEXT[i++ % DOUBT_TEXT.length], dx: Math.cos(ang) * rad, dy: Math.sin(ang) * rad * .7, t0, a: r() * 6, rot: (r() - .5) * .5, life: k < 4 ? 5.2 : k < 12 ? 3 : 1.5 + r() * .6, k });
    gap = k < 3 ? 1.25 : k === 3 ? .9 : gap * .7; t0 += gap; }
  return out2; })();
const DOUBT_TF = DOUBTS[DOUBTS.length - 1].t0 + DOUBT_FLOOR;
function doubtAt(j) {   // the endless part of the stream, generated on demand
  const r = rng(j * 7919 + 13), ang = r() * Math.PI * 2, rad = .35 + r() * .65;
  return { s: DOUBT_TEXT[Math.floor(r() * DOUBT_TEXT.length)], dx: Math.cos(ang) * rad, dy: Math.sin(ang) * rad * .7, t0: DOUBT_TF + j * DOUBT_FLOOR, a: r() * 6, rot: (r() - .5) * .5, life: 1.3 + r() * .6, k: 999 };
}
const ATOMS = (() => { const r = rng(5), a = []; for (let i = 0; i < 140; i++) a.push({ ang: r() * Math.PI * 2, rad: 60 + Math.pow(r(), .6) * 360, spin: (r() - .5) * 2.4, sz: 2.8 + r() * 3.6, d: r() * .2 }); return a; })();
S.push({
  id: "reply", cloud: true, still: [0, 1, 2], clock: "14:40", title: "After the meeting", act: "Act III · After the meeting",
  beats: [{ dur: WAIT_D, cam: POV }, { dur: DOUBT_DUR, cam: POV }, { dur: 4.5, cam: POV }, { dur: 3.6, cam: POV }, { dur: 3.4, cam: POV }, { dur: 3.2, cam: POV }, { dur: 3, cam: POV }, { dur: 3.8, cam: POV }],
  notes: [
    "(Quietly.) The meeting is over. And then: nothing. An hour. Two.",
    "You know this feeling. Was I too firm? Should I just call?\n(Say two, then stop and let them pile up.)",
    "(Silence. Let the sphere form.) Keep calm. Bullshift stays with you after the meeting.",
    "Then Sam writes: can we start phase two next week?",
    "One press. Four replies, in your own tone, built from what you agreed.",
    "Sent. Phone never left your pocket.",
    "Sam: let's go over the work plan on Friday. Bullshift spots the commitment.",
    "You confirm, and it's in your calendar. Nothing happens without your yes.",
  ],
  cues: [[0, WAIT_IN, () => sfx.clock()],
    [0, W_END, () => sfx.clockBurst()], [2, .3, () => sfx.implode()],
    [3, 0, () => sfx.surface()], [3, .05, () => sfx.notify()], [3, .3, () => sfx.rebuild()], [3, .75, () => sfx.chord()], [3, .88, () => sfx.ping()], ...[0, 1, 2, 3].map(i => [4, i * .07 + .05, () => sfx.key()]), [4, .82, () => sfx.press()], [5, 0, () => sfx.sent()], [6, .05, () => sfx.notify()], [7, .2, () => { sfx.blip(784); sfx.blip(1175, .12); }], [7, .5, () => sfx.chord()]],
  update(p, t) {
    show("sam", 0); shellAll(t, .1);
    if (beat === 1) this.tb1 = now() - beatAt;
    const tb = p[1] * DOUBT_DUR, shown = DOUBTS.filter(d => tb >= d.t0).length;
    /* the hits for the words are played in draw(), where the endless part of the stream is known too */
    const calm = beat >= 4 ? 1 : beat === 3 ? sub(p[3], .25, .85) : 0;
    const el1 = beat === 1 ? now() - beatAt : 0;
    const doubt = beat === 1 ? sub(el1, 1.5, 8) : beat === 0 ? sub(p[0], .5, 1) * .3 : beat === 2 ? 1 : beat === 3 ? 1 - calm : 0;
    env.calm = calm; env.agit = (.3 + .7 * doubt) * (1 - calm);
    // (no sustained shake under the doubts: the words carry the unrest) env.desat = (.45 + .4 * doubt) * (1 - calm);
    env.light = lerp(.4, .85, calm); env.cone = lerp(.06, .22, calm); env.vig = lerp(1, .7, calm); env.bloom = lerp(.5, 1.1, calm); env.dof = 1; env.drone = lerp(.5, 1, calm);
  },
  draw(g, p, t) {
    caption(g, beat >= 7 ? "The next meeting is already in your calendar." : beat === 6 ? "Deal." : beat >= 5 ? "Sent. The phone stayed in your pocket." : beat === 4 ? "Four replies, built from what you agreed." : beat === 3 ? "Then Sam writes." : beat === 2 ? "Keep calm. Bullshift stays with you after the meeting." : beat === 1 ? "And the doubt starts." : "The meeting is over. Then, silence.", beat === 2 ? sub(p[2], .35, .55) : 1, beat >= 3 ? 640 : 900);
    const CX = W / 2, CY = 560;
    // the wait, in particles: minute by minute, then the hours blur, settling on 2:12 (Sam writes at 16:52)
    const elB = beat >= 1 ? now() - beatAt : 0;
    if (beat === 0) CLOUD_HELD.fill(0);
    if (beat <= 2) {   // the cloud lives through the doubt; on the next step it pours into the centre (drawn there)
      if (!waitUnit.f) { const fd = font("m", 600, 150); waitDig.forEach(d => d.f = fd); waitUnit.f = font("m", 400, 18); waitLabel.f = font("m", 400, 20); }
      const tau = beat === 0 ? Math.max(0, (p[0] - RUN_IN) * WAIT_D) : 1e9, rate = beat === 0 && waitSecs(tau) < W_TOTAL ? waitRate(tau) : 0;
      // the shown number changes at most W_FPS times a second, so every value can be read; it jumps further instead
      let secs = beat === 0 ? (rate > W_FPS ? waitSecs(Math.floor(tau * W_FPS) / W_FPS) : waitSecs(tau)) : W_TOTAL;
      // at full speed every update is the same jump (e.g. +400 s), which would freeze the last digit; while the seconds are a blur anyway, show a different second each update
      if (beat === 0 && rate > 60 && secs < W_TOTAL) { const k = Math.floor(tau * W_FPS); secs = Math.min(W_TOTAL - 1, secs - (secs % 60) + (k * 37 + 11) % 60); }
      // a tick for every second while the ear can follow (under 8 a second); faster, race() keeps ticking and the Shepard rise takes over
      const tickKey = rate < 8 ? secs : -1;
      if (beat === 0 && rate >= 1 && p[0] < W_END) race(rate);
      if (tickKey !== this.wIdx) { if (this.wIdx !== undefined && beat === 0 && tickKey >= 0) sfx.clock(); this.wIdx = tickKey; }
      // the moment it reaches 2:12 it blows apart; the cloud drifts until the words form.
      // the burst runs on its own clock, so skipping ahead never makes the cloud just appear: it plays out from wherever it was
      if (beat === 0) { if (p[0] >= W_END) { if (this.bAt == null) this.bAt = now() - (p[0] - W_END) * this.beats[0].dur; } else this.bAt = null; }
      else if (this.bAt == null) { this.bAt = now(); sfx.clockBurst(); }
      this.burstE = this.bAt == null ? 0 : sub(now() - this.bAt, 0, 1.3);
      const a = beat === 0 ? sub(p[0], WAIT_IN, WAIT_IN + .06) : beat === 2 ? 0 : 1, burstE = this.burstE ?? 0, str = waitStr(secs), dt = 1 / 60, tn = now(), beatPulse = secs === W_TOTAL ? Math.exp(-((t * 1.5) % 1) * 7) : 0;
      // "h:mm" in four slots, like the Friday countdown: each slot owns its particles; a slot that changes quickly snaps instead of flying
      glyphX.font = waitDig[0].f; const cw = glyphX.measureText("0").width, x0 = CX - W_SLOTS / 2 * cw;
      for (let s2 = 0; s2 < W_SLOTS; s2++) { const ch = str[s2], d = waitDig[s2];
        if (ch !== d.str) { waitDigPrev[s2] = waitDigAt[s2]; waitDigAt[s2] = tn; d.set(ch); }
        if (burstE > 0) { d.burst(g, x0 + s2 * cw, CY + 6, burstE, a, t, { seed: s2 * 977, base: s2 * W_PER }); continue; }   // the clock blows apart toward you; the doubts form out of it
        const dop = { size: 2.5 + beatPulse * .8, speed: 12, snap: waitDigAt[s2] - waitDigPrev[s2] < .3 }, da = a * (s2 === 1 || s2 === 4 ? .8 : 1);
        d.draw(g, x0 + s2 * cw, CY + 6, da, "#e9ecf3", dt, dop); }   // crisp digits, no blur: the ticking alone carries the speed
    }
    // the thoughts fly out of the viewer and away into the screen, toward the dot
    if (beat === 1 || beat === 2) {
      // beat 1 runs on real time so the stream keeps going while the speaker talks; after "next" nothing new spawns and the rest fly out
      const el = now() - beatAt, tb = beat === 1 ? el : (this.tb1 || 0) + el, spawnEnd = beat === 1 ? Infinity : (this.tb1 || 0), endFade = 1;
      // one hit per word that appears, the scripted ones and the endless stream alike (only while the stream runs, not on the way out)
      if (beat === 1) { const n = DOUBTS.filter(d => d.t0 <= tb).length + (tb > DOUBT_TF ? Math.floor((tb - DOUBT_TF) / DOUBT_FLOOR) + 1 : 0);
        if (this.hitN != null && n > this.hitN && el > .05) doubtHit(Math.min(3, n - this.hitN)); this.hitN = n; } else this.hitN = null;
      const live = [];
      for (const d of DOUBTS) { const age = tb - d.t0; if (d.t0 <= spawnEnd && age >= 0 && age < d.life + (beat === 1 && d.cN ? 1.1 : 0)) live.push([d, age]); }
      if (tb > DOUBT_TF) for (let j = Math.max(0, Math.floor((tb - 2 - DOUBT_TF) / DOUBT_FLOOR)), jm = Math.floor((Math.min(tb, spawnEnd) - DOUBT_TF) / DOUBT_FLOOR); j <= jm; j++) {
        const d = doubtAt(j), age = tb - d.t0; if (age >= 0 && age < d.life) live.push([d, age]); }
      live.sort((A, B) => (B[1] / B[0].life) - (A[1] / A[0].life));   // far ones first, near ones on top
      // the first thoughts take their points from the clock's cloud, in order, until it is used up
      // the first thoughts borrow their points from the clock's cloud and give them back when they fall apart
      if (beat === 1) { let off = 0; for (const d of DOUBTS) { if (d.k >= CLOUD_WORDS) break; const n = Math.min(CLOUD_N, glyphPts(d.s, font("b", 400, 40), d.k < 6 ? 2 : d.k < 14 ? 3 : d.k < 999 ? 5 : 6).n); d.cOff = off % CLOUD_N; d.cN = n; off += n; } }

      for (const [d, age] of live) {
        const fromCloud = beat === 1 && d.cN > 0 && d.k < CLOUD_WORDS, gather = beat === 2 || !fromCloud ? 1 : sub(age, 0, 1.1);   // only the first thoughts are built from the cloud; the stream simply flies out
        const u = fromCloud ? clamp((age - 1.1) / d.life) : age / d.life, z = lerp(fromCloud ? .62 : .28, 5, Math.pow(u, 1.25) * (2 - u) * .5 + u * .5);   // depth: starts at the viewer, ends deep in the screen; a word built from the cloud waits, big, until it is whole
        const sc = 1.05 / z, x = CX + d.dx * 900 * sc * (fromCloud ? .45 : 1), y = CY + d.dy * 900 * sc * (fromCloud ? .45 : .6) + 430 * Math.pow(1 - clamp(u * 2.4), 2);   // thoughts come up from under the person, then rise and recede into the scene
        let a = sub(u, 0, d.k < 6 ? .12 : .06) * (1 - sub(u, .62, 1)) * endFade * clamp(sc * 1.6, 0, 1);
        if (fromCloud) a = Math.max(a, (.4 + .6 * gather) * (1 - sub(u, .62, 1)));   // these points were already on screen: they fade only as the word recedes
        if (a <= .01 || sc < .08) continue;
        const TX = x + Math.sin(t * 1.3 + d.a) * 6, TY = y + Math.cos(t * 1.1 + d.a) * 5, RO = d.rot * sc * .35 + Math.sin(t * .9 + d.a) * .02, cr = Math.cos(RO), sr = Math.sin(RO);
        g.save(); g.translate(TX, TY); g.rotate(RO); g.scale(sc, sc);
        if (!fromCloud) {   // the stream: plain words flying out, nothing else
          text(g, d.s, 0, 0, { font: "b", weight: 400, size: 40, align: "center", color: sc > .7 ? "#e8ebf2" : "#a3abbd", alpha: a * (sc > 1.4 ? .6 : 1) });
          g.restore(); continue; }
        const G = glyphPts(d.s, font("b", 400, 40), d.k < 6 ? 2 : d.k < 14 ? 3 : d.k < 999 ? 5 : 6), form = out(sub(u, 0, .14)), scat = sub(u, .55, 1), seed = (d.k * 131 + Math.floor(d.t0 * 97)) % 4000, ox = -G.w / 2, dsz = (sc > 1.25 ? 2.2 : 1.7) / Math.max(.6, sc) * (d.k < 6 ? 1 : d.k < 14 ? 1.3 : 2);   // sparser words get bigger, softer points
        const col = sc > .7 ? "#e8ebf2" : "#a3abbd"; g.fillStyle = col;
        // every word is built out of the cloud, which never runs dry; the faster the stream, the fewer points per word
        for (let i = 0; i < G.n; i++) { const r1 = PJ[(seed + i) % 8000], tx2 = ox + G.pts[i * 2], ty2 = G.pts[i * 2 + 1];
          const slot = fromCloud ? (d.cOff + i) % CLOUD_N : (seed * 7 + i * 13) % CLOUD_N, c = slot * 3;
          const inE = ease(clamp(gather * 1.15 - r1 * .15));
          let px = tx2, py = ty2, fall = 0;
          if (inE < 1) { const sx = CLOUD[c] - TX, sy = CLOUD[c + 1] - TY, lx = (sx * cr + sy * sr) / sc, ly = (-sx * sr + sy * cr) / sc, s2 = lerp(CLOUD[c + 2] / sc, dsz, inE);
            g.globalAlpha = lerp(.3, a, inE); g.drawImage(SOFT_DOT, lerp(lx, tx2, inE) - s2, lerp(ly, ty2, inE) - s2, s2 * 2, s2 * 2); continue; }
          if (beat === 2) { fall = ease(clamp(sub(el, 0, .9) * 1.2 - r1 * .2)); const ccx = CX - TX, ccy = CY - TY; px = lerp(px, (ccx * cr + ccy * sr) / sc, fall); py = lerp(py, (-ccx * sr + ccy * cr) / sc, fall); }   // into the centre
          g.globalAlpha = a * (sc > 1.4 ? .55 : 1) * (1 - fall); if (g.globalAlpha <= .01) continue;
          if (d.k >= 14) g.drawImage(SOFT_DOT, px - dsz * 1.3, py - dsz * 1.3, dsz * 2.6, dsz * 2.6); else g.fillRect(px, py, dsz, dsz); }   // sparse fast words: round soft points, not blocks
        g.restore();
      }

    }
    // the dot: pulses with the doubt, falls apart into atoms, comes back together, calm
    if (beat === 1) {
      const a = sub(p[1], .05, .15), rate = 2.4 + 8 * p[1] * p[1], r = 10 + Math.sin(t * rate) * (2.5 + 3 * p[1]);
      g.save(); g.globalAlpha = a;
      for (let k = 0; k < 3; k++) { const ph = (t * (.5 + p[1]) + k / 3) % 1; dottedRing(g, CX, CY, 14 + ph * 90, "#c8d2eb", (1 - ph) * .45 * a, 70); }
      particleCluster(g, CX, CY, r * 1.3, 140, "#dfe4f0", a, t); g.restore();
    }
    if (beat === 2 || beat === 3 || (beat === 4 && p[4] < .3)) {
      const throb = beat === 2 ? sub(p[2], .2, .32) : 1, burstK = beat === 2 ? sub(p[2], .32, .72) : 1;
      const backK = beat === 3 ? sub(p[3], .3, .85) : beat > 3 ? 1 : 0, fade = beat === 4 ? 1 - sub(p[4], 0, .3) : 1;
      const col = (k) => { const c1 = [223, 228, 240], c2 = [94, 240, 205]; return `rgb(${c1.map((v, j) => Math.round(lerp(v, c2[j], k))).join(",")})`; };
      // the whole cloud pours into the centre, pulses as one knot, blows apart around it, and later comes back as the calm dot: the same points throughout
      const conv = beat === 2 ? ease(sub(p[2], 0, .3)) : 1, spread = out(burstK) * (1 - easeFlight(backK)), wob = backK > 0 ? 0 : 1;
      const knot = (beat === 2 ? 11 + Math.sin(t * 22) * 5 * throb * (1 - burstK) : 10) * 1.5;
      g.save(); g.globalCompositeOperation = "lighter";
      for (let i = 0; i < CLOUD_N; i++) { const r1 = PJ[i * 3], r2 = PJ[i * 3 + 1], r3 = PJ[i * 3 + 2], c = i * 3, spin = (r2 - .5) * 2.4;
        // a turning sphere: each point sits on (or just inside) a sphere that spins about a slightly tilted axis
        const cu = r1 * 2 - 1, sn = Math.sqrt(1 - cu * cu), ph = r2 * 6.283 + t * .32 + spin * (burstK + backK * 1.5) * .6, shell = .78 + .22 * Math.pow(r3, .35);
        let sx3 = sn * Math.cos(ph), sy3 = cu, sz3 = sn * Math.sin(ph); const tl = .38, y2 = sy3 * Math.cos(tl) - sz3 * Math.sin(tl); sz3 = sy3 * Math.sin(tl) + sz3 * Math.cos(tl); sy3 = y2;
        const R = 330 * shell * spread * (1 + Math.sin(t * .7 + r1 * 19) * .03 * wob), persp = 1 / (1 + sz3 * .28);   // near side bigger, far side smaller
        const kr = Math.sqrt(r3) * knot * (1 - spread);
        const fx = CX + (sx3 * R * persp + Math.cos(ph) * kr), fy = CY + (sy3 * R * persp + Math.sin(ph) * kr * .9), X = lerp(CLOUD[c], fx, conv), Y = lerp(CLOUD[c + 1], fy, conv);
        const depthA = lerp(1, .45 + .55 * (1 - (sz3 + 1) / 2), spread), sz = lerp(CLOUD[c + 2], (1.3 + r2 * 2) * lerp(1, persp * 1.15, spread), conv);
        const al = fade * depthA * lerp(.32, .4 + .45 * Math.sin(t * 5 + r1 * 40) ** 2, conv) * (backK > .9 ? 1 - sub(backK, .9, 1) * .75 : 1);
        if (al < .01) continue;
        if (backK < 1) { g.globalAlpha = al * (1 - backK); g.drawImage(SOFT_DOT, X - sz, Y - sz, sz * 2, sz * 2); }
        if (backK > 0) { g.globalAlpha = al * backK; g.drawImage(SOFT_DOT_TEAL, X - sz, Y - sz, sz * 2, sz * 2); } }
      g.restore();
      if (backK > .9) {   // reformed: a calm teal dot and one soft ring
        const k = sub(backK, .9, 1), ring = beat === 3 ? sub(p[3], .85, 1) : 1;
        particleCluster(g, CX, CY, (9 + 3 * k) * 1.3, 140, col(1), fade * k, t, { glow: 16, spin: .3 });
        dottedRing(g, CX, CY, 14 + ring * 160, "#5ef0cd", (1 - ring) * .7 * fade, 110);
      }
    }
    // Sam's message and the reply, on the lens
    if (beat >= 3) {
      const LX = 1060, LY = 150, LW = 740, G = C.lens, gwR = growBegin(g, LX + LW, LY - 50);
      text(g, beat >= 7 ? "● Bullshift · Google Calendar" : beat === 6 ? "● Telegram · 16:54 · 1 new message" : "● Telegram · 16:52 · 1 message", LX + 4, LY - 16, { font: "m", size: 22, color: G, alpha: .7, glow: "rgba(92,240,138,.5)" });
      const box = (y, h, a, strong) => { g.save(); g.globalAlpha *= a; cyberFrame(g, LX, y, LW, h, G, { fill: CARD.hud, selected: strong }); g.restore(); };
      const lt = (s2, x, y, o = {}) => text(g, s2, x, y, CARD.hudText({ ...o, weight: o.weight >= 600 ? 500 : 400 }));
      if (beat === 3) {
        const a = out(sub(p[3], .02, .3)), y = LY + (1 - a) * -30;
        box(y, 170, a, true);
        lt("Telegram · Sam Lee", LX + 38, y + 46, { size: 22, alpha: .65 * a });
        lt("Can we start phase 2 next week?", LX + 38, y + 96, { size: 32, weight: 600, alpha: a });
        lt("Press to reply", LX + 38, y + 144, { size: 22, alpha: .65 * a * (Math.sin(t * 4) * .25 + .75) });
      } else if (beat === 4) {
        const a = sub(p[4], 0, .2), press = sub(p[4], .8, .95);
        lt("Reply to Sam · Telegram", LX + 4, LY + 30, { size: 22, alpha: .7 * a }); lt("1 of 4", LX + LW, LY + 30, { size: 22, align: "right", alpha: .7 * a });
        REPLIES.forEach((r, i) => { const y = LY + 52 + i * 84, ai = a * sub(p[4], i * .07, i * .07 + .2);
          box(y, 68, ai * (i === 0 ? 1 : .7), i === 0);
          if (i === 0 && press > 0) { g.save(); g.globalAlpha = (1 - press) * .5; rrect(g, LX, y, LW, 68, 8); g.fillStyle = G; g.fill(); g.restore(); }
          lt(r, LX + 38, y + 44, { size: 26, weight: i === 0 ? 600 : 500, alpha: ai * (i === 0 ? 1 : .7) }); });
        // the replies are written the way you write
        const hy = LY + 52 + 4 * 84 + 26, ha = a * sub(p[4], .32, .5);
        lt("✦ IN YOUR VOICE", LX + 4, hy, { size: 20, alpha: .85 * ha, track: 3 });
        lt("Tone and phrasing learned from your chats,", LX + 4, hy + 34, { size: 20, alpha: .6 * ha });
        lt("proposals and meeting notes", LX + 4, hy + 62, { size: 20, alpha: .6 * ha });
      } else if (beat === 6) {
        const a = out(sub(p[6], .02, .3)), y = LY + (1 - a) * -30;
        box(y, 206, a, true);
        lt("Telegram · Sam Lee · 16:54", LX + 38, y + 46, { size: 22, alpha: .65 * a });
        lt("Deal. Let's go over the work plan", LX + 38, y + 96, { size: 30, weight: 600, alpha: a });
        lt("at our next meeting on Friday.", LX + 38, y + 138, { size: 30, weight: 600, alpha: a });
        lt("Bullshift found a meeting in this message…", LX + 38, y + 184, { size: 20, alpha: .6 * a * sub(p[6], .55, .8) });
        // commitments are found across the whole knowledge base, and created only when you say yes
        const cy2 = y + 206 + 40, ca = a * sub(p[6], .7, .88);
        lt("✦ COMMITMENTS, FOUND FOR YOU", LX + 4, cy2, { size: 20, alpha: .85 * ca, track: 3 });
        lt("Meetings and promises spotted across your", LX + 4, cy2 + 34, { size: 20, alpha: .6 * ca });
        lt("connected data sources, e.g. Telegram, notes, Gmail", LX + 4, cy2 + 62, { size: 20, alpha: .6 * ca });
        lt("Added to your calendar only after you confirm", LX + 4, cy2 + 98, { size: 20, alpha: .75 * ca });
      } else if (beat === 7) {
        const a = out(sub(p[7], 0, .25)), y = LY + (1 - a) * 24, chk = sub(p[7], .2, .45);
        lt("Added to Google Calendar", LX + 4, LY - 16 + 46, { size: 22, alpha: .75 * a });
        // one grid: a date tile on the left, a text column beside it, the source line along the bottom, the check on the right
        const y0 = y + 52, H0 = 224, TX0 = LX + 38, TW = 104, TY0 = y0 + 26, TC = TX0 + TW / 2, COL = TX0 + TW + 28;
        box(y0, H0, a, true);
        g.save(); g.globalAlpha *= a; rrect(g, TX0, TY0, TW, 112, 8); g.strokeStyle = "rgba(92,240,138,.7)"; g.lineWidth = 1.5; g.stroke();
        g.save(); rrect(g, TX0, TY0, TW, 112, 8); g.clip(); g.fillStyle = "rgba(92,240,138,.16)"; g.fillRect(TX0, TY0, TW, 30); g.restore(); g.restore();
        lt("FRI", TC, TY0 + 22, { size: 18, weight: 600, align: "center", alpha: a });
        lt("4", TC, TY0 + 84, { size: 52, weight: 600, align: "center", alpha: a });
        lt("DEC", TC, TY0 + 104, { size: 14, align: "center", alpha: .7 * a });
        lt("Phase 2 · work plan", COL, TY0 + 30, { size: 30, weight: 600, alpha: a });
        lt("Fri 4 Dec · 11:00–11:45", COL, TY0 + 68, { size: 23, alpha: .85 * a });
        lt("with Sam Lee", COL, TY0 + 100, { size: 21, alpha: .65 * a });
        lt("From Telegram · Sam Lee · 16:54", TX0, y0 + H0 - 26, { size: 19, alpha: .55 * a });
        if (chk > 0) {   // a check mark draws itself
          g.save(); g.globalAlpha = a; g.strokeStyle = G; g.lineWidth = 4; g.lineCap = "round"; g.shadowColor = G; g.shadowBlur = 14;
          const cx0 = LX + LW - 62, cy0 = y + 52 + 82; g.beginPath(); g.arc(cx0, cy0, 26, 0, 7 * Math.min(1, chk * 1.4)); g.stroke();
          const k2 = sub(chk, .4, 1); if (k2 > 0) { g.beginPath(); g.moveTo(cx0 - 11, cy0 + 1); g.lineTo(cx0 - 3, cy0 + 10); if (k2 > .4) g.lineTo(cx0 - 3 + (16) * sub(k2, .4, 1), cy0 + 10 - 18 * sub(k2, .4, 1)); g.stroke(); }
          g.restore();
        }
      } else {
        const a = sub(p[5], 0, .25);
        lt("Sent to Sam · Telegram", LX + 4, LY + 30, { size: 22, alpha: .75 * a });
        box(LY + 52, 92, a, true);
        lt(REPLIES[0], LX + 38, LY + 108, { size: 30, weight: 600, alpha: a });
      }
      growEnd(g, gwR);
    }
  },
});

/* 10. Closing line: the room goes dark */
S.push({
  id: "thanks", noDrift: true, arcK: 2.2, title: "Third eye",
  beats: [{ dur: 7, cam: [0, 3.0, 5.6, 0, 1.1, -1.2] }, { dur: 4.5, cam: [0, 3.0, 5.6, 0, 1.1, -1.2] }],
  notes: [
    "(Lights down. Let the glasses build.) Even G2… (pause) isn't just your second brain.",
    "It's your third eye. Bullshift. Thank you.",
  ],
  cues: [[0, 0, () => sfx.dark()], [1, 0, () => sfx.swell()], [1, 0, () => sfx.dissolve()]],
  update(p, t) {
    // Even G2 assembles behind the first line and turns slowly...
    g2fig.userData.build = out(sub(p[0], .05, .5)); g2fig.userData.calm = 0; g2fig.userData.agit = 0;   // the finale opens on the glasses alone
    g2fig.rotation.set(.12, t * .35, 0); g2fig.position.y = .28 + Math.sin(t * .6) * .03;
    // ...then, after "It's" and "your", its particles fly into the letters of "third eye."
    const fly = sub(p[1], 0, .5);   // the glasses start to blow apart on the click, before the words
    if (beat === 1 && fly > 0) { if (!eyeOn) { eyeCapture(); eyeOn = true; } items.g2.a = 0; eyeDrive(fly, 1, t); eyeSeen = true; }
    else { eyeOff(); show("g2", sub(p[0], .05, .3) + (beat === 1 ? 1 : 0)); }
    // only the glasses here: the people are not re-shown, so whatever was on screen simply fades out
    env.light = 1 - sub(p[0], 0, .45) * .8; env.cone = .16 * (1 - sub(p[0], 0, .4)); env.drone = 1 - sub(p[0], 0, .6) * .7;
  },
  draw(g, p) {
    const dark = ease(sub(p[0], 0, .4));
    if (dark > 0) { g.fillStyle = `rgba(7,10,18,${dark * .55})`; g.fillRect(0, 0, W, H); }   // not fully black: the glasses hang behind the line
    // first the glasses alone; ~2 s later "Even G2", a pause, then the rest of the line
    const fl = font("d", 400, 64); g.save(); g.font = fl; const wAll = g.measureText("Even G2 isn't just your second brain.").width, wA = g.measureText("Even G2 ").width; g.restore();
    const lx0 = W / 2 - wAll / 2, aA = sub(p[0], .4, .5), aB = sub(p[0], .66, .76);
    text(g, "Even G2", lx0, 440 + (1 - out(aA)) * 20, { font: "d", weight: 400, size: 64, color: "#c5cbe0", alpha: aA });
    text(g, "isn't just your second brain.", lx0 + wA, 440 + (1 - out(aB)) * 20, { font: "d", weight: 400, size: 64, color: "#c5cbe0", alpha: aB });
    if (p[1] > 0) {
      const L = thirdEyeLayout(g), a1 = sub(p[1], .08, .22), a2 = sub(p[1], .22, .36);   // a calmer cadence: It's -> your -> third eye
      text(g, "It's ", L.x0, L.y + (1 - out(a1)) * 24, { font: "d", weight: 600, size: 128, alpha: a1, track: -3 });
      text(g, "your ", L.xY, L.y + (1 - out(a2)) * 24, { font: "d", weight: 600, size: 128, alpha: a2, track: -3 });
      text(g, "third eye.", L.xT, L.y, { font: "d", weight: 600, size: 128, color: C.lens, alpha: sub(p[1], .5, .68), track: -3, glow: "rgba(92,240,138,.55)", blur: 30 });
    }
    text(g, "Bullshift", W / 2, 780, { font: "d", weight: 600, size: 44, align: "center", alpha: sub(p[1], .72, .85) });
  },
});

/* ---------- rack focus: a few motivated pulls; everywhere else the frame stays sharp ---------- */
const _fv = new THREE.Vector3(), NODOF = /[?&]nodof/.test(location.search);
function focusPlan(id, b, p) {   // [world point or distance in m, aperture]
  if (NODOF) return null;
  if (id === "calibration" && b === 1) return [SAMHEAD, .9];                                    // the portrait: Sam's head, the room soft
  if (id === "anchor" && b === 1 && p[1] > A_HIT) return [anchor.getWorldPosition(_fv), 1.1];   // the anchor lands: focus pulls to it
  if (id === "anchor" && b === 2) return [.7, .7];                                              // the lens speaks: the room goes soft behind it
  if (id === "result" && b === 0 && p[0] > .5) return [contract.getWorldPosition(_fv), .9];     // the contract on the table
  if (id === "thanks" && b === 0) return [g2fig.getWorldPosition(_fv), 1.2];                    // the glasses alone
  return null;
}
/* the colour script: [r, g, b tint, saturation, contrast] per act; the story's mood carried by colour alone */
function gradeFor(sc, b) {
  const id = sc.id, act = actOf(sc)[0];
  if (id === "friday") return [1.13, .97, .87, 1.1, 1.12];                         // the deadline: warmer, harder
  if (act === "Act II") return [1.07, 1., .92, 1.06, 1.08];                       // on the call: warmer, more contrast
  if (id === "result") return [1.02, 1., .98, 1., 1.02];
  if (id === "reply") return b <= 2 ? [1., 1., 1.02, .55, .96] : [.95, 1.04, 1.03, .95, 1.];   // silence drains the colour; Sam's message brings teal
  if (id === "thanks") return [.96, 1.03, .97, .9, 1.04];                          // the lens's green in the shadows
  if (act === "Act I") return [.94, 1., 1.08, .9, 1.];                           // before the call: cool, even
  return [1, 1, 1, 1, 1];
}
/* ---------- engine ---------- */
const DUR = k => REDUCED ? .01 : k;
/* cinema: visual time (slows down in the climaxes), scene-to-scene camera arcs, act cards, letterbox */
let vt = 0, slowS = 0, timeRate = 1, arc = null, arcSi = -1, actCard = null, lbS = 0;
const slowFX = { k: 0, at: new THREE.Vector3(), ang: 0 }, _dv = new THREE.Vector3(), _b1 = new THREE.Vector3(), _b2 = new THREE.Vector3(), _side = new THREE.Vector3();
const slowMo = (k, at, ang) => { slowFX.k = Math.max(slowFX.k, k); slowFX.at.copy(at); slowFX.ang = ang; };
const actOf = sc => (sc.act || "").split(" · ");
let camOV = null, fovS = 40, postBroken = false, cloudB = 0, Q = 2, fpsN = 0, fpsT = now(), autoDropped = false, bootAt = now();
function setQuality(q) {
  Q = q;
  for (const m of GLASS) { m.transmission = q > 1 ? 1 : 0; m.opacity = 1; m.needsUpdate = true; }
}
let si = 0, beat = 0, beatAt = now(), auto = false, black = false, enterAt = now(), last = now();
const camPos = V(...FS.slice(0, 3)), camLook = V(...FS.slice(3)), camVel = V(0, 0, 0), lookVel = V(0, 0, 0), tP = V(0, 0, 0), tL = V(0, 0, 0), _sp = V(0, 0, 0);
const beatIs = b => beat === b;
const beatAtOff = () => now() - beatAt;
if (location.search.includes("dbg")) window.__st = () => ({ si, beat, p: progress(si, beat, beatAt, now()) });
let exitHold = null;   // { si, at }: the scene plays its exit (S[si].exitHold seconds) before the camera moves on
let rush = null;   // { si, b, from, at }: a beat cut short by an early press, finishing in RUSH_S
const RUSH_S = .35;
function progress(sIdx, b, at, tt) {
  return S[sIdx].beats.map((bt, i) => {
    if (i === b) return clamp((tt - at) / DUR(bt.dur));
    if (i > b) return 0;
    if (rush && rush.si === sIdx && rush.b === i) { const k = clamp((tt - rush.at) / RUSH_S); if (k < 1) return lerp(rush.from, 1, out(k)); }
    return 1;
  });
}
function camFor(sIdx, b) { const bs = S[sIdx].beats; for (let i = b; i >= 0; i--) if (bs[i].cam) return bs[i].cam; return FS; }
function spring(pos, vel, target, dt, k = 5.5) {      // critically damped: eases in and out
  const c = 2 * Math.sqrt(k);
  _sp.copy(target).sub(pos).multiplyScalar(k * dt); vel.add(_sp); vel.multiplyScalar(Math.max(0, 1 - c * dt)); pos.addScaledVector(vel, dt);
}
let cueKey = "", fired = new Set();
function runCues(p, tt) {
  const key = si + ":" + beat, cs = S[si].cues || [];
  if (key !== cueKey) { cueKey = key; fired = new Set(); if (tt - beatAt > 100) cs.forEach((c, i) => fired.add(i)); }   // entered by skipping: stay silent
  cs.forEach((c, i) => { if (c[0] !== beat || fired.has(i)) return; if (p[beat] >= c[1]) { fired.add(i); c[2](); } });
}

function frame() {
  requestAnimationFrame(frame);
  try { frameBody(); } catch (e) { showErr(e.message); }
}
function frameBody() {
  const tt = now(), dt = Math.min(.05, tt - last); last = tt;
  const p = progress(si, beat, beatAt, tt);
  resetEnv(); camOV = null;
  youFocus += (youFocusNext - youFocus) * (1 - Math.exp(-dt * 8)); youFocusNext = 0;
  for (const it of Object.values(items)) it.ta = 0;
  for (let i = 0; i < N; i++) tA[i] = 0;
  samWant = "base"; samAsm = false; samFocusW = 0; slowFX.k = 0; sam.userData.mat.uniforms.uPulseA.value = 0;
  if (arcSi !== si) {   // a new scene: fly there in an arc, and open a new act with a title card
    const prev = arcSi; arcSi = si;
    if (prev >= 0 && !S[si].noArc && !REDUCED && tt - bootAt > 1.5) arc = { t0: tt, fromP: camPos.clone(), fromL: camLook.clone(), sgn: si % 2 ? 1 : -1 };
    const a = actOf(S[si]), pa = prev >= 0 ? actOf(S[prev]) : [""];
    if (si < prev) actCard = null;   // going back: no title
    if (a[0] && a[0] !== pa[0] && si > prev && prev >= 0) { actCard = { t0: tt, num: a[0].toUpperCase(), name: a[1], pts: null }; if (beat === 0) beatAt = Math.max(beatAt, tt + 3.1); }   // the scene waits for its title
  }
  if (S[si].id !== "thanks") eyeOff();   // the particle letters live only in the closing scene
  if (exitHold && (exitHold.si !== si || tt - exitHold.at >= S[si].exitHold)) { const n = exitHold.si === si ? si + 1 : -1; exitHold = null; if (n > 0) goto(n, 0); }
  S[si].update(p, tt, dt);
  { const fp = REDUCED ? null : focusPlan(S[si].id, beat, p), kf = 1 - Math.exp(-dt * 2.4);   // a ~1 s focus pull
    const fd = fp ? (typeof fp[0] === "number" ? fp[0] : camera.position.distanceTo(fp[0])) : DOFU.uFocus.value;
    DOFU.uFocus.value += (fd - DOFU.uFocus.value) * kf; DOFU.uAper.value += ((fp ? fp[1] : 0) - DOFU.uAper.value) * kf;
    FGMOTES.uniforms.uTime.value = tt; grainPass.uniforms.uTime.value = tt; }
  { const gr = gradeFor(S[si], beat), kg = 1 - Math.exp(-dt * 1.1), u = fxPass.uniforms;   // the grade drifts over ~2 s
    u.uTint.value.x += (gr[0] - u.uTint.value.x) * kg; u.uTint.value.y += (gr[1] - u.uTint.value.y) * kg; u.uTint.value.z += (gr[2] - u.uTint.value.z) * kg;
    u.uSat.value += (gr[3] - u.uSat.value) * kg; u.uCon.value += (gr[4] - u.uCon.value) * kg; }
  slowS += (slowFX.k - slowS) * (1 - Math.exp(-dt * (slowFX.k > slowS ? 9 : 5))); timeRate = 1 - .93 * slowS; vt += dt * timeRate;
  if (slowS > .01) { env.desat = Math.max(env.desat || 0, .3 * slowS); env.vig = Math.max(env.vig || 0, .9 * slowS); }
  if (POSEQ) samWant = POSEQ;   // ?pose=press|fold, for checking the poses close up
  driveSam(dt);
  runCues(p, tt);
  const k = REDUCED ? 1 : 1 - Math.exp(-dt * 5);
  for (const it of Object.values(items)) { const tA = it.obj.userData.text ? it.ta * (1 - .78 * youFocus) : it.ta; it.a += (tA - it.a) * k; if (Math.abs(tA - it.a) < .002) it.a = tA; applyAlpha(it.obj, it.a); }
  // the 212
  const kp = REDUCED ? 1 : 1 - Math.exp(-dt * 7);
  for (let i = 0; i < N; i++) {
    if (tA[i] > 0) { for (let j = 0; j < 3; j++) { dust.P[i * 3 + j] += (tPos[i * 3 + j] - dust.P[i * 3 + j]) * kp; dust.Cc[i * 3 + j] += (tCol[i * 3 + j] - dust.Cc[i * 3 + j]) * kp; } dust.Sz[i] += (tS[i] - dust.Sz[i]) * kp; }
    dust.Al[i] += (tA[i] - dust.Al[i]) * kp;
  }
  dust.dirty();
  // motes in the light
  for (let i = 0; i < MOTES; i++) { const d = moteD[i], a = d.a0 + tt * d.w; mote.P[i * 3] = Math.cos(a) * d.rr; mote.P[i * 3 + 1] = d.y + Math.sin(tt * .3 + d.ph) * .06; mote.P[i * 3 + 2] = Math.sin(a) * d.rr;
    mote.Sz[i] = d.s * .7; mote.Al[i] = envS.cone * envS.motes * 1.6 * (.4 + .6 * Math.sin(tt * 1.7 + d.ph * 3) ** 2); }
  updateBursts(dt * timeRate);
  for (const s of SHOCKS) { const q = (tt - s.t0) / 1.6; if (q < 0 || q > 1) { s.m.visible = false; continue; } s.m.visible = true; s.m.material.uniforms.uK.value = out(q); }
  updateScreen();
  const cs = S[si].clock || "14:00"; if (cs !== clockDrawn.s) { clockDrawn.s = clockStr = cs; const T = TEXS.find(q => q.t === clockC.t); T.x.clearRect(0, 0, 256, 256); T.draw(T.x); clockC.t.needsUpdate = true; }
  ceil.visible = !env.noCeil;
  if (!REDUCED) for (const st of STEAM) if (Math.random() < dt * 7) burst(st, 1, { speed: .05, up: 3, grav: -.04, life: 2.4, size: .09, alpha: .1, color: 0xcfd6e4, spread: .03 });
  for (const key of Object.keys(envS)) envS[key] += (env[key] - envS[key]) * k;
  spot.intensity = 16 * envS.light; amb.intensity = .05 + .25 * envS.light; redL.intensity = 9 * envS.red; scrL.intensity = envS.scr; samL.intensity = 2 * envS.light; rimL.intensity = .4 * envS.light;
  cone.material.uniforms.uOpacity.value = envS.cone; cone.material.uniforms.uTime.value = vt;
  const wantB = S[si].cloud ? 0 : (tt - enterAt > .8 ? 1 : 0);
  CLOUD_THIN.value += ((S[si].cloudThin || 0) - CLOUD_THIN.value) * (1 - Math.exp(-dt * 2));
  cloudB = REDUCED ? wantB : cloudB + clamp(wantB - cloudB, -dt * 1.4, dt * .75);
  for (const m of PCMATS) { m.uniforms.uTime.value = vt; m.uniforms.uLight.value = envS.light; m.uniforms.uRed.value = envS.red; m.uniforms.uBuild.value = m === anchor.userData.pc ? env.aBuild : m.userData.build ?? cloudB; }
  samB = REDUCED ? (samAsm ? 1 : cloudB) : samB + clamp((samAsm ? 1 : cloudB) - samB, -dt * 1.4, dt * .9);
  you.userData.mat.uniforms.uBuild.value = cloudB; sam.userData.mat.uniforms.uBuild.value = samB;
  for (const m of FGGLOW) m.opacity = clamp(cloudB * 2 - 1) * (m === rim.material ? .55 : 1);
  for (const m of POOLS) { m.uniforms.uTime.value = vt; }
  for (const m of RAYS) { m.uniforms.uOpacity.value = 0; m.uniforms.uTime.value = tt; }
  for (const f of [you, sam]) { f.userData.mat.uniforms.uTime.value = vt; } sam.userData.mat.uniforms.uHolo.value = envS.holo;
  G2G.visible = false;   // no glasses on the hologram
  cone.material.uniforms.uColor.value.setRGB(.75, .82, 1).lerp(_c.setRGB(1, .3, .26), clamp(envS.red)).lerp(_c.setRGB(.4, 1, .85), clamp(envS.calm));
  for (const m of PMATS) { if (m.uniforms.uCalm) m.uniforms.uCalm.value = envS.calm; if (m.uniforms.uAgit) m.uniforms.uAgit.value = envS.agit; }
  { const u = g2fig.userData.mat.uniforms; u.uTime.value = vt; u.uBuild.value = g2fig.userData.build; u.uCalm.value = g2fig.userData.calm; u.uAgit.value = g2fig.userData.agit || 0; }
  fxPass.uniforms.uDesat.value = envS.desat;
  for (let i = 0; i < MOTES; i++) { mote.Cc[i * 3] = cone.material.uniforms.uColor.value.r; mote.Cc[i * 3 + 1] = cone.material.uniforms.uColor.value.g; mote.Cc[i * 3 + 2] = cone.material.uniforms.uColor.value.b; }
  mote.dirty();
  for (const m of g2Lens) m.userData.base = envS.lensGlow * (.85 + .15 * Math.sin(tt * 3));
  phoneScr.material.color.setRGB(.04 + .5 * envS.phone, .05 + .6 * envS.phone, .08 + 1.2 * envS.phone);
  you.userData.mat.uniforms.uCore.value = envS.youCore; you.userData.mat.uniforms.uLens.value = (LENSQ ? 1 : envS.lensGlow); sam.userData.mat.uniforms.uCore.value = envS.samCore;
  audioUpdate(S[si].id, envS.drone, envS.tension, envS.calm || 0);
  // camera
  const camF = camFor(si, beat), cam = typeof camF === "function" ? camF(tt) : camF; tP.set(cam[0], cam[1], cam[2]); tL.set(cam[3], cam[4], cam[5]);
  if (!REDUCED && camF !== POV && !S[si].noDrift && !S[si].still?.includes(beat)) {   // never a locked-off camera: a slow push-in with a little orbit through every beat
    const d = ease(clamp(Math.max(0, tt - beatAt) / 9)), sg = (si + beat) % 2 ? 1 : -1;
    _dv.subVectors(tP, tL).multiplyScalar(1 - .06 * d).applyAxisAngle(YAX, sg * .07 * d); tP.copy(tL).add(_dv); }
  samFocusS += (samFocusW - samFocusS) * (REDUCED ? 1 : 1 - Math.exp(-dt * 2.2));
  if (samFocusS > .001) { tP.lerp(SAMCAMP, samFocusS); tL.lerp(SAMCAML, samFocusS); }
  if (slowS > .001) {   // the climax: time nearly stops and the camera drifts round the subject
    _dv.subVectors(tP, slowFX.at).applyAxisAngle(YAX, slowFX.ang * slowS).multiplyScalar(1 - .14 * slowS); tP.copy(slowFX.at).add(_dv); tL.lerp(slowFX.at, .8 * slowS); }
  if (arc && !camOV && !REDUCED) {   // scene change. Either a glide (one slow, level move: no roll, no zoom) or, for a big turn, a whip:
    // a ~0.3 s blurred snap the eye reads as a cut (the hidden cuts of a one-take film). Never a fast, sharp, readable spin.
    if (arc.mode == null) {
      _b1.subVectors(arc.fromL, arc.fromP).normalize(); _b2.subVectors(tL, tP).normalize();
      arc.ang = Math.acos(clamp(_b1.dot(_b2), -1, 1)) * 180 / Math.PI; arc.dist = arc.fromP.distanceTo(tP);
      arc.mode = "glide";   // one continuous camera: no whips, no cuts
      arc.dur = clamp(Math.max(arc.ang * 1.57 / 34, arc.dist / 1.5), 1.8, 3.6) * (S[si].arcK || 1);   // a sine ease peaks at 1.57x the mean speed
      arc.side = Math.sign(_b1.x * _b2.z - _b1.z * _b2.x) || 1;
    }
    const q = (tt - arc.t0) / arc.dur;
    if (q >= 1 || (arc.dist < .4 && arc.ang < 4)) { arc = null; fxPass.uniforms.uWhip.value = 0; }
    else if (arc.mode === "whip") {
      const e = q * q * q * (q * (q * 6 - 15) + 10);   // smootherstep: the snap is all in the middle, where the blur hides it
      camOV = { p: arc.fromP.clone().lerp(tP, e), l: arc.fromL.clone().lerp(tL, e), roll: 0, fov: 40 };
      fxPass.uniforms.uWhip.value = Math.sin(Math.PI * q) * .11; fxPass.uniforms.uWhipDir.value.set(-arc.side, 0);
    } else {
      const e = .5 - .5 * Math.cos(Math.PI * q);   // a sine ease: gentle start and settle, the lowest peak speed for its length
      _side.subVectors(tP, arc.fromP).cross(YAX).normalize().multiplyScalar(arc.dist * .08 * arc.sgn);
      _b1.copy(arc.fromP).lerp(tP, .33).add(_side).y += .15; _b2.copy(arc.fromP).lerp(tP, .72).addScaledVector(_side, .5).y += .08;
      camOV = { p: bez3(arc.fromP, _b1, _b2, tP, e, V(0, 0, 0)), l: arc.fromL.clone().lerp(tL, e), roll: 0, fov: 40 };
    } }
  if (camOV && !REDUCED) { camPos.copy(camOV.p); camLook.copy(camOV.l); camVel.set(0, 0, 0); lookVel.set(0, 0, 0); }
  else if (REDUCED) { camPos.copy(tP); camLook.copy(tL); }
  else { const steps = Math.ceil(dt / .016); for (let s = 0; s < steps; s++) { spring(camPos, camVel, tP, dt / steps); spring(camLook, lookVel, tL, dt / steps, 6.5); } }
  camera.position.copy(camPos);
  const hand = REDUCED || S[si].still?.includes(beat) ? 0 : camF === POV ? .006 : .012;
  camera.position.x += Math.sin(tt * .51) * hand + Math.sin(tt * 1.37) * hand * .3; camera.position.y += Math.sin(tt * .83) * hand * .7;
  const sh = REDUCED ? 0 : shakeAmp * Math.exp(-(tt - shakeAt) * 5); if (sh > .0005) camera.position.add(_w.set(Math.sin(tt * 61.3) * .5 * sh, Math.sin(tt * 47.9 + 1.3) * .5 * sh, 0));   // a decaying jolt, the same at any frame rate
  camera.lookAt(camLook); if (camOV) camera.rotateZ(camOV.roll || 0);
  const fovT = camOV ? camOV.fov : 40 - 7 * slowS; fovS = camOV ? fovT : fovS + (fovT - fovS) * (1 - Math.exp(-dt * 4));
  if (Math.abs(camera.fov - fovS) > .01) { camera.fov = fovS; camera.updateProjectionMatrix(); }
  camera.updateMatrixWorld();
  for (const b of billboards) { b.quaternion.copy(camera.quaternion); b.rotateY(Math.sin(tt * .7 + b.userData.wob) * .07 + (b.userData.spin || 0)); b.rotateX(Math.sin(tt * .5 + b.userData.wob) * .04); }
  bloom.strength = SOFT ? envS.bloom * .6 : envS.bloom; bloom.enabled = !SOFT || Q > 1; fxPass.uniforms.uAmt.value = env.glitch; fxPass.uniforms.uTime.value = tt; fxPass.uniforms.uVig.value = envS.vig; fxPass.uniforms.uZoom.value = REDUCED ? 0 : env.zoom;
  envS.dof = Math.max(envS.dof, slowS); bokeh.enabled = false; /* depth of field now lives in the point shaders (DOFU) */ if (bokeh.enabled) { bokeh.uniforms.focus.value = camera.position.distanceTo(slowS > .05 ? slowFX.at : env.focus || SAMHEAD); bokeh.uniforms.aperture.value = .0016 * envS.dof; }
  if (!postBroken) { try { composer.render(); } catch (e) { postBroken = true; showErr("post-processing off: " + e.message); } }
  if (postBroken) renderer.render(world, camera);
  // adaptive quality: drop the heaviest passes if the machine can't keep up
  // adaptive resolution: if frames fall under ~48 a second, the 3D frame steps down (85%, 70%, 55%); from the second step MSAA and glass go too.
  // Text and cards are on their own layer and stay sharp. It never steps back up mid-show, so the picture doesn't pump.
  fpsN++; if (tt - fpsT > 2) { const fps = fpsN / (tt - fpsT); fpsN = 0; fpsT = tt;
    if (!NOAUTO && !booting && pausedAt == null && tt - bootAt > 4 && fps < 48 && rLevel < RSCALE.length - 1) { rLevel++; if (rLevel >= 2) { setQuality(1); rt.samples = 0; rt.dispose(); } layout(); }
  }
  // overlay
  g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, ov.width, ov.height);
  g.setTransform(dpr * sc, 0, 0, dpr * sc, 0, 0);
  if (!black) {
    const cardHide = actCard ? 1 - sub(tt - actCard.t0, 3.35, 4.0) : 0;   // while an act title is up, the scene's own text waits
    g.save(); g.globalAlpha = sub(tt - enterAt, .2, .8) * (1 - cardHide);
    if (S[si].act) { eyebrow(g, S[si].act); demoTag(g); }
    TXT_UP = true; PTX_FRAME++; S[si].draw(g, p, tt); ptxtFlush(); TXT_UP = false;
    g.restore();
    lbS += ((actOf(S[si])[0] === "Act II" ? 1 : 0) - lbS) * (1 - Math.exp(-dt * 2.5));   // the call is shot wide: bars slide in for act II
    if (lbS > .003) { const bh = 62 * ease(clamp(lbS)); g.fillStyle = "#000"; g.fillRect(0, 0, W, bh); g.fillRect(0, H - bh, W, bh); }
    drawActCard(g, tt);
    text(g, `${si + 1} / ${S.length}   ${S[si].title}`, W - 60, H - 30, { font: "m", size: 18, color: S[si].hud || "#5c6478", align: "right", alpha: .9 });
  } else { g.fillStyle = "#000"; g.fillRect(0, 0, W, H); }
  if (auto) { const bt = S[si].beats[beat]; if (tt - beatAt > DUR(bt.dur) + 3.5) advance(); }
}

function drawActCard(g, tt) {   // "ACT II / In the meeting": the words condense out of particles, hold, and fade
  if (!actCard) return; const age = tt - actCard.t0; if (age > 4.0) { actCard = null; return; }
  if (!actCard.pts) {
    const c = document.createElement("canvas"); c.width = W; c.height = H; const x = c.getContext("2d");
    x.fillStyle = "#fff"; x.textAlign = "center"; x.font = font("d", 800, 120); if ("letterSpacing" in x) x.letterSpacing = "-2px"; x.fillText(actCard.name, W / 2, 590);
    x.font = font("m", 600, 30); if ("letterSpacing" in x) x.letterSpacing = "10px"; x.fillText(actCard.num, W / 2, 450);
    const img = x.getImageData(0, 0, W, H).data, r = rng(13), pts = [];
    for (let yy = 380; yy < 640; yy += 4) for (let xx = 0; xx < W; xx += 4) if (img[(yy * W + xx) * 4 + 3] > 120) { const a = r() * 6.283, d = 300 + r() * 900; pts.push([xx, yy, W / 2 + Math.cos(a) * d, 520 + Math.sin(a) * d * .6, r() * .3, 1.2 + r() * 1.6]); }
    actCard.pts = pts;
  }
  const fadeOut = 1 - sub(age, 3.35, 4.0), veil = .62 * sub(age, 0, .3) * fadeOut;
  g.save(); g.fillStyle = `rgba(3,5,10,${veil})`; g.fillRect(0, 0, W, H);
  const dotsA = (1 - sub(age, 1.25, 1.7)) * fadeOut; g.fillStyle = "#cfdaff";
  if (dotsA > 0) for (const [tx, ty, sx, sy, d, sz] of actCard.pts) { const k = ease(clamp((age - d) / 1.0)); g.globalAlpha = dotsA * (.25 + .75 * k); g.fillRect(lerp(sx, tx, k) - sz / 2, lerp(sy, ty, k) - sz / 2, sz, sz); }
  g.restore();
  const ta = sub(age, 1.05, 1.4) * fadeOut;
  text(g, actCard.num, W / 2, 450, { font: "m", weight: 600, size: 30, color: "#8fa8ff", align: "center", track: 10, alpha: ta });
  text(g, actCard.name, W / 2, 590, { font: "d", weight: 800, size: 120, align: "center", track: -2, alpha: ta });
}
function goto(i, b = 0) {
  i = clamp(i, 0, S.length - 1);
  if (i !== si) { enterAt = now(); sfx.whoosh(); }
  si = i; beat = b; beatAt = b === 0 ? now() + .3 : now() - 999;
  syncHash(); updateNotes();
}
function advance() {
  if (booting) return;   // still opening
  const bt = S[si].beats[beat];
  if (exitHold) return;   // already leaving
  if (beat === S[si].beats.length - 1 && S[si].exitHold && !REDUCED && si < S.length - 1) { exitHold = { si, at: now() }; return; }
  if (bt.lock && pausedAt == null && now() - beatAt < DUR(bt.dur)) return;   // a locked beat always plays to the end
  setPaused(false);
  if (beat < S[si].beats.length - 1) {
    const tt = now(), q = clamp((tt - beatAt) / DUR(bt.dur));
    rush = q < 1 ? { si, b: beat, from: Math.max(0, q), at: tt } : null;
    beat++; beatAt = tt + (rush ? RUSH_S * .6 : 0); syncHash(); updateNotes(); }
  else if (si < S.length - 1) goto(si + 1, 0);
}
function back() {
  setPaused(false); rush = null; exitHold = null;
  if (beat > 0) { beat--; beatAt = now() - 999; }
  else if (si > 0) { si--; enterAt = now(); beat = S[si].beats.length - 1; beatAt = now() - 999; }
  syncHash(); updateNotes();
}
function syncHash() { try { history.replaceState(null, "", `#${S[si].id}-${beat + 1}`); } catch {} }
function readHash() {
  const m = /^#([a-z]+)(?:-(\d+))?$/.exec(location.hash); if (!m) return false;
  const i = S.findIndex(s => s.id === m[1]); if (i < 0) return false;
  si = i; beat = clamp((+m[2] || 1) - 1, 0, S[i].beats.length - 1); beatAt = now() - 999; return true;
}

/* ---------- UI ---------- */
let notesEl = null, overEl = null, helpEl = null, toastT;
function el(cls, html) { const d = document.createElement("div"); d.className = cls; d.innerHTML = html; return d; }
function toast(s) { const t = el("toast", ""); t.textContent = s; ui.append(t); clearTimeout(toastT); toastT = setTimeout(() => { t.style.opacity = 0; setTimeout(() => t.remove(), 400); }, 1200); }
function updateNotes() {
  if (!notesEl) return;
  notesEl.querySelector("p").textContent = S[si].notes[beat] || "";
  notesEl.querySelector(".meta").textContent = `${S[si].title} · step ${beat + 1}/${S[si].beats.length}`;
}
function toggleNotes() { if (notesEl) { notesEl.remove(); notesEl = null; return; } notesEl = el("notes", "<p></p><div class=meta></div>"); ui.append(notesEl); updateNotes(); }
function toggleOver() {
  if (overEl) { overEl.remove(); overEl = null; ov.focus(); return; }
  overEl = el("over", "");
  S.forEach((s, i) => { const b = document.createElement("button"); if (i === si) b.setAttribute("aria-current", "true");
    b.innerHTML = `<span>${String(i + 1).padStart(2, "0")} · ${s.beats.length} steps</span><b></b>`; b.querySelector("b").textContent = s.title;
    b.onclick = () => { toggleOver(); goto(i, 0); }; overEl.append(b); });
  ui.append(overEl); overEl.querySelector("[aria-current=true]")?.focus();
}
function toggleHelp() {
  if (helpEl) { helpEl.remove(); helpEl = null; return; }
  helpEl = el("help", [["Next", "→, space or click"], ["Back", "←"], ["Pause", "P"], ["Full screen", "F"], ["Sound on/off", "M"], ["Quality", "Q"], ["Play by itself", "A"], ["Speaker notes", "N"], ["All scenes", "O"], ["Black screen", "."]].map(([a, b]) => `<b>${a}</b><span>${b}</span>`).join(""));
  ui.append(helpEl);
}
addEventListener("keydown", e => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  audioInit();
  const k = e.key;
  if (overEl && k !== "Escape" && k !== "o" && k !== "O") return;
  if (["ArrowRight", "ArrowDown", " ", "PageDown", "Enter"].includes(k)) { e.preventDefault(); if (!e.repeat) advance(); }
  else if (["ArrowLeft", "ArrowUp", "PageUp", "Backspace"].includes(k)) { e.preventDefault(); if (!e.repeat) back(); }
  else if (k === "Home") goto(0, 0);
  else if (k === "End") goto(S.length - 1, 0);
  else if (k === "f" || k === "F") { document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.().catch(() => toast("Full screen isn't available here")); }
  else if (k === "q" || k === "Q") { setQuality(Q > 1 ? 1 : 2); toast(Q > 1 ? "Full quality" : "Lighter mode"); }
  else if (k === "m" || k === "M") { audioMute(!AU.muted); toast(AU.muted ? "Sound off" : "Sound on"); }
  else if (k === "p" || k === "P") { setPaused(pausedAt == null); toast(pausedAt != null ? "Paused · P to resume" : "Playing"); }
  else if (k === "a" || k === "A") { auto = !auto; toast(auto ? "Playing by itself" : "Manual"); }
  else if (k === "n" || k === "N") toggleNotes();
  else if (k === "o" || k === "O") toggleOver();
  else if (k === "?" || k === "h" || k === "H") toggleHelp();
  else if (k === "." || k === "b" || k === "B") black = !black;
  else if (k === "Escape") { overEl && toggleOver(); helpEl && toggleHelp(); }
});
ov.addEventListener("click", e => { audioInit(); const r = ov.getBoundingClientRect(); ((e.clientX - r.left) < r.width * .25 ? back : advance)(); });
let idleT; const kbd = document.getElementById("kbd");
const wake = () => { document.body.classList.remove("idle"); clearTimeout(idleT); idleT = setTimeout(() => document.body.classList.add("idle"), 2200); };
addEventListener("pointermove", wake); wake();
setTimeout(() => kbd.style.opacity = 0, 9000);
addEventListener("hashchange", () => { const m = /^#([a-z]+)(?:-(\d+))?$/.exec(location.hash); if (m && (m[1] !== S[si].id || (+m[2] || 1) - 1 !== beat)) { readHash(); enterAt = now() - 1; } });

/* boot after fonts so canvas text uses the right faces */
layout();
if (SOFT) { setQuality(1); bloom.strength = 0; }
const boot = () => {
  for (const T of TEXS) { T.x.setTransform(1, 0, 0, 1, 0, 0); T.x.clearRect(0, 0, T.c.width, T.c.height); T.draw(T.x, T.c.width, T.c.height); T.t.needsUpdate = true; }
  scrKey = "";
  if (readHash()) { const cf = camFor(si, beat), c = typeof cf === "function" ? cf(now()) : cf; camPos.set(c[0], c[1], c[2]); camLook.set(c[3], c[4], c[5]); enterAt = now() - 1; }
  else beatAt = now() + .3;
  ov.focus(); requestAnimationFrame(frame);
  if (window.__boot) warmUp();
};
let booting = !!window.__boot;
async function warmUp() {   // behind the loader: compile every shader and upload every texture now, so no scene hitches the first time it appears
  await Promise.race([Models.settled(), new Promise(r => setTimeout(r, 9000))]);
  window.__boot(.82);
  await new Promise(r => requestAnimationFrame(r));
  try {
    if (!cardPC) cardPC = makeCardPC();
    // everything on, materials included (hidden items switch their material off too), compiled for the render target the show really draws into
    const vis = [], mats = new Map(); world.traverse(o => { vis.push([o, o.visible, o.frustumCulled]); o.visible = true; o.frustumCulled = false; for (const m of [].concat(o.material || [])) if (!mats.has(m)) { mats.set(m, m.visible); m.visible = true; } });
    renderer.setRenderTarget(composer.readBuffer); renderer.compile(world, camera); renderer.setRenderTarget(null);
    window.__boot(.9); await new Promise(r => requestAnimationFrame(r));
    for (const T of TEXS) renderer.initTexture(T.t);
    composer.render();
    for (const [o, v, fc] of vis) { o.visible = v; o.frustumCulled = fc; } for (const [m, v] of mats) m.visible = v;   // (the render above also uploaded every geometry, on or off screen)
  } catch (e) { console.warn("warm-up skipped", e); }
  window.__boot(.97); await new Promise(r => setTimeout(r, 150));
  booting = false;
  if (!location.hash || !/^#[a-z]+/.test(location.hash)) { beatAt = now() + .5; enterAt = now(); } else enterAt = now() - 1;   // the first slide starts as the loader clears
  window.__bootDone();
}
Promise.race([
  Promise.all(["600 60px 'Bricolage Grotesque'", "800 60px 'Bricolage Grotesque'", "400 60px 'Bricolage Grotesque'", "500 20px 'IBM Plex Mono'", "600 20px 'IBM Plex Mono'", "500 20px Inter", "600 20px Inter"].map(f => document.fonts.load(f))),
  new Promise(r => setTimeout(r, 2500)),
]).then(boot, boot);
