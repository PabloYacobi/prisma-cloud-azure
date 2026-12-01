// Prisma cloud backend on Azure — everything the Oracle VPS did, as managed services.
//
//   Oracle VPS (systemd)                     ->  Azure (this file)
//   prisma-ingesta.timer  (*:0/10)           ->  Container Apps Job `ingest`  (Schedule */10)
//   prisma-pasada.timer   (00/06/12/18 UTC)  ->  Container Apps Job `pass`    (Schedule 0 */6)
//   prisma-al-vuelo + ultima-hora.path       ->  Azure Function `synthesisRequest` (queue trigger, Flex Consumption)
//   /etc/prisma/*.env (mode 600)             ->  Key Vault + user-assigned managed identity
//   Supabase Postgres (service-role key)     ->  PostgreSQL Flexible Server, Entra-only auth (no password)
//   journald + logrotate                     ->  Log Analytics workspace
//   iptables: only :22 in                    ->  jobs have no ingress at all; only the API has HTTPS ingress
//   deploy key + git pull on every run       ->  immutable image in Azure Container Registry (jobs + API)
//                                                and a tested zip package (Function)
//
// Deploy: scripts/deploy.sh (phase 1 infra; phase 2 image; phase 3 jobs, API and
// Function App; then the Function code is pushed as a zip).

targetScope = 'resourceGroup'

@description('Short lowercase prefix for resource names.')
@maxLength(10)
param prefix string = 'prisma'

param location string = resourceGroup().location

@description('Region for PostgreSQL only. Azure for Students may refuse the Burstable SKU in some allowed regions (SkuNotAvailable), so it can differ from the rest.')
param pgLocation string = location

@description('Phase 3 only: create the jobs, the API (they need the image in ACR) and the Function App.')
param deployApps bool = false

@description('Image tag in the registry, e.g. pipeline:2026-11-30-1')
param imageTag string = 'pipeline:latest'

@description('OpenAI-compatible endpoint (Azure OpenAI: https://<res>.openai.azure.com/openai/v1). Empty = extractive synthesis, no LLM cost.')
param llmBaseUrl string = ''
param llmModel string = 'gpt-4o-mini'
@secure()
@description('LLM API key. Stored only in Key Vault.')
param llmApiKey string = ''

@description('Distinct outlets a story needs before it is synthesized/published (prod: 6).')
param synthMinOutlets int = 6

@description('Monthly budget (USD) for the resource group; alert at 80% and 100%.')
param monthlyBudgetUsd int = 30
param alertEmail string
@description('Create the monthly budget (some student subscriptions do not allow budgets).')
param createBudget bool = true
@description('Create the log alert. Enable on a second deploy, after the first job run has created the ContainerAppConsoleLogs_CL table.')
param createLogAlert bool = false
param budgetStartDate string = '${utcNow('yyyy-MM')}-01'

@description('Upper bound on Function instances (Flex Consumption). The LLM spend brake in Postgres caps cost regardless.')
param functionMaxInstances int = 40

var suffix = uniqueString(resourceGroup().id)
var names = {
  identity: '${prefix}-id'
  logs: '${prefix}-logs'
  acr: '${prefix}acr${suffix}'
  kv: '${prefix}-kv-${take(suffix, 8)}'
  storage: '${prefix}st${take(suffix, 10)}'
  queue: 'synthesis-requests'
  pg: '${prefix}-pg-${take(uniqueString(resourceGroup().id, pgLocation), 8)}' // region in the hash: a server name is tied to its region
  env: '${prefix}-env'
  appInsights: '${prefix}-fn-insights'
  fnPlan: '${prefix}-fn-plan'
  fnApp: '${prefix}-fn-${take(suffix, 8)}'
  fnDeployContainer: 'function-deploy'
}
var hasLlmKey = !empty(llmApiKey)

// Built-in role definition ids
var roles = {
  acrPull: '7f951dda-4ed3-4680-a7ca-43fe172d538d'
  kvSecretsUser: '4633458b-17de-408a-b874-0445c86b69e6'
  queueDataContributor: '974c5e8b-45b9-4653-ba55-5f855dd0fb88'
  blobDataOwner: 'b7e6dc6d-f1e8-4753-8033-0f276bb0955b'          // Functions host storage + deployment package
  metricsPublisher: '3913510d-42f4-4e42-8a64-420c390055eb'       // send telemetry to Application Insights with Entra auth
}

// ---------------------------------------------------------------- identity
resource identity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: names.identity
  location: location
}

// ---------------------------------------------------------------- observability
resource logs 'Microsoft.OperationalInsights/workspaces@2022-10-01' = {
  name: names.logs
  location: location
  properties: {
    sku: { name: 'PerGB2018' }
    retentionInDays: 30
    workspaceCapping: { dailyQuotaGb: 1 } // hard cap on log ingestion cost
  }
}

// ---------------------------------------------------------------- registry
resource acr 'Microsoft.ContainerRegistry/registries@2023-07-01' = {
  name: names.acr
  location: location
  sku: { name: 'Basic' }
  properties: { adminUserEnabled: false } // pulls use the managed identity, no registry password
}
resource acrPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(acr.id, identity.id, roles.acrPull)
  scope: acr
  properties: { principalId: identity.properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.acrPull) }
}

// ---------------------------------------------------------------- secrets
resource kv 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: names.kv
  location: location
  properties: {
    tenantId: subscription().tenantId
    sku: { family: 'A', name: 'standard' }
    enableRbacAuthorization: true
    enableSoftDelete: true
    softDeleteRetentionInDays: 7
  }
}
resource llmSecret 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = if (hasLlmKey) {
  parent: kv
  name: 'llm-api-key'
  properties: { value: llmApiKey }
}
resource kvUser 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(kv.id, identity.id, roles.kvSecretsUser)
  scope: kv
  properties: { principalId: identity.properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.kvSecretsUser) }
}

// ---------------------------------------------------------------- queue (+ Functions host storage)
resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: names.storage
  location: location
  kind: 'StorageV2'
  sku: { name: 'Standard_LRS' }
  properties: {
    allowSharedKeyAccess: false // Entra ID only: no account keys / connection strings anywhere
    allowBlobPublicAccess: false
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
  }
}
resource queueSvc 'Microsoft.Storage/storageAccounts/queueServices@2023-05-01' = {
  parent: storage
  name: 'default'
}
resource queue 'Microsoft.Storage/storageAccounts/queueServices/queues@2023-05-01' = {
  parent: queueSvc
  name: names.queue
}
// Read/write/delete messages: the ingest job and the API send; the Function's
// queue trigger receives, deletes, and moves failed messages to the poison queue.
resource queueRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(storage.id, identity.id, roles.queueDataContributor)
  scope: storage
  properties: { principalId: identity.properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.queueDataContributor) }
}
// The Functions host keeps its own state (leases, keys) in blobs of the same
// account, and Flex Consumption reads the code package from a blob container.
// Both use the managed identity: still no account key anywhere.
resource blobSvc 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: storage
  name: 'default'
}
resource fnDeployContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobSvc
  name: names.fnDeployContainer
  properties: { publicAccess: 'None' }
}
resource blobRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(storage.id, identity.id, roles.blobDataOwner)
  scope: storage
  properties: { principalId: identity.properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.blobDataOwner) }
}

// ---------------------------------------------------------------- database
resource pg 'Microsoft.DBforPostgreSQL/flexibleServers@2024-08-01' = {
  name: names.pg
  location: pgLocation
  sku: { name: 'Standard_B1ms', tier: 'Burstable' }
  properties: {
    version: '16'
    storage: { storageSizeGB: 32, autoGrow: 'Enabled' }
    backup: { backupRetentionDays: 7, geoRedundantBackup: 'Disabled' }
    highAvailability: { mode: 'Disabled' }
    authConfig: { activeDirectoryAuth: 'Enabled', passwordAuth: 'Disabled', tenantId: subscription().tenantId }
  }
}
resource pgDb 'Microsoft.DBforPostgreSQL/flexibleServers/databases@2024-08-01' = {
  parent: pg
  name: 'prisma'
}
// The managed identity is the server's Entra admin: the jobs and the Function
// log in with an access token instead of a password (see src/lib/db.ts).
module pgAdmin 'modules/pgEntraAdmin.bicep' = {
  name: 'pg-entra-admin'
  params: { serverName: pg.name, principalId: identity.properties.principalId, principalName: identity.name }
  dependsOn: [ pgDb ]
}
// Consumption Container Apps and Flex Consumption Functions have no fixed egress IP, so allow Azure services.
// Next step (documented): VNet-integrated environment + private endpoint.
resource pgFw 'Microsoft.DBforPostgreSQL/flexibleServers/firewallRules@2024-08-01' = {
  parent: pg
  name: 'AllowAzureServices'
  properties: { startIpAddress: '0.0.0.0', endIpAddress: '0.0.0.0' }
  dependsOn: [ pgAdmin ]
}

// ---------------------------------------------------------------- container apps
resource env 'Microsoft.App/managedEnvironments@2026-07-01' = {
  name: names.env
  location: location
  properties: {
    // Must be explicit: since mid-2026 a new environment defaults to "Express" mode,
    // which does not support Container Apps Jobs (ExpressEnvironmentResourceNotSupported).
    environmentMode: 'WorkloadProfiles'
    appLogsConfiguration: {
      destination: 'log-analytics'
      logAnalyticsConfiguration: { customerId: logs.properties.customerId, sharedKey: logs.listKeys().primarySharedKey }
    }
    workloadProfiles: [ { name: 'Consumption', workloadProfileType: 'Consumption' } ]
  }
}

var image = '${acr.properties.loginServer}/${imageTag}'
// Same settings for every workload (jobs, API, Function).
var appEnv = [
  { name: 'PGHOST', value: pg.properties.fullyQualifiedDomainName }
  { name: 'PGUSER', value: identity.name }
  { name: 'PGDATABASE', value: 'prisma' }
  { name: 'PGSSLMODE', value: 'require' }
  { name: 'AZURE_CLIENT_ID', value: identity.properties.clientId }
  { name: 'QUEUE_BACKEND', value: 'azure' }
  { name: 'QUEUE_ACCOUNT_URL', value: storage.properties.primaryEndpoints.queue }
  { name: 'QUEUE_NAME', value: names.queue }
  { name: 'EMBED_BACKEND', value: 'minilm' }
  { name: 'SYNTH_MIN_OUTLETS', value: string(synthMinOutlets) }
  { name: 'BREAKING_NEWS_MODE', value: 'fire' }
  { name: 'LLM_BASE_URL', value: llmBaseUrl }
  { name: 'LLM_MODEL', value: llmModel }
]
// Container Apps: the LLM key comes from Key Vault through a secretRef.
var commonEnv = concat(appEnv, hasLlmKey ? [ { name: 'LLM_API_KEY', secretRef: 'llm-api-key' } ] : [])

var secrets = hasLlmKey ? [ {
  name: 'llm-api-key'
  keyVaultUrl: '${kv.properties.vaultUri}secrets/llm-api-key'
  identity: identity.id
} ] : []

var registries = [ { server: acr.properties.loginServer, identity: identity.id } ]
var userIdentity = { type: 'UserAssigned', userAssignedIdentities: { '${identity.id}': {} } }

resource ingest 'Microsoft.App/jobs@2025-01-01' = if (deployApps) {
  name: '${prefix}-ingest'
  location: location
  identity: userIdentity
  properties: {
    environmentId: env.id
    workloadProfileName: 'Consumption'
    configuration: {
      triggerType: 'Schedule'
      scheduleTriggerConfig: { cronExpression: '*/10 * * * *', parallelism: 1, replicaCompletionCount: 1 }
      replicaTimeout: 1500 // 25 min, same as TimeoutStartSec on the VPS
      replicaRetryLimit: 0
      secrets: secrets
      registries: registries
    }
    template: {
      containers: [ { name: 'ingest', image: image, args: [ 'ingest' ], env: commonEnv, resources: { cpu: json('1.0'), memory: '2Gi' } } ]
    }
  }
  dependsOn: [ acrPull, kvUser, queueRole, pgFw, llmSecret ]
}

resource pass 'Microsoft.App/jobs@2025-01-01' = if (deployApps) {
  name: '${prefix}-pass'
  location: location
  identity: userIdentity
  properties: {
    environmentId: env.id
    workloadProfileName: 'Consumption'
    configuration: {
      triggerType: 'Schedule'
      scheduleTriggerConfig: { cronExpression: '0 */6 * * *', parallelism: 1, replicaCompletionCount: 1 }
      replicaTimeout: 20700 // 5 h 45 min: killed before the next pass starts
      replicaRetryLimit: 0
      secrets: secrets
      registries: registries
    }
    template: {
      containers: [ { name: 'pass', image: image, args: [ 'pass' ], env: commonEnv, resources: { cpu: json('0.5'), memory: '1Gi' } } ]
    }
  }
  dependsOn: [ acrPull, kvUser, queueRole, pgFw, llmSecret ]
}

resource api 'Microsoft.App/containerApps@2025-01-01' = if (deployApps) {
  name: '${prefix}-api'
  location: location
  identity: userIdentity
  properties: {
    environmentId: env.id
    workloadProfileName: 'Consumption'
    configuration: {
      ingress: { external: true, targetPort: 8080, transport: 'auto', allowInsecure: false }
      secrets: secrets
      registries: registries
    }
    template: {
      containers: [ {
        name: 'api'
        image: image
        args: [ 'api' ]
        env: commonEnv
        resources: { cpu: json('0.5'), memory: '1Gi' }
        probes: [
          { type: 'Liveness', httpGet: { path: '/healthz', port: 8080 }, periodSeconds: 30 }
          { type: 'Readiness', httpGet: { path: '/healthz', port: 8080 }, periodSeconds: 10 }
        ]
      } ]
      scale: {
        minReplicas: 0 // scale to zero when nobody is reading
        maxReplicas: 3
        rules: [ { name: 'http', http: { metadata: { concurrentRequests: '50' } } } ]
      }
    }
  }
  dependsOn: [ acrPull, kvUser, queueRole, pgFw, llmSecret ]
}

// ---------------------------------------------------------------- Azure Function (event-driven)
// Breaking news + paying readers' requests. A queue trigger on `synthesis-requests`
// runs one invocation per message: short, event-driven work (one story, about a
// minute), billed per execution, nothing running while the queue is empty.
// Collect and AI writing stay as Container Apps Jobs (long/heavy, own image).
resource appInsights 'Microsoft.Insights/components@2020-02-02' = if (deployApps) {
  name: names.appInsights
  location: location
  kind: 'web'
  properties: {
    Application_Type: 'web'
    WorkspaceResourceId: logs.id    // invocations land in the same Log Analytics workspace
    DisableLocalAuth: true          // telemetry only accepted with an Entra token from the identity
  }
}
resource metricsRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (deployApps) {
  name: guid(resourceGroup().id, names.appInsights, identity.id, roles.metricsPublisher)
  scope: appInsights
  properties: { principalId: identity.properties.principalId, principalType: 'ServicePrincipal', roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roles.metricsPublisher) }
}

resource fnPlan 'Microsoft.Web/serverfarms@2024-04-01' = if (deployApps) {
  name: names.fnPlan
  location: location
  kind: 'functionapp'
  sku: { name: 'FC1', tier: 'FlexConsumption' }
  properties: { reserved: true } // Linux
}

var fnSettings = concat(appEnv, [
  // Functions host storage, identity-based (no AzureWebJobsStorage connection string)
  { name: 'AzureWebJobsStorage__accountName', value: storage.name }
  { name: 'AzureWebJobsStorage__credential', value: 'managedidentity' }
  { name: 'AzureWebJobsStorage__clientId', value: identity.properties.clientId }
  // Queue trigger connection "SynthesisQueue", identity-based
  { name: 'SynthesisQueue__queueServiceUri', value: storage.properties.primaryEndpoints.queue }
  { name: 'SynthesisQueue__credential', value: 'managedidentity' }
  { name: 'SynthesisQueue__clientId', value: identity.properties.clientId }
  // Application Insights with Entra auth (the connection string is an endpoint, not a secret:
  // local auth is disabled, so only the identity's token can write telemetry)
  { name: 'APPLICATIONINSIGHTS_CONNECTION_STRING', value: deployApps ? appInsights!.properties.ConnectionString : '' }
  { name: 'APPLICATIONINSIGHTS_AUTHENTICATION_STRING', value: 'ClientId=${identity.properties.clientId};Authorization=AAD' }
], hasLlmKey ? [
  // Key Vault reference: the platform resolves it with keyVaultReferenceIdentity below
  { name: 'LLM_API_KEY', value: '@Microsoft.KeyVault(SecretUri=${kv.properties.vaultUri}secrets/llm-api-key)' }
] : [])

resource fnApp 'Microsoft.Web/sites@2024-04-01' = if (deployApps) {
  name: names.fnApp
  location: location
  kind: 'functionapp,linux'
  identity: userIdentity
  properties: {
    serverFarmId: fnPlan.id
    httpsOnly: true
    keyVaultReferenceIdentity: identity.id
    functionAppConfig: {
      deployment: {
        storage: {
          type: 'blobContainer'
          value: '${storage.properties.primaryEndpoints.blob}${names.fnDeployContainer}'
          authentication: { type: 'UserAssignedIdentity', userAssignedIdentityResourceId: identity.id }
        }
      }
      scaleAndConcurrency: { maximumInstanceCount: functionMaxInstances, instanceMemoryMB: 2048 }
      runtime: { name: 'node', version: '22' }
    }
    siteConfig: {
      minTlsVersion: '1.2'
      ftpsState: 'Disabled'
      appSettings: fnSettings
    }
  }
  dependsOn: [ blobRole, queueRole, kvUser, metricsRole, fnDeployContainer, pgFw, llmSecret ]
}
// No FTP / basic-auth publishing: code is deployed with an Entra token (az login or CI OIDC).
resource fnNoFtp 'Microsoft.Web/sites/basicPublishingCredentialsPolicies@2024-04-01' = if (deployApps) {
  parent: fnApp
  name: 'ftp'
  properties: { allow: false }
}
resource fnNoScmBasic 'Microsoft.Web/sites/basicPublishingCredentialsPolicies@2024-04-01' = if (deployApps) {
  parent: fnApp
  name: 'scm'
  properties: { allow: false }
}

// ---------------------------------------------------------------- alerts & budget
resource actionGroup 'Microsoft.Insights/actionGroups@2023-01-01' = {
  name: '${prefix}-alerts'
  location: 'global'
  properties: {
    groupShortName: 'prisma'
    enabled: true
    emailReceivers: [ { name: 'owner', emailAddress: alertEmail, useCommonAlertSchema: true } ]
  }
}

// Same idea as `vigilar-pasada.yml` on GitHub: page the owner when a run report has a red step,
// in a container job (ContainerAppConsoleLogs_CL) or in the Function (App Insights tables).
resource redRunAlert 'Microsoft.Insights/scheduledQueryRules@2023-03-15-preview' = if (deployApps && createLogAlert) {
  name: '${prefix}-red-run'
  location: location
  properties: {
    displayName: 'Prisma: a pipeline run finished with a red step'
    severity: 2
    enabled: true
    scopes: [ logs.id ]
    evaluationFrequency: 'PT15M'
    windowSize: 'PT15M'
    criteria: { allOf: [ {
      query: 'union isfuzzy=true (ContainerAppConsoleLogs_CL | where Log_s has "some steps red" or Log_s has "\\"msg\\":\\"fatal\\""), (AppTraces | where Message has "some steps red"), (AppRequests | where Success == false)'
      timeAggregation: 'Count'
      operator: 'GreaterThan'
      threshold: 0
      failingPeriods: { numberOfEvaluationPeriods: 1, minFailingPeriodsToAlert: 1 }
    } ] }
    actions: { actionGroups: [ actionGroup.id ] }
  }
}

resource budget 'Microsoft.Consumption/budgets@2023-11-01' = if (createBudget) {
  name: '${prefix}-monthly'
  properties: {
    category: 'Cost'
    amount: monthlyBudgetUsd
    timeGrain: 'Monthly'
    timePeriod: { startDate: budgetStartDate }
    notifications: {
      at80: { enabled: true, operator: 'GreaterThan', threshold: 80, contactEmails: [ alertEmail ], thresholdType: 'Forecasted' }
      at100: { enabled: true, operator: 'GreaterThan', threshold: 100, contactEmails: [ alertEmail ], thresholdType: 'Actual' }
    }
  }
}

output acrName string = acr.name
output acrLoginServer string = acr.properties.loginServer
output apiUrl string = deployApps ? 'https://${api!.properties.configuration.ingress.fqdn}' : ''
output functionAppName string = deployApps ? fnApp.name : ''
output pgHost string = pg.properties.fullyQualifiedDomainName
output identityName string = identity.name
output queueUrl string = storage.properties.primaryEndpoints.queue
output keyVault string = kv.name
