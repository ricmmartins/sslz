# D9: remote network NSG rules. The VirtualNetwork service tag includes ranges reached over a VPN or peering; with
# remote_network_prefixes set, every NSG denies them and the AKS subnet may reach only the reviewed flows.

mock_provider "azurerm" {}

variables {
  location            = "centralus"
  resource_group_name = "rg-lumora-prod-networking"
  vnet_name           = "vnet-lumora-prod"
  vnet_address_prefix = "10.10.0.0/16"
}

run "empty_adds_no_rules" {
  command = plan

  assert {
    condition     = toset([for rule in azurerm_network_security_group.aks.security_rule : rule.name]) == toset(["AllowAzureLoadBalancerInbound", "AllowVNetInbound", "DenyAllInbound"])
    error_message = "Without remote prefixes the AKS NSG keeps exactly today's rules."
  }

  assert {
    condition     = toset([for rule in azurerm_network_security_group.app.security_rule : rule.name]) == toset(["DenyAllInbound"])
    error_message = "Without remote prefixes the app NSG keeps exactly today's rules."
  }

  assert {
    condition     = length(azurerm_network_security_group.data.security_rule) == 3 && length(azurerm_network_security_group.shared.security_rule) == 1
    error_message = "Without remote prefixes the data and shared NSGs keep exactly today's rules."
  }

  assert {
    condition     = length(output.remote_network_nsg_rules) == 0
    error_message = "Without remote prefixes there are no remote network rules."
  }
}

run "scenario_3_denies_google_cloud_and_allows_cloud_sql" {
  command = plan

  variables {
    remote_network_prefixes = ["10.50.0.0/16"]
    remote_network_allowed_outbound = [
      { destination_prefix = "10.50.8.3/32", port = 5432, protocol = "Tcp" },
    ]
  }

  assert {
    condition = one([
      for rule in azurerm_network_security_group.aks.security_rule : rule
      if rule.name == "DenyRemoteNetworkInbound" && rule.priority == 115 && rule.direction == "Inbound" && rule.access == "Deny" && rule.source_address_prefix == "10.50.0.0/16"
    ]) != null
    error_message = "The AKS NSG denies the remote network inbound at 115."
  }

  assert {
    condition = alltrue([
      for rule in azurerm_network_security_group.aks.security_rule :
      one([for deny in azurerm_network_security_group.aks.security_rule : deny.priority if deny.name == "DenyRemoteNetworkInbound"]) < rule.priority
      if rule.name == "AllowVNetInbound"
    ])
    error_message = "The remote deny comes before AllowVNetInbound."
  }

  assert {
    condition = one([
      for rule in azurerm_network_security_group.aks.security_rule : rule
      if rule.name == "AllowRemoteNetworkOutbound1" && rule.priority == 200 && rule.direction == "Outbound" && rule.access == "Allow" && rule.protocol == "Tcp" && rule.source_address_prefix == "10.10.0.0/20" && rule.destination_address_prefix == "10.50.8.3/32" && rule.destination_port_range == "5432"
    ]) != null
    error_message = "The AKS subnet may reach only the Cloud SQL private IP on TCP 5432."
  }

  assert {
    condition = alltrue([
      for nsg in [azurerm_network_security_group.aks, azurerm_network_security_group.app, azurerm_network_security_group.data, azurerm_network_security_group.shared] :
      one([
        for rule in nsg.security_rule : rule
        if rule.name == "DenyRemoteNetworkOutbound" && rule.priority == 300 && rule.direction == "Outbound" && rule.access == "Deny" && rule.destination_address_prefix == "10.50.0.0/16"
      ]) != null
    ])
    error_message = "Every NSG denies the rest of the remote network outbound at 300."
  }

  assert {
    condition     = jsonencode([for rule in output.remote_network_nsg_rules : rule.name]) == jsonencode(["DenyRemoteNetworkInbound", "AllowRemoteNetworkOutbound1", "DenyRemoteNetworkOutbound"])
    error_message = "The output lists the AKS remote network rules in order."
  }
}

run "container_apps_profile_denies_remote_network" {
  command = plan

  variables {
    include_container_apps_subnet = true
    remote_network_prefixes       = ["10.50.0.0/16"]
  }

  assert {
    condition     = toset([for rule in azurerm_network_security_group.container_apps[0].security_rule : rule.name]) == toset(["AllowAzureLoadBalancerInbound", "AllowVNetInbound", "DenyAllInbound", "DenyRemoteNetworkInbound", "DenyRemoteNetworkOutbound"])
    error_message = "The Container Apps NSG denies the remote network in and out."
  }
}

run "flows_without_prefixes_are_refused" {
  command = plan

  variables {
    remote_network_allowed_outbound = [
      { destination_prefix = "10.50.8.3/32", port = 5432, protocol = "Tcp" },
    ]
  }

  expect_failures = [azurerm_network_security_group.aks]
}

run "reserved_priority_collision_is_refused" {
  command = plan

  variables {
    remote_network_prefixes             = ["10.50.0.0/16"]
    aks_ingress_reserved_nsg_priorities = [115]
  }

  expect_failures = [azurerm_network_security_group.aks]
}

run "bad_flow_is_refused" {
  command = plan

  variables {
    remote_network_prefixes = ["10.50.0.0/16"]
    remote_network_allowed_outbound = [
      { destination_prefix = "10.50.8.3/32", port = 70000, protocol = "Icmp" },
    ]
  }

  expect_failures = [var.remote_network_allowed_outbound]
}
