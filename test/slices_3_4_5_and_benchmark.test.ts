import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import { verifyProjectCi } from '../vscode-extension/src/ci_verifier';
import { compilePython } from '../vscode-extension/src/compile/python';
import { compileTypeScript } from '../vscode-extension/src/compile/ts';
import { parseFlow } from '../vscode-extension/src/flow';
import { buildForgePacket, PacketError } from '../vscode-extension/src/generation';
import { SlateMcpServer } from '../vscode-extension/src/mcp/slate_mcp_server';
import { parseConfig, parseNode, serializeNode, indexNode, type SlateNode } from '../vscode-extension/src/slate_folder';
import { compareBenchmarkToBaseline } from '../scripts/benchmark-offload.mjs';
import * as benchmarkCompareCore from '../vscode-extension/src/generated/benchmark_compare_core';

const tempDirs: string[] = [];

async function makeWorkspace(name: string, configExtra: Record<string, unknown> = {}): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), `slate-s345-${name}-`));
    tempDirs.push(dir);
    await fs.mkdir(path.join(dir, 'slate', 'nodes', 'ops'), { recursive: true });
    await fs.writeFile(
        path.join(dir, 'slate', 'slate.json'),
        JSON.stringify({
            slate: 3,
            name,
            language: 'python',
            compile: { outDir: 'src', ...configExtra },
        }, null, 2),
        'utf8',
    );
    await fs.writeFile(
        path.join(dir, 'slate', 'nodes', 'ops', 'add_one.json'),
        JSON.stringify({
            slate: 3,
            name: 'add_one',
            code: ['def add_one(x: int) -> int:', '    return x + 1'],
            intent: 'Add one to x.',
            contract: 'Returns x + 1.',
            cases: [{ name: 'basic', inputs: { x: 2 }, expected: 3 }],
        }, null, 2),
        'utf8',
    );
    await fs.writeFile(
        path.join(dir, 'slate', 'nodes', 'ops', 'triple.json'),
        JSON.stringify({
            slate: 3,
            name: 'triple',
            code: ['def triple(x: int) -> int:', '    return x * 3'],
            intent: 'Triple x.',
            contract: 'Returns x * 3.',
            cases: [{ name: 'basic', inputs: { x: 2 }, expected: 6 }],
        }, null, 2),
        'utf8',
    );
    await fs.writeFile(
        path.join(dir, 'slate', 'nodes', 'ops', 'pipeline.json'),
        JSON.stringify({
            slate: 3,
            name: 'pipeline',
            code: [
                'def pipeline(x: int) -> int:',
                '    a = add_one(x)',
                '    b = triple(a)',
                '    return b',
            ],
            intent: 'Add one then triple.',
            contract: 'Returns (x + 1) * 3.',
            uses: ['ops/add_one', 'ops/triple'],
            cases: [{ name: 'two', inputs: { x: 2 }, expected: 9 }],
        }, null, 2),
        'utf8',
    );
    return dir;
}

afterEach(async () => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()!;
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
});

describe('Slice 3 (#97): Governed Code Scratchpad', () => {
    it('supports mode="override" with provenance, verification, compile parity, and CI strictNoOverrides', async () => {
        const ws = await makeWorkspace('scratchpad');
        const server = new SlateMcpServer(ws, undefined, { isTrusted: true });
        try {
            // Override ops/add_one with valid verified implementation
            const overrideRes = await server.callTool('slate_scratchpad', {
                mode: 'override',
                nodeId: 'ops/add_one',
                reason: 'explicit int cast fix',
                code: ['def add_one(x: int) -> int:', '    return int(x) + 1'],
            });
            expect(overrideRes.isError, overrideRes.content[0].text).toBe(false);
            const json = JSON.parse(overrideRes.content[0].text);
            expect(json.isOverride).toBe(true);
            expect(json.verified).toBe(true);
            expect(json.provenance.author).toBe('scratchpad-override');
            expect(json.provenance.reason).toBe('explicit int cast fix');

            // Rejects broken override that fails cases
            const badRes = await server.callTool('slate_scratchpad', {
                mode: 'override',
                nodeId: 'ops/add_one',
                reason: 'broken math',
                code: ['def add_one(x: int) -> int:', '    return x + 99'],
            });
            expect(badRes.isError).toBe(true);
            expect(badRes.content[0].text).toMatch(/failed verification/i);

            // Compile stays drift-free; default CI tracks overrides silently (zero warnings) and fails under strictNoOverrides
            const compileRes = await server.callTool('slate_compile', {});
            expect(compileRes.isError, compileRes.content[0].text).toBe(false);

            const defaultCi = verifyProjectCi(ws);
            expect(defaultCi.valid).toBe(true);
            expect(defaultCi.scratchpadOverrides).toEqual(['ops/add_one']);
            expect(defaultCi.warnings.some(w => w.includes('[SCRATCHPAD_OVERRIDE]'))).toBe(false);

            const strictCi = verifyProjectCi(ws, { strictNoOverrides: true });
            expect(strictCi.valid).toBe(false);
            expect(strictCi.errors.some(e => e.includes('[SCRATCHPAD_OVERRIDE]'))).toBe(true);

            // Unchecked override (verify: false) clears stale verification state (#11)
            const unverifiedRes = await server.callTool('slate_scratchpad', {
                mode: 'override',
                nodeId: 'ops/add_one',
                reason: 'unverified tweak',
                code: ['def add_one(x: int) -> int:', '    return x + 1'],
                verify: false,
            });
            expect(unverifiedRes.isError, unverifiedRes.content[0].text).toBe(false);
            const updatedNode = parseNode(await fs.readFile(path.join(ws, 'slate', 'nodes', 'ops', 'add_one.json'), 'utf8'));
            expect(updatedNode.verification).toBeUndefined();

            // Locked node is refused by slate_scratchpad (#10)
            updatedNode.locked = true;
            await fs.writeFile(path.join(ws, 'slate', 'nodes', 'ops', 'add_one.json'), serializeNode(updatedNode), 'utf8');
            const lockedRes = await server.callTool('slate_scratchpad', {
                mode: 'override',
                nodeId: 'ops/add_one',
                reason: 'try locked',
                code: ['def add_one(x: int) -> int:', '    return x + 1'],
            });
            expect(lockedRes.isError).toBe(true);
            expect(lockedRes.content[0].text).toMatch(/locked/i);

            // Sandbox mode sanitizes traversal names safely
            const sbRes = await server.callTool('slate_scratchpad', {
                mode: 'sandbox',
                sandboxName: '../../Evil Draft 1',
                code: 'print("hello")',
            });
            expect(sbRes.isError, sbRes.content[0].text).toBe(false);
            const sbJson = JSON.parse(sbRes.content[0].text);
            expect(sbJson.path).toBe('.slate/scratchpad/evil-draft-1.py');
            const saved = await fs.readFile(path.join(ws, sbJson.path), 'utf8');
            expect(saved).toContain('print("hello")');
        } finally {
            server.close();
        }
    }, 30_000);
});

describe('Slice 4 (#98 / #18): Composition Audit & Automated Flow Lifting', () => {
    it('ranks glue atoms via slate_audit_composition and lifts straight-line nodes into verified Flows', async () => {
        const ws = await makeWorkspace('lift_flow');
        const server = new SlateMcpServer(ws, undefined, { isTrusted: true });
        try {
            const auditRes = await server.callTool('slate_audit_composition', { minUses: 2 });
            expect(auditRes.isError, auditRes.content[0].text).toBe(false);
            const audit = JSON.parse(auditRes.content[0].text);
            expect(audit.totalAtoms).toBe(3);
            expect(audit.candidates.length).toBe(1);
            expect(audit.candidates[0].nodeId).toBe('ops/pipeline');
            expect(audit.candidates[0].score).toBeGreaterThanOrEqual(30);

            const liftRes = await server.callTool('slate_lift_to_flow', {
                nodeId: 'ops/pipeline',
                flowId: 'pipeline_flow',
                removeNode: true,
            });
            expect(liftRes.isError, liftRes.content[0].text).toBe(false);
            const lifted = JSON.parse(liftRes.content[0].text);
            expect(lifted.instanceCount).toBe(2);
            expect(lifted.wireCount).toBe(3);
            expect(lifted.migratedCases).toBe(1);
            expect(lifted.removedSourceNode).toBe(true);

            // Refuses overwriting existing destination flow without overwrite: true (#5)
            const dupLift = await server.callTool('slate_lift_to_flow', {
                nodeId: 'ops/add_one',
                flowId: 'pipeline_flow',
            });
            expect(dupLift.isError).toBe(true);
            expect(dupLift.content[0].text).toMatch(/already exists/i);

            // Refuses lifting function with default parameters (#8)
            await fs.writeFile(
                path.join(ws, 'slate', 'nodes', 'ops', 'with_default.json'),
                JSON.stringify({
                    slate: 3,
                    name: 'with_default',
                    code: ['def with_default(x: int = 2) -> int:', '    return add_one(x)'],
                    intent: 'Default param test.',
                    uses: ['ops/add_one'],
                }, null, 2),
                'utf8',
            );
            const defLift = await server.callTool('slate_lift_to_flow', { nodeId: 'ops/with_default' });
            expect(defLift.isError).toBe(true);
            expect(defLift.content[0].text).toMatch(/default value/i);

            // Refuses removeNode: true when another node still references source (#6)
            const refRemove = await server.callTool('slate_lift_to_flow', {
                nodeId: 'ops/add_one',
                flowId: 'add_one_flow',
                removeNode: true,
            });
            expect(refRemove.isError).toBe(true);
            expect(refRemove.content[0].text).toMatch(/still referenced by/i);

            // Verify lifted flow runs and passes migrated cases!
            const verifyRes = await server.callTool('slate_verify_flow', { flow: 'pipeline_flow' });
            expect(verifyRes.isError, verifyRes.content[0].text).toBe(false);
            const verified = JSON.parse(verifyRes.content[0].text);
            expect(verified.ok).toBe(true);
            expect(verified.passedCases).toBe(1);
        } finally {
            server.close();
        }
    }, 30_000);
});

describe('Slice 5 (#99): Async Flows, Python __init__.py emission, and token breakdown', () => {
    it('compiles async flows in Python and TypeScript and emits __init__.py when emitInitPy is enabled', () => {
        const config = parseConfig(JSON.stringify({
            slate: 3,
            name: 'async_demo',
            language: 'python',
            compile: { outDir: 'src', emitInitPy: true },
        }));
        expect(config.compile?.emitInitPy).toBe(true);

        const nodes = new Map<string, SlateNode>([
            ['pkg/sub/step', parseNode(JSON.stringify({
                slate: 3,
                name: 'step',
                code: ['def step(x: int) -> int:', '    return x + 1'],
                intent: 'Step',
            }))],
        ]);
        const flow = parseFlow(JSON.stringify({
            slate: 3,
            name: 'run_async',
            async: true,
            inputs: [{ name: 'x', annotation: 'int' }],
            outputs: [{ name: 'result', annotation: 'int' }],
            instances: [{ id: 's', node: 'pkg/sub/step' }],
            wires: [
                { from: 'input:x', to: 's.in:x' },
                { from: 's.out', to: 'output:result' },
            ],
        }));
        expect(flow.async).toBe(true);

        const pyRes = compilePython(nodes, config, new Map([['run_async', flow]]));
        expect(pyRes.files.get('async_demo.py')).toContain('async def run_async(x: int) -> int:');
        expect(pyRes.files.get('__init__.py')).toBe('# Generated by Slate\n');
        expect(pyRes.files.get('pkg/__init__.py')).toContain('# Generated by Slate');

        // Async child called from async parent emits `await`; from sync parent emits error (#4)
        const asyncParent = parseFlow(JSON.stringify({
            slate: 3,
            name: 'parent_async',
            async: true,
            inputs: [{ name: 'x', annotation: 'int' }],
            outputs: [{ name: 'result', annotation: 'int' }],
            instances: [{ id: 'child', node: 'run_async' }],
            wires: [
                { from: 'input:x', to: 'child.in:x' },
                { from: 'child.out', to: 'output:result' },
            ],
        }));
        const pyNestedAsync = compilePython(nodes, config, new Map([['run_async', flow], ['parent_async', asyncParent]]));
        expect(pyNestedAsync.files.get('async_demo.py')).toContain('await run_async(');

        const syncParent = parseFlow(JSON.stringify({
            slate: 3,
            name: 'parent_sync',
            inputs: [{ name: 'x', annotation: 'int' }],
            outputs: [{ name: 'result', annotation: 'int' }],
            instances: [{ id: 'child', node: 'run_async' }],
            wires: [
                { from: 'input:x', to: 'child.in:x' },
                { from: 'child.out', to: 'output:result' },
            ],
        }));
        const pySyncErr = compilePython(nodes, config, new Map([['run_async', flow], ['parent_sync', syncParent]]));
        expect(pySyncErr.diagnostics.some(d => d.severity === 'error' && d.message.includes('async: true'))).toBe(true);

        const tsConfig = parseConfig(JSON.stringify({
            slate: 3,
            name: 'async_ts',
            language: 'typescript',
            compile: { outDir: 'src' },
        }));
        const tsNodes = new Map<string, SlateNode>([
            ['step', parseNode(JSON.stringify({
                slate: 3,
                name: 'step',
                language: 'typescript',
                code: ['export function step(x: number): number {', '    return x + 1;', '}'],
                intent: 'Step',
            }))],
        ]);
        const tsFlow = parseFlow(JSON.stringify({
            slate: 3,
            name: 'runAsync',
            async: true,
            inputs: [{ name: 'x', annotation: 'number' }],
            outputs: [{ name: 'result', annotation: 'number' }],
            instances: [{ id: 's', node: 'step' }],
            wires: [
                { from: 'input:x', to: 's.in:x' },
                { from: 's.out', to: 'output:result' },
            ],
        }));
        const tsRes = compileTypeScript(tsNodes, tsConfig, new Map([['runAsync', tsFlow]]));
        expect(tsRes.files.get('async_ts.ts')).toContain('export async function runAsync(x: number): Promise<number>');
    });

    it('includes an actionable per-section token breakdown when a forge stub exceeds 600 tokens', () => {
        const hugeContract = 'Must satisfy invariant. '.repeat(120);
        const rawNode = JSON.stringify({
            slate: 3,
            name: 'big',
            code: ['def big(x: int) -> int:', '    raise NotImplementedError'],
            intent: 'Oversized stub test.',
            contract: hugeContract,
        });
        const indexed = indexNode('slate/nodes/ops/big.json', rawNode, 'python', null);
        const snapshot = {
            revision: 1,
            workspaceName: 'oversize',
            documents: [indexed.document],
            flows: [],
            layout: { positions: {}, flowPositions: {}, notes: [], placeholders: [] },
            library: [],
        };
        const sources = new Map([['slate/nodes/ops/big.json', indexed.code]]);
        const targetId = indexed.document.units[0].id;

        expect(() => buildForgePacket(snapshot as any, sources, targetId)).toThrow(PacketError);
        try {
            buildForgePacket(snapshot as any, sources, targetId);
        } catch (err) {
            expect((err as Error).message).toMatch(/breakdown: code=\d+, intent=\d+, contract=\d+, cases=\d+, feedback=\d+/);
        }
    });
});

describe('Issue #100: Compare-and-contrast benchmark diffing (Slate-forged benchmark_compare_core)', () => {
    it('classifies pass, improved, and regressed runs against a precooked baseline', () => {
        const baseline = {
            spec: 'sci_calc',
            ok: true,
            totalStubs: 9,
            flowsWired: 2,
            flowRegionsCount: 0,
            flowCasesPassed: 4,
            flowCasesOk: true,
            pytestPassed: true,
            frontierSpecEstTokens: 2000,
            tier2ForgedCodeLoc: 50,
        };

        const steady = compareBenchmarkToBaseline({ ...baseline, frontierSpecEstTokens: 2050 }, baseline, benchmarkCompareCore);
        expect(steady.verdict).toBe('pass');
        expect(steady.grasshopperRatio.candidate).toBe(0.222);

        const improved = compareBenchmarkToBaseline({ ...baseline, flowsWired: 3 }, baseline, benchmarkCompareCore);
        expect(improved.verdict).toBe('improved');
        expect(improved.flowsWired.delta).toBe(1);

        const regressed = compareBenchmarkToBaseline({ ...baseline, ok: false }, baseline, benchmarkCompareCore);
        expect(regressed.verdict).toBe('regressed');
        expect(regressed.behavioralParity).toBe(false);
    });
});
