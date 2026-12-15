variable "location" {
  description = "Azure region"
  type        = string
}
variable "resource_group_name" {
  description = "Resource group name"
  type        = string
}
variable "vnet_name" {
  description = "Virtual network name"
  type        = string
}
variable "vnet_address_prefix" {
  description = "VNet address prefix (e.g., 10.0.0.0/16)"
  type        = string
}
variable "app_subnet_delegation" {
  description = "Service delegation for the app subnet (e.g., Microsoft.Web/serverFarms for App Service, Microsoft.App/environments for Container Apps), or none for no delegation (AKS)"
  type        = string
  default     = "Microsoft.Web/serverFarms"
}
variable "include_container_apps_subnet" {
  description = "Include the dedicated nonproduction Container Apps cool-profile subnet"
  type        = bool
  default     = false
}
variable "aks_ingress_mode" {
  description = "Explicit AKS ingress mode"
  type        = string
  default     = "not-applicable"
  validation {
    condition     = contains(["not-applicable", "private", "public-azure-load-balancer"], var.aks_ingress_mode)
    error_message = "aks_ingress_mode must be not-applicable, private, or public-azure-load-balancer."
  }
}
variable "aks_ingress_frontend_port" {
  description = "Reviewed public frontend port; zero when not applicable"
  type        = number
  default     = 0
}
variable "aks_ingress_backend_node_port" {
  description = "Exact AKS backend NodePort; zero when not applicable"
  type        = number
  default     = 0
}
variable "aks_ingress_health_probe_source_prefix" {
  description = "Azure Load Balancer health probe service tag; empty when public ingress is not selected"
  type        = string
  default     = ""
}
variable "aks_ingress_source_prefixes" {
  description = "Reviewed public client source prefixes for the exact NodePort"
  type        = list(string)
  default     = []
}
variable "aks_ingress_reserved_nsg_priorities" {
  description = "Existing AKS NSG priorities that generated rules must not collide with"
  type        = list(number)
  default     = []
}
variable "remote_network_prefixes" {
  description = "Ranges of a remote network reached over a VPN or peering, such as another cloud. The VirtualNetwork service tag includes them, so when set every NSG denies them and only remote_network_allowed_outbound is allowed. Empty (the default) adds no rules."
  type        = list(string)
  default     = []
  validation {
    condition = (
      length(distinct(var.remote_network_prefixes)) == length(var.remote_network_prefixes) &&
      alltrue([for prefix in var.remote_network_prefixes : can(cidrhost(prefix, 0)) && can(regex("^[0-9.]+/[0-9]+$", prefix))])
    )
    error_message = "remote_network_prefixes must be unique IPv4 CIDR prefixes."
  }
}

variable "remote_network_allowed_outbound" {
  description = "Reviewed outbound flows from the AKS subnet into the remote network: destination_prefix, port and protocol (Tcp or Udp). Requires remote_network_prefixes."
  type = list(object({
    destination_prefix = string
    port               = number
    protocol           = string
  }))
  default = []
  validation {
    condition = length(var.remote_network_allowed_outbound) <= 50 && alltrue([
      for flow in var.remote_network_allowed_outbound :
      can(cidrhost(flow.destination_prefix, 0)) && flow.port == floor(flow.port) && flow.port >= 1 && flow.port <= 65535 && contains(["Tcp", "Udp"], flow.protocol)
    ])
    error_message = "remote_network_allowed_outbound takes at most 50 flows, each a CIDR destination, a port from 1 to 65535 and Tcp or Udp."
  }
}

variable "tags" {
  description = "Resource tags"
  type        = map(string)
  default     = {}
}
