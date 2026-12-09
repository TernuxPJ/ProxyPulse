(() => {
  'use strict';

  const OWNER = 'TernuxPJ';
  const REPO = 'ProxyPulse';
  const BRANCH = 'main';
  const RAW_BASE = `https://raw.githubusercontent.com/${OWNER}/${REPO}/${BRANCH}/results`;
  const PAGE_SIZE = 100;

  const regionNames = typeof Intl !== 'undefined' && Intl.DisplayNames
    ? new Intl.DisplayNames(['en'], { type: 'region' })
    : null;

  const state = {
    manifest: null,
    countries: [], // [{ code, name, count }]
    selectedCountry: 'ALL',
    selectedProtocol: 'all',
    countryQuery: '',
    countrySort: 'count',
    proxyQuery: '',
    rawProxies: [],      // strings
    filteredProxies: [], // strings
    page: 1,
    currentRawUrl: `${RAW_BASE}/all.txt`,
    loadingProxies: false,
    cache: new Map(),
  };

  // DOM refs
  const $ = (id) => document.getElementById(id);
  const elStatTotal = $('statTotal');
  const elStatEndpoints = $('statEndpoints');
  const elStatCountries = $('statCountries');
  const elStatFeeds = $('statFeeds');
  const elStatUpdated = $('statUpdated');
  const elSyncText = $('syncText');
  const elCountryCountLabel = $('countryCountLabel');
  const elCountryList = $('countryList');
  const elCountrySearch = $('countrySearch');
  const elCountrySort = $('countrySort');
  const elActiveFlag = $('activeFlag');
  const elActiveTitle = $('activeTitle');
  const elActiveSubtitle = $('activeSubtitle');
  const elProtocolPills = $('protocolPills');
  const elProxySearch = $('proxySearch');
  const elProxyTableBody = $('proxyTableBody');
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
    if (!code || code === 'ALL') return 'All Countries';
    if (code === 'ZZ') return 'Unknown / Global';
    try {
      const label = regionNames ? regionNames.of(code.toUpperCase()) : null;
      return label || code.toUpperCase();
    } catch {
      return code.toUpperCase();
    }
  }

  function flagSrc(code) {
    if (!code || code === 'ALL') return 'flags/zz.svg';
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

  function buildDataUrl(country, proto) {
    if (country === 'ALL') {
      return proto === 'all'
        ? `${RAW_BASE}/all.txt`
        : `${RAW_BASE}/protocols/${proto}.txt`;
    }
    return proto === 'all'
      ? `${RAW_BASE}/countries/${country}/all.txt`
      : `${RAW_BASE}/countries/${country}/${proto}.txt`;
  }

  function renderCountries() {
    const q = state.countryQuery.trim().toLowerCase();
    let list = state.countries.filter((c) => {
      if (!q) return true;
      return c.name.toLowerCase().includes(q) || c.code.toLowerCase().includes(q);
    });

    list.sort((a, b) => {
      if (state.countrySort === 'name') return a.name.localeCompare(b.name);
      return b.count - a.count || a.name.localeCompare(b.name);
    });

    elCountryCountLabel.textContent = `${list.length} of ${state.countries.length} countries`;

    const frag = document.createDocumentFragment();

    // "All Countries" button at top when not searching
    if (!q) {
      const allBtn = document.createElement('button');
      allBtn.type = 'button';
      allBtn.className = `country-item${state.selectedCountry === 'ALL' ? ' active' : ''}`;
      allBtn.innerHTML = `
        <img class="flag-sm" src="flags/zz.svg" alt="All" />
        <span class="country-meta">
          <span class="country-name">All Countries</span>
          <span class="country-code">GLOBAL</span>
        </span>
        <span class="country-count">${formatNum(state.manifest?.collected_proxies || 0)}</span>
      `;
      allBtn.addEventListener('click', () => selectCountry('ALL'));
      frag.appendChild(allBtn);
    }

    for (const c of list) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `country-item${state.selectedCountry === c.code ? ' active' : ''}`;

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

  function applyProxyFilter() {
    const q = state.proxyQuery.trim().toLowerCase();
    if (!q) {
      state.filteredProxies = state.rawProxies;
    } else {
      state.filteredProxies = state.rawProxies.filter((line) => line.toLowerCase().includes(q));
    }
    state.page = 1;
    renderProxyTable();
  }

  function renderProxyTable() {
    const total = state.filteredProxies.length;
    const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    if (state.page > totalPages) state.page = totalPages;

    const start = (state.page - 1) * PAGE_SIZE;
    const end = Math.min(total, start + PAGE_SIZE);
    const slice = state.filteredProxies.slice(start, end);

    const countryLabel = countryName(state.selectedCountry);
    const flagUrl = flagSrc(state.selectedCountry);
    const protoLabel = state.selectedProtocol === 'all' ? 'All Protocols' : state.selectedProtocol.toUpperCase();

    elActiveFlag.dataset.fallback = '';
    elActiveFlag.src = flagUrl;
    attachFlagFallback(elActiveFlag);
    elActiveTitle.textContent = state.selectedCountry === 'ALL'
      ? `All Countries · ${protoLabel}`
      : `${countryLabel} (${state.selectedCountry}) · ${protoLabel}`;
    elActiveSubtitle.textContent = state.loadingProxies
      ? 'Fetching live proxy list from repository…'
      : `${formatNum(total)} proxies matched · Showing ${total ? `${formatNum(start + 1)}–${formatNum(end)}` : '0'}`;

    elPageInfo.textContent = `Page ${formatNum(state.page)} of ${formatNum(totalPages)} (${formatNum(total)} proxies)`;
    elPrevBtn.disabled = state.page <= 1 || state.loadingProxies;
    elNextBtn.disabled = state.page >= totalPages || state.loadingProxies;

    elProxyTableBody.innerHTML = '';
    if (state.loadingProxies) {
      elProxyTableBody.innerHTML = '<tr><td colspan="4" class="table-empty">Loading proxies from repository…</td></tr>';
      return;
    }

    if (!slice.length) {
      elProxyTableBody.innerHTML = '<tr><td colspan="4" class="table-empty">No proxies found for this country/protocol filter.</td></tr>';
      return;
    }

    const frag = document.createDocumentFragment();
    for (const line of slice) {
      const sepIdx = line.indexOf('://');
      const scheme = sepIdx > 0 ? line.slice(0, sepIdx) : state.selectedProtocol;

      const tr = document.createElement('tr');

      // Country cell
      const tdCountry = document.createElement('td');
      const countryWrap = document.createElement('div');
      countryWrap.className = 'cell-country';
      const img = document.createElement('img');
      img.className = 'flag-sm';
      img.src = flagUrl;
      img.alt = state.selectedCountry;
      attachFlagFallback(img);
      const lbl = document.createElement('span');
      lbl.textContent = state.selectedCountry === 'ALL' ? 'Global' : state.selectedCountry;
      countryWrap.append(img, lbl);
      tdCountry.appendChild(countryWrap);

      // Protocol cell
      const tdProto = document.createElement('td');
      const tag = document.createElement('span');
      tag.className = 'proto-tag';
      tag.textContent = scheme;
      tdProto.appendChild(tag);

      // Endpoint cell
      const tdEnd = document.createElement('td');
      const code = document.createElement('code');
      code.className = 'endpoint-code';
      code.textContent = line;
      tdEnd.appendChild(code);

      // Copy button cell
      const tdAct = document.createElement('td');
      tdAct.className = 'col-action';
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn btn-ghost btn-sm';
      copyBtn.textContent = 'Copy';
      copyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(line);
          showToast(`Copied ${line}`);
        } catch {
          showToast('Clipboard copy failed');
        }
      });
      tdAct.appendChild(copyBtn);

      tr.append(tdCountry, tdProto, tdEnd, tdAct);
      frag.appendChild(tr);
    }
    elProxyTableBody.appendChild(frag);
  }

  async function loadProxies() {
    const url = buildDataUrl(state.selectedCountry, state.selectedProtocol);
    state.currentRawUrl = url;
    state.loadingProxies = true;
    renderProxyTable();

    if (state.cache.has(url)) {
      state.rawProxies = state.cache.get(url);
      state.loadingProxies = false;
      applyProxyFilter();
      return;
    }

    try {
      const res = await fetch(url, { cache: 'no-cache' });
      if (res.status === 404) {
        state.rawProxies = [];
        state.cache.set(url, []);
      } else if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      } else {
        const text = await res.text();
        const lines = text.split(/?
/).filter((l) => l.trim().length > 0);
        state.rawProxies = lines;
        state.cache.set(url, lines);
      }
    } catch (err) {
      state.rawProxies = [];
      showToast(`Failed to load list: ${err.message}`);
    } finally {
      state.loadingProxies = false;
      applyProxyFilter();
    }
  }

  function selectCountry(code) {
    state.selectedCountry = code;
    renderCountries();
    loadProxies();
  }

  function selectProtocol(proto) {
    state.selectedProtocol = proto;
    for (const btn of elProtocolPills.querySelectorAll('.pill')) {
      btn.classList.toggle('active', btn.dataset.proto === proto);
    }
    loadProxies();
  }

  async function init() {
    attachFlagFallback(elActiveFlag);

    try {
      const res = await fetch(`${RAW_BASE}/manifest.json`, { cache: 'no-cache' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const m = await res.json();
      state.manifest = m;

      elStatTotal.textContent = formatNum(m.collected_proxies);
      elStatEndpoints.textContent = formatNum(m.distinct_endpoints);
      const countryEntries = Object.entries(m.countries || {});
      elStatCountries.textContent = formatNum(countryEntries.length);

      const sources = Array.isArray(m.sources) ? m.sources : [];
      const healthy = sources.filter((s) => s.status === 'ok').length;
      elStatFeeds.textContent = `${formatNum(healthy)} / ${formatNum(sources.length)}`;
      elStatUpdated.textContent = `Updated ${relativeTime(m.finished_at_utc)}`;
      elSyncText.textContent = `Live · ${relativeTime(m.finished_at_utc)}`;

      state.countries = countryEntries.map(([code, count]) => ({
        code,
        name: countryName(code),
        count,
      }));

      renderCountries();
      // Default to top country (e.g. US) so flags & country proxies shine immediately,
      // or ALL if no countries exist.
      if (state.countries.length) {
        const top = [...state.countries].sort((a, b) => b.count - a.count)[0];
        selectCountry(top.code);
      } else {
        await loadProxies();
      }
    } catch (err) {
      elSyncText.textContent = 'Snapshot unavailable';
      elCountryList.innerHTML = `<div class="empty-state">Could not load manifest.json (${err.message}).</div>`;
      elProxyTableBody.innerHTML = '<tr><td colspan="4" class="table-empty">Could not load live snapshot from GitHub.</td></tr>';
    }
  }

  // Event listeners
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
      renderProxyTable();
    }
  });

  elNextBtn.addEventListener('click', () => {
    const totalPages = Math.max(1, Math.ceil(state.filteredProxies.length / PAGE_SIZE));
    if (state.page < totalPages) {
      state.page += 1;
      renderProxyTable();
    }
  });

  elCopyRawBtn.addEventListener('click', async () => {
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
    const text = state.filteredProxies.slice(0, maxCopy).join('
');
    try {
      await navigator.clipboard.writeText(text);
      showToast(
        state.filteredProxies.length > maxCopy
          ? `Copied first ${formatNum(maxCopy)} proxies (use Download for full list)`
          : `Copied ${formatNum(state.filteredProxies.length)} proxies!`
      );
    } catch {
      showToast('Clipboard copy failed');
    }
  });

  elDownloadBtn.addEventListener('click', () => {
    if (!state.filteredProxies.length) {
      showToast('No proxies to download');
      return;
    }
    const blob = new Blob([state.filteredProxies.join('
') + '
'], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    const cSlug = state.selectedCountry === 'ALL' ? 'all' : state.selectedCountry.toLowerCase();
    a.download = `proxypulse-${cSlug}-${state.selectedProtocol}.txt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(a.href);
    showToast(`Downloaded ${a.download}`);
  });

  init();
})();
