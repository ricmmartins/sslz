terraform {
  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.0"
    }
  }
}

variable "security_contact_email" {
  type = string
}

# The resource exactly as modules/security/main.tf declared it before the azapi change.
resource "azurerm_security_center_contact" "default" {
  name                = "default"
  email               = var.security_contact_email
  alert_notifications = true
  alerts_to_admins    = true
}

output "security_contact_id" {
  value = azurerm_security_center_contact.default.id
}
