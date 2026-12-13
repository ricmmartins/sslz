#!/usr/bin/env bash
# =============================================================================
# SSLZ terminal demo (classic path, Bicep, non-prod only), driven by demo-magic.
#
# Runs the README Quick Start commands for real against ONE test subscription,
# verifies the result, and tears everything down. Every line on screen goes
# through a mask, so subscription/tenant IDs and email addresses never show.
#
# Usage (from the repository root):
#   NONPROD_SUB="<test subscription name or ID>" demo/sslz-demo.sh -n
#     -n  no wait: run end to end without key presses (for recording).
#         Without -n, demo-magic waits for Enter before each command.
#
# Needs: demo-magic.sh next to this file, pv, Azure CLI signed in.
# =============================================================================
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/.." && pwd)"
COMPANY="sslzdemo"
: "${NONPROD_SUB:?Set NONPROD_SUB to the test subscription name or ID}"

# ---- everything printed from here on is masked ------------------------------
mask() {
  sed -u -E \
    -e 's/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/<id>/g' \
    -e 's/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/<email>/g'
}
exec > >(mask) 2>&1

# shellcheck source=/dev/null
. "$HERE/demo-magic.sh"
TYPE_SPEED=45
DEMO_PROMPT="${GREEN}➜ ${CYAN}sslz ${COLOR_RESET}"
DEMO_COMMENT_COLOR="\033[0;33m"
export AZURE_CORE_ONLY_SHOW_ERRORS=true   # no warnings or spinners in the recording
export AZURE_CORE_NO_COLOR=true

pause() { sleep "${1:-1.5}"; }

# ---- hidden preparation (not shown): the local parameter file ----------------
prepare_params() {
  local f="$ROOT/infra/bicep/parameters/nonprod.local.bicepparam"
  sed -e "s/^param companyName = .*/param companyName = '$COMPANY'/" \
      -e "s/^param securityContactEmail = .*/param securityContactEmail = 'security@example.com'/" \
      -e "s/'platform-team@mycompany.com'/'platform-team@example.com'/" \
      -e "s/^param monthlyBudgetAmount = .*/param monthlyBudgetAmount = 500/" \
      -e "s/^param budgetStartDate = .*/param budgetStartDate = '$(date -u +%Y-%m-01)T00:00:00Z'/" \
      "$ROOT/infra/bicep/parameters/nonprod.bicepparam" > "$f"
}
cleanup_local() { rm -f "$ROOT/infra/bicep/parameters/nonprod.local.bicepparam"; }
trap cleanup_local EXIT

cd "$ROOT"
clear

# -----------------------------------------------------------------------------
p "# Step 1: select the non-production subscription and check prerequisites"
pe "az account set --subscription \"\$NONPROD_SUB\""
pe "./scripts/validate-prerequisites.sh --tool bicep"
pause

# -----------------------------------------------------------------------------
p "# Step 2: create the local parameter file (company, region, budget, contacts)"
pe "cd infra/bicep"
p  "cp parameters/nonprod.bicepparam parameters/nonprod.local.bicepparam"
prepare_params
pe "grep -E '^param (companyName|environment|location|monthlyBudgetAmount)' parameters/nonprod.local.bicepparam"
pause

# -----------------------------------------------------------------------------
p "# Step 3: preview the changes with what-if (nothing is created yet)"
pe "az deployment sub what-if --location eastus2 --template-file main.bicep --parameters parameters/nonprod.local.bicepparam --result-format ResourceIdOnly"
pause

# -----------------------------------------------------------------------------
p "# Step 4: deploy the landing zone"
pe "az deployment sub create --name sslz-demo --location eastus2 --template-file main.bicep --parameters parameters/nonprod.local.bicepparam --query properties.provisioningState -o tsv"
pause

# -----------------------------------------------------------------------------
p "# Step 5: verify what was created"
pe "az group list --query \"[?starts_with(name, 'rg-$COMPANY')].{name:name, location:location}\" -o table"
pe "az network vnet subnet list -g rg-$COMPANY-nonprod-networking --vnet-name vnet-$COMPANY-nonprod --query \"[].{subnet:name, prefix:addressPrefix}\" -o table"
pe "az network nsg list -g rg-$COMPANY-nonprod-networking --query \"[].name\" -o tsv"
pe "az policy assignment list --query \"[?!starts_with(name, 'SecurityCenter')].displayName\" -o tsv"
pe "az security pricing list --query \"value[?pricingTier=='Standard'].name\" -o tsv"
pe "az consumption budget list --query \"[].{name:name, amount:amount, period:timeGrain}\" -o table"
pause

# -----------------------------------------------------------------------------
p "# Step 6: tear it all down when you are done testing"
pe "cd ../.."
pe "./scripts/teardown.sh --tool bicep --env nonprod --company $COMPANY --subscription \"\$NONPROD_SUB\" --include-subscription-settings --reset-defender-plans --yes"
pause 2

p "# Done."
