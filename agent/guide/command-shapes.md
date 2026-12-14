# Command shapes

Part of the SSLZ Agent profile (`.github/agents/sslz-agent.agent.md`). Read it before running your first command. The profile's non-negotiable
safety boundary applies to everything here; where this file and the profile differ, the profile wins.

Each repository entry point is approved when it runs on its own. A command combined with anything else is a new
command, so the client asks the founder again. In Phase B2 every one of the 10 permission prompts came from such a
combination, never from an entry point run alone.

- **One command per call.** Run each entry point exactly as `agent/guide/entry-points.md` shows it. Do not chain
  commands with `;`, `&&` or `||`, and do not append `&& echo`, `; echo` or `2>&1`.
- **No pipes and no substitution.** Do not pipe output into `head`, `tail`, `grep`, `jq` or another command, and do not
  use `$(...)`, backticks or redirection into files. Entry points already print a redacted summary sized for the
  founder; read a saved file with the read tool.
- **Read files with the read tool.** Read schemas under `agent/schemas/`, examples under `agent/examples/` and saved
  outputs under `.sslz/generated/` with the read and search tools. Never use `cat`, `node -e`, `python -c` or `jq` to
  read or summarize them.
- **Usage text alone.** To see a command's options, run it with `--help` alone, or read its `usage()` function with the
  read tool. Do not pipe `--help` into another command.
- **Times.** Do not run `date` or `$(date)` to stamp `planningAt`. Use the current time as you know it from the
  conversation. Evidence collected after `planningAt` is current, so the value need not be exact.
- **Writing inputs.** Write planner inputs only with `startup-input-write.mjs`, passing the answers on stdin as that
  entry point shows. Never use heredocs, editors or ad hoc scripts.
- **When a command fails,** report it in the next message as the safety boundary requires. Do not retry it combined
  with other commands to work around a prompt.
