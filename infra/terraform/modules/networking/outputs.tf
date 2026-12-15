output "vnet_id" {
  description = "Virtual network resource ID"
  value       = azurerm_virtual_network.this.id
}

output "vnet_name" {
  description = "Virtual network name"
  value       = azurerm_virtual_network.this.name
}

output "aks_subnet_id" {
  description = "AKS subnet resource ID"
  value       = azurerm_subnet.aks.id
}

output "app_subnet_id" {
  description = "App subnet resource ID"
  value       = azurerm_subnet.app.id
}

output "data_subnet_id" {
  description = "Data subnet resource ID"
  value       = azurerm_subnet.data.id
}

output "shared_subnet_id" {
  description = "Shared subnet resource ID"
  value       = azurerm_subnet.shared.id
}

output "container_apps_subnet_id" {
  description = "Dedicated nondelegated /23 Container Apps infrastructure subnet resource ID"
  value       = var.include_container_apps_subnet ? azurerm_subnet.container_apps[0].id : null
}

output "aks_ingress_nsg_rules" {
  description = "Deterministic AKS ingress NSG rules"
  value       = local.aks_security_rules
}

output "vnet_address_space" {
  description = "VNet address space"
  value       = azurerm_virtual_network.this.address_space
}

output "app_subnet_delegations" {
  description = "Service delegations on the app subnet; empty when app_subnet_delegation is none"
  value       = [for delegation in azurerm_subnet.app.delegation : delegation.service_delegation[0].name]
}

output "app_subnet_delegation_actions" {
  description = "Actions of each app subnet delegation"
  value       = [for delegation in azurerm_subnet.app.delegation : delegation.service_delegation[0].actions]
}

output "remote_network_nsg_rules" {
  description = "NSG rules for the remote network on the AKS subnet; empty unless remote_network_prefixes is set"
  value       = local.remote_network_aks_rules
}
