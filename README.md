# InkLoom Studio (墨枢 v2.2)

> **An MCP-native, multi-agent long-form fiction production pipeline** supporting concurrent multi-book orchestration, branch-isolated outline AST trees, zero-token style-slice curation, and dual-track LLM routing with deterministic two-tier quality gates.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg)](https://nodejs.org/)
[![MCP Compatible](https://img.shields.io/badge/MCP-Model%20Context%20Protocol-purple.svg)](https://modelcontextprotocol.io/)

[Architecture Blueprint (中文详细架构文档)](./ARCHITECTURE_V2.md)

---

## Preview

### Infinite Editorial Canvas (Multi-Book Concurrent Orchestration)
![InkLoom Studio Infinite Editorial Canvas](./docs/screenshots/infinite-canvas.jpg)

### Multi-Level Lazy Outline AST & Style Slice Workshop
![InkLoom Studio Outline AST and Style Slice Workshop](./docs/screenshots/outline-ast-workshop.jpg)

---

## Why InkLoom Studio?

Generating a single 1,000-word story is easy; autonomously sustaining **100+ coherent 4,500-word chapters across multiple books in parallel** without context drift, character resurrection ("eating lore"), stylistic decay, or race conditions is a systems engineering problem.

**InkLoom Studio** solves this with a local-first, singleton-daemon + MCP + multi-agent architecture:

```mermaid
flowchart LR
    UI["Web / MCP App UI<br/>(Cockpit & Outline Tree)"] -->|stdio MCP / app_rpc| MCP["Thin MCP Server<br/>(server/index.mjs)"]
    MCP -->|Authenticated HTTP/SSE| Daemon["Singleton Sidecar Daemon<br/>(sidecars/daemon)"]
    Daemon --> Engine["Multi-Book Engine<br/>(BookStateMutex + activeJob Lease)"]
    Engine --> Producer["Producer Agent<br/>(State Reflux + Lore Card Selection)"]
    Engine --> Gate["Two-Tier Hard Gate<br/>(Repetition / Formatting / Lore Checks)"]
    Engine --> TrackA["Track A: Isolated Writer Agent<br/>(Zero-Tool Pure Prose Generation)"]
    Engine --> TrackB["Track B: Chrome MV3 Extension<br/>(4-byte Native Messaging Bridge)"]
```

---

## Key Architectural Highlights

1. **Singleton Sidecar Daemon & Concurrency Safety (`sidecars/daemon/`, `server/core/paths_and_locks.mjs`)**
   - Atomic `SidecarOwner` lock election + token-authenticated HTTP/SSE endpoints (`x-sidecar-token`) with strict Origin validation.
   - Decoupled short critical-section `BookStateMutex` (`<50ms`) and `activeJob` lease tracking to guarantee **cross-book parallelism with per-book serial safety**.
   - Same-drive hidden `.tmp` atomic file replacement to avoid cross-volume `EXDEV` errors and Windows file-handle lock races.
   - Thin stdio MCP wrapper (`server/index.mjs`) exposing tool-based RPC so embedded MCP Apps stay immune to dynamic port shifts and iframe CSP restrictions.

2. **Branch-Isolated Multi-Level Outline AST (`server/core/outline_tree.mjs`)**
   - Stores hierarchical arcs/volumes/chapters in `outline_tree.json` and compiles atomically into `outlines/MASTER.md` and per-volume markdown files.
   - One-click **branch forking** binds each story branch to an isolated planning session—eliminating plot contamination across abandoned drafts.

3. **Context-Budgeted Style Slice Workshop (`server/core/plannotator_workshop.mjs`)**
   - Enforces a strict token/character budget (`Writing Skill + 3 local scene slices <= 9,500 chars`) so style guidance sharpens prose rhythm without bloating prompt context.
   - Integrates with local annotation tooling via exact UTF-16 DOM Range offsets to synthesize `【批注：...】` pacing anchors at zero LLM token cost.

4. **Idempotent Inter-Chapter Producer Agent (`agents/inkloom-producer.md`, `server/core/producer_and_router.mjs`)**
   - Cursor-tracked via `lastRefluxedSha256`: in a single lightweight LLM call, it extracts bounded temporary state slots (`<=450 chars`), stages newly introduced lore into `pendingStagingCards`, selects semantically relevant setting cards, and runs `deceased_registry` anti-resurrection checks.
   - Gate-triggered retries reuse the approved chapter plan instead of duplicating state reflux.

5. **Two-Tier Deterministic Quality Gate & Prose Sanitizer (`server/core/gate_and_sanitizer.mjs`)**
   - Automatically strips leaked meta-annotations or wrapper chatter while preserving domain-specific inline panels.
   - **Red-card hard blocks** catch opening 20-gram repetition against the previous chapter, unformatted wall-of-text paragraphs, and structural truncation before any chapter is committed.

6. **Dual-Track Execution & Chrome MV3 Native Messaging Bridge (`extension/`, `native_host/`)**
   - **Track A**: Tool-isolated writer agent (`agents/inkloom-writer.md`) for clean, pure-prose streaming.
   - **Track B**: Chrome MV3 extension communicating over 4-byte little-endian length-prefixed UTF-8 Native Messaging frames (`native_host/protocol.mjs`), featuring instant circuit-breaker failover on `429/403`.

---

## Project Structure

```text
inkloom-studio/
├── agents/                 # Isolated Producer & Writer agent prompts
├── assets/                 # UI branding assets
├── client/                 # Single-file bundleable cockpit & outline tree UI
├── extension/              # Chrome MV3 companion extension (Track B)
├── native_host/            # Native Messaging stdio bridge & installer
├── scripts/                # UI build script (esbuild -> dist/app.html)
├── server/
│   ├── core/               # Engine, mutexes, outline AST, hard gate, router
│   ├── daemon_app.mjs      # Authenticated HTTP/SSE daemon server
│   ├── index.mjs           # Thin stdio MCP Server entrypoint
│   └── self_test.mjs       # End-to-end & 3-book concurrent regression suite
├── sidecars/daemon/        # Singleton sidecar entrypoint & manifest
├── skills/inkloom-studio/  # Agent skill definition
├── ARCHITECTURE_V2.md      # Deep-dive system design document
└── mcp_config.json         # MCP server configuration template
```

---

## Quick Start

### Prerequisites
- **Node.js** `>= 20.0.0`
- An MCP-compatible host client (or run the local daemon & self-test standalone)

### Install & Build

```bash
npm install
npm run build
```

### Run the Regression & Concurrency Test Suite

```bash
npm test
```

The test suite verifies:
- Prose sanitization & two-tier hard-gate rejection traps
- Style-slice synthesis & token budget guards
- Native Messaging binary framing encode/decode
- Sidecar authentication (`401` unauthenticated, `403` untrusted CORS, `200` allowlisted extension origin)
- **3-book concurrent pipeline execution**, branch isolation, and anti-resurrection checks

### Optional: Register Chrome Native Messaging Bridge (Windows)

```bash
npm run install-bridge
```

Then open `chrome://extensions/`, enable **Developer mode**, click **Load unpacked**, and select the `extension/` folder.

### Environment Variables

| Variable | Description | Default |
| --- | --- | --- |
| `INKLOOM_WORKSPACE_ROOT` | Root workspace directory containing your `novels/` library | `process.cwd()` |
| `INKLOOM_DATA_DIR_OVERRIDE` | Override directory for daemon state & endpoint files | `~/.gemini/antigravity/plugin_data/inkloom-studio` |

---

## Roadmap

- [ ] **OpenAI-Compatible & xAI Grok API Track**: Pluggable provider adapter for direct long-context streaming via Grok API / Grok Build agent workflows.
- [ ] **Cross-Platform Native Host Installer**: macOS & Linux manifest installers alongside Windows.
- [ ] **Pluggable Lore Vector Index**: Optional local embedding retrieval for ultra-long series (`500+` chapters).

---

## License

Released under the [MIT License](./LICENSE).
