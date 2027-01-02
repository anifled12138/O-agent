# V38 system plugin lifecycle foundation

This change implements independent system versions, a portable source provider,
and a runnable `core:ui-artifacts` fork. It does **not** yet satisfy the requested
second sandbox tool plugin. `oa.wallpaper` retains its existing editable-file fork
without transferring renderer trust.

`RegisteredPluginSpec.version` is validated as SemVer when registered. Omitted
versions retain the legacy `O_AGENT_ENGINE_VERSION` fallback, then `2.3.0`.
`core:ui-artifacts` and `core:web-fetch` declare `1.0.0` independently. The catalog
uses the declared version and hashes portable files and tool definitions when
available. Runtime state and history use the same substrate digest.

`portableSource` contains files and optional sandbox tool definitions.
`getPortableSource(pluginId)` returns an isolated copy. The coordinator exports
these files with its own `origin.json`; caller edits cannot replace that origin.
It installs forks disabled, preserving native tools until an explicit override.
Reserved portable names are supplied separately by trusted coordinator code,
never by a JSON authoring field. An update can retain names from its checked
prior archive. The existing kernel still rejects duplicate active names.

Bundle tools can carry `inputSchema` and `effectClass`. Their descriptions and
schemas are retained on mount. Effect declarations cannot understate effects
derived from sandbox permissions. No new broker operations or grants are added.
The native and portable UI tool share one output implementation and retain the
existing payload and display constraints.

The missing second plugin requires a boundary decision:

- `web_fetch` uses HTTP as well as HTTPS, DNS-pinned public-address checks and
  shared provider credentials. The sandbox broker supports only explicitly
  granted HTTPS hosts and scoped secrets. A direct translation is not equivalent.
- Presets are owned by `core:trace-crystallizer`, not `core:presets`. Running them
  depends on trusted command authorization and the asynchronous task coordinator;
  there is no existing sandbox command API to preserve this behavior.

A follow-up can define a narrowly scoped host bridge with its own authorization
and verification contracts. This change does not add that bridge or copy trusted
handlers into workers. Plugins without portable source retain the legacy
metadata-only fork behavior; such forks are not described as runnable copies.

The approach keeps execution authority outside editable source, consistent with
[Anthropic's code execution analysis](https://www.anthropic.com/research/code-execution-with-mcp)
and the explicit resource boundaries described in
[OpenAI's sandbox architecture](https://openai.com/index/inside-the-codex-sandbox/).

`apps/server/tests/v38-system-plugin-lifecycle.test.ts` exercises independent
versions, source isolation, audited UI forks, real worker output, archive diffs,
restart persistence, rollback, system restoration, failed-write compensation,
permission escalation rejection and wallpaper compatibility.
