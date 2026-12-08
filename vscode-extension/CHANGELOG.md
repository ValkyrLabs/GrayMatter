# Changelog

## 0.1.3

- Ship the complete portable MCP runtime, including its version and API catalog.
- Build the embedded Lite source from the same committed snapshot; never include
  untracked credential state or local databases.
- Improve connection recovery and bounded MCP diagnostics without changing
  existing profiles or storage.

## 0.1.2

- Rename the standalone extension to Valkyr GrayMatter for Marketplace submission.
- Preserve the publisher/package identity, MCP connections and local profile storage.

## 0.1.1

- Name the standalone VS Code extension GrayMatter.
- Preserve the existing extension identity and local memory/profile storage.

## 0.1.0

- Standalone VS Code MCP provider with hosted GrayMatter as the recommended default.
- Included, checksum-verified Lite source builder in private extension storage; no source checkout or hosted signup.
- Verified memory tools, interrupted setup recovery, repeat/retry, editor restart and reconnect.
- Reuses GrayMatter authentication/runtime and the tested local setup adapter.
