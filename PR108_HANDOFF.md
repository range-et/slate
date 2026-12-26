# PR #108 Handoff Dump (`feat/node-annotation-overlays-and-mcp-efficiency` → `main`)

> **Note for the incoming agent:** `PR108_HANDOFF.md` is a temporary handoff dump pushed on the branch at the owner's request — remove it before merging PR #108.

---

## 1. Current PR & Git State

- **PR:** https://github.com/range-et/slate/pull/108
- **Branch:** `feat/node-annotation-overlays-and-mcp-efficiency` (pushed HEAD = `662ff86182acb4ced63488fc2ce31558556f3fbb`)
- **CI Checks on `662ff86` (all 4 `SUCCESS`, `mergeStateStatus: CLEAN`):**
  - `vitest`: `SUCCESS`
  - `harness-ui`: `SUCCESS`
  - `Launch gate`: `SUCCESS`
  - `Greptile Review`: `SUCCESS` (`19 files reviewed, 5 comments added`)
- **Review Threads:** `113` total, `108` resolved, **`5` unresolved** (listed verbatim in Section 3).

### Critical Working-Tree Boundary — DO NOT TOUCH OR COMMIT THESE 3 PRE-EXISTING USER CHANGES
```
M slate/slate.json
D vscode-extension/dist
M vscode-extension/src/decision_reviewer.ts
```
Never `git add -A`, never revert these 3 files, and never stage them.

### WIP Edits Committed in This Handoff Commit (on top of `662ff86`)
The previous agent applied and pushed partial WIP edits (tests for these 5 threads not yet added/run) to 4 files alongside `PR108_HANDOFF.md`:
- `src/harness/graph.ts` (+12/-2)
- `src/harness/main.tsx` (+11/-3)
- `src/harness/styles.css` (+13/-8)
- `vscode-extension/src/harness_panel.ts` (+1/-1)

If you want a clean slate from `662ff86` (for example, to switch to a `ViewportPortal` architecture), reset those 4 files back to `662ff86`:
```powershell
git checkout 662ff86 -- src/harness/graph.ts src/harness/main.tsx src/harness/styles.css vscode-extension/src/harness_panel.ts
```

---

## 2. Exact Paginated GraphQL Query (MUST USE `--paginate --slurp`)

PR #108 has **113** total threads (>100). An unpaginated `reviewThreads(first: 100)` query **will miss threads beyond #100**. Always use this PowerShell command:

```powershell
$sha = (gh pr view 108 --json headRefOid --jq .headRefOid); gh pr view 108 --json headRefOid,mergeStateStatus,statusCheckRollup; Write-Output '=== CHECK RUN OUTPUT ==='; gh api "repos/range-et/slate/commits/$sha/check-runs" | node -e "const fs=require('fs'); const d=JSON.parse(fs.readFileSync(0,'utf8')); for (const r of d.check_runs || []) { console.log(r.name, r.status, r.conclusion, (r.output?.summary || '').replace(/\n/g,' ')); }"; Write-Output '=== ALL REVIEW THREADS ==='; gh api graphql --paginate --slurp -f query='query($owner:String!,$name:String!,$num:Int!,$endCursor:String){repository(owner:$owner,name:$name){pullRequest(number:$num){reviewThreads(first:100,after:$endCursor){totalCount pageInfo{hasNextPage endCursor} nodes{id isResolved isOutdated path line comments(first:1){nodes{body createdAt}}}}}}}' -f owner=range-et -f name=slate -F num=108 | node -e "const fs=require('fs'); const pages=JSON.parse(fs.readFileSync(0,'utf8')); const all=pages.flatMap(p=>p.data.repository.pullRequest.reviewThreads.nodes); const unres=all.filter(n=>!n.isResolved); console.log('Total threads:', all.length, 'Unresolved:', unres.length); for (const u of unres) { const c=u.comments.nodes[0]; console.log('--- [' + u.id + '] ' + u.path + ':' + u.line + ' (outdated=' + u.isOutdated + ', ' + c.createdAt + ') ---\n' + c.body.split('<details>')[0].replace(/<[^>]+>/g,'').trim() + '\n'); }"
```

---

## 3. All 5 Unresolved Greptile Threads on `662ff86` (Verbatim)

### 1. `[PRRT_kwDOOrTywM7I4HD4]` `src/harness/styles.css:1921` — **Cards cover class note editors**
> Opening `+ Note` on an unselected class frame just above a selected card can hide the note editor behind it. The previous rule raised every node wrapper when its editor opened. The new `:not(:has(.slate-node--container))` excludes class frames, so the selected card can intercept clicks on the input or Pin button.

### 2. `[PRRT_kwDOOrTywM7I4HD6]` `src/harness/styles.css:1922` — **Active threads cover note editors**
> Clicking the exposed part of an expanded thread on an overlapping card can cover an open note editor. The click activates the thread without closing the editor, and both wrappers get `z-index: 1100`. If the thread’s wrapper appears later in the DOM, it can cover the input or Pin button.

### 3. `[PRRT_kwDOOrTywM7I4HD_]` `src/harness/main.tsx:3145` — **Old threads block selected cards**
> After opening with `+ Note`, `C`, or the palette, Esc/Pin can leave the old thread blocking a newly selected card. `openOverlayComposer()` sets `openThreadNodeId`; `closeComposer()` clears only `composerNodeId`, and changing selection leaves `openThreadNodeId` set. With `isActiveThread={overlayCtx.openThreadNodeId === id}`, `slate-node__overlay--active` keeps the old card at `z-index: 1100` above the new card’s `z-index: 1000`.

### 4. `[PRRT_kwDOOrTywM7I4HD8]` `src/harness/main.tsx:3610` — **Fit View ignores reduced motion**
> Clicking Fit View makes the canvas pan and zoom even when `prefers-reduced-motion` is enabled. The former React Flow control ran without an animation duration, but its replacement always passes `duration: 300`. The animation runs in JavaScript, so CSS motion preferences do not turn it off.

### 5. `[PRRT_kwDOOrTywM7I4HEE]` `vscode-extension/src/harness_panel.ts:2945` — **Required coverage is unreachable**
> The annotation fallback cannot run for overlays, making the required 100% line/branch coverage unreachable. When `isOverlay` is true, an empty `body` throws at line 2936 before `body.slice(0, 48) || 'Annotation'` runs. Host tests only exercise unchanged attachments in `noteUpdate`’s `message.attachedTo === undefined || message.attachedTo === prev.attachedTo` ternary, leaving re-attach/detach untested.

---

## 4. Architectural Context & Constraints You Must Not Break

### Repo Rules & Greptile Checks
- **100% branch/line coverage on newly added code** (`global_AGENTS.md` + `scripts/coverage-run.sh` using Istanbul). Every added `if`, `?:`, `&&`, `||`, `??`, and default-parameter branch must be reachable and tested!
  - Local Istanbul branch audit command for PR-added lines:
    ```powershell
    $env:SLATE_SOURCE_COVERAGE = '1'; Remove-Item -Recurse -Force -ErrorAction SilentlyContinue coverage/unit, coverage/browser; npx vitest run test/annotation_overlay_and_efficiency.test.ts; if ($LASTEXITCODE -eq 0) { npx playwright test test/e2e/harness.playwright.ts }
    ```
    Then merge `coverage/unit/*.json` + `coverage/browser/*.json` via `istanbul-lib-coverage` against `git diff -U0 main -- <file>`. Delete `coverage/` before committing.
- **Monad System CSS rules** (`.agents/skills/monad-system/SKILL.md`): zero `border-radius`, zero decorative `box-shadow`, zero gradients, `--strata-*` tokens only, no opacity dimming, WCAG AA contrast in both dark and light themes (`@axe-core/playwright` runs in `test/e2e/harness.playwright.ts` test 11!).
- **Windows PowerShell 5.1 shell:** never chain with `&&` or `||`; use `; if ($LASTEXITCODE -eq 0) { ... }`.

### Approaches Already Tried & Rejected (DO NOT REPEAT THESE)
1. **Putting `.slate-node__overlay` in-flow + adding annotation height to `src/harness/auto_layout.ts`:** Caused a 4-way layout conflict (resolving/hiding/toggling `O` shifted card positions). `src/harness/auto_layout.ts` currently has **0 diff from `main`** — keep it clean.
2. **`.react-flow__node:hover { z-index: 25 !important }`:** Lowered selected cards (`1000` → `25`), hid class frame children (`z-index: 1` sibling `.react-flow__node` elements), and beat composer rules. Never add hover z-index overrides.
3. **Percent-encoding `flow:` targets:** Broke literal `sub%2Fdaily` flow names and placeholders named `flow:review`. Current canonical target prefixes are `flow-card:<flowId>` (unencoded), `placeholder:<id>` (unencoded), and `flow-item:<encFlow>:<encItem>` — keep these intact.
4. **Fixed pixel bottom padding (`bottom: '220px'`) on `fitView`:** Breaks zoom on short panes (`height <= 240px` causes `height - p.y <= 0` → zoom collapses to `minZoom = 0.1`). Current solution (`computeCanvasBoundsWithOverlays` + `fitCanvasWithOverlays` in `src/harness/graph.ts` using flow-space `OVERLAY_MAX_EXTENT_Y = 208` + `instance.fitBounds`) scales properly at every viewport height.

### React Flow v12 Stacking Mechanics (Why Threads #1–#3 Happened)
- Every `.react-flow__node` is a sibling DOM element inside `.react-flow__nodes` with inline `z-index`:
  - Normal unselected card: `0`
  - Class frame / group / folder container (`.slate-node--container`): `0`
  - Child method inside a class frame (`parentId`): **`1`** (sibling DOM node — NOT a child of the frame's DOM element! Raising the frame permanently above `1` covers its own child methods!)
  - Selected node (`.react-flow__node.selected`): **`1000`**
- **Watch out for CSS `:not()` / `:has()` specificity!** In CSS Selectors Level 4, `:not(A)` and `:has(B)` contribute the specificity of their arguments, whereas `:where(...)` contributes `0`.
- **Two viable architectural choices for Threads #1–#3:**
  - **Option A (Finish current 4-tier CSS + state cleanup already drafted in working tree):**
    - Tier 1 (`50`): `.react-flow__node:where(:not(.selected):not(:has(.slate-node--container)):has(.slate-node__overlay))` — specificity `(0,1,0)`.
    - Tier 2 (`1000`): React Flow inline `.selected`.
    - Tier 3 (`1100`): `.react-flow__node:where(:not(:has(.slate-node--container)):has(.slate-node__overlay--active))` and `:focus-within` — specificity `(0,1,0)`, after Tier 1.
    - Tier 4 (`1200`): `.react-flow__node:has(.slate-node__overlay-composer)` — specificity `(0,2,0)`, applies to **all** nodes including class frames, strictly above both selected cards (`1000`) and active threads (`1100`).
    - State fixes in `src/harness/main.tsx`: `openOverlayComposer` clears `openThreadNodeId(null)`, `closeComposer` & `Escape` clear `openThreadNodeId(null)`, and `useEffect(() => { setOpenThreadNodeId(null); }, [selected?.id])` clears any old active thread whenever selection changes.
    - **Check this remaining edge case in Option A before shipping:** If a class frame (`.slate-node--container`) is unselected with a thread opened via its badge (not composer) right above a selected card, Tier 3 still excludes `.slate-node--container` so child methods stay clickable; check whether Greptile or class-frame UX prefers Option B (`ViewportPortal`) instead!
  - **Option B (Cleaner root fix — `ViewportPortal` from `@xyflow/react`):**
    - `@xyflow/react` exports `ViewportPortal` (renders directly inside `.react-flow__viewport`, scaling with zoom in flow coordinates, **outside** `.react-flow__node` stacking contexts!).
    - Rendering `.slate-node__overlay` popovers in a dedicated overlay layer inside `ViewportPortal` positioned at `(absX - 1, absY + measuredHeight + 6)` with `width: measuredWidth + 2` completely decouples overlays from `.react-flow__node` stacking contexts — class frames never cover their own children, cards never cover class frame editors or threads, and only composer (`z-index: 20`) vs active thread (`z-index: 10`) vs passive overlay (`z-index: 1`) need ordering inside the portal!
    - Note: if choosing Option B, verify `ViewportPortal` stacking vs `.react-flow__nodes` (`z-index`), `pointer-events`, drag sync (reads live node positions / `useNodes()`), `nodrag nopan nowheel`, and Playwright accessibility/selectors (`data-testid="node-annotation-overlay-${nodeId}"`).

---

## 5. Exact Uncommitted Diff Currently in Working Tree

```diff
diff --git a/src/harness/graph.ts b/src/harness/graph.ts
--- a/src/harness/graph.ts
+++ b/src/harness/graph.ts
@@ -1554,9 +1554,16 @@ export function computeCanvasBoundsWithOverlays(
+/** Return whether the runtime prefers reduced motion (safely false outside browser contexts). */
+export function prefersReducedMotion(): boolean {
+    return typeof globalThis.matchMedia === 'function'
+        && globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches;
+}
 ...
+    const effectiveOptions = options.duration && prefersReducedMotion()
+        ? { ...options, duration: 0 }
+        : options;

diff --git a/src/harness/main.tsx b/src/harness/main.tsx
--- a/src/harness/main.tsx
+++ b/src/harness/main.tsx
- openOverlayComposer: setOpenThreadNodeId(nodeId) -> setOpenThreadNodeId(null)
+ useEffect(() => { setOpenThreadNodeId(null); }, [selected?.id]);
+ Escape handler & closeComposer: also setOpenThreadNodeId(null)
- ControlButton Fit View: { padding: 0.2, duration: 300 } -> { padding: 0.2 }

diff --git a/src/harness/styles.css b/src/harness/styles.css
--- a/src/harness/styles.css
+++ b/src/harness/styles.css
- 2-tier (50 / 1100 excluding containers) -> 4-tier (50 / 1000 selected / 1100 active thread / 1200 composer on all nodes incl. class frames)

diff --git a/vscode-extension/src/harness_panel.ts b/vscode-extension/src/harness_panel.ts
--- a/vscode-extension/src/harness_panel.ts
+++ b/vscode-extension/src/harness_panel.ts
- : (isOverlay ? (body.slice(0, 48) || 'Annotation') : 'New note');
+ : (isOverlay ? body.slice(0, 48) : 'New note');
```

---

## 6. Tests Still Needed (For All 5 Threads)

1. **`test/annotation_overlay_and_efficiency.test.ts`:**
   - Test `prefersReducedMotion()` (no `matchMedia`, `matches: false`, `matches: true`).
   - Test `fitCanvasWithOverlays()` with `duration: 300` when `prefersReducedMotion()` is `true` (asserts `duration: 0` forwarded to `fitBounds` / `fitView`) vs `false` (asserts `duration: 300` preserved) vs `duration` omitted.
2. **`test/e2e/harness.playwright.ts`:**
   - Unselected class frame (`kind: 'class'`, `container: true`) with `+ Note` open above a selected card → composer wrapper gets `zIndex: '1200'` (or portal layer) and input/Pin button click works cleanly without interception.
   - Open composer on Card A (`1200`) + click exposed expanded thread on overlapping later-DOM Card B (`1100`) → Card A's composer stays strictly above Card B's active thread and remains clickable.
   - Open composer with `+ Note` / `C`, close with Esc or Pin, then select another card → old card is NOT stuck at `1100` (selection change clears `openThreadNodeId`).
   - Under `page.emulateMedia({ reducedMotion: 'reduce' })`, Fit View completes without JS animation lag and keeps bottommost overlay visible.
3. **`vscode-extension/src/test/suite/persistence.test.ts` (around line 2818):**
   - `noteUpdate` exercising ALL remaining branches in `harness_panel.ts:2968-2993`:
     - `attachedTo: undefined` (preserves `prev.attachedTo`)
     - Re-attaching to a different valid target (`attachedTo: 'pipe'`)
     - Detaching (`attachedTo: null`) and invalid target (`attachedTo: 'nonexistent'` / non-string `123`)
     - Updating a non-overlay board note (`prev.mode !== 'overlay'` → `select = prev.id`, omits `updatedAt` when absent)
     - Second `noteReply` (covers non-empty `prev.replies` branch)

---

## 7. Verification Commands Before Pushing

```powershell
# 1. Static typecheck + ESLint (0 warnings)
npm run verify:static

# 2. Unit tests (all 78 files / 1,325+ tests)
npx vitest run

# 3. Webview build + Playwright E2E
npm run build; if ($LASTEXITCODE -eq 0) { npx playwright test test/e2e/harness.playwright.ts }

# 4. Extension Host tests (persistence.test.ts & mcp.test.ts — note: keep vscode-extension/dist out of git add!)
npm run test:electron
```

**Reminder:** Watch `git status -s` after `npm run test:electron` / `npm run compile --prefix vscode-extension` (`build-extension.js` touches `vscode-extension/dist`). Never stage `slate/slate.json`, `vscode-extension/src/decision_reviewer.ts`, `vscode-extension/dist`, `coverage/`, or `PR108_HANDOFF.md`.
