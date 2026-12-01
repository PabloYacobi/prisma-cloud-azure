// ON-DEMAND work — event-driven synthesis of ONE story per queue message.
//  * 'story'    : a Prisma Plus reader opened a small story nobody has written yet
//  * 'breaking' : the ingest detector found an event spreading fast
// VPS: prisma-al-vuelo.service (Restart=always, polls a Postgres table all day)
//      + prisma-ultima-hora.path (watches a directory).
// Azure: an Azure Function with a queue trigger on `synthesis-requests`
// (src/functions/synthesisRequest.ts). The Functions host delivers one message
// per invocation and calls `processRequest` below; no messages -> no
// invocations -> nothing billed.
// Local dev / tests (QUEUE_BACKEND=postgres): `onDemandJob` drains the
// Postgres `job_queue` table and calls the same `handleMessage` per message.
import { config } from '../lib/config.js';
import { db } from '../lib/db.js';
import { log } from '../lib/log.js';
import { queue, type QueueMessage } from '../lib/queue.js';
import { SpendBrake, SpendCapReached } from '../lib/spend.js';
import { runPublish } from '../steps/publish.js';
import { synthesizeStory } from '../steps/synthesize.js';
import { finishRun, startRun } from './run.js';

async function storyFromBreaking(articleIds: number[]): Promise<number> {
  const { rows } = await db().query<{ id: number; title: string; embedding: number[]; story_id: number | null }>(
    'select id, title, embedding, story_id from articles where id = any($1) order by id', [articleIds]);
  if (!rows.length) throw new Error(`breaking message refers to no known articles (${articleIds.length} ids)`);
  const existing = rows.find(r => r.story_id)?.story_id;
  if (existing) {
    await db().query('update articles set story_id=$2 where id = any($1) and story_id is null', [articleIds, existing]);
    return existing;
  }
  const dim = rows[0].embedding.length;
  const c = new Array<number>(dim).fill(0);
  for (const r of rows) for (let i = 0; i < dim; i++) c[i] += r.embedding[i] / rows.length;
  const s = await db().query<{ id: number }>(
    `insert into stories(headline, centroid, embed_model, status) values ($1,$2,$3,'breaking') returning id`,
    [rows[0].title, c, config.embed.backend]);
  await db().query('update articles set story_id=$2 where id = any($1)', [articleIds, s.rows[0].id]);
  await db().query('update stories set outlet_count=(select count(distinct domain) from articles where story_id=$1) where id=$1', [s.rows[0].id]);
  return s.rows[0].id;
}

// Ids are Postgres bigints, which node-postgres returns as strings, so the
// breaking detector's messages carry ids like "12". Accept both forms.
const toId = (x: unknown) => (typeof x === 'number' || (typeof x === 'string' && /^\d+$/.test(x)) ? Number(x) : NaN);

/** Validates a decoded queue message. Throws on anything that is not one of the two known types. */
export function asQueueMessage(v: unknown): QueueMessage {
  const m = v as Record<string, unknown> | null;
  if (m && m.type === 'story' && Number.isSafeInteger(toId(m.storyId)))
    return { ...m, type: 'story', storyId: toId(m.storyId) } as QueueMessage;
  if (m && m.type === 'breaking' && Array.isArray(m.articleIds) && m.articleIds.length) {
    const ids = m.articleIds.map(toId);
    if (ids.every(Number.isSafeInteger)) return { type: 'breaking', key: String(m.key ?? ''), articleIds: ids };
  }
  throw new Error(`unknown queue message: ${JSON.stringify(v)?.slice(0, 200)}`);
}

/**
 * The per-message logic, shared by the Azure Function and the local job:
 * turn the message into a story id, then write that one story (LLM, spend-capped).
 */
export async function handleMessage(body: QueueMessage, brake: SpendBrake) {
  const storyId = body.type === 'story' ? body.storyId : await storyFromBreaking(body.articleIds);
  return { type: body.type, ...(await synthesizeStory(storyId, brake)) };
}

/**
 * One complete on-demand run for ONE message: run bookkeeping (green/red report
 * in `runs`), the message itself, then publish. This is what the Azure Function
 * calls on every invocation. Throws if the message failed, so the Functions
 * host leaves it on the queue and retries it (then moves it to the poison queue).
 */
export async function processRequest(body: QueueMessage, job = 'on-demand') {
  const runId = await startRun(job);
  const brake = new SpendBrake(runId);
  let handled: unknown;
  let error: string | undefined;
  try {
    handled = await handleMessage(body, brake);
  } catch (e) {
    error = (e as Error).message;
    log('error', 'message failed (left on queue for retry)', { error, type: body.type });
  }
  const publish = await runPublish();
  const ok = await finishRun(runId, { message: { ok: !error, ms: 0, result: handled, error }, publish });
  if (error) throw new Error(`on-demand message failed: ${error}`);
  return { runId, ok, handled, publish };
}

/** Local/dev path (Postgres queue): drain up to `maxMessages` in one run. */
export async function onDemandJob(maxMessages = 16): Promise<boolean> {
  const runId = await startRun('on-demand');
  const brake = new SpendBrake(runId);
  const handled: unknown[] = [];
  let ok = true;
  const msgs = await queue().receive(maxMessages);
  for (const m of msgs) {
    try {
      handled.push(await handleMessage(m.body, brake));
      await m.ack();
    } catch (e) {
      ok = false;
      log('error', 'message failed (left on queue for retry)', { error: (e as Error).message });
      if (e instanceof SpendCapReached) break;
    }
  }
  const publish = await runPublish();
  await finishRun(runId, { messages: { ok, ms: 0, result: { received: msgs.length, handled } }, publish });
  return ok;
}
