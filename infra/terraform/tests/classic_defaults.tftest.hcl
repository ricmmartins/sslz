mock_provider "azurerm" {
  override_resource {
    target = module.security.azurerm_security_center_subscription_pricing.cspm
  }
  override_resource {
    target = module.security.azurerm_security_center_subscription_pricing.servers
  }
  override_resource {
    target = module.security.azurerm_security_center_subscription_pricing.containers
  }
  override_resource {
    target = module.security.azurerm_security_center_subscription_pricing.sql
  }
  override_resource {
    target = module.security.azurerm_security_center_subscription_pricing.oss_db
  }
  override_resource {
    target = module.security.azurerm_security_center_subscription_pricing.keyvault
  }
  override_resource {
    target = module.security.azurerm_security_center_subscription_pricing.arm
  }
  override_resource {
    target = module.security.azurerm_security_center_subscription_pricing.storage
  }
}

mock_provider "azapi" {}

mock_provider "azurerm" {
  alias = "defender_workspace"

  override_resource {
    target = azurerm_security_center_workspace.defender[0]
  }
}

# D6 (findings B3-15, B3-16): the new parameters keep today's defaults, so the classic configuration
# (terraform.tfvars.example) plans exactly as before; only the agent's generated values differ.
variables {
  subscription_id                  = "00000000-0000-0000-0000-000000000000"
  resource_provider_registrations  = "none"
  resource_providers_to_register   = []
  company_name                     = "mycompany"
  environment                      = "prod"
  budget_alert_emails              = ["platform-team@mycompany.com", "cto@mycompany.com"]
  security_contact_email           = "security@mycompany.com"
  monthly_budget_amount            = 5000
  budget_start_date                = "2026-03-01T00:00:00Z"
  location                         = "eastus2"
  deploy_networking                = true
  enable_defender_for_containers   = false
  enable_defender_for_storage      = false
  log_analytics_workspace_location = "eastus2"
  tags = {
    costCenter = "engineering"
  }
}

run "classic_prod_keeps_todays_values" {
  command = plan

  assert {
    condition     = module.security.defender_for_servers_tier == "Standard" && module.security.defender_for_servers_subplan == "P2"
    error_message = "The classic prod configuration must keep Defender for Servers Plan 2."
  }
  assert {
    condition     = join(",", module.networking[0].app_subnet_delegations) == "Microsoft.Web/serverFarms" && join(",", flatten(module.networking[0].app_subnet_delegation_actions)) == "Microsoft.Network/virtualNetworks/subnets/action"
    error_message = "The classic configuration must keep the App Service delegation on the app subnet."
  }
  assert {
    condition     = one(module.networking[0].vnet_address_space) == "10.0.0.0/16"
    error_message = "The classic prod VNet must stay 10.0.0.0/16."
  }
}

run "classic_nonprod_keeps_todays_values" {
  command = plan

  variables {
    environment = "nonprod"
  }

  assert {
    condition     = module.security.defender_for_servers_tier == "Free" && module.security.defender_for_servers_subplan == null
    error_message = "The classic nonprod configuration must keep Defender for Servers off."
  }
  assert {
    condition     = one(module.networking[0].vnet_address_space) == "10.1.0.0/16"
    error_message = "The classic nonprod VNet must stay 10.1.0.0/16."
  }
}

run "defender_for_servers_plan_1" {
  command = plan

  variables {
    defender_for_servers_plan = "P1"
  }

  assert {
    condition     = module.security.defender_for_servers_subplan == "P1"
    error_message = "defender_for_servers_plan must set the Defender for Servers subplan."
  }
}

run "defender_for_servers_plan_rejects_other_values" {
  command = plan

  variables {
    defender_for_servers_plan = "P3"
  }

  expect_failures = [var.defender_for_servers_plan]
}

run "app_subnet_without_delegation" {
  command = plan

  variables {
    app_subnet_delegation = "none"
  }

  assert {
    condition     = length(module.networking[0].app_subnet_delegations) == 0
    error_message = "app_subnet_delegation = none must leave the app subnet undelegated (AKS)."
  }
}

run "app_subnet_container_apps_delegation" {
  command = plan

  variables {
    app_subnet_delegation = "Microsoft.App/environments"
  }

  assert {
    condition     = join(",", module.networking[0].app_subnet_delegations) == "Microsoft.App/environments" && length(module.networking[0].app_subnet_delegation_actions[0]) == 0
    error_message = "A Container Apps delegation must carry no subnet join action."
  }
}

run "generated_distinct_nonprod_address_space" {
  command = plan

  variables {
    environment         = "nonprod"
    vnet_address_prefix = "10.2.0.0/16"
  }

  assert {
    condition     = one(module.networking[0].vnet_address_space) == "10.2.0.0/16"
    error_message = "An explicit vnet_address_prefix must override the per-environment default."
  }
}
