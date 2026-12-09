import AxeBuilder from '@axe-core/playwright';
import { expect, test } from './coverage-fixture';
import type { HarnessSnapshot } from '../../src/harness/types';

function makeRichSnapshot(): HarnessSnapshot {
    const mkRange = () => ({ start: { line: 0, character: 0 }, end: { line: 3, character: 1 } });
    return {
        revision: 1,
        projectName: 'analytics-map-demo',
        classCohesion: {
            BaseNode: {
                classId: 'BaseNode',
                methodCount: 2,
                lcom4: 2,
                cbo: 2,
                components: [['BaseNode/getX'], ['BaseNode/getY']],
                advisory: 'Class "BaseNode" has LCOM4=2 disjoint method clusters (getX | getY); consider splitting.',
            },
        },
        documents: [
            {
                id: 'node:IVec',
                path: 'slate/nodes/IVec.json',
                version: null,
                stale: false,
                valid: true,
                sourceHash: 'sha256:ivec',
                nodeKind: 'type',
                uses: [],
                source: 'export interface IVec {\n    x: number;\n    y: number;\n}',
                metrics: { loc: 4, executableLines: 4, cyclomatic: 1, maxNesting: 0 },
                units: [{
                    id: 'IVec',
                    identity: 'durable',
                    kind: 'class',
                    name: 'IVec',
                    qualifiedName: 'IVec',
                    parentId: null,
                    ranges: { name: mkRange(), declaration: mkRange() },
                    annotation: { intent: 'Vector interface', contract: 'x/y coords' },
                    decorators: [],
                }],
                diagnostics: [],
            },
            {
                id: 'node:BaseNode',
                path: 'slate/nodes/BaseNode.json',
                version: null,
                stale: false,
                valid: true,
                sourceHash: 'sha256:basenode',
                nodeKind: 'class',
                uses: ['IVec', 'cycleA'],
                classMeta: {
                    decorators: [],
                    bases: ['IVec'],
                    fields: [{ name: 'x', annotation: 'number', defaultValue: '0', raw: 'x: number = 0' }],
                },
                source: 'export class BaseNode implements IVec {\n    x: number = 0;\n}',
                metrics: { loc: 3, executableLines: 3, cyclomatic: 1, maxNesting: 0 },
                units: [{
                    id: 'BaseNode',
                    identity: 'durable',
                    kind: 'class',
                    name: 'BaseNode',
                    qualifiedName: 'BaseNode',
                    parentId: null,
                    ranges: { name: mkRange(), declaration: mkRange() },
                    annotation: { intent: 'Base graph node', contract: 'Holds coordinates' },
                    decorators: [],
                }],
                diagnostics: [],
            },
            {
                id: 'node:GraphNode',
                path: 'slate/nodes/GraphNode.json',
                version: null,
                stale: false,
                valid: true,
                sourceHash: 'sha256:graphnode',
                nodeKind: 'class',
                uses: ['cycleA'],
                classMeta: {
                    decorators: [],
                    bases: ['BaseNode'],
                    fields: [{ name: 'label', annotation: 'string', defaultValue: '""', raw: 'label: string = ""' }],
                },
                source: 'export class GraphNode extends BaseNode {\n    label: string = "";\n}',
                metrics: { loc: 3, executableLines: 3, cyclomatic: 1, maxNesting: 0 },
                units: [{
                    id: 'GraphNode',
                    identity: 'durable',
                    kind: 'class',
                    name: 'GraphNode',
                    qualifiedName: 'GraphNode',
                    parentId: null,
                    ranges: { name: mkRange(), declaration: mkRange() },
                    annotation: { intent: 'Labeled graph node', contract: 'Extends BaseNode' },
                    decorators: [],
                }],
                diagnostics: [],
            },
            {
                id: 'node:cycleA',
                path: 'slate/nodes/cycleA.json',
                version: null,
                stale: false,
                valid: true,
                sourceHash: 'sha256:cycleA',
                uses: ['cycleB', 'IVec'],
                source: 'export function cycleA(): number { return cycleB(); }',
                metrics: { loc: 1, executableLines: 1, cyclomatic: 3, maxNesting: 2 },
                units: [{
                    id: 'cycleA',
                    identity: 'durable',
                    kind: 'function',
                    name: 'cycleA',
                    qualifiedName: 'cycleA',
                    parentId: null,
                    ranges: { name: mkRange(), declaration: mkRange() },
                    annotation: { intent: 'Cycle A', contract: 'Returns number' },
                    decorators: [],
                    signature: 'export function cycleA(): number',
                }],
                diagnostics: [],
            },
            {
                id: 'node:cycleB',
                path: 'slate/nodes/cycleB.json',
                version: null,
                stale: false,
                valid: true,
                sourceHash: 'sha256:cycleB',
                uses: ['cycleA'],
                source: 'export function cycleB(): number { return cycleA(); }',
                metrics: { loc: 1, executableLines: 1, cyclomatic: 2, maxNesting: 1 },
                units: [{
                    id: 'cycleB',
                    identity: 'durable',
                    kind: 'function',
                    name: 'cycleB',
                    qualifiedName: 'cycleB',
                    parentId: null,
                    ranges: { name: mkRange(), declaration: mkRange() },
                    annotation: { intent: 'Cycle B', contract: 'Returns number' },
                    decorators: [],
                    signature: 'export function cycleB(): number',
                }],
                diagnostics: [],
            },
        ],
        flows: [],
    };
}

test('Map semantic edges, hub/cycle badges, Mermaid/SVG export, Inspector metrics/LCOM4, and Copy AI Context', async ({ page }) => {
    await page.goto('/harness.html?demo');
    const snapshot = makeRichSnapshot();
    await page.evaluate(snap => {
        window.postMessage({ type: 'snapshot', snapshot: snap }, '*');
    }, snapshot);

    await expect(page.getByText('analytics-map-demo')).toBeVisible();

    // Verify Monad Carbon Dark (#0D0D0C) -> Warm Print Paper Light (#F4F2EC) theme toggle + persistence
    const html = page.locator('html');
    await expect(html).toHaveAttribute('data-strata', 'dark');
    const darkBg = await page.locator('.harness-shell').evaluate(el => getComputedStyle(el).backgroundColor);
    expect(darkBg).toBe('rgb(13, 13, 12)');
    await page.getByTestId('harness-theme-toggle').click();
    await expect(html).toHaveAttribute('data-strata', 'light');
    const lightBg = await page.locator('.harness-shell').evaluate(el => getComputedStyle(el).backgroundColor);
    expect(lightBg).toBe('rgb(244, 242, 236)');
    expect(await page.evaluate(() => window.localStorage.getItem('mn-strata'))).toBe('light');
    await page.getByTestId('harness-theme-toggle').click();
    await expect(html).toHaveAttribute('data-strata', 'dark');

    // Switch to Map view
    await page.getByRole('button', { name: 'Map', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Map', exact: true })).toHaveAttribute('aria-pressed', 'true');

    // Semantic edges + cycle + hub badges render
    await expect(page.locator('.slate-edge--extends').first()).toBeAttached();
    await expect(page.locator('.slate-edge--type').first()).toBeAttached();
    await expect(page.locator('.slate-edge--uses').first()).toBeAttached();
    await expect(page.locator('.slate-edge--cycle').first()).toBeAttached();
    await expect(page.getByTestId('node-hub-badge').first()).toBeVisible();
    await expect(page.getByTestId('node-cycle-badge').first()).toBeVisible();

    // Export Mermaid modal + exercise Copy across unavailable, denied, and resolved clipboard states
    await page.getByTestId('export-mermaid-btn').click();
    const exportDialog = page.getByTestId('diagram-export-dialog');
    await expect(exportDialog).toBeVisible();
    await expect(page.getByTestId('diagram-export-output')).toContainText('classDiagram');
    await expect(page.getByTestId('diagram-export-output')).toContainText('GraphNode --|> BaseNode');

    await page.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    });
    await page.getByTestId('diagram-export-copy-btn').click();
    await expect(page.getByText('Clipboard unavailable — select diagram text to copy manually')).toBeVisible();

    await page.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: () => Promise.reject(new Error('denied')) },
        });
    });
    await page.getByTestId('diagram-export-copy-btn').click();
    await expect(page.getByText('Clipboard write denied — select diagram text to copy manually')).toBeVisible();

    await page.evaluate(() => {
        (window as unknown as { __exportCopied?: string }).__exportCopied = '';
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: {
                writeText: (txt: string) => {
                    (window as unknown as { __exportCopied?: string }).__exportCopied = txt;
                    return Promise.resolve();
                },
            },
        });
    });
    await page.getByTestId('diagram-export-copy-btn').click();
    await expect(page.getByText('Copied MERMAID class diagram')).toBeVisible();
    const copiedDiagram = await page.evaluate(() => (window as unknown as { __exportCopied?: string }).__exportCopied ?? '');
    expect(copiedDiagram).toContain('classDiagram');
    expect(copiedDiagram).toContain('GraphNode --|> BaseNode');

    await page.getByRole('button', { name: 'Close export preview' }).click();
    await expect(exportDialog).not.toBeVisible();

    // Export SVG modal
    await page.getByTestId('export-svg-btn').click();
    await expect(page.getByTestId('diagram-export-output')).toContainText('<svg xmlns="http://www.w3.org/2000/svg"');
    await page.getByRole('button', { name: 'Close export preview' }).click();

    // Select BaseNode in Map view -> verify Inspector metrics, LCOM4 advisory, and Copy AI Context
    await page.locator('.react-flow__node', { hasText: 'BaseNode' }).first().click();
    const metricsSection = page.getByTestId('inspector-metrics-section');
    await expect(metricsSection).toBeVisible();
    await expect(metricsSection).toContainText('LCOM4=2, CBO=2');
    await expect(page.getByTestId('lcom4-advisory-banner')).toContainText('LCOM4=2');

    // Clipboard failure shows explicit error state rather than misleading success
    await page.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: {
                writeText: () => Promise.reject(new Error('Permission denied')),
            },
        });
    });
    await page.getByTestId('copy-ai-context-btn').click();
    const copyStatus = page.getByTestId('copy-ai-context-status');
    await expect(copyStatus).toBeVisible();
    await expect(copyStatus).toContainText('Clipboard write denied');
    await expect(copyStatus).toHaveAttribute('data-copy-error', 'true');

    // Working clipboard copies Markdown and shows confirmation
    await page.evaluate(() => {
        (window as unknown as { __copiedTexts?: string[] }).__copiedTexts = [];
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: {
                writeText: (text: string) => {
                    (window as unknown as { __copiedTexts?: string[] }).__copiedTexts?.push(text);
                    return Promise.resolve();
                },
            },
        });
    });
    await page.getByTestId('copy-ai-context-btn').click();
    await expect(copyStatus).toContainText('Copied AI context');
    await expect(copyStatus).not.toHaveAttribute('data-copy-error', 'true');
    const copiedMd = await copyStatus.getAttribute('data-context-markdown');
    expect(copiedMd).toContain('# Slate Context: `BaseNode`');
    expect(copiedMd).toContain('LCOM4=2');
    const clipboardWrites = await page.evaluate(() => (window as unknown as { __copiedTexts?: string[] }).__copiedTexts ?? []);
    expect(clipboardWrites[0]).toContain('# Slate Context: `BaseNode`');

    // Open Health modal -> verify hubs & cycles summary
    await page.getByRole('button', { name: 'Health', exact: true }).click();
    const healthArch = page.getByTestId('health-architecture-section');
    await expect(healthArch).toBeVisible();
    await expect(healthArch).toContainText('Unit cycles: 1');
    await expect(healthArch).toContainText('cycleA ↔ cycleB');
});

test('Harness Monad theme recovers cleanly across reload, invalid storage values, and throwing storage', async ({ page }) => {
    // 1. Saved 'light' preference persists across page reload
    await page.goto('/harness.html?demo');
    await page.evaluate(() => window.localStorage.setItem('mn-strata', 'light'));
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-strata', 'light');
    await expect(page.locator('.harness-shell')).toHaveCSS('background-color', 'rgb(244, 242, 236)');

    // 2. Invalid stored value falls back to default 'dark'
    await page.evaluate(() => window.localStorage.setItem('mn-strata', 'sepia'));
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-strata', 'dark');
    await expect(page.locator('.harness-shell')).toHaveCSS('background-color', 'rgb(13, 13, 12)');

    // 3. Throwing localStorage getItem/setItem does not break load or toggle
    const pageErrors: Error[] = [];
    page.on('pageerror', err => pageErrors.push(err));
    await page.addInitScript(() => {
        Object.defineProperty(window, 'localStorage', {
            configurable: true,
            get() {
                return {
                    getItem() { throw new Error('storage read blocked'); },
                    setItem() { throw new Error('storage write blocked'); },
                };
            },
        });
    });
    await page.goto('/harness.html?demo');
    await expect(page.locator('html')).toHaveAttribute('data-strata', 'dark');
    await page.getByTestId('harness-theme-toggle').click();
    await expect(page.locator('html')).toHaveAttribute('data-strata', 'light');
    expect(pageErrors).toEqual([]);
});

for (const theme of ['dark', 'light'] as const) {
    const expectedBg = theme === 'light' ? 'rgb(244, 242, 236)' : 'rgb(13, 13, 12)';
    const oppositeTheme = theme === 'dark' ? 'light' : 'dark';

    test(`Harness dual-theme checks: screenshot, keyboard-only toggle, reduced motion, and a11y/contrast (${theme} theme)`, async ({ page }, testInfo) => {
        await page.addInitScript(t => window.localStorage.setItem('mn-strata', t), theme);
        await page.emulateMedia({ reducedMotion: 'reduce' });
        await page.setViewportSize({ width: 1280, height: 800 });
        await page.goto('/harness.html?demo');
        await page.waitForSelector('.react-flow__node');

        await expect(page.locator('html')).toHaveAttribute('data-strata', theme);
        await expect(page.locator('.harness-shell')).toHaveCSS('background-color', expectedBg);

        // 1. Screenshot capture in both dark & light themes
        const shot = await page.screenshot({
            path: testInfo.outputPath(`harness-${theme}.png`),
            animations: 'disabled',
        });
        expect(shot.byteLength).toBeGreaterThan(1000);

        // 2. Reduced-motion duration check & DOM accessibility/contrast audit
        const audit = await page.evaluate(() => {
            const rootStyles = getComputedStyle(document.documentElement);
            const parseSec = (raw: string) => raw.split(',').map(part => {
                const t = part.trim();
                return t.endsWith('ms') ? Number.parseFloat(t) / 1000 : Number.parseFloat(t);
            });
            const toggle = document.querySelector('[data-testid="harness-theme-toggle"]') as HTMLElement | null;
            const toggleStyles = toggle ? getComputedStyle(toggle) : null;
            const canvas = document.createElement('canvas');
            canvas.width = 1;
            canvas.height = 1;
            const ctx = canvas.getContext('2d')!;
            const compositeColor = (...layers: string[]): [number, number, number] => {
                ctx.clearRect(0, 0, 1, 1);
                for (const layer of layers) {
                    ctx.fillStyle = layer;
                    ctx.fillRect(0, 0, 1, 1);
                }
                const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
                return [r, g, b];
            };
            const luminance = (rgb: [number, number, number]) => {
                const [r, g, b] = rgb.map(v => {
                    const s = v / 255;
                    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
                });
                return 0.2126 * r + 0.7152 * g + 0.0722 * b;
            };
            const contrast = (fgRgb: [number, number, number], bgRgb: [number, number, number]) => {
                const l1 = luminance(fgRgb);
                const l2 = luminance(bgRgb);
                return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
            };
            const shellBg = getComputedStyle(document.querySelector('.harness-shell')!).backgroundColor;
            const topbarBg = getComputedStyle(document.querySelector('.harness-topbar')!).backgroundColor;
            const effectiveTopbarBg = compositeColor(shellBg, topbarBg);
            const brandFg = compositeColor(shellBg, topbarBg, getComputedStyle(document.querySelector('.harness-topbar strong')!).color);
            const toggleFg = toggleStyles ? compositeColor(shellBg, topbarBg, toggleStyles.color) : null;
            const unnamedTopbarButtons = [...document.querySelectorAll('.harness-topbar button')]
                .filter(b => !(b.getAttribute('aria-label')?.trim() || b.textContent?.trim())).length;
            const ids = [...document.querySelectorAll('[id]')].map(el => el.id);
            const duplicateIds = ids.length - new Set(ids).size;
            const positiveTabindex = [...document.querySelectorAll('[tabindex]')]
                .filter(el => Number.parseInt(el.getAttribute('tabindex') ?? '0', 10) > 0).length;

            return {
                lang: document.documentElement.lang,
                title: document.title.trim(),
                hasHeader: Boolean(document.querySelector('header.harness-topbar')),
                hasNav: Boolean(document.querySelector('nav[aria-label]')),
                hasMain: Boolean(document.querySelector('main.harness-shell')),
                fastToken: rootStyles.getPropertyValue('--threshold-duration-fast').trim(),
                toggleDurations: toggleStyles ? parseSec(toggleStyles.transitionDuration) : [],
                toggleContrast: toggleFg ? contrast(toggleFg, effectiveTopbarBg) : 0,
                brandContrast: contrast(brandFg, effectiveTopbarBg),
                unnamedTopbarButtons,
                duplicateIds,
                positiveTabindex,
            };
        });

        expect(audit.lang).toBe('en');
        expect(audit.title.length).toBeGreaterThan(0);
        expect(audit.hasHeader).toBe(true);
        expect(audit.hasNav).toBe(true);
        expect(audit.hasMain).toBe(true);
        expect(audit.fastToken).toBe('0.01ms');
        for (const d of audit.toggleDurations) expect(d).toBeLessThanOrEqual(0.001);
        expect(audit.toggleContrast).toBeGreaterThanOrEqual(4.5);
        expect(audit.brandContrast).toBeGreaterThanOrEqual(4.5);
        expect(audit.unnamedTopbarButtons).toBe(0);
        expect(audit.duplicateIds).toBe(0);
        expect(audit.positiveTabindex).toBe(0);

        // 2b. Full axe-core accessibility scan with zero violations in both themes
        const axeResults = await new AxeBuilder({ page }).analyze();
        expect(axeResults.violations).toEqual([]);

        // 3. Keyboard-only navigation & activation (Enter + Space)
        const toggleBtn = page.getByTestId('harness-theme-toggle');
        await toggleBtn.focus();
        await expect(toggleBtn).toBeFocused();
        await page.keyboard.press('Enter');
        await expect(page.locator('html')).toHaveAttribute('data-strata', oppositeTheme);
        await page.keyboard.press('Space');
        await expect(page.locator('html')).toHaveAttribute('data-strata', theme);
    });
}
