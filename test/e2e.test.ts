// End-to-end against a real Postgres (local or the docker-compose one):
// ingest (offline fixtures) -> breaking -> on-demand (the Azure Function's
// handler, then the local job) -> pass with a mock OpenAI-compatible LLM ->
// publish. Skips if no database is reachable.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const here = path.dirname(fileURLToPath(import.meta.url));
const base = { host: process.env.PGHOST ?? 'localhost', user: process.env.PGUSER ?? 'postgres', password: process.env.PGPASSWORD ?? 'postgres', port: Number(process.env.PGPORT ?? 5432) };
const DB = 'prisma_e2e';
let llmCalls = 0;
let mock: http.Server;
let available = true;

before(async () => {
  const admin = new pg.Client({ ...base, database: 'postgres' });
  try { await admin.connect(); } catch { available = false; return; }
  await admin.query(`drop database if exists ${DB}`);
  await admin.query(`create database ${DB}`);
  await admin.end();

  // Mock LLM: echoes back sentences citing the first two source ids it sees,
  // plus one bogus id the validator must drop.
  mock = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => (body += c));
    req.on('end', () => {
      llmCalls++;
      const user = JSON.parse(body).messages[1].content as string;
      const ids = [...user.matchAll(/\[(\d+)\]/g)].map(m => Number(m[1]));
      const content = JSON.stringify({ headline: 'Titular neutro', sentences: [
        { text: 'Primera frase con hechos.', source_ids: [ids[0], ids[1]] },
        { text: 'Frase sin respaldo real.', source_ids: [999999] },
      ] });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 1000, completion_tokens: 200 } }));
    });
  }).listen(0);
  await new Promise(r => mock.once('listening', r));
  const port = (mock.address() as { port: number }).port;

  Object.assign(process.env, {
    PGHOST: base.host, PGUSER: base.user, PGPASSWORD: base.password, PGDATABASE: DB,
    FEED_FIXTURE_DIR: path.join(here, 'fixtures'), EMBED_BACKEND: 'hash', QUEUE_BACKEND: 'postgres',
    SYNTH_MIN_OUTLETS: '6', BREAKING_MIN_OUTLETS: '20', BREAKING_NEWS_MODE: 'fire',
    LLM_BASE_URL: `http://127.0.0.1:${port}/v1`, LLM_API_KEY: 'test', LLM_MODEL: 'mock',
  });
});

function fakeContext() {
  const lines: string[] = [];
  return { invocationId: 'test', triggerMetadata: { id: 'm1', dequeueCount: 1 }, lines, log: (...a: unknown[]) => { lines.push(a.join(' ')); } };
}

after(async () => {
  if (!available) return;
  const { closeDb } = await import('../src/lib/db.js');
  await closeDb();
  mock.close();
});

test('full pipeline on Postgres', async t => {
  if (!available) return t.skip('no postgres');
  const { migrate, db } = await import('../src/lib/db.js');
  const { ingestJob } = await import('../src/jobs/ingest.js');
  const { onDemandJob } = await import('../src/jobs/onDemand.js');
  const { passJob } = await import('../src/jobs/pass.js');
  await migrate();
  await migrate(); // idempotent

  assert.equal(await ingestJob(), true);
  const n1 = Number((await db().query('select count(*) n from articles')).rows[0].n);
  assert.ok(n1 > 100, `articles: ${n1}`);
  assert.equal(await ingestJob(), true);
  const n2 = Number((await db().query('select count(*) n from articles')).rows[0].n);
  assert.equal(n2, n1, 'second ingest must not duplicate');

  const queued = Number((await db().query('select count(*) n from job_queue')).rows[0].n);
  assert.equal(queued, 3, 'three breaking events queued');

  // 1) The Azure Function path: take one message off the queue, encode it the
  //    way Azure Storage Queue carries it (base64 JSON) and hand it to the
  //    Function's handler exactly as the Functions host would.
  const { synthesisRequestHandler } = await import('../src/functions/handler.js');
  const { queue } = await import('../src/lib/queue.js');
  const ctx = fakeContext();
  const [first] = await queue().receive(1);
  assert.equal(first.body.type, 'breaking');
  const b64 = Buffer.from(JSON.stringify(first.body)).toString('base64');
  const r = await synthesisRequestHandler(b64, ctx as never);
  await first.ack();
  assert.equal(r.ok, true);
  assert.equal(llmCalls, 1);
  assert.ok(ctx.lines.some(l => l.includes('type=breaking')), 'invocation log names the message type');
  const fnRun = await db().query(`select ok, report from runs where job='on-demand-fn'`);
  assert.equal(fnRun.rowCount, 1);
  assert.equal(fnRun.rows[0].ok, true);

  // 2) The local path (QUEUE_BACKEND=postgres): drains the other two messages.
  assert.equal(await onDemandJob(), true);
  assert.equal(llmCalls, 3);
  assert.equal(Number((await db().query('select count(*) n from job_queue')).rows[0].n), 0);

  // 3) A paying reader's 'story' request, delivered as the host hands JSON over
  //    (already-decoded object). Re-writes an existing story.
  const sid = Number((await db().query(`select story_id from articles where story_id is not null limit 1`)).rows[0].story_id);
  const r2 = await synthesisRequestHandler({ type: 'story', storyId: sid }, fakeContext() as never);
  assert.equal(r2.ok, true);
  assert.equal(llmCalls, 4);

  // 4) A message that fails must throw (so the host retries it, then poisons it)
  //    and leave a red run behind for the alert.
  await assert.rejects(synthesisRequestHandler({ type: 'breaking', key: 'x', articleIds: [987654321] }, fakeContext() as never));
  await assert.rejects(synthesisRequestHandler({ type: 'nonsense' }, fakeContext() as never), /unknown queue message/);
  const red = await db().query(`select count(*) n from runs where job='on-demand-fn' and ok = false`);
  assert.equal(Number(red.rows[0].n), 1);
  await db().query(`delete from runs where job='on-demand-fn' and ok = false`);

  assert.equal(await passJob(), true);
  const pub = await db().query(`select id, outlet_count from stories where status='published'`);
  assert.equal(pub.rowCount, 3);
  for (const s of pub.rows) assert.ok(s.outlet_count >= 6);

  const bad = await db().query(`select count(*) n from sentences where 999999 = any(source_ids) or cardinality(source_ids)=0`);
  assert.equal(Number(bad.rows[0].n), 0, 'validator dropped unbacked sentences');

  const spend = await db().query('select sum(usd) usd from llm_spend');
  assert.ok(Number(spend.rows[0].usd) > 0, 'spend recorded');

  const runs = await db().query('select job, ok from runs order by id');
  assert.ok(runs.rows.every(r => r.ok === true));
});
