output "defender_for_storage_enabled" {
  description = "Whether the paid Defender for Storage V2 plan is enabled"
  value       = var.enable_defender_for_storage
}

output "defender_for_storage_tier" {
  description = "Configured Defender for Storage pricing tier"
  value       = azurerm_security_center_subscription_pricing.storage.tier
}

output "defender_for_storage_subplan" {
  description = "Configured Defender for Storage subplan, or null when disabled"
  value       = azurerm_security_center_subscription_pricing.storage.subplan
}

output "security_contact_id" {
  description = "Resource ID of the Defender for Cloud security contact (default)."
  value       = azapi_resource.security_contact.id
}

output "security_contact_properties" {
  description = "Settings sent for the security contact: emails, Owner notification and minimum alert severity."
  value       = azapi_resource.security_contact.body.properties
}

output "defender_for_servers_tier" {
  description = "Configured Defender for Servers pricing tier"
  value       = azurerm_security_center_subscription_pricing.servers.tier
}

output "defender_for_servers_subplan" {
  description = "Configured Defender for Servers plan (P1 or P2), or null when disabled"
  value       = azurerm_security_center_subscription_pricing.servers.subplan
}
