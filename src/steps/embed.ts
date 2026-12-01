// Step 3 — embed: title vector for every article that doesn't have one.
import { config } from '../lib/config.js';
import { db } from '../lib/db.js';
import { embedTexts } from '../lib/embed.js';

export async function runEmbed() {
  const model = config.embed.backend;
  let done = 0;
  for (;;) {
    if (done >= config.embed.limit) break;
    const { rows } = await db().query<{ id: number; title: string }>(
      'select id, title from articles where embedding is null order by id limit $1', [config.embed.batch]);
    if (!rows.length) break;
    const vecs = await embedTexts(rows.map(r => r.title), model);
    for (let i = 0; i < rows.length; i++) {
      await db().query('update articles set embedding=$2, embed_model=$3 where id=$1', [rows[i].id, vecs[i], model]);
    }
    done += rows.length;
  }
  const pending = await db().query<{ n: string }>('select count(*) as n from articles where embedding is null');
  return { embedded: done, model, pending: Number(pending.rows[0].n) };
}
