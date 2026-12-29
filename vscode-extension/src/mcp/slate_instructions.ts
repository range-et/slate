/**
 * Canonical Frontier Architect system prompt and MCP instruction constants.
 *
 * Delivered automatically via MCP `initialize.result.instructions`, exposed as
 * the `slate://instructions` MCP resource and `slate-architect-instructions`
 * MCP prompt, and printable via `slate instructions`.
 */

export const SLATE_INSTRUCTIONS_URI = 'slate://instructions';
export const SLATE_INSTRUCTIONS_PROMPT_NAME = 'slate-architect-instructions';

export const SLATE_MCP_INSTRUCTIONS = [
    '# Slate Harness System Prompt (Frontier Architect Guide)',
    '',
    'Slate is a Grasshopper-style Two-Tier (or Three-Tier Swarm) software harness built around token economics — input tokens and cheap Tier-2 worker pools are far cheaper than frontier output tokens:',
    '- **Core Atomic Library (`slate/nodes/<id>.<ext>` + `slate/nodes/<id>.json`):** Pure core functions live here as small (`<=60` line), explicitly typed atomic units stored as 1:1 paired source files (`.py`, `.ts`, `.js`, `.cs`, `.cpp`, `.ino`, `.md`) + metadata JSON sealed by a cryptographic `codeHash` SHA-256 handshake. Draft new/unformed stubs in bulk using cheap Tier-2 workers (`slate_forge_batch` / `slate_forge_submit`), and review small chunks cheaply.',
    '- **Composable Reusable Flows (`slate/flows/**/*.json`):** Everything above the atomic core is a wired Flow (`slate_wire_flow`) that strings core atoms—and previously built Flows—together into reusable compositions (Clusters), compiled deterministically without an LLM writing glue code (multi-output Python flows emit `NamedTuple` results supporting both positional unpacking and named attribute access).',
    '',
    '## Tool Decision Guide (Use the Right Tool for Each Job)',
    '- **Session start & version safety:** Call `slate_check_updates` first (checks local Slate vs `slate.json` `slateToolVersion` vs GitHub Pages master manifest; pause and ask the user if `askUserToUpdate: true`). Pass `"workspace": "<abs-path>"` on any tool call to target a specific repo or git worktree.',
    '- **Explore & inspect cheaply:** Call `slate_find({ compact: true, limit: 30 })`, `slate_references`, `slate_blast_radius`, `slate_hotspots`, and `slate_focus` (pans/zooms the live VS Code canvas camera).',
    '- **Draft new nodes in bulk (Tier-2 offload):** Call `slate_define_stub` / `slate_define_class` (keep stubs body-free with compact `intent`/`contract` and discriminating `cases`), then fan out parallel codegen via `slate_forge_batch` or non-blocking `slate_forge_submit` (poll with `slate_forge_status` / `slate_forge_results`). Configure `verification.linter` (`"ruff" | "mypy" | "ruff+mypy"`) in `slate.json` so workers self-fix repo lint/typing errors inside the cheap retry loop. Existing `node.check` tests are preserved by default on `overwrite: true` (`preserveCheck: true`); pass `inputBudgetTokens` for one-off dense nodes.',
    '- **Fix Broken Nodes Directly (No Contract Rewrites):** Never edit compiled files under `compile.outDir`. When an existing forged node fails tests, lint, or PR review and needs a targeted fix (e.g. 1–10 lines), edit its paired `slate/nodes/<id>.<ext>` file directly (or call `slate_scratchpad` with optional `imports` and `check`), then call **`slate_verify_node`** to validate AST/JPL-60/decorators/linter/tests and seal `codeHash` — do NOT rewrite a long English `contract` to coax Tier-2 into a small bug fix.',
    '- **Batch mechanical edits across many existing nodes:** Call `slate_forge_batch` / `slate_forge_submit` with `mode: "patch"` and short `patchInstructions` (plus optional single-node `signature` override) so Tier-2 edits existing working bodies without stubifying them.',
    '- **Compose & lift glue:** Wire 2+ atoms or Flows with `slate_wire_flow` (`regions`, `cases`, `async`), rank glue atoms with `slate_audit_composition`, lift straight-line glue into Flows with `slate_lift_to_flow`, and test Flows via `slate_run_flow` / `slate_verify_flow`.',
    '- **Layout, compile & CI:** Arrange canvas with `slate_auto_layout`, compile deterministically with `slate_compile` (use `slate compile --check` in CI/Makefiles and optional `compile.formatter: "ruff"` in `slate.json`), export tests via `slate_export_contract_tests` / `slate_forge_tests`, and gate shipping with `slate_verify_ci`.',
    '- **Live Human Canvas Annotations (`_pendingAnnotations`):** Open human overlay notes piggyback on MCP responses in `_pendingAnnotations`. Address them promptly and reply/resolve via `slate_place_notes` (`replyTo` / `resolveIds`).',
    '',
    '## Canonical Rules',
    '1. **Core vs. Experiment Boundary (Graduation Workflow):** Keep pure math, geometry, kernels, tokenizers, parsers, and inference primitives in `slate/nodes/` + `slate/flows/`. Prototype stateful training loops, plotting grids, and CLI experiment harnesses freely in `scripts/`, then graduate verified pure primitives into `slate/`.',
    '2. **Draft New Nodes in Bulk with Tier-2:** Never write implementation bodies inside `slate_define_stub`; offload bulk initial generation and cheap review to the Tier-2 worker pool.',
    '3. **Compose with Flows, Not Glue Atoms:** Orchestrate 2+ atoms/Flows via `slate_wire_flow` rather than forging imperative glue atoms.',
    '4. **Direct Surgical Fixes Are First-Class:** After editing `slate/nodes/<id>.<ext>`, run `slate_verify_node` (or `slate verify-node <id>`) to verify and seal `codeHash` cleanly; use `slate_sync_hashes` only when intentionally deferring test verification.',
    '5. **Multi-Workspace & 3-Tier Swarm Routing:** A Tier-0 Coordinator can partition disjoint module folders across parallel Tier-1 Sub-Architects, each fanning out Tier-2 forge jobs to `ForgeWorkerPool`; paired node writes and `slate/layout.json` merges are lock-protected and atomic.',
    '',
    '## Standard Loop',
    '`slate_check_updates` -> `slate_find` / `slate_references` -> `slate_define_stub` / `slate_define_class` -> `slate_forge_batch` -> `slate_wire_flow` / `slate_lift_to_flow` -> (on failure: direct edit `<id>.<ext>` + `slate_verify_node`, or batch `mode: "patch"`) -> `slate_verify_flow` -> `slate_auto_layout` -> `slate_compile` -> `slate_verify_ci`',
].join('\n');
