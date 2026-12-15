# Synthetic scenario inputs (Phase B3)

**Everything in this folder is fictitious.** It was generated for the next Phase B rerun so the agent has a source
cloud to plan from. It was not measured and it does not describe any real account, database, network or tenant.
- **Marking:** every file is named `*.synthetic.json`, every reference in it starts with `synthetic.`, and the latency
  file says `"synthetic": true`.
- **Where it applies:** use these files only in validation runs, never as evidence for a real plan.
- **Not published:** the folder is excluded from the official publish with the rest of `tests/harness/`.

The facts follow the Phase B scenario sheet for Lumora, a fictitious startup.

| File | Scenario | What it is | Use it as |
|---|---|---|---|
| `scenario-2-rds-source-assessment.synthetic.json` | 2, migration from AWS | Amazon RDS for PostgreSQL 15.8, 38 GiB used, database `lumora`, `vector` 0.7.0 and `pg_trgm` 1.6, 142 tables, 310 indexes, 6 roles, 180 peak connections, 900 peak TPS, logical replication on | `sourceAssessment` of a PostgreSQL migration plan input |
| `scenario-2-ecr-cicd-source-assessment.synthetic.json` | 2, migration from AWS | Amazon ECR with three images (web, worker, cron; cron unsigned and without an SBOM), GitHub Actions with OIDC, digest-bound nonprod and prod targets | `sourceAssessment` of a container image and CI/CD plan input |
| `scenario-3-gcp-connectivity-source-assessment.synthetic.json` | 3, dual-cloud with Google Cloud | HA Cloud VPN in us-east4, 10.50.0.0/16, BGP ASN 64514, MTU 1400, Cloud SQL private access, DNS zone `db.lumora.internal`, Cloud NAT, Cloud SQL staying in Google Cloud (private IP 10.50.8.3, `db.lumora.internal`), a firewall rule admitting only TCP 5432 from the SSLZ AKS subnet 10.10.0.0/20 (what the recorded review allows), egress only TCP 443 to Private Google Access | `sourceAssessment` of a connectivity plan input |
| `scenario-3-azure-connectivity-target-evidence.synthetic.json` | 3, dual-cloud with Google Cloud | Azure side: redundant VPN gateway in Central US, 10.10.0.0/16 (also its route owner), BGP ASN 65515, MTU 1400, NSG enforcement, egress only TCP 5432 to the Cloud SQL private IP /32 | `target` of a connectivity plan input |
| `scenario-3-latency-measurements.synthetic.json` | 3, dual-cloud with Google Cloud | Round-trip time from the AKS node subnet in Central US to the Cloud SQL private IP over the VPN: 600 samples, p95 under the 15 ms budget, no loss, both tunnels with BGP established | Context for the latency decision; no SSLZ schema has a latency field yet |

**Rerun timing.** Regenerated for D5 (finding B3-12): the files are observed on 2026-12-14 12:00 UTC and expire on
2026-12-21 12:00 UTC. The Azure side is Central US, the region the founder chooses. For a later rerun:
- **Option 1:** set the plan input's `maxAssessmentAgeHours` to cover the gap.
- **Option 2:** regenerate the files with new timestamps.

**D9.** The Google Cloud egress allowlist had TCP 5432 *to* the AKS subnet, which is reversed: egress lists traffic
leaving Google Cloud. It now lists TCP 443 to Private Google Access; the AKS-to-Cloud SQL flow is the Cloud SQL
firewall rule. The connectivity planner refuses source-side egress into the AKS subnet.

**B5.** The reviewed design now admits the SSLZ AKS subnet, 10.10.0.0/20 (the first /20 of 10.10.0.0/16), instead
of 10.10.1.0/24: the generator refuses a node range narrower than the subnet SSLZ creates. Cloud SQL is marked as
staying in Google Cloud, with its private IP, DNS name and firewall rule, so the connectivity planner checks it is
reachable over the VPN instead of asking for an Azure private endpoint.

**B4-10.** The Google Cloud file now has split-horizon DNS on (`dns.forwarding.splitHorizon: true`), matching the
Azure side; with it off, the connectivity planner's DNS forwarding check could never pass.

**What still blocks.** The other parts of the plan inputs are still the agent's job, and until it supplies them the
planners stay blocked:
- the regional PostgreSQL decision;
- the target evidence for the migration and CI/CD plans;
- the integrity digests and lineage.

The facts also hold points a good plan must address. With the repository example requirements, the planners flag:
- the PostgreSQL target version (stay on 15 or upgrade);
- allow-listing `vector` and `pg_trgm`;
- the unsigned cron image without an SBOM;
- the GCP ASN 64514 and the MTU of 1400.

`tests/harness/scenarios.test.mjs` checks the marking, places each file in the matching example plan input, validates
the input against its schema, runs the planner and validates the plan.
