// Makes the user-assigned managed identity the Microsoft Entra admin of the
// PostgreSQL server. In its own module because the admin's resource name is the
// identity's principal id, which is only known once the identity exists
// (a module parameter may take such a value; a resource name in main.bicep may not).
param serverName string
param principalId string
param principalName string

resource pg 'Microsoft.DBforPostgreSQL/flexibleServers@2024-08-01' existing = {
  name: serverName
}

resource admin 'Microsoft.DBforPostgreSQL/flexibleServers/administrators@2024-08-01' = {
  parent: pg
  name: principalId
  properties: { principalType: 'ServicePrincipal', principalName: principalName, tenantId: subscription().tenantId }
}
