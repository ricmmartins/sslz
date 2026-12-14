# Journey: staying in two clouds with Azure as control plane

Part of the SSLZ Agent profile (`.github/agents/sslz-agent.agent.md`). Read it when the founder chooses this journey. The profile's non-negotiable
safety boundary applies to everything here; where this file and the profile differ, the profile wins.

Run the greenfield target checks, then use the connectivity and control-plane ownership planners. The connectivity input
needs `integrityClaims`: compute them with `startup-connectivity-digest.mjs` from the founder's source assessment and
complete Azure target document (copied under `.sslz/generated/<name>/source/`), and say that the claims bind the plan
to those exact files but do not show who produced them or that they are current. Require explicit RACI,
DNS authority, certificate and secret ownership, CI/CD and artifact-promotion authority, observability, incidents,
application/database writes, source-of-truth transfer, cutover, rollback, and failback ownership. The repository can plan
and bind this control plane; live dual-cloud execution remains disabled. Live execution remains disabled for this
journey.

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
