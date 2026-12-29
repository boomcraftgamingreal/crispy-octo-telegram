'use strict';
// Geometry, shared state, flight-data source, radios, electrical, failures and alerts.
const D2R = Math.PI / 180, R2D = 180 / Math.PI, NMR = 3440.065;
const n360 = a => ((a % 360) + 360) % 360, n180 = a => { a = n360(a); return a > 180 ? a - 360 : a; };
const clamp = (v, a, b) => v < a ? a : v > b ? b : v, lerp = (a, b, t) => a + (b - a) * t;
const toward = (v, t, d) => v < t ? Math.min(t, v + d) : Math.max(t, v - d);
const pad = (n, w = 2) => String(Math.round(n)).padStart(w, '0');
const hdg3 = a => pad(Math.round(n360(a)) % 360 || 360, 3) + '°';
function dist(a, b) {
  const p = a.lat * D2R, q = b.lat * D2R, s = Math.sin((q - p) / 2), t = Math.sin((b.lon - a.lon) * D2R / 2);
  return 2 * NMR * Math.asin(Math.min(1, Math.sqrt(s * s + Math.cos(p) * Math.cos(q) * t * t)));
}
function brg(a, b) {
  const p = a.lat * D2R, q = b.lat * D2R, l = (b.lon - a.lon) * D2R;
  return n360(Math.atan2(Math.sin(l) * Math.cos(q), Math.cos(p) * Math.sin(q) - Math.sin(p) * Math.cos(q) * Math.cos(l)) * R2D);
}
function dest(a, b, d) {
  const r = d / NMR, p = a.lat * D2R, c = b * D2R, q = Math.asin(Math.sin(p) * Math.cos(r) + Math.cos(p) * Math.sin(r) * Math.cos(c));
  return { lat: q * R2D, lon: a.lon + Math.atan2(Math.sin(c) * Math.sin(r) * Math.cos(p), Math.cos(r) - Math.sin(p) * Math.sin(q)) * R2D };
}

const cache = new Map();
async function api(ep, q = {}, keep = true) {
  const u = '/api/' + ep + '?' + new URLSearchParams(q);
  if (keep && cache.has(u)) return cache.get(u);
  const r = await fetch(u), j = await r.json();
  if (!r.ok) throw new Error(j.error || 'Request failed');
  if (keep) { if (cache.size > 400) cache.clear(); cache.set(u, j); }
  return j;
}
async function post(ep, body, raw) {
  const r = await fetch('/api/' + ep, { method: 'POST', headers: { 'X-G1000': '1' }, body: raw ? body : JSON.stringify(body || {}) }), j = await r.json();
  if (!r.ok) throw new Error(j.error || 'Request failed');
  return j;
}

const Tiles = {
  m: new Map(),
  busy: 0,
  get(lat, lon, peek) {
    const a = Math.floor(lat / 2) * 2, b = Math.floor(lon / 2) * 2, k = a + ',' + b;
    const t = this.m.get(k);
    if (t === undefined && !peek && this.busy < 3) { // few at a time, so identifier lookups stay fast
      this.busy++; this.m.set(k, null);
      api('tile', { lat: a, lon: b }, false).then(j => this.m.set(k, j)).catch(() => setTimeout(() => this.m.delete(k), 4000)).finally(() => this.busy--);
      if (this.m.size > 150) this.m.delete(this.m.keys().next().value);
    }
    return t || null;
  },
  around(p, nm) {
    const out = [], dl = nm / 60, dn = dl / Math.cos(p.lat * D2R);
    for (let a = Math.floor((p.lat - dl) / 2) * 2; a <= p.lat + dl; a += 2)
      for (let b = Math.floor((p.lon - dn) / 2) * 2; b <= p.lon + dn; b += 2) { const t = this.get(a, b); if (t) out.push(t); }
    return out;
  },
  elev(p, peek) {
    const t = this.get(p.lat, p.lon, peek);
    if (!t) return null;
    const y = (p.lat - Math.floor(p.lat / 2) * 2) * 10, x = (p.lon - Math.floor(p.lon / 2) * 2) * 10, i = Math.min(19, y | 0), j = Math.min(19, x | 0), e = t.elev, u = x - j, v = y - i;
    return lerp(lerp(e[i * 21 + j], e[i * 21 + j + 1], u), lerp(e[i * 21 + 21 + j], e[i * 21 + 22 + j], u), v);
  },
  vars: new Map(),
  magvar(p) { // east positive, from the variation published for nearby airports, mostly those with instrument approaches
    const y = Math.round(p.lat * 50) / 50, x = Math.round(p.lon * 50) / 50, k = y + ',' + x;
    if (this.vars.has(k)) return this.vars.get(k);
    const t = this.get(p.lat, p.lon);
    if (!t || !t.apts.length) return this.last || 4;
    let s = 0, w = 0;
    for (const a of t.apts) if (a.var != null && a.vw) { const d = a.vw / ((a.lat - y) ** 2 + (a.lon - x) ** 2 + .002) ** 2; s += d * a.var; w += d; }
    const v = w ? s / w : 4;
    if (this.vars.size > 5000) this.vars.clear(); this.vars.set(k, v); this.last = v;
    return v;
  }
};
const mv = p => Tiles.magvar(p || S.ac);
const toMag = (t, p) => n360(t - mv(p)), toTrue = (m, p) => n360(m + mv(p));

const S = {
  t: 0, paused: false, rate: 1, source: 'internal', power: true,
  ac: { lat: 37.65, lon: -97.43, alt: 1333, hdg: 0, trk: 0, pitch: 0, gam: 0, bank: 0, ias: 0, tas: 0, gs: 0, vs: 0, slip: 0, thr: 0, flaps: 0, fuelL: 26.5, fuelR: 26.5, gnd: 1333, onGround: true, turn: 0, rpm: 0, mix: 1, stall: false },
  env: { windDir: 200, windSpd: 0, qnh: 29.92, isa: 0, cells: [], traffic: [], metar: {} },
  stick: { roll: 0, pitch: 0, active: false }, cws: false,
  eng: { ff: 0, oilP: 0, oilT: 75, egt: 200, cht: 100, vac: 0, hrs: 1243.6, used: 0, rem: 53, volts: 28, ebus: 28, amps: 2, samps: 0, batt: 1, lean: false, peak: 0, out: false },
  sw: { batt: true, alt: true, stby: true, av1: true, av2: true, pitot: true, vac: true },
  baro: 29.92, hpa: false, meters: false, selAlt: 3000, selHdg: 0, crs: [0, 0], src: 0, // src 0 GPS, 1 NAV1, 2 NAV2
  com: [{ act: 121.9, sby: 118.2, vol: 50, sq: true }, { act: 121.5, sby: 125.7, vol: 50, sq: true }], comSel: 0,
  nav: [{ act: 113.8, sby: 109.1, vol: 50, id: false }, { act: 110.3, sby: 113.8, vol: 50, id: false }], navSel: 0,
  rx: [{}, {}],
  xpdr: { mode: 'ALT', code: '1200', ident: 0 },
  audio: { mic: 1, com1: true, com2: false, nav1: false, nav2: false, dme: false, adf: false, mkr: true, hi: false, spkr: false, pa: false, split: false, mansq: false, pilot: true, coplt: false, vol: 60, pvol: 60, sq: false, aux: false, com3: false, mic3: false, tel: false, muted: false },
  backup: false, fail: new Set(), cas: [], msgs: [], v: { G: 68, R: 55, X: 62, Y: 74 }, von: { G: true, R: true, X: true, Y: true },
  mins: { mode: 'OFF', alt: 0, hit: false }, timer: { run: false, up: true, t: 0 },
  setup: { sound: true, voice: true, kbd: true, joy: true, cdi: 'AUTO', angle: 'MAGNETIC', com833: false, nrstLen: 0, arspc: true, arrAlert: false, arrDist: 2, transAlt: 18000, transOn: true, bar: ['GS', 'DTK', 'TRK', 'ETE'] },
  log: [], ias0: 0
};
const failed = f => S.fail.has(f);

// --- Sounds
const Snd = {
  ctx: null,
  tone(f = 880, d = .18, n = 1, gap = .12) {
    if (!S.setup.sound) return;
    try {
      this.ctx = this.ctx || new AudioContext();
      for (let i = 0; i < n; i++) {
        const o = this.ctx.createOscillator(), g = this.ctx.createGain(), t = this.ctx.currentTime + i * (d + gap);
        o.frequency.value = f; g.gain.value = .07; o.connect(g).connect(this.ctx.destination); o.start(t); o.stop(t + d);
      }
    } catch (e) { /* no audio device */ }
  },
  wake() { if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume(); else if (!this.ctx && S.setup.sound) this.ctx = new AudioContext(); }, // WebKit allows sound only after a click
  say(t) { if (S.setup.sound && S.setup.voice && window.speechSynthesis) { const u = new SpeechSynthesisUtterance(t); u.rate = 1.1; speechSynthesis.speak(u); } }
};

function msg(key, text) { if (!S.msgs.some(m => m.key === key)) { S.msgs.unshift({ key, text, isNew: true, t: S.t }); } }
function unmsg(key) { S.msgs = S.msgs.filter(m => m.key !== key); }

// --- What each sensor currently provides
const Sens = {
  get gia1() { return !failed('gia1') && S.sw.av1; }, get gia2() { return !failed('gia2') && S.sw.av2; },
  get gps() { return !failed('gps') && (this.gia1 || this.gia2); }, get sbas() { return this.gps && !failed('sbas'); },
  get att() { return !failed('ahrs'); }, get hdg() { return !failed('ahrs') && !failed('mag'); }, get adc() { return !failed('adc'); },
  get xpdr() { return !failed('xpdr') && S.sw.av1; }, com(i) { return i ? this.gia2 : this.gia1; }, nav(i) { return (i ? this.gia2 : this.gia1) && !failed('nav' + (i + 1)); }
};
const Ind = { // indicated values, as the displays receive them
  get alt() { return S.ac.indAlt != null && S.source === 'msfs' && Math.abs(S.baro - S.ac.simBaro) < .005 ? S.ac.indAlt : S.ac.alt + (S.baro - S.env.qnh) * 1000; },
  get hdg() { return toMag(S.ac.hdg); }, get trk() { return toMag(S.ac.trk); }
};

// --- Internal flight-data source: a simplified 172S point-mass model
const Air = {
  rho(alt) { return Math.pow(Math.max(.3, 1 - 6.8756e-6 * alt), 4.2559) * 288.15 / (288.15 + S.env.isa); },
  step(dt) {
    const a = S.ac, e = S.eng, rho = 1.225 * this.rho(a.alt), g = 9.81, m = 1100, SW = 16.2;
    const V = Math.max(a.tas * .5144, .5), q = .5 * rho * V * V, fl = a.flaps / 30;
    const running = !e.out && a.fuelL + a.fuelR > .05 && a.mix > .15;
    let thr = running ? a.thr : 0;
    if (failed('partial')) thr = Math.min(thr, .45);
    const rpmT = running ? lerp(650, Math.min(2720, 2330 + 3.1 * a.tas), Math.pow(thr, .55)) : a.tas > 45 ? 6 * a.tas + 100 : 0;
    a.rpm += (rpmT - a.rpm) * Math.min(1, dt * 1.6);
    const pw = running ? 134000 * Math.pow(a.rpm / 2700, 2.8) * Math.pow(rho / 1.225, 1.05) : 0;
    const T = running ? Math.min(2600, pw * .82 * (1 - Math.exp(-V / 28)) / V) : -40 - .06 * q;
    const clMax = 1.5 + .6 * fl, clReq = m * g * Math.cos(a.gam * D2R) / Math.cos(a.bank * D2R) / Math.max(q * SW, 1);
    const cl = Math.min(clReq, clMax), drag = q * SW * (.028 + .04 * fl + .058 * cl * cl);
    a.stall = !a.onGround && clReq > clMax * .92;
    const alpha = clamp((cl - .25 - .55 * fl) / 5.2 * R2D, -6, 15);
    if (a.onGround) {
      a.gam = 0; a.pitch = toward(a.pitch, S.stick.pitch < -.2 && a.ias > 50 ? 8 : 0, 4 * dt); a.bank = 0;
      const acc = (T - q * SW * .05 - m * g * (a.thr < .05 ? .22 : .03)) / m;
      a.tas = Math.max(0, a.tas + acc * dt / .5144); a.alt = a.gnd; a.vs = 0;
      a.hdg = n360(a.hdg + S.stick.roll * 12 * dt * Math.min(1, a.tas / 10));
      if (a.pitch > 5 && a.ias > 55) { a.onGround = false; a.alt += 2; a.gam = 2; }
    } else {
      const gT = clReq > clMax ? a.gam - 14 * (1 - clMax / clReq) : a.pitch - alpha;
      a.gam += clamp((gT - a.gam) * dt * 1.6, -6 * dt, 6 * dt);
      a.tas = Math.max(20, a.tas + ((T - drag) / m - g * Math.sin(a.gam * D2R)) * dt / .5144);
      a.vs = a.tas * 101.269 * Math.sin(a.gam * D2R);
      a.alt += a.vs * dt / 60;
      a.turn = Math.tan(a.bank * D2R) * g / Math.max(V, 15) * R2D;
      a.hdg = n360(a.hdg + a.turn * dt);
      if (a.alt <= a.gnd) { a.crash = a.vs < -900 || Math.abs(a.bank) > 25; a.touch = a.vs; a.onGround = true; a.alt = a.gnd; a.pitch = Math.max(0, a.pitch); }
    }
    a.ias = a.tas * Math.sqrt(rho / 1.225);
    a.slip = toward(a.slip, S.stick.active ? S.stick.roll * .25 : 0, dt);
    const w = S.env.windSpd * clamp(.4 + (a.alt - a.gnd) / 2500, .4, 1.3), wd = S.env.windDir + clamp((a.alt - a.gnd) / 400, 0, 20);
    a.wd = n360(wd); a.ws = w;
    const vx = a.tas * Math.sin(a.hdg * D2R) * Math.cos(a.gam * D2R) - (a.onGround ? 0 : w * Math.sin(wd * D2R)), vy = a.tas * Math.cos(a.hdg * D2R) * Math.cos(a.gam * D2R) - (a.onGround ? 0 : w * Math.cos(wd * D2R));
    a.gs = Math.hypot(vx, vy); if (a.gs > 2) a.trk = n360(Math.atan2(vx, vy) * R2D); else a.trk = a.hdg;
    a.lat += vy * dt / 3600 / 60; a.lon += vx * dt / 3600 / 60 / Math.cos(a.lat * D2R);
    a.oat = 15 + S.env.isa - a.alt * .00198;
    // hand flying: stick commands rates, attitude holds when released
    if (S.stick.active && !a.onGround) { a.bank = clamp(a.bank + S.stick.roll * 38 * dt, -70, 70); a.pitch = clamp(a.pitch - S.stick.pitch * 9 * dt, -35, 30); }
    // engine indications
    e.ff = running ? 1.6 + 11.5 * Math.pow(a.rpm / 2700, 2.8) * (.75 + .35 * a.mix) * (rho / 1.225) ** .5 : 0;
    const used = e.ff * dt / 3600; a.fuelL = Math.max(0, a.fuelL - used / 2); a.fuelR = Math.max(0, a.fuelR - used / 2);
    if (failed('fuelleak')) a.fuelL = Math.max(0, a.fuelL - dt * .05);
    e.used += used; e.rem = Math.max(0, e.rem - used);
    e.oilP += ((failed('oil') ? 5 : a.rpm > 300 ? 45 + 25 * a.rpm / 2700 : 0) - e.oilP) * dt * .25;
    e.oilT += ((running ? 150 + 45 * a.rpm / 2700 + (failed('oil') ? 70 : 0) : 75) - e.oilT) * dt * .01;
    e.egt += ((running ? 1050 + 330 * a.rpm / 2700 - 420 * Math.abs(a.mix - .72) : 200) - e.egt) * dt * .4;
    e.cht += ((running ? 230 + 170 * a.rpm / 2700 : 90) - e.cht) * dt * .02;
    e.vac = failed('vac') ? 0 : a.rpm > 500 ? 5.0 : a.rpm / 100;
    if (failed('oil') && e.oilT > 235 && !e.out) { e.out = true; }
    e.hrs += dt / 3600;
  }
};
function elecStep(dt) {
  const e = S.eng, altOk = S.sw.alt && !failed('alt') && S.ac.rpm > 900 && S.source === 'internal' || S.source === 'msfs' && !failed('alt');
  const load = 6 + (S.sw.av1 ? 9 : 0) + (S.sw.av2 ? 9 : 0) + (S.sw.pitot ? 10 : 0);
  if (S.source === 'internal' || failed('alt')) {
    if (altOk) { e.volts = 28.1; e.batt = Math.min(1, e.batt + dt / 3600); e.amps = e.batt < .99 ? 4 : 1; }
    else { e.batt = Math.max(0, e.batt - load * dt / 3600 / 28); e.amps = -load; e.volts = S.sw.batt ? 20 + 4.4 * Math.pow(e.batt, .35) : 0; }
    e.ebus = Math.max(e.volts, S.sw.stby ? 23.8 : 0); e.samps = e.volts < 20.5 && S.sw.stby ? -4 : 0;
  }
  S.power = e.ebus > 19;
}

// --- Radios
const stations = [{ f: 0 }, { f: 0 }];
function radioStep() {
  for (let i = 0; i < 2; i++) {
    const r = S.nav[i], st = stations[i], p = S.ac;
    if (st.f !== r.act || !st.at || dist(st.at, p) > 8) {
      st.f = r.act; st.at = { lat: p.lat, lon: p.lon };
      const f = r.act;
      api('station', { f: f.toFixed(2), lat: p.lat.toFixed(1), lon: p.lon.toFixed(1) }).then(l => { if (st.f === f) st.list = l; }).catch(() => { st.list = []; });
      if (st.lf !== f) { st.list = []; st.lf = f; }
    }
    const x = { valid: false, loc: isLoc(r.act), freq: r.act };
    if (Sens.nav(i)) {
      let best = null, bs = 1e9;
      for (const s of st.list || []) {
        const d = dist(p, s);
        if (s.t === 'LOC') {
          const crs = n360(s.brg + s.var), off = Math.abs(n180(brg(p, s) - crs)), front = off < 90;
          if (d > 28 || (front ? off : 180 - off) > 35) continue;
          const sc = d + (front ? 0 : 50); if (sc < bs) { bs = sc; best = s; }
        } else if (d < Math.min(130, 1.23 * Math.sqrt(Math.max(200, p.alt - (s.elev || 0))) + 5) && d < bs) { bs = d; best = s; }
      }
      if (best) {
        const b = brg(p, best), d = dist(p, best);
        Object.assign(x, { valid: true, ident: best.ident, name: best.name, st: best, dist: d, brg: b, loc: best.t === 'LOC' });
        if (x.loc) {
          const crs = n360(best.brg + best.var);
          x.dev = clamp(Math.asin(Math.sin(n180(b - crs) * D2R)) * R2D / (best.width / 2) * 2, -2.5, 2.5);
          x.crsTrue = crs; x.to = Math.abs(n180(b - crs)) < 90; x.back = !x.to;
          if (best.gslat && !failed('gs' + (i + 1)) && x.to && Math.abs(n180(b - crs)) < 12) {
            const gd = dist(p, { lat: best.gslat, lon: best.gslon });
            if (gd < 18 && gd > .1) { const ang = Math.atan2(p.alt - best.gselev, gd * 6076.1) * R2D; if (ang < 8 && ang > .8) { x.gs = true; x.gsDev = clamp((best.gsang - ang) / .7 * 2, -2.5, 2.5); x.gsAng = best.gsang; x.gsDist = gd; x.gsErr = Math.tan(best.gsang * D2R) * gd * 6076.1 - (p.alt - best.gselev); } }
          }
        } else {
          const c = n360(S.crs[i] + best.var), o = n180(b - c);
          x.to = Math.abs(o) <= 90; x.crsTrue = c;
          const dv = x.to ? o : n180(180 - o);
          x.dev = clamp(dv / 10 * 2, -2.5, 2.5); x.radial = n360(b + 180 - best.var);
        }
      }
    }
    S.rx[i] = x;
  }
}
const isLoc = f => f >= 108.09 && f < 111.98 && Math.floor(Math.round(f * 100) / 10) % 2 === 1;

// --- Crew alerting
const CASDEF = [
  ['OIL PRESSURE', 2, () => S.eng.oilP < 20 && S.ac.rpm > 300], ['LOW VOLTS', 2, () => S.eng.volts < 24.5], ['HIGH VOLTS', 2, () => S.eng.volts > 32],
  ['CO LVL HIGH', 2, () => failed('co')], ['PITCH TRIM', 2, () => failed('trim')],
  ['LOW FUEL L', 1, () => S.ac.fuelL < 5], ['LOW FUEL R', 1, () => S.ac.fuelR < 5], ['LOW VACUUM', 1, () => S.eng.vac < 3.5 && S.ac.rpm > 900],
  ['STBY BATT', 1, () => S.eng.samps < 0]
];
function casStep() {
  for (const [text, lvl, on] of CASDEF) {
    const c = S.cas.find(x => x.text === text), o = on();
    if (o && !c) { S.cas.push({ text, lvl, ack: false, t: S.t }); S.cas.sort((a, b) => b.lvl - a.lvl); Snd.tone(lvl > 1 ? 1100 : 750, .22, lvl > 1 ? 3 : 1); }
    else if (!o && c) S.cas = S.cas.filter(x => x !== c);
  }
  const M = (k, on, t) => on ? msg(k, t) : unmsg(k);
  M('gps', !Sens.gps, 'GPS NAV LOST – Loss of GPS navigation. GPS fail.');
  M('hdg', failed('mag') && Sens.att, 'HDG FAULT – AHRS1 magnetometer fault has occurred.');
  M('ahrstas', !Sens.adc && Sens.att, 'AHRS1 TAS – AHRS1 not receiving airspeed.');
  M('gia1', failed('gia1'), 'GIA1 SERVICE – GIA1 needs service. Return the unit for repair.');
  M('gia2', failed('gia2'), 'GIA2 SERVICE – GIA2 needs service. Return the unit for repair.');
  M('gs1', failed('gs1'), 'G/S1 FAIL – G/S1 is inoperative.'); M('gma', failed('gma'), 'GMA1 FAIL – GMA1 is inoperative.');
  M('xpdr', failed('xpdr'), 'XPDR1 FAIL – XPDR1 is inoperative.');
  M('mfdv', S.eng.ebus < 23 && S.power, 'MFD1 VOLTAGE – MFD1 has low voltage. Reducing power usage.');
}

// --- MSFS as the flight-data source
const Sim = {
  status: 'off', message: '', raw: null, busy: false, q: [], last: {}, seen: {},
  async poll() {
    if (this.busy) return; this.busy = true;
    try {
      if (this.q.length) await post('sim/events', { e: this.q.splice(0) });
      const j = await api('sim', {}, false); this.status = j.status; this.message = j.message;
      const live = j.status === 'connected' && j.state.lat != null && j.age < 3;
      if (live) this.apply(j.state);
      if (live !== (S.source === 'msfs')) { S.source = live ? 'msfs' : 'internal'; this.last = {}; this.seen = {}; if (live) { S.fail.clear(); S.eng.out = false; S.sw.alt = S.sw.av1 = S.sw.av2 = true; AP.off(); AP.ap = false; AP.disc = 0; S.env.cells = []; S.env.traffic = []; S.paused = false; this.apply(j.state); } S.log.push('Flight data source: ' + (live ? 'MSFS 2020' : 'internal')); if (!live && this.status !== 'off') S.paused = true; }
    } catch (e) { this.message = String(e.message || e); } finally { this.busy = false; }
  },
  apply(r) {
    this.raw = r; const a = S.ac, e = S.eng;
    Object.assign(a, { lat: r.lat, lon: r.lon, alt: r.alt, hdg: n360(r.hdg), trk: r.gs > 3 ? n360(r.trk) : n360(r.hdg), pitch: r.pitch, bank: r.bank, ias: r.ias, tas: r.tas, gs: r.gs, vs: r.vs, slip: r.slip, gnd: r.gnd, onGround: !!r.onGround, oat: r.oat, rpm: r.rpm, thr: r.throttle / 100, flaps: r.flaps, fuelL: r.fuelL, fuelR: r.fuelR, wd: r.windDir, ws: r.windSpd, stall: false });
    a.gam = Math.asin(clamp(a.vs / 101.269 / Math.max(a.tas, 30), -1, 1)) * R2D;
    a.turn = Math.tan(a.bank * D2R) * 9.81 / Math.max(a.tas * .5144, 15) * R2D;
    S.env.qnh = r.qnh;
    Object.assign(e, { ff: r.ff, oilP: r.oilP, oilT: r.oilT, egt: r.egt, vac: r.vac, volts: r.volts, ebus: r.volts, amps: r.amps });
    for (const [k, arr, i] of [['com1', S.com, 0], ['com2', S.com, 1], ['nav1', S.nav, 0], ['nav2', S.nav, 1]]) { // adopt changes made in the simulator
      const f = Math.round(r[k] * 1000) / 1000;
      if (f > 100 && this.seen[k] !== f && Math.abs(arr[i].act - f) > .004) { arr[i].act = f; this.last[k] = f; }
      this.seen[k] = f;
    }
  },
  put(k, v, ev, data) { if (this.last[k] !== v) { this.last[k] = v; this.q.push([ev, Math.round(data)]); } },
  push() {
    if (S.source !== 'msfs') return;
    const hz = f => Math.round(f * 1000) * 1000, bcd = c => parseInt(c, 16);
    this.put('com1', S.com[0].act, 'COM_RADIO_SET_HZ', hz(S.com[0].act)); this.put('com2', S.com[1].act, 'COM2_RADIO_SET_HZ', hz(S.com[1].act));
    this.put('c1s', S.com[0].sby, 'COM_STBY_RADIO_SET_HZ', hz(S.com[0].sby)); this.put('c2s', S.com[1].sby, 'COM2_STBY_RADIO_SET_HZ', hz(S.com[1].sby));
    this.put('nav1', S.nav[0].act, 'NAV1_RADIO_SET_HZ', hz(S.nav[0].act)); this.put('nav2', S.nav[1].act, 'NAV2_RADIO_SET_HZ', hz(S.nav[1].act));
    this.put('xp', S.xpdr.code, 'XPNDR_SET', bcd(S.xpdr.code)); this.put('baro', S.baro, 'KOHLSMAN_SET', S.baro * 33.8639 * 16);
    if (S.xpdr.ident > 0 && !this.idt) this.q.push(['XPNDR_IDENT_ON', 0]); this.idt = S.xpdr.ident > 0;
    // Autopilot: this trainer computes guidance; MSFS flies it with its basic heading and vertical-speed modes.
    const on = AP.ap && !S.cws;
    if (on !== !!this.last.ap) { this.last.ap = on; this.q.push([on ? 'AUTOPILOT_ON' : 'AUTOPILOT_OFF', 0]); if (on) this.q.push(['AP_HDG_HOLD_ON', 0], ['AP_PANEL_VS_ON', 0]); this.last.hb = this.last.vsr = this.last.av = null; }
    if (on) {
      this.put('hb', Math.round(n360(Ind.hdg + AP.bankCmd * 1.1)), 'HEADING_BUG_SET', n360(Ind.hdg + AP.bankCmd * 1.1));
      const v = clamp(Math.round(AP.vsCmd / 100) * 100, -2000, 1500); this.put('vsr', v, 'AP_VS_VAR_SET_ENGLISH', v); this.put('av', v >= 0, 'AP_ALT_VAR_SET_ENGLISH', v >= 0 ? 45000 : 0);
    } else this.put('hbi', Math.round(S.selHdg), 'HEADING_BUG_SET', S.selHdg);
  }
};
