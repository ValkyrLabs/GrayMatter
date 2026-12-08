# Connect GrayMatter to your client

Install once per client and sign into the GrayMatter account you already have.
Tool discovery does not grant account access. Keep passwords and tokens out of
chat, MCP configuration, and source control.

| Client | Set up | Verify |
| --- | --- | --- |
| ChatGPT | Install **GrayMatter** from its existing app listing. Choose **Run setup** when available, then the host's Connect action. | In an active GrayMatter chat, ask for a known preference. |
| Codex | Use the GrayMatter plugin or run `./install.sh` (`./install.ps1` on Windows) from this repository. Choose your intended connection. | Verify the plugin is active and make a narrow read. For manually configured MCP, inspect `codex mcp get graymatter`. |
| Claude / Claude Code | In Claude, connect GrayMatter from the directory. In Claude Code, install the [repository marketplace plugin](#claude-code-marketplace), or the directory plugin where available. | In Claude Code, use `/mcp` to connect and check the server, then ask for a scoped recall. |
| GitHub Copilot in VS Code | Install [Valkyr GrayMatter](https://marketplace.visualstudio.com/items?itemName=ValkyrLabsInc.graymatter-memory) or its VSIX. Choose **Valkyr GrayMatter: Get Started**. | Run **Valkyr GrayMatter: Verify Connection**, then enable the tools in the agent's tool picker. |
| GitHub Copilot CLI | Add [the hosted endpoint](#remote-http) or use the [native launcher](#native-stdio). | Inspect `copilot mcp get graymatter`, use the authorization flow, and check an actual tool result. |
| Other MCP-enabled LLM clients | Use Streamable HTTP or stdio, depending on the host. | Initialize, list tools, then make one authorized read. A model without an MCP/tool host cannot call GrayMatter. |

## Claude Code marketplace

In Claude Code:

```text
/plugin marketplace add https://github.com/ValkyrLabs/GrayMatter.git#claude-plugin
/plugin install graymatter@graymatter
/mcp
```

For updates, refresh the marketplace and update the installed plugin through
`/plugin`. The repository marketplace and Anthropic directory are separate
distributions. Their displayed versions can differ during review; they access
the same hosted service.

## Remote HTTP

For GitHub Copilot CLI:

```bash
copilot mcp add --transport http graymatter https://api-0.valkyrlabs.com/graymatter/mcp
copilot mcp get graymatter
```

For another host that accepts the `mcpServers` configuration:

```json
{
  "mcpServers": {
    "graymatter": {
      "type": "http",
      "url": "https://api-0.valkyrlabs.com/graymatter/mcp"
    }
  }
}
```

VS Code's `.vscode/mcp.json` uses a top-level `servers` object instead. The
native VS Code extension does not require that file. Use the host's OAuth
prompt, not a hardcoded bearer token. If remote OAuth is unsupported, use the
native stdio launcher. Don't register a second copy of an existing server.

Public `initialize` and `tools/list` return metadata without signing in. This
does not verify account access. All hosted executions require authorization.

## Native stdio

Install GrayMatter with Node 20 or later and select a native profile (hosted, or
local Lite with no hosted signup). Use an absolute path if the host's working
directory is not the GrayMatter checkout:

```json
{
  "mcpServers": {
    "graymatter": {
      "command": "node",
      "args": ["/absolute/path/to/GrayMatter/scripts/gm-mcp-launcher.mjs", "--stdio"]
    }
  }
}
```

The equivalent registration is
`codex mcp add graymatter -- node /absolute/path/to/GrayMatter/scripts/gm-mcp-launcher.mjs --stdio`
or `copilot mcp add graymatter -- node /absolute/path/to/GrayMatter/scripts/gm-mcp-launcher.mjs --stdio`.
Use manual registration only if your installation has not already supplied it.
Stdio is reserved for protocol messages; diagnostics go to stderr.

## Choose the tool your connection exposes

- Public HTTP uses `memory_search`, `memory_get`, and `memory_save`.
  Native MCP uses `memory_query`, `memory_read`, and `memory_write` or the
  equivalent advertised names. The inputs are different; check `tools/list`.
- Start with a narrow read. Run save/readback only when requested, and keep
  automatic saving separate from setup. Inspect an uncertain write before
  retrying.
- Reconnect an expired session in the same client with the same account.
  A denied operation, no matching records, a missing capability, and a service
  error are different outcomes. None is a reason to switch identities.
- Native API-content tools require advertised operations on the connected
  live API and its permissions. They are not part of the default hosted
  catalog and cannot substitute for a denied memory operation.

See [exact inputs and receipts](agent-discovery.md) and the
[MCP server reference](../mcp-server/README.md). A package validation,
public discovery, and successful authenticated invocation prove different things.
