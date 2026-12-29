# Slate — feature inventory

Factual inventory of what exists, what is half-built, and what is not started.
Direction and reasoning live in [docs/SLATE_HARNESS_PLAN.md](docs/SLATE_HARNESS_PLAN.md);
executable tasks and triage live only in [GitHub Issues](https://github.com/range-et/slate/issues).
Product inventory audited 2026-10-13 (after Phase 4); verification and safety fixes
updated 2026-11-09. Add completed, verified behavior here with issue/PR links;
keep outstanding tasks on GitHub.

## At a glance

| Area | State |
| --- | --- |
| `slate/` folder of node JSON (format, loader, host IO) | ✅ shipped |
| Folder-mode canvas (free nodes, click-select, layout.json) | ✅ shipped |
| Node creation + intent/contract/context/code/lock editing | ✅ shipped |
| Python indexing (TypeScript/Lezer, dirty buffers) | ✅ shipped |
| Port Python project → node files (imports, uses, module state) | ✅ shipped |
| Micro-context llama.cpp describe pass (leaves first, resumable) | ✅ shipped |
| Compile `slate/` → Python modules (verified by original pytest suites) | ✅ shipped |
| Search + exact reveal | ✅ shipped |
| Board notes (free text, optional attachment) | ✅ shipped |
| Explicit context + packet preview | ✅ shipped |
| Single-function llama.cpp generate → review → accept → undo | ✅ shipped, no edit/regenerate |
| Cmd+K command palette (actions, go-to-node, search) | ✅ shipped |
| Context by wire, edge menu, searchable picker; inline intent on nodes | ✅ shipped |
| Typed ports + data wires (root canvas and flows) | ✅ shipped |
| Reference (alias) nodes, go to definition, find references | ✅ shipped |
| Placeholder nodes (→ reference or new node) | ✅ shipped |
| Flows (`slate/flows/*.json`): Ctrl+G, Tab in, breadcrumbs, compiled to Python | ✅ shipped |
| Library sidebar + read-only library code (`slate.json` `library`) | ✅ shipped |
| Compose / Map toggle | ✅ shipped |
| Add-node search (Tab, Shift+A, double-click, wire drop filtered by type) | ✅ shipped |
| Read-only Node Health Report (unreferenced candidates, exact/near duplicates, diff, caveats) | ✅ shipped |
| Docked & resizable Inspector, on-demand context links, wire type-mismatch warnings | ✅ shipped |
| Canvas ergonomics: Delete confirmation, linked & duplicate paste, flow ports | ✅ shipped |
| Frontier Architect MCP Server & Live Camera Sync (S-510, Issue #23) | ✅ shipped |
| Python Contract Schema & CI Enforcement (JPL-60, parity, drift) | ✅ shipped |
| Local llama.cpp component forge & dual body+check generator (S-512, Issue #25) | ✅ shipped |
| Per-node Pydantic + pytest + mutmut verification runner & canvas badges (S-513, Issue #26) | ✅ shipped |
| Used by N and shared-edit awareness (S-502, Issue #5) | ✅ shipped |
| Trusted flow runner on real compiler (S-600, Issue #8) | ✅ shipped |
| Running code / live values on wires (S-601, Issue #9) | ✅ shipped |
| Cases as guardrails (S-602, Issue #10) | ✅ shipped |
| Live mode (S-603, Issue #11) | ✅ shipped |
| 1:1 Paired Atom Files (`<id>.<ext>` + `<id>.json`), `codeHash` SHA-256 handshake & forced boot migration (py/ts/js/cs/cpp/ino/md) | ✅ shipped |
| `NamedTuple` multi-output Python flows (`compile/python.ts`, `flow.ts`, `ci_verifier.ts`) | ✅ shipped |
| `slate compile --check`, optional `compile.formatter: "ruff"`, `slate export-tests --with-conftest`, `slate verify --ci` | ✅ shipped |
| Concurrent multi-agent / 3-tier swarm atomic workspace locks (`atomic_fs.ts`, `layout.json` merge) | ✅ shipped |
| Occurrence-aware micro packets (S-700, Issue #12) | ✅ shipped |
| Verified candidates & revision loop (S-701, Issue #13) | ✅ shipped |
| Retire legacy notebook & product landing page (S-001, Issue #2) | ✅ shipped |
| Monad-strict STE product landing page (`src/index.html`) & AI-agent `README.md` | ✅ shipped (`src/explainer.ts` retired) |
| Loops / zones (repeat, for-each, branch) (S-800, Issue #14, PR #49) | ✅ shipped |
| Prose / Grant & Research mode (`language: "prose"`, S-850, Issue #27, PR #49) | ✅ shipped |
| Project LLM provider config (`slate.json`) & stateless MCP batch forge (`slate_forge_batch`) | ✅ shipped (Python, TS/JS topological waves, benchmarked) |
| Two-Tier offload reliability, strict contracts & benchmark harness (Issue #53) | ✅ shipped |
| P0 Security, Trust, Race & Importer Hardening ([Issue #58](https://github.com/range-et/slate/issues/58)) | ✅ shipped |
| Multi-request Canvas generation, Batch Forge UI & OpenRouter `qwen/qwen3-coder-next` default (`1`–`16` concurrency, HTTP 429 backoff) | ✅ shipped |
| 4-Pillar CI/CD Gate (`ci_verifier`, `slate_verify_ci`, `slate-ci.yml`, `ci` roots) & PyTorch / `pythonPath` Verification | ✅ shipped |
| Language-Agnostic Core Engine & Rich `LanguageAdapter` Class Hierarchy (AST, `SemanticProvider`, `check:boundary`, conformance — Issue #70) | ✅ shipped |
| Horizontal Auto Arrange (`elkjs`, lazy-loaded), spatial-memory pinning & multi-column Class Frames (Issue #85) | ✅ shipped |
| Per-project token usage ledger (`.slate/usage/ledger.jsonl`), harness Usage chip/panel & `slate_usage` MCP tool (Issue #84) | ✅ shipped (tracks Tier-2 LLM calls dispatched through Slate) |
| Self-hosted Slate project (`slate/`, `scripts/slate-selfhost.mjs`) compiling Qwen-forged layout, usage, forge-pool & policy atoms into `vscode-extension/src/generated/` | ✅ shipped (pure atoms for #80, #81, #82, #83, #84, #85) |
| Multi-endpoint Forge Worker Pool (`slate.json` `llm.workers`, `forge_worker_pool.ts` — Issue #80) | ✅ shipped (per-worker concurrency, weighted least-busy routing, bounded failover) |
| Async Staged Forge Jobs & Fingerprint-Checked Auto-Merge (`.slate/staging/<jobId>/`, `slate_forge_submit`/`status`/`results`/`cancel` — Issue #81) | ✅ shipped (19 MCP tools; Extension Host dirty-buffer-safe `WorkspaceEdit` merge) |
| Best-of-N Forge Candidates, Deterministic Selection Metric & `forge.policy` (`forge_policy_core.ts`, `batch_forge.ts` — Issue #82) | ✅ shipped (`1..8` candidates, isolated per-candidate verification, deterministic ranking) |
| Optional Typed Decision Reviewer (`decision_reviewer.ts`, OpenRouter `deepseek/deepseek-v4.1-flash` default + Jev/OpenAI/`llama.cpp` adapters — Issue #83) | ✅ shipped (disabled by default; `reasoning: { enabled: false }` on OpenRouter, calibrated verdicts, tie-breaks, `casesFlagged`, never blocks merges) |
| Stub Decorator Hardening (`findForbiddenDecoratorSegment`, Python & TS adapters — Issue #68) | ✅ shipped (blocks dangerous builtins and any `__*__` dunder segment in dotted decorator callees) |
| S-901 Methods as Nodes & 4-Stage Self-Hosting Gate (`test/self_host_staged_gate.test.ts` — Issue #16) | ✅ shipped (Stage 1 pure TS/self-host → Stage 2 extension class → Stage 3 TSX component → Stage 4 overwrite guard) |
| Built-in Frontier Architect System Prompt, per-call multi-workspace MCP routing & unified `slate` CLI (`slate_instructions.ts`, `scripts/slate-cli.mjs`, `package.json` `bin.slate` — Issue #95) | ✅ shipped (MCP `initialize.instructions`, `slate://instructions` resource, `slate-architect-instructions` prompt, per-call `workspace` routing across all MCP tools, unified `slate` CLI) |
| First-Class Flows MCP parity, Flow Runner/Verifier & 3-app Flow Benchmark Suite (`slate_wire_flow` `regions`/`cases`/`async`/nested cycle guard, `slate_run_flow`, `slate_verify_flow`, `slate_verify_ci` `runFlows`, `sci_calc`/`sudoku`/`tic_tac_toe` compare-and-contrast baselines — Issues #96, #100) | ✅ shipped (nested Clusters, `branch`/`foreach`/`repeat` regions, `async` flows, flow `cases`, precooked baseline diffing via Slate-forged `benchmark_compare_core.ts`) |
| Governed Code Scratchpad (`slate_scratchpad` `override` + `sandbox` with `imports`/`check`/hoisted imports, `scratchpad_core.ts` forged via Slate+Jev, silent CI tracking & opt-in `--strict-no-overrides` — Issue #97) | ✅ shipped (verified direct edits with provenance, trust fail-closed, zero default CI warnings, sanitized `.slate/scratchpad/` prototyping) |
| First-Class Direct-Edit Loop & `slate_verify_node` (`slate_verify_node` MCP tool & `slate verify-node` CLI, decorator-argument & import AST hardening, `prose`/structural/non-runtime routing, `codeHash` sealing on pass) | ✅ shipped (31 MCP tools under `<5500` est. schema tokens; zero disk writes on failure; exits `1` on CLI failure) |
| Windows Concurrency & Atomic Paired Storage Hardening (`atomic_fs.ts` `UNKNOWN`/`-4094` retries on `open`/`rename`/`read`/`withFileLock`, `node_storage.ts` per-key write serialization & `absCode` rollback, atomic `ForgeJobManager.persistManifest` — Issue #117) | ✅ shipped (stress-tested under parallel writes & concurrent reads with zero handshake drift) |
| Surgical Patch-Forge, Check Preservation, Optional Async Repo Linter Gate & Accurate Token Breakdown (`preserveCheck`, `sys.modules[<target>.__module__]` mocking guidance, `mode: "patch"` + `patchInstructions` + `signature` + stale-signature diagnostics, trust-gated async `forge_linter.ts` for `ruff`/`mypy`/`ruff+mypy`, `imports=`/`boilerplate=` breakdown & per-call `inputBudgetTokens` — Issues #118, #119, #120, #121) | ✅ shipped (Python + TS/JS support, MCP + async `slate_forge_submit` + CLI parity) |
| Composition Lint & Automated Straight-Line Flow Lifting (`slate_audit_composition`, `slate_lift_to_flow`, `composition_audit_core.ts` forged via Slate+Jev, `flow_lifter.ts` — Issues #98, #18) | ✅ shipped (ranks glue atoms and lifts straight-line functions into verified Flows with migrated `cases`) |
| Async Flows, Python `compile.emitInitPy` & Actionable `>600`-Token Packet Breakdown (`generation.ts`, `compile/python.ts`, `compile/ts.ts` — Issue #99) | ✅ shipped (`async def` / `export async function`, optional `__init__.py` subpackage emission, per-section token breakdown on oversized targets) |
| Master Version Manifest, `slate.json` `slateToolVersion` & `slate_check_updates` (`slate-version.json` -> GitHub Pages `dist/version.json`, `SLATE_TOOL_VERSION` / MCP `serverInfo.version` / `vscode-extension/package.json` alignment, `version_core.ts` forged via Slate+Jev, `slate check-updates` / `doctor`) | ✅ shipped (auto-fetches GitHub Pages master version, checks project `slateToolVersion` drift, flags `askUserToUpdate`) |
| Interactive On-Node Annotation Overlays, Live Agent Activity Halo & MCP Token Efficiency (`C` quick-annotate/Annotate Mode, `O` overlay cycle, inline threads + tags + `Copy Notes`, `_pendingAnnotations` piggyback, `/activity` live bridge, slimmed `MCP_TOOLS` & compact JSON, `slate_find` `limit`/`compact`/`openNotesOnly`, `slate_usage.mcp`) | ✅ shipped (zero-detour on-node notes, real-time agent halo, ~59% MCP schema reduction + compact responses) |
| Self-Hosted PII & Secret Scan CI/CD Gate (`slate/nodes/pii/` -> `pii_core.ts`, `pii_scanner.ts`, `slate_check_pii.ts`, `npm run verify:pii`, GitHub Actions `pii-check` job in `test.yml` & `run_pii_check` in reusable `slate-ci.yml`) | ✅ shipped (scans emails, US SSNs, US phones, Luhn payment cards, local user paths, private keys, API tokens, JWTs & PNG metadata chunks with redacted-only output) |
| Ruff / mypy / pytest validation of forge candidates & direct edits (`verification.linter`: `"ruff"`, `"mypy"`, `"ruff+mypy"`, `forge_linter.ts` — Issue #120) | ✅ shipped (async trust-gated repo linter loop; Basedpyright semantic check remains separate `PythonSemanticProvider`) |

## Shipped — `slate/` folder (decoupled JSON workspace)

- **Format.** `slate/slate.json` (name, default language, compile target),
  `slate/layout.json` (positions, notes), and one `slate/nodes/**/*.json` per
  node. The node ID is the path without `.json`. Fields: `name`, `code`
  (list of lines, one definition), `intent`, `contract`, `context` (node IDs),
  `examples`, `describedBy`, `locked`, `imports`, `uses` (node IDs the code
  references), `order` (compile order), `kind` (`prelude`/`epilogue` for
  module-level statements), `language`. Unknown keys are preserved and
  serialization is deterministic (`vscode-extension/src/slate_folder.ts`).
- **Indexing.** Each node's code is parsed by the Lezer adapter. Diagnostics
  cover malformed JSON, missing or misnamed definitions, extra statements, a
  file name that doesn't match `name`, and languages without an adapter. A
  broken node keeps its last good graph, marked stale.
- **Canvas.** Every node is a free node, with no file containers; classes
  contain their methods. Default grid columns follow folders. Each node shows
  its intent and a `!` badge for problems. Prelude/epilogue nodes render as
  small "module state"/"module tail" nodes whose code is editable in the
  workbench. Click selects only; double-click
  or Enter opens the node JSON; `/` focuses the command line; Backspace no
  longer deletes canvas nodes.
- **Persistence.** Dragging writes `layout.json` as a plain file write, with
  no re-index or revision bump. Notes live in `layout.json`.
- **Editing.** Right-click → **New node…** creates a node from a typed
  signature and intent at the click point. The workbench edits intent,
  contract, context, lock, and code (CodeMirror with Python highlighting).
  Code saves are hash-checked against the version you started from, and must
  be one definition with the node's name. Every edit is one `WorkspaceEdit`
  on the node file.
- **Palette.** Cmd/Ctrl+K or `/` opens a ranked palette. It holds actions on
  the selection (open, generate, lock, add note, add/remove context), canvas
  actions (new node, new note, fit, refresh, save, clear), go-to for every
  node and note, and "Search code for …". A status bar shows the last result.
  The uppercase/`::` command grammar and its host string round trip were
  removed.
- **Context by wire.** Dragging from a node's right handle to another node's
  left handle adds the first as context of the second. Right-clicking a
  context edge offers **Remove context**. The workbench picker is a
  searchable list that matches names, signatures, and intents.
- **Inline intent.** Clicking a node's intent (or "add intent…") edits it in
  place; Enter or blur saves, and Esc cancels.
- **Generation.** Packets are built from node code and context nodes, and
  accepted candidates are written into the node's `code` after rechecking
  every packet item's hash.
- **Projects.** **Slate: New Project** creates `slate/`, and
  `slate/slate.json` opens in the canvas (the only custom editor).
  **Slate: Open Python Harness** without a `slate/` folder offers New Project
  or Port Python Project…. `examples/llama_demo` uses the format.
- **Tests.** Vitest covers the format, diagnostics, and packets; the
  Extension Host suite covers dirty-buffer indexing, reveal, native undo of
  host edits, notes in layout.json, layout-without-reindex, metadata edits,
  and stale/renamed/valid code saves.

## Shipped — port, describe, compile (Phase 2)

- **Port** (`port/python_importer.ts`, command **Slate: Port Python
  Project…**). Module `a/b.py` → folder `a/b/` (`a/__init__.py` → `a/`); each
  top-level def/class → `a/b/<name>` with comments above it. Import
  statements are split per binding; each node keeps only the imports whose
  names its code uses. Imports of ported definitions or prelude names (absolute,
  sibling-script, or relative) are dropped and recorded as `uses`, as are
  same-module references. Module statements before the first one that needs a
  definition go to `_prelude`; the rest (e.g. `if __name__ == ...`) go to
  `_epilogue`. The report lists star imports, aliased or non-node imports
  from ported modules, conditional definitions, `global` use, duplicate
  definitions, and unparsable files. Tests, virtualenvs, hidden and build
  folders, and Slate-generated files are skipped; the source is never written.
  Porting refuses a non-empty `slate/nodes`.
- **Describe** (`port/describe.ts`, palette **Describe nodes with
  llama.cpp** / **Stop describing**). Definition nodes without an intent, in
  dependency order over `uses` (cycles broken by node ID). Each packet is the
  node's code plus `signature — intent` of the nodes it uses, trimmed to about
  600 input tokens, 120 output tokens. Replies must be `intent:` plus optional
  `contract:`, one line each, at most 240 characters; malformed replies retry
  once, then the node is skipped and listed in Output → Slate. Writes set
  `describedBy: "llama"` and never overwrite an intent written meanwhile.
- **Compile** (`compile/python.ts`, command **Slate: Compile Project** and
  palette **Compile project**). One module per folder (`a/b/` → `a/b.py`, or
  `a/b/__init__.py` when it has subfolders; root nodes → `<project>.py`), plus
  package `__init__.py` markers. Header → `from __future__` → merged external
  imports → absolute imports for cross-module `uses` (and bare names that match
  exactly one node elsewhere) → prelude → nodes by `order` → epilogue, each
  block stamped `# slate: nodes/<id>` with intent/contract comments.
  Diagnostics: invalid code, missing `uses`, name collisions, ambiguous names
  (errors, nothing written), and module import cycles (warning). Stale
  generated files in `outDir` are deleted; other files are kept.
- **Gate.** `scripts/port-compile.js` + `verify:baseline` port the calculator
  and tic-tac-toe examples, compile them, and run their original pytest
  suites against the output.

## Shipped — one workspace and flows (Phases 3–4)

- **Root canvas (Compose).** Definitions (one per node file) with typed
  ports: one input per parameter (`*args`/`**kwargs` excluded, `?` marks a
  default), one `out` per return, colored by annotation (untyped is grey).
  Context handles moved to the node's top (in) and bottom (out). The root
  also holds references, placeholders, flow nodes, value literals, and notes.
- **References** (`slate/flows/main.json` `instances`). Root call instances
  (`{ id, node }`) that mirror their target's ports (node, flow, or library
  unit), with placement stored in `layout.json` `positions`. Menu: Go to
  definition, Find references (highlights the target and its root call
  instances, and lists the nested flows that use it), Generate body, Delete
  reference. Missing targets render BROKEN. Selecting a ref shows the target
  in the Inspector.
- **Placeholders** (`layout.json` `placeholders`). Name-only stand-ins.
  When exactly one node has the name: **Convert to reference**; otherwise
  **Create node…** (signature prompt) puts the new node where the placeholder
  was. Created from the canvas menu, the palette, or by typing a name in
  add-node search.
- **Data wires.** Port-to-port; an input takes one wire (a new one replaces
  it). Root wires and root call instances live in `slate/flows/main.json`, while
  `layout.json` keeps placement only. Showing a definition on the root canvas
  does not make it run; wiring a definition card creates an explicit root call
  instance in `main.json`, and disconnecting a wire never prunes unwired root
  call instances. `main` compiles to `def main() -> None`. Right-click a wire →
  Remove wire.
- **Flows** (`slate/flows/<id>.json`): inputs, outputs, instances (node,
  flow, library unit, or a Python literal value), and wires. Flow nodes on the
  root show the flow's ports; double-click, Tab, or **Open flow** enters, and
  breadcrumbs exit. Inside, Group input/output nodes have a "+ new" slot:
  wiring to it creates a typed input or output named after the other end.
  **Ctrl/Cmd+G** groups the selection into a new flow; wires crossing the
  selection become its inputs (one per outside source) and outputs (one per
  inside source).
- **Flow codegen** (in compile). One function per flow in its folder's
  module (root flows in the project module), stamped `# slate: flows/<id>`:
  instances in dependency order as `v_<id> = target(param=…)`, positional for
  positional-only parameters, defaults for unwired optional inputs, a tuple
  return (and unpacking at call sites) for several outputs, and only the
  target nodes' imports the body uses. Diagnostics: missing targets, unknown
  endpoints, unwired required inputs or outputs, cycles, variable collisions,
  flow/node id clashes (errors), unused inputs (warning).
- **Library.** `slate.json` `library` lists files or folders (palette **Add
  library file…**). Units are indexed read-only as `lib:<path>:<name>`,
  callable from refs and flows, and compile to `from <path as module> import
  <name>` (the project root must be importable for those imports).
- **Sidebar.** Nodes by folder, flows, and library units, filterable by
  name, signature, or intent. Click centers the item; drag places a reference
  (root) or an instance (flow).
- **Add-node search.** Tab (nothing selected), Shift+A, or double-click
  empty canvas opens the palette in add mode at the cursor. Dropping a wire on
  empty canvas opens it filtered to nodes with a matching port type and wires
  the new node in.
- **Map.** Definitions grouped in folder columns under folder headers,
  positions in `layout.json` `mapPositions`; no ports, refs, or wires.
- **Gate.** `examples/flow_demo` (nodes in two folders, flows with fan-out,
  tuple outputs, a flow calling a flow, a library call, and a root `main`) is
  compiled by `scripts/compile-slate.js` in `verify:baseline`, and its pytest
  suite runs against the output.

## Shipped — shared platform

### Indexing

- Pure TypeScript Python adapter on `@lezer/python`: classes, functions,
  methods, nested declarations, decorators, async/multiline signatures,
  parameters, return annotations, UTF-16 ranges, CRLF, Unicode, syntax
  diagnostics; the node's definition is durable, nested units provisional.
  Import splitting, identifier and top-level binding helpers for port/compile.
- Dirty buffers outrank disk. Invalid nodes keep a visibly stale last-good
  graph.

### Canvas

- Context edges (animated) and note attachment edges (dotted) are drawn.
- Right-click menus for empty canvas, functions, and notes.
- Trackpad two-finger pan, pinch zoom, node drag.

### Search

- Host search ranks names, qualified names, IDs, signatures, annotations,
  paths, and dirty-buffer text; results explain why they matched (run from
  the palette).
- Node edits are one VS Code `WorkspaceEdit` on the node file with native
  undo.

### Notes

- Free-text board notes persist in `layout.json` and never touch node files.
- A note can attach to one function and draws a dotted edge to it.

### Local generation (llama.cpp)

- Inspector edits intent/contract, shows context chips, adds/removes context
  through a dropdown, and previews the exact packet with a token estimate.
- Host-side OpenAI-compatible streaming transport with timeout and cancel. No
  model picker, no cloud fallback.
- Eligibility: typed, unlocked node functions with an intent.
- Candidates are rejected for syntax errors, extra statements, decorators,
  renames, signature changes, or edits outside the function. Acceptance
  rechecks hashes, applies one `WorkspaceEdit`, and supports undo.
- `npm run demo:llama` + `examples/llama_demo` run the loop end to end.

### Frontier Architect MCP Server and Live Canvas Camera Sync (S-510, Issue #23, 2026-11-12)

- **Two-Tier AI division of labor (Tier 1 Frontier Architect):** Connects frontier models (Claude, Gemini, Antigravity) via a headless stdio Model Context Protocol (MCP) server (`vscode-extension/src/mcp/slate_mcp_server.ts`) to co-architect on the live canvas with strict **zero function bodies** enforcement:
  - `slate_find`: search nodes, flows, and spatial notes by query, signature, or folder scope.
  - `slate_focus`: live viewport camera sync dispatching smooth pan/zoom (`setViewport`/`fitView`/`fitBounds`/`setCenter`) to the active webview to track target nodes, notes, or bounding regions.
  - `slate_place_notes`: create and update spatial design notes in `slate/layout.json`.
  - `slate_define_stub`: create and update typed atomic stubs with signatures, intents, contracts, and structured cases. Strictly refuses arbitrary implementation body code (only stubs such as `pass`, `...`, or `raise NotImplementedError` are permitted) and supports decomposing oversized (`>60`-line) nodes into smaller atomic stubs (`splitFrom`).
  - `slate_wire_flow`: connect typed dataflow wires deterministically via `flow.ts` and `layout.json` without self-loops.
- **Live webview bridge:** `HarnessPanel` provides direct in-process camera focus and an authenticated local HTTP `/focus` bridge (`vscode-extension/src/live_bridge.ts`) storing per-session metadata (PID, port, workspace root, random token) in a user-private runtime bridge directory outside the workspace with timing-safe token and `Host`/`Origin` validation.
- **Packaging and safety:** The standalone server is esbuild-bundled to `out/mcp/slate_mcp_server.js` so the installed VSIX can launch it without `node_modules`; invalid or unreadable `layout.json`/flow/node files are rejected instead of being overwritten; position-only flow updates preserve instance `node`/value fields.
- **Verification:** Unit tests in `test/mcp_server.test.ts`, live camera focus webview tests in `test/e2e/harness.playwright.ts`, Extension Host integration tests in `vscode-extension/src/test/suite/mcp.test.ts`, and full launch gate (`npm run verify:launch`).

### Local llama.cpp Stub-to-Body and Check Forge (S-512, Issue #25, 2026-11-12)

- **Two-Tier AI division of labor (Tier 2 Local Component Forge):** Extends `vscode-extension/src/generation.ts` and `harness_panel.ts` to forge atomic library units using a local `llama.cpp` model via bounded micro-packets:
  - **Forge input micro-packet (`≤600` tokens total):** Caps total packet budget across target stub signature/docstring, intent, contract, selected structured cases, retry feedback, and neighbor signatures + intents.
  - **Neighbor context trimming & refusal:** Trims neighbor context first and refuses oversized targets whose stub + cases + retry feedback alone exceed 600 tokens rather than truncating context. Shows exact packet items and any omitted neighbor IDs (`omittedNeighbors`).
  - **Dual body and check generation:** Generates both the `≤60`-line JPL-60 compliant Python implementation body and its corresponding `Pydantic`/`pytest` unit check.
  - **Envelope parsing & validation:** `parseForgeCandidate` extracts implementation and unit check across section headers, code fences, or function boundaries; `validateForgeCandidate` rejects `>60`-line candidates, untyped parameters, missing return annotations, and signature mismatches before proposal presentation.
  - **Proposal input staleness binding:** `acceptFolderProposal` verifies that target code, intent, contract, cases, imports, uses, lock, and neighbor signatures have not changed after generation before applying the `WorkspaceEdit`.
  - **Node persistence:** Persists both `node.code` and `node.check` into `slate/nodes/**/*.json` and validates schema.
- **Verification:** 54 Vitest unit tests in `test/generation.matrix.test.ts`, Extension Host tests covering dual body+check persistence, `>60`-line candidate rejection, signature mismatch rejection, generation cancellation, and bound input staleness in `vscode-extension/src/test/suite/persistence.test.ts`, and full launch gate (`npm run verify:launch`).

### Per-Node Pydantic + pytest + mutmut Verification Runner & Canvas Badges (S-513, Issue #26, 2026-11-12)

- **Per-Node Verification Engine (`vscode-extension/src/verification_runner.ts`):**
  - **Scoped Runner:** Executes verification in an isolated scratch workspace (`.slate/build/verify/<nodeId>/`) with strict timeout (30s) and cancellation via `AbortSignal`.
  - **Untrusted Workspace Protection:** Refuses verification execution in untrusted workspaces, reporting an explicit diagnostic error.
  - **Pydantic Contract Validation:** Synthesizes a validation wrapper using `@validate_call(validate_return=True)` around the node's function implementation to verify parameter types and return type contracts at runtime.
  - **Pytest Case Runner:** Synthesizes `pytest` checks from structured `cases` (both object inputs/expected format and raw assertions) alongside the node's `check` property.
  - **Scoped Mutmut Mutation Testing:** Runs `mutmut` against the `≤60`-line atomic function node file to verify that the test suite kills mutants; on Windows/platforms lacking native mutmut support, detects the WSL requirement and records clear diagnostic feedback while keeping pytest results intact.
  - **Staleness Tracking:** Hashes node source code (`sourceHash`) to automatically mark verification status as `stale` whenever the function body is modified.
  - **Bounded Retry Loop:** Supports an explicit **Try up to 3 revisions** action, piping failing pytest/Pydantic tracebacks or mutmut mutant diffs back into the local `llama.cpp` forge (`S-512`). Truncates feedback to fit within the `≤600`-token micro-packet budget, never auto-accepts proposals, and presents every attempt for human review.
- **Canvas & Inspector UI Integration:**
  - **Node Badges:** Real-time badge indicators rendered on canvas nodes: `PASSED ✓`, `FAILED ✗`, `MUTANT SURVIVED ⚠`, `RUNNING ⟳`, `STALE ⟳`, `UNTESTED` (nodes without test cases display `UNTESTED` rather than false passes).
  - **Inspector Section:** "Verification & JPL-60 Quality" panel displays test counts (`X/Y passed`), surviving mutant metrics, collapsible failure tracebacks and mutant diffs, with **Verify Node** and **Try up to 3 revisions** buttons.
- **Verification:**
  - 17 Vitest unit tests in `test/verification_runner.matrix.test.ts`.
  - Extension Host suite in `vscode-extension/src/test/suite/persistence.test.ts` verifying verification execution, badge reporting, code staleness transitions, cancellation, untrusted workspace rejection, and bounded retry loop.
  - Playwright browser suite in `test/e2e/qa_matrix.playwright.ts` verifying canvas badges and inspector UI state transitions.
  - Full launch gate (`npm run verify:launch`).

### Test platform

- Vitest unit suites (adapter, folder format, port, compile, describe,
  search, palette, graph, packet, transport, fake llama server).
- Playwright against `harness.html` with an injected fake VS Code host.
- `@vscode/test-electron` Extension Host suite (dirty buffers, reveal,
  `WorkspaceEdit`, undo, notes, port → describe → compile) and a
  Playwright/Electron workbench smoke test that renders the custom editor.
- `npm run verify:baseline` and `npm run test:harness` compose the suites; CI
  runs both.

## Shipped — verification and editing safety (2026-11-09)

Completed in [PR #1](https://github.com/range-et/slate/pull/1):

- **Verification gates.** Strict TypeScript/ESLint checks, property tests,
  regression matrices, browser action chains, real Extension Host persistence
  and Undo/Save checks, and native workbench/dialog QA. `verify:launch` gates
  packaging and CI; Pages deployment depends on the gate. Coverage instrumentation
  combines active app and extension results, and Stryker runners support unit and
  browser/native mutation testing.
- **Refresh safety.** Background indexing joins the edit queue so a delayed read
  cannot overwrite layout during a write. Closing a panel safely settles queued
  refreshes without posting to a disposed webview.
- **Undo safety.** Accepted proposals retain the version captured immediately
  after the WorkspaceEdit, before Save. Slate Undo refuses to overwrite later
  typing, including edits made while Save was pending.
- **Draft retention.** Opening source by double-click hides the selected
  inspector without destroying its unsaved code, intent, contract or note fields.
- **Portable coverage and narrow panes.** Extension coverage filtering supports
  Windows and POSIX paths. Narrow headers scroll without status text covering
  Compose/Map/Library controls.
- **Workbench native-prompt synchronization (2026-11-11, [issue #21](https://github.com/range-et/slate/issues/21), [PR #29](https://github.com/range-et/slate/pull/29)).**
  Stops `Cmd/Ctrl+K` and `/` command-palette keydowns in capture phase so VS Code's
  webview host does not enter a `Ctrl+K` multi-chord wait that swallows `Enter` on
  native QuickInput prompts, synchronizes signature prompt QA with an explicit
  invalid-to-valid validation pass before confirming, and syncs webview assets into
  `vscode-extension/dist` before standalone `npm run test:workbench` runs.
- **Cross-platform coverage and mutation expansion (2026-11-11, [issue #20](https://github.com/range-et/slate/issues/20), [PR #32](https://github.com/range-et/slate/pull/32)).**
  Fixed Windows `file:///repo/...` URL normalization in `scripts/coverage-scope.mjs`,
  POSIX/Windows instrumentation path resolution in `scripts/source-instrumentation.cjs`,
  and Windows junction creation in `scripts/prepare-system-mutation.mjs` (linked into
  `stryker.full-unit.config.json`). Expanded unit, Playwright browser, and real
  Extension Host regression suites to 480 unit tests, 89 browser tests, and 41
  Extension Host tests, raising combined 3-runner active-source coverage to
  99.96% lines (2569/2570), 98.77% statements (3302/3343), 98.78% functions
  (815/825), and 94.45% branches (2471/2616), with 16 of 17 executable product
  modules at 100% line and function coverage and 7 modules (`palette.ts`,
  `extension.ts`, `flow.ts`, `generation.ts`, `search.ts`, `slate_folder.ts`,
  `port/describe.ts`) at 100% across all four metrics.
- **Validation.** The local launch gate passed with 480 unit tests, 89 browser
  cases, 41 Extension Host cases and workbench QA. Regressions reproduced the
  defects before the fixes. See [verification evidence](test/VERIFICATION.md).
- **Remaining testing target.** `src/harness/palette.ts` achieves a **100.00% Stryker mutation score** (`90/90` killed, `0` survived) in `test/harness_palette.test.ts`, and `test/coverage_hardening.test.ts` adds branch and boundary suites across `search.ts`, `slate_folder.ts`, `python_adapter.ts`, and `llama_transport.ts` (2026-11-17, [issue #20](https://github.com/range-et/slate/issues/20); `explainer.ts` was later retired on 2026-11-23). Equivalent and parser-guaranteed survivors are audited in [test/VERIFICATION.md](test/VERIFICATION.md).

## Shipped — one occurrence model (Phase 5, S-500, 2026-11-11)

Completed for [issue #3](https://github.com/range-et/slate/issues/3):

- **Root call instances in `main.json`.** Every call occurrence on the root
  canvas is an instance `{ id, node }` in `slate/flows/main.json` pointing at a
  definition (`<unitId>`, `flow:<id>`, or `lib:<id>`), matching nested flows.
  `slate/layout.json` persists placement only (`positions`, `notes`,
  `placeholders`, `mapPositions`, `flowPositions`) and no longer writes `refs`.
- **Definitions vs. occurrences.** Showing a definition card on the root canvas
  does not add it to `main.json` or make it run. Wiring a root definition card
  creates an explicit call instance (`ref_<short>`) in `main.json` offset from
  the definition card, and disconnecting a wire preserves unwired root call
  instances in `main.json`.
- **Clean migration (`migrateRootOccurrences`).** Indexing (`SlateFolderHost.index`)
  and compilation (`compileSlateFolder`) automatically migrate legacy
  `layout.refs`, restore pruned wire endpoints (`ref_`, `lib:`), and rewrite
  implied root definition instances (whose IDs collided with definition cards
  `<unitId>` or `flow:<id>`) into dedicated `main.json` call instances while
  rewriting connected wires and preserving positions without breaking existing
  flows.
- **Verification.** Covered by Vitest unit and matrix suites (`test/flow.test.ts`,
  `test/flow.matrix.test.ts`, `test/slate_format.matrix.test.ts`,
  `test/harness_graph.test.ts`), Playwright browser interaction chains
  (`test/e2e/interaction_chains.playwright.ts`), and VS Code Extension Host
  persistence and migration tests (`vscode-extension/src/test/suite/extension.test.ts`),
  verified through `npm run verify:launch`.

## Shipped — Node health report and canvas fixes (2026-11-11, S-504)

Completed for [issue #7](https://github.com/range-et/slate/issues/7):

- **Read-only Node Health Report** (`src/harness/health.ts`, topbar **Health**
  button and palette **Node health report**). Lists unreferenced definition
  candidates (no flow instance, canvas reference, placeholder match, `uses`
  entry, or resolved free-variable Python reference, while noting nodes
  referenced only as prompt `context`), exact duplicates (identical normalized
  Python code after stripping comments, docstrings, whitespace outside string
  literals, and alpha-renaming definition and parameter names), and near
  duplicates (heuristic token-trigram similarity on non-stub definitions).
  Includes one-click **Go to** canvas navigation, a read-only line-by-line diff
  viewer, modal focus trapping, and canvas-shortcut suppression while open.
  Explicitly displays coverage caveats (dynamic imports/reflection, `import
  module` attribute calls, external entrypoints) and never labels "no known
  references" safe to delete.
- **Docked, resizable Inspector.** The Inspector docks to the right of
  `.harness-canvas` with a drag and keyboard (`ArrowLeft`/`ArrowRight`) resize
  separator (`280px–640px`, clamped so `.harness-canvas` retains at least
  `260px` width before switching to overlay on narrow viewports) instead of
  floating over canvas nodes, while preserving the 400 ms single-click selection
  debounce that protects unsaved inspector drafts on double-click.
- **Type-mismatch warnings on wires.** Data wires between incompatible port
  annotations (supporting quoted forward references and recursive generic type
  arguments such as `list[T]`, `dict[K, V]`, `tuple[...]`, and `set[T]`) render
  with warning styling (`slate-edge--mismatch`), a `⚠ <source> → <target>`
  label, a status-bar mismatch count and connect notice, and a warning banner in
  the wire context menu. Mismatched connections are warned, never blocked.
- **Context links on demand.** Context edges (`slate-edge--context`) are hidden
  by default so ordinary wires read as dataflow, revealed automatically for the
  selected or actively wired node, and toggleable globally via the topbar
  `context` button or Command Palette (**Show all context links** / **Show
  context links on demand**).

## Shipped — Canvas Ergonomics: Deletion, Copy/Paste & Flow Ports (2026-11-12, S-501 & S-503)

Completed for [issue #4](https://github.com/range-et/slate/issues/4) and [issue #6](https://github.com/range-et/slate/issues/6):

- **Deletion with Confirmation (`deleteItems`).** Selecting a node or call
  instance and pressing `Delete` or `Backspace` prompts with a modal confirmation
  dialog cleanly distinguishing between **Remove call instance** (pruning the
  occurrence from the current flow or `main.json` while preserving the node
  definition JSON on disk) and **Delete node file** (deleting `slate/nodes/<id>.json`
  from disk and automatically unplugging all referencing instances and wires
  across all flows). Cancelled prompts preserve disk and canvas state without writes.
- **Copy & Paste Linked / Duplicate.** `Cmd+C` / `Ctrl+C` copies selected items to
  a canvas clipboard. `Cmd+V` / `Ctrl+V` (**Paste linked**) creates explicit
  instances `{ id, node }` referencing the existing definition without creating
  any new files. `Cmd+Shift+V` / `Ctrl+Shift+V` (**Paste duplicate**) forks the
  node definition into a fresh node file on disk with a unique name/id and places
  a new call instance.
- **Make Unique.** An Inspector button and Command Palette action allows forking
  an occurrence instance into an independent definition file on disk, rewiring the
  occurrence to point to the newly created definition.
- **Flow Port Renaming and Deletion.** Flow inputs and outputs (`__input`,
  `__output`) feature dedicated context menu actions (**Rename port…**, **Delete
  port…**). Renaming a port updates all internal wires and automatically repairs
  caller wires across all parent flows and `main.json`. Deleting a port safely
  unplugs connected internal wires and caller wires.

## Shipped — Occurrence-Aware Micro Packets (2026-11-13, S-700)

Completed for [issue #12](https://github.com/range-et/slate/issues/12):

- **Occurrence-Aware Neighbor Derivation.** Micro packets derive dependency context from the target definition and the specific occurrence it was reached from (`{ flowId: string; instanceId: string }`). Derives immediate neighbors strictly from the incoming and outgoing data wires connected to that specific instance in that flow. Crucially never aggregates every linked use's neighborhood into the packet, eliminating cross-flow context leakage.
- **Strict Micro-Context Discipline.** Dependencies and neighbors are formatted as bounded reference signatures (`def ...(...) -> Any:`) + intent + contract summary without full function bodies. Full dependency bodies are included in packet items only on explicit inclusion (`fullContextIds`).
- **Structured Test Cases in Prompt.** Structured test cases (`TestCase` with `inputs`, `expected`, `error`, `description`) are rendered directly into the forge prompt under `Structured Cases:`, guiding the local model to satisfy exact input-output expectations.
- **Refusal of Oversized Targets.** When the target stub + cases + retry feedback alone exceeds the micro-packet budget (`FORGE_INPUT_BUDGET_TOKENS = 600`), the generator refuses generation with a `PacketError` rather than silently truncating the target code or cases.
- **Budget-Bounded Neighbor Trimming.** Reference neighbor signatures are prioritized and iteratively included up to the 600-token input budget; neighbors that exceed the remaining headroom are omitted cleanly and listed in `omittedNeighbors`.
- **Exact Packet Inspector View.** Inspector displays an `Exact packet` section with an occurrence badge (`<instanceId>` in `<flowId>`), token counts (estimated vs budget), cases count, target and context items, bounded neighbor signatures with intent summaries, budget omission notes, and an expandable `<details>` Exact Forge Prompt viewer with raw prompt contents.
- **Occurrence-Bound Generation Dispatch.** Triggering `Generate with llama.cpp` automatically binds and passes the selected occurrence to the host for generation and proposal fingerprinting.

## Shipped — Live Mode (2026-11-13, S-603)

Completed for [issue #11](https://github.com/range-et/slate/issues/11):

- **Opt-in Live Toggle & Side-Effect Consent.** The canvas topbar features a dedicated `⚡ Live` toggle button and Command Palette action (**Toggle Live mode** / **Enable Live mode**). Enabling Live requires explicit user confirmation via an un-sandboxed execution and side-effect consent modal, affirming that Python code runs with local environment permissions and executes real side effects on every edit. Refuses execution in untrusted workspaces.
- **Continuous Semantic Rerun.** Automatically watches for committed semantic edits (value changes, wire connections/disconnections, code modifications, node/instance creations/deletions, proposal acceptance, and undo) and debounces re-execution to 300ms.
- **Non-Semantic Exclusion.** Pure canvas layout positioning (moving nodes), panning, zooming, node selection, search, and board notes strictly never trigger re-execution.
- **No Purity Caching.** Each live run compiles and executes freshly in an isolated `.slate/build/<runId>/` workspace directory without caching intermediate nodes or assuming purity.
- **Active Run Cancellation.** Starting a fresh live run cleanly aborts any active in-flight execution process tree before launching the latest graph.
- **Canvas & Status Indicators.** Active live mode displays an illuminated `⚡ Live` toggle button and status bar badge (`⚡ Live: <flowId>`), alongside real-time value updates across data wires and viewers.

## Shipped — Cases as Guardrails (2026-11-13, S-602)

Completed for [issue #10](https://github.com/range-et/slate/issues/10):

- **Formalized Case Schema.** `contracts/slate-flow.schema.json` and `contracts/slate-node.schema.json` codify structured regression test cases (`cases?: TestCase[]`), defining test case identifiers, optional descriptive names, input port bindings (`inputs: Record<string, unknown>`), expected outputs (`expected?: unknown | Record<string, unknown>`), or expected runtime error matching (`error?: string`), and captured timestamps (`capturedAt`).
- **Capture to Case.** Viewers and execution outputs can be promoted directly into durable regression test cases via `captureCase`. Users can also view, add (`saveCase`), and remove (`deleteCase`) cases directly from the Inspector.
- **Guardrails Execution Runner (`vscode-extension/src/guardrails_runner.ts`).**
  - Flow test runner (`runFlowCase`, `runFlowGuardrails`) executes flow cases on the real compiler runtime and evaluates outputs/exceptions with type-tolerant value matching (`deepValueEqual`, `matchFlowOutputs`).
  - Node guardrails runner (`runNodeGuardrails`) runs the node's own verification (pytest/contracts) plus the regression test cases across all affected flows referencing the node (via flow instances or `uses` code dependencies).
- **Inspector Guardrails UI & Affected Flows Awareness.**
  - Inspector provides a **Guardrails & Cases** section showing pass/fail status, detailed failure diagnostics, a case editor/viewer, and an **Affected Flows** summary with pass/fail counts and one-click flow navigation.
  - Canvas nodes display real-time guardrail status badges (`GUARDRAILS ✓` / `GUARDRAIL ✗`).
- **Breaking Edit Protection.** Both manual code edits (`setNodeCode`) and model proposals (`acceptProposal`) are pre-validated against all guardrails using in-memory candidate overrides (`nodeOverride`) before touching disk. Any breaking change to a shared node that fails existing unit tests or affected flow regression cases is rejected, ensuring bad edits never replace working definitions on disk.

## Shipped — Values, Inputs & Pinned Viewers (2026-11-13, S-601)

Completed for [issue #9](https://github.com/range-et/slate/issues/9):

- **Structured JSON Value Literals.** Flow value instances store JSON values (numbers, booleans, strings, arrays, objects, null, and raw expressions) in `FlowInstance.value`. `contracts/slate-flow.schema.json` formalizes the schema. Compiler converts structured values to canonical Python literals (`compileValueToPython`).
- **Editable Inputs & Type Validation.** The canvas value node and Inspector feature an interactive type-aware editor with type badges (`num`, `bool`, `str`, `json`, `expr`, `null`), cycle button (`⚙`), interactive boolean toggle (`True`/`False`), and real-time syntax error validation.
- **Data Wire Previews.** Wires dynamically show carried runtime values observed during flow runs, execution status indicators, and offer a **Pin viewer to this wire** context menu action.
- **Pinned Viewers (`kind: 'viewer'`).** Pinned viewer instances act as non-intrusive observation sinks. In untraced mode, they are completely omitted from compiled production modules (zero overhead); in trace mode, they instrument `_slate_trace.trace_input(...)`. Viewer cards render execution status (`RUN`, `ERR`, `SKIP`), type badge, expandable monospace representations, **Copy value**, **Capture case**, and **Unpin**.
- **Downstream Failure & Skip Cascading.** When upstream nodes fail or are skipped, connected downstream wires and viewers visually cascade unreached/skipped status.
- **Case Capture Foundation.** Prepares observed runtime inputs and outputs on viewers and instances for direct promotion to test cases (`captureCase` host action).

## Shipped — Trusted Flow Runner on Real Compiler (2026-11-12, S-600)

Completed for [issue #8](https://github.com/range-et/slate/issues/8):

- **Trace-Mode Compilation (`compilePython(..., { trace: true })`).** The existing compiler instruments flows with `with _slate_trace.scope(...)` context managers, port input/output tracing, error capture, and final flow output recording without maintaining a separate evaluator or runtime. Untraced code generation remains 100% byte-for-byte identical.
- **Immutable Run Directory & Protocol Separation.** Runs execute in isolated `.slate/build/<runId>/` directories containing compiled modules, runtime tracer (`_slate_trace.py`), and runner entrypoint (`_slate_run.py`). Structured events are written exclusively to `trace.jsonl`, keeping protocol events strictly isolated from user `stdout`/`stderr` prints.
- **Execution Safeguards & Process Lifetime.** Configurable timeouts and stdout/stderr byte limits prevent runaway execution or memory exhaustion. Clean process tree termination (`taskkill /pid <pid> /T /F` on Windows and POSIX `SIGKILL`) ensures Stop completely terminates child processes.
- **Security & Integrity Gates.** Untrusted workspaces (`isTrusted === false`) and broken/invalid graphs refuse execution with clear diagnostics. Last-good runs are strictly disallowed.
- **Isolated Per-Use Values.** Observed values are keyed by `${invocationPath.join('/')}::${instanceId}::${portId}` so nested flow calls and multiple call instances of the same definition maintain isolated, non-colliding observations.
- **Failure Cascading.** When a node raises an exception, downstream unexecuted nodes in the dataflow DAG are marked `not_executed` rather than missing or successful.
- **Canvas Badges & Inspector Execution.** Canvas cards show execution badges (`run`, `err`, `skip`) and formatted observed port outputs. The Inspector displays an Execution & Values section detailing status, duration, inputs, outputs, and traceback on error. Topbar provides ▶ **Run** and ⏹ **Stop** controls, keyboard shortcut `Ctrl/Cmd+Enter`, and execution status feedback in the status bar.

## Shipped — Used by N & Shared-Edit Awareness (2026-11-12, S-502)

Completed for [issue #5](https://github.com/range-et/slate/issues/5):

- **Derived Usage Index.** Derives usage counts across all call instances (in `flows/main.json` and nested subflows) and compiler-resolved code dependencies (`uses`), while cleanly isolating prompt-only context dependencies (`annotation.dependencies` / `context`) so reference material does not inflate runtime call counts (`totalUses = instanceCount + dependencyCount`). Deduplicates legacy `layout.refs` during migration.
- **Canvas Badges.** Node cards display a `slate-node__ubadge` indicating "1 use" or "N uses" whenever `totalUses > 0`.
- **Shared-Definition Banner & Forking.** When inspecting a definition node with `totalUses > 1`, the Inspector displays a prominent `Shared definition: Editing affects N uses across the project` warning banner with an inline **Fork definition** button (`forkDefinition`), which duplicates the node file to `<name>_copy.json`, registers it on canvas, and selects it. Instances continue to feature **Fork this use** (`makeUnique`).
- **Navigable Call Sites.** The Inspector includes a dedicated **Usages (N)** section listing all call sites (instances in flows and root scope, as well as code callers). Clicking an instance call site switches the active flow view and selects that instance; clicking a code caller navigates to that definition.


## Shipped — Python Contract Schema & JPL-60 CI Enforcement (2026-11-12)

- **Formal JSON Schema.** `contracts/slate-node.schema.json` and `contracts/slate-flow.schema.json`
  codify JSON Schema Draft-7 validations for all node and flow fields, requiring non-empty `intent`
  and documentation `contract`, bounding `code` to JPL-60 (<=60 lines), and enforcing valid identifiers and types.
- **AST Contract Validator (`scripts/verify-contracts.mjs`).** Automated CI validator powered by the Lezer Python parser:
  - Enforces strict typing: all parameters must declare explicit type annotations, and function signatures must declare return type annotations (`-> ReturnType`).
  - Enforces JPL-60: <=60 total lines and <=60 executable lines per atomic function node.
  - Parity check: verifies 100% of defined functions in project Python files originate from and map to a documented `slate/nodes/` or `slate/flows/` unit. Fails with clear diagnostic if any undocumented "rogue" function exists.
  - Drift check: verifies that compiled output matches committed disk output.
- **Canvas and Inspector JPL-60 Badges & Refactor Prompt.** When an atomic node exceeds 60 lines or lacks typing/contract, canvas cards display `!` warning badges and the Inspector panel surfaces a warning along with a prompt to split or refactor into smaller stubs + a flow composition.
- **CI Gate Integration.** Added `npm run verify:contracts` to `package.json`, called in `scripts/verify-baseline.sh` and GitHub Actions `.github/workflows/test.yml`.
- Closes [#24](https://github.com/range-et/slate/issues/24) (S-511).

## Shipped — Verified Candidates & Revision Loop (S-701, 2026-11-13)

- **Unbundled Local LLM Architecture & Frontier Architect MCP Tools.** Slate never bundles an LLM binary or server. External Frontier Architect agents configure and inspect local model endpoints via MCP tools `slate_llm_status` and `slate_configure_llm`, supporting OpenAI-compatible local servers (llama-server, Ollama, LM Studio, vLLM).
- **Local LLM Health Indicator & Configuration Modal.** Top bar and Inspector feature a live health dot indicator displaying reachability, active model, and error state. Clicking the health dot opens a modal allowing users to test endpoints, view discovered model names, and update the host endpoint and model.
- **Candidate Review Editor in Inspector.** Replaced static `<pre>` display with an editable candidate review editor (`slate-proposal-candidate-editor`), enabling direct user edits to proposed function body code and pytest unit checks before accepting.
- **Scratch-Overlay Guardrail Verification.** Users can click **Verify Draft (Scratch)** (`verify-candidate-button`) to validate syntax/signature and run Pydantic contract validation, pytest cases, and mutmut mutation testing in an isolated scratch build directory (`.slate/scratch/`) without altering project files on disk. A live badge (`candidate-verification-badge`) reflects draft verification status.
- **Bounded Feedback Regeneration.** Users can provide targeted revision notes or paste test failure tracebacks into the **Regenerate with feedback** textarea (`proposal-feedback-input`). Feedback is injected into the bounded micro-packet (`<=600` tokens) with automatic neighbor context trimming.
- **Try up to 3 Revisions Loop.** One-click **Try up to 3 revisions** action (`try-revisions-button`) automates up to 3 bounded revision attempts, feeding back failure tracebacks while keeping expectations immutable. All intermediate candidates are inspectable and never auto-accepted.
- **Strict Acceptance Binding.** Accepted proposals verify that the target node's code hash, imports/uses, intent, contract, lock status, cases, and neighbor signatures have not drifted since generation.
- **Typed Stubs from Wire Drops & Canvas Search.** Dropping a wire or searching in the add-node dialog offers **New typed stub “<name>”**, generating an atomic typed function node with signature and contract on disk, placing it on the canvas, and connecting dropped wires automatically.
- Closes [#13](https://github.com/range-et/slate/issues/13) (S-701).

## Partially done

- **Context entry points.** Wire, palette, and picker are shipped; `@`
  completion inside intent text is not.
- **Flows editing.** Flow and wire edits are plain file writes (no
  VS Code undo). Flow inputs/outputs can't be renamed or removed from the
  canvas (edit the JSON). Type mismatches on wires are warned (not blocked).
  Node files can't be deleted from the canvas. Instances in a flow can't yet
  show values (Phase 5).
- **Proposal lifecycle.** Generated code is reviewed, editable, verified in an
  isolated scratch directory, and regenerable with feedback or a 3-revision loop.
  Intent/contract/context/lock edits apply immediately without review.
- **Local LLM.** Unbundled architecture with topbar health dot, config modal,
  and Frontier Architect MCP tools (`slate_llm_status`, `slate_configure_llm`).
- **Examples.** Calculator and tic-tac-toe live in `examples/calculator` and `examples/tic_tac_toe` as clean Python modules with unit tests, ported on the fly by the baseline gate. `examples/llama_demo` ships a full `slate/` folder.
- **Port fidelity.** Module docstrings land in the prelude (after imports), so
  compiled modules lose `__doc__`. `import pkg` style references to ported
  modules stay plain imports (no `uses`). Bare-name resolution in compile
  does not know about local shadowing, so a local variable named like a node
  elsewhere imports that node (harmless unless it forms a cycle).
- **Retirement.** The legacy notebook (`legacy/`) has been completely removed (S-001, Issue #2). The extension, VSIX, web demo, and product landing page are all harness- and Monad-native.

## Shipped — Product Landing Page & Agent-Ready Documentation (2026-11-23)

- **Strict Monad System (`src/index.html`, `monad.css`, `monad.js`).** Uses only `--strata-*` tokens, orthogonal square corners (`0px`), flat fills, `monad-header`, `threshold-nav`, `monad-grid`, and `atomos-*` primitives across Akasha dark and light modes via `[data-mn-theme-toggle]`.
- **Matter-of-Fact Simplified Technical English (STE).** Explains stateless language models vs. explicit `slate/` JSON storage, JPL-60 (`<= 60` lines) atomic units, deterministic flow compilation, Two-Tier AI (Frontier MCP vs. HTTP component forge), multi-language scope, and unbundled endpoints (`llama.cpp`, Ollama, LM Studio, OpenRouter) without embedded demo clutter or `harness.html?demo` links.
- **Root Documentation & Agent Setup (`README.md`).** Adds AI-agent install instructions, prerequisites, verified VSIX packaging vs. fast headless MCP build steps, MCP server registration snippet (`slate_mcp_server.js`), Tier 2 endpoint examples, external-project workflow, and current limitations.
- **Build Artifacts.** `dist/index.html` ships the standalone Monad documentation page; `dist/harness.html` continues to host the XYFlow canvas application and extension webview.

## Shipped — Branch, Foreach, and Repeat Control-Flow Regions (S-800, 2026-11-18)

[Issue #14](https://github.com/range-et/slate/issues/14) · [PR #49](https://github.com/range-et/slate/pull/49)

- **Structured Region Schema & Flow Operations (`vscode-extension/src/flow.ts`, `contracts/slate-flow.schema.json`).** Formalizes `flow.regions` with three bounded control-flow region kinds (`branch`, `foreach`, `repeat`), boundary port derivation (`regionPorts`), and flow manipulation helpers (`addRegion`, `removeRegion`, `groupIntoRegion`).
- **Deterministic Python Compilation (`vscode-extension/src/compile/python.ts`).** Compiles flows containing `branch`, `foreach`, and `repeat` regions to plain Python `if`/`else` and `for` statements (no list comprehensions):
  - `branch`: Evaluates `in:<conditionPort>` (default `condition`) and executes *only* the chosen branch (`thenFlow` or `elseFlow`), defaulting to `None` when `elseFlow` is omitted and condition is falsy.
  - `foreach`: Iterates `for _idx, _item in enumerate(...)` bounded by `maxIterations`, passing `item`, optional `index`, and broadcast inputs to `bodyFlow` and collecting per-iteration outputs into lists.
  - `repeat`: Initializes loop-carried state ports from initial inputs, iterates `for _iter in range(maxIterations):`, updates state ports, and breaks early when `conditionPort` output is falsy.
- **Traced Execution & Path Identity (`vscode-extension/src/flow_runner.ts`).** Records region trace scopes (`[regionId, 'then' | 'else']`, `[regionId, 'iter:<n>']`) and marks unselected branch child instances `not_executed`.
- **Canvas Region Nodes & Inspector Actions (`src/harness/graph.ts`, `src/harness/main.tsx`, `vscode-extension/src/harness_panel.ts`).** Renders region cards with `BRANCH`/`FOREACH`/`REPEAT` badges, child flow labels, and boundary ports, plus canvas/palette/inspector actions to add, remove, or group selected instances into a region.
- Grouping preserves collection, broadcast, and state boundaries. Child port changes repair caller wires and update region roles. Branches bind outputs by name, and the inspector can select an observed loop iteration.
- Verification includes schema and compiler regressions, Playwright region controls, real VS Code flow and layout persistence with Undo and Save, and `npm run verify:launch`.

## Shipped — Prose / Grant & Research Mode (`language: "prose"`, S-850, 2026-11-18)

[Issue #27](https://github.com/range-et/slate/issues/27) · [PR #49](https://github.com/range-et/slate/pull/49)

- **Prose Language Adapter (`vscode-extension/src/prose_adapter.ts`).** Supports `language: "prose"` on the existing `slate/` JSON spine (`SlateNode` and `SlateFlow`), defining structured prose port/wire types (`passage`, `citation`, `section`, `rubric`) and parsing `operator <name>(...) -> ...`, Python-style `def <name>(...) -> ...` prose operators, and `{param}` templates.
- **Deterministic Prose Contract Verification (`verifyProseNode`, `verifyProseFlow`, `verifyProseText`).** Enforces strict word budgets (`minWords`, `maxWords`), character budgets (`minChars`, `maxChars`), required citation keys (`requiredCitations` in `[@key]` and `\cite{key}` syntax), case-insensitive forbidden terms (`forbiddenTerms`), and grant/research rubric completeness (`requiredSections`, `rubricCriteria`).
- **Deterministic Prose Compiler (`vscode-extension/src/compile/prose.ts`, `vscode-extension/src/port_compile_host.ts`).** Evaluates wired prose flows (including `branch`, `foreach`, and `repeat` regions) and emits compiled Markdown (`<name>.md`) and LaTeX (`<name>.tex`) artifacts with resolved inline citations (`[@key]` -> `(Author, Year)` in Markdown and `\cite{key}` in LaTeX), automatically assembled References / `\begin{thebibliography}` sections, and structured diagnostics. Wired into `slate.compile` (`compileSlateFolder`) when `config.language === 'prose'`.
- The project index exposes Prose ports and contracts on the canvas. The Architect can define Prose signatures, and Compile Project verifies wired inputs and contracts before writing Markdown and LaTeX. Previewing flow execution with the Run control remains Python-only.
- Verification includes Prose compiler regressions, real Extension Host indexing, wiring and document compilation, and `npm run verify:launch`.

## Shipped — Project LLM Configuration, Multi-Language Adapters & Stage 1 TS Self-Hosting (2026-11-22)

Branch `feat/multi-lang-self-host` (converging PR #49 follow-ups, LLM batch forge, parallel language adapters, and Stage 1 self-hosting)

- **Non-secret project LLM config (`vscode-extension/src/slate_folder.ts`).** `slate/slate.json` supports an optional `llm` object (`provider`: `'llama.cpp' | 'ollama' | 'openrouter' | 'openai-compatible'`, `endpoint`, `model`, `apiKeyEnv`, `concurrency`, `timeoutSeconds`, `outputTokens`, `contextWindow`). `parseConfig` and `serializeConfig` strictly reject raw secret properties (`apiKey`, `api_key`, `token`, `secret`, `authorization`) and raw secret prefixes in `apiKeyEnv`.
- **Provider & Bearer auth transport (`vscode-extension/src/llama_transport.ts`, `vscode-extension/src/harness_panel.ts`, `vscode-extension/package.json`).** `resolveLlmConfig` resolves settings in order `override > slate.json llm > VS Code settings / SecretStorage > provider defaults`, loading Bearer keys only at runtime from `env[apiKeyEnv]`, `SLATE_LLM_API_KEY`, `OPENROUTER_API_KEY` (for OpenRouter), or VS Code `SecretStorage`. `checkLlamaHealth` preserves `401`/`403` auth errors rather than masking them behind `/health`, and `streamLlamaCompletion` handles mid-stream SSE `error` payloads and OpenRouter attribution headers.
- **Multi-language adapters, importers, and compilers ([Issue #15](https://github.com/range-et/slate/issues/15)).** Converges shared `language_types.ts` and `language_adapter.ts` dispatch across Python, TypeScript/TSX/JavaScript/JSX (`ts_adapter.ts`, `port/ts_importer.ts`, `compile/ts.ts`), C# (`csharp_adapter.ts`, `port/csharp_importer.ts`, `compile/csharp.ts`), C++/Arduino (`cpp_adapter.ts`, `port/cpp_importer.ts`, `compile/cpp.ts`), and Markdown/LaTeX Prose (`port/prose_importer.ts`, `compile/prose.ts` with raw `\section`/`\subsection*` heading preservation). Wired through `slate_folder.ts`, `slate_folder_host.ts`, `harness_panel.ts`, `port_compile_host.ts`, and `extension.ts` (`slate.portAnyProject`). Non-generated files lacking Slate headers are protected from accidental compiler overwrite (`isSlateGeneratedContent`).
- **TypeScript Two-Tier Forge & MCP Expansion (`vscode-extension/src/generation.ts`, `vscode-extension/src/verification_runner.ts`, `vscode-extension/src/batch_forge.ts`, `vscode-extension/src/mcp/slate_mcp_server.ts`).** Extends Frontier Architect MCP to 10 tools (`slate_define_stub` with TS/JS/Prose support and `modulePath`/`extension` metadata, `slate_forge_batch` supporting Python and TS/JS atomic stubs with bounded retry feedback, `slate_references` AST usage/caller inspection via `indexNode` + `buildUsageIndex`, `slate_compile` safe multi-language build with stale generated-file pruning, plus `slate_llm_status` and `slate_configure_llm`). `runNodeVerification` runs strict in-process `ts.createProgram` typechecking plus an isolated `.cjs` Node runner for `typescript`/`javascript` nodes and structured `cases`.
- **Stage 1 self-hosting gate (`test/self_host_stage1.test.ts`).** Verifies porting real Slate TypeScript source files (`src/harness/palette.ts`, `src/harness/health.ts`, `vscode-extension/src/search.ts`) into `slate/nodes/`, inspecting AST dependencies via `slate_references`, executing TS Two-Tier forge retries via `slate_forge_batch`, and compiling back to runnable `.ts`/`.tsx` modules via `slate_compile`.
- **Limitations:** Automated per-node test execution in `batchForgeWorkspace` currently supports Python and TypeScript/JavaScript; C#, C++, and Arduino adapters support porting, editing, JPL-60 checks, and deterministic compilation without automated per-node test runners. Harness UI queue / generate-all button ([Issue #17](https://github.com/range-et/slate/issues/17)) remains follow-up work (headless `batchForgeWorkspace` dependency-wave scheduling shipped in Issue #53).
- Verification includes unit/regression tests across adapters, `slate_folder`, `generation`, `verification_runner`, `batch_forge`, `mcp_server`, `self_host_stage1`, and `npm run verify:launch`.

## Shipped — Two-Tier Offload Reliability, Strict Contracts & Spec-to-Forge Benchmark Harness (2026-11-23)

[Issue #53](https://github.com/range-et/slate/issues/53) (advances [Issue #17](https://github.com/range-et/slate/issues/17))

- **Flow port declaration & validation in `slate_wire_flow` (`vscode-extension/src/mcp/slate_mcp_server.ts`).** Supports optional `inputs` and `outputs` port arrays (`{ name, annotation }`), derives valid identifier names for nested flows (`pkg/flow`), preserves existing ports when omitted, and validates duplicate/invalid port names and `input:*` / `output:*` wire endpoints against declared flow ports before serialization.
- **Topological wave execution & transitive verification (`vscode-extension/src/batch_forge.ts`, `vscode-extension/src/verification_runner.ts`).** `batchForgeWorkspace` partitions active targets into topological waves (`partitionTargetsIntoWaves`) from `context` and `uses` dependencies with deterministic cycle breaking, refreshes disk and `write: false` dry-run snapshots/fingerprints between waves, skips downstream dependents when an upstream dependency fails to forge, and collects transitive dependencies with deduplicated dependency `imports` in `generateVerificationFiles`.
- **Low-token MCP digests, clean Python prompts & retry feedback (`vscode-extension/src/generation.ts`, `vscode-extension/src/batch_forge.ts`, `vscode-extension/src/mcp/slate_mcp_server.ts`).** Removes `slate/nodes/...json` file paths from Python forge packets, explicitly forbids `slate.*` imports and documents pre-declared imports and `pytest.approx` float checks, returns compact failure digests on `slate_forge_batch` by default (`verbose: true` retains full tracebacks/payloads), passes compacted assertion tracebacks into Tier 2 `retryFeedback`, extracts parsed signatures via `indexNode` in `slate_find`, and refreshes multi-language tool descriptions.
- **`imports` support & candidate import hoisting (`vscode-extension/src/python_adapter.ts`, `vscode-extension/src/generation.ts`, `vscode-extension/src/mcp/slate_mcp_server.ts`).** Accepts validated `imports` on `slate_define_stub` (rejecting invalid syntax and `slate.*` imports), hoists leading top-level Python imports (`hoistLeadingPythonImports` / `hoistPythonCandidateImports`) into `node.imports` during candidate validation, and rejects `slate.*` imports before running pytest so `compilePython` emits deduplicated top-of-module imports.
- **Strict Pydantic contracts & approximate float cases (`vscode-extension/src/verification_runner.ts`, `contracts/slate-node.schema.json`).** Wraps verified Python functions in `@validate_call(config=ConfigDict(strict=True), validate_return=True)` (rejecting `bool -> int/float` coercion while preserving PEP 484 `int -> float`), documents `error`/`expectedError`/`approx` in node and MCP schemas, and emits `pytest.approx` (Python) and `toBeCloseTo`/tolerance checks (TS/JS) for float/approx cases.
- **Standalone MCP CLI & repeatable offload benchmark (`vscode-extension/src/mcp/slate_mcp_server.ts`, `scripts/benchmark-offload.mjs`, `benchmarks/specs/sci_calc.json`).** Exposes `--workspace`, `--help`, `--list-tools`, and one-shot `--call` (`--args` / `--args-file`) CLI modes via `runSlateMcpCli`, adds `npm run benchmark:offload` (`test/benchmark_offload.test.ts`), and verifies the Scientific Calculator spec end-to-end (`slate_define_stub` -> `slate_forge_batch` -> `slate_wire_flow` -> `slate_compile` -> `pytest`) in 1 single batch / 2 waves with 0 Frontier implementation LOC and 0 duplicate imports on both `qwen/qwen3-coder-30b-a3b-instruct` (9/9 forged, 924 forge reply est. tokens, 14/14 pytest pass) and `google/gemma-4-26b-a4b-it` (9/9 forged, 922 forge reply est. tokens, 14/14 pytest pass).
- **Limitations:** `mutmut` mutation testing remains skipped with an explicit diagnostic note on native Windows (`WSL`/Linux required).

## Shipped — Two-Tier Output Headroom, Progressive Context Packing & 4-Wave Sudoku Benchmark (2026-11-23)

[Issue #55](https://github.com/range-et/slate/issues/55)

- **1536-token forge output budget & `finish_reason=length` feedback (`vscode-extension/src/llama_transport.ts`, `vscode-extension/src/generation.ts`, `vscode-extension/src/batch_forge.ts`, `vscode-extension/src/harness_panel.ts`, `vscode-extension/package.json`, `vscode-extension/src/mcp/slate_mcp_server.ts`).** Raises default `DEFAULT_OUTPUT_TOKENS` / `DEFAULT_FORGE_OUTPUT_TOKENS` and `slate.llama.outputTokens` from `768` to `1536`, surfaces SSE `choices[0].finish_reason` through `LlamaOptions.onFinishReason`, and turns truncated attempts (`finish_reason=length`) into explicit retry instructions and failure reasons rather than opaque syntax-error strings.
- **Section fence extraction & progressive 3-tier neighbor packing (`vscode-extension/src/generation.ts`).** Extracts closed code fences around surrounding prose inside `### Implementation` / `### Unit Check` sections in `parseForgeCandidate` without relaxing strict `stripModelEnvelope`, and upgrades `buildForgePacket` neighbor packing within the strict `600`-token micro-packet budget: dropping neighbor `Contract:` fields first (`Tier 2`) before greedily trimming neighbor `Intent:` (`Tier 3`) while reserving space for bare dependency signatures under `### Additional dependencies in scope (signatures only):`.
- **Dependency-shadowing AST guard & verification test imports (`vscode-extension/src/python_adapter.ts`, `vscode-extension/src/generation.ts`, `vscode-extension/src/verification_runner.ts`, `scripts/benchmark-offload.mjs`).** Adds `findNestedPythonDefinitions` and rejects forged Python candidates that locally redefine declared dependencies already in scope, imports non-prelude dependency symbols into generated `test_<target>.py` files (skipping symbols already bound in `node.check`), and surfaces `pytest` timeout/exit diagnostics cleanly in `benchmark-offload.mjs`.
- **4-Wave MRV Sudoku Offload Benchmark (`benchmarks/specs/sudoku.json`, `test/benchmark_offload.test.ts`).** Validates multi-wave MRV Sudoku solving (`9` atomic stubs across `4` topological waves plus wired flow `solve_from_copy`, compiled integration `pytest`, `0` Frontier implementation LOC, `0` duplicate imports): passes offline (`fake`, `9/9` in `1 / 4 / 9`) and live on OpenRouter with both `qwen/qwen3-coder-30b-a3b-instruct` (`9/9` forged, `1` batch / `4` waves / `9` attempts, `1618` forge reply est. tokens, `3 passed in 2.97s`) and `google/gemma-4-26b-a4b-it` (`9/9` forged, `1` batch / `4` waves / `9` attempts, `1616` forge reply est. tokens, `3 passed in 3.47s`).
- **Verification:** Verified with unit/regression suites (`llama_transport`, `generation`, `batch_forge`, `verification_runner.matrix`, `benchmark_offload`) and `npm run verify:launch`.

## Shipped — P0 Security, Trust, Concurrency & Importer Hardening (2026-11-24)

[Issue #58](https://github.com/range-et/slate/issues/58) (`P0-1` through `P0-13`)

[PR #59](https://github.com/range-et/slate/pull/59) also covers workspace trust for fallback model endpoints, restricted Python test-case syntax, C# top-level closures and initializer semicolons, and verification results invalidated by concurrent test or dependency edits.

- **SSRF, TLS, Credential Pairing & Ambient Secret Isolation (`vscode-extension/src/llama_transport.ts`, `vscode-extension/src/harness_panel.ts`, `vscode-extension/src/mcp/slate_mcp_server.ts`).** Enforces `https://` for non-loopback LLM endpoints, blocks embedded credentials and IPv4/IPv6 cloud metadata/link-local addresses (`validateLlmEndpointUrl`, `isLoopbackHost`), disables HTTP redirects (`redirect: 'error'`), prevents ambient `SLATE_LLM_API_KEY` from being attached to foreign endpoints unless explicitly configured, and gates project-configured endpoints/credentials on explicit workspace trust + pairing consent (`--trust-workspace`, `SLATE_TRUST_WORKSPACE=1`, `--approve-llm-pairing <endpoint>|<env:VAR|secret-storage>`).
- **Authenticated User-Private Live Bridge (`vscode-extension/src/live_bridge.ts`, `vscode-extension/src/harness_panel.ts`, `vscode-extension/src/mcp/slate_mcp_server.ts`).** Moves live bridge discovery out of `.slate/` into a user-private runtime directory with directory/file ownership & permission checks, PID liveness checks, strict `Host`/`Origin` validation (`403`), and timing-safe per-session token verification (`x-slate-bridge-token`, `401`).
- **Fail-Closed Workspace Trust (`flow_runner.ts`, `guardrails_runner.ts`, `batch_forge.ts`, `slate_mcp_server.ts`).** Requires explicit `isTrusted === true` everywhere execution or remote LLM calls occur, failing closed when trust is false or omitted.
- **Injection, AST Stub, Path Traversal & Overwrite Hardening (`path_safety.ts`, `language_types.ts`, `verification_runner.ts`, `flow.ts`, `slate_folder.ts`, `ts_adapter.ts`, `compile/*.ts`, `slate_folder_host.ts`, `port_compile_host.ts`, `harness_panel.ts`).** Removes `shell` execution from verification (rejecting `.bat`/`.cmd` with an explicit error), validates identifiers/kwarg names/multiline cases, hardens flow & instance/region IDs and Python value codegen (`validateFlowValueForPython`, `compileValueToPython`, CR comment escaping, `JSON.stringify` trace IDs), validates Python/TS stub signatures/defaults/annotations and MCP `imports`/`cases` via AST checks while preserving legitimate `pytest.raises` cases and stub metadata on update (`P0-9`), enforces `realpath`/traversal/symlink guards and case-insensitive reserved root (`slate`/`.slate`/`.git`/`.vscode`) + case-collision checks, closes partial header overwrite bypasses in `compile/csharp.ts`, and adds `existingFiles` non-generated overwrite checks to `compilePython` and `compileProse`.
- **Concurrency, C#/C++ Importers & Prose Citation Hardening (`harness_panel.ts`, `slate_folder_host.ts`, `compile/cpp.ts`, `csharp_adapter.ts`, `port/csharp_importer.ts`, `port/cpp_importer.ts`, `prose_adapter.ts`, `compile/prose.ts`).** Serializes `verifyNode` and `describe` writes through `enqueueMutation()` with source-drift staleness checks and clean cancellation recovery, syncs external `layout.json` changes without triggering live reruns, keeps `.hpp` header paths off root C++ flows and detects remapped flow collisions, ports C# `enum`/`delegate`/top-level statements/data-only types with per-class preludes cleanly, distinguishes C++ forward prototypes from runtime call expressions, and filters/escapes unsafe LaTeX citation keys (`CITATION_KEY_PATTERN`).
- **Verification:** Covered by Vitest unit/regression suites across all 13 P0 items (including `test/live_bridge.test.ts`), VS Code Extension Host persistence & project suites (`vscode-extension/src/test/suite/persistence.test.ts`, `project.test.ts`), `test/UNIT_TEST_MATRIX.md`, and full `npm run verify:launch`.

## Shipped — Multi-Request Forge, Batch UI & OpenRouter `qwen/qwen3-coder-next` (2026-11-26)

- **Qwen-Forged Concurrency & Config Helpers (`vscode-extension/src/forge_concurrency.ts`).** Forged via Slate's Two-Tier TypeScript orchestration (`slate_define_stub` -> `slate_forge_batch` -> `slate_compile`) against `openrouter` (`qwen/qwen3-coder-next`, `2` topological waves, `5/5` verified stubs): `clampForgeConcurrency` (`1..16`, default `3`), `checkGenerationSlot`, `buildOpenRouterConfig` (defaulting to `qwen/qwen3-coder-next`, `https://openrouter.ai/api/v1`, `OPENROUTER_API_KEY`, `concurrency: 4`), `summarizeBatchForge`, and `formatConcurrencyBadge`.
- **OpenRouter Default & HTTP 429 Backoff (`vscode-extension/src/llama_transport.ts`, `vscode-extension/src/batch_forge.ts`, `vscode-extension/src/mcp/slate_mcp_server.ts`, `vscode-extension/package.json`).** Defaults `openrouter` provider model to `qwen/qwen3-coder-next` when omitted, raises batch forge concurrency ceiling from `8` to `16` (adding `slate.llama.concurrency` setting), and adds abort-aware exponential / `Retry-After` backoff for transient HTTP `429` rate limits without polluting `retryFeedback`.
- **Multi-Request Canvas & Batch Forge UI (`vscode-extension/src/harness_panel.ts`, `vscode-extension/src/harness_protocol.ts`, `src/harness/main.tsx`, `src/harness/styles.css`).** Tracks concurrent per-unit `generate` requests and `pendingProposals` in parallel up to `settings.concurrency` (while still rejecting duplicate requests for the same in-flight unit), supports per-unit `cancelGeneration`, adds topbar active-generations badge and **⚒ Forge Stubs** / **⏹ Stop Forge** controls (`batchForge` / `cancelBatchForge`) + palette commands, and extends the LLM modal with a **Use OpenRouter (Qwen3-Coder-Next)** preset, `apiKeyEnv`, and `concurrency` (`1–16`).
- **Verification:** Live `sci_calc` benchmark on OpenRouter `qwen/qwen3-coder-next` (`concurrency: 6`, `9/9` forged in `2` waves, `14 passed` pytest, `0` Frontier LOC), live Two-Tier TS forge of `forge_concurrency.ts` (`5/5` forged), Vitest (`forge_concurrency`, `llama_transport`, `batch_forge`), Playwright (`qa_matrix.playwright.ts`), Extension Host (`persistence.test.ts`), and `npm run verify:launch`.

## Shipped — 4-Pillar CI/CD Gate & PyTorch / `pythonPath` Verification (2026-11-26)

- **Scoped 4-Pillar CI Engine (`vscode-extension/src/ci_verifier.ts`, `vscode-extension/src/contract_schemas.ts`, `scripts/verify-contracts.mjs`).** Adds optional `ci: { srcRoots, testRoots, requireTests, allowLibraryInOutDir }` in `slate/slate.json` (defaulting to `[compile.outDir ?? "src"]`, `["tests", "test"]`, `false`, `false`) and enforces all 4 pillars: (1) Schema validation of `slate/nodes/` & `slate/flows/` against `contracts/slate-*.schema.json` (with embedded schema fallback for standalone bundles), (2) Stub strict typing, JPL-60 (`<=60` lines), and non-empty `intent` + `contract`, (3) Code parity (`100%` documented unit mapping) strictly scoped to `srcRoots` + zero compile drift (with optional `allowLibraryInOutDir` soft burn-down mode emitting `[LIBRARY_BURN_DOWN]` warnings instead of drift errors for declared `library` files residing inside `compile.outDir`), and (4) Test coverage across `testRoots`, `node.cases`, and `node.check` (failing on missing tests when `requireTests: true` and reporting unmapped test files).
- **Standalone CLI, MCP Tool & Reusable Workflow (`vscode-extension/src/cli/slate_verify_ci.ts`, `vscode-extension/src/mcp/slate_mcp_server.ts`, `.github/workflows/slate-ci.yml`).** Bundles standalone `out/cli/slate_verify_ci.js` (also exposed via `npm run verify:ci`), adds the 11th MCP tool `slate_verify_ci`, and ships reusable `.github/workflows/slate-ci.yml` (`workflow_call` + `workflow_dispatch`) for external repositories.
- **PyTorch / Scientific Types & Project `pythonPath` (`vscode-extension/src/verification_runner.ts`, `vscode-extension/src/slate_folder.ts`, `vscode-extension/src/batch_forge.ts`, `vscode-extension/src/flow_runner.ts`, `vscode-extension/src/harness_panel.ts`).** Enables `arbitrary_types_allowed=True` alongside `strict=True` on Pydantic `ConfigDict` in `@validate_call` so `torch.Tensor`, `np.ndarray`, and custom classes verify cleanly while preserving strict primitive type rejection, and adds `slate.json` `pythonPath` support (resolving relative venv paths like `.venv/bin/python` against `workspaceRoot` in trusted workspaces).
- **Verification:** Covered by `test/verify_contracts.test.ts`, `test/slate_format.matrix.test.ts`, `test/verification_runner.matrix.test.ts`, `test/batch_forge.test.ts`, `test/mcp_server.test.ts`, `npm run verify:contracts`, and `npm run verify:launch`.

## Shipped — Class-as-Frame Architecture (2026-11-26)

- **Class Frame Containers & Owned Method Nodes (`contracts/slate-node.schema.json`, `vscode-extension/src/contract_schemas.ts`, `vscode-extension/src/slate_folder.ts`, `vscode-extension/src/harness_protocol.ts`).** Separates Python classes into `kind: "class"` container frames (holding decorators, base classes, and typed class/struct properties without a 60-line cap while rejecting embedded method bodies) and atomic `classOwner`-linked method nodes under `slate/nodes/<dir>/<ClassName>/<method>.json` (enforcing JPL-60 `<=60` lines and strict parameter/return annotations while exempting leading `self`/`cls` unless decorated with `@staticmethod`, and preserving arbitrary `owner` team metadata in `node.extra` for backwards compatibility). Adds `extractClassFrameMetadata`, `classFrameFromHeader`, and `isMethodReceiverParam`.
- **Importer Decomposition & Deterministic Assembly (`vscode-extension/src/port/python_importer.ts`, `vscode-extension/src/compile/python.ts`).** `portPythonProject` defaults to `splitClasses: true` (splitting Python classes cleanly into `kind: "class"` frames + `classOwner` method nodes, with a lossless monolithic fallback for classes containing nested classes or duplicate property-setter method names and a `splitClasses: false` option). `compilePython` assembles class frames with sorted owned methods (stripping placeholder `pass`/`...`, hoisting method external/cross-module imports and bare references to module top, resolving constructor callables from owned `__init__`, and diagnosing orphan `classOwner` or duplicate method names without creating false submodules).
- **Per-Method Two-Tier Forge, Verification, MCP & 4-Pillar CI (`vscode-extension/src/generation.ts`, `vscode-extension/src/verification_runner.ts`, `vscode-extension/src/batch_forge.ts`, `vscode-extension/src/harness_panel.ts`, `vscode-extension/src/mcp/slate_mcp_server.ts`, `vscode-extension/src/ci_verifier.ts`).** `buildForgePacket` injects owning class frame header/fields and sibling method signatures within `<=600` tokens; `generateVerificationFiles` and `HarnessPanel` assemble owner + sibling methods with Pydantic `@validate_call` wrapped per method; `batchForgeWorkspace` skips class frames and waves `__init__` before dependent methods; MCP adds `slate_define_class` (12 tools total) and `classOwner` on `slate_define_stub`; and `ci_verifier.ts` enforces `[CLASS_FRAME_METHOD]`, `[ORPHAN_METHOD]`, `[ROGUE_CLASS]`, and `[ROGUE_METHOD]` while scoping test coverage to atomic functions and owned methods.
- **Canvas Class Frame UI (`src/harness/graph.ts`, `src/harness/main.tsx`, `src/harness/styles.css`).** Renders `kind: "class"` nodes as XYFlow frame containers displaying base classes, decorators, method counts, and a compact typed properties/fields strip above parented interactive owned method nodes (`parentId`, `extent: 'parent'`).
- **Verification:** Covered by `test/slate_format.matrix.test.ts`, `test/port_compile.test.ts`, `test/generation.matrix.test.ts`, `test/verification_runner.matrix.test.ts`, `test/batch_forge.test.ts`, `test/mcp_server.test.ts`, `test/verify_contracts.test.ts`, `test/harness_graph.test.ts`, `test/e2e/qa_matrix.playwright.ts`, `npm run verify:static`, `npm run verify:contracts`, and `npm run verify:launch`.

## Shipped — Real-Repo Migration Friction Fixes & Soft Burn-Down CI (2026-12-03)

[Issue #61](https://github.com/range-et/slate/issues/61), [Issue #62](https://github.com/range-et/slate/issues/62), [Issue #63](https://github.com/range-et/slate/issues/63), [Issue #64](https://github.com/range-et/slate/issues/64), [Issue #65](https://github.com/range-et/slate/issues/65), [Issue #66](https://github.com/range-et/slate/issues/66)

- **Scope-Aware Compiler Imports & `outDir` Library Resolution (`vscode-extension/src/compile/python.ts`, `vscode-extension/src/compile/ts.ts` — `#61` + TS parity).** Adds lexical `freeIdentifierNames` (Python) and `tsFreeIdentifierNames` (TypeScript/JSX) resolution in `compilePython` and `compileTypeScript` (excluding parameters, local assignments, loops, `with`/`except`/`match`/`catch` bindings, destructuring/comprehensions, object keys/attributes, nested defs/classes, and inline/local imports) so common local names and lazy imports never trigger unused top-level auto-imports or retroactive circular imports (while keeping Python `flowToNode` and TS `flowToTsNode` Flows intact); adds `outDir` prefix stripping to `libraryImport(target, outDir)` and `tsLibraryImport(target, fromOutFile, outDir)`.
- **Non-Mutating S-513 `@validate_call` & Validation Modes (`vscode-extension/src/verification_runner.ts`, `vscode-extension/src/slate_folder.ts`, `vscode-extension/src/batch_forge.ts` — `#62`).** Wraps verified Python callables via `_slate_wrap_validate_call` so caller `dict`/`list`/`set` arguments pass by reference without shallow-copy mutation loss, handles aliased `BaseModel` instances (`revalidate_instances='never'` + `_slate_patch_reval_validator`), resolves PEP 563 annotations against `fn.__globals__`, normalizes NumPy `numbers.Integral` scalars in return checks while keeping `bool -> int` strict rejection, and adds configurable `verification.validateCall` / `node.extra.validateCall` (`strict` | `lax` | `off`).
- **Isolated Verification Scoping & Relative Imports (`vscode-extension/src/verification_runner.ts` — `#63` + TS parity).** Auto-injects same-folder `_prelude` nodes in `collectExpandedDependencies`, forwards referenced `_prelude` bindings and `node.imports` to Python (`test_<name>.py`) and TS/JS (`testSource`) harnesses, hoists `from __future__` lines out of Python `node.check`, mirrors Python package `__init__.py` directories for relative imports, and materializes path-safe workspace relative imports (`outDir` / `src` / root) for strict `tsc` + Node execution.
- **Python & TS Parser, Adapter, Stub & Forge Guardrail Parity (`vscode-extension/src/python_adapter.ts`, `vscode-extension/src/ts_adapter.ts`, `vscode-extension/src/slate_folder.ts`, `vscode-extension/src/compile/python.ts`, `vscode-extension/src/generation.ts`, `vscode-extension/src/batch_forge.ts` — `#64`–`#66` + TS parity).** Normalizes trailing-dot float literals (`0.`, `1.`), permits typed 0-arg Python functions (`parameters == null`), unwraps decorated `@` function stubs in `validateNodeStub`, emits valid `pass` bodies for header-only `class Foo:` frames (`isHeaderOnlyClassFrame`), skips `extra.intentionalNotImplemented: true` and already-verified `NotImplementedError` nodes in `allStubs` discovery, adds `hoistLeadingTsImports` + `findForbiddenSlateTsImports` + `findNestedTsDefinitions` + TSX unit-check syntax detection and `Pre-declared imports` prompts for TS/JS forge validation, wires `llm.inputBudgetTokens` + scaled `retryFeedback` retention, serializes concurrent same-wave writes with `waveWrittenText`, stubifies targets on `overwrite: true` (Python & TS), refines intra-class wave partitioning (`collectExplicitDependencyClosure`), prioritizes `context` ahead of `uses`-only entries, merges `dependencies`/`context`/`uses` in `declaredDepNames` even when `context: []`, preserves pre-authored stub `node.check`, exposes `_prelude`/`_epilogue` bindings in forge prompts, and sets `UNIT_CHECK_MAX_LINES = 180` independently of the 60-line JPL-60 implementation limit.
- **Verification:** Covered by `test/compiler_scope_imports.test.ts`, `test/ts_compiler_scope_imports.test.ts`, `test/verification_scoping_and_pydantic.test.ts`, `test/ts_verification_parity.test.ts`, `test/forge_ergonomics_and_parser.test.ts`, `test/ts_forge_parity.test.ts`, `test/slate_format.matrix.test.ts`, `npm run verify:static`, `npm run verify:contracts`, and `npm run verify:launch`.

## Shipped — TypeScript Class-as-Frame, `kind: 'type'` Nodes, Declaration Merging & ESM Verification (2026-12-06)

- **TypeScript Class-as-Frame End-to-End (`ts_adapter.ts`, `slate_folder.ts`, `compile/ts.ts`, `port/ts_importer.ts`, `flow.ts`, `src/harness/graph.ts`, `generation.ts`, `batch_forge.ts`, `mcp/slate_mcp_server.ts`, `ci_verifier.ts`).** Extends Class-as-Frame decomposition and deterministic assembly to TypeScript/JavaScript: parses standalone TS owned methods (`constructor`, `static async`, `private`/`protected`/`public`, `get`/`set`, generics) cleanly inside a synthetic class wrapper while rejecting brace escapes and multi-member smuggling; extracts TS `extends`/`implements`, decorators, and typed properties into language-aware `kind: 'class'` frames; assembles frame + sorted `classOwner` methods into a single `.ts`/`.tsx`/`.js`/`.jsx` module with hoisted imports/uses, `export`/`defaultExport`/`modulePath`, and zero phantom `<ClassName>.ts` submodules; injects owning class frames and waves `constructor` before sibling methods during batch forge; extends `slate_define_class` (`language`, `modulePath`, `extension`, `exported`, `defaultExport`) and `slate_define_stub` (`classOwner`); and enforces `[CLASS_FRAME_METHOD]` plus `new ClassName(...)` Pillar 4 test matching in `ci_verifier.ts`.
- **First-Class `kind: 'type'` Nodes, `import type` & Declaration Merging (`contracts/slate-node.schema.json`, `contract_schemas.ts`, `ts_adapter.ts`, `slate_folder.ts`, `compile/ts.ts`, `port/ts_importer.ts`, `verification_runner.ts`, `mcp/slate_mcp_server.ts`, `ci_verifier.ts`).** Adds `"type"` to `NodeKind` and schema JPL-60 exemptions so TS `interface` and `type` aliases validate cleanly without arbitrary 60-line caps or missing-test errors while rejecting non-type code; emits `import type { ... }` under `"isolatedModules": true` while deduplicating value+type imports from the same module; and preserves same-name TS declaration merging (`interface Foo` + `class Foo` stored as `<folder>/Foo__type` + `<folder>/Foo`) across `portTsProject`, `compileTypeScript`, and isolated verification.
- **Strict TypeScript Bundler Check, ESM-Only Subpath Execution & `moduleMocks` (`verification_runner.ts`).** Upgrades strict `tsc` checks in `runNodeVerification` to `ESNext` + `Bundler`, supports isolated `moduleMocks` / `node.extra.verifyMocks`, and switches runtime execution from `.cjs` to `.mjs` (resolving extensionless ESM-only subpaths such as `three/examples/jsm/controls/OrbitControls` to `file://` URLs) when external imports use ESM-only packages.
- **Verification:** Covered by `test/ts_class_as_frame.test.ts` (13 unit + integration tests including the MCP Two-Tier Class-as-Frame E2E acceptance gate passing `slate_verify_ci` 4/4 with `requireTests: true`), `test/ts_compiler_scope_imports.test.ts`, `test/ts_adapter.test.ts`, `test/verify_contracts.test.ts`, `test/mcp_server.test.ts`, `test/batch_forge.test.ts`, and `npm run verify:launch`.

## Shipped — Language-Agnostic Core Engine & Rich `LanguageAdapter` Class Hierarchy (2026-12-08)

[Issue #70](https://github.com/range-et/slate/issues/70)

- **Pure Workspace Model & Rich `BaseLanguageAdapter` Contract (`vscode-extension/src/slate_model.ts`, `vscode-extension/src/language_types.ts`, `vscode-extension/src/language_adapter.ts`).** Extracts browser-safe JSON/path/schema model types (`SlateConfig`, `SlateLayout`, `SlateNode`, `parseNode`, `assertSafeNodeId`) into `slate_model.ts`, expands `LanguageAdapter` / `BaseLanguageAdapter` with AST indexing, Class-as-Frame formatting/security, MCP stub/import/case hygiene, forge prompt/candidate validation, CI test/source inspection, `UnitMetrics`, and `SemanticProvider` (`TypeScriptSemanticProvider`, `PythonSemanticProvider`), and adds `registerLanguageAdapter` / `listRegisteredLanguages`.
- **Per-Language Adapter Classes & Language-Agnostic Core (`vscode-extension/src/adapters/*.ts`, `slate_folder.ts`, `ci_verifier.ts`, `generation.ts`, `batch_forge.ts`, `mcp/slate_mcp_server.ts`).** Moves Python, TypeScript/JavaScript, C#, C++/Arduino, and Prose language rules into dedicated `BaseLanguageAdapter` subclasses (`PythonLanguageAdapter`, `TypeScriptLanguageAdapter`, `CSharpLanguageAdapter`, `CppLanguageAdapter`, `ProseLanguageAdapter`) so core workspace loading, 4-pillar CI verification, forge packet building, batch forging, and MCP servers operate exclusively through canonical contracts without language-specific branches.
- **Boundary Enforcement & Shared Conformance Suite (`test/architecture_boundary.test.ts`, `test/adapter_conformance.test.ts`, `npm run check:boundary`).** Enforces zero direct adapter/compiler imports and zero canonical language branching in core modules plus capability-gated conformance across all 7 built-in adapters and custom registered adapters.
- **Verification:** Covered by `test/architecture_boundary.test.ts`, `test/adapter_conformance.test.ts`, `test/ts_class_as_frame.test.ts`, `test/slate_folder.test.ts`, `test/mcp_server.test.ts`, `npm run verify:static`, and `npm run verify:launch`.

## Shipped — Core Graph Analytics, Metrics/LCOM4, Fingerprinted CI Deltas, Map Semantic Diagrams & Incremental Cache (2026-12-08)

[Issues #71](https://github.com/range-et/slate/issues/71), [#72](https://github.com/range-et/slate/issues/72), [#73](https://github.com/range-et/slate/issues/73), [#74](https://github.com/range-et/slate/issues/74), [#75](https://github.com/range-et/slate/issues/75)

- **Core Graph Analytics & MCP Tools (`vscode-extension/src/graph_analytics.ts`, `mcp/slate_mcp_server.ts`, `src/harness/health.ts`, `src/harness/main.tsx`).** Computes reverse-BFS transitive `blastRadius` (including class-caller rollups, bare/region nested flow ancestors, exact counts even when `includeImpactSets=false`, and node/edge quadratic limits `DEFAULT_GRAPH_QUADRATIC_NODE_LIMIT = 1500` / `DEFAULT_GRAPH_QUADRATIC_EDGE_LIMIT = 20_000` with exact O(N+E) single-target `queryBlastRadius`), forward `fanOut`, median visibility tiers (`core`, `shared`, `control`, `periphery`), iterative Tarjan unit & module SCC dependency cycles, Class-as-Frame method folding without spurious class↔method cycles, flow-content-aware `computeGraphDigest`, and percolation robustness curve `S(q)` with `criticalHubShare`; exposes validated `slate_blast_radius` and `slate_hotspots` MCP tools (14 tools total) plus Node Health hubs/cycles and Map card hub/cycle badges.
- **Complexity, Nesting & Language-Agnostic LCOM4/CBO (`adapters/python_language_adapter.ts`, `adapters/ts_language_adapter.ts`, `graph_analytics.ts`, `batch_forge.ts`, `slate_folder.ts`, `harness_panel.ts`).** Implements AST-backed `computeUnitMetrics` (`cyclomatic`, `maxNesting`, `fieldAccesses`, `siblingCalls`, `externalTypes`, `isConstructor`) across Python (`@lezer/python`) and TypeScript (`typescript` Compiler API) with uniform Core `computeClassCohesion` (`LCOM4` components & canonical-ID-deduplicated `CBO`), surfacing metrics & `LCOM4 >= 2` decomposition advisories in Inspector and non-blocking post-forge `batchForgeWorkspace` results.
- **Fingerprinted CI Baseline Diff & PR Architectural Delta (`vscode-extension/src/ci_baseline.ts`, `cli/slate_verify_ci.ts`, `mcp/slate_mcp_server.ts`, `.github/workflows/slate-ci.yml`).** Adds `--write-baseline`, `--baseline`, `--markdown-summary` (and path-confined MCP `writeBaseline`/`baselinePath` blocking reserved `slate/`, `.slate/`, `.git/`, `.vscode/` output roots while supporting safe same-path read-before-write updates) with line-shift/JPL-count/`projectDir`-stable finding fingerprints, strict baseline JSON schema validation, cycle/hub/metric diffs, and deterministic `<!-- slate-ci-delta -->` Markdown summaries separating hard 4-pillar pass/fail verdicts from architectural deltas.
- **Map Semantic Edges, Mermaid/SVG Export & Copy AI Context (`vscode-extension/src/diagram_export.ts`, `src/harness/graph.ts`, `src/harness/styles.css`, `src/harness/main.tsx`).** Encodes `extends`, `type`, `uses`, and cycle edges distinctly by pattern + color on the Map view; builds a pure-data `ClassDiagramModel` exporting valid Mermaid `classDiagram` and self-contained `--strata-*`-tokenized border-clipped SVG; and adds one-click Inspector **Copy AI Context** with async clipboard confirmation/failure states producing token-budgeted Markdown.
- **Incremental Content-Hash Cache (`vscode-extension/src/incremental_cache.ts`, `ci_verifier.ts`, `slate_folder_host.ts`).** Keys node indexing, metrics, Pillar 2 AST checks, and analytics on `(adapterVersion, configDigest, contentHash, directDependencySignature)`, prioritizes dirty editor buffers cleanly without polluting clean entries, performs transitive reverse-dependency invalidation, and persists `index-v1.json` atomically to user-private out-of-workspace storage (`getUserCacheStorageDir` under `LOCALAPPDATA` / `XDG_CACHE_HOME` / `~/.cache` with separate `ci`/`host` namespaces, `0o700`/`0o600` modes, and POSIX UID/mode verification) with symlink confinement and corrupt/nested-shape recovery.
- **Verification:** Covered by `test/graph_analytics.test.ts`, `test/metrics_cohesion.test.ts`, `test/ci_baseline.test.ts`, `test/diagram_and_context.test.ts`, `test/incremental_cache.test.ts`, `test/architecture_boundary.test.ts`, `test/mcp_server.test.ts`, `test/e2e/map_analytics_export.playwright.ts`, and `npm run verify:launch`.

## Shipped — Horizontal Auto Arrange, Per-Project Token Usage Ledger & Self-Hosted Slate Atoms (2026-12-12)

[Issue #84](https://github.com/range-et/slate/issues/84), [Issue #85](https://github.com/range-et/slate/issues/85)

- **Horizontal Auto Arrange & Spatial Memory (`src/harness/auto_layout.ts`, `src/harness/graph.ts`, `src/harness/main.tsx`, `vscode-extension/src/generated/layout_core.ts` — `#85`).** Packs unpositioned folder groups into 16:9 screen-shaped grids and shelf-packs groups horizontally, widens Class Frames into 2–3 method columns (`classFrameColumns`), lays out fresh flows left-to-right by wire depth, and adds an on-demand lazy-loaded `elkjs` **Auto arrange** command (command palette `Auto arrange canvas` / `Auto arrange N selected nodes`, board context menu `Auto arrange`, and one-shot `Undo auto arrange`). Arranged and dragged positions persist to `layout.json` / `flowPositions` and stay pinned across subsequent refreshes (with first drag pinning remaining fallback nodes) until the user runs Auto arrange again.
- **Per-Project Token Usage Ledger, Usage Panel & `slate_usage` MCP Tool (`vscode-extension/src/llama_transport.ts`, `vscode-extension/src/usage_ledger.ts`, `vscode-extension/src/generated/usage_core.ts`, `vscode-extension/src/batch_forge.ts`, `vscode-extension/src/harness_panel.ts`, `vscode-extension/src/mcp/slate_mcp_server.ts`, `src/harness/usage_panel.tsx` — `#84`).** Sends `stream_options: { include_usage: true }` (plus `usage: { include: true }` on OpenRouter for USD cost), parses OpenAI `usage` and `llama.cpp` `timings` (falling back to `chars/4` estimates with `estimated: true`), and appends serialized, symlink-confined JSONL records to `.slate/usage/ledger.jsonl` (gitignored). Exposes a topbar `usage-chip`, an accessible `Token usage` dialog (session/today/all-time cards, USD cost, wasted failure tokens, and by-model/operation/node tables), and the `slate_usage` MCP tool (15 tools total). *Limitation:* Slate measures Tier-2 LLM calls dispatched through Slate, not the calling frontier model's own token usage.
- **Slate Builds Slate (`slate/slate.json`, `slate/nodes/layout/*.json`, `slate/nodes/usage/*.json`, `scripts/slate-selfhost.mjs`, `vscode-extension/src/generated/`).** Pure layout geometry and usage parsing/formatting atoms were stubbed with `slate_define_stub`, forged by `qwen/qwen3-coder-next` via `slate_forge_batch`, and deterministically compiled with `slate_compile` into `vscode-extension/src/generated/layout_core.ts` and `usage_core.ts`.
- **Verification:** Covered by `test/auto_layout.test.ts`, `test/usage_ledger.test.ts`, `test/harness_graph.test.ts`, `test/llama_transport.matrix.test.ts`, `test/mcp_server.test.ts`, `test/e2e/auto_arrange_usage.playwright.ts`, Real Host `vscode-extension/src/test/suite/extension.test.ts`, and `npm run verify:launch`.

## Shipped — Forge Worker Pool & Async Staged Forge Jobs (2026-12-12)

[Issue #80](https://github.com/range-et/slate/issues/80), [Issue #81](https://github.com/range-et/slate/issues/81)

- **Multi-Endpoint Forge Worker Pool (`vscode-extension/src/slate_model.ts`, `vscode-extension/src/forge_worker_pool.ts`, `vscode-extension/src/batch_forge.ts`, `vscode-extension/src/generated/forge_pool_core.ts` — `#80`).** Adds `slate.json` `llm.workers` (1–16 workers with unique safe IDs, per-worker provider/endpoint/model/`apiKeyEnv`, `concurrency` 1–16, and `weight` 1–16, preserving backward compatibility with single-endpoint `llm`). Enforces URL safety, workspace trust, and credential-pairing approval per worker; dispatches micro-packets with deterministic weighted least-busy scheduling (`selectNextWorker`); and fails over across healthy workers with bounded cooldowns (`nextWorkerCooldownMs`) on HTTP 429, 5xx, timeout, and transport errors without retrying non-retryable 401/403/abort failures. Records `workerId` and `model` per node result and in usage ledger entries.
- **Async Staged Forge Jobs & Fingerprint-Checked Auto-Merge (`vscode-extension/src/forge_jobs.ts`, `vscode-extension/src/batch_forge.ts`, `vscode-extension/src/harness_panel.ts`, `vscode-extension/src/mcp/slate_mcp_server.ts` — `#81`).** Adds symlink-confined staging overlays under `.slate/staging/<jobId>/` (gitignored) with atomic `job.json` persistence, crash/restart recovery marking interrupted in-flight nodes as `'cancelled'`, fingerprint-checked auto-merge (`checkMergeFingerprint`) that flags mid-job stub or dirty-buffer edits as `mergeState: 'conflict'` without overwriting them, undoable `WorkspaceEdit` merges in the Extension Host, and four non-blocking MCP tools (`slate_forge_submit`, `slate_forge_status`, `slate_forge_results`, `slate_forge_cancel`, 19 MCP tools total) so frontier agents can continue defining stubs while Tier-2 workers forge in the background.
- **Slate-Forged Pool & Job Atoms (`slate/nodes/forge/*.json` → `vscode-extension/src/generated/forge_pool_core.ts`).** Stubbed `WorkerSlot`, `selectNextWorker`, `nextWorkerCooldownMs`, `computeJobStatus`, and `checkMergeFingerprint` via `scripts/slate-selfhost.mjs`, forged all 4 functions with `qwen/qwen3-coder-next`, and deterministically compiled them into `vscode-extension/src/generated/forge_pool_core.ts`.
- **Verification:** Covered by `test/forge_worker_pool.test.ts`, `test/forge_jobs.test.ts`, `test/mcp_server.test.ts`, `test/batch_forge.test.ts`, `test/slate_format.matrix.test.ts`, `test/architecture_boundary.test.ts`, Real Host `vscode-extension/src/test/suite/persistence.test.ts`, and `npm run verify:launch`.

## Shipped — Best-of-N Deterministic Selection & Optional Jev-Style Typed Decision Reviewer (2026-12-12)

[Issue #82](https://github.com/range-et/slate/issues/82), [Issue #83](https://github.com/range-et/slate/issues/83)

- **Best-of-N Forge Candidates & `forge.policy` (`vscode-extension/src/slate_model.ts`, `vscode-extension/src/batch_forge.ts`, `vscode-extension/src/verification_runner.ts`, `vscode-extension/src/generated/forge_policy_core.ts`, `vscode-extension/src/mcp/slate_mcp_server.ts` — `#82`).** Adds `slate.json` `forge.policy` (`candidates` `1..8`, `metric` order defaulting to `['mutation', 'complexity', 'loc', 'tokens']`, `autoMerge`, and `reviewer`), plus `candidates` override on `slate_forge_batch` and `slate_forge_submit`. Fans out N candidates with temperature diversity across `ForgeWorkerPool`, runs isolated per-candidate verification (`isolationKey` preventing parallel pytest directory collisions), scores hard gates + adapter AST `cyclomatic` complexity / logical `loc` / `mutationScore` / `tokens` / `durationMs`, ranks passing candidates deterministically with Slate-forged `rankCandidates`, auto-merges the winner, and returns per-candidate `scorecard`s (keeping the node a stub and feeding compact failure digests into `retryFeedback` if all candidates fail). *Limitation:* TypeScript mutation scoring remains a future follow-up (passing TS candidates score `mutationScore = 1`).
- **Optional Jev-Style Typed Decision Reviewer (`vscode-extension/src/decision_reviewer.ts`, `vscode-extension/src/batch_forge.ts`, `vscode-extension/src/generated/forge_policy_core.ts` — `#83`).** Implements a provider-agnostic `DecisionProvider` interface with both a native **Jev** (`/decide`) adapter and an **OpenAI/OpenRouter/llama.cpp** JSON-schema structured-output fallback. Disabled by default; reuses endpoint URL safety, workspace trust, and credential-pairing checks; records `operation: 'review'` in `.slate/usage/ledger.jsonl`; strictly validates answers against declared choices and `[0, 1]` probabilities; applies `best_candidate` tie-breaks only after gates and deterministic metrics tie (`findTopTiedIds`) at `probability >= minConfidence`; injects one-line `likely_issue` hints (`formatReviewerFeedback`) on all-failed retries; flags weak stub cases (`shouldFlagWeakCases` → `casesFlagged: true`); and never blocks a merge on reviewer error or timeout.
- **Slate-Forged Policy Atoms (`slate/nodes/policy/*.json` → `vscode-extension/src/generated/forge_policy_core.ts`).** Stubbed `CandidateScore`, `rankCandidates`, `findTopTiedIds`, `formatReviewerFeedback`, and `shouldFlagWeakCases` via `scripts/slate-selfhost.mjs`, forged all 4 functions with `qwen/qwen3-coder-next`, and deterministically compiled them into `vscode-extension/src/generated/forge_policy_core.ts`.
- **Verification:** Covered by `test/best_of_n_and_reviewer.test.ts`, `test/architecture_boundary.test.ts`, `test/mcp_server.test.ts`, and `npm run verify:launch`.

## Shipped — Stub Decorator Hardening & S-901 Staged Self-Hosting Gate (2026-12-13)

[Issue #68](https://github.com/range-et/slate/issues/68), [Issue #16](https://github.com/range-et/slate/issues/16)

- **Hardened Stub Decorator Validation (`vscode-extension/src/language_types.ts`, `adapters/python_language_adapter.ts`, `adapters/ts_language_adapter.ts` — `#68`).** Expanded `FORBIDDEN_DECORATOR_IDENTIFIERS` (`getattr`, `setattr`, `delattr`, `globals`, `locals`, `vars`, `input`, `breakpoint`) and added `findForbiddenDecoratorSegment` so both Python and TypeScript stub/class-frame decorators reject dangerous builtin/runtime identifiers and any dunder (`__*__`) segment anywhere in a dotted callee path while continuing to accept safe decorators (`@staticmethod`, `@classmethod`, `@property`, `@functools.lru_cache`, `@dataclass`).
- **S-901 Methods as Nodes & 4-Stage Self-Hosting Gate (`test/self_host_staged_gate.test.ts` — `#16`).** Automated the full 4-stage self-hosting gate against real repository sources: Stage 1 real `slate/` project compiling deterministically into `vscode-extension/src/generated/` (`layout_core.ts`, `usage_core.ts`, `forge_pool_core.ts`, `forge_policy_core.ts`) with zero drift; Stage 2 real extension class (`ForgeWorkerPool`) ported with `splitClasses: true` into a `kind: 'class'` frame + owned `classOwner` method node files and compiled back to valid TypeScript; Stage 3 real React TSX component (`UsagePanel`) keeping React closures (`useEffect`, `onKey`) inside the component node and compiling back to valid TSX; and Stage 4 `slate_compile` refusing to overwrite hand-written non-generated files.
- **Verification:** Covered by `test/forge_ergonomics_and_parser.test.ts`, `test/self_host_staged_gate.test.ts`, `test/self_host_stage1.test.ts`, `test/ts_class_as_frame.test.ts`, and `npm run verify:launch`.

## Shipped — Orchestration Friction Fixes, Headless Layout & Contract/Blind Test-Forge (2026-12-13)

[Issue #90](https://github.com/range-et/slate/issues/90), [Issue #91](https://github.com/range-et/slate/issues/91), [Issue #92](https://github.com/range-et/slate/issues/92)

- **Orchestration Friction Fixes (`#90`):**
  - **VSIX Packaging (`scripts/package-extension.js`, `F-001`):** Passes `--no-dependencies` to `@vscode/vsce package` so esbuild-bundled VSIX packaging does not traverse hoisted monorepo `../node_modules`.
  - **Actionable Stub Case Diagnostics (`vscode-extension/src/adapters/python_language_adapter.ts`, `slate_mcp_server.ts`, `F-004`):** `validateStubCaseCode` reports the exact disallowed AST node name and snippet, `normalizeStubCases` prepends the offending case index and `id`/`name`, and `slate_define_stub` documents the safe-case grammar in its `inputSchema`.
  - **UTF-8 BOM Tolerance (`slate_mcp_server.ts`, `F-005`):** Strips leading UTF-8 BOM (`\uFEFF`) before `JSON.parse` in `--args-file` / `--args`.
  - **Forge Prompt & Stub Schema Guardrails (`python_language_adapter.ts`, `batch_forge.ts`, `slate_mcp_server.ts`, `F-006`, `F-010b`):** Guides local Python forges on omitting `match=` for `pytest.raises(ValueError)` type-mismatch cases under Pydantic `@validate_call` and wrapping 0-d NumPy scalars in `np.asarray(..., dtype=np.float64)`; `slate_define_stub` honors `module` + `name` (`<module>/<name>`) and rejects unknown stub keys loudly.
  - **Live Multi-Question Jev Reviewer Parsing (`decision_reviewer.ts`, `batch_forge.ts`, `F-007`):** Parses OpenRouter `/api/alpha/decisions` `"noul"` probability fields alongside `"choice"` answers, live-verified against `typesafe/jev-1.14`, and surfaces non-fatal `reviewError` on `BatchForgeNodeResult` instead of failing silently.
  - **Incremental & Idempotent `slate_compile` (`slate_mcp_server.ts`, `F-008`):** Adds `modules` and `nodeIds` filters (writing only matching modules without pruning unrelated files in `outDir`) and skips rewriting files whose on-disk content is already byte-identical (`skippedUnchangedFiles`).
- **Headless Ergonomics & Docs (`#91`):**
  - **Headless Auto-Layout (`slate_auto_layout`, `F-003`):** Runs `layout_core` (`bestGridColumns`, `layoutGrid`, `shelfPack`, `classFrameColumns`) headlessly across `slate/nodes/**/*.json` and writes horizontal module-grouped coordinates to `slate/layout.json` (supporting `preservePinned` and `dryRun`).
  - **CLI Schema Discovery & Docs (`slate_mcp_server.ts`, `DEV.md`, `F-002`, `F-003`):** `--list-tools` now includes full `inputSchema` JSON per tool; `DEV.md` documents the one-shot `--call` / `--args-file` CLI fallback and MCP server restart checklist.
- **Contract-Only Test Export & Isolated Blind Test-Forge (`vscode-extension/src/contract_tests.ts`, `slate_mcp_server.ts` — `#92`, `F-010a`):**
  - **`slate_export_contract_tests` (Phase A, deterministic / zero LLM):** Exports stub `cases` into runnable `tests/test_<module>_contract.py` files with Slate generated headers, byte-identical skip, and hand-written test overwrite refusal.
  - **`slate_forge_tests` (Phase B, isolated blind test-forge):** Generates edge-case pytest suites (`tests/test_<module>_blind.py`) from ONLY stub signatures, intent, contract, and seed cases (never exposing forged implementation bodies; supports distinct `model`/`endpoint` overrides) with Lezer AST validation and overwrite guards. *Limitation:* Phase A and Phase B currently target Python atomic nodes; TypeScript/JavaScript blind test-forge remains a follow-up.
- **Verification:** Covered by `test/orchestration_friction_and_tests.test.ts`, `test/mcp_server.test.ts` (22 MCP tools), `test/best_of_n_and_reviewer.test.ts`, `test/architecture_boundary.test.ts`, live OpenRouter `/api/alpha/decisions` probe (`typesafe/jev-1.14`), and `npm run verify:launch`.

## Shipped — v0.2.0 Field Feedback Fixes & Live Flagship Showcase (2026-12-17)

[Issue #104](https://github.com/range-et/slate/issues/104)

- **Accurate CLI Module-Load Diagnostics (`scripts/slate-cli.mjs`, `F-011`):** `loadExtensionModule` now checks `fs.existsSync(absPath)` before blaming a missing build output, resolves `REPO_ROOT` through symlinks via `fs.realpathSync`, and reports actual nested `MODULE_NOT_FOUND` (`requireStack`) or runtime initialization errors when the bundle exists on disk.
- **Zero-Friction Official Version Check (`vscode-extension/src/mcp/slate_mcp_server.ts`, `F-012`):** `slate_check_updates` (`slate check-updates` / `doctor`) now permits read-only `GET` requests to the hardcoded official GitHub Pages manifest (`https://range-et.github.io/slate/version.json`, zero workspace data or credentials sent) without requiring `--trust-workspace`, while keeping custom operator-configured `versionManifestUrl` overrides, code execution, and project LLM endpoints strictly gated on workspace trust (with an actionable `--trust-workspace` hint).
- **PowerShell-Friendly Positional Args & Shorthand CLI Flags (`scripts/slate-cli.mjs`, `slate_mcp_server.ts`, `F-013`):** Added `translateCommandArgs` supporting positional arguments and typed flags across everyday commands (`slate verify-flow <flow>`, `slate run-flow <flow> --inputs ...`, `slate lift <nodeId> --dry-run`, `slate find <query>`, `slate compile --dry-run --modules a,b`, `slate forge [nodeIds...] --all-stubs --candidates 2`, `slate layout --dry-run`, `slate check-updates --skip-remote`, etc.) plus `dryRun` support on `slate_lift_to_flow`, eliminating Windows PowerShell 5.1 inline JSON `--args` quoting friction.
- **Ruff `SIM108`-Clean Compiled Python Branches (`vscode-extension/src/compile/python.ts`, `F-014`):** Non-traced single-assignment branch regions targeting the same output variable(s) now compile to Python ternary expressions (`lhs = thenCall if cond else elseCall`, parenthesizing `(None, None)` for multi-output omitted-else branches) instead of `if`/`else` assignment blocks. *Limitation:* Optional post-compile `ruff format` / `prettier` hooks remain tracked under [Issue #99](https://github.com/range-et/slate/issues/99).
- **Extension Host `llamaHealth` Race Fix (`vscode-extension/src/test/suite/persistence.test.ts`, `F-015`):** Drains queued test messages before interactive `checkLlamaHealth` posts and inspects the latest `llamaHealth` entry (`.filter(...).at(-1)`) so asynchronous passive `ready` broadcasts from the mounting webview cannot flake CI.
- **Flagship Live-Forged Showcase (`examples/telemetry_pipeline/`, `scripts/verify-baseline.sh`):** Built a complete UAV flight telemetry risk & mission analyzer end-to-end via `Stub → Qwen (qwen/qwen3-coder-next, Best-of-2) → Jev (typesafe/jev-1.14) → 5 Composable Flows (nested aero_pressure, branch ternary, bounded foreach sweep) → Compile → 4-Pillar CI + pytest`: 8/8 atoms merged on Attempt 1 in 25.8s for \$0.00614 total (25,547 tokens across 24 requests, 0 wasted tokens, 0 glue atoms, 8/8 flow cases passed).
- **Verification:** Covered by `test/slate_cli_and_mcp_routing.test.ts`, `test/version_updates.test.ts`, `test/flow_regions.test.ts`, `examples/telemetry_pipeline/tests/test_telemetry_pipeline.py`, `vscode-extension/src/test/suite/persistence.test.ts`, and `npm run verify:launch`.

## Not started

- Inline code on nodes.
- Ruff, Basedpyright, targeted pytest validation of candidates.
- Clean-profile VSIX install/update/restart test.
- Automated per-node runtime test loops for C#, C++, and Arduino nodes (port/edit/compile are shipped; test-runner forge execution is Python and TS/JS only).

## Removed

- 2026-11-23: Removed the interactive landing-page explainer (`src/explainer.ts`, `#micro-studio`) and `./harness.html?demo` promo links from `src/index.html`, replacing the page with a matter-of-fact STE specification overview strictly using Monad System tokens and components.

- 2026-11-13 (S-001, Issue #2): Retired and deleted the legacy browser notebook (`legacy/`), its dependencies (`@codemirror/lang-markdown`, `@google/genai`, `d3`, `marked`, `openai`, `uuid`), and scripts (`legacy:dev`, `legacy:build`, `legacy:test`). Moved `calculator` and `tic_tac_toe` examples to `examples/` with direct Python port-compile round-trips. Moved philosophy document to `docs/motivation.md`. Replaced GitHub Pages deployment with a Monad-themed product landing page (`src/index.html`) and live web canvas demo (`harness.html?demo`).

- 2026-10-13 (S-203): the project-v2 source-map mode — `project_v2.ts`,
  `contracts/project-v2.schema.json`, `*.slate.json` custom editor, `## @slate`
  annotation parsing and its syntax grammar, adapter `adoptUnit` /
  `updateAnnotation` / `insertStub`, **Scan Python Workspace**, the legacy
  panel branches, `buildSourceMapNodes`, the legacy demo snapshot, and
  `HarnessSnapshot.mode`. Fixtures `fixture.slate.json` and `sample.py`.

- 2026-10-13: the legacy notebook moved from `src/`, `test/`, `scripts/`,
  `examples/`, and root docs into `legacy/`. The root Vite build now emits
  only `harness.html`, and extension packaging no longer stubs API-key config.
- 2026-10-13: LibCST Python engine (`python-engine/`), the retired
  `worker-protocol-v1` contract, `scripts/verify-phase1.mjs`,
  `scratch/sample_project.json`, and the `setup:python-engine` /
  `test:python-engine` scripts. The TypeScript adapter and its tests cover the
  same behavior; history remains in Git.
- 2026-09-23: legacy notebook commands, custom editor, state bridge, browser
  model UI, and Python worker bootstrap removed from the extension.
