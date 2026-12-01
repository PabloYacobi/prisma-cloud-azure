// Step 6 — sweep / publishGuard: decide what readers can see.
// A story is published only if it has a synthesis, enough distinct outlets
// (raw cluster truth: distinct domains in articles) and every sentence is
// backed by at least one article. Everything else stays 'pending' or 'held'.
import { config } from '../lib/config.js';
import { db } from '../lib/db.js';

export async function runPublish() {
  const r = await db().query<{ status: string; n: string }>(
    `with s as (
       select st.id,
              (select count(distinct domain) from articles a where a.story_id = st.id) as outlets,
              st.synthesized_at is not null as has_synth,
              exists (select 1 from sentences x where x.story_id = st.id and cardinality(x.source_ids) = 0) as unbacked
         from stories st)
     update stories st set
        outlet_count = s.outlets,
        status = case when s.has_synth and not s.unbacked and s.outlets >= $1 then 'published'
                      when s.has_synth then 'held' else 'pending' end
       from s where s.id = st.id
     returning st.status, 1 as n`, [config.publish.minOutlets]);
  const counts: Record<string, number> = {};
  for (const row of r.rows) counts[row.status] = (counts[row.status] ?? 0) + 1;
  return counts;
}
