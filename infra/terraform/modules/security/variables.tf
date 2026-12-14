variable "security_contact_email" {
  description = "Email address for Defender for Cloud security alerts"
  type        = string
}
variable "subscription_id" {
  description = "Target Azure subscription ID"
  type        = string
}
variable "enable_defender_for_servers" {
  description = "Enable Defender for Servers P2"
  type        = bool
  default     = false
}

variable "defender_for_servers_plan" {
  description = "Defender for Servers plan when enabled: P1 or P2"
  type        = string
  default     = "P2"
  validation {
    condition     = contains(["P1", "P2"], var.defender_for_servers_plan)
    error_message = "defender_for_servers_plan must be P1 or P2."
  }
}
variable "enable_defender_for_containers" {
  description = "Enable Defender for Containers"
  type        = bool
  default     = false
}
variable "enable_defender_for_databases" {
  description = "Enable Defender for Databases (SQL + OSS)"
  type        = bool
  default     = false
}
variable "enable_defender_for_key_vault" {
  description = "Enable Defender for Key Vault (recommended for prod, low cost)"
  type        = bool
  default     = true
}

variable "enable_defender_for_storage" {
  description = "Enable the paid Defender for Storage V2 plan. Disabled by default for startup cost control."
  type        = bool
  default     = false
}
