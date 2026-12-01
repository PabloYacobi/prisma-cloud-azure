// One JSON object per line on stdout. Container Apps ships stdout to the
// Log Analytics workspace (table ContainerAppConsoleLogs_CL) and the Function
// host ships it to Application Insights (table AppTraces, same workspace),
// which replaces journald + logrotate on the VPS. Query examples in README.md.
type Level = 'info' | 'warn' | 'error';

let ctx: Record<string, unknown> = {};
export const setLogContext = (c: Record<string, unknown>) => { ctx = { ...ctx, ...c }; };

export function log(level: Level, msg: string, fields: Record<string, unknown> = {}) {
  const line = JSON.stringify({ t: new Date().toISOString(), level, msg, ...ctx, ...fields });
  (level === 'error' ? process.stderr : process.stdout).write(line + '\n');
}

export async function timed<T>(step: string, fn: () => Promise<T>): Promise<{ result?: T; ms: number; ok: boolean; error?: string }> {
  const t0 = Date.now();
  log('info', `▶ ${step}`, { step });
  try {
    const result = await fn();
    const ms = Date.now() - t0;
    log('info', `✓ ${step}`, { step, ms, result });
    return { result, ms, ok: true };
  } catch (e) {
    const ms = Date.now() - t0;
    const error = e instanceof Error ? e.message : String(e);
    log('error', `✗ ${step}`, { step, ms, error });
    return { ms, ok: false, error };
  }
}
