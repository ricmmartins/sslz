# Run with: terraform init -backend=false -test-directory=tests/upgrade
#           terraform test -test-directory=tests/upgrade
# It lives outside tests/ so that terraform init and terraform test keep working on Terraform 1.8+:
# run-block state_key, which this test needs to share state between the two runs, is newer.
#
# Upgrade path for finding 11: a deployment made with azurerm_security_center_contact must keep its
# security contact when it moves to azapi_resource. The first run builds that old state; the second
# plans the current configuration on the same state.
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
  override_resource {
    target = module.security.azurerm_security_center_contact.default
    values = {
      id = "/subscriptions/22222222-2222-2222-2222-222222222222/providers/Microsoft.Security/securityContacts/default"
    }
  }
}

mock_provider "azurerm" {
  alias = "defender_workspace"
}

mock_provider "azapi" {}

variables {
  subscription_id                 = "22222222-2222-2222-2222-222222222222"
  resource_provider_registrations = "none"
  resource_providers_to_register  = []
  location                        = "eastus2"
  company_name                    = "contoso"
  environment                     = "nonprod"
  deploy_networking               = false
  monthly_budget_amount           = 500
  budget_alert_emails             = ["budget-alerts@example.invalid"]
  security_contact_email          = "security-alerts@example.invalid"
  budget_start_date               = "2026-08-01T00:00:00Z"
  allowed_locations               = ["eastus2"]
}

run "deployment_before_azapi" {
  state_key = "upgrade"

  module {
    source = "./tests/upgrade/fixtures/security_contact_v1"
  }

  assert {
    condition     = module.security.security_contact_id == "/subscriptions/22222222-2222-2222-2222-222222222222/providers/Microsoft.Security/securityContacts/default"
    error_message = "The fixture must leave the old azurerm contact in state."
  }
}

run "upgrade_moves_contact_in_place" {
  command   = plan
  state_key = "upgrade"

  # A create would leave the id unknown at plan time; only a move of the existing state entry keeps it.
  assert {
    condition     = module.security.security_contact_id == "/subscriptions/22222222-2222-2222-2222-222222222222/providers/Microsoft.Security/securityContacts/default"
    error_message = "The upgrade must move the existing contact into azapi_resource, not create a new one."
  }

  assert {
    condition     = module.security.security_contact_properties.notificationsSources[0].minimalSeverity == "Medium"
    error_message = "The contact must alert on Medium severity and above, like Bicep."
  }

  assert {
    condition     = module.security.security_contact_properties.notificationsByRole.roles == ["Owner"] && module.security.security_contact_properties.emails == "security-alerts@example.invalid"
    error_message = "Email and Owner notification must stay as before."
  }
}
