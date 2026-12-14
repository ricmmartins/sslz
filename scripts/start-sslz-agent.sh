#!/usr/bin/env bash
# Starts the SSLZ Agent in this shell, in GitHub Copilot CLI (default), Claude Code or Codex. With two Azure
# subscriptions it saves their IDs in .sslz/private/target.json for the scripts (never in the agent's environment);
# with exactly one it can use it for both environments; otherwise it starts planning-only. It never prints a tenant
# ID, subscription ID or the signed-in account.
# Usage: start-sslz-agent.sh [--client copilot|claude|codex] [--blank | "your first message"]
# It only reads your Azure account list. It never deploys, registers providers or changes Azure.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

usage() {
  echo 'Usage: start-sslz-agent.sh [--client copilot|claude|codex] [--blank | "your first message"]'
  echo "With no message it opens the guided founder journey. --blank opens the agent with no first message."
  echo "--client picks the assistant: copilot (GitHub Copilot CLI, the default), claude (Claude Code) or codex (Codex)."
  echo "To skip the subscription questions, set SSLZ_PROD_SUBSCRIPTION_ID and SSLZ_NONPROD_SUBSCRIPTION_ID,"
  echo "or SSLZ_STARTUP_SUBSCRIPTION_ID to use one subscription for both environments."
}

client="copilot"
blank=0
message=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --client)
      [ "$#" -ge 2 ] || { echo "--client needs copilot, claude or codex." >&2; exit 1; }
      client="$2"
      shift 2
      ;;
    --client=*) client="${1#--client=}"; shift ;;
    --blank) blank=1; shift ;;
    -h | --help) usage; exit 0 ;;
    -*) echo "Unknown option: $1. Use --help to see the options." >&2; exit 1 ;;
    *)
      [ -z "$message" ] || { echo "Pass one first message, in quotes." >&2; exit 1; }
      message="$1"
      shift
      ;;
  esac
done
if [ "$blank" -eq 1 ] && [ -n "$message" ]; then
  echo "Use either --blank or a first message, not both." >&2
  exit 1
fi
case "$client" in
  copilot | claude | codex) ;;
  *) echo "Unknown client: $client. Use copilot, claude or codex." >&2; exit 1 ;;
esac

for tool in node "$client"; do
  command -v "$tool" >/dev/null 2>&1 || { echo "Missing prerequisite: $tool" >&2; exit 1; }
done

if [ -n "${SSLZ_STARTUP_SUBSCRIPTION_ID:-}" ] && { [ -n "${SSLZ_PROD_SUBSCRIPTION_ID:-}" ] || [ -n "${SSLZ_NONPROD_SUBSCRIPTION_ID:-}" ]; }; then
  echo "Set either SSLZ_STARTUP_SUBSCRIPTION_ID (one subscription) or the production/non-production pair, not both." >&2
  exit 1
fi

tenant=""
if ! command -v az >/dev/null 2>&1; then
  echo "Azure CLI (az) is not installed. Continuing in planning-only mode."
  export SSLZ_DISCOVERY_ONLY=1
elif ! az account show >/dev/null 2>&1; then
  echo "Not signed in to Azure. Continuing in planning-only mode. If you have an account, run 'az login' and start again."
  export SSLZ_DISCOVERY_ONLY=1
else
  # The tenant ID is used only to filter the subscription list. It and the signed-in account are never printed.
  tenant="$(az account show --query tenantId -o tsv)"
  echo "Signed in to Azure. Only enabled subscriptions in your current tenant are offered, by name."
  echo "If they are not the ones you expect, run: az login --tenant <tenant-id>"
  az bicep version >/dev/null 2>&1 || echo "Note: Bicep is not installed (az bicep install). Bicep validation will be unavailable."
fi

command -v terraform >/dev/null 2>&1 || echo "Note: terraform is not installed. Planning and the preflight work, but Terraform validation will be unavailable."

list_subscriptions() {
  az account list --all --query "[?state=='Enabled' && tenantId=='$tenant'].[name,id]" -o tsv
}

pick_subscription() {
  local label="$1" var="$2" choice
  mapfile -t subs < <(list_subscriptions)
  if [ "${#subs[@]}" -eq 0 ]; then
    echo "No enabled subscriptions found in this tenant." >&2
    exit 1
  fi
  echo
  echo "Select the $label subscription:"
  local i=1
  for line in "${subs[@]}"; do
    printf '  %d) %s\n' "$i" "${line%%$'\t'*}"
    i=$((i + 1))
  done
  read -r -p "Number: " choice || {
    echo "No input received. Set SSLZ_PROD_SUBSCRIPTION_ID and SSLZ_NONPROD_SUBSCRIPTION_ID to skip these questions." >&2
    exit 1
  }
  if ! [[ "$choice" =~ ^[0-9]+$ ]] || [ "$choice" -lt 1 ] || [ "$choice" -gt "${#subs[@]}" ]; then
    echo "Invalid choice." >&2
    exit 1
  fi
  export "$var=${subs[$((choice - 1))]##*$'\t'}"
}

if [ -z "${SSLZ_DISCOVERY_ONLY:-}" ] && [ -z "${SSLZ_STARTUP_SUBSCRIPTION_ID:-}" ] &&
  { [ -z "${SSLZ_PROD_SUBSCRIPTION_ID:-}" ] || [ -z "${SSLZ_NONPROD_SUBSCRIPTION_ID:-}" ]; }; then
  enabled_count="$(az account list --all --query "[?state=='Enabled' && tenantId=='$tenant'] | length(@)" -o tsv)"
  if [ "${enabled_count:-0}" -eq 1 ]; then
    mapfile -t subs < <(list_subscriptions)
    echo
    echo "This tenant has one enabled Azure subscription: ${subs[0]%%$'\t'*}."
    echo "The SSLZ can use it for both production and non-production (one-subscription mode). Nothing is created or changed."
    answer=""
    read -r -p "Use it for both? [y/N] " answer || answer=""
    if [[ "$answer" =~ ^[Yy]([Ee][Ss])?$ ]]; then
      export SSLZ_STARTUP_SUBSCRIPTION_ID="${subs[0]##*$'\t'}"
      echo "Next time, skip this question with: export SSLZ_STARTUP_SUBSCRIPTION_ID=<id>"
    else
      echo "Continuing in planning-only mode. For separate environments, create a second subscription (see docs/ci-cd-setup.md)."
      export SSLZ_DISCOVERY_ONLY=1
    fi
  elif [ "${enabled_count:-0}" -lt 2 ]; then
    echo
    echo "This tenant has no enabled Azure subscription. The SSLZ foundation needs one, or two for separate production and non-production."
    echo "You can still use the agent to plan. It will not read your Azure account until a subscription exists (see docs/ci-cd-setup.md)."
    export SSLZ_DISCOVERY_ONLY=1
  else
    echo
    echo "The SSLZ uses two Azure subscriptions: one for production and one for non-production."
    echo "Pick two different ones. If you already set up the SSLZ, pick the two you configured for it."
    echo "If you are only trying the agent, any two work: it only reads them."
    echo "Nothing is created or changed by choosing them. Next time, skip these questions with:"
    echo "  export SSLZ_PROD_SUBSCRIPTION_ID=<id>  SSLZ_NONPROD_SUBSCRIPTION_ID=<id>"
  fi
fi
if [ -z "${SSLZ_DISCOVERY_ONLY:-}" ] && [ -z "${SSLZ_STARTUP_SUBSCRIPTION_ID:-}" ]; then
  [ -n "${SSLZ_PROD_SUBSCRIPTION_ID:-}" ] || pick_subscription "production" SSLZ_PROD_SUBSCRIPTION_ID
  [ -n "${SSLZ_NONPROD_SUBSCRIPTION_ID:-}" ] || pick_subscription "non-production" SSLZ_NONPROD_SUBSCRIPTION_ID

  if [ "$SSLZ_PROD_SUBSCRIPTION_ID" = "$SSLZ_NONPROD_SUBSCRIPTION_ID" ]; then
    echo "The production and non-production subscriptions must be different. To use one subscription for both, set SSLZ_STARTUP_SUBSCRIPTION_ID instead." >&2
    exit 1
  fi
  echo
  echo "Subscriptions set for this session (IDs are not printed). Starting the SSLZ Agent..."
elif [ -n "${SSLZ_STARTUP_SUBSCRIPTION_ID:-}" ]; then
  echo
  echo "One subscription set for both environments in this session (ID not printed). Starting the SSLZ Agent..."
else
  echo
  echo "Starting the SSLZ Agent in planning-only mode..."
  if [ -t 0 ]; then
    read -r -p "Press Enter to continue (the agent screen replaces this one)... " _
  fi
fi

note=""
if [ -n "${SSLZ_DISCOVERY_ONLY:-}" ]; then
  note=" Launcher note: planning-only mode, no Azure account was read. Mention this in one short sentence."
elif [ -n "${SSLZ_STARTUP_SUBSCRIPTION_ID:-}" ]; then
  note=" Launcher note: one subscription is set for both environments; access is unverified. Mention this in one short sentence."
elif [ -n "${SSLZ_PROD_SUBSCRIPTION_ID:-}" ] && [ -n "${SSLZ_NONPROD_SUBSCRIPTION_ID:-}" ]; then
  note=" Launcher note: two subscriptions are set for this session; access is unverified. Mention this in one short sentence."
fi
# B4-2: the IDs go to a private file the scripts read (.sslz/private/target.json, git-ignored, mode 0600) and leave
# the agent's environment, so they never enter its context. Planning-only mode clears the file.
if [ -z "${SSLZ_DISCOVERY_ONLY:-}" ] && { [ -n "${SSLZ_STARTUP_SUBSCRIPTION_ID:-}" ] || [ -n "${SSLZ_PROD_SUBSCRIPTION_ID:-}" ]; }; then
  node scripts/target-binding.mjs save >/dev/null || { echo "Could not save the session target." >&2; exit 1; }
else
  node scripts/target-binding.mjs clear >/dev/null
fi
unset SSLZ_PROD_SUBSCRIPTION_ID SSLZ_NONPROD_SUBSCRIPTION_ID SSLZ_STARTUP_SUBSCRIPTION_ID

first="Start a new founder journey.${note}"
[ -z "$message" ] || first="$message"

case "$client" in
  copilot)
    [ "$blank" -eq 1 ] && exec copilot --agent sslz-agent
    exec copilot --agent sslz-agent --interactive "$first"
    ;;
  claude)
    [ "$blank" -eq 1 ] && exec claude --agent sslz-agent
    exec claude --agent sslz-agent "$first"
    ;;
  codex)
    adapter="Read agent/adapters/codex-sslz-agent.md and follow it as SSLZ Agent for this session."
    [ "$blank" -eq 1 ] && exec codex "$adapter"
    exec codex "$adapter $first"
    ;;
esac
