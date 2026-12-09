/**
 * ProxyPulse Cron Dispatcher — Cloudflare Worker
 *
 * Reliably triggers the ProxyPulse GitHub Actions collector every 15 minutes
 * via the GitHub workflow_dispatch API, bypassing GitHub Actions' built-in
 * cron scheduler delays.
 */

async function dispatchWorkflow(env, reason) {
  const token = (env.GH_TOKEN || '').trim();
  const owner = (env.GITHUB_OWNER || 'TernuxPJ').trim();
  const repo = (env.GITHUB_REPO || 'ProxyPulse').trim();
  const workflow = (env.GITHUB_WORKFLOW || 'collect-proxies.yml').trim();
  const ref = (env.GITHUB_REF || 'main').trim();

  if (!token) {
    console.error('[ProxyPulse Cron] Missing GH_TOKEN secret in Worker.');
    return { ok: false, status: 500, error: 'Missing GH_TOKEN secret' };
  }

  const url = `https://api.github.com/repos/${owner}/${repo}/actions/workflows/${workflow}/dispatches`;
  const payload = JSON.stringify({
    ref,
    inputs: {
      limit: '0',
      publish: 'true',
    },
  });

  let lastStatus = 0;
  let lastBody = '';

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'ProxyPulse-Cron-Worker/1.0',
          'X-GitHub-Api-Version': '2022-11-28',
          'Content-Type': 'application/json',
        },
        body: payload,
      });

      lastStatus = res.status;
      if (res.status === 204) {
        console.log(
          `[ProxyPulse Cron] Dispatched ${owner}/${repo}/${workflow}@${ref} (reason=${reason}, attempt=${attempt})`
        );
        return { ok: true, status: 204, workflow, ref, reason };
      }

      lastBody = await res.text().catch(() => '');
      console.error(
        `[ProxyPulse Cron] Dispatch failed (status=${res.status}, attempt=${attempt}): ${lastBody.slice(0, 300)}`
      );

      if (res.status < 500) break;
    } catch (err) {
      lastBody = String(err);
      console.error(`[ProxyPulse Cron] Network error (attempt=${attempt}): ${lastBody}`);
    }

    if (attempt < 2) {
      await new Promise((r) => setTimeout(r, 2000));
    }
  }

  return { ok: false, status: lastStatus || 502, error: lastBody.slice(0, 300) };
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(dispatchWorkflow(env, `cron:${event.cron || '*/15 * * * *'}`));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const owner = (env.GITHUB_OWNER || 'TernuxPJ').trim();
    const repo = (env.GITHUB_REPO || 'ProxyPulse').trim();
    const workflow = (env.GITHUB_WORKFLOW || 'collect-proxies.yml').trim();
    const ref = (env.GITHUB_REF || 'main').trim();

    if (request.method === 'POST' && url.pathname === '/trigger') {
      const auth = (request.headers.get('Authorization') || '').trim();
      const token = (env.GH_TOKEN || '').trim();
      if (!token || auth !== `Bearer ${token}`) {
        return new Response(JSON.stringify({ ok: false, error: 'Unauthorized' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const result = await dispatchWorkflow(env, 'http:manual');
      return new Response(JSON.stringify(result, null, 2), {
        status: result.ok ? 200 : 502,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response(
      JSON.stringify(
        {
          ok: true,
          service: 'proxypulse-cron',
          schedule: '*/15 * * * *',
          target: `${owner}/${repo}/${workflow}@${ref}`,
          tokenConfigured: Boolean((env.GH_TOKEN || '').trim()),
        },
        null,
        2
      ),
      {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }
    );
  },
};
