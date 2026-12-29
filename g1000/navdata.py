"""Navigation database: imports FAA CIFP (ARINC 424-18) or Navigraph DFD files into SQLite and answers queries."""
import json
import math
import os
import re
import sqlite3
import tempfile
import zipfile
from datetime import datetime, timedelta

SCHEMA = """
CREATE TABLE meta(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE airports(ident TEXT, region TEXT, name TEXT, lat REAL, lon REAL, elev INT, var REAL, longest INT, surface TEXT);
CREATE TABLE runways(apt TEXT, ident TEXT, lat REAL, lon REAL, elev INT, length INT, width INT, brg REAL, tch INT, loc TEXT);
CREATE TABLE navaids(ident TEXT, region TEXT, type TEXT, name TEXT, freq REAL, lat REAL, lon REAL, var REAL, elev INT);
CREATE TABLE fixes(ident TEXT, region TEXT, apt TEXT, lat REAL, lon REAL);
CREATE TABLE ils(apt TEXT, ident TEXT, rwy TEXT, freq REAL, lat REAL, lon REAL, brg REAL, gslat REAL, gslon REAL, gsang REAL, gselev INT, width REAL, cat TEXT, var REAL);
CREATE TABLE airways(ident TEXT, grp INT, seq INT, fix TEXT, region TEXT, ftype TEXT, lat REAL, lon REAL, mea INT);
CREATE TABLE legs(apt TEXT, kind TEXT, proc TEXT, rt TEXT, trans TEXT, seq INT, fix TEXT, region TEXT, ftype TEXT, lat REAL, lon REAL,
  wd TEXT, turn TEXT, pt TEXT, nav TEXT, navlat REAL, navlon REAL, radius REAL, theta REAL, rho REAL, crs REAL, dist REAL, mins REAL,
  ad TEXT, a1 INT, a2 INT, spd INT, vang REAL, clat REAL, clon REAL);
CREATE TABLE paths(apt TEXT, proc TEXT, rwy TEXT, lat REAL, lon REAL, gpa REAL, channel TEXT, los TEXT);
CREATE TABLE los(apt TEXT, proc TEXT, los TEXT);
CREATE TABLE freqs(apt TEXT, type TEXT, freq REAL, name TEXT);
CREATE TABLE airspace(kind TEXT, name TEXT, lo TEXT, hi TEXT, s REAL, w REAL, n REAL, e REAL, poly TEXT);
"""
INDEXES = """
CREATE INDEX i1 ON airports(ident); CREATE INDEX i2 ON airports(lat,lon);
CREATE INDEX i3 ON runways(apt); CREATE INDEX i4 ON navaids(ident); CREATE INDEX i5 ON navaids(lat,lon); CREATE INDEX i6 ON navaids(freq);
CREATE INDEX i7 ON fixes(ident); CREATE INDEX i8 ON fixes(lat,lon); CREATE INDEX i9 ON ils(apt); CREATE INDEX i10 ON ils(freq);
CREATE INDEX i11 ON airways(ident); CREATE INDEX i12 ON airways(fix); CREATE INDEX i13 ON airways(lat,lon);
CREATE INDEX i14 ON legs(apt,kind,proc); CREATE INDEX i15 ON paths(apt,proc); CREATE INDEX i16 ON los(apt,proc);
CREATE INDEX i17 ON freqs(apt); CREATE INDEX i18 ON airspace(s,n);
"""


class ImportError_(Exception):
    """A navdata file that cannot be used; the message is shown to the pilot."""


def _lat(s):
    if len(s) < 9 or s[0] not in 'NS' or not s[1:9].isdigit():
        return None
    v = int(s[1:3]) + int(s[3:5]) / 60 + int(s[5:9]) / 360000
    return round(-v if s[0] == 'S' else v, 6)


def _lon(s):
    if len(s) < 10 or s[0] not in 'EW' or not s[1:10].isdigit():
        return None
    v = int(s[1:4]) + int(s[4:6]) / 60 + int(s[6:10]) / 360000
    return round(-v if s[0] == 'W' else v, 6)


def _num(s, div=1):
    s = s.strip()
    try:
        v = int(s)
    except ValueError:
        return None
    return v / div if div != 1 else v


def _var(s):
    v = _num(s[1:], 10)
    return None if v is None else (-v if s[0] == 'W' else v)


def _alt(s):
    s = s.strip()
    if s.startswith('FL'):
        return (_num(s[2:]) or 0) * 100
    return _num(s)


def dist_nm(a, b, c, d):
    p1, p2 = math.radians(a), math.radians(c)
    h = math.sin((p2 - p1) / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(math.radians(d - b) / 2) ** 2
    return 6880.13 * math.asin(min(1, math.sqrt(h)))


def _dest(lat, lon, brg, nm):
    d, b, p = nm / 3440.065, math.radians(brg), math.radians(lat)
    q = math.asin(math.sin(p) * math.cos(d) + math.cos(p) * math.sin(d) * math.cos(b))
    o = math.radians(lon) + math.atan2(math.sin(b) * math.sin(d) * math.cos(p), math.cos(d) - math.sin(p) * math.sin(q))
    return math.degrees(q), math.degrees(o)


def _brg(a, b, c, d):
    p1, p2, l = math.radians(a), math.radians(c), math.radians(d - b)
    return math.degrees(math.atan2(math.sin(l) * math.cos(p2), math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(l))) % 360


def _polygon(segs):
    """segs: (via, lat, lon, clat, clon, dist, brg) -> list of [lat, lon]"""
    out = []
    for i, (via, la, lo, cla, clo, dist, brg) in enumerate(segs):
        k = via[0]
        if k == 'C' and cla is not None and dist:
            return [list(_dest(cla, clo, b, dist)) for b in range(0, 360, 10)]
        if la is None:
            continue
        out.append([la, lo])
        if k in 'LR' and cla is not None and dist:
            nx = segs[(i + 1) % len(segs)]
            if nx[1] is None:
                continue
            b0, b1 = _brg(cla, clo, la, lo), _brg(cla, clo, nx[1], nx[2])
            sweep = (b1 - b0) % 360 if k == 'R' else -((b0 - b1) % 360)
            n = max(1, int(abs(sweep) / 10))
            out += [list(_dest(cla, clo, b0 + sweep * j / n, dist)) for j in range(1, n)]
    return out


def _import_cifp(lines, db, progress):
    pos, raw, cur = {}, [], None
    ap, rw, nv, fx, il, aw, pp, los, spaces = [], [], [], [], [], [], {}, [], []
    volume, effective = '', ''
    awy_last, awy_grp = None, 0

    def flush():
        nonlocal cur
        if cur and len(cur['segs']):
            poly = _polygon(cur['segs'])
            if len(poly) > 2:
                la, lo = [p[0] for p in poly], [p[1] for p in poly]
                spaces.append((cur['kind'], cur['name'], cur['lo'], cur['hi'], min(la), min(lo), max(la), max(lo),
                               json.dumps([[round(p[0], 4), round(p[1], 4)] for p in poly], separators=(',', ':'))))
        cur = None

    for n, r in enumerate(lines):
        if n % 40000 == 0:
            progress(min(80, int(n / 5000)), 'Reading records')
        if r.startswith('HDR04'):
            m = re.search(r'VOLUME (\d{4})\s+EFFECTIVE (\d+ \w{3} \d{4})', r)
            if m:
                volume, effective = m.groups()
            continue
        if len(r) < 130 or r[0] != 'S':
            continue
        sec = r[4]
        if sec == 'P':
            sub, apt = r[12], r[6:10].strip()
            if sub == 'A' and r[21] in '01':
                la, lo = _lat(r[32:41]), _lon(r[41:51])
                if la is None:
                    continue
                pos['PA', apt] = la, lo
                ap.append((apt, r[10:12], r[93:123].strip(), la, lo, _num(r[56:61]) or 0, _var(r[51:56]) or 0, (_num(r[27:30]) or 0) * 100, r[31]))
            elif sub == 'G' and r[21] in '01':
                la, lo, i = _lat(r[32:41]), _lon(r[41:51]), r[13:18].strip()
                if la is None:
                    continue
                pos['PG', apt, i] = la, lo
                rw.append((apt, i, la, lo, _num(r[66:71]) or 0, _num(r[22:27]) or 0, _num(r[77:80]) or 0, _num(r[27:31], 10), _num(r[75:77]) or 50, r[81:85].strip()))
            elif sub == 'C' and r[21] in '01':
                la, lo, i = _lat(r[32:41]), _lon(r[41:51]), r[13:18].strip()
                if la is not None:
                    pos['PC', apt, i] = la, lo
                    fx.append((i, r[19:21], apt, la, lo))
            elif sub == 'I' and r[21] in '01':
                la, lo, i = _lat(r[32:41]), _lon(r[41:51]), r[13:17].strip()
                if la is not None:
                    pos['PI', apt, i] = la, lo
                    il.append((apt, i, r[27:32].strip(), _num(r[22:27], 100), la, lo, _num(r[51:55], 10), _lat(r[55:64]), _lon(r[64:74]),
                               _num(r[87:90], 100), _num(r[97:102]), _num(r[83:87], 100), r[17], _var(r[90:95])))
            elif sub in 'DEF':
                if r[38] in '01':
                    raw.append(r)
                elif sub == 'F' and r[39] == 'W':
                    t = r[40:90]
                    s = [x for x in ('LPV', 'LP ', 'LNAV/VNAV', 'LNAV') if x in t]
                    los.append((apt, r[13:19].strip(), ','.join(x.strip() for x in s)))
            elif sub == 'P':
                key = apt, r[13:19].strip()
                if r[26] in '01':
                    la, lo = _lat(r[37:46]), _lon(r[48:58])
                    pp[key] = [apt, key[1], r[19:24].strip(), la, lo, _num(r[66:70], 100), '', '']
                elif key in pp:
                    m = re.search(r'(LPV|LP)\s+(\d{5})', r)
                    if m:
                        pp[key][6], pp[key][7] = m.group(2), m.group(1)
        elif sec == 'D':
            i, reg = r[13:17].strip(), r[19:21]
            if r[21] not in '01' or r[6:10].strip() and r[5] != 'B' and r[27] == ' ' and r[28] == 'I':
                continue
            ndb = r[5] == 'B'
            la, lo = _lat(r[32:41]), _lon(r[41:51])
            has_vor = la is not None
            if la is None:
                la, lo = _lat(r[55:64]), _lon(r[64:74])
            if la is None:
                continue
            pos['DB' if ndb else 'D ', i, reg] = la, lo
            if ndb:
                t = 'NDB'
            else:
                c = r[27:29]
                t = 'ILSDME' if c[1] == 'I' and not has_vor else 'VORTAC' if has_vor and c[1] == 'T' else 'VOR/DME' if has_vor and c[1] == 'D' else 'VOR' if has_vor else 'DME'
            nv.append((i, reg, t, r[93:123].strip(), _num(r[22:27], 10 if ndb else 100), la, lo, _var(r[74:79]) or 0, _num(r[79:84]) or 0))
        elif sec == 'E':
            if r[5] == 'A' and r[21] in '01':
                la, lo, i = _lat(r[32:41]), _lon(r[41:51]), r[13:18].strip()
                if la is not None:
                    pos['EA', i, r[19:21]] = la, lo
                    fx.append((i, r[19:21], '', la, lo))
            elif r[5] == 'R' and r[38] in '01':
                i, seq = r[13:18].strip(), _num(r[25:29])
                if awy_last is None or awy_last[0] != i or seq <= awy_last[1] or awy_last[2]:
                    awy_grp += 1
                awy_last = i, seq, r[40] == 'E'
                aw.append((i, awy_grp, seq, r[29:34].strip(), r[34:36], r[36:38], _alt(r[83:88])))
        elif sec == 'U' and r[5] in 'CR':
            if r[24] not in '01':
                continue
            if r[5] == 'C':
                cls = r[16]
                if cls not in 'BCD':
                    continue
                key, kind = (r[8:14], cls, r[19]), 'CLASS ' + cls
            else:
                if r[8] not in 'PRMWA':
                    continue
                key = (r[8:19], r[19])
                kind = {'P': 'PROHIBITED', 'R': 'RESTRICTED', 'M': 'MOA', 'W': 'WARNING', 'A': 'ALERT'}[r[8]]
            seq = _num(r[20:24]) or 0
            if cur is None or cur['key'] != key or seq <= cur['seq']:
                flush()
                cur = dict(key=key, seq=0, segs=[], kind=kind, name=r[93:123].strip(), lo=r[81:86].strip(), hi=r[87:92].strip())
            cur['seq'] = seq
            cur['segs'].append((r[30:32], _lat(r[32:41]), _lon(r[41:51]), _lat(r[51:60]), _lon(r[60:70]), _num(r[70:74], 10), _num(r[74:78], 10)))
    flush()
    if len(ap) < 5 or not raw:
        raise ImportError_('This file has no usable airport and procedure records.')

    def find(sect, ident, reg, apt):
        if sect in ('PC', 'PG', 'PI'):
            return pos.get((sect, apt, ident))
        if sect == 'PA':
            return pos.get(('PA', ident))
        return pos.get((sect, ident, reg)) or pos.get(('PC', apt, ident))

    progress(82, 'Building procedures')
    legs = []
    for r in raw:
        apt, sub, fix = r[6:10].strip(), r[12], r[29:34].strip()
        p = find(r[36:38], fix, r[34:36], apt) if fix else None
        nav = r[50:54].strip()
        q = (find(r[78:80], nav, r[54:56], apt) or find('D ', nav, r[54:56], apt) or find('PI', nav, '', apt)) if nav else None
        cf = r[106:111].strip()
        c = find(r[114:116], cf, r[112:114], apt) if cf else None
        d = r[74:78]
        timed = d[:1] == 'T'
        crs = r[70:74]
        legs.append((apt, sub, r[13:19].strip(), r[19], r[20:25].strip(), _num(r[26:29]), fix, r[34:36], r[36:38], *(p or (None, None)),
                     r[39:43], r[43].strip(), r[47:49], nav, *(q or (None, None)), _num(r[56:62], 1000), _num(r[62:66], 10), _num(r[66:70], 10),
                     _num(crs, 10) if crs[-1:] != 'T' else _num(crs[:3]), None if timed else _num(d, 10), _num(d[1:], 10) if timed else None,
                     r[82].strip(), _alt(r[84:89]), _alt(r[89:94]), _num(r[99:102]), _num(r[102:106], 100), *(c or (None, None))))
    airways = []
    for i, g, s, f, reg, sect, mea in aw:
        p = find(sect, f, reg, '')
        if p:
            airways.append((i, g, s, f, reg, sect, *p, mea))
    progress(90, 'Writing database')
    many = lambda t, rows: rows and db.executemany(f'INSERT INTO {t} VALUES({",".join("?" * len(rows[0]))})', rows)
    for t, rows in (('airports', ap), ('runways', rw), ('navaids', nv), ('fixes', fx), ('ils', il), ('airways', airways), ('legs', legs),
                    ('paths', [tuple(x) for x in pp.values()]), ('los', los), ('airspace', spaces)):
        many(t, rows)
    eff = datetime.strptime(effective, '%d %b %Y') if effective else None
    return dict(source='FAA CIFP', cycle=volume, effective=eff.strftime('%Y-%m-%d') if eff else '',
                expires=(eff + timedelta(days=28)).strftime('%Y-%m-%d') if eff else '')


def _import_dfd(path, db, progress):
    """Navigraph DFD v1 SQLite. Column names follow Navigraph's published v1 schema."""
    src = sqlite3.connect(f'file:{path}?mode=ro', uri=True)
    src.row_factory = sqlite3.Row
    have = {r[0] for r in src.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    need = {'tbl_airports', 'tbl_runways', 'tbl_iaps', 'tbl_enroute_airways'}
    if not need <= have:
        src.close()
        raise ImportError_('This SQLite file is not a Navigraph DFD v1 database (missing ' + ', '.join(sorted(need - have)) + ').')

    def rows(t):
        if t not in have:
            return
        for r in src.execute(f'SELECT * FROM {t}'):
            k = set(r.keys())
            yield lambda c, d=None, r=r, k=k: r[c] if c in k and r[c] is not None else d

    ins = lambda t, data: data and db.executemany(f'INSERT INTO {t} VALUES({",".join("?" * len(data[0]))})', data)
    progress(10, 'Reading airports')
    ins('airports', [(g('airport_identifier'), g('icao_code'), g('airport_name'), g('airport_ref_latitude'), g('airport_ref_longitude'), g('elevation', 0), None, 0, g('longest_runway_surface_code', '')) for g in rows('tbl_airports')])
    ins('runways', [(g('airport_identifier'), g('runway_identifier'), g('runway_latitude'), g('runway_longitude'), g('landing_threshold_elevation', 0), g('runway_length', 0), g('runway_width', 0), g('runway_magnetic_bearing'), g('threshold_crossing_height', 50), g('llz_identifier', '')) for g in rows('tbl_runways')])
    ins('navaids', [(g('vor_identifier') or g('dme_ident'), g('icao_code'), 'VOR/DME' if g('dme_ident') else 'VOR', g('vor_name'), g('vor_frequency'), g('vor_latitude') or g('dme_latitude'), g('vor_longitude') or g('dme_longitude'), g('station_declination', 0), g('dme_elevation', 0)) for g in rows('tbl_vhfnavaids')])
    ins('navaids', [(g('ndb_identifier'), g('icao_code'), 'NDB', g('ndb_name'), g('ndb_frequency'), g('ndb_latitude'), g('ndb_longitude'), 0, 0) for g in rows('tbl_enroute_ndbnavaids')])
    ins('fixes', [(g('waypoint_identifier'), g('icao_code'), '', g('waypoint_latitude'), g('waypoint_longitude')) for g in rows('tbl_enroute_waypoints')])
    ins('fixes', [(g('waypoint_identifier'), g('icao_code'), g('region_code', ''), g('waypoint_latitude'), g('waypoint_longitude')) for g in rows('tbl_terminal_waypoints')])
    ins('ils', [(g('airport_identifier'), g('llz_identifier'), g('runway_identifier'), g('llz_frequency'), g('llz_latitude'), g('llz_longitude'), g('llz_bearing'), g('gs_latitude'), g('gs_longitude'), g('gs_angle'), g('gs_elevation'), g('llz_width', 5), g('ils_mls_gls_category'), g('station_declination', 0)) for g in rows('tbl_localizers_glideslopes')])
    ins('freqs', [(g('airport_identifier'), g('communication_type'), g('communication_frequency'), g('callsign')) for g in rows('tbl_airport_communication')])
    progress(40, 'Reading airways')
    last, grp, out = None, 0, []
    for g in rows('tbl_enroute_airways'):
        i, s = g('route_identifier'), g('seqno')
        if last is None or last[0] != i or s <= last[1]:
            grp += 1
        last = i, s
        out.append((i, grp, s, g('waypoint_identifier'), g('icao_code'), 'EA', g('waypoint_latitude'), g('waypoint_longitude'), g('minimum_altitude1')))
    ins('airways', out)
    progress(60, 'Reading procedures')
    for t, kind in (('tbl_sids', 'D'), ('tbl_stars', 'E'), ('tbl_iaps', 'F')):
        out = []
        for g in rows(t):
            timed = g('distance_time') == 'T'
            d = g('route_distance_holding_distance_time')
            f = g('waypoint_identifier', '')
            out.append((g('airport_identifier'), kind, g('procedure_identifier'), g('route_type'), g('transition_identifier', '') or '', g('seqno'), f, g('waypoint_icao_code'),
                        'PG' if f.startswith('RW') else 'EA', g('waypoint_latitude'), g('waypoint_longitude'), (g('waypoint_description_code', '') + '    ')[:4], g('turn_direction', ''), g('path_termination'),
                        g('recommanded_navaid', ''), g('recommanded_navaid_latitude'), g('recommanded_navaid_longitude'), g('arc_radius'), g('theta'), g('rho'), g('magnetic_course'),
                        None if timed else d, d if timed else None, g('altitude_description', ''), g('altitude1'), g('altitude2'), g('speed_limit'), g('vertical_angle'), g('center_waypoint_latitude'), g('center_waypoint_longitude')))
        ins('legs', out)
    ins('paths', [(g('airport_identifier'), g('approach_procedure_ident'), g('runway_identifier'), g('landing_threshold_latitude'), g('landing_threshold_longitude'), g('glidepath_angle'), str(g('gnss_channel_number', '')), 'LPV') for g in rows('tbl_pathpoints')])
    # DFD v1 has no airport magnetic variation: take it from the nearest VOR
    vors = db.execute("SELECT lat,lon,var FROM navaids WHERE type LIKE 'VOR%' AND var IS NOT NULL AND lat IS NOT NULL").fetchall()
    cells = {}
    for v in vors:
        cells.setdefault((int(v[0] // 3), int(v[1] // 3)), []).append(v)
    for rid, la, lo in db.execute('SELECT rowid,lat,lon FROM airports').fetchall():
        c = [v for i in (-1, 0, 1) for j in (-1, 0, 1) for v in cells.get((int(la // 3) + i, int(lo // 3) + j), [])]
        db.execute('UPDATE airports SET var=? WHERE rowid=?', (min(c, key=lambda v: (v[0] - la) ** 2 + (v[1] - lo) ** 2)[2] if c else 0, rid))
    cyc, eff, exp = '', '', ''
    for g in rows('tbl_header'):
        cyc = str(g('current_airac', ''))
        m = re.match(r'(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)', str(g('effective_fromto', '')))
        if m:
            a = m.groups()
            eff, exp = f'20{a[2]}-{a[1]}-{a[0]}', f'20{a[5]}-{a[4]}-{a[3]}'
    src.close()
    return dict(source='Navigraph DFD', cycle=cyc, effective=eff, expires=exp)


def import_file(path, dest, progress=lambda p, m: None):
    """Import a CIFP zip, a raw FAACIFP18 file, or a DFD .s3db/.zip. The live database is replaced only on success."""
    if not os.path.isfile(path):
        raise ImportError_('File not found.')
    tmpdir = tempfile.mkdtemp(prefix='g1000nav')
    tmp = dest + '.new'
    try:
        if zipfile.is_zipfile(path):
            with zipfile.ZipFile(path) as z:
                pick = [i for i in z.infolist() if re.search(r'(FAACIFP\d*|\.s3db|\.sqlite|\.db)$', i.filename, re.I)]
                if not pick:
                    raise ImportError_('The zip has no FAACIFP18 file or Navigraph database inside.')
                if pick[0].file_size > 1_500_000_000:
                    raise ImportError_('The file inside the zip is too large to be navdata.')
                path = os.path.join(tmpdir, 'navdata.bin')  # fixed name: never trust names in the archive
                with z.open(pick[0]) as a, open(path, 'wb') as b:
                    while chunk := a.read(1 << 20):
                        b.write(chunk)
        with open(path, 'rb') as f:
            head = f.read(16)
        if os.path.exists(tmp):
            os.remove(tmp)
        db = sqlite3.connect(tmp)
        try:
            db.executescript('PRAGMA journal_mode=OFF;PRAGMA synchronous=OFF;' + SCHEMA)
            if head.startswith(b'SQLite format 3'):
                meta = _import_dfd(path, db, progress)
            elif head.startswith(b'HDR01'):
                with open(path, encoding='latin-1') as f:
                    meta = _import_cifp(f, db, progress)
            else:
                raise ImportError_('Not a recognised navdata file. Use an FAA CIFP zip or a Navigraph DFD database.')
            meta['imported'] = datetime.now().strftime('%Y-%m-%d %H:%M')
            db.executemany('INSERT INTO meta VALUES(?,?)', meta.items())
            progress(96, 'Indexing')
            db.executescript(INDEXES)
            db.commit()
        finally:
            db.close()
        os.replace(tmp, dest)
        progress(100, 'Complete')
        return meta
    finally:
        for f in os.listdir(tmpdir):
            os.remove(os.path.join(tmpdir, f))
        os.rmdir(tmpdir)
        if os.path.exists(tmp):
            os.remove(tmp)


class NavDB:
    def __init__(self, path):
        self.path = path

    def q(self, sql, *a):
        db = sqlite3.connect(f'file:{self.path}?mode=ro', uri=True)
        db.row_factory = sqlite3.Row
        try:
            return [dict(r) for r in db.execute(sql, a)]
        finally:
            db.close()

    def meta(self):
        if not os.path.exists(self.path):
            return None
        return {r['k']: r['v'] for r in self.q('SELECT * FROM meta')}

    def search(self, ident, lat, lon, kind=''):
        out, i = [], ident.upper().strip()
        if kind in ('', 'A'):
            out += [dict(r, t='APT') for r in self.q('SELECT ident,region,name,lat,lon,elev FROM airports WHERE ident=?', i)]
        if kind in ('', 'V', 'N'):
            out += [dict(r, t='NDB' if r['type'] == 'NDB' else 'VOR') for r in self.q("SELECT ident,region,name,type,freq,lat,lon FROM navaids WHERE ident=? AND type NOT IN ('ILSDME','DME')", i)
                    if kind == '' or (kind == 'N') == (r['type'] == 'NDB')]
        if kind in ('', 'I'):
            out += [dict(r, t='INT', name=r['ident']) for r in self.q('SELECT ident,region,apt,lat,lon FROM fixes WHERE ident=?', i)]
        seen, res = set(), []
        for r in sorted(out, key=lambda r: dist_nm(lat, lon, r['lat'], r['lon'])):
            k = r['t'], round(r['lat'], 3), round(r['lon'], 3)
            if k not in seen:
                seen.add(k)
                res.append(r)
        return res[:20]

    def complete(self, pre, kind=''):
        """First identifier that starts with pre, as the G1000 autofills while a pilot dials."""
        p = pre.upper()
        hi = p + '\uffff'
        cand = []
        if kind in ('', 'A'):
            cand += self.q('SELECT ident FROM airports WHERE ident>=? AND ident<? ORDER BY ident LIMIT 1', p, hi)
        if kind in ('', 'V', 'N'):
            t = "='NDB'" if kind == 'N' else " LIKE 'VOR%'" if kind == 'V' else "!='ILSDME'"
            cand += self.q(f'SELECT ident FROM navaids WHERE ident>=? AND ident<? AND type{t} ORDER BY ident LIMIT 1', p, hi)
        if kind in ('', 'I'):
            cand += self.q('SELECT ident FROM fixes WHERE ident>=? AND ident<? ORDER BY ident LIMIT 1', p, hi)
        return min((c['ident'] for c in cand), default='')

    def airport(self, ident):
        a = self.q('SELECT * FROM airports WHERE ident=?', ident)
        if not a:
            return None
        a = a[0]
        a['runways'] = self.q('SELECT * FROM runways WHERE apt=? ORDER BY length DESC,ident', ident)
        a['ils'] = self.q('SELECT * FROM ils WHERE apt=?', ident)
        a['freqs'] = self.q('SELECT type,freq,name FROM freqs WHERE apt=? ORDER BY type', ident)
        procs = {}
        for r in self.q('SELECT DISTINCT kind,proc,rt,trans FROM legs WHERE apt=? ORDER BY proc,trans', ident):
            procs.setdefault(r['kind'], {}).setdefault(r['proc'], []).append([r['rt'], r['trans']])
        a['procs'] = procs
        a['paths'] = {r['proc']: r for r in self.q('SELECT * FROM paths WHERE apt=?', ident)}
        a['los'] = {r['proc']: r['los'] for r in self.q('SELECT * FROM los WHERE apt=?', ident)}
        return a

    def legs(self, apt, kind, proc):
        return self.q('SELECT * FROM legs WHERE apt=? AND kind=? AND proc=? ORDER BY rt,trans,seq', apt, kind, proc)

    def airway(self, ident, fix=None):
        rows = self.q('SELECT * FROM airways WHERE ident=? ORDER BY grp,seq', ident)
        if fix:
            g = {r['grp'] for r in rows if r['fix'] == fix}
            rows = [r for r in rows if r['grp'] in g]
        return rows

    def airways_at(self, fix, lat, lon):
        return [r['ident'] for r in self.q('SELECT DISTINCT ident FROM airways WHERE fix=? AND abs(lat-?)<0.05 AND abs(lon-?)<0.05 ORDER BY ident', fix, lat, lon)]

    def near(self, kind, lat, lon, n=15, minrwy=0):
        for r in (1, 2.5, 5):
            k = max(0.3, math.cos(math.radians(lat)))
            box = (lat - r, lat + r, lon - r / k, lon + r / k)
            w = 'lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?'
            if kind == 'A':
                rows = self.q(f'SELECT ident,region,name,lat,lon,elev,longest,surface FROM airports WHERE {w} AND longest>=?', *box, minrwy)
            elif kind in 'VN':
                rows = self.q(f"SELECT ident,region,name,type,freq,lat,lon FROM navaids WHERE {w} AND type {'=' if kind == 'N' else '!='} 'NDB' AND type NOT IN ('ILSDME','DME')", *box)
            else:
                rows = self.q(f"SELECT DISTINCT ident,region,lat,lon FROM fixes WHERE {w} AND length(ident)=5 AND ident GLOB '[A-Z][A-Z][A-Z][A-Z][A-Z]'", *box)
            for x in rows:
                x['dist'] = dist_nm(lat, lon, x['lat'], x['lon'])
            rows = sorted((x for x in rows if x['dist'] <= r * 60), key=lambda x: x['dist'])[:n]
            if len(rows) >= min(n, 5) or r == 5:
                return rows

    def station(self, freq, lat, lon):
        """Strongest VOR or localizer on a frequency."""
        out = [dict(r, t='LOC') for r in self.q('SELECT * FROM ils WHERE abs(freq-?)<0.003', freq)]
        out += [dict(r, t='VOR') for r in self.q("SELECT * FROM navaids WHERE abs(freq-?)<0.003 AND type LIKE 'VOR%'", freq)]
        for r in out:
            r['dist'] = dist_nm(lat, lon, r['lat'], r['lon'])
        # Opposite ILS ends can share a frequency, so return all nearby localizers and let the receiver choose
        return sorted((r for r in out if r['dist'] < (200 if r['t'] == 'VOR' else 40)), key=lambda r: r['dist'])[:4]

    def tile(self, lat, lon):
        """Map features for a 2-degree tile whose south-west corner is lat, lon."""
        b = (lat, lat + 2, lon, lon + 2)
        w = 'lat>=? AND lat<? AND lon>=? AND lon<?'
        segs = []
        ids = {r['grp'] for r in self.q(f'SELECT DISTINCT grp FROM airways WHERE {w}', *b)}
        if ids:
            prev = None
            for r in self.q(f"SELECT ident,grp,lat,lon FROM airways WHERE grp IN ({','.join(map(str, ids))}) ORDER BY grp,seq"):
                if prev and prev['grp'] == r['grp']:
                    if any(b[0] <= p['lat'] < b[1] and b[2] <= p['lon'] < b[3] for p in (prev, r)):
                        segs.append([r['ident'], prev['lat'], prev['lon'], r['lat'], r['lon']])
                prev = r
        return dict(
            # vw: how far an airport's published magnetic variation is trusted. Small fields often keep decades-old values.
            apts=self.q(f'''SELECT ident,lat,lon,elev,longest,surface,var,CASE WHEN EXISTS(SELECT 1 FROM ils WHERE apt=a.ident) THEN 11
                WHEN EXISTS(SELECT 1 FROM legs WHERE apt=a.ident AND kind='F') THEN 1 WHEN longest>3000 THEN .02 ELSE 0 END vw FROM airports a WHERE {w}''', *b),
            navs=self.q(f"SELECT ident,type,freq,lat,lon FROM navaids WHERE {w} AND type NOT IN ('ILSDME','DME')", *b),
            fixes=self.q(f"SELECT DISTINCT ident,lat,lon FROM fixes WHERE {w} AND apt='' AND ident GLOB '[A-Z][A-Z][A-Z][A-Z][A-Z]'", *b),
            rwys=self.q(f'SELECT apt,ident,lat,lon,brg,length,width,elev FROM runways WHERE {w} AND length>=3000', *b),
            awys=segs,
            spaces=[dict(r, poly=json.loads(r['poly'])) for r in self.q('SELECT * FROM airspace WHERE n>=? AND s<? AND e>=? AND w<?', *b)])
