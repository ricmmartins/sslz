---
layout: page
title: "Networking Deep Dive"
nav_order: 2
description: "VNet design, NSGs, and when you actually need a hub"
---

# Networking Deep Dive

> See also: [Architecture Decisions](architecture.md#networking) for details on why this layout was chosen.

## Do You Even Need a VNet?

Maybe not. If your entire stack is:
- Azure Container Apps or App Service (with built-in auth)
- Azure SQL or Cosmos DB (with service-level firewall)
- Azure Storage (with service-level firewall)
- Azure Cache for Redis (with access keys + TLS)

Then you can run production without a VNet. Use service-level firewalls to restrict access to your app's outbound IPs and your team's office/VPN IPs.

**Move to VNets when:**
- You need Private Endpoints (usually when an enterprise customer's security questionnaire asks "is your database on a private network?")
- You're running AKS (requires a VNet)
- You need VNet integration for App Service/Container Apps (to reach private resources)
- Compliance mandates network-level isolation

## VNet Design

### Address Space

| VNet | CIDR | Available IPs |
|---|---|---|
| `vnet-<co>-prod` | `10.0.0.0/16` | 65,536 |
| `vnet-<co>-nonprod` | `10.1.0.0/16` | 65,536 |

Use `10.x.0.0/16` ranges. They're private (RFC 1918), rarely conflict with corporate networks, and leave room to grow. **Do not use `172.16.0.0/12` or `192.168.0.0/16`**: they're more likely to conflict if you ever need VPN to an office network.

### Subnet Layout

```
vnet-<co>-prod 10.0.0.0/16
│
├── snet-aks           10.0.0.0/20    (4,091 usable IPs)
│   └── For AKS nodes (+ pod IPs with flat Azure CNI; not with CNI Overlay)
│
├── snet-app           10.0.16.0/22   (1,019 usable IPs)
│   └── App Service / Container Apps VNet integration
│
├── snet-data          10.0.20.0/22   (1,019 usable IPs)
│   └── Private Endpoints for SQL, Redis, Storage, Key Vault
│
└── snet-shared        10.0.24.0/24   (251 usable IPs)
    └── CI/CD agents, jump boxes (Bastion and VPN gateways need their own subnets)
```

**Why `/20` for AKS?** With flat Azure CNI (the `networkPlugin: 'azure'` setting the AI Startup example uses), pods consume IPs from the subnet. With Azure CNI Overlay, pods get IPs from a private overlay range and only nodes use subnet IPs, so a `/20` is generous. A modest cluster with 10 nodes and 30 pods each is ~300 pod IPs. Add headroom for upgrades (surge nodes), system components, and future node pools. A /20 gives ~4k usable IPs (Azure reserves 5 per subnet), a reasonable default for most startup-scale clusters. If you expect a much larger cluster (high node count, multiple pools, high max-pods), bump AKS to `/19` or `/18`.

**Why `/22` for data?** Each Private Endpoint uses one IP. You'll have 5-20 Private Endpoints in a typical startup. `/22` gives you 1,019 usable IPs, far more than you need, but subnets are free and resizing them later is painful.

### Subnet Delegation

Some subnets need delegation to specific Azure services:

| Subnet | Delegation | Notes |
|---|---|---|
| `snet-app` | `Microsoft.Web/serverFarms` | Required for App Service VNet integration |
| `snet-aks` | None | AKS manages its own NICs |
| `snet-data` | None | Private Endpoints don't require delegation |
| `snet-shared` | None | General purpose |

`snet-app` takes its delegation from `appSubnetDelegation` (Terraform: `app_subnet_delegation`). Set it to
`Microsoft.App/environments` for a Container Apps environment, or `none` if nothing in the subnet needs a delegation.
A subnet holds one delegation, so App Service integration and a Container Apps environment can't share `snet-app`.

Azure Bastion, VPN Gateway and Azure Firewall each need a dedicated, specially named subnet (`AzureBastionSubnet`,
`GatewaySubnet`, `AzureFirewallSubnet`) and can't go in `snet-shared`. Add them when you build a hub (see below).

## Network Security Groups (NSGs)

### What the Landing Zone Deploys

Each subnet gets its own NSG. These are the custom rules SSLZ deploys, before you add anything. Azure's built-in
default rules (`AllowVnetInBound` 65000, `AllowAzureLoadBalancerInBound` 65001, `DenyAllInBound` 65500 and their
outbound counterparts) still sit underneath, but the custom `DenyAllInbound` at 4096 wins first.

| NSG | Priority | Rule | Source | Ports | Why |
|---|---|---|---|---|---|
| `nsg-snet-aks` | 110 | `AllowAzureLoadBalancerInbound` | `AzureLoadBalancer` | `*` | LB health probes reach the nodes |
| `nsg-snet-aks` | 120 | `AllowVNetInbound` | `VirtualNetwork` | `*` | Node-to-node and in-VNet traffic |
| `nsg-snet-data` | 110 | `AllowFromAksSubnet` | `snet-aks` CIDR | 1433, 5432, 6380, 443 | SQL, PostgreSQL, Redis TLS, Storage/HTTPS |
| `nsg-snet-data` | 120 | `AllowFromAppSubnet` | `snet-app` CIDR | 1433, 5432, 6380, 443 | Same ports, from App Service integration |
| all four | 4096 | `DenyAllInbound` | `*` | `*` | Everything else is denied |

`nsg-snet-app` and `nsg-snet-shared` have only the `DenyAllInbound` rule. App Service VNet integration is outbound
only, so the app subnet never needs inbound rules.

The AKS rows above are the default, `aksIngressMode = 'not-applicable'` (Terraform: `aks_ingress_mode`).
The other two modes change them:

- `private`: drops the load balancer rule and keeps only `AllowVNetInbound` 120 and `DenyAllInbound` 4096.
- `public-azure-load-balancer`: replaces the open load balancer rule with `AllowAzureLoadBalancerHealthProbe` (100)
  and `AllowApprovedPublicIngress` (110), both limited to the one backend NodePort (30000-32767) and, for 110, to the
  approved source prefixes. The template refuses the deploy if those priorities collide with yours.

The exact rule table, with every field, is in the [Resource Inventory](resource-inventory.md#nsg-rules).

### Rules You Add Yourself

Nothing below is deployed. Add a rule only when the workload exists, and scope the source as tightly as you can.

```
# SSH to a jump box in snet-shared (prefer Azure Bastion or Entra ID login over open SSH)
110  Inbound  Allow  <admin-prefix>  snet-shared  22
```

Avoid `VirtualNetwork` as a source for admin ports such as 22 or 3389. As the next section explains, that tag also
covers VPN and peered ranges.

### The VirtualNetwork Tag Includes VPN and Peered Ranges

The `VirtualNetwork` service tag is not only your VNet. It also covers peered VNets and every range reached through a
VPN or ExpressRoute gateway, such as another cloud or an office. So the AKS subnet's `AllowVNetInbound` rule (priority
120), and Azure's default `AllowVnetOutBound` rule, admit the whole remote network once a link is connected.

With no VPN or peering (the classic deployment), nothing changes. With one, set `remoteNetworkPrefixes` (Terraform:
`remote_network_prefixes`) to the remote ranges, and `remoteNetworkAllowedOutbound` to the reviewed flows from the
AKS subnet. Every NSG then denies the remote ranges: inbound at priority 115 (before `AllowVNetInbound`) and outbound
at 300. The AKS subnet may still reach the reviewed flows, at 200 to 249. Both default to empty.
The SSLZ Agent fills them from the saved connectivity plan (`startup-iac-input-build.mjs --connectivity-plan`). <!-- sslz:agent-only:line -->

### VNet Flow Logs

Enable [VNet Flow Logs](https://learn.microsoft.com/azure/network-watcher/vnet-flow-logs-overview) on your virtual networks and send them to your Log Analytics workspace. VNet flow logs replace the deprecated NSG flow logs, covering the whole VNet instead of one NSG. They provide:
- Network traffic visibility across the entire virtual network
- Connection troubleshooting
- Traffic analytics (optional, costs extra)

```bicep
// Illustrative: requires a Storage Account and Log Analytics Workspace
// to be deployed separately for flow log storage and analytics.
param vnetName string
param vnetId string
param storageAccountId string
param logAnalyticsWorkspaceId string

resource flowLog 'Microsoft.Network/networkWatchers/flowLogs@2024-05-01' = {
  name: 'nw-${location}/fl-${vnetName}'
  location: location
  properties: {
    targetResourceId: vnetId
    storageId: storageAccountId
    enabled: true
    format: { type: 'JSON', version: 2 }
    retentionPolicy: { days: 30, enabled: true }
    flowAnalyticsConfiguration: {
      networkWatcherFlowAnalyticsConfiguration: {
        enabled: false  // enable later if you want Traffic Analytics
        workspaceResourceId: logAnalyticsWorkspaceId
        trafficAnalyticsInterval: 60
      }
    }
  }
}
```

## Private Endpoint Warning

> **Important:** Setting `publicNetworkAccess: 'Disabled'` on services like Azure SQL or Redis **requires** Private Endpoints or VNet integration to be configured. Without them, all connectivity (including from your application) will be blocked.
>
> If you're not deploying Private Endpoints yet, keep `publicNetworkAccess: 'Enabled'` and use service-level firewall rules to restrict access to known IPs. See `deploy_private_endpoints` in the SaaS example for an opt-in Private Endpoint setup.

## DNS

### Default (No Custom DNS)

By default, Azure VNets use Azure-provided DNS (`168.63.129.16`). This resolves:
- Public DNS names normally
- Azure Private DNS Zones linked to the VNet

That is enough for most startups. Don't set up custom DNS unless you need it.

### Private DNS Zones

When you create Private Endpoints, you need Private DNS Zones so `yourdb.database.windows.net` resolves to the private IP instead of the public one.

Common Private DNS Zones:

| Service | Zone |
|---|---|
| Azure SQL | `privatelink.database.windows.net` |
| Cosmos DB | `privatelink.documents.azure.com` |
| Storage (blob) | `privatelink.blob.core.windows.net` |
| Key Vault | `privatelink.vaultcore.azure.net` |
| Redis | `privatelink.redis.cache.windows.net` |
| ACR | `privatelink.azurecr.io` |

Link each zone to both VNets (prod and nonprod) if resources in both need to resolve them.

### When to Centralize DNS

When you have 5+ Private DNS Zones and 3+ VNets, managing zone links gets tedious. At that point, create a hub VNet with a DNS forwarder (or use Azure DNS Private Resolver) and point all VNets to it.

## When to Add a Hub

![Before: the prod and nonprod VNets have no connection. After: both VNets peer to a hub VNet that hosts Azure Firewall, VPN Gateway, DNS Private Resolver and Azure Bastion.](/assets/images/hub-before-after.svg)

**Triggers for adding a hub:**
1. You need VPN or ExpressRoute (gateway goes in the hub)
2. Compliance requires centralized egress filtering (firewall goes in the hub)
3. You have 3+ VNets that need to communicate
4. DNS management across VNets is becoming painful

**Hub is NOT needed for:**
- Internet-facing apps behind Application Gateway or Front Door
- PaaS-only architectures
- Two VNets that don't need to talk to each other

## Azure Firewall vs NSGs

| Feature | NSGs | Azure Firewall |
|---|---|---|
| Cost | Free | ~$900/month minimum |
| L3/L4 filtering | Yes | Yes |
| L7 (FQDN) filtering | No | Yes |
| TLS inspection | No | Yes (Premium) |
| Centralized logging | Via VNet Flow Logs | Built-in |
| Threat intelligence | No | Yes |
| Good for startups? | **Yes** | **Not until compliance or hybrid demands it** |

Start with NSGs. They're free, they cover most use cases, and they're per-subnet, so failures stay isolated. Add Azure Firewall when you have a specific compliance or operational requirement.

## Outbound Internet Access

### Default Outbound Access Retirement

Azure is [retiring default outbound access](https://learn.microsoft.com/azure/virtual-network/ip-services/default-outbound-access),
the implicit public IP a VM gets when its subnet has no explicit outbound path. The change is tied to the API version:
virtual networks created with an API version released after March 31, 2026 default to **private subnets**, where a VM
has no internet access until you add a NAT Gateway, Load Balancer outbound rules, or a public IP. Existing virtual
networks are not changed.

SSLZ pins an earlier network API version in Bicep and keeps the azurerm default
(`default_outbound_access_enabled = true`) in Terraform, so today's deployments still give VMs default outbound access. Don't build on it: the IP is Microsoft-owned, can change without notice, has no filtering, and Azure Advisor flags
it. Plan an explicit path for any VM, and expect private-by-default subnets when the templates move to a newer API.

### How This Affects the Landing Zone

For most SSLZ workload patterns, this is **not a breaking issue**:

| Subnet | Typical Workload | Outbound Strategy | Impact |
|---|---|---|---|
| `snet-aks` | AKS with Standard Load Balancer | LB outbound rules handle egress automatically | ✅ Not affected |
| `snet-app` | App Service / Container Apps with VNet integration | Platform manages outbound connectivity | ✅ Not affected |
| `snet-data` | Private Endpoints | No outbound internet needed | ✅ Not affected |
| `snet-shared` | Jump boxes, CI/CD agents (VMs) | ⚠️ Needs explicit outbound if deploying VMs | ⚠️ Needs attention |

**Bottom line:** If your stack is PaaS-first (Container Apps, App Service, AKS with Load Balancer), the platform handles outbound connectivity and you don't need to act. Only `snet-shared` is affected, and only if you deploy VMs or VMSS into it.

### If You Need Outbound for VMs

If you deploy VMs into `snet-shared` (jump boxes, self-hosted CI/CD agents, etc.), you need one of these:

| Option | Cost | Best For |
|---|---|---|
| **NAT Gateway** | ~$32/month + data processing | Most scenarios: simple, per-subnet, static outbound IPs |
| **Standard Load Balancer** outbound rules | Included with LB | When you already have a Load Balancer |
| **Azure Firewall** (hub) | ~$900+/month | When you need L7 inspection and centralized egress (graduation path) |

**NAT Gateway** is the recommended option for startups. It's simple, inexpensive, and gives a static outbound IP, which is useful for allowlisting with third-party APIs.

### Private Subnets (Optional Hardening)

You can explicitly set `defaultOutboundAccess: false` on subnets to make them "private", blocking all outbound internet access unless a NAT Gateway or other explicit path is configured. This is good security practice, but only needed if you're deploying VMs and want to reduce the risk of accidental outbound access.

For PaaS-only subnets (`snet-app`, `snet-data`), this setting has no practical effect since the platform services manage their own connectivity.

> **See also:** The [SaaS Startup example]({{ site.github_repo }}/tree/main/examples/saas-startup) demonstrates opt-in Private Endpoints for SQL and Redis with DNS zone configuration.

## Front Door vs Application Gateway

| Feature | Azure Front Door | Application Gateway |
|---|---|---|
| Scope | Global (anycast) | Regional |
| WAF | Yes (Standard/Premium) | Yes (v2) |
| SSL offload | Yes | Yes |
| Caching / CDN | Yes (built-in) | No |
| Best for | Global apps, multi-region, CDN | Single-region apps, internal LBs |
| Starting cost | ~$35/month (Standard) | ~$175/month (v2) |

**Recommendation:** If your app is internet-facing and you want WAF, start with Front Door Standard. It's cheaper, global, and includes a CDN. Use Application Gateway only if you need it inside a VNet for internal routing.
