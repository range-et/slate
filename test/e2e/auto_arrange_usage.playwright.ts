import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from './coverage-fixture';
import { demoSnapshot } from '../../src/harness/demo';
import type { UsageSummary } from '../../src/harness/types';

async function send(page: Page, message: unknown) {
    await page.evaluate(message => window.postMessage(message, '*'), message);
}
async function messages(page: Page) {
    return page.evaluate(() => (window as unknown as { qa: Array<Record<string, any>> }).qa);
}
async function clear(page: Page) { await page.evaluate(() => { (window as unknown as { qa: unknown[] }).qa.length = 0; }); }
async function command(page: Page, label: string) {
    await page.keyboard.press('Control+k');
    await page.getByLabel('Command palette input').fill(label);
    await page.getByRole('option').filter({ has: page.getByText(label, { exact: true }) }).click();
}
const node = (page: Page, id: string) => page.locator(`.react-flow__node[data-id="${id}"]`);

/** Flow-space boxes of every rendered node (from the transform ReactFlow writes). */
async function topLevelBoxes(page: Page) {
    const all = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('.react-flow__node')]
        .map(el => {
            const [x, y] = /translate\(([-\d.]+)px, ([-\d.]+)px\)/.exec(el.style.transform)!.slice(1).map(Number);
            return { id: el.dataset.id!, x, y, width: el.offsetWidth, height: el.offsetHeight };
        }));
    // Method/child nodes render inside their class frame; only compare top-level boxes.
    const inside = (a: typeof all[number], b: typeof all[number]) => a !== b
        && a.x >= b.x && a.y >= b.y && a.x + a.width <= b.x + b.width && a.y + a.height <= b.y + b.height;
    return all.filter(box => !all.some(other => inside(box, other)));
}

function overlaps(a: { x: number; y: number; width: number; height: number }, b: typeof a) {
    return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
        const qa: unknown[] = [];
        Object.defineProperty(window, 'qa', { value: qa });
        window.acquireVsCodeApi = () => ({ postMessage(message: unknown) { qa.push(message); } });
    });
    await page.goto('/harness.html?demo');
    await expect(node(page, 'clamp')).toBeVisible();
});

test('Auto arrange packs the root canvas without overlaps, persists one layout write, and undo restores positions', async ({ page }) => {
    const before = Object.fromEntries((await topLevelBoxes(page)).map(box => [box.id, { x: box.x, y: box.y }]));
    await clear(page);
    await command(page, 'Auto arrange canvas');
    await expect(page.locator('.harness-statusbar__result')).toContainText(/Arranged \d+ nodes/);
    const writes = (await messages(page)).filter(m => m.type === 'layout');
    expect(writes).toHaveLength(1);
    expect(writes[0].scope).toBeUndefined();
    const arranged = writes[0].positions as Record<string, { x: number; y: number }>;
    expect(Object.keys(arranged)).toEqual(expect.arrayContaining(['clamp', 'scoring/normalize_score', 'board-note-port', 'flow:report']));

    const boxes = await topLevelBoxes(page);
    for (let i = 0; i < boxes.length; i++) {
        for (let j = i + 1; j < boxes.length; j++) {
            expect(overlaps(boxes[i], boxes[j]), `${boxes[i].id} overlaps ${boxes[j].id}`).toBe(false);
        }
    }
    const minX = Math.min(...boxes.map(b => b.x)), maxX = Math.max(...boxes.map(b => b.x + b.width));
    const minY = Math.min(...boxes.map(b => b.y)), maxY = Math.max(...boxes.map(b => b.y + b.height));
    expect(maxX - minX).toBeGreaterThan(maxY - minY);

    // A later snapshot (e.g. after an unrelated edit) keeps the arranged spots: nothing snaps back.
    const refreshed = structuredClone(demoSnapshot);
    refreshed.revision = 2;
    refreshed.layout = { ...refreshed.layout, ...arranged };
    await send(page, { type: 'snapshot', snapshot: refreshed });
    const clampAfter = (await topLevelBoxes(page)).find(box => box.id === 'clamp')!;
    expect({ x: Math.round(clampAfter.x), y: Math.round(clampAfter.y) }).toEqual(arranged.clamp);

    await clear(page);
    await command(page, 'Undo auto arrange');
    const undo = (await messages(page)).filter(m => m.type === 'layout');
    expect(undo).toHaveLength(1);
    expect(undo[0].positions['board-note-port']).toEqual(before['board-note-port']);
    await expect(page.locator('.harness-statusbar__result')).toContainText('Restored');
    // Undo is one-shot: the palette no longer offers it.
    await page.keyboard.press('Control+k');
    await page.getByLabel('Command palette input').fill('Undo auto arrange');
    await expect(page.getByRole('option').filter({ has: page.getByText('Undo auto arrange', { exact: true }) })).toHaveCount(0);
    await page.keyboard.press('Escape');
});

test('Auto arrange from the board menu, selection-only arrange, and the flow scope', async ({ page }) => {
    await page.locator('.react-flow__pane').click({ position: { x: 15, y: 15 }, button: 'right' });
    await clear(page);
    await page.getByRole('menuitem', { name: 'Auto arrange' }).click();
    await expect.poll(async () => (await messages(page)).filter(m => m.type === 'layout').length).toBe(1);

    // Selection-only needs two nodes; with one selected the palette does not offer it.
    await node(page, 'clamp').locator('strong').first().click();
    await page.keyboard.press('Control+k');
    await page.getByLabel('Command palette input').fill('selected nodes');
    await expect(page.getByRole('option').filter({ hasText: /Auto arrange \d+ selected nodes/ })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await node(page, 'scoring/normalize_score').locator('strong').first().click({ modifiers: ['Shift'] });
    await clear(page);
    await command(page, 'Auto arrange 2 selected nodes');
    await expect.poll(async () => (await messages(page)).filter(m => m.type === 'layout').length).toBe(1);
    const selectionWrite = (await messages(page)).filter(m => m.type === 'layout');
    expect(Object.keys(selectionWrite[0].positions).sort()).toEqual(['clamp', 'scoring/normalize_score']);

    await command(page, 'Flow: report');
    await expect(node(page, '__input')).toBeVisible();
    await clear(page);
    await command(page, 'Auto arrange canvas');
    await expect.poll(async () => (await messages(page)).filter(m => m.type === 'layout').length).toBe(1);
    const flowWrite = (await messages(page)).filter(m => m.type === 'layout');
    expect(flowWrite[0].scope).toBe('report');
    const p = flowWrite[0].positions;
    expect(p.__input.x).toBeLessThan(p.normalize_score.x);
    expect(p.__output.x).toBeGreaterThan(p.normalize_score.x);
});

const populated: UsageSummary = {
    session: { requests: 2, promptTokens: 1100, completionTokens: 600, totalTokens: 1700, cost: 0.0006, wastedTokens: 0, estimatedRequests: 0 },
    today: { requests: 3, promptTokens: 1500, completionTokens: 800, totalTokens: 2300, cost: 0.0009, wastedTokens: 400, estimatedRequests: 1 },
    allTime: { requests: 40, promptTokens: 30000, completionTokens: 15400, totalTokens: 45400, cost: 1.234, wastedTokens: 5000, estimatedRequests: 1 },
    byModel: [{ key: 'qwen/qwen3-coder-next', requests: 40, promptTokens: 30000, completionTokens: 15400, totalTokens: 45400, cost: 1.234, wastedTokens: 5000, estimatedRequests: 1 }],
    byOperation: [{ key: 'forge', requests: 38, promptTokens: 29000, completionTokens: 15000, totalTokens: 44000, cost: 1.2, wastedTokens: 5000, estimatedRequests: 0 }],
    byNode: [{ key: 'usage/formatTokenCount', requests: 2, promptTokens: 900, completionTokens: 500, totalTokens: 1400, cost: 0.0005, wastedTokens: 0, estimatedRequests: 0 }],
    recent: [],
    skippedLines: 2,
};

test('Token usage chip and panel: request on load, empty, populated, error, refresh, Escape and keyboard access', async ({ page }) => {
    expect((await messages(page)).some(m => m.type === 'usageRequest')).toBe(true);
    const chip = page.getByTestId('usage-chip');
    await expect(chip).toHaveText(/0 tok/);

    await node(page, 'clamp').locator('strong').first().click();
    await expect(node(page, 'clamp')).toHaveClass(/selected/);
    await clear(page);
    await chip.click();
    expect((await messages(page)).filter(m => m.type === 'usageRequest')).toHaveLength(1);
    const panel = page.getByRole('dialog', { name: 'Token usage' });
    await expect(panel).toBeVisible();
    await expect(page.getByTestId('usage-empty')).toBeVisible();

    // Tab stays trapped inside the dialog (Close <-> Refresh) and Delete never acts on the canvas behind it.
    await expect(panel.getByRole('button', { name: 'Close' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(panel.getByRole('button', { name: 'Refresh' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(panel.getByRole('button', { name: 'Close' })).toBeFocused();
    await clear(page);
    await page.keyboard.press('Delete');
    await page.keyboard.press('Control+Enter');
    expect((await messages(page)).filter(m => m.type === 'action' || m.type === 'runFlow')).toHaveLength(0);

    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    await expect(chip).toBeFocused();

    await send(page, { type: 'usageSummary', summary: populated });
    await expect(chip).toHaveText(/1\.7k tok/);
    await chip.focus();
    await page.keyboard.press('Enter');
    await expect(panel).toBeVisible();
    await expect(page.getByTestId('usage-all-time')).toContainText('45k');
    await expect(page.getByTestId('usage-all-time')).toContainText('$1.23');
    await expect(page.getByTestId('usage-session')).toContainText('<$0.01');
    await expect(page.getByTestId('usage-by-model')).toContainText('qwen/qwen3-coder-next');
    await expect(page.getByTestId('usage-by-node')).toContainText('usage/formatTokenCount');
    await expect(panel).toContainText('1 request(s) estimated');
    await expect(panel).toContainText('2 unreadable ledger line(s) skipped');
    const axe = await new AxeBuilder({ page }).include('[data-testid="usage-panel"]').analyze();
    expect(axe.violations).toEqual([]);

    await clear(page);
    await panel.getByRole('button', { name: 'Refresh' }).click();
    expect((await messages(page)).filter(m => m.type === 'usageRequest')).toHaveLength(1);
    await send(page, { type: 'usageSummary', summary: { ...populated, error: 'Usage ledger: refusing symlinked .slate.' } });
    await expect(panel.getByRole('alert')).toHaveText('Usage ledger: refusing symlinked .slate.');
    await expect(chip).toHaveClass(/has-error/);
    await page.getByTestId('usage-panel-backdrop').click({ position: { x: 5, y: 5 } });
    await expect(panel).toHaveCount(0);
});
