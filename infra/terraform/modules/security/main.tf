terraform {
  # 1.8 or later: the security contact moves from an azurerm to an azapi resource with a moved block.
  required_version = ">= 1.8.0"

  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.0"
    }
    azapi = {
      source  = "Azure/azapi"
      version = "~> 2.0"
    }
  }
}

# CSPM Free — always enabled
resource "azurerm_security_center_subscription_pricing" "cspm" {
  tier          = "Free"
  resource_type = "CloudPosture"
}

# Defender for Servers
resource "azurerm_security_center_subscription_pricing" "servers" {
  tier          = var.enable_defender_for_servers ? "Standard" : "Free"
  resource_type = "VirtualMachines"
  subplan       = var.enable_defender_for_servers ? var.defender_for_servers_plan : null
}

# Defender for Containers
resource "azurerm_security_center_subscription_pricing" "containers" {
  tier          = var.enable_defender_for_containers ? "Standard" : "Free"
  resource_type = "Containers"
}

# Defender for Azure SQL
resource "azurerm_security_center_subscription_pricing" "sql" {
  tier          = var.enable_defender_for_databases ? "Standard" : "Free"
  resource_type = "SqlServers"
}

# Defender for OSS Databases
resource "azurerm_security_center_subscription_pricing" "oss_db" {
  tier          = var.enable_defender_for_databases ? "Standard" : "Free"
  resource_type = "OpenSourceRelationalDatabases"
}

# Defender for Key Vault
resource "azurerm_security_center_subscription_pricing" "keyvault" {
  tier          = var.enable_defender_for_key_vault ? "Standard" : "Free"
  resource_type = "KeyVaults"
  subplan       = "PerKeyVault"
}

# Defender for ARM
resource "azurerm_security_center_subscription_pricing" "arm" {
  tier          = "Standard"
  resource_type = "Arm"
  subplan       = "PerSubscription"
}

# Defender for Storage V2 — opt in only when the workload justifies the added cost
resource "azurerm_security_center_subscription_pricing" "storage" {
  tier          = var.enable_defender_for_storage ? "Standard" : "Free"
  resource_type = "StorageAccounts"
  subplan       = var.enable_defender_for_storage ? "DefenderForStorageV2" : null
}

# Security contact. Managed with azapi because azurerm_security_center_contact cannot set the
# minimum alert severity (Azure then applies High). Same settings as infra/bicep/modules/defender.bicep:
# alert emails on, Owner role notified, alerts of Medium severity and above.
resource "azapi_resource" "security_contact" {
  type      = "Microsoft.Security/securityContacts@2023-12-01-preview"
  name      = "default"
  parent_id = "/subscriptions/${var.subscription_id}"

  body = {
    properties = {
      emails    = var.security_contact_email
      isEnabled = true
      notificationsByRole = {
        state = "On"
        roles = ["Owner"]
      }
      notificationsSources = [
        {
          sourceType      = "Alert"
          minimalSeverity = "Medium"
        }
      ]
    }
  }
}

# Deployments made before this change have the contact in state as azurerm_security_center_contact.
# azapi moves that state entry by resource ID, so upgrading updates the contact in place.
moved {
  from = azurerm_security_center_contact.default
  to   = azapi_resource.security_contact
}
