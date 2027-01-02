# CLAUDE.md

@AGENTS.md

## Claude Code setup commands

- In cloud sessions, `.claude/hooks/session-start.sh` installs dependencies on Node 24.
- If `node_modules` is missing, run that hook to see its error.

## Boundaries

- Never put project rules in this file. Put them in `AGENTS.md`, so every agent reads them.
- Keep only what applies to Claude Code alone here.
