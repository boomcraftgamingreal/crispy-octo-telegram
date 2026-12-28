"""Navigraph device sign-in (OAuth device flow with PKCE) and navdata download.

Needs a client ID and secret that Navigraph issues to approved developers. Secrets are encrypted for this Windows user,
or kept in the login keychain on a Mac.
"""
import base64
import ctypes
import hashlib
import json
import os
import secrets
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from ctypes import wintypes

MAC = sys.platform == 'darwin'
if MAC and os.path.exists('/etc/ssl/cert.pem'):  # a packaged Python does not find the system certificates itself
    os.environ.setdefault('SSL_CERT_FILE', '/etc/ssl/cert.pem')

IDENTITY = 'https://identity.api.navigraph.com/connect/'
PACKAGES = 'https://api.navigraph.com/v1/navdata/packages?package_status=current'
FALLBACK = 'https://api.navigraph.com/v1/navdata/packages'


class NavigraphError(Exception):
    pass


class _Blob(ctypes.Structure):
    _fields_ = [('n', wintypes.DWORD), ('p', ctypes.POINTER(ctypes.c_char))]


def _dpapi(data, protect):
    buf = ctypes.create_string_buffer(data, len(data))
    a, b = _Blob(len(data), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char))), _Blob()
    f = ctypes.windll.crypt32.CryptProtectData if protect else ctypes.windll.crypt32.CryptUnprotectData
    if not f(ctypes.byref(a), None, None, None, None, 0, ctypes.byref(b)):
        raise NavigraphError('Windows could not protect or read the saved Navigraph sign-in.')
    try:
        return ctypes.string_at(b.p, b.n)
    finally:
        ctypes.windll.kernel32.LocalFree(b.p)


def _keychain(data=None):
    """Read the saved sign-in from the macOS login keychain, or replace it when data is given."""
    import Security as K
    item = {K.kSecClass: K.kSecClassGenericPassword, K.kSecAttrService: 'G1000 NXi Trainer', K.kSecAttrAccount: 'navigraph'}
    if data is None:
        err, found = K.SecItemCopyMatching({**item, K.kSecReturnData: True, K.kSecMatchLimit: K.kSecMatchLimitOne}, None)
        if err == K.errSecItemNotFound:
            return b'{}'
        if err:
            raise NavigraphError(f'The Mac keychain could not be read (error {err}).')
        return bytes(found)
    if not json.loads(data).get('id'):  # signed out completely: leave nothing behind
        K.SecItemDelete(item)
        return
    err = K.SecItemUpdate(item, {K.kSecValueData: data})
    if err == K.errSecItemNotFound:
        err = K.SecItemAdd({**item, K.kSecValueData: data}, None)
        err = err[0] if isinstance(err, tuple) else err
    if err:
        raise NavigraphError(f'The Mac keychain could not save the sign-in (error {err}).')


class Navigraph:
    def __init__(self, path):
        self.path, self.data, self.flow = path, {}, None
        try:
            if MAC:
                self.data = json.loads(_keychain())
            elif os.path.exists(path):
                with open(path, 'rb') as f:
                    self.data = json.loads(_dpapi(f.read(), False))
        except (NavigraphError, ValueError):
            self.data = {}

    def _save(self):
        if MAC:
            return _keychain(json.dumps(self.data).encode())
        with open(self.path, 'wb') as f:
            f.write(_dpapi(json.dumps(self.data).encode(), True))

    def status(self):
        return dict(configured=bool(self.data.get('id') and self.data.get('secret')), signedIn=bool(self.data.get('refresh')), waiting=bool(self.flow))

    def configure(self, cid, secret):
        self.data = dict(id=cid.strip(), secret=secret.strip())
        self.flow = None
        self._save()

    def sign_out(self):
        self.data.pop('refresh', None)
        self.data.pop('access', None)
        self.flow = None
        self._save()

    def _post(self, ep, **form):
        form.update(client_id=self.data.get('id', ''), client_secret=self.data.get('secret', ''))
        req = urllib.request.Request(IDENTITY + ep, urllib.parse.urlencode(form).encode(), {'Content-Type': 'application/x-www-form-urlencoded'})
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                return json.load(r)
        except urllib.error.HTTPError as e:
            try:
                return dict(error=json.load(e).get('error', f'HTTP {e.code}'))
            except ValueError:
                return dict(error=f'HTTP {e.code}')
        except OSError as e:
            raise NavigraphError(f'Navigraph could not be reached: {e}')

    def start(self):
        if not self.status()['configured']:
            raise NavigraphError('Enter your Navigraph client ID and secret first.')
        verifier = secrets.token_urlsafe(32)
        challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b'=').decode()
        r = self._post('deviceauthorization', code_challenge=challenge, code_challenge_method='S256', scope='openid fmsdata offline_access')
        if 'device_code' not in r:
            raise NavigraphError('Navigraph refused the sign-in request (' + r.get('error', 'unknown error') + '). Check the client ID and secret.')
        self.flow = dict(code=r['device_code'], verifier=verifier, interval=r.get('interval', 5), until=time.time() + r.get('expires_in', 1800), next=0)
        return dict(user_code=r.get('user_code'), url=r.get('verification_uri'))

    def poll(self):
        f = self.flow
        if not f:
            return dict(done=bool(self.data.get('refresh')))
        if time.time() > f['until']:
            self.flow = None
            raise NavigraphError('The sign-in code expired. Start again.')
        if time.time() < f['next']:
            return dict(done=False)
        f['next'] = time.time() + f['interval']
        r = self._post('token', grant_type='urn:ietf:params:oauth:grant-type:device_code', device_code=f['code'], code_verifier=f['verifier'], scope='openid fmsdata offline_access')
        if 'access_token' in r:
            self._tokens(r)
            self.flow = None
            return dict(done=True)
        if r.get('error') == 'slow_down':
            f['interval'] += 5
        elif r.get('error') != 'authorization_pending':
            self.flow = None
            raise NavigraphError('Navigraph sign-in was not completed (' + r.get('error', 'unknown') + ').')
        return dict(done=False)

    def _tokens(self, r):
        self.data.update(access=r['access_token'], refresh=r.get('refresh_token', ''), exp=time.time() + r.get('expires_in', 3600) - 60)
        self._save()

    def download(self, dest, progress):
        if self.data.get('exp', 0) < time.time():
            r = self._post('token', grant_type='refresh_token', refresh_token=self.data.get('refresh', ''))
            if 'access_token' not in r:
                self.sign_out()
                raise NavigraphError('The Navigraph sign-in has expired. Sign in again.')
            self._tokens(r)
        progress(2, 'Checking your Navigraph package')
        pk = self._packages(PACKAGES) or self._packages(FALLBACK)
        pk = [p for p in pk if 'dfd' in p.get('format', '').lower()] or pk
        files = [f for p in pk for f in p.get('files', [])]
        if not files:
            raise NavigraphError('Your Navigraph client has no navdata package assigned. Ask Navigraph for the DFD v1 format.')
        f = files[0]
        u = urllib.parse.urlparse(f['signed_url'])
        if u.scheme != 'https' or not (u.hostname or '').endswith('.navigraph.com'):
            raise NavigraphError('Navigraph returned an unexpected download address.')
        progress(5, 'Downloading navdata')
        h = hashlib.sha256()
        with urllib.request.urlopen(f['signed_url'], timeout=60) as r, open(dest, 'wb') as o:
            while chunk := r.read(1 << 18):
                h.update(chunk)
                o.write(chunk)
        if h.hexdigest() != f.get('hash', '').lower():
            raise NavigraphError('The download did not match its checksum and was discarded.')

    def _packages(self, url):
        req = urllib.request.Request(url, headers={'Authorization': 'Bearer ' + self.data['access']})
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                return json.load(r) or []
        except urllib.error.HTTPError as e:
            raise NavigraphError(f'Navigraph refused the package request (HTTP {e.code}).')
        except OSError as e:
            raise NavigraphError(f'Navigraph could not be reached: {e}')
