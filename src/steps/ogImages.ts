// Step 2 — og-images: resolve the og:image of new articles ("what's missing").
import { config } from '../lib/config.js';
import { db } from '../lib/db.js';
import { mapLimit } from '../lib/text.js';

const OG_RE = /<meta[^>]+(?:property|name)=["']og:image(?::secure_url)?["'][^>]*content=["']([^"']+)["']|<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["']og:image["']/i;

export function extractOgImage(html: string): string | null {
  const m = html.slice(0, 200_000).match(OG_RE);
  return m ? (m[1] ?? m[2] ?? null) : null;
}

export async function runOgImages() {
  if (!config.og.enabled || config.feeds.fixtureDir) {
    const r = await db().query('update articles set og_scraped_at = now() where og_scraped_at is null');
    return { skipped: true, marked: r.rowCount };
  }
  const { rows } = await db().query<{ id: number; url: string }>(
    'select id, url from articles where og_scraped_at is null order by id desc limit $1', [config.og.limit]);
  let found = 0;
  await mapLimit(rows, config.og.concurrency, async a => {
    let img: string | null = null;
    try {
      const res = await fetch(a.url, { signal: AbortSignal.timeout(config.og.timeoutMs), headers: { 'user-agent': 'PrismaBot/1.0' } });
      if (res.ok) img = extractOgImage(await res.text());
    } catch { /* unreachable article: mark as scraped anyway */ }
    if (img) found++;
    await db().query('update articles set og_image=$2, og_scraped_at=now() where id=$1', [a.id, img]);
  });
  return { checked: rows.length, found };
}
