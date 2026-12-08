import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import {
    analyzeProjectGraph,
    computeGraphDigest,
    queryBlastRadius,
    rankHotspots,
} from '../vscode-extension/src/graph_analytics';
import type { HarnessDocument, HarnessFlow } from '../vscode-extension/src/harness_protocol';
import { SlateMcpServer } from '../vscode-extension/src/mcp/slate_mcp_server';

function makeDoc(
    nodeId: string,
    opts?: {
        nodeKind?: HarnessDocument['nodeKind'];
        classOwner?: string;
        bases?: string[];
        uses?: string[];
        name?: string;
    },
): HarnessDocument {
    const leaf = opts?.name ?? nodeId.split('/').pop() ?? nodeId;
    return {
        id: `node:${nodeId}`,
        path: `slate/nodes/${nodeId}.json`,
        version: null,
        stale: false,
        sourceHash: `sha256:${nodeId}`,
        valid: true,
        source: `def ${leaf}(): pass`,
        nodeKind: opts?.nodeKind,
        classOwner: opts?.classOwner,
        ...(opts?.bases ? { classMeta: { decorators: [], bases: opts.bases, fields: [] } } : {}),
        uses: opts?.uses ?? [],
        units: [{
            id: nodeId,
            identity: 'durable',
            kind: opts?.nodeKind === 'class' ? 'class' : opts?.classOwner ? 'method' : 'function',
            name: leaf,
            qualifiedName: leaf,
            parentId: null,
            ranges: { name: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, declaration: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } } },
            annotation: { intent: 'Test unit', contract: 'Test contract' },
            decorators: [],
            signature: opts?.nodeKind === 'class' ? undefined : `def ${leaf}() -> None`,
        }],
        diagnostics: [],
    };
}

describe('Core Graph Analytics & MCP Tools (#71)', () => {
    const tempDirs: string[] = [];

    afterEach(async () => {
        for (const dir of tempDirs.splice(0)) {
            await fs.rm(dir, { recursive: true, force: true });
        }
    });

    it('computes visibility tiers, transitive blast radius, flow callers, and percolation curve on hub/diamond graphs', () => {
        const docs = [
            makeDoc('core/engine', { uses: ['lib/vec', 'types/VecSpec'] }),
            makeDoc('lib/vec', { uses: [] }),
            makeDoc('types/VecSpec', { nodeKind: 'type', uses: [] }),
            makeDoc('api/render', { uses: ['core/engine'] }),
            makeDoc('api/export', { uses: ['core/engine'] }),
            makeDoc('leaf/isolated', { uses: [] }),
        ];
        const flows: HarnessFlow[] = [{
            id: 'main',
            flow: {
                name: 'main',
                inputs: [],
                outputs: [],
                extra: {},
                instances: [{ id: 'inst_render', node: 'api/render' }],
                wires: [],
            },
        }];

        const report = analyzeProjectGraph({ documents: docs, flows });
        expect(report.nodeCount).toBe(6);
        expect(report.unitCycles).toEqual([]);
        expect(report.moduleCycles).toEqual([]);

        // core/engine has fanIn=2 (api/render, api/export) and fanOut=2 -> core hub
        expect(report.nodes['core/engine'].visibility).toBe('core');
        expect(report.nodes['lib/vec'].visibility).toBe('shared');
        expect(report.nodes['leaf/isolated'].visibility).toBe('periphery');

        // Modifying lib/vec transitively impacts core/engine -> api/render, api/export + flow:main
        const blast = queryBlastRadius(report, 'lib/vec')!;
        expect(blast.resolvedKind).toBe('unit');
        expect(blast.transitiveImpactedUnits).toEqual(['api/export', 'api/render', 'core/engine']);
        expect(blast.impactedFlows).toEqual(['flow:main']);
        expect(blast.blastRadius).toBe(4);

        // Percolation curve shrinks as highest-degree hubs are removed
        expect(report.percolationCurve[0].removedCount).toBe(0);
        expect(report.percolationCurve[0].largestComponentShare).toBeGreaterThan(0.5);
        expect(report.criticalHubShare).toBeGreaterThan(0);
        expect(report.criticalHubShare).toBeLessThanOrEqual(1);

        const hotspots = rankHotspots(report, { limit: 3 });
        expect(hotspots).toHaveLength(3);
        expect(hotspots[0].score).toBeGreaterThanOrEqual(hotspots[1].score);
    });

    it('detects unit and module SCC cycles via Tarjan and avoids fake class<->method ownership cycles', () => {
        const docs = [
            // Class-as-Frame + owned method referencing sibling
            makeDoc('models/Counter', { nodeKind: 'class' }),
            makeDoc('models/Counter/inc', { classOwner: 'models/Counter', uses: [] }),
            // 2-node unit cycle across folders a/alpha <-> b/beta
            makeDoc('a/alpha', { uses: ['b/beta'] }),
            makeDoc('b/beta', { uses: ['a/alpha', 'models/Counter/inc'] }),
        ];

        const report = analyzeProjectGraph({ documents: docs });
        expect(report.unitCycles).toHaveLength(1);
        expect(report.unitCycles[0].members).toEqual(['a/alpha', 'b/beta']);
        expect(report.nodes['a/alpha'].inCycle).toBe(true);
        expect(report.nodes['b/beta'].inCycle).toBe(true);
        expect(report.nodes['models/Counter'].inCycle).toBe(false);
        expect(report.nodes['models/Counter/inc'].inCycle).toBe(false);

        expect(report.moduleCycles).toHaveLength(1);
        expect(report.moduleCycles[0].members).toEqual(['a', 'b']);

        // Folding Class-as-Frame methods: querying Counter hits b/beta through Counter/inc
        const classBlast = queryBlastRadius(report, 'models/Counter')!;
        expect(classBlast.resolvedKind).toBe('class');
        expect(classBlast.transitiveImpactedUnits).toEqual(['a/alpha', 'b/beta']);

        const modBlast = queryBlastRadius(report, 'models')!;
        expect(modBlast.resolvedKind).toBe('module');
        expect(modBlast.resolvedIds).toEqual(['models/Counter', 'models/Counter/inc']);
        expect(queryBlastRadius(report, 'nonexistent/node')).toBeNull();
    });

    it('exposes slate_blast_radius and slate_hotspots cleanly via SlateMcpServer with input validation', async () => {
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slate-mcp-analytics-'));
        tempDirs.push(tmpDir);
        await fs.mkdir(path.join(tmpDir, 'slate', 'nodes', 'math'), { recursive: true });
        await fs.mkdir(path.join(tmpDir, 'slate', 'flows'), { recursive: true });
        await fs.writeFile(
            path.join(tmpDir, 'slate', 'slate.json'),
            JSON.stringify({ slate: 3, name: 'analytics_mcp', language: 'python' }, null, 2),
            'utf8',
        );
        await fs.writeFile(
            path.join(tmpDir, 'slate', 'nodes', 'math', 'base.json'),
            JSON.stringify({
                slate: 3,
                name: 'base',
                intent: 'Base helper',
                contract: 'Returns x',
                code: ['def base(x: int) -> int:', '    return x'],
            }, null, 2),
            'utf8',
        );
        await fs.writeFile(
            path.join(tmpDir, 'slate', 'nodes', 'caller.json'),
            JSON.stringify({
                slate: 3,
                name: 'caller',
                intent: 'Call base',
                contract: 'Returns base(x) + 1',
                uses: ['math/base'],
                code: ['def caller(x: int) -> int:', '    return base(x) + 1'],
            }, null, 2),
            'utf8',
        );

        const server = new SlateMcpServer(tmpDir);
        const blastRes = await server.callTool('slate_blast_radius', { target: 'math/base' });
        expect(blastRes.isError).toBe(false);
        const blast = JSON.parse(blastRes.content[0].text);
        expect(blast.target).toBe('math/base');
        expect(blast.transitiveImpactedUnits).toEqual(['caller']);

        const modRes = await server.callTool('slate_blast_radius', { target: 'math' });
        expect(modRes.isError).toBe(false);
        expect(JSON.parse(modRes.content[0].text).resolvedKind).toBe('module');

        const badTarget = await server.callTool('slate_blast_radius', { target: '../secret' });
        expect(badTarget.isError).toBe(true);

        const missingTarget = await server.callTool('slate_blast_radius', { target: 'does_not_exist' });
        expect(missingTarget.isError).toBe(true);

        const hotspotsRes = await server.callTool('slate_hotspots', { limit: 5 });
        expect(hotspotsRes.isError).toBe(false);
        const hotspotsPayload = JSON.parse(hotspotsRes.content[0].text);
        expect(hotspotsPayload.totalUnits).toBe(2);
        expect(hotspotsPayload.hotspots[0].nodeId).toBe('math/base');

        const badLimit = await server.callTool('slate_hotspots', { limit: -1 });
        expect(badLimit.isError).toBe(true);
    });

    it('bounds quadratic precomputation above maxNodesForFullImpact while keeping exact O(N+E) blast radius, nested flows, and class callers', () => {
        const docs = [
            makeDoc('lib/leaf'),
            makeDoc('models/Widget', { nodeKind: 'class' }),
            makeDoc('models/Widget/compute', { classOwner: 'models/Widget', uses: ['lib/leaf'] }),
            makeDoc('api/use_widget', { uses: ['models/Widget'] }),
        ];
        const flows: HarnessFlow[] = [
            {
                id: 'sub_step',
                flow: {
                    name: 'sub_step',
                    inputs: [],
                    outputs: [],
                    extra: {},
                    instances: [{ id: 'i_leaf', node: 'lib/leaf' }],
                    wires: [],
                },
            },
            {
                id: 'branch_flow',
                flow: {
                    name: 'branch_flow',
                    inputs: [],
                    outputs: [],
                    extra: {},
                    instances: [{ id: 'i_sub', node: 'sub_step' }],
                    wires: [],
                    regions: [{
                        kind: 'branch',
                        id: 'r1',
                        thenFlow: 'leaf_region_flow',
                    }],
                },
            },
            {
                id: 'leaf_region_flow',
                flow: {
                    name: 'leaf_region_flow',
                    inputs: [],
                    outputs: [],
                    extra: {},
                    instances: [{ id: 'i_api', node: 'api/use_widget' }],
                    wires: [],
                },
            },
            {
                id: 'root_pipeline',
                flow: {
                    name: 'root_pipeline',
                    inputs: [],
                    outputs: [],
                    extra: {},
                    instances: [],
                    wires: [],
                    regions: [{
                        kind: 'foreach',
                        id: 'r2',
                        bodyFlow: 'flow:branch_flow',
                    }],
                },
            },
        ];

        const boundedReport = analyzeProjectGraph(
            { documents: docs, flows },
            { maxNodesForFullImpact: 3 },
        );
        expect(boundedReport.truncatedQuadratic).toBe(true);
        expect(boundedReport.percolationCurve).toEqual([]);

        // Exact O(N+E) queryBlastRadius still expands transitive units AND bare/region parent flows
        const leafBlast = queryBlastRadius(boundedReport, 'lib/leaf')!;
        expect(leafBlast.transitiveImpactedUnits).toEqual(['api/use_widget', 'models/Widget', 'models/Widget/compute']);
        expect(leafBlast.impactedFlows).toEqual([
            'flow:branch_flow',
            'flow:leaf_region_flow',
            'flow:root_pipeline',
            'flow:sub_step',
        ]);

        // Editing an owned method rolls up to callers of its owning Class-as-Frame
        const methodBlast = queryBlastRadius(boundedReport, 'models/Widget/compute')!;
        expect(methodBlast.transitiveImpactedUnits).toEqual(['api/use_widget', 'models/Widget']);
        expect(methodBlast.impactedFlows).toEqual(['flow:branch_flow', 'flow:leaf_region_flow', 'flow:root_pipeline']);
    });

    it('enforces edge limits, keeps exact transitive blastRadius when includeImpactSets=false, runs iterative Tarjan on deep chains, and updates computeGraphDigest on flow edits', () => {
        // 1. includeImpactSets: false still computes exact transitive blastRadius counts (A -> B -> C gives blastRadius=2 on C)
        const chainDocs = [
            makeDoc('a', { uses: ['b'] }),
            makeDoc('b', { uses: ['c'] }),
            makeDoc('c'),
        ];
        const noSetReport = analyzeProjectGraph(
            { documents: chainDocs },
            { includeImpactSets: false, includePercolation: false },
        );
        expect(noSetReport.truncatedQuadratic).toBeUndefined();
        expect(noSetReport.nodes.c.impactedUnits).toEqual([]);
        expect(noSetReport.nodes.c.blastRadius).toBe(2);
        expect(noSetReport.nodes.c.blastRadiusApproximate).toBeUndefined();

        // 2. Dense edge cap triggers truncation + blastRadiusApproximate even with small node count
        const denseDocs = [
            makeDoc('n1', { uses: ['n2', 'n3', 'n4'] }),
            makeDoc('n2', { uses: ['n3', 'n4'] }),
            makeDoc('n3', { uses: ['n4'] }),
            makeDoc('n4'),
        ];
        const edgeCapped = analyzeProjectGraph(
            { documents: denseDocs },
            { maxNodesForFullImpact: 100, maxEdgesForFullImpact: 4 },
        );
        expect(edgeCapped.truncatedQuadratic).toBe(true);
        expect(edgeCapped.percolationCurve).toEqual([]);
        expect(edgeCapped.nodes.n4.blastRadiusApproximate).toBe(true);
        expect(queryBlastRadius(edgeCapped, 'n4')?.transitiveImpactedUnits).toEqual(['n1', 'n2', 'n3']);

        // 3. Iterative Tarjan handles 15,000-node chain without call stack overflow
        const deepCount = 15_000;
        const deepDocs: HarnessDocument[] = [];
        for (let i = 0; i < deepCount; i++) {
            const next = i + 1 < deepCount ? [`u_${i + 1}`] : ['u_14998'];
            deepDocs.push(makeDoc(`u_${i}`, { uses: next }));
        }
        const deepReport = analyzeProjectGraph({ documents: deepDocs });
        expect(deepReport.truncatedQuadratic).toBe(true);
        expect(deepReport.unitCycles).toHaveLength(1);
        expect(deepReport.unitCycles[0].members).toEqual(['u_14998', 'u_14999']);

        // 4. computeGraphDigest changes when flow instance target or region target changes without changing counts
        const f1: HarnessFlow = {
            id: 'main',
            flow: {
                name: 'main',
                inputs: [],
                outputs: [],
                extra: {},
                instances: [{ id: 'i1', node: 'a' }],
                wires: [],
                regions: [{ kind: 'branch', id: 'r1', thenFlow: 'f_a' }],
            },
        };
        const f2InstChanged: HarnessFlow = {
            ...f1,
            flow: { ...f1.flow!, instances: [{ id: 'i1', node: 'b' }] },
        };
        const f3RegionChanged: HarnessFlow = {
            ...f1,
            flow: { ...f1.flow!, regions: [{ kind: 'branch', id: 'r1', thenFlow: 'f_b' }] },
        };
        expect(computeGraphDigest(chainDocs, [f1])).not.toBe(computeGraphDigest(chainDocs, [f2InstChanged]));
        expect(computeGraphDigest(chainDocs, [f1])).not.toBe(computeGraphDigest(chainDocs, [f3RegionChanged]));
    });
});
