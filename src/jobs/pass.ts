// PASS job — the AI pass, every 6 hours (00, 06, 12, 18 UTC).
// VPS: prisma-pasada.timer -> prisma-pasada.service -> pasada.sh (TimeoutStartSec=5h45min)
// Azure: Container Apps Job, cronExpression "0 */6 * * *", replicaTimeout 20700 s,
// parallelism 1, so a slow pass can never overlap the next one.
import { LOCKS, withJobLock } from '../lib/db.js';
import { log } from '../lib/log.js';
import { SpendBrake } from '../lib/spend.js';
import { runCluster } from '../steps/cluster.js';
import { runPublish } from '../steps/publish.js';
import { runSynthesize } from '../steps/synthesize.js';
import { finishRun, startRun, step } from './run.js';

export async function passJob(): Promise<boolean> {
  const locked = await withJobLock(LOCKS.pass, async () => {
    const runId = await startRun('pass');
    const brake = new SpendBrake(runId);
    const cluster = await step('cluster', runCluster);
    const synthesize = await step('synthesize', () => runSynthesize(brake));
    const publish = await step('publish', runPublish);
    return finishRun(runId, { cluster, synthesize, publish });
  });
  if (locked.skipped) { log('info', 'skipped: a pass is already running'); return true; }
  return locked.value;
}
