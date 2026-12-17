# Telemetry Pipeline — Flagship Live Slate v0.2.0 Showcase

An aerospace / UAV flight telemetry risk analyzer built end-to-end with Slate's **Grasshopper architecture**:
- **8 pure, typed, JPL-60 atomic units** (`slate/nodes/`) across 4 modules (`sensors`, `scoring`, `actions`, `summary`) — **100% live-forged** by Tier-2 **Qwen (`qwen/qwen3-coder-next`)** with Best-of-2 selection and calibrated **Jev (`typesafe/jev-1.14`)** decision reviews.
- **5 composable Flows** (`slate/flows/`) with zero hand-written glue code:
  - `aero_pressure` — nested Cluster flow (`compute_air_density` -> `compute_dynamic_pressure`)
  - `abort_branch` / `nominal_branch` — typed directive formatting sub-flows
  - `analyze_frame` — reuses `aero_pressure` and routes through a **`branch` region** compiled to Ruff `SIM108`-clean Python ternary syntax
  - `main` — sweeps an airspeed burst through a bounded **`foreach` region** (`maxIterations: 256`) and aggregates the final mission report

## Live Tier-2 Offload Report (2026-12-17)

Forged live via `node scripts/slate-cli.mjs forge --all-stubs --verbose --workspace examples/telemetry_pipeline --trust-workspace`:

| Model / Role | Requests | Prompt Tokens | Completion Tokens | Total Tokens | Cost (USD) |
| --- | ---: | ---: | ---: | ---: | ---: |
| `qwen/qwen3-coder-next` (Tier-2 Forge, Best-of-2) | 16 | 9,410 | 5,771 | 15,181 | \$0.00575 |
| `typesafe/jev-1.14` (Typed Decision Reviewer) | 8 | 9,358 | 1,008 | 10,366 | \$0.00039 |
| **Total** | **24** | **18,768** | **6,779** | **25,547** | **\$0.00614** |

- **Wall-clock time:** 25.8 seconds (concurrency 6)
- **First-attempt merge rate:** **8 / 8 atoms (100%)** — Best-of-2 automatically selected passing candidates when 1 of 2 candidates hit a pytest error on `format_abort_directive` and `format_nominal_directive`, eliminating retry rounds (`wastedTokens: 0`).
- **Flow verification:** **8 / 8 flow cases passed** across all 5 flows (`slate verify-flow`).
- **4-Pillar Slate CI:** **4 / 4 passed** (`Schema`, `Stub`, `Code`, `Test`).

## Reproduce / Inspect

```bash
# Check Slate tool vs project version (no --trust-workspace required for official manifest)
node scripts/slate-cli.mjs check-updates --workspace examples/telemetry_pipeline

# Verify a single flow or all flows using shorthand positional CLI syntax
node scripts/slate-cli.mjs verify-flow analyze_frame --workspace examples/telemetry_pipeline --trust-workspace
node scripts/slate-cli.mjs verify-flow --workspace examples/telemetry_pipeline --trust-workspace

# Recompile deterministically & run 4-pillar CI + pytest
node scripts/slate-cli.mjs compile --workspace examples/telemetry_pipeline
node scripts/slate-cli.mjs verify --workspace examples/telemetry_pipeline
pytest examples/telemetry_pipeline/tests
```
