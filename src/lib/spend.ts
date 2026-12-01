// Spend brake ("freno de gasto"): hard caps per run and per day on paid LLM
// calls. On the VPS the counter lived in ~/.prisma/gasto/ on one machine; on
// Azure it lives in Postgres so every replica sees the same total.
import { config } from './config.js';
import { db } from './db.js';

export class SpendCapReached extends Error {}

export class SpendBrake {
  private runUsd = 0;
  constructor(private runId: number | null) {}

  async check() {
    const r = await db().query<{ day: string; month: string }>(
      `select coalesce(sum(usd) filter (where day = current_date), 0) as day,
              coalesce(sum(usd), 0) as month
         from llm_spend where day >= date_trunc('month', current_date)`);
    const day = Number(r.rows[0].day);
    const month = Number(r.rows[0].month);
    if (this.runUsd >= config.llm.capPerRunUsd) throw new SpendCapReached(`run cap $${config.llm.capPerRunUsd} reached`);
    if (day >= config.llm.capPerDayUsd) throw new SpendCapReached(`daily cap $${config.llm.capPerDayUsd} reached`);
    if (month >= config.llm.capPerMonthUsd) throw new SpendCapReached(`monthly cap $${config.llm.capPerMonthUsd} reached`);
  }

  async record(tokensIn: number, tokensOut: number) {
    const usd = (tokensIn * config.llm.usdPerMTokIn + tokensOut * config.llm.usdPerMTokOut) / 1e6;
    this.runUsd += usd;
    await db().query('insert into llm_spend(day, run_id, usd, tokens_in, tokens_out) values (current_date,$1,$2,$3,$4)',
      [this.runId, usd, tokensIn, tokensOut]);
    return usd;
  }

  get spentThisRun() { return this.runUsd; }
}
