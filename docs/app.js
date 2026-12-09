(() => {
  'use strict';

  const OWNER = 'TernuxPJ';
  const REPO = 'ProxyPulse';
  const BRANCH = 'main';
  const MIRRORS = [
    `https://raw.githubusercontent.com/${OWNER}/${REPO}/${BRANCH}/results`,
    `https://cdn.jsdelivr.net/gh/${OWNER}/${REPO}@${BRANCH}/results`,
    './results',
  ];
  const PAGE_SIZE = 100;

  const regionNames = typeof Intl !== 'undefined' && Intl.DisplayNames
    ? new Intl.DisplayNames(['en'], { type: 'region' })
    : null;

  const state = {
    manifest: null,
    activeBase: MIRRORS[0],
    countries: [],
    selectedCountry: null,
    selectedProtocol: 'all',
    countryQuery: '',
    countrySort: 'count',
    proxyQuery: '',
    rawProxies: [],
    filteredProxies: [],
    page: 1,
    currentRawUrl: '',
    loadingProxies: false,
    cache: new Map(),
  };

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

  async function fetchWithTimeout(url, timeoutMs = 6000) {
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
      state.activeBase,
      ...MIRRORS.filter((m) => m !== state.activeBase),
    ];
    let lastError = null;
    for (const base of ordered) {
      const url = `${base}/${relativePath}`;
      try {
        const res = await fetchWithTimeout(url, 6000);
        if (res.status === 404) {
          state.activeBase = base;
          return { notFound: true, url, text: '' };
        }
        if (res.ok) {
          state.activeBase = base;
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

    elCountryCountLabel.textContent = `${list.length} of ${state.countries.length} countries`;

    const frag = document.createDocumentFragment();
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

  function renderSelectPrompt() {
    elActiveFlag.dataset.fallback = '';
    elActiveFlag.src = 'flags/zz.svg';
    elActiveTitle.textContent = 'Select a Country';
    elActiveSubtitle.textContent = `Choose any of the ${formatNum(state.countries.length)} countries on the left to load only its proxies.`;
    elPageInfo.textContent = 'No country selected';
    elPrevBtn.disabled = true;
    elNextBtn.disabled = true;
    elCopyRawBtn.disabled = true;
    elCopyListBtn.disabled = true;
    elDownloadBtn.disabled = true;

    const topCountries = [...state.countries]
      .sort((a, b) => b.count - a.count)
      .slice(0, 12);

    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 4;
    td.className = 'table-empty';

    const title = document.createElement('div');
    title.style.marginBottom = '14px';
    title.style.color = 'var(--text)';
    title.style.fontWeight = '600';
    title.textContent = 'Select a country to view its live proxies:';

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

      const txt = document.createElement('span');
      txt.textContent = `${c.name} (${formatNum(c.count)})`;

      chip.append(img, txt);
      chip.addEventListener('click', () => selectCountry(c.code));
      grid.appendChild(chip);
    }

    td.append(title, grid);
    tr.appendChild(td);
    elProxyTableBody.innerHTML = '';
    elProxyTableBody.appendChild(tr);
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

    elActiveFlag.dataset.fallback = '';
    elActiveFlag.src = flagUrl;
    attachFlagFallback(elActiveFlag);
    elActiveTitle.textContent = `${countryLabel} (${state.selectedCountry}) · ${protoLabel}`;
    elActiveSubtitle.textContent = state.loadingProxies
      ? `Loading ${countryLabel} proxies…`
      : `${formatNum(total)} proxies · Showing ${total ? `${formatNum(start + 1)}–${formatNum(end)}` : '0'}`;

    elPageInfo.textContent = `Page ${formatNum(state.page)} of ${formatNum(totalPages)} (${formatNum(total)} proxies)`;
    elPrevBtn.disabled = state.page <= 1 || state.loadingProxies;
    elNextBtn.disabled = state.page >= totalPages || state.loadingProxies;
    elCopyRawBtn.disabled = !state.currentRawUrl;
    elCopyListBtn.disabled = !total || state.loadingProxies;
    elDownloadBtn.disabled = !total || state.loadingProxies;

    elProxyTableBody.innerHTML = '';
    if (state.loadingProxies) {
      elProxyTableBody.innerHTML = `<tr><td colspan="4" class="table-empty">Loading ${countryLabel} proxies…</td></tr>`;
      return;
    }

    if (!slice.length) {
      elProxyTableBody.innerHTML = `<tr><td colspan="4" class="table-empty">No ${protoLabel} proxies found for ${countryLabel}.</td></tr>`;
      return;
    }

    const frag = document.createDocumentFragment();
    for (const line of slice) {
      const sepIdx = line.indexOf('://');
      const scheme = sepIdx > 0 ? line.slice(0, sepIdx) : state.selectedProtocol;

      const tr = document.createElement('tr');

      const tdCountry = document.createElement('td');
      const countryWrap = document.createElement('div');
      countryWrap.className = 'cell-country';
      const img = document.createElement('img');
      img.className = 'flag-sm';
      img.src = flagUrl;
      img.alt = state.selectedCountry;
      attachFlagFallback(img);
      const lbl = document.createElement('span');
      lbl.textContent = state.selectedCountry;
      countryWrap.append(img, lbl);
      tdCountry.appendChild(countryWrap);

      const tdProto = document.createElement('td');
      const tag = document.createElement('span');
      tag.className = 'proto-tag';
      tag.textContent = scheme;
      tdProto.appendChild(tag);

      const tdEnd = document.createElement('td');
      const code = document.createElement('code');
      code.className = 'endpoint-code';
      code.textContent = line;
      tdEnd.appendChild(code);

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

  async function loadCountryProxies() {
    if (!state.selectedCountry) {
      renderSelectPrompt();
      return;
    }

    const relPath = state.selectedProtocol === 'all'
      ? `countries/${state.selectedCountry}/all.txt`
      : `countries/${state.selectedCountry}/${state.selectedProtocol}.txt`;

    state.currentRawUrl = `https://raw.githubusercontent.com/${OWNER}/${REPO}/${BRANCH}/results/${relPath}`;
    state.loadingProxies = true;
    renderProxyTable();

    if (state.cache.has(relPath)) {
      state.rawProxies = state.cache.get(relPath);
      state.loadingProxies = false;
      applyProxyFilter();
      return;
    }

    try {
      const result = await fetchFromMirrors(relPath);
      if (result.notFound) {
        state.rawProxies = [];
        state.cache.set(relPath, []);
      } else {
        const lines = result.text.split(/\r?\n/).filter((l) => l.trim().length > 0);
        state.rawProxies = lines;
        state.cache.set(relPath, lines);
      }
    } catch (err) {
      state.rawProxies = [];
      showToast(`Failed to load ${state.selectedCountry}: ${err.message}`);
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
      loadCountryProxies();
    }
  }

  async function init() {
    attachFlagFallback(elActiveFlag);

    try {
      const result = await fetchFromMirrors('manifest.json');
      const m = JSON.parse(result.text);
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
      renderSelectPrompt();
    } catch (err) {
      elSyncText.textContent = 'Snapshot unavailable';
      elCountryList.innerHTML = `<div class="empty-state">Could not load manifest.json (${err.message}).</div>`;
      elProxyTableBody.innerHTML = '<tr><td colspan="4" class="table-empty">Could not load live snapshot from GitHub.</td></tr>';
    }
  }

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
    const text = state.filteredProxies.slice(0, maxCopy).join('\n');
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
    if (!state.filteredProxies.length || !state.selectedCountry) {
      showToast('No proxies to download');
      return;
    }
    const blob = new Blob([state.filteredProxies.join('\n') + '\n'], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `proxypulse-${state.selectedCountry.toLowerCase()}-${state.selectedProtocol}.txt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(a.href);
    showToast(`Downloaded ${a.download}`);
  });

  init();
})();
