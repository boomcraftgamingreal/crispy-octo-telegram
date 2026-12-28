'use strict';
// Flight plan, procedures, leg guidance, VNAV and approach guidance.
const APRTYPE = { I: 'ILS', L: 'LOC', R: 'RNAV (GPS)', V: 'VOR', D: 'VOR/DME', S: 'VOR', N: 'NDB', Q: 'NDB/DME', B: 'LOC BC', X: 'LDA', P: 'GPS', U: 'SDF', J: 'GLS', H: 'RNP', T: 'TACAN' };
function aprName(c) {
  if (/^VOR-|^NDB-|^RNV-|^LOC-|^LBC-|^GPS-|^LDA-|^VDM-/.test(c)) return c.replace('RNV', 'RNAV').replace('VDM', 'VOR/DME');
  const m = c.match(/^(\w)(\d\d)([LRCB-]?)(\w?)$/);
  return m ? `${APRTYPE[m[1]] || m[1]} ${m[4] ? m[4] + ' ' : ''}${m[2]}${m[3].replace(/[-B]/, '')}` : c;
}
const aprGPS = c => /^[RPH]|^RNV|^GPS/.test(c), aprLOC = c => /^[ILXUB]|^LOC|^LDA|^LBC/.test(c);

const F = {
  name: '', origin: null, dest: null, enr: [], dep: null, arr: null, apr: null, alts: {}, legs: [], act: -1, st: {}, dto: null,
  susp: false, obs: false, obsCrs: 0, nav: { valid: false }, phase: 'ENR', scale: 2, vn: { on: true }, gp: { valid: false }, holds: {}, offs: 0, vtf: false, seq: 0,

  clear() { Object.assign(this, { name: '', origin: null, dest: null, enr: [], dep: null, arr: null, apr: null, alts: {}, legs: [], act: -1, st: {}, dto: null, susp: false, obs: false, nav: { valid: false }, holds: {}, offs: 0, vtf: false, gp: { valid: false } }); },
  get leg() { return this.legs[this.act]; },

  rebuild() {
    const old = this.leg, L = [];
    const wp = (w, seg, i) => ({ id: w.id, lat: w.lat, lon: w.lon, pt: 'TF', seg, uid: w.uid || (w.uid = seg + ++this.seq), awy: w.awy, w });
    if (this.origin) L.push(wp(this.origin, 'org'));
    if (this.dep) L.push(...this.dep.legs);
    this.enr.forEach(w => { L.push(wp(w, 'enr')); if (this.holds[w.uid]) L.push(this.holds[w.uid]); });
    if (this.arr) L.push(...this.arr.legs);
    if (this.dest && !this.apr) L.push(wp(this.dest, 'dest'));
    if (this.apr) L.push(...this.apr.legs);
    if (L[0] && L[0].seg !== 'apr') L[0].pt = L[0].seg === 'org' || L[0].seg === 'enr' ? 'IF' : L[0].pt;
    this.legs = L;
    if (old) { const i = L.findIndex(l => l.uid === old.uid); this.act = i >= 0 ? i : (this.dto ? this.act = -1 : Math.min(this.act, L.length - 1)); }
    if (this.act < 0 && L.length > 1 && !this.dto) this.activate(1);
    this.nav.valid = false;
  },
  activate(i, direct) {
    if (!this.legs[i]) return;
    this.act = i; this.dto = null; this.st = { p0: { lat: S.ac.lat, lon: S.ac.lon }, t0: S.t, direct: !!direct, alt0: S.ac.alt };
    this.susp = false; this.offs = 0; if (!direct) this.vtf = false;
    S.log.push(`Leg active: ${this.legs[i].id}`);
  },
  directTo(w, crsMag, alt) { // direct-to a flight plan waypoint keeps the plan; any other waypoint is a lone leg
    let i = this.legs.findIndex(l => l.uid && l.uid === w.uid);
    if (i < 0) i = this.legs.findIndex(l => l.id === w.id && l.lat != null && dist(l, w) < .1 && !l.mapr);
    if (i >= 0) { this.activate(i, true); this.dto = null; if (alt != null) this.alts[this.legs[i].uid] = alt; }
    else { this.act = -1; this.dto = { id: w.id, lat: w.lat, lon: w.lon, pt: 'DF', seg: 'dto', uid: 'dto' }; this.st = { p0: { lat: S.ac.lat, lon: S.ac.lon }, t0: S.t, direct: true }; this.susp = false; if (alt != null) this.alts.dto = alt; }
    if (crsMag != null) this.st.crs = toTrue(crsMag, w);
    this.dtoId = w.id; S.log.push('Direct-to ' + w.id);
  },
  next() {
    const c = this.leg;
    if (!c || this.act + 1 >= this.legs.length) return false;
    const map = c.role === 'MAP', nx = this.legs[this.act + 1];
    if (map && !this.missed) { this.susp = true; this.suspMap = true; return false; }
    const p = c.lat != null && c.pt[0] !== 'V' ? { lat: c.lat, lon: c.lon } : { lat: S.ac.lat, lon: S.ac.lon };
    this.act++; this.st = { p0: p, t0: S.t, alt0: S.ac.alt }; this.dto = null; this.vtf = false;
    S.log.push(`Sequenced to ${nx.id}`);
    return true;
  },
  resume() { // SUSP softkey
    if (this.suspMap) { this.missed = true; this.suspMap = false; this.susp = false; if (this.legs[this.act + 1]) { this.next(); this.st.p0 = { lat: S.ac.lat, lon: S.ac.lon }; } }
    else { this.susp = false; const l = this.leg; if (l && /^H/.test(l.pt)) { l.exit = true; } }
  },
  activateMissed() {
    const i = this.legs.findIndex(l => l.mapr); if (i < 0) return false;
    this.activate(i); this.missed = true; this.suspMap = false; S.log.push('Missed approach activated'); return true;
  },

  // --- Procedures
  conv(r, seg, apt) {
    const alt = r.a1, id = r.fix || (/A$/.test(r.pt) && alt ? alt + 'FT' : /M$/.test(r.pt) ? 'MANSEQ' : /[IR]$/.test(r.pt) ? 'INTRCPT' : /D$|C$/.test(r.pt) ? 'D' + (r.dist || 0).toFixed(1) : 'LEG');
    const c = r.wd || '    ';
    return { id, lat: r.lat, lon: r.lon, pt: r.pt, seg, uid: seg + ++this.seq, crs: r.crs, dist: r.dist, mins: r.mins, turn: r.turn, fo: 'BY'.includes(c[1]) && c[1] !== ' ', role: { A: 'IAF', B: 'IF', I: 'FACF', F: 'FAF', M: 'MAP' }[c[3]] || '',
      mapr0: c[2] === 'M', ad: r.ad, a1: r.a1, a2: r.a2, spd: r.spd, vang: r.vang, c: r.pt === 'RF' && r.clat != null ? { lat: r.clat, lon: r.clon } : r.pt === 'AF' && r.navlat != null ? { lat: r.navlat, lon: r.navlon } : null,
      rad: r.pt === 'RF' ? r.radius : r.rho, nav: r.navlat != null ? { lat: r.navlat, lon: r.navlon } : null, theta: r.theta, rho: r.rho };
  },
  async buildApr(apt, proc, trans, rows) {
    rows = rows || await api('legs', { apt: apt.ident, kind: 'F', proc });
    const fin = rows.filter(r => r.rt !== 'A').map(r => this.conv(r, 'apr')), tr = rows.filter(r => r.rt === 'A' && r.trans === trans).map(r => this.conv(r, 'apr'));
    let mi = fin.findIndex(l => l.mapr0); if (mi < 0) mi = fin.findIndex(l => l.role === 'MAP') + 1 || fin.length;
    fin.forEach((l, i) => { if (i >= mi) { l.mapr = true; } });
    let legs;
    if (tr.length) {
      const last = tr[tr.length - 1], j = fin.findIndex(l => !l.mapr && l.id === last.id);
      if (j >= 0) { // join where the transition ends: that fix keeps the final-segment coding
        const f = fin[j]; if (f.role && f.role !== 'IAF') last.role = f.role; if (f.a1 && f.role === 'FAF') { last.a1 = f.a1; last.a2 = f.a2; last.ad = f.ad; } last.vang = f.vang; if (f.role === 'FAF') last.fcrs = f.crs;
        legs = tr.concat(fin.slice(j + 1));
      } else legs = tr.concat(fin);
    } else legs = fin;
    legs = legs.filter((l, i) => !(i && l.pt === 'IF' && legs[i - 1].id === l.id));
    const faf = legs.findIndex(l => l.role === 'FAF'), map = legs.findIndex(l => l.role === 'MAP');
    const rw = (apt.runways || []).find(r => map >= 0 && r.ident === legs[map].id), path = (apt.paths || {})[proc], los = (apt.los || {})[proc] || '', loc = aprLOC(proc);
    const m = proc.match(/^\w(\d\d[LRC]?)/), ils = loc && m && (apt.ils || []).find(i => i.rwy.replace('RW', '') === m[1]);
    const a = { apt, proc, trans, name: aprName(proc), legs, gps: aprGPS(proc), loc, ils, thr: rw && { lat: rw.lat, lon: rw.lon, elev: rw.elev, tch: rw.tch }, gpa: path ? path.gpa : null, los, path };
    const v = legs.slice(faf >= 0 ? faf : 0, map + 1).map(l => l.vang).find(x => x); if (!a.gpa && v) a.gpa = Math.abs(v);
    a.crs = loc && ils ? ils.brg : map > 0 && legs[map - 1].lat != null && legs[map].lat != null ? toMag(brg(legs[map - 1], legs[map]), legs[map]) : legs[map] && legs[map].crs;
    return a;
  },
  service() {
    const a = this.apr; if (!a) return '';
    if (!a.gps) return a.loc ? (a.ils ? 'ILS' : 'LOC') : 'LNAV';
    if (a.visual) return 'VISUAL';
    if (Sens.sbas) { if (a.path && a.path.los === 'LPV') return 'LPV'; if (/LNAV\/VNAV/.test(a.los)) return 'L/VNAV'; if (a.path && a.path.los === 'LP') return a.gpa ? 'LP+V' : 'LP'; return a.gpa ? 'LNAV+V' : 'LNAV'; }
    return 'LNAV';
  },
  async loadApr(apt, proc, trans, activate) {
    const a = proc.startsWith('VIS') ? this.visual(apt, proc.slice(3), trans) : await this.buildApr(apt, proc, trans === 'VECTORS' ? '' : trans);
    a.trans = trans; const inApr = this.leg && this.leg.seg === 'apr';
    this.apr = a; if (!this.dest) this.dest = { id: apt.ident, lat: apt.lat, lon: apt.lon };
    this.missed = false; this.suspMap = false;
    if (inApr) this.act = -1;
    this.rebuild();
    if (a.ils) this.tuneApr();
    if (!a.gps && !a.loc) msg('aprng', 'NOT APPROVED FOR GPS – Use the NAV receiver on the final course.');
    if (activate) trans === 'VECTORS' ? this.activateVTF() : this.activateApr();
    S.log.push(`Approach loaded: ${apt.ident} ${a.name} ${trans}`);
  },
  tuneApr() {
    const f = this.apr.ils.freq, n = S.nav[0];
    if (Math.abs(n.act - f) > .004) { if (S.src === 0) { n.sby = n.act; n.act = f; } else n.sby = f; }
    S.crs[0] = Math.round(this.apr.ils.brg) % 360 || 360;
  },
  visual(apt, rwy, trans) {
    const r = apt.runways.find(x => x.ident === 'RW' + rwy), t = toTrue(r.brg, r), P = d => dest(r, t + 180, d), up = d => Math.round((r.elev + 50 + d * 318) / 10) * 10;
    const mk = (id, p, role, a) => ({ id, lat: p.lat, lon: p.lon, pt: 'TF', seg: 'apr', uid: 'apr' + ++this.seq, role, a1: a, ad: '+', fo: false });
    const legs = [mk('STRGHT', P(5), 'IF', up(5)), mk('FINAL', P(2.5), 'FAF', up(2.5)), mk('RW' + rwy, r, 'MAP', r.elev + 50)];
    legs[2].ad = ''; return { apt, proc: 'VIS' + rwy, trans, name: 'VISUAL ' + rwy, legs, gps: true, visual: true, thr: { lat: r.lat, lon: r.lon, elev: r.elev, tch: 50 }, gpa: 3, los: '', crs: r.brg };
  },
  activateApr() { const i = this.legs.findIndex(l => l.seg === 'apr'); if (i >= 0) { this.activate(i, true); this.missed = false; } },
  activateVTF() {
    const i = this.legs.findIndex(l => l.role === 'FAF'); if (i < 0) return this.activateApr();
    this.activate(i); this.vtf = true; this.missed = false; this.st.crs = toTrue(this.apr.crs, this.legs[i]);
    if (this.legs[i].pt[0] === 'H') this.st.vtfHold = true;
    if (this.apr.loc && isLoc(S.nav[0].act)) S.src = 1;
    if (AP.lat === 'GPS' || AP.vert === 'GP') AP.latRevert(false);
  },
  async loadSidStar(apt, kind, proc, rwy, trans) {
    const rows = await api('legs', { apt: apt.ident, kind, proc }), sid = kind === 'D', seg = sid ? 'dep' : 'arr';
    const rt = r => sid ? { 1: 'r', 4: 'r', F: 'r', T: 'r', 2: 'c', 5: 'c', M: 'c', 3: 't', 6: 't', S: 't', V: 't', 0: 'r' }[r.rt] : { 1: 't', 4: 't', 7: 't', F: 't', 2: 'c', 5: 'c', 8: 'c', M: 'c', 3: 'r', 6: 'r', 9: 'r', S: 'r' }[r.rt];
    const rm = r => r.trans === rwy || r.trans === 'ALL' || r.trans.endsWith('B') && rwy && r.trans.slice(0, 4) === rwy.slice(0, 4);
    const R = rows.filter(r => rt(r) === 'r' && rm(r)), C = rows.filter(r => rt(r) === 'c' && (!r.trans || r.trans === 'ALL' || rm(r))), T = rows.filter(r => rt(r) === 't' && r.trans === trans);
    let legs = (sid ? [...R, ...C, ...T] : [...T, ...C, ...R]).map(r => this.conv(r, seg));
    legs = legs.filter((l, i) => !(i && legs[i - 1].id === l.id && (l.pt === 'IF' || l.lat != null && l.pt === legs[i - 1].pt)));
    if (!legs.length) throw new Error('No legs for that selection');
    this[seg] = { apt, proc, rwy, trans, legs }; const w = { id: apt.ident, lat: apt.lat, lon: apt.lon };
    if (sid && !this.origin) this.origin = w; if (!sid && !this.dest) this.dest = w;
    this.rebuild(); S.log.push(`${sid ? 'Departure' : 'Arrival'} loaded: ${apt.ident} ${proc} ${trans || ''}`);
  },
  async addAirway(entry, awy, exit) {
    const i = this.enr.indexOf(entry), rows = await api('airway', { id: awy, fix: entry.id }), a = rows.findIndex(r => r.fix === entry.id), b = rows.findIndex(r => r.fix === exit);
    if (i < 0 || a < 0 || b < 0 || a === b) throw new Error('Exit is not on this airway');
    const pts = a < b ? rows.slice(a + 1, b + 1) : rows.slice(b, a).reverse();
    this.enr.splice(i + 1, 0, ...pts.map(r => ({ id: r.fix, lat: r.lat, lon: r.lon, awy, mea: r.mea })));
    this.rebuild(); S.log.push(`Airway loaded: ${awy} ${entry.id}-${exit}`);
  },
  addHold(leg, o) { this.holds[leg.uid] = { id: leg.id, lat: leg.lat, lon: leg.lon, pt: 'HM', seg: 'enr', uid: 'hold' + ++this.seq, crs: o.crs, turn: o.turn, mins: o.mins, dist: o.dist, user: true }; this.rebuild(); S.log.push(`Hold created at ${leg.id}`); },

  // --- Guidance
  fixCrs(i) { // true course into leg i's fix
    const l = this.legs[i]; if (!l || l.lat == null) return null;
    if ((l.pt === 'CF' || l.pt[0] === 'H') && l.crs != null) return toTrue(l.crs, l);
    for (let j = i - 1; j >= 0; j--) if (this.legs[j].lat != null && dist(this.legs[j], l) > .05) return n360(brg(l, this.legs[j]) + 180);
    return null;
  },
  line(p, to, crs) { const d = dist(p, to), o = n180(brg(p, to) - crs) * D2R; return { xtk: d * Math.sin(o), atd: d * Math.cos(o), d }; },
  step(dt) {
    const N = this.nav, L = this.dto || this.leg, p = S.ac, st = this.st;
    if (!L || !Sens.gps) { N.valid = false; this.gp.valid = false; this.vnav(); return; }
    const gs = Math.max(p.gs, 40), R = (p.tas ** 2) / (11.26 * Math.tan(20 * D2R)) / 6076.1;
    Object.assign(N, { valid: true, leg: L, ff: 0, turn: null, hdgLeg: false });
    let crs, x, done = false; const nx = this.dto ? null : this.legs[this.act + 1];
    const setLine = (to, c) => { x = this.line(p, to, c); N.dtk = c; N.xtk = x.xtk; N.dis = x.d; N.brg = brg(p, to); N.cmd = n360(c + Math.atan(x.xtk / (.15 + gs * .0045)) * R2D * .9); if (Math.abs(n180(N.cmd - c)) > 45) N.cmd = n360(c + 45 * Math.sign(x.xtk)); };
    const k = L.pt;
    if (/^H/.test(k) && !st.vtfHold && !this.obs) { done = this.hold(L, st, N, setLine, R, gs); }
    else if (k === 'PI') done = this.procTurn(L, st, N, setLine, nx, gs);
    else if ((k === 'AF' || k === 'RF') && L.c && !st.direct) {
      const d = dist(p, L.c), b = brg(L.c, p), cw = L.turn !== 'L', e = brg(L.c, L), s = cw ? 1 : -1, rem = n360(s * (e - b));
      N.dtk = n360(b + 90 * s); N.xtk = s * (d - L.rad); N.dis = rem * D2R * L.rad; N.brg = brg(p, L); N.ff = s * Math.atan(p.gs ** 2 / (L.rad * 6076.1 * 11.26)) * R2D;
      N.cmd = n360(N.dtk + clamp(N.xtk * 60, -45, 45)); done = rem < 1.5 || rem > 300;
      if (rem > 300 && !st.arcIn && S.t - st.t0 < 60) { done = false; if (dist(p, L) > 2) N.dis = dist(p, L); }
    } else if (L.lat == null || /^F[ACDM]/.test(k)) {
      const o = L.lat != null ? L : st.p0; crs = L.crs != null ? toTrue(L.crs, p) : p.trk; const hd = k[0] === 'V'; N.hdgLeg = hd;
      N.dtk = crs; N.dis = null; N.brg = crs; N.xtk = hd ? 0 : -this.line(o, p, crs).xtk * 1; // offset from the course line leaving o
      if (!hd) { const d = dist(o, p), a = n180(brg(o, p) - crs) * D2R; N.xtk = -d * Math.sin(a); }
      N.cmd = hd ? n360(crs + n180(p.trk - p.hdg)) : n360(crs + clamp(N.xtk * 60, -40, 40)); if (L.turn && S.t - st.t0 < 40) N.turn = L.turn;
      if (/A$/.test(k)) done = Ind.alt >= (L.a1 || 0); else if (/I$/.test(k)) { const c = this.fixCrs(this.act + 1); done = !!nx && c != null && Math.abs(this.line(p, nx, c).xtk) < Math.max(.3, R * (1 - Math.cos(n180(c - p.trk) * D2R)) + .1); }
      else if (/D$/.test(k) && L.nav) { const d = dist(p, L.nav); done = st.pd != null && (st.pd - L.dist) * (d - L.dist) <= 0; st.pd = d; N.dis = Math.abs(d - L.dist); }
      else if (/C$/.test(k)) done = dist(o, p) >= (L.dist || 1); else if (/R$/.test(k) && L.nav) { const a = n180(brg(L.nav, p) - toTrue(L.theta, L.nav)); done = st.pa != null && Math.abs(a) < 30 && st.pa * a <= 0; st.pa = a; }
    } else {
      if (this.obs) crs = toTrue(this.obsCrs, L);
      else if (st.crs != null) crs = st.crs;
      else if (st.direct || k === 'DF') { // turn direct, then hold the resulting line
        const b = brg(p, L); if (!st.lock) { st.dc = n360(brg(L, p) + 180); if (Math.abs(n180(b - p.trk)) < 4 || dist(p, L) < 1) st.lock = true; } crs = st.dc; if (L.turn && !st.lock && k === 'DF' && Math.abs(n180(b - p.trk)) > 60) N.turn = L.turn;
      } else { crs = this.fixCrs(this.act); if (crs == null) crs = n360(brg(L, st.p0) + 180); }
      const to = this.offs ? dest(L, crs + 90, this.offs) : L; setLine(to, crs);
      if (nx && !this.obs && !this.susp) {
        const nc = /^H|PI/.test(nx.pt) ? null : nx.lat == null ? (nx.crs != null ? toTrue(nx.crs, L) : null) : nx.c ? null : brg(L, nx), tn = nc == null ? 0 : Math.abs(n180(nc - crs));
        const ant = L.fo || L.role === 'MAP' ? 0 : Math.min(R * Math.tan(Math.min(tn, 130) / 2 * D2R) + gs / 3600 * 2, 2.5);
        done = x.atd <= Math.max(ant, .02) && x.d < Math.max(3, ant * 2) || x.atd < 0 && x.d < 1.5; N.near = x.atd - ant < gs / 360;
      } else if (this.dto || !nx) N.near = x.d < gs / 360;
      if (this.vtf && x.atd < -1) done = true;
    }
    N.ete = N.dis != null ? N.dis / gs * 3600 : null; N.gsx = gs;
    if (done && !this.susp && !this.obs) this.next();
    this.phaseStep(dt); this.glide(); this.vnav();
  },
  hold(L, st, N, setLine, R, gs) {
    const p = S.ac, inb = L.crs != null ? toTrue(L.crs, L) : p.trk, out = n360(inb + 180), s = L.turn === 'L' ? -1 : 1, len = Math.max(L.dist || (L.mins || 1) * gs / 60, .8), x = this.line(p, L, inb);
    N.hold = true; const leave = k => { st.ph = k; st.ht = S.t; };
    if (!st.ph) {
      if (x.d > 1 && !st.near) { setLine(L, st.dc = st.dc || n360(brg(L, p) + 180)); if (x.d < .35 || N.dis < gs / 3600 * 3) st.near = true; return false; }
      const h = n180(p.trk - out) * s; L.entry = h >= -70 && h < 0 ? 'TEARDROP' : h >= 0 && h <= 110 ? 'PARALLEL' : 'DIRECT';
      leave(L.entry === 'DIRECT' ? 'out' : L.entry === 'TEARDROP' ? 'tear' : 'par'); if (L.pt === 'HM' && !L.exit) this.susp = true; S.log.push(`Hold entry: ${L.entry} at ${L.id}`);
    }
    N.dtk = inb; N.xtk = x.xtk; N.dis = x.d; N.brg = brg(p, L);
    if (st.ph === 'out') {
      const w = -Math.sin(n180((p.wd || 0) - inb) * D2R) * (p.ws || 0) / Math.max(p.tas, 60) * R2D * 0;
      N.cmd = n360(out + w); if (Math.abs(n180(out - p.trk)) > 30) N.turn = s > 0 ? 'R' : 'L'; N.dtk = out;
      if (x.atd > len && Math.abs(n180(out - p.trk)) < 40) leave('in');
    } else if (st.ph === 'tear') { N.cmd = n360(out - 30 * s); N.dtk = N.cmd; if (x.atd > len) leave('in'); }
    else if (st.ph === 'par') { N.cmd = out; N.dtk = out; if (x.atd > len) leave('pin'); }
    else {
      setLine(L, inb);
      if (Math.abs(n180(inb - p.trk)) > 100) N.turn = (st.ph === 'pin' ? -s : s) > 0 ? 'R' : 'L';
      if (x.atd < .05 && x.d < 1.5 && S.t - st.ht > 20) {
        if (L.pt === 'HF' || L.exit || L.pt === 'HA' && Ind.alt >= (L.a1 || 0)) { this.susp = false; L.exit = false; return true; }
        leave('out');
      }
    }
    return false;
  },
  procTurn(L, st, N, setLine, nx, gs) {
    const p = S.ac, inb = nx && nx.crs != null ? toTrue(nx.crs, L) : toTrue((L.theta || 0) + 180, L), out = n360(inb + 180), b45 = toTrue(L.crs, L), s = n180(b45 - out) > 0 ? 1 : -1;
    st.ph = st.ph || 'out'; st.ht = st.ht || S.t; const x = this.line(p, L, inb); N.dtk = out; N.xtk = 0; N.dis = x.d; N.brg = brg(p, L);
    if (st.ph === 'out') { N.cmd = n360(out + clamp(-x.xtk * -60, -30, 30)); N.xtk = -x.xtk; if (x.atd > Math.min(4, (L.dist || 10) * .4)) { st.ph = '45'; st.ht = S.t; } }
    else if (st.ph === '45') { N.cmd = N.dtk = b45; if (S.t - st.ht > 65) { st.ph = 'back'; st.ht = S.t; } }
    else { N.cmd = N.dtk = n360(b45 + 180); if (Math.abs(n180(N.cmd - p.trk)) > 60) N.turn = s > 0 ? 'L' : 'R'; if (S.t - st.ht > 50 && Math.abs(x.xtk) < .7) return true; }
    return false;
  },
  distTo(i) { // nm along the plan from the aircraft to leg i's fix
    let d = this.nav.dis || 0, q = this.leg; if (/^H/.test(q.pt) && this.nav.hold && this.st.ph && this.st.ph !== 'in') d = 0;
    for (let j = this.act + 1; j <= i; j++) { const l = this.legs[j]; if (l.lat == null || /^H/.test(l.pt)) continue; if (q.lat != null) d += l.c && l.rad ? n360((l.turn === 'L' ? -1 : 1) * (brg(l.c, l) - brg(l.c, q))) * D2R * l.rad : dist(q, l); q = l; }
    return d;
  },
  phaseStep(dt) {
    const l = this.leg, p = S.ac; let ph = 'ENR', sc = 2;
    const fi = this.legs.findIndex(q => q.role === 'FAF'), dD = this.dest ? dist(p, this.dest) : 999, oD = this.origin ? dist(p, this.origin) : 999;
    if (l && l.mapr) { const first = this.legs.findIndex(q => q.mapr) === this.act; ph = first ? 'MAPR' : 'TERM'; sc = first ? .3 : 1; }
    else if (l && l.seg === 'apr' && (this.act > fi && fi >= 0 || this.act === fi && (this.nav.dis || 9) < 2 && !(this.nav.hold && this.st.ph !== 'in') && Math.abs(n180(p.trk - toTrue(this.apr.crs || 0))) < 45 || this.vtf)) {
      ph = this.service(); if (ph === 'ILS' || ph === 'LOC') ph = 'LNAV'; const mp = this.legs.findIndex(q => q.role === 'MAP'), d = mp >= 0 ? dist(p, this.legs[mp]) : 5;
      sc = clamp(ph === 'LNAV' ? .3 : (d + 1.6) * .035, .058, this.vtf && d > 7 ? 1 : .3);
    } else if (l && l.seg === 'dep' && oD < 5) { ph = 'DPRT'; sc = .3; } else if (dD < 31 || oD < 30 || l && (l.seg === 'apr' || l.seg === 'arr')) { ph = 'TERM'; sc = 1; }
    this.phase = ph; const man = { '2.0': 2, '1.0': 1, '0.3': .3 }[S.setup.cdi]; if (man && man < sc) sc = man;
    this.scale = toward(this.scale, sc, dt * .04);
    // automatic GPS to localizer switch
    if (this.apr && this.apr.loc && S.src === 0 && l && l.role === 'FAF' && this.nav.dis < 15 && !(this.nav.hold && this.st.ph !== 'in' ) && isLoc(S.nav[0].act) && S.rx[0].valid && S.rx[0].loc && Math.abs(this.nav.xtk) < 1.2 * this.scale && Math.abs(n180(p.trk - S.rx[0].crsTrue)) < 90 && !this.autoSw) { S.src = 1; this.autoSw = true; AP.srcAuto(); S.log.push('CDI changed automatically to LOC1'); }
    if (!l || l.role !== 'FAF') this.autoSw = l && l.seg === 'apr' && this.act > fi ? this.autoSw : false;
    if (this.apr && this.apr.gps && l && l.seg === 'apr') { const sv = this.service(); if (this.lastSv === 'LPV' && sv === 'LNAV') { msg('dwn', 'APR DWNGRADE – Approach downgraded. Use LNAV minima.'); Snd.tone(750, .2, 2); } this.lastSv = sv; }
  },
  glide() {
    const g = this.gp, a = this.apr, l = this.leg; g.valid = false; if (!a || !a.gps || !a.thr || !a.gpa || !l || l.seg !== 'apr' || l.mapr) return;
    const sv = this.service(); if (!/V|VISUAL/.test(sv.replace('LNAV', 'LN').replace('L/VNAV', 'LV')) && sv !== 'LPV') return;
    const fi = this.legs.findIndex(q => q.role === 'FAF'), mi = this.legs.findIndex(q => q.role === 'MAP'); if (this.act < fi || this.nav.hold && this.st.ph !== 'in') return;
    const d = this.act === mi ? dist(S.ac, this.legs[mi]) * (this.nav.dis > 0 && Math.abs(n180(this.nav.brg - this.nav.dtk)) < 90 ? 1 : -1) : this.distTo(mi); if (d < -.05 || d > 25) return;
    const path = a.thr.elev + a.thr.tch + d * 6076.1 * Math.tan(a.gpa * D2R); g.err = path - S.ac.alt; g.fs = clamp(d * 6076.1 * Math.tan(a.gpa * .25 * D2R), 50, 492); g.dev = clamp(g.err / g.fs * 2, -2.5, 2.5); g.ang = a.gpa; g.valid = true; g.svc = sv;
  },
  constraint(l) { if (!l) return null; if (this.alts[l.uid] != null) return this.alts[l.uid]; if ((l.seg === 'arr' || l.seg === 'apr') && !l.mapr && l.a1 && l.role !== 'MAP') return l.ad === 'B' ? l.a2 || l.a1 : l.a1; return null; },
  vnav() {
    const v = this.vn, l = this.leg; v.valid = false; v.tgt = null; if (!v.on || !this.nav.valid || S.src !== 0 || this.susp || this.obs || this.offs || !l && !this.dto) return;
    const fpa = 3 * D2R, alt = Ind.alt, fi = this.legs.findIndex(q => q.role === 'FAF');
    const list = this.dto ? [this.dto] : this.legs; for (let i = this.dto ? 0 : this.act; i < list.length; i++) {
      if (list[i].mapr || !this.dto && fi >= 0 && i > fi) break; const c = this.constraint(list[i]); if (c == null || c > alt + 250) continue;
      const d = this.dto ? this.nav.dis : this.distTo(i); if (alt - c < 75 && d > 1.5) { continue; }
      v.tgt = c; v.id = list[i].id; v.d = d; v.path = c + d * 6076.1 * Math.tan(fpa); v.dev = v.path - alt; v.tod = (alt - c) / (6076.1 * Math.tan(fpa)); v.toTod = d - v.tod; v.vsr = d > .05 ? -(alt - c) / (d / Math.max(S.ac.gs, 40) * 60) : 0; v.vst = -Math.tan(fpa) * S.ac.gs * 101.27;
      v.valid = true; v.show = v.toTod < Math.max(S.ac.gs, 60) / 60; if (v.show && !v.said) { v.said = true; Snd.say('Vertical track'); } if (!v.show) v.said = false; break;
    }
  },

  // --- Drawing: polyline for a leg
  path(i) {
    const l = this.legs[i], P = []; let q = null; for (let j = i - 1; j >= 0 && !q; j--) if (this.legs[j].lat != null) q = this.legs[j];
    if (i === this.act && !this.obs && (this.st.direct || !q) && l.lat != null && !/^H/.test(l.pt)) q = this.st.p0;
    if (this.vtf && i === this.act && l.lat != null) return [dest(l, this.st.crs + 180, 25), l];
    if (/^H/.test(l.pt)) {
      const c = toTrue(l.crs || 0, l), s = l.turn === 'L' ? -1 : 1, d = l.dist || (l.mins || 1) * 1.9, r = .75, o = dest(l, c + 90 * s, 2 * r), a = dest(l, c + 90 * s, r), b = dest(a, c + 180, d);
      P.push(dest(l, c + 180, d), l); for (let k = 0; k <= 180; k += 20) P.push(dest(a, c - 90 * s + k * s, r)); P.push(dest(o, c + 180, d)); for (let k = 0; k <= 180; k += 20) P.push(dest(b, c + 90 * s + k * s, r)); return P;
    }
    if (l.pt === 'IF' || l.pt === 'PI' && !q) return [];
    if (l.pt === 'PI') { const nx = this.legs[i + 1], out = nx && nx.crs != null ? toTrue(nx.crs, l) + 180 : 0, a = dest(l, out, 4), b = dest(a, toTrue(l.crs, l), 2.2); return [l, a, b, dest(b, toTrue(l.crs, l) + 90, 1.2)]; }
    if (l.c && l.rad && q) { const s = l.turn === 'L' ? -1 : 1, a = brg(l.c, q), t = n360(s * (brg(l.c, l) - a)); for (let k = 0; k <= 12; k++) P.push(dest(l.c, a + s * t * k / 12, l.rad)); return P; }
    if (l.lat == null) return q ? [q, dest(q, toTrue(l.crs || 0, q), 2.5)] : [];
    return q ? [q, l] : [];
  }
};
