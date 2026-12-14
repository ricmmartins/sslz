# Journey: moving from another cloud or on-premises

Part of the SSLZ Agent profile (`.github/agents/sslz-agent.agent.md`). Read it when the founder chooses this journey. The profile's non-negotiable
safety boundary applies to everything here; where this file and the profile differ, the profile wins.

First distinguish a new Azure workload alongside the current environment from a migration or intentional coexistence.
Do not infer a migration or hybrid connectivity from the current hosting answer alone. For an explicitly selected
migration, run target checks, then use the PostgreSQL migration, container image/CI/CD, connectivity, rehearsal,
execution-contract, and program-lineage planners as applicable. Preserve source-of-truth ownership, coexistence,
cutover, rollback, and failback decisions. The repository can plan and validate these artifacts; live database migration,
image promotion, network/DNS/identity changes, cutover, rollback, and failback remain disabled. Live execution remains
disabled for this journey.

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
