import { describe, expect, it } from 'vitest';

import {
    buildClassDiagramModel,
    buildNodeAiContextMarkdown,
    renderClassDiagramMermaid,
    renderClassDiagramSvg,
} from '../vscode-extension/src/diagram_export';
import { demoSnapshot } from '../src/harness/demo';
import { buildGraph } from '../src/harness/graph';
import { buildNodeHealthReport } from '../src/harness/health';
import type { HarnessSnapshot } from '../src/harness/types';
import { indexNode } from '../vscode-extension/src/slate_folder';

function buildRichClassSnapshot(): HarnessSnapshot {
    const typeDoc = indexNode(
        'slate/nodes/IVec.json',
        JSON.stringify({
            slate: 3,
            name: 'IVec',
            kind: 'type',
            language: 'typescript',
            intent: 'Vector interface',
            contract: 'Interface',
            code: ['export interface IVec {', '    x: number;', '    y: number;', '}'],
        }),
        'typescript',
        null,
    ).document;

    const baseFrame = indexNode(
        'slate/nodes/BaseNode.json',
        JSON.stringify({
            slate: 3,
            name: 'BaseNode',
            kind: 'class',
            language: 'typescript',
            intent: 'Base graph node',
            contract: 'Base class frame',
            uses: ['IVec'],
            code: ['export class BaseNode implements IVec {', '    x: number = 0;', '    y: number = 0;', '}'],
        }),
        'typescript',
        null,
    ).document;

    const childFrame = indexNode(
        'slate/nodes/GraphNode.json',
        JSON.stringify({
            slate: 3,
            name: 'GraphNode',
            kind: 'class',
            language: 'typescript',
            intent: 'Derived graph node',
            contract: 'Derived class frame',
            uses: ['cycleA'],
            code: ['export class GraphNode extends BaseNode {', '    label: string = "";', '}'],
        }),
        'typescript',
        null,
    ).document;

    const childMethod = indexNode(
        'slate/nodes/GraphNode/render.json',
        JSON.stringify({
            slate: 3,
            name: 'render',
            language: 'typescript',
            classOwner: 'GraphNode',
            intent: 'Render label',
            contract: 'Returns string',
            code: ['public render(): string {', '    return this.label;', '}'],
        }),
        'typescript',
        null,
    ).document;

    const cycleA = indexNode(
        'slate/nodes/cycleA.json',
        JSON.stringify({
            slate: 3,
            name: 'cycleA',
            language: 'typescript',
            uses: ['cycleB'],
            intent: 'Cycle A',
            contract: 'Calls cycleB',
            code: ['export function cycleA(): number {', '    return cycleB();', '}'],
        }),
        'typescript',
        null,
    ).document;

    const cycleB = indexNode(
        'slate/nodes/cycleB.json',
        JSON.stringify({
            slate: 3,
            name: 'cycleB',
            language: 'typescript',
            uses: ['cycleA'],
            intent: 'Cycle B',
            contract: 'Calls cycleA',
            code: ['export function cycleB(): number {', '    return cycleA();', '}'],
        }),
        'typescript',
        null,
    ).document;

    return {
        revision: 1,
        projectName: 'rich-diagram',
        documents: [typeDoc, baseFrame, childFrame, childMethod, cycleA, cycleB],
        flows: [],
    };
}

describe('Map Semantic Edges, Mermaid/SVG Export & AI Context Builder (#74)', () => {
    it('builds ClassDiagramModel and renders valid Mermaid classDiagram & XML-escaped SVG', () => {
        const snapshot = buildRichClassSnapshot();
        const model = buildClassDiagramModel(snapshot);
        expect(model.nodes.map(n => [n.id, n.stereotype])).toEqual([
            ['BaseNode', 'class'],
            ['GraphNode', 'class'],
            ['IVec', 'interface'],
        ]);
        expect(model.edges).toEqual([
            expect.objectContaining({ source: 'BaseNode', target: 'IVec', kind: 'extends' }),
            expect.objectContaining({ source: 'BaseNode', target: 'IVec', kind: 'type' }),
            expect.objectContaining({ source: 'GraphNode', target: 'BaseNode', kind: 'extends' }),
        ]);

        const mermaid = renderClassDiagramMermaid(model);
        expect(mermaid).toContain('classDiagram');
        expect(mermaid).toContain('<<interface>>');
        expect(mermaid).toContain('GraphNode --|> BaseNode');
        expect(mermaid).toContain('BaseNode ..> IVec');

        const svg = renderClassDiagramSvg(model);
        expect(svg).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
        expect(svg).toContain('&lt;&lt;interface&gt;&gt;');
        expect(svg).toContain('data-node-id="GraphNode"');
        expect(svg).toContain('</svg>');
        expect(svg).not.toContain('rx="6"');
        expect(svg).toContain('var(--strata-');

        // Verify SVG edge endpoints terminate on card boundaries rather than hidden inside centers
        const boxMatches = [...svg.matchAll(/<g data-node-id="([^"]+)">\s*<rect x="(\d+)" y="(\d+)" width="(\d+)" height="(\d+)"/g)];
        const boxes = new Map(boxMatches.map(m => [m[1], {
            x: Number(m[2]),
            y: Number(m[3]),
            w: Number(m[4]),
            h: Number(m[5]),
        }]));
        const lineMatches = [...svg.matchAll(/<line x1="([^"]+)" y1="([^"]+)" x2="([^"]+)" y2="([^"]+)"/g)];
        expect(lineMatches.length).toBe(model.edges.length);
        for (const [, x1s, y1s, x2s, y2s] of lineMatches) {
            const x1 = Number(x1s);
            const y1 = Number(y1s);
            const x2 = Number(x2s);
            const y2 = Number(y2s);
            for (const box of boxes.values()) {
                const strictInsideStart = x1 > box.x + 1 && x1 < box.x + box.w - 1 && y1 > box.y + 1 && y1 < box.y + box.h - 1;
                const strictInsideEnd = x2 > box.x + 1 && x2 < box.x + box.w - 1 && y2 > box.y + 1 && y2 < box.y + box.h - 1;
                expect(strictInsideStart).toBe(false);
                expect(strictInsideEnd).toBe(false);
            }
        }
    });

    it('emits Map semantic edge classes without disturbing demoSnapshot edges and builds Health hubs/cycles', () => {
        // Empty demo edges preserve backward compatibility
        const demoMap = buildGraph(structuredClone(demoSnapshot), { view: 'map', flow: null });
        expect(demoMap.edges).toEqual([]);

        const snapshot = buildRichClassSnapshot();
        const mapGraph = buildGraph(snapshot, { view: 'map', flow: null });
        const edgeClasses = mapGraph.edges.map(e => e.className);
        expect(edgeClasses.some(c => c?.includes('slate-edge--extends'))).toBe(true);
        expect(edgeClasses.some(c => c?.includes('slate-edge--type'))).toBe(true);
        expect(edgeClasses.some(c => c?.includes('slate-edge--uses'))).toBe(true);
        expect(edgeClasses.some(c => c?.includes('slate-edge--cycle'))).toBe(true);

        const health = buildNodeHealthReport(snapshot);
        expect(health.unitCycles).toHaveLength(1);
        expect(health.unitCycles[0].members).toEqual(['cycleA', 'cycleB']);
        expect(health.criticalHubShare).toBeGreaterThan(0);
    });

    it('builds token-budgeted AI Context Markdown with truncation guard', () => {
        const snapshot = buildRichClassSnapshot();
        const md = buildNodeAiContextMarkdown(snapshot, 'BaseNode');
        expect(md).toContain('# Slate Context: `BaseNode`');
        expect(md).toContain('**Intent:** Base graph node');
        expect(md).toContain('**Topology:**');
        expect(md).toContain('GraphNode');

        const shortMd = buildNodeAiContextMarkdown(snapshot, 'BaseNode', { maxChars: 90 });
        expect(shortMd.length).toBeLessThanOrEqual(90);
        expect(shortMd).toContain('... (truncated)');
    });
});
