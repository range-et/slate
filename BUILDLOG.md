# Slate Build Log

Chronological engineering log of Slate milestones, architecture shifts, field-run feedback cycles, live benchmark metrics, and verification results.

> **Standing rule:** Append a new entry at the top of this file whenever a feature slice, feedback batch, or release milestone lands (see [AGENTS.md](AGENTS.md)). Keep entries factual with dates, PR/issue links, shipped changes, real metrics/learnings, and verification status.

---

## 2026-12-28 — Release v0.3.3: Economic Two-Tier Alignment, Harness System Prompt, `slate_verify_node` & Worker-Pool Fixes (#117–#121)

- **Release / Version:** `v0.3.3` (PR [#122](https://github.com/range-et/slate/pull/122)) · **Issues:** [#117](https://github.com/range-et/slate/issues/117), [#118](https://github.com/range-et/slate/issues/118), [#119](https://github.com/range-et/slate/issues/119), [#120](https://github.com/range-et/slate/issues/120), [#121](https://github.com/range-et/slate/issues/121)
- **What shipped:**
  - **Built-In Harness System Prompt & Economic Two-Tier Re-alignment (`slate_instructions.ts`, `AGENTS.md`, `README.md`, `docs/SLATE_HARNESS_PLAN.md`, `ci_verifier.ts`, `slate_mcp_server.ts`, `scripts/slate-cli.mjs`):** Upgraded `SLATE_MCP_INSTRUCTIONS` (auto-delivered via MCP `initialize.result.instructions`, `slate://instructions`, `slate-architect-instructions`, and `slate instructions`) into a complete Slate Harness System Prompt with a tool decision guide grounded in token economics (bulk-draft unformed stubs cheaply with Tier-2 workers + cheap small-chunk review; fix broken `<=60`-line nodes directly without rewriting English contracts). Added first-class **`slate_verify_node`** MCP tool (31 tools, `4775` est. schema tokens `< 5500`) and **`slate verify-node`** CLI command (`exit 1` on failure) routing static-rubric (`prose` via `LanguageAdapter.verifyStaticRubric`), structural (`class`/`prelude`/`epilogue`/`type`), non-runtime (`csharp`/`cpp`/`arduino`), and executable (`python`/`typescript`/`javascript`, with `[STRICT_TYPING]` guarded to TypeScript so untyped JS passes) nodes cleanly with zero disk writes on failure, TOCTOU disk-state conflict guards (`state: "conflict"` on concurrent edit or `locked` toggle during async verification), strict `normalizeStubImport` & decorator callee/argument AST validation (`validateNodeDecorators`), per-call `validateCall` override precedence, and `codeHash` sealing + live canvas refresh (`onStubDefined`) on pass. Upgraded `slate_scratchpad` (`imports`/`check`/hoisted imports, trust fail-closed, TOCTOU guard, `onStubDefined`) and removed default `[SCRATCHPAD_OVERRIDE]` warning noise in `ci_verifier.ts` while keeping `scratchpadOverrides` tracking and opt-in `strictNoOverrides` failure intact.
  - **Windows Concurrency & Paired Storage Hardening (#117 — `atomic_fs.ts`, `node_storage.ts`, `forge_jobs.ts`, `batch_forge.ts`, `slate_mcp_server.ts`):** Extended `isRetryableFsError` to cover `UNKNOWN` and `errno === -4094` (including codeless `-4094`), retried both `writeFile` (`open`) and `rename` with exponential backoff in `writeFileAtomic`, added `readFileWithRetry` across `readNodeFromDisk`, `batch_forge.ts`, `forge_jobs.ts`, `slate_mcp_server.ts`, and rollback snapshots, fixed `withFileLock` missing-dir fast-fail guard, serialized `writePairedNodeToDisk` per canonical target key (case-normalized on Windows) with `absCode` rollback on `absJson` write failure, and routed `migrateWorkspaceNodesToPaired`, `ForgeJobManager.persistManifest`, and staged writes through `writeFileAtomic`.
  - **Check Preservation & Accurate Pytest Mocking (#118 — `batch_forge.ts`, `generation.ts`, `python_language_adapter.ts`, `ts_language_adapter.ts`, `slate_mcp_server.ts`, `scripts/slate-cli.mjs`):** Added `preserveCheck` (default `true` on `overwrite: true`, opt-out `false` / `--regenerate-check` which strictly requires regenerated `### Unit Check`), `omitUnitCheck` omitting unit-check instructions/templates when reusing existing `node.check`, unsolicited `### Unit Check` stripping before candidate validation, and accurate isolated harness mocking guidance (`monkeypatch.setattr(sys.modules[<target>.__module__], "<dep>", ...)` / `<ownerClassName>.__module__`, verified end-to-end with real `pytest`).
  - **Surgical Tier-2 Patch-Forge & Stale-Signature Diagnostics (#119 — `batch_forge.ts`, `forge_jobs.ts`, `language_types.ts`, adapters, MCP/CLI):** Added `mode: "patch"` + `patchInstructions` (sending `### Current Implementation` without stubifying, auto-raising the default patch budget to `1600` capped by worker headroom, rejecting `patchInstructions` when `mode !== "patch"` and rejecting `mode: "patch"` + `overwrite: true`), single-target `signature` override with merge-fingerprint preservation, decision-reviewer overridden-signature forwarding, Python `async`/`decorators`/`param.kind`/`param.default` parity enforcement, TS `: {}` return-type preservation (`LanguageAdapter.signatureToStubSource`), and balanced-parenthesis `detectContractSignatureMismatch` pre-forge warnings ignoring prose `def fn(...)` (`LanguageAdapter.buildContractDeclarationPattern`).
  - **Trust-Gated Async Repo Linter Gate (#120 — `forge_linter.ts`, `slate_model.ts`, `slate_folder.ts`, `batch_forge.ts`, `slate_mcp_server.ts`):** Added allowlisted `verification.linter` (`"ruff" | "mypy" | "ruff+mypy"`) executed via async `child_process.spawn` (`shell: false`, timeout, `AbortSignal`, fail-closed on non-zero exit with empty stdout such as missing `python -m ruff`/`mypy`, `os.tmpdir()` mypy cleanup, Windows venv `.exe` / `python -m` resolution, `.bat`/`.cmd` refusal, `_prelude` & target `from __future__` line-1 hoisting, target `node.imports` `line: 0` (`F401`/mypy) reporting vs excluded synthetic dep imports, owned class-frame `E301`/empty-class `pass` handling, `compiledPythonStdinFilename` parity with `compile/python.ts`, Windows drive-letter & target-file `mypy` filtering) wired into `batchForgeWorkspace` retry feedback, `slate_verify_node`, and `slate_scratchpad`.
  - **Accurate Micro-Packet Breakdown & Per-Call `inputBudgetTokens` (#121 — `generation.ts`, `batch_forge.ts`, MCP/CLI):** Added `imports=`, `boilerplate=`, and optional `ownerFrame=`/`patch=` to oversized `PacketError` diagnostics, >60% contract decomposition advisory, boilerplate compaction, and per-call `inputBudgetTokens` (`>= 256`, clamped to context headroom).
  - **Version Alignment (`0.3.3`) & Baseline Gate Fix (`scripts/verify-baseline.sh`):** Bumped `slate-version.json`, `slate/slate.json`, `SLATE_TOOL_VERSION`, MCP `serverInfo.version`, `vscode-extension/package.json`, and `vscode-extension/package-lock.json` to `0.3.3`; moved `vscode-extension` compilation before `npm test` in `scripts/verify-baseline.sh` so Vitest suites invoking compiled CLI/extension code always verify fresh builds.
- **Verification:**
  - Full `npm run verify:launch` green: TypeScript + ESLint (`0` warnings), Vitest **83/83 files / 1,379 tests** (including `test/verify_node_and_direct_edits.test.ts`, `test/atomic_fs_and_concurrency.test.ts`, `test/forge_enhancements_118_121.test.ts`, `test/version_updates.test.ts`, `test/architecture_boundary.test.ts`), Stryker **98.00%**, PII & Secret Scan (`420` files, `0` findings), Vite + extension build, contracts, Python round-trips, Playwright **130/130**, Extension Host **79/79**, and Workbench QA.
- **Limitations / Notes:**
  - Live `ruff`/`mypy` invocation under `verification.linter` requires those executables in `pythonPath`'s environment or on `PATH` (missing binaries fail closed with an actionable diagnostic).

---

## 2026-12-26 — Release v0.3.2: OpenRouter `deepseek/deepseek-v4.1-flash` Default Reviewer, Adversarial Repo Hardening & Branch Hygiene

- **Release / Tag:** `v0.3.2` (PR [#116](https://github.com/range-et/slate/pull/116))
- **What shipped:**
  - **Default Typed Decision Reviewer (`vscode-extension/src/decision_reviewer.ts`, `slate/slate.json`, `test/best_of_n_and_reviewer.test.ts`):** Switched the default optional reviewer to `openrouter` + `deepseek/deepseek-v4.1-flash` (`DEFAULT_DECISION_MODEL`), inferred provider from explicit `endpoint` when `provider` is omitted (preventing loopback breakage when `OPENROUTER_API_KEY` is in `env`), set `openai` defaults (`gpt-4o-mini` + `OPENAI_API_KEY`) and `llama.cpp` default (`local`), raised `StructuredLlmDecisionProvider` `max_tokens` to `512` with `reasoning: { enabled: false }` strictly on OpenRouter, added a 256 KiB response byte cap and markdown code-fence stripping, and updated `slate/slate.json` + regression tests.
  - **Adversarial Whole-Repo Audit Hardening:**
    - Fixed broken YAML header comment, `workflow_dispatch` `run_pii_check` condition, and `env:`-safe `PYTEST_ARGS` array handling in `.github/workflows/slate-ci.yml`.
    - Hardened self-hosted `pii_core.ts` (added `pii/isCardBrandPrefix` covering Visa/Mastercard `22-27`/`51-55`/Amex `34`/`37`/Discover `6011`/`65`, replaced `emailRegex` with linear-time ReDoS-free matching, broadened Unix `file:///` + case-insensitive path & PGP/Stripe/AWS-STS/GitHub secret patterns, fixed `redactPiiMatch` `lastIndexOf('@')`), made `slate_check_pii` fail closed (`exit 2`) on missing/non-directory/flag-swallowing `--workspace`, and included untracked non-ignored files via `git ls-files --cached --others --exclude-standard`.
    - Added `"contract"` fields to all 7 self-hosted `kind: "type"` nodes (plus default `contract = intent` in `slate_define_stub`) so `slate verify --workspace .` passes Pillar 1 Schema cleanly.
    - Hardened MCP/storage security & reliability: `lstat` + realpath symlink guards in `readNodeFromDisk`/`readNodeFromDiskSync`/`syncWorkspaceCodeHashes`/`findNodeFiles`/`findFlowFiles`/`writeJsonFile`/`toolLiftToFlow`, atomic paired writes (`writeFileAtomic`) & `withFileLock` write-error cleanup, `readProjectLibrary` traversal blocking + library signature loading in `toolCompile`/`toolRunFlow`/`toolVerifyFlow`, serialized & dry-run-safe `ensurePairedMigration`, `allowedWorkspaces` forwarded in stdio MCP mode, `strictNoOverrides` on `slate_verify_ci`, fail-closed 3-arg `formatCompiledFiles`, `startBridgeServer` oversized-chunk guard, and timestamp-ordered `createActivityExpiryController`.
    - Untracked the conflicting `vscode-extension/dist` symlink (relying on `sync-dist`), fixed `docs/motivation.md` & `README.md` / `UNIT_TEST_MATRIX.md` drift, and added `--limit`/`--compact`/`--open-notes-only` shorthand flags to `slate find`.
  - **Repository Branch Hygiene & Version Bump (`0.3.2`):** Deleted 15 already-merged stale remote branches and 22 stale local branches; aligned `slate-version.json`, `SLATE_TOOL_VERSION`, MCP `serverInfo.version`, `slate/slate.json`, and `vscode-extension/package.json` (+ `package-lock.json`) to `0.3.2`.
- **Verification:**
  - Verified all `.github/workflows/*.yml` parse cleanly, `npm run verify:pii`, `slate verify --workspace .` Pillar 1 pass, `slate compile --check --workspace examples/flow_demo`, `npm run verify:static`, full Vitest (`80/80`), Stryker, Playwright, Extension Host, Workbench QA, and GitHub Actions CI (`PII & Secret Scan`, `vitest`, `harness-ui`, `Launch gate`).

---

## 2026-12-26 — Release v0.3.1: Self-Hosted PII & Secret Scan CI/CD Gate & Repo Audit

- **Release / Tag:** `v0.3.1`
- **What shipped:**
  - **Self-Hosted PII & Secret Core (`slate/nodes/pii/` → `vscode-extension/src/generated/pii_core.ts`):** Stubbed and forged 9 pure JPL-60 nodes (`PiiFinding` + 8 functions) via Tier-2 (`qwen/qwen3-coder-next` Best-of-2 + `typesafe/jev-1.14` reviewer), and migrated `slate/nodes/` to 1:1 paired `.ts` + `.json` files (updating Stage 1 self-hosting in `test/self_host_staged_gate.test.ts` to use `readNodeFromDisk`).
  - **Workspace Scanner, CLI & GitHub CI/CD Tasks (`vscode-extension/src/pii_scanner.ts`, `vscode-extension/src/cli/slate_check_pii.ts`, `scripts/check-pii.mjs`, `.slate-pii-ignore`, `.github/workflows/test.yml`, `.github/workflows/slate-ci.yml`, `scripts/verify-baseline.sh`):** Scans tracked/workspace text files and PNG `tEXt`/`iTXt`/`zTXt`/`eXIf` metadata chunks for personal emails, US SSNs, US phones (excluding fictional `555-01xx`), Luhn-validated payment cards, machine-local Windows/Unix user paths, private key headers, API tokens, and JWTs — emitting only redacted previews. Added `npm run verify:pii` (wired into `verify-baseline.sh`), a dedicated `pii-check` (`PII & Secret Scan`) job required by `Launch gate` in `.github/workflows/test.yml`, and default-on `run_pii_check` in reusable `.github/workflows/slate-ci.yml`.
  - **Slate Repository Audit & Sanitization:** Audited all tracked files and PNG chunks; sanitized one leaked local worktree path in `test/VERIFICATION.md` (`<worktree-root>`), annotated the synthetic URL-userinfo fixture in `test/usage_ledger.test.ts`, and confirmed 0 PII/secret findings across Slate.
  - **Version Bump (`0.3.1`):** Bumped `slate-version.json` (GitHub Pages `dist/version.json`), `SLATE_TOOL_VERSION`, MCP `serverInfo.version`, `slate/slate.json`, and `vscode-extension/package.json` (+ `package-lock.json`) to `0.3.1`.
- **Verification:**
  - `npm run verify:pii` (`0` findings), `test/pii_scanner.test.ts` (unit, PNG metadata, CLI exit codes/redaction, and live Slate repo scan), `test/self_host_staged_gate.test.ts` (Stage 1 zero-drift across all 9 generated core modules), and full `npm run verify:launch` green.

---

## 2026-12-26 — Release v0.3.0 (Version Manifest, Extension & MCP Alignment)

- **Release / Tag:** `v0.3.0` (bundling PRs [#103](https://github.com/range-et/slate/pull/103), [#105](https://github.com/range-et/slate/pull/105), [#106](https://github.com/range-et/slate/pull/106), [#107](https://github.com/range-et/slate/pull/107), [#108](https://github.com/range-et/slate/pull/108), [#111](https://github.com/range-et/slate/pull/111), [#113](https://github.com/range-et/slate/pull/113))
- **What shipped in this release bump:**
  - Bumped `slate-version.json` (published to GitHub Pages `dist/version.json` so downstream projects running `slate_check_updates` / `slate check-updates` detect `v0.3.0`), `SLATE_TOOL_VERSION`, `slate/slate.json`, and `vscode-extension/package.json` (+ `vscode-extension/package-lock.json`) to **`0.3.0`** (`schemaVersion: 3` unchanged).
  - Wired MCP `initialize` `serverInfo.version` to `SLATE_TOOL_VERSION` (replacing the stale `'0.1.0'` literal) and expanded `test/version_updates.test.ts` to enforce alignment across `slate-version.json`, `SLATE_TOOL_VERSION`, `slate/slate.json`, `vscode-extension/package.json`, `vscode-extension/package-lock.json`, and MCP `initialize`.
  - Highlights rolled up since `v0.2.0`: SemVer 2.0.0 manifest validation (#103), `F-011..F-015` CLI/MCP/compile fixes & `examples/telemetry_pipeline/` showcase (#105), forced 1:1 paired atom files + `codeHash` handshake + `NamedTuple` flows + `compile --check` + `ruff` formatter + `export-tests --with-conftest` + swarm concurrency locks (#106), Linux layout watcher (#107), interactive on-node annotation overlays + `_pendingAnnotations` pickup + authenticated `/activity` agent halo + ~59% MCP schema token reduction (#108), landing/README screenshots (#111), and E2E Fit View settle hardening (#113).
- **Verification:**
  - `npm run verify:launch` green on `chore/release-v0.3.0` (including the expanded version-alignment assertions in `test/version_updates.test.ts` and `test/mcp_server.test.ts`).

---

## 2026-12-24 — Interactive On-Node Annotation Overlays, Live Agent Activity Halo & MCP Token Efficiency Pass

- **PR:** [#108](https://github.com/range-et/slate/pull/108)
- **What shipped:**
  - **On-Node Annotation Overlays (`harness_protocol.ts`, `slate_model.ts`, `src/harness/graph.ts`, `src/harness/main.tsx`, `src/harness/styles.css`, `harness_panel.ts`):** Extended `BoardNote` backwards-compatibly with optional overlay metadata (`mode: 'overlay'`, `author`, `status`, `tag`, `replies`, `createdAt`, `updatedAt`) and three-way ID-based `mergeBoardNotes` in `writeLayout` so concurrent MCP writes never clobber human canvas notes. Added **`C` quick-annotate** (opens an inline composer directly on the selected node, or toggles Annotate Mode banner to click any node), one-click tags (`fix`, `change`, `question`, `keep`, `split`), inline replies & resolve/reopen (`✓`/`↺`) without leaving the canvas, **`O` overlay visibility cycle** (`expanded` → `badges` → `hidden`), and a topbar **`Copy Notes (N)`** compact prompt exporter. Legacy board notes (`mode` unset/`'board'`) stay untouched. Threads render in React Flow's viewport portal layer (outside every card wrapper) at explicit tiers: passive threads above plain cards, the selected card's own or a clicked thread above any selected card, and an open note editor above everything, so class frames never cover their own methods and no card wrapper is ever raised; a keyboard-opened thread takes focus so Tab walks its controls and Escape returns to its badge. All overlay UI state (display mode, Annotate Mode, open editor, open and collapsed threads, pending pin) lives in one pure reducer (`src/harness/overlay_state.ts`) driven by selection, note-count, scope, and command-result events, so Shift-adding to the selection keeps a pending pin, deleting a card's last note closes its thread, and a pin opens its thread only after the saved note arrives; the host echoes a `requestId` on note command results so only the pin's own failure cancels it. Keyboard users keep their place: editors (tag chips included, and always their textbox row via `revealSpans`) and reply inputs scroll their thread and pan the canvas into view when they take focus, focus moves to the thread, badge, or `+ Note` (faded rather than hidden, so it stays focusable and canvas shortcuts stay off) when the focused control closes, and Cmd/Ctrl shortcuts inside a thread act on its text instead of the selected cards. Overlay-aware Fit View honors `prefers-reduced-motion` for animated fits.
  - **Two-Way Agent Pickup & Live Activity Halo (`slate_mcp_server.ts`, `harness_panel.ts`, `slate_instructions.ts`):** Open human annotations automatically piggyback as compact `_pendingAnnotations` on MCP tool responses (prioritizing touched nodes, capped at 12 with overflow count) so the frontier agent picks up mid-session human feedback without extra turns; `slate_place_notes` now supports `replyTo` (marking `addressed`) and batch `resolveIds`. Added authenticated `POST /activity` on the local live bridge so active nodes display a Monad-styled `AGENT · <phase>` halo and topbar indicator while MCP tools run.
  - **MCP Token Efficiency Pass (`slate_mcp_server.ts`):** Deduplicated and slimmed `RAW_MCP_TOOLS` schemas across all 30 tools down to **18,112 bytes (~4,528 est. tokens, ~59% reduction)** while keeping full JSON Schema property validity (`stubs.items.properties`, nullable `attachedTo`), switched MCP tool responses from pretty-printed to compact single-line JSON (~25–35% response token savings), added strict `limit` validation, `compact`, and `openNotesOnly` to `slate_find`, and added per-session `mcp` payload token telemetry (including failed/unknown calls) to `slate_usage` without touching Tier-2 `byOperation`.
- **Verification:**
  - `npm run verify:launch` green (TypeScript + ESLint 0 warnings, Vitest **79/79 files / 1,338 tests** including `test/annotation_overlay_and_efficiency.test.ts` and `test/overlay_state.test.ts`, Stryker **98.00%** mutation score over `palette.ts` and `overlay_state.ts` (the surviving `overlay_state.ts` mutants are equivalent), Vite build, extension compile, contracts, Python round-trips, Playwright **130/130** including dark/light `@axe-core/playwright` and `prefers-reduced-motion`, Extension Host **79/79** including overlay `noteCreate`/`noteReply`/`noteStatus`/`noteDelete` persistence and authenticated `/activity` live bridge assertions, Workbench QA).
- **Landing page:** `01 / Interface` on GitHub Pages and the README show two new screenshots, on-card note threads (`src/assets/slate-note-threads.png`) and the live agent halo in badges mode (`src/assets/slate-agent-activity.png`), captured from the harness demo at 2720×1600.
- **Limitations:** Stryker mutates only `palette.ts` and `overlay_state.ts`; extending mutation scope to the other files this PR changed is tracked in [#109](https://github.com/range-et/slate/issues/109).

---

## 2026-12-20 — Forced 1:1 Paired Atom Files, `codeHash` Handshake, `NamedTuple` Flows, `ruff` Formatter, `compile --check`, Pytest Hook & Swarm Concurrency

- **PR:** [#106](https://github.com/range-et/slate/pull/106)
- **What shipped:**
  - **1:1 Paired Atom Files & `codeHash` Handshake (`node_storage.ts`, `slate_model.ts`, `slate_folder.ts`, `slate_folder_host.ts`, `slate_mcp_server.ts`, `batch_forge.ts`, `ci_verifier.ts`, `port_compile_host.ts`):** Canonical node storage across all 7 languages (`python -> .py`, `typescript -> .ts`, `javascript -> .js`, `csharp -> .cs`, `cpp -> .cpp`, `arduino -> .ino`, `prose -> .md`) splits raw source code into `<id>.<ext>` paired with `<id>.json` metadata (`codeFile` + `codeHash: "sha256:..."`). Leading single-line top-level imports in paired code files are automatically extracted/merged (multiline parenthesized imports left untouched), out-of-band edits break the `codeHash` handshake and immediately force `verification.state = 'stale'` (rejected by strict CI until re-verified / `slate sync-hashes`), orphan source files under `slate/nodes/` are rejected by CI (`[ORPHAN_NODE_SOURCE]`), canvas/lift node deletions clean up both paired files, native Undo tracks both `.json` and `<id>.<ext>` document versions, and legacy inline-code repos auto-migrate on trusted workspace boot with realpath + symlink rejection (plus `slate migrate-nodes` and `slate sync-hashes` CLI/MCP commands).
  - **`NamedTuple` Multi-Output Python Flows (`flow.ts`, `compile/python.ts`, `ci_verifier.ts`):** Multi-output flows emit collision-safe `class <FlowName>Result(NamedTuple):` return types supporting both positional unpacking (`a, b = flow(...)`) and named attribute access (`res.field`), reserving prelude bindings, flow inputs, callee import bindings, and actual emitted class names across sibling flows in both the compiler and Pillar 3 parity checks.
  - **Authoring & CI Ergonomics (`compile_formatter.ts`, `contract_tests.ts`, `slate_verify_ci.ts`, `scripts/verify-contracts.mjs`, `scripts/slate-cli.mjs`):** Added `slate compile --check` (fast exit-`1` staleness gate), optional trust-gated `compile.formatter: "ruff"` in `slate.json` shared across `slate_compile`, VS Code `compileSlateFolder`, `slate_verify_ci`, and `scripts/verify-contracts.mjs` (`--trust-workspace`) for zero-drift `ruff format src/`, content-based `slate export-tests --with-conftest` pytest auto-compile hook, and `slate verify --ci` flag parity.
  - **3-Tier Swarm Concurrency & Graduation Workflow (`atomic_fs.ts`, `slate_mcp_server.ts`, `slate_instructions.ts`):** Added atomic temp-file-and-rename writes + bounded exclusive lockfile retry (`withFileLock`) with delta-based position/deletion merging on `slate/layout.json` so parallel Tier-1 sub-architects (e.g. Neon → Helium → `ForgeWorkerPool` on Qwen3-Coder-Next / DeepSeek) never clobber shared workspace state, and codified the `scripts/` → `slate/` Graduation Workflow in the Frontier Architect instructions.
- **Verification:**
  - Local `npm run verify:launch` green (TypeScript + ESLint 0 warnings, 77/77 Vitest suites / 1,289 tests including `test/ergonomics_slice1_2.test.ts` and `test/paired_node_storage.test.ts`, Stryker 100.00% mutation score, Playwright webview, Extension Host 77/77, Workbench QA).
  - `npm run benchmark:suite` green (`sci_calc` 9/9 PASS, `sudoku_app` 9/9 PASS, `tic_tac_toe_app` 5/5 PASS; 0 Frontier LOC, 0 baseline regressions).
  - GitHub Actions `vitest` + `Greptile Review` (0 unresolved threads) + `Greptile Security` (all findings resolved) approved.

---

## 2026-12-17 — v0.2.0 Field Feedback (`F-011..F-015`) & Live-Forged `telemetry_pipeline` Showcase

- **PR / Issues:** [#105](https://github.com/range-et/slate/pull/105) (`fc87d42`), Closes [#104](https://github.com/range-et/slate/issues/104)
- **What shipped:**
  - **CLI Load Diagnostics (`F-011`):** `scripts/slate-cli.mjs` resolves `REPO_ROOT` through symlinks (`fs.realpathSync`), checks `fs.existsSync(absPath)` before blaming a missing build artifact, and surfaces actual nested `MODULE_NOT_FOUND` (`requireStack`) or runtime initialization errors.
  - **Untrusted Official Version Check (`F-012`):** `slate_check_updates` permits read-only `GET` to the hardcoded official `https://range-et.github.io/slate/version.json` URL without `--trust-workspace` (zero workspace data/credentials sent), while keeping custom `versionManifestUrl` overrides, code execution, and LLM endpoints strictly trust-gated.
  - **PowerShell-Friendly CLI Shorthand (`F-013`):** Added `translateCommandArgs` for positional args & typed flags (`verify-flow <flow>`, `run-flow <flow> --inputs ...`, `lift <nodeId> --dry-run`, `find <query>`, `compile --dry-run --modules ...`, `forge [nodeIds...] --all-stubs`, `layout --dry-run`, `check-updates --skip-remote`), plus `dryRun` on `slate_lift_to_flow`, rejecting option-swallowing missing values and preserving legacy `--verbose` forwarding.
  - **Ruff `SIM108`-Clean Python Branches (`F-014`):** `compile/python.ts` compiles non-traced single-assignment branch regions to Python ternary expressions (`lhs = thenCall if cond else elseCall`, parenthesizing `(None, None)` for multi-output omitted-else branches).
  - **Extension Host CI Race Fix (`F-015`):** `persistence.test.ts` drains `testMessages` before interactive `checkLlamaHealth` posts and inspects `.filter(...).at(-1)` so async webview `ready` broadcasts cannot flake CI.
  - **Flagship Live Showcase (`examples/telemetry_pipeline/`):** Built a UAV flight telemetry risk & mission analyzer end-to-end (8 pure JPL-60 atoms + 5 composable flows including nested `aero_pressure`, `branch` ternary, and bounded `foreach` sweep), gated in `scripts/verify-baseline.sh`.
- **Live Offload Metrics (`examples/telemetry_pipeline/`):**
  - `qwen/qwen3-coder-next` (Tier-2 Forge, Best-of-2): 16 requests, 15,181 tokens, **\$0.00575**
  - `typesafe/jev-1.14` (Typed Decision Reviewer): 8 requests, 10,366 tokens, **\$0.00039**
  - **Total:** 24 requests, 25,547 tokens, **\$0.00614**, **25.8s** wall-clock, **8/8 atoms merged on Attempt 1** (`wastedTokens: 0`, 0 glue atoms, 8/8 flow cases passed, 4/4 CI pillars passed).
- **Verification:** Local `npm run verify:launch` green (all Vitest, Stryker mutation, Playwright 125/125, Extension Host 77/77, Workbench QA) + GitHub Actions `Launch gate` & Greptile Review/Security approved.

---

## 2026-12-17 — Master Version Manifest, `slateToolVersion` Pinning & `slate_check_updates` (v0.2.0)

- **PRs:** [#102](https://github.com/range-et/slate/pull/102) (`fc460af`), [#103](https://github.com/range-et/slate/pull/103) (`40e719d`)
- **What shipped:**
  - Published `slate-version.json` → GitHub Pages `dist/version.json` (`0.2.0`, `schemaVersion: 3`).
  - Added `slateToolVersion` pinning in `slate/slate.json`, Slate-forged `version_core.ts`, and `slate_check_updates` (`slate check-updates` / `doctor`) with strict Zod SemVer 2.0.0 validation, HTTPS enforcement, 64KB byte cap, and HTTP 500/timeout handling.
- **Verification:** `test/version_updates.test.ts` + full CI Launch gate.

---

## 2026-12-17 — Flows-First MCP/CLI, Governed Code Scratchpad, Flow Lifting & 3-App Benchmark Suite

- **PR / Issues:** [#101](https://github.com/range-et/slate/pull/101) (`018d226`), Closes [#95](https://github.com/range-et/slate/issues/95), [#96](https://github.com/range-et/slate/issues/96), [#97](https://github.com/range-et/slate/issues/97), [#98](https://github.com/range-et/slate/issues/98)
- **What shipped:**
  - **Slice 1 (#95):** Built-in Frontier Architect System Prompt via MCP (`initialize.instructions`, `slate://instructions`, `slate-architect-instructions`), per-call `workspace` allowlisted routing on all MCP tools, and unified `slate` CLI (`scripts/slate-cli.mjs`, `bin.slate`).
  - **Slice 2 (#96):** First-class Flows parity in MCP (`slate_run_flow`, `slate_verify_flow`, flow `cases`, `regions`, and `runFlows` in `slate_verify_ci`).
  - **Slice 3 (#97):** Governed Code Scratchpad (`slate_scratchpad` + Slate-forged `scratchpad_core.ts`) for direct node overrides with provenance and sandbox files.
  - **Slice 4 (#98):** Composition Lint (`slate_audit_composition` + `composition_audit_core.ts`) and deterministic straight-line Flow Lifting (`slate_lift_to_flow`).
  - **Benchmark Harness (#100 groundwork):** 3-app benchmark specs/baselines (`sci_calc`, `sudoku`, `tic_tac_toe`) and `benchmark_compare_core.ts`.
- **Verification:** Full `npm run verify:launch` green.

---

## 2026-12-13 — HAWA-CFD Orchestration Friction Fixes, Headless Auto-Layout & Blind Test-Forge

- **PR / Issues:** [#93](https://github.com/range-et/slate/pull/93) (`537a53c`), Closes [#90](https://github.com/range-et/slate/issues/90), [#91](https://github.com/range-et/slate/issues/91), [#92](https://github.com/range-et/slate/issues/92); [#94](https://github.com/range-et/slate/issues/94) (`ad61595`)
- **What shipped:**
  - `F-001..F-010b` from real 11-issue HAWA-CFD run: `--no-dependencies` VSIX packaging, actionable stub case AST diagnostics, UTF-8 BOM stripping on `--args-file`, Pydantic/NumPy prompt guardrails, OpenRouter `/api/alpha/decisions` `"noul"` Jev parsing + surfaced `reviewError`, incremental/idempotent `slate_compile` (`modules`/`nodeIds` + byte-identical skip).
  - Headless `slate_auto_layout` + full `inputSchema` in `--list-tools`.
  - Deterministic `slate_export_contract_tests` and isolated stub-only blind `slate_forge_tests`.
- **Verification:** `test/orchestration_friction_and_tests.test.ts`, live OpenRouter Jev probe, and `npm run verify:launch`.

---

## 2026-12-12 to 2026-12-13 — Multi-Endpoint Pool, Async Staged Jobs, Best-of-N, Jev Reviewer & Staged Self-Hosting

- **PRs / Issues:** [#86](https://github.com/range-et/slate/pull/86) (`257c616`), [#87](https://github.com/range-et/slate/pull/87) (`cd3dc9a`), [#88](https://github.com/range-et/slate/pull/88) (`dab6a55`), [#89](https://github.com/range-et/slate/pull/89) (`ee4c31c`); Issues [#16](https://github.com/range-et/slate/issues/16), [#68](https://github.com/range-et/slate/issues/68), [#80](https://github.com/range-et/slate/issues/80)–[#85](https://github.com/range-et/slate/issues/85)
- **What shipped:**
  - Horizontal `elkjs` auto-arrange (`layout_core.ts`), per-project token usage ledger (`usage_core.ts`, `slate_usage`, Usage panel).
  - Multi-endpoint `ForgeWorkerPool` (`forge_pool_core.ts`) and async staged forge jobs (`slate_forge_submit` / `status` / `results` / `cancel`).
  - Best-of-N deterministic candidate selection (`forge_policy_core.ts`) and optional Jev-style typed decision reviewer (`decision_reviewer.ts`).
  - Hardened stub decorator validation (`#68`) and 4-stage `S-901` self-hosting gate (`#16`).

---

## 2026-12-04 to 2026-12-09 — Language-Agnostic Core, Graph Analytics, Monad Monochrome UI & TS Class-as-Frame

- **PRs / Issues:** [#67](https://github.com/range-et/slate/pull/67) (`9455607`), [#69](https://github.com/range-et/slate/pull/69) (`ee16a94`), [#76](https://github.com/range-et/slate/pull/76) (`c226ff9`), [#77](https://github.com/range-et/slate/pull/77) (`c08d1e4`), [#78](https://github.com/range-et/slate/pull/78) (`29c5ab5`–`b7dd5a0`), [#79](https://github.com/range-et/slate/pull/79) (`2682f9f`–`2447966`)
- **What shipped:**
  - Language-agnostic core engine & rich `LanguageAdapter` contract (`#70`).
  - TypeScript Class-as-Frame, `kind: "type"` nodes, declaration merging, and ESM verification (`#69`).
  - Graph analytics (`slate_blast_radius`, `slate_hotspots`), LCOM4/CBO cohesion metrics, fingerprinted CI baseline diff (`--baseline`), Map Mermaid/SVG diagrams, and user-private incremental content-hash cache (`#71–#75`).
  - Monad monochrome design-token migration with zero-violation dual-theme `axe` WCAG accessibility scans.

---

## 2026-11-22 to 2026-11-27 — Control-Flow Regions, Prose Mode, Security Audit, 4-Pillar CI & Two-Tier Hardening

- **PRs / Issues:** [#49](https://github.com/range-et/slate/pull/49) (`085e9d0`), [#50](https://github.com/range-et/slate/pull/50) (`ae4f045`), [#51](https://github.com/range-et/slate/pull/51)–[#57](https://github.com/range-et/slate/pull/57), [#59](https://github.com/range-et/slate/pull/59) (`be1731c`), [#60](https://github.com/range-et/slate/pull/60) (`658eb46`)
- **What shipped:**
  - Explicit control-flow regions (`branch`, `foreach`, `repeat`) and Prose Mode (`language: "prose"`, `.md`/`.tex` compile).
  - Multi-language adapters (Python, TS/JS, C#, C++/Arduino), LLM batch forge, and Stage 1 TS self-hosting.
  - Resolved 13 P0 security & data-integrity audit findings across trust, SSRF, path traversal, races, and importers (`#58`).
  - OpenRouter Qwen3 preset, 4-pillar CI gate (`slate_verify_ci`), PyTorch verification, Class-as-Frame architecture, and Monad STE landing page rewrite.

---

## 2026-10-13 to 2026-11-13 — Foundation Phases 0–7 (Canvas, Port/Compile, Flows, Two-Tier Micro-Packets)

- **Summary:** Retired legacy LibCST/notebook engine; established per-node JSON `slate/` folder format, XYFlow harness webview, Python port/describe/compile round-trips (`calculator`, `tic_tac_toe`, `flow_demo`), typed Flows + Ctrl+G extraction, JPL-60 Grasshopper mental model, occurrence-aware `<=600`-token micro-packets (`S-700`), and scratch-verified candidates with bounded 3-revision loop (`S-701`).
- See detailed early phase handoff notes in [docs/BUILD_PLAN.md](docs/BUILD_PLAN.md#phase-log).
