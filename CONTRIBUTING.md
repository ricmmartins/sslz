---
layout: page
title: "Contributing"
nav_order: 9
description: "How to contribute to the Startup-Scale Landing Zone"
permalink: /contributing
---

# Contributing

We welcome contributions from startup CTOs, platform engineers, and anyone who has deployed Azure infrastructure at scale.

## What We're Looking For

- **Real-world configurations**: Have you deployed a landing zone for your startup? Share what worked and what didn't.
- **New examples**: Startup archetypes we haven't covered (fintech, healthtech, gaming, e-commerce).
- **Bug fixes**: Bicep/Terraform that doesn't compile or deploy correctly.
- **Documentation improvements**: Clearer explanations, better diagrams, updated pricing.
- **Policy definitions**: Custom Azure Policies that solve real startup problems.

## How to Contribute

1. Fork the repository
2. Create a feature branch (`git checkout -b feature/my-contribution`)
3. Make your changes
4. Run the local checks below, and deploy IaC changes to a nonprod subscription if you changed infrastructure
5. Submit a pull request with a clear description of what you changed and why

## Checks Before You Open a Pull Request

The **Validate IaC** workflow runs these on every pull request that touches IaC, docs or workflows. Running them first
saves a round trip. You need Node.js 22, the Azure CLI with Bicep, Terraform 1.8+ and TFLint. The contract tests call `az bicep`, so they
need the Azure CLI installed but not signed in.

```bash
# Bicep: every template must compile and lint clean
az bicep build --file infra/bicep/main.bicep
az bicep lint --file infra/bicep/main.bicep

# Terraform: format and validate without touching remote state
cd infra/terraform
terraform fmt -check -recursive
cp local-backend.tf.example backend_override.tf
terraform init && terraform validate
rm backend_override.tf
cd ../..

# Repository contract tests (no Azure login needed)
node tests/no-em-en-dashes.mjs
node tests/classic-bicep-params-equivalence.mjs
node tests/quick-start-prerequisites.mjs
```

Two checks reject a pull request outright:

- **Commit attribution.** Commit messages must not carry AI co-author trailers (`Co-authored-by:` lines for Copilot,
  Claude and similar). Author commits as yourself.
- **Dashes.** Docs and code use plain hyphens or commas, not em or en dashes. `tests/no-em-en-dashes.mjs` lists any it
  finds.

## Guidelines

- **Keep it simple.** This project exists because the enterprise alternatives are too complex. Don't add complexity.
- **Be opinionated.** "It depends" isn't helpful. Make a recommendation and explain when it doesn't apply.
- **No marketing language.** Write for engineers. Skip the adjectives.
- **Test your code.** If you submit Bicep or Terraform, it should deploy without errors.
- **Include costs.** If you recommend a service, include the approximate monthly cost.

## Code Style

- **Bicep:** Follow [Bicep best practices](https://learn.microsoft.com/azure/azure-resource-manager/bicep/best-practices). Use descriptive resource names, add `@description` decorators on parameters.
- **Terraform:** Follow [Terraform style conventions](https://developer.hashicorp.com/terraform/language/syntax/style). Use `terraform fmt`.
- **Markdown:** Keep lines under 120 characters. Use tables for comparisons. Use code blocks for commands.

## Reporting Issues

Use GitHub Issues for:
- Bugs in IaC code
- Incorrect or outdated information
- Feature requests for new examples or modules

## License

By contributing, you agree that your contributions will be licensed under the MIT License.
