(function(){
'use strict';
// ================= state =================
var TYPES = {
  kick:  {name:'Kick',     short:'KICK',  color:'#ff9f1c', core:true, variants:['90s Punch','808 Sub','Dusty Thump','Tight Dry']},
  snare: {name:'Snare',    short:'SNARE', color:'#ff5a4e', core:true, variants:['Crisp Crack','Dusty Vinyl','Rimshot','Clap-Snare']},
  hat:   {name:'Hi-Hat',   short:'HAT',   color:'#3fd0e0', core:true, variants:['Crisp','Dusty','Tight','Shaker']},
  open:  {name:'Open Hat', short:'OPEN',  color:'#5b9dff', core:true, variants:['Classic','Sizzle','Short','Trashy']},
  bass:  {name:'Bass',     short:'BASS',  color:'#a77bff', variants:['Sub 808','Warm Upright','Gritty Synth','Deep Low']},
  clap:  {name:'Clap',     short:'CLAP',  color:'#ff6fb5', variants:['90s Studio','Lo-Fi Clap','Snap','Layered']},
  perc:  {name:'Perc',     short:'PERC',  color:'#6fdc6f', variants:['Rim','Woodblock','Bongo','Cowbell']},
  stab:  {name:'Stab',     short:'STAB',  color:'#ff7d3a', variants:['Dusty Rhodes','Vinyl Brass','Dark Organ','Jazz Piano']},
  fx:    {name:'FX',       short:'FX',    color:'#c8e04a', variants:['Crash','Vinyl Scratch','Tape Hit','Reverse Swell']},
  sample:{name:'Sample',   short:'SAMPLE',color:'#ffe08a', variants:['Chops']}
};
var ADDABLE = ['bass','clap','perc','stab','fx'];
var STEPS = 16;
var tracks = [];
var bpm = 90, swing = 28, playing = false, liveRec = false;
var mixM = {vol: 80, dust: 0, crunch: 0, tone: 100};
var sample = {buf:null, rev:null, name:'', demo:'', n:4, starts:[], selected:1, choke:true, reverse:false, peaks:null, last:null, chokes:0, plays:[]};
var smpTrack = null;
var currentPreset = 'ny';

function newTrack(type){
  var tr = {uid: type + '-' + Math.random().toString(36).slice(2, 7), type: type, variant: 0, core: !!TYPES[type].core,
    steps: new Array(STEPS).fill(0), vol: 1, muted: false, solo: false, pitch: 0, tone: 100, decay: 1, chain: null};
  return tr;
}
['kick','snare','hat','open'].forEach(function(t){ tracks.push(newTrack(t)); });
smpTrack = newTrack('sample'); smpTrack.uid = 'sample';
function findTrack(uid){ for (var i = 0; i < tracks.length; i++) if (tracks[i].uid === uid) return tracks[i]; return uid === 'sample' ? smpTrack : null; }
function allTracks(){ return tracks.concat([smpTrack]); }
function anySolo(){ return allTracks().some(function(t){ return t.solo; }); }
function audible(tr){ return !tr.muted && (!anySolo() || tr.solo); }
function stepCount(tr){ return tr.steps.filter(function(v){ return v; }).length; }

// ================= audio engine =================
var ctx = null, master = null, masterBus = null, noiseBuf = null, openHatVoice = null;
var P = 1, D = 1;
var eng = {};
function toneFreq(tn){ var sr = ctx ? ctx.sampleRate : 44100; return Math.min(sr * 0.45, 250 * Math.pow(20000 / 250, tn / 100)); }
function crunchCurve(a){
  var n = 4096, c = new Float32Array(n), k = 1 + a * 7, levels = Math.pow(2, 12 - a * 6);
  for (var i = 0; i < n; i++){
    var x = i * 2 / (n - 1) - 1, y = Math.tanh(k * x) / Math.tanh(k);
    if (a > 0.02) y = Math.round(y * levels) / levels;
    c[i] = Math.max(-0.99, Math.min(0.99, y));
  }
  return c;
}
function ensureCtx(){
  if (!ctx){
    var AC = window.AudioContext || window.webkitAudioContext;
    ctx = new AC({latencyHint: 'interactive'});
    masterBus = ctx.createGain(); master = masterBus;
    // lo-fi crunch (parallel dry / wet)
    var dry = ctx.createGain(), drive = ctx.createGain(), crunch = ctx.createWaveShaper(), wetLp = ctx.createBiquadFilter(), wet = ctx.createGain();
    crunch.oversample = '2x'; wetLp.type = 'lowpass'; wetLp.Q.value = 0.5;
    var mtone = ctx.createBiquadFilter(); mtone.type = 'lowpass'; mtone.Q.value = 0.6;
    masterBus.connect(dry); dry.connect(mtone);
    masterBus.connect(drive); drive.connect(crunch); crunch.connect(wetLp); wetLp.connect(wet); wet.connect(mtone);
    var comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -10; comp.knee.value = 6; comp.ratio.value = 3.5; comp.attack.value = 0.004; comp.release.value = 0.15;
    var lim = ctx.createDynamicsCompressor();
    lim.threshold.value = -4.5; lim.knee.value = 0; lim.ratio.value = 20; lim.attack.value = 0.001; lim.release.value = 0.06;
    var sc = new Float32Array(4097);
    for (var si = 0; si < sc.length; si++){
      var sx = si / 2048 - 1, ax = Math.abs(sx);
      var sy = ax <= 0.8 ? ax : 0.8 + 0.17 * Math.tanh((ax - 0.8) / 0.17);
      sc[si] = sx < 0 ? -sy : sy;
    }
    var safety = ctx.createWaveShaper(); safety.curve = sc;
    var an = ctx.createAnalyser(); an.fftSize = 2048;
    mtone.connect(comp); comp.connect(lim); lim.connect(safety); safety.connect(ctx.destination); safety.connect(an);
    var dustG = ctx.createGain(); dustG.gain.value = 0; dustG.connect(mtone);
    eng = {dry: dry, drive: drive, crunch: crunch, wetLp: wetLp, wet: wet, mtone: mtone, comp: comp, lim: lim, safety: safety, an: an, dustG: dustG, dustSrc: null};
    noiseBuf = makeNoise(ctx, 2);
    eng.dustBuf = makeDust(ctx);
    applyMaster();
    allTracks().forEach(function(t){ applyAudio(t); });
    startMeter();
  }
  if (ctx.state !== 'running'){ try { ctx.resume(); } catch(e){} }
  return ctx;
}
function makeDust(c){
  var sr = c.sampleRate, len = Math.floor(sr * 6), b = c.createBuffer(2, len, sr);
  for (var ch = 0; ch < 2; ch++){
    var d = b.getChannelData(ch), lp = 0, hp = 0, prev = 0;
    for (var i = 0; i < len; i++){
      var w = Math.random() * 2 - 1;
      lp += 0.25 * (w - lp); hp = lp - prev; prev = lp;   // soft band-limited hiss
      d[i] = lp * 0.05 + hp * 0.03;
    }
    var pops = Math.floor(6 * 9);
    for (var p = 0; p < pops; p++){
      var at = Math.floor(Math.random() * (len - 600)), amp = (Math.random() < 0.15 ? 0.6 : 0.22) * (Math.random() * 0.7 + 0.3), sgn = Math.random() < 0.5 ? -1 : 1;
      var tl = 40 + Math.floor(Math.random() * 300);
      for (var j = 0; j < tl; j++) d[at + j] += sgn * amp * Math.exp(-j / (tl / 5)) * (j % 2 ? -0.6 : 1);
    }
    // gentle rumble
    var ph = Math.random() * 6;
    for (var k = 0; k < len; k++) d[k] += 0.012 * Math.sin(ph + k / sr * 2 * Math.PI * 33.3 / 60 * 2);
  }
  return b;
}
function applyMaster(){
  if (!ctx) return;
  var now = ctx.currentTime, a = mixM.crunch / 100;
  masterBus.gain.setTargetAtTime(mixM.vol / 100, now, 0.015);
  eng.crunch.curve = crunchCurve(a);
  eng.drive.gain.setTargetAtTime(1 + a * 2.5, now, 0.015);
  eng.wet.gain.setTargetAtTime(a * 0.75 / (1 + a * 0.6), now, 0.015);
  eng.dry.gain.setTargetAtTime(1 - a * 0.8, now, 0.015);
  eng.wetLp.frequency.setTargetAtTime(14000 - a * 9000, now, 0.015);
  eng.mtone.frequency.setTargetAtTime(toneFreq(mixM.tone), now, 0.015);
  eng.dustG.gain.setTargetAtTime(playing ? (mixM.dust / 100) * 0.9 : 0, now, 0.03);
}
function startDust(){
  if (!ctx || eng.dustSrc) return;
  var s = ctx.createBufferSource(); s.buffer = eng.dustBuf; s.loop = true; s.connect(eng.dustG); s.start();
  eng.dustSrc = s;
}
function stopDust(){ if (eng.dustSrc){ try { eng.dustSrc.stop(ctx.currentTime + 0.1); } catch(e){} eng.dustSrc = null; } }
var peak = {max: 0, hold: 0};
function startMeter(){
  var buf = new Float32Array(eng.an.fftSize);
  setInterval(function(){
    eng.an.getFloatTimeDomainData(buf);
    var m = 0; for (var i = 0; i < buf.length; i++){ var v = Math.abs(buf[i]); if (v > m) m = v; }
    if (m > peak.max) peak.max = m;
  }, 20);
}
function chainFor(tr){
  if (!tr.chain){
    var g = ctx.createGain(), f = ctx.createBiquadFilter();
    f.type = 'lowpass'; f.Q.value = 0.7;
    g.gain.value = audible(tr) ? tr.vol : 0; f.frequency.value = toneFreq(tr.tone);
    g.connect(f); f.connect(masterBus);
    tr.chain = {input: g, gain: g, filter: f};
  }
  return tr.chain;
}
function applyAudio(tr){
  if (!ctx) return;
  var ch = chainFor(tr), now = ctx.currentTime;
  ch.gain.gain.setTargetAtTime(audible(tr) ? tr.vol : 0, now, 0.012);
  ch.filter.frequency.setTargetAtTime(toneFreq(tr.tone), now, 0.012);
}
function applyAll(){ allTracks().forEach(applyAudio); }
function unlock(){
  var c = ensureCtx();
  try { var b = c.createBuffer(1, 1, 22050), src = c.createBufferSource(); src.buffer = b; src.connect(c.destination); src.start(0); } catch(e){}
}
document.addEventListener('pointerdown', unlock, {once: true, passive: true});
document.addEventListener('touchend', unlock, {once: true, passive: true});

function makeNoise(c, secs){
  var len = Math.floor(c.sampleRate * secs), buf = c.createBuffer(1, len, c.sampleRate), d = buf.getChannelData(0);
  for (var i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
  return buf;
}
function noiseSource(t, dur){
  var src = ctx.createBufferSource();
  src.buffer = noiseBuf;
  src.loop = true;
  src.start(t, Math.random() * 1.5);
  src.stop(t + dur + 0.05);
  return src;
}
function shaper(amount){
  var n = 1024, curve = new Float32Array(n), k = amount;
  for (var i = 0; i < n; i++){ var x = i * 2 / (n - 1) - 1; curve[i] = Math.tanh(k * x) / Math.tanh(k); }
  var ws = ctx.createWaveShaper(); ws.curve = curve; ws.oversample = '2x';
  return ws;
}
function envGain(t, peak, attack, decay){
  decay = decay * D;
  var g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.linearRampToValueAtTime(peak, t + attack);
  g.gain.exponentialRampToValueAtTime(0.0001, t + attack + decay);
  return g;
}

function tone(t, type, f0, f1, glide, peak, attack, decay, dest, sat){
  var o = ctx.createOscillator(); o.type = type;
  f0 = f0 * P; if (f1) f1 = f1 * P;
  o.frequency.setValueAtTime(f0, t);
  if (f1 && f1 !== f0) o.frequency.exponentialRampToValueAtTime(f1, t + glide);
  var g = envGain(t, peak, attack, decay);
  o.connect(g);
  if (sat){ var ws = shaper(sat); g.connect(ws); ws.connect(dest || master); }
  else g.connect(dest || master);
  o.start(t); o.stop(t + attack + decay * D + 0.05);
  return o;
}
function noiseHit(t, filterType, freq, q, peak, attack, decay, dest, sat, offset){
  var n = ctx.createBufferSource(); n.buffer = noiseBuf; n.loop = true;
  var f = ctx.createBiquadFilter(); f.type = filterType; f.frequency.value = freq * Math.sqrt(P); if (q) f.Q.value = q;
  var g = envGain(t + (offset || 0), peak, attack, decay);
  n.connect(f); f.connect(g);
  if (sat){ var ws = shaper(sat); g.connect(ws); ws.connect(dest || master); }
  else g.connect(dest || master);
  n.start(t, Math.random() * 1.5); n.stop(t + (offset || 0) + attack + decay * D + 0.05);
  return g;
}
function metal(t, freqs, dur, decay, peak, hpFreq, dest, detune){
  var out = ctx.createGain(); out.gain.value = 1;
  var hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = hpFreq * Math.sqrt(P);
  var g = envGain(t, peak, 0.001, decay);
  freqs.forEach(function(f){
    var o = ctx.createOscillator(); o.type = 'square'; o.frequency.value = f * P * (detune || 1);
    o.connect(out); o.start(t); o.stop(t + dur * D + 0.05);
  });
  out.connect(hp); hp.connect(g); g.connect(dest || master);
  return g;
}

// ----- Kick -----
function kick(t, v){
  if (v === 1){          // 808 Sub: deep sine, long tail
    tone(t, 'sine', 120, 41, 0.06, 1.0, 0.003, 0.9, master, 1.3);
    noiseHit(t, 'lowpass', 900, 0.7, 0.12, 0.001, 0.006);
    return;
  }
  if (v === 2){          // Dusty Thump: muffled, saturated, short
    var lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 420 * Math.sqrt(P);
    tone(t, 'sine', 135, 55, 0.05, 1.0, 0.002, 0.28, lp, 3.0);
    lp.connect(master);
    noiseHit(t, 'bandpass', 700, 0.8, 0.3, 0.001, 0.02);
    return;
  }
  if (v === 3){          // Tight Dry: short, clicky
    tone(t, 'triangle', 190, 62, 0.035, 0.95, 0.001, 0.15, master, 1.8);
    noiseHit(t, 'highpass', 1800, 0.7, 0.4, 0.001, 0.012);
    return;
  }
  // 0: 90s Punch (original)
  var o = ctx.createOscillator();
  o.type = 'triangle';
  o.frequency.setValueAtTime(150 * P, t);
  o.frequency.exponentialRampToValueAtTime(48 * P, t + 0.09);
  o.frequency.exponentialRampToValueAtTime(42 * P, t + 0.45 * D);
  var g = envGain(t, 1.0, 0.002, 0.42);
  var sat = shaper(1.6);
  o.connect(g); g.connect(sat); sat.connect(master);
  o.start(t); o.stop(t + 0.1 + 0.45 * D);
  var n = noiseSource(t, 0.01);
  var hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 2500;
  var cg = envGain(t, 0.25, 0.001, 0.008);
  n.connect(hp); hp.connect(cg); cg.connect(master);
}

// ----- Snare -----
function clapBursts(t, peak, decay, freq, dest, sat){
  [0, 0.011, 0.022].forEach(function(off, i){
    noiseHit(t, 'bandpass', freq, 1.1, peak * (i === 2 ? 0.8 : 1), 0.001, i === 2 ? decay : 0.012, dest, sat, off);
  });
}
function snare(t, v){
  if (v === 1){          // Dusty Vinyl: darker, crunchy, crackle
    var dOut = ctx.createGain(); dOut.gain.value = 0.45; dOut.connect(master);
    tone(t, 'triangle', 185, 150, 0.07, 0.5, 0.002, 0.1, dOut, 2.0);
    var lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 3200 * Math.sqrt(P);
    noiseHit(t, 'bandpass', 1300, 0.6, 0.5, 0.001, 0.17, lp, 3.5);
    lp.connect(dOut);
    noiseHit(t, 'highpass', 4000, 0.7, 0.18, 0.001, 0.004, dOut, 0, 0.05);
    noiseHit(t, 'highpass', 4000, 0.7, 0.12, 0.001, 0.003, dOut, 0, 0.11);
    return;
  }
  if (v === 2){          // Rimshot: sharp woody knock
    tone(t, 'triangle', 1700, 1500, 0.01, 0.45, 0.001, 0.035);
    tone(t, 'sine', 420, 380, 0.01, 0.35, 0.001, 0.03);
    noiseHit(t, 'highpass', 2500, 0.7, 0.55, 0.001, 0.025, master, 2.0);
    return;
  }
  if (v === 3){          // Clap-Snare: snare body + clap bursts
    tone(t, 'triangle', 200, 170, 0.06, 0.4, 0.002, 0.1);
    clapBursts(t, 0.45, 0.18, 1500, master, 1.8);
    noiseHit(t, 'highpass', 1000, 0.7, 0.38, 0.001, 0.16);
    return;
  }
  // 0: Crisp Crack (original)
  var o = ctx.createOscillator(); o.type = 'triangle';
  o.frequency.setValueAtTime(210 * P, t);
  o.frequency.exponentialRampToValueAtTime(170 * P, t + 0.08);
  var og = envGain(t, 0.55, 0.002, 0.12);
  o.connect(og); og.connect(master);
  o.start(t); o.stop(t + 0.06 + 0.12 * D);
  var o2 = ctx.createOscillator(); o2.type = 'sine';
  o2.frequency.setValueAtTime(330 * P, t);
  var o2g = envGain(t, 0.25, 0.002, 0.07);
  o2.connect(o2g); o2g.connect(master);
  o2.start(t); o2.stop(t + 0.06 + 0.07 * D);
  var n = noiseSource(t, 0.25 * D);
  var bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 1800 * Math.sqrt(P); bp.Q.value = 0.7;
  var hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 900 * Math.sqrt(P);
  var ng = envGain(t, 0.7, 0.001, 0.2);
  var sat = shaper(2.2);
  n.connect(bp); bp.connect(hp); hp.connect(ng); ng.connect(sat); sat.connect(master);
}

// metallic hat partials (square oscillators, classic 808-ish ratios)
var HAT_FREQS = [296, 370, 436, 547, 660, 836];
function hatMetal(t, dur, decay, peak, hpFreq){
  var out = ctx.createGain(); out.gain.value = 1;
  var hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = hpFreq * Math.sqrt(P);
  var bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 10000; bp.Q.value = 0.8;
  var g = envGain(t, peak, 0.001, decay);
  HAT_FREQS.forEach(function(f){
    var o = ctx.createOscillator(); o.type = 'square'; o.frequency.value = f * P;
    o.connect(out); o.start(t); o.stop(t + dur * D + 0.05);
  });
  out.connect(hp); hp.connect(bp); bp.connect(g);
  return g;
}

function closedHat(t, v){
  if (v === 1){          // Dusty: duller, noisier
    metal(t, HAT_FREQS, 0.07, 0.06, 0.14, 4500);
    noiseHit(t, 'bandpass', 6500, 0.8, 0.16, 0.001, 0.05);
  } else if (v === 2){   // Tight: very short tick
    metal(t, HAT_FREQS, 0.03, 0.022, 0.24, 8500);
  } else if (v === 3){   // Shaker: soft noise swish
    noiseHit(t, 'bandpass', 6000, 1.2, 0.55, 0.012, 0.07);
    noiseHit(t, 'highpass', 8000, 0.7, 0.2, 0.008, 0.05);
  } else {               // 0: Crisp (original)
    var g = hatMetal(t, 0.06, 0.05, 0.22, 7000);
    g.connect(master);
  }
  chokeOpenHat(t);
}
function openHat(t, v){
  chokeOpenHat(t);
  var g, gate = ctx.createGain(); gate.gain.value = 1;
  if (v === 1){          // Sizzle: long bright tail
    g = hatMetal(t, 0.9, 0.8, 0.2, 6000);
    noiseHit(t, 'highpass', 7000, 0.7, 0.12, 0.002, 0.7, gate);
  } else if (v === 2){   // Short: quick open hat
    g = hatMetal(t, 0.2, 0.15, 0.22, 6500);
  } else if (v === 3){   // Trashy: detuned, crunchy, mid-heavy
    var ws = shaper(4.0); ws.connect(gate);
    g = hatMetal(t, 0.5, 0.42, 0.2, 4000, ws, 0.91);
    metal(t, HAT_FREQS, 0.5, 0.4, 0.12, 4000, ws, 1.07);
    noiseHit(t, 'bandpass', 5000, 0.6, 0.18, 0.001, 0.35, ws, 2.0);
  } else {               // 0: Classic (original)
    g = hatMetal(t, 0.45, 0.38, 0.2, 6500);
  }
  g.connect(gate); gate.connect(master);
  openHatVoice = {gate: gate, t: t};
}
function chokeOpenHat(t){
  if (openHatVoice && t >= openHatVoice.t){
    try {
      openHatVoice.gate.gain.cancelScheduledValues(t);
      openHatVoice.gate.gain.setTargetAtTime(0, t, 0.008);
    } catch(e){}
    openHatVoice = null;
  }
}

// ----- Bass (root A1 = 55 Hz) -----
var bassVoice = null;
function bassOut(tr, t, len){
  // one bass note at a time per bass track
  var g = ctx.createGain(); g.gain.value = 1;
  var prev = bassVoice && bassVoice[tr.uid];
  if (prev && t >= prev.t){
    try { prev.g.gain.cancelScheduledValues(t); prev.g.gain.setTargetAtTime(0, t, 0.01); } catch(e){}
  }
  g.connect(master);
  if (!bassVoice) bassVoice = {};
  bassVoice[tr.uid] = {g: g, t: t};
  return g;
}
function bass(tr, t, v){
  var out = bassOut(tr, t, 1);
  if (v === 1){          // Warm Upright: soft pluck, rounded
    var lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.setValueAtTime(900, t);
    lp.frequency.exponentialRampToValueAtTime(220, t + 0.25 * D); lp.connect(out);
    tone(t, 'triangle', 55, 55, 0, 0.9, 0.008, 0.55, lp);
    tone(t, 'sine', 110, 110, 0, 0.25, 0.006, 0.3, lp);
    noiseHit(t, 'bandpass', 1200, 1.0, 0.12, 0.001, 0.015, lp);
    return;
  }
  if (v === 2){          // Gritty Synth: saw with filter bite
    var lp2 = ctx.createBiquadFilter(); lp2.type = 'lowpass'; lp2.Q.value = 4;
    lp2.frequency.setValueAtTime(1400, t); lp2.frequency.exponentialRampToValueAtTime(250, t + 0.18 * D);
    var ws = shaper(2.5); lp2.connect(ws); ws.connect(out);
    tone(t, 'sawtooth', 55, 55, 0, 0.55, 0.004, 0.45, lp2);
    tone(t, 'square', 55.4, 55.4, 0, 0.25, 0.004, 0.45, lp2);
    return;
  }
  if (v === 3){          // Deep Low: sub octave E1
    tone(t, 'sine', 41.2, 41.2, 0, 1.0, 0.01, 0.8, out, 1.2);
    return;
  }
  // 0: Sub 808
  tone(t, 'sine', 55, 55, 0, 0.95, 0.006, 0.7, out, 1.8);
  tone(t, 'triangle', 110, 110, 0, 0.12, 0.004, 0.3, out);
}

// ----- Clap -----
function clap(t, v){
  if (v === 1){          // Lo-Fi Clap: muffled
    var lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 2200 * Math.sqrt(P); lp.connect(master);
    clapBursts(t, 0.7, 0.2, 1000, lp, 2.5);
    return;
  }
  if (v === 2){          // Snap: finger snap, short and bright
    noiseHit(t, 'bandpass', 3200, 1.5, 0.8, 0.001, 0.045, master, 1.5);
    tone(t, 'triangle', 900, 600, 0.02, 0.2, 0.001, 0.03);
    return;
  }
  if (v === 3){          // Layered: clap + short snare noise
    clapBursts(t, 0.55, 0.22, 1300, master, 1.6);
    noiseHit(t, 'highpass', 1800, 0.7, 0.35, 0.001, 0.14);
    tone(t, 'triangle', 190, 160, 0.05, 0.3, 0.002, 0.08);
    return;
  }
  // 0: 90s Studio
  clapBursts(t, 0.65, 0.2, 1200, master, 1.4);
}

// ----- Perc -----
function perc(t, v){
  if (v === 1){          // Woodblock
    tone(t, 'sine', 820, 780, 0.02, 0.7, 0.001, 0.07);
    tone(t, 'sine', 1640, 1560, 0.02, 0.2, 0.001, 0.03);
    noiseHit(t, 'bandpass', 2000, 2, 0.2, 0.001, 0.008);
    return;
  }
  if (v === 2){          // Bongo
    tone(t, 'sine', 420, 330, 0.06, 0.85, 0.002, 0.22);
    tone(t, 'sine', 680, 600, 0.04, 0.2, 0.001, 0.08);
    noiseHit(t, 'bandpass', 2500, 1, 0.15, 0.001, 0.01);
    return;
  }
  if (v === 3){          // Cowbell
    var bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 2600 * Math.sqrt(P); bp.Q.value = 1.2; bp.connect(master);
    [540, 800].forEach(function(f){
      var o = ctx.createOscillator(); o.type = 'square'; o.frequency.value = f * P;
      var g = envGain(t, 0.28, 0.001, 0.28); o.connect(g); g.connect(bp);
      o.start(t); o.stop(t + 0.07 + 0.28 * D);
    });
    return;
  }
  // 0: Rim
  tone(t, 'triangle', 1700, 1500, 0.01, 0.45, 0.001, 0.035);
  tone(t, 'sine', 420, 380, 0.01, 0.35, 0.001, 0.03);
  noiseHit(t, 'highpass', 2500, 0.7, 0.5, 0.001, 0.025);
}

// ----- Stab: C minor 7 chord (C Eb G Bb) -----
var CM7G = [261.63, 311.13, 392.00, 466.16];
function stab(t, v){
  var CM7 = CM7G.map(function(f){ return f * P; });
  if (v === 1){          // Vinyl Brass: saw stab, filtered, slightly detuned
    var lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.Q.value = 1.5;
    lp.frequency.setValueAtTime(2600, t); lp.frequency.exponentialRampToValueAtTime(700, t + 0.3 * D);
    var ws = shaper(1.8); lp.connect(ws); ws.connect(master);
    CM7.forEach(function(f){
      tone(t, 'sawtooth', f, f, 0, 0.16, 0.01, 0.4, lp);
      tone(t, 'sawtooth', f * 1.006, f * 1.006, 0, 0.12, 0.01, 0.4, lp);
    });
    return;
  }
  if (v === 2){          // Dark Organ: sustained, darker
    var lp2 = ctx.createBiquadFilter(); lp2.type = 'lowpass'; lp2.frequency.value = 1100 * Math.sqrt(P); lp2.connect(master);
    CM7.forEach(function(f){
      var o = ctx.createOscillator(); o.type = 'sine'; o.frequency.value = f;
      var o2 = ctx.createOscillator(); o2.type = 'sine'; o2.frequency.value = f * 2;
      var g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.linearRampToValueAtTime(0.2, t + 0.015);
      g.gain.setValueAtTime(0.2, t + 0.35 * D);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.6 * D);
      var g2 = ctx.createGain(); g2.gain.value = 0.3;
      o.connect(g); o2.connect(g2); g2.connect(g); g.connect(lp2);
      o.start(t); o.stop(t + 0.05 + 0.6 * D); o2.start(t); o2.stop(t + 0.05 + 0.6 * D);
    });
    tone(t, 'sine', 130.81, 130.81, 0, 0.18, 0.015, 0.55, lp2);
    return;
  }
  if (v === 3){          // Jazz Piano: quick percussive decay
    CM7.forEach(function(f){
      tone(t, 'triangle', f, f, 0, 0.22, 0.002, 0.5);
      tone(t, 'sine', f * 2, f * 2, 0, 0.07, 0.002, 0.18);
      tone(t, 'sine', f * 3, f * 3, 0, 0.03, 0.002, 0.08);
    });
    noiseHit(t, 'bandpass', 2500, 1, 0.06, 0.001, 0.01);
    return;
  }
  // 0: Dusty Rhodes: soft FM-ish keys, muffled
  var lp3 = ctx.createBiquadFilter(); lp3.type = 'lowpass'; lp3.frequency.value = 1800 * Math.sqrt(P); lp3.connect(master);
  CM7.forEach(function(f){
    var car = ctx.createOscillator(); car.type = 'sine'; car.frequency.value = f;
    var mod = ctx.createOscillator(); mod.type = 'sine'; mod.frequency.value = f;
    var mg = envGain(t, f * 0.8, 0.002, 0.12);
    mod.connect(mg); mg.connect(car.frequency);
    var g = envGain(t, 0.2, 0.004, 0.7);
    car.connect(g); g.connect(lp3);
    car.start(t); car.stop(t + 0.1 + 0.7 * D); mod.start(t); mod.stop(t + 0.1 + 0.7 * D);
  });
}

// ----- FX -----
function fx(t, v){
  if (v === 1){          // Vinyl Scratch: sweeping bandpass noise, back and forth
    var n = ctx.createBufferSource(); n.buffer = noiseBuf; n.loop = true;
    var bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.Q.value = 3;
    var sp = Math.sqrt(P);
    bp.frequency.setValueAtTime(600 * sp, t);
    bp.frequency.exponentialRampToValueAtTime(3500 * sp, t + 0.12 * D);
    bp.frequency.exponentialRampToValueAtTime(700 * sp, t + 0.26 * D);
    bp.frequency.exponentialRampToValueAtTime(2800 * sp, t + 0.36 * D);
    var g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.7, t + 0.02);
    g.gain.setValueAtTime(0.7, t + 0.32 * D);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.4 * D);
    n.connect(bp); bp.connect(g); g.connect(master);
    n.start(t, Math.random()); n.stop(t + 0.45 * D);
    return;
  }
  if (v === 2){          // Tape Hit: saturated low thump + burst
    var ws = shaper(4); ws.connect(master);
    tone(t, 'sine', 160, 45, 0.08, 0.9, 0.002, 0.35, ws);
    noiseHit(t, 'lowpass', 2500, 0.7, 0.5, 0.001, 0.08, ws);
    return;
  }
  if (v === 3){          // Reverse Swell: rising noise swell that cuts off
    var n2 = ctx.createBufferSource(); n2.buffer = noiseBuf; n2.loop = true;
    var hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 1500 * Math.sqrt(P);
    var g2 = ctx.createGain();
    g2.gain.setValueAtTime(0.0001, t);
    g2.gain.exponentialRampToValueAtTime(0.6, t + 0.7 * D);
    g2.gain.linearRampToValueAtTime(0.0001, t + 0.72 * D);
    n2.connect(hp); hp.connect(g2); g2.connect(master);
    n2.start(t, Math.random()); n2.stop(t + 0.75 * D);
    metal(t, HAT_FREQS, 0.72, 0.7, 0.0001, 5000).gain.exponentialRampToValueAtTime(0.12, t + 0.68 * D);
    return;
  }
  // 0: Crash
  metal(t, HAT_FREQS, 1.6, 1.4, 0.16, 4500);
  noiseHit(t, 'highpass', 5000, 0.7, 0.25, 0.002, 1.2);
}


// ================= triggering =================
function trigger(tr, t){
  if (!audible(tr)) return;
  if (tr.type === 'sample'){ playChop(sample.selected, t); return; }
  var ch = chainFor(tr), save = master;
  master = ch.input; P = Math.pow(2, tr.pitch / 12); D = tr.decay;
  try { triggerVoice(tr, t); } finally { master = save; P = 1; D = 1; }
}
function triggerVoice(tr, t){
  var v = tr.variant, ty = tr.type;
  if (ty === 'kick') kick(t, v);
  else if (ty === 'snare') snare(t, v);
  else if (ty === 'hat') closedHat(t, v);
  else if (ty === 'open') openHat(t, v);
  else if (ty === 'bass') bass(tr, t, v);
  else if (ty === 'clap') clap(t, v);
  else if (ty === 'perc') perc(t, v);
  else if (ty === 'stab') stab(t, v);
  else if (ty === 'fx') fx(t, v);
}

// ================= sample chops =================
function resetStarts(){ sample.starts = []; for (var i = 0; i < sample.n; i++) sample.starts.push(i / sample.n); }
function chopRange(num){
  var a = sample.starts[num - 1], b = num < sample.n ? sample.starts[num] : 1;
  return [a, b];
}
function reverseBuf(buf){
  var r = new AudioBuffer({length: buf.length, numberOfChannels: buf.numberOfChannels, sampleRate: buf.sampleRate});
  for (var c = 0; c < buf.numberOfChannels; c++){
    var s = buf.getChannelData(c), d = r.getChannelData(c), L = s.length;
    for (var i = 0; i < L; i++) d[i] = s[L - 1 - i];
  }
  return r;
}
function playChop(num, t){
  var str = smpTrack;
  if (!sample.buf || !audible(str) || !num || num > sample.n) return;
  var chain = chainFor(str), dur = sample.buf.duration, rg = chopRange(num);
  var a = rg[0] * dur, len = Math.max(0.005, (rg[1] - rg[0]) * dur);
  var buf = sample.buf, off = a;
  len = len * str.decay;
  if (sample.reverse){
    if (!sample.rev) sample.rev = reverseBuf(sample.buf);
    buf = sample.rev;
    off = dur - rg[1] * dur;  // reversed slice: same region, played backwards from its end
  }
  len = Math.max(0.005, Math.min(len, dur - off));
  var rate = Math.pow(2, str.pitch / 12), playLen = len / rate;
  var fade = Math.min(0.012, playLen / 3);
  var L = sample.last;
  if (sample.choke && L && t < L.end){
    try { L.g.gain.cancelScheduledValues(t); L.g.gain.setValueAtTime(L.g.gain.value, t); L.g.gain.linearRampToValueAtTime(0, t + 0.006); L.src.stop(t + 0.012); } catch(e){}
    sample.chokes++;
  }
  var src = ctx.createBufferSource(); src.buffer = buf; src.playbackRate.value = rate;
  var g = ctx.createGain(), rel = Math.max(t + 0.003, t + playLen - fade);
  g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(1, t + 0.003);
  g.gain.setValueAtTime(1, rel); g.gain.linearRampToValueAtTime(0, rel + fade);
  src.connect(g); g.connect(chain.input);
  src.start(t, off, len); src.stop(t + playLen + 0.03);
  sample.last = {g: g, src: src, end: t + playLen, t: t};
  sample.plays.push({n: num, when: t, rate: rate, off: off, len: len, rev: sample.reverse});
  if (sample.plays.length > 64) sample.plays.shift();
}

// ================= sequencer =================
var curStep = 0, nextTime = 0, timer = null, vq = [], lastRef = null, recSkip = {};
function stepDur(){ return 60 / bpm / 4; }
function swingOff(){ return stepDur() * (swing / 100) * 0.62; }
function scheduleStep(step, t){
  allTracks().forEach(function(tr){
    var v = tr.steps[step];
    if (!v) return;
    if (recSkip[tr.uid] === step){ delete recSkip[tr.uid]; return; }
    if (tr.type === 'sample') playChop(v, t); else trigger(tr, t);
  });
}
function scheduler(){
  while (nextTime < ctx.currentTime + 0.12){
    var t = nextTime + (curStep % 2 ? swingOff() : 0);
    scheduleStep(curStep, t);
    vq.push({step: curStep, t: t});
    lastRef = {step: curStep, T: nextTime};
    nextTime += stepDur();
    curStep = (curStep + 1) % STEPS;
  }
}
function play(){
  ensureCtx();
  if (playing) return;
  playing = true; curStep = 0; vq = []; recSkip = {};
  nextTime = ctx.currentTime + 0.06;
  scheduler(); timer = setInterval(scheduler, 25);
  startDust(); applyMaster();
  setPlayUI();
}
function stop(){
  if (!playing) return;
  playing = false; clearInterval(timer); timer = null; vq = [];
  applyMaster(); setTimeout(function(){ if (!playing) stopDust(); }, 200);
  setPlayUI(); showStep(-1);
}
function nearestStep(){
  if (!playing || !lastRef) return -1;
  var k = Math.round((ctx.currentTime - lastRef.T) / stepDur());
  var s = ((lastRef.step + k) % STEPS + STEPS) % STEPS;
  return {step: s, future: k > 0};
}
var shownStep = -1;
function tick(){
  if (playing && ctx){
    var now = ctx.currentTime, s = -1;
    while (vq.length && vq[0].t <= now){ s = vq[0].step; vq.shift(); }
    if (s !== -1) showStep(s);
  }
  requestAnimationFrame(tick);
}

// ================= demo crate (rendered client-side) =================
var LOOP_BPM = 90;
function mtof(m){ return 440 * Math.pow(2, (m - 69) / 12); }
function renderLoop(kind){
  var sr = 44100, beat = 60 / LOOP_BPM, len = beat * 8;
  var oc = new OfflineAudioContext(2, Math.ceil(len * sr), sr);
  var bus = oc.createGain(); bus.gain.value = 0.5;
  var warm = oc.createBiquadFilter(); warm.type = 'lowpass'; warm.frequency.value = kind === 'soul' ? 7000 : 6000; warm.Q.value = 0.5;
  var hp = oc.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 35;
  var sat = oc.createWaveShaper(), c = new Float32Array(2048);
  for (var i = 0; i < c.length; i++){ var x = i / 1024 - 1; c[i] = Math.tanh(1.6 * x) / Math.tanh(1.6); }
  sat.curve = c;
  bus.connect(hp); hp.connect(warm); warm.connect(sat); sat.connect(oc.destination);
  function env(t, a, peakV, dec, end){
    var g = oc.createGain();
    g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(peakV, t + a);
    g.gain.setTargetAtTime(0.0001, t + a, dec);
    if (end) { g.gain.setTargetAtTime(0, end, 0.04); }
    return g;
  }
  function osc(type, f, t, stopT, dest, det){ var o = oc.createOscillator(); o.type = type; o.frequency.value = f; if (det) o.detune.value = det; o.connect(dest); o.start(t); o.stop(stopT); return o; }
  function panned(p){ var sp = oc.createStereoPanner(); sp.pan.value = p; sp.connect(bus); return sp; }
  // ---- instruments ----
  function rhodes(t, m, dur, vel, dest){
    var f = mtof(m), end = t + dur, g = env(t, 0.004, 0.16 * vel, 0.9, end); g.connect(dest);
    var car = osc('sine', f, t, end + 0.3, g);
    var mod = oc.createOscillator(); mod.frequency.value = f; var mg = oc.createGain();
    mg.gain.setValueAtTime(f * 1.6 * vel, t); mg.gain.setTargetAtTime(f * 0.15, t, 0.18);
    mod.connect(mg); mg.connect(car.frequency); mod.start(t); mod.stop(end + 0.3);
    var tine = oc.createOscillator(); tine.frequency.value = f * 7; var tg = env(t, 0.001, 0.03 * vel, 0.05); tine.connect(tg); tg.connect(dest); tine.start(t); tine.stop(t + 0.4);
    var o2g = env(t, 0.004, 0.04 * vel, 0.5, end); o2g.connect(dest); osc('sine', f * 2, t, end + 0.3, o2g);
  }
  function upright(t, m, dur, vel){
    var f = mtof(m), end = t + dur, lp = oc.createBiquadFilter(); lp.type = 'lowpass';
    lp.frequency.setValueAtTime(1400, t); lp.frequency.setTargetAtTime(380, t, 0.08); lp.connect(bus);
    var g = env(t, 0.006, 0.5 * vel, 0.35, end); g.connect(lp);
    osc('triangle', f, t, end + 0.2, g); var g2 = env(t, 0.004, 0.3 * vel, 0.5, end); g2.connect(lp); osc('sine', f, t, end + 0.2, g2);
    var n = oc.createBufferSource(); n.buffer = nb; var nf = oc.createBiquadFilter(); nf.type = 'bandpass'; nf.frequency.value = 900; var ng = env(t, 0.001, 0.08 * vel, 0.012); n.connect(nf); nf.connect(ng); ng.connect(lp); n.start(t); n.stop(t + 0.08);
  }
  function organ(t, m, dur, vel, dest){
    var f = mtof(m), end = t + dur, g = oc.createGain();
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(0.05 * vel, t + 0.03); g.gain.setValueAtTime(0.05 * vel, end - 0.05); g.gain.linearRampToValueAtTime(0, end);
    g.connect(dest);
    [[1, 1], [2, 0.6], [3, 0.35], [4, 0.25], [6, 0.12], [8, 0.08]].forEach(function(h){
      var hg = oc.createGain(); hg.gain.value = h[1]; hg.connect(g);
      var o = osc('sine', f * h[0], t, end + 0.05, hg);
      vib.connect(o.detune);
    });
  }
  function brass(t, m, dur, vel){
    var f = mtof(m), end = t + dur, lp = oc.createBiquadFilter(); lp.type = 'lowpass'; lp.Q.value = 2;
    lp.frequency.setValueAtTime(600, t); lp.frequency.linearRampToValueAtTime(3200, t + 0.04); lp.frequency.setTargetAtTime(900, t + 0.05, 0.12);
    var g = env(t, 0.02, 0.07 * vel, 0.25, end); lp.connect(g); g.connect(panned((m % 3 - 1) * 0.35));
    osc('sawtooth', f, t, end + 0.2, lp, -7); osc('sawtooth', f, t, end + 0.2, lp, 7);
  }
  function piano(t, m, dur, vel, dest){
    var f = mtof(m), end = t + dur;
    var g = env(t, 0.003, 0.13 * vel, 0.7 + (80 - m) * 0.01, end); g.connect(dest);
    var lp = oc.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.setValueAtTime(5000, t); lp.frequency.setTargetAtTime(1800, t, 0.3); lp.connect(g);
    osc('triangle', f, t, end + 0.3, lp, -3); osc('triangle', f, t, end + 0.3, lp, 3);
    var g2 = oc.createGain(); g2.gain.value = 0.25; g2.connect(lp); osc('sine', f * 2, t, end + 0.3, g2);
    var g3 = oc.createGain(); g3.gain.value = 0.08; g3.connect(lp); osc('sine', f * 3, t, end + 0.3, g3);
    var n = oc.createBufferSource(); n.buffer = nb; var ng = env(t, 0.001, 0.025 * vel, 0.01); var nf = oc.createBiquadFilter(); nf.type = 'highpass'; nf.frequency.value = 2000; n.connect(nf); nf.connect(ng); ng.connect(dest); n.start(t); n.stop(t + 0.05);
  }
  function brush(t, dur, vel, tap){
    var n = oc.createBufferSource(); n.buffer = nb; n.loop = true;
    var bp = oc.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = tap ? 3000 : 5500; bp.Q.value = 0.8;
    var g = oc.createGain();
    if (tap){ g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(0.09 * vel, t + 0.004); g.gain.setTargetAtTime(0.0001, t + 0.004, 0.05); }
    else { g.gain.setValueAtTime(0.0001, t); g.gain.linearRampToValueAtTime(0.03 * vel, t + dur * 0.5); g.gain.linearRampToValueAtTime(0.0001, t + dur); }
    n.connect(bp); bp.connect(g); g.connect(panned(tap ? -0.2 : 0.25)); n.start(t, Math.random()); n.stop(t + dur + 0.3);
  }
  var nb = oc.createBuffer(1, sr, sr), nd = nb.getChannelData(0);
  for (var q = 0; q < nd.length; q++) nd[q] = Math.random() * 2 - 1;
  var vib = oc.createOscillator(); vib.frequency.value = 5.8; var vibG = oc.createGain(); vibG.gain.value = 6; vib.connect(vibG); vib.start(0); vib.stop(len + 1);
  vib = vibG;
  var B = beat;
  if (kind === 'rhodes'){
    var trem = oc.createGain(), lfo = oc.createOscillator(), lg = oc.createGain();
    lfo.frequency.value = 4.2; lg.gain.value = 0.25; lfo.connect(lg); lg.connect(trem.gain); trem.gain.value = 0.8; lfo.start(0); lfo.stop(len + 1);
    var pan = oc.createStereoPanner(), pl = oc.createOscillator(), pg = oc.createGain(); pl.frequency.value = 2.1; pg.gain.value = 0.35; pl.connect(pg); pg.connect(pan.pan); pl.start(0); pl.stop(len + 1);
    trem.connect(pan); pan.connect(bus);
    var chords = [[55, 59, 60, 64], [57, 60, 64, 67], [53, 57, 60, 64], [56, 62, 64, 67]];
    var roots = [[33, 45], [29, 41], [38, 45], [40, 44]];
    chords.forEach(function(ch, ci){
      var t0 = ci * 2 * B;
      ch.forEach(function(m, k){ rhodes(t0 + k * 0.012, m, B * 1.35, 1, trem); });
      ch.forEach(function(m){ rhodes(t0 + B * 1.5 + 0.02, m + (m === ch[ch.length - 1] ? 2 : 0), B * 0.45, 0.55, trem); });
      upright(t0, roots[ci][0], B * 1.2, 1);
      upright(t0 + B * 1.5 + 0.03, roots[ci][1], B * 0.42, 0.6);
    });
  } else if (kind === 'soul'){
    var org = panned(0.15);
    var sc = [[58, 62, 63, 67], [56, 60, 63, 67], [56, 60, 63, 65], [56, 62, 65, 68]];
    var sr2 = [39, 44, 41, 46];
    sc.forEach(function(ch, ci){
      var t0 = ci * 2 * B;
      ch.forEach(function(m){ organ(t0, m, B * 2 - 0.02, 1, org); });
      [0, 0.75 + 0.06, 1.5].forEach(function(o, k){ ch.slice(1).forEach(function(m){ brass(t0 + o * B, m + 12, B * (k === 2 ? 0.4 : 0.22), k === 0 ? 1 : 0.7); }); });
      upright(t0, sr2[ci] - 12, B * 0.9, 1.1);
      upright(t0 + B, sr2[ci] - 12 + 7, B * 0.5, 0.7);
      upright(t0 + B * 1.5 + 0.05, sr2[ci] - 12 + 12, B * 0.45, 0.6);
    });
  } else {
    var pnoBus = panned(-0.1), sw = B / 3;
    var jc = [[53, 57, 60, 64], [53, 59, 64], [52, 55, 59, 62], [55, 61, 65]];
    var walk = [38, 41, 43, 35, 36, 40, 45, 37];
    jc.forEach(function(ch, ci){
      var t0 = ci * 2 * B;
      ch.forEach(function(m, k){ piano(t0 + k * 0.008, m, B * 0.9, 0.95, pnoBus); });
      ch.forEach(function(m, k){ piano(t0 + B + 2 * sw + k * 0.008, m, B * 0.6, 0.6, pnoBus); });
    });
    walk.forEach(function(m, i){ upright(i * B, m, B * 0.92, i % 2 ? 0.75 : 0.95); });
    for (var bt = 0; bt < 8; bt++){
      brush(bt * B, B * 0.95, 0.9, false);
      if (bt % 2) brush(bt * B, 0.2, 1, true);
      brush(bt * B + 2 * sw, 0.15, 0.45, true);
    }
    var top = [76, 74, 72, 74];
    top.forEach(function(m, i){ piano(i * 2 * B + B * 0.5 + sw, m, B * 0.5, 0.45, pnoBus); });
  }
  return oc.startRendering().then(function(buf){
    var pk = 0;
    for (var ch = 0; ch < buf.numberOfChannels; ch++){ var d = buf.getChannelData(ch); for (var i = 0; i < d.length; i++){ var v = Math.abs(d[i]); if (v > pk) pk = v; } }
    var gN = pk > 0 ? 0.89 / pk : 1;
    for (var ch2 = 0; ch2 < buf.numberOfChannels; ch2++){ var d2 = buf.getChannelData(ch2); for (var j = 0; j < d2.length; j++) d2[j] *= gN; }
    return buf;
  });
}
var demoCache = {};
var decCtx = null;
function decodeAB(ab){
  if (!decCtx) decCtx = new OfflineAudioContext(2, 1, 44100);
  return new Promise(function(res, rej){
    var p = decCtx.decodeAudioData(ab, res, rej);
    if (p && p.then) p.then(res, rej);
  });
}
function loadDemo(key, btn){
  var src = btn && btn.getAttribute('data-src');
  var title = btn ? btn.querySelector('b').textContent : key;
  setInfo('Loading ' + title + '\u2026');
  var p = demoCache[key] ? Promise.resolve(demoCache[key]) : (src ? fetch(src).then(function(r){ if (!r.ok) throw new Error('HTTP ' + r.status); return r.arrayBuffer(); }).then(decodeAB) : renderLoop(key));
  return p.then(function(buf){ demoCache[key] = buf; setSample(buf, title, key); })
    .catch(function(e){ setInfo('Could not load ' + title); toast('Could not load ' + title); console.warn(e); });
}
function setSample(buf, name, demo){
  var maxS = 60;
  if (buf.duration > maxS){
    var nb = new AudioBuffer({length: Math.floor(maxS * buf.sampleRate), numberOfChannels: buf.numberOfChannels, sampleRate: buf.sampleRate});
    for (var c = 0; c < buf.numberOfChannels; c++) nb.copyToChannel(buf.getChannelData(c).subarray(0, nb.length), c);
    buf = nb; toast('Long file \u2014 using the first 60 seconds');
  }
  sample.buf = buf; sample.rev = null; sample.name = name; sample.demo = demo || ''; sample.last = null;
  resetStarts(); sample.selected = 1; sample.peaks = null;
  setInfo(name + ' \u00b7 ' + buf.duration.toFixed(2) + 's');
  renderChop(); renderPadChops();
}

// ================= UI helpers =================
function $(id){ return document.getElementById(id); }
function el(tag, cls, txt){ var e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; }
var toastT = null;
function toast(msg){ var t = $('toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(function(){ t.hidden = true; }, 1800); }
function setInfo(s){ $('sampInfo').textContent = s; }
function tname(tr){ return TYPES[tr.type].name; }
function vname(tr){ return TYPES[tr.type].variants[tr.variant]; }
var binds = [];
function fmtPct(n){ return Math.round(n) + '%'; }
function fmtSt(n){ return (n > 0 ? '+' : '') + n + ' st'; }
function slider(parent, o){
  var row = el('div', 'ctl'), lab = el('label', null, o.label), inp = el('input'), out = el('output');
  inp.type = 'range'; inp.min = o.min; inp.max = o.max; inp.step = o.step || 1;
  if (o.color) row.style.setProperty('--c', o.color);
  inp.setAttribute('aria-label', o.aria || o.label);
  if (o.key) inp.dataset.k = o.key;
  row.appendChild(lab); row.appendChild(inp); row.appendChild(out); parent.appendChild(row);
  var b = {inp: inp, out: out, o: o};
  inp.addEventListener('input', function(){ o.set(+inp.value); updateBinds(); if (o.after) o.after(); });
  binds.push(b); paintSlider(b);
  return inp;
}
function paintSlider(b){
  var v = b.o.get();
  if (document.activeElement !== b.inp || +b.inp.value !== v) b.inp.value = v;
  b.out.textContent = b.o.fmt(v);
  b.inp.style.setProperty('--p', ((v - b.o.min) / (b.o.max - b.o.min) * 100) + '%');
}
function toggle(btn, get, txt){ binds.push({tog: btn, get: get, txt: txt}); }
function updateBinds(){
  binds = binds.filter(function(b){ return (b.inp || b.tog).isConnected; });
  binds.forEach(function(b){
    if (b.inp) paintSlider(b);
    else { var on = !!b.get(); b.tog.classList.toggle('on', on); if (b.txt) b.tog.textContent = b.txt(on); }
  });
}
function holdRepeat(btn, fn){
  var iv = null, to = null;
  function end(){ clearTimeout(to); clearInterval(iv); to = iv = null; }
  btn.addEventListener('pointerdown', function(e){ e.preventDefault(); fn(); to = setTimeout(function(){ iv = setInterval(fn, 70); }, 380); });
  ['pointerup','pointerleave','pointercancel'].forEach(function(ev){ btn.addEventListener(ev, end); });
  btn.addEventListener('click', function(e){ if (e.detail === 0) fn(); });
}
function refresh(){ updateBinds(); renderPills(); renderGridState(); updatePadStates(); }

// ================= transport =================
function setPlayUI(){
  var b = $('play'); b.classList.toggle('on', playing);
  b.querySelector('.ico').innerHTML = playing ? '&#9632;' : '&#9654;';
  $('playTxt').textContent = playing ? 'STOP' : 'PLAY';
  b.setAttribute('aria-label', playing ? 'Stop' : 'Play');
}
$('play').addEventListener('click', function(){ if (playing) stop(); else play(); });
function setBpm(n){ bpm = Math.max(65, Math.min(130, Math.round(n))); $('bpmVal').textContent = bpm; }
holdRepeat($('bpmDn'), function(){ setBpm(bpm - 1); });
holdRepeat($('bpmUp'), function(){ setBpm(bpm + 1); });
function setSwing(n){ swing = Math.max(0, Math.min(65, Math.round(n))); updateBinds(); }
(function(){
  var inp = $('swingTop'), out = $('swingTopVal');
  var b = {inp: inp, out: out, o: {min: 0, max: 65, get: function(){ return swing; }, fmt: fmtPct}};
  binds.push(b);
  inp.addEventListener('input', function(){ setSwing(+inp.value); });
})();
var mini = $('mini');
for (var mi = 0; mi < STEPS; mi++){ var ic = el('i'); if (mi % 4 === 0) ic.className = 'b'; mini.appendChild(ic); }
function showStep(s){
  if (s === shownStep) return;
  var prev = shownStep; shownStep = s;
  if (prev >= 0){ mini.children[prev].classList.remove('on'); if (bigCells[prev]) bigCells[prev].classList.remove('ph'); allCols(prev, false); }
  if (s >= 0){ mini.children[s].classList.add('on'); if (bigCells[s]) bigCells[s].classList.add('ph'); allCols(s, true); }
}
$('presetSel').addEventListener('change', function(){ loadPreset(this.value); });

// ================= tabs =================
var curTab = 'pads';
function setTab(t){
  curTab = t;
  document.querySelectorAll('#tabs button').forEach(function(b){ b.classList.toggle('on', b.dataset.tab === t); });
  document.querySelectorAll('.view').forEach(function(v){ v.classList.toggle('on', v.dataset.view === t); });
  window.scrollTo(0, 0);
  if (t === 'chop') requestAnimationFrame(drawWave);
}
document.querySelectorAll('#tabs button').forEach(function(b){ b.addEventListener('click', function(){ setTab(b.dataset.tab); }); });

// ================= PADS =================
var padMode = 'kit', padEls = {}, padTimers = {};
function segInit(id, attr, fn){
  var seg = $(id);
  seg.querySelectorAll('button').forEach(function(b){ b.addEventListener('click', function(){
    seg.querySelectorAll('button').forEach(function(x){ x.classList.toggle('on', x === b); });
    fn(b.dataset[attr]);
  }); });
}
function setSeg(id, attr, val){ $(id).querySelectorAll('button').forEach(function(x){ x.classList.toggle('on', x.dataset[attr] === String(val)); }); }
segInit('padMode', 'pm', function(m){ padMode = m; $('padGrid').hidden = m !== 'kit'; $('addSound').hidden = m !== 'kit'; $('addSheet').hidden = true; renderPadChops(); });
$('liveRec').addEventListener('click', function(){ liveRec = !liveRec; this.classList.toggle('on', liveRec); toast(liveRec ? 'LIVE REC on \u2014 hit PLAY and tap pads' : 'LIVE REC off'); });
var KIT_KEYS = ['1','2','3','4'], KIT_KEYS2 = ['a','s','d','f'], ADD_KEYS = ['5','6','7','8','9'], CHOP_KEYS = ['q','w','e','r','t','y','u','i'];
function keyFor(tr){
  var core = tracks.filter(function(t){ return t.core; }), added = tracks.filter(function(t){ return !t.core; });
  var ci = core.indexOf(tr); if (ci >= 0) return KIT_KEYS[ci] + ' / ' + KIT_KEYS2[ci].toUpperCase();
  var ai = added.indexOf(tr); return ai >= 0 && ai < 5 ? ADD_KEYS[ai] : '';
}
function flash(pad, key){
  pad.classList.remove('hit'); void pad.offsetWidth; pad.classList.add('hit');
  clearTimeout(padTimers[key]); padTimers[key] = setTimeout(function(){ pad.classList.remove('hit'); }, 110);
}
function recWrite(tr, val){
  if (!liveRec || !playing) return;
  var ns = nearestStep(); if (!ns || ns.step < 0) return;
  tr.steps[ns.step] = val;
  if (ns.future) recSkip[tr.uid] = ns.step;
  renderPills(); renderGridState();
}
function hitPad(tr){
  ensureCtx(); trigger(tr, ctx.currentTime + 0.003);
  if (padEls[tr.uid]) flash(padEls[tr.uid], tr.uid);
  recWrite(tr, 1);
}
function hitChop(n){
  if (!sample.buf) return;
  ensureCtx(); sample.selected = n; playChop(n, ctx.currentTime + 0.003);
  document.querySelectorAll('[data-chop="' + n + '"]').forEach(function(p){ flash(p, 'c' + n + p.parentNode.id); });
  recWrite(smpTrack, n);
  markSelChop();
}
function cycleVariant(tr, dir){
  tr.variant = (tr.variant + (dir || 1) + 4) % 4;
  ensureCtx(); trigger(tr, ctx.currentTime + 0.003);
  renderPads(); renderMixVariant(tr);
}
function renderPads(){
  var g = $('padGrid'); g.innerHTML = ''; padEls = {};
  tracks.forEach(function(tr){
    var pad = el('button', 'pad'); pad.type = 'button'; pad.style.setProperty('--c', TYPES[tr.type].color);
    pad.dataset.uid = tr.uid; pad.setAttribute('aria-label', tname(tr) + ' pad');
    pad.appendChild(el('span', 'pk', keyFor(tr)));
    pad.appendChild(el('span', 'pn', TYPES[tr.type].short));
    var vc = el('span', 'vchip', '\u21bb ' + vname(tr)); vc.setAttribute('role', 'button'); vc.setAttribute('aria-label', 'Change ' + tname(tr) + ' sound');
    vc.addEventListener('pointerdown', function(e){ e.stopPropagation(); });
    vc.addEventListener('click', function(e){ e.stopPropagation(); cycleVariant(tr, 1); });
    pad.appendChild(vc);
    if (!tr.core){
      var x = el('span', 'rmx', '\u00d7'); x.setAttribute('role', 'button'); x.setAttribute('aria-label', 'Remove ' + tname(tr));
      x.addEventListener('pointerdown', function(e){ e.stopPropagation(); });
      x.addEventListener('click', function(e){ e.stopPropagation(); removeTrack(tr); });
      pad.appendChild(x);
    }
    pad.addEventListener('pointerdown', function(e){ if (e.button > 0) return; hitPad(tr); });
    pad.addEventListener('click', function(e){ if (e.detail === 0) hitPad(tr); });
    pad.addEventListener('contextmenu', function(e){ e.preventDefault(); });
    padEls[tr.uid] = pad; g.appendChild(pad);
  });
  updatePadStates();
  renderAddList();
}
function updatePadStates(){
  tracks.forEach(function(tr){
    var p = padEls[tr.uid]; if (!p) return;
    var off = !audible(tr); p.classList.toggle('muted', off);
    var mb = p.querySelector('.mb');
    if (off && !mb){ mb = el('span', 'mb', tr.muted ? 'M' : 'S'); p.appendChild(mb); }
    else if (!off && mb) mb.remove();
    if (mb) mb.textContent = tr.muted ? 'M' : 'SOLO';
  });
}
function chopPadsInto(g, cls){
  g.innerHTML = '';
  for (var n = 1; n <= sample.n; n++){
    (function(n){
      var p = el('button', 'pad'); p.type = 'button'; p.style.setProperty('--c', TYPES.sample.color);
      p.dataset.chop = n; p.setAttribute('aria-label', 'Chop ' + n);
      p.appendChild(el('span', 'pk', CHOP_KEYS[n - 1].toUpperCase()));
      p.appendChild(el('span', 'pn', String(n)));
      p.addEventListener('pointerdown', function(e){ if (e.button > 0) return; hitChop(n); });
      p.addEventListener('click', function(e){ if (e.detail === 0) hitChop(n); });
      p.addEventListener('contextmenu', function(e){ e.preventDefault(); });
      g.appendChild(p);
    })(n);
  }
  markSelChop();
}
function renderPadChops(){
  var g = $('padChops'), note = $('padChopsNote'), show = padMode === 'chops';
  g.hidden = !show || !sample.buf; note.hidden = !show || !!sample.buf;
  note.textContent = 'Load a sample in the CHOP tab to finger-drum it here.';
  if (show && sample.buf) chopPadsInto(g);
}
function markSelChop(){ document.querySelectorAll('[data-chop]').forEach(function(p){ p.classList.toggle('sel', +p.dataset.chop === sample.selected); }); }
$('addSound').addEventListener('click', function(){ var s = $('addSheet'); s.hidden = !s.hidden; renderAddList(); });
$('addClose').addEventListener('click', function(){ $('addSheet').hidden = true; });
function renderAddList(){
  var l = $('addList'); l.innerHTML = '';
  ADDABLE.forEach(function(type){
    var b = el('button', null, '+ ' + TYPES[type].name); b.type = 'button'; b.style.setProperty('--c', TYPES[type].color);
    b.disabled = tracks.some(function(t){ return t.type === type; });
    b.addEventListener('click', function(){ addTrack(type); });
    l.appendChild(b);
  });
}
function addTrack(type){
  if (tracks.some(function(t){ return t.type === type; })) return;
  var tr = newTrack(type); tracks.push(tr);
  if (ctx) applyAudio(tr);
  $('addSheet').hidden = true;
  structureChanged(); toast(TYPES[type].name + ' added');
}
function removeTrack(tr){
  var i = tracks.indexOf(tr); if (i < 0 || tr.core) return;
  tracks.splice(i, 1);
  if (tr.chain){ try { tr.chain.filter.disconnect(); } catch(e){} }
  if (selUid === tr.uid) selUid = tracks[0].uid;
  structureChanged();
}
function structureChanged(){ renderPads(); renderPills(); buildAllGrid(); renderGridState(); renderMix(); }

// ================= STEPS =================
var selUid = tracks[0].uid, stepView = 'one', stampChop = 1, bigCells = [], allCells = {};
function selTrack(){ return findTrack(selUid) || tracks[0]; }
function renderPills(){
  var p = $('pills'); p.innerHTML = '';
  allTracks().forEach(function(tr){
    var b = el('button', 'pill' + (tr.uid === selUid ? ' on' : '')); b.type = 'button'; b.style.setProperty('--c', TYPES[tr.type].color);
    b.appendChild(document.createTextNode(TYPES[tr.type].name));
    var c = stepCount(tr); b.appendChild(el('i', null, c));
    if (!audible(tr)) b.appendChild(el('span', 'm', tr.muted ? 'M' : 'S'));
    b.addEventListener('click', function(){ selUid = tr.uid; if (stepView === 'all'){ stepView = 'one'; setSeg('stepView', 'sv', 'one'); } renderPills(); renderGridState(); });
    p.appendChild(b);
  });
}
function buildBigGrid(){
  var g = $('bigGrid'); g.innerHTML = ''; bigCells = [];
  for (var r = 0; r < 4; r++){
    var row = el('div', 'brow'); row.appendChild(el('div', 'bl', String(r + 1)));
    for (var c = 0; c < 4; c++){
      (function(s){
        var b = el('button', 'step' + (s % 4 === 0 ? ' dn' : '')); b.type = 'button'; b.dataset.step = s;
        b.addEventListener('click', function(){ toggleStep(selTrack(), s); });
        row.appendChild(b); bigCells.push(b);
      })(r * 4 + c);
    }
    g.appendChild(row);
  }
}
function toggleStep(tr, s){
  if (tr.type === 'sample'){
    var cur = tr.steps[s];
    tr.steps[s] = cur === stampChop ? 0 : stampChop;
    if (tr.steps[s] && sample.buf){ ensureCtx(); playChop(stampChop, ctx.currentTime + 0.003); }
  } else {
    tr.steps[s] = tr.steps[s] ? 0 : 1;
    if (tr.steps[s] && !playing){ ensureCtx(); trigger(tr, ctx.currentTime + 0.003); }
  }
  renderPills(); renderGridState();
}
function buildAllGrid(){
  var g = $('allGrid'); g.innerHTML = ''; allCells = {};
  allTracks().forEach(function(tr){
    var row = el('div', 'arow'); row.style.setProperty('--c', TYPES[tr.type].color);
    var nm = el('button', 'an', TYPES[tr.type].short); nm.type = 'button';
    nm.addEventListener('click', function(){ selUid = tr.uid; stepView = 'one'; setSeg('stepView', 'sv', 'one'); applyStepView(); renderPills(); renderGridState(); });
    row.appendChild(nm);
    var cs = el('div', 'acells'); allCells[tr.uid] = [];
    for (var s = 0; s < STEPS; s++){
      (function(s){
        var c = el('button', 'ac' + (s > 0 && s % 4 === 0 ? ' g' : '')); c.type = 'button';
        c.setAttribute('aria-label', TYPES[tr.type].name + ' step ' + (s + 1));
        c.addEventListener('click', function(){ toggleStep(tr, s); });
        cs.appendChild(c); allCells[tr.uid].push(c);
      })(s);
    }
    row.appendChild(cs); g.appendChild(row);
  });
}
function allCols(s, on){ Object.keys(allCells).forEach(function(k){ var c = allCells[k][s]; if (c) c.classList.toggle('ph', on); }); }
function renderGridState(){
  var tr = selTrack(), col = TYPES[tr.type].color, isS = tr.type === 'sample';
  $('bigGrid').style.setProperty('--c', col);
  bigCells.forEach(function(b, s){
    var v = tr.steps[s]; b.classList.toggle('on', !!v);
    b.innerHTML = '';
    var sn = el('span', 'sn', String(s + 1)); b.appendChild(sn);
    if (v && isS) b.appendChild(document.createTextNode(v));
    else if (v) b.appendChild(document.createTextNode('\u25cf'));
    b.setAttribute('aria-label', 'Step ' + (s + 1) + (v ? ' on' : ' off'));
  });
  $('stampRow').hidden = !isS || stepView !== 'one';
  if (isS) renderStamp();
  allTracks().forEach(function(t){
    var cs = allCells[t.uid]; if (!cs) return;
    cs.forEach(function(c, s){ var v = t.steps[s]; c.classList.toggle('on', !!v); c.textContent = t.type === 'sample' && v ? v : ''; });
    var nm = cs[0].parentNode.previousSibling; nm.classList.toggle('m', !audible(t));
  });
  $('clearTrack').textContent = stepView === 'all' ? 'CLEAR ALL' : 'CLEAR ' + TYPES[tr.type].short;
}
function renderStamp(){
  var w = $('stampBtns'); w.innerHTML = ''; w.style.setProperty('--c', TYPES.sample.color);
  if (stampChop > sample.n) stampChop = 1;
  for (var n = 1; n <= sample.n; n++){
    (function(n){
      var b = el('button', n === stampChop ? 'on' : '', String(n)); b.type = 'button'; b.setAttribute('aria-label', 'Stamp chop ' + n);
      b.addEventListener('click', function(){ stampChop = n; if (sample.buf){ ensureCtx(); playChop(n, ctx.currentTime + 0.003); } renderStamp(); });
      w.appendChild(b);
    })(n);
  }
}
function applyStepView(){ $('bigGrid').hidden = stepView !== 'one'; $('allGrid').hidden = stepView !== 'all'; renderGridState(); }
segInit('stepView', 'sv', function(v){ stepView = v; applyStepView(); });
$('clearTrack').addEventListener('click', function(){
  if (stepView === 'all') allTracks().forEach(function(t){ t.steps.fill(0); });
  else selTrack().steps.fill(0);
  renderPills(); renderGridState();
});
slider($('patSwing'), {label: 'Swing', min: 0, max: 65, get: function(){ return swing; }, set: setSwing, fmt: fmtPct, aria: 'Pattern swing'});
document.querySelectorAll('#presetPills button').forEach(function(b){ b.addEventListener('click', function(){ loadPreset(b.dataset.preset); }); });

var PRESETS = {
  ny:    {swing: 28, steps: {kick:[0,8,10],         snare:[4,12], hat:[0,2,4,6,8,10,12],    open:[14]}},
  hard:  {swing: 18, steps: {kick:[0,3,7,8,10,14],  snare:[4,12], hat:[0,2,4,6,8,10,12,14], open:[]}},
  dusty: {swing: 54, steps: {kick:[0,6,10],         snare:[4,12], hat:[0,2,4,6,8,10,12],    open:[14]}}
};
function loadPreset(name){
  currentPreset = name;
  if (name === 'clear') allTracks().forEach(function(t){ t.steps.fill(0); });
  else {
    var pr = PRESETS[name];
    tracks.forEach(function(tr){ if (tr.core) for (var i = 0; i < STEPS; i++) tr.steps[i] = pr.steps[tr.type].indexOf(i) !== -1 ? 1 : 0; });
    setSwing(pr.swing);
  }
  $('presetSel').value = name;
  document.querySelectorAll('#presetPills button').forEach(function(b){ b.classList.toggle('on', b.dataset.preset === name); });
  renderPills(); renderGridState();
}

// ================= CHOP =================
document.querySelectorAll('#crate button').forEach(function(b){ b.addEventListener('click', function(){
  document.querySelectorAll('#crate button').forEach(function(x){ x.classList.toggle('on', x === b); });
  loadDemo(b.dataset.demo, b);
}); });
$('uploadBtn').addEventListener('click', function(){ $('file').click(); });
$('file').addEventListener('change', function(){
  var f = this.files && this.files[0]; if (!f) return;
  setInfo('Loading ' + f.name + '\u2026');
  f.arrayBuffer().then(decodeAB).then(function(buf){
    document.querySelectorAll('#crate button').forEach(function(x){ x.classList.remove('on'); });
    setSample(buf, f.name.replace(/\.[^.]+$/, ''), 'upload'); toast('Loaded ' + f.name);
  }).catch(function(){ setInfo('Could not read that file \u2014 try MP3, WAV, M4A or OGG'); toast('Could not read that audio file'); });
  this.value = '';
});
segInit('chopCount', 'n', function(n){ sample.n = +n; resetStarts(); if (sample.selected > sample.n) sample.selected = 1; clampSampleSteps(); renderChop(); renderPadChops(); renderGridState(); });
function clampSampleSteps(){ smpTrack.steps = smpTrack.steps.map(function(v){ return v > sample.n ? 0 : v; }); renderPills(); }
$('resetSlices').addEventListener('click', function(){ resetStarts(); drawWave(); });
var wave = $('wave'), wctx = wave.getContext('2d'), drag = -1;
function computePeaks(w){
  var d0 = sample.buf.getChannelData(0), d1 = sample.buf.numberOfChannels > 1 ? sample.buf.getChannelData(1) : d0;
  var per = d0.length / w, pk = new Float32Array(w);
  for (var x = 0; x < w; x++){
    var a = Math.floor(x * per), b = Math.min(d0.length, Math.floor((x + 1) * per)), m = 0;
    for (var i = a; i < b; i += 4){ var v = Math.abs(d0[i] + d1[i]) * 0.5; if (v > m) m = v; }
    pk[x] = m;
  }
  var mx = 0; for (var k = 0; k < w; k++) if (pk[k] > mx) mx = pk[k];
  if (mx > 0) for (var j = 0; j < w; j++) pk[j] /= mx;
  return pk;
}
function drawWave(){
  var dpr = window.devicePixelRatio || 1, cw = wave.clientWidth, ch = wave.clientHeight;
  if (!cw) return;
  if (wave.width !== Math.round(cw * dpr)){ wave.width = Math.round(cw * dpr); wave.height = Math.round(ch * dpr); sample.peaks = null; }
  var W = wave.width, H = wave.height;
  wctx.clearRect(0, 0, W, H);
  if (!sample.buf){ wctx.fillStyle = '#666'; wctx.font = (14 * dpr) + 'px sans-serif'; wctx.fillText('No sample loaded', 12 * dpr, H / 2); return; }
  if (!sample.peaks || sample.peaks.length !== W) sample.peaks = computePeaks(W);
  var top = 22 * dpr, mid = top + (H - top) / 2, amp = (H - top) / 2 - 4 * dpr;
  for (var n = 1; n <= sample.n; n++){
    var r = chopRange(n), x0 = r[0] * W, x1 = r[1] * W;
    wctx.fillStyle = n === sample.selected ? 'rgba(255,224,138,0.18)' : (n % 2 ? 'rgba(255,255,255,0.03)' : 'rgba(255,255,255,0.06)');
    wctx.fillRect(x0, top, x1 - x0, H - top);
  }
  for (var x = 0; x < W; x++){
    var fr = x / W, sel = fr >= chopRange(sample.selected)[0] && fr < chopRange(sample.selected)[1];
    var h = Math.max(1, sample.peaks[x] * amp);
    wctx.fillStyle = sel ? '#ffe08a' : '#8d8676';
    wctx.fillRect(x, mid - h, 1, h * 2);
  }
  wctx.font = 'bold ' + (13 * dpr) + 'px sans-serif'; wctx.textBaseline = 'middle'; wctx.textAlign = 'center';
  sample.starts.forEach(function(s, i){
    var xx = Math.round(s * W);
    wctx.fillStyle = i === drag ? '#fff' : '#ffb020';
    wctx.fillRect(xx - dpr, top, 2 * dpr, H - top);
    var hw = 13 * dpr, hx = Math.max(hw, Math.min(W - hw, xx));
    wctx.beginPath(); wctx.roundRect ? wctx.roundRect(hx - hw, 0, hw * 2, top - 2 * dpr, 5 * dpr) : wctx.rect(hx - hw, 0, hw * 2, top - 2 * dpr); wctx.fill();
    wctx.fillStyle = '#141416'; wctx.fillText(String(i + 1), hx, (top - 2 * dpr) / 2);
  });
}
function wx(e){ var r = wave.getBoundingClientRect(); return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)); }
wave.addEventListener('pointerdown', function(e){
  if (!sample.buf) return;
  var f = wx(e), cw = wave.clientWidth, best = -1, bd = 1e9;
  sample.starts.forEach(function(s, i){ var d = Math.abs(s - f) * cw; if (d < bd){ bd = d; best = i; } });
  if (bd <= 24){ drag = best; wave.setPointerCapture(e.pointerId); drawWave(); return; }
  for (var n = 1; n <= sample.n; n++){ var r = chopRange(n); if (f >= r[0] && f < r[1]){ hitChop(n); drawWave(); return; } }
});
wave.addEventListener('pointermove', function(e){
  if (drag < 0) return;
  var f = wx(e), lo = drag > 0 ? sample.starts[drag - 1] + 0.01 : 0, hi = drag < sample.n - 1 ? sample.starts[drag + 1] - 0.01 : 0.99;
  sample.starts[drag] = Math.max(lo, Math.min(hi, f)); drawWave();
});
function endDrag(){ if (drag >= 0){ var d = drag; drag = -1; drawWave(); if (sample.buf){ hitChop(d + 1); } } }
wave.addEventListener('pointerup', endDrag); wave.addEventListener('pointercancel', function(){ drag = -1; drawWave(); });
window.addEventListener('resize', function(){ if (curTab === 'chop') drawWave(); });
function renderChop(){ setSeg('chopCount', 'n', sample.n); chopPadsInto($('chopPads')); drawWave(); if (selTrack().type === 'sample') renderStamp(); }
var _markSel = markSelChop;
markSelChop = function(){ _markSel(); if (curTab === 'chop') drawWave(); };
var SC = TYPES.sample.color;
slider($('chopCtl'), {label: 'Pitch', min: -12, max: 12, get: function(){ return smpTrack.pitch; }, set: function(n){ smpTrack.pitch = n; }, fmt: fmtSt, color: SC, aria: 'Chop pitch'});
slider($('chopCtl'), {label: 'Tone', min: 0, max: 100, get: function(){ return smpTrack.tone; }, set: function(n){ smpTrack.tone = n; applyAudio(smpTrack); }, fmt: fmtPct, color: SC, aria: 'Chop tone'});
slider($('chopCtl'), {label: 'Decay', min: 30, max: 200, get: function(){ return Math.round(smpTrack.decay * 100); }, set: function(n){ smpTrack.decay = n / 100; }, fmt: fmtPct, color: SC, aria: 'Chop decay'});
$('chokeBtn').addEventListener('click', function(){ sample.choke = !sample.choke; updateBinds(); });
toggle($('chokeBtn'), function(){ return sample.choke; }, function(on){ return on ? 'CHOKE ON' : 'CHOKE OFF'; });
$('revBtn').addEventListener('click', function(){ sample.reverse = !sample.reverse; if (sample.reverse && sample.buf && !sample.rev) sample.rev = reverseBuf(sample.buf); updateBinds(); if (sample.buf){ ensureCtx(); playChop(sample.selected, ctx.currentTime + 0.003); } });
toggle($('revBtn'), function(){ return sample.reverse; }, function(on){ return on ? 'REVERSE ON' : 'REVERSE OFF'; });

// ================= MIX =================
var mixVariantEls = {};
function trackCard(tr){
  var col = TYPES[tr.type].color, card = el('div', 'card mcard'); card.style.setProperty('--c', col); card.dataset.uid = tr.uid;
  var h = el('h3', null, TYPES[tr.type].name.toUpperCase()); card.appendChild(h);
  var mb = el('div', 'mbtns');
  var mute = el('button', 'tog mute', 'MUTE'); mute.type = 'button'; mute.setAttribute('aria-label', 'Mute ' + TYPES[tr.type].name);
  mute.addEventListener('click', function(){ tr.muted = !tr.muted; applyAll(); refresh(); });
  var solo = el('button', 'tog solo', 'SOLO'); solo.type = 'button'; solo.setAttribute('aria-label', 'Solo ' + TYPES[tr.type].name);
  solo.addEventListener('click', function(){ tr.solo = !tr.solo; applyAll(); refresh(); });
  var rs = el('button', 'tog', 'RESET'); rs.type = 'button'; rs.setAttribute('aria-label', 'Reset ' + TYPES[tr.type].name);
  rs.addEventListener('click', function(){ tr.vol = 1; tr.muted = false; tr.solo = false; tr.pitch = 0; tr.tone = 100; tr.decay = 1; applyAll(); refresh(); });
  toggle(mute, function(){ return tr.muted; }); toggle(solo, function(){ return tr.solo; });
  mb.appendChild(mute); mb.appendChild(solo); mb.appendChild(rs); card.appendChild(mb);
  if (tr.type !== 'sample'){
    var vs = el('div', 'vsel'), pv = el('button', null, '\u25c0'), vn = el('div', 'vn', vname(tr)), nx = el('button', null, '\u25b6');
    pv.type = nx.type = 'button'; pv.setAttribute('aria-label', 'Previous sound'); nx.setAttribute('aria-label', 'Next sound');
    pv.addEventListener('click', function(){ cycleVariant(tr, -1); }); nx.addEventListener('click', function(){ cycleVariant(tr, 1); });
    vs.appendChild(pv); vs.appendChild(vn); vs.appendChild(nx); card.appendChild(vs); mixVariantEls[tr.uid] = vn;
  }
  var nm = TYPES[tr.type].name;
  slider(card, {label: 'Vol', min: 0, max: 150, get: function(){ return Math.round(tr.vol * 100); }, set: function(n){ tr.vol = n / 100; applyAudio(tr); }, fmt: fmtPct, color: col, aria: nm + ' volume', key: tr.uid + '-vol'});
  slider(card, {label: 'Pitch', min: -12, max: 12, get: function(){ return tr.pitch; }, set: function(n){ tr.pitch = n; }, fmt: fmtSt, color: col, aria: nm + ' pitch', key: tr.uid + '-pitch'});
  slider(card, {label: 'Tone', min: 0, max: 100, get: function(){ return tr.tone; }, set: function(n){ tr.tone = n; applyAudio(tr); }, fmt: fmtPct, color: col, aria: nm + ' tone', key: tr.uid + '-tone'});
  slider(card, {label: 'Decay', min: 30, max: 200, get: function(){ return Math.round(tr.decay * 100); }, set: function(n){ tr.decay = n / 100; }, fmt: fmtPct, color: col, aria: nm + ' decay', key: tr.uid + '-decay'});
  return card;
}
function renderMixVariant(tr){ var v = mixVariantEls[tr.uid]; if (v) v.textContent = vname(tr); }
function renderMix(){
  var m = $('mixCards'); m.innerHTML = ''; mixVariantEls = {};
  var mc = el('div', 'card'); mc.appendChild(el('h3', null, 'MASTER / VIBE'));
  slider(mc, {label: 'Master', min: 0, max: 100, get: function(){ return mixM.vol; }, set: function(n){ mixM.vol = n; applyMaster(); }, fmt: fmtPct, aria: 'Master volume', key: 'm-vol'});
  slider(mc, {label: 'Vinyl', min: 0, max: 100, get: function(){ return mixM.dust; }, set: function(n){ mixM.dust = n; applyMaster(); }, fmt: fmtPct, aria: 'Vinyl dust', key: 'm-dust'});
  slider(mc, {label: 'Crunch', min: 0, max: 100, get: function(){ return mixM.crunch; }, set: function(n){ mixM.crunch = n; applyMaster(); }, fmt: fmtPct, aria: 'Lo-fi crunch', key: 'm-crunch'});
  slider(mc, {label: 'Tone', min: 0, max: 100, get: function(){ return mixM.tone; }, set: function(n){ mixM.tone = n; applyMaster(); }, fmt: fmtPct, aria: 'Master tone', key: 'm-tone'});
  slider(mc, {label: 'Swing', min: 0, max: 65, get: function(){ return swing; }, set: setSwing, fmt: fmtPct, aria: 'Mix swing', key: 'm-swing'});
  m.appendChild(mc);
  m.appendChild(trackCard(smpTrack));
  tracks.forEach(function(tr){ m.appendChild(trackCard(tr)); });
  updateBinds();
}

// ================= keyboard =================
document.addEventListener('keydown', function(e){
  if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
  var tg = e.target && e.target.tagName;
  if (tg === 'SELECT' || (tg === 'INPUT' && e.target.type !== 'range')) return;
  var k = (e.key || '').toLowerCase();
  if (k === ' ' || e.code === 'Space'){ e.preventDefault(); if (playing) stop(); else play(); return; }
  var core = tracks.filter(function(t){ return t.core; }), added = tracks.filter(function(t){ return !t.core; });
  var i = KIT_KEYS.indexOf(k); if (i < 0) i = KIT_KEYS2.indexOf(k);
  if (i >= 0 && core[i]){ e.preventDefault(); hitPad(core[i]); return; }
  var a = ADD_KEYS.indexOf(k); if (a >= 0 && added[a]){ e.preventDefault(); hitPad(added[a]); return; }
  var c = CHOP_KEYS.indexOf(k); if (c >= 0 && c < sample.n){ e.preventDefault(); hitChop(c + 1); }
});

// ================= boot =================
buildBigGrid(); buildAllGrid(); renderPads(); renderPadChops(); renderMix();
loadPreset('ny'); setBpm(90); setPlayUI(); updateBinds();
resetStarts(); chopPadsInto($('chopPads'));
var rb = document.querySelector('#crate [data-demo="rhodes"]'); rb.classList.add('on');
loadDemo('rhodes', rb);
requestAnimationFrame(tick);
if ('serviceWorker' in navigator && location.protocol !== 'file:'){
  window.addEventListener('load', function(){ navigator.serviceWorker.register('sw.js').catch(function(){}); });
}
// test / debug hook
window.BB = {
  get state(){ return {bpm: bpm, swing: swing, playing: playing, liveRec: liveRec, preset: currentPreset, mix: mixM, step: shownStep, ctx: ctx && ctx.state}; },
  tracks: function(){ return allTracks().map(function(t){ return {uid: t.uid, type: t.type, variant: t.variant, steps: t.steps.slice(), vol: t.vol, muted: t.muted, solo: t.solo, pitch: t.pitch, tone: t.tone, decay: t.decay, audible: audible(t), gain: t.chain ? t.chain.gain.gain.value : null, freq: t.chain ? t.chain.filter.frequency.value : null}; }); },
  sample: function(){ return {name: sample.name, demo: sample.demo, dur: sample.buf ? sample.buf.duration : 0, n: sample.n, starts: sample.starts.slice(), selected: sample.selected, choke: sample.choke, reverse: sample.reverse, chokes: sample.chokes, plays: sample.plays.slice(-8), hasRev: !!sample.rev}; },
  peak: function(){ return peak.max; }, resetPeak: function(){ peak.max = 0; },
  engine: function(){ return ctx ? {dust: eng.dustG.gain.value, dustOn: !!eng.dustSrc, wet: eng.wet.gain.value, dry: eng.dry.gain.value, mtone: eng.mtone.frequency.value, master: masterBus.gain.value} : null; },
  setBpm: setBpm, play: play, stop: stop
};
})();
