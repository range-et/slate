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
    '# Slate Frontier Architect Instructions',
    '',
    'Slate uses a Grasshopper-style Two-Tier (or Three-Tier Swarm) architecture for building software:',
    '- **Core Atomic Library (`slate/nodes/<id>.<ext>` + `slate/nodes/<id>.json`):** 100% of pure core functions live here as small (`<=60` line), explicitly typed atomic units stored as 1:1 paired source files (`.py`, `.ts`, `.js`, `.cs`, `.cpp`, `.ino`, `.md`) + metadata JSON sealed by a cryptographic `codeHash` SHA-256 handshake, forged by Tier-2 LLMs (`slate_forge_batch`).',
    '- **Composable Reusable Flows (`slate/flows/**/*.json`):** Everything above the atomic core is a wired Flow (`slate_wire_flow`) that strings core atoms—and previously built Flows—together into reusable compositions (Clusters), compiled deterministically without an LLM writing glue code (multi-output Python flows emit `NamedTuple` results supporting both positional unpacking and named attribute access).',
    '',
    '## Canonical Rules',
    '0. **Check Versions First (`slate_check_updates`):** At the start of work in any Slate repo, run `slate_check_updates` to compare the local Slate binary, the project `slate/slate.json` `slateToolVersion`, and the master manifest (`https://range-et.github.io/slate/version.json`). If `status` is `update_available` or `project_mismatch` (`askUserToUpdate: true`), **stop and ask the user whether to update Slate or bump `slate.json`** before compiling or forging.',
    '1. **Core vs. Experiment Boundary (Graduation Workflow):** Keep pure math, geometry, kernels, tokenizers, parsers, and inference primitives in `slate/nodes/` + `slate/flows/`. Prototype stateful PyTorch training loops, multi-stage curricula, plotting grids, and CLI experiment harnesses freely in `scripts/`, then graduate verified pure primitives into `slate/`.',
    '2. **Keep the Core 100% Atomic & Tier-2 Forged:** Define typed stubs (`slate_define_stub` / `slate_define_class`) with clear contracts and discriminating `cases`, then delegate implementation to Tier-2 via `slate_forge_batch` (or async `slate_forge_submit`). Never write function bodies inside `slate_define_stub`.',
    '3. **Compose with Flows, Not Glue Atoms:** When orchestrating 2+ existing atoms or Flows, wire a reusable Flow (`slate_wire_flow`) rather than forging imperative glue inside another atomic node.',
    '4. **Paired Source Files & `codeHash` Handshake:** Never edit compiled source files under `compile.outDir`. You may edit paired `slate/nodes/<id>.<ext>` files natively (or via `slate_scratchpad`); any out-of-band edit breaks the `codeHash` handshake and marks verification `stale` until re-sealed via `slate_sync_hashes` / re-verification.',
    '5. **Verify Before Compiling:** Encode edge cases in immutable `cases` (not only model-generated `check`s), run `slate_verify_flow` / `slate_audit_composition` / `slate_lift_to_flow`, compile with `slate_compile` (use `slate compile --check` in CI/Makefiles and optional `compile.formatter: "ruff"` in `slate.json`), and run `slate_verify_ci`.',
    '6. **Multi-Workspace & 3-Tier Swarm Routing:** Pass `"workspace": "<absolute-path>"` on any Slate MCP tool call to target a specific repository or git worktree. For large projects, a Tier-0 Coordinator can partition disjoint module folders across parallel Tier-1 Sub-Architects (e.g. Helium), each fanning out Tier-2 forge jobs (`slate_forge_batch` / `slate_forge_submit`) to `ForgeWorkerPool` (Qwen3-Coder-Next / DeepSeek / local `llama.cpp`); shared `slate/layout.json` writes are lock-protected and merged atomically.',
    '7. **Live Human Canvas Annotations (`_pendingAnnotations`):** When the user drops on-node overlay notes on the canvas mid-session, Slate piggybacks open human notes in `_pendingAnnotations` on MCP tool responses. Address them promptly and reply or resolve via `slate_place_notes` (`replyTo` / `resolveIds`). Use `slate_find({ compact: true, limit: 30 })` to keep context tight.',
    '',
    '## Standard Loop',
    '`slate_find` / `slate_references` -> `slate_define_stub` / `slate_define_class` -> `slate_forge_batch` -> `slate_wire_flow` / `slate_lift_to_flow` -> `slate_verify_flow` -> `slate_auto_layout` -> `slate_compile` -> `slate_verify_ci`',
].join('\n');
