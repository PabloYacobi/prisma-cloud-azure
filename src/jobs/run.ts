// Run bookkeeping: one row in `runs` per job execution with a per-step report
// (the "parte de la pasada"): each step green or red, with counts and timings.
import { config } from '../lib/config.js';
import { db } from '../lib/db.js';
import { log, setLogContext, timed } from '../lib/log.js';

export interface StepReport { ok: boolean; ms: number; result?: unknown; error?: string }

export async function startRun(job: string) {
  const r = await db().query<{ id: number }>('insert into runs(job, host) values ($1,$2) returning id', [job, config.host]);
  setLogContext({ job, runId: r.rows[0].id });
  return r.rows[0].id;
}

export async function finishRun(runId: number, report: Record<string, StepReport | unknown>) {
  const ok = Object.values(report).every(s => !(s && typeof s === 'object' && 'ok' in s) || (s as StepReport).ok);
  await db().query('update runs set finished_at=now(), ok=$2, report=$3 where id=$1', [runId, ok, report]);
  log(ok ? 'info' : 'error', ok ? 'run finished: all green' : 'run finished: some steps red', { ok });
  return ok;
}

export const step = timed;
