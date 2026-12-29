'use strict';
// Free practice only: moves the aircraft to an airport or fix. Flight plan, radios and settings stay as they are.
const Teleport = {
  n: 0, // number of the latest search, so a slow answer never replaces a newer one
  allowed() { return S.free && !Scn.cur && S.source === 'internal'; },
  low(p) { return Math.ceil(((p.elev ?? Tiles.elev(p, true) ?? 0) + 1000) / 100) * 100; }, // lowest altitude offered in flight
  power(ias, alt) { // throttle for level flight, from the flight model in core.js
    const q = Air.rho(alt), V = ias / Math.sqrt(q) * .5144, D = .5 * 1.225 * (ias * .5144) ** 2 * 16.2, cl = 1100 * 9.81 / D, T = D * (.028 + .058 * cl * cl);
    const rpm = 2700 * (T * V / (.82 * (1 - Math.exp(-V / 28)) * 134000 * Math.pow(q, 1.05))) ** (1 / 2.8), top = Math.min(2720, 2330 + 3.1 * V / .5144);
    return clamp(((rpm - 650) / (top - 650)) ** (1 / .55), .3, 1);
  },
  alt() { return Math.round(Ind.alt / 10) * 10; },
  async find(id) {
    id = id.trim().toUpperCase(); if (!/^[A-Z0-9]{1,6}$/.test(id)) return [];
    const at = { lat: S.ac.lat, lon: S.ac.lon }, l = await api('search', { id, ...at, kind: '' }, false);
    if (id.length === 3 && !l.some(w => w.t === 'APT')) l.push(...await api('search', { id: 'K' + id, ...at, kind: 'A' }, false)); // MNM also finds KMNM
    return l;
  },
  async area(p) { for (let i = 0; i < 100 && !Tiles.get(p.lat, p.lon); i++) await new Promise(r => setTimeout(r, 50)); }, // terrain and magnetic variation there
  // Runways for the Teleport window only. The FAA navdata has none for about half the airports, mostly private strips; strips.json (see make_strips.py) fills those in.
  async runways(apt) {
    const l = apt.runways.filter(r => r.brg != null && r.lat != null); if (l.length) return l;
    this.strips = this.strips || await fetch('strips.json').then(r => r.json());
    return (this.strips[apt.ident] || []).map(([n, lat, lon, elev, length, brg, k]) => ({ ident: 'RW' + n, lat, lon, elev, length, brg, about: k & 1, water: k & 2 })).sort((a, b) => b.length - a.length);
  },
  // o: at {lat, lon}, hdg (magnetic) or trk (true), text, and either ground (elevation) or alt, ias
  async go(o) {
    await this.area(o.at); if (!this.allowed()) return;
    const a = S.ac, old = { lat: a.lat, lon: a.lon }, h = o.trk ?? toTrue(o.hdg, o.at), fly = o.ground == null, alt = fly ? o.alt - (S.baro - S.env.qnh) * 1000 : o.ground, tas = fly ? o.ias / Math.sqrt(Air.rho(alt)) : 0;
    Object.assign(a, { lat: o.at.lat, lon: o.at.lon, alt, hdg: h, trk: h, bank: 0, pitch: fly ? 2 : 0, gam: 0, tas, ias: fly ? o.ias : 0, gs: tas, vs: 0, slip: 0, turn: 0, flaps: 0, thr: fly ? this.power(o.ias, alt) : 0, gnd: fly ? Math.min(Tiles.elev(o.at) ?? alt - 1000, alt - 500) : o.ground, onGround: !fly, stall: false, crash: false, touch: null, dias: 0 });
    if (!S.eng.out) a.rpm = fly ? 2300 : 750;
    S.stick = { roll: 0, pitch: 0, active: false }; S.cws = false; S.selHdg = Math.round(Ind.hdg) || 360; S.terr = null; M.ias = a.ias; M.d = null; M.capd = false; S.mins.hit = false;
    AP.off(); Object.assign(AP, { ap: false, disc: 0, lost: null, flash: {}, hdgDir: 0, gpsHold: false });
    if (fly) {
      S.selAlt = Math.round(Ind.alt / 100) * 100;
      if (Sens.att && Sens.gia1) { AP.on(); if (Sens.hdg) AP.lat = 'HDG'; if (Sens.adc) { AP.vert = 'ALT'; AP.ref.alt = Math.round(Ind.alt / 10) * 10; AP.sa = S.selAlt; } AP.ap = !failed('servo') && !failed('trim'); }
    }
    delete F.st.pd; delete F.st.pa; // these detect crossing a distance or radial, and the jump is not a crossing
    for (const u of [PFD, MFD]) u.map.pan = null; Near.d = {}; Tiles.around(a, 60);
    S.env.cells = S.env.cells.map(c => ({ ...c, ...dest(a, brg(old, c), dist(old, c)) })); S.env.traffic = S.env.traffic.map(spawnTfc);
    S.log.push('Aircraft moved: ' + o.text); this.where = o.text; UI.paintScn();
  },
  runway(apt, r, nm, R) {
    const n = r.ident.replace(/^RW/, ''), o = R.find(x => x !== r && Math.abs(x.length - r.length) < 50 && Math.abs(Math.abs(n180(x.brg - r.brg)) - 180) < 3 && dist(r, x) * 6076 > r.length * .5 && Math.abs(n180(brg(r, x) - r.brg - (apt.var ?? mv(r)))) < 12), t = o ? brg(r, o) : n360(r.brg + (apt.var ?? mv(r))); // from the other runway end where there is one
    if (!nm) return { at: dest(r, t, .03), trk: t, ground: r.elev ?? apt.elev, about: r.about, text: `${apt.ident}, on runway ${n}` };
    const alt = Math.floor(((r.elev ?? apt.elev) + 50 + nm * 318 - 100) / 100) * 100; // just below a 3 degree path, so the glideslope is captured from below
    return { at: dest(r, t + 180, nm), trk: t, alt, ias: 90, about: r.about, text: `${apt.ident}, ${nm} NM final for runway ${n}` };
  },
  open() {
    if (!this.allowed()) return; const was = S.paused; S.paused = true;
    const d = UI.dialog(`<header><h1>Teleport</h1><button data-close>Close</button></header><form id="tp" novalidate><label class="tpid">Airport, VOR, NDB or fix <input id="tp-id" maxlength="6" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="KMNM"></label><div id="tp-l" aria-live="polite"></div><div id="tp-o"></div></form>`);
    d.addEventListener('close', () => { this.n++; S.paused = was; }, { once: true });
    const inp = d.querySelector('#tp-id'); let timer; inp.oninput = () => { clearTimeout(timer); timer = setTimeout(() => this.show(d, inp.value), 200); };
    d.querySelector('form').onsubmit = e => { e.preventDefault(); if (this.submit) this.submit(); }; this.submit = null; inp.focus();
  },
  async show(d, id) {
    const k = ++this.n, L = d.querySelector('#tp-l'), O = d.querySelector('#tp-o'); this.submit = null; L.innerHTML = O.innerHTML = ''; if (!id.trim()) return;
    let l; try { l = await this.find(id); } catch (e) { if (k === this.n) L.innerHTML = '<p><em>The navigation database could not be read. Check it in Settings.</em></p>'; return; }
    if (k !== this.n) return; if (!l.length) { L.innerHTML = `<p>Nothing in the navigation database is called ${esc(id.trim().toUpperCase())}.</p>`; return; }
    const kind = { APT: 'Airport', VOR: 'VOR', NDB: 'NDB', INT: 'Fix' }, row = w => `<b>${esc(w.ident)}</b> ${kind[w.t]}${w.name && w.name !== w.ident ? ', ' + esc(w.name) : ''}, ${Math.round(dist(S.ac, w))} NM away`;
    if (l.length > 1) { L.innerHTML = `<fieldset class="tpl"><legend>Choose which one</legend>${l.map((w, i) => `<label><input type="radio" name="tpw" value="${i}" ${i ? '' : 'checked'}><span>${row(w)}</span></label>`).join('')}</fieldset>`; L.querySelectorAll('input').forEach(r => r.onchange = () => this.options(d, l[r.value])); } else L.innerHTML = `<p>${row(l[0])}</p>`;
    await this.options(d, l[0]);
  },
  async options(d, w) {
    const k = ++this.n, O = d.querySelector('#tp-o'); this.submit = null; O.innerHTML = '';
    try { const apt = w.t === 'APT' ? await Apt.load(w.ident) : null, R = apt && await this.runways(apt); await this.area(w); if (k === this.n) apt ? this.airport(d, O, apt, R) : this.fix(d, O, w); } catch (e) { if (k === this.n) O.innerHTML = '<p><em>The details could not be loaded. Try again.</em></p>'; }
  },
  done(d, o) { d.close(); this.go(o).catch(e => UI.error(e)); },
  seg: (name, legend, items) => `<fieldset class="seg tps"><legend>${legend}</legend>${items.map(([v, t], i) => `<label><input type="radio" name="${name}" value="${v}" ${i ? '' : 'checked'}>${t}</label>`).join('')}</fieldset>`,
  airport(d, O, apt, R) {
    const best = R[0], cur = this.alt(), low = this.low(apt), over = S.ac.onGround || cur < low ? low : cur, val = n => O.querySelector(`[name=${n}]:checked`)?.value;
    O.innerHTML = `${R.length ? this.seg('tpp', 'Place the aircraft', [['rwy', 'At a runway'], ['over', 'Directly overhead']]) : '<p>This airport has no runway data, so the aircraft can only be placed overhead.</p>'}<div id="tp-r" ${R.length ? '' : 'hidden'}><label class="tpr">Runway <select id="tp-rw">${[...R].sort((a, b) => a.ident < b.ident ? -1 : 1).map(r => `<option value="${esc(r.ident)}" ${r === best ? 'selected' : ''}>${esc(r.ident.replace(/^RW/, ''))} (${r.length.toLocaleString('en-US')} FT${r.water ? ', water' : ''})</option>`).join('')}</select></label>${this.seg('tpd', 'Position', [['0', 'On runway'], ['5', '5 NM final'], ['10', '10 NM final']])}</div><p id="tp-s"></p><div class="row"><button class="pri">Teleport</button></div>`;
    const plan = () => R.length && val('tpp') === 'rwy' ? this.runway(apt, R.find(r => r.ident === O.querySelector('#tp-rw').value), +val('tpd'), R) : { at: { lat: apt.lat, lon: apt.lon }, hdg: Ind.hdg, alt: over, ias: S.ac.onGround ? 110 : clamp(Math.round(S.ac.ias), 80, 140), text: `overhead ${apt.ident} at ${over.toLocaleString('en-US')} FT` };
    const say = () => { const o = plan(); O.querySelector('#tp-r').hidden = !R.length || val('tpp') !== 'rwy'; O.querySelector('#tp-s').textContent = o.ground != null ? 'Stopped and lined up, engine idling, autopilot off.' : o.text.startsWith('overhead') ? `At ${o.alt.toLocaleString('en-US')} FT${over === cur ? ', your current altitude' : ', because your current altitude is too low here'}. The autopilot holds heading and altitude.` : `Lined up at ${o.alt.toLocaleString('en-US')} FT and 90 KT, just below a 3° path. The autopilot holds heading and altitude.`; if (o.about) O.querySelector('#tp-s').textContent += ' The FAA has no surveyed runway ends here, so the position is approximate.'; };
    O.oninput = say; say(); this.submit = () => this.done(d, plan());
  },
  fix(d, O, w) {
    const low = this.low(w), cur = this.alt(), f = [['alt', 'Altitude (FT)', S.ac.onGround || cur < low ? Math.max(low, 4000) : cur, low, 14000], ['hdg', 'Heading (° magnetic)', Math.round(Ind.hdg) || 360, 0, 360], ['ias', 'Airspeed (KT)', S.ac.onGround ? 110 : clamp(Math.round(S.ac.ias), 70, 140), 70, 140], ['nm', 'Distance from it (NM)', 0, 0, 50], ['dir', 'Direction from it (° magnetic)', 180, 0, 360]];
    if (low > 14000) { O.innerHTML = '<p>The ground here is too high for this aircraft.</p>'; return; }
    O.innerHTML = `<div class="tpf">${f.map(([k, t, v, a, b]) => `<label>${t}<input id="tp-${k}" inputmode="numeric" value="${v}" aria-describedby="tp-s"></label>`).join('')}</div><p id="tp-s"></p><div class="row"><button class="pri">Teleport</button></div>`;
    const plan = () => { const o = {}; for (const [k, t, , a, b] of f) { const s = O.querySelector('#tp-' + k).value.trim().replace(/,/g, ''), v = +s; if (!s || !(v >= a && v <= b)) return { bad: k, why: `${t.replace(/ \(.*/, '')} must be between ${a.toLocaleString('en-US')} and ${b.toLocaleString('en-US')}.` }; o[k] = v; } return o; };
    const say = () => { const o = plan(); for (const [k] of f) O.querySelector('#tp-' + k).setAttribute('aria-invalid', o.bad === k); O.querySelector('#tp-s').innerHTML = o.bad ? `<em>${o.why}</em>` : `${o.nm ? `${o.nm} NM from ${esc(w.ident)} on the ${hdg3(o.dir)} bearing` : `Directly over ${esc(w.ident)}`}. The autopilot holds heading and altitude.`; return o; };
    O.oninput = say; say();
    this.submit = async () => { const o = say(); if (o.bad) { O.querySelector('#tp-' + o.bad).focus(); return; } const at = o.nm ? dest(w, toTrue(o.dir, w), o.nm) : { lat: w.lat, lon: w.lon }, k = ++this.n; await this.area(at); if (k !== this.n) return; const l = this.low(at); if (o.alt < l) { O.querySelector('#tp-s').innerHTML = `<em>The ground is higher there. Use at least ${l.toLocaleString('en-US')} FT.</em>`; return; } this.done(d, { at, hdg: o.hdg, alt: o.alt, ias: o.ias, text: `${o.nm ? `${o.nm} NM from` : 'over'} ${w.ident} at ${o.alt.toLocaleString('en-US')} FT` }); };
  }
};
