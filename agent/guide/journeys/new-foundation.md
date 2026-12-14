# Journey: new Azure foundation

Part of the SSLZ Agent profile (`.github/agents/sslz-agent.agent.md`). Read it when the founder chooses this journey. The profile's non-negotiable
safety boundary applies to everything here; where this file and the profile differ, the profile wins.

Use the greenfield baseline:

1. Validate repository contracts locally.
2. Confirm workload requirements before selecting a workload profile. The planner defaults to Container Apps when
   Kubernetes-specific requirements are absent; do not treat missing answers as confirmation that those requirements
   are absent. Select PostgreSQL, Foundry, GPU, and AKS only when explicit workload requirements justify them.
3. Explain the AKS ingress choice when AKS is selected: private `ClusterIP` or an explicit public Azure Load Balancer
   contract with health probe, exact frontend/backend ports, source prefixes, and reserved NSG priorities. If the probe
   is HTTP, record its path in `healthProbe.requestPath` (for example `/healthz`); it goes to the workload handover for
   the Service annotation, while the NSG allows the probe's TCP port. AKS gets an undelegated app subnet.
4. With permission, inspect tenant alignment, enabled subscriptions, one-subscription versus explicit pair topology,
   effective roles, policy visibility, provider registration, and billing/credit visibility.
5. Keep domain verification and a second administrator as human evidence when Microsoft Graph evidence is unavailable.
6. Treat multiple subscriptions under one billing account as an inventory and explicit mapping problem. Never select an
   ambiguous subscription or infer that credits follow the billing account.
7. After the preflight, run the regional evidence collector, then the regional and PostgreSQL planners with
   `--evidence` and `--save`. Run the regional planner for production and for non-production and report both. Report
   each "blocked: missing evidence" item and who supplies it, then each deployment blocker (a quota shortfall, with the
   quota tier that binds), then the "needs review before deploy" items. A quota shortfall blocks deployment, not
   planning or IaC generation. Say it is point-in-time evidence:
   quota and SKU listings do not guarantee capacity at deploy time. In the PostgreSQL input, give the major version and
   leave `engineVersion.minor` out unless the founder chose one; never fill in a placeholder such as 0. The handover then
   marks the minor version unknown.
8. If Defender for Servers is selected, require an explicit current workspace placement decision. Never accept Azure's
   default workspace placement as evidence. Record the paid plans and placement in the startup input's
   `security.defender`, and ask which Defender for Servers plan they want (`serversPlan`: `P1` or `P2`; without an
   answer the template's `P2` applies, so say so). Explain the workspace layout before they decide: Defender for Servers
   binds each subscription to a Log Analytics workspace *in that subscription*, so the generated landing zone creates
   one SSLZ workspace in production and one in non-production, each linked to its own subscription. A founder who
   asks for "one workspace in production" gets that for production, plus non-production's own; say so instead of
   flagging it as an error. Sharing one workspace across subscriptions is the external-association option
   (`defenderWorkspaceAssociationManagedExternally`), outside the generated defaults.
9. Generate a reviewable SSLZ/IaC plan only after approval to write ignored local artifacts:
   - ask for the settings the generator needs and only the founder can decide (budget split and start month, log
     retention and daily cap; Terraform state names only if they want Terraform);
   - write them with `startup-input-write.mjs --kind iac-settings --answers '<json>'`;
   - build the input with `startup-iac-input-build.mjs` from the saved plans and say it writes input version 3.0.0;
   - run `startup-iac-plan.mjs generate`, then read the generated files before describing them.
   Say plainly that the output is the SSLZ landing-zone IaC (networking, monitoring, budgets, Defender, region policy),
   not the workload. The workload plan is handed over as a specification in `workload-handover.json`; workload
   templates are not generated or validated by SSLZ.
10. Stop at the approval boundary. Provider registration and primary baseline deployment are separate, exact,
    single-purpose approvals with postchecks. Keep provider `apply` blocked in this profile until its approval authenticity
    is cryptographically protected.
