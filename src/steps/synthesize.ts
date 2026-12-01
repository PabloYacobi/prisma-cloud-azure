// Step 5 — synthesize: write a short neutral summary of a story where every
// sentence is attributed to the articles that support it (`source_ids`), the
// core idea of Prisma ("oraciones" with per-sentence attribution).
//
// Backend: any OpenAI-compatible endpoint (Azure OpenAI in production). Without
// an API key it falls back to an extractive summary (no cost) so the pipeline
// still runs end to end — useful for demos and CI.
import { config } from '../lib/config.js';
import { db } from '../lib/db.js';
import { log } from '../lib/log.js';
import { SpendBrake, SpendCapReached } from '../lib/spend.js';
import { slugify, tokens } from '../lib/text.js';

interface Art { id: number; domain: string; name: string; title: string; summary: string | null }
interface Sentence { text: string; source_ids: number[] }

async function loadStory(storyId: number) {
  const { rows } = await db().query<Art>(
    `select a.id, a.domain, s.name, a.title, a.summary from articles a join sources s using (domain)
      where a.story_id = $1 order by a.published_at nulls last, a.id limit 40`, [storyId]);
  // one article per outlet: the first one we saw
  const byDomain = new Map<string, Art>();
  for (const r of rows) if (!byDomain.has(r.domain)) byDomain.set(r.domain, r);
  return [...byDomain.values()];
}

export function extractive(arts: Art[], maxSentences = 4): { headline: string; sentences: Sentence[] } {
  // Score each article's lead by how many of its words other outlets also use
  // (consensus), then keep the top leads, each attributed to every outlet that
  // shares most of its key terms.
  const toks = arts.map(a => new Set(tokens(`${a.title} ${a.summary ?? ''}`)));
  const scored = arts.map((a, i) => {
    let s = 0;
    for (const t of toks[i]) for (let j = 0; j < arts.length; j++) if (j !== i && toks[j].has(t)) s++;
    return { a, i, s: s / Math.max(1, toks[i].size) };
  }).sort((x, y) => y.s - x.s);
  const headline = scored[0]?.a.title ?? '';
  const sentences: Sentence[] = [];
  const used = new Set<string>();
  for (const { a, i } of scored) {
    const raw = (a.summary && a.summary.length > 40 ? a.summary : a.title).split(/(?<=[.!?])\s+/)[0].trim();
    const key = tokens(raw).slice(0, 5).join(' ');
    if (!raw || used.has(key)) continue;
    used.add(key);
    const support = arts.filter((_, j) => {
      if (j === i) return true;
      const inter = [...toks[i]].filter(t => toks[j].has(t)).length;
      return inter / Math.max(1, Math.min(toks[i].size, toks[j].size)) >= 0.35;
    }).map(x => x.id);
    sentences.push({ text: raw.endsWith('.') ? raw : `${raw}.`, source_ids: support });
    if (sentences.length >= maxSentences) break;
  }
  return { headline, sentences };
}

async function llm(arts: Art[], brake: SpendBrake): Promise<{ headline: string; sentences: Sentence[] }> {
  await brake.check();
  const sources = arts.map(a => `[${a.id}] ${a.name}: ${a.title}${a.summary ? ` — ${a.summary}` : ''}`).join('\n');
  const body = {
    model: config.llm.model,
    temperature: 0.2,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content:
        'Eres el redactor de Prisma. Escribe en español neutro, sin adjetivos valorativos y sin tomar partido. ' +
        'Usa SOLO los hechos de las fuentes. Devuelve JSON {"headline": string, "sentences": [{"text": string, "source_ids": number[]}]} ' +
        'con 3-5 frases; cada frase cita los ids de las fuentes que la respaldan. No pongas nombres de medios en el texto.' },
      { role: 'user', content: `Fuentes:\n${sources}` },
    ],
  };
  const res = await fetch(`${config.llm.baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${config.llm.apiKey}`, 'api-key': config.llm.apiKey },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(90_000),
  });
  if (!res.ok) throw new Error(`LLM HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const j = await res.json() as { choices: { message: { content: string } }[]; usage?: { prompt_tokens: number; completion_tokens: number } };
  await brake.record(j.usage?.prompt_tokens ?? 0, j.usage?.completion_tokens ?? 0);
  const parsed = JSON.parse(j.choices[0].message.content) as { headline: string; sentences: Sentence[] };
  const valid = new Set(arts.map(a => a.id));
  // validator: drop sentences without real sources (a sentence must be backed)
  parsed.sentences = parsed.sentences
    .map(s => ({ text: s.text, source_ids: (s.source_ids ?? []).filter(id => valid.has(Number(id))).map(Number) }))
    .filter(s => s.text && s.source_ids.length);
  if (!parsed.sentences.length) throw new Error('LLM returned no attributed sentences');
  return parsed;
}

export async function synthesizeStory(storyId: number, brake: SpendBrake) {
  const arts = await loadStory(storyId);
  if (!arts.length) return { storyId, skipped: 'no articles' };
  let out: { headline: string; sentences: Sentence[] }; let backend: string;
  if (config.llm.apiKey && config.llm.baseUrl) {
    try { out = await llm(arts, brake); backend = `llm:${config.llm.model}`; }
    catch (e) {
      if (e instanceof SpendCapReached) throw e;
      log('warn', 'llm failed, using extractive', { storyId, error: (e as Error).message });
      out = extractive(arts); backend = 'extractive';
    }
  } else { out = extractive(arts); backend = 'extractive'; }

  const c = await db().connect();
  try {
    await c.query('begin');
    await c.query('delete from sentences where story_id=$1', [storyId]);
    for (let i = 0; i < out.sentences.length; i++) {
      await c.query('insert into sentences(story_id, position, text, source_ids) values ($1,$2,$3,$4)',
        [storyId, i, out.sentences[i].text, out.sentences[i].source_ids]);
    }
    await c.query(`update stories set headline=$2, slug=coalesce(slug,$3), synthesized_at=now(), synth_backend=$4, updated_at=now() where id=$1`,
      [storyId, out.headline || arts[0].title, slugify(out.headline || arts[0].title, storyId), backend]);
    await c.query('commit');
  } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
  return { storyId, sentences: out.sentences.length, backend, outlets: arts.length };
}

// Pass-level: synthesize every story with enough outlets that is new or grew.
export async function runSynthesize(brake: SpendBrake) {
  const { rows } = await db().query<{ id: number }>(
    `select id from stories
      where outlet_count >= $1 and (synthesized_at is null or updated_at > synthesized_at + interval '1 minute')
      order by outlet_count desc`, [config.publish.minOutlets]);
  let done = 0, capped = false;
  for (const r of rows) {
    try { await synthesizeStory(r.id, brake); done++; }
    catch (e) { if (e instanceof SpendCapReached) { capped = true; log('warn', 'spend cap', { error: e.message }); break; } throw e; }
  }
  return { candidates: rows.length, synthesized: done, spendCapHit: capped, usd: Number(brake.spentThisRun.toFixed(4)) };
}
