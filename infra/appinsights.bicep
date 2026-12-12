// Creates Application Insights (workspace-based) and connects it to an EXISTING Foundry project
// so hosted-agent traces, requests and evaluation results flow to App Insights.

targetScope = 'resourceGroup'

@description('Name of the existing Foundry account (Microsoft.CognitiveServices/accounts).')
param accountName string

@description('Name of the existing Foundry project under the account.')
param projectName string

param location string = resourceGroup().location

@description('Suffix used for the monitoring resources.')
param namePrefix string = 'evalloop'

resource law 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: 'law-${namePrefix}'
  location: location
  properties: {
    sku: { name: 'PerGB2018' }
    retentionInDays: 30
  }
}

resource appi 'Microsoft.Insights/components@2020-02-02' = {
  name: 'appi-${namePrefix}'
  location: location
  kind: 'web'
  properties: {
    Application_Type: 'web'
    WorkspaceResourceId: law.id
  }
}

resource account 'Microsoft.CognitiveServices/accounts@2025-04-01-preview' existing = {
  name: accountName
}

resource project 'Microsoft.CognitiveServices/accounts/projects@2025-04-01-preview' existing = {
  parent: account
  name: projectName
}

resource appiConnection 'Microsoft.CognitiveServices/accounts/projects/connections@2025-04-01-preview' = {
  parent: project
  name: appi.name
  properties: {
    category: 'AppInsights'
    target: appi.id
    authType: 'ApiKey'
    isSharedToAll: true
    credentials: {
      key: appi.properties.ConnectionString
    }
    metadata: {
      ApiType: 'Azure'
      ResourceId: appi.id
    }
  }
}

// Scheduled (continuous) trace evaluation reads traces with the project's managed identity.
var readerRoleId = 'acdd72a7-3385-48ef-bd42-f606fba81ae7' // Reader
var logAnalyticsReaderRoleId = '73c42c96-874c-492b-b04d-ab87d138a893' // Log Analytics Reader

resource appiReader 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: appi
  name: guid(appi.id, project.id, readerRoleId)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', readerRoleId)
    principalId: project.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

resource lawReader 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: law
  name: guid(law.id, project.id, logAnalyticsReaderRoleId)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', logAnalyticsReaderRoleId)
    principalId: project.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

var azureAiUserRoleId = '53ca6127-db72-4b80-b1b0-d745d6d5456d' // Azure AI User

resource projectAiUser 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  scope: project
  name: guid(project.id, project.id, azureAiUserRoleId)
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', azureAiUserRoleId)
    principalId: project.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

output appInsightsName string = appi.name
output appInsightsId string = appi.id
output logAnalyticsWorkspaceId string = law.properties.customerId
