// Dedicated model deployment for evaluation judging, so judge calls do not compete with the agent's own deployment
// for tokens-per-minute capacity (the main cause of multi-hour evaluation runs under throttling).

targetScope = 'resourceGroup'

@description('Name of the existing Foundry account.')
param accountName string

@description('Name of the new judge deployment.')
param deploymentName string = 'eval-judge'

@description('Model to deploy for judging. A fast, non-reasoning-heavy model keeps evaluations quick.')
param modelName string = 'gpt-6-luna'

param modelVersion string = '2026-09-22'

@description('Capacity in thousands of tokens per minute.')
param capacity int = 125

resource account 'Microsoft.CognitiveServices/accounts@2025-04-01-preview' existing = {
  name: accountName
}

resource judge 'Microsoft.CognitiveServices/accounts/deployments@2025-04-01-preview' = {
  parent: account
  name: deploymentName
  sku: {
    name: 'GlobalStandard'
    capacity: capacity
  }
  properties: {
    model: {
      format: 'OpenAI'
      name: modelName
      version: modelVersion
    }
  }
}

output judgeDeployment string = judge.name
