import AxeBuilder from '@axe-core/playwright';
import { expect, test } from './coverage-fixture';
import { demoSnapshot } from '../../src/harness/demo';

test('guided search returns provenance and reveals by durable unit id', async ({ page }) => {
    await page.addInitScript(() => {
        const messages: unknown[] = [];
        Object.defineProperty(window, '__slateHostMessages', { value: messages });
        window.acquireVsCodeApi = () => ({
            postMessage(message: unknown) {
                messages.push(message);
                const value = message as { type?: string; query?: string };
                if (value.type !== 'search') return;
                window.setTimeout(() => window.postMessage({
                    type: 'searchResults',
                    query: value.query,
                    stale: false,
                    results: [{
                        unitId: 'clamp',
                        path: 'slate/nodes/clamp.json',
                        qualifiedName: 'clamp',
                        signature: 'def clamp(value: int, lower: int, upper: int) -> int',
                        snippet: 'return max(lower, min(value, upper))',
                        reason: 'source',
                        score: 52,
                    }],
                }, '*'), 0);
            },
        });
    });
    await page.goto('/harness.html?demo');

    await page.keyboard.press('Control+k');
    const palette = page.getByLabel('Command palette input');
    await expect(palette).toBeFocused();
    await palette.fill('min(value');
    await page.getByRole('option', { name: /Search code for “min\(value”/ }).click();
    await expect(page.getByRole('region', { name: 'Search results for min(value' })).toBeVisible();
    await expect(page.getByRole('button', { name: /clamp.*source/i })).toContainText('slate/nodes/clamp.json');

    await page.getByRole('button', { name: /clamp.*source/i }).click();
    const messages = await page.evaluate(() => (window as unknown as { __slateHostMessages: unknown[] }).__slateHostMessages);
    expect(messages).toContainEqual({ type: 'reveal', unitId: 'clamp', focus: false });
});

test('context packet and confined llama.cpp proposal stay in one workbench', async ({ page }) => {
    await page.addInitScript(() => {
        window.acquireVsCodeApi = () => ({
            postMessage(message: unknown) {
                const value = message as { type?: string; unitId?: string };
                if (value.type === 'packetPreview' && value.unitId) {
                    window.setTimeout(() => window.postMessage({
                        type: 'packetPreview', unitId: value.unitId,
                        packet: {
                            items: [
                                { id: value.unitId, path: 'slate/nodes/scoring/normalize_score.json', qualifiedName: 'normalize_score', role: 'target', sourceHash: 'sha256:demo', characters: 86 },
                                { id: 'clamp', path: 'slate/nodes/clamp.json', qualifiedName: 'clamp', role: 'required-context', sourceHash: 'sha256:demo', characters: 74 },
                            ],
                            estimatedInputTokens: 312, inputBudgetTokens: 3328, outputBudgetTokens: 768,
                        },
                    }, '*'), 0);
                }
                if (value.type === 'generate' && value.unitId) {
                    window.postMessage({ type: 'generationStarted', unitId: value.unitId, message: 'Sent 2 exact source units to http://127.0.0.1:8080.' }, '*');
                    window.setTimeout(() => window.postMessage({
                        type: 'proposalReady',
                        proposal: {
                            id: 'proposal-1', unitId: value.unitId, path: 'slate/nodes/scoring/normalize_score.json',
                            candidate: 'def normalize_score(score: int, maximum: int) -> int:\n    return clamp(score * 100 // maximum, 0, 100)',
                            checks: ['Valid Python', 'Exactly one function', 'Name and signature preserved', 'Edit confined to owned function'],
                        },
                    }, '*'), 10);
                }
            },
        });
    });
    await page.goto('/harness.html?demo');
    await page.locator('.react-flow').getByText('normalize_score', { exact: true }).click();
    const packet = page.locator('.packet-preview');
    await expect(packet.getByRole('heading', { name: 'Exact packet' })).toBeVisible();
    await expect(packet.getByText('slate/nodes/clamp.json · 74 chars')).toBeVisible();
    await page.getByRole('button', { name: 'Generate with llama.cpp' }).click();
    await expect(page.getByRole('heading', { name: 'Confined proposal' })).toBeVisible();
    await expect(page.getByText('Edit confined to owned function')).toBeVisible();
    await page.locator('.proposal-review').scrollIntoViewIfNeeded();
    await page.screenshot({ path: 'test-results/context-workbench.png' });
});

test('board context menus, board-only notes, and trackpad-style panning work', async ({ page }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', error => pageErrors.push(error.stack ?? error.message));
    await page.addInitScript(() => {
        const messages: unknown[] = [];
        Object.defineProperty(window, '__slateHostMessages', { value: messages });
        window.acquireVsCodeApi = () => ({ postMessage(message: unknown) { messages.push(message); } });
    });
    await page.goto('/harness.html?demo');

    await page.locator('.react-flow').getByText('normalize_score', { exact: true }).click({ button: 'right' });
    await expect(page.getByRole('menu', { name: 'function actions' })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Add note attached here' })).toBeVisible();
    await page.keyboard.press('Escape');

    const note = page.locator('.slate-node--note');
    await note.click({ button: 'right' });
    expect(pageErrors).toEqual([]);
    await page.getByRole('menuitem', { name: 'Edit board note' }).click();
    await expect(page.getByLabel('Note body')).toHaveValue('Split grade.py into nodes, then describe each one with llama.');
    await expect(page.getByText('never modify Python source')).toBeVisible();

    const pane = page.locator('.react-flow__pane');
    const box = await pane.boundingBox();
    if (!box) throw new Error('Graph pane did not render.');
    await page.mouse.click(box.x + 20, box.y + 20, { button: 'right' });
    await expect(page.getByRole('menu', { name: 'Board actions' })).toBeVisible();
    await page.screenshot({ path: 'test-results/board-notes-context-menu.png' });
    await page.getByRole('menuitem', { name: 'New board note' }).click();
    const messages = await page.evaluate(() => (window as unknown as { __slateHostMessages: unknown[] }).__slateHostMessages);
    expect(messages).toContainEqual(expect.objectContaining({ type: 'noteCreate', attachedTo: null, revision: 1 }));

    const viewport = page.locator('.react-flow__viewport');
    const before = await viewport.getAttribute('style');
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(90, 70);
    await expect.poll(() => viewport.getAttribute('style')).not.toBe(before);
});

test('command palette selects a node and runs actions scoped to it; plain keys are not hijacked', async ({ page }) => {
    await page.addInitScript(() => {
        const messages: unknown[] = [];
        Object.defineProperty(window, '__slateHostMessages', { value: messages });
        window.acquireVsCodeApi = () => ({ postMessage(message: unknown) { messages.push(message); } });
    });
    await page.goto('/harness.html?demo');
    await page.locator('.react-flow__pane').click();

    await page.keyboard.press('a');
    await expect(page.getByRole('dialog', { name: 'Command palette' })).toHaveCount(0);

    await page.keyboard.press('/');
    const palette = page.getByLabel('Command palette input');
    await palette.fill('normalize');
    await palette.press('Enter');
    await expect(page.getByRole('heading', { name: 'normalize_score' })).toBeVisible();
    await expect(page.getByRole('dialog', { name: 'Command palette' })).toHaveCount(0);

    await page.keyboard.press('Control+k');
    await palette.fill('remove context');
    await expect(page.getByRole('listbox', { name: 'Commands' }).getByRole('option').first()).toContainText('Remove context: clamp');
    await palette.press('Enter');
    const messages = await page.evaluate(() => (window as unknown as { __slateHostMessages: unknown[] }).__slateHostMessages);
    expect(messages).toContainEqual(expect.objectContaining({
        type: 'action',
        action: { kind: 'setContext', consumer: 'scoring/normalize_score', dependency: 'clamp', enabled: false },
    }));
});

test('fallback-placed Compose nodes keep clearance so lower rows never cover context handles', async ({ page }) => {
    await page.goto('/harness.html?demo');
    await expect(page.locator('.react-flow__node[data-id="scoring/Grader"]')).toBeVisible();
    // The demo layout saves no position for these, so they are packed onto the fallback grid (#85).
    const boxes = await page.evaluate(() => ['scoring/normalize_score', 'scoring/_prelude', 'scoring/Grader'].map(id => {
        const node = document.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`)!;
        const [x, y] = /translate\(([-\d.]+)px, ([-\d.]+)px\)/.exec(node.style.transform)!.slice(1).map(Number);
        return { id, left: x, right: x + node.offsetWidth, top: y, bottom: y + node.offsetHeight };
    }));
    // Every pair keeps at least 16px of clearance on one axis, so no node covers another's handles.
    for (let i = 0; i < boxes.length; i++) {
        for (let j = i + 1; j < boxes.length; j++) {
            const [a, b] = [boxes[i], boxes[j]];
            const gapX = Math.max(b.left - a.right, a.left - b.right);
            const gapY = Math.max(b.top - a.bottom, a.top - b.bottom);
            expect(Math.max(gapX, gapY), `${a.id} vs ${b.id}`).toBeGreaterThanOrEqual(16);
        }
    }

    await expect.poll(async () => page.evaluate(() => {
        const handle = document.querySelector<HTMLElement>('.react-flow__node[data-id="scoring/normalize_score"] [data-handleid="ctx-out"]');
        if (!handle) return null;
        const rect = handle.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return null;
        return document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
            ?.closest('.react-flow__node')?.getAttribute('data-id') ?? null;
    })).toBe('scoring/normalize_score');
});

test('inline intent edits, wires, edge menu, and the context picker all post typed context actions', async ({ page }) => {
    await page.addInitScript(() => {
        const messages: unknown[] = [];
        Object.defineProperty(window, '__slateHostMessages', { value: messages });
        window.acquireVsCodeApi = () => ({ postMessage(message: unknown) { messages.push(message); } });
    });
    await page.goto('/harness.html?demo');
    const actions = async () => (await page.evaluate(() => (window as unknown as { __slateHostMessages: Array<{ type: string; action?: unknown }> }).__slateHostMessages))
        .filter(message => message.type === 'action').map(message => message.action);

    const clamp = page.locator('.react-flow__node[data-id="clamp"]');
    await clamp.getByTitle('Click to edit intent').click();
    const editor = page.getByLabel('Edit intent');
    await editor.fill('Clamp into [lower, upper]');
    await editor.press('Enter');
    expect(await actions()).toContainEqual({ kind: 'setAnnotationField', target: 'clamp', field: 'intent', text: 'Clamp into [lower, upper]' });

    const from = await page.locator('.react-flow__node[data-id="scoring/normalize_score"] [data-handleid="ctx-out"]').boundingBox();
    const to = await clamp.locator('[data-handleid="ctx-in"]').boundingBox();
    if (!from || !to) throw new Error('handles did not render');
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 });
    await page.mouse.up();
    expect(await actions()).toContainEqual({ kind: 'setContext', consumer: 'clamp', dependency: 'scoring/normalize_score', enabled: true });

    const edge = await page.locator('.slate-edge--context .react-flow__edge-interaction').first().boundingBox();
    if (!edge) throw new Error('context edge did not render');
    await page.mouse.click(edge.x + edge.width / 2, edge.y + edge.height / 2, { button: 'right' });
    await page.getByRole('menuitem', { name: 'Remove context' }).click();
    expect(await actions()).toContainEqual({ kind: 'setContext', consumer: 'scoring/normalize_score', dependency: 'clamp', enabled: false });

    await page.locator('.react-flow__node[data-id="scoring/normalize_score"]').click();
    const picker = page.getByLabel('Add context');
    await picker.fill('grad');
    await page.getByRole('listbox', { name: 'Context candidates' }).getByRole('option', { name: /Grader/ }).click();
    expect(await actions()).toContainEqual({ kind: 'setContext', consumer: 'scoring/normalize_score', dependency: 'scoring/Grader', enabled: true });
});

test('refs, placeholders, data wires, flows, add-node search, and grouping post typed actions', async ({ page }) => {
    await page.addInitScript(() => {
        const messages: unknown[] = [];
        Object.defineProperty(window, '__slateHostMessages', { value: messages });
        window.acquireVsCodeApi = () => ({ postMessage(message: unknown) { messages.push(message); } });
    });
    await page.goto('/harness.html?demo');
    const actions = async () => (await page.evaluate(() => (window as unknown as { __slateHostMessages: Array<{ type: string; action?: unknown }> }).__slateHostMessages))
        .filter(message => message.type === 'action').map(message => message.action);
    // Entering a flow animates fit-to-view; measure a handle only once it stops moving (slow CI runners).
    const settledBox = async (selector: string) => {
        const locator = page.locator(selector);
        let previous = await locator.boundingBox();
        for (let attempt = 0; attempt < 50; attempt++) {
            await page.waitForTimeout(100);
            const current = await locator.boundingBox();
            if (previous && current && current.x === previous.x && current.y === previous.y && current.width === previous.width) return current;
            previous = current;
        }
        throw new Error(`${selector} did not settle`);
    };
    const drag = async (from: { x: number; y: number; width: number; height: number } | null, to: { x: number; y: number }) => {
        if (!from) throw new Error('handle did not render');
        await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
        await page.mouse.down();
        await page.mouse.move(to.x, to.y, { steps: 12 });
        await page.mouse.up();
    };

    // A reference offers navigation and deletion; Find references highlights the target and its refs.
    await page.locator('.react-flow__node[data-id="ref-clamp"]').click({ button: 'right' });
    const menu = page.getByRole('menu', { name: 'ref actions' });
    await expect(menu.getByRole('menuitem', { name: 'Go to definition' })).toBeVisible();
    await menu.getByRole('menuitem', { name: 'Find references' }).click();
    await expect(page.locator('.slate-node.is-highlighted')).toHaveCount(2);
    await expect(page.getByRole('status')).toContainText('clamp: 1 reference on the canvas');
    await page.locator('.react-flow__node[data-id="ref-clamp"]').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Delete reference' }).click();
    expect(await actions()).toContainEqual({ kind: 'deleteItems', ids: ['ref-clamp'] });

    await page.locator('.react-flow__node[data-id="placeholder-letter"]').click({ button: 'right' });
    await expect(page.getByRole('menuitem', { name: 'Convert to reference' })).toHaveCount(0);
    await page.getByRole('menuitem', { name: 'Create node…' }).click();
    expect(await actions()).toContainEqual({ kind: 'placeholderToNode', id: 'placeholder-letter' });

    // Port-to-port data wire on the root canvas.
    const valueOut = await settledBox('.react-flow__node[data-id="value"] [data-handleid="out"]');
    const clampIn = await settledBox('.react-flow__node[data-id="clamp"] [data-handleid="in:value"]');
    await drag(valueOut, { x: clampIn!.x + clampIn!.width / 2, y: clampIn!.y + clampIn!.height / 2 });
    expect(await actions()).toContainEqual({ kind: 'connectData', from: 'value.out', to: 'clamp.in:value' });

    // Enter a flow; dropping a wire on empty canvas opens add-node search filtered by type and auto-wires.
    await page.keyboard.press('Control+k');
    await page.getByLabel('Command palette input').fill('Flow: report');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('navigation', { name: 'Canvas path' }).getByRole('button', { name: 'report' })).toBeVisible();
    const out = await settledBox('.react-flow__node[data-id="normalize_score"] [data-handleid="out"]');
    await drag(out, { x: out.x + 240, y: out.y + 220 });
    const add = page.getByRole('dialog', { name: 'Add node' });
    await expect(add).toBeVisible();
    await expect(add.getByRole('option').filter({ hasText: 'clamp' })).toHaveCount(1);
    await expect(add.getByRole('option').filter({ hasText: 'shout' })).toHaveCount(0);
    await page.getByLabel('Add node input').fill('clamp');
    await page.keyboard.press('Enter');
    expect(await actions()).toContainEqual(expect.objectContaining({
        flow: 'report', kind: 'addInstance', target: 'clamp', connectFrom: 'normalize_score.out', connectPort: 'in:value',
    }));

    // Tab on empty selection opens add mode; Ctrl+G groups the selection into a flow.
    await page.locator('.react-flow__pane').click({ position: { x: 40, y: 40 } });
    await page.keyboard.press('Tab');
    await expect(page.getByRole('dialog', { name: 'Add node' })).toBeVisible();
    await page.keyboard.press('Escape');
    await page.locator('.react-flow__node[data-id="hundred"] strong').click();
    await page.locator('.react-flow__node[data-id="normalize_score"]').click({ modifiers: ['Shift'] });
    await page.keyboard.press('Control+g');
    expect(await actions()).toContainEqual({ flow: 'report', kind: 'extractFlow', ids: expect.arrayContaining(['hundred', 'normalize_score']) });

    // Library drag places an instance where it is dropped.
    await page.getByRole('complementary', { name: 'Library' }).getByText('shout', { exact: true }).dragTo(page.locator('.react-flow__pane'), { targetPosition: { x: 200, y: 500 } });
    expect(await actions()).toContainEqual(expect.objectContaining({ flow: 'report', kind: 'addInstance', target: 'lib:vendor/textutil.py:shout' }));

    await page.getByRole('navigation', { name: 'Canvas path' }).getByRole('button', { name: 'llama-demo' }).click();
    await expect(page.locator('.react-flow__node[data-id="flow:report"]')).toBeVisible();
    await page.getByRole('button', { name: 'Map' }).click();
    await expect(page.locator('.slate-node--folder')).toHaveCount(2);
    await expect(page.locator('.react-flow__node[data-id="ref-clamp"]')).toHaveCount(0);
});

test('docked resizable inspector, on-demand context links, wire type-mismatch warnings, and read-only health report', async ({ page }) => {
    await page.addInitScript(() => {
        const messages: unknown[] = [];
        Object.defineProperty(window, '__slateHostMessages', { value: messages });
        window.acquireVsCodeApi = () => ({ postMessage(message: unknown) { messages.push(message); } });
    });
    await page.goto('/harness.html?demo');
    const actions = async () => (await page.evaluate(() => (window as unknown as { __slateHostMessages: Array<{ type: string; action?: unknown }> }).__slateHostMessages))
        .filter(message => message.type === 'action').map(message => message.action);

    // 1. Context links are hidden until demanded so ordinary wires read as dataflow.
    await expect(page.locator('.slate-edge--data')).toHaveCount(1);
    await expect(page.locator('.slate-edge--context')).toHaveCount(0);
    const ctxToggle = page.getByRole('button', { name: 'Toggle context links' });
    await expect(ctxToggle).toHaveText('0/1 context');
    await expect(ctxToggle).toHaveAttribute('aria-pressed', 'false');

    // Selecting a node shows its context links AND opens the docked inspector without covering the canvas.
    await page.locator('.react-flow__node[data-id="clamp"] strong').first().click();
    await expect(page.locator('.slate-edge--context')).toHaveCount(1);
    await expect(ctxToggle).toHaveText('1/1 context');

    const inspector = page.getByRole('complementary', { name: 'Selected node details' });
    await expect(inspector).toBeVisible();
    const canvasBoxBefore = (await page.locator('.harness-canvas').boundingBox())!;
    const inspectorBoxBefore = (await inspector.boundingBox())!;
    expect(canvasBoxBefore.x + canvasBoxBefore.width).toBeLessThanOrEqual(inspectorBoxBefore.x);

    // Resize the docked inspector via keyboard and pointer drag; canvas stays clear of the inspector.
    const resizer = page.getByRole('separator', { name: 'Resize inspector' });
    await resizer.focus();
    await resizer.press('ArrowLeft');
    const inspectorBoxWider = (await inspector.boundingBox())!;
    const canvasBoxNarrower = (await page.locator('.harness-canvas').boundingBox())!;
    expect(inspectorBoxWider.width).toBeGreaterThan(inspectorBoxBefore.width);
    expect(canvasBoxNarrower.x + canvasBoxNarrower.width).toBeLessThanOrEqual(inspectorBoxWider.x);

    const resizerBox = (await resizer.boundingBox())!;
    await page.mouse.move(resizerBox.x + resizerBox.width / 2, resizerBox.y + resizerBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(resizerBox.x + 60, resizerBox.y + resizerBox.height / 2, { steps: 6 });
    await page.mouse.up();
    const inspectorBoxDragged = (await inspector.boundingBox())!;
    const canvasBoxDragged = (await page.locator('.harness-canvas').boundingBox())!;
    expect(inspectorBoxDragged.width).toBeLessThan(inspectorBoxWider.width);
    expect(canvasBoxDragged.x + canvasBoxDragged.width).toBeLessThanOrEqual(inspectorBoxDragged.x);

    // At an 800px viewport with the 240px library open, resizing the inspector clamps so the canvas keeps >= 260px width.
    await page.setViewportSize({ width: 800, height: 800 });
    await resizer.focus();
    for (let i = 0; i < 15; i++) {
        await resizer.press('ArrowLeft');
    }
    const narrowCanvasBox = (await page.locator('.harness-canvas').boundingBox())!;
    const narrowInspectorBox = (await inspector.boundingBox())!;
    expect(narrowCanvasBox.width).toBeGreaterThanOrEqual(260);
    expect(narrowCanvasBox.x + narrowCanvasBox.width).toBeLessThanOrEqual(narrowInspectorBox.x);

    // At a 750px viewport with the library hidden, the inspector remains docked without covering the canvas.
    await page.setViewportSize({ width: 750, height: 800 });
    await page.getByRole('button', { name: 'Library', exact: true }).click();
    const hiddenLibCanvasBox = (await page.locator('.harness-canvas').boundingBox())!;
    const hiddenLibInspectorBox = (await inspector.boundingBox())!;
    expect(hiddenLibCanvasBox.width).toBeGreaterThanOrEqual(260);
    expect(hiddenLibCanvasBox.x + hiddenLibCanvasBox.width).toBeLessThanOrEqual(hiddenLibInspectorBox.x);
    await page.getByRole('button', { name: 'Library', exact: true }).click();
    await page.setViewportSize({ width: 1280, height: 800 });

    // Clicking the pane clears selection and hides on-demand context links; toggle shows all context links.
    await page.locator('.react-flow__pane').click({ position: { x: 15, y: 15 } });
    await expect(page.locator('.slate-edge--context')).toHaveCount(0);
    await ctxToggle.click();
    await expect(ctxToggle).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.slate-edge--context')).toHaveCount(1);
    await ctxToggle.click();
    await expect(ctxToggle).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('.slate-edge--context')).toHaveCount(0);

    // 2. Type-mismatch warnings on wires warn without blocking connection.
    await page.keyboard.press('Control+k');
    await page.getByLabel('Command palette input').fill('Flow: report');
    await page.keyboard.press('Enter');
    await expect(page.locator('.react-flow__node[data-id="shout"]')).toBeVisible();

    const settledBox = async (selector: string) => {
        const locator = page.locator(selector);
        let previous = await locator.boundingBox();
        for (let attempt = 0; attempt < 50; attempt++) {
            await page.waitForTimeout(80);
            const current = await locator.boundingBox();
            if (previous && current && current.x === previous.x && current.y === previous.y && current.width === previous.width) return current;
            previous = current;
        }
        throw new Error(`${selector} did not settle`);
    };
    const shoutOut = await settledBox('.react-flow__node[data-id="shout"] [data-handleid="out"]');
    const normMaxIn = await settledBox('.react-flow__node[data-id="normalize_score"] [data-handleid="in:maximum"]');
    await page.mouse.move(shoutOut.x + shoutOut.width / 2, shoutOut.y + shoutOut.height / 2);
    await page.mouse.down();
    await page.mouse.move(normMaxIn.x + normMaxIn.width / 2, normMaxIn.y + normMaxIn.height / 2, { steps: 12 });
    await page.mouse.up();
    expect(await actions()).toContainEqual({
        flow: 'report', kind: 'connectData', from: 'shout.out', to: 'normalize_score.in:maximum',
    });
    await expect(page.getByRole('status')).toContainText('⚠ type mismatch: str → int');

    // Feed updated snapshot with the mismatched wire and duplicate nodes for the Health report.
    const nextSnapshot = structuredClone(demoSnapshot);
    nextSnapshot.revision = 2;
    nextSnapshot.flows!.find(f => f.id === 'report')!.flow!.wires.push({
        from: 'shout.out', to: 'normalize_score.in:maximum',
    });
    nextSnapshot.flowPositions = {
        ...nextSnapshot.flowPositions,
        report: {
            hundred: { x: 40, y: 40 },
            shout: { x: 40, y: 260 },
            normalize_score: { x: 420, y: 180 },
        },
    };
    const exactCopy = structuredClone(nextSnapshot.documents[0]);
    exactCopy.id = 'node:clamp_copy';
    exactCopy.path = 'slate/nodes/clamp_copy.json';
    exactCopy.source = 'def clamp_copy(x: int, lo: int, hi: int) -> int:\n    """Exact structural copy."""\n    return max(lo, min(x, hi))\n';
    exactCopy.imports = ['import importlib'];
    exactCopy.units[0] = {
        ...exactCopy.units[0],
        id: 'clamp_copy',
        name: 'clamp_copy',
        qualifiedName: 'clamp_copy',
        signature: 'def clamp_copy(x: int, lo: int, hi: int) -> int',
        params: [{ name: 'x', annotation: 'int', optional: false }, { name: 'lo', annotation: 'int', optional: false }, { name: 'hi', annotation: 'int', optional: false }],
    };
    nextSnapshot.documents.push(exactCopy);
    await page.evaluate(snapshot => window.postMessage({ type: 'snapshot', snapshot }, '*'), nextSnapshot);

    await expect(page.locator('.slate-edge--mismatch')).toHaveCount(1);
    await expect(page.locator('.harness-status')).toContainText('1 type mismatch');
    const mismatchEdgeBox = await settledBox('.slate-edge--mismatch .react-flow__edge-interaction');
    await page.mouse.click(
        mismatchEdgeBox.x + mismatchEdgeBox.width / 2,
        mismatchEdgeBox.y + mismatchEdgeBox.height / 2,
        { button: 'right' },
    );
    const wireMenu = page.getByRole('menu', { name: 'Wire actions' });
    await expect(wireMenu).toContainText('⚠ Type mismatch: str → int');
    await page.keyboard.press('Escape');

    // 3. Read-only Node Health Report shows caveats, unreferenced candidates, duplicates, diff, and navigation.
    const healthBtn = page.getByRole('button', { name: 'Health', exact: true });
    await healthBtn.click();
    const health = page.getByRole('dialog', { name: 'Node health report' });
    await expect(health).toBeVisible();
    await expect(health.getByRole('button', { name: 'Close health report' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('dialog', { name: 'Add node' })).toHaveCount(0);
    expect(await health.evaluate(el => el.contains(document.activeElement))).toBe(true);
    await page.keyboard.press('Control+g');
    expect((await actions()).some(a => a.kind === 'extractFlow')).toBe(false);
    await page.keyboard.press('Escape');
    await expect(health).toHaveCount(0);
    await expect(healthBtn).toBeFocused();
    await healthBtn.click();
    await expect(health).toBeVisible();
    await expect(health.getByText('Read-only', { exact: true })).toBeVisible();
    const caveats = health.getByRole('note', { name: 'Analysis coverage caveats' });
    await expect(caveats).toContainText('never safe to delete automatically');
    await expect(caveats).toContainText('Dynamic import or reflection in clamp_copy');

    const unrefSection = health.getByRole('region', { name: 'Unreferenced candidates' });
    await expect(unrefSection).toContainText('scoring/Grader');
    await expect(unrefSection).toContainText('clamp_copy');

    const exactSection = health.getByRole('region', { name: 'Exact duplicates' });
    await expect(exactSection).toContainText('clamp = clamp_copy');
    await exactSection.getByRole('button', { name: 'Compare clamp vs clamp_copy' }).click();

    const diffSection = health.getByRole('region', { name: 'Diff clamp vs clamp_copy' });
    await expect(diffSection).toBeVisible();
    await expect(diffSection).toContainText('def clamp(value: int, lower: int, upper: int) -> int:');
    await expect(diffSection).toContainText('def clamp_copy(x: int, lo: int, hi: int) -> int:');

    await diffSection.getByRole('button', { name: 'Go to clamp_copy' }).click();
    await expect(health).toHaveCount(0);
    await expect(page.locator('.react-flow__node[data-id="clamp_copy"]')).toHaveClass(/selected/);
});

test('MCP frontier architect live camera sync centers and selects target on focus message', async ({ page }) => {
    await page.goto('/harness.html?demo');
    await expect(page.locator('.react-flow__node[data-id="clamp"]')).toBeVisible();

    // Send live camera focus message
    await page.evaluate(() => {
        window.postMessage({ type: 'focus', target: 'clamp', zoom: 1.2, duration: 100 }, '*');
    });

    // Verify clamp node is selected
    await expect(page.locator('.react-flow__node[data-id="clamp"]')).toHaveClass(/selected/);
    // Exact id wins: name-based fallback must not also select other nodes that reference `clamp`.
    await expect(page.locator('.react-flow__node.selected')).toHaveCount(1);

    // Focusing a different target moves the selection (uses the latest rendered nodes, not a stale list).
    await page.evaluate(() => {
        window.postMessage({ type: 'focus', target: 'definitely-not-a-node', duration: 50 }, '*');
    });
    await expect(page.locator('.react-flow__node.selected')).toHaveCount(0);
    await page.evaluate(() => {
        window.postMessage({ type: 'focus', target: 'clamp', duration: 50 }, '*');
    });
    await expect(page.locator('.react-flow__node[data-id="clamp"]')).toHaveClass(/selected/);
    await page.evaluate(() => {
        window.postMessage({ type: 'focus', region: { x: 50, y: 50, width: 300, height: 200 }, duration: 100 }, '*');
    });
    // Canvas pane remains visible and responsive
    await expect(page.locator('.react-flow__pane')).toBeVisible();
});

test('interactive node annotation overlays (C hotkey, thread, O cycle, Copy Notes) and live agent activity halo', async ({ page }) => {
    await page.goto('/harness.html?demo');
    const clampNode = page.locator('.react-flow__node[data-id="clamp"]');
    const refClampNode = page.locator('.react-flow__node[data-id="ref-clamp"]');
    await expect(clampNode).toBeVisible();
    await expect(refClampNode).toBeVisible();

    // 1. Press C with no node selected -> enters Annotate Mode banner; pressing C again toggles OFF,
    // Escape exits annotate-mode-only with status feedback, and clicking Exit [Esc] exits cleanly.
    await page.keyboard.press('c');
    await expect(page.getByTestId('annotate-mode-banner')).toBeVisible();
    await expect(page.getByTestId('annotate-mode-toggle')).toHaveAttribute('aria-pressed', 'true');
    await page.keyboard.press('c');
    await expect(page.getByTestId('annotate-mode-banner')).toHaveCount(0);
    await expect(page.locator('.harness-statusbar')).toContainText('Annotate mode OFF.');
    await page.keyboard.press('c');
    await expect(page.getByTestId('annotate-mode-banner')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('annotate-mode-banner')).toHaveCount(0);
    await expect(page.locator('.harness-statusbar')).toContainText('Exited annotate mode.');
    await page.keyboard.press('c');
    await expect(page.getByTestId('annotate-mode-banner')).toBeVisible();
    await page.getByTestId('annotate-mode-banner').getByRole('button', { name: /Exit/i }).click();
    await expect(page.getByTestId('annotate-mode-banner')).toHaveCount(0);
    await expect(page.getByTestId('annotate-mode-toggle')).toHaveAttribute('aria-pressed', 'false');

    // Re-enter Annotate Mode; clicking a node opens on-node inline composer.
    await page.keyboard.press('c');
    await expect(page.getByTestId('annotate-mode-banner')).toBeVisible();
    await expect(page.getByTestId('annotate-mode-toggle')).toHaveAttribute('aria-pressed', 'true');

    await clampNode.locator('strong').click();
    await expect(page.getByTestId('annotate-mode-banner')).toHaveCount(0);
    // Only the clicked node opens the composer (not its ref aliases), with unique data-testids.
    const composer = page.getByTestId('node-annotation-composer-clamp');
    await expect(composer).toHaveCount(1);
    await expect(composer).toBeVisible();
    await expect(page.getByTestId('node-annotation-composer-ref-clamp')).toHaveCount(0);

    // Selecting a tag chip (and toggling it off & back on), typing draft, pressing Tab stays inside overlay
    // (does not open Add node), and pressing Escape (with focus on tag chip) resets both on next open.
    const changeTagBtn = composer.getByRole('button', { name: 'change', exact: true });
    await composer.getByTestId('node-annotation-input').fill('   ');
    await composer.getByTestId('node-annotation-input').press('Enter');
    await expect(composer).toBeVisible();
    await composer.getByTestId('node-annotation-input').fill('Transient draft to cancel');
    await changeTagBtn.click();
    await expect(changeTagBtn).toHaveAttribute('aria-pressed', 'true');
    await changeTagBtn.click();
    await expect(changeTagBtn).toHaveAttribute('aria-pressed', 'false');
    await changeTagBtn.click();
    await expect(changeTagBtn).toHaveAttribute('aria-pressed', 'true');
    await changeTagBtn.focus();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('dialog', { name: 'Add node' })).toHaveCount(0);
    await page.keyboard.press('Shift+Tab');
    await expect(page.getByRole('dialog', { name: 'Add node' })).toHaveCount(0);
    await changeTagBtn.focus();
    await page.keyboard.press('Escape');
    await expect(composer).toHaveCount(0);

    // Reopen composer on selected clamp node via topbar Annotate button -> opens composer directly (no annotate mode),
    // and pressing Escape when focus is outside the overlay still closes composer via window Escape handler.
    await page.getByTestId('annotate-mode-toggle').click();
    await expect(composer).toBeVisible();
    await expect(page.getByTestId('annotate-mode-banner')).toHaveCount(0);
    await composer.getByTestId('node-annotation-input').evaluate(el => (el as HTMLElement).blur());
    await page.keyboard.press('Escape');
    await expect(composer).toHaveCount(0);
    await expect(page.locator('.harness-statusbar')).toContainText('Closed note editor.');
    await page.getByTestId('annotate-mode-toggle').click();
    await expect(composer).toBeVisible();
    await composer.getByTestId('node-annotation-input').press('Escape');
    await expect(composer).toHaveCount(0);
    await page.getByTestId('annotate-mode-toggle').click();
    await expect(composer).toBeVisible();
    await composer.getByRole('button', { name: 'Esc', exact: true }).click();
    await expect(composer).toHaveCount(0);

    // Reopen composer on selected clamp node with C -> draft and tag chip must both be reset.
    await page.keyboard.press('c');
    await expect(composer).toBeVisible();
    await expect(composer.getByTestId('node-annotation-input')).toHaveValue('');
    await expect(composer.getByRole('button', { name: 'change', exact: true })).toHaveAttribute('aria-pressed', 'false');

    // Pick 'fix' tag, type comment, press Enter -> overlay pins directly on top of clamp node.
    await composer.getByRole('button', { name: 'fix', exact: true }).click();
    const input = composer.getByTestId('node-annotation-input');
    await input.fill('Handle lower > upper edge case');
    await input.press('Enter');

    // data-testids are unique between definition node (`clamp`) and ref alias (`ref-clamp`).
    const overlay = page.getByTestId('node-annotation-overlay-clamp');
    const refOverlay = page.getByTestId('node-annotation-overlay-ref-clamp');
    await expect(overlay).toHaveCount(1);
    await expect(overlay).toBeVisible();
    await expect(refOverlay).toHaveCount(1);
    await expect(refOverlay).toBeVisible();
    await expect(overlay).toContainText('Handle lower > upper edge case');
    await expect(overlay).toContainText('fix');
    await expect(overlay).toContainText('OPEN');
    await expect(page.getByTestId('node-annotation-badge-clamp')).toHaveCount(1);
    await expect(page.getByTestId('node-annotation-badge-clamp')).toContainText('1');
    await expect(page.getByTestId('node-annotation-badge-ref-clamp')).toHaveCount(1);
    await expect(page.getByTestId('node-annotation-badge-ref-clamp')).toContainText('1');
    await expect(page.getByTestId('node-annotate-btn-clamp')).toHaveCount(1);
    await expect(page.getByTestId('node-annotate-btn-ref-clamp')).toHaveCount(1);

    // Clicking clamp's badge in expanded mode collapses ONLY clamp without flipping global Overlays: expanded;
    // opening composer on a collapsed node uncollapses it cleanly, and clicking badge collapses/expands back.
    await page.getByTestId('node-annotation-badge-clamp').click();
    await expect(page.getByTestId('overlay-visibility-toggle')).toContainText('expanded');
    await expect(overlay).toHaveCount(0);
    await expect(refOverlay).toBeVisible();
    await page.getByTestId('node-annotate-btn-clamp').click();
    await expect(composer).toBeVisible();
    await composer.getByRole('button', { name: 'Esc', exact: true }).click();
    await expect(overlay).toBeVisible();
    await page.getByTestId('node-annotation-badge-clamp').click();
    await expect(overlay).toHaveCount(0);
    await page.getByTestId('node-annotation-badge-clamp').click();
    await expect(overlay).toBeVisible();

    // Topbar Copy Notes button exports exact compact prompt digest and surfaces clipboard errors honestly.
    await page.evaluate(() => {
        (window as unknown as { __copiedTexts?: string[]; __failClipboard?: boolean }).__copiedTexts = [];
        (window as unknown as { __failClipboard?: boolean }).__failClipboard = false;
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: {
                writeText: (text: string) => {
                    const state = window as unknown as { __copiedTexts: string[]; __failClipboard: boolean };
                    if (state.__failClipboard) return Promise.reject(new Error('Clipboard denied'));
                    state.__copiedTexts.push(text);
                    return Promise.resolve();
                },
            },
        });
    });
    const copyBtn = page.getByTestId('copy-open-notes-btn');
    await expect(copyBtn).toContainText('Copy Notes (1)');
    await copyBtn.click();
    await expect(page.locator('.harness-statusbar')).toContainText('Copied 1 open annotation(s) for agent prompt.');
    const copiedInitial = await page.evaluate(() => (window as unknown as { __copiedTexts: string[] }).__copiedTexts[0]);
    expect(copiedInitial).toContain('@clamp [fix]: Handle lower > upper edge case');

    // 2. Reply inline: clicking Reply toggles open/closed, blank submit is ignored, Escape cancels and clears draft,
    // Enter submits -> Copy Notes includes follow-up, and clipboard failure reports honest error.
    await overlay.getByRole('button', { name: 'Reply to annotation' }).click();
    const replyInput = overlay.getByPlaceholder('Reply to thread…');
    await expect(replyInput).toBeVisible();
    await overlay.getByRole('button', { name: 'Reply to annotation' }).click();
    await expect(replyInput).toHaveCount(0);
    await overlay.getByRole('button', { name: 'Reply to annotation' }).click();
    await replyInput.fill('   ');
    await replyInput.press('Enter');
    await expect(replyInput).toBeVisible();
    await replyInput.fill('Transient reply draft');
    await replyInput.press('Escape');
    await expect(replyInput).toHaveCount(0);
    await overlay.getByRole('button', { name: 'Reply to annotation' }).click();
    await expect(replyInput).toHaveValue('');
    await replyInput.fill('Also test equal bounds');
    await overlay.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(overlay).toContainText('Also test equal bounds');

    await copyBtn.click();
    await expect.poll(async () => page.evaluate(() => (window as unknown as { __copiedTexts: string[] }).__copiedTexts.length)).toBe(2);
    const copiedWithFollowUp = await page.evaluate(() => (window as unknown as { __copiedTexts: string[] }).__copiedTexts[1]);
    expect(copiedWithFollowUp).toContain('@clamp [fix]: Handle lower > upper edge case');
    expect(copiedWithFollowUp).toContain('(follow-up: Also test equal bounds)');

    await page.evaluate(() => { (window as unknown as { __failClipboard: boolean }).__failClipboard = true; });
    await copyBtn.click();
    await expect(page.locator('.harness-statusbar')).toContainText('Clipboard write failed — unable to copy open annotations.');
    await page.evaluate(() => { (window as unknown as { __failClipboard: boolean }).__failClipboard = false; });

    await overlay.getByRole('button', { name: 'Resolve annotation' }).click();
    await expect(overlay).toContainText('RESOLVED');
    await expect(page.getByTestId('copy-open-notes-btn')).toHaveCount(0);

    await overlay.getByRole('button', { name: 'Reopen annotation' }).click();
    await expect(overlay).toContainText('OPEN');
    await expect(page.getByTestId('copy-open-notes-btn')).toContainText('Copy Notes (1)');

    // Tab and Escape while focused on an overlay thread action button (with composer closed) stay harmless.
    await page.keyboard.press('Tab');
    await expect(page.getByRole('dialog', { name: 'Add node' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(overlay).toBeVisible();

    // Missing clipboard API reports honest unavailable message without crashing.
    await page.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    });
    await copyBtn.click();
    await expect(page.locator('.harness-statusbar')).toContainText('Clipboard unavailable — unable to copy open annotations.');

    // 3. Cycle overlay visibility via both O hotkey AND direct topbar Overlays button clicks,
    // including clicking a node badge in `badges` mode to toggle its single-node thread popup.
    const overlayToggle = page.getByTestId('overlay-visibility-toggle');
    await overlayToggle.click();
    await expect(overlayToggle).toContainText('badges');
    await expect(overlay).toHaveCount(0);
    await expect(page.getByTestId('node-annotation-badge-clamp')).toBeVisible();
    await page.getByTestId('node-annotation-badge-clamp').click();
    await expect(overlay).toBeVisible();
    await page.getByTestId('node-annotation-badge-clamp').click();
    await expect(overlay).toHaveCount(0);

    await overlayToggle.click();
    await expect(overlayToggle).toContainText('hidden');
    await expect(page.getByTestId('node-annotation-badge-clamp')).toHaveCount(0);

    await overlayToggle.click();
    await expect(overlayToggle).toContainText('expanded');
    await expect(overlay).toBeVisible();

    await page.keyboard.press('o');
    await expect(overlayToggle).toContainText('badges');
    await page.keyboard.press('o');
    await expect(overlayToggle).toContainText('hidden');
    await expect(page.getByTestId('node-annotation-badge-clamp')).toHaveCount(0);

    // Pinning a new note via "+ Note" button while Overlays: hidden auto-switches to expanded.
    await clampNode.click();
    await page.getByTestId('node-annotate-btn-clamp').click();
    await expect(composer).toBeVisible();
    await composer.getByTestId('node-annotation-input').fill('Pinned from hidden mode');
    await composer.getByTestId('node-annotation-submit').click();
    await expect(overlayToggle).toContainText('expanded');
    await expect(overlay).toBeVisible();
    await expect(overlay).toContainText('Pinned from hidden mode');
    await expect(page.getByTestId('node-annotation-badge-clamp')).toContainText('2');

    // Delete the second note via the per-node × button and verify badge count decrements.
    const deleteBtns = overlay.getByRole('button', { name: 'Delete annotation' });
    await expect(deleteBtns).toHaveCount(2);
    await deleteBtns.nth(1).click();
    await expect(overlay).not.toContainText('Pinned from hidden mode');
    await expect(page.getByTestId('node-annotation-badge-clamp')).toContainText('1');

    // Right-click context menu "Pin overlay note (C)" opens composer on definition, ref, and flow-card nodes.
    await clampNode.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Pin overlay note (C)' }).click();
    await expect(composer).toBeVisible();
    await composer.getByRole('button', { name: 'Esc', exact: true }).click();
    await expect(composer).toHaveCount(0);

    const reportFlowCard = page.locator('.react-flow__node[data-id="flow:report"]');
    await reportFlowCard.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Pin overlay note (C)' }).click();
    const reportComposer = page.getByTestId('node-annotation-composer-flow:report');
    await expect(reportComposer).toBeVisible();
    await reportComposer.getByRole('button', { name: 'Esc', exact: true }).click();
    await expect(reportComposer).toHaveCount(0);

    await refClampNode.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Pin overlay note (C)' }).click();
    const refComposer = page.getByTestId('node-annotation-composer-ref-clamp');
    await expect(refComposer).toBeVisible();
    await refComposer.getByRole('button', { name: 'Esc', exact: true }).click();
    await expect(refComposer).toHaveCount(0);

    // Command palette action "Pin overlay note on clamp (C)" opens composer on clamp.
    await clampNode.locator('strong.slate-node__title').click();
    await page.keyboard.press('/');
    const paletteInput = page.getByLabel('Command palette input');
    await paletteInput.fill('Pin overlay note on clamp');
    await page.getByRole('listbox', { name: 'Commands' }).getByRole('option', { name: /^Pin overlay note on clamp/ }).click();
    await expect(composer).toBeVisible();
    await composer.getByRole('button', { name: 'Esc', exact: true }).click();
    await expect(composer).toHaveCount(0);

    // Cycle full loop back to expanded via O to confirm clean state reset.
    await page.keyboard.press('o');
    await expect(overlayToggle).toContainText('badges');
    await page.keyboard.press('o');
    await expect(overlayToggle).toContainText('hidden');
    await page.keyboard.press('o');
    await expect(overlayToggle).toContainText('expanded');
    await expect(overlay).toBeVisible();

    // 4. Live agent activity halo: deterministic virtual-clock expiry (ttlMs > 0, ttlMs === 0, default 5000ms) and idle clear.
    await page.clock.install();
    await page.evaluate(() => {
        window.postMessage({
            type: 'agentActivity',
            activity: { nodeIds: ['clamp'], phase: 'forging', label: 'Quick pulse', ttlMs: 120 },
        }, '*');
    });
    await expect(page.getByTestId('agent-activity-node-clamp')).toContainText('AGENT · forging');
    await expect(page.getByTestId('status-agent-activity')).toContainText('Quick pulse');
    await page.clock.runFor(150);
    await expect(page.getByTestId('agent-activity-node-clamp')).toHaveCount(0);
    await expect(page.getByTestId('status-agent-activity')).toHaveCount(0);

    // ttlMs: 0 exercises the ttl > 0 false branch (does not auto-expire even after 10s).
    await page.evaluate(() => {
        window.postMessage({
            type: 'agentActivity',
            activity: { nodeIds: ['clamp'], phase: 'wiring', label: 'Pinned halo', ttlMs: 0 },
        }, '*');
    });
    await expect(page.getByTestId('agent-activity-node-clamp')).toContainText('AGENT · wiring');
    await page.clock.runFor(10000);
    await expect(page.getByTestId('agent-activity-node-clamp')).toBeVisible();

    // Omitting ttlMs uses default 5000ms timer (active at 4000ms, expired at 5100ms).
    await page.evaluate(() => {
        window.postMessage({
            type: 'agentActivity',
            activity: { nodeIds: ['clamp'], phase: 'forging', label: 'Forging clamp' },
        }, '*');
    });
    await expect(page.getByTestId('agent-activity-node-clamp')).toHaveCount(1);
    await expect(page.getByTestId('agent-activity-node-clamp')).toContainText('AGENT · forging');
    await expect(page.getByTestId('agent-activity-node-ref-clamp')).toHaveCount(1);
    await expect(page.getByTestId('agent-activity-node-ref-clamp')).toContainText('AGENT · forging');
    await expect(page.getByTestId('status-agent-activity')).toContainText('Forging clamp');
    await page.clock.runFor(4000);
    await expect(page.getByTestId('agent-activity-node-clamp')).toBeVisible();
    await page.clock.runFor(1100);
    await expect(page.getByTestId('agent-activity-node-clamp')).toHaveCount(0);
    await expect(page.getByTestId('agent-activity-node-ref-clamp')).toHaveCount(0);
    await expect(page.getByTestId('status-agent-activity')).toHaveCount(0);

    // Explicit idle clears immediately; activity without label also renders cleanly.
    await page.evaluate(() => {
        window.postMessage({
            type: 'agentActivity',
            activity: { nodeIds: ['clamp'], phase: 'forging', ttlMs: 10000 },
        }, '*');
    });
    await expect(page.getByTestId('agent-activity-node-clamp')).toBeVisible();
    await expect(page.getByTestId('status-agent-activity')).toContainText('AGENT · forging');
    await page.evaluate(() => {
        window.postMessage({ type: 'agentActivity', activity: { phase: 'idle' } }, '*');
    });
    await expect(page.getByTestId('agent-activity-node-clamp')).toHaveCount(0);
    await expect(page.getByTestId('status-agent-activity')).toHaveCount(0);
});

test('annotation overlay & agent activity accessibility (dark/light themes, reduced motion, flow scope reset)', async ({ page }) => {
    await page.goto('/harness.html?demo');
    const clampNode = page.locator('.react-flow__node[data-id="clamp"]');
    await expect(clampNode).toBeVisible();

    // Pin an overlay note on clamp so .slate-node__overlay is open and visible.
    await clampNode.locator('strong').click();
    await page.keyboard.press('c');
    const composer = page.getByTestId('node-annotation-composer-clamp');
    await expect(composer).toBeVisible();
    await composer.getByRole('button', { name: 'fix', exact: true }).click();
    await composer.getByTestId('node-annotation-input').fill('Verify contrast in both themes');
    await composer.getByTestId('node-annotation-input').press('Enter');
    await expect(page.getByTestId('node-annotation-overlay-clamp')).toBeVisible();

    // Clear selection and activate Annotate Mode so .harness-annotate-banner is simultaneously visible,
    // and trigger live agent activity so .slate-node__activity-bar is also visible.
    await page.locator('.react-flow__pane').click({ position: { x: 15, y: 15 } });
    await page.keyboard.press('c');
    await expect(page.getByTestId('annotate-mode-banner')).toBeVisible();
    await page.evaluate(() => {
        window.postMessage({
            type: 'agentActivity',
            activity: { nodeIds: ['clamp'], phase: 'forging', label: 'Forging clamp', ttlMs: 30000 },
        }, '*');
    });
    await expect(page.getByTestId('agent-activity-node-clamp')).toBeVisible();

    const axeInclude = '.harness-topbar, .slate-node__overlay, .slate-node__activity-bar, .harness-annotate-banner';

    // Dark theme: 0 axe accessibility violations + theme screenshot capture.
    await expect(page.locator('html')).toHaveAttribute('data-strata', 'dark');
    const darkResults = await new AxeBuilder({ page }).include(axeInclude).analyze();
    expect(darkResults.violations, JSON.stringify(darkResults.violations, null, 2)).toEqual([]);
    const darkShot = await page.screenshot({ path: 'test-results/annotation-overlay-dark.png' });
    expect(darkShot.byteLength).toBeGreaterThan(0);

    // Toggle to light theme: wait for CSS transitions to settle, then assert 0 axe violations + screenshot capture.
    await page.getByTestId('harness-theme-toggle').click();
    await expect(page.locator('html')).toHaveAttribute('data-strata', 'light');
    await page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished.catch(() => {}))));
    const lightResults = await new AxeBuilder({ page }).include(axeInclude).analyze();
    expect(lightResults.violations, JSON.stringify(lightResults.violations, null, 2)).toEqual([]);
    const lightShot = await page.screenshot({ path: 'test-results/annotation-overlay-light.png' });
    expect(lightShot.byteLength).toBeGreaterThan(0);

    // Toggle back to dark theme.
    await page.getByTestId('harness-theme-toggle').click();
    await expect(page.locator('html')).toHaveAttribute('data-strata', 'dark');

    // Emulate prefers-reduced-motion: reduce and confirm overlay + activity halo render cleanly.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(page.getByTestId('node-annotation-overlay-clamp')).toBeVisible();
    await expect(page.getByTestId('agent-activity-node-clamp')).toBeVisible();
    await expect(page.getByTestId('annotate-mode-banner')).toBeVisible();

    // Switching flows resets annotate mode and any open composer/draft cleanly.
    await page.getByTestId('annotate-mode-toggle').click();
    await expect(page.getByTestId('annotate-mode-banner')).toHaveCount(0);
    await clampNode.locator('strong').click();
    await page.keyboard.press('c');
    await expect(composer).toBeVisible();
    await composer.getByTestId('node-annotation-input').fill('Unfinished root draft');
    await page.keyboard.press('Control+k');
    await page.getByLabel('Command palette input').fill('Flow: report');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('navigation', { name: 'Canvas path' }).getByRole('button', { name: 'report' })).toBeVisible();
    await expect(page.locator('[data-testid^="node-annotation-composer-"]')).toHaveCount(0);
    await expect(page.getByTestId('annotate-mode-banner')).toHaveCount(0);
});

test('annotation overlays post exact noteCreate, noteReply, noteStatus, and noteDelete messages to VS Code host', async ({ page }) => {
    const hostSnapshot = {
        ...demoSnapshot,
        layout: {
            ...demoSnapshot.layout,
            clamp: { x: 120, y: 80 },
        },
        placeholders: [
            ...(demoSnapshot.placeholders ?? []),
            { id: 'flow-card:review', name: 'Review placeholder' },
        ],
        refs: [
            ...(demoSnapshot.refs ?? []),
            { id: 'ref-missing-fn', target: 'missing_fn' },
        ],
        flows: [
            ...(demoSnapshot.flows ?? []).map(entry => entry.id === 'main' && entry.flow ? {
                ...entry,
                flow: {
                    ...entry.flow,
                    instances: [
                        ...entry.flow.instances,
                        { id: 'flow-card:report', kind: 'value' as const, value: '7' },
                        { id: 'call_report', node: 'report' },
                    ],
                },
            } : entry),
            {
                id: 'flow-item:jobs:daily',
                flow: { name: 'flow-item:jobs:daily', inputs: [], outputs: [], instances: [], wires: [] },
            },
            {
                id: 'review',
                flow: { name: 'review', inputs: [], outputs: [], instances: [], wires: [] },
            },
        ],
    };
    await page.addInitScript((initialSnapshot) => {
        const messages: Array<Record<string, unknown>> = [];
        let snap = JSON.parse(JSON.stringify(initialSnapshot));
        let nextNoteSeq = 1;
        Object.defineProperty(window, '__slateHostMessages', { value: messages });
        window.acquireVsCodeApi = () => ({
            postMessage(message: unknown) {
                const msg = message as Record<string, unknown>;
                messages.push(msg);
                const pushSnap = (bumpRevision = true) => {
                    if (bumpRevision) snap = { ...snap, revision: (snap.revision ?? 0) + 1 };
                    window.setTimeout(() => window.postMessage({ type: 'snapshot', snapshot: snap }, '*'), 0);
                };
                if (msg.type === 'ready') {
                    pushSnap(false);
                } else if (msg.type === 'noteCreate') {
                    const id = `host-note-${nextNoteSeq++}`;
                    const nowIso = '2026-12-25T00:00:00.000Z';
                    snap = {
                        ...snap,
                        notes: [
                            ...(snap.notes ?? []),
                            {
                                id,
                                title: msg.title,
                                body: msg.body,
                                attachedTo: msg.attachedTo ?? null,
                                mode: msg.mode,
                                author: 'human',
                                status: 'open',
                                ...(msg.tag ? { tag: msg.tag } : {}),
                                createdAt: nowIso,
                                updatedAt: nowIso,
                            },
                        ],
                    };
                    pushSnap();
                } else if (msg.type === 'noteReply') {
                    snap = {
                        ...snap,
                        notes: (snap.notes ?? []).map((n: Record<string, unknown>) => (
                            n.id === msg.noteId
                                ? {
                                    ...n,
                                    status: 'open',
                                    replies: [
                                        ...((n.replies as unknown[]) ?? []),
                                        { id: `reply-${nextNoteSeq++}`, author: 'human', body: msg.body, createdAt: '2026-12-25T00:01:00.000Z' },
                                    ],
                                }
                                : n
                        )),
                    };
                    pushSnap();
                } else if (msg.type === 'noteStatus') {
                    snap = {
                        ...snap,
                        notes: (snap.notes ?? []).map((n: Record<string, unknown>) => (
                            n.id === msg.noteId ? { ...n, status: msg.status } : n
                        )),
                    };
                    pushSnap();
                } else if (msg.type === 'noteDelete') {
                    snap = {
                        ...snap,
                        notes: (snap.notes ?? []).filter((n: Record<string, unknown>) => n.id !== msg.noteId),
                    };
                    pushSnap();
                }
            },
        });
    }, hostSnapshot);

    await page.goto('/harness.html?demo');
    await expect.poll(() => page.evaluate(() =>
        (window as unknown as { __slateHostMessages: Array<{ type?: string }> }).__slateHostMessages.some(m => m.type === 'ready'),
    )).toBe(true);
    const clampNode = page.locator('.react-flow__node[data-id="clamp"]');
    await expect(clampNode).toBeVisible();

    // 1. Create an overlay note with tag 'fix' -> posts noteCreate with exact fields.
    await clampNode.locator('strong').click();
    await page.keyboard.press('c');
    const composer = page.getByTestId('node-annotation-composer-clamp');
    await expect(composer).toBeVisible();
    await composer.getByRole('button', { name: 'fix', exact: true }).click();
    await composer.getByTestId('node-annotation-input').fill('Guard inverted bounds');
    await composer.getByTestId('node-annotation-input').press('Enter');
    const overlay = page.getByTestId('node-annotation-overlay-clamp');
    await expect(overlay).toBeVisible();
    await expect(overlay).toContainText('Guard inverted bounds');

    // 2. Reply to the host-created note -> posts noteReply.
    // While focused on an overlay control button, Delete/Backspace/Shift+A must NOT post deleteItems or open Add node.
    const hostResolveBtn = overlay.getByRole('button', { name: 'Resolve annotation' });
    await hostResolveBtn.focus();
    await page.keyboard.press('Delete');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Shift+A');
    await expect(page.getByRole('dialog', { name: 'Add node' })).toHaveCount(0);

    await overlay.getByRole('button', { name: 'Reply to annotation' }).click();
    const replyInput = overlay.getByPlaceholder('Reply to thread…');
    await replyInput.fill('Check lower > upper');
    await replyInput.press('Enter');
    await expect(overlay).toContainText('Check lower > upper');

    // 3. Resolve and reopen the note -> posts noteStatus('resolved') and noteStatus('open').
    await overlay.getByRole('button', { name: 'Resolve annotation' }).click();
    await expect(overlay.getByRole('button', { name: 'Reopen annotation' })).toBeVisible();
    await overlay.getByRole('button', { name: 'Reopen annotation' }).click();
    await expect(overlay.getByRole('button', { name: 'Resolve annotation' })).toBeVisible();

    // 4. Delete the note -> posts noteDelete.
    await overlay.getByRole('button', { name: 'Delete annotation' }).click();
    await expect(page.getByTestId('node-annotation-overlay-clamp')).toHaveCount(0);

    // 5. Hide overlays, then create an untagged overlay note -> auto-expands and omits `tag` in noteCreate.
    const overlayToggle = page.getByTestId('overlay-visibility-toggle');
    await page.keyboard.press('o'); // badges
    await page.keyboard.press('o'); // hidden
    await expect(overlayToggle).toContainText('hidden');
    await clampNode.locator('strong').click();
    await page.keyboard.press('c');
    await expect(composer).toBeVisible();
    await composer.getByTestId('node-annotation-input').fill('Untagged follow-up');
    await composer.getByTestId('node-annotation-input').press('Enter');
    await expect(overlayToggle).toContainText('expanded');
    await expect(page.getByTestId('node-annotation-overlay-clamp')).toContainText('Untagged follow-up');

    // 6. Pinning on a flow card literally named `flow-item:jobs:daily` posts canonical
    // `attachedTo: "flow-card:flow-item:jobs:daily"` and attaches visibly back onto that flow card.
    const trickyFlowNode = page.locator('.react-flow__node[data-id="flow:flow-item:jobs:daily"]');
    await expect(trickyFlowNode).toBeVisible();
    await trickyFlowNode.locator('strong').click();
    await page.keyboard.press('c');
    const trickyComposer = page.getByTestId('node-annotation-composer-flow:flow-item:jobs:daily');
    await expect(trickyComposer).toBeVisible();
    await trickyComposer.getByTestId('node-annotation-input').fill('Flow card pin check');
    await trickyComposer.getByTestId('node-annotation-input').press('Enter');
    await expect(page.getByTestId('node-annotation-overlay-flow:flow-item:jobs:daily')).toContainText('Flow card pin check');

    // 7. Pinning on a placeholder literally named `flow-card:review` posts canonical
    // `attachedTo: "placeholder:flow-card:review"` and attaches ONLY to the placeholder (not flow `review`).
    const trickyPlaceholder = page.locator('.react-flow__node[data-id="flow-card:review"]');
    await expect(trickyPlaceholder).toBeVisible();
    await trickyPlaceholder.locator('strong').click();
    await page.keyboard.press('c');
    const phComposer = page.getByTestId('node-annotation-composer-flow-card:review');
    await expect(phComposer).toBeVisible();
    await phComposer.getByTestId('node-annotation-input').fill('Placeholder pin check');
    await phComposer.getByTestId('node-annotation-input').press('Enter');
    await expect(page.getByTestId('node-annotation-overlay-flow-card:review')).toContainText('Placeholder pin check');
    await expect(page.getByTestId('node-annotation-overlay-flow:review')).toHaveCount(0);

    // 8. `focus` resolves `flow-card:report`, `placeholder:flow-card:review`, and `flow-item:main:flow-card%3Areport`.
    await page.evaluate(() => {
        window.postMessage({ type: 'focus', target: 'flow-card:report', duration: 0 }, '*');
    });
    await expect(page.locator('.react-flow__node[data-id="flow:report"] .slate-node')).toHaveClass(/is-selected/);
    await expect(page.locator('.react-flow__node[data-id="flow-card:report"] .slate-node')).not.toHaveClass(/is-selected/);

    await page.evaluate(() => {
        window.postMessage({ type: 'focus', target: 'placeholder:flow-card:review', duration: 0 }, '*');
    });
    await expect(page.locator('.react-flow__node[data-id="flow-card:review"] .slate-node')).toHaveClass(/is-selected/);

    await page.evaluate(() => {
        window.postMessage({ type: 'focus', target: 'flow-item:main:flow-card%3Areport', duration: 0 }, '*');
    });
    await expect(page.locator('.react-flow__node[data-id="flow-card:report"] .slate-node')).toHaveClass(/is-selected/);

    // 9. Live activity halo scoping: `flow-card:report` never highlights value `flow-card:report`,
    // `placeholder:` highlights placeholder, `flow-item:` highlights main value, `activity.flowId` highlights flow + call,
    // bare `missing_fn` highlights broken ref `ref-missing-fn`, and bare `report` highlights both flow card and call instance.
    await page.evaluate(() => {
        window.postMessage({
            type: 'agentActivity',
            activity: { nodeIds: ['flow-card:report'], phase: 'noting', label: 'Replying to report', ttlMs: 30000 },
        }, '*');
    });
    await expect(page.getByTestId('agent-activity-node-flow:report')).toBeVisible();
    await expect(page.getByTestId('agent-activity-node-call_report')).toBeVisible();
    await expect(page.getByTestId('agent-activity-node-flow-card:report')).toHaveCount(0);

    await page.evaluate(() => {
        window.postMessage({
            type: 'agentActivity',
            activity: { nodeIds: ['placeholder:flow-card:review', 'flow-item:main:flow-card%3Areport'], phase: 'noting', label: 'Typed targets', ttlMs: 30000 },
        }, '*');
    });
    await expect(page.getByTestId('agent-activity-node-flow-card:review')).toBeVisible();
    await expect(page.getByTestId('agent-activity-node-flow-card:report')).toBeVisible();

    await page.evaluate(() => {
        window.postMessage({
            type: 'agentActivity',
            activity: { flowId: 'report', phase: 'wiring', label: 'Flow activity', ttlMs: 30000 },
        }, '*');
    });
    await expect(page.getByTestId('agent-activity-node-flow:report')).toBeVisible();
    await expect(page.getByTestId('agent-activity-node-call_report')).toBeVisible();

    await page.evaluate(() => {
        window.postMessage({
            type: 'agentActivity',
            activity: { nodeIds: ['missing_fn'], phase: 'stubbing', label: 'Stubbing missing_fn', ttlMs: 30000 },
        }, '*');
    });
    await expect(page.getByTestId('agent-activity-node-ref-missing-fn')).toBeVisible();

    await page.evaluate(() => {
        window.postMessage({
            type: 'agentActivity',
            activity: { nodeIds: ['report'], phase: 'wiring', label: 'Wiring report', ttlMs: 30000 },
        }, '*');
    });
    await expect(page.getByTestId('agent-activity-node-flow:report')).toBeVisible();
    await expect(page.getByTestId('agent-activity-node-call_report')).toBeVisible();
    await page.evaluate(() => {
        window.postMessage({ type: 'agentActivity', activity: { phase: 'idle' } }, '*');
    });

    // 10. Hotkey guards: C and O do NOT trigger while boardMenu, liveConsentOpen, llamaModalOpen, or diagramExport are open.
    await page.locator('.react-flow__pane').click({ position: { x: 15, y: 15 } });
    // boardMenu guard
    await page.locator('.react-flow__pane').click({ button: 'right', position: { x: 20, y: 20 } });
    await page.keyboard.press('c');
    await page.keyboard.press('o');
    await expect(page.getByTestId('annotate-mode-banner')).toHaveCount(0);
    await expect(overlayToggle).toContainText('expanded');
    await page.locator('.react-flow__pane').click({ position: { x: 15, y: 15 } });
    // liveConsentOpen guard
    await page.getByTestId('flow-live-toggle').click();
    await page.keyboard.press('c');
    await page.keyboard.press('o');
    await expect(page.getByTestId('annotate-mode-banner')).toHaveCount(0);
    await expect(overlayToggle).toContainText('expanded');
    await page.getByRole('button', { name: 'Cancel' }).click();
    // llamaModalOpen guard
    await page.getByTestId('llama-health-dot').click();
    await page.keyboard.press('c');
    await page.keyboard.press('o');
    await expect(page.getByTestId('annotate-mode-banner')).toHaveCount(0);
    await expect(overlayToggle).toContainText('expanded');
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    // diagramExport guard
    await page.getByRole('button', { name: 'Map', exact: true }).click();
    await page.getByTestId('export-mermaid-btn').click();
    await page.keyboard.press('c');
    await page.keyboard.press('o');
    await expect(page.getByTestId('annotate-mode-banner')).toHaveCount(0);
    await expect(overlayToggle).toContainText('expanded');
    await page.getByRole('button', { name: 'Close export preview' }).click();

    const messages = await page.evaluate(
        () => (window as unknown as { __slateHostMessages: Array<Record<string, unknown>> }).__slateHostMessages,
    );
    // Delete/Backspace pressed while focused on overlay controls must never post deleteItems.
    expect(messages.filter(m => m.type === 'action' && (m.action as { kind?: string } | undefined)?.kind === 'deleteItems')).toEqual([]);
    const noteCreates = messages.filter(m => m.type === 'noteCreate');
    expect(noteCreates).toHaveLength(4);
    expect(noteCreates[0]).toEqual({
        type: 'noteCreate',
        requestId: 'pin-1',
        revision: demoSnapshot.revision,
        mode: 'overlay',
        attachedTo: 'clamp',
        title: 'Guard inverted bounds',
        body: 'Guard inverted bounds',
        tag: 'fix',
    });
    expect(noteCreates[1]).toEqual({
        type: 'noteCreate',
        requestId: 'pin-2',
        revision: demoSnapshot.revision + 5,
        mode: 'overlay',
        attachedTo: 'clamp',
        title: 'Untagged follow-up',
        body: 'Untagged follow-up',
    });
    expect('tag' in noteCreates[1]).toBe(false);
    expect(noteCreates[2]).toEqual({
        type: 'noteCreate',
        requestId: 'pin-3',
        revision: demoSnapshot.revision + 6,
        mode: 'overlay',
        attachedTo: 'flow-card:flow-item:jobs:daily',
        title: 'Flow card pin check',
        body: 'Flow card pin check',
    });
    expect(noteCreates[3]).toEqual({
        type: 'noteCreate',
        requestId: 'pin-4',
        revision: demoSnapshot.revision + 7,
        mode: 'overlay',
        attachedTo: 'placeholder:flow-card:review',
        title: 'Placeholder pin check',
        body: 'Placeholder pin check',
    });

    expect(messages.filter(m => m.type === 'noteReply')).toEqual([{
        type: 'noteReply',
        revision: demoSnapshot.revision + 1,
        noteId: 'host-note-1',
        body: 'Check lower > upper',
    }]);
    expect(messages.filter(m => m.type === 'noteStatus')).toEqual([
        {
            type: 'noteStatus',
            revision: demoSnapshot.revision + 2,
            noteId: 'host-note-1',
            status: 'resolved',
        },
        {
            type: 'noteStatus',
            revision: demoSnapshot.revision + 3,
            noteId: 'host-note-1',
            status: 'open',
        },
    ]);
    expect(messages.filter(m => m.type === 'noteDelete')).toEqual([{
        type: 'noteDelete',
        revision: demoSnapshot.revision + 4,
        noteId: 'host-note-1',
    }]);
});

test('overlay stacking stays clickable above lower cards and Fit View keeps bottommost threads visible in short panes', async ({ page }) => {
    const stackedSnapshot = {
        ...demoSnapshot,
        layout: {
            clamp: { x: 100, y: 40 },
            'scoring/normalize_score': { x: 100, y: 200 },
            'placeholder-letter': { x: 100, y: 390 },
        },
        flows: [],
        documents: demoSnapshot.documents.filter(doc =>
            doc.path === 'slate/nodes/clamp.json' || doc.path === 'slate/nodes/scoring/normalize_score.json',
        ),
        notes: [
            {
                id: 'ov-clamp-1',
                title: 'Upper card note',
                body: 'Guard inverted bounds on clamp',
                attachedTo: 'clamp',
                mode: 'overlay' as const,
                author: 'human' as const,
                status: 'open' as const,
                tag: 'fix' as const,
                createdAt: '2026-12-25T00:00:00.000Z',
                updatedAt: '2026-12-25T00:00:00.000Z',
            },
            {
                id: 'ov-norm-addressed',
                title: 'Title-only addressed note',
                body: '',
                attachedTo: 'scoring/normalize_score',
                mode: 'overlay' as const,
                author: 'human' as const,
                status: 'addressed' as const,
                replies: [{
                    id: 'rep-agent-1',
                    author: 'agent' as const,
                    body: 'Added divide-by-zero guard',
                    createdAt: '2026-12-25T00:01:00.000Z',
                }],
                createdAt: '2026-12-25T00:00:00.000Z',
                updatedAt: '2026-12-25T00:01:00.000Z',
            },
            {
                id: 'ov-bottom-1',
                title: 'Bottom note 1',
                body: 'First long annotation on the bottommost card to force max-height scrolling.',
                attachedTo: 'placeholder:placeholder-letter',
                mode: 'overlay' as const,
                author: 'human' as const,
                status: 'open' as const,
                createdAt: '2026-12-25T00:00:00.000Z',
                updatedAt: '2026-12-25T00:00:00.000Z',
            },
            {
                id: 'ov-bottom-2',
                title: 'Bottom note 2',
                body: 'Second long annotation on the bottommost card ensuring the popover reaches 200px.',
                attachedTo: 'placeholder:placeholder-letter',
                mode: 'overlay' as const,
                author: 'human' as const,
                status: 'open' as const,
                createdAt: '2026-12-25T00:02:00.000Z',
                updatedAt: '2026-12-25T00:02:00.000Z',
            },
            {
                id: 'ov-bottom-3',
                title: 'Bottom note 3',
                body: 'Third long annotation on the bottommost card with reply field below.',
                attachedTo: 'placeholder:placeholder-letter',
                mode: 'overlay' as const,
                author: 'human' as const,
                createdAt: '2026-12-25T00:03:00.000Z',
                updatedAt: '2026-12-25T00:03:00.000Z',
            },
        ],
    };

    await page.addInitScript((initialSnapshot) => {
        let snap = JSON.parse(JSON.stringify(initialSnapshot));
        window.acquireVsCodeApi = () => ({
            postMessage(message: unknown) {
                const msg = message as Record<string, unknown>;
                const pushSnap = (bump = true) => {
                    if (bump) snap = { ...snap, revision: (snap.revision ?? 0) + 1 };
                    window.setTimeout(() => window.postMessage({ type: 'snapshot', snapshot: snap }, '*'), 0);
                };
                if (msg.type === 'ready') {
                    pushSnap(false);
                } else if (msg.type === 'noteStatus') {
                    snap = {
                        ...snap,
                        notes: (snap.notes ?? []).map((n: Record<string, unknown>) => (
                            n.id === msg.noteId ? { ...n, status: msg.status } : n
                        )),
                    };
                    pushSnap();
                }
            },
        });
    }, stackedSnapshot);

    await page.setViewportSize({ width: 1024, height: 768 });
    await page.goto('/harness.html?demo');

    const clampNode = page.locator('.react-flow__node[data-id="clamp"]');
    const lowerNode = page.locator('.react-flow__node[data-id="scoring/normalize_score"]');
    const bottomNode = page.locator('.react-flow__node[data-id="placeholder-letter"]');
    await expect(clampNode).toBeVisible();
    await expect(lowerNode).toBeVisible();
    await expect(bottomNode).toBeVisible();

    // Addressed status + Agent reply + title-only fallback render cleanly on the lower card.
    const normOverlay = page.getByTestId('node-annotation-overlay-scoring/normalize_score');
    await expect(normOverlay).toContainText('REPLIED');
    await expect(normOverlay).toContainText('Title-only addressed note');
    await expect(normOverlay).toContainText('Agent');
    await expect(normOverlay).toContainText('Added divide-by-zero guard');

    // 1. In `expanded` mode with clamp unselected, clamp's thread sits at z-index 50 in the viewport portal layer,
    // above plain unselected cards, while the clamp card itself is never raised.
    await expect(clampNode).not.toHaveClass(/selected/);
    const clampThread = page.getByTestId('node-annotation-overlay-clamp');
    expect(await clampThread.evaluate(el => el.parentElement?.className)).toBe('react-flow__viewport-portal');
    expect(await clampThread.evaluate(el => getComputedStyle(el).zIndex)).toBe('50');
    expect(await clampNode.evaluate(el => getComputedStyle(el).zIndex)).toBe('0');

    // 2. Switch to `badges` mode and select the lower card directly beneath clamp's overlay (giving lowerNode z-index: 1000).
    await page.keyboard.press('o');
    await expect(page.getByTestId('overlay-visibility-toggle')).toContainText('badges');
    await lowerNode.locator('strong.slate-node__title').click();
    await expect(lowerNode).toHaveClass(/selected/);
    await expect(clampNode).not.toHaveClass(/selected/);

    // Click unselected clamp's badge -> clamp stays unselected, its thread becomes active (z-index: 1100 > 1000),
    // and clicking Resolve inside clamp's overlay succeeds without lowerNode intercepting the click.
    await page.getByTestId('node-annotation-badge-clamp').click();
    const clampOverlay = page.getByTestId('node-annotation-overlay-clamp');
    await expect(clampOverlay).toBeVisible();
    await expect(clampNode).not.toHaveClass(/selected/);
    expect(await clampOverlay.evaluate(el => getComputedStyle(el).zIndex)).toBe('1100');
    expect(await clampNode.evaluate(el => getComputedStyle(el).zIndex)).toBe('0');
    await clampOverlay.getByRole('button', { name: 'Resolve annotation' }).click();
    await expect(clampOverlay).toContainText('RESOLVED');

    // Clicking empty canvas pane lowers the active thread cleanly.
    await page.locator('.react-flow__pane').click({ position: { x: 15, y: 15 } });
    await expect(clampOverlay).toHaveCount(0);

    // 3. Short editor pane: switch back to expanded mode, open a reply input on the bottommost card's
    // max-height thread, click Fit View, and verify both the overlay and reply field stay inside the canvas.
    await page.keyboard.press('o'); // hidden
    await page.keyboard.press('o'); // expanded
    await expect(page.getByTestId('overlay-visibility-toggle')).toContainText('expanded');

    await page.setViewportSize({ width: 960, height: 380 });
    const bottomOverlay = page.getByTestId('node-annotation-overlay-placeholder-letter');
    await expect(bottomOverlay).toBeVisible();
    await bottomOverlay.getByRole('button', { name: 'Reply to annotation' }).last().click();
    const bottomReplyInput = bottomOverlay.getByPlaceholder('Reply to thread…');
    await expect(bottomReplyInput).toBeVisible();

    await page.locator('.react-flow__controls-fitview').click();
    // Wait for Fit View animation (duration: 300ms) to settle and assert geometric containment inside .harness-canvas.
    await expect.poll(async () => {
        const canvasBox = await page.locator('.harness-canvas').boundingBox();
        const overlayBox = await bottomOverlay.boundingBox();
        const replyBox = await bottomReplyInput.boundingBox();
        if (!canvasBox || !overlayBox || !replyBox) return false;
        const canvasBottom = canvasBox.y + canvasBox.height;
        const canvasTop = canvasBox.y;
        return overlayBox.y >= canvasTop - 1
            && overlayBox.y + overlayBox.height <= canvasBottom + 1
            && replyBox.y >= canvasTop - 1
            && replyBox.y + replyBox.height <= canvasBottom + 1;
    }, { timeout: 3000 }).toBe(true);

    // Also exercise `focus` without target/region (both default and explicit duration) using overlay-aware Fit View.
    await page.evaluate(() => {
        window.postMessage({ type: 'focus' }, '*');
        window.postMessage({ type: 'focus', duration: 0 }, '*');
    });
    await expect(bottomOverlay).toBeVisible();
});

test('portal-layer threads: editors beat selected cards and active threads, class frames keep children clickable, stale threads clear, and Fit View honors reduced motion', async ({ page }) => {
    const portalSnapshot = {
        ...demoSnapshot,
        // Grader's frame ends near y 208, so a selected clamp at y 200 sits exactly where Grader's note editor opens.
        // placeholder-letter's thread (below y ~204) overlaps normalize_score's editor (below y ~212) except on its right edge.
        layout: {
            'scoring/Grader': { x: 100, y: 40 },
            clamp: { x: 100, y: 200 },
            'scoring/normalize_score': { x: 420, y: 40 },
            'placeholder-letter': { x: 560, y: 110 },
            'scoring/_prelude': { x: 900, y: 500 },
        },
        flows: [],
        notes: [{
            id: 'ov-grader-1',
            title: 'Grader note',
            body: 'Keep grade pure',
            attachedTo: 'scoring/Grader',
            mode: 'overlay' as const,
            author: 'human' as const,
            status: 'open' as const,
            createdAt: '2026-12-25T00:00:00.000Z',
            updatedAt: '2026-12-25T00:00:00.000Z',
        }, {
            id: 'ov-grade-1',
            title: 'Method note',
            body: 'Method thread',
            attachedTo: 'scoring/Grader.grade',
            mode: 'overlay' as const,
            author: 'human' as const,
            status: 'open' as const,
            createdAt: '2026-12-25T00:00:00.000Z',
            updatedAt: '2026-12-25T00:00:00.000Z',
        }, {
            id: 'ov-letter-1',
            title: 'Letter note',
            body: 'Pick the letter cutoffs from CUTOFFS',
            attachedTo: 'placeholder:placeholder-letter',
            mode: 'overlay' as const,
            author: 'human' as const,
            status: 'open' as const,
            createdAt: '2026-12-25T00:00:00.000Z',
            updatedAt: '2026-12-25T00:00:00.000Z',
        }],
    };
    await page.addInitScript((initialSnapshot) => {
        const messages: unknown[] = [];
        (window as unknown as { __messages: unknown[] }).__messages = messages;
        window.acquireVsCodeApi = () => ({
            postMessage(message: unknown) {
                messages.push(message);
                if ((message as { type?: string }).type === 'ready') {
                    window.setTimeout(() => window.postMessage({ type: 'snapshot', snapshot: initialSnapshot }, '*'), 0);
                }
            },
            getState: () => undefined,
            setState: () => undefined,
        }) as unknown as ReturnType<typeof window.acquireVsCodeApi>;
    }, portalSnapshot);
    await page.goto('/harness.html?demo');

    const node = (id: string) => page.locator(`.react-flow__node[data-id="${id}"]`);
    const zOf = (locator: ReturnType<typeof page.locator>) => locator.evaluate(el => getComputedStyle(el).zIndex);
    /** True when the topmost element at the locator's centre belongs to `container` (nothing covers it). */
    const unobstructed = (locator: ReturnType<typeof page.locator>, container: string) => locator.evaluate((el, testId) => {
        const r = el.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return Boolean(hit?.closest(`[data-testid="${testId}"]`));
    }, container);
    const openNoteEditor = async (id: string) => {
        await node(id).locator('.slate-node__kind').first().hover();
        await page.getByTestId(`node-annotate-btn-${id}`).click();
    };
    /** Select a card by clicking its lower edge (its title may sit under another card's passive thread). */
    const selectCard = async (id: string) => {
        const box = await node(id).boundingBox();
        await page.mouse.click(box!.x + 12, box!.y + box!.height - 6);
        await expect(node(id)).toHaveClass(/selected/);
    };
    await expect(node('scoring/Grader')).toBeVisible();
    await expect(node('clamp')).toBeVisible();

    // 0. Threads sit 6px under their own card at the card's width, including a method nested in a class frame
    // (its absolute position includes the frame's offset), and follow the card while it is dragged.
    const expectUnder = async (id: string) => {
        const card = (await node(id).boundingBox())!;
        const thread = (await page.getByTestId(`node-annotation-overlay-${id}`).boundingBox())!;
        expect(Math.abs(thread.x - (card.x - 1))).toBeLessThan(2);
        expect(Math.abs(thread.width - (card.width + 2))).toBeLessThan(2);
        expect(thread.y - (card.y + card.height)).toBeGreaterThan(3);
        expect(thread.y - (card.y + card.height)).toBeLessThan(8);
    };
    /** Wait (in animation frames, not wall-clock time) until the viewport transform has not changed for 30
     * consecutive frames, so an animated fit has landed before boxes are measured or clicked. */
    const settleViewport = () => page.locator('.react-flow__viewport').evaluate(el => new Promise<void>(resolve => {
        let last = (el as HTMLElement).style.transform;
        let still = 0;
        const tick = () => {
            const now = (el as HTMLElement).style.transform;
            still = now === last ? still + 1 : 0;
            last = now;
            if (still >= 30) resolve();
            else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
    }));
    /** Fit View animates (300 ms); clicking a card before it lands would hit where the card used to be. */
    const fitView = async () => {
        await page.locator('.react-flow__controls-fitview').click();
        await settleViewport();
    };
    // Let the initial overlay-aware fit animation settle before comparing boxes.
    await settleViewport();
    await expectUnder('scoring/Grader.grade');
    await expectUnder('placeholder-letter');
    const letterCard = (await node('placeholder-letter').boundingBox())!;
    await page.mouse.move(letterCard.x + letterCard.width / 2, letterCard.y + 10);
    await page.mouse.down();
    await page.mouse.move(letterCard.x + letterCard.width / 2 + 90, letterCard.y + 70, { steps: 8 });
    const dragged = (await node('placeholder-letter').boundingBox())!;
    expect(dragged.x - letterCard.x).toBeGreaterThan(60);
    expect(dragged.y - letterCard.y).toBeGreaterThan(40);
    await expectUnder('placeholder-letter'); // mid-drag, at the moved position
    await page.mouse.move(letterCard.x + letterCard.width / 2, letterCard.y + 10, { steps: 8 });
    await page.mouse.up();
    const restored = (await node('placeholder-letter').boundingBox())!;
    // Dragged back near its start (React Flow's drag threshold leaves a small offset).
    expect(Math.abs(restored.x - letterCard.x)).toBeLessThan(20);
    expect(Math.abs(restored.y - letterCard.y)).toBeLessThan(20);
    await expectUnder('placeholder-letter');

    // 1. Class frame editor above a selected card (Greptile: "Cards cover class note editors").
    await selectCard('clamp');
    await expect.poll(() => zOf(node('clamp'))).toBe('1000');
    await openNoteEditor('scoring/Grader');
    const graderOverlay = page.getByTestId('node-annotation-overlay-scoring/Grader');
    const graderInput = graderOverlay.getByTestId('node-annotation-input');
    await expect(graderInput).toBeFocused();
    await expect(node('clamp')).toHaveClass(/selected/);
    const graderBox = await graderOverlay.boundingBox();
    const clampBox = await node('clamp').boundingBox();
    expect(graderBox && clampBox && graderBox.y < clampBox.y + clampBox.height && graderBox.y + graderBox.height > clampBox.y).toBe(true);
    await expect.poll(() => zOf(graderOverlay)).toBe('1200');
    await expect.poll(() => zOf(node('scoring/Grader'))).toBe('0');
    expect(await unobstructed(graderInput, 'node-annotation-overlay-scoring/Grader')).toBe(true);
    expect(await unobstructed(graderOverlay.getByTestId('node-annotation-submit'), 'node-annotation-overlay-scoring/Grader')).toBe(true);
    // While the frame's editor is open, the frame is not raised over its own child method.
    expect(await node('scoring/Grader.grade').locator('strong.slate-node__title').evaluate(el => {
        const r = el.getBoundingClientRect();
        return Boolean(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest('.react-flow__node[data-id="scoring/Grader.grade"]'));
    })).toBe(true);
    await graderInput.click();
    await graderInput.fill('Split grade into cutoff lookup');
    await graderOverlay.getByTestId('node-annotation-submit').click();
    expect(await page.evaluate(() => (window as unknown as { __messages: { type: string; attachedTo?: string; body?: string }[] }).__messages
        .filter(m => m.type === 'noteCreate').map(m => [m.attachedTo, m.body]))).toEqual([['scoring/Grader', 'Split grade into cutoff lookup']]);
    await expect(graderOverlay.getByTestId('node-annotation-composer-scoring/Grader')).toHaveCount(0);
    // The just-pinned thread stays open and on top until the selection changes.
    await expect.poll(() => zOf(graderOverlay)).toBe('1100');

    // 1b. A class frame's thread opened from its badge also rises above the selected card.
    await page.keyboard.press('o');
    await expect(page.getByTestId('overlay-visibility-toggle')).toContainText('badges');
    // Switching display mode resets open threads.
    await expect(graderOverlay).toHaveCount(0);
    await page.getByTestId('node-annotation-badge-scoring/Grader').click();
    await expect(node('clamp')).toHaveClass(/selected/);
    await expect.poll(() => zOf(graderOverlay)).toBe('1100');
    const graderBody = graderOverlay.getByText('Keep grade pure');
    const bodyBox = await graderBody.boundingBox();
    const clampNow = await node('clamp').boundingBox();
    expect(bodyBox && clampNow && bodyBox.x + bodyBox.width / 2 < clampNow.x + clampNow.width && bodyBox.y > clampNow.y).toBe(true);
    expect(await unobstructed(graderBody, 'node-annotation-overlay-scoring/Grader')).toBe(true);
    const resolveGrader = graderOverlay.getByRole('button', { name: 'Resolve annotation' });
    await resolveGrader.click();
    expect(await page.evaluate(() => (window as unknown as { __messages: { type: string; noteId?: string; status?: string }[] }).__messages
        .filter(m => m.type === 'noteStatus').map(m => [m.noteId, m.status]))).toEqual([['ov-grader-1', 'resolved']]);
    await page.keyboard.press('o');
    await page.keyboard.press('o');
    await expect(page.getByTestId('overlay-visibility-toggle')).toContainText('expanded');
    // The frame itself was never raised, so its child method stays clickable.
    await node('scoring/Grader.grade').locator('strong.slate-node__title').click();
    await expect(node('scoring/Grader.grade')).toHaveClass(/selected/);

    // 2. Open editor above another card's clicked thread (Greptile: "Active threads cover note editors").
    await openNoteEditor('scoring/normalize_score');
    const normOverlay = page.getByTestId('node-annotation-overlay-scoring/normalize_score');
    const normInput = normOverlay.getByTestId('node-annotation-input');
    const letterOverlay = page.getByTestId('node-annotation-overlay-placeholder-letter');
    await expect(normInput).toBeVisible();
    await expect(letterOverlay).toBeVisible();
    const letterBox = await letterOverlay.boundingBox();
    const normBox = await normOverlay.boundingBox();
    expect(letterBox && normBox && letterBox.x + letterBox.width > normBox.x + normBox.width).toBe(true);
    // Click the exposed right edge of the letter thread: it activates without closing the editor.
    await page.mouse.click(letterBox!.x + letterBox!.width - 8, letterBox!.y + letterBox!.height / 2);
    await expect(letterOverlay).toHaveClass(/slate-node__overlay--active/);
    await expect.poll(() => zOf(letterOverlay)).toBe('1100');
    await expect.poll(() => zOf(normOverlay)).toBe('1200');
    expect(await unobstructed(normInput, 'node-annotation-overlay-scoring/normalize_score')).toBe(true);
    // Escape from a control in letter's thread returns focus to letter's badge and still reaches the canvas,
    // which closes normalize_score's open editor; letter's clicked thread stays active.
    await letterOverlay.getByRole('button', { name: 'Reply to annotation' }).focus();
    await page.keyboard.press('Escape');
    await expect(normOverlay).toHaveCount(0);
    await expect(page.getByTestId('node-annotation-badge-placeholder-letter')).toBeFocused();
    await expect.poll(() => zOf(letterOverlay)).toBe('1100');

    // 3. Old threads never stay raised above a newly selected card (Greptile: "Old threads block selected cards").
    await node('placeholder-letter').locator('.slate-node__kind').first().click();
    await expect(node('placeholder-letter')).toHaveClass(/selected/);
    await expect.poll(() => zOf(letterOverlay)).toBe('1100'); // the selected card's own thread
    await page.keyboard.press('c');
    await expect(letterOverlay.getByTestId('node-annotation-input')).toBeFocused();
    await expect.poll(() => zOf(letterOverlay)).toBe('1200');
    await letterOverlay.getByTestId('node-annotation-input').press('Escape');
    await selectCard('clamp');
    await expect(letterOverlay).not.toHaveClass(/slate-node__overlay--active/);
    await expect.poll(() => zOf(letterOverlay)).toBe('50');
    // A thread activated by clicking also drops back when the selection changes.
    await letterOverlay.click({ position: { x: 20, y: 12 } });
    await expect.poll(() => zOf(letterOverlay)).toBe('1100');
    await node('scoring/normalize_score').locator('strong.slate-node__title').click();
    await expect.poll(() => zOf(letterOverlay)).toBe('50');

    // 3b. Keyboard: a thread opened from its badge with Enter takes focus (it lives outside the card's tab
    // order), Tab walks its controls instead of jumping to the next card, and Escape returns to the badge.
    await page.keyboard.press('o');
    await expect(page.getByTestId('overlay-visibility-toggle')).toContainText('badges');
    await expect(letterOverlay).toHaveCount(0);
    // Clear the selection so the selected normalize_score card (z-index 1000) cannot cover letter's badge.
    await page.locator('.react-flow__pane').click({ position: { x: 15, y: 15 } });
    await expect(page.locator('.react-flow__node.selected')).toHaveCount(0);
    const letterBadge = page.getByTestId('node-annotation-badge-placeholder-letter');
    // Pan the card (and its badge) to just above the bottom edge of the full-size canvas, so its thread would
    // open below the edge: the keyboard open pans the canvas to show the whole thread, and Escape keeps the
    // badge in view. The window is never resized, so the canvas always spans the visible page.
    const paneBox = (await page.locator('.react-flow').boundingBox())!;
    const panLetterToBottomEdge = async () => {
        const cardBeforePan = (await node('placeholder-letter').boundingBox())!;
        const panBy = (paneBox.y + paneBox.height - 8) - (cardBeforePan.y + cardBeforePan.height);
        await page.mouse.move(paneBox.x + 15, paneBox.y + 15);
        await page.mouse.down();
        await page.mouse.move(paneBox.x + 15, paneBox.y + 15 + panBy, { steps: 6 });
        await page.mouse.up();
        await expect.poll(async () => {
            const card = (await node('placeholder-letter').boundingBox())!;
            return Math.round(paneBox.y + paneBox.height - (card.y + card.height));
        }, { message: 'card bottom should sit just above the canvas bottom edge' }).toBeLessThan(20);
    };
    await panLetterToBottomEdge();
    const cardAtEdge = (await node('placeholder-letter').boundingBox())!;
    await expect(letterBadge).toBeInViewport();
    await letterBadge.focus();
    await page.keyboard.press('Enter');
    await expect(letterOverlay).toBeFocused();
    const insidePane = async (locator: ReturnType<typeof page.locator>) => {
        const box = (await locator.boundingBox())!;
        return box.y >= paneBox.y && box.y + box.height <= paneBox.y + paneBox.height;
    };
    await expect.poll(() => insidePane(letterOverlay), { message: 'keyboard-opened thread is revealed inside the canvas' }).toBe(true);
    // Revealing it panned the canvas up.
    expect((await node('placeholder-letter').boundingBox())!.y).toBeLessThan(cardAtEdge.y - 20);
    await expect.poll(() => zOf(letterOverlay)).toBe('1100');
    await page.keyboard.press('Tab');
    await expect(letterOverlay.getByRole('button', { name: 'Reply to annotation' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(letterOverlay.getByRole('button', { name: 'Resolve annotation' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(letterBadge).toBeFocused();
    await expect.poll(() => insidePane(letterBadge), { message: 'badge stays inside the canvas after Escape' }).toBe(true);
    await expect(page.getByRole('dialog', { name: 'Add node' })).toHaveCount(0);
    // Enter on the badge of an open thread closes it and leaves focus on the badge.
    await page.keyboard.press('Enter');
    await expect(letterOverlay).toHaveCount(0);
    await expect(letterBadge).toBeFocused();
    // An editor opened with C on a card at the bottom edge pans into view along with its focused input.
    await panLetterToBottomEdge();
    await node('placeholder-letter').locator('.slate-node__kind').first().click();
    await expect(node('placeholder-letter')).toHaveClass(/selected/);
    await page.keyboard.press('c');
    await expect(letterOverlay.getByTestId('node-annotation-input')).toBeFocused();
    const letterComposer = letterOverlay.getByTestId('node-annotation-composer-placeholder-letter');
    await expect.poll(() => insidePane(letterComposer), { message: 'editor is revealed inside the canvas' }).toBe(true);
    // At the top edge too: with the editor's tag chips panned above the canvas, reopening it with C reveals
    // the whole editor, not just its input row.
    const composerTop = (await letterComposer.boundingBox())!.y;
    await page.mouse.move(paneBox.x + 15, paneBox.y + paneBox.height - 15);
    await page.mouse.down();
    await page.mouse.move(paneBox.x + 15, paneBox.y + paneBox.height - 15 - (composerTop - (paneBox.y - 10)), { steps: 6 });
    await page.mouse.up();
    await expect.poll(async () => (await letterComposer.boundingBox())!.y, { message: 'tag chips sit above the canvas top edge' }).toBeLessThan(paneBox.y);
    await page.keyboard.press('Escape');
    await expect(letterComposer).toHaveCount(0);
    await page.keyboard.press('c');
    await expect(letterOverlay.getByTestId('node-annotation-input')).toBeFocused();
    await expect.poll(() => insidePane(letterComposer), { message: 'whole editor is revealed at the top edge' }).toBe(true);
    // Controls that unmount under focus hand it to the thread, never to the page body: Esc in the editor...
    await page.keyboard.press('Escape');
    await expect(letterOverlay.getByTestId('node-annotation-composer-placeholder-letter')).toHaveCount(0);
    await expect(letterOverlay).toBeFocused();
    // ...and Esc in a reply input.
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    const replyInput = letterOverlay.getByRole('textbox', { name: 'Reply to annotation' });
    await expect(replyInput).toBeFocused();
    await replyInput.press('Escape');
    await expect(replyInput).toHaveCount(0);
    await expect(letterOverlay).toBeFocused();
    // Escape on the badge stays with the badge: React Flow does not unselect its card (closing the thread).
    await letterBadge.focus();
    await page.keyboard.press('Escape');
    await expect(node('placeholder-letter')).toHaveClass(/selected/);
    await expect(letterOverlay).toBeVisible();
    // Cmd/Ctrl+C inside a thread copies text, not the selected cards; on the canvas it copies the cards.
    await fitView();
    await selectCard('clamp');
    await letterBadge.click();
    await letterOverlay.getByRole('button', { name: 'Reply to annotation' }).focus();
    await page.keyboard.press('ControlOrMeta+c');
    await expect(node('clamp')).toHaveClass(/selected/);
    await expect(page.locator('.harness-statusbar')).not.toContainText('Copied');
    await page.locator('.react-flow__pane').focus();
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press('ControlOrMeta+c');
    await expect(page.locator('.harness-statusbar')).toContainText('Copied 1 item(s).');
    // The O cycle hiding a focused thread and its badge leaves focus on the card's "+ Note" button.
    await letterOverlay.getByRole('button', { name: 'Reply to annotation' }).focus();
    await page.keyboard.press('o');
    await expect(page.getByTestId('overlay-visibility-toggle')).toContainText('hidden');
    await expect(letterBadge).toHaveCount(0);
    // ("+ Note" is faded out on an unselected card, but still takes focus and shows while focused.)
    const letterAdd = page.getByTestId('node-annotate-btn-placeholder-letter');
    await expect(letterAdd).toBeFocused();
    await expect(letterAdd).toHaveCSS('opacity', '1');
    // Clicking empty canvas afterwards leaves focus there: the old card's button does not take it back.
    await page.locator('.react-flow__pane').click({ position: { x: 15, y: 15 } });
    await expect(letterAdd).not.toBeFocused();
    await expect(letterAdd).toHaveCSS('opacity', '0');
    await page.keyboard.press('o');
    await page.keyboard.press('o');
    await expect(page.getByTestId('overlay-visibility-toggle')).toContainText('badges');
    await fitView();
    // Closing by keyboard does not leave the thread primed to grab focus: opening the editor next keeps
    // focus in its input; Esc keeps the thread open because the card has notes.
    await selectCard('placeholder-letter');
    await page.keyboard.press('c');
    await expect(letterOverlay.getByTestId('node-annotation-input')).toBeFocused();
    await letterOverlay.getByTestId('node-annotation-input').press('Escape');
    await expect(letterOverlay).toBeVisible();
    await letterBadge.click();
    await expect(letterOverlay).toHaveCount(0);
    // A mouse click on the badge toggles the thread without moving focus into it.
    await letterBadge.click();
    await expect(letterOverlay).toBeVisible();
    await expect(letterOverlay).not.toBeFocused();
    // Selecting the card whose thread is open keeps it open; composing on it and pinning or escaping too.
    await selectCard('placeholder-letter');
    await expect(letterOverlay).toBeVisible();
    const letterInput = letterOverlay.getByTestId('node-annotation-input');
    await page.keyboard.press('c');
    await letterInput.fill('Badge mode pin');
    await letterInput.press('Enter');
    await expect(letterOverlay.getByTestId('node-annotation-composer-placeholder-letter')).toHaveCount(0);
    await expect(letterOverlay).toBeVisible();
    await page.keyboard.press('c');
    await letterInput.press('Escape');
    await expect(letterOverlay.getByTestId('node-annotation-composer-placeholder-letter')).toHaveCount(0);
    await expect(letterOverlay).toBeVisible();
    // Selecting another card closes it.
    await selectCard('clamp');
    await expect(letterOverlay).toHaveCount(0);
    // Cancelling an editor on a card with no notes leaves no thread open: a note that arrives later shows as
    // a badge. Pinning one opens the thread, so the saved note shows in it.
    const pushNotes = (revision: number, extra: Record<string, unknown>[]) => page.evaluate(([base, rev, more]) => {
        window.postMessage({ type: 'snapshot', snapshot: { ...base, revision: rev, notes: [...(base.notes ?? []), ...more] } }, '*');
    }, [portalSnapshot, revision, extra] as const);
    const noteOn = (id: string, body: string, attachedTo = 'scoring/normalize_score') => ({
        id, title: body, body, attachedTo, mode: 'overlay', author: 'agent', status: 'open',
    });
    await selectCard('scoring/normalize_score');
    await page.keyboard.press('c');
    await expect(normInput).toBeFocused();
    await normInput.press('Escape');
    await expect(normOverlay).toHaveCount(0);
    // Focus stays on the card's "+ Note" button, an overlay control, so canvas shortcuts stay off: Delete does
    // not offer to delete the selected card and Tab does not open Add Node.
    await expect(page.getByTestId('node-annotate-btn-scoring/normalize_score')).toBeFocused();
    await page.keyboard.press('Delete');
    await page.keyboard.press('Tab');
    await expect(page.getByRole('dialog', { name: 'Add node' })).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __messages: { type: string; action?: { kind?: string } }[] }).__messages
        .filter(m => m.type === 'action' && m.action?.kind === 'deleteItems'))).toEqual([]);
    await selectCard('clamp');
    await pushNotes(100, [noteOn('agent-1', 'Agent follow-up')]);
    await expect(page.getByTestId('node-annotation-badge-scoring/normalize_score')).toBeVisible();
    await expect(normOverlay).toHaveCount(0);
    await pushNotes(101, []);
    await expect(page.getByTestId('node-annotation-badge-scoring/normalize_score')).toHaveCount(0);
    // A pin the host rejects (`NOTE: …`) opens nothing: a later agent note still shows as a badge.
    await openNoteEditor('scoring/normalize_score');
    await normInput.fill('Rejected pin');
    await normInput.press('Enter');
    // A refresh that lands first (here, an agent note on clamp) must not count as the pin succeeding.
    await pushNotes(102, [noteOn('agent-clamp', 'Unrelated', 'clamp')]);
    await expect(page.getByTestId('node-annotation-badge-clamp')).toBeVisible();
    const lastPinRequest = () => page.evaluate(() => (window as unknown as { __messages: { type: string; requestId?: string }[] }).__messages
        .filter(m => m.type === 'noteCreate').at(-1)?.requestId);
    const rejectedId = await lastPinRequest();
    expect(rejectedId).toMatch(/^pin-\d+$/);
    await page.evaluate(requestId => window.postMessage({ type: 'commandResult', ok: false, message: 'NOTE: layout is locked', requestId }, '*'), rejectedId);
    await expect(page.locator('.harness-statusbar')).toContainText('NOTE: layout is locked');
    await pushNotes(103, [noteOn('agent-2', 'Agent after failure')]);
    await expect(page.getByTestId('node-annotation-badge-scoring/normalize_score')).toBeVisible();
    await expect(normOverlay).toHaveCount(0);
    await pushNotes(104, []);
    // A pin the host saves opens the thread once the note arrives.
    await openNoteEditor('scoring/normalize_score');
    await normInput.fill('Pinned by keyboard');
    await normInput.press('Enter');
    await expect(normOverlay).toHaveCount(0);
    // The editor closed with the card's only thread, so focus lands on its "+ Note" button.
    await expect(page.getByTestId('node-annotate-btn-scoring/normalize_score')).toBeFocused();
    // A failure answering an earlier note command (not this pin's request) does not cancel the pin.
    expect(await lastPinRequest()).not.toBe(rejectedId);
    await page.evaluate(requestId => window.postMessage({ type: 'commandResult', ok: false, message: 'NOTE: invalid note status', requestId }, '*'), rejectedId);
    await expect(page.locator('.harness-statusbar')).toContainText('NOTE: invalid note status');
    await pushNotes(105, [noteOn('human-1', 'Pinned by keyboard')]);
    await expect(normOverlay).toContainText('Pinned by keyboard');
    // A save that lands after you select another card does not reopen the pinned card's thread.
    await selectCard('placeholder-letter');
    await expect(normOverlay).toHaveCount(0);
    await openNoteEditor('scoring/normalize_score');
    await normInput.fill('Saved late');
    await normInput.press('Enter');
    await selectCard('clamp');
    await pushNotes(106, [noteOn('human-1', 'Pinned by keyboard'), noteOn('human-2', 'Saved late')]);
    await expect(page.getByTestId('node-annotation-badge-scoring/normalize_score')).toContainText('2');
    await expect(normOverlay).toHaveCount(0);
    // An agent note that lands while you draft on a card stays visible after Esc.
    await selectCard('placeholder-letter');
    await expect(normOverlay).toHaveCount(0);
    await pushNotes(107, []);
    await openNoteEditor('scoring/normalize_score');
    await pushNotes(108, [noteOn('agent-3', 'Agent while drafting')]);
    await expect(normOverlay).toContainText('Agent while drafting');
    await normInput.press('Escape');
    await expect(normOverlay.getByTestId('node-annotation-composer-scoring/normalize_score')).toHaveCount(0);
    await expect(normOverlay).toContainText('Agent while drafting');
    // Escape from inside letter's open thread closes normalize_score's editor (its card has notes) but keeps
    // letter's thread the open one.
    await page.locator('.react-flow__pane').click({ position: { x: 15, y: 15 } });
    await letterBadge.focus();
    await page.keyboard.press('Enter');
    await expect(letterOverlay).toBeFocused();
    await openNoteEditor('scoring/normalize_score');
    await expect(normInput).toBeFocused();
    await letterOverlay.getByRole('button', { name: 'Reply to annotation' }).focus();
    await page.keyboard.press('Escape');
    await expect(normOverlay).toHaveCount(0);
    await expect(letterOverlay).toBeVisible();
    await expect(letterBadge).toBeFocused();
    await selectCard('clamp');
    await page.keyboard.press('o');
    await page.keyboard.press('o');
    await expect(page.getByTestId('overlay-visibility-toggle')).toContainText('expanded');
    // In a thread taller than its scroll area, C scrolls the thread so the editor below the notes shows.
    await pushNotes(109, Array.from({ length: 6 }, (_, i) => noteOn(`long-${i}`, `Long thread note ${i} with enough words to wrap onto a second line`)));
    await selectCard('scoring/normalize_score');
    await expect(normOverlay).toContainText('Long thread note 5');
    await page.keyboard.press('c');
    await expect(normInput).toBeFocused();
    const normComposer = normOverlay.getByTestId('node-annotation-composer-scoring/normalize_score');
    await expect.poll(async () => {
        const thread = (await normOverlay.boundingBox())!;
        const composer = (await normComposer.boundingBox())!;
        return composer.y >= thread.y - 1 && composer.y + composer.height <= thread.y + thread.height + 1;
    }, { message: 'editor is scrolled into view inside its thread' }).toBe(true);
    expect(await normOverlay.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
    await normInput.press('Escape');
    await pushNotes(110, [noteOn('agent-3', 'Agent while drafting')]);
    await selectCard('clamp');

    // 4. Animated fits (palette "Fit view", duration 300) animate normally but jump instantly under reduced motion.
    /** Run palette "Fit view" while recording the viewport transform on every animation frame; returns the
     * distinct transforms seen, from the pre-fit view to the settled view (settled = 30 unchanged frames). */
    const fitFromPalette = async () => {
        await page.mouse.move(640, 500);
        await page.mouse.wheel(0, 300);
        await page.keyboard.press('Control+k');
        await page.getByRole('listbox', { name: 'Commands' }).waitFor();
        await page.keyboard.type('Fit view');
        await page.evaluate(() => {
            const el = document.querySelector<HTMLElement>('.react-flow__viewport')!;
            const rec = { seen: [el.style.transform], still: 0 };
            (window as unknown as { __fitRec: typeof rec }).__fitRec = rec;
            const tick = () => {
                const t = el.style.transform;
                if (t === rec.seen[rec.seen.length - 1]) rec.still += 1;
                else { rec.seen.push(t); rec.still = 0; }
                if (rec.still < 30 || rec.seen.length === 1) requestAnimationFrame(tick);
            };
            requestAnimationFrame(tick);
        });
        await page.keyboard.press('Enter');
        await expect.poll(() => page.evaluate(() => {
            const rec = (window as unknown as { __fitRec: { seen: string[]; still: number } }).__fitRec;
            return rec.seen.length > 1 && rec.still >= 30;
        })).toBe(true);
        return page.evaluate(() => (window as unknown as { __fitRec: { seen: string[] } }).__fitRec.seen);
    };
    // Animated: the view passes through intermediate transforms on its way to the fit.
    expect((await fitFromPalette()).length).toBeGreaterThan(2);
    // Reduced motion: it jumps straight from the old view to the fit.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    expect(await fitFromPalette()).toHaveLength(2);
});
