#!/usr/bin/env bash
# Deploy the Prisma pipeline to Azure in three phases (idempotent; re-run any time).
#
#   ALERT_EMAIL=you@ie.edu ./scripts/deploy.sh            # infra + image + jobs/API/Function + Function code
#   ./scripts/deploy.sh alerts                             # after the first job run: log alert
#   ./scripts/deploy.sh run ingest|pass                    # trigger a job now (demo)
#   ./scripts/deploy.sh request <storyId>                  # queue a reader request -> the Function runs (demo)
#   ./scripts/deploy.sh function                           # re-deploy only the Function code
#
# Optional env: RG (default rg-prisma), LOCATION (default francecentral: Azure for
#   Students only allows polandcentral, austriaeast, switzerlandnorth, spaincentral, francecentral),
#   LLM_BASE_URL, LLM_API_KEY, LLM_MODEL, USE_LOCAL_DOCKER=1 (if ACR Tasks are blocked),
#   CREATE_BUDGET=false (if the subscription refuses budgets)
set -euo pipefail

RG="${RG:-rg-prisma}"
LOCATION="${LOCATION:-francecentral}"
PG_LOCATION="${PG_LOCATION:-spaincentral}"  # Azure for Students refused PostgreSQL B1ms in francecentral (SkuNotAvailable); spaincentral works
PREFIX="${PREFIX:-prisma}"
TAG="pipeline:$(date -u +%Y%m%d-%H%M%S)"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
BICEP="$HERE/infra/main.bicep"

say() { printf '\n\033[1m── %s\033[0m\n' "$*"; }
need() { command -v "$1" >/dev/null || { echo "missing: $1"; exit 1; }; }
need az

common_params=(prefix="$PREFIX" alertEmail="${ALERT_EMAIL:-}" \
  llmBaseUrl="${LLM_BASE_URL:-}" llmModel="${LLM_MODEL:-gpt-4o-mini}" llmApiKey="${LLM_API_KEY:-}" \
  createBudget="${CREATE_BUDGET:-true}" pgLocation="$PG_LOCATION")

deploy() { # <deployApps> <createLogAlert> [imageTag]
  : "${ALERT_EMAIL:?set ALERT_EMAIL (needed only to deploy, not for run/request/function)}"
  az deployment group create -g "$RG" -n "prisma-$(date +%s)" -f "$BICEP" \
    -p "${common_params[@]}" deployApps="$1" createLogAlert="$2" ${3:+imageTag="$3"} \
    --query properties.outputs -o json
}

# Function code: a zip (dist + production node_modules) pushed with an Entra
# token; basic-auth publishing is disabled on the app.
deploy_function() {
  local fn
  fn="$(az functionapp list -g "$RG" --query "[?starts_with(name, '$PREFIX-fn-')].name | [0]" -o tsv)"
  [ -n "$fn" ] || { echo "no Function App in $RG yet: run the full deploy first"; exit 1; }
  need npm; need zip
  say "Function code -> $fn"
  bash "$HERE/scripts/package-function.sh"
  az functionapp deployment source config-zip -g "$RG" -n "$fn" --src "$HERE/.build/function.zip" -o none
  az functionapp function list -g "$RG" -n "$fn" --query "[].{name:name, trigger:config.bindings[0].type}" -o table
}

case "${1:-all}" in
  function)
    deploy_function
    exit 0 ;;
  request)
    # Same call the website makes when a Plus reader opens an unwritten story:
    # the API puts a message on the queue and the Function picks it up.
    API="$(az containerapp show -g "$RG" -n "$PREFIX-api" --query properties.configuration.ingress.fqdn -o tsv)"
    curl -fsS -X POST "https://$API/api/stories/${2:?story id}/request"; echo
    FN="$(az functionapp list -g "$RG" --query "[?starts_with(name, '$PREFIX-fn-')].name | [0]" -o tsv)"
    echo "queued. Watch it: Azure portal -> $FN -> synthesisRequest -> Invocations"
    exit 0 ;;
  run)
    az containerapp job start -g "$RG" -n "$PREFIX-${2:?ingest|pass}" -o table
    echo "follow: az containerapp job execution list -g $RG -n $PREFIX-$2 -o table"
    exit 0 ;;
  alerts)
    say "log alert (needs at least one job run so the log table exists)"
    TAG_NOW="$(az containerapp job show -g "$RG" -n "$PREFIX-ingest" --query 'properties.template.containers[0].image' -o tsv | sed 's#^[^/]*/##')"
    deploy true true "$TAG_NOW" >/dev/null && echo "alert created"
    exit 0 ;;
esac

say "resource group $RG in $LOCATION"
az group create -n "$RG" -l "$LOCATION" -o none

say "phase 1/3: identity, registry, Key Vault, queue, PostgreSQL, Log Analytics, environment"
OUT="$(deploy false false)"
ACR="$(echo "$OUT" | python3 -c 'import json,sys; print(json.load(sys.stdin)["acrName"]["value"])')"
echo "registry: $ACR"

say "phase 2/3: build image $TAG"
build_local() {
  need docker
  LOGIN="$(az acr show -n "$ACR" --query loginServer -o tsv)"
  az acr login -n "$ACR"
  docker buildx build --platform linux/amd64 -t "$LOGIN/$TAG" --push "$HERE"
}
if [ "${USE_LOCAL_DOCKER:-0}" = 1 ]; then
  build_local
else
  # Builds in Azure (ACR Tasks): no Docker needed on the laptop. Azure for Students
  # refuses ACR Tasks (TasksOperationsNotAllowed), so fall back to a local Docker build.
  az acr build -r "$ACR" -t "$TAG" "$HERE" --platform linux/amd64 || { echo "ACR Tasks not allowed here: building with local Docker"; build_local; }
fi

say "phase 3/3: jobs (ingest, pass), API and Function App"
OUT="$(deploy true false "$TAG")"
API="$(echo "$OUT" | python3 -c 'import json,sys; print(json.load(sys.stdin)["apiUrl"]["value"])')"
FN="$(echo "$OUT" | python3 -c 'import json,sys; print(json.load(sys.stdin)["functionAppName"]["value"])')"

deploy_function

cat <<EOF

Done.
  API / status page : $API
  Function App      : $FN  (queue trigger on synthesis-requests)
  Run ingest now    : ./scripts/deploy.sh run ingest
  Run the AI pass   : ./scripts/deploy.sh run pass
  Queue a request   : ./scripts/deploy.sh request <storyId>   (story ids: \$API/api/stories)
  Executions        : az containerapp job execution list -g $RG -n $PREFIX-ingest -o table
  Logs (KQL)        : ContainerAppConsoleLogs_CL | where ContainerJobName_s startswith "$PREFIX-" | project TimeGenerated, Log_s
  After first run   : ./scripts/deploy.sh alerts
EOF
