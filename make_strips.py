"""Writes g1000/web/strips.json: runways of airports that the FAA CIFP lists without any, for the Teleport window.

    python make_strips.py 24_Dec_2026_APT_CSV.zip     (from the FAA NASR subscription page, nfdc.faa.gov)
"""
import collections
import csv
import io
import json
import math
import os
import re
import sqlite3
import sys
import zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
z = zipfile.ZipFile(sys.argv[1])
rows = lambda n: csv.DictReader(io.TextIOWrapper(z.open(n), encoding='latin-1'))
db = sqlite3.connect(os.path.join(HERE, 'data', 'navdata.db'))
ours = {i: (la, lo, el, v or 0) for i, la, lo, el, v in db.execute('SELECT ident,lat,lon,elev,var FROM airports WHERE ident NOT IN (SELECT apt FROM runways)')}
site = {b['SITE_NO']: next(i for i in (b['ICAO_ID'], b['ARPT_ID']) if i in ours) for b in rows('APT_BASE.csv')
        if b['SITE_TYPE_CODE'] != 'H' and (b['ICAO_ID'] in ours or b['ARPT_ID'] in ours)}
ends = collections.defaultdict(dict)
for e in rows('APT_RWY_END.csv'):
    if e['SITE_NO'] in site:
        ends[e['SITE_NO'], e['RWY_ID']][e['RWY_END_ID']] = e
COMPASS = {k: i * 22.5 for i, k in enumerate('N NNE NE ENE E ESE SE SSE S SSW SW WSW W WNW NW NNW'.split())}


def true_heading(name, var):
    m = re.match(r'(\d{1,2})[LRCWUG]?$', name)
    if m and 1 <= int(m[1]) <= 36:
        return int(m[1]) * 10 + var
    return COMPASS.get(name) if name in COMPASS else COMPASS.get(name[:-1])


out = collections.defaultdict(list)
for r in rows('APT_RWY.csv'):
    if r['SITE_NO'] not in site or r['RWY_ID'].count('/') != 1 or r['RWY_ID'] == 'ALL/WAY':
        continue
    apt, (a, b), size = site[r['SITE_NO']], r['RWY_ID'].split('/'), int(r['RWY_LEN'] or 0)
    lat, lon, elev, var = ours[apt]
    E = ends[r['SITE_NO'], r['RWY_ID']]
    pos = [(float(E[n]['LAT_DECIMAL']), float(E[n]['LONG_DECIMAL'])) if n in E and E[n]['LAT_DECIMAL'] else None for n in (a, b)]
    k = math.cos(math.radians(lat))
    surveyed = all(pos) and pos[0] != pos[1]
    if surveyed:
        t = math.degrees(math.atan2((pos[1][1] - pos[0][1]) * k, pos[1][0] - pos[0][0])) % 360
    else:  # no surveyed ends: centre the runway on the airport's position, along its listed heading
        t = true_heading(a, var)
        if t is None or not size:
            continue
        h, x = size / 2 / 6076.1 / 60, math.radians(t)
        pos = [(lat - h * math.cos(x), lon - h * math.sin(x) / k), (lat + h * math.cos(x), lon + h * math.sin(x) / k)]
    for n, p, c in ((a, pos[0], t), (b, pos[1], t + 180)):
        el = E[n]['RWY_END_ELEV'] if n in E else ''
        out[apt].append([n, round(p[0], 5), round(p[1], 5), round(float(el)) if el else elev, size, round((c - var) % 360) or 360,
                         (0 if surveyed else 1) + (2 if r['SURFACE_TYPE_CODE'].startswith('WATER') else 0)])
with open(os.path.join(HERE, 'g1000', 'web', 'strips.json'), 'w', newline='\n') as f:
    f.write('{' + ',\n'.join(f'{json.dumps(k)}:{json.dumps(v, separators=(",", ":"))}' for k, v in sorted(out.items())) + '}\n')
print(len(ours), 'airports without CIFP runways;', len(out), 'filled in;', sum(1 for v in out.values() if v[0][6] & 1), 'approximate; left:', sorted(set(ours) - set(out))[:40])
