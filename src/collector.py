import argparse
import csv
import gzip
import io
import json
import os
import re
import shutil
import statistics
import subprocess
import sys
import time
from bisect import bisect_right
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import asdict, dataclass
from datetime import datetime, timedelta, timezone
from ipaddress import IPv6Address, ip_address
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

try:
    from src.table_parser import table_entries
except ImportError:
    from table_parser import table_entries


PROTOCOLS = ("http", "https", "socks4", "socks4a", "socks5", "socks5h")
TABLE_FORMATS = ("table", "proxynova", "proxyspider", "proxyverity")
PROTOCOL_LABEL = re.compile(r"\b(?:https?|socks4a?|socks5h?)\b", re.IGNORECASE | re.ASCII)
COUNTRY_CODE = re.compile(r"[A-Z]{2}")
ENDPOINT = re.compile(
    r"(?:(http|https|socks4a?|socks5h?)://)?(\[[0-9a-f:]+\]|[0-9.]+):([0-9]{1,5})",
    re.IGNORECASE | re.ASCII,
)
MAX_FEED_BYTES = 8 * 1024 * 1024
MAX_GEO_BYTES = 16 * 1024 * 1024
DEFAULT_CHECK_URL = "http://cp.cloudflare.com/generate_204"
SCHEMA = {"generator": "proxypulse", "schema_version": 2}


@dataclass(frozen=True)
class Proxy:
    scheme: str
    host: str
    port: int
    latency_ms: int | None = None

    @property
    def url(self):
        host = f"[{self.host}]" if ":" in self.host else self.host
        return f"{self.scheme}://{host}:{self.port}"

    def with_latency(self, latency_ms: int):
        return Proxy(self.scheme, self.host, self.port, latency_ms=latency_ms)


@dataclass(frozen=True)
class Feed:
    publisher: str
    homepage: str
    url: str
    protocol: str | None = None
    format: str = "text"


def public_ip(value):
    if "%" in value:
        raise ValueError("Scoped IP address")
    ip = ip_address(value)
    if isinstance(ip, IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    if not ip.is_global or ip.is_multicast or ip.is_reserved or getattr(ip, "is_site_local", False):
        raise ValueError("Non-public IP address")
    return ip


def parse_proxy(value, protocol=None):
    match = ENDPOINT.fullmatch(value)
    if match is None:
        return None
    advertised, host, port = match.groups()
    scheme = advertised.lower() if advertised else protocol
    if scheme not in PROTOCOLS or not 1 <= int(port) <= 65535:
        return None
    try:
        ip = public_ip(host.strip("[]"))
    except ValueError:
        return None
    return Proxy(scheme, str(ip), int(port))


def parse_endpoint(value, protocol):
    proxy = parse_proxy(value.strip().removesuffix("/"), protocol)
    return () if proxy is None else (proxy,)


def parse_host_port(host, port, protocol):
    host = host.strip()
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    return parse_endpoint(f"{host}:{str(port).strip()}", protocol)


def feed_entries(payload, feed):
    if feed.format in TABLE_FORMATS:
        text = payload.decode("utf-8-sig", errors="replace")
        for address, port, labels in table_entries(text, feed.format):
            schemes = PROTOCOL_LABEL.findall(labels or "") or [feed.protocol]
            for scheme in schemes:
                scheme = scheme.lower() if scheme else None
                if port is None:
                    for endpoint in address.split():
                        yield from parse_endpoint(endpoint, scheme)
                else:
                    yield from parse_host_port(address, port, scheme)
        return

    if feed.format in ("text", "text-with-country"):
        text = payload.decode("utf-8-sig", errors="replace")
        for line in text.splitlines():
            parts = line.split(maxsplit=1)
            if parts and not parts[0].startswith("#"):
                endpoint = parts[0]
                if feed.format == "text-with-country":
                    address, _, country = endpoint.rpartition(":")
                    if country and country[0].isalpha():
                        endpoint = address
                yield from parse_endpoint(endpoint, feed.protocol)
        return

    text = payload.decode("utf-8-sig")
    if feed.format == "csv":
        rows = csv.DictReader(io.StringIO(text))
    else:
        rows = json.loads(text)
        if isinstance(rows, dict):
            rows = rows.get("data", rows.get("proxies"))
        if not isinstance(rows, list):
            raise ValueError("JSON feed must be an array or contain a data/proxies array")
    for row in rows:
        if isinstance(row, str):
            yield from parse_endpoint(row, feed.protocol)
            continue
        if not isinstance(row, dict):
            continue
        url = row.get("url", row.get("proxy"))
        if isinstance(url, str):
            endpoints = parse_endpoint(url, feed.protocol)
            if endpoints:
                yield from endpoints
                continue
        host = row.get("host", row.get("ip", row.get("ip_address")))
        if not isinstance(host, str):
            continue
        schemes = row.get("protocol", row.get("protocols", feed.protocol))
        if not isinstance(schemes, list):
            schemes = [schemes]
        for scheme in schemes:
            if isinstance(scheme, str) and scheme.lower() in PROTOCOLS:
                yield from parse_host_port(host, row.get("port"), scheme.lower())


def load_feeds(path):
    config = json.loads(path.read_text(encoding="utf-8"))
    feeds = [
        Feed(source["publisher"], source["homepage"], **feed)
        for source in config
        for feed in source["feeds"]
    ]
    for feed in feeds:
        url = urlsplit(feed.url)
        if url.scheme != "https" or not url.hostname or url.username is not None:
            raise ValueError(f"Expected an HTTPS feed URL without credentials: {feed.url}")
        if feed.protocol not in (None, *PROTOCOLS) or feed.format not in ("text", "text-with-country", "json", "csv", *TABLE_FORMATS):
            raise ValueError(f"Unsupported feed configuration: {feed.url}")
    if not feeds or len({feed.url for feed in feeds}) != len(feeds):
        raise ValueError("Configure at least one feed and use each URL once")
    return feeds


def download(url, timeout, max_bytes, *, retry=False):
    command = [
        "curl", "--disable", "--silent", "--show-error", "--fail", "--globoff",
        "--max-time", str(timeout), "--connect-timeout", str(min(timeout, 8)),
        "--compressed", "--max-filesize", str(max_bytes), "--write-out", "\n%{http_code}",
        "--proto", "=https", "--proto-redir", "=https", "--location",
        "--max-redirs", "3", "--user-agent", "ProxyPulse/2.0",
        "--proxy", "",
    ]
    if retry:
        command += ["--retry", "2", "--retry-max-time", str(timeout)]
    with TemporaryDirectory(prefix="prox-download-") as directory:
        output = Path(directory) / "feed"
        response = subprocess.run(
            [*command, "--output", str(output), "--url", url], capture_output=True,
            timeout=timeout * (2 if retry else 1) + 3, check=False,
        )
        status = response.stdout.strip()
        if response.returncode or status != b"200":
            status_code = status.decode("ascii", errors="replace") or "?"
            raise ValueError(f"curl {response.returncode}, HTTP {status_code}")
        if not output.exists():
            return b""
        with output.open("rb") as file:
            body = file.read(max_bytes + 1)
        if len(body) > max_bytes:
            raise ValueError("Download exceeds the size limit")
        return body


def fetch_feed(feed):
    try:
        payload = download(feed.url, 40, MAX_FEED_BYTES, retry=True)
    except (ValueError, OSError, subprocess.TimeoutExpired) as error:
        detail = "download timed out" if isinstance(error, subprocess.TimeoutExpired) else str(error)
        return feed, [], "download_error", detail

    if feed.format in ("text", "text-with-country") and not payload.decode("utf-8-sig", errors="replace").strip():
        return feed, [], "empty", None
    try:
        proxies = list(dict.fromkeys(feed_entries(payload, feed)))
        if not proxies:
            raise ValueError("No public proxy endpoints parsed")
    except (ValueError, RecursionError) as error:
        return feed, [], "parse_error", str(error)
    return feed, proxies, "ok", None


def collect(feeds):
    by_publisher = defaultdict(dict)
    source_stats = []
    batches = defaultdict(list)
    for index, feed in enumerate(feeds):
        key = urlsplit(feed.url).hostname if feed.format in TABLE_FORMATS else index
        batches[key].append((index, feed))

    def fetch_batch(batch):
        return [(index, fetch_feed(feed)) for index, feed in batch]

    with ThreadPoolExecutor(max_workers=12) as executor:
        downloaded = [item for batch in executor.map(fetch_batch, batches.values()) for item in batch]
    for _, (feed, proxies, state, error) in sorted(downloaded):
        source_stats.append({**asdict(feed), "candidates": len(proxies), "status": state, "error": error})
        by_publisher[feed.publisher].update(dict.fromkeys(proxies))
        status = f"error: {error}" if error else f"{len(proxies):,} candidates"
        print(f"{feed.publisher}: {status} ({feed.url})", flush=True)
    candidates = set().union(*by_publisher.values())
    if not candidates:
        raise ValueError("No public proxy endpoints were discovered from configured feeds")
    return by_publisher, candidates, {
        "discovered_candidates": len(candidates),
        "sources": source_stats,
    }


def load_previous_working(path):
    if path is None or not path.is_file():
        return []
    result = []
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        proxy = parse_proxy(line.strip())
        if proxy is not None:
            result.append(proxy)
    return list(dict.fromkeys(result))


def select_candidates(by_publisher, candidates, limit, started, *, priority=()):
    ordered_priority = list(dict.fromkeys(priority))
    if not limit or len(candidates) + len(ordered_priority) <= limit:
        combined = dict.fromkeys(ordered_priority)
        for proxy in sorted(candidates, key=lambda item: item.url):
            combined.setdefault(proxy, None)
        return list(combined)

    pools = []
    interval = int(started.timestamp()) // 900
    for entries in by_publisher.values():
        items = list(entries)
        if items:
            offset = interval * 997 % len(items)
            pools.append(iter(items[offset:] + items[:offset]))
    selected = dict.fromkeys(ordered_priority[:limit])
    while len(selected) < limit:
        progressed = False
        for pool in pools:
            for proxy in pool:
                if proxy not in selected:
                    selected[proxy] = None
                    progressed = True
                    break
            if len(selected) == limit:
                break
        if not progressed:
            break
    return list(selected)


def check_proxy_curl(proxy, *, check_url=DEFAULT_CHECK_URL, timeout=4.0):
    """Test a single proxy end-to-end using curl and return Proxy with latency_ms, or None."""
    command = [
        "curl", "--disable", "--silent", "--globoff",
        "--proxy", proxy.url,
        "--connect-timeout", str(min(timeout, 3.0)),
        "--max-time", str(timeout),
        "--output", os.devnull,
        "--write-out", "%{http_code} %{time_total}",
        "--user-agent", "ProxyPulse/2.0",
        "--url", check_url,
    ]
    try:
        response = subprocess.run(
            command,
            capture_output=True,
            text=True,
            timeout=timeout + 2.0,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if response.returncode != 0:
        return None
    parts = response.stdout.strip().split()
    if len(parts) != 2:
        return None
    status_code, elapsed = parts
    if status_code not in ("200", "204"):
        return None
    try:
        latency_ms = max(1, int(float(elapsed) * 1000))
    except ValueError:
        return None
    return proxy.with_latency(latency_ms)


def verify_candidates(
    candidates,
    *,
    check_url=DEFAULT_CHECK_URL,
    timeout=4.0,
    workers=96,
    budget_seconds=360.0,
    progress_every=500,
):
    """Verify candidate proxies concurrently with curl and return (working_sorted, tested_count)."""
    candidate_list = list(candidates)
    if not candidate_list:
        return [], 0

    deadline = time.monotonic() + budget_seconds if budget_seconds > 0 else float("inf")
    working = []
    tested = 0
    worker_count = max(1, min(workers, len(candidate_list)))

    with ThreadPoolExecutor(max_workers=worker_count) as executor:
        it = iter(candidate_list)
        in_flight = {}

        def submit_next():
            if time.monotonic() >= deadline:
                return False
            try:
                proxy = next(it)
            except StopIteration:
                return False
            fut = executor.submit(check_proxy_curl, proxy, check_url=check_url, timeout=timeout)
            in_flight[fut] = proxy
            return True

        for _ in range(worker_count * 2):
            if not submit_next():
                break

        while in_flight:
            done_iter = as_completed(list(in_flight))
            for fut in done_iter:
                in_flight.pop(fut, None)
                tested += 1
                try:
                    verified = fut.result()
                except Exception:
                    verified = None
                if verified is not None:
                    working.append(verified)
                if progress_every and tested % progress_every == 0:
                    print(
                        f"[verify] tested={tested:,}/{len(candidate_list):,} working={len(working):,}",
                        flush=True,
                    )
                submit_next()
                break

    working.sort(key=lambda item: (item.latency_ms if item.latency_ms is not None else 999999, item.url))
    return working, tested


class CountryDatabase:
    def __init__(self, compressed):
        self.ranges = {4: ([], [], []), 6: ([], [], [])}
        with gzip.GzipFile(fileobj=io.BytesIO(compressed)) as data:
            with io.TextIOWrapper(data, encoding="utf-8", newline="") as text:
                for first, last, code in csv.reader(text):
                    start, end = ip_address(first), ip_address(last)
                    code = code.upper()
                    starts, ends, countries = self.ranges[start.version]
                    if start.version != end.version or start > end or (ends and int(start) <= ends[-1]):
                        raise ValueError("Invalid or overlapping IP range in country database")
                    starts.append(int(start))
                    ends.append(int(end))
                    countries.append(code if COUNTRY_CODE.fullmatch(code) else "ZZ")
        if not all(starts for starts, _, _ in self.ranges.values()):
            raise ValueError("Country database is missing IPv4 or IPv6 ranges")

    def country(self, ip):
        starts, ends, countries = self.ranges[ip.version]
        index = bisect_right(starts, int(ip)) - 1
        return countries[index] if index >= 0 and int(ip) <= ends[index] else "ZZ"


def load_country_database(started, path):
    if path is not None:
        with path.open("rb") as file:
            data = file.read(MAX_GEO_BYTES + 1)
        if len(data) > MAX_GEO_BYTES:
            raise ValueError("Local country database exceeds the size limit")
        return CountryDatabase(data), path.name

    previous = started.replace(day=1) - timedelta(days=1)
    for month in (started, previous):
        filename = f"dbip-country-lite-{month:%Y-%m}.csv.gz"
        url = f"https://download.db-ip.com/free/{filename}"
        try:
            data = download(url, 30, MAX_GEO_BYTES)
            database = CountryDatabase(data)
        except (ValueError, OSError, EOFError, subprocess.TimeoutExpired) as error:
            print(f"Country data unavailable ({filename}): {error}", file=sys.stderr)
            continue
        return database, url
    raise ValueError("No usable DB-IP country database was available")


def json_file(path, data):
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")


def write_snapshot(root, proxies, database, manifest):
    lists = defaultdict(list)
    country_meta = defaultdict(list)
    lists["all.txt"] = []
    for protocol in PROTOCOLS:
        lists[f"protocols/{protocol}.txt"] = []
    endpoints = set()
    countries = {}
    latencies = []

    with (root / "proxies.json").open("w", encoding="utf-8", newline="\n") as file:
        file.write("[\n")
        for index, proxy in enumerate(proxies):
            if proxy.host not in countries:
                countries[proxy.host] = database.country(ip_address(proxy.host))
            country = countries[proxy.host]
            url, protocol = proxy.url, proxy.scheme
            endpoints.add((proxy.host, proxy.port))
            if index:
                file.write(",\n")
            row = {"proxy": url, "protocol": protocol, "country": country}
            if proxy.latency_ms is not None:
                row["latency_ms"] = proxy.latency_ms
                latencies.append(proxy.latency_ms)
            file.write(json.dumps(row, separators=(",", ":")))
            country_meta[country].append(row)
            for path in (
                "all.txt", f"protocols/{protocol}.txt",
                f"countries/{country}/all.txt", f"countries/{country}/{protocol}.txt",
            ):
                lists[path].append(url)
        file.write("\n]\n")

    for path, urls in lists.items():
        file = root / path
        file.parent.mkdir(parents=True, exist_ok=True)
        with file.open("w", encoding="utf-8", newline="\n") as output:
            output.writelines(f"{url}\n" for url in urls)

    for code, rows in country_meta.items():
        meta_path = root / f"countries/{code}/meta.json"
        meta_path.parent.mkdir(parents=True, exist_ok=True)
        meta_path.write_text(json.dumps(rows, separators=(",", ":")), encoding="utf-8", newline="\n")

    median_latency = int(statistics.median(latencies)) if latencies else None
    json_file(root / "manifest.json", {
        **SCHEMA, **manifest,
        "finished_at_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "collected_proxies": len(proxies),
        "working_proxies": len(proxies) if manifest.get("collection_mode") == "verified" else None,
        "median_latency_ms": median_latency,
        "distinct_endpoints": len(endpoints),
        "countries": {
            code: len(lists[f"countries/{code}/all.txt"]) for code in sorted(set(countries.values()))
        },
    })


def publish_snapshot(output, proxies, database, manifest):
    output = output.absolute()
    output.parent.mkdir(parents=True, exist_ok=True)
    lock = output.with_name(f".{output.name}.prox-lock")
    lock.touch(exist_ok=False)
    try:
        if output.is_symlink():
            raise ValueError(f"Choose a regular output directory: {output}")
        if output.exists():
            marker = output / "manifest.json"
            old = json.loads(marker.read_text(encoding="utf-8")) if marker.is_file() else {}
            if old.get("generator") not in ("prox", SCHEMA["generator"]) or old.get("schema_version") not in (1, SCHEMA["schema_version"]):
                raise ValueError(f"Choose a new directory or a previous ProxyPulse output: {output}")
        with TemporaryDirectory(dir=output.parent, prefix=".prox-") as temporary:
            root = Path(temporary)
            snapshot, previous = root / "snapshot", root / "previous"
            snapshot.mkdir()
            write_snapshot(snapshot, proxies, database, manifest)
            if output.exists():
                output.rename(previous)
            try:
                snapshot.rename(output)
            except OSError:
                if previous.exists():
                    previous.rename(output)
                raise
    finally:
        lock.unlink()


def require_curl():
    if not shutil.which("curl"):
        raise ValueError("curl is required to download and verify proxy feeds")


def main():
    parser = argparse.ArgumentParser(description="Collect, verify, and geo-classify public HTTP and SOCKS proxy feeds")
    parser.add_argument("--feeds", "--sources", dest="sources", type=Path, default=Path(__file__).resolve().parent.parent / "config" / "feeds.json", help="Path to feed sources JSON file")
    parser.add_argument("--output", type=Path, default=Path("results"), help="Output directory for collected snapshots")
    parser.add_argument("--country-db", type=Path, help="Local DB-IP Country Lite CSV.GZ database file")
    parser.add_argument("--limit", type=int, default=0, help="Optional candidate cap; default 0 collects all endpoints")
    parser.add_argument("--verify", action="store_true", help="Live-test proxies end-to-end with curl and keep only working endpoints")
    parser.add_argument("--verify-limit", type=int, default=12000, help="Max candidate proxies to live-test per run when --verify is enabled")
    parser.add_argument("--verify-workers", type=int, default=96, help="Concurrent curl verification workers")
    parser.add_argument("--verify-timeout", type=float, default=4.0, help="Per-proxy verification timeout in seconds")
    parser.add_argument("--verify-budget", type=float, default=360.0, help="Hard verification time budget in seconds")
    parser.add_argument("--check-url", default=DEFAULT_CHECK_URL, help="Target URL used to verify working proxies")
    parser.add_argument("--previous-results", type=Path, help="Optional path to previous all.txt to re-verify first")
    args = parser.parse_args()
    if args.limit < 0 or args.verify_limit < 0:
        parser.error("Limits must be non-negative")

    started = datetime.now(timezone.utc)
    try:
        require_curl()
        feeds = load_feeds(args.sources)
        database, database_source = load_country_database(started, args.country_db)
        by_publisher, candidates, collection_stats = collect(feeds)

        if args.verify:
            priority = load_previous_working(args.previous_results)
            test_cap = args.limit if args.limit > 0 else args.verify_limit
            to_test = select_candidates(by_publisher, candidates, test_cap, started, priority=priority)
            print(
                f"[verify] starting live check on {len(to_test):,} candidates "
                f"(priority={len(priority):,}, workers={args.verify_workers}, timeout={args.verify_timeout}s, budget={args.verify_budget}s)",
                flush=True,
            )
            selected, tested_count = verify_candidates(
                to_test,
                check_url=args.check_url,
                timeout=args.verify_timeout,
                workers=args.verify_workers,
                budget_seconds=args.verify_budget,
            )
            if not selected:
                raise ValueError("Live verification found 0 working proxies in this run")
            mode = "verified"
            extra_stats = {
                "tested_candidates": tested_count,
                "check_url": args.check_url,
            }
        else:
            selected = select_candidates(by_publisher, candidates, args.limit, started)
            mode = "grabber"
            extra_stats = {}

        publish_snapshot(args.output, selected, database, {
            "started_at_utc": started.isoformat(timespec="seconds"),
            "collection_mode": mode,
            "country_database": {"source": database_source, "credit": "IP Geolocation by DB-IP"},
            **collection_stats,
            **extra_stats,
        })
    except (ValueError, OSError, EOFError, KeyError, TypeError, subprocess.SubprocessError) as error:
        if os.environ.get("GITHUB_ACTIONS") == "true":
            message = str(error).replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")
            print(f"::error::{message}", flush=True)
        parser.exit(1, f"ProxyPulse: {error}\n")
    print(f"Saved {len(selected):,} {'verified working ' if args.verify else ''}proxy endpoints to {args.output}")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    main()
