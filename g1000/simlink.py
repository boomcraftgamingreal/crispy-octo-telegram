"""Two-way MSFS 2020 link through SimConnect.dll. One background thread owns the connection."""
import ctypes
import os
import queue
import struct
import sys
import threading
import time
from ctypes import byref, c_char_p, c_double, c_float, c_ulong, c_void_p, wintypes

# (key, simulation variable, unit)
VARS = [
    ('lat', 'PLANE LATITUDE', 'degrees'), ('lon', 'PLANE LONGITUDE', 'degrees'), ('alt', 'PLANE ALTITUDE', 'feet'),
    ('indAlt', 'INDICATED ALTITUDE', 'feet'), ('agl', 'PLANE ALT ABOVE GROUND', 'feet'), ('gnd', 'GROUND ALTITUDE', 'feet'),
    ('hdg', 'PLANE HEADING DEGREES TRUE', 'degrees'), ('pitch', 'PLANE PITCH DEGREES', 'degrees'), ('bank', 'PLANE BANK DEGREES', 'degrees'),
    ('ias', 'AIRSPEED INDICATED', 'knots'), ('tas', 'AIRSPEED TRUE', 'knots'), ('gs', 'GROUND VELOCITY', 'knots'),
    ('trk', 'GPS GROUND TRUE TRACK', 'degrees'), ('vs', 'VERTICAL SPEED', 'feet per minute'), ('slip', 'TURN COORDINATOR BALL', 'number'),
    ('windDir', 'AMBIENT WIND DIRECTION', 'degrees'), ('windSpd', 'AMBIENT WIND VELOCITY', 'knots'), ('oat', 'AMBIENT TEMPERATURE', 'celsius'),
    ('qnh', 'SEA LEVEL PRESSURE', 'inHg'), ('onGround', 'SIM ON GROUND', 'bool'),
    ('rpm', 'GENERAL ENG RPM:1', 'rpm'), ('throttle', 'GENERAL ENG THROTTLE LEVER POSITION:1', 'percent'), ('ff', 'ENG FUEL FLOW GPH:1', 'gallons per hour'),
    ('oilP', 'ENG OIL PRESSURE:1', 'psi'), ('oilT', 'ENG OIL TEMPERATURE:1', 'fahrenheit'), ('egt', 'ENG EXHAUST GAS TEMPERATURE:1', 'fahrenheit'),
    ('fuelL', 'FUEL LEFT QUANTITY', 'gallons'), ('fuelR', 'FUEL RIGHT QUANTITY', 'gallons'),
    ('volts', 'ELECTRICAL MAIN BUS VOLTAGE', 'volts'), ('amps', 'ELECTRICAL BATTERY LOAD', 'amperes'), ('vac', 'SUCTION PRESSURE', 'inHg'),
    ('flaps', 'TRAILING EDGE FLAPS LEFT ANGLE', 'degrees'), ('com1', 'COM ACTIVE FREQUENCY:1', 'MHz'), ('com2', 'COM ACTIVE FREQUENCY:2', 'MHz'),
    ('nav1', 'NAV ACTIVE FREQUENCY:1', 'MHz'), ('nav2', 'NAV ACTIVE FREQUENCY:2', 'MHz'), ('apOn', 'AUTOPILOT MASTER', 'bool'),
]

# Events the display may send. Anything else is refused.
EVENTS = ['COM_RADIO_SET_HZ', 'COM_STBY_RADIO_SET_HZ', 'COM2_RADIO_SET_HZ', 'COM2_STBY_RADIO_SET_HZ', 'NAV1_RADIO_SET_HZ', 'NAV1_STBY_SET_HZ',
          'NAV2_RADIO_SET_HZ', 'NAV2_STBY_SET_HZ', 'XPNDR_SET', 'XPNDR_IDENT_ON', 'KOHLSMAN_SET', 'HEADING_BUG_SET', 'AP_ALT_VAR_SET_ENGLISH',
          'AP_VS_VAR_SET_ENGLISH', 'AUTOPILOT_ON', 'AUTOPILOT_OFF', 'AP_HDG_HOLD_ON', 'AP_VS_HOLD', 'AP_PANEL_VS_ON', 'VOR1_SET', 'VOR2_SET']

UNUSED = 0xFFFFFFFF
RECV_EXCEPTION, RECV_OPEN, RECV_QUIT, RECV_DATA = 1, 2, 3, 8


def dll_path():
    base = getattr(sys, '_MEIPASS', None)
    if base:
        return os.path.join(base, 'SimConnect.dll')
    import importlib.util
    spec = importlib.util.find_spec('SimConnect')
    return os.path.join(os.path.dirname(spec.origin), 'SimConnect.dll') if spec else 'SimConnect.dll'


class SimLink:
    def __init__(self):
        self.lock = threading.Lock()
        self.status, self.message, self.state, self.stamp = 'off', '', {}, 0
        self.out = queue.Queue(maxsize=200)
        self.stop, self.thread = threading.Event(), None

    def connect(self):
        if sys.platform != 'win32':
            self.status, self.message = 'error', 'MSFS 2020 and its data link run only on Windows.'
            return
        if self.thread and self.thread.is_alive():
            return
        self.stop = threading.Event()
        self.status, self.message = 'connecting', 'Looking for MSFS 2020'
        self.thread = threading.Thread(target=self._run, args=(self.stop,), daemon=True)
        self.thread.start()

    def disconnect(self):
        self.stop.set()
        self.status, self.message, self.state = 'off', '', {}

    def send(self, name, value):
        if name not in EVENTS or self.status != 'connected':
            return False
        try:
            self.out.put_nowait((name, int(value) & 0xFFFFFFFF))
            return True
        except queue.Full:
            return False

    def snapshot(self):
        with self.lock:
            return dict(status=self.status, message=self.message, age=round(time.time() - self.stamp, 2) if self.stamp else None, state=dict(self.state))

    def _run(self, stop):
        try:
            sc = ctypes.WinDLL(dll_path())
        except OSError as e:
            self.status, self.message = 'error', f'SimConnect.dll could not be loaded: {e}'
            return
        sc.SimConnect_Open.argtypes = [ctypes.POINTER(c_void_p), c_char_p, wintypes.HWND, c_ulong, c_void_p, c_ulong]
        sc.SimConnect_AddToDataDefinition.argtypes = [c_void_p, c_ulong, c_char_p, c_char_p, c_ulong, c_float, c_ulong]
        sc.SimConnect_RequestDataOnSimObject.argtypes = [c_void_p] + [c_ulong] * 8
        sc.SimConnect_GetNextDispatch.argtypes = [c_void_p, ctypes.POINTER(c_void_p), ctypes.POINTER(c_ulong)]
        sc.SimConnect_MapClientEventToSimEvent.argtypes = [c_void_p, c_ulong, c_char_p]
        sc.SimConnect_TransmitClientEvent.argtypes = [c_void_p] + [c_ulong] * 5
        sc.SimConnect_Close.argtypes = [c_void_p]
        for f in ('Open', 'AddToDataDefinition', 'RequestDataOnSimObject', 'GetNextDispatch', 'MapClientEventToSimEvent', 'TransmitClientEvent', 'Close'):
            getattr(sc, 'SimConnect_' + f).restype = ctypes.c_long
        while not stop.is_set():
            h = c_void_p()
            if sc.SimConnect_Open(byref(h), b'G1000 NXi Trainer', None, 0, None, 0) != 0:
                self.status, self.message = 'connecting', 'MSFS 2020 is not running yet. Still trying.'
                stop.wait(3)
                continue
            try:
                self._session(sc, h, stop)
            finally:
                sc.SimConnect_Close(h)
                with self.lock:
                    self.state, self.stamp = {}, 0
            if not stop.is_set():
                self.status, self.message = 'connecting', 'MSFS 2020 closed. Waiting for it to return.'
                stop.wait(3)

    def _session(self, sc, h, stop):
        for _, var, unit in VARS:
            sc.SimConnect_AddToDataDefinition(h, 1, var.encode(), unit.encode(), 4, 0.0, UNUSED)
        for i, e in enumerate(EVENTS):
            sc.SimConnect_MapClientEventToSimEvent(h, 100 + i, e.encode())
        sc.SimConnect_RequestDataOnSimObject(h, 1, 1, 0, 3, 0, 0, 0, 0)  # every sim frame
        while not self.out.empty():
            self.out.get_nowait()
        size, fmt = 8 * len(VARS), f'<{len(VARS)}d'
        while not stop.is_set():
            while not self.out.empty():
                name, val = self.out.get_nowait()
                sc.SimConnect_TransmitClientEvent(h, 0, 100 + EVENTS.index(name), val, 1, 0x10)
            p, n, got = c_void_p(), c_ulong(), False
            while sc.SimConnect_GetNextDispatch(h, byref(p), byref(n)) == 0 and p.value:
                got = True
                kind = struct.unpack('<3I', ctypes.string_at(p, 12))[2]
                if kind == RECV_QUIT:
                    return
                if kind == RECV_OPEN:
                    self.status, self.message = 'connected', 'Connected to MSFS 2020'
                elif kind == RECV_DATA and n.value >= 40 + size:
                    vals = struct.unpack(fmt, ctypes.string_at(p.value + 40, size))
                    s = dict(zip((v[0] for v in VARS), vals))
                    s['pitch'], s['bank'] = -s['pitch'], -s['bank']  # SimConnect is positive nose down / left
                    with self.lock:
                        self.state, self.stamp = s, time.time()
                        self.status, self.message = 'connected', 'Connected to MSFS 2020'
            if not got:
                time.sleep(0.008)
