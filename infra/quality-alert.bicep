// Push alert: Application Insights evaluation results -> Azure Monitor alert -> Logic App -> GitHub repository_dispatch.
// When the pass rate of the continuous (scheduled) evaluation falls below the threshold, the refresh workflow
// (.github/workflows/10-refresh-dataset.yml) is started. Push alternative to the pull workflow 09-quality-alert.yml.

targetScope = 'resourceGroup'

@description('Name of the Log Analytics workspace behind Application Insights (created by appinsights.bicep).')
param logAnalyticsWorkspaceName string = 'law-evalloop'

@description('Foundry agent whose evaluation results are watched.')
param agentName string = 'support-agent'

@description('Alert when the pass rate of evaluator results in the window is below this value (0-1).')
param threshold string = '0.75'

@description('Minimum number of evaluation results in the window before the alert may fire.')
param minSamples int = 30

@description('GitHub owner (user or organization) of the repository that holds the workflows.')
param githubOwner string

@description('GitHub repository name.')
param githubRepo string

@description('repository_dispatch event type that workflow 10 listens for.')
param dispatchEventType string = 'quality-alert'

@description('GitHub token allowed to create repository_dispatch events (fine-grained token with Contents: write, or a GitHub App installation token).')
@secure()
param githubToken string

param location string = resourceGroup().location
param namePrefix string = 'evalloop'

resource law 'Microsoft.OperationalInsights/workspaces@2023-09-01' existing = {
  name: logAnalyticsWorkspaceName
}

// 1. Logic App: receives the alert and calls the GitHub dispatch API. It holds the GitHub credential because an
//    action group webhook cannot send an Authorization header.
resource dispatchApp 'Microsoft.Logic/workflows@2019-05-01' = {
  name: 'logic-${namePrefix}-quality-alert'
  location: location
  properties: {
    state: 'Enabled'
    definition: {
      '$schema': 'https://schema.management.azure.com/providers/Microsoft.Logic/schemas/2016-06-01/workflowdefinition.json#'
      contentVersion: '1.0.0.0'
      parameters: {
        githubToken: { type: 'SecureString' }
      }
      triggers: {
        manual: {
          type: 'Request'
          kind: 'Http'
          inputs: {
            schema: {}
          }
        }
      }
      actions: {
        dispatchRefresh: {
          type: 'Http'
          runAfter: {}
          inputs: {
            method: 'POST'
            uri: 'https://api.github.com/repos/${githubOwner}/${githubRepo}/dispatches'
            headers: {
              Accept: 'application/vnd.github+json'
              Authorization: '@{concat(\'Bearer \', parameters(\'githubToken\'))}'
              'X-GitHub-Api-Version': '2022-11-28'
              'User-Agent': 'foundry-eval-loop-quality-alert'
            }
            body: {
              event_type: dispatchEventType
              client_payload: {
                agent: agentName
                threshold: threshold
                alertRule: '@{coalesce(triggerBody()?[\'data\']?[\'essentials\']?[\'alertRule\'], \'quality-alert\')}'
                firedAt: '@{utcNow()}'
              }
            }
          }
        }
      }
      outputs: {}
    }
    parameters: {
      githubToken: {
        value: githubToken
      }
    }
  }
}

// 2. Action group that calls the Logic App.
resource actionGroup 'Microsoft.Insights/actionGroups@2023-01-01' = {
  name: 'ag-${namePrefix}-quality-alert'
  location: 'Global'
  properties: {
    groupShortName: 'qualityalrt'
    enabled: true
    logicAppReceivers: [
      {
        name: 'dispatch-github-refresh'
        resourceId: dispatchApp.id
        callbackUrl: listCallbackUrl('${dispatchApp.id}/triggers/manual', '2019-05-01').value
        useCommonAlertSchema: true
      }
    ]
  }
}

// 3. Scheduled query alert on the evaluation results that Foundry writes to Application Insights.
//    Scheduled (continuous) runs carry gen_ai.evaluation.azure_ai_scheduled = "time_based"; one-off evaluations
//    started by people or pipelines carry "one_off" and are ignored.
var query = join([
  'AppEvents'
  '| where TimeGenerated > ago(2h) and Name == "gen_ai.evaluation.result"'
  '| extend p = todynamic(Properties), ip = todynamic(tostring(todynamic(Properties)["internal_properties"]))'
  '| where tostring(p["gen_ai.agent.name"]) == "${agentName}"'
  '| where tostring(ip["gen_ai.evaluation.azure_ai_scheduled"]) == "time_based"'
  '| summarize samples = count(), passRate = countif(tostring(p["gen_ai.evaluation.score.label"]) == "pass") * 1.0 / count()'
  '| where samples >= ${minSamples} and passRate < ${threshold}'
], '\n')

resource qualityAlert 'Microsoft.Insights/scheduledQueryRules@2022-06-15' = {
  name: 'alert-${namePrefix}-agent-quality'
  location: location
  properties: {
    displayName: 'Agent quality below ${threshold} (${agentName})'
    description: 'The pass rate of the continuous evaluation of ${agentName} is below ${threshold}. Starts the dataset refresh workflow.'
    severity: 2
    enabled: true
    scopes: [
      law.id
    ]
    evaluationFrequency: 'PT15M'
    windowSize: 'PT2H'
    muteActionsDuration: 'PT24H'
    criteria: {
      allOf: [
        {
          query: query
          timeAggregation: 'Count'
          operator: 'GreaterThan'
          threshold: 0
          failingPeriods: {
            numberOfEvaluationPeriods: 1
            minFailingPeriodsToAlert: 1
          }
        }
      ]
    }
    actions: {
      actionGroups: [
        actionGroup.id
      ]
    }
  }
}

output alertRuleName string = qualityAlert.name
output actionGroupName string = actionGroup.name
output logicAppName string = dispatchApp.name
