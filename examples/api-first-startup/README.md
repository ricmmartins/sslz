# Example: API-First Startup

A developer-facing API product running on Azure App Service with API Management, Cosmos DB, and Application Insights.

## Architecture

```
Internet
    │
Azure API Management (Consumption tier)
    ├── Rate limiting, API keys, developer portal
    │
Azure App Service (Linux, P1v3)
    ├── app-api-v1          (production API)
    └── app-api-v1-staging  (deployment slot)
    │
    ├── Azure Cosmos DB     (NoSQL, multi-region ready)
    ├── Azure Cache for Redis (response caching)
    ├── Application Insights (APM, distributed tracing)
    └── Azure Key Vault
```

## Why This Stack

| Choice | Rationale |
|---|---|
| App Service over Container Apps | Simpler ops for a pure API workload. Deployment slots for low-downtime deploys. Built-in autoscale. |
| API Management (Consumption) | Pay-per-call. Built-in rate limiting, API key management, and developer portal. No idle cost. |
| Cosmos DB over SQL | Schema flexibility for an evolving API. Global distribution when you expand. Serverless tier for dev. |
| Application Insights | APM for API latency tracking, distributed tracing, dependency mapping and smart anomaly detection. |

## Estimated Monthly Cost

| Resource | SKU | Est. Cost |
|---|---|---|
| App Service | P1v3 (1yr RI) | $53 |
| APIM Consumption | ~500k calls/month | $17 |
| Cosmos DB | Serverless (dev) / 400 RU/s autoscale (prod) | $25-200 |
| Redis | Standard C1 (prod) / Basic C0 (nonprod) | $54 / $16 |
| Application Insights | ~5GB/month | $12 |
| Key Vault | Standard | $1-5 |
| **Total** | | **~$163-345/month** |

## Key Decisions

### API Versioning

Use URL path versioning (`/v1/`, `/v2/`). It is the most visible and easiest to debug. API Management routes each version to its own backend.

### Rate Limiting

APIM Consumption tier includes built-in rate limiting policies:
```xml
<rate-limit calls="100" renewal-period="60" />
<quota calls="10000" renewal-period="86400" />
```

Tier your API plans:
- **Free:** 100 calls/minute, 1,000/day
- **Pro:** 1,000 calls/minute, 100,000/day
- **Enterprise:** Custom limits

### Database Strategy

- **Dev/Staging:** Cosmos DB Serverless (pay per request, $0 when idle)
- **Prod:** Cosmos DB Autoscale (400-4000 RU/s), which scales with traffic and caps cost
- **Partition key:** Choose based on your most common query pattern (usually `tenantId` or `userId`)

### Low-Downtime Deployments with Slots

Use App Service deployment slots:
1. Deploy new version to staging slot
2. Run health checks / smoke tests against staging
3. Swap staging ↔ production (slot swaps are designed to avoid downtime when the app warms up cleanly and handles in-flight requests)
4. If issues, swap back (fast rollback)

### Monitoring

Application Insights provides:
- **Live Metrics:** Real-time request rate, failures, response time
- **Application Map:** Visual dependency graph (API → DB → Cache)
- **Failures:** Automatic exception grouping and impact analysis
- **Performance:** P50/P95/P99 response times per endpoint
- **Availability tests:** Synthetic pings from global locations

## Deploy

### Prerequisites

- Azure CLI >= 2.53.0 with Bicep CLI (or Terraform >= 1.5.0)
- An existing resource group (you must create this — the landing zone does not create application resource groups)
- APIM publisher email and name for API Management configuration

Create the resource group first, in the subscription where the workload will run (`az account show` prints the active one; switch with `az account set --subscription <ID>`). Bicep deploys to the active subscription. Terraform uses the `subscription_id` you set in `terraform.tfvars`, so keep the two the same:

```bash
az group create --name rg-mycompany-prod-app --location eastus2
```
### Bicep

```bash
cd examples/api-first-startup

# Edit the parameter file with your values
cp main.bicepparam main.local.bicepparam
# Update appName, apimPublisherEmail, apimPublisherName, etc.

az deployment group create \
  --resource-group rg-mycompany-prod-app \
  --template-file main.bicep \
  --parameters main.local.bicepparam
```

### Terraform

```bash
cd examples/api-first-startup/terraform
cp terraform.tfvars.example terraform.tfvars
# Edit terraform.tfvars with your values

terraform init
terraform plan
terraform apply
```

### Post-Deploy

1. Access your API:
   ```bash
   curl https://app-<APP_NAME>-api-<ENV>.azurewebsites.net/health
   ```
2. Configure APIM policies (rate limiting, API keys) in the Azure Portal under API Management > APIs
3. Deploy your application code:
   ```bash
   az webapp deploy --resource-group <RG> --name app-<APP_NAME>-api-<ENV> --src-path <YOUR_ZIP>
   ```
4. Test the staging slot (prod only):
   ```bash
   curl https://app-<APP_NAME>-api-<ENV>-staging.azurewebsites.net/health
   ```

## Local Terraform tests

With Terraform 1.7 or later, run from `examples/api-first-startup/terraform`:

```shell
terraform init -backend=false
terraform validate
terraform test
```

The tests use a mock Azure provider and synthetic inputs, without Azure login or resource creation. They cover
production staging and role assignments, Basic versus Premium hosting, serverless versus autoscale Cosmos settings,
private access defaults, Redis metrics, caller overrides, and rejected inputs. Provider installation needs network
access. These plan tests do not prove application health or connectivity to private services; that requires a
separately reviewed network path and live postchecks.

## Teardown

To destroy all resources created by this example:

### Bicep

```bash
# Remove resource locks first if deploying to prod
az lock delete --name protect-kv \
  --resource-group rg-mycompany-prod-app \
  --resource-type Microsoft.KeyVault/vaults \
  --resource-name kv-<APP_NAME>-<ENV>

az group delete --name rg-mycompany-prod-app --yes --no-wait
```

### Terraform

```bash
cd examples/api-first-startup/terraform
terraform destroy
```

Terraform `prevent_destroy` guards protect the Cosmos DB account, SQL database and container, and Key Vault. Back up required data, then remove those lifecycle guards from the matching resources in `main.tf` before running `terraform destroy`; review the destroy plan first. Cosmos DB accounts with purge protection may remain soft-deleted, and API Management in Consumption tier may take a few minutes to deprovision.
