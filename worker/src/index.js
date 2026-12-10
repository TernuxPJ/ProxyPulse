/**
 * ProxyPulse Cron Dispatcher & Edge Mirror — Cloudflare Worker
 *
 * 1. Reliably triggers the ProxyPulse GitHub Actions collector every 1 hour
 *    (`0 * * * *`) via the GitHub workflow_dispatch API, bypassing GitHub Actions'
 *    built-in cron scheduler delays and 60-day inactivity pauses.
 * 2. Serves a CORS-enabled, edge-cached mirror of the latest `results/` snapshots
 *    (`/all.txt`, `/proxies.json`, `/manifest.json`, `/protocols/<proto>.txt`,
 *    `/countries/<CC>[/<proto>]`) plus `POST /trigger` for on-demand runs.
 */

const PROTOCOLS = new Set(['http', 'https', 'socks4', 'socks4a', 'socks5', 'socks5h']);
const COUNTRY_RE = /^[A-Z]{2}$/;
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
};

function configFromEnv(env) {
  return {
    token: (env.GH_TOKEN || '').trim(),
    owner: (env.GITHUB_OWNER || 'TernuxPJ').trim(),
    repo: (env.GITHUB_REPO || 'ProxyPulse').trim(),
    workflow: (env.GITHUB_WORKFLOW || 'collect-proxies.yml').trim(),
    ref: (env.GITHUB_REF || 'main').trim(),
    cacheTtl: Math.max(60, Number.parseInt(env.CACHE_TTL_SECONDS || '300', 10) || 300),
  };
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload, null, 2) + '\n', {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS,
    },
  });
}

async function dispatchWorkflow(env, reason) {
  const { token, owner, repo, workflow, ref } = configFromEnv(env);

  if (!token) {
    console.error('[ProxyPulse Cron] Missing GH_TOKEN secret in Worker.');
    return { ok: false, status: 500, error: 'Missing GH_TOKEN secret' };
  }

  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`;
  const payload = JSON.stringify({
    ref,
    inputs: {
      limit: '0',
      publish: 'true',
    },
  });

  let lastStatus = 0;
  let lastBody = '';

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'ProxyPulse-Cron-Worker/1.1',
          'X-GitHub-Api-Version': '2022-11-28',
          'Content-Type': 'application/json',
        },
        body: payload,
      });

      lastStatus = res.status;
      if (res.status === 204 || res.ok) {
        console.log(
          `[ProxyPulse Cron] Dispatched ${owner}/${repo}/${workflow}@${ref} (reason=${reason}, attempt=${attempt})`
        );
        return {
          ok: true,
          status: res.status,
          workflow,
          ref,
          reason,
          dispatchedAtUtc: new Date().toISOString(),
        };
      }

      lastBody = await res.text().catch(() => '');
      console.error(
        `[ProxyPulse Cron] Dispatch failed (status=${res.status}, attempt=${attempt}): ${lastBody.slice(0, 300)}`
      );

      if (res.status < 500 && res.status !== 429) break;
    } catch (err) {
      lastBody = String(err);
      console.error(`[ProxyPulse Cron] Network error (attempt=${attempt}): ${lastBody}`);
    }

    if (attempt < 3) {
      await new Promise((r) => setTimeout(r, attempt * 2000));
    }
  }

  return { ok: false, status: lastStatus || 502, error: lastBody.slice(0, 300) };
}

function resolveSnapshotPath(pathname) {
  const clean = pathname.replace(/\/+$/, '') || '/';
  if (clean === '/all' || clean === '/all.txt') {
    return { repoPath: 'results/all.txt', contentType: 'text/plain; charset=utf-8' };
  }
  if (clean === '/proxies.json') {
    return { repoPath: 'results/proxies.json', contentType: 'application/json; charset=utf-8' };
  }
  if (clean === '/manifest.json') {
    return { repoPath: 'results/manifest.json', contentType: 'application/json; charset=utf-8' };
  }

  const protoMatch = clean.match(/^\/protocols\/([a-z0-9]+?)(?:\.txt)?$/i);
  if (protoMatch) {
    const proto = protoMatch[1].toLowerCase();
    if (PROTOCOLS.has(proto)) {
      return { repoPath: `results/protocols/${proto}.txt`, contentType: 'text/plain; charset=utf-8' };
    }
  }

  const countryMatch = clean.match(/^\/countries\/([a-z]{2})(?:\/([a-z0-9]+?)(?:\.txt)?)?$/i);
  if (countryMatch) {
    const cc = countryMatch[1].toUpperCase();
    const proto = (countryMatch[2] || 'all').toLowerCase();
    if (COUNTRY_RE.test(cc) && (proto === 'all' || PROTOCOLS.has(proto))) {
      return { repoPath: `results/countries/${cc}/${proto}.txt`, contentType: 'text/plain; charset=utf-8' };
    }
  }

  return null;
}

async function fetchSnapshotFile(env, repoPath, contentType) {
  const { owner, repo, ref, cacheTtl } = configFromEnv(env);
  const rawUrl = `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(ref)}/${repoPath}`;
  const upstream = await fetch(rawUrl, {
    headers: { 'User-Agent': 'ProxyPulse-Cron-Worker/1.1' },
    cf: { cacheEverything: true, cacheTtl },
  });

  if (!upstream.ok) {
    return jsonResponse(
      {
        ok: false,
        error: upstream.status === 404 ? 'Snapshot file not found' : `Upstream HTTP ${upstream.status}`,
        path: repoPath,
      },
      upstream.status === 404 ? 404 : 502
    );
  }

  return new Response(upstream.body, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Cache-Control': `public, max-age=${cacheTtl}, s-maxage=${cacheTtl}`,
      'X-ProxyPulse-Source': `${owner}/${repo}@${ref}/${repoPath}`,
      ...CORS_HEADERS,
    },
  });
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(dispatchWorkflow(env, `cron:${event.cron || '0 * * * *'}`));
  },

  async fetch(request, env, _ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const clean = url.pathname.replace(/\/+$/, '') || '/';
    const { token, owner, repo, workflow, ref } = configFromEnv(env);

    if (request.method === 'POST' && clean === '/trigger') {
      const auth = (request.headers.get('Authorization') || '').trim();
      if (!token || auth !== `Bearer ${token}`) {
        return jsonResponse({ ok: false, error: 'Unauthorized' }, 401);
      }
      const result = await dispatchWorkflow(env, 'http:manual');
      return jsonResponse(result, result.ok ? 200 : 502);
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return jsonResponse({ ok: false, error: 'Method not allowed' }, 405);
    }

    if (clean === '/' || clean === '/health') {
      let latestSnapshot = null;
      try {
        const rawUrl = `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodeURIComponent(ref)}/results/manifest.json`;
        const res = await fetch(rawUrl, {
          headers: { 'User-Agent': 'ProxyPulse-Cron-Worker/1.1' },
          cf: { cacheEverything: true, cacheTtl: 120 },
        });
        if (res.ok) {
          const data = await res.json();
          latestSnapshot = {
            startedAtUtc: data.started_at_utc,
            finishedAtUtc: data.finished_at_utc,
            collectedProxies: data.collected_proxies,
            distinctEndpoints: data.distinct_endpoints,
            countriesCount: data.countries ? Object.keys(data.countries).length : 0,
          };
        }
      } catch {
        latestSnapshot = null;
      }

      return jsonResponse({
        ok: true,
        service: 'proxypulse-cron',
        schedule: '0 * * * *',
        target: `${owner}/${repo}/${workflow}@${ref}`,
        tokenConfigured: Boolean(token),
        latestSnapshot,
        endpoints: {
          all: '/all.txt',
          proxiesJson: '/proxies.json',
          manifest: '/manifest.json',
          protocol: '/protocols/{http|https|socks4|socks4a|socks5|socks5h}.txt',
          countryAll: '/countries/{CC}',
          countryProtocol: '/countries/{CC}/{protocol}',
          trigger: 'POST /trigger',
        },
      });
    }

    const resolved = resolveSnapshotPath(clean);
    if (!resolved) {
      return jsonResponse({ ok: false, error: 'Not found', path: clean }, 404);
    }

    return fetchSnapshotFile(env, resolved.repoPath, resolved.contentType);
  },
};
