// Step 1 — fetch: RSS/Atom feeds -> articles (upsert by url, idempotent).
// Same contract as production `fetch`: re-running never duplicates rows, so
// two ingesters (e.g. old VPS + new Azure during migration) can overlap safely.
import { XMLParser } from 'fast-xml-parser';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import feedsJson from '../feeds.json' with { type: 'json' };
import { config } from '../lib/config.js';
import { db } from '../lib/db.js';
import { log } from '../lib/log.js';
import { domainOf, mapLimit, stripHtml } from '../lib/text.js';

export interface Feed { url: string; outlet: string }
export interface Item { url: string; title: string; summary: string; publishedAt: Date | null }

const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', textNodeName: '#text' });
const txt = (v: unknown): string =>
  typeof v === 'string' ? v : typeof v === 'number' ? String(v) : v && typeof v === 'object' && '#text' in v ? String((v as Record<string, unknown>)['#text']) : '';
const arr = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

export function parseFeed(xml: string): Item[] {
  const doc = parser.parse(xml);
  const rssItems = arr(doc?.rss?.channel?.item ?? doc?.['rdf:RDF']?.item);
  const atomEntries = arr(doc?.feed?.entry);
  const items: Item[] = [];
  for (const it of rssItems) {
    const url = txt(it.link) || txt(it.guid);
    const title = stripHtml(txt(it.title));
    if (!url || !title) continue;
    const d = txt(it.pubDate) || txt(it['dc:date']);
    items.push({ url: url.trim(), title, summary: stripHtml(txt(it.description)).slice(0, 600), publishedAt: d ? new Date(d) : null });
  }
  for (const e of atomEntries) {
    const links = arr(e.link) as Array<Record<string, string>>;
    const url = (links.find(l => !l['@_rel'] || l['@_rel'] === 'alternate')?.['@_href'] ?? '').trim();
    const title = stripHtml(txt(e.title));
    if (!url || !title) continue;
    const d = txt(e.published) || txt(e.updated);
    items.push({ url, title, summary: stripHtml(txt(e.summary) || txt(e.content)).slice(0, 600), publishedAt: d ? new Date(d) : null });
  }
  return items.filter(i => !i.publishedAt || !Number.isNaN(i.publishedAt.getTime()));
}

async function load(feed: Feed): Promise<string> {
  if (config.feeds.fixtureDir) {
    const file = path.join(config.feeds.fixtureDir, `${domainOf(feed.url)}.xml`);
    return readFile(file, 'utf8');
  }
  const res = await fetch(feed.url, {
    signal: AbortSignal.timeout(config.feeds.timeoutMs),
    headers: { 'user-agent': 'PrismaBot/1.0 (+https://prismaworldwide.com)', accept: 'application/rss+xml, application/xml, text/xml, */*' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

export async function runFetch(feeds: Feed[] = feedsJson as Feed[]) {
  let ok = 0, failed = 0, inserted = 0, seen = 0;
  await mapLimit(feeds, config.feeds.concurrency, async feed => {
    try {
      const items = parseFeed(await load(feed)).slice(0, config.feeds.maxPerFeed);
      const domain = domainOf(feed.url);
      await db().query('insert into sources(domain, name) values ($1,$2) on conflict (domain) do nothing', [domain, feed.outlet]);
      for (const it of items) {
        seen++;
        const itemDomain = domainOf(it.url) || domain;
        if (itemDomain !== domain) {
          await db().query('insert into sources(domain, name) values ($1,$2) on conflict (domain) do nothing', [itemDomain, feed.outlet]);
        }
        const r = await db().query(
          `insert into articles(url, domain, title, summary, published_at) values ($1,$2,$3,$4,$5)
           on conflict (url) do nothing`,
          [it.url, itemDomain, it.title, it.summary, it.publishedAt]);
        inserted += r.rowCount ?? 0;
      }
      ok++;
    } catch (e) {
      failed++;
      log('warn', 'feed failed', { feed: feed.url, error: e instanceof Error ? e.message : String(e) });
    }
  });
  return { feeds: feeds.length, ok, failed, seen, inserted };
}
