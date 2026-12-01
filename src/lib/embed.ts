// Title embeddings.
// 'minilm': the same model production uses, Xenova/paraphrase-multilingual-MiniLM-L12-v2,
// run in-process on CPU with ONNX Runtime (no paid API, zero marginal cost).
// The Docker image pre-downloads it at build time so cold starts don't hit Hugging Face.
// 'hash': deterministic hashed bag-of-words, for tests / offline demos.
import { config, type EmbedBackend } from './config.js';
import { tokens } from './text.js';

const HASH_DIM = 256;

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}

export function hashEmbed(text: string): number[] {
  const v = new Array<number>(HASH_DIM).fill(0);
  for (const t of tokens(text)) {
    const stem = t.slice(0, 6); // crude stemming: "elecciones" ~ "eleccion"
    v[fnv1a(stem) % HASH_DIM] += 1;
  }
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  return v.map(x => x / n);
}

let extractor: ((texts: string[], opts: object) => Promise<{ tolist(): number[][] }>) | undefined;

async function minilm(texts: string[]): Promise<number[][]> {
  if (!extractor) {
    const { pipeline, env } = await import('@xenova/transformers');
    if (process.env.TRANSFORMERS_CACHE) env.cacheDir = process.env.TRANSFORMERS_CACHE;
    extractor = (await pipeline('feature-extraction', 'Xenova/paraphrase-multilingual-MiniLM-L12-v2')) as never;
  }
  const out = await extractor!(texts, { pooling: 'mean', normalize: true });
  return out.tolist();
}

export async function embedTexts(texts: string[], backend: EmbedBackend = config.embed.backend): Promise<number[][]> {
  if (backend === 'hash') return texts.map(hashEmbed);
  return minilm(texts);
}
