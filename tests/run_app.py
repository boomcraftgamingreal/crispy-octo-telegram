"""Runs tests/auto.js inside the real app window (WebKit on a Mac, Edge WebView2 on Windows) with a throwaway data folder.

    python tests/run_app.py [folder for display images]
"""
import base64
import json
import os
import shutil
import sys
import tempfile
import threading
import time
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
os.environ['G1000_DATA'] = tempfile.mkdtemp(prefix='g1000test')
shutil.copy(os.path.join(ROOT, 'data', 'navdata.db'), os.environ['G1000_DATA'])
sys.path.insert(0, os.path.join(ROOT, 'g1000'))
import app  # noqa: E402
import webview  # noqa: E402

PART = os.environ.get('G1000_PART', '')  # 'pages' or 'scenarios' runs only that half, so both can run side by side
out, bad = sys.argv[1] if len(sys.argv) > 1 else None, []


def check(name, ok, detail=''):
    print(('PASS ' if ok else 'FAIL ') + name, detail, flush=True)
    if not ok:
        bad.append(name)


def wait(w, start, limit):
    w.evaluate_js(f'window._r=null;({start}).then(r=>window._r=JSON.stringify(r),e=>window._r=JSON.stringify({{fatal:String(e.stack||e)}}));1')
    end = time.time() + limit
    while time.time() < end:
        r = w.evaluate_js('window._r')
        if r:
            return json.loads(r) if isinstance(r, str) else r
        time.sleep(.5)
    raise TimeoutError(start)


def image(w, name):
    if out:
        os.makedirs(out, exist_ok=True)
        for u in ('PFD', 'MFD'):
            d = w.evaluate_js(f"paint({u},document.getElementById('{u}c'));document.getElementById('{u}c').toDataURL('image/png')")
            with open(os.path.join(out, f'{name}-{u}.png'), 'wb') as f:
                f.write(base64.b64decode(d.split(',')[1]))


def pages(w):
    s = wait(w, 'T.layout()', 120)
    check('text fits in every control and window', s == [], json.dumps(s)[:2500])
    s = wait(w, 'T.teleport()', 90)
    check('teleport places the aircraft correctly', s == [], json.dumps(s)[:1500])
    s = wait(w, 'T.sweep()', 120)
    check('every page draws', s.get('painted', 0) > 900 and not s.get('errors'), json.dumps(s)[:800])
    check('no display text overlaps', s.get('touching') == [], json.dumps(s.get('touching'))[:2500])
    w.evaluate_js("PFD.open(Win.fpl());1")
    image(w, 'flight-plan')
    w.evaluate_js("PFD.close();1")


def body(w):
    try:
        time.sleep(4)
        print(w.evaluate_js('navigator.userAgent'), w.evaluate_js("innerWidth+'x'+innerHeight+' @'+devicePixelRatio"))
        check('controllers supported', w.evaluate_js("typeof navigator.getGamepads") == 'function')
        check('speech supported', w.evaluate_js("typeof speechSynthesis") == 'object')
        w.evaluate_js("document.getElementById('dlg').close();S.setup.sound=S.setup.voice=false;1")
        with open(os.path.join(ROOT, 'tests', 'auto.js'), encoding='utf-8') as f:
            w.evaluate_js('(()=>{const s=document.createElement("script");s.textContent=' + json.dumps(f.read()) + ';document.head.append(s);return 1})()')
        f = json.loads(w.evaluate_js("JSON.stringify((()=>{const sim=(a,g)=>{const q={};let t=0,n=0;for(const d of a){t+=g;n+=wheelStep(q,d,t,true)}return n};const k=[-4,-12,-25,-40,-45];for(let v=42;v>1;v*=.93)k.push(-v);return [sim([-4,-4,-4],300),sim(k,16),sim([4],300)]})())"))
        check('trackpad turns knobs in sensible steps', f[0] == 3 and 3 <= f[1] <= 10 and f[2] == -1, str(f))
        image(w, 'cruise')
        if PART != 'scenarios':
            pages(w)
        if PART != 'pages':
            for r in wait(w, 'T.all()', 300):
                check('scenario ' + r['id'], r.get('score') == 100, '' if r.get('score') == 100 else json.dumps(r)[:600])
        try:
            urllib.request.urlopen('https://github.com', timeout=20).close()
            check('secure connections', True)
        except Exception as e:
            check('secure connections', False, repr(e))
        if os.environ.get('CI'):  # never touch a real saved sign-in
            app.ngraph.configure('test-id', 'test-secret')
            check('Navigraph sign-in is stored and read back', app.Navigraph(app.ngraph.path).data == {'id': 'test-id', 'secret': 'test-secret'})
            app.ngraph.configure('', '')
            check('signing out leaves nothing stored', not app.Navigraph(app.ngraph.path).status()['configured'])
    except Exception as e:
        check('test run', False, repr(e))
    finally:
        print('FAILED: ' + ', '.join(bad) if bad else 'ALL PASSED', flush=True)
        os._exit(1 if bad else 0)


srv = app.Server(('127.0.0.1', 0), app.Handler)
threading.Thread(target=srv.serve_forever, daemon=True).start()
win = webview.create_window('G1000 NXi Trainer test', f'http://127.0.0.1:{srv.server_port}/', width=1408, height=820)
webview.start(body, win, private_mode=True)
