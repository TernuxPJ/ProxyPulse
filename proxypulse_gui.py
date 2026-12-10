#!/usr/bin/env python3
"""
ProxyPulse — Desktop GUI Client (OryvexVPN Ink Obsidian & Royal Blue Design)
Zero-dependency Python 3 tkinter app with local SOCKS5/HTTP proxy bridge,
concurrent latency racing, country/protocol filtering, and Windows System Proxy.
"""

from __future__ import annotations

import os
import random
import select
import socket
import struct
import sys
import threading
import time
import tkinter as tk
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from tkinter import ttk
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

APP_VERSION = "1.0.0"
DEFAULT_SOCKS_PORT = 10808
DEFAULT_HTTP_PORT = 10809
RAW_ALL_URLS = (
    "https://raw.githubusercontent.com/TernuxPJ/ProxyPulse/main/results/all.txt",
    "https://cdn.jsdelivr.net/gh/TernuxPJ/ProxyPulse@main/results/all.txt",
)
RAW_COUNTRIES_JSON = (
    "https://raw.githubusercontent.com/TernuxPJ/ProxyPulse/main/results/manifest.json",
    "https://cdn.jsdelivr.net/gh/TernuxPJ/ProxyPulse@main/results/manifest.json",
)

DARK_THEME = {
    "canvas": "#08080A",
    "nav": "#05080E",
    "card": "#0D0D10",
    "tile": "#141418",
    "field": "#0B0B0E",
    "console": "#060A13",
    "border": "#2A2A30",
    "text": "#F4F6FB",
    "muted": "#98A2B3",
    "primary": "#2563EB",
    "primary_hi": "#60A5FA",
    "success": "#10B981",
    "warning": "#F59E0B",
    "danger": "#EF4444",
    "orb_idle": "#0D1424",
    "orb_connected": "#0A1A16",
}

LIGHT_THEME = {
    "canvas": "#F6F8FC",
    "nav": "#FFFFFF",
    "card": "#FFFFFF",
    "tile": "#EFF4FA",
    "field": "#F8FAFC",
    "console": "#0F172A",
    "border": "#DBE2EC",
    "text": "#162136",
    "muted": "#586376",
    "primary": "#2563EB",
    "primary_hi": "#1D4ED8",
    "success": "#10B981",
    "warning": "#F59E0B",
    "danger": "#EF4444",
    "orb_idle": "#EEF4FF",
    "orb_connected": "#ECFDF5",
}


@dataclass(frozen=True)
class ProxyEntry:
    scheme: str
    host: str
    port: int
    country: str = "AUTO"

    @property
    def url(self) -> str:
        return f"{self.scheme}://{self.host}:{self.port}"


def parse_proxy_line(line: str, country: str = "AUTO") -> ProxyEntry | None:
    line = line.strip()
    if not line or line.startswith("#") or "://" not in line:
        return None
    try:
        u = urlsplit(line)
        scheme = u.scheme.lower()
        if scheme not in ("http", "https", "socks4", "socks4a", "socks5", "socks5h"):
            return None
        host = u.hostname or ""
        port = u.port or 0
        if not host or not (1 <= port <= 65535):
            return None
        return ProxyEntry(scheme=scheme, host=host, port=port, country=country)
    except Exception:
        return None


def probe_proxy_latency(entry: ProxyEntry, timeout: float = 2.0) -> tuple[ProxyEntry, int] | None:
    t0 = time.perf_counter()
    try:
        with socket.create_connection((entry.host, entry.port), timeout=timeout):
            ms = max(1, int((time.perf_counter() - t0) * 1000))
            return entry, ms
    except OSError:
        return None


def dial_upstream(entry: ProxyEntry, target_host: str, target_port: int, timeout: float = 10.0) -> socket.socket:
    sock = socket.create_connection((entry.host, entry.port), timeout=timeout)
    sock.settimeout(timeout)
    try:
        if entry.scheme.startswith("socks5"):
            sock.sendall(b"\x05\x01\x00")
            resp = sock.recv(2)
            if len(resp) < 2 or resp[0] != 5 or resp[1] != 0:
                raise OSError("SOCKS5 greeting rejected")
            host_bytes = target_host.encode("utf-8")
            req = b"\x05\x01\x00\x03" + bytes([len(host_bytes)]) + host_bytes + struct.pack("!H", target_port)
            sock.sendall(req)
            rep = sock.recv(4)
            if len(rep) < 4 or rep[1] != 0:
                raise OSError("SOCKS5 connect failed")
            atyp = rep[3]
            if atyp == 1:
                sock.recv(6)
            elif atyp == 3:
                dlen = sock.recv(1)[0]
                sock.recv(dlen + 2)
            elif atyp == 4:
                sock.recv(18)
            return sock

        if entry.scheme.startswith("socks4"):
            try:
                ip_bytes = socket.inet_aton(socket.gethostbyname(target_host))
            except OSError:
                ip_bytes = b"\x00\x00\x00\x01"
            req = b"\x04\x01" + struct.pack("!H", target_port) + ip_bytes + b"\x00"
            if ip_bytes == b"\x00\x00\x00\x01":
                req += target_host.encode("utf-8") + b"\x00"
            sock.sendall(req)
            rep = sock.recv(8)
            if len(rep) < 8 or rep[1] != 0x5A:
                raise OSError("SOCKS4 connect failed")
            return sock

        # HTTP / HTTPS upstream proxy via CONNECT
        connect_req = (
            f"CONNECT {target_host}:{target_port} HTTP/1.1\r\n"
            f"Host: {target_host}:{target_port}\r\n"
            f"Proxy-Connection: Keep-Alive\r\n\r\n"
        ).encode("utf-8")
        sock.sendall(connect_req)
        buf = b""
        while b"\r\n\r\n" not in buf:
            chunk = sock.recv(4096)
            if not chunk:
                raise OSError("Upstream HTTP proxy closed")
            buf += chunk
            if len(buf) > 16384:
                raise OSError("Upstream HTTP header too large")
        status_line = buf.split(b"\r\n", 1)[0].decode("latin1", errors="ignore")
        if " 200 " not in status_line:
            raise OSError(f"Upstream HTTP CONNECT error: {status_line}")
        return sock
    except Exception:
        sock.close()
        raise


def pipe_sockets(a: socket.socket, b: socket.socket, stop_ev: threading.Event) -> None:
    a.settimeout(None)
    b.settimeout(None)
    try:
        while not stop_ev.is_set():
            r, _, _ = select.select([a, b], [], [], 1.0)
            if not r:
                continue
            for s in r:
                data = s.recv(16384)
                if not data:
                    return
                dst = b if s is a else a
                dst.sendall(data)
    except OSError:
        pass
    finally:
        for s in (a, b):
            try:
                s.close()
            except OSError:
                pass


class WindowsSystemProxy:
    REG_PATH = r"Software\Microsoft\Windows\CurrentVersion\Internet Settings"

    def __init__(self) -> None:
        self._saved: tuple[int, str, str] | None = None

    def apply(self, host_port: str) -> None:
        if sys.platform != "win32":
            return
        import winreg
        import ctypes

        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, self.REG_PATH, 0, winreg.KEY_READ | winreg.KEY_WRITE) as key:
            if self._saved is None:
                try:
                    en, _ = winreg.QueryValueEx(key, "ProxyEnable")
                except OSError:
                    en = 0
                try:
                    srv, _ = winreg.QueryValueEx(key, "ProxyServer")
                except OSError:
                    srv = ""
                try:
                    ovr, _ = winreg.QueryValueEx(key, "ProxyOverride")
                except OSError:
                    ovr = "<local>"
                self._saved = (int(en), str(srv), str(ovr))
            winreg.SetValueEx(key, "ProxyEnable", 0, winreg.REG_DWORD, 1)
            winreg.SetValueEx(key, "ProxyServer", 0, winreg.REG_SZ, host_port)
            winreg.SetValueEx(key, "ProxyOverride", 0, winreg.REG_SZ, "localhost;127.*;10.*;192.168.*;<local>")
        ctypes.windll.wininet.InternetSetOptionW(0, 39, 0, 0)
        ctypes.windll.wininet.InternetSetOptionW(0, 37, 0, 0)

    def restore(self) -> None:
        if sys.platform != "win32" or self._saved is None:
            return
        import winreg
        import ctypes

        en, srv, ovr = self._saved
        self._saved = None
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, self.REG_PATH, 0, winreg.KEY_WRITE) as key:
                winreg.SetValueEx(key, "ProxyEnable", 0, winreg.REG_DWORD, en)
                winreg.SetValueEx(key, "ProxyServer", 0, winreg.REG_SZ, srv)
                winreg.SetValueEx(key, "ProxyOverride", 0, winreg.REG_SZ, ovr)
            ctypes.windll.wininet.InternetSetOptionW(0, 39, 0, 0)
            ctypes.windll.wininet.InternetSetOptionW(0, 37, 0, 0)
        except OSError:
            pass


class LocalProxyBridge:
    def __init__(self, socks_port: int, http_port: int, upstream: ProxyEntry, on_log) -> None:
        self.socks_port = socks_port
        self.http_port = http_port
        self.upstream = upstream
        self.on_log = on_log
        self.stop_ev = threading.Event()
        self._socks_srv: socket.socket | None = None
        self._http_srv: socket.socket | None = None

    def start(self) -> None:
        self._socks_srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._socks_srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._socks_srv.bind(("127.0.0.1", self.socks_port))
        self._socks_srv.listen(128)
        self._socks_srv.settimeout(0.8)

        self._http_srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self._http_srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self._http_srv.bind(("127.0.0.1", self.http_port))
        self._http_srv.listen(128)
        self._http_srv.settimeout(0.8)

        threading.Thread(target=self._accept_loop, args=(self._socks_srv, self._handle_socks), daemon=True).start()
        threading.Thread(target=self._accept_loop, args=(self._http_srv, self._handle_http), daemon=True).start()

    def stop(self) -> None:
        self.stop_ev.set()
        for srv in (self._socks_srv, self._http_srv):
            if srv is not None:
                try:
                    srv.close()
                except OSError:
                    pass

    def _accept_loop(self, srv: socket.socket, handler) -> None:
        while not self.stop_ev.is_set():
            try:
                client, _ = srv.accept()
                threading.Thread(target=handler, args=(client,), daemon=True).start()
            except TimeoutError:
                continue
            except OSError:
                break

    def _handle_socks(self, client: socket.socket) -> None:
        try:
            client.settimeout(10.0)
            hdr = client.recv(2)
            if len(hdr) < 2 or hdr[0] != 5:
                client.close()
                return
            client.recv(hdr[1])
            client.sendall(b"\x05\x00")
            req = client.recv(4)
            if len(req) < 4 or req[1] != 1:
                client.close()
                return
            atyp = req[3]
            if atyp == 1:
                host = socket.inet_ntoa(client.recv(4))
            elif atyp == 3:
                dlen = client.recv(1)[0]
                host = client.recv(dlen).decode("utf-8", errors="ignore")
            elif atyp == 4:
                host = socket.inet_ntop(socket.AF_INET6, client.recv(16))
            else:
                client.close()
                return
            port = struct.unpack("!H", client.recv(2))[0]
            remote = dial_upstream(self.upstream, host, port)
            client.sendall(b"\x05\x00\x00\x01\x00\x00\x00\x00\x00\x00")
            pipe_sockets(client, remote, self.stop_ev)
        except Exception:
            try:
                client.close()
            except OSError:
                pass

    def _handle_http(self, client: socket.socket) -> None:
        try:
            client.settimeout(10.0)
            buf = b""
            while b"\r\n\r\n" not in buf:
                chunk = client.recv(4096)
                if not chunk:
                    client.close()
                    return
                buf += chunk
                if len(buf) > 32768:
                    client.close()
                    return
            head, rest = buf.split(b"\r\n\r\n", 1)
            first_line = head.split(b"\r\n", 1)[0].decode("latin1", errors="ignore")
            parts = first_line.split()
            if len(parts) < 2:
                client.close()
                return
            method, target = parts[0].upper(), parts[1]
            if method == "CONNECT":
                host, _, p_str = target.partition(":")
                port = int(p_str or 443)
                remote = dial_upstream(self.upstream, host, port)
                client.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                if rest:
                    remote.sendall(rest)
                pipe_sockets(client, remote, self.stop_ev)
            else:
                u = urlsplit(target)
                host = u.hostname or ""
                port = u.port or (443 if u.scheme == "https" else 80)
                if not host:
                    client.close()
                    return
                remote = dial_upstream(self.upstream, host, port)
                remote.sendall(buf)
                pipe_sockets(client, remote, self.stop_ev)
        except Exception:
            try:
                client.close()
            except OSError:
                pass


class ProxyPulseApp(tk.Tk):
    def __init__(self) -> None:
        super().__init__()
        self.title(f"ProxyPulse {APP_VERSION}")
        self.geometry("540x780")
        self.minsize(480, 700)

        self.dark_mode = True
        self.state_mode = "disconnected"  # disconnected | connecting | connected
        self.entries: list[ProxyEntry] = []
        self.active_proxy: ProxyEntry | None = None
        self.active_ping_ms: int | None = None
        self.bridge: LocalProxyBridge | None = None
        self.sys_proxy = WindowsSystemProxy()

        self.protocol_var = tk.StringVar(value="Auto")
        self.country_var = tk.StringVar(value="Auto (Fastest)")
        self.sys_proxy_var = tk.BooleanVar(value=(sys.platform == "win32"))
        self.socks_port_var = tk.StringVar(value=str(DEFAULT_SOCKS_PORT))
        self.http_port_var = tk.StringVar(value=str(DEFAULT_HTTP_PORT))

        self._build_ui()
        self._apply_theme()
        self.protocol("WM_DELETE_WINDOW", self._on_close)
        threading.Thread(target=self._load_proxies_async, daemon=True).start()

    def _theme(self) -> dict[str, str]:
        return DARK_THEME if self.dark_mode else LIGHT_THEME

    def _build_ui(self) -> None:
        self.header_frame = tk.Frame(self, height=56, padx=18, pady=12)
        self.header_frame.pack(fill="x")

        left_hdr = tk.Frame(self.header_frame)
        left_hdr.pack(side="left")
        self.brand_lbl = tk.Label(left_hdr, text="ProxyPulse", font=("Segoe UI", 15, "bold"))
        self.brand_lbl.pack(side="left")
        self.ver_lbl = tk.Label(left_hdr, text=f"  v{APP_VERSION}", font=("Segoe UI", 10))
        self.ver_lbl.pack(side="left", pady=(3, 0))

        right_hdr = tk.Frame(self.header_frame)
        right_hdr.pack(side="right")
        self.status_pill = tk.Label(right_hdr, text="READY", font=("Segoe UI", 9, "bold"), padx=10, pady=3)
        self.status_pill.pack(side="left", padx=(0, 8))
        self.theme_btn = tk.Button(right_hdr, text="Light", font=("Segoe UI", 9, "bold"), bd=0, padx=10, pady=4, command=self._toggle_theme)
        self.theme_btn.pack(side="left")

        self.body = tk.Frame(self, padx=18, pady=12)
        self.body.pack(fill="both", expand=True)

        # Hero Connect Orb Card
        self.hero_card = tk.Frame(self.body, padx=18, pady=18, highlightthickness=1)
        self.hero_card.pack(fill="x", pady=(0, 12))

        self.orb_canvas = tk.Canvas(self.hero_card, width=152, height=152, highlightthickness=0, cursor="hand2")
        self.orb_canvas.pack(pady=(2, 8))
        self.orb_canvas.bind("<Button-1>", lambda _e: self._on_orb_click())

        self.hero_info = tk.Label(self.hero_card, text="Click Connect to race live proxies & start tunnel", font=("Segoe UI", 10))
        self.hero_info.pack()
        self.endpoint_lbl = tk.Label(self.hero_card, text=f"SOCKS5 127.0.0.1:{DEFAULT_SOCKS_PORT}  ·  HTTP 127.0.0.1:{DEFAULT_HTTP_PORT}", font=("Consolas", 9))
        self.endpoint_lbl.pack(pady=(4, 0))

        # Route & Proxy Options Card
        self.opts_card = tk.Frame(self.body, padx=16, pady=14, highlightthickness=1)
        self.opts_card.pack(fill="x", pady=(0, 12))

        opts_title = tk.Label(self.opts_card, text="Route & Pool", font=("Segoe UI", 11, "bold"))
        opts_title.pack(anchor="w", pady=(0, 8))
        self.opts_title = opts_title

        row1 = tk.Frame(self.opts_card)
        row1.pack(fill="x", pady=4)
        self.proto_lbl = tk.Label(row1, text="Protocol", width=11, anchor="w", font=("Segoe UI", 10))
        self.proto_lbl.pack(side="left")
        self.proto_combo = ttk.Combobox(row1, textvariable=self.protocol_var, values=["Auto", "SOCKS5", "SOCKS4", "HTTP", "HTTPS"], state="readonly")
        self.proto_combo.pack(side="left", fill="x", expand=True)

        row2 = tk.Frame(self.opts_card)
        row2.pack(fill="x", pady=4)
        self.country_lbl = tk.Label(row2, text="Country", width=11, anchor="w", font=("Segoe UI", 10))
        self.country_lbl.pack(side="left")
        self.country_combo = ttk.Combobox(row2, textvariable=self.country_var, values=["Auto (Fastest)"], state="readonly")
        self.country_combo.pack(side="left", fill="x", expand=True)

        row3 = tk.Frame(self.opts_card)
        row3.pack(fill="x", pady=(8, 0))
        self.sys_chk = tk.Checkbutton(row3, text="Set Windows System Proxy", variable=self.sys_proxy_var, font=("Segoe UI", 9))
        self.sys_chk.pack(side="left")
        self.refresh_btn = tk.Button(row3, text="Refresh Pool", font=("Segoe UI", 9, "bold"), bd=0, padx=12, pady=5, command=lambda: threading.Thread(target=self._load_proxies_async, daemon=True).start())
        self.refresh_btn.pack(side="right")

        # Activity Log Card
        self.log_card = tk.Frame(self.body, padx=14, pady=12, highlightthickness=1)
        self.log_card.pack(fill="both", expand=True)

        log_hdr = tk.Frame(self.log_card)
        log_hdr.pack(fill="x", pady=(0, 6))
        self.log_title = tk.Label(log_hdr, text="Activity Log", font=("Segoe UI", 10, "bold"))
        self.log_title.pack(side="left")
        self.clear_btn = tk.Button(log_hdr, text="Clear", font=("Segoe UI", 8, "bold"), bd=0, padx=8, pady=2, command=self._clear_log)
        self.clear_btn.pack(side="right")

        self.log_text = tk.Text(self.log_card, height=10, font=("Consolas", 9), bd=0, padx=10, pady=8, state="disabled", wrap="word")
        self.log_text.pack(fill="both", expand=True)

    def _apply_theme(self) -> None:
        t = self._theme()
        self.configure(bg=t["canvas"])
        self.header_frame.configure(bg=t["nav"])
        for w in self.header_frame.winfo_children():
            w.configure(bg=t["nav"])
        self.brand_lbl.configure(bg=t["nav"], fg=t["text"])
        self.ver_lbl.configure(bg=t["nav"], fg=t["muted"])
        self.theme_btn.configure(bg=t["tile"], fg=t["text"], text="Light" if self.dark_mode else "Dark")

        self.body.configure(bg=t["canvas"])
        for card in (self.hero_card, self.opts_card, self.log_card):
            card.configure(bg=t["card"], highlightbackground=t["border"], highlightcolor=t["border"])
        self.orb_canvas.configure(bg=t["card"])
        self.hero_info.configure(bg=t["card"], fg=t["muted"])
        self.endpoint_lbl.configure(bg=t["card"], fg=t["primary_hi"])

        self.opts_title.configure(bg=t["card"], fg=t["text"])
        for lbl in (self.proto_lbl, self.country_lbl):
            lbl.configure(bg=t["card"], fg=t["muted"])
        for w in self.opts_card.winfo_children():
            if isinstance(w, tk.Frame):
                w.configure(bg=t["card"])
        self.sys_chk.configure(bg=t["card"], fg=t["text"], selectcolor=t["field"], activebackground=t["card"], activeforeground=t["text"])
        self.refresh_btn.configure(bg=t["primary"], fg="#FFFFFF")

        self.log_title.configure(bg=t["card"], fg=t["text"])
        for w in self.log_card.winfo_children():
            if isinstance(w, tk.Frame):
                w.configure(bg=t["card"])
        self.clear_btn.configure(bg=t["tile"], fg=t["muted"])
        self.log_text.configure(bg=t["console"], fg="#CBD5E1", insertbackground="#FFFFFF")
        self._redraw_orb()

    def _toggle_theme(self) -> None:
        self.dark_mode = not self.dark_mode
        self._apply_theme()

    def _redraw_orb(self) -> None:
        t = self._theme()
        c = self.orb_canvas
        c.delete("all")
        if self.state_mode == "connected":
            ring = t["success"]
            disc = t["orb_connected"]
            label = "DISCONNECT"
            pill_txt = "CONNECTED"
        elif self.state_mode == "connecting":
            ring = t["warning"]
            disc = t["orb_idle"]
            label = "CONNECTING..."
            pill_txt = "CONNECTING"
        else:
            ring = t["primary"]
            disc = t["orb_idle"]
            label = "CONNECT"
            pill_txt = "READY"

        self.status_pill.configure(bg=ring, fg="#FFFFFF", text=pill_txt)
        c.create_oval(10, 10, 142, 142, outline=ring, width=4, fill=disc)
        c.create_oval(18, 18, 134, 134, outline=t["border"], width=1)
        c.create_text(76, 76, text=label, fill=t["text"], font=("Segoe UI", 12, "bold"))

    def log(self, msg: str) -> None:
        ts = datetime.now().strftime("%H:%M:%S")
        line = f"{ts} [proxypulse] {msg}\n"

        def _append() -> None:
            self.log_text.configure(state="normal")
            self.log_text.insert("end", line)
            self.log_text.see("end")
            self.log_text.configure(state="disabled")

        self.after(0, _append)

    def _clear_log(self) -> None:
        self.log_text.configure(state="normal")
        self.log_text.delete("1.0", "end")
        self.log_text.configure(state="disabled")

    def _load_proxies_async(self) -> None:
        self.log("Loading live proxy snapshot...")
        loaded: list[ProxyEntry] = []
        local_all = Path(__file__).resolve().parent / "results" / "all.txt"
        if local_all.is_file():
            for ln in local_all.read_text(encoding="utf-8", errors="ignore").splitlines():
                e = parse_proxy_line(ln)
                if e:
                    loaded.append(e)
        if not loaded:
            for url in RAW_ALL_URLS:
                try:
                    req = Request(url, headers={"User-Agent": f"ProxyPulse/{APP_VERSION}"})
                    with urlopen(req, timeout=15) as r:
                        txt = r.read().decode("utf-8", errors="ignore")
                    for ln in txt.splitlines():
                        e = parse_proxy_line(ln)
                        if e:
                            loaded.append(e)
                    if loaded:
                        break
                except Exception:
                    continue

        self.entries = loaded
        self.log(f"Loaded {len(loaded):,} proxy endpoints")
        self.after(0, lambda: self.hero_info.configure(text=f"Pool ready: {len(loaded):,} live proxies loaded"))

    def _on_orb_click(self) -> None:
        if self.state_mode == "connected":
            self._disconnect()
        elif self.state_mode == "disconnected":
            threading.Thread(target=self._connect_async, daemon=True).start()

    def _connect_async(self) -> None:
        self.state_mode = "connecting"
        self.after(0, self._redraw_orb)
        if not self.entries:
            self._load_proxies_async()
        if not self.entries:
            self.log("No proxy entries available. Check internet connection or click Refresh Pool.")
            self.state_mode = "disconnected"
            self.after(0, self._redraw_orb)
            return

        proto_choice = self.protocol_var.get().lower()
        pool = [
            e for e in self.entries
            if proto_choice == "auto" or e.scheme.startswith(proto_choice)
        ]
        if not pool:
            pool = list(self.entries)

        sample = random.sample(pool, min(40, len(pool)))
        self.log(f"Racing {len(sample)} candidate proxies ({self.protocol_var.get()})...")

        best: tuple[ProxyEntry, int] | None = None
        with ThreadPoolExecutor(max_workers=16) as ex:
            futs = [ex.submit(probe_proxy_latency, e, 2.2) for e in sample]
            for fut in as_completed(futs):
                res = fut.result()
                if res is not None:
                    best = res
                    break

        if best is None:
            self.log("No responsive proxy found in this batch. Try again.")
            self.state_mode = "disconnected"
            self.after(0, self._redraw_orb)
            return

        entry, ms = best
        try:
            socks_p = int(self.socks_port_var.get())
            http_p = int(self.http_port_var.get())
            bridge = LocalProxyBridge(socks_p, http_p, entry, self.log)
            bridge.start()
            self.bridge = bridge
            self.active_proxy = entry
            self.active_ping_ms = ms
            if self.sys_proxy_var.get() and sys.platform == "win32":
                self.sys_proxy.apply(f"127.0.0.1:{http_p}")
                self.log(f"Windows System Proxy set to 127.0.0.1:{http_p}")
            self.state_mode = "connected"
            self.log(f"Connected via {entry.url} ({ms} ms)")
            self.after(0, lambda: (
                self._redraw_orb(),
                self.hero_info.configure(text=f"Active: {entry.url}  ·  {ms} ms"),
            ))
        except Exception as exc:
            self.log(f"Failed to start local bridge: {exc}")
            self._disconnect()

    def _disconnect(self) -> None:
        if self.bridge is not None:
            self.bridge.stop()
            self.bridge = None
        self.sys_proxy.restore()
        self.active_proxy = None
        self.active_ping_ms = None
        self.state_mode = "disconnected"
        self.log("Disconnected and restored system proxy")
        self._redraw_orb()
        self.hero_info.configure(text="Click Connect to race live proxies & start tunnel")

    def _on_close(self) -> None:
        self._disconnect()
        self.destroy()


if __name__ == "__main__":
    app = ProxyPulseApp()
    app.mainloop()
