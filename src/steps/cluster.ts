// Step 4 — cluster: group articles about the same event into a story.
// Production uses an event-fingerprint engine + an LLM judge; this rebuild uses
// the earlier cosine engine (clusterV2): assign each unclustered article to the
// most similar open story centroid above a per-model threshold, else open a new
// story. Centroids are running means, re-normalized.
import { config } from '../lib/config.js';
import { db } from '../lib/db.js';
import { cosine } from '../lib/text.js';

interface Open { id: number; centroid: number[]; n: number }

export async function runCluster() {
  const model = config.embed.backend;
  const threshold = config.cluster.threshold[model];
  const win = config.cluster.windowHours;

  const stories = (await db().query<{ id: number; centroid: number[]; n: string }>(
    `select s.id, s.centroid, count(a.id) as n from stories s left join articles a on a.story_id = s.id
      where s.embed_model = $1 and s.updated_at > now() - make_interval(hours => $2)
      group by s.id`, [model, win])).rows.map<Open>(r => ({ id: r.id, centroid: r.centroid, n: Number(r.n) }));

  const { rows: arts } = await db().query<{ id: number; title: string; embedding: number[] }>(
    `select id, title, embedding from articles
      where story_id is null and embedding is not null and embed_model = $1
        and created_at > now() - make_interval(hours => $2)
      order by id`, [model, win]);

  let assigned = 0, created = 0;
  const touched = new Set<number>();
  for (const a of arts) {
    let best: Open | undefined; let bestSim = -1;
    for (const s of stories) {
      const sim = cosine(a.embedding, s.centroid);
      if (sim > bestSim) { bestSim = sim; best = s; }
    }
    if (best && bestSim >= threshold) {
      best.centroid = best.centroid.map((x, i) => (x * best!.n + a.embedding[i]) / (best!.n + 1));
      const norm = Math.sqrt(best.centroid.reduce((s, x) => s + x * x, 0)) || 1;
      best.centroid = best.centroid.map(x => x / norm);
      best.n++;
      await db().query('update articles set story_id=$2 where id=$1', [a.id, best.id]);
      touched.add(best.id);
      assigned++;
    } else {
      const r = await db().query<{ id: number }>(
        'insert into stories(headline, centroid, embed_model) values ($1,$2,$3) returning id', [a.title, a.embedding, model]);
      const s: Open = { id: r.rows[0].id, centroid: a.embedding, n: 1 };
      stories.push(s);
      await db().query('update articles set story_id=$2 where id=$1', [a.id, s.id]);
      touched.add(s.id);
      created++;
    }
  }
  for (const s of stories.filter(s => touched.has(s.id))) {
    await db().query(
      `update stories set centroid=$2, updated_at=now(),
              outlet_count=(select count(distinct domain) from articles where story_id=$1)
        where id=$1`, [s.id, s.centroid]);
  }
  return { articles: arts.length, assigned, newStories: created, storiesTouched: touched.size, threshold, model };
}
