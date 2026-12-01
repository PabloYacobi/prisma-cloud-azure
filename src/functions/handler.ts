// The body of the Azure Function, kept apart from the trigger registration
// (synthesisRequest.ts) so tests can call it without the Functions host.
import type { InvocationContext } from '@azure/functions';
import { migrate } from '../lib/db.js';
import { setLogContext } from '../lib/log.js';
import { config } from '../lib/config.js';
import type { QueueMessage } from '../lib/queue.js';
import { asQueueMessage, processRequest } from '../jobs/onDemand.js';

/**
 * Messages are written by src/lib/queue.ts as base64-encoded JSON. The Functions
 * queue extension (messageEncoding "base64", the default) decodes the base64 and,
 * because the text is JSON, the Node.js worker hands us an object. We also accept
 * a JSON string or a still-base64 string, so the handler works whatever the host
 * settings are.
 */
export function decodeQueueItem(item: unknown): QueueMessage {
  if (typeof item === 'string') {
    const s = item.trim();
    const text = s.startsWith('{') ? s : Buffer.from(s, 'base64').toString('utf8');
    return asQueueMessage(JSON.parse(text));
  }
  return asQueueMessage(item);
}

// The ingest job applies migrations every 10 minutes; this only covers a
// Function that wakes up first on a brand-new database. Once per instance.
let migrated: Promise<void> | undefined;

export async function synthesisRequestHandler(item: unknown, context: InvocationContext) {
  const body = decodeQueueItem(item);
  const meta = context.triggerMetadata ?? {};
  setLogContext({ job: 'on-demand-fn', host: config.host, invocationId: context.invocationId });
  context.log(`synthesis request: type=${body.type} messageId=${meta.id ?? '-'} dequeueCount=${meta.dequeueCount ?? '-'}`);
  migrated ??= migrate().catch(e => { migrated = undefined; throw e; });
  await migrated;
  // Throws on failure -> the host retries the message (maxDequeueCount in host.json),
  // then moves it to `synthesis-requests-poison`.
  const r = await processRequest(body, 'on-demand-fn');
  context.log(`run ${r.runId} finished green: ${JSON.stringify(r.handled)}`);
  return r;
}
