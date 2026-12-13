# Terminal demo

`sslz-demo.sh` records the README Quick Start (classic path, Bicep) running on one non-production subscription. It:

1. selects the subscription and runs the prerequisite checks;
2. creates the local parameter file (company name, region, budget, alert contacts);
3. previews the changes with what-if;
4. deploys the landing zone;
5. verifies the result: the resource groups, the four subnets and their network security groups, the policy assignments, the Defender plans and the budget;
6. tears everything down with `scripts/teardown.sh`.

Everything the script prints goes through a mask, so subscription and tenant IDs (GUIDs) show as `<id>` and email addresses show as `<email>`.

> **Warning:** this demo creates and then deletes real Azure resources in the subscription you give it: resource groups, a virtual network, a Log Analytics workspace, policy and role assignments, a budget, a security contact and paid Defender for Cloud plans. Use a dedicated test subscription, never one that runs workloads. Defender plans are billed while they are on.

## Prerequisites

- [pv](https://www.ivarch.com/programs/pv.shtml), used for the simulated typing, and [asciinema](https://asciinema.org/), used for the recording. On Ubuntu: `sudo apt-get install pv asciinema`.
- The Azure CLI, signed in (`az login`) with rights to deploy to the test subscription.
- `demo-magic.sh` next to `sslz-demo.sh`. It isn't committed here. Get it from the upstream repository, [paxtonhare/demo-magic](https://github.com/paxtonhare/demo-magic) (MIT license):

  ```bash
  curl -fsSL https://raw.githubusercontent.com/paxtonhare/demo-magic/master/demo-magic.sh -o demo/demo-magic.sh
  ```

## Record

Run this from the repository root, in a 120x32 terminal:

```bash
asciinema rec --overwrite -i 2 -c "NONPROD_SUB=<test subscription name> demo/sslz-demo.sh -n" demo/sslz-demo.cast
```

- `-n` runs the demo end to end without key presses. Without it, the demo waits for Enter before each command.
- `-i 2` caps idle time at 2 seconds on playback, so the what-if and deploy waits don't stall the video.
- Without a real terminal (for example over a non-interactive shell), wrap the command in `script -qfc "stty cols 120 rows 32; …" /dev/null`.

Before you share the cast, check that it has no IDs or email addresses:

```bash
grep -cE '[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}' demo/sslz-demo.cast
```

The count must be 0. Recordings (`*.cast`), narration files and `demo-magic.sh` are gitignored.
