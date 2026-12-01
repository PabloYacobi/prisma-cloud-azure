import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFeed } from '../src/steps/fetch.js';
import { extractOgImage } from '../src/steps/ogImages.js';
import { hashEmbed } from '../src/lib/embed.js';
import { cosine, domainOf } from '../src/lib/text.js';
import { groupEvents } from '../src/steps/breaking.js';
import { extractive } from '../src/steps/synthesize.js';
import { decodeQueueItem } from '../src/functions/handler.js';

test('parses RSS 2.0 with CDATA and HTML descriptions', () => {
  const xml = `<rss version="2.0"><channel><item><title><![CDATA[Titular &amp; uno]]></title><link>https://www.elpais.com/a</link>
    <description><![CDATA[<p>Resumen <b>uno</b>.</p>]]></description><pubDate>Mon, 30 Nov 2026 10:00:00 GMT</pubDate></item></channel></rss>`;
  const [it] = parseFeed(xml);
  assert.equal(it.url, 'https://www.elpais.com/a');
  assert.equal(it.title, 'Titular & uno');
  assert.equal(it.summary, 'Resumen uno .');
  assert.equal(it.publishedAt?.toISOString(), '2026-11-30T10:00:00.000Z');
});

test('parses Atom entries', () => {
  const xml = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Hola</title><link rel="alternate" href="https://x.com/1"/>
    <updated>2026-11-30T10:00:00Z</updated><summary>S</summary></entry></feed>`;
  const items = parseFeed(xml);
  assert.equal(items.length, 1);
  assert.equal(items[0].url, 'https://x.com/1');
});

test('extracts og:image in either attribute order', () => {
  assert.equal(extractOgImage('<meta property="og:image" content="https://i/1.jpg">'), 'https://i/1.jpg');
  assert.equal(extractOgImage('<meta content="https://i/2.jpg" property="og:image" />'), 'https://i/2.jpg');
  assert.equal(extractOgImage('<html></html>'), null);
});

test('domainOf strips www and lowercases', () => {
  assert.equal(domainOf('https://WWW.ABC.es/x'), 'abc.es');
});

test('hash embeddings: same event closer than unrelated', () => {
  const a = hashEmbed('El BCE baja los tipos de interés al 1,75%');
  const b = hashEmbed('El Banco Central Europeo recorta los tipos de interés');
  const c = hashEmbed('Resultados de la jornada de Liga');
  assert.ok(cosine(a, b) > cosine(a, c));
});

test('breaking detector groups by similarity', () => {
  const rows = [
    { id: 1, domain: 'a.es', title: 'Aviso rojo por lluvias torrenciales en Valencia', embedding: hashEmbed('Aviso rojo por lluvias torrenciales en Valencia') },
    { id: 2, domain: 'b.es', title: 'Valencia en alerta roja por lluvias torrenciales', embedding: hashEmbed('Valencia en alerta roja por lluvias torrenciales') },
    { id: 3, domain: 'c.es', title: 'Horóscopo de hoy', embedding: hashEmbed('Horóscopo de hoy') },
  ];
  const g = groupEvents(rows, 0.5);
  assert.equal(g.length, 2);
  assert.deepEqual(g[0].members.map(m => m.id), [1, 2]);
});

test('extractive synthesis attributes every sentence to at least one article', () => {
  const arts = [
    { id: 1, domain: 'a.es', name: 'A', title: 'El BCE baja los tipos', summary: 'El BCE baja los tipos de interés un cuarto de punto. Más texto.' },
    { id: 2, domain: 'b.es', name: 'B', title: 'El BCE recorta los tipos de interés', summary: 'Lagarde anunció que el BCE recorta los tipos de interés.' },
    { id: 3, domain: 'c.es', name: 'C', title: 'Bajada de tipos del BCE', summary: 'Las hipotecas variables se abaratarán con la bajada de tipos.' },
  ];
  const out = extractive(arts);
  assert.ok(out.sentences.length >= 2);
  for (const s of out.sentences) assert.ok(s.source_ids.length >= 1);
});

test('Function decodes queue messages in every shape the host may deliver', () => {
  const story = { type: 'story', storyId: 42 } as const;
  const breaking = { type: 'breaking', key: '1-2-3', articleIds: [1, 2, 3] } as const;
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64');
  assert.deepEqual(decodeQueueItem(story), story);                    // host already parsed the JSON
  assert.deepEqual(decodeQueueItem(JSON.stringify(breaking)), breaking); // JSON text
  assert.deepEqual(decodeQueueItem(b64(story)), story);              // raw base64, as src/lib/queue.ts sends it
  assert.deepEqual(decodeQueueItem(b64(breaking)), breaking);
  // bigint ids arrive as strings from node-postgres (that is what the detector sends)
  assert.deepEqual(decodeQueueItem(b64({ type: 'breaking', key: 'k', articleIds: ['7', '12'] })), { type: 'breaking', key: 'k', articleIds: [7, 12] });
  assert.throws(() => decodeQueueItem({ type: 'story' }), /unknown queue message/);
  assert.throws(() => decodeQueueItem({ type: 'breaking', articleIds: ['1', 'x'] }), /unknown queue message/);
  assert.throws(() => decodeQueueItem({ type: 'breaking', articleIds: [] }), /unknown queue message/);
  assert.throws(() => decodeQueueItem({ type: 'other', storyId: 1 }), /unknown queue message/);
});
