"""G1000 NXi Trainer: a local window around the 2D avionics display."""
import argparse
import json
import math
import mimetypes
import os
import shutil
import socketserver
import sys
import tempfile
import threading
from functools import lru_cache
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

import navdata
from navigraph import Navigraph, NavigraphError
from simlink import SimLink

FROZEN = getattr(sys, 'frozen', False)
HERE = sys._MEIPASS if FROZEN else os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(sys.executable) if FROZEN else os.path.dirname(HERE)
WEB = os.path.join(HERE, 'web')
MAC = sys.platform == 'darwin'
DATA = os.environ.get('G1000_DATA') or os.path.join(ROOT, 'data')
if MAC and FROZEN and not os.environ.get('G1000_DATA'):  # a Mac app must not write inside itself
    DATA = os.path.expanduser('~/Library/Application Support/G1000 NXi Trainer')
os.makedirs(DATA, exist_ok=True)
mimetypes.add_type('text/javascript', '.js')

DBPATH = os.path.join(DATA, 'navdata.db')
SEED = os.path.join(HERE, 'seed', 'navdata.db')
if not os.path.exists(DBPATH) and os.path.exists(SEED):  # first start: install the database that came with the app
    shutil.copyfile(SEED, DBPATH + '.new')
    os.replace(DBPATH + '.new', DBPATH)
db, sim, ngraph = navdata.NavDB(DBPATH), SimLink(), Navigraph(os.path.join(DATA, 'navigraph.bin'))
job = dict(busy=False, pct=0, msg='', error='', meta=None)
job_lock, file_lock = threading.Lock(), threading.Lock()


def run_job(fn):
    with job_lock:
        if job['busy']:
            raise ValueError('A database update is already running.')
        job.update(busy=True, pct=0, msg='Starting', error='', meta=None)

    def prog(p, m):
        job.update(pct=p, msg=m)

    def work():
        try:
            job['meta'] = fn(prog)
            tile.cache_clear()
        except (navdata.ImportError_, NavigraphError) as e:
            job['error'] = str(e)
        except Exception as e:  # a damaged file must not take the app down
            job['error'] = f'The file could not be read ({type(e).__name__}: {e}). The previous database is unchanged.'
        finally:
            job['busy'] = False
    threading.Thread(target=work, daemon=True).start()


@lru_cache(maxsize=300)
def tile(lat, lon):
    t = db.tile(lat, lon)
    # No terrain database is included: elevation is interpolated from surveyed airport elevations.
    pts = db.q('SELECT lat,lon,elev FROM airports WHERE lat BETWEEN ? AND ? AND lon BETWEEN ? AND ?', lat - 1, lat + 3, lon - 1, lon + 3)
    grid = []
    for i in range(21):
        for j in range(21):
            la, lo = lat + i * .1, lon + j * .1
            k = math.cos(math.radians(la))
            near = sorted(((p['lat'] - la) ** 2 + ((p['lon'] - lo) * k) ** 2, p['elev']) for p in pts)[:6]
            w = [(1 / (d + 1e-4), e) for d, e in near]
            grid.append(round(sum(a * e for a, e in w) / sum(a for a, _ in w)) if w else 0)
    t['elev'] = grid
    return json.dumps(t, separators=(',', ':')).encode()


def load_json(name, default):
    try:
        with open(os.path.join(DATA, name), encoding='utf-8') as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def save_json(name, value):
    with file_lock:
        p = os.path.join(DATA, name)
        with open(p + '.tmp', 'w', encoding='utf-8') as f:
            json.dump(value, f)
        os.replace(p + '.tmp', p)


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, *a):
        pass

    def reply(self, body, ctype='application/json', code=200):
        if not isinstance(body, bytes):
            body = json.dumps(body).encode()
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(body)

    def local(self):
        return self.headers.get('Host', '') in (f'127.0.0.1:{self.server.server_port}', f'localhost:{self.server.server_port}')

    def do_GET(self):
        if not self.local():
            return self.reply({'error': 'refused'}, code=403)
        u = urlparse(self.path)
        if not u.path.startswith('/api/'):
            return self.static(u.path)
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        try:
            r = self.api(u.path[5:], q)
            self.reply(r) if r is not NotImplemented else self.reply({'error': 'not found'}, code=404)
        except navdata.sqlite3.OperationalError:
            self.reply({'error': 'No navigation database is loaded.'}, code=409)
        except (KeyError, ValueError) as e:
            self.reply({'error': f'Bad request: {e}'}, code=400)
        except NavigraphError as e:
            self.reply({'error': str(e)}, code=502)

    def static(self, p):
        f = os.path.normpath(os.path.join(WEB, p.lstrip('/') or 'index.html'))
        if not f.startswith(WEB + os.sep) or not os.path.isfile(f):
            return self.reply(b'not found', 'text/plain', 404)
        with open(f, 'rb') as h:
            self.reply(h.read(), mimetypes.guess_type(f)[0] or 'application/octet-stream')

    def api(self, ep, q):
        pos = lambda: (float(q['lat']), float(q['lon']))
        if ep == 'sim':
            return sim.snapshot()
        if ep == 'status':
            return dict(nav=db.meta(), job=job, navigraph=ngraph.status(), sim=sim.snapshot()['status'], mac=MAC)
        if ep == 'search':
            return db.search(q['id'], *pos(), q.get('kind', ''))
        if ep == 'complete':
            return db.complete(q['id'], q.get('kind', ''))
        if ep == 'airport':
            return db.airport(q['id'])
        if ep == 'legs':
            return db.legs(q['apt'], q['kind'], q['proc'])
        if ep == 'airway':
            return db.airway(q['id'], q.get('fix'))
        if ep == 'airwaysat':
            return db.airways_at(q['id'], *pos())
        if ep == 'near':
            return db.near(q['kind'], *pos(), int(q.get('n', 15)), int(q.get('min', 0)))
        if ep == 'station':
            return db.station(float(q['f']), *pos())
        if ep == 'tile':
            return tile(int(q['lat']), int(q['lon']))
        if ep == 'store':
            return load_json({'settings': 'settings.json', 'fpls': 'flightplans.json', 'history': 'history.json', 'userwpts': 'userwaypoints.json'}[q['k']], None)
        if ep == 'navigraph/poll':
            return ngraph.poll()
        return NotImplemented

    def do_POST(self):
        # The custom header stops other web pages from posting to this local server.
        if not self.local() or self.headers.get('X-G1000') != '1':
            return self.reply({'error': 'refused'}, code=403)
        ep, n = urlparse(self.path).path[5:], int(self.headers.get('Content-Length') or 0)
        try:
            if ep == 'navdata/import':
                return self.upload(n)
            if n > 5_000_000:
                self.close_connection = True
                return self.reply({'error': 'too large'}, code=413)
            b = json.loads(self.rfile.read(n) or b'{}')
            if ep.startswith('store/'):
                save_json({'settings': 'settings.json', 'fpls': 'flightplans.json', 'history': 'history.json', 'userwpts': 'userwaypoints.json'}[ep[6:]], b)
            elif ep == 'sim/connect':
                sim.connect()
            elif ep == 'sim/disconnect':
                sim.disconnect()
            elif ep == 'sim/events':
                for name, val in b['e']:
                    sim.send(name, val)
            elif ep == 'navigraph/configure':
                ngraph.configure(b['id'], b['secret'])
            elif ep == 'navigraph/start':
                return self.reply(ngraph.start())
            elif ep == 'navigraph/signout':
                ngraph.sign_out()
            elif ep == 'navigraph/download':
                run_job(self.navigraph_job)
            else:
                return self.reply({'error': 'not found'}, code=404)
            self.reply({'ok': True})
        except NavigraphError as e:
            self.reply({'error': str(e)}, code=502)
        except (KeyError, ValueError, TypeError) as e:
            self.reply({'error': str(e)}, code=400)

    @staticmethod
    def navigraph_job(prog):
        fd, tmp = tempfile.mkstemp(suffix='.nav')
        os.close(fd)
        try:
            ngraph.download(tmp, prog)
            return navdata.import_file(tmp, DBPATH, prog)
        finally:
            os.remove(tmp)

    def upload(self, n):
        if job['busy'] or not 0 < n < 1_500_000_000:
            self.close_connection = True
            return self.reply({'error': 'A database update is already running, or the file is empty or too large.'}, code=409)
        fd, tmp = tempfile.mkstemp(suffix='.nav')
        with os.fdopen(fd, 'wb') as f:
            while n > 0:
                chunk = self.rfile.read(min(n, 1 << 20))
                if not chunk:
                    break
                f.write(chunk)
                n -= len(chunk)

        def work(prog):
            try:
                return navdata.import_file(tmp, DBPATH, prog)
            finally:
                os.remove(tmp)
        run_job(work)
        self.reply({'ok': True})


class Server(ThreadingHTTPServer):
    daemon_threads = True

    def server_bind(self):  # skips the standard host name lookup, which can make macOS ask about local networks
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]


def main():
    a = argparse.ArgumentParser()
    a.add_argument('--serve', type=int, metavar='PORT', help='run without a window, for testing')
    a = a.parse_args()
    srv = Server(('127.0.0.1', a.serve or 0), Handler)
    if a.serve:
        return srv.serve_forever()
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    import webview
    webview.create_window('G1000 NXi Trainer', f'http://127.0.0.1:{srv.server_port}/', width=1680, height=900, min_size=(1100, 640), background_color='#17191c', maximized=True)
    webview.start(private_mode=True)
    sim.disconnect()


if __name__ == '__main__':
    main()
