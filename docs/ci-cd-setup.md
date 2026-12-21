---
layout: page
title: "CI/CD Setup"
nav_order: 5
description: "Workload Identity Federation, GitHub Actions, and secrets management"
---

# CI/CD Setup with GitHub Actions

This guide walks you through setting up GitHub Actions authentication and Terraform state for direct operator-managed
Bicep or Terraform automation using Workload Identity Federation (WIF). WIF eliminates client secrets by issuing
short-lived tokens through OIDC. The classic SSLZ path remains operator-owned: review `what-if` or `terraform plan`
output, control the deployment identity and state, and run the provider command yourself.

## Which workflow does what

<!-- sslz:official:start workflows-location -->
The **Actions** tab lists nine workflows. Only two of them deploy infrastructure in the classic path. Use this table to pick.
<!-- sslz:official:end workflows-location -->

| Name in Actions | File | What it does | When it runs | Do you need it? |
|---|---|---|---|---|
| **Terraform Classic** | `terraform-classic.yml` | `terraform plan` on pull requests, `terraform apply` on `main` after approval | PRs touching `infra/terraform/**`, push to `main`, manual | **Yes, if you use Terraform.** |
| **Bicep Classic** | `bicep-classic.yml` | `what-if` on pull requests, deploy on `main` after approval | PRs touching `infra/bicep/**`, push to `main`, manual | **Yes, if you use Bicep.** |
| **Agent Deploy (Terraform)** | `deploy-terraform.yml` | Applies a plan that the SSLZ Agent approved and signed | Manual only | No. Agent path only. It needs a self-hosted runner labeled `sslz-deployment` and a signed approval. | <!-- sslz:agent-only:line -->
| **Agent Deploy (Bicep)** | `deploy-bicep.yml` | Same as above, for Bicep | Manual only | No. Agent path only. | <!-- sslz:agent-only:line -->
| **Validate IaC** | `validate.yml` | Builds, lints and runs contract tests. No Azure login. | Pull requests to `main` that touch IaC, docs, agent or workflow files, and manual | Runs by itself. |
| **Validate Commit Attribution** | `validate-commit-attribution.yml` | Rejects commit messages with AI co-author trailers | Pull requests and push to `main` | Runs by itself. |
| **Validate website launcher** | `validate-website.yml` | Checks the site launcher and the agent page | Pull requests and push to `main` | Runs by itself. | <!-- sslz:agent-only:line -->
| **Deploy to GitHub Pages** and **pages-build-deployment** | `github-pages.yml` | Publish the documentation site | Push to `main` | Only if you publish the site from your fork. |
| **Integration Test** | `integration-test.yml` | Project maintainers' end-to-end test of the nonprod stack | Weekly, and manual | No. It needs the `AZURE_SUBSCRIPTION_ID_INTEGRATION` secret. Disable it in your fork. |

<!-- sslz:official:start pick-one -->
Pick **one** of Terraform Classic or Bicep Classic per subscription. Both fire on every push to `main`, so disable the one you do not use (Actions > the workflow > "..." > Disable workflow).
<!-- sslz:official:end pick-one -->

## What you get at the end

Steps 1-7 prepare the identity, the Terraform state and the secrets. Step 8 proves the automatic validation works. It does not sign in to Azure, so the first real test of the Azure login happens in a deploy run.

| Piece | What it needs |
|---|---|
| **Terraform Classic** | The identity, state and secrets from Steps 1-7, plus the repository variables listed in Step 8. |
| **Bicep Classic** | The identity and secrets from Steps 1-4, 6, 6b and 7. No Terraform state needed. |
| **Agent Deploy (Terraform/Bicep)** | The four secrets from Step 6 and an approved plan from the [agent path](approved-deployment-integration.md). Without that plan they refuse to run. | <!-- sslz:agent-only:line -->

## Prerequisites

- Azure CLI installed and authenticated (`az login`)
- Owner or User Access Administrator role on both subscriptions
- A GitHub repository with this code pushed to it

## Step 1: Create an Entra ID App Registration (5 min)

This creates the identity that GitHub Actions will use to authenticate to Azure.

```bash
# Set your variables
GITHUB_ORG="your-github-org"       # e.g., "acme-corp"
GITHUB_REPO="sslz"
APP_NAME="github-actions-landing-zone"

# Create the app registration
az ad app create --display-name "$APP_NAME" --query appId -o tsv
```

Save the output. This is your **Application (client) ID**, which you'll need later.

```bash
# Store it in a variable for the next steps
APP_ID=$(az ad app list --display-name "$APP_NAME" --query "[0].appId" -o tsv)
echo "App ID: $APP_ID"
```

## Step 2: Create a Service Principal (2 min)

The service principal is the Azure-side identity linked to your app registration.

```bash
az ad sp create --id "$APP_ID" --query id -o tsv
```

Save the output. This is the **Object ID** of the service principal.

## Step 3: Add Federated Credentials for GitHub Actions (5 min)

This tells Entra ID to trust tokens from your specific GitHub repository. Check that `GITHUB_ORG` and `GITHUB_REPO` are your own owner and repository name: a wrong owner gives `AADSTS700213` on the first login. List the result with `az ad app federated-credential list --id "$APP_ID" --query "[].subject" -o tsv`. You need one credential for the `main` branch
and one for pull requests.

```bash
# Credential for the main branch
az ad app federated-credential create --id "$APP_ID" --parameters '{
  "name": "github-actions-main",
  "issuer": "https://token.actions.githubusercontent.com",
  "subject": "repo:'"$GITHUB_ORG/$GITHUB_REPO"':ref:refs/heads/main",
  "audiences": ["api://AzureADTokenExchange"],
  "description": "GitHub Actions deploy from main branch"
}'

# Credential for pull requests
az ad app federated-credential create --id "$APP_ID" --parameters '{
  "name": "github-actions-pr",
  "issuer": "https://token.actions.githubusercontent.com",
  "subject": "repo:'"$GITHUB_ORG/$GITHUB_REPO"':pull_request",
  "audiences": ["api://AzureADTokenExchange"],
  "description": "GitHub Actions validation on pull requests"
}'
```

A job that sets `environment:` sends the `environment:<name>` subject instead of the branch or pull request subject. The apply and deploy jobs in `terraform-classic.yml` and `bicep-classic.yml` run in the `prod` environment, so you need at least the `prod` credential below. Add `nonprod` too if you point a workflow at that environment:

```bash
# Credential for nonprod environment
az ad app federated-credential create --id "$APP_ID" --parameters '{
  "name": "github-actions-nonprod",
  "issuer": "https://token.actions.githubusercontent.com",
  "subject": "repo:'"$GITHUB_ORG/$GITHUB_REPO"':environment:nonprod",
  "audiences": ["api://AzureADTokenExchange"],
  "description": "GitHub Actions deploy to nonprod"
}'

# Credential for prod environment
az ad app federated-credential create --id "$APP_ID" --parameters '{
  "name": "github-actions-prod",
  "issuer": "https://token.actions.githubusercontent.com",
  "subject": "repo:'"$GITHUB_ORG/$GITHUB_REPO"':environment:prod",
  "audiences": ["api://AzureADTokenExchange"],
  "description": "GitHub Actions deploy to prod"
}'

```

## Step 4: Assign Azure Roles (5 min)

Grant the service principal the required roles on both subscriptions:

```bash
PROD_SUB_ID="your-prod-subscription-id"
NONPROD_SUB_ID="your-nonprod-subscription-id"

# Contributor: create and manage all resources
az role assignment create \
  --assignee "$APP_ID" \
  --role "Contributor" \
  --scope "/subscriptions/$PROD_SUB_ID"

az role assignment create \
  --assignee "$APP_ID" \
  --role "Contributor" \
  --scope "/subscriptions/$NONPROD_SUB_ID"

# User Access Administrator: required for DINE/Modify policies that create
# managed identities and their role assignments
az role assignment create \
  --assignee "$APP_ID" \
  --role "User Access Administrator" \
  --scope "/subscriptions/$PROD_SUB_ID"

az role assignment create \
  --assignee "$APP_ID" \
  --role "User Access Administrator" \
  --scope "/subscriptions/$NONPROD_SUB_ID"

# Resource Policy Contributor: required for policy assignments
az role assignment create \
  --assignee "$APP_ID" \
  --role "Resource Policy Contributor" \
  --scope "/subscriptions/$PROD_SUB_ID"

az role assignment create \
  --assignee "$APP_ID" \
  --role "Resource Policy Contributor" \
  --scope "/subscriptions/$NONPROD_SUB_ID"

# Security Admin: required for Defender for Cloud configuration
az role assignment create \
  --assignee "$APP_ID" \
  --role "Security Admin" \
  --scope "/subscriptions/$PROD_SUB_ID"

az role assignment create \
  --assignee "$APP_ID" \
  --role "Security Admin" \
  --scope "/subscriptions/$NONPROD_SUB_ID"
```

> **Deploying management groups?** The roles above are subscription-scoped. Creating the management group hierarchy also needs tenant-level access for the service principal (for example Management Group Contributor on the Tenant Root Group, and deployment permission at / for Bicep; see Step 2 of the README). Skip this if you only deploy to the subscriptions.

> **Why User Access Administrator?** The landing zone includes DINE (Deploy If Not Exists) and Modify policies. When Azure enforces these policies, it creates system-assigned managed identities and grants them role assignments. The service principal deploying these policies needs `Microsoft.Authorization/roleAssignments/write` permission, which Contributor alone does not provide.

## Step 5: Set Up Terraform Remote Backend (5 min)

Terraform keeps a state file that records what it created. In CI each run starts on a fresh machine, so the state must live in Azure Storage. That storage account has to exist **before** the first `terraform init`. You create it once, with the script below. It is not part of the landing zone itself.

The script creates the resource group `rg-terraform-state`, a storage account (locked, with blob versioning) and a `tfstate` container.

```bash
# Create the storage account for Terraform state
# Run this from the repo root, targeting the prod subscription
# Reuses PROD_SUB_ID from Step 4 (set it again if you opened a new terminal)
az account set --subscription "$PROD_SUB_ID"

# Pick a globally unique name: 3-24 lowercase letters and digits
STATE_SA="stsslz$RANDOM$RANDOM"
echo "State storage account: $STATE_SA"   # save this name for main.tf
./scripts/bootstrap-backend.sh -s "$STATE_SA" -S "$PROD_SUB_ID"   # stops if another subscription is selected
```

Prefer to create it by hand? This is what the script does:

```bash
az group create --name rg-terraform-state --location eastus2 \
  --tags purpose=terraform-state managedBy=bootstrap
az storage account create --name "$STATE_SA" --resource-group rg-terraform-state \
  --location eastus2 --sku Standard_LRS --kind StorageV2 --https-only true --min-tls-version TLS1_2
az storage account blob-service-properties update --account-name "$STATE_SA" \
  --resource-group rg-terraform-state --enable-versioning true \
  --enable-delete-retention true --delete-retention-days 7
az storage container create --name tfstate --account-name "$STATE_SA" --auth-mode login
az lock create --name protect-terraform-state --resource-group rg-terraform-state \
  --lock-type CanNotDelete --notes "Protects Terraform state storage from accidental deletion"
```

New storage accounts already block public blob access by default. The lock stops the group from being deleted by
mistake; `scripts/teardown.sh --tool terraform --remove-backend` removes it before deleting the group. If you passed
`-g` to `bootstrap-backend.sh`, pass the same name to teardown with `--backend-resource-group <name>`; without it,
teardown removes `rg-terraform-state`.

`infra/terraform/main.tf` ships with the placeholder `storage_account_name = "yourStorageAccount"`. You don't need to
edit it for CI: `terraform-classic.yml` passes the real name with
`-backend-config="storage_account_name=..."` from the `SSLZ_STATE_STORAGE_ACCOUNT` variable (Step 8). Edit the file only
if you passed `-g` (the workflow does not override `resource_group_name`), or pass the same `-backend-config` flags
when you run `terraform init` against the shared state from your laptop.

Next, grant the CI/CD service principal access to the state storage:

```bash
# Get the service principal object ID
SP_OID=$(az ad sp list --filter "appId eq '$APP_ID'" --query "[0].id" -o tsv)

# Grant Storage Blob Data Contributor on the state resource group
az role assignment create \
  --assignee-object-id "$SP_OID" \
  --assignee-principal-type ServicePrincipal \
  --role "Storage Blob Data Contributor" \
  --scope "/subscriptions/$(az account show --query id -o tsv)/resourceGroups/rg-terraform-state"
```

## Step 6: Configure GitHub Repository Secrets (5 min)

In your GitHub repository, go to **Settings > Secrets and variables > Actions** and add these as **repository-level** secrets (the Azure login step reads them as secrets.*):

| Secret Name | Value | Where to Find It |
|---|---|---|
| `AZURE_CLIENT_ID` | Application (client) ID from Step 1 | `az ad app show --id $APP_ID --query appId -o tsv` |
| `AZURE_TENANT_ID` | Your Entra ID tenant ID | `az account show --query tenantId -o tsv` |
| `AZURE_SUBSCRIPTION_ID_PROD` | Prod subscription UUID | Azure Portal > Subscriptions |
| `AZURE_SUBSCRIPTION_ID_NONPROD` | Non-prod subscription UUID | Azure Portal > Subscriptions |

> **Single subscription?** If you only have one subscription, set both `AZURE_SUBSCRIPTION_ID_PROD` and `AZURE_SUBSCRIPTION_ID_NONPROD` to the same value.

<!-- sslz:agent-only:start -->
The bundled deploy workflows (`deploy-bicep.yml` and `deploy-terraform.yml`) read only these four secrets plus the
optional repository variables `SSLZ_DEPLOYMENT_APPROVAL_PUBLIC_KEY_FILE`, `SSLZ_TERRAFORM_PROVENANCE_PUBLIC_KEY_FILE`
and `SSLZ_TERRAFORM_EXECUTABLE`. They do not read company name, budget, region or backend values. Those come from the
approved plan (agent path) or from your own parameter files and workflow (classic path).
<!-- sslz:agent-only:end -->

If you write your own Terraform workflow, pass the values from Step 5 (backend storage account and resource group) and
your `terraform.tfvars` settings to it yourself.

### Step 6b: Customize Bicep Parameter Files (Bicep only)

If you automate Bicep yourself, update the parameter files with your actual values **before** triggering a deploy:

- `infra/bicep/parameters/prod.bicepparam`: production settings
- `infra/bicep/parameters/nonprod.bicepparam`: non-production settings

Edit the two files in place. Do not copy them to `*.local.bicepparam` for CI: those files are git-ignored, so they never
reach the runner. (The "copy to `.local`" comment at the top of each file is for local deploys from your machine.)

Change every value in SECTION 1 except `environment`, which must stay `prod` and `nonprod` (`companyName`, `location`,
`securityContactEmail`, `monthlyBudgetAmount`, `budgetAlertEmails`, `budgetStartDate`), and review `allowedLocations`.

- Use the same `companyName` in both files: lowercase letters and digits, 2-10 characters. It ends up in every resource name.
- `budgetStartDate` must be the first day of the month you deploy: `'YYYY-MM-01T00:00:00Z'`.
- `budgetAlertEmails` and `securityContactEmail` must be real addresses you read.

Commit and push the changes.

## Step 7: Create GitHub Environments (Required for the classic workflows)

GitHub Environments add the approval gate before production deployments. Without **Required reviewers** on `prod`,
the Terraform Classic and Bicep Classic deploy jobs start right after the plan, with no approval, and both run at once.

1. Go to **Settings > Environments**
2. Create a **nonprod** environment.
3. Create a **prod** environment. Turn on **Required reviewers**, add yourself, and save. Restrict deployment branches to `main`.
4. Turn off **Allow administrators to bypass configured protection rules**. If you own the repository, leaving it on skips the approval.
5. Leave **Prevent self-review** off when you are the only reviewer, or you cannot approve your own runs.

## Step 8: Test the Setup

### Validate on a Pull Request

Push a change to a branch and create a pull request:

```bash
git checkout -b test-cicd
# Make a small change (e.g., edit a comment in infra/terraform/main.tf)
git add . && git commit -m "test: verify CI/CD setup"
git push -u origin test-cicd
```

The **Validate IaC** workflow should run automatically on the PR. It builds and lints Bicep, formats and validates
Terraform, and runs repository contract tests without deploying Azure resources.

### Automate the classic direct-operator path

The repository ships a ready Terraform workflow for this path: `terraform-classic.yml`. It runs
`terraform plan` on pull requests that touch `infra/terraform/`, and on `main` it applies the saved plan only after you
approve the **prod** environment (Step 7). It signs in with the OIDC identity from Steps 1-6 and keeps state in the
storage account from Step 5.
It does not use the agent approval flow. <!-- sslz:agent-only:line -->

Add these **repository variables** (**Settings > Secrets and variables > Actions > Variables**; they are not secret):

| Variable | Example |
|---|---|
| `SSLZ_STATE_STORAGE_ACCOUNT` | The `$STATE_SA` name from Step 5 |
| `SSLZ_COMPANY_NAME` | `contoso` (lowercase letters and digits) |
| `SSLZ_SECURITY_CONTACT_EMAIL` | `security@contoso.com` |
| `SSLZ_MONTHLY_BUDGET_AMOUNT` | `500` |
| `SSLZ_BUDGET_ALERT_EMAILS` | `["finance@contoso.com"]` (a JSON list) |

The Terraform workflow deploys the **prod** environment to `AZURE_SUBSCRIPTION_ID_PROD`. To try it, open **Actions > Terraform
Classic > Run workflow**, check the plan in the run summary, then approve the **prod** environment on the `apply` job. The
`apply` job runs only on `main`.

For Bicep use `bicep-classic.yml`. It signs in with `azure/login` (same OIDC identity and secrets),
runs `az deployment sub what-if` on pull requests that touch `infra/bicep/`, and on `main` runs `az deployment sub create`
after you approve the **prod** environment. It deploys `infra/bicep/parameters/prod.bicepparam` as committed in Step 6b and
needs no repository variables. Bicep has no saved plan, so the deploy re-evaluates the template when you approve it.
Use one tool per subscription: do not run both workflows against the same one. Both start on every push to `main`, so disable the one you are not testing (**Actions > the workflow > ... > Disable workflow**). Runs of the same workflow queue behind each other (one deployment at a time), so an old run still waiting for approval blocks every newer run. Approve or cancel the old one first (**Actions > the run > Cancel workflow**). The operator remains responsible for identity, state, review, validation, and rollback.

To clean up after a CI deploy, run `az account set --subscription <prod-subscription>`, then `scripts/teardown.sh --tool bicep --env prod --company <name> --include-subscription-settings --subscription <prod-subscription> --yes` from a machine signed in to the subscription. The script stops before any change if the selected subscription is not `<prod-subscription>`. Do not pass `--remove-backend`, because the pipeline keeps its Terraform state there. A deploy that stops with `already exists` usually means leftovers from an earlier run or from the other tool.

<!-- sslz:agent-only:start -->
The repository's bundled approval-bound deployment workflows belong to the
[optional agent-aware experience](approved-deployment-integration.md); they are not
required by the classic Quick Start.
<!-- sslz:agent-only:end -->

## Troubleshooting

### "AADSTS70021: No matching federated identity record found"

The federated credential `subject` doesn't match the GitHub Actions context. Common causes:
- Typo in the org/repo name
- Using `ref:refs/heads/main` but the workflow runs on a PR (needs `pull_request` subject)
- Using `environment:prod` but the job doesn't have `environment: prod` set

**Fix:** Check the exact subject claim in the GitHub Actions run log and compare to your federated credential.

### "AuthorizationFailed" on role assignments

The deployment fails with `does not have permission to perform action 'Microsoft.Authorization/roleAssignments/write'`.

**Cause:** The DINE/Modify policies create managed identities that need role assignments. The service principal needs `User Access Administrator` to create these.

**Fix:** Add the missing role:
```bash
az role assignment create \
  --assignee "$APP_ID" \
  --role "User Access Administrator" \
  --scope "/subscriptions/$SUB_ID"
```

### "AuthorizationFailed" on resource creation

The service principal doesn't have the right role on the subscription.

**Fix:** Verify role assignments:
```bash
az role assignment list --assignee "$APP_ID" --all --query "[].{role:roleDefinitionName, scope:scope}" -o table
```

### "Resource provider not registered"

Some providers need to be registered before use. Run `./scripts/validate-prerequisites.sh` to check, or register them
manually:

```bash
for ns in Microsoft.Resources Microsoft.Network Microsoft.OperationalInsights Microsoft.Security \
  Microsoft.PolicyInsights Microsoft.Consumption Microsoft.Authorization Microsoft.Insights; do
  az provider register --namespace "$ns"
done
```
