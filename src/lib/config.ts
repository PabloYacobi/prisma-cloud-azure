// All configuration comes from environment variables.
// On Azure, secrets are NOT in env files on disk (the Oracle VPS used
// /etc/prisma/*.env, mode 600): Container Apps resolves them at start-up from
// Key Vault through the job's managed identity (`secretRef` -> keyVaultUrl), and
// the Function App through a Key Vault reference app setting
// (@Microsoft.KeyVault(SecretUri=...), keyVaultReferenceIdentity = same identity).

const num = (v: string | undefined, d: number) => (v === undefined || v === '' ? d : Number(v));

export const config = {
  // Postgres. If PGPASSWORD is empty and AZURE_CLIENT_ID is set, we log in to
  // Azure Database for PostgreSQL with a Microsoft Entra token from the managed
  // identity (passwordless). Locally, plain PG* variables.
  pg: {
    host: process.env.PGHOST ?? 'localhost',
    port: num(process.env.PGPORT, 5432),
    database: process.env.PGDATABASE ?? 'prisma',
    user: process.env.PGUSER ?? 'postgres',
    password: process.env.PGPASSWORD ?? '',
    ssl: (process.env.PGSSLMODE ?? 'disable') !== 'disable',
  },
  azureClientId: process.env.AZURE_CLIENT_ID ?? '',

  queue: {
    backend: (process.env.QUEUE_BACKEND ?? 'postgres') as 'azure' | 'postgres',
    accountUrl: process.env.QUEUE_ACCOUNT_URL ?? '', // https://<acct>.queue.core.windows.net
    name: process.env.QUEUE_NAME ?? 'synthesis-requests',
  },

  feeds: {
    fixtureDir: process.env.FEED_FIXTURE_DIR ?? '', // offline mode: read *.xml instead of HTTP
    timeoutMs: num(process.env.FEED_TIMEOUT_MS, 12_000),
    concurrency: num(process.env.FEED_CONCURRENCY, 8),
    maxPerFeed: num(process.env.FEED_MAX_ITEMS, 40),
  },

  og: { limit: num(process.env.OG_LIMIT, 60), concurrency: 6, timeoutMs: 8_000, enabled: process.env.OG_ENABLED !== '0' },

  embed: {
    // 'minilm' = Xenova/paraphrase-multilingual-MiniLM-L12-v2 (same model as production, ONNX, CPU)
    // 'hash'   = deterministic bag-of-words vector, for tests and offline demos
    backend: (process.env.EMBED_BACKEND ?? 'minilm') as 'minilm' | 'hash',
    batch: num(process.env.EMBED_BATCH, 64),
    limit: num(process.env.EMBED_LIMIT, 2000),
  },

  cluster: {
    windowHours: num(process.env.CLUSTER_WINDOW_HOURS, 48),
    // Cosine threshold is per embedding model, like `byEmbeddingModel` in prod.
    threshold: { minilm: num(process.env.CLUSTER_THRESHOLD_MINILM, 0.72), hash: num(process.env.CLUSTER_THRESHOLD_HASH, 0.5) },
  },

  publish: { minOutlets: num(process.env.SYNTH_MIN_OUTLETS, 6) },

  breaking: {
    minOutlets: num(process.env.BREAKING_MIN_OUTLETS, 20),
    windowMin: num(process.env.BREAKING_WINDOW_MIN, 180),
    mode: (process.env.BREAKING_NEWS_MODE ?? 'log') as 'off' | 'log' | 'fire',
  },

  llm: {
    // Any OpenAI-compatible Chat Completions endpoint: Azure OpenAI
    // (https://<res>.openai.azure.com/openai/v1) or api.openai.com/v1.
    baseUrl: process.env.LLM_BASE_URL ?? '',
    apiKey: process.env.LLM_API_KEY ?? '',
    model: process.env.LLM_MODEL ?? 'gpt-4o-mini',
    usdPerMTokIn: num(process.env.LLM_USD_PER_MTOK_IN, 0.15),
    usdPerMTokOut: num(process.env.LLM_USD_PER_MTOK_OUT, 0.6),
    capPerRunUsd: num(process.env.LLM_CAP_USD_PER_RUN, 4),
    capPerDayUsd: num(process.env.LLM_CAP_USD_PER_DAY, 10),
    capPerMonthUsd: num(process.env.LLM_CAP_USD_PER_MONTH, 200), // same monthly limit as production
  },

  host: process.env.CONTAINER_APP_REPLICA_NAME ?? process.env.HOSTNAME ?? 'local',
};

export type EmbedBackend = typeof config.embed.backend;
