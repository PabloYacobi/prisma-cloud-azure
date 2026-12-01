// Breaking-news detector (no AI, read-only on articles): runs at the end of
// every ingest. Groups recent unclustered headlines by embedding similarity and
// fires when one event reaches N distinct outlets inside the window.
// On the VPS a systemd .path unit watched a directory for candidate JSON files;
// on Azure the detector drops a message on the Storage Queue and the Azure
// Function (queue trigger) picks it up within seconds.
import { config } from '../lib/config.js';
import { db } from '../lib/db.js';
import { log } from '../lib/log.js';
import { queue } from '../lib/queue.js';
import { cosine } from '../lib/text.js';

interface Row { id: number; domain: string; title: string; embedding: number[] }

export function groupEvents(rows: Row[], threshold: number) {
  const groups: { centroid: number[]; members: Row[] }[] = [];
  for (const r of rows) {
    let best = -1, bi = -1;
    groups.forEach((g, i) => { const s = cosine(r.embedding, g.centroid); if (s > best) { best = s; bi = i; } });
    if (bi >= 0 && best >= threshold) {
      const g = groups[bi]; const n = g.members.length;
      g.centroid = g.centroid.map((x, k) => (x * n + r.embedding[k]) / (n + 1));
      g.members.push(r);
    } else groups.push({ centroid: r.embedding.slice(), members: [r] });
  }
  return groups;
}

export async function runBreaking() {
  if (config.breaking.mode === 'off') return { mode: 'off' };
  const model = config.embed.backend;
  const { rows } = await db().query<Row>(
    `select id, domain, title, embedding from articles
      where story_id is null and embedding is not null and embed_model=$1
        and created_at > now() - make_interval(mins => $2) order by id`, [model, config.breaking.windowMin]);
  const groups = groupEvents(rows, config.cluster.threshold[model]);
  const candidates = groups
    .map(g => ({ g, outlets: new Set(g.members.map(m => m.domain)).size }))
    .filter(x => x.outlets >= config.breaking.minOutlets);
  let fired = 0;
  for (const { g, outlets } of candidates) {
    const key = g.members.map(m => m.id).sort((a, b) => a - b).slice(0, 3).join('-');
    log('info', config.breaking.mode === 'fire' ? 'breaking: fire' : 'breaking: would fire', { headline: g.members[0].title, outlets });
    if (config.breaking.mode !== 'fire') continue;
    const r = await db().query('insert into breaking_fired(key, outlets) values ($1,$2) on conflict (key) do nothing', [key, outlets]);
    if (!r.rowCount) continue;
    await queue().send({ type: 'breaking', key, articleIds: g.members.map(m => m.id) });
    fired++;
  }
  return { headlines: rows.length, candidates: candidates.length, fired, mode: config.breaking.mode };
}
