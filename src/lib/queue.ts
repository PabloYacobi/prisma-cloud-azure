// Work queue for event-driven work (breaking news + paying readers' requests).
// Production on the VPS: a Postgres table (`peticiones_sintesis`) polled by an
// always-on systemd worker (`prisma-al-vuelo.service`, Restart=always).
// Azure: an Azure Storage Queue. Messages are base64-encoded JSON, the format
// the Azure Functions queue trigger expects; the Function
// (src/functions/synthesisRequest.ts) runs once per message, and nothing runs
// while the queue is empty. Senders here: the ingest job's breaking-news
// detector and the API (POST /api/stories/:id/request).
// Local dev / tests: QUEUE_BACKEND=postgres keeps the Postgres table.
import { config } from './config.js';
import { db } from './db.js';

export type QueueMessage =
  | { type: 'story'; storyId: number; requestedBy?: string }
  | { type: 'breaking'; key: string; articleIds: number[] };

interface Received { body: QueueMessage; ack: () => Promise<void> }

export interface Queue {
  send(m: QueueMessage): Promise<void>;
  receive(max: number): Promise<Received[]>;
}

class PgQueue implements Queue {
  async send(m: QueueMessage) {
    await db().query('insert into job_queue(body) values ($1)', [m]);
  }
  async receive(max: number) {
    const r = await db().query<{ id: number; body: QueueMessage }>(
      `update job_queue set taken_at = now()
         where id in (select id from job_queue where taken_at is null order by id limit $1 for update skip locked)
       returning id, body`, [max]);
    return r.rows.map(row => ({ body: row.body, ack: async () => { await db().query('delete from job_queue where id=$1', [row.id]); } }));
  }
}

class AzureStorageQueue implements Queue {
  private client: Promise<import('@azure/storage-queue').QueueClient>;
  constructor() {
    this.client = (async () => {
      const { QueueServiceClient } = await import('@azure/storage-queue');
      const { DefaultAzureCredential } = await import('@azure/identity');
      const cred = new DefaultAzureCredential({ managedIdentityClientId: config.azureClientId || undefined });
      const q = new QueueServiceClient(config.queue.accountUrl, cred).getQueueClient(config.queue.name);
      await q.createIfNotExists();
      return q;
    })();
  }
  async send(m: QueueMessage) {
    const q = await this.client;
    await q.sendMessage(Buffer.from(JSON.stringify(m)).toString('base64'));
  }
  async receive(max: number) {
    const q = await this.client;
    const r = await q.receiveMessages({ numberOfMessages: Math.min(max, 32), visibilityTimeout: 600 });
    return r.receivedMessageItems.map(it => ({
      body: JSON.parse(Buffer.from(it.messageText, 'base64').toString('utf8')) as QueueMessage,
      ack: async () => { await q.deleteMessage(it.messageId, it.popReceipt); },
    }));
  }
}

let q: Queue | undefined;
export function queue(): Queue {
  q ??= config.queue.backend === 'azure' ? new AzureStorageQueue() : new PgQueue();
  return q;
}
