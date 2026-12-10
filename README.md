<p align="center">
  <img src="branding/proxypulse-256.png" width="108" height="108" alt="ProxyPulse" />
</p>

<h1 align="center">ProxyPulse</h1>

<p align="center">
  <strong>Automated High-Frequency Global Public Proxy Aggregator &amp; Geo-Classifier</strong><br/>
  133 Publishers · 399 HTTPS Feeds · 6 Protocols · Zero-Dependency Python 3 Core · Standalone GitHub Actions CI
</p>

<p align="center">
  <a href="results/all.txt"><img src="https://img.shields.io/badge/Snapshot-All%20Proxies-2F6BFF?style=for-the-badge" alt="All Proxies" /></a>
  <img src="https://img.shields.io/badge/Sources-133%20Publishers%20%7C%20399%20Feeds-0A101D?style=for-the-badge" alt="133 Publishers and 399 Feeds" />
  <img src="https://img.shields.io/badge/Protocols-HTTP%20%7C%20HTTPS%20%7C%20SOCKS4%2F5-16A34A?style=for-the-badge" alt="6 Protocols" />
  <img src="https://img.shields.io/badge/Schedule-Every%2015%20Min-1F2937?style=for-the-badge" alt="Every 15 Minutes" />
</p>

<p align="center">
  <a href="#overview">Overview</a> ·
  <a href="#feeds--protocols">Feeds &amp; Protocols</a> ·
  <a href="#system-architecture">Architecture</a> ·
  <a href="#core-engineering-highlights">Engineering</a> ·
  <a href="#output--snapshot-structure">Outputs</a> ·
  <a href="#repository-structure">Structure</a> ·
  <a href="#usage--local-development">Usage</a> ·
  <a href="#automated-ci--scheduling">CI/CD</a>
</p>

---

<p align="center">
  <img src=".github/assets/proxypulse-banner.webp" width="100%" alt="ProxyPulse Global Proxy Infrastructure Banner" />
</p>

## Overview

**ProxyPulse** is a standalone, zero-dependency public proxy aggregation and geo-classification pipeline powered entirely by **Python 3 standard library**, **`curl`**, and **GitHub Actions**. Every **15 minutes**, it concurrently harvests **399 HTTPS feeds across 133 public publishers**, normalizes and strictly validates public IPv4/IPv6 endpoints across **6 proxy protocols**, classifies every endpoint by country using **DB-IP Country Lite**, and atomically publishes clean plain-text and JSON snapshots directly to `results/`—with **no external servers, databases, or Cloudflare Workers required**.

### Key Capabilities at a Glance
- **133 Publishers & 399 HTTPS Feeds:** Aggregates plain-text lists, JSON APIs, CSV tables, and obfuscated HTML proxy directories into a single deduplicated snapshot.
- **6 Supported Protocols:** Native normalization for `http`, `https`, `socks4`, `socks4a`, `socks5`, and `socks5h` with full IPv4 and IPv6 endpoint support.
- **Zero-Dependency Python Core:** Runs on stock Python 3 stdlib + system `curl` with zero `pip` packages, strict HTTPS-only transport, and 8 MiB per-feed / 16 MiB GeoIP safety caps.
- **Fast Binary-Search Geo-Classification:** Classifies every proxy IP into ISO-3166 country codes (`results/countries/<CC>/`) using in-memory `bisect_right` range lookup over DB-IP Country Lite.
- **Standalone 15-Minute GitHub Actions CI:** Self-contained scheduled workflow (`*/15 * * * *`) with manual `workflow_dispatch`, SHA-pinned actions, atomic snapshot publishing, and timestamp monotonicity guards.

---

## Feeds & Protocols

### Supported Protocols

| Protocol | Output File | Format Example | Description |
| --- | --- | --- | --- |
| **HTTP** | [`results/protocols/http.txt`](results/protocols/http.txt) | `http://203.0.113.10:8080` | Standard HTTP forward proxy endpoints |
| **HTTPS** | [`results/protocols/https.txt`](results/protocols/https.txt) | `https://203.0.113.10:443` | TLS-wrapped HTTP proxy endpoints |
| **SOCKS4** | [`results/protocols/socks4.txt`](results/protocols/socks4.txt) | `socks4://203.0.113.10:1080` | SOCKS4 TCP tunnel endpoints |
| **SOCKS4a** | [`results/protocols/socks4a.txt`](results/protocols/socks4a.txt) | `socks4a://203.0.113.10:1080` | SOCKS4 with remote DNS resolution |
| **SOCKS5** | [`results/protocols/socks5.txt`](results/protocols/socks5.txt) | `socks5://203.0.113.10:1080` | SOCKS5 full-featured TCP/UDP tunnel endpoints |
| **SOCKS5h** | [`results/protocols/socks5h.txt`](results/protocols/socks5h.txt) | `socks5h://203.0.113.10:1080` | SOCKS5 with remote hostname resolution |

### Feed Parser Coverage (`sources.json`)

| Parser Format | Configured Feeds | Extraction Method |
| --- | --- | --- |
| **`text`** | 342 | Line-by-line `protocol://host:port` or `host:port` parsing with `#` comment stripping |
| **`json`** | 23 | Array or `{data, proxies}` object extraction supporting `url`, `proxy`, `host`/`ip`, `port`, and `protocol(s)` |
| **`text-with-country`** | 8 | Strips trailing `:COUNTRY` / ISO tags before validating `IP:port` |
| **`proxynova`** | 8 | Safe static AST-free decoder for `document.write(...)` obfuscated IP expressions (no JS execution) |
| **`proxyspider`** | 8 | Extracts IP addresses from HTML `<abbr title="...">` table cells |
| **`table`** | 5 | Generic HTML `<table>` header-aware parser (`IP`, `Port`, `Type`/`Protocol`) |
| **`proxyverity`** | 4 | Decodes reversed Base64 `data-p` attributes inside `.pv-ip-slot` spans |
| **`csv`** | 1 | Header-driven `csv.DictReader` endpoint extraction |

---

## System Architecture

```mermaid
flowchart LR
    CRON["GitHub Actions Trigger
(15-Min Cron · Push · Manual)"]
    FETCH["Concurrent Feed Fetcher
(12 Workers · curl HTTPS-Only)"]
    PARSE["Multi-Format Parser
(Text · JSON · CSV · HTML Tables)"]
    VALID["Public IP Validator & Deduplicator
(IPv4/IPv6 · Global-Only Filter)"]
    GEO["DB-IP Country Lite Classifier
(bisect_right Range Lookup)"]
    SNAP["Atomic Snapshot Writer
(Lockfile + Temp Swap)"]
    REPO["Published Repository Snapshot
(results/all.txt · protocols/ · countries/ · JSON)"]

    CRON --> FETCH
    FETCH --> PARSE
    PARSE --> VALID
    VALID --> GEO
    GEO --> SNAP
    SNAP --> REPO
```

---

## Core Engineering Highlights

### 1. Safe Multi-Format Parsing & Static De-Obfuscation
- **`proxy_sources.py`** extracts endpoints from obfuscated HTML tables (`proxynova`, `proxyspider`, `proxyverity`) using strict regular expressions and Python's `html.parser`—never invoking a JavaScript runtime or `eval`.
- Handles UTF-8 BOMs, malformed rows, IPv6 bracket notation (`[2001:db8::1]:8080`), and multi-protocol rows cleanly while isolating per-feed parse failures in `manifest.json`.

### 2. Concurrent Rate-Safe Fetching & Strict Public-IP Validation
- Fetches feeds across a **12-worker `ThreadPoolExecutor`** while automatically serializing HTML table pages belonging to the same hostname to avoid burst rate-limiting.
- Enforces HTTPS-only requests (`--proto =https --proto-redir =https`, max 3 redirects, 8 MiB cap) via `curl` with automatic retry on transient errors.
- Rejects private, loopback, multicast, reserved, site-local, and scoped IP addresses, and automatically normalizes IPv4-mapped IPv6 addresses (`::ffff:a.b.c.d`).

### 3. Binary-Search DB-IP Geo-Classification
- Downloads the latest monthly **DB-IP Country Lite** (`csv.gz`) dataset (automatically falling back to the previous month on month boundaries) and verifies non-overlapping sorted IPv4/IPv6 ranges.
- Resolves each unique host IP in $O(\log N)$ time using `bisect_right`, tagging unmapped ranges with ISO code `ZZ`.

### 4. Atomic Snapshot Publishing & Monotonicity Guard
- Writes all output files into a temporary staging directory under a `.prox-lock` lockfile before atomically swapping into `results/`, preventing partial reads or corrupted directories.
- In CI, compares `started_at_utc` against the currently published `results/manifest.json` so delayed runs never overwrite a newer snapshot.

### 5. Standalone GitHub Actions Scheduling
- Runs completely self-contained inside GitHub Actions on a native 15-minute `schedule` cron without needing external cron services, Cloudflare Workers, or Personal Access Tokens (PATs).
- Uses least-privilege job permissions (`contents: read` for collection, `contents: write` only for publishing) and SHA-pinned GitHub Actions.

---

## Output & Snapshot Structure

| Output Path | Format | Contents |
| --- | --- | --- |
| [`results/all.txt`](results/all.txt) | Plain Text | Complete deduplicated list (`protocol://IP:port`, one per line) |
| [`results/protocols/`](results/protocols) | Plain Text | Per-protocol lists (`http.txt`, `https.txt`, `socks4.txt`, `socks4a.txt`, `socks5.txt`, `socks5h.txt`) |
| [`results/countries/`](results/countries) | Plain Text | Per-country directories (`results/countries/<CC>/all.txt` and `<protocol>.txt`) |
| [`results/proxies.json`](results/proxies.json) | JSON | Structured array of `{"proxy", "protocol", "country"}` objects |
| [`results/manifest.json`](results/manifest.json) | JSON | Run timestamps, endpoint counts, per-country totals, and per-feed health/error report |

---

---

## Desktop GUI (`proxypulse_gui.py`)

**ProxyPulse** also ships with a native desktop proxy switcher (`proxypulse_gui.py`) styled in the **Ink Obsidian & Royal Blue** design system with a centered **Hero Connect Orb**:

- **One-Click Connect Orb:** Automatically selects and connects through a healthy proxy from the live `results/` snapshot (filtered by protocol and ISO country).
- **Protocol & Country Filtering:** Switch cleanly between `HTTP`, `HTTPS`, `SOCKS4`, `SOCKS4a`, `SOCKS5`, and `SOCKS5h` across any available exit country.
- **Built-in Latency & IP Tester:** Verifies live proxy reachability before routing and displays real-time diagnostic logs.
- **Automated Desktop Builds:** Packaged via [`.github/workflows/release.yml`](.github/workflows/release.yml) into standalone Windows/Linux release binaries on every tagged release.

```bash
python3 proxypulse_gui.py
```

## Repository Structure

```text
ProxyPulse/
├── .github/
│   ├── assets/
│   │   └── proxypulse-banner.webp   # Official Obsidian README hero banner
│   └── workflows/
│       ├── proxies.yml              # Standalone 15-minute scheduled & manual CI pipeline
│       └── release.yml              # Automated desktop GUI build & GitHub Release workflow
├── branding/
│   ├── proxypulse-256.png           # Official brand icon (256x256)
│   └── proxypulse-512.png           # High-DPI brand icon (512x512)
├── prox.py                          # Main concurrent fetcher, validator, geo-classifier & publisher
├── proxypulse_gui.py                # Ink Obsidian & Royal Blue desktop GUI with Hero Connect Orb
├── proxy_sources.py                 # HTML table & static de-obfuscation parser module
├── sources.json                     # 133 publishers & 399 HTTPS feed definitions
├── .gitignore                       # Python cache & temporary lock exclusions
└── README.md                        # Project documentation
```

---

## Usage & Local Development

### Prerequisites
- **Python 3.10+** (standard library only — zero external packages)
- **`curl`** available on `PATH`

### Collect All Proxies (Full Snapshot)
```bash
python3 prox.py --output results
```

### Collect with an Output Cap (Fast Local Test)
```bash
python3 prox.py --output results --limit 500
```

### Use a Local DB-IP Country Lite File
```bash
python3 prox.py --output results --country-db dbip-country-lite.csv.gz
```

### Validate Sources & Python Syntax
```bash
python3 -m py_compile prox.py proxy_sources.py
python3 -c "from pathlib import Path; import prox; print(len(prox.load_feeds(Path('sources.json'))), 'feeds validated')"
```

---

## Automated CI & Scheduling

The workflow [`.github/workflows/proxies.yml`](.github/workflows/proxies.yml) runs automatically every **15 minutes** (`*/15 * * * *`), on relevant pushes to `main`, or on-demand via **Actions → Collect Proxies · Every 15 Minutes → Run workflow**:

| Stage | Job | Permissions | Role |
| --- | --- | --- | --- |
| **1** | **Collect & Classify Proxies** | `contents: read` | Sparse-checkouts collector scripts, fetches all 399 feeds, writes a Markdown run summary, and uploads the `proxy-results` artifact |
| **2** | **Publish Snapshot to Repository** | `contents: write` | Downloads the verified artifact, enforces timestamp monotonicity, syncs `results/` via `rsync --delete`, and commits changes to `main` |

> **Note:** All proxies are collected and published directly from upstream feeds without active connectivity testing (`collection_mode: "grabber"`). GitHub Actions may introduce slight jitter on 15-minute `schedule` triggers during peak load, and may pause scheduled workflows after 60 days of repository inactivity (re-enable anytime from the **Actions** tab).

---

## Attribution & License

- **GeoIP Data:** Country classification uses [DB-IP Country Lite](https://db-ip.com/db/lite.php), licensed under **CC BY 4.0**. Country code `ZZ` denotes an unmapped or unknown region.
