'use strict';
// Display units: softkeys, windows, cursor, data entry, bezel controls and the audio panel.
const RANGES = [.5, 1, 1.5, 2.5, 4, 5, 7.5, 10, 15, 25, 40, 50, 75, 100, 150, 250, 400];
const CH = ' ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
class Unit {
  constructor(id) {
    this.id = id; this.sk = []; this.win = null; this.cur = -1; this.pop = null; this.edit = null; this.bright = 1;
    this.map = id === 'PFD' ? { r: 7, detail: 0, topo: true, rel: false, traffic: false, nexrad: false, metar: false, layout: 'Inset', awy: 0 } : { r: 8, detail: 0, ter: 1, layout: 'Inset', topo: true, rel: false, traffic: true, nexrad: false, ltng: false, metar: false, legend: false, awy: 0, inset: 0, orient: 'TRACK UP', pan: null };
    this.svt = { terrain: false, path: false, hdg: false, apt: false }; this.wind = 0; this.brg = [0, 0]; this.dme = false; this.g = 0; this.p = [0, 0, 0, 0, 0]; this.eis = null; this.sub = 'Info 1';
  }
  get dead() { return !S.power || failed(this.id.toLowerCase()) || S.bootUntil > performance.now() && false; }
  get rev() { return !this.dead && (S.backup || failed(this.id === 'PFD' ? 'mfd' : 'pfd')); }
  get pfdLike() { return this.id === 'PFD' || this.rev; }
  form() { return this.win || (this.pfdLike ? null : Pages.current(this)); }
  rows() { const f = this.form(); return f && f.rows ? f.rows(this) : []; }
  fields() { return this.rows().filter(r => r.f).map(r => r.f); }
  field() { return this.cur >= 0 ? this.fields()[this.cur] : null; }
  open(w, cur = 0) { this.win = w; this.cur = cur; this.pop = null; this.edit = null; }
  close() { this.win = null; this.cur = -1; this.pop = null; this.edit = null; }
  menu(title, items) { this.pop = { title, items: items.length ? items : [{ t: 'No Options', dis: true }], i: Math.max(0, items.findIndex(x => !x.dis)) }; }
  confirm(t, fn) { this.menu(t, [{ t: 'OK', fn }, { t: 'CANCEL', fn() { } }]); }
  note(t) { this.menu(t, [{ t: 'OK', fn() { } }]); }

  knob(big, d) { // FMS knob
    if (this.pop) { const p = this.pop, n = p.items.length; for (let i = p.i + d; i >= 0 && i < n; i += d) if (!p.items[i].dis) { p.i = i; break; } return; }
    if (this.edit) return this.editTurn(big, d);
    const fs = this.fields(), f = this.field();
    if (this.cur < 0 && !this.win) return this.pfdLike ? undefined : Pages.turn(this, big, d);
    if (this.cur < 0) { if (this.win.scroll) this.win.scroll(d); else if (fs.length) this.cur = 0; return; }
    if (big) { this.cur = clamp(this.cur + d, 0, fs.length - 1); const n = this.field(); n && n.focus && n.focus(); return; }
    if (!f) return;
    if (f.inc) f.inc(d);
    else if (f.opts) this.openOpts(f);
    else if (f.ident) { this.edit = { f, buf: (f.val && f.val() || '').padEnd(6).slice(0, f.len || 6).split(''), pos: 0, fresh: true }; this.editTurn(false, d); }
    else this.cur = clamp(this.cur + d, 0, fs.length - 1);
  }
  async openOpts(f) {
    const o = await f.opts(); if (!o.length) return this.note(f.none || 'None available');
    this.pop = { title: f.title || 'SELECT', items: o.map(x => ({ t: x.t, dis: x.dis, fn: () => { f.pick(x.v, this); if (!f.stay) this.advance(); } })), i: Math.max(0, o.findIndex(x => x.v === (f.val && f.val()))) };
  }
  advance() { const n = this.fields().length; if (this.cur >= 0 && this.cur < n - 1) this.cur++; }
  editTurn(big, d) {
    const e = this.edit; if (big) { e.pos = clamp(e.pos + d, 0, e.buf.length - 1); return; }
    const set = e.f.set || CH, c = set.indexOf(e.buf[e.pos]); let n = (c + d + set.length) % set.length; if (e.fresh) { e.fresh = false; if (e.f.ident === true && e.buf[0] === ' ') n = d > 0 ? CH.indexOf('K') : CH.length - 1; }
    this.setChar(set[n]);
  }
  setChar(ch) {
    const e = this.edit; e.buf[e.pos] = ch; if (e.f.raw) return; for (let i = e.pos + 1; i < e.buf.length; i++) e.buf[i] = ' ';
    const pre = e.buf.slice(0, e.pos + 1).join('').trim(), k = e.k = (e.k || 0) + 1; if (!pre) return;
    api('complete', { id: pre, kind: e.f.kind || '' }).then(s => { if (this.edit === e && e.k === k && s) for (let i = 0; i < e.buf.length; i++) e.buf[i] = s[i] || ' '; }).catch(() => { });
  }
  type(ch) {
    const f = this.field(); if (this.pop) return; if (!this.edit) { if (!f || !f.ident) return false; this.edit = { f, buf: Array(f.len || 6).fill(' '), pos: 0 }; }
    const e = this.edit; if (ch === '\b') { e.buf[e.pos] = ' '; e.pos = Math.max(0, e.pos - 1); for (let i = e.pos; i < e.buf.length; i++) e.buf[i] = ' '; return true; }
    if (!(e.f.set || CH).includes(ch)) return true; this.setChar(ch); if (e.pos < e.buf.length - 1) e.pos++; e.typed = true; return true;
  }
  async ent() {
    if (this.pop) { const it = this.pop.items[this.pop.i]; if (it.dis) return; this.pop = null; it.fn && it.fn(this); return; }
    if (this.edit) {
      const e = this.edit, f = e.f; this.edit = null; const id = e.buf.join('').trim(); if (f.raw) { f.pick(id, this); return this.advance(); } if (!id) return;
      const user = UserW.list.filter(w => w.id === id && !f.kind), l = [...user.map(w => ({ ident: w.id, lat: w.lat, lon: w.lon, t: 'USR', name: w.id })), ...await api('search', { id, lat: S.ac.lat.toFixed(1), lon: S.ac.lon.toFixed(1), kind: f.kind || '' }).catch(() => [])];
      const fin = w => { f.pick({ id: w.ident, lat: w.lat, lon: w.lon, t: w.t, name: w.name, region: w.region, freq: w.freq }, this); if (f.next != null) this.cur = f.next; else if (!f.stay) this.advance(); };
      if (!l.length) return this.note(`${id} not in database`);
      if (l.length === 1) return fin(l[0]);
      this.menu('DUPLICATE WAYPOINTS', l.slice(0, 8).map(w => ({ t: `${w.ident} ${w.t} ${w.region || ''} ${dist(S.ac, w).toFixed(0)}NM`, fn: () => fin(w) }))); return;
    }
    const f = this.field(); if (f) { if (f.ent) f.ent(this); else if (f.opts) this.openOpts(f); else this.advance(); return; }
    const w = this.form(); if (w && w.ent) w.ent(this);
  }
  clr() {
    if (this.pop) { this.pop = null; return; } if (this.edit) { this.edit = null; return; }
    const f = this.field(); if (f && f.clr) return f.clr(this); if (this.win) this.close(); else if (this.cur >= 0) this.cur = -1;
  }
  push() { if (this.pop) { this.pop = null; return; } if (this.edit) { this.edit = null; return; } if (this.cur >= 0) this.cur = -1; else if (this.fields().length) { this.cur = 0; const f = this.form(); if (f.first) this.cur = clamp(f.first(this), 0, this.fields().length - 1); } }
  range(d) { this.map.r = clamp(this.map.r + d, 0, RANGES.length - 1); }
}
const PFD = new Unit('PFD'), MFD = new Unit('MFD'), Units = { PFD, MFD };

// --- Softkeys. Entry: [label, fn, on?, value?]
const cdiCycle = () => { S.src = (S.src + 1) % 3; if (S.src) S.navSel = S.src - 1; AP.srcManual(); S.log.push('CDI source ' + ['GPS', 'NAV1', 'NAV2'][S.src]); };
const obsKey = () => { if (F.susp) return F.resume(); if (S.src !== 0 || !F.nav.valid) return; F.obs = !F.obs; if (F.obs) F.obsCrs = Math.round(toMag(F.nav.dtk)); };
const ident = () => { if (Sens.xpdr) { S.xpdr.ident = 18; S.log.push('Ident'); } };
const alertsKey = u => {
  const un = S.cas.filter(c => !c.ack); if (un.length) { const l = Math.max(...un.map(c => c.lvl)); un.filter(c => c.lvl === l).forEach(c => c.ack = true); return; }
  if (u.win && u.win.id === 'alerts') return u.close(); u.open(Win.alerts(), -1); S.msgs.forEach(m => m.isNew = false);
};
const alertsLbl = () => { const un = S.cas.filter(c => !c.ack); return un.some(c => c.lvl === 2) ? ['WARNING', 'red'] : un.length ? ['CAUTION', 'amber'] : S.msgs.some(m => m.isNew) ? ['Messages', 'white'] : S.msgs.length ? ['Alerts', 'inv'] : ['Alerts', '']; };
const tog = (o, k) => () => { o[k] = !o[k]; };
function toggleWin(u, id, mk, cur = 0) { u.win && u.win.id === id ? u.close() : u.open(mk(), cur); }
function pfdKeys(u) {
  const m = u.map, lv = u.sk[u.sk.length - 1], push = k => () => u.sk.push(k), back = ['Back', () => u.sk.pop()], al = ['ALERT', () => alertsKey(u)], e = null;
  const lay = v => () => { m.layout = v; };
  if (lv === 'map') return [e, ['Layout', push('layout')], ['Detail', () => m.detail = (m.detail + 1) % 4, m.detail, ['All', '3', '2', '1'][m.detail]], ['Traffic', tog(m, 'traffic'), m.traffic], ['Topo', () => { m.topo = !m.topo; if (m.topo) m.rel = false; }, m.topo], ['Rel Ter', () => { m.rel = !m.rel; if (m.rel) m.topo = false; }, m.rel], ['NEXRAD', tog(m, 'nexrad'), m.nexrad], ['METAR', tog(m, 'metar'), m.metar], ['Lightning', tog(m, 'ltng'), m.ltng], ['STRMSCP', tog(m, 'strm'), m.strm], back, al];
  if (lv === 'layout') return [e, ['Map Off', lay('Off'), m.layout === 'Off'], ['Inset Map', lay('Inset'), m.layout === 'Inset'], ['HSI Map', lay('HSI'), m.layout === 'HSI'], ['TFC Map', lay('TFC'), m.layout === 'TFC'], ['Wx LGND', tog(m, 'legend'), m.legend], e, e, e, e, back, al];
  if (lv === 'opt') return [e, ['SVT', push('svt')], ['Wind', push('wind')], ['DME', tog(u, 'dme'), u.dme], ['Bearing 1', () => u.brg[0] = (u.brg[0] + 1) % 5, u.brg[0]], ['Bearing 2', () => u.brg[1] = (u.brg[1] + 1) % 5, u.brg[1]], e, ['ALT Units', push('units')], ['STD Baro', () => { S.baro = 29.92; S.log.push('STD baro'); }], e, back, al];
  if (lv === 'svt') return [e, ['Pathways', tog(u.svt, 'path'), u.svt.path], ['Terrain', tog(u.svt, 'terrain'), u.svt.terrain], ['HDG LBL', tog(u.svt, 'hdg'), u.svt.hdg], ['APT Sign', tog(u.svt, 'apt'), u.svt.apt], e, e, e, e, e, back, al];
  if (lv === 'wind') return [e, ...['Off', 'Option 1', 'Option 2', 'Option 3'].map((t, i) => [t, () => u.wind = i, u.wind === i]), e, e, e, e, e, back, al];
  if (lv === 'units') return [e, ['Meters', tog(S, 'meters'), S.meters], e, ['IN', () => S.hpa = false, !S.hpa], ['HPA', () => S.hpa = true, S.hpa], e, e, e, e, e, back, al];
  if (lv === 'xpdr') { const x = S.xpdr, md = v => () => { if (Sens.xpdr) { x.mode = v; S.log.push('XPDR ' + v); } }; return [e, e, ['Standby', md('STBY'), x.mode === 'STBY'], ['On', md('ON'), x.mode === 'ON'], ['ALT', md('ALT'), x.mode === 'ALT'], e, ['VFR', () => { x.code = '1200'; }], ['Code', () => { u.code = ''; u.sk.push('code'); }], ['Ident', ident], e, back, al]; }
  if (lv === 'code') { const d = n => [String(n), () => { u.code += n; if (u.code.length === 4) { S.xpdr.code = u.code; S.log.push('Squawk ' + u.code); u.code = null; u.sk = []; } }]; return [d(0), d(1), d(2), d(3), d(4), d(5), d(6), d(7), ['Ident', ident], ['BKSP', () => u.code = u.code.slice(0, -1)], ['Back', () => { u.code = null; u.sk.pop(); }], al]; }
  return [u.rev ? ['Engine', () => u.eis = u.eis ? null : 'engine'] : e, ['Map/HSI', push('map')], ['TFC Map', () => m.layout = m.layout === 'TFC' ? 'Inset' : 'TFC', m.layout === 'TFC'], ['PFD Opt', push('opt')], [F.susp ? 'SUSP' : 'OBS', obsKey, F.susp || F.obs], ['CDI', cdiCycle], ['DME', () => toggleWin(u, 'dme', Win.dme)], ['XPDR', push('xpdr')], ['Ident', ident], ['Tmr/Ref', () => toggleWin(u, 'ref', Win.ref)], ['Nearest', () => toggleWin(u, 'nrst', Win.nrst)], al];
}
function mfdKeys(u) {
  const m = u.map, lv = u.sk[u.sk.length - 1], push = k => () => u.sk.push(k), back = ['Back', () => u.sk.pop()], e = null, E = S.eng;
  if (u.eis === 'fuel') { const g = d => () => E.rem = clamp(E.rem + d, 0, 53); return [e, ['-10 GAL', g(-10)], ['-1 GAL', g(-1)], ['+1 GAL', g(1)], ['+10 GAL', g(10)], ['35 GAL', () => E.rem = 35], ['53 GAL', () => E.rem = 53], e, e, e, ['Back', () => u.eis = 'engine'], e]; }
  if (u.eis === 'lean') return [['Engine', () => u.eis = 'engine'], ['Lean', () => u.eis = 'engine', true], ['CYL SLCT', () => u.cyl = ((u.cyl || 0) + 1) % 4], ['Assist', () => { E.lean = !E.lean; E.peak = 0; }, E.lean], e, e, e, e, e, e, ['Back', () => { u.eis = 'engine'; E.lean = false; }], e];
  if (u.eis) return [['Engine', () => u.eis = null, true], ['Lean', () => u.eis = 'lean'], ['System', () => u.eis = u.eis === 'system' ? 'engine' : 'system', u.eis === 'system'], ['RST Fuel', () => { E.used = 0; E.rem = 53; }], ['GAL REM', () => u.eis = 'fuel'], e, e, e, e, e, ['Back', () => u.eis = null], e];
  const eng = ['Engine', () => { u.eis = 'engine'; u.win = null; }];
  if (u.win && u.win.keys) return [eng, ...u.win.keys(u)];
  if (lv === 'map') return [e, ['Traffic', tog(m, 'traffic'), m.traffic], ['Inset', () => m.inset = (m.inset + 1) % 2, m.inset, m.inset ? 'VSD' : 'Off'], ['TER', () => m.ter = (m.ter + 1) % 3, m.ter, ['Off', 'Topo', 'REL'][m.ter]], ['AWY', () => m.awy = (m.awy + 1) % 4, m.awy, ['Off', 'On', 'LO', 'HI'][m.awy]], ['STRMSCP', tog(m, 'strm'), m.strm], ['NEXRAD', tog(m, 'nexrad'), m.nexrad], ['XM LTNG', tog(m, 'ltng'), m.ltng], ['METAR', tog(m, 'metar'), m.metar], ['Legend', tog(m, 'legend'), m.legend], back, e];
  const pg = Pages.current(u); if (pg.keys) return [eng, ...pg.keys(u)];
  return [eng, e, ['Map Opt', push('map')], e, e, e, e, e, e, ['Detail', () => m.detail = (m.detail + 1) % 4, m.detail, ['All', '3', '2', '1'][m.detail]], ['Charts', () => Pages.go(u, 0, 1)], ['Checklist', () => u.open(Win.check())]];
}
const keysFor = u => { const k = u.pfdLike ? pfdKeys(u) : mfdKeys(u); while (k.length < 12) k.push(null); return k.slice(0, 12); };

// --- Controls. ctl() is the single entry point for mouse, keyboard and scenarios.
const Ctl = { log: [], last: '' };
const stepF = (f, d, lo, hi) => { const n = Math.round((f + d) * 1000) / 1000; return n > hi + 1e-6 ? lo + (n - hi - Math.abs(d)) : n < lo - 1e-6 ? hi : n; };
function comTune(c, big, d) { if (big) { let m = Math.floor(c.sby + 1e-6), k = c.sby - m; m += d; if (m > 136) m = 118; if (m < 118) m = 136; c.sby = Math.round((m + k) * 1000) / 1000; } else { const m = Math.floor(c.sby + 1e-6); let k = Math.round((c.sby - m) * 1000), st = 25; if (S.setup.com833) { const seq = []; for (let i = 0; i < 1000; i += 5) if (![20, 45, 70, 95].includes(i % 100)) seq.push(i); let i = seq.findIndex(x => x >= k); k = seq[(i + d + seq.length) % seq.length]; } else k = (k + d * st + 1000) % 1000; c.sby = m + k / 1000; } }
function navTune(c, big, d) { let m = Math.floor(c.sby + 1e-6), k = Math.round((c.sby - m) * 100); if (big) { m += d; if (m > 117) m = 108; if (m < 108) m = 117; } else k = (k + d * 5 + 100) % 100; c.sby = m + k / 100; }
function ctl(id, act = 'press') {
  const [un, key] = id.split('.'), u = Units[un]; Ctl.last = id; Ctl.log.push([S.t, id, act]); if (Ctl.log.length > 2000) Ctl.log.splice(0, 500);
  if (window.Scn) Scn.onCtl(id, act);
  if (un === 'AUD') return audioKey(key, act); if (un === 'AC') return acKey(key, act);
  if (!u || u.dead) return; const d = act.endsWith('+') ? 1 : -1, big = act.startsWith('out'), turn = /^(in|out)[+-]$/.test(act);
  if (key.startsWith('sk')) { const k = keysFor(u)[+key.slice(2) - 1]; if (k && k[1]) k[1](); return; }
  switch (key) {
    case 'NAVVOL': if (turn) S.nav[S.navSel].vol = clamp(S.nav[S.navSel].vol + d * 5, 0, 100); else S.nav[S.navSel].id = !S.nav[S.navSel].id; break;
    case 'COMVOL': if (turn) S.com[S.comSel].vol = clamp(S.com[S.comSel].vol + d * 5, 0, 100); else S.com[S.comSel].sq = !S.com[S.comSel].sq; break;
    case 'NAVSWAP': { const n = S.nav[S.navSel];[n.act, n.sby] = [n.sby, n.act]; if (S.src - 1 === S.navSel && ['VOR', 'LOC', 'VAPP'].includes(AP.lat)) { const m = AP.lat; AP.latRevert(true); AP.arm = m; } S.log.push(`NAV${S.navSel + 1} ${n.act.toFixed(2)}`); if (isLoc(n.act)) api('station', { f: n.act.toFixed(2), lat: S.ac.lat.toFixed(1), lon: S.ac.lon.toFixed(1) }).then(l => { if (l[0] && l[0].t === 'LOC') S.crs[n === S.nav[0] ? 0 : 1] = Math.round(l[0].brg) || 360; }).catch(() => { }); break; }
    case 'COMSWAP': { const c = S.com[S.comSel]; if (act === 'hold') { c.act = 121.5; S.log.push('COM 121.500'); } else { [c.act, c.sby] = [c.sby, c.act]; S.log.push(`COM${S.comSel + 1} ${c.act.toFixed(3)}`); } break; }
    case 'NAV': turn ? navTune(S.nav[S.navSel], big, d) : S.navSel ^= 1; break;
    case 'COM': turn ? comTune(S.com[S.comSel], big, d) : S.comSel ^= 1; break;
    case 'HDG': if (turn) { S.selHdg = n360(S.selHdg + d); AP.hdgDir = d; S.hdgShow = S.t + 3; } else { S.selHdg = Math.round(Ind.hdg) % 360; S.hdgShow = S.t + 3; AP.hdgDir = 0; } break;
    case 'ALT': if (turn) S.selAlt = clamp(S.selAlt + d * (big ? 1000 : 100), 0, 50000); else S.selAlt = Math.round(Ind.alt / 100) * 100; break;
    case 'BARO': if (turn && big) S.baro = clamp(Math.round((S.baro + d * .01) * 100) / 100, 28, 31.5); else if (turn) { if (S.src === 0) { if (F.obs) F.obsCrs = n360(F.obsCrs + d); } else S.crs[S.src - 1] = n360(S.crs[S.src - 1] + d); } else crsCenter(); break;
    case 'RANGE': if (act === 'press') u.map.pan = u.map.pan ? null : { lat: S.ac.lat, lon: S.ac.lon }; else if (turn) u.range(d); else if (u.map.pan) { const s = RANGES[u.map.r] * .12, b = { up: 0, right: 90, down: 180, left: 270 }[act], p = dest(u.map.pan, b, s); u.map.pan = p; } break;
    case 'FMS': turn ? u.knob(big, d) : u.push(); break;
    case 'DTO': toggleWin(u, 'dto', () => Win.dto(u)); break;
    case 'FPL': if (u.pfdLike) toggleWin(u, 'fpl', Win.fpl, -1); else { u.eis = null; if (!u.win && u.g === 3) Pages.go(u, 0, 0); else { u.close(); Pages.go(u, 3, 0); } } break;
    case 'PROC': u.eis = null; toggleWin(u, 'proc', Win.proc); break;
    case 'MENU': { const f = u.form(); u.menu('PAGE MENU', f && f.menu ? f.menu(u) : u.pfdLike && !f ? [] : []); break; }
    case 'CLR': if (act === 'hold' && un === 'MFD') { u.close(); u.eis = null; u.sk = []; Pages.go(u, 0, 0); } else u.clr(); break;
    case 'ENT': u.ent(); break;
    default: if (key.startsWith('AP_')) AP.key(key.slice(3));
  }
}
function crsCenter() { if (S.src === 0) { if (F.obs) F.obsCrs = Math.round(toMag(F.nav.brg)); } else { const r = S.rx[S.src - 1]; if (r.valid) S.crs[S.src - 1] = r.loc ? Math.round(r.st.brg) : Math.round(n360(r.brg - r.st.var)) % 360; } }
function audioKey(k, act) {
  const A = S.audio; if (k === 'BACKUP') { S.backup = !S.backup; S.log.push('Display backup ' + (S.backup ? 'on' : 'off')); return; } if (failed('gma')) return;
  if (k === 'PILOT' || k === 'PASS') { const d = act.endsWith('+') ? 5 : -5, v = k === 'PILOT' ? 'vol' : 'pvol'; if (act === 'push') A.sq = !A.sq; else A[v] = clamp(A[v] + d, 0, 100); return; }
  if (k === 'mic1' || k === 'mic2') { A.mic = +k[3]; A.com1 = A.mic === 1 || A.com1 && A.mic !== 1 && false || A.mic === 1; A.com2 = A.mic === 2; A.split = false; S.comSel = A.mic - 1; S.log.push('COM' + A.mic + ' MIC'); }
  else if (k === 'com1') { if (A.mic !== 1) A.com1 = !A.com1; } else if (k === 'com2') { if (A.mic !== 2) A.com2 = !A.com2; }
  else if (k === 'mkrm') { A.muted = true; A.mkr = !A.mkr; } else if (k === 'play') Snd.say('No recorded audio'); else if (['nav1', 'nav2', 'dme', 'adf', 'hi', 'spkr', 'pa', 'split', 'mansq', 'pilot', 'coplt', 'aux', 'com3', 'mic3', 'tel'].includes(k)) { if (!['com3', 'mic3', 'tel', 'aux'].includes(k)) A[k] = !A[k]; }
}
function acKey(k, act) {
  if (k === 'APDISC') AP.disc && !AP.ap ? AP.disc = 0 : AP.disconnect(true); else if (k === 'CWS') S.cws = act === 'down'; else if (k === 'GA') AP.ga();
  else if (k === 'MET') { AP.disconnect(true); }
  else if (k === 'FLAPS') { if (S.source === 'internal') S.ac.flaps = act === '+' ? Math.min(30, S.ac.flaps + 10) : Math.max(0, S.ac.flaps - 10); }
  else if (S.sw[k] !== undefined) S.sw[k] = !S.sw[k];
}

// --- Bezel construction
const el = (t, c, h) => { const e = document.createElement(t); if (c) e.className = c; if (h != null) e.innerHTML = h; return e; };
function holdBtn(e, id) { let t, h = false; e.dataset.ctl = id; e.addEventListener('pointerdown', v => { if (v.button) return; h = false; t = setTimeout(() => { h = true; ctl(id, 'hold'); }, 1500); }); e.addEventListener('pointerup', () => { clearTimeout(t); if (!h) ctl(id); }); e.addEventListener('pointerleave', () => clearTimeout(t)); e.addEventListener('keydown', v => { if (v.key === ' ') { v.preventDefault(); ctl(id); } }); return e; }
function key(id, label, cls = '') { const b = holdBtn(el('button', 'key ' + cls, label), id); b.title = b.title || label.replace(/<[^>]+>/g, ' '); b.tabIndex = -1; return b; }
function knob(id, label, o = {}) {
  const w = el('div', 'knob ' + (o.cls || '')); w.dataset.ctl = id; w.innerHTML = `<div class="kl">${label}</div><div class="ko${o.single ? ' single' : ''}"><div class="ki"><span${(o.push || '').length > 3 ? ' class="lg"' : ''}>${o.push || ''}</span></div></div>${o.sub ? `<div class="kl sub">${o.sub}</div>` : ''}`;
  const O = w.querySelector('.ko'), I = w.querySelector('.ki'); let a = 0, b = 0;
  const turn = (inner, d) => { inner ? b += d * 15 : a += d * 15; O.style.setProperty('--a', a + 'deg'); I.style.setProperty('--b', b + 'deg'); ctl(id, (inner ? 'in' : 'out') + (d > 0 ? '+' : '-')); };
  onWheel(w, (d, e) => turn(o.single || I.contains(e.target) || e.shiftKey, d));
  let rep; const stop = () => { clearTimeout(rep); clearInterval(rep); };
  O.addEventListener('pointerdown', e => {
    if (e.button) return; const inner = o.single || I.contains(e.target), r = (I.contains(e.target) ? I : O).getBoundingClientRect(), x = (e.clientX - r.left) / r.width;
    if (I.contains(e.target) && x > .3 && x < .7) { ctl(id, 'push'); return; } const d = x > .5 ? 1 : -1; turn(inner, d); rep = setTimeout(() => { rep = setInterval(() => turn(inner, d), 70); }, 400);
  });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach(v => O.addEventListener(v, stop));
  w.title = o.single ? 'Scroll, or click left or right side, to turn. Click the center to push.' : 'Scroll over the outer ring or inner knob to turn it. Click the left or right side for one step. Click the center to push.'; return w;
}
// One mouse-wheel notch is one step. A trackpad sends a stream of small movements plus a coasting tail,
// so there the first movement is one step, then every 30 px, and the coasting is ignored.
const isMac = /Mac/.test(navigator.userAgent);
function wheelStep(q, d, t, mac = isMac) { // q: per-knob state. Returns 1 (up), -1 (down) or 0
  if (!d) return 0; const m = Math.abs(d), s = d < 0 ? 1 : -1; if (!mac && m >= 50) return s;
  if (t - (q.t ?? -1e9) > 150 || s !== q.s) { Object.assign(q, { t, s, m, sum: 0, fade: 0 }); return s; }
  q.fade = m < q.m ? q.fade + 1 : m > q.m ? 0 : q.fade; q.t = t; q.m = m; if (q.fade >= 4) return 0;
  q.sum += Math.min(m, 30); if (q.sum < 30) return 0; q.sum = 0; return s;
}
function onWheel(w, fn) { const q = {}; w.addEventListener('wheel', e => { e.preventDefault(); const d = wheelStep(q, (e.deltaY || e.deltaX) * (e.webkitDirectionInvertedFromDevice ? -1 : 1), e.timeStamp); if (d) fn(d, e); }, { passive: false }); }
function joystick(id) { const w = el('div', 'joy'); w.dataset.ctl = id; w.innerHTML = '<div class="kl">− RANGE +</div><div class="jb"><i data-d="up"></i><i data-d="left"></i><b>PAN</b><i data-d="right"></i><i data-d="down"></i></div>'; onWheel(w, d => ctl(id, d > 0 ? 'in-' : 'in+')); w.querySelectorAll('i').forEach(i => i.addEventListener('click', () => { const u = Units[id.split('.')[0]], d = i.dataset.d; if (u.map.pan) ctl(id, d); else ctl(id, d === 'left' || d === 'down' ? 'in-' : 'in+'); })); w.querySelector('b').addEventListener('click', () => ctl(id)); w.title = 'Scroll to change range. Click PAN to move the map pointer.'; return w; }
function buildUnit(id) {
  const w = el('section', 'gdu'); w.id = id; const L = el('div', 'col'), R = el('div', 'col'), M = el('div', 'mid'), c = el('canvas'), sk = el('div', 'sks'); c.id = id + 'c'; const p = id + '.';
  L.append(knob(p + 'NAVVOL', 'NAV', { single: true, push: 'ID', sub: 'VOL' }), key(p + 'NAVSWAP', '⇄', 'swap'), knob(p + 'NAV', '', { push: '1-2', sub: 'NAV' }), knob(p + 'HDG', '', { single: true, push: 'SYNC', sub: 'HDG', cls: 'cy' }));
  if (id === 'MFD') { const g = el('div', 'afcs'); for (const [k, t] of [['AP', 'AP'], ['FD', 'FD'], ['HDG', 'HDG'], ['ALT', 'ALT'], ['NAV', 'NAV'], ['VNV', 'VNV'], ['APR', 'APR'], ['BC', 'BC'], ['VS', 'VS'], ['UP', 'NOSE<br>UP'], ['FLC', 'FLC'], ['DN', 'NOSE<br>DN']]) g.append(key(p + 'AP_' + k, t, 'sm')); L.append(g); } else L.append(el('div', 'brand', 'G1000<b>NXi</b><small>trainer</small>'));
  L.append(knob(p + 'ALT', '', { sub: 'ALT', cls: 'cy', push: '' }));
  const fk = el('div', 'fkeys');[['DTO', '<b>D→</b>'], ['MENU', 'MENU'], ['FPL', 'FPL'], ['PROC', 'PROC'], ['CLR', id === 'MFD' ? 'CLR<small>DFLT MAP</small>' : 'CLR'], ['ENT', 'ENT']].forEach(([k, t]) => fk.append(key(p + k, t, 'sm')));
  R.append(knob(p + 'COMVOL', 'COM', { single: true, push: 'SQ', sub: 'VOL' }), key(p + 'COMSWAP', '⇄<small>EMERG</small>', 'swap'), knob(p + 'COM', '', { push: '1-2', sub: 'COM' }), knob(p + 'BARO', 'BARO', { push: 'CTR', sub: 'CRS' }), joystick(p + 'RANGE'), fk, knob(p + 'FMS', '', { push: 'CRSR', sub: 'FMS' }));
  for (let i = 1; i <= 12; i++) { const b = key(p + 'sk' + i, '▲', 'sk'); b.title = 'Softkey ' + i; sk.append(b); }
  M.append(c, sk); w.append(L, M, R); return w;
}
function buildAudio() {
  const w = el('section', 'gma'); w.id = 'AUD'; const g = el('div', 'ag');
  for (const [k, t] of [['mic1', 'COM1<br>MIC'], ['com1', 'COM1'], ['mic2', 'COM2<br>MIC'], ['com2', 'COM2'], ['mic3', 'COM3<br>MIC'], ['com3', 'COM3'], ['split', 'COM<br>1/2'], ['tel', 'TEL'], ['pa', 'PA'], ['spkr', 'SPKR'], ['mkrm', 'MKR/<br>MUTE'], ['hi', 'HI<br>SENS'], ['dme', 'DME'], ['nav1', 'NAV1'], ['adf', 'ADF'], ['nav2', 'NAV2'], ['aux', 'AUX'], ['mansq', 'MAN<br>SQ'], ['play', 'PLAY'], ['pilot', 'PILOT'], ['coplt', 'COPLT']]) g.append(key('AUD.' + k, '<u></u>' + t, 'au'));
  w.append(el('div', 'brand', 'GMA'), g, knob('AUD.PILOT', 'PILOT', { push: 'SQ', sub: 'PASS', single: true }), knob('AUD.PASS', '', { single: true, sub: 'PASS VOL' }), key('AUD.BACKUP', 'DISPLAY<br>BACKUP', 'backup')); return w;
}
function audioPaint() {
  const A = S.audio, on = { mic1: A.mic === 1, mic2: A.mic === 2, com1: A.com1 || A.mic === 1, com2: A.com2 || A.mic === 2, split: A.split, pa: A.pa, spkr: A.spkr, mkrm: A.mkr, hi: A.hi, dme: A.dme, nav1: A.nav1, adf: A.adf, nav2: A.nav2, mansq: A.mansq, pilot: A.pilot, coplt: A.coplt };
  const dark = failed('gma') || !S.power; document.querySelectorAll('.au').forEach(b => b.classList.toggle('on', !dark && !!on[b.dataset.ctl.slice(4)])); document.querySelector('.backup').classList.toggle('on', S.backup);
}
