# Test fixture: the security contact as deployments made before the azapi change have it in state
# (module.security.azurerm_security_center_contact.default). Used by tests/upgrade/security_contact_upgrade.tftest.hcl.
terraform {
  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.0"
    }
  }
}

variable "subscription_id" {
  type = string
}

variable "security_contact_email" {
  type = string
}

provider "azurerm" {
  features {}
  subscription_id                 = var.subscription_id
  resource_provider_registrations = "none"
}

module "security" {
  source                 = "./security"
  security_contact_email = var.security_contact_email
}
