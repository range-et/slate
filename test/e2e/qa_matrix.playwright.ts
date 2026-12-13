import { expect, test, type Page } from './coverage-fixture';

// Browser contract tests: a recording host makes assertions deterministic. Host
// persistence and native Undo are exercised by the Extension Host gate.
async function messages(page: Page) {
    return page.evaluate(() => (window as unknown as { __qaMessages: Array<Record<string, any>> }).__qaMessages);
}
async function host(page: Page, message: unknown) {
    await page.evaluate(message => window.postMessage(message, '*'), message);
}
async function command(page: Page, label: string) {
    await page.keyboard.press('Control+k');
    await page.getByLabel('Command palette input').fill(label);
    await page.getByRole('option').filter({ has: page.getByText(label, { exact: true }) }).click();
}
async function select(page: Page, id = 'scoring/normalize_score') {
    await page.locator(`.react-flow__node[data-id="${id}"]`).click();
}

test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
        const messages: unknown[] = [];
        Object.defineProperty(window, '__qaMessages', { value: messages });
        window.acquireVsCodeApi = () => ({ postMessage(message: unknown) { messages.push(message); } });
    });
    await page.goto('/harness.html?demo');
    await expect(page.locator('.react-flow__node[data-id="clamp"]')).toBeVisible();
});

for (const [label, kind] of [
    ['New node file…', 'createNode'], ['New placeholder…', 'createPlaceholder'],
    ['New flow…', 'createFlow'], ['Add library file…', 'addLibrary'],
    ['Describe nodes with llama.cpp', 'describeNodes'], ['Compile project', 'compile'],
    ['Refresh index', 'refreshIndex'], ['Save all files', 'saveWorkspace'],
]) {
    test(`QA command dispatch: ${label}`, async ({ page }) => {
        await command(page, label);
        expect(await messages(page)).toContainEqual(expect.objectContaining({ type: 'action', revision: 1,
            action: expect.objectContaining({ kind }) }));
        await expect(page.getByRole('dialog', { name: 'Command palette' })).toHaveCount(0);
        await host(page, { type: 'commandResult', message: `${label} completed` });
        await expect(page.getByRole('status')).toContainText(`${label} completed`);
    });
}

test('QA describe start, progress, stop, and retry controls follow host state', async ({ page }) => {
    await command(page, 'Describe nodes with llama.cpp');
    await host(page, { type: 'describeState', running: true });
    await host(page, { type: 'commandResult', message: 'Describing 1/3: clamp…' });
    await expect(page.getByRole('status')).toContainText('Describing 1/3');
    await command(page, 'Stop describing');
    expect(await messages(page)).toContainEqual(expect.objectContaining({ action: { kind: 'cancelDescribe' } }));
    await host(page, { type: 'describeState', running: false });
    await command(page, 'Describe nodes with llama.cpp');
    expect((await messages(page)).filter(value => value.action?.kind === 'describeNodes')).toHaveLength(2);
});

test('QA inspector edits intent, contract, code and lock with source identity', async ({ page }) => {
    await select(page);
    await page.getByLabel('Function intent').fill('Return a percentage');
    await page.getByRole('button', { name: 'Save intent', exact: true }).click();
    await page.getByLabel('Function contract').fill('Reject zero maximum');
    await page.getByRole('button', { name: 'Save contract', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Save code', exact: true })).toBeDisabled();
    const editor = page.locator('.node-code-editor .cm-content');
    await editor.fill('def normalize_score(score: int, maximum: int) -> int:\n    return 100');
    await page.getByRole('button', { name: 'Save code', exact: true }).click();
    await page.getByRole('button', { name: 'Lock', exact: true }).click();
    const actions = (await messages(page)).filter(value => value.type === 'action').map(value => value.action);
    expect(actions).toEqual(expect.arrayContaining([
        { kind: 'setAnnotationField', target: 'scoring/normalize_score', field: 'intent', text: 'Return a percentage' },
        { kind: 'setAnnotationField', target: 'scoring/normalize_score', field: 'contract', text: 'Reject zero maximum' },
        { kind: 'setNodeCode', target: 'scoring/normalize_score', code: 'def normalize_score(score: int, maximum: int) -> int:\n    return 100', baseHash: 'sha256:scoring/normalize_score' },
        { kind: 'setLock', target: 'scoring/normalize_score', locked: true },
    ]));
    await page.getByRole('button', { name: 'Open node file', exact: true }).click();
    expect(await messages(page)).toContainEqual({ type: 'reveal', unitId: 'scoring/normalize_score', focus: true });
});

test('QA inline intent Escape cancels; typing shortcuts in fields stays local', async ({ page }) => {
    await page.locator('.react-flow__node[data-id="clamp"]').getByTitle('Click to edit intent').click();
    const editor = page.getByLabel('Edit intent');
    await editor.fill('Do not persist');
    await editor.press('Escape');
    expect((await messages(page)).filter(value => value.action?.kind === 'setAnnotationField')).toEqual([]);
    await select(page);
    await page.getByLabel('Function intent').fill('/');
    await page.getByLabel('Function intent').press('/');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await page.getByLabel('Function intent').press('Enter');
    expect((await messages(page)).filter(value => value.type === 'reveal')).toEqual([]);
});

test('QA board note edit, attach, save and delete preserve note identity', async ({ page }) => {
    await select(page, 'board-note-port');
    await page.getByLabel('Note title').fill('QA note');
    await page.getByLabel('Note body').fill('Check the boundary');
    await page.getByLabel('Attach note to function').selectOption('clamp');
    await page.getByRole('button', { name: 'Save board note', exact: true }).click();
    expect(await messages(page)).toContainEqual({ type: 'noteUpdate', revision: 1, noteId: 'board-note-port',
        title: 'QA note', body: 'Check the boundary', attachedTo: 'clamp' });
    await page.getByLabel('Attach note to function').selectOption('');
    await page.getByRole('button', { name: 'Save board note', exact: true }).click();
    expect(await messages(page)).toContainEqual(expect.objectContaining({ type: 'noteUpdate', attachedTo: null }));
    await page.getByRole('button', { name: 'Delete board note', exact: true }).click();
    expect(await messages(page)).toContainEqual({ type: 'noteDelete', revision: 1, noteId: 'board-note-port' });
    expect((await messages(page)).filter(value => value.action?.kind === 'setNodeCode')).toEqual([]);
});

test('QA generation disabled/error, progress, cancel, retry, accept and undo chain', async ({ page }) => {
    await select(page);
    const generate = page.getByRole('button', { name: 'Generate with llama.cpp', exact: true });
    await expect(generate).toBeDisabled();
    await host(page, { type: 'packetPreview', unitId: 'scoring/normalize_score', error: 'Required context unavailable' });
    await expect(page.locator('.packet-preview')).toContainText('Required context unavailable');
    await expect(generate).toBeDisabled();
    await host(page, { type: 'packetPreview', unitId: 'scoring/normalize_score', packet: {
        items: [], estimatedInputTokens: 100, inputBudgetTokens: 1000, outputBudgetTokens: 200,
    } });
    await generate.click();
    expect(await messages(page)).toContainEqual({ type: 'generate', unitId: 'scoring/normalize_score' });
    await host(page, { type: 'generationStarted', unitId: 'scoring/normalize_score', message: 'Starting generation' });
    await host(page, { type: 'generationProgress', unitId: 'scoring/normalize_score', receivedCharacters: 123 });
    await expect(page.locator('.generation-activity')).toContainText('123 characters');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    expect(await messages(page)).toContainEqual({ type: 'cancelGeneration', unitId: 'scoring/normalize_score' });
    await host(page, { type: 'generationFailed', message: 'Generation cancelled.' });
    await expect(page.getByRole('status')).toContainText('Generation cancelled.');
    await generate.click();
    await host(page, { type: 'proposalReady', proposal: { id: 'qa-proposal', unitId: 'scoring/normalize_score',
        path: 'slate/nodes/scoring/normalize_score.json', candidate: 'def normalize_score(score: int, maximum: int) -> int:\n    return 100', checks: ['Valid Python'] } });
    await page.getByRole('button', { name: 'Accept WorkspaceEdit' }).click();
    expect(await messages(page)).toContainEqual({ type: 'acceptProposal', proposalId: 'qa-proposal' });
    await host(page, { type: 'proposalAccepted', unitId: 'scoring/normalize_score' });
    await expect(page.getByRole('heading', { name: 'Confined proposal' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Undo accepted edit' }).click();
    expect(await messages(page)).toContainEqual({ type: 'undoAccepted' });
});

test('QA stale proposals cannot be accepted', async ({ page }) => {
    await select(page);
    await host(page, { type: 'proposalReady', proposal: { id: 'stale', unitId: 'scoring/normalize_score',
        path: 'slate/nodes/scoring/normalize_score.json', candidate: 'candidate', checks: [] } });
    await host(page, { type: 'proposalStale', proposalId: 'stale', message: 'Source changed; regenerate.' });
    await expect(page.getByRole('button', { name: 'Accept WorkspaceEdit' })).toBeDisabled();
    await expect(page.locator('.proposal-review')).toContainText('Source changed; regenerate.');
    expect((await messages(page)).filter(value => value.type === 'acceptProposal')).toEqual([]);
});

test('QA search empty/stale results can be dismissed and searched again', async ({ page }) => {
    await host(page, { type: 'searchResults', query: 'missing', results: [], stale: true });
    await expect(page.getByRole('status')).toContainText('graph changed; search again');
    const region = page.getByRole('region', { name: 'Search results for missing' });
    await expect(region).toContainText('No indexed code matched.');
    await page.getByRole('button', { name: 'Close search results' }).click();
    await expect(region).toHaveCount(0);
    await page.keyboard.press('Control+k');
    await page.getByLabel('Command palette input').fill('again');
    await page.getByRole('option', { name: /Search code for “again”/ }).click();
    expect(await messages(page)).toContainEqual({ type: 'search', query: 'again', revision: 1 });
});

test('QA library filtering, visibility, Map restriction, and return to Compose', async ({ page }) => {
    const library = page.getByRole('complementary', { name: 'Library' });
    await page.getByLabel('Filter library').fill('shout');
    await expect(library.getByText('shout', { exact: true })).toBeVisible();
    await expect(library.getByText('clamp', { exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'Library', exact: true }).click();
    await expect(library).toHaveCount(0);
    await page.getByRole('button', { name: 'Library', exact: true }).click();
    await expect(library).toBeVisible();
    await page.getByRole('button', { name: 'Map', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Map', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await command(page, 'Add node…');
    await expect(page.getByRole('dialog', { name: 'Add node' })).toHaveCount(0);
    await expect(page.getByRole('status')).toContainText('Switch to Compose');
    await page.getByRole('button', { name: 'Compose', exact: true }).click();
    await command(page, 'Add node…');
    await expect(page.getByRole('dialog', { name: 'Add node' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
});

for (const [id, label, action] of [
    ['ref-clamp', 'Delete reference', { kind: 'deleteItems', ids: ['ref-clamp'] }],
    ['placeholder-letter', 'Delete placeholder', { kind: 'deleteItems', ids: ['placeholder-letter'] }],
    ['placeholder-letter', 'Create node…', { kind: 'placeholderToNode', id: 'placeholder-letter' }],
    ['flow:report', 'Delete flow…', { kind: 'deleteFlow', id: 'report' }],
    ['value', 'Delete value', { kind: 'deleteItems', ids: ['value'] }],
] as const) {
    test(`QA context menu: ${label}`, async ({ page }) => {
        await page.locator(`.react-flow__node[data-id="${id}"]`).click({ button: 'right' });
        await page.getByRole('menuitem', { name: label, exact: true }).click();
        expect(await messages(page)).toContainEqual({ type: 'action', revision: 1, action });
        await expect(page.getByRole('menu')).toHaveCount(0);
    });
}

test('QA literal Escape restores original and blur saves changed value', async ({ page }) => {
    const editor = page.getByLabel('Value of value', { exact: true });
    await editor.fill('99');
    await editor.press('Escape');
    await expect(editor).toHaveValue('42');
    await editor.blur();
    expect((await messages(page)).filter(value => value.action?.kind === 'setValue')).toEqual([]);
    await editor.fill('123');
    await editor.blur();
    expect((await messages(page)).filter(value => value.action?.kind === 'setValue')).toEqual([
        { type: 'action', action: { kind: 'setValue', flow: null, id: 'value', value: '123' } },
    ]);
});

test('QA palette keyboard navigation, Escape, clear selection and reference navigation', async ({ page }) => {
    await select(page, 'ref-clamp');
    await page.getByRole('button', { name: 'Go to definition', exact: true }).click();
    await expect(page.locator('.react-flow__node[data-id="clamp"]')).toHaveClass(/selected/);
    await command(page, 'Clear selection');
    await expect(page.locator('.react-flow__node.selected')).toHaveCount(0);
    await page.mouse.move(0, 0);
    await page.keyboard.press('Control+k');
    const input = page.getByLabel('Command palette input');
    const options = page.getByRole('listbox', { name: 'Commands' }).getByRole('option');
    await expect(options.nth(0)).toHaveAttribute('aria-selected', 'true');
    await input.press('ArrowDown');
    await expect(options.nth(1)).toHaveAttribute('aria-selected', 'true');
    await input.press('ArrowUp');
    await input.press('ArrowUp');
    await expect(options.nth(0)).toHaveAttribute('aria-selected', 'true');
    await input.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('QA statusbar palette button, selection palette commands, context menu refs, library flow pick, search dblclick, and inspector diagnostics', async ({ page }) => {
    await host(page, null);
    await host(page, { type: 'selectUnit', unitId: 'clamp' });
    await expect(page.locator('.react-flow__node[data-id="clamp"]')).toHaveClass(/selected/);

    // Double-click on inline intent paragraph stops propagation without revealing source.
    await page.locator('.react-flow__node[data-id="clamp"] .slate-node__intent').dispatchEvent('dblclick');

    // Empty ContextPicker Enter is a safe no-op.
    await page.getByRole('button', { name: 'Fit View' }).click();
    await select(page, 'clamp');
    const contextInput = page.getByLabel('Add context');
    await contextInput.fill('zzzz_no_match');
    await contextInput.press('Enter');

    // Statusbar button opens the command palette; run Add context from it.
    await page.getByRole('button', { name: '⌘K Commands' }).click();
    await expect(page.getByRole('dialog', { name: 'Command palette' })).toBeVisible();
    await page.getByLabel('Command palette input').fill('Add context: Grader');
    await page.getByRole('option').filter({ has: page.getByText('Add context: Grader', { exact: true }) }).click();

    // Palette commands for selected unit: Generate, Lock, Find references.
    await page.locator('.react-flow__node[data-id="scoring/normalize_score"] strong').click();
    await expect(page.locator('.react-flow__node[data-id="scoring/normalize_score"]')).toHaveClass(/selected/);
    await command(page, 'Generate normalize_score with llama.cpp');
    await command(page, 'Lock normalize_score');
    await command(page, 'Find references of scoring/normalize_score');
    await expect(page.getByRole('status')).toContainText('0 references on the canvas; used in flows report');

    // Palette commands for library toggle, new note, note navigation, flow enter, and delete selected.
    await command(page, 'Hide library');
    await expect(page.getByRole('complementary', { name: 'Library' })).toHaveCount(0);
    await command(page, 'New board note');
    await command(page, 'Note: Port the grading script next');
    await expect(page.locator('.react-flow__node[data-id="board-note-port"]')).toHaveClass(/selected/);
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: 'Fit View' }).click();

    await select(page, 'ref-clamp');
    await command(page, 'Delete selected (1)');
    await command(page, 'Clear selection');

    // Context menu: Find references on unit and flow, Go to definition on ref.
    await page.locator('.react-flow__node[data-id="clamp"] strong').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Find references', exact: true }).click();
    await command(page, 'Clear selection');
    await page.locator('.react-flow__node[data-id="flow:report"] strong').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Find references', exact: true }).click();
    await command(page, 'Clear selection');
    await page.locator('.react-flow__node[data-id="ref-clamp"] strong').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Go to definition', exact: true }).click();

    // Clear selection and fit the canvas after Go to definition centered on clamp, then select and open flow:report via Command Palette.
    await command(page, 'Clear selection');
    await page.getByRole('button', { name: 'Fit View' }).click();
    await select(page, 'flow:report');
    await command(page, 'Open flow report');
    await expect(page.locator('.react-flow__node[data-id="shout"]')).toBeVisible();

    // Library sidebar inside a flow: Show library via palette, Add library file button, and picking an instance inside the flow.
    await command(page, 'Show library');
    const library = page.getByRole('complementary', { name: 'Library' });
    await expect(library).toBeVisible();
    await library.getByRole('button', { name: 'Add library file…' }).click();
    await library.getByText('shout', { exact: true }).click();
    await expect(page.locator('.react-flow__node[data-id="shout"]')).toHaveClass(/selected/);

    // Go to definition on a read-only library instance shows status message.
    await page.locator('.react-flow__node[data-id="shout"]').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Go to definition', exact: true }).click();
    await expect(page.getByRole('status')).toContainText('is read-only library code.');

    // Empty Add-node palette Enter is a safe no-op.
    await command(page, 'Add node…');
    const addInput = page.getByLabel('Add node input');
    await addInput.fill('123_no_match');
    await addInput.press('Enter');
    await addInput.press('Escape');

    // Return to root canvas and double-click a search result.
    await command(page, 'Hide library');
    await page.getByRole('navigation', { name: 'Canvas path' }).getByRole('button', { name: 'llama-demo' }).click();
    await host(page, {
        type: 'searchResults',
        query: 'clamp',
        stale: false,
        results: [{ unitId: 'clamp', path: 'slate/nodes/clamp.json', qualifiedName: 'clamp', signature: null, snippet: 'def clamp', reason: 'exact name', score: 100 }],
    });
    await page.locator('.harness-search-result').dblclick();

    // Snapshot with diagnostics on both a unit node and a module node, plus a ref to a flow.
    await page.evaluate(() => {
        window.postMessage({
            type: 'snapshot',
            snapshot: {
                revision: 2,
                projectName: 'diag-demo',
                refs: [{ id: 'ref-flow', target: 'report' }],
                flows: [{ id: 'report', flow: { name: 'report', inputs: [], outputs: [], instances: [], wires: [], extra: {} } }],
                documents: [
                    {
                        id: 'node:clamp',
                        path: 'slate/nodes/clamp.json',
                        valid: true,
                        stale: false,
                        sourceHash: 'sha256:clamp',
                        version: null,
                        diagnostics: [{ code: 'node-name-mismatch', message: 'File name mismatch', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } }],
                        source: 'def clamp(x: int) -> int:\n    return x\n',
                        units: [{
                            id: 'clamp', identity: 'durable', kind: 'function', name: 'clamp', qualifiedName: 'clamp', parentId: null,
                            ranges: { name: { start: { line: 0, character: 4 }, end: { line: 0, character: 9 } }, declaration: { start: { line: 0, character: 0 }, end: { line: 1, character: 12 } } },
                            annotation: { intent: '', contract: '', dependencies: [], examples: [], locked: false }, decorators: [],
                            signature: 'def clamp(x: int) -> int', parameters: 'x: int', returnAnnotation: 'int',
                            params: [{ name: 'x', annotation: 'int', default: null, kind: 'keyword' }],
                        }],
                    },
                    {
                        id: 'node:broken',
                        path: 'slate/nodes/broken.json',
                        nodeKind: 'prelude',
                        nodeTitle: 'broken',
                        valid: false,
                        stale: false,
                        sourceHash: 'sha256:broken',
                        version: null,
                        diagnostics: [{ code: 'node-format', message: 'Broken node JSON', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } }],
                        units: [],
                    },
                ],
            },
        }, '*');
    });
    await page.getByRole('button', { name: 'Fit View' }).click();
    await select(page, 'clamp');
    await expect(page.locator('.harness-inspector__diagnostic')).toContainText('File name mismatch');
    await select(page, 'broken');
    await expect(page.locator('.harness-inspector__diagnostic')).toContainText('Broken node JSON');
    await page.locator('.react-flow__node[data-id="ref-flow"]').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Open flow', exact: true }).click();
});

test('surfaces JPL-60 node problem badges and split prompt on over-length nodes', async ({ page }) => {
    await host(page, null);
    await page.evaluate(() => {
        window.postMessage({
            type: 'snapshot',
            snapshot: {
                revision: 3,
                projectName: 'jpl60-demo',
                documents: [
                    {
                        id: 'node:oversized',
                        path: 'slate/nodes/oversized.json',
                        valid: true,
                        stale: false,
                        sourceHash: 'sha256:oversized',
                        version: null,
                        diagnostics: [
                            { code: 'jpl60-line-count', message: 'Node "oversized" exceeds JPL-60 limit: 65 lines (>60). Split or refactor into stubs and a flow composition.', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } },
                        ],
                        source: 'def oversized(x: int) -> int:\n    return x\n',
                        units: [{
                            id: 'oversized', identity: 'durable', kind: 'function', name: 'oversized', qualifiedName: 'oversized', parentId: null,
                            ranges: { name: { start: { line: 0, character: 4 }, end: { line: 0, character: 13 } }, declaration: { start: { line: 0, character: 0 }, end: { line: 1, character: 12 } } },
                            annotation: { intent: 'Too long', contract: 'Test', dependencies: [], examples: [], locked: false }, decorators: [],
                            signature: 'def oversized(x: int) -> int', parameters: 'x: int', returnAnnotation: 'int',
                            params: [{ name: 'x', annotation: 'int', default: null, kind: 'keyword' }],
                        }],
                    },
                ],
            },
        }, '*');
    });

    // Check card warning badge
    const badge = page.locator('.react-flow__node[data-id="oversized"] .slate-node__problem');
    await expect(badge).toBeVisible();
    await expect(badge).toHaveAttribute('title', /exceeds JPL-60 limit/);

    // Select node and verify inspector diagnostic + split prompt
    await select(page, 'oversized');
    await expect(page.locator('.harness-inspector__diagnostic')).toContainText('exceeds JPL-60 limit');
    await expect(page.locator('[data-testid="jpl60-split-prompt"]')).toBeVisible();
    await expect(page.locator('[data-testid="jpl60-split-prompt"]')).toContainText('JPL-60 Notice:');
});

test('surfaces live verification badges on canvas nodes and verification inspector controls', async ({ page }) => {
    await host(page, null);
    await page.evaluate(() => {
        window.postMessage({
            type: 'snapshot',
            snapshot: {
                revision: 4,
                projectName: 'verify-demo',
                documents: [
                    {
                        id: 'node:scoring/normalize_score',
                        path: 'slate/nodes/scoring/normalize_score.json',
                        valid: true,
                        stale: false,
                        sourceHash: 'sha256:norm',
                        version: null,
                        diagnostics: [],
                        source: 'def normalize_score(score: int, maximum: int) -> int:\n    return (score * 100) // maximum\n',
                        units: [{
                            id: 'scoring/normalize_score', identity: 'durable', kind: 'function', name: 'normalize_score', qualifiedName: 'scoring.normalize_score', parentId: null,
                            ranges: { name: { start: { line: 0, character: 4 }, end: { line: 0, character: 19 } }, declaration: { start: { line: 0, character: 0 }, end: { line: 1, character: 35 } } },
                            annotation: { intent: 'Normalize score', contract: 'Test', dependencies: [], examples: [], locked: false }, decorators: [],
                            signature: 'def normalize_score(score: int, maximum: int) -> int', parameters: 'score: int, maximum: int', returnAnnotation: 'int',
                            params: [{ name: 'score', annotation: 'int', default: null, kind: 'keyword' }, { name: 'maximum', annotation: 'int', default: null, kind: 'keyword' }],
                        }],
                    },
                ],
                verifications: {
                    'scoring/normalize_score': {
                        nodeId: 'scoring/normalize_score',
                        state: 'passed',
                        timestamp: Date.now(),
                        sourceHash: 'sha256:norm',
                        pydanticValid: true,
                        testsPassed: 3,
                        testsTotal: 3,
                        diagnostics: ['Pytest passed; mutmut mutation testing passed (0 mutants survived).'],
                    },
                },
            },
        }, '*');
    });

    // 1. Check canvas verification badge
    const badge = page.locator('.react-flow__node[data-id="scoring/normalize_score"] [data-testid="verification-badge-passed"]');
    await expect(badge).toBeVisible();
    await expect(badge).toContainText(/passed/i);

    // 2. Select node and verify inspector details
    await select(page, 'scoring/normalize_score');
    await expect(page.locator('[data-testid="inspector-verification-badge"]')).toContainText(/passed/i);
    await expect(page.locator('.verification-summary__tests')).toContainText('3/3 pytest checks passed');

    // 3. Test inspector action buttons
    await page.locator('[data-testid="btn-verify-node"]').click();
    expect(await messages(page)).toContainEqual(expect.objectContaining({
        type: 'verifyNode',
        unitId: 'scoring/normalize_score',
    }));

    await page.locator('[data-testid="btn-try-revisions"]').click();
    expect(await messages(page)).toContainEqual(expect.objectContaining({
        type: 'tryRevisions',
        unitId: 'scoring/normalize_score',
        maxRevisions: 3,
    }));

    // 4. Update verification to mutant_survived and verify badge and diff
    await page.evaluate(() => {
        window.postMessage({
            type: 'verificationStatus',
            result: {
                nodeId: 'scoring/normalize_score',
                state: 'mutant_survived',
                timestamp: Date.now(),
                sourceHash: 'sha256:norm',
                pydanticValid: true,
                testsPassed: 3,
                testsTotal: 3,
                survivingMutants: 1,
                totalMutants: 4,
                mutantDiff: '--- score * 100\n+++ score * 101',
                diagnostics: ['1 surviving mutant(s) detected by mutmut.'],
            },
        }, '*');
    });

    const mutantBadge = page.locator('.react-flow__node[data-id="scoring/normalize_score"] [data-testid="verification-badge-mutant_survived"]');
    await expect(mutantBadge).toBeVisible();
    await expect(page.locator('.verification-summary__mutation')).toContainText('1 surviving / 4 mutants');
});

test('surfaces Used-by-N badge, shared-definition banner with Fork, and navigable call sites in Inspector (S-502)', async ({ page }) => {
    await host(page, null);
    await page.evaluate(() => {
        window.postMessage({
            type: 'snapshot',
            snapshot: {
                revision: 5,
                projectName: 'usage-demo',
                documents: [
                    {
                        id: 'node:math/clamp',
                        path: 'slate/nodes/math/clamp.json',
                        valid: true,
                        stale: false,
                        sourceHash: 'sha256:clamp',
                        version: null,
                        diagnostics: [],
                        source: 'def clamp(value: int, minimum: int, maximum: int) -> int:\n    return min(max(value, minimum), maximum)\n',
                        units: [{
                            id: 'math/clamp', identity: 'durable', kind: 'function', name: 'clamp', qualifiedName: 'math.clamp', parentId: null,
                            ranges: { name: { start: { line: 0, character: 4 }, end: { line: 0, character: 9 } }, declaration: { start: { line: 0, character: 0 }, end: { line: 1, character: 45 } } },
                            annotation: { intent: 'Clamp value', contract: 'Test', dependencies: [], examples: [], locked: false }, decorators: [],
                            signature: 'def clamp(value: int, minimum: int, maximum: int) -> int', parameters: 'value: int, minimum: int, maximum: int', returnAnnotation: 'int',
                            params: [{ name: 'value', annotation: 'int', default: null, kind: 'keyword' }],
                        }],
                    },
                ],
                usages: {
                    'math/clamp': {
                        nodeId: 'math/clamp',
                        totalUses: 3,
                        instanceCount: 2,
                        dependencyCount: 1,
                        contextCount: 1,
                        callSites: [
                            { kind: 'root_instance', instanceId: 'clamp_root_1', label: 'Root canvas (clamp_root_1)' },
                            { kind: 'flow_instance', flowId: 'subflow_1', instanceId: 'clamp_flow_1', label: 'Flow "subflow_1" (clamp_flow_1)' },
                            { kind: 'code_dependency', nodeId: 'normalize', label: 'Code reference in normalize' },
                        ],
                        contextUsers: ['report_generator'],
                    },
                },
            },
        }, '*');
    });

    // 1. Check Used-by-N badge on the canvas card
    const ubadge = page.locator('.react-flow__node[data-id="math/clamp"] [data-testid="node-usage-badge"]');
    await expect(ubadge).toBeVisible();
    await expect(ubadge).toContainText('3 uses');

    // 2. Select node and verify shared definition banner and fork button
    await select(page, 'math/clamp');
    const sharedBanner = page.locator('[data-testid="shared-edit-banner"]');
    await expect(sharedBanner).toBeVisible();
    await expect(sharedBanner).toContainText('Editing affects 3 uses across the project');

    const forkBtn = sharedBanner.locator('button', { hasText: 'Fork definition' });
    await expect(forkBtn).toBeVisible();
    await forkBtn.click();

    expect(await messages(page)).toContainEqual(expect.objectContaining({
        type: 'action',
        action: expect.objectContaining({
            kind: 'forkDefinition',
            target: 'math/clamp',
        }),
    }));

    // 3. Verify Usages section and call sites list
    const usagesSection = page.locator('[data-testid="node-usages-section"]');
    await expect(usagesSection).toBeVisible();
    await expect(usagesSection).toContainText('Usages (3)');
    await expect(usagesSection).toContainText('Root canvas (clamp_root_1)');
    await expect(usagesSection).toContainText('Flow "subflow_1" (clamp_flow_1)');
    await expect(usagesSection).toContainText('Code reference in normalize');
    await expect(usagesSection).toContainText('Prompt context only (1): report_generator');
});

test('surfaces Run/Stop flow controls, execution status badge, node execution badges, observed values, and Inspector execution section (S-600)', async ({ page }) => {
    await host(page, null);

    // 1. Verify Run flow button is visible in topbar and posts runFlow on click
    const runBtn = page.getByTestId('flow-run-button');
    await expect(runBtn).toBeVisible();
    await runBtn.click();

    expect(await messages(page)).toContainEqual(expect.objectContaining({
        type: 'runFlow',
        flowId: 'main',
    }));

    // 2. Post running execution state and verify Stop button appears
    await page.evaluate(() => {
        window.postMessage({
            type: 'executionStatus',
            execution: {
                runId: 'run-test-1',
                flowId: 'main',
                status: 'running',
                observations: [],
                valuesByUse: {},
            },
        }, '*');
    });

    const stopBtn = page.getByTestId('flow-stop-button');
    await expect(stopBtn).toBeVisible();
    const statusBadge = page.getByTestId('status-execution-badge');
    await expect(statusBadge).toBeVisible();
    await expect(statusBadge).toContainText('Running…');

    // Click Stop button
    await stopBtn.click();
    expect(await messages(page)).toContainEqual(expect.objectContaining({
        type: 'stopFlow',
    }));

    // 3. Post completed execution state with node observations
    await page.evaluate(() => {
        window.postMessage({
            type: 'snapshot',
            snapshot: {
                revision: 10,
                projectName: 'demo_proj',
                layout: { clamp: { x: 100, y: 100 } },
                documents: [
                    {
                        id: 'node:clamp',
                        path: 'slate/nodes/clamp.json',
                        valid: true,
                        stale: false,
                        sourceHash: 'sha256:clamp',
                        version: null,
                        diagnostics: [],
                        source: 'def clamp(value: int, lower: int, upper: int) -> int:\n    return max(lower, min(value, upper))\n',
                        units: [{
                            id: 'clamp', identity: 'durable', kind: 'function', name: 'clamp', qualifiedName: 'clamp', parentId: null,
                            ranges: { name: { start: { line: 0, character: 4 }, end: { line: 0, character: 9 } }, declaration: { start: { line: 0, character: 0 }, end: { line: 1, character: 40 } } },
                            annotation: { intent: 'Clamp value', contract: 'Test', dependencies: [], examples: [], locked: false }, decorators: [],
                            signature: 'def clamp(value: int, lower: int, upper: int) -> int', parameters: 'value: int, lower: int, upper: int', returnAnnotation: 'int',
                            params: [{ name: 'value', annotation: 'int', default: null, kind: 'keyword' }],
                        }],
                    },
                ],
                execution: {
                    runId: 'run-test-2',
                    flowId: 'main',
                    status: 'completed',
                    durationMs: 120,
                    exitCode: 0,
                    observations: [
                        {
                            path: [],
                            instanceId: 'clamp',
                            status: 'executed',
                            inputs: { 'in:value': { type: 'int', repr: '42', json: 42 } },
                            outputs: { out: { type: 'int', repr: '42', json: 42 } },
                        },
                    ],
                    valuesByUse: {
                        '::clamp::out': { type: 'int', repr: '42', json: 42 },
                    },
                },
            },
        }, '*');
    });

    // 4. Verify completed badge and node card values
    await expect(statusBadge).toContainText('✓ Run 0.12s');

    const nodeBadge = page.locator('.react-flow__node[data-id="clamp"] [data-testid="execution-badge-executed"]');
    await expect(nodeBadge).toBeVisible();
    await expect(nodeBadge).toContainText('● run');

    const observedPills = page.locator('.react-flow__node[data-id="clamp"] [data-testid="node-observed-values"]');
    await expect(observedPills).toBeVisible();
    await expect(observedPills).toContainText('42');

    // 5. Select node and verify Execution & Values section in Inspector
    await page.getByRole('button', { name: 'Fit View' }).click();
    await select(page, 'clamp');
    const inspectorSection = page.locator('[data-testid="inspector-execution-section"]');
    await expect(inspectorSection).toBeVisible();
    await expect(inspectorSection).toContainText('Execution & Values');
    await expect(inspectorSection).toContainText('executed');
    await expect(inspectorSection).toContainText('in:value');
    await expect(inspectorSection).toContainText('out');
    await expect(inspectorSection).toContainText('42');
});

test('surfaces structured values, editable inputs, wire previews, and pinned viewers (S-601)', async ({ page }) => {
    await host(page, null);

    // 1. Post snapshot with a flow containing value, node, viewer, and wires
    await page.evaluate(() => {
        window.postMessage({
            type: 'snapshot',
            snapshot: {
                revision: 11,
                projectName: 'viewer_e2e_proj',
                layout: {
                    v_val: { x: 50, y: 100 },
                    clamp: { x: 300, y: 100 },
                    viewer_1: { x: 550, y: 100 },
                },
                documents: [
                    {
                        id: 'node:clamp',
                        path: 'slate/nodes/clamp.json',
                        valid: true,
                        stale: false,
                        sourceHash: 'sha256:clamp',
                        version: null,
                        diagnostics: [],
                        source: 'def clamp(value: int, lower: int, upper: int) -> int:\n    return max(lower, min(value, upper))\n',
                        units: [{
                            id: 'clamp', identity: 'durable', kind: 'function', name: 'clamp', qualifiedName: 'clamp', parentId: null,
                            ranges: { name: { start: { line: 0, character: 4 }, end: { line: 0, character: 9 } }, declaration: { start: { line: 0, character: 0 }, end: { line: 1, character: 40 } } },
                            annotation: { intent: 'Clamp value', contract: 'Test', dependencies: [], examples: [], locked: false }, decorators: [],
                            signature: 'def clamp(value: int, lower: int, upper: int) -> int', parameters: 'value: int, lower: int, upper: int', returnAnnotation: 'int',
                            params: [{ name: 'value', annotation: 'int', default: null, kind: 'keyword' }],
                        }],
                    },
                ],
                flows: [
                    {
                        id: 'main',
                        flow: {
                            slate: 3,
                            name: 'main',
                            inputs: [],
                            outputs: [],
                            instances: [
                                { id: 'v_val', kind: 'value', value: '42' },
                                { id: 'clamp', node: 'clamp' },
                                { id: 'viewer_1', kind: 'viewer', pinned: true },
                            ],
                            wires: [
                                { from: 'v_val.out', to: 'clamp.in:value' },
                                { from: 'clamp.out', to: 'viewer_1.in' },
                            ],
                            extra: {},
                        },
                    },
                ],
                execution: {
                    runId: 'run-viewer-1',
                    flowId: 'main',
                    status: 'completed',
                    durationMs: 85,
                    exitCode: 0,
                    observations: [
                        {
                            path: [],
                            instanceId: 'v_val',
                            status: 'executed',
                            outputs: { out: { type: 'int', repr: '42', json: 42 } },
                        },
                        {
                            path: [],
                            instanceId: 'clamp',
                            status: 'executed',
                            inputs: { 'in:value': { type: 'int', repr: '42', json: 42 } },
                            outputs: { out: { type: 'int', repr: '42', json: 42 } },
                        },
                        {
                            path: [],
                            instanceId: 'viewer_1',
                            status: 'executed',
                            inputs: { in: { type: 'int', repr: '42', json: 42 } },
                        },
                    ],
                    valuesByUse: {
                        '::clamp::out': { type: 'int', repr: '42', json: 42 },
                        '::v_val::out': { type: 'int', repr: '42', json: 42 },
                        '::viewer_1::in': { type: 'int', repr: '42', json: 42 },
                    },
                },
            },
        }, '*');
    });

    // 2. Verify Value editor on v_val card
    const valueEditor = page.locator('[data-testid="value-editor"]');
    await expect(valueEditor).toBeVisible();
    await expect(valueEditor).toContainText('number');

    // 3. Verify Pinned Viewer node card
    const viewerNode = page.locator('[data-testid="viewer-node"]');
    await expect(viewerNode).toBeVisible();
    await expect(viewerNode).toContainText('int');
    await expect(viewerNode).toContainText('42');
    await expect(viewerNode.locator('.slate-viewer__btn', { hasText: 'Copy' })).toBeVisible();
    await expect(viewerNode.locator('.slate-viewer__btn', { hasText: 'Unpin' })).toBeVisible();

    // 4. Verify Inspector sections for value and viewer
    await select(page, 'v_val');
    const valInspector = page.locator('[data-testid="inspector-value-section"]');
    await expect(valInspector).toBeVisible();
    await expect(valInspector).toContainText('Input Value');
    await expect(valInspector).toContainText('number');

    await select(page, 'viewer_1');
    const viewerInspector = page.locator('[data-testid="inspector-viewer-section"]');
    await expect(viewerInspector).toBeVisible();
    await expect(viewerInspector).toContainText('Viewer');
    await expect(viewerInspector).toContainText('clamp.out');
    await expect(viewerInspector).toContainText('42');

    // 5. Unpin viewer via button
    await viewerNode.locator('.slate-viewer__btn', { hasText: 'Unpin' }).click();
    expect(await messages(page)).toContainEqual(expect.objectContaining({
        type: 'action',
        action: expect.objectContaining({
            kind: 'deleteItems',
            ids: ['viewer_1'],
        }),
    }));
});

test('surfaces guardrails, cases list, affected flows, and run-guardrails action in Inspector (S-602)', async ({ page }) => {
    await page.evaluate(() => {
        window.postMessage({
            type: 'snapshot',
            snapshot: {
                revision: 12,
                projectName: 'guardrails_e2e_proj',
                layout: {
                    clamp: { x: 300, y: 100 },
                },
                documents: [
                    {
                        id: 'node:clamp',
                        path: 'slate/nodes/clamp.json',
                        valid: true,
                        stale: false,
                        sourceHash: 'sha256:clamp',
                        version: null,
                        diagnostics: [],
                        source: 'def clamp(value: int, lower: int, upper: int) -> int:\n    return max(lower, min(value, upper))\n',
                        units: [{
                            id: 'clamp', identity: 'durable', kind: 'function', name: 'clamp', qualifiedName: 'clamp', parentId: null,
                            ranges: { name: { start: { line: 0, character: 4 }, end: { line: 0, character: 9 } }, declaration: { start: { line: 0, character: 0 }, end: { line: 1, character: 40 } } },
                            annotation: { intent: 'Clamp value', contract: 'Test', dependencies: [], examples: [], locked: false }, decorators: [],
                            signature: 'def clamp(value: int, lower: int, upper: int) -> int', parameters: 'value: int, lower: int, upper: int', returnAnnotation: 'int',
                            params: [{ name: 'value', annotation: 'int', default: null, kind: 'keyword' }],
                        }],
                        cases: [
                            { id: 'case_pos', description: 'clamps positive values', inputs: { value: 50, lower: 0, upper: 100 }, expected: 50 },
                        ],
                    },
                ],
                flows: [
                    {
                        id: 'demo_flow',
                        flow: {
                            slate: 3,
                            name: 'demo_flow',
                            inputs: [],
                            outputs: [],
                            instances: [{ id: 'inst_c', node: 'clamp' }],
                            wires: [],
                            cases: [{ id: 'fc_1', inputs: {}, expected: 50 }],
                            extra: {},
                        },
                    },
                ],
                usages: {
                    clamp: {
                        nodeId: 'clamp',
                        totalUses: 1,
                        instanceCount: 1,
                        dependencyCount: 0,
                        contextCount: 0,
                        callSites: [
                            { kind: 'flow_instance', flowId: 'demo_flow', instanceId: 'inst_c', label: 'Flow "demo_flow" (inst_c)' },
                        ],
                        contextUsers: [],
                    },
                },
                guardrails: {
                    clamp: {
                        nodeId: 'clamp',
                        passed: true,
                        timestamp: Date.now(),
                        nodeCases: { total: 1, passed: 1, failed: 0, failures: [] },
                        affectedFlows: [
                            { flowId: 'demo_flow', flowName: 'demo_flow', totalCases: 1, passedCases: 1, failedCases: 0, failures: [] },
                        ],
                    },
                },
            },
        }, '*');
    });

    // 1. Check canvas node displays guardrails badge
    const clampNode = page.locator('.react-flow__node[data-id="clamp"]');
    await expect(clampNode).toBeVisible();
    await expect(clampNode.locator('[data-testid="guardrail-badge-passed"]')).toBeVisible();

    // 2. Select clamp and check Inspector sections
    await page.getByRole('button', { name: 'Fit View' }).click();
    await select(page, 'clamp');
    const guardrailsSection = page.locator('[data-testid="inspector-guardrails-section"]');
    await expect(guardrailsSection).toBeVisible();
    await expect(guardrailsSection).toContainText('Guardrails & Cases');

    // 3. Check banner
    const banner = page.locator('[data-testid="guardrails-banner"]');
    await expect(banner).toBeVisible();
    await expect(banner).toContainText('All Guardrails Pass');

    // 4. Check node cases list
    const caseList = page.locator('[data-testid="node-case-list"]');
    await expect(caseList).toBeVisible();
    await expect(caseList).toContainText('clamps positive values');

    // 5. Check affected flows
    const affectedFlows = page.locator('[data-testid="guardrails-affected-flows"]');
    await expect(affectedFlows).toBeVisible();
    await expect(affectedFlows).toContainText('Affected Flows');
    await expect(affectedFlows).toContainText('demo_flow');

    // 6. Click "Run Guardrails" button
    await page.locator('[data-testid="btn-run-guardrails"]').click();
    expect(await messages(page)).toContainEqual(expect.objectContaining({
        type: 'action',
        action: expect.objectContaining({
            kind: 'runGuardrails',
            targetNodeId: 'clamp',
        }),
    }));
});

test('Live mode topbar toggle, side-effect consent modal, and status badge (S-603)', async ({ page }) => {
    await page.goto('/harness.html?test=1');

    // 1. Initial snapshot with Live mode inactive and not yet consented
    await page.evaluate(() => {
        window.postMessage({
            type: 'snapshot',
            snapshot: {
                revision: 1,
                projectName: 'LiveDemo',
                documents: [
                    {
                        id: 'calc',
                        path: 'slate/nodes/calc.json',
                        sourceHash: 'sha256:1111',
                        valid: true,
                        stale: false,
                        units: [{
                            id: 'calc',
                            identity: 'durable',
                            kind: 'function',
                            name: 'calc',
                            qualifiedName: 'calc',
                            parentId: null,
                            ranges: {
                                name: { start: { line: 1, character: 4 }, end: { line: 1, character: 8 } },
                                declaration: { start: { line: 1, character: 0 }, end: { line: 2, character: 16 } },
                            },
                            annotation: { intent: 'Perform calculation', contract: 'x: int -> int' },
                            decorators: [],
                        }],
                        diagnostics: [],
                    },
                ],
                flows: [],
                liveMode: {
                    enabled: false,
                    consented: false,
                    flowId: 'main',
                },
            },
        }, '*');
    });

    // 2. Check Live toggle button in topbar
    const liveToggle = page.locator('[data-testid="flow-live-toggle"]');
    await expect(liveToggle).toBeVisible();
    await expect(liveToggle).toContainText('⚡ Live');
    await expect(liveToggle).toHaveAttribute('aria-pressed', 'false');

    // 3. Click Live toggle -> opens Side-Effect Consent Modal
    await liveToggle.click();
    const consentModal = page.locator('[data-testid="live-consent-modal"]');
    await expect(consentModal).toBeVisible();
    await expect(consentModal).toContainText('Enable Live Execution Mode');
    await expect(consentModal).toContainText('No Purity Caching');
    await expect(consentModal).toContainText('Un-sandboxed Execution');

    // 4. Click Cancel button -> closes modal without enabling
    await page.locator('[data-testid="live-consent-cancel-button"]').click();
    await expect(consentModal).not.toBeVisible();

    // 5. Click Live toggle again and click Authorize & Enable Live Mode
    await liveToggle.click();
    await expect(consentModal).toBeVisible();
    await page.locator('[data-testid="live-consent-confirm-button"]').click();
    await expect(consentModal).not.toBeVisible();

    // Verify setLiveMode message dispatched
    expect(await messages(page)).toContainEqual(expect.objectContaining({
        type: 'setLiveMode',
        enabled: true,
        consented: true,
        flowId: 'main',
    }));

    // 6. Update snapshot to reflect Live mode enabled
    await page.evaluate(() => {
        window.postMessage({
            type: 'liveModeStatus',
            liveMode: {
                enabled: true,
                consented: true,
                flowId: 'main',
            },
        }, '*');
    });

    // 7. Verify active state on toggle button and status bar badge
    await expect(liveToggle).toHaveAttribute('aria-pressed', 'true');
    const liveBadge = page.locator('[data-testid="status-live-badge"]');
    await expect(liveBadge).toBeVisible();
    await expect(liveBadge).toContainText('⚡ Live: main');

    // 8. Click Live toggle while active -> disables Live mode
    await liveToggle.click();
    expect(await messages(page)).toContainEqual(expect.objectContaining({
        type: 'setLiveMode',
        enabled: false,
    }));
});

test('Occurrence-aware micro packets: exact packet Inspector view, occurrence badge, neighbor signatures, cases count, and prompt details (S-700)', async ({ page }) => {
    await page.goto('/harness.html?test=1');

    await page.evaluate(() => {
        window.postMessage({
            type: 'snapshot',
            snapshot: {
                revision: 1,
                projectName: 'PacketDemo',
                documents: [
                    {
                        id: 'calc',
                        path: 'slate/nodes/calc.json',
                        sourceHash: 'sha256:1111',
                        valid: true,
                        stale: false,
                        units: [{
                            id: 'calc',
                            identity: 'durable',
                            kind: 'function',
                            name: 'calc',
                            qualifiedName: 'calc',
                            parentId: null,
                            ranges: {
                                name: { start: { line: 1, character: 4 }, end: { line: 1, character: 8 } },
                                declaration: { start: { line: 1, character: 0 }, end: { line: 2, character: 16 } },
                            },
                            annotation: { intent: 'Perform calculation', contract: 'x: int -> int' },
                            decorators: [],
                        }],
                        diagnostics: [],
                    },
                ],
                flows: [
                    {
                        id: 'flow_alpha',
                        flow: {
                            name: 'flow_alpha',
                            inputs: [],
                            outputs: [],
                            instances: [{ id: 'inst_calc_1', node: 'calc' }],
                            wires: [],
                            extra: {},
                        },
                    },
                ],
            },
        }, '*');
    });

    // Select the node
    await page.evaluate(() => {
        window.postMessage({ type: 'selectUnit', unitId: 'calc' }, '*');
    });

    // Provide the occurrence-aware packetPreview
    await page.evaluate(() => {
        window.postMessage({
            type: 'packetPreview',
            unitId: 'calc',
            packet: {
                items: [
                    { id: 'calc', path: 'slate/nodes/calc.json', qualifiedName: 'calc', role: 'target', sourceHash: 'sha256:1111', characters: 60 },
                ],
                estimatedInputTokens: 185,
                inputBudgetTokens: 600,
                outputBudgetTokens: 768,
                omittedNeighbors: ['heavy_math'],
                occurrence: { flowId: 'flow_alpha', instanceId: 'inst_calc_1' },
                prompt: 'You are a constrained local component forge engine.\n\n### Target stub: calc\n```python\ndef calc(x: int) -> int:\n    pass\n```',
                neighbors: [
                    { id: 'add', qualifiedName: 'add', signature: 'def add(a: int, b: int) -> int:', intent: 'Add two numbers' },
                ],
                casesCount: 3,
            },
        }, '*');
    });

    // Check exact packet section in Inspector
    const exactSection = page.locator('[data-testid="inspector-exact-packet"]');
    await expect(exactSection).toBeVisible();

    // Check occurrence badge
    const occBadge = page.locator('[data-testid="packet-occurrence-badge"]');
    await expect(occBadge).toBeVisible();
    await expect(occBadge).toContainText('inst_calc_1');
    await expect(occBadge).toContainText('flow_alpha');

    // Check token bar and cases count
    await expect(exactSection.locator('.packet-tokens')).toContainText('185 / 600 estimated input tokens');
    await expect(exactSection.locator('.packet-tokens')).toContainText('3 cases');

    // Check neighbor signatures
    const neighborsSection = page.locator('[data-testid="packet-neighbors"]');
    await expect(neighborsSection).toBeVisible();
    await expect(neighborsSection).toContainText('def add(a: int, b: int) -> int:');
    await expect(neighborsSection).toContainText('Add two numbers');

    // Check budget omissions
    await expect(exactSection.locator('.omissions')).toContainText('heavy_math');

    // Check expandable exact prompt viewer
    const promptDetails = page.locator('[data-testid="packet-prompt-details"]');
    await expect(promptDetails).toBeVisible();
    const promptPre = page.locator('[data-testid="exact-prompt-preview"]');
    await expect(promptPre).toContainText('You are a constrained local component forge engine.');
    await expect(promptPre).toContainText('def calc(x: int) -> int:');

    // Click Generate with llama.cpp and verify occurrence forwarded
    await page.getByRole('button', { name: 'Generate with llama.cpp', exact: true }).click();
    expect(await messages(page)).toContainEqual(expect.objectContaining({
        type: 'generate',
        unitId: 'calc',
        occurrence: { flowId: 'flow_alpha', instanceId: 'inst_calc_1' },
    }));
});

test('Verified candidates, revision loop, scratch overlay and local LLM health controls (S-701)', async ({ page }) => {
    // 1. LLM health dot and configuration modal
    await host(page, {
        type: 'llamaHealth',
        status: {
            ok: true,
            endpoint: 'http://127.0.0.1:8080',
            model: 'qwen2.5-coder:7b',
            statusText: 'Connected (1 model available)',
            models: ['qwen2.5-coder:7b'],
        },
    });

    const healthDot = page.locator('[data-testid="llama-health-dot"]');
    await expect(healthDot).toBeVisible();
    await expect(healthDot).toContainText('LLM: qwen2.5-coder:7b');

    // Click health dot to open configuration modal
    await healthDot.click();
    const modal = page.locator('[data-testid="llama-modal"]');
    await expect(modal).toBeVisible();
    await expect(modal.locator('[data-testid="llama-modal-status"]')).toContainText('Connected');

    // Change endpoint and test connection
    const endpointInput = page.locator('[data-testid="llama-endpoint-input"]');
    await endpointInput.fill('http://127.0.0.1:11434/v1');
    await page.locator('[data-testid="llama-test-btn"]').click();
    expect(await messages(page)).toContainEqual(expect.objectContaining({
        type: 'checkLlamaHealth',
        endpoint: 'http://127.0.0.1:11434/v1',
    }));

    // Save configuration
    await page.locator('[data-testid="llama-save-btn"]').click();
    expect(await messages(page)).toContainEqual(expect.objectContaining({
        type: 'setLlamaConfig',
        endpoint: 'http://127.0.0.1:11434/v1',
    }));
    await expect(modal).toHaveCount(0);

    // 2. Select node and review proposal with candidate editor
    await select(page, 'scoring/normalize_score');
    await host(page, {
        type: 'packetPreview',
        unitId: 'scoring/normalize_score',
        packet: {
            items: [],
            estimatedInputTokens: 100,
            inputBudgetTokens: 1000,
            outputBudgetTokens: 200,
        },
    });
    await host(page, {
        type: 'proposalReady',
        proposal: {
            id: 'prop-701',
            unitId: 'scoring/normalize_score',
            path: 'slate/nodes/scoring/normalize_score.json',
            candidate: 'def normalize_score(score: int, maximum: int) -> int:\n    return int((score / maximum) * 100)',
            checks: ['Valid Python', 'JPL-60 compliant', 'Pytest unit check generated'],
            retryCount: 2,
            maxRevisions: 3,
        },
    });

    // Verify attempt banner
    const attemptBanner = page.locator('[data-testid="proposal-attempt-banner"]');
    await expect(attemptBanner).toBeVisible();
    await expect(attemptBanner).toContainText('Attempt 2 of 3');

    // Verify editable candidate textarea
    const candidateEditor = page.locator('[data-testid="proposal-candidate-editor"]');
    await expect(candidateEditor).toBeVisible();
    await expect(candidateEditor).toHaveValue(/normalize_score/);

    // Edit candidate
    const editedCandidate = 'def normalize_score(score: int, maximum: int) -> int:\n    if maximum == 0: return 0\n    return int((score / maximum) * 100)';
    await candidateEditor.fill(editedCandidate);

    // 3. Scratch-overlay candidate verification
    await page.locator('[data-testid="verify-candidate-button"]').click();
    expect(await messages(page)).toContainEqual(expect.objectContaining({
        type: 'verifyCandidate',
        proposalId: 'prop-701',
        candidate: editedCandidate,
    }));

    // Host sends candidate verification result
    await host(page, {
        type: 'candidateVerification',
        proposalId: 'prop-701',
        passed: true,
        details: 'All scratch-overlay cases passed.',
    });
    const verifBadge = page.locator('[data-testid="candidate-verification-badge"]');
    await expect(verifBadge).toBeVisible();
    await expect(verifBadge).toContainText('Scratch verification passed');

    // 4. Regenerate with bounded feedback
    const feedbackInput = page.locator('[data-testid="proposal-feedback-input"]');
    await feedbackInput.fill('Handle negative scores safely');
    await page.locator('[data-testid="regenerate-feedback-button"]').click();
    expect(await messages(page)).toContainEqual(expect.objectContaining({
        type: 'generate',
        unitId: 'scoring/normalize_score',
        retryFeedback: 'Handle negative scores safely',
    }));

    // 5. Try up to 3 revisions button
    await page.locator('[data-testid="try-revisions-button"]').click();
    expect(await messages(page)).toContainEqual(expect.objectContaining({
        type: 'tryRevisions',
        nodeId: 'scoring/normalize_score',
        maxRevisions: 3,
    }));

    // 6. Accept edited candidate
    await page.locator('[data-testid="accept-candidate-button"]').click();
    expect(await messages(page)).toContainEqual(expect.objectContaining({
        type: 'acceptProposal',
        proposalId: 'prop-701',
        editedCandidate,
    }));
});

test('QA OpenRouter Qwen3-Coder-Next preset, concurrent multi-unit generation, and batch forge controls', async ({ page }) => {
    await host(page, {
        type: 'llamaHealth',
        status: {
            ok: true,
            endpoint: 'http://127.0.0.1:8080',
            model: 'local',
            statusText: 'Connected',
            concurrency: 3,
        },
    });

    // 1. Open LLM config modal, apply OpenRouter Qwen3-Coder-Next preset, and save
    await page.locator('[data-testid="llama-health-dot"]').click();
    const modal = page.locator('[data-testid="llama-modal"]');
    await expect(modal).toBeVisible();
    await page.locator('[data-testid="llama-preset-openrouter-btn"]').click();
    await expect(page.locator('[data-testid="llama-endpoint-input"]')).toHaveValue('https://openrouter.ai/api/v1');
    await expect(page.locator('[data-testid="llama-model-input"]')).toHaveValue('qwen/qwen3-coder-next');
    await expect(page.locator('[data-testid="llama-apikey-env-input"]')).toHaveValue('OPENROUTER_API_KEY');
    await expect(page.locator('[data-testid="llama-concurrency-input"]')).toHaveValue('4');

    await page.locator('[data-testid="llama-concurrency-input"]').fill('6');
    await page.locator('[data-testid="llama-save-btn"]').click();
    expect(await messages(page)).toContainEqual(expect.objectContaining({
        type: 'setLlamaConfig',
        endpoint: 'https://openrouter.ai/api/v1',
        model: 'qwen/qwen3-coder-next',
        apiKeyEnv: 'OPENROUTER_API_KEY',
        concurrency: 6,
    }));
    await host(page, {
        type: 'llamaHealth',
        status: {
            ok: true,
            provider: 'openrouter',
            endpoint: 'https://openrouter.ai/api/v1',
            model: 'qwen/qwen3-coder-next',
            apiKeyEnv: 'OPENROUTER_API_KEY',
            concurrency: 4,
            statusText: 'Connected',
        },
    });

    // 2. Concurrent multi-unit generation tracking and per-unit cancellation/proposals
    await host(page, { type: 'generationStarted', unitId: 'scoring/normalize_score', message: 'Forging normalize_score…' });
    await host(page, { type: 'generationStarted', unitId: 'clamp', message: 'Forging clamp…' });

    const badge = page.locator('[data-testid="active-generations-badge"]');
    await expect(badge).toBeVisible();
    await expect(badge).toContainText('2/4 forging');

    await select(page, 'scoring/normalize_score');
    await expect(page.locator('.generation-activity')).toContainText('Forging normalize_score…');
    await page.getByRole('button', { name: 'Fit View' }).click();
    await select(page, 'clamp');
    await expect(page.locator('.generation-activity')).toContainText('Forging clamp…');

    await page.locator('.generation-activity').getByRole('button', { name: 'Cancel' }).click();
    expect(await messages(page)).toContainEqual(expect.objectContaining({
        type: 'cancelGeneration',
        unitId: 'clamp',
    }));
    await host(page, { type: 'generationFailed', unitId: 'clamp', message: 'Generation cancelled.' });
    await expect(badge).toContainText('1/4 forging');

    await host(page, {
        type: 'proposalReady',
        proposal: {
            id: 'prop-norm',
            unitId: 'scoring/normalize_score',
            path: 'slate/nodes/scoring/normalize_score.json',
            candidate: 'def normalize_score(score: int, maximum: int) -> int:\n    return score',
            checks: ['Valid Python'],
        },
    });
    await expect(badge).toHaveCount(0);
    await select(page, 'scoring/normalize_score');
    await expect(page.locator('[data-testid="proposal-candidate-editor"]')).toHaveValue(/normalize_score/);

    // 3. Batch forge topbar button start/stop dispatch
    await page.locator('[data-testid="batch-forge-button"]').click();
    expect(await messages(page)).toContainEqual(expect.objectContaining({ type: 'batchForge' }));

    await host(page, { type: 'batchForgeState', state: { running: true, concurrency: 4, message: 'Forging stubs…' } });
    const stopBtn = page.locator('[data-testid="batch-forge-stop-button"]');
    await expect(stopBtn).toBeVisible();
    await stopBtn.click();
    expect(await messages(page)).toContainEqual(expect.objectContaining({ type: 'cancelBatchForge' }));
});

test('renders Class Frame containers with bases, decorators, fields/properties, and nested owned method nodes', async ({ page }) => {
    await host(page, null);
    await page.evaluate(() => {
        window.postMessage({
            type: 'snapshot',
            snapshot: {
                revision: 5,
                projectName: 'class-frame-demo',
                documents: [
                    {
                        id: 'node:models/ConvBlock',
                        path: 'slate/nodes/models/ConvBlock.json',
                        nodeKind: 'class',
                        valid: true,
                        stale: false,
                        sourceHash: 'sha256:convblock',
                        version: null,
                        diagnostics: [],
                        source: '@dataclass\nclass ConvBlock(nn.Module):\n    dim: int\n    scale: float = 1.0\n',
                        classMeta: {
                            decorators: ['@dataclass'],
                            bases: ['nn.Module'],
                            fields: [
                                { name: 'dim', annotation: 'int', defaultValue: null, raw: 'dim: int' },
                                { name: 'scale', annotation: 'float', defaultValue: '1.0', raw: 'scale: float = 1.0' },
                            ],
                            hasMethods: false,
                        },
                        units: [{
                            id: 'models/ConvBlock',
                            identity: 'durable',
                            kind: 'class',
                            name: 'ConvBlock',
                            qualifiedName: 'ConvBlock',
                            parentId: null,
                            ranges: { name: { start: { line: 1, character: 6 }, end: { line: 1, character: 15 } }, declaration: { start: { line: 0, character: 0 }, end: { line: 3, character: 22 } } },
                            annotation: { intent: 'Residual conv block', contract: 'dim > 0', dependencies: [], examples: [], locked: false },
                            decorators: ['dataclass'],
                        }],
                    },
                    {
                        id: 'node:models/ConvBlock/forward',
                        path: 'slate/nodes/models/ConvBlock/forward.json',
                        classOwner: 'models/ConvBlock',
                        valid: true,
                        stale: false,
                        sourceHash: 'sha256:forward',
                        version: null,
                        diagnostics: [],
                        source: 'def forward(self, x: float) -> float:\n    return x * self.scale\n',
                        units: [{
                            id: 'models/ConvBlock/forward',
                            identity: 'durable',
                            kind: 'method',
                            name: 'forward',
                            qualifiedName: 'forward',
                            parentId: null,
                            ranges: { name: { start: { line: 0, character: 4 }, end: { line: 0, character: 11 } }, declaration: { start: { line: 0, character: 0 }, end: { line: 1, character: 25 } } },
                            annotation: { intent: 'Scale input by self.scale', contract: 'Returns float', classOwner: 'models/ConvBlock', dependencies: [], examples: [], locked: false },
                            decorators: [],
                            signature: 'def forward(self, x: float) -> float',
                            parameters: 'self, x: float',
                            returnAnnotation: 'float',
                            params: [
                                { name: 'self', annotation: null, default: null, kind: 'keyword' },
                                { name: 'x', annotation: 'float', default: null, kind: 'keyword' },
                            ],
                        }],
                    },
                ],
            },
        }, '*');
    });

    const frameNode = page.locator('.react-flow__node[data-id="models/ConvBlock"]');
    await expect(frameNode).toBeVisible();
    await expect(frameNode).toContainText('class frame');
    await expect(frameNode).toContainText('(nn.Module)');
    await expect(frameNode.locator('[data-testid="class-frame-method-count"]')).toHaveText('1 method');
    await expect(frameNode.locator('[data-testid="class-frame-fields"]')).toContainText('dim: int');
    await expect(frameNode.locator('[data-testid="class-frame-fields"]')).toContainText('scale: float = 1.0');

    const methodNode = page.locator('.react-flow__node[data-id="models/ConvBlock/forward"]');
    await expect(methodNode).toBeVisible();
    await expect(methodNode).toContainText('Scale input by self.scale');
    await select(page, 'models/ConvBlock/forward');
    await expect(page.locator('.harness-inspector')).toContainText('forward');
});
