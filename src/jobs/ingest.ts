// INGEST job — every 10 minutes, no AI, no model keys.
// VPS: prisma-ingesta.timer (OnCalendar=*:0/10) -> prisma-ingesta.service -> ingesta.sh
// Azure: Container Apps Job, triggerType=Schedule, cronExpression "*/10 * * * *".
// A step that fails does not stop the next one; the run exits 1 if any failed
// (Container Apps marks the execution Failed and the alert rule fires).
import { LOCKS, withJobLock } from '../lib/db.js';
import { log } from '../lib/log.js';
import { runBreaking } from '../steps/breaking.js';
import { runEmbed } from '../steps/embed.js';
import { runFetch } from '../steps/fetch.js';
import { runOgImages } from '../steps/ogImages.js';
import { finishRun, startRun, step } from './run.js';

export async function ingestJob(): Promise<boolean> {
  const locked = await withJobLock(LOCKS.ingest, async () => {
    const runId = await startRun('ingest');
    const report = {
      fetch: await step('fetch', runFetch),
      ogImages: await step('og-images', runOgImages),
      embed: await step('embed', runEmbed),
      breaking: await step('breaking', runBreaking),
    };
    return finishRun(runId, report);
  });
  if (locked.skipped) { log('info', 'skipped: another ingest is running'); return true; }
  return locked.value;
}
