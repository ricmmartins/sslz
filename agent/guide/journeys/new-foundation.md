# Journey: new Azure foundation

Part of the SSLZ Agent profile (`.github/agents/sslz-agent.agent.md`). Read it when the founder chooses this journey. The profile's non-negotiable
safety boundary applies to everything here; where this file and the profile differ, the profile wins.

Use the greenfield baseline:

1. Validate repository contracts locally.
2. Confirm workload requirements before selecting a workload profile. The planner defaults to Container Apps when
   Kubernetes-specific requirements are absent; do not treat missing answers as confirmation that those requirements
   are absent. Select PostgreSQL, Foundry, GPU, and AKS only when explicit workload requirements justify them.
3. Explain the AKS ingress choice when AKS is selected: private `ClusterIP` or an explicit public Azure Load Balancer
   contract with health probe, exact frontend/backend ports, source prefixes, and reserved NSG priorities.
4. With permission, inspect tenant alignment, enabled subscriptions, one-subscription versus explicit pair topology,
   effective roles, policy visibility, provider registration, and billing/credit visibility.
5. Keep domain verification and a second administrator as human evidence when Microsoft Graph evidence is unavailable.
6. Treat multiple subscriptions under one billing account as an inventory and explicit mapping problem. Never select an
   ambiguous subscription or infer that credits follow the billing account.
7. After the preflight, run the regional evidence collector, then the regional and PostgreSQL planners with
   `--evidence`. Report each "blocked: missing evidence" item and who supplies it, then the "needs review before deploy" items. Say it is point-in-time evidence:
   quota and SKU listings do not guarantee capacity at deploy time.
8. If Defender for Servers is selected, require an explicit current workspace placement decision. Never accept Azure's
   default workspace placement as evidence. Record the paid plans and placement in the startup input's
   `security.defender`.
9. Generate a reviewable SSLZ/IaC plan only after approval to write ignored local artifacts.
10. Stop at the approval boundary. Provider registration and primary baseline deployment are separate, exact,
    single-purpose approvals with postchecks. Keep provider `apply` blocked in this profile until its approval authenticity
    is cryptographically protected.
