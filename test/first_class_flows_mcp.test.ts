import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import { SlateMcpServer } from '../vscode-extension/src/mcp/slate_mcp_server';
import { runSlateCli } from '../scripts/slate-cli.mjs';

const tempDirs: string[] = [];

async function makeFlowWorkspace(name: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), `slate-flows-${name}-`));
    tempDirs.push(dir);
    await fs.mkdir(path.join(dir, 'slate', 'nodes', 'ops'), { recursive: true });
    await fs.writeFile(
        path.join(dir, 'slate', 'slate.json'),
        JSON.stringify({
            slate: 3,
            name,
            language: 'python',
            compile: { language: 'python', outDir: 'src' },
        }, null, 2),
        'utf8',
    );
    await fs.writeFile(
        path.join(dir, 'slate', 'nodes', 'ops', 'inc.json'),
        JSON.stringify({
            slate: 3,
            name: 'inc',
            code: ['def inc(x: int) -> int:', '    return x + 1'],
            intent: 'Increment x by 1.',
            contract: 'Returns x + 1.',
            cases: [{ name: 'basic', inputs: { x: 2 }, expected: 3 }],
        }, null, 2),
        'utf8',
    );
    await fs.writeFile(
        path.join(dir, 'slate', 'nodes', 'ops', 'double.json'),
        JSON.stringify({
            slate: 3,
            name: 'double',
            code: ['def double(x: int) -> int:', '    return x * 2'],
            intent: 'Double x.',
            contract: 'Returns x * 2.',
            cases: [{ name: 'basic', inputs: { x: 3 }, expected: 6 }],
        }, null, 2),
        'utf8',
    );
    await fs.writeFile(
        path.join(dir, 'slate', 'nodes', 'ops', 'is_positive.json'),
        JSON.stringify({
            slate: 3,
            name: 'is_positive',
            code: ['def is_positive(x: int) -> bool:', '    return x > 0'],
            intent: 'Check if x > 0.',
            contract: 'Returns x > 0.',
            cases: [{ name: 'pos', inputs: { x: 1 }, expected: true }],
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

describe('Slice 2 (#96): First-Class Flows MCP, Runner, Verifier, and CI', () => {
    it('wires nested flows, branch regions, and cases via slate_wire_flow, then runs and verifies them', async () => {
        const ws = await makeFlowWorkspace('flow_parity');
        const server = new SlateMcpServer(ws, undefined, { isTrusted: true });
        try {
            // 1. Wire two child flows
            const incFlow = await server.callTool('slate_wire_flow', {
                flow: 'inc_flow',
                inputs: [{ name: 'x', annotation: 'int' }],
                outputs: [{ name: 'out', annotation: 'int' }],
                instances: [{ id: 'step', node: 'ops/inc' }],
                wires: [
                    { from: 'input:x', to: 'step.in:x' },
                    { from: 'step.out', to: 'output:out' },
                ],
                cases: [{ id: 'inc_1', inputs: { x: 1 }, expected: 2 }],
            });
            expect(incFlow.isError, incFlow.content[0].text).toBe(false);

            const dblFlow = await server.callTool('slate_wire_flow', {
                flow: 'dbl_flow',
                inputs: [{ name: 'x', annotation: 'int' }],
                outputs: [{ name: 'out', annotation: 'int' }],
                instances: [{ id: 'step', node: 'ops/double' }],
                wires: [
                    { from: 'input:x', to: 'step.in:x' },
                    { from: 'step.out', to: 'output:out' },
                ],
            });
            expect(dblFlow.isError, dblFlow.content[0].text).toBe(false);

            // 2. Wire parent flow with a branch region + cases
            const branchFlow = await server.callTool('slate_wire_flow', {
                flow: 'choose_op',
                inputs: [{ name: 'x', annotation: 'int' }],
                outputs: [{ name: 'result', annotation: 'int' }],
                instances: [{ id: 'check', node: 'ops/is_positive' }],
                regions: [
                    {
                        id: 'pick',
                        kind: 'branch',
                        label: 'Positive doubles, non-positive increments',
                        conditionPort: 'condition',
                        thenFlow: 'dbl_flow',
                        elseFlow: 'inc_flow',
                        position: { x: 240, y: 120 },
                    },
                ],
                wires: [
                    { from: 'input:x', to: 'check.in:x' },
                    { from: 'check.out', to: 'pick.in:condition' },
                    { from: 'input:x', to: 'pick.in:x' },
                    { from: 'pick.out', to: 'output:result' },
                ],
                cases: [
                    { id: 'pos', inputs: { x: 4 }, expected: 8 },
                    { id: 'nonpos', inputs: { x: -2 }, expected: -1 },
                ],
            });
            expect(branchFlow.isError, branchFlow.content[0].text).toBe(false);
            const wiredJson = JSON.parse(branchFlow.content[0].text);
            expect(wiredJson.regions).toHaveLength(1);
            expect(wiredJson.cases).toHaveLength(2);

            // 3. Execute directly via slate_run_flow
            const runRes = await server.callTool('slate_run_flow', {
                flow: 'choose_op',
                inputs: { x: 5 },
            });
            expect(runRes.isError, runRes.content[0].text).toBe(false);
            const runJson = JSON.parse(runRes.content[0].text);
            expect(runJson.ok).toBe(true);
            expect(runJson.status).toBe('completed');
            expect(runJson.flowOutputs.result.json).toBe(10);

            // 4. Verify all flow cases via slate_verify_flow
            const verifyRes = await server.callTool('slate_verify_flow', {});
            expect(verifyRes.isError, verifyRes.content[0].text).toBe(false);
            const verifyJson = JSON.parse(verifyRes.content[0].text);
            expect(verifyJson.ok).toBe(true);
            expect(verifyJson.verifiedFlows).toBe(2); // inc_flow + choose_op
            expect(verifyJson.totalCases).toBe(3);
            expect(verifyJson.passedCases).toBe(3);
            expect(verifyJson.failedCases).toBe(0);

            // 5. Compile and run slate_verify_ci with runFlows: true
            const compileRes = await server.callTool('slate_compile', {});
            expect(compileRes.isError, compileRes.content[0].text).toBe(false);

            const ciRes = await server.callTool('slate_verify_ci', { runFlows: true });
            expect(ciRes.isError, ciRes.content[0].text).toBe(false);
            const ciJson = JSON.parse(ciRes.content[0].text);
            expect(ciJson.valid).toBe(true);
            expect(ciJson.flowVerification.ok).toBe(true);
            // dbl_flow has no cases or external test -> flagged as [MISSING_FLOW_TEST] warning
            expect(ciJson.warnings.some((w: string) => w.includes('[MISSING_FLOW_TEST]') && w.includes('dbl_flow'))).toBe(true);
        } finally {
            server.close();
        }
    }, 30_000);

    it('rejects cyclic nested flows, region/instance ID collisions, and reports failing flow cases in CI', async () => {
        const ws = await makeFlowWorkspace('flow_guards');
        const server = new SlateMcpServer(ws, undefined, { isTrusted: true });
        try {
            // Flow A calls ops/inc
            await server.callTool('slate_wire_flow', {
                flow: 'flow_a',
                inputs: [{ name: 'x', annotation: 'int' }],
                outputs: [{ name: 'out', annotation: 'int' }],
                instances: [{ id: 's', node: 'ops/inc' }],
                wires: [
                    { from: 'input:x', to: 's.in:x' },
                    { from: 's.out', to: 'output:out' },
                ],
                cases: [{ id: 'wrong_expected', inputs: { x: 1 }, expected: 999 }],
            });

            // Flow B calls Flow A
            const bRes = await server.callTool('slate_wire_flow', {
                flow: 'flow_b',
                inputs: [{ name: 'x', annotation: 'int' }],
                outputs: [{ name: 'out', annotation: 'int' }],
                instances: [{ id: 'call_a', node: 'flow_a' }],
                wires: [
                    { from: 'input:x', to: 'call_a.in:x' },
                    { from: 'call_a.out', to: 'output:out' },
                ],
            });
            expect(bRes.isError, bRes.content[0].text).toBe(false);

            // Trying to make Flow A call Flow B -> cyclic rejection!
            const cycleRes = await server.callTool('slate_wire_flow', {
                flow: 'flow_a',
                instances: [{ id: 'call_b', node: 'flow_b' }],
            });
            expect(cycleRes.isError).toBe(true);
            expect(cycleRes.content[0].text).toMatch(/Cyclic flow reference rejected/i);

            // Trying to make Flow A call flow:flow_b (prefixed) -> cyclic rejection (#12)!
            const prefixedCycleRes = await server.callTool('slate_wire_flow', {
                flow: 'flow_a',
                instances: [{ id: 'call_b_prefixed', node: 'flow:flow_b' }],
            });
            expect(prefixedCycleRes.isError).toBe(true);
            expect(prefixedCycleRes.content[0].text).toMatch(/Cyclic flow reference rejected/i);

            // Async flow executes cleanly via slate_run_flow (awaits coroutine #3)
            const asyncFlowRes = await server.callTool('slate_wire_flow', {
                flow: 'async_inc',
                async: true,
                inputs: [{ name: 'x', annotation: 'int' }],
                outputs: [{ name: 'out', annotation: 'int' }],
                instances: [{ id: 's', node: 'ops/inc' }],
                wires: [
                    { from: 'input:x', to: 's.in:x' },
                    { from: 's.out', to: 'output:out' },
                ],
            });
            expect(asyncFlowRes.isError, asyncFlowRes.content[0].text).toBe(false);
            const runAsync = await server.callTool('slate_run_flow', { flow: 'async_inc', inputs: { x: 41 } });
            expect(runAsync.isError, runAsync.content[0].text).toBe(false);
            expect(JSON.parse(runAsync.content[0].text).flowOutputs.out.json).toBe(42);

            // Region ID colliding with existing instance ID -> rejected!
            const collideRes = await server.callTool('slate_wire_flow', {
                flow: 'flow_a',
                regions: [{ id: 's', kind: 'branch', thenFlow: 'flow_b' }],
            });
            expect(collideRes.isError).toBe(true);
            expect(collideRes.content[0].text).toMatch(/collides with an existing instance/i);

            // Compile and verify CI with runFlows: true -> fails with [FLOW_CASE_FAILED]
            await server.callTool('slate_compile', {});
            const ciFail = await server.callTool('slate_verify_ci', { runFlows: true });
            expect(ciFail.isError).toBe(false);
            const ciJson = JSON.parse(ciFail.content[0].text);
            expect(ciJson.valid).toBe(false);
            expect(ciJson.errors.some((e: string) => e.includes('[FLOW_CASE_FAILED]') && e.includes('flow_a'))).toBe(true);

            // Unified CLI verify-flow works end-to-end
            let out = '';
            let err = '';
            const exitCode = await runSlateCli(['verify-flow', '--workspace', ws, '--trust-workspace'], {
                stdout: (t: string) => { out += t; },
                stderr: (t: string) => { err += t; },
                cwd: ws,
            });
            expect(exitCode, err).toBe(0);
            expect(JSON.parse(out).failedCases).toBe(1);
        } finally {
            server.close();
        }
    }, 30_000);
});
