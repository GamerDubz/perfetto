# Perfetto Agent Extensions

Per-agent **extension manifests** that let supported coding agents install
the Perfetto skill. The skill itself lives in
[`ai/skills/perfetto/`](../skills/) and is shared across agents; only the
install-time manifest is per-agent.

This directory is the source of truth. The release pipeline assembles it
(with `ai/skills/` and the `tools/trace_processor` wrapper) into the
[`ai-agents`](https://github.com/google/perfetto/tree/ai-agents) branch.
See [RFC-0026](https://github.com/google/perfetto/discussions/5892) for the
design and
[`docs/getting-started/using-ai.md`](../../docs/getting-started/using-ai.md)
for how users install.

The agent-agnostic marketplace entry point is
[`.agents/plugins/marketplace.json`](../../.agents/plugins/marketplace.json)
(assembled from `codex/marketplace.json`). Claude Code and Codex manifests
are included for those agents but are not the primary surface.

## Layout

```
ai/extensions/
├── claude-code/
│   ├── plugin.json              → plugins/perfetto/.claude-plugin/plugin.json
│   └── marketplace.json         → .claude-plugin/marketplace.json
└── codex/
    ├── plugin.json              → plugins/perfetto/.codex-plugin/plugin.json
    ├── logo.png                 → plugins/perfetto/.codex-plugin/logo.png
    └── marketplace.json         → .agents/plugins/marketplace.json
```

The arrows show where each file lands on the assembled marketplace tree
(`ai-agents` branch, or a local `tools/release/build_ai_agents.py` run).
Claude Code and Codex are the only agents that need a per-agent manifest.
Every other agent (OpenCode, Pi, Antigravity, …) is a fallback consumer
installed via `tools/agents-install` (served at
<https://get.perfetto.dev/agents-install>) — no manifest required.

The skill tree is emitted exactly once, at `plugins/perfetto/skills/`:
plugin installs consume the `plugins/perfetto/` subdir, and fallback
consumers (OpenCode's `index.json` URL, `tools/agents-install`) read the
same tree at its full path. Every install gets the identical assembled
skill, which carries the `trace_processor` wrapper at `bin/` inside the
skill, so `$SKILL_ROOT/bin/trace_processor` resolves everywhere. See
[`ai/skills/CONTRIBUTING.md`](../skills/CONTRIBUTING.md) for how the bundler
assembles the single skill.

The plugin lives under `plugins/perfetto/` (not the repo root) so agent
loaders do not pick up unrelated root-level config. This repo does not ship
a standalone MCP server for agents; do not add a root or plugin `.mcp.json`
unless a real Perfetto-maintained MCP server is introduced.

## Versioning

`tools/release/roll-prebuilts` stamps the release version into the manifests
and `tools/agents-install` at roll time, in lockstep with the bundled
`trace_processor`. Before the first roll they carry the `0.0.0-dev` sentinel;
`build_ai_agents.py` does no rewriting.

## Authoring

- Keep Claude/Codex install metadata accurate; Codex may carry richer
  listing fields (`longDescription`, `websiteURL`, `supportURL`, `logo`,
  keywords). Do not invent `privacyPolicyURL` / `termsOfServiceURL` unless
  real documents exist in-tree.
- Plugin `name` must match the marketplace plugin entry; skill paths in
  Codex `plugin.json` must be `./`-relative (for example `./skills/`).
- Skills are auto-discovered from `skills/`; marketplace entries should not
  duplicate a skills list next to `plugin.json`.
- Run `tools/check_extension_manifests.py` before sending the change.
