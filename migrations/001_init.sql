-- Prisma cloud rebuild — schema (Azure Database for PostgreSQL Flexible Server).
-- Mirrors the production tables on Supabase in simplified form:
--   articulos_raw      -> articles
--   historias          -> stories
--   oraciones          -> sentences (per-sentence source attribution)
--   pipeline_pasadas   -> runs
--   peticiones_sintesis-> (moved to Azure Storage Queue; see src/lib/queue.ts)

create table if not exists sources (
  domain      text primary key,
  name        text not null,
  country     text,
  created_at  timestamptz not null default now()
);

create table if not exists articles (
  id            bigserial primary key,
  url           text not null unique,              -- idempotent upsert key (same as prod)
  domain        text not null references sources(domain),
  title         text not null,
  summary       text,
  published_at  timestamptz,
  og_image      text,
  og_scraped_at timestamptz,
  embedding     real[],                            -- title vector (prod stores jsonb; no pgvector there either)
  embed_model   text,
  story_id      bigint,
  created_at    timestamptz not null default now()
);
create index if not exists articles_pending_embed on articles (id) where embedding is null;
create index if not exists articles_pending_og    on articles (id) where og_scraped_at is null;
create index if not exists articles_unclustered   on articles (created_at) where story_id is null;

create table if not exists stories (
  id            bigserial primary key,
  slug          text unique,
  headline      text not null,
  centroid      real[] not null,
  embed_model   text not null,
  status        text not null default 'pending'
                check (status in ('pending','published','held','breaking')),
  outlet_count  int not null default 0,
  synthesized_at timestamptz,
  synth_backend text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
alter table articles drop constraint if exists articles_story_fk;
alter table articles add constraint articles_story_fk foreign key (story_id) references stories(id) on delete set null;

create table if not exists sentences (
  id          bigserial primary key,
  story_id    bigint not null references stories(id) on delete cascade,
  position    int not null,
  text        text not null,
  source_ids  bigint[] not null,                   -- which articles back this sentence
  unique (story_id, position)
);

create table if not exists runs (
  id          bigserial primary key,
  job         text not null,                       -- ingest | pass | on-demand
  started_at  timestamptz not null default now(),
  finished_at timestamptz,
  ok          boolean,
  host        text,                                -- container replica name
  report      jsonb not null default '{}'::jsonb   -- per-step counts, timings, red/green checks
);

create table if not exists llm_spend (
  day         date not null,
  run_id      bigint references runs(id) on delete set null,
  usd         numeric(10,5) not null,
  tokens_in   int not null default 0,
  tokens_out  int not null default 0,
  at          timestamptz not null default now()
);
create index if not exists llm_spend_day on llm_spend (day);

create table if not exists breaking_fired (
  key         text primary key,                    -- stable fingerprint of the event
  outlets     int not null,
  fired_at    timestamptz not null default now()
);

-- Postgres-backed queue: only used when QUEUE_BACKEND=postgres (local dev / tests).
create table if not exists job_queue (
  id          bigserial primary key,
  body        jsonb not null,
  enqueued_at timestamptz not null default now(),
  taken_at    timestamptz
);
