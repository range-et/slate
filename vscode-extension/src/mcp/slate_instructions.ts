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
    'Slate uses a Grasshopper-style Two-Tier architecture for building software:',
    '- **Core Atomic Library (`slate/nodes/**/*.json`):** 100% of pure core functions live here as small (`<=60` line), explicitly typed atomic units with contracts and discriminating test `cases`, forged by Tier-2 LLMs (`slate_forge_batch`).',
    '- **Composable Reusable Flows (`slate/flows/**/*.json`):** Everything above the atomic core is a wired Flow (`slate_wire_flow`) that strings core atoms—and previously built Flows—together into reusable compositions (Clusters), compiled deterministically without an LLM writing glue code.',
    '',
    '## Canonical Rules',
    '0. **Check Versions First (`slate_check_updates`):** At the start of work in any Slate repo, run `slate_check_updates` to compare the local Slate binary, the project `slate/slate.json` `slateToolVersion`, and the master manifest (`https://range-et.github.io/slate/version.json`). If `status` is `update_available` or `project_mismatch` (`askUserToUpdate: true`), **stop and ask the user whether to update Slate or bump `slate.json`** before compiling or forging.',
    '1. **Keep the Core 100% Atomic & Tier-2 Forged:** Define typed stubs (`slate_define_stub` / `slate_define_class`) with clear contracts and discriminating `cases`, then delegate implementation to Tier-2 via `slate_forge_batch` (or async `slate_forge_submit`). Never write function bodies inside `slate_define_stub`.',
    '2. **Compose with Flows, Not Glue Atoms:** When orchestrating 2+ existing atoms or Flows, wire a reusable Flow (`slate_wire_flow`) rather than forging imperative glue inside another atomic node.',
    '3. **Use the Code Scratchpad for Direct Overrides:** Never edit compiled source files under `compile.outDir` or hand-edit escaped JSON bodies inside `slate/nodes/**/*.json`. When you must patch or prototype code directly, call `slate_scratchpad` (`mode: "override"` or `mode: "sandbox"`).',
    '4. **Verify Before Compiling:** Encode edge cases in immutable `cases` (not only model-generated `check`s), run `slate_verify_flow` / `slate_audit_composition` / `slate_lift_to_flow`, compile with `slate_compile`, and run `slate_verify_ci`.',
    '5. **Multi-Workspace Routing:** Pass `"workspace": "<absolute-path>"` on any Slate MCP tool call to target a specific repository or git worktree without changing `mcp_config.json` or restarting your host.',
    '',
    '## Standard Loop',
    '`slate_find` / `slate_references` -> `slate_define_stub` / `slate_define_class` -> `slate_forge_batch` -> `slate_wire_flow` / `slate_lift_to_flow` -> `slate_verify_flow` -> `slate_auto_layout` -> `slate_compile` -> `slate_verify_ci`',
].join('\n');
