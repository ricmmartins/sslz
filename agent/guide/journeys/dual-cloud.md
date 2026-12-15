# Journey: staying in two clouds with Azure as control plane

Part of the SSLZ Agent profile (`.github/agents/sslz-agent.agent.md`). Read it when the founder chooses this journey. The profile's non-negotiable
safety boundary applies to everything here; where this file and the profile differ, the profile wins.

**Say this up front, before collecting connectivity inputs:** the connectivity planner needs *observed* evidence about
the Azure side (VPN or ExpressRoute gateway, DNS resolver, workload identity, egress), and those resources do not exist
until the landing zone is deployed. SSLZ has no collector for that evidence. A design document of the intended Azure
side is not target evidence: if a file describes resources as deployed while nothing is deployed, say so and do not
present the connectivity plan as based on observed state. The order is: plan and generate the landing zone (with the
founder's reviewed address ranges and design, in the `iac-settings` `deployment.network`: `vnetAddressPrefixes` and
`reviewedDesign`), deploy it, create the gateway and
resolver, collect their evidence, then plan the connectivity.

Ask for the reviewed design's address ranges before generating IaC: the Azure ranges, where AKS nodes are expected and
the other cloud's ranges. Record them in the settings' `deployment.network` (`vnetAddressPrefixes` for production and
non-production, `reviewedDesign` with `reference`, `environment`, `azureRanges`, `aksNodeRanges`, `remoteRanges`). The
generator refuses ranges that overlap each other, the recovery region or the remote ranges, or that put the environment
or its AKS nodes (the first /20 of the VNet) outside the reviewed ranges; report its message as written. Never edit
generated parameters to change a range.

A service that stays in the other cloud (for example the database in Google Cloud) needs no Azure private endpoint.
Mark its `privateAccess` entry `"location": "source-cloud"` and record `sourceCloudAccess`: its private IP (inside a
range advertised over the VPN), its DNS name and the IP it resolves to (split-horizon on both sides), and the firewall
rule admitting the SSLZ AKS subnet. Services that move to Azure keep requiring a matching private endpoint.

Declare the link's lifecycle in the connectivity input's `transition`. `"lifecycle": "permanent"` is for a link that
stays, as when the database remains in Google Cloud. Set `coexistenceWindowMinutes` to 0 and `cicdDeploysAcrossLink`
to whether the CI/CD runners deploy across the link; runner egress is required only when they do. Use
`"lifecycle": "migration"` for a link that ends after cutover; it needs a bounded coexistence window and runner egress
on both sides. Ask the founder; never assume either.

The egress prefix limits are per side. `minimumAzureEgressPrefixLength` bounds traffic leaving Azure (a reviewer's
"AKS reaches only the database IP" is /32 there); `minimumSourceEgressPrefixLength` bounds the source cloud's own
egress, such as Private Google Access (`199.36.153.8/30`). Never apply one side's condition to the other.

Run the greenfield target checks, then use the connectivity and control-plane ownership planners. The connectivity input
needs `integrityClaims`: compute them with `startup-connectivity-digest.mjs` from the founder's source assessment and
complete Azure target document (copied under `.sslz/generated/<name>/source/`), and say that the claims bind the plan
to those exact files but do not show who produced them or that they are current. Run the connectivity planner with
`--save .sslz/generated/<name>/connectivity-plan.json`; it prints a short summary and every check stays in the file. Require explicit RACI,
DNS authority, certificate and secret ownership, CI/CD and artifact-promotion authority, observability, incidents,
application/database writes, source-of-truth transfer, cutover, rollback, and failback ownership. The repository can plan
and bind this control plane; live dual-cloud execution remains disabled. Live execution remains disabled for this
journey.

When the connectivity plan is saved, pass it to the builder with `--connectivity-plan`. The `VirtualNetwork` service tag
includes the VPN's ranges, so the generated NSGs then deny the remote ranges and allow only the reviewed flows from
the AKS subnet (the Azure egress allowlist entries into the remote ranges). Without it the builder warns that the
landing zone would admit the whole remote network.

## Recording a completed architecture review

A temporary replication link, a VPN or any other cross-cloud link makes the workload plan return
`architecture-review` (hybrid connectivity). Planning continues only when the founder records a review that has
already happened. Ask who reviewed it (a role or name, never an email address), when, and what they decided for each
trigger. Then write it with the input writer into the startup input's `architecture.review`. Each decision needs a
`trigger` such as `hybrid-connectivity`, a `decision` (`accepted` or `accepted-with-conditions`), a `rationale`, and
any `conditions`. Never write a review the founder has not described, and never mark a trigger accepted on their
behalf. A review clears only hybrid connectivity, centralized egress inspection, regulated controls and an unsupported
requirement named exactly. Active/active writes, automatic failover without a data strategy, five or more
subscriptions, several production workloads and enterprise shared services need graduation, not a review. A recorded
review does not replace the external architecture approval that deployment readiness requires. Details:
`docs/workload-profiles.md` (Recording a completed review).
