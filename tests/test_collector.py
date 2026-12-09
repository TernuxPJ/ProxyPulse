import gzip
import http.server
import json
import socket
import socketserver
import threading
import unittest
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory

from src.collector import (
    CountryDatabase,
    Feed,
    Proxy,
    check_proxy_curl,
    feed_entries,
    parse_proxy,
    select_candidates,
    verify_candidates,
    write_snapshot,
)


class _MockWorkingProxyHandler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(204)
        self.end_headers()

    def log_message(self, format, *args):
        return


class _MockBrokenProxyHandler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(502)
        self.end_headers()

    def log_message(self, format, *args):
        return


class _ThreadedServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True


def _unused_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class ProxyPulseTests(unittest.TestCase):
    def test_parse_proxy_filters_non_public_ips(self):
        self.assertIsNotNone(parse_proxy("http://8.8.8.8:8080"))
        self.assertIsNotNone(parse_proxy("1.1.1.1:1080", protocol="socks5"))
        self.assertIsNone(parse_proxy("http://127.0.0.1:8080"))
        self.assertIsNone(parse_proxy("http://10.0.0.1:8080"))
        self.assertIsNone(parse_proxy("http://192.168.1.1:8080"))
        self.assertIsNone(parse_proxy("http://8.8.8.8:70000"))
        self.assertIsNone(parse_proxy("ftp://8.8.8.8:21"))

    def test_feed_entries_text_and_json(self):
        text_feed = Feed("Test", "https://example.com", "https://example.com/list.txt", protocol="http", format="text")
        payload = b"# comment\n8.8.8.8:8080\n127.0.0.1:8080\nsocks5://1.1.1.1:1080\n"
        parsed = list(feed_entries(payload, text_feed))
        self.assertEqual(parsed, [Proxy("http", "8.8.8.8", 8080), Proxy("socks5", "1.1.1.1", 1080)])

        json_feed = Feed("Test", "https://example.com", "https://example.com/list.json", protocol=None, format="json")
        jpayload = json.dumps({"proxies": [{"ip": "9.9.9.9", "port": 3128, "protocol": "https"}]}).encode()
        jparsed = list(feed_entries(jpayload, json_feed))
        self.assertEqual(jparsed, [Proxy("https", "9.9.9.9", 3128)])

    def test_live_curl_proxy_verification(self):
        ok_server = _ThreadedServer(("127.0.0.1", 0), _MockWorkingProxyHandler)
        bad_server = _ThreadedServer(("127.0.0.1", 0), _MockBrokenProxyHandler)
        dead_port = _unused_port()

        ok_thread = threading.Thread(target=ok_server.serve_forever, daemon=True)
        bad_thread = threading.Thread(target=bad_server.serve_forever, daemon=True)
        ok_thread.start()
        bad_thread.start()

        try:
            ok_proxy = Proxy("http", "127.0.0.1", ok_server.server_address[1])
            bad_proxy = Proxy("http", "127.0.0.1", bad_server.server_address[1])
            dead_proxy = Proxy("http", "127.0.0.1", dead_port)

            verified = check_proxy_curl(ok_proxy, check_url="http://example.invalid/generate_204", timeout=3.0)
            self.assertIsNotNone(verified)
            self.assertGreaterEqual(verified.latency_ms, 1)

            self.assertIsNone(check_proxy_curl(bad_proxy, check_url="http://example.invalid/generate_204", timeout=3.0))
            self.assertIsNone(check_proxy_curl(dead_proxy, check_url="http://example.invalid/generate_204", timeout=2.0))

            working, tested = verify_candidates(
                [dead_proxy, bad_proxy, ok_proxy],
                check_url="http://example.invalid/generate_204",
                timeout=2.5,
                workers=4,
                budget_seconds=15.0,
                progress_every=0,
            )
            self.assertEqual(tested, 3)
            self.assertEqual(len(working), 1)
            self.assertEqual(working[0].port, ok_proxy.port)
            self.assertIsNotNone(working[0].latency_ms)
        finally:
            ok_server.shutdown()
            bad_server.shutdown()
            ok_server.server_close()
            bad_server.server_close()

    def test_select_candidates_prioritizes_previous_working(self):
        p1 = Proxy("http", "8.8.8.8", 8080)
        p2 = Proxy("http", "1.1.1.1", 8080)
        p3 = Proxy("socks5", "9.9.9.9", 1080)
        by_pub = {"pub": {p2: None, p3: None}}
        selected = select_candidates(by_pub, {p2, p3}, 2, datetime.now(timezone.utc), priority=[p1])
        self.assertEqual(selected[0], p1)
        self.assertEqual(len(selected), 2)

    def test_write_snapshot_with_latency_and_meta(self):
        csv_data = (
            "1.1.1.0,1.1.1.255,AU\n"
            "8.8.8.0,8.8.8.255,US\n"
            "2001:4860::,2001:4860:ffff:ffff:ffff:ffff:ffff:ffff,US\n"
        ).encode("utf-8")
        db = CountryDatabase(gzip.compress(csv_data))
        proxies = [
            Proxy("http", "8.8.8.8", 8080, latency_ms=120),
            Proxy("socks5", "1.1.1.1", 1080, latency_ms=260),
        ]
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            write_snapshot(root, proxies, db, {
                "started_at_utc": "2026-12-09T00:00:00+00:00",
                "collection_mode": "verified",
                "discovered_candidates": 500,
                "tested_candidates": 100,
                "sources": [],
            })
            manifest = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
            self.assertEqual(manifest["collection_mode"], "verified")
            self.assertEqual(manifest["working_proxies"], 2)
            self.assertEqual(manifest["median_latency_ms"], 190)
            self.assertEqual(manifest["countries"], {"AU": 1, "US": 1})

            us_meta = json.loads((root / "countries/US/meta.json").read_text(encoding="utf-8"))
            self.assertEqual(us_meta[0]["proxy"], "http://8.8.8.8:8080")
            self.assertEqual(us_meta[0]["latency_ms"], 120)


if __name__ == "__main__":
    unittest.main()
