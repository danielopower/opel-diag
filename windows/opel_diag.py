#!/usr/bin/env python3
"""
Opel Diag (Windows) — thin bridge.

The user interface and the whole OP-COM protocol now live in the shared web app
(web/app.js), exactly like the Android version. This program only:
  - opens the OP-COM interface through the FTDI driver (ftd2xx.dll),
  - passes raw bytes to/from it over a tiny local web API,
  - serves the UI and opens it in an app window,
  - handles "download & install update".

Read-only transport; the only thing the UI ever writes to the car is "clear fault
codes", gated behind a confirm. It never writes interface firmware.
"""
import argparse
import ctypes
import json
import os
import socket
import struct
import sys
import threading
import time
import urllib.request
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

APP_NAME = "Opel Diag"
VERSION = "1.4"
if getattr(sys, "frozen", False):
    BASE = getattr(sys, "_MEIPASS", os.path.dirname(sys.executable))
else:
    BASE = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.join(BASE, "web")


# ----------------------------------------------------------------------------
# FTDI link (ctypes -> ftd2xx.dll). Byte-level read/write only.
# ----------------------------------------------------------------------------
class Problem(Exception):
    pass


class D2xx:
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
            raise Problem("FTDI driver (ftd2xx.dll) not found. Install the OP-COM USB driver.")

    @classmethod
    def count(cls):
        n = ctypes.c_ulong()
        if cls._load().FT_CreateDeviceInfoList(ctypes.byref(n)) != 0:
            raise Problem("Could not list USB interfaces.")
        return n.value

    def _call(self, name, *args):
        if getattr(self.dll, name)(*args) != 0:
            hint = " Is the OP-COM program still open?" if name == "FT_Open" else ""
            raise Problem(f"USB error in {name}.{hint}")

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


# ----------------------------------------------------------------------------
# Global interface state + reader thread
# ----------------------------------------------------------------------------
class Bridge:
    def __init__(self):
        self.link = None
        self.rx = bytearray()
        self.lock = threading.Lock()
        self.reader = None
        self.running = False

    def open(self):
        self.close()
        if D2xx.count() == 0:
            raise Problem("No OP-COM interface found on USB.")
        link = None
        for baud in (500000, 115200):
            try:
                link = D2xx(0, baud); break
            except Problem:
                link = None
        if not link:
            raise Problem("Interface found but could not be opened. Unplug USB, wait 5s, replug.")
        self.link = link
        self.rx = bytearray()
        self.running = True
        self.reader = threading.Thread(target=self._read_loop, daemon=True)
        self.reader.start()
        return "OP-COM USB"

    def _read_loop(self):
        while self.running and self.link:
            try:
                chunk = self.link.read()
                if chunk:
                    with self.lock:
                        self.rx += chunk
                else:
                    time.sleep(0.002)
            except Exception:
                time.sleep(0.02)

    def write_frame(self, hexstr, gap_ms):
        if not self.link:
            return
        data = bytes.fromhex(hexstr)
        g = max(0, gap_ms) / 1000.0
        for b in data:
            self.link.write(bytes([b]))
            if g:
                time.sleep(g)

    def read_hex(self):
        with self.lock:
            if not self.rx:
                return ""
            h = self.rx.hex()
            self.rx = bytearray()
            return h

    def close(self):
        self.running = False
        if self.link:
            try: self.link.close()
            except Exception: pass
        self.link = None


BRIDGE = Bridge()


def install_update(url):
    """Download the new exe to the user's Downloads and launch it."""
    try:
        dest_dir = os.path.join(os.path.expanduser("~"), "Downloads")
        os.makedirs(dest_dir, exist_ok=True)
        dest = os.path.join(dest_dir, "OpelDiag-latest.exe")
        req = urllib.request.Request(url, headers={"User-Agent": "OpelDiag"})
        with urllib.request.urlopen(req, timeout=60) as r, open(dest, "wb") as f:
            f.write(r.read())
        if os.name == "nt":
            os.startfile(dest)  # noqa
        return {"status": "ok", "path": dest}
    except Exception as e:
        return {"status": "error", "error": str(e)}


# ----------------------------------------------------------------------------
# Web server
# ----------------------------------------------------------------------------
class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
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
        if path == "/version":
            return self._send(200, {"version": VERSION})
        if path == "/usb/read":
            return self._send(200, {"hex": BRIDGE.read_hex()})
        if path == "/":
            path = "/index.html"
        fp = os.path.normpath(os.path.join(WEB, path.lstrip("/")))
        if fp.startswith(WEB) and os.path.isfile(fp):
            ctype = {"html": "text/html", "js": "text/javascript", "css": "text/css"}.get(fp.rsplit(".", 1)[-1], "text/plain")
            with open(fp, "rb") as f:
                return self._send(200, f.read(), ctype + "; charset=utf-8")
        self._send(404, {"error": "not found"})

    def do_POST(self):
        n = int(self.headers.get("Content-Length", 0))
        body = json.loads(self.rfile.read(n) or b"{}")
        p = self.path
        try:
            if p == "/usb/open":
                name = BRIDGE.open()
                return self._send(200, {"ok": True, "name": name})
            if p == "/usb/writeframe":
                BRIDGE.write_frame(body.get("hex", ""), int(body.get("gap", 2)))
                return self._send(200, {"ok": True})
            if p == "/usb/close":
                BRIDGE.close()
                return self._send(200, {"ok": True})
            if p == "/update/install":
                return self._send(200, install_update(body.get("url", "")))
            self._send(404, {"error": "unknown"})
        except Problem as e:
            self._send(200, {"ok": False, "error": str(e)})
        except Exception as e:
            self._send(200, {"ok": False, "error": f"{type(e).__name__}: {e}"})


def open_app_window(url):
    if os.name == "nt":
        import shutil
        for exe in ("chrome", "msedge"):
            path = shutil.which(exe) or _find_browser(exe)
            if path:
                try:
                    os.spawnv(os.P_NOWAIT, path, [f'"{path}"', f"--app={url}", "--window-size=1100,820"])
                    return
                except Exception:
                    pass
    webbrowser.open(url)


def _find_browser(name):
    c = {"chrome": [r"C:\Program Files\Google\Chrome\Application\chrome.exe",
                    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"],
         "msedge": [r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe"]}
    for x in c.get(name, []):
        if os.path.isfile(x):
            return x
    return None


def main():
    ap = argparse.ArgumentParser(description=APP_NAME)
    ap.add_argument("--port", type=int, default=0)
    ap.add_argument("--no-window", action="store_true")
    args = ap.parse_args()
    port = args.port
    if not port:
        s = socket.socket(); s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]; s.close()
    httpd = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{port}/"
    print(f"{APP_NAME} v{VERSION} running at {url}")
    if not args.no_window:
        time.sleep(0.4); open_app_window(url)
    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        try:
            d = os.path.join(os.path.expanduser("~"), "OpelDiag"); os.makedirs(d, exist_ok=True)
            import traceback
            open(os.path.join(d, "error.log"), "w", encoding="utf-8").write(traceback.format_exc())
        except Exception:
            pass
        raise
