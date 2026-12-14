---

paths:

- "src/core/**/*"
- "src/adapters/**/*"

---

# Dual-Runtime (Tauri 2 + Single-HTML) Rules

1. **Port Isolation**: `src/core/**` must stay 100% platform-agnostic (no `window`, no `document`, no `@tauri-apps/*`, no Node built-ins).
2. **Tauri Isolation**: Only `src/adapters/tauri/**` may import `@tauri-apps/*`. Keep Tauri imports dynamically loaded or isolated behind the `VITE_RUNTIME=tauri` branch so `pnpm build:singlehtml` tree-shakes them completely.
3. **Capability-Driven UI**: Expose environment differences through `BackendPort.capabilities()` (`RuntimeCapabilities`), never by checking `window.__TAURI__` inside UI components.
4. **Coarse-Grained IPC**: Design `BackendPort` methods around page-sized queries (`limit` / `cursor`) and coarse atomic operations so 30,000 items never cross IPC in one payload.
5. **Boundary Validation**: Parse external/untrusted payloads (JSONL lines, Raindrop API responses, imported snapshots) at adapter boundaries using typed schema parsers—never cast untrusted JSON blindly.
