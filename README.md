# Prisma — cloud backend, rebuilt for Microsoft Azure

Prisma (prismaworldwide.com) is a Spanish-language news app: it reads hundreds of
outlets, groups their articles into stories, and writes a short neutral summary
where **every sentence is linked to the outlets that back it**.

In production the backend runs on a single **Oracle Cloud Always Free VM**
(Ampere A1, ARM, Ubuntu 24.04) driven by `systemd` timers, with the data in
Supabase Postgres and the website on Vercel. This repository is the **cloud part
only, rebuilt on Azure as managed, serverless services** — the same pipeline and
the same contracts, without the VM.

```
           ┌──── Azure Container Apps environment (Consumption) — image from OUR ACR ────┐
 cron */10 │  Job: ingest    fetch RSS → og:image → embed (MiniLM, ONNX) → breaking      │
 cron 0 */6│  Job: pass      cluster → synthesize (LLM, spend-capped) → publish          │
 HTTPS     │  App: api       /api/stories, /api/runs, status page (scale to 0)           │
           └──────┬───────────────┬───────────────┬──────────────────┬─────────────────┘
                  │               │ send           │                  │
                  │      ┌────────▼────────┐       │                  │
                  │      │  Storage Queue  │ synthesis-requests (base64 JSON)
                  │      └────────┬────────┘       │                  │
                  │               │ queue trigger  │                  │
           ┌──────┼───────────────▼───────────────┼──────────────────┼─────────────────┐
           │  Azure Function (Flex Consumption, Node 22, v4 model): synthesisRequest    │
           │  breaking news + Plus on-demand synthesis, one story per invocation        │
           └──────┬───────────────────────────────┬──────────────────┬─────────────────┘
                  │ Entra token                   │ Key Vault ref /  │ stdout / telemetry
        PostgreSQL Flexible                    Key Vault          Log Analytics (+ App Insights)
        (passwordless)                         (LLM key only)     → alert + monthly budget
                  ▲
     ONE user-assigned managed identity for everything (least-privilege roles, no passwords,
     no storage account keys, no connection strings)
     Azure Container Registry ← image built by GitHub Actions (OIDC) / `az acr build`
```

### Each job on the service that fits it

| Work | Shape | Service | Why |
|---|---|---|---|
| Breaking news, paying readers' requests | short and event-driven: one story, about a minute, only when a message arrives | **Azure Function**, queue trigger | billed per execution, nothing running when the queue is empty, retries + poison queue built in |
| AI writing (`pass`) | long: 1–3 hours, 4 times a day | **Container Apps Job** | too long for a function; time limit 5 h 45 min |
| Collect (`ingest`) | heavy: loads the MiniLM embedding model (~120 MB) on every run | **Container Apps Job** | the model is baked into our image; a function would pay that start-up again and again |
| Status page / API | HTTP, scale to zero | **Container App** | same image as the jobs |

The container workloads are also the brief's "our own Dockerfile, pulled from our own ACR".

## Oracle VPS → Azure, piece by piece

| What it does | Oracle VPS today | Azure rebuild |
|---|---|---|
| Ingest every 10 min (no AI) | `prisma-ingesta.timer` `OnCalendar=*:0/10` + `flock` | Container Apps **Job**, schedule `*/10 * * * *`, parallelism 1, Postgres advisory lock |
| AI pass every 6 h | `prisma-pasada.timer` 00/06/12/18 UTC, `TimeoutStartSec=5h45min` | **Job**, schedule `0 */6 * * *`, `replicaTimeout 20700` |
| On-demand synthesis (reader requests) | not part of the running pipeline today (new in the rebuild) | **Azure Function** with a **queue trigger** on the **Storage Queue** (identity-based connection), runs only when a message arrives |
| Breaking news | not part of the running pipeline today (new in the rebuild) | Detector enqueues a message → same Azure Function |
| Secrets | `/etc/prisma/*.env`, mode 600, root:prisma | **Key Vault** + managed identity (`secretRef` in the jobs, **Key Vault reference** in the Function); Postgres, queue and Function storage need **no secret at all** |
| Database | Supabase (service-role key bypasses RLS) | **PostgreSQL Flexible Server** B1ms, Entra-only auth |
| Code delivery | PR + tests on GitHub, then the VM pulls `main` at the start of each AI pass | immutable image in **ACR** (jobs, API) and a zip package (Function), rolled out by CI after tests |
| Logs | journald + a green/red report per pass in the database + a GitHub watchdog (no new articles for 30 h) | **Log Analytics** (30 days, 1 GB/day cap) + **Application Insights** for the Function (same workspace) + alert on red runs |
| Network | iptables: only :22 in; VCN security list | Jobs have **no ingress**; the Function has **no HTTP trigger**; only the API has HTTPS |
| Sandboxing | `ProtectSystem=strict`, `NoNewPrivileges`, seccomp | non-root container, per-execution isolation; Function on a managed host |
| Spend control | caps per pass, per day and per month ($200/month) | `llm_spend` table shared by all replicas and Function instances: $4/run, $10/day, $200/month + Azure **budget** alerts |
| Infrastructure | set up by hand on the VM | **all of it in one Bicep template** (`infra/main.bicep`) |

## Project brief: the 7 minimum requirements

| # | Requirement | How it is met | Where |
|---|---|---|---|
| 1 | At least 3 Azure services doing real work | Container Apps (2 jobs + API), Azure Functions, PostgreSQL Flexible Server, Storage Queue, Key Vault, Container Registry, Log Analytics / Application Insights | `infra/main.bicep` |
| 2 | One event-driven component on **Azure Functions** (timer or queue trigger) | `synthesisRequest`: queue trigger on `synthesis-requests`, Node.js v4 model, TypeScript, Flex Consumption plan | `src/functions/`, `host.json`, `fnApp` in `main.bicep` |
| 3 | One component built from **our own Dockerfile** and pulled from **our own ACR** | `Dockerfile` → image in our ACR (built by `az acr build` / CI) → ingest job, pass job and API pull it with the managed identity (`AcrPull`, admin user disabled) | `Dockerfile`, `acr`, `registries` in `main.bicep` |
| 4 | State in a **managed data store** | Azure Database for PostgreSQL Flexible Server (articles, stories, sentences, runs, spend) | `pg` in `main.bicep`, `migrations/001_init.sql` |
| 5 | **Infrastructure as code** | One Bicep template + a module; `scripts/deploy.sh` deploys it; CI rolls out code | `infra/` |
| 6 | **No secrets in the repo** | Postgres: Entra token from the managed identity; Storage: `allowSharedKeyAccess: false`, identity-based queue trigger and host storage; ACR: identity pull; LLM key only in Key Vault (secure Bicep parameter, never in a file); CI: GitHub OIDC, no stored Azure password; `local.settings.json` is git-ignored | `src/lib/db.ts`, `main.bicep`, `.github/workflows/deploy.yml` |
| 7 | Deployable in **one Azure for Students subscription** | One resource group; all SKUs are student-friendly (Consumption / Flex Consumption / B1ms / Basic). The template passes Azure's preflight validation (`az deployment group validate`) in `francecentral`. Student subscriptions only allow `polandcentral`, `austriaeast`, `switzerlandnorth`, `spaincentral`, `francecentral`; the script defaults to `francecentral` | `scripts/deploy.sh` |

## Repository

```
src/
  cli.ts                 one image, one entry point: ingest | pass | on-demand | api | migrate | step <name>
  jobs/                  ingest.ts, pass.ts, onDemand.ts (per-message logic shared with the Function), run.ts
  functions/             Azure Function: synthesisRequest.ts (queue trigger) + handler.ts (testable body)
  steps/                 fetch, ogImages, embed, cluster, synthesize, publish, breaking
  lib/                   config, db (Entra token auth, advisory locks, migrations), queue (Azure/PG), embed, spend
  api/server.ts          read API + status page (+ POST /api/stories/:id/request to queue a request)
  feeds.json             55 real Spanish/LatAm feeds taken from production
host.json                Functions host settings (queue: one message at a time, 3 tries, then poison queue)
migrations/001_init.sql  schema (articles, stories, sentences with source_ids, runs, llm_spend, …)
infra/main.bicep         all Azure resources (identity, ACR, Key Vault, Storage Queue, Postgres, Log Analytics,
                         Container Apps env, 2 jobs, API, Function App + Flex plan + App Insights, alert, budget)
infra/modules/           pgEntraAdmin.bicep (makes the identity the Postgres Entra admin)
scripts/deploy.sh        3-phase deploy with the Azure CLI, then the Function code
scripts/package-function.sh   builds .build/function.zip for the Function
.github/workflows/       test on PR; on main: image in ACR → jobs + API, zip → Function (OIDC, no stored password)
test/                    unit tests + end-to-end test on a real Postgres with a mock LLM (drives the Function handler)
```

## Run it locally (no Azure needed)

```sh
npm install
docker compose up -d db api                        # Postgres + API on http://localhost:8080
FEED_FIXTURE_DIR=test/fixtures EMBED_BACKEND=hash docker compose --profile jobs run --rm ingest
docker compose --profile jobs run --rm on-demand   # local stand-in for the Function (Postgres queue)
docker compose --profile jobs run --rm pass
open http://localhost:8080
```

Drop `FEED_FIXTURE_DIR`/`EMBED_BACKEND` to read the real feeds with the real
MiniLM model. Set `LLM_BASE_URL` + `LLM_API_KEY` to use an LLM; without them the
synthesis is extractive (no cost).

Tests: `npm test` (needs a Postgres on localhost:5432, user/password `postgres`;
set `PGPORT` for another port). The end-to-end test calls the Azure Function's
handler with base64 queue messages, exactly as the Functions host does, plus the
local job, a reader request and a failing message.

### Run the real Functions host locally (optional)

With [Azure Functions Core Tools](https://learn.microsoft.com/azure/azure-functions/functions-run-local) v4 and
[Azurite](https://learn.microsoft.com/azure/storage/common/storage-use-azurite) (local Storage emulator):

```sh
docker run -d -p 10000-10002:10000-10002 mcr.microsoft.com/azure-storage/azurite
cat > local.settings.json <<'EOF'
{ "IsEncrypted": false, "Values": {
  "FUNCTIONS_WORKER_RUNTIME": "node",
  "AzureWebJobsStorage": "UseDevelopmentStorage=true", "SynthesisQueue": "UseDevelopmentStorage=true",
  "QUEUE_NAME": "synthesis-requests", "PGHOST": "localhost", "PGUSER": "postgres", "PGPASSWORD": "postgres",
  "PGDATABASE": "prisma", "EMBED_BACKEND": "hash" } }
EOF
npm run func:start      # then put a base64 JSON message on synthesis-requests in Azurite
```

`local.settings.json` is git-ignored. Locally the emulator uses its well-known
development connection string; on Azure the same `SynthesisQueue` connection is
identity-based (`SynthesisQueue__queueServiceUri` + `__credential` + `__clientId`).

## Deploy to Azure

```sh
az login
ALERT_EMAIL=you@student.ie.edu ./scripts/deploy.sh   # ~10–15 min; prints the API URL and Function name
./scripts/deploy.sh run ingest                          # trigger a collection now (demo)
./scripts/deploy.sh run pass                            # trigger AI writing now
./scripts/deploy.sh request <storyId>                   # queue a reader request → the Function runs
./scripts/deploy.sh alerts                              # once, after the first run
./scripts/deploy.sh function                            # re-deploy only the Function code
```

What `deploy.sh` does:

1. **Phase 1** — identity, ACR, Key Vault, Storage (queue + Function host blobs), PostgreSQL, Log Analytics, Container Apps environment.
2. **Phase 2** — builds the image from our `Dockerfile` in our ACR (`az acr build`).
3. **Phase 3** — ingest and pass jobs, API, Function App (Flex Consumption plan, Application Insights, roles).
4. **Function code** — `scripts/package-function.sh` builds `.build/function.zip`, then `az functionapp deployment source config-zip` uploads it with your Entra login (FTP and basic-auth publishing are disabled).

**Deployed and checked on 1 Dec 2026** (Azure for Students, `rg-prisma`). Three things the
student subscription forced, all handled by the script and template now:

- PostgreSQL B1ms was refused in France Central (`SkuNotAvailable`), so the database lives in
  **Spain Central** (`PG_LOCATION`, default `spaincentral`); everything else is in France Central.
- ACR Tasks are not allowed (`TasksOperationsNotAllowed`), so the image is built with local Docker
  and pushed to our ACR (automatic fallback; CI also builds with `docker build` + `docker push`).
- New Container Apps environments default to **Express** mode, which has no Jobs
  (`ExpressEnvironmentResourceNotSupported`); the template sets `environmentMode: 'WorkloadProfiles'`.

Options: `LOCATION=…` / `PG_LOCATION=…` (allowed: polandcentral, austriaeast, switzerlandnorth, spaincentral, francecentral);
`USE_LOCAL_DOCKER=1` if ACR Tasks are blocked (some student subscriptions);
`CREATE_BUDGET=false` if budgets are not allowed; `LLM_BASE_URL=… LLM_API_KEY=…`
to enable the LLM (the key goes to Key Vault only; pass it again on every
re-deploy, or the secret reference is dropped).

CI (`.github/workflows/deploy.yml`) needs repo secrets `AZURE_CLIENT_ID`,
`AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID` (an Entra app with a GitHub federated
credential and Contributor on the resource group) and repo variables `AZURE_RG`,
`ACR_NAME`, `PREFIX`, `FUNCTION_APP` (printed by `deploy.sh`).

Useful KQL in the Log Analytics workspace:

```kusto
// container jobs
ContainerAppConsoleLogs_CL
| where ContainerJobName_s startswith "prisma-"
| extend j = parse_json(Log_s)
| project TimeGenerated, job = tostring(j.job), msg = tostring(j.msg), step = tostring(j.step), ms = toint(j.ms)
| order by TimeGenerated desc

// the Function: one row per invocation
AppRequests
| where Name == "synthesisRequest"
| project TimeGenerated, Success, DurationMs, OperationId
| order by TimeGenerated desc
```

In the portal: Function App → `synthesisRequest` → **Invocations** shows each
queued request with its result and log lines.

## Cost (estimate, USD/month, pay-as-you-go list prices)

| Item | Assumption | ≈ $/month |
|---|---|---|
| Ingest job | 4,320 runs × ~3 min × 1 vCPU / 2 GiB | |
| Pass job | 120 runs × ~2 h × 0.5 vCPU / 1 GiB (I/O-bound: waits on the LLM) | |
| → Container Apps compute | 1.21 M vCPU-s + 2.42 M GiB-s, minus free grant (180 k / 360 k) × $0.000024 / $0.000003 | ~31 |
| PostgreSQL Flexible B1ms + 32 GB | burstable, 1 vCore, 2 GiB | ~16 |
| Container Registry Basic | $0.167/day | ~5 |
| Log Analytics, Key Vault, Queue, API | capped at 1 GB/day logs; API scales to zero | ~1–7 |
| Azure Function (Flex Consumption) | short executions, only when a request is queued; expected to stay inside the monthly free grant | ~0 |
| **Total** | before LLM tokens (capped at $10/day by code) | **~55–60** |

For comparison, production pays $0 for compute on Oracle Always Free (now 2 OCPU
/ 12 GB after Oracle halved the free A1 allowance in 2026) plus Supabase Pro
($25/month) for the database. Azure costs more in cash and less in operations:
no server to patch, no single machine to lose, scale to zero, and no secrets on disk.

## Known limits / next steps

- Postgres is reachable from "Azure services" (Consumption apps have no fixed
  egress IP). Next: VNet-integrated environment + private endpoint.
- The managed identity is the Postgres Entra admin; a narrower database role
  per job is the next hardening step.
- Clustering uses the cosine engine; production's event-fingerprint engine with
  an LLM judge is not ported.
- The database is in Spain Central and the compute in France Central (student
  subscription limits), so every query crosses regions (a few ms; fine for this workload).
- The Function has no "always ready" instance (to stay at ~$0), so the first
  request after a quiet period waits for a cold start of a few seconds.
- A message that fails 3 times moves to the `synthesis-requests-poison` queue;
  nothing re-plays it automatically yet.

## AI acknowledgement

We used Claude Code (Anthropic) as a coding assistant to help write and review
the code in this repository, including the Azure Function, the Bicep template,
the deploy script and the CI workflow. We designed the architecture, deployed it
on our own Azure for Students subscription, fixed the issues the real deploy
raised (database region, ACR builds, Container Apps environment mode), ran the
tests, and each member can explain the part they present.

The production system it is compared with (the Oracle Cloud VM) lives in a
separate private repository, available on request.
