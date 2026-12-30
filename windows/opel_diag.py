#!/usr/bin/env python3
"""
Opel Diag — a diagnostic app for Opel Astra J 1.7 CDTI (A17DTF) through an OP-COM interface.

Read-only by default. The only thing it can write to the car is "clear fault codes",
and that is behind a confirm in the UI and the ALLOW_CLEAR setting below. It never writes
interface firmware, never codes modules and never runs actuator tests, so it cannot brick
the interface.

Runs a tiny local web server and opens the UI in an app window. No internet needed.
Use --sim to run without any hardware (fake interface + fake car), for trying the UI.

Backend only; the UI lives in the web/ folder.
"""
import argparse
import csv
import ctypes
import json
import os
import struct
import sys
import threading
import time
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

APP_NAME = "Opel Diag"
# When packaged by PyInstaller, bundled files live under sys._MEIPASS.
if getattr(sys, "frozen", False):
    BASE = getattr(sys, "_MEIPASS", os.path.dirname(sys.executable))
else:
    BASE = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.join(BASE, "web")
# where recordings and reports are written (next to the exe / script)
DATA_DIR = os.path.join(os.path.expanduser("~"), "OpelDiag")

REQ_ID, REP_ID = 0x7E0, 0x7E8          # engine computer (HS-CAN)
BYTE_GAP = 0.002

# ----------------------------------------------------------------------------
# Parameter table. Data-driven so codes are easy to fix once we see the real car.
# kind: "01" = standard OBD mode 01 ; "22" = GM mode 22 (read data by identifier)
# fn(data_bytes) -> value.  group: how often to poll ("fast" live / "dpf" slow).
# "confirmed" marks what the A17DTF is known to answer; the rest we verify on the car.
# ----------------------------------------------------------------------------
def _u(b, i=0, n=None):
    n = len(b) - i if n is None else n
    v = 0
    for k in range(n):
        v = v * 256 + b[i + k]
    return v

PARAMS = [
    # key,     label,                      req,       fn,                         unit,  group,  confirmed
    ("rpm",    "Engine speed",             "010C",    lambda d: _u(d,0,2)/4,      "rpm", "fast", True),
    ("speed",  "Vehicle speed",            "010D",    lambda d: d[0],             "km/h","fast", True),
    ("load",   "Engine load",              "0104",    lambda d: d[0]*100/255,     "%",   "fast", True),
    ("coolant","Coolant temp",             "0105",    lambda d: d[0]-40,          "C",   "fast", True),
    ("intake", "Intake air temp",          "010F",    lambda d: d[0]-40,          "C",   "fast", True),
    ("map",    "Intake manifold pressure", "010B",    lambda d: d[0],             "kPa", "fast", True),
    ("maf",    "Air flow (MAF)",           "0110",    lambda d: _u(d,0,2)/100,    "g/s", "fast", False),
    ("throttle","Throttle position",       "0111",    lambda d: d[0]*100/255,     "%",   "fast", True),
    ("baro",   "Barometric pressure",      "0133",    lambda d: d[0],             "kPa", "fast", False),
    ("volt",   "Module voltage",           "0142",    lambda d: _u(d,0,2)/1000,   "V",   "fast", True),
    ("fuelrate","Fuel rate",               "015E",    lambda d: _u(d,0,2)/20,     "L/h", "fast", False),
    ("railp",  "Fuel rail pressure",       "0123",    lambda d: _u(d,0,2)*10,     "kPa", "fast", False),
    # DPF / diesel-specific (GM mode 22) — Astra J community codes, to confirm on A17DTF
    ("dpf",    "DPF soot load",            "223275",  lambda d: d[0],             "%",   "dpf",  False),
    ("dpf_alt","DPF soot (alt code)",      "22336A",  lambda d: d[0]*100/255,     "%",   "dpf",  False),
    ("regen",  "Regeneration state",       "223274",  lambda d: d[0],             "",    "dpf",  False),
    ("regenkm","Distance since regen",     "223277",  lambda d: _u(d),            "km",  "dpf",  False),
    ("dpfkm",  "Distance since DPF change", "223276", lambda d: _u(d),            "km",  "dpf",  False),
    ("dpfp",   "DPF differential pressure","223273",  lambda d: d[0],             "kPa", "dpf",  False),
    ("egt1",   "Exhaust temp (pre-DPF)",   "223425",  lambda d: _u(d,0,2)/10-40,  "C",   "dpf",  False),
]
PARAM_BY_KEY = {p[0]: p for p in PARAMS}

# Healthy-range rules for the analyzer. (min_ok, max_ok, note_if_out)
RANGES = {
    "coolant": (70, 105, "Coolant outside the normal 70-105 C band"),
    "volt":    (12.2, 15.0, "Charging voltage looks off (expect ~12.4 V off, ~14 V running)"),
    "intake":  (-20, 70, "Intake air temperature unusually high/low"),
    "dpf":     (0, 95, "DPF soot load very high — a regeneration is due or not completing"),
    "dpfp":    (0, 30, "High DPF back-pressure — filter may be clogging"),
    "egt1":    (0, 750, "Exhaust gas temperature high"),
    "railp":   (0, 2000000, ""),
}

# ============================================================================
# USB link layers
# ============================================================================
class Problem(Exception):
    pass


class D2xx:
    """Real OP-COM interface on Windows, via the FTDI driver (ftd2xx.dll)."""
    def __init__(self, index, baud):
        self.dll = self._load()
        self.h = ctypes.c_void_p()
        self._call("FT_Open", ctypes.c_int(index), ctypes.byref(self.h))
        try:
            self._call("FT_SetBaudRate", self.h, ctypes.c_ulong(baud))
            self._call("FT_SetDataCharacteristics", self.h, ctypes.c_ubyte(8), ctypes.c_ubyte(0), ctypes.c_ubyte(0))
            self._call("FT_SetFlowControl", self.h, ctypes.c_ushort(0), ctypes.c_ubyte(0), ctypes.c_ubyte(0))
            self._call("FT_SetLatencyTimer", self.h, ctypes.c_ubyte(2))
            self._call("FT_SetTimeouts", self.h, ctypes.c_ulong(200), ctypes.c_ulong(200))
            self._call("FT_ClrDtr", self.h); self._call("FT_ClrRts", self.h)
            time.sleep(0.15)
            self._call("FT_SetDtr", self.h); self._call("FT_SetRts", self.h)
            time.sleep(1.0)
            self._call("FT_Purge", self.h, ctypes.c_ulong(3))
        except Exception:
            self.close(); raise

    @staticmethod
    def _load():
        if os.name != "nt":
            raise Problem("The real interface only works on Windows.")
        try:
            return ctypes.WinDLL("ftd2xx.dll")
        except OSError:
            raise Problem("FTDI driver (ftd2xx.dll) not found. Install the USB driver that came with OP-COM.")

    @classmethod
    def count(cls):
        n = ctypes.c_ulong()
        if cls._load().FT_CreateDeviceInfoList(ctypes.byref(n)) != 0:
            raise Problem("Could not list USB interfaces.")
        return n.value

    def _call(self, name, *args):
        status = getattr(self.dll, name)(*args)
        if status != 0:
            hint = " Is the OP-COM program still open?" if name == "FT_Open" else ""
            raise Problem(f"USB error {status} in {name}.{hint}")

    def write(self, data):
        done = ctypes.c_ulong()
        self._call("FT_Write", self.h, bytes(data), ctypes.c_ulong(len(data)), ctypes.byref(done))

    def read(self):
        n = ctypes.c_ulong()
        self._call("FT_GetQueueStatus", self.h, ctypes.byref(n))
        if not n.value:
            return b""
        buf, got = ctypes.create_string_buffer(n.value), ctypes.c_ulong()
        self._call("FT_Read", self.h, buf, n, ctypes.byref(got))
        return buf.raw[:got.value]

    def close(self):
        for name in ("FT_ClrDtr", "FT_ClrRts", "FT_Close"):
            try: getattr(self.dll, name)(self.h)
            except Exception: pass


# ============================================================================
# OP-COM protocol
# ============================================================================
ADAPTER_CMDS = {0xAB, 0xAA, 0xAC, 0x74, 0x73, 0x8E, 0x84, 0x20, 0x81, 0x82, 0x83, 0x90}
# services this app is allowed to send to the car. 0x04/0x14 = clear DTCs (gated).
READ_SERVICES = {0x01, 0x03, 0x09, 0x22}
WRITE_SERVICES = {0x04, 0x14}


class OpCom:
    def __init__(self, link):
        self.link = link
        self.buf = bytearray()
        self.can = []
        self.lock = threading.Lock()

    # --- framing ---
    def _send(self, payload):
        if payload[0] not in ADAPTER_CMDS:
            raise Problem(f"blocked interface command {payload[0]:02x}")
        body = struct.pack("<H", len(payload)) + bytes(payload)
        raw = body + bytes([sum(body) & 0xFF])
        for b in raw:
            self.link.write(bytes([b]))
            if BYTE_GAP:
                time.sleep(BYTE_GAP)

    def _packet(self, deadline):
        while True:
            while len(self.buf) >= 3:
                n = self.buf[0] | (self.buf[1] << 8)
                if n < 1 or n > 64:
                    del self.buf[0]; continue
                if len(self.buf) < n + 3:
                    break
                pkt = bytes(self.buf[:n + 3]); del self.buf[:n + 3]
                if (sum(pkt[:-1]) & 0xFF) == pkt[-1]:
                    return pkt[2:-1]
            if time.monotonic() >= deadline:
                return None
            chunk = self.link.read()
            if chunk:
                self.buf += chunk
            else:
                time.sleep(0.001)

    def _keep_can(self, p):
        if p[0] == 0x91 and len(p) >= 6 and _u(p, 1, 4) == REP_ID:
            self.can.append(p[6:6 + min(p[5], 8)])

    def _cmd(self, payload, timeout=0.7):
        self._send(payload)
        want = (payload[0] + 0x40) & 0xFF
        deadline = time.monotonic() + timeout
        while True:
            p = self._packet(deadline)
            if p is None:
                return None
            if p[0] == want:
                return p
            if p[0] == 0x7F:
                raise Problem(f"interface rejected {bytes(payload).hex()}")
            self._keep_can(p)

    def _must(self, hexcmd):
        if self._cmd(bytes.fromhex(hexcmd)) is None:
            raise Problem(f"no answer to setup {hexcmd}")

    # --- identify / bus ---
    def identify(self):
        for _ in range(3):
            try:
                name = self._cmd(b"\xab", 1.0)
                fw = self._cmd(b"\xaa", 1.0)
            except Problem:
                continue
            if name and fw and len(fw) >= 3:
                return (name[1:].decode("ascii", "replace").strip("\0 "),
                        f"{fw[1]:x}.{fw[2]:02x}")
        return None

    def open_engine_bus(self):
        self.can = []
        for c in ("ac01", "74", "730100fb", "730230ec", "7303", "8e02", "8402",
                  "2022", "2023", "8e01", "8102", "8202"):
            self._must(c)
        for slot in range(1, 9):
            cid = 0x7FF if slot <= 2 else REP_ID
            self._must((bytes([0x83, slot]) + struct.pack("<I", cid)).hex())
        self._must("8201")

    # --- CAN / ISO-TP ---
    def _frame(self, data):
        self._cmd(b"\x90" + struct.pack("<I", REQ_ID) + b"\x08" + bytes(data).ljust(8, b"\0"))

    def _next_can(self, deadline):
        while not self.can:
            p = self._packet(deadline)
            if p is None:
                return None
            self._keep_can(p)
        return self.can.pop(0)

    def request(self, req, allow_write=False):
        """Send one UDS/OBD request, return (data_after_echo | None, note)."""
        req = bytes(req)
        svc = req[0]
        if svc in WRITE_SERVICES:
            if not allow_write:
                raise Problem("write service blocked")
        elif svc not in READ_SERVICES:
            raise Problem(f"service {svc:02x} not allowed")
        with self.lock:
            self.can = []
            self._frame(bytes([len(req)]) + req)
            deadline = time.monotonic() + 1.2
            while True:
                f = self._next_can(deadline)
                if f is None:
                    return None, "no answer"
                if not f:
                    continue
                kind = f[0] >> 4
                if kind == 0:
                    msg = f[1:1 + (f[0] & 0x0F)]
                elif kind == 1:
                    total = ((f[0] & 0x0F) << 8) | f[1]
                    msg = bytearray(f[2:]); seq = 1
                    self._frame(b"\x30\x00\x0a")
                    while len(msg) < total:
                        c = self._next_can(time.monotonic() + 1.2)
                        if c is None or c[0] != (0x20 | seq):
                            return None, "incomplete"
                        msg += c[1:]; seq = (seq + 1) & 0x0F
                    msg = bytes(msg[:total])
                else:
                    continue
                if len(msg) >= 3 and msg[0] == 0x7F and msg[1] == svc:
                    if msg[2] == 0x78:
                        deadline = time.monotonic() + 5.0; continue
                    return None, f"rejected ({msg[2]:02X})"
                if msg[0] == ((svc + 0x40) & 0xFF) and msg[1:len(req)] == req[1:]:
                    return msg[len(req):], ""
                if msg[0] == ((svc + 0x40) & 0xFF):   # DTC replies don't echo args
                    return msg[1:], ""

    def read_param(self, key):
        p = PARAM_BY_KEY[key]
        data, note = self.request(bytes.fromhex(p[2]))
        if not data:
            return None, note
        try:
            return p[3](data), ""
        except Exception:
            return None, "bad data"

    def read_dtcs(self):
        """Mode 03: stored diagnostic trouble codes."""
        data, note = self.request(b"\x03")
        if data is None:
            return [], note
        # data = [count?, then pairs]; be lenient: decode 2-byte groups
        body = data[1:] if len(data) % 2 == 1 else data
        codes = []
        for i in range(0, len(body) - 1, 2):
            raw = (body[i] << 8) | body[i + 1]
            if raw == 0:
                continue
            codes.append(decode_dtc(raw))
        return codes, ""

    def clear_dtcs(self):
        data, note = self.request(b"\x04", allow_write=True)
        return (data is not None), note

    def shutdown(self):
        for c in (b"\x82\x02", b"\x8e\x02"):
            try: self._cmd(c, 0.3)
            except Exception: pass


def decode_dtc(raw):
    letter = "PCBU"[(raw >> 14) & 0x3]
    return f"{letter}{(raw >> 12) & 0x3}{(raw >> 8) & 0xF:X}{(raw >> 4) & 0xF:X}{raw & 0xF:X}"


# ============================================================================
# Simulator (so the whole app runs with no hardware)
# ============================================================================
class SimLink:
    """Pretends to be the FTDI interface + an Astra J engine computer."""
    ECU = {
        "010C": "410c1a00", "010D": "410d00", "0104": "410440", "0105": "41055f",
        "010F": "410f46", "010B": "410b65", "0111": "41113a", "0142": "414238b0",
        "223275": "62327519", "223274": "62327400", "223277": "62327700017a",
        "223276": "623276000212", "223273": "62327306",
    }
    def __init__(self, *_):
        self.inbuf = bytearray(); self.out = bytearray(); self.first = True; self.t0 = time.time()
    def _rep(self, p):
        x = struct.pack("<H", len(p)) + bytes(p); self.out += x + bytes([sum(x) & 0xFF])
    def _can(self, data):
        self._rep(b"\x91" + struct.pack(">I", REP_ID) + b"\x08" + bytes(data).ljust(8, b"\xaa"))
    def read(self):
        r = bytes(self.out[:6]); del self.out[:6]; return r
    def close(self): pass
    def write(self, d):
        self.inbuf += d
        if len(self.inbuf) < 2: return
        n = self.inbuf[0] | (self.inbuf[1] << 8)
        if len(self.inbuf) < n + 3: return
        p = bytes(self.inbuf[2:n + 2]); self.inbuf.clear()
        if self.first: self.first = False; self.out += b"\x00"; return
        if p[0] == 0xAB: return self._rep(b"\xebOPSIM-1234")
        if p[0] == 0xAA: return self._rep(b"\xea\x01\x66")
        self._rep(bytes([p[0] + 0x40, p[1] if len(p) > 1 else 0, 0]))
        if p[0] != 0x90: return
        c = p[6:]
        if c[0] == 0x30: return
        req = c[1:1 + c[0]]
        svc = req[0]
        if svc == 0x03:            # DTCs: pretend one stored code (ISO-TP single frame)
            payload = bytes.fromhex("4302" + "0113" + "0000")
            self._can(bytes([len(payload)]) + payload); return
        if svc == 0x04:            # clear
            self._can(b"\x01\x44"); return
        key = req.hex().upper()
        live = self._live(key)
        if live:
            rb = bytes.fromhex(live)
            if len(rb) <= 7: self._can(bytes([len(rb)]) + rb)
            else:
                self._can(bytes([0x10, len(rb)]) + rb[:6])
        elif key in self.ECU:
            rb = bytes.fromhex(self.ECU[key]); self._can(bytes([len(rb)]) + rb)
        else:
            self._can(bytes([3, 0x7f, svc, 0x31]))
    def _live(self, key):
        # make a couple of values move so graphs look alive
        import math
        t = time.time() - self.t0
        if key == "010C":
            rpm = int(850 + 400 * (1 + math.sin(t / 3)))
            return "410c" + f"{(rpm*4)&0xffff:04x}"
        if key == "0105":
            return "4105" + f"{int(60 + 30*(1+math.sin(t/8))/2)+40:02x}"
        if key == "223275":
            return "623275" + f"{int(20 + 10*(1+math.sin(t/10))):02x}"
        return None


# ============================================================================
# Diagnostic session (connect, poll, record, analyze)
# ============================================================================
class Session:
    def __init__(self, sim=False, allow_clear=True):
        self.sim = sim
        self.allow_clear = allow_clear
        self.op = None
        self.info = None
        self.bus_open = False
        self.supported = {}         # key -> bool (does the car answer this param)
        self.latest = {}            # key -> {value, unit, label}
        self.poll_keys = []
        self.polling = False
        self._poll_thread = None
        self.recording = False
        self.rec_rows = []
        self.rec_path = None
        self.rec_start = None

    # ---- connection ----
    def connect(self):
        if self.sim:
            link = SimLink()
        else:
            n = D2xx.count()
            if not n:
                raise Problem("No OP-COM interface found on USB.")
            link = None
            for idx in range(n):
                for baud in (500000, 115200):
                    try:
                        cand = D2xx(idx, baud)
                        probe = OpCom(cand)
                        if probe.identify():
                            link = cand; break
                    except Problem:
                        pass
                if link: break
            if not link:
                raise Problem("Interface found but not answering. Unplug USB, wait 5s, replug.")
        self.op = OpCom(link)
        self.info = self.op.identify()
        if not self.info:
            raise Problem("No reply from the interface.")
        return self.info

    def open_bus(self):
        if not self.bus_open:
            self.op.open_engine_bus()
            self.bus_open = True

    def discover(self):
        """One pass over every parameter to see which the car actually answers."""
        self.open_bus()
        self.supported = {}
        for key, label, req, fn, unit, group, conf in PARAMS:
            val, note = self.op.read_param(key)
            ok = val is not None
            self.supported[key] = ok
            if ok:
                self.latest[key] = {"value": val, "unit": unit, "label": label}
        self.poll_keys = [p[0] for p in PARAMS if self.supported.get(p[0])]
        return self.supported

    # ---- live polling + recording ----
    def start_poll(self):
        if self.polling:
            return
        self.open_bus()
        if not self.poll_keys:
            self.poll_keys = [p[0] for p in PARAMS if p[6]]  # confirmed defaults
        self.polling = True
        self._poll_thread = threading.Thread(target=self._poll_loop, daemon=True)
        self._poll_thread.start()

    def stop_poll(self):
        self.polling = False

    def _poll_loop(self):
        while self.polling and self.op:
            row = {"t": round(time.time() - (self.rec_start or time.time()), 3)}
            for key in list(self.poll_keys):
                if not self.polling:
                    break
                val, note = self.op.read_param(key)
                if val is not None:
                    p = PARAM_BY_KEY[key]
                    self.latest[key] = {"value": round(val, 2), "unit": p[4], "label": p[1]}
                    row[key] = round(val, 3)
            if self.recording:
                self.rec_rows.append(row)
            time.sleep(0.05)

    def start_record(self, keys=None):
        os.makedirs(DATA_DIR, exist_ok=True)
        if keys:
            self.poll_keys = [k for k in keys if k in PARAM_BY_KEY]
        self.rec_rows = []
        self.rec_start = time.time()
        stamp = time.strftime("%Y%m%d_%H%M%S")
        self.rec_path = os.path.join(DATA_DIR, f"recording_{stamp}.csv")
        self.recording = True
        self.start_poll()
        return self.rec_path

    def stop_record(self):
        self.recording = False
        time.sleep(0.1)
        if not self.rec_rows:
            return None, []
        keys = [k for k in self.poll_keys]
        with open(self.rec_path, "w", newline="", encoding="utf-8") as f:
            w = csv.writer(f)
            w.writerow(["t_sec"] + [PARAM_BY_KEY[k][1] for k in keys])
            for r in self.rec_rows:
                w.writerow([r.get("t", "")] + [r.get(k, "") for k in keys])
        findings = analyze(self.rec_rows, keys)
        write_report(self.rec_path, self.info, findings, self.rec_rows, keys)
        return self.rec_path, findings

    def disconnect(self):
        self.stop_poll()
        if self.op:
            try: self.op.shutdown(); self.op.link.close()
            except Exception: pass
        self.op = None; self.bus_open = False


# ============================================================================
# Rule-based analyzer ("add you in")
# ============================================================================
def analyze(rows, keys):
    findings = []
    if not rows:
        return findings
    def series(k): return [r[k] for r in rows if k in r and isinstance(r[k], (int, float))]
    for k in keys:
        s = series(k)
        if not s:
            continue
        lo, hi, p = min(s), max(s), PARAM_BY_KEY[k]
        rng = RANGES.get(k)
        if rng and rng[2]:
            rlo, rhi, note = rng
            if hi > rhi or lo < rlo:
                sev = "problem" if (hi > rhi * 1.1 or lo < rlo * 0.9) else "warn"
                findings.append({"severity": sev, "param": p[1],
                                 "detail": f"{note} (seen {round(lo,1)}–{round(hi,1)} {p[4]})"})
    # DPF-specific logic
    dpf = series("dpf")
    if dpf:
        peak = max(dpf)
        if peak >= 90:
            findings.append({"severity": "warn", "param": "DPF",
                             "detail": f"Soot load reached {round(peak)}% — plan a good motorway run so it can regenerate."})
        elif peak < 80 and len(dpf) > 5 and dpf[-1] < dpf[0]:
            findings.append({"severity": "ok", "param": "DPF",
                             "detail": "Soot load fell during the recording — a regeneration looks to be working."})
    if not findings:
        findings.append({"severity": "ok", "param": "Overall",
                         "detail": "Nothing out of range in this recording."})
    return findings


def write_report(csv_path, info, findings, rows, keys):
    txt = os.path.splitext(csv_path)[0] + "_report.txt"
    lines = [f"{APP_NAME} recording report", "=" * 40,
             f"When: {time.strftime('%Y-%m-%d %H:%M')}",
             f"Interface: {info[0] if info else '?'}  firmware {info[1] if info else '?'}",
             f"Samples: {len(rows)}", ""]
    lines.append("Findings:")
    for f in findings:
        lines.append(f"  [{f['severity'].upper()}] {f['param']}: {f['detail']}")
    lines += ["", "Channel summary (min / avg / max):"]
    for k in keys:
        s = [r[k] for r in rows if k in r and isinstance(r[k], (int, float))]
        if s:
            p = PARAM_BY_KEY[k]
            lines.append(f"  {p[1]:28} {min(s):8.1f} {sum(s)/len(s):8.1f} {max(s):8.1f}  {p[4]}")
    lines += ["", "Paste this file into a chat with Claude for a deeper look."]
    with open(txt, "w", encoding="utf-8") as fh:
        fh.write("\n".join(lines) + "\n")
    return txt


# ============================================================================
# Web server
# ============================================================================
SESSION = None
SETTINGS = {"sim": False, "allow_clear": True}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):  # quiet
        pass

    def _send(self, code, body, ctype="application/json"):
        if isinstance(body, (dict, list)):
            body = json.dumps(body).encode()
        elif isinstance(body, str):
            body = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = self.path.split("?")[0]
        if path == "/":
            path = "/index.html"
        if path == "/api/stream":
            return self._stream()
        if path == "/api/status":
            return self._send(200, {"sim": SETTINGS["sim"], "connected": bool(SESSION and SESSION.op)})
        fp = os.path.normpath(os.path.join(WEB, path.lstrip("/")))
        if fp.startswith(WEB) and os.path.isfile(fp):
            ctype = {"html": "text/html", "js": "text/javascript", "css": "text/css"}.get(fp.rsplit(".",1)[-1], "text/plain")
            with open(fp, "rb") as f:
                return self._send(200, f.read(), ctype + "; charset=utf-8")
        self._send(404, {"error": "not found"})

    def _stream(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        try:
            while True:
                payload = {"connected": bool(SESSION and SESSION.op),
                           "recording": bool(SESSION and SESSION.recording),
                           "values": SESSION.latest if SESSION else {}}
                self.wfile.write(f"data: {json.dumps(payload)}\n\n".encode())
                self.wfile.flush()
                time.sleep(0.2)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_POST(self):
        global SESSION
        n = int(self.headers.get("Content-Length", 0))
        body = json.loads(self.rfile.read(n) or b"{}")
        p = self.path
        try:
            if p == "/api/connect":
                SETTINGS["sim"] = bool(body.get("sim", SETTINGS["sim"]))
                SETTINGS["allow_clear"] = bool(body.get("allow_clear", SETTINGS["allow_clear"]))
                SESSION = Session(sim=SETTINGS["sim"], allow_clear=SETTINGS["allow_clear"])
                info = SESSION.connect()
                SESSION.discover()
                return self._send(200, {"ok": True, "name": info[0], "fw": info[1],
                                        "sim": SETTINGS["sim"], "supported": SESSION.supported,
                                        "params": [{"key":k,"label":l,"unit":u,"group":g} for k,l,_,_,u,g,_ in PARAMS]})
            if not SESSION or not SESSION.op:
                return self._send(200, {"ok": False, "error": "not connected"})
            if p == "/api/discover":
                return self._send(200, {"ok": True, "supported": SESSION.discover(),
                                        "params": [{"key":k,"label":l,"unit":u,"group":g} for k,l,_,_,u,g,_ in PARAMS]})
            if p == "/api/testcar":
                SESSION.open_bus()
                val, note = SESSION.op.read_param("rpm")
                return self._send(200, {"ok": val is not None, "rpm": val, "note": note})
            if p == "/api/poll/start":
                SESSION.start_poll(); return self._send(200, {"ok": True})
            if p == "/api/poll/stop":
                SESSION.stop_poll(); return self._send(200, {"ok": True})
            if p == "/api/record/start":
                path = SESSION.start_record(body.get("keys"))
                return self._send(200, {"ok": True, "path": path})
            if p == "/api/record/stop":
                path, findings = SESSION.stop_record()
                report = ""
                if path:
                    try:
                        report = open(os.path.splitext(path)[0] + "_report.txt", encoding="utf-8").read()
                    except Exception:
                        pass
                return self._send(200, {"ok": True, "path": path, "findings": findings, "report": report})
            if p == "/api/dtc/scan":
                codes, note = SESSION.op.read_dtcs()
                return self._send(200, {"ok": True, "codes": [{"code": c, "desc": DTC_DESC.get(c, "")} for c in codes], "note": note})
            if p == "/api/dtc/clear":
                if not SETTINGS["allow_clear"]:
                    return self._send(200, {"ok": False, "error": "clearing is disabled in settings"})
                ok, note = SESSION.op.clear_dtcs()
                return self._send(200, {"ok": ok, "note": note})
            if p == "/api/disconnect":
                SESSION.disconnect(); return self._send(200, {"ok": True})
            self._send(404, {"error": "unknown endpoint"})
        except Problem as e:
            self._send(200, {"ok": False, "error": str(e)})
        except Exception as e:
            self._send(200, {"ok": False, "error": f"{type(e).__name__}: {e}"})


# a few common Opel/diesel codes so the UI shows meaning without internet
DTC_DESC = {
    "P2002": "DPF efficiency below threshold",
    "P2452": "DPF pressure sensor circuit",
    "P2453": "DPF pressure sensor range/performance",
    "P0401": "EGR flow insufficient",
    "P0402": "EGR flow excessive",
    "P0113": "Intake air temp sensor high",
    "P0088": "Fuel rail pressure too high",
    "P0299": "Turbo underboost",
    "P0234": "Turbo overboost",
    "P0670": "Glow plug module circuit",
}


def run_server(port, sim):
    SETTINGS["sim"] = sim
    httpd = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


def open_app_window(url):
    """Open as a chromeless app window if Chrome/Edge is around, else default browser."""
    if os.name == "nt":
        import shutil
        for exe in ("chrome", "msedge"):
            path = shutil.which(exe) or _find_browser(exe)
            if path:
                try:
                    os.spawnv(os.P_NOWAIT, path, [f'"{path}"', f"--app={url}", "--window-size=1100,780"])
                    return
                except Exception:
                    pass
    webbrowser.open(url)


def _find_browser(name):
    cands = {
        "chrome": [r"C:\Program Files\Google\Chrome\Application\chrome.exe",
                   r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"],
        "msedge": [r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                   r"C:\Program Files\Microsoft\Edge\Application\msedge.exe"],
    }
    for c in cands.get(name, []):
        if os.path.isfile(c):
            return c
    return None


def main():
    ap = argparse.ArgumentParser(description=APP_NAME)
    ap.add_argument("--sim", action="store_true", help="run with a fake interface + car")
    ap.add_argument("--port", type=int, default=0, help="server port (0 = auto)")
    ap.add_argument("--no-window", action="store_true", help="don't open a browser")
    args = ap.parse_args()

    import socket
    port = args.port
    if not port:
        s = socket.socket(); s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]; s.close()
    run_server(port, args.sim)
    url = f"http://127.0.0.1:{port}/"
    print(f"{APP_NAME} running at {url}" + ("   [SIMULATOR]" if args.sim else ""))
    if not args.no_window:
        time.sleep(0.4); open_app_window(url)
    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        print("bye")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        # In a windowed .exe there is no console; leave a crash log the user can send.
        try:
            os.makedirs(DATA_DIR, exist_ok=True)
            import traceback
            with open(os.path.join(DATA_DIR, "error.log"), "w", encoding="utf-8") as f:
                f.write(traceback.format_exc())
        except Exception:
            pass
        raise
