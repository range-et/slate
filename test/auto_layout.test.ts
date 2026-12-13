import type { Node } from '@xyflow/react';
import { describe, expect, it } from 'vitest';

import {
    alignFolderHeaders,
    bestGridColumns,
    boxesOverlap,
    classFrameColumns,
    computeAutoArrange,
    estimateNodeSize,
    layeredLayout,
    layoutGrid,
    layoutGroupOf,
    packLayout,
    placeUnpositioned,
    shelfPack,
    unsavedTopLevelPositions,
    type ElkLike,
} from '../src/harness/auto_layout';
import { demoSnapshot } from '../src/harness/demo';
import { buildGraph, mergeScopePositions, savedPositionIds, type SlateNodeData } from '../src/harness/graph';

type N = Node<SlateNodeData>;

function mk(id: string, extra: Partial<SlateNodeData> = {}, node: Partial<N> = {}): N {
    return { id, type: 'slate', position: { x: 0, y: 0 }, data: { label: id, detail: '', kind: 'function', path: id, ...extra }, ...node };
}

function rects(nodes: readonly N[]) {
    return nodes.filter(node => !node.parentId).map(node => ({ id: node.id, ...node.position, ...estimateNodeSize(node) }));
}

function expectNoOverlaps(nodes: readonly N[]) {
    const boxes = rects(nodes);
    for (let i = 0; i < boxes.length; i++) {
        for (let j = i + 1; j < boxes.length; j++) {
            expect(boxesOverlap(boxes[i], boxes[j]), `${boxes[i].id} overlaps ${boxes[j].id}`).toBe(false);
        }
    }
}

function extent(nodes: readonly N[]) {
    const boxes = rects(nodes);
    const minX = Math.min(...boxes.map(b => b.x));
    const minY = Math.min(...boxes.map(b => b.y));
    const maxX = Math.max(...boxes.map(b => b.x + b.width));
    const maxY = Math.max(...boxes.map(b => b.y + b.height));
    return { width: maxX - minX, height: maxY - minY, minX, minY };
}

describe('Slate-forged layout atoms (generated/layout_core) through auto_layout wrappers', () => {
    it('layoutGrid sizes columns/rows by their largest box and handles empty or bad column counts', () => {
        expect(layoutGrid([], 3)).toEqual({ positions: [], width: 0, height: 0 });
        const grid = layoutGrid([{ width: 100, height: 50 }, { width: 80, height: 30 }, { width: 60, height: 30 }], 2, 10, 20);
        expect(grid).toEqual({ positions: [{ x: 0, y: 0 }, { x: 110, y: 0 }, { x: 0, y: 70 }], width: 190, height: 100 });
        expect(layoutGrid([{ width: 10, height: 10 }, { width: 10, height: 10 }], Number.NaN, 0, 0).positions).toEqual([{ x: 0, y: 0 }, { x: 0, y: 10 }]);
    });

    it('bestGridColumns prefers a wide grid at 16:9 and a single column for tall targets', () => {
        const squares = Array.from({ length: 8 }, () => ({ width: 100, height: 100 }));
        expect(bestGridColumns(squares)).toBeGreaterThanOrEqual(3);
        expect(bestGridColumns(squares.slice(0, 3), 0.2)).toBe(1);
        expect(bestGridColumns([])).toBe(1);
        // Invalid aspect falls back to 16:9 instead of throwing.
        expect(bestGridColumns(squares, Number.NaN)).toBe(bestGridColumns(squares));
    });

    it('shelfPack wraps at the max row width and still places an oversized first box', () => {
        const packed = shelfPack([{ width: 100, height: 50 }, { width: 100, height: 30 }, { width: 150, height: 60 }], 300, 10, 20);
        expect(packed.positions).toEqual([{ x: 0, y: 0 }, { x: 110, y: 0 }, { x: 0, y: 70 }]);
        expect(shelfPack([{ width: 900, height: 5 }], 300).positions).toEqual([{ x: 0, y: 0 }]);
    });

    it('classFrameColumns widens frames as methods grow and boxesOverlap ignores touching edges', () => {
        expect([0, 3, 4, 8, 9, 30].map(classFrameColumns)).toEqual([1, 1, 2, 2, 3, 3]);
        expect(boxesOverlap({ x: 0, y: 0, width: 10, height: 10 }, { x: 10, y: 0, width: 10, height: 10 })).toBe(false);
        expect(boxesOverlap({ x: 0, y: 0, width: 10, height: 10 }, { x: 9, y: 9, width: 10, height: 10 })).toBe(true);
    });
});

describe('estimateNodeSize', () => {
    it('uses measured size first, then explicit style, then a kind/ports/intent estimate', () => {
        expect(estimateNodeSize(mk('a', {}, { measured: { width: 311, height: 97 } }))).toEqual({ width: 311, height: 97 });
        expect(estimateNodeSize(mk('b', { kind: 'class' }, { style: { width: 600, height: 400 } }))).toEqual({ width: 600, height: 400 });
        const fn = estimateNodeSize(mk('c', {
            inputs: [{ id: 'in:a', name: 'a', annotation: 'int' }, { id: 'in:b', name: 'b', annotation: 'int' }],
            intent: 'Normalize a raw score into the closed range from zero to one hundred.', contextPorts: true,
        }));
        expect(fn.width).toBe(260);
        expect(fn.height).toBeGreaterThanOrEqual(165);
        expect(estimateNodeSize(mk('n', { kind: 'note' })).width).toBe(280);
        expect(estimateNodeSize(mk('v', { kind: 'value' }, { measured: { width: 0, height: 0 } })).width).toBe(170);
    });
});

describe('packLayout and grouping', () => {
    it('packs one big folder into a wide, non-overlapping, deterministic layout', () => {
        const nodes = Array.from({ length: 24 }, (_, i) => mk(`pkg/n${i}`));
        const items = nodes.map(node => ({ id: node.id, size: estimateNodeSize(node), group: layoutGroupOf(node) }));
        const positions = packLayout(items);
        expect(packLayout(items)).toEqual(positions);
        nodes.forEach(node => { node.position = positions[node.id]; });
        expectNoOverlaps(nodes);
        const { width, height } = extent(nodes);
        expect(width).toBeGreaterThan(height);
        expect(width / height).toBeLessThan(4);
    });

    it('keeps each folder in its own cluster and canvas-only items in separate groups', () => {
        expect(layoutGroupOf(mk('a/b/c'))).toBe('0:a/b');
        expect(layoutGroupOf(mk('root'))).toBe('0:');
        expect(layoutGroupOf(mk('n', { kind: 'note' }))).toBe('~4:notes');
        expect(layoutGroupOf(mk('f', { kind: 'flow' }))).toBe('~1:flows');
        const nodes = [...Array.from({ length: 5 }, (_, i) => mk(`alpha/a${i}`)), ...Array.from({ length: 5 }, (_, i) => mk(`beta/b${i}`))];
        placeUnpositioned(nodes, new Set());
        const alpha = extent(nodes.slice(0, 5));
        const beta = extent(nodes.slice(5));
        expect(boxesOverlap({ x: alpha.minX, y: alpha.minY, width: alpha.width, height: alpha.height },
            { x: beta.minX, y: beta.minY, width: beta.width, height: beta.height })).toBe(false);
    });
});

describe('placeUnpositioned keeps the board\u2019s spatial memory', () => {
    it('never moves saved nodes and puts new nodes on a shelf below everything already placed', () => {
        const saved = [mk('pkg/a', {}, { position: { x: 900, y: 400 } }), mk('pkg/b', {}, { position: { x: 100, y: 120 } })];
        const fresh = [mk('pkg/c'), mk('pkg/d'), mk('other/e', { kind: 'note' })];
        const nodes = [...saved, ...fresh];
        placeUnpositioned(nodes, new Set(['pkg/a', 'pkg/b']));
        expect(nodes[0].position).toEqual({ x: 900, y: 400 });
        expect(nodes[1].position).toEqual({ x: 100, y: 120 });
        const savedBottom = Math.max(...saved.map(node => node.position.y + estimateNodeSize(node).height));
        for (const node of fresh) expect(node.position.y).toBeGreaterThan(savedBottom);
        expectNoOverlaps(nodes);
    });

    it('lays out a fresh flow left to right by wire depth with group input first and output last', () => {
        const nodes = [mk('__output', { kind: 'group' }), mk('b', { kind: 'instance' }), mk('a', { kind: 'instance' }), mk('__input', { kind: 'group' })];
        const edges = [{ source: '__input', target: 'a' }, { source: 'a', target: 'b' }, { source: 'b', target: '__output' }, { source: 'b', target: 'a' }];
        placeUnpositioned(nodes, new Set(), { flow: true, edges });
        const x = Object.fromEntries(nodes.map(node => [node.id, node.position.x]));
        expect(x.__input).toBeLessThan(x.a);
        expect(x.a).toBeLessThan(x.b);
        expect(x.b).toBeLessThan(x.__output);
    });

    it('layeredLayout ignores unknown and self edges and stacks a layer vertically', () => {
        const nodes = [mk('a', { kind: 'instance' }), mk('b', { kind: 'instance' })];
        const positions = layeredLayout(nodes, [{ source: 'a', target: 'a' }, { source: 'zzz', target: 'b' }]);
        expect(positions.a.x).toBe(positions.b.x);
        expect(positions.b.y).toBeGreaterThan(positions.a.y);
    });

    it('aligns Map folder headers above their members and skips child nodes', () => {
        const header = mk('folder:pkg', { kind: 'folder', path: 'pkg' });
        const member = mk('pkg/a', {}, { position: { x: 400, y: 300 } });
        const child = mk('pkg/a.m', { kind: 'method' }, { parentId: 'pkg/a', position: { x: 5, y: 5 } });
        alignFolderHeaders([header, member, child]);
        expect(header.position).toEqual({ x: 400, y: 244 });
        expect(unsavedTopLevelPositions([header, member, child], new Set())).toEqual({ 'pkg/a': { x: 400, y: 300 } });
        expect(unsavedTopLevelPositions([member], new Set(['pkg/a']))).toEqual({});
    });
});

describe('computeAutoArrange (elkjs)', () => {
    it('arranges every draggable top-level node without overlaps and runs wired groups left to right', async () => {
        const nodes = [
            mk('pkg/a'), mk('pkg/b'), mk('pkg/c'),
            mk('other/x'), mk('other/y'),
            mk('note', { kind: 'note' }),
            mk('folder:pkg', { kind: 'folder', path: 'pkg' }, { draggable: false }),
            mk('pkg/a.m', { kind: 'method' }, { parentId: 'pkg/a' }),
        ];
        const edges = [{ source: 'pkg/a', target: 'pkg/b' }, { source: 'pkg/b', target: 'pkg/c' }, { source: 'pkg/a.m', target: 'pkg/c' }];
        const next = await computeAutoArrange({ nodes, edges });
        expect(Object.keys(next).sort()).toEqual(['note', 'other/x', 'other/y', 'pkg/a', 'pkg/b', 'pkg/c']);
        const placed = nodes.filter(node => next[node.id]).map(node => ({ ...node, position: next[node.id] }));
        expectNoOverlaps(placed);
        expect(next['pkg/a'].x).toBeLessThan(next['pkg/b'].x);
        expect(next['pkg/b'].x).toBeLessThan(next['pkg/c'].x);
        expect(await computeAutoArrange({ nodes, edges })).toEqual(next);
    });

    it('arranges only the selection, anchored at its current top-left, leaving the rest alone', async () => {
        const nodes = [mk('a', {}, { position: { x: 500, y: 700 } }), mk('b', {}, { position: { x: 2000, y: 900 } }), mk('c', {}, { position: { x: 10, y: 10 } })];
        const next = await computeAutoArrange({ nodes, edges: [], onlyIds: new Set(['a', 'b']) });
        expect(Object.keys(next).sort()).toEqual(['a', 'b']);
        expect(Math.min(next.a.x, next.b.x)).toBe(500);
        expect(Math.min(next.a.y, next.b.y)).toBe(700);
    });

    it('keeps flow group input in the first layer and output in the last', async () => {
        const nodes = [mk('__input', { kind: 'group' }), mk('i1', { kind: 'instance' }), mk('i2', { kind: 'instance' }), mk('__output', { kind: 'group' })];
        const next = await computeAutoArrange({ nodes, edges: [{ source: 'i1', target: 'i2' }], flow: true });
        expect(next.__input.x).toBeLessThan(next.i1.x);
        expect(next.__output.x).toBeGreaterThan(next.i2.x);
    });

    it('returns nothing for an empty selection and propagates layout engine failures', async () => {
        expect(await computeAutoArrange({ nodes: [mk('a')], edges: [], onlyIds: new Set() })).toEqual({});
        const broken: ElkLike = { layout: () => Promise.reject(new Error('elk exploded')) };
        await expect(computeAutoArrange({ nodes: [mk('a'), mk('b')], edges: [{ source: 'a', target: 'b' }], elk: broken })).rejects.toThrow('elk exploded');
    });
});

describe('buildGraph placement (#85)', () => {
    it('places every unsaved demo node without overlaps and keeps saved positions exactly', () => {
        const { nodes } = buildGraph(demoSnapshot);
        const saved = savedPositionIds(demoSnapshot, { view: 'compose', flow: null });
        for (const node of nodes) {
            if (saved.has(node.id)) expect(node.position).toEqual(demoSnapshot.layout![node.id]);
        }
        expectNoOverlaps(nodes);
    });

    it('packs a project with no saved layout into a wide canvas', () => {
        const fresh = { ...demoSnapshot, layout: {} };
        const { nodes } = buildGraph(fresh);
        expectNoOverlaps(nodes);
        const { width, height } = extent(nodes);
        expect(width).toBeGreaterThan(height);
    });

    it('sizes class frames to enclose legacy single-column saved methods without clipping', () => {
        const range = { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } };
        const methods = ['m0', 'm1', 'm2', 'm3'].map(name => ({
            id: `node:pkg/Widget_${name}`,
            path: `slate/nodes/pkg/Widget_${name}.json`,
            valid: true,
            stale: false,
            sourceHash: `sha256:${name}`,
            version: null,
            diagnostics: [],
            classOwner: 'pkg/Widget',
            units: [{
                id: `pkg/Widget_${name}`,
                identity: 'durable' as const,
                kind: 'function' as const,
                name,
                qualifiedName: `Widget.${name}`,
                parentId: null,
                ranges: { name: range, declaration: range },
                annotation: null,
                decorators: [],
                signature: `def ${name}(self) -> int`,
            }],
        }));
        const classDoc = {
            id: 'node:pkg/Widget',
            path: 'slate/nodes/pkg/Widget.json',
            nodeKind: 'class' as const,
            valid: true,
            stale: false,
            sourceHash: 'sha256:Widget',
            version: null,
            diagnostics: [],
            units: [{
                id: 'pkg/Widget',
                identity: 'durable' as const,
                kind: 'class' as const,
                name: 'Widget',
                qualifiedName: 'Widget',
                parentId: null,
                ranges: { name: range, declaration: range },
                annotation: null,
                decorators: [],
            }],
        };
        const legacySavedLayout = {
            'pkg/Widget': { x: 80, y: 60 },
            'pkg/Widget_m0': { x: 24, y: 84 },
            'pkg/Widget_m1': { x: 24, y: 232 },
            'pkg/Widget_m2': { x: 24, y: 380 },
            'pkg/Widget_m3': { x: 24, y: 528 },
        };
        const savedGraph = buildGraph({
            revision: 1,
            projectName: 'legacy-frame',
            documents: [classDoc, ...methods],
            layout: legacySavedLayout,
        });
        const savedFrame = savedGraph.nodes.find(n => n.id === 'pkg/Widget')!;
        const fourthSaved = savedGraph.nodes.find(n => n.id === 'pkg/Widget_m3')!;
        expect(Number(savedFrame.style?.height)).toBeGreaterThanOrEqual(fourthSaved.position.y + 148);
        expect(Number(savedFrame.style?.width)).toBe(336);

        // Without saved method positions, the 4 methods use the wider 2-column grid.
        const freshGraph = buildGraph({
            revision: 1,
            projectName: 'fresh-frame',
            documents: [classDoc, ...methods],
            layout: {},
        });
        const freshFrame = freshGraph.nodes.find(n => n.id === 'pkg/Widget')!;
        expect(Number(freshFrame.style?.width)).toBeGreaterThan(336);
        expect(Number(freshFrame.style?.height)).toBeLessThan(Number(savedFrame.style?.height));
    });

    it('mergeScopePositions writes into the right scope without touching the others', () => {
        const root = mergeScopePositions(demoSnapshot, { view: 'compose', flow: null }, { clamp: { x: 1, y: 2 } });
        expect(root.layout?.clamp).toEqual({ x: 1, y: 2 });
        expect(root.mapPositions).toBe(demoSnapshot.mapPositions);
        const map = mergeScopePositions(demoSnapshot, { view: 'map', flow: null }, { clamp: { x: 3, y: 4 } });
        expect(map.mapPositions?.clamp).toEqual({ x: 3, y: 4 });
        expect(map.layout).toBe(demoSnapshot.layout);
        const flow = mergeScopePositions(demoSnapshot, { view: 'compose', flow: 'report' }, { hundred: { x: 5, y: 6 } });
        expect(flow.flowPositions?.report?.hundred).toEqual({ x: 5, y: 6 });
        expect(mergeScopePositions(demoSnapshot, { view: 'compose', flow: null }, {})).toBe(demoSnapshot);
    });
});
