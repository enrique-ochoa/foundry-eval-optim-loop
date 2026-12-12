[CmdletBinding()]
param(
  # ARM resource id of an EXISTING Foundry project, e.g.
  # /subscriptions/<sub>/resourceGroups/<rg>/providers/Microsoft.CognitiveServices/accounts/<account>/projects/<project>
  [Parameter(Mandatory = $true)] [string] $ProjectId,
  # Name of an existing chat model deployment in that project the agent will use.
  [Parameter(Mandatory = $true)] [string] $Model,
  [string] $EnvName = "support-agent-dev",
  # Skip creating Application Insights (use when the project already has one connected).
  [switch] $SkipAppInsights
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$agent = Join-Path $root "agent"

if ($ProjectId -notmatch "^/subscriptions/([^/]+)/resourceGroups/([^/]+)/providers/Microsoft\.CognitiveServices/accounts/([^/]+)/projects/([^/]+)$") {
  throw "ProjectId must be the ARM id of a Foundry project (.../accounts/<account>/projects/<project>)."
}
$sub, $rg, $account, $project = $Matches[1], $Matches[2], $Matches[3], $Matches[4]

Write-Host "Checking tools..." -ForegroundColor Cyan
foreach ($t in "az", "azd", "node", "npm") { if (-not (Get-Command $t -ErrorAction SilentlyContinue)) { throw "$t is not installed or not on PATH." } }
az account show --query id -o tsv | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Run 'az login' first." }
az account set --subscription $sub

Write-Host "Installing azd extensions..." -ForegroundColor Cyan
azd extension install azure.ai.agents 2>$null
azd extension install azure.ai.evaluations 2>$null
azd extension update azure.ai.agents 2>$null

$resource = az resource show --ids $ProjectId -o json | ConvertFrom-Json
$location = $resource.location
$endpoint = $resource.properties.endpoints.'AI Foundry API'
if (-not $endpoint) { throw "Could not read the project endpoint from $ProjectId." }

$deployments = az cognitiveservices account deployment list -g $rg -n $account --query "[].name" -o tsv
if ($deployments -notcontains $Model) { throw "Model deployment '$Model' not found. Available: $($deployments -join ', ')" }

Write-Host "Configuring azd environment '$EnvName'..." -ForegroundColor Cyan
Push-Location $agent
try {
  azd env new $EnvName --no-prompt 2>$null
  azd env select $EnvName
  $values = @{
    AZURE_SUBSCRIPTION_ID = $sub
    AZURE_RESOURCE_GROUP = $rg
    AZURE_LOCATION = $location
    AZURE_AI_ACCOUNT_NAME = $account
    AZURE_AI_PROJECT_NAME = $project
    AZURE_AI_PROJECT_ID = $ProjectId
    AZURE_AI_PROJECT_ENDPOINT = $endpoint
    FOUNDRY_PROJECT_ENDPOINT = $endpoint
    AZURE_AI_MODEL_DEPLOYMENT_NAME = $Model
    USE_EXISTING_AI_PROJECT = "true"
  }
  foreach ($k in $values.Keys) { azd env set $k $values[$k] | Out-Null }
} finally { Pop-Location }

# Point the committed config at this project / model.
$azureYaml = Join-Path $agent "azure.yaml"
(Get-Content $azureYaml -Raw) -replace "(?m)^(\s*endpoint:\s*).*$", "`${1}$endpoint" | Set-Content $azureYaml -NoNewline
$meta = Join-Path $agent "src\support-agent\.agent_configs\baseline\metadata.yaml"
(Get-Content $meta -Raw) -replace "(?m)^model:.*$", "model: $Model" | Set-Content $meta -NoNewline
$envFile = Join-Path $agent "src\support-agent\.env"
"FOUNDRY_PROJECT_ENDPOINT=`"$endpoint`"`nAZURE_AI_MODEL_DEPLOYMENT_NAME=`"$Model`"`n" | Set-Content $envFile -NoNewline

if (-not $SkipAppInsights) {
  Write-Host "Creating Application Insights and connecting it to the project..." -ForegroundColor Cyan
  $out = az deployment group create -g $rg -n evalloop-appinsights -f (Join-Path $root "infra\appinsights.bicep") `
    -p accountName=$account projectName=$project --query properties.outputs -o json | ConvertFrom-Json
  Push-Location $agent
  azd env set APPLICATIONINSIGHTS_RESOURCE_ID $out.appInsightsId.value | Out-Null
  azd env set LOG_ANALYTICS_WORKSPACE_ID $out.logAnalyticsWorkspaceId.value | Out-Null
  Pop-Location
}

Write-Host "Installing UI/backend dependencies..." -ForegroundColor Cyan
Push-Location $root
npm run install:all
npm run build
Pop-Location

Write-Host "`nDone. Start the demo with:  npm start   (then open http://127.0.0.1:8787)" -ForegroundColor Green
Write-Host "Deploy the agent from the UI (step 1) or with:  cd agent; azd deploy"
