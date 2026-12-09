(() => {
  'use strict';

  const OWNER = 'TernuxPJ';
  const REPO = 'ProxyPulse';
  const BRANCH = 'main';
  const MIRRORS = [
    { name: 'Raw GitHub', base: `https://raw.githubusercontent.com/${OWNER}/${REPO}/${BRANCH}/results` },
    { name: 'jsDelivr CDN', base: `https://cdn.jsdelivr.net/gh/${OWNER}/${REPO}@${BRANCH}/results` },
    { name: 'Pages Mirror', base: './results' },
  ];
  const PAGE_SIZE = 50;

  const regionNames = typeof Intl !== 'undefined' && Intl.DisplayNames
    ? new Intl.DisplayNames(['en'], { type: 'region' })
    : null;

  const state = {
    manifest: null,
    activeMirror: MIRRORS[0],
    countries: [],
    selectedCountry: null,
    selectedProtocol: 'all',
    countryQuery: '',
    countrySort: 'count',
    proxyQuery: '',
    rawProxies: [],       // array of { proxy: string, protocol: string, latency_ms?: number }
    filteredProxies: [],
    page: 1,
    currentRawUrl: `https://raw.githubusercontent.com/${OWNER}/${REPO}/${BRANCH}/results/manifest.json`,
    loadingProxies: false,
    cache: new Map(),
  };

  const $ = (id) => document.getElementById(id);
  const elScrollProgress = $('scrollProgress');
  const elMenuToggle = $('menuToggle');
  const elMobileDrawer = $('mobileDrawer');
  const elBackToTop = $('backToTop');
  const elStatTotal = $('statTotal');
  const elStatEndpoints = $('statEndpoints');
  const elStatCountries = $('statCountries');
  const elStatFeeds = $('statFeeds');
  const elStatUpdated = $('statUpdated');
  const elSyncText = $('syncText');
  const elInstallCmdUrl = $('installCmdUrl');
  const elCopyCmdBtn = $('copyCmdBtn');
  const elWbTitle = $('wbTitle');
  const elWbLangPill = $('wbLangPill');
  const elMirrorStatus = $('mirrorStatus');
  const elCountryCountLabel = $('countryCountLabel');
  const elCountryList = $('countryList');
  const elCountrySearch = $('countrySearch');
  const elCountrySort = $('countrySort');
  const elActiveFlag = $('activeFlag');
  const elActiveTitle = $('activeTitle');
  const elActiveSubtitle = $('activeSubtitle');
  const elProtocolPills = $('protocolPills');
  const elProxySearch = $('proxySearch');
  const elProxyStream = $('proxyStream');
  const elPageInfo = $('pageInfo');
  const elPrevBtn = $('prevPageBtn');
  const elNextBtn = $('nextPageBtn');
  const elCopyRawBtn = $('copyRawUrlBtn');
  const elCopyListBtn = $('copyListBtn');
  const elDownloadBtn = $('downloadBtn');
  const elToast = $('toast');

  let toastTimer = null;
  function showToast(msg) {
    elToast.textContent = msg;
    elToast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => elToast.classList.remove('show'), 2200);
  }

  function formatNum(n) {
    return typeof n === 'number' ? n.toLocaleString('en-US') : '—';
  }

  function countryName(code) {
    if (!code) return 'Select a Country';
    if (code === 'ZZ') return 'Unknown / Global';
    try {
      const label = regionNames ? regionNames.of(code.toUpperCase()) : null;
      return label || code.toUpperCase();
    } catch {
      return code.toUpperCase();
    }
  }

  function flagSrc(code) {
    if (!code) return 'flags/zz.svg';
    return `flags/${code.toLowerCase()}.svg`;
  }

  function attachFlagFallback(img) {
    img.onerror = () => {
      if (!img.dataset.fallback) {
        img.dataset.fallback = '1';
        img.src = 'flags/zz.svg';
      }
    };
  }

  function relativeTime(iso) {
    if (!iso) return 'Unknown';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    const diffSec = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
    if (diffSec < 60) return `${diffSec}s ago`;
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h ${diffMin % 60}m ago`;
    return `${Math.floor(diffHr / 24)}d ago`;
  }

  function updateMirrorLabel() {
    elMirrorStatus.innerHTML = `<b>●</b> ${state.activeMirror.name}`;
  }

  async function fetchWithTimeout(url, timeoutMs = 6500) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { cache: 'no-cache', signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchFromMirrors(relativePath) {
    const ordered = [
      state.activeMirror,
      ...MIRRORS.filter((m) => m.base !== state.activeMirror.base),
    ];
    let lastError = null;
    for (const mirror of ordered) {
      const url = `${mirror.base}/${relativePath}`;
      try {
        const res = await fetchWithTimeout(url, 6500);
        if (res.status === 404) {
          state.activeMirror = mirror;
          updateMirrorLabel();
          return { notFound: true, url, text: '' };
        }
        if (res.ok) {
          state.activeMirror = mirror;
          updateMirrorLabel();
          const text = await res.text();
          return { notFound: false, url, text };
        }
        lastError = new Error(`HTTP ${res.status}`);
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError || new Error('All mirrors failed');
  }

  function protoClass(scheme) {
    const s = (scheme || '').toLowerCase();
    if (s === 'http') return 'proto-http';
    if (s === 'https') return 'proto-https';
    if (s === 'socks4' || s === 'socks4a') return 'proto-socks4';
    if (s === 'socks5' || s === 'socks5h') return 'proto-socks5';
    return 'proto-default';
  }

  function latencyClass(ms) {
    if (ms <= 350) return 'lat-fast';
    if (ms <= 950) return 'lat-mid';
    return 'lat-slow';
  }

  function buildEndpointCode(line) {
    const code = document.createElement('code');
    code.className = 'endpoint-code';

    const sepIdx = line.indexOf('://');
    if (sepIdx > 0) {
      const scheme = line.slice(0, sepIdx);
      const rest = line.slice(sepIdx + 3);
      const lastColon = rest.lastIndexOf(':');

      const sScheme = document.createElement('span');
      sScheme.className = 'tok-scheme';
      sScheme.textContent = scheme;

      const sSep = document.createElement('span');
      sSep.className = 'tok-sep';
      sSep.textContent = '://';

      code.append(sScheme, sSep);

      if (lastColon > 0) {
        const sHost = document.createElement('span');
        sHost.className = 'tok-host';
        sHost.textContent = rest.slice(0, lastColon);

        const sColon = document.createElement('span');
        sColon.className = 'tok-sep';
        sColon.textContent = ':';

        const sPort = document.createElement('span');
        sPort.className = 'tok-port';
        sPort.textContent = rest.slice(lastColon + 1);

        code.append(sHost, sColon, sPort);
      } else {
        const sHost = document.createElement('span');
        sHost.className = 'tok-host';
        sHost.textContent = rest;
        code.appendChild(sHost);
      }
    } else {
      code.textContent = line;
    }

    return code;
  }

  function renderCountries() {
    const q = state.countryQuery.trim().toLowerCase();
    const list = state.countries.filter((c) => {
      if (!q) return true;
      return c.name.toLowerCase().includes(q) || c.code.toLowerCase().includes(q);
    });

    list.sort((a, b) => {
      if (state.countrySort === 'name') return a.name.localeCompare(b.name);
      return b.count - a.count || a.name.localeCompare(b.name);
    });

    elCountryCountLabel.textContent = `Countries · ${list.length}/${state.countries.length}`;

    const frag = document.createDocumentFragment();
    for (const c of list) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `wb-file${state.selectedCountry === c.code ? ' active' : ''}`;

      const img = document.createElement('img');
      img.className = 'flag-sm';
      img.loading = 'lazy';
      img.alt = c.code;
      img.src = flagSrc(c.code);
      attachFlagFallback(img);

      const meta = document.createElement('span');
      meta.className = 'country-meta';
      const nm = document.createElement('span');
      nm.className = 'country-name';
      nm.textContent = c.name;
      const cd = document.createElement('span');
      cd.className = 'country-code';
      cd.textContent = c.code;
      meta.append(nm, cd);

      const cnt = document.createElement('span');
      cnt.className = 'country-count';
      cnt.textContent = formatNum(c.count);

      btn.append(img, meta, cnt);
      btn.addEventListener('click', () => selectCountry(c.code));
      frag.appendChild(btn);
    }

    elCountryList.innerHTML = '';
    if (!frag.childNodes.length) {
      elCountryList.innerHTML = '<div class="empty-state">No matching countries found.</div>';
    } else {
      elCountryList.appendChild(frag);
    }
  }

  function renderSelectPrompt() {
    elActiveFlag.dataset.fallback = '';
    elActiveFlag.src = 'flags/zz.svg';
    elActiveTitle.textContent = 'Select a Country';
    elActiveSubtitle.textContent = `Choose any of the ${formatNum(state.countries.length)} countries in the explorer to load its live verified proxies.`;
    elWbTitle.textContent = 'results/manifest.json';
    elWbLangPill.textContent = 'READY';
    elInstallCmdUrl.textContent = `https://raw.githubusercontent.com/${OWNER}/${REPO}/${BRANCH}/results/manifest.json`;
    elPageInfo.textContent = 'No country selected';
    elPrevBtn.disabled = true;
    elNextBtn.disabled = true;
    elCopyRawBtn.disabled = true;
    elCopyListBtn.disabled = true;
    elDownloadBtn.disabled = true;

    const topCountries = [...state.countries]
      .sort((a, b) => b.count - a.count)
      .slice(0, 12);

    const wrap = document.createElement('div');
    wrap.className = 'editor-welcome';

    const h4 = document.createElement('h4');
    h4.textContent = 'Pick a country to stream verified working proxies';
    const p = document.createElement('p');
    p.textContent = 'Every proxy is live-tested end-to-end and sorted fastest-first by response latency.';

    const grid = document.createElement('div');
    grid.className = 'quick-country-grid';

    for (const c of topCountries) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'quick-country-chip';

      const img = document.createElement('img');
      img.className = 'flag-sm';
      img.src = flagSrc(c.code);
      img.alt = c.code;
      attachFlagFallback(img);

      const nm = document.createElement('span');
      nm.textContent = c.name;

      const cnt = document.createElement('span');
      cnt.className = 'chip-cnt';
      cnt.textContent = formatNum(c.count);

      chip.append(img, nm, cnt);
      chip.addEventListener('click', () => selectCountry(c.code));
      grid.appendChild(chip);
    }

    wrap.append(h4, p, grid);
    elProxyStream.innerHTML = '';
    elProxyStream.appendChild(wrap);
  }

  function applyProxyFilter() {
    const q = state.proxyQuery.trim().toLowerCase();
    const proto = state.selectedProtocol;
    state.filteredProxies = state.rawProxies.filter((item) => {
      if (proto !== 'all' && item.protocol !== proto) return false;
      if (q && !item.proxy.toLowerCase().includes(q)) return false;
      return true;
    });
    state.page = 1;
    renderProxyStream();
  }

  function renderProxyStream() {
    if (!state.selectedCountry) {
      renderSelectPrompt();
      return;
    }

    const total = state.filteredProxies.length;
    const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    if (state.page > totalPages) state.page = totalPages;

    const start = (state.page - 1) * PAGE_SIZE;
    const end = Math.min(total, start + PAGE_SIZE);
    const slice = state.filteredProxies.slice(start, end);

    const countryLabel = countryName(state.selectedCountry);
    const flagUrl = flagSrc(state.selectedCountry);
    const protoLabel = state.selectedProtocol === 'all' ? 'All Protocols' : state.selectedProtocol.toUpperCase();
    const relPath = state.selectedProtocol === 'all'
      ? `countries/${state.selectedCountry}/all.txt`
      : `countries/${state.selectedCountry}/${state.selectedProtocol}.txt`;

    state.currentRawUrl = `https://raw.githubusercontent.com/${OWNER}/${REPO}/${BRANCH}/results/${relPath}`;

    elActiveFlag.dataset.fallback = '';
    elActiveFlag.src = flagUrl;
    attachFlagFallback(elActiveFlag);
    elActiveTitle.textContent = `${countryLabel} (${state.selectedCountry}) · ${protoLabel}`;
    elActiveSubtitle.textContent = state.loadingProxies
      ? `Loading ${countryLabel} proxies…`
      : `${formatNum(total)} working proxies · Showing ${total ? `${formatNum(start + 1)}–${formatNum(end)}` : '0'}`;

    elWbTitle.textContent = `results/${relPath}`;
    elWbLangPill.textContent = state.loadingProxies ? 'SYNCING' : `${formatNum(total)} LIVE`;
    elInstallCmdUrl.textContent = state.currentRawUrl;

    elPageInfo.textContent = `Page ${formatNum(state.page)} / ${formatNum(totalPages)} · ${formatNum(total)} proxies`;
    elPrevBtn.disabled = state.page <= 1 || state.loadingProxies;
    elNextBtn.disabled = state.page >= totalPages || state.loadingProxies;
    elCopyRawBtn.disabled = !state.currentRawUrl;
    elCopyListBtn.disabled = !total || state.loadingProxies;
    elDownloadBtn.disabled = !total || state.loadingProxies;

    elProxyStream.innerHTML = '';
    if (state.loadingProxies) {
      elProxyStream.innerHTML = `<div class="empty-state">Loading ${countryLabel} proxies…</div>`;
      return;
    }

    if (!slice.length) {
      elProxyStream.innerHTML = `<div class="empty-state">No ${protoLabel} working proxies found for ${countryLabel}.</div>`;
      return;
    }

    const hasLatency = slice.some((item) => typeof item.latency_ms === 'number');
    const frag = document.createDocumentFragment();
    slice.forEach((item, idx) => {
      const line = item.proxy;
      const scheme = item.protocol || 'proxy';

      const row = document.createElement('div');
      row.className = `code-line${hasLatency ? ' has-latency' : ''}`;

      const ln = document.createElement('span');
      ln.className = 'ln';
      ln.textContent = String(start + idx + 1);

      const countryWrap = document.createElement('span');
      countryWrap.className = 'cell-country';
      const img = document.createElement('img');
      img.className = 'flag-sm';
      img.src = flagUrl;
      img.alt = state.selectedCountry;
      attachFlagFallback(img);
      const lbl = document.createElement('span');
      lbl.textContent = state.selectedCountry;
      countryWrap.append(img, lbl);

      const proto = document.createElement('span');
      proto.className = `proto-chip ${protoClass(scheme)}`;
      proto.textContent = scheme;

      const endpoint = buildEndpointCode(line);

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn btn-ghost xs';
      copyBtn.textContent = 'Copy';
      copyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(line);
          showToast(`Copied ${line}`);
        } catch {
          showToast('Clipboard copy failed');
        }
      });

      if (hasLatency) {
        const lat = document.createElement('span');
        if (typeof item.latency_ms === 'number') {
          lat.className = `latency-chip ${latencyClass(item.latency_ms)}`;
          lat.textContent = `${item.latency_ms} ms`;
        } else {
          lat.className = 'latency-chip';
          lat.textContent = '—';
        }
        row.append(ln, countryWrap, proto, endpoint, lat, copyBtn);
      } else {
        row.append(ln, countryWrap, proto, endpoint, copyBtn);
      }
      frag.appendChild(row);
    });

    elProxyStream.appendChild(frag);
    elProxyStream.scrollTop = 0;
  }

  async function loadCountryProxies() {
    if (!state.selectedCountry) {
      renderSelectPrompt();
      return;
    }

    const cc = state.selectedCountry;
    state.loadingProxies = true;
    renderProxyStream();

    if (state.cache.has(cc)) {
      state.rawProxies = state.cache.get(cc);
      state.loadingProxies = false;
      applyProxyFilter();
      return;
    }

    try {
      // Prefer per-country meta.json (includes verified latency_ms), fallback to all.txt
      const metaRes = await fetchFromMirrors(`countries/${cc}/meta.json`);
      if (!metaRes.notFound && metaRes.text.trim()) {
        const rows = JSON.parse(metaRes.text);
        const normalized = Array.isArray(rows)
          ? rows.map((r) => ({
              proxy: r.proxy,
              protocol: (r.protocol || '').toLowerCase(),
              latency_ms: typeof r.latency_ms === 'number' ? r.latency_ms : null,
            }))
          : [];
        state.rawProxies = normalized;
        state.cache.set(cc, normalized);
      } else {
        const txtRes = await fetchFromMirrors(`countries/${cc}/all.txt`);
        if (txtRes.notFound) {
          state.rawProxies = [];
          state.cache.set(cc, []);
        } else {
          const items = txtRes.text
            .split(/\r?\n/)
            .filter((l) => l.trim().length > 0)
            .map((line) => {
              const sepIdx = line.indexOf('://');
              return {
                proxy: line,
                protocol: sepIdx > 0 ? line.slice(0, sepIdx).toLowerCase() : 'http',
                latency_ms: null,
              };
            });
          state.rawProxies = items;
          state.cache.set(cc, items);
        }
      }
    } catch (err) {
      state.rawProxies = [];
      showToast(`Failed to load ${cc}: ${err.message}`);
    } finally {
      state.loadingProxies = false;
      applyProxyFilter();
    }
  }

  function selectCountry(code) {
    state.selectedCountry = code;
    state.proxyQuery = '';
    elProxySearch.value = '';
    renderCountries();
    loadCountryProxies();
  }

  function selectProtocol(proto) {
    state.selectedProtocol = proto;
    for (const btn of elProtocolPills.querySelectorAll('.pill')) {
      btn.classList.toggle('active', btn.dataset.proto === proto);
    }
    if (state.selectedCountry) {
      applyProxyFilter();
    }
  }

  async function init() {
    attachFlagFallback(elActiveFlag);
    updateMirrorLabel();

    try {
      const result = await fetchFromMirrors('manifest.json');
      const m = JSON.parse(result.text);
      state.manifest = m;

      const isVerified = m.collection_mode === 'verified';
      const countVal = isVerified ? (m.working_proxies ?? m.collected_proxies) : m.collected_proxies;
      elStatTotal.textContent = formatNum(countVal);
      elStatEndpoints.textContent = isVerified && typeof m.median_latency_ms === 'number'
        ? `${formatNum(m.median_latency_ms)} ms`
        : formatNum(m.distinct_endpoints);

      const endpointsLabel = document.querySelector('#stats .bento-card:nth-child(2) .bento-label');
      const endpointsMeta = document.querySelector('#stats .bento-card:nth-child(2) .bento-meta');
      const totalLabel = document.querySelector('#stats .bento-card:nth-child(1) .bento-label');
      if (isVerified) {
        if (totalLabel) totalLabel.textContent = 'Verified Working';
        if (endpointsLabel) endpointsLabel.textContent = 'Median Latency';
        if (endpointsMeta && typeof m.tested_candidates === 'number') {
          const rate = m.tested_candidates ? ((countVal / m.tested_candidates) * 100).toFixed(1) : '0.0';
          endpointsMeta.textContent = `Tested ${formatNum(m.tested_candidates)} (${rate}% pass)`;
        }
      }

      const countryEntries = Object.entries(m.countries || {});
      elStatCountries.textContent = formatNum(countryEntries.length);

      const sources = Array.isArray(m.sources) ? m.sources : [];
      const healthy = sources.filter((s) => s.status === 'ok').length;
      elStatFeeds.textContent = `${formatNum(healthy)} / ${formatNum(sources.length)}`;
      elStatUpdated.textContent = `Updated ${relativeTime(m.finished_at_utc)}`;
      elSyncText.textContent = isVerified
        ? `Verified Live · ${formatNum(countVal)} working proxies · Updated ${relativeTime(m.finished_at_utc)}`
        : `Live · ${formatNum(countVal)} proxies · Updated ${relativeTime(m.finished_at_utc)}`;

      state.countries = countryEntries.map(([code, count]) => ({
        code,
        name: countryName(code),
        count,
      }));

      renderCountries();
      renderSelectPrompt();
    } catch (err) {
      elSyncText.textContent = 'Snapshot unavailable';
      elCountryList.innerHTML = `<div class="empty-state">Could not load manifest.json (${err.message}).</div>`;
      elProxyStream.innerHTML = '<div class="empty-state">Could not load live snapshot from GitHub.</div>';
    }
  }

  window.addEventListener('scroll', () => {
    const doc = document.documentElement;
    const max = doc.scrollHeight - doc.clientHeight;
    const pct = max > 0 ? Math.min(100, (doc.scrollTop / max) * 100) : 0;
    elScrollProgress.style.width = `${pct}%`;
    elBackToTop.classList.toggle('visible', doc.scrollTop > 320);
  }, { passive: true });

  elBackToTop.addEventListener('click', () => {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });

  elMenuToggle.addEventListener('click', () => {
    const open = elMobileDrawer.classList.toggle('open');
    elMenuToggle.setAttribute('aria-expanded', String(open));
  });
  elMobileDrawer.addEventListener('click', (e) => {
    if (e.target.tagName === 'A') {
      elMobileDrawer.classList.remove('open');
      elMenuToggle.setAttribute('aria-expanded', 'false');
    }
  });

  elCopyCmdBtn.addEventListener('click', async () => {
    const cmd = `curl -s ${elInstallCmdUrl.textContent.trim()}`;
    try {
      await navigator.clipboard.writeText(cmd);
      showToast('Copied curl command!');
    } catch {
      showToast('Clipboard copy failed');
    }
  });

  document.querySelectorAll('.copy-snippet').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const txt = btn.dataset.copy || '';
      if (!txt) return;
      try {
        await navigator.clipboard.writeText(txt);
        showToast('Copied command!');
      } catch {
        showToast('Clipboard copy failed');
      }
    });
  });

  elCountrySearch.addEventListener('input', (e) => {
    state.countryQuery = e.target.value;
    renderCountries();
  });

  elCountrySort.addEventListener('change', (e) => {
    state.countrySort = e.target.value;
    renderCountries();
  });

  elProtocolPills.addEventListener('click', (e) => {
    const btn = e.target.closest('.pill');
    if (!btn) return;
    selectProtocol(btn.dataset.proto);
  });

  let searchDebounce = null;
  elProxySearch.addEventListener('input', (e) => {
    state.proxyQuery = e.target.value;
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(applyProxyFilter, 120);
  });

  elPrevBtn.addEventListener('click', () => {
    if (state.page > 1) {
      state.page -= 1;
      renderProxyStream();
    }
  });

  elNextBtn.addEventListener('click', () => {
    const totalPages = Math.max(1, Math.ceil(state.filteredProxies.length / PAGE_SIZE));
    if (state.page < totalPages) {
      state.page += 1;
      renderProxyStream();
    }
  });

  elCopyRawBtn.addEventListener('click', async () => {
    if (!state.currentRawUrl) return;
    try {
      await navigator.clipboard.writeText(state.currentRawUrl);
      showToast('Copied direct Raw GitHub URL!');
    } catch {
      showToast('Clipboard copy failed');
    }
  });

  elCopyListBtn.addEventListener('click', async () => {
    if (!state.filteredProxies.length) {
      showToast('No proxies to copy');
      return;
    }
    const maxCopy = 25000;
    const text = state.filteredProxies.slice(0, maxCopy).map((i) => i.proxy).join('\n');
    try {
      await navigator.clipboard.writeText(text);
      showToast(
        state.filteredProxies.length > maxCopy
          ? `Copied first ${formatNum(maxCopy)} proxies (use Download for full list)`
          : `Copied ${formatNum(state.filteredProxies.length)} working proxies!`
      );
    } catch {
      showToast('Clipboard copy failed');
    }
  });

  elDownloadBtn.addEventListener('click', () => {
    if (!state.filteredProxies.length || !state.selectedCountry) {
      showToast('No proxies to download');
      return;
    }
    const text = state.filteredProxies.map((i) => i.proxy).join('\n') + '\n';
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `proxypulse-${state.selectedCountry.toLowerCase()}-${state.selectedProtocol}-verified.txt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(a.href);
    showToast(`Downloaded ${a.download}`);
  });

  init();
})();
