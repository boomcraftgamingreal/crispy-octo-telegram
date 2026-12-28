'use strict';
// GFC 700: flight director, modes, captures and autopilot servos.
const AP = {
  fd: false, ap: false, lat: 'ROL', arm: null, latApr: false, vert: 'PIT', varm: null, vnvArm: false, vapr: null, alts: true,
  ref: { pit: 0, roll: 0, vs: 0, ias: 100, alt: 0 }, bankCmd: 0, pitCmd: 0, vsCmd: 0, flash: {}, disc: 0, lost: null,

  navSrc() { return S.src === 0 ? 'GPS' : S.rx[S.src - 1].loc || isLoc(S.nav[S.src - 1].act) ? 'LOC' : this.latApr ? 'VAPP' : 'VOR'; },
  dev() { return S.src === 0 ? (F.nav.valid ? F.nav.xtk / F.scale * 2 : null) : S.rx[S.src - 1].valid ? S.rx[S.src - 1].dev : null; },
  mark(k) { this.flash[k] = S.t; },
  on() { if (!this.fd) { this.fd = true; this.lat = 'ROL'; this.vert = 'PIT'; this.arm = this.vapr = null; this.vnvArm = false; this.syncRoll(); this.syncPit(); } },
  off() { this.fd = false; this.arm = this.vapr = null; this.vnvArm = this.latApr = false; this.lat = 'ROL'; this.vert = 'PIT'; },
  syncRoll(level) { const b = S.ac.bank; this.ref.roll = level || Math.abs(b) < 6 ? 0 : clamp(b, -22, 22); },
  syncPit() { this.ref.pit = clamp(Math.round(S.ac.pitch * 2) / 2, -15, 20); },
  latRevert(level = true) { this.lat = 'ROL'; this.arm = null; this.latApr = false; if (this.vert === 'GS' || this.vert === 'GP') this.vertRevert(); this.vapr = null; this.syncRoll(level); },
  vertRevert() { this.vert = 'PIT'; this.syncPit(); },
  disconnect(manual) { if (!this.ap) { this.disc = 0; return; } this.ap = false; this.disc = S.t + (manual ? 5 : 30); Snd.tone(620, .25, manual ? 3 : 8, .08); S.log.push('Autopilot disconnected'); },
  srcAuto() { // GPS to LOC switch by the system
    if (this.lat === 'GPS' && this.fd) { this.arm = 'LOC'; this.gpsHold = true; if (this.latApr) this.vapr = 'GS'; }
  },
  srcManual() { this.gpsHold = false; if (this.fd && ['GPS', 'VOR', 'LOC', 'VAPP', 'BC'].includes(this.lat)) this.latRevert(true); this.arm = null; this.vapr = null; this.latApr = false; },
  engageNav(apr) {
    const d = this.dev(); if (d == null) return false;
    this.on(); const m = (this.latApr = apr, this.navSrc());
    if (apr) this.vapr = S.src === 0 ? (F.apr && F.leg && F.leg.seg === 'apr' && (F.apr.gps && F.apr.gpa) ? 'GP' : F.apr && F.apr.loc ? 'GS' : F.apr && F.apr.gps ? 'GP' : null) : m === 'LOC' ? 'GS' : null;
    if (Math.abs(d) < 2 / 2 * 1 && !(m === 'LOC' && Math.abs(n180(S.ac.hdg - S.rx[S.src - 1].crsTrue)) > 105)) { this.lat = m; this.arm = null; this.mark('lat'); } else this.arm = m;
    return true;
  },
  key(k) {
    const isNav = ['GPS', 'VOR', 'LOC', 'VAPP'].includes(this.lat);
    if (!Sens.att || !Sens.gia1) return;
    switch (k) {
      case 'AP': if (this.ap) this.disconnect(true); else if (!failed('servo') && !failed('trim')) { this.on(); this.ap = true; this.disc = 0; S.log.push('Autopilot engaged'); } break;
      case 'FD': if (!this.ap) this.fd ? this.off() : this.on(); break;
      case 'HDG': if (!Sens.hdg) break; if (this.lat === 'HDG') this.latRevert(false); else { this.on(); this.lat = 'HDG'; if (this.vert === 'GS' || this.vert === 'GP') this.vertRevert(); this.vapr = null; this.arm = null; this.latApr = false; this.mark('lat'); } break;
      case 'NAV': if (this.arm && !this.latApr) this.arm = null; else if (isNav && !this.latApr) this.latRevert(false); else this.engageNav(false); break;
      case 'APR': if (this.latApr) { if (this.arm) { this.arm = null; this.latApr = false; this.vapr = null; } else this.latRevert(false); } else this.engageNav(true); break;
      case 'BC': if (this.lat === 'BC') this.latRevert(false); else if (S.src && S.rx[S.src - 1].loc && S.rx[S.src - 1].valid) { this.on(); if (Math.abs(this.dev()) < 1) this.lat = 'BC'; else this.arm = 'BC'; } break;
      case 'ALT': if (!Sens.adc) break; if (this.vert === 'ALT') this.vertRevert(); else { this.on(); this.vert = 'ALT'; this.ref.alt = Math.round(Ind.alt / 10) * 10; this.mark('vert'); } break;
      case 'VS': if (!Sens.adc) break; if (this.vert === 'VS') this.vertRevert(); else { this.on(); if (this.vert === 'VPTH') this.vnvArm = true; this.vert = 'VS'; this.ref.vs = clamp(Math.round(S.ac.vs / 100) * 100, -2000, 1500); this.mark('vert'); } break;
      case 'FLC': if (!Sens.adc) break; if (this.vert === 'FLC') this.vertRevert(); else { this.on(); if (this.vert === 'VPTH') this.vnvArm = true; this.vert = 'FLC'; this.ref.ias = clamp(Math.round(S.ac.ias), 70, 165); this.flcI = S.ac.pitch; this.mark('vert'); } break;
      case 'VNV': if (this.vert === 'VPTH') this.vertRevert(); else if (this.vnvArm) this.vnvArm = false; else if (S.src === 0 && F.nav.valid) { this.on(); this.vnvArm = true; } break;
      case 'UP': case 'DN': {
        const s = k === 'UP' ? 1 : -1; if (this.vert === 'GA') { this.vertRevert(); this.lat = 'ROL'; }
        if (this.vert === 'PIT') this.ref.pit = clamp(this.ref.pit + s * .5, -15, 20); else if (this.vert === 'VS') this.ref.vs = clamp(this.ref.vs + s * 100, -2000, 1500);
        else if (this.vert === 'FLC') this.ref.ias = clamp(this.ref.ias - s, 70, 165); else if (this.vert === 'ALT') this.ref.alt += s * 10;
      }
    }
  },
  ga() {
    if (this.ap) this.disconnect(true);
    if (!Sens.att) return;
    this.on(); this.lat = this.vert = S.ac.onGround ? 'TO' : 'GA'; this.arm = this.vapr = null; this.latApr = this.vnvArm = false; this.ref.pit = 7; this.ref.roll = 0; this.mark('lat'); this.mark('vert');
    if (!S.ac.onGround && F.apr && F.leg && F.leg.seg === 'apr' && !F.leg.mapr) { F.activateMissed(); if (S.src) { S.src = 0; } }
    S.log.push('Go-around selected');
  },
  step(dt) {
    const a = S.ac, r = this.ref;
    if (this.ap && (!Sens.att || !Sens.gia1 || failed('servo') || failed('trim') || S.eng.ebus < 20.5)) this.disconnect(false);
    if (!Sens.att || !Sens.gia1) { if (this.fd) this.off(); return; }
    if (S.stick.active && this.ap && !S.cws && Math.abs(S.stick.roll) + Math.abs(S.stick.pitch) > .6) this.disconnect(true); // pilot overpowers the servos
    if (!this.fd) return;
    if (S.cws) { this.syncPit(); if (this.lat === 'ROL') this.syncRoll(); if (this.vert === 'VS') r.vs = Math.round(a.vs / 100) * 100; if (this.vert === 'ALT') r.alt = Math.round(Ind.alt / 10) * 10; if (this.vert === 'FLC') r.ias = Math.round(a.ias); }
    // --- lateral
    const d = this.dev(), N = F.nav, rx = S.src ? S.rx[S.src - 1] : null;
    if (this.lat === 'GPS' && !N.valid || this.lat === 'HDG' && !Sens.hdg || ['VOR', 'VAPP', 'LOC', 'BC'].includes(this.lat) && (!rx || !rx.valid)) {
      if (rx && this.lat !== 'LOC' && ['VOR', 'VAPP'].includes(this.lat) && N.valid) { /* cone of confusion: hold course */ } else { this.lost = { m: this.lat, t: S.t }; this.latRevert(true); Snd.tone(750, .2, 1); }
    }
    if (this.arm && d != null && !(this.arm === 'LOC' && (!rx || !rx.valid))) {
      const crs = this.arm === 'GPS' ? N.dtk : this.arm === 'BC' ? n360(rx.crsTrue + 180) : rx.crsTrue, close = this.arm === 'GPS' ? N.xtk : d * (this.arm === 'LOC' ? .012 * rx.dist * 1.5 : .087 * rx.dist);
      const R = a.gs ** 2 / (11.26 * .36) / 6076.1, lead = Math.max(R * (1 - Math.cos(n180(crs - a.trk) * D2R)) * 1.15, .08), cap = Math.abs(close) < lead || Math.abs(d) < 1;
      if (cap && Math.abs(n180(crs - a.trk)) < (this.arm === 'GPS' ? 180 : 105) && this.arm === (this.arm === 'BC' ? 'BC' : this.navSrc())) { this.lat = this.arm; this.arm = null; this.gpsHold = false; this.mark('lat'); S.log.push(this.lat + ' captured'); }
    }
    let bank = 0;
    const steer = (cmd, turn, ff = 0) => { let e = n180(cmd - a.trk); if (turn === 'R' && e < -5) e += 360; if (turn === 'L' && e > 5) e -= 360; return clamp(e * 1.4 + ff, -22, 22); };
    if (this.lat === 'HDG') { let e = n180(S.selHdg - Ind.hdg); if (this.hdgDir && Math.abs(e) > 150 && e * this.hdgDir < 0) e += 360 * this.hdgDir; if (Math.abs(e) < 90) this.hdgDir = 0; bank = clamp(e * 1.4, -22, 22); }
    else if (this.lat === 'GPS') bank = steer(N.cmd, N.turn, N.ff);
    else if (['VOR', 'VAPP', 'LOC', 'BC'].includes(this.lat) && rx) {
      const crs = this.lat === 'BC' ? n360(rx.crsTrue + 180) : rx.crsTrue != null ? rx.crsTrue : this.lastCrs; this.lastCrs = crs;
      if (!rx.valid || rx.dist < .6) bank = steer(crs);
      else { const off = this.lat === 'LOC' || this.lat === 'BC' ? rx.dev * (rx.st.width / 4) * D2R * rx.dist * (this.lat === 'BC' ? -1 : 1) : rx.dev * 5 * D2R * rx.dist; bank = steer(n360(crs + clamp(Math.atan(off / (.2 + a.gs * .004)) * R2D, -40, 40))); }
    } else bank = this.lat === 'ROL' ? r.roll : 0;
    this.bankCmd = bank;
    // --- vertical
    const alt = Ind.alt, vfpm = Math.max(a.tas, 50) * 101.269; let vs = null, pit = null;
    if (!Sens.adc && ['ALT', 'ALTS', 'ALTV', 'VS', 'FLC', 'VPTH'].includes(this.vert)) { this.lost = { m: this.vert, t: S.t }; this.vertRevert(); this.vnvArm = false; Snd.tone(750, .2, 1); }
    if (S.selAlt !== this.sa) { if (this.vert === 'ALTS') this.vertRevert(); if (F.vn.valid) this.vack = S.t; this.sa = S.selAlt; }
    const climbMode = ['PIT', 'VS', 'FLC', 'GA', 'TO', 'VPTH'].includes(this.vert); this.alts = climbMode && Sens.adc;
    const cap = tgt => { const e = tgt - alt; return Math.abs(e) < Math.max(Math.abs(a.vs) / 7, 40) && (e * a.vs > 0 || Math.abs(e) < 40); };
    if (this.vert === 'VPTH' && F.vn.valid && F.vn.tgt > S.selAlt && cap(F.vn.tgt)) { this.vert = 'ALTV'; r.alt = F.vn.tgt; this.mark('vert'); }
    else if (this.alts && !(this.vert === 'TO' && a.onGround) && cap(S.selAlt)) { this.vert = 'ALTS'; r.alt = S.selAlt; this.mark('vert'); S.log.push('ALTS captured'); }
    if ((this.vert === 'ALTS' || this.vert === 'ALTV') && Math.abs(r.alt - alt) < 50 && Math.abs(a.vs) < 400) { this.vert = 'ALT'; this.mark('vert'); if (F.vn.on && this.wasV) this.vnvArm = true; }
    if (this.vnvArm && F.vn.valid && S.selAlt < alt - 75 && F.vn.toTod <= .15 && Math.abs(F.vn.dev) < 200 && S.src === 0) { this.vert = 'VPTH'; this.wasV = true; this.vnvArm = false; this.mark('vert'); S.log.push('VPTH captured'); }
    if (this.vert === 'VPTH' && !F.vn.valid) { this.vertRevert(); this.vnvArm = true; }
    const gp = F.gp;
    if (this.vapr === 'GP' && S.src === 0 && gp.valid && this.lat === 'GPS' && !F.susp && Math.abs(gp.dev) < .6) { this.vert = 'GP'; this.vapr = null; this.vnvArm = false; this.mark('vert'); S.log.push('GP captured'); }
    if (this.vapr === 'GS' && S.src && rx.gs && this.lat === 'LOC' && Math.abs(rx.gsDev) < .6) { this.vert = 'GS'; this.vapr = null; this.vnvArm = false; this.mark('vert'); S.log.push('GS captured'); }
    if (this.vert === 'GP' && !gp.valid || this.vert === 'GS' && !(rx && rx.gs)) { this.lost = { m: this.vert, t: S.t }; this.vertRevert(); }
    const track = (err, ang) => -a.gs * 101.269 * Math.tan(ang * D2R) + clamp(err * 5, -500, 500);
    switch (this.vert) {
      case 'ALT': case 'ALTS': case 'ALTV': vs = clamp((r.alt - alt) * 7, -1000, 1000); break;
      case 'VS': vs = r.vs; break;
      case 'VPTH': vs = clamp(F.vn.vst + F.vn.dev * 5, -1500, 0); break;
      case 'GP': vs = track(gp.err, gp.ang); break;
      case 'GS': vs = track(rx.gsErr, rx.gsAng); break;
      case 'FLC': {
        const ai = (a.ias - (this.pi ?? a.ias)) / Math.max(dt, .01); this.fa = lerp(this.fa || 0, ai, .1);
        const up = S.selAlt > alt; let p = a.pitch + clamp((a.ias - r.ias) * .35 + this.fa * 1.8, -4, 4); const lvl = a.pitch - a.gam; p = up ? Math.max(p, lvl) : Math.min(p, lvl); pit = clamp(p, -12, 15); break;
      }
      default: pit = r.pit;
    }
    this.pi = a.ias;
    this.pitCmd = clamp(pit != null ? pit : a.pitch + (Math.asin(clamp(vs / vfpm, -.3, .3)) * R2D - a.gam), -15, 20);
    this.vsCmd = vs != null ? vs : a.vs + (this.pitCmd - a.pitch) * vfpm * D2R;
    if (this.ap && !S.cws && S.source === 'internal' && !a.onGround) {
      a.bank = toward(a.bank, this.bankCmd, 7 * dt); const e = this.pitCmd - a.pitch; a.pitch += clamp(e * dt * 1.5, -3 * dt, 3 * dt);
    }
  }
};
