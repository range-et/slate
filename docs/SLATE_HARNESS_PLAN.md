# Slate Plan — a node canvas for composing Python (and Prose)

Status: active — revised 2026-11-11 (Phases 0–4 shipped; architecture and
critical path updated for the Two-Tier AI Division of Labor, JPL-60 atomic
component library, and Usability-First Python → Prose Mode sequence).
Replaces the 2026-09-23 "source-first harness" plan. Shipped work is in
[features.md](../features.md); tasks are in [GitHub Issues](https://github.com/range-et/slate/issues).

## North star

**Grasshopper where you forge the atomic components as you build the software.**
One large canvas per project where atomic library units have typed ports, wires
carry values, and you compose freely — the way Grasshopper, Blender
Geometry/Shader Nodes, or Unreal Blueprints feel:

- **Atomic Library Units (`slate/nodes/**/*.json`):** The per-project component
  library — the *only* place where raw code (or atomic text-transform operators
  in Prose mode) lives. Strictly bounded by **JPL-60** (a relaxed NASA JPL Rule
  of 10: `≤60` lines per function node, explicit parameter and return type
  annotations, bounded control flow, `Pydantic` contract validation, `pytest`
  checks, and `mutmut` mutation testing). Once verified, atomic units live in
  the project's Node Library as trusted, reusable building blocks.
- **Compositions / Flows (`slate/flows/**/*.json`):** Everything above the
  60-line atomic level is a Flow — a wired graph of atomic library instances
  that compiles deterministically (`flowToNode`) without any LLM writing glue
  code.

### Two-Tier AI Division of Labor

Instead of a blanket "no cloud anywhere" rule or banning frontier/human edits,
Slate aligns work with **token economics**:

1. **Tier 1 — Frontier Architect (via the Slate MCP Server):**
   Connects any frontier model (Claude, Gemini, Antigravity) to the live Slate
   workspace to co-architect with the user:
   - Search and inspect the graph (`slate_find`) and place spatial notes
     (`slate_place_notes`).
   - Control the live canvas camera (`slate_focus`) to pan/zoom the user's
     viewport directly to the nodes, flows, or notes under discussion.
   - Define typed atomic stubs + contracts + structured test cases
     (`slate_define_stub` stays stub-only so bulk code generation offloads cleanly
     to Tier-2 workers).
   - Wire flows (`slate_wire_flow`), split oversized (`>60`-line) nodes into
     smaller stubs, and when a forged node fails tests or review, directly adjust
     that bounded node (`slate/nodes/<id>.<ext>` or `slate_scratchpad`) and
     re-verify/seal it (`slate_verify_node`).
2. **Tier 2 — Cheap Worker Pool Component Forge (`llama.cpp` / OpenRouter):**
   Fans out unformed stubs (or batch `patch` updates) across cheap parallel
   workers using bounded micro-packets (`≤600` default stub input tokens: the
   target atomic stub's signature/intent/contract, selected cases, bounded retry
   feedback, and trimmed neighbor signatures + intents) and generates `≤60`-line
   function bodies and unit checks, verified by optional repo linters +
   `Pydantic` + `pytest` + `mutmut`.

### Reuse by identity

You write code in small snippets and build your own nodes. Every node has one
**definition** (its node file; the path is its identity) and any number of
**uses**: references on the canvas, instances in flows, and calls from other
code. Copying comes in two kinds:

- **Copy as linked** (the default paste): another use of the same
  definition. Edit it once and every use changes.
- **Copy as duplicate** / **Make unique**: fork into a new node file on
  purpose, when one use must diverge.

Because reuse never copies code, the project grows by composition instead of
by duplicates, which keeps tech bloat in check. Slate makes that visible:
every node shows how many places use it, editing a shared node says so, a
health report lists unused and near-duplicate nodes, and executable cases on
a node guard everything that shares it.

## History: why the 2026-09 harness did not click

Kept as the record of what Phases 1–4 fixed; none of these apply to the
current canvas. Audit of the harness as of 2026-10-13, before the reset.

1. **The canvas is a file browser, not a composition surface.** Nodes are laid
   out as files → classes → functions and are clamped inside their parent
   container (`extent: 'parent'` in `src/harness/graph.ts`). You can't put two
   functions from different files next to each other, so there is no "one
   large workspace."
2. **Ports are fake.** Every node draws input/output handles, but
   `nodesConnectable={false}`. The core gesture of every node tool — drag a
   wire — does nothing.
3. **The only wire means "include in the LLM prompt."** Context edges
   (`depends-on`) are prompt plumbing, not dataflow. There is no way to
   express "the output of A feeds B."
4. **Code lives off-canvas.** Every single click opens the source in a side
   editor, so clicking to drag or inspect moves your editor. The node shows
   only a signature, and the inspector is a form with separate Save buttons.
5. **Two competing input languages.** An uppercase CAD command line with `::`
   separators (`STUB file.py :: def f(x: int) -> int :: intent`) next to mouse
   menus. Any printable key typed on the canvas is hijacked into that command
   line. Context is picked from a `<select>` dropdown.
6. **No creation gesture.** You can't double-click or Tab on the canvas to add
   a node, and can't drag from a port to create the next one. Creating a
   function means typing a `STUB` command.
7. **Nothing runs.** Grasshopper and Geometry Nodes work because you change
   an input and see every downstream value update. Slate never executes code,
   so the graph never shows behavior.
8. **Notes are dead text.** They can't stand in for a function, jump to it,
   or become one.
9. **The canvas fights you.** Every drag rewrites and saves the whole
   `.slate.json`, which triggers a re-index, a new revision, and a full graph
   rebuild. Every keystroke in any Python file bumps the revision, so commands
   issued meanwhile fail with "graph changed; run the command again."
10. **The examples don't use the current grammar.** Calculator and tic-tac-toe
    still use the legacy annotation format, so they show up as provisional,
    intent-less nodes. Slate also can't map its own TypeScript code, so
    dogfooding it on this repo shows nothing useful.
11. **The previous plan ruled this direction out.** It said "the graph is not
    the product," deferred call graphs, and gated further work on a week-long
    pilot. The interaction feels off because the product was steered away
    from composition.

## Core model

### Workspace format: a decoupled `slate/` folder of JSON

Decided 2026-10-13. The `slate/` folder is the source of truth, and it holds
JSON only: one file per node, plus files that refer to nodes by ID. `src/` is
generated by **Compile**. The canvas is the editor and these files are its
save format, as in Blender or Unreal.

```diagram
my_project/
├── slate/
│   ├── slate.json              name, default language, compile target
│   ├── layout.json             positions, notes, refs, frames (canvas only)
│   ├── nodes/
│   │   ├── clamp.json          one node = one JSON file
│   │   └── scoring/
│   │       └── normalize.json  subfolder = output module scoring.py
│   └── flows/
│       └── score_pipeline.json nodes + wires, referring to node IDs
├── .slate/build/               runner output (gitignored)
└── src/my_project/             generated by Compile; do not edit
```

**Node files** (`slate/nodes/**/*.json`). The node ID is the path without
`.json` (e.g. `scoring/normalize`), and `name` must equal the file name.

```json
{
  "slate": 3,
  "name": "normalize_score",
  "intent": "Convert a score to an integer percentage from 0 through 100",
  "contract": "Raise ValueError when maximum is not positive",
  "context": ["clamp"],
  "examples": ["normalize_score(50, 200) == 25"],
  "describedBy": "human",
  "locked": false,
  "imports": ["import math"],
  "code": [
    "def normalize_score(score: int, maximum: int) -> int:",
    "    if maximum <= 0:",
    "        raise ValueError(\"maximum must be positive\")",
    "    return clamp(score * 100 // maximum, 0, 100)"
  ]
}
```

- `code` holds exactly one definition, stored as a list of lines so git diffs
  stay line-by-line. Ports come from parsing its signature and are never
  duplicated in JSON.
- `context`, flows, and layout refer to other nodes by ID. Calls between
  nodes need no imports: Compile and the runner resolve node names and add
  them. `imports` lists only external modules.
- `language` defaults to `slate.json`'s `language` (`python`). Each language
  gets an adapter (parse signature → ports, validate a candidate, emit
  compiled code), so the format can later carry C# or other languages without
  changing the canvas.
- Unknown keys are preserved on write. Serialization is deterministic.

**Ownership:**

| Thing | Owned by |
| --- | --- |
| Node code and metadata | `slate/nodes/**/*.json` |
| Composite wiring | `slate/flows/*.json`; Compile generates the function |
| Positions, notes, refs, frames | `slate/layout.json` (never touches node files) |
| Output package | `src/…`, generated and overwritten by Compile |
| Existing, non-Slate code | Read-only **library**, indexed and callable as nodes |
| Live values | Runtime only, never persisted |

Why this layout:

- **Small, structured files.** Readable diffs, easy merges, and metadata is
  plain fields instead of a comment grammar. Dragging never rewrites a node.
- **No in-file patching.** The model rewrites one node's `code`, so the
  annotation grammar, ID adoption, and range-confined patching inside user
  modules go away.
- **Language-agnostic.** The canvas, flows, layout, and porting pipeline only
  see JSON. Languages differ only in their adapter.
- **Free porting.** Loading an existing project is mechanical (see Porting).

Costs and mitigations:

- Node code isn't a file the editor's language server sees. The canvas
  carries a CodeMirror editor per node. "Open in editor" can later open a
  temporary source buffer that syncs back on save.
- Running and debugging happen on generated code. The runner writes to
  `.slate/build/` and Compile writes to `src/`. Every block is stamped
  `# slate: nodes/<id>`, and tracebacks map back to nodes.
- Hand edits to `src/` are overwritten. Generated files say so, and an
  explicit **Eject** hands a module back to plain code.
- Renames touch references. Rename is a host action that moves the file and
  updates every referring JSON in one edit.

### Porting existing projects (micro-context descriptions)

A traditional Python project becomes a Slate project mechanically:

1. **Split.** The importer walks the project with the TypeScript adapter.
   Every top-level function and class becomes a node JSON carrying only the
   external imports it uses. Calls to other functions resolve as node
   references. Module-level state and anything that can't be split cleanly is kept as a read-only
   library module and reported. Nothing in the original project is modified.
2. **Describe.** A local model then visits every node, leaves first. Each
   request is microscopic: one function's source, plus the signatures and
   intents of the nodes it calls, and nothing else (a few hundred tokens). The
   model returns one `intent:` line and an optional `contract:` line. Small
   llama.cpp models handle this well because the context never grows.
3. **Resume and review.** Nodes that already have an intent are skipped, so a
   stopped run resumes for free. Generated lines are marked
   `described-by: llama` until a human edits them.
4. **Prove.** Compile the ported project and run its original test suite
   against the output. A port is done when those tests pass.

### Node kinds

```diagram
┌──────────────┐  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐
│ Function     │  │ Reference    │  │ Placeholder  │  │ Flow (group) │
│ the real def │  │ alias of a   │  │ name only,   │  │ wired subgr. │
│ ports from   │  │ function;    │  │ dashed; can  │  │ → generated  │
│ signature    │  │ many allowed │  │ become node  │  │ Python def   │
└──────────────┘  └──────────────┘  └──────────────┘  └──────────────┘
┌──────────────┐  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐
│ Input        │  │ Viewer       │  │ Zone         │  │ Note         │
│ number/text/ │  │ shows value  │  │ repeat /     │  │ free text    │
│ list/example │  │ on a wire    │  │ for-each /if │  │ (existing)   │
└──────────────┘  └──────────────┘  └──────────────┘  └──────────────┘
```

- **Ports** come from the signature the adapter already extracts
  (`parameters`, `returnAnnotation`). Inputs on the left, return on the right,
  colored by type annotation; untyped is grey "any". Mismatches are warned,
  not blocked.
- **Reference nodes** are what you asked for as reference notes: a compact
  pill showing a function's name and ports that can sit anywhere, as many
  times as you like. Right-click → Go to definition, Find references, Select
  definition node, Generate body.
- **Placeholders** are shortform notes: type a name (and optionally a
  signature). If the name resolves, the placeholder becomes a reference. If it
  doesn't, right-click → **Create node** writes a new node file, with its
  signature inferred from the wires attached to it.
- **Flows** are Blender node groups / Grasshopper clusters: select nodes,
  Ctrl+G, name it. Tab enters; breadcrumbs exit. Group Input/Output nodes
  define the signature.
- **Zones** cover loops: for-each compiles to a list comprehension or `for`,
  repeat carries state N times, branch compiles to `if`.

### Two views of one project

- **Compose** (default): the free canvas above. Files are not containers.
- **Map**: nodes grouped by `slate/nodes` folder (= output module) for
  orientation. The same tree, plus read-only library code, lives in a
  **Library** sidebar; drag from it to the canvas to drop a reference.

### Interaction grammar (one way to do each thing)

Shipped unless marked *(planned, Phase N)*.

| Gesture | Effect |
| --- | --- |
| Click / Shift-click | Select / add to selection; no editor jump |
| Double-click node | Open a flow; otherwise open the node file |
| Double-click canvas, Tab (nothing selected), Shift+A | Add-node search at the cursor |
| Drag port → port | Data wire (an input takes one wire) |
| Drag port → empty space | Add-node search filtered by type, auto-wire |
| Drag node bottom → node top | Context link (prompt material, not dataflow) |
| Ctrl/Cmd+G | Group the selection into a flow |
| Tab on a flow / breadcrumb | Enter / exit a flow |
| Drag from Library | Place a reference (root) or instance (flow) |
| Cmd+C, Cmd+V | Copy; paste **linked** *(planned, Phase 5)* |
| Cmd+Shift+V / Make unique | Paste **duplicate** / fork one use *(planned, Phase 5)* |
| Cmd+Z | Undo any structural edit, incl. wires and flows *(planned, Phase 5)* |
| Run / Live toggle | Run the chosen flow; Live reruns on committed edits *(planned, Phase 6)* |
| Cmd+K | Command palette; every menu item is also here |
| Right-click | Context menu |

Every gesture dispatches the same typed action. Typed actions are never
converted to command strings and re-parsed. Mute/bypass (M) is cut: it has no
unambiguous meaning for nodes with several inputs and outputs.

### Live evaluation

Phase 6. In a trusted workspace you **Run** a chosen flow (or the root
`main`), or turn on **Live** for it, which reruns after committed edits (not
on every keystroke, never on selection or navigation). The runner uses the
same compiler as Compile, with optional trace emission, writes immutable runs
under `.slate/build/`, and launches the selected interpreter with a timeout,
output limits, and Stop. Values are shown per **use** (run + invocation path
+ instance + port), so two linked uses of one definition show different
values. Invalid or stale graphs are refused rather than run from the last good
state. Trust plus a child process is **not a sandbox**: Live explicitly
authorizes rerunning the flow's side effects, and nothing is cached on the
assumption that snippets are pure.

Observed values are evidence, not correctness. Correctness comes from
**cases**: structured inputs plus an expected output or exception, stored on
the node or flow. A viewer can capture its inputs as a proposed case; you
confirm the expected result. Cases run for hand edits and model candidates
alike, and editing a shared node shows its cases and the affected flows'
cases.

### Two-tier model workflow and verification

1. **Frontier Architect via MCP (`S-510`):** Co-designs the graph structure
   with the user — placing spatial notes, panning/zooming the live canvas
   camera (`slate_focus`), defining typed stubs + contracts + cases
   (`slate_define_stub` stays stub-only for cheap Tier-2 bulk forging), wiring
   flows (`slate_wire_flow`), decomposing nodes that exceed the JPL-60 limit,
   and making direct surgical edits + verification (`slate_verify_node`) when
   debugging failing nodes.
2. **JPL-60 Node Hygiene (`S-511`):** Every atomic function node in
   `slate/nodes/**/*.json` is checked for `≤60` lines, explicit parameter and
   return type annotations, bounded control flow, and contract/check readiness
   in `slate_folder.ts` (`checkNodeCode`), compile diagnostics, and canvas
   badges.
3. **Local Component Forge (`S-512`):** `llama.cpp` works on a single atomic
   definition reached through one of its uses. The forge input micro-packet is
   capped at `≤600` tokens total across all inputs: the target stub's signature,
   intent, contract, selected structured cases, any bounded retry feedback, and
   bounded neighbor signatures + intents (never aggregating every linked use's
   neighborhood). Neighbor context is trimmed first to fit the `≤600`-token
   total packet budget; oversized targets whose stub, cases, and retry feedback
   alone exceed `600` tokens are refused rather than truncated. It generates
   both the `≤60`-line Python implementation and its corresponding
   `Pydantic`/`pytest` check, and shows the exact packet and any omitted
   neighbor context.
4. **Per-Node Verification & Mutation Gate (`S-513`):** Candidates compile in a
   scratch overlay and run `pytest` + `Pydantic` contract validation + scoped
   `mutmut` mutation testing per atomic node. Live verification badges appear
   on canvas nodes, and an explicit **Try up to three revisions** action feeds
   failing tests or surviving mutants back to the local model without ever
   auto-accepting ("no cases" = untested, not passed). Acceptance is bound to
   all packet inputs (code, imports, intent, contract, lock, cases, graph
   context).

## Safety contract

1. Node JSON files and their dirty buffers are authoritative. The webview never
   writes files; it sends typed intent to the extension host.
2. The extension host owns filesystem access, indexing, Compile, the runner,
   the MCP server endpoint, `llama.cpp` transport, proposals, and
   `WorkspaceEdit` application.
3. Every node mutation (new node, metadata edit, code edit, generated body)
   is bound to the target node's code hash, applied as one `WorkspaceEdit`,
   and undoable. Structural edits (wires, flows, copies, forks, ports,
   deletion) become undoable multi-file transactions in Phase 5; until then
   they are plain file writes. Layout writes are plain file writes.
4. Staleness is checked per affected node file, not per global revision.
5. **Two-tier AI architectural boundary:** Frontier models connect exclusively
   through the Slate MCP Server (`S-510`) to operate on spatial notes, camera
   focus, typed stubs/contracts/cases, and flow wiring — `slate_define_stub`
   refuses arbitrary function body code. Function bodies (`≤60` lines) and unit
   checks are forged exclusively by the local `llama.cpp` helper (`S-512`) or
   written by the user, and verified via `Pydantic` + `pytest` + `mutmut`
   (`S-513`). Code runs only in trusted workspaces, only on Run or with Live
   on, with a timeout and Stop. A child process is not a sandbox.

## Phases

Each phase has a "you can feel it" exit test. Dogfood every phase on a real
project.

### Phase 0 — cleanup (done 2026-10-13)

Removed the dead LibCST engine and its contract. Moved the legacy notebook to
`legacy/` (Pages still deploys it; S-001 deletes it later).

### Phase 1 — `slate/` folder and a calm canvas

`slate/` loader (slate.json, layout.json, node JSON). Free canvas where every
node is one node with no file containers. Click selects only. No keystroke
hijacking. Layout lives in layout.json and never triggers a re-index. New node
from the canvas. Intent, contract, context, and code are edited in the
workbench (CodeMirror) and written to the node JSON. New Project creates a
`slate/` folder. llama_demo is converted. Then: a Cmd+K palette replaces the CAD command line,
a single shared protocol type file, inline intent editing, a searchable
context picker, and drag-a-wire context.
**Exit:** an hour in the canvas without fighting it.

### Phase 2 — port and compile

Importer (split → node JSON + library leftovers). Micro-context description
pass with resumable progress. Compile `slate/` → `src/` with import
rewriting and source stamps. Retire the old project-v2/`## @slate` annotation
mode.
**Exit:** port calculator and tic-tac-toe, compile them, and their original
tests pass.

### Phase 3 — one workspace: references, placeholders, library (done 2026-10-13)

Library sidebar (folders + read-only library code), reference nodes,
placeholders → new nodes, find references, Compose/Map toggle.
**Exit:** describe a function once, drop it anywhere, jump to it from anywhere.

### Phase 4 — ports, wires, flows (done 2026-10-13)

Typed ports, port-to-port wires, add-node search from canvas and ports,
Ctrl+G flows saved to `slate/flows/*.json`, deterministic codegen in Compile,
Tab into flows.
**Exit:** build a four-node pipeline from existing nodes without typing
Python and get a real Python function out of Compile.

Order from here (Usability First — Python, then Prose Mode): reuse and the
Usability-First Python critical path (`S-510` Frontier Architect MCP + camera
sync, `S-511` JPL-60 hygiene guardrails, `S-512` local `llama.cpp` stub-to-body
and check forge, `S-513` per-node `Pydantic` + `pytest` + `mutmut` verification
runner and badges) make day-to-day Python authoring and verification immediate
alongside Phase 5–8 graph capabilities. Next, **Prose / Grant & Research Mode**
(`S-850`, `language: "prose"`) ships as the second adapter on the same `slate/`
JSON spine and MCP Architect ("ComfyUI for text"). TypeScript self-hosting
(Phase 9) stays deferred behind Python and Prose usability.

### Usability-First Critical Path (S-510–S-513)

- **S-510 Frontier Architect MCP server and live canvas camera sync:** Expose
  MCP tools (`slate_find`, `slate_focus`, `slate_place_notes`,
  `slate_define_stub`, `slate_wire_flow`) so a frontier architect model can
  search the graph, pan/zoom the live canvas camera to features or notes under
  discussion, author spatial notes, define typed stubs + contracts + cases
  (refusing body code), wire flows, and split oversized (`>60`-line) nodes into
  smaller stubs.
- **S-511 JPL-60 node hygiene guardrails:** Enforce `≤60` lines per function
  node (with warning/refactor prompts when exceeded), mandatory parameter and
  return type annotations, and contract/check readiness in `slate_folder.ts`
  (`checkNodeCode`), compile diagnostics, and canvas badges.
- **S-512 Local llama.cpp stub-to-body and check forge:** Generate both the
  `≤60`-line Python implementation and its corresponding `Pydantic`/`pytest`
  check from an atomic stub in a bounded forge input micro-packet (`≤600` tokens
  total across target stub, cases, retry feedback, and neighbor signatures +
  intents, trimming neighbor context first and refusing oversized targets).
- **S-513 Per-node Pydantic + pytest + mutmut verification runner and canvas
  badges:** Run `pytest` + `Pydantic` contract checks + scoped `mutmut`
  mutation testing per atomic node; surface live verification badges on canvas
  nodes and support bounded local retry (up to 3 revisions) using failing test
  or surviving mutant feedback.

### Phase 5 — linked building blocks and trustworthy editing

One occurrence model: every use (root ref, flow instance) is an instance
pointing at a definition; `main` owns root call instances, layout owns
placement. Copy/paste linked (default), paste duplicate, Make unique; a
duplicated flow forks its wiring but keeps its children linked. Used-by-N with
navigable call sites, and "editing a definition; affects N uses" with a fork
option. Undoable multi-file transactions for every structural edit; flow-port
rename/remove; remove-use vs delete-definition with an impact preview. A
read-only Node health report (unused, exact and near duplicates). The
Inspector docks instead of covering the canvas; type mismatches are warned.
**Exit:** place one node three times, edit it once and see all three change;
fork one and see only it diverge; undo both; read usage and the duplicate
report without leaving the canvas.

### Phase 6 — live execution with executable cases

Run, Stop, and opt-in Live for a chosen flow through the real compiler with
trace emission; values per use; structured value literals (JSON, migrated
from Python expressions); input and viewer nodes; structured cases on nodes
and flows; capture-to-case from a viewer; cases shown when editing a shared
node.
**Exit:** two linked uses get different inputs and show different results;
changing a number updates a small fixture in about a second; Stop works; a
bad edit to a shared node fails a saved case before it replaces anything.

### Phase 7 — a small local helper with guardrails

Occurrence-aware micro packets, exact packet view, candidate edit and
regenerate-with-feedback, llama.cpp health, scratch-overlay compile plus case
runs, an explicit "try up to three revisions", and acceptance bound to all
packet inputs. Typed stubs come from the add/wire-drop gesture; the model
never invents the graph.
**Exit:** create a typed leaf between two nodes, add a case, generate
locally, inspect a failing attempt, revise, accept, undo — every linked use
stays linked.

### Phase 8 — explicit control flow

Branch, then foreach, then repeat, as regions in flow JSON that reuse child
flows as bodies, compiled to plain `if`/`for` through the same pipeline. Only
the chosen branch runs; iterations are inspectable; repeat needs a finite
bound.
**Exit:** a list-processing graph and a bounded state update, with an
inspected iteration and proof that an unselected branch never ran.

### Phase 8.5 (S-850) — Prose / Grant & Research mode ("ComfyUI for text", `language: "prose"`)

Sequenced immediately after the Python usability critical path (and before
TypeScript self-hosting). Implements a second adapter on the same `slate/` JSON
spine and MCP Architect:
- Data wires carry raw text passages, claims, evidence snippets, and structured
  citations.
- Atomic library nodes (`slate/nodes/**/*.json`) are reusable text-modification
  operators and rhetorical transforms bounded by explicit input/output
  contracts.
- Deterministic checks enforce word budgets, required citations, section
  constraints, and agency rubrics.
- **Compile** emits assembled Markdown or LaTeX documents.
**Exit:** author a multi-section grant or research narrative by wiring source
passages and citation nodes through reusable prose operators, verify word
budgets and required citations deterministically, and compile to clean
Markdown/LaTeX.

### Phase 9 — TypeScript and staged self-hosting (deferred behind Python & Prose usability)

A real adapter boundary (index, ports, stubs, validation, prompts, imports,
compile); TS/TSX with module paths and extensions preserved; class methods as
durable node files owned by their class; React closures stay inside their
component unless extracted. Staged gate: pure TS modules → an extension class
with editable methods → a TSX component → a full extension rebuild. Compile
refuses to overwrite files it did not generate.
**Exit:** change an extension method and a React component through Slate,
rebuild, and launch the result with both changes working and undo available.

### Outside the numbered path

Legacy-site retirement and packaging cleanup (S-001). Ruff/Basedpyright are
optional extra checks. Deferred: generate-all, reverse codegen (straight-line
function → flow), comprehension optimization, automatic deduplication.

## Open questions

- **Class granularity.** One node file per class until Phase 9, which gives
  methods their own node files owned by the class.
- **Interpreter selection.** Use the Python extension's active interpreter
  when present, or a `slate.python.path` setting otherwise.
- **`src/` in git.** Recommended: commit the compiled output so the project
  stays usable without Slate; Compile is deterministic, so diffs stay honest.
- **Host.** Stay in VS Code (files, undo, interpreter, editor) but give the
  canvas the full editor area.
