# Prisma — cloud backend, rebuilt for Microsoft Azure

Prisma (prismaworldwide.com) is a Spanish-language news app: it reads hundreds of
outlets, groups their articles into stories, and writes a short neutral summary.
In this rebuild, each sentence is stored with the articles that back it.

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

## Azure ↔ AWS

What we would use for each component on AWS.

| Component | Azure (what we run) | AWS equivalent | Runs | Main difference |
|---|---|---|---|---|
| Collect (`ingest`) | Container Apps Job, cron | ECS task on Fargate + EventBridge Scheduler | on a timer | On AWS the schedule is a separate service |
| AI writing (`pass`) | Container Apps Job, cron | ECS task on Fargate + EventBridge Scheduler | on a timer | Same shape; Lambda would not fit a pass of 1–3 h (15 min limit) |
| Status page / API | Container App, scales to 0 | ECS service on Fargate + Application Load Balancer | on request | The load balancer is billed even with no traffic |
| Story requests | Azure Function, queue trigger | Lambda with an SQS event source | event-driven | Lambda stops at 15 min; our Function is set to 30 |
| Queue | Storage Queue + poison queue | SQS + dead-letter queue | always on | On SQS the dead-letter queue is configured on the queue; here the Functions host moves the message |
| Database | PostgreSQL Flexible Server B1ms | RDS for PostgreSQL, small burstable instance | always on | Both support login with a cloud identity (Entra / IAM) |
| Image registry | Container Registry (Basic) | ECR | always on | ECR has no fixed daily fee; it bills storage and transfer |
| Secrets | Key Vault | Secrets Manager | always on | Secrets Manager bills per secret |
| Identity | User-assigned managed identity + RBAC roles | IAM roles for tasks and Lambda | – | On AWS we would use one role per workload |
| Logs and alert | Log Analytics, Application Insights, alert rule | CloudWatch Logs and Alarms, X-Ray, SNS | always on | – |
| Budget | Cost Management budget | AWS Budgets | – | – |
| Infrastructure as code | Bicep | CloudFormation or CDK | – | Terraform would cover both clouds |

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

### Tear down

From a working system back to nothing:

```sh
KV=$(az keyvault list -g rg-prisma --query '[0].name' -o tsv)      # note the name before deleting
az monitor log-analytics workspace delete -g rg-prisma -n prisma-logs --force true --yes
az group delete -n rg-prisma --yes                                  # every other resource, and all the data
az keyvault purge -n "$KV" -l francecentral                         # otherwise kept for 7 days (soft delete)
az group exists -n rg-prisma                                        # must print: false
```

This deletes the database and its backups. The purge matters if you want to deploy
again: the vault name is derived from the resource group, so a soft-deleted vault
blocks the same name. We have not run the tear down yet, because the system is
still up for grading.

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

## Cost

**Price source:** [Azure Retail Prices API](https://prices.azure.com/api/retail/prices), pay-as-you-go,
USD, France Central (PostgreSQL: Spain Central), read on 8 Dec 2026. A month is 730 hours.

### Monthly estimate

"Design load" is the full pipeline with an LLM: 3 min per collection and 2 h per AI pass.
"Measured load" is what runs today: no LLM key, 41 s per collection and 319 s per pass (medians).

| Item | Unit price | Design load | Measured load |
|---|---|---|---|
| PostgreSQL B1ms, always on | $0.0199/h | $14.53 | $14.53 |
| PostgreSQL storage, 32 GB | $0.1369/GB | $4.38 | $4.38 |
| Container Apps (2 jobs + API) | $0.000024/vCPU-s, $0.000003/GiB-s, after 180,000 vCPU-s and 360,000 GiB-s free | $30.89 | $0.49 |
| Container Registry Basic | $0.1666/day | $5.07 | $5.07 |
| Log alert, every 15 min | $0.50/rule | $0.50 | $0.50 |
| Storage (queue, Function host) | per operation | ~$0.10 | ~$0.10 |
| Azure Function | first 100,000 GB-s free | $0 | $0 |
| Log Analytics | first 5 GB free; we ingest about 0.1 GB/month | $0 | $0 |
| **Total, without LLM tokens** | | **~$55** | **~$25** |

Container Apps, design load: 4,320 collections × 180 s × 1 vCPU + 120 passes × 7,200 s × 0.5 vCPU
= 1.21 M vCPU-s, and twice that in GiB-s. LLM tokens would come on top, capped by code at
$4/run, $10/day and $200/month.

**Why these sizes:** B1ms is a small burstable server and its CPU averages 7–8%. Collect gets
1 vCPU / 2 GiB because it loads the embedding model; the pass gets half, because with an LLM it
mostly waits for answers.

### What we actually spent

From Cost Management, resource group `rg-prisma`, 1–8 Dec 2026 (read on 8 Dec, so the last day is partial):

| Service | Actual cost |
|---|---|
| Container Registry | €1.09 |
| Azure Monitor (alert) | €0.10 |
| Storage | €0.02 |
| Container Apps | < €0.01 |
| PostgreSQL, Functions, Log Analytics | €0.00 |
| **Total** | **€1.21** |

**Why it is lower than the estimate:**

1. **PostgreSQL was free.** The bill shows 170 hours on the meter "B1MS Compute – Free", a free
   allowance on our student subscription. At list price it is the biggest fixed cost.
2. **Container Apps stayed inside the monthly free grant** for almost all of the week.
3. **No LLM.** No key is configured, so stories are extractive summaries and the pass takes minutes, not hours.

Without the free allowances, the same week would have cost about $6.

For comparison, production pays $0 for compute on Oracle Always Free plus Supabase Pro
($25/month) for the database. Azure costs more at design load, but there is no server to
patch, no single machine to lose, and no secrets on disk.

## Reliability

### Composite SLA

Percentages from Microsoft's
[SLA for Online Services](https://www.microsoft.com/licensing/docs/view/Service-Level-Agreements-SLA-for-Online-Services), December 2026.
Services in a chain multiply:

| Path | Chain | Composite | Downtime allowed per month |
|---|---|---|---|
| **Main path:** a reader requests a story | Container Apps 99.95% × Storage Queue 99.9% × Function 99.95% × PostgreSQL 99.9% | **99.70%** | ~2 h 11 min |
| Reading a story | Container Apps 99.95% × PostgreSQL 99.9% | 99.85% | ~1 h 06 min |

The weakest links are PostgreSQL and the queue, at 99.9% each. Zone-redundant PostgreSQL would
give 99.99% and lift the main path to 99.79%, but the Burstable tier does not support it and a
bigger tier costs far more. For a news summary we accept the lower figure.

The queue also softens failures: if the Function or the database is down, a request that
is already queued waits and is retried.

### Redundancy of each data store

| Store | Choice | What we could lose |
|---|---|---|
| PostgreSQL | One server, no standby, 7 days of backups, no geo-redundant backup | Service stops while the server recovers. If the region is lost, so is the data; recent articles can be collected again from the feeds |
| Storage account (queue, Function package) | LRS: three copies in one data centre | Queued requests, if that data centre is lost. Readers can ask again |
| Container Registry | Basic, one region | Nothing permanent: the image is rebuilt from this repository |
| Key Vault | Soft delete, 7 days | Nothing today: no key is stored |

### What happens to a failed event

1. The Function throws, so the message is not deleted.
2. It becomes visible again after 5 minutes and is retried, up to 3 attempts in total (`host.json`).
3. After the third failure the host moves it to `synthesis-requests-poison`. Nothing replays it automatically.
4. Each failed attempt is a red row in `runs`, and the alert rule (every 15 min) sends an email.

We have not tested the poison queue on Azure: all 6 real invocations succeeded.

**The same event twice** does not create duplicates: articles are unique by URL, and writing a story
again replaces its sentences in one transaction. It does repeat the work.

**A failed job** is not retried; the next scheduled run picks up the pending work. A lock in the database
stops two runs of the same job from overlapping.

**Measured, 1–8 Dec:** 1,070 collections and 30 passes finished, all green. "Green" does not mean every
feed worked: see the limits below.

## Security

### Where secrets live

| Access | How | Secret stored? |
|---|---|---|
| PostgreSQL | Entra token of the managed identity; password login is disabled | No |
| Queue and blobs | Managed identity; account keys are disabled (`allowSharedKeyAccess: false`) | No |
| Container Registry | Managed identity; admin user is disabled | No |
| Application Insights | Managed identity; local authentication is disabled | No |
| LLM key | Key Vault, read by the managed identity | Only if an LLM is configured. Today there is none |
| Container Apps logs | Workspace key, read by Bicep during the deploy | Held by the platform, never in the repository |

### Which identity has which role

All workloads share one user-assigned identity, `prisma-id`. Each role is scoped to a single resource,
never to the resource group or subscription:

| Role | Scope | Why |
|---|---|---|
| `AcrPull` | the registry | pull our image |
| `Key Vault Secrets User` | the vault | read the LLM key; cannot change it |
| `Storage Queue Data Contributor` | the storage account | send, receive and delete messages |
| `Storage Blob Data Owner` | the storage account | Functions host state and the code package |
| `Monitoring Metrics Publisher` | Application Insights | send telemetry |
| PostgreSQL Entra administrator | the database server | read and write data, apply migrations |

### What is open to the internet

Only the API, over HTTPS. The jobs have no ingress and the Function has no HTTP trigger.

### What we would tighten

- **The identity is shared and is database administrator**, so any compromised workload has every role above.
  Next: one identity per workload and a narrower database role.
- **`POST /api/stories/:id/request` has no login or rate limit.** Anyone with the URL can queue work. The LLM
  spend caps limit the cost, but it needs authentication before real use.
- **The database firewall accepts any Azure service**, including other customers'. They would still need a
  valid Entra token. Next: a private network.

## Scale

**The first thing to saturate is the `publish` step in PostgreSQL**, not the containers. It recounts the
outlets of *every* story each time, and `articles.story_id` has no index, so each count scans the articles
table. The time grows with the square of the number of stories:

| AI pass (UTC) | Stories | `publish` time |
|---|---|---|
| 1 Dec, 06:00 | 1,543 | 0.9 s |
| 3 Dec, 00:00 | 8,741 | 47 s |
| 5 Dec, 12:00 | 16,361 | 244 s |
| 8 Dec, 06:00 | 22,586 | 524 s |

- **The Function is hit first**, because it runs the same step after each story. Our 6 invocations averaged
  3.7 s, but all were on 1 Dec, when the table was small. With today's data a request should take about 9 minutes.
- **Its 30-minute limit** would be reached at about 42,000 stories: around mid-December at the current
  2,300–3,000 new stories a day.
- **The AI pass** has a limit of 5 h 45 min, reached at about 140,000 stories.

**What we would do, in order:**

1. Add an index on `articles(story_id)`.
2. Make `publish` update only the stories that changed, so its cost follows new articles and not history.
3. Archive old stories.
4. Only then pay for a bigger database. A larger server only delays a quadratic problem.

**The next limit** would be database connections: up to 40 Function instances with a pool of up to 5 each is 200,
too many for a B1ms. We would lower `functionMaxInstances` or add a connection pooler.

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
- **No LLM is connected on Azure.** The code supports one, but no key is configured, so the published stories
  are extractive: sentences selected from the outlets' own summaries, not written by AI.
- **14 of the 55 feeds fail on every collection** (measured on 8 Dec): about half exceed the XML parser's
  entity limit and the rest return HTTP 403, 404, 406 or 503. The run still counts as green, so the alert does not fire.
- `publish` slows down as stories accumulate (see Scale).
- A message that fails 3 times moves to the `synthesis-requests-poison` queue;
  nothing re-plays it automatically yet.

## Team

Each member presented one part and is the point of contact for one area of the code:

| Member | Presented | Code area | Main files |
|---|---|---|---|
| Ram | Slides 1–4: the product and today's system | **Collect** | `src/jobs/ingest.ts`, `src/steps/` (`fetch`, `ogImages`, `embed`, `breaking`), `src/lib/` (`embed`, `text`), `src/feeds.json` |
| Lenard | Slides 5–9: why move, and the Azure design | **Infrastructure and data** | `infra/`, `migrations/`, `src/lib/` (`db`, `config`) |
| Manu | Slides 10–16: Function, containers, security, cost | **Function, queue and container** | `src/functions/`, `host.json`, `src/jobs/onDemand.ts`, `src/lib/queue.ts`, `src/cli.ts`, `Dockerfile`, `docker-compose.yml`, `scripts/package-function.sh` |
| Pablo | Slides 17–22: demo, results, lessons | **Writing, API and release** | `src/jobs/` (`pass`, `run`), `src/steps/` (`cluster`, `synthesize`, `publish`), `src/lib/` (`spend`, `log`), `src/api/`, `scripts/deploy.sh`, `.github/`, `test/` |

Pablo also built the original Prisma app, and hosts the Azure subscription and this repository.

## AI acknowledgement

We acknowledge the use of [Claude Code](https://claude.com/claude-code) (Anthropic) to:

- **Understand the original pipeline:** break down what runs on the Oracle VM and match each process with the
  Azure service that does the same job.
- **Develop the code:** it helped us develop the code in this repository, including the Azure Function, the Bicep
  template, the deploy script, the tests and the CI workflow, alongside code that already existed.
- **Deploy:** run the deployment on our subscription and fix the problems it raised (database region, image
  build, Container Apps environment mode).
- **Document:** write this README, including the cost, reliability, security and scale analysis, from Azure
  billing data, logs and Microsoft's price and SLA documents.
- **Present:** prepare the slides and speaker script, and edit the video.

The prompts used include (some shortened):

- "Replace the 'ondemand' Container Apps Job with an Azure Function (Node.js, v4 programming model, TypeScript)
  with a queue trigger on the existing 'synthesis-requests' queue."
- "What does this code do now? I have to be able to explain each of the steps."
- "Check if what we say in the presentation is what we are doing, which is adapting what I've been building
  for a year to Azure, so we apply what we have learned."
- "Commit the Azure–AWS, the tear down, the cost, reliability, security, scale and team [sections]."

The output of these prompts was used in the code, configuration and documentation of this repository, and in
our presentation.

The production system it is compared with (the Oracle Cloud VM) lives in a
separate private repository, available on request.
