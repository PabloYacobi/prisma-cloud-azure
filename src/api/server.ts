// Read API + status page, deployed as a Container App with external ingress.
// (The real Prisma web is a Next.js app; this is the small read surface the
// rebuild needs to prove the pipeline works on Azure.)
//   GET /healthz            liveness/readiness probe
//   GET /api/stories        latest published stories, with attributed sentences
//   GET /api/stories/:id    one story
//   GET /api/runs           last job runs with their step report
//   POST /api/stories/:id/request   enqueue on-demand synthesis (Plus flow)
//   GET /                   HTML status page
import http from 'node:http';
import { db } from '../lib/db.js';
import { log } from '../lib/log.js';
import { queue } from '../lib/queue.js';

const json = (res: http.ServerResponse, code: number, body: unknown) => {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};
const esc = (s: string) => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

async function stories(limit = 20, id?: number) {
  const { rows } = await db().query(
    `select s.id, s.slug, s.headline, s.status, s.outlet_count, s.synth_backend, s.synthesized_at,
            coalesce((select json_agg(json_build_object('text', x.text, 'sources',
                (select json_agg(json_build_object('id', a.id, 'outlet', so.name, 'url', a.url))
                   from articles a join sources so using (domain) where a.id = any(x.source_ids)))
                order by x.position) from sentences x where x.story_id = s.id), '[]') as sentences,
            (select a.og_image from articles a where a.story_id = s.id and a.og_image is not null limit 1) as image
       from stories s
      where ${id ? 's.id = $2' : "s.status = 'published'"}
      order by s.outlet_count desc, s.synthesized_at desc nulls last limit $1`, id ? [limit, id] : [limit]);
  return rows;
}

async function runs(limit = 15) {
  const { rows } = await db().query('select id, job, host, started_at, finished_at, ok, report from runs order by id desc limit $1', [limit]);
  return rows;
}

async function page() {
  const [st, rn, counts] = await Promise.all([stories(12), runs(10),
    db().query(`select (select count(*) from articles) as articles, (select count(*) from sources) as outlets,
                       (select count(*) from stories where status='published') as published,
                       (select coalesce(sum(usd),0) from llm_spend where day=current_date) as usd_today`)]);
  const c = counts.rows[0];
  return `<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Prisma · Azure pipeline</title>
<style>body{font:15px/1.5 system-ui,sans-serif;max-width:960px;margin:2rem auto;padding:0 1rem;color:#111}
h1{font-size:1.4rem}.k{display:flex;gap:1rem;flex-wrap:wrap}.k div{border:1px solid #ddd;border-radius:10px;padding:.6rem 1rem}
.k b{display:block;font-size:1.4rem}article{border-top:1px solid #eee;padding:1rem 0}sup{color:#666;font-size:.7rem}
table{border-collapse:collapse;width:100%;font-size:.85rem}td,th{border-bottom:1px solid #eee;padding:.3rem;text-align:left}
.ok{color:#0a7d32}.bad{color:#b00020}</style>
<h1>Prisma — pipeline on Azure Container Apps</h1>
<div class="k"><div><b>${c.articles}</b>articles</div><div><b>${c.outlets}</b>outlets</div><div><b>${c.published}</b>published stories</div><div><b>$${Number(c.usd_today).toFixed(3)}</b>LLM spend today</div></div>
<h2>Latest stories</h2>
${st.map(s => `<article><h3>${esc(s.headline)}</h3><small>${s.outlet_count} outlets · ${esc(s.synth_backend ?? '')}</small>
<p>${(s.sentences as { text: string; sources: { outlet: string; url: string }[] }[]).map(x => `${esc(x.text)} <sup>${(x.sources ?? []).map(o => `<a href="${esc(o.url)}">${esc(o.outlet)}</a>`).join(', ')}</sup>`).join(' ')}</p></article>`).join('') || '<p>No published stories yet.</p>'}
<h2>Job runs</h2><table><tr><th>#</th><th>job</th><th>replica</th><th>started (UTC)</th><th>result</th></tr>
${rn.map(r => `<tr><td>${r.id}</td><td>${r.job}</td><td>${esc(String(r.host ?? ''))}</td><td>${new Date(r.started_at).toISOString().slice(0, 19)}</td><td class="${r.ok ? 'ok' : 'bad'}">${r.ok === null ? 'running' : r.ok ? 'green' : 'red'}</td></tr>`).join('')}</table>`;
}

export function startServer(port = Number(process.env.PORT ?? 8080)) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    try {
      if (url.pathname === '/healthz') { await db().query('select 1'); return json(res, 200, { ok: true }); }
      if (url.pathname === '/api/stories') return json(res, 200, await stories(Math.min(50, Number(url.searchParams.get('limit') ?? 20))));
      const one = url.pathname.match(/^\/api\/stories\/(\d+)$/);
      if (one) { const r = await stories(1, Number(one[1])); return r.length ? json(res, 200, r[0]) : json(res, 404, { error: 'not found' }); }
      const reqm = url.pathname.match(/^\/api\/stories\/(\d+)\/request$/);
      if (reqm && req.method === 'POST') { await queue().send({ type: 'story', storyId: Number(reqm[1]) }); return json(res, 202, { queued: true }); }
      if (url.pathname === '/api/runs') return json(res, 200, await runs());
      if (url.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(await page()); }
      json(res, 404, { error: 'not found' });
    } catch (e) {
      log('error', 'request failed', { path: url.pathname, error: (e as Error).message });
      json(res, 503, { error: 'unavailable' });
    }
  });
  server.listen(port, () => log('info', 'api listening', { port }));
  return server;
}
