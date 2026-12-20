# Command shapes

Part of the SSLZ Agent profile (`.github/agents/sslz-agent.agent.md`). Read it before running your first command. The profile's non-negotiable
safety boundary applies to everything here; where this file and the profile differ, the profile wins.

Each repository entry point is approved when it runs on its own. A command combined with anything else is a new
command, so the client asks the founder again. In Phase B2 every one of the 10 permission prompts came from such a
combination, never from an entry point run alone.

- **One command per call.** Run each entry point exactly as `agent/guide/entry-points.md` shows it. Do not chain
  commands with `;`, `&&` or `||`, and do not append `&& echo`, `; echo` or `2>&1`.
- **No pipes and no substitution.** Do not pipe anything into or out of a command, and do not use `$(...)`, backticks,
  heredocs, `<<<` or redirection. Entry points already print a redacted summary sized for the founder; read a saved file
  with the read tool.
- **Save plans, then read them.** Run the workload, regional, PostgreSQL and connectivity planners with `--save
  .sslz/generated/<name>/<plan>.json`. They print a short summary; the full plan stays in the file for the read tool and
  for the next step. Run the regional planner once per environment (`--evidence-environment prod`, then `nonprod`).
- **Read files with the read tool.** Read schemas under `agent/schemas/`, examples under `agent/examples/` and saved
  outputs under `.sslz/generated/` with the read and search tools. Never use `cat`, `node -e`, `python -c` or `jq` to
  read or summarize them.
- **Usage text alone.** To see a command's options, run it with `--help` alone, or read its `usage()` function with the
  read tool. Do not pipe `--help` into another command.
- **Times.** Do not run `date` or `$(date)` to stamp `planningAt`. Use the current time as you know it from the
  conversation. Evidence collected after `planningAt` is current, so the value need not be exact.
- **Writing inputs.** Write planner inputs only with `startup-input-write.mjs`. Pass the answers as one single-quoted
  argument, `--answers '<one JSON object>'`. Never pipe the answers in, and never use heredocs, editors or ad hoc
  scripts.
- **Apostrophes as `\u0027`.** Inside `--answers`, write every apostrophe in the founder's text as the JSON escape
  `\u0027` (`"the databases\u0027 owner"`); the writer stores it as `'`. Never shorten, reword or drop a character to fit
  a command. Use `--answers-file <path>` only for answers the founder already has in a file (copied under
  `.sslz/generated/<name>/source/`).
- **Slashes as `\u002f`.** Inside `--answers`, also write every `/` as the JSON escape `\u002f`
  (`"\u002fhealthz"`, `".sslz\u002fgenerated\u002f<name>\u002fstartup-input.json"`); the writer stores it as `/`. With
  no `/` in the argument, GitHub Copilot CLI does not mistake the answers for a file path and ask for path access. Keep
  `--output` and `--preflight` as plain paths.
- **Regional input by reference.** Give the regional input the saved files, not their contents:
  `"startupInputFile": ".sslz/generated/<name>/startup-input.json"` and `"workloadPlanFile":
  ".sslz/generated/<name>/workload-plan.json"`. The writer reads both and records them.
- **No IDs.** Outputs and saved files show `sslz:tenant`, `sslz:prod-subscription` and `sslz:nonprod-subscription`
  instead of IDs; scripts resolve them. Use those tokens in answers, and never read `.sslz/private/`.
- **Generator input.** Never pass plans as JSON. Write the founder's settings with `--kind iac-settings`, then build the
  input from the saved plans with `startup-iac-input-build.mjs`; it writes input version 3.0.0. To rebuild it after
  an input or plan changes, add `--replace`; without it the builder refuses to overwrite the existing file.
- **Connectivity digests.** Compute `integrityClaims` with `startup-connectivity-digest.mjs` from the founder's files;
  never hash a document yourself.
- **When a command fails,** report it in the next message as the safety boundary requires. Do not retry it combined
  with other commands to work around a prompt.
