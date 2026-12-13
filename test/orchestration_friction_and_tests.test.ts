import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs/promises';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';

import { PYTHON_BATCH_FORGE_SYSTEM_PROMPT } from '../vscode-extension/src/adapters/python_language_adapter';
import { batchForgeWorkspace, compactBatchForgeResult } from '../vscode-extension/src/batch_forge';
import { buildBlindTestPrompt, exportContractTests, forgeBlindTests } from '../vscode-extension/src/contract_tests';
import { JevDecisionProvider, reviewForgedCandidate } from '../vscode-extension/src/decision_reviewer';
import { MCP_TOOLS, runSlateMcpCli, SlateMcpServer } from '../vscode-extension/src/mcp/slate_mcp_server';

interface FakeServer {
    url: string;
    requests: Array<{ path: string; body: any }>;
    close: () => Promise<void>;
}

async function startFakeJsonServer(handler: (reqPath: string, body: any) => { status?: number; payload: unknown }): Promise<FakeServer> {
    const requests: Array<{ path: string; body: any }> = [];
    const srv = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            let parsed: any = null;
            try {
                parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            } catch {
                parsed = null;
            }
            const reqPath = req.url ?? '/';
            requests.push({ path: reqPath, body: parsed });
            const { status = 200, payload } = handler(reqPath, parsed);
            if (parsed?.stream === true && payload && typeof payload === 'object' && Array.isArray((payload as any).choices)) {
                const choice = (payload as any).choices[0];
                const content = choice?.message?.content ?? choice?.delta?.content ?? '';
                const finishReason = choice?.finish_reason ?? 'stop';
                res.writeHead(status, { 'content-type': 'text/event-stream' });
                res.write(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] })}\n\n`);
                res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: finishReason }] })}\n\n`);
                res.end('data: [DONE]\n\n');
                return;
            }
            res.writeHead(status, { 'content-type': 'application/json' });
            res.end(JSON.stringify(payload));
        });
    });
    await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.address();
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind fake server');
    return {
        url: `http://127.0.0.1:${addr.port}`,
        requests,
        close: () => new Promise<void>((resolve, reject) => srv.close(err => (err ? reject(err) : resolve()))),
    };
}

describe('Orchestration friction fixes (#90), headless ergonomics (#91), and contract/blind tests (#92)', () => {
    let tmpDir: string;
    let server: SlateMcpServer;

    beforeEach(async () => {
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slate-friction-'));
        await fs.mkdir(path.join(tmpDir, 'slate', 'nodes'), { recursive: true });
        await fs.mkdir(path.join(tmpDir, 'slate', 'flows'), { recursive: true });
        await fs.writeFile(
            path.join(tmpDir, 'slate', 'slate.json'),
            JSON.stringify({ slate: 3, name: 'friction_proj', language: 'python', compile: { outDir: 'src' } }, null, 2),
            'utf8',
        );
        server = new SlateMcpServer(tmpDir, undefined, { isTrusted: true });
    });

    afterEach(async () => {
        server.close();
        await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    it('F-001: scripts/package-extension.js passes --no-dependencies to vsce package', async () => {
        const script = await fs.readFile(path.resolve(__dirname, '../scripts/package-extension.js'), 'utf8');
        expect(script).toContain('@vscode/vsce package --no-dependencies');
    });

    it('F-004: reports offending case index/id and disallowed AST node/snippet, and documents safe-case grammar', async () => {
        const defineStubTool = MCP_TOOLS.find(t => t.name === 'slate_define_stub');
        expect(defineStubTool?.inputSchema.properties.cases.description).toContain('safe-case grammar');

        const res = await server.callTool('slate_define_stub', {
            name: 'math/clamp',
            signature: 'def clamp(x: int, lo: int, hi: int) -> int',
            intent: 'Clamp x into [lo, hi]',
            cases: [
                { id: 'good_case', inputs: { x: 5, lo: 0, hi: 3 }, expected: 3 },
                { id: 'bad_method_call', code: 'assert clamp(5, 0, 3).bit_length() == 2' },
            ],
        });
        expect(res.isError).toBe(true);
        const msg = res.content[0].text;
        expect(msg).toContain('Case #1');
        expect(msg).toContain('id="bad_method_call"');
        expect(msg).toContain('Unsupported Python case form');
        expect(msg).toContain('MemberExpression');
    });

    it('F-005: --args-file strips leading UTF-8 BOM before JSON.parse', async () => {
        const bomFile = path.join(tmpDir, 'args-bom.json');
        const payload = JSON.stringify({
            name: 'double_val',
            signature: 'def double_val(x: int) -> int',
            intent: 'Double x',
        });
        await fs.writeFile(bomFile, `\uFEFF${payload}`, 'utf8');

        let stdout = '';
        let stderr = '';
        const code = await runSlateMcpCli(
            ['--workspace', tmpDir, '--trust-workspace', '--call', 'slate_define_stub', '--args-file', bomFile],
            { stdout: s => { stdout += s; }, stderr: s => { stderr += s; }, cwd: tmpDir },
        );
        expect(code).toBe(0);
        expect(stderr).toBe('');
        const parsed = JSON.parse(stdout);
        expect(parsed.ok).toBe(true);
        expect(parsed.created).toEqual(['double_val']);
    });

    it('F-006 & F-010b: forge prompt includes Pydantic/NumPy guidance; slate_define_stub honors module+name and rejects unknown keys', async () => {
        expect(PYTHON_BATCH_FORGE_SYSTEM_PROMPT).toContain('match=');
        expect(PYTHON_BATCH_FORGE_SYSTEM_PROMPT).toContain('np.asarray');

        const okRes = await server.callTool('slate_define_stub', {
            stubs: [{
                module: 'physics/mesh',
                name: 'cell_volume',
                signature: 'def cell_volume(dx: float, dy: float) -> float',
                intent: 'Compute 2D cell area',
            }],
        });
        expect(okRes.isError).toBe(false);
        expect(JSON.parse(okRes.content[0].text).created).toEqual(['physics/mesh/cell_volume']);

        const badKeyRes = await server.callTool('slate_define_stub', {
            stubs: [{
                name: 'bad_stub',
                signature: 'def bad_stub(x: int) -> int',
                intent: 'Has typo key',
                moduel: 'physics',
            }],
        });
        expect(badKeyRes.isError).toBe(true);
        expect(badKeyRes.content[0].text).toContain('Unknown key(s) [moduel]');
    });

    it('F-007: JevDecisionProvider parses OpenRouter Decisions noul field and batchForgeWorkspace surfaces reviewError without blocking merge', async () => {
        // 1. Live OpenRouter /api/alpha/decisions schema shape (`type: "noul"`, `"noul": 0.95`)
        const jevSrv = await startFakeJsonServer(() => ({
            payload: {
                model: 'typesafe/jev-1.14-20261014',
                answers: {
                    satisfies_contract: { type: 'noul', noul: 0.95 },
                    likely_issue: {
                        type: 'choice',
                        choice: 'none',
                        probabilities: { none: 0.99, off_by_one: 0.01 },
                        confidence: 0.99,
                    },
                    cases_sufficient: { type: 'noul', noul: 0.18 },
                },
                usage: { input_tokens: 120, output_tokens: 40, cost: 0.00002 },
            },
        }));
        try {
            const provider = new JevDecisionProvider({
                provider: 'jev',
                endpoint: `${jevSrv.url}/api/alpha/decisions`,
                model: 'typesafe/jev-1.14',
                timeoutMs: 5000,
            });
            let capturedErr: string | null = null;
            const verdict = await reviewForgedCandidate(
                { provider, when: 'always', minConfidence: 0.7 },
                {
                    nodeId: 'math/clamp',
                    signature: 'def clamp(x: int, lo: int, hi: int) -> int',
                    intent: 'Clamp x',
                    contract: 'Returns clamped int',
                    body: 'def clamp(x: int, lo: int, hi: int) -> int:\n    return max(lo, min(hi, x))',
                },
                undefined,
                err => { capturedErr = err; },
            );
            expect(capturedErr).toBeNull();
            expect(verdict).not.toBeNull();
            expect(verdict?.satisfiesContract).toEqual({ answer: true, probability: 0.95 });
            expect(verdict?.likelyIssue).toEqual({ answer: 'none', probability: 0.99 });
            expect(verdict?.casesSufficient).toEqual({ answer: false, probability: 0.82 });
            expect(verdict?.casesFlagged).toBe(true);
        } finally {
            await jevSrv.close();
        }

        // 2. Reviewer failure surfaces reviewError on BatchForgeNodeResult without blocking merge
        await server.callTool('slate_define_stub', {
            name: 'inc',
            signature: 'def inc(x: int) -> int',
            intent: 'Increment x by 1',
            contract: 'Returns x + 1',
            cases: [{ inputs: { x: 2 }, expected: 3 }],
        });
        const fakeLlm = await startFakeJsonServer(() => ({
            payload: {
                choices: [{
                    finish_reason: 'stop',
                    message: {
                        content: [
                            '### Implementation',
                            '```python',
                            'def inc(x: int) -> int:',
                            '    return x + 1',
                            '```',
                            '### Unit Check',
                            '```python',
                            'def test_inc():',
                            '    assert inc(2) == 3',
                            '```',
                        ].join('\n'),
                    },
                }],
            },
        }));
        const failingReviewer = {
            provider: {
                provider: 'jev' as const,
                async decide() {
                    throw new Error('HTTP 502 upstream reviewer unavailable');
                },
            },
            when: 'always' as const,
            minConfidence: 0.7,
        };
        try {
            const batch = await batchForgeWorkspace({
                workspaceRoot: tmpDir,
                nodeIds: ['inc'],
                verify: false,
                write: true,
                isTrusted: true,
                llmOverride: { provider: 'openai-compatible', endpoint: fakeLlm.url, model: 'test-coder' },
                reviewer: failingReviewer,
            });
            expect(batch.ok).toBe(true);
            expect(batch.forgedCount).toBe(1);
            expect(batch.results[0].written).toBe(true);
            expect(batch.results[0].reviewError).toContain('HTTP 502');
            const compact = compactBatchForgeResult(batch);
            expect((compact.results as any[])[0].reviewError).toContain('HTTP 502');
        } finally {
            await fakeLlm.close();
        }
    });

    it('F-008: slate_compile supports incremental modules/nodeIds filter and skips byte-identical files', async () => {
        await fs.mkdir(path.join(tmpDir, 'slate', 'nodes', 'alpha'), { recursive: true });
        await fs.mkdir(path.join(tmpDir, 'slate', 'nodes', 'beta'), { recursive: true });
        await fs.writeFile(
            path.join(tmpDir, 'slate', 'nodes', 'alpha', 'add_one.json'),
            JSON.stringify({
                slate: 3, name: 'add_one', intent: 'Add 1', contract: 'x + 1',
                code: ['def add_one(x: int) -> int:', '    return x + 1'],
            }, null, 2),
            'utf8',
        );
        await fs.writeFile(
            path.join(tmpDir, 'slate', 'nodes', 'beta', 'sub_one.json'),
            JSON.stringify({
                slate: 3, name: 'sub_one', intent: 'Sub 1', contract: 'x - 1',
                code: ['def sub_one(x: int) -> int:', '    return x - 1'],
            }, null, 2),
            'utf8',
        );

        // Full compile writes both
        const first = JSON.parse((await server.callTool('slate_compile', {})).content[0].text);
        expect(first.ok).toBe(true);
        expect(first.writtenFiles).toContain('alpha.py');
        expect(first.writtenFiles).toContain('beta.py');
        expect(first.skippedUnchangedFiles).toEqual([]);

        // Second full compile skips unchanged files
        const second = JSON.parse((await server.callTool('slate_compile', {})).content[0].text);
        expect(second.ok).toBe(true);
        expect(second.writtenFiles).toEqual([]);
        expect(second.skippedUnchangedFiles).toContain('alpha.py');
        expect(second.skippedUnchangedFiles).toContain('beta.py');

        // Modify alpha only and compile scoped to modules: ["alpha"] -> beta.py is untouched & not pruned
        await fs.writeFile(
            path.join(tmpDir, 'slate', 'nodes', 'alpha', 'add_one.json'),
            JSON.stringify({
                slate: 3, name: 'add_one', intent: 'Add 2', contract: 'x + 2',
                code: ['def add_one(x: int) -> int:', '    return x + 2'],
            }, null, 2),
            'utf8',
        );
        const scoped = JSON.parse((await server.callTool('slate_compile', { modules: ['alpha'] })).content[0].text);
        expect(scoped.ok).toBe(true);
        expect(scoped.scoped).toBe(true);
        expect(scoped.writtenFiles).toEqual(['alpha.py']);
        expect(scoped.removedFiles).toEqual([]);
        const betaStillExists = await fs.readFile(path.join(tmpDir, 'src', 'beta.py'), 'utf8');
        expect(betaStillExists).toContain('def sub_one');
    });

    it('F-003 (#91): slate_auto_layout persists horizontal layout.json and --list-tools includes inputSchema', async () => {
        await server.callTool('slate_define_stub', {
            stubs: [
                { module: 'mesh', name: 'build_x', signature: 'def build_x(n: int) -> int', intent: 'Build X' },
                { module: 'mesh', name: 'build_y', signature: 'def build_y(n: int) -> int', intent: 'Build Y' },
                { module: 'solver', name: 'step', signature: 'def step(dt: float) -> float', intent: 'Step' },
            ],
        });

        const layoutRes = JSON.parse((await server.callTool('slate_auto_layout', {})).content[0].text);
        expect(layoutRes.ok).toBe(true);
        expect(layoutRes.positionedCount).toBe(3);
        expect(layoutRes.groupCount).toBe(2);

        const layoutDisk = JSON.parse(await fs.readFile(path.join(tmpDir, 'slate', 'layout.json'), 'utf8'));
        expect(layoutDisk.positions['mesh/build_x']).toBeDefined();
        expect(layoutDisk.positions['solver/step']).toBeDefined();
        // Horizontal shelf packing puts solver group to the right of mesh group
        expect(layoutDisk.positions['solver/step'].x).toBeGreaterThan(layoutDisk.positions['mesh/build_x'].x);

        // preservePinned keeps existing coordinates untouched
        layoutDisk.positions['solver/step'] = { x: 9999, y: 8888 };
        await fs.writeFile(path.join(tmpDir, 'slate', 'layout.json'), JSON.stringify(layoutDisk, null, 2), 'utf8');
        const pinnedRes = JSON.parse((await server.callTool('slate_auto_layout', { preservePinned: true })).content[0].text);
        expect(pinnedRes.preservedCount).toBe(3);
        expect(pinnedRes.positionedCount).toBe(0);
        const layoutAfterPin = JSON.parse(await fs.readFile(path.join(tmpDir, 'slate', 'layout.json'), 'utf8'));
        expect(layoutAfterPin.positions['solver/step']).toEqual({ x: 9999, y: 8888 });

        // --list-tools includes inputSchema
        let listOut = '';
        const listCode = await runSlateMcpCli(['--list-tools'], {
            stdout: s => { listOut += s; },
            stderr: () => {},
            cwd: tmpDir,
        });
        expect(listCode).toBe(0);
        const tools = JSON.parse(listOut);
        const autoLayoutTool = tools.find((t: any) => t.name === 'slate_auto_layout');
        expect(autoLayoutTool?.inputSchema?.properties?.preservePinned?.type).toBe('boolean');
    });

    it('F-010a Phase A (#92): slate_export_contract_tests deterministically exports cases and guards hand-written files', async () => {
        await server.callTool('slate_define_stub', {
            module: 'math_ops',
            name: 'clamp',
            signature: 'def clamp(x: int, lo: int, hi: int) -> int',
            intent: 'Clamp x to [lo, hi]',
            contract: 'Returns lo <= y <= hi',
            cases: [
                { inputs: { x: 5, lo: 0, hi: 3 }, expected: 3 },
                { inputs: { x: -2, lo: 0, hi: 3 }, expected: 0 },
            ],
        });

        const exported = await exportContractTests({ workspaceRoot: tmpDir, outDir: 'tests' });
        expect(exported.ok).toBe(true);
        expect(exported.writtenFiles).toEqual(['test_math_ops_contract.py']);
        const pyText = await fs.readFile(path.join(tmpDir, 'tests', 'test_math_ops_contract.py'), 'utf8');
        expect(pyText).toContain('# Generated by Slate — do not edit by hand.');
        expect(pyText).toContain('from math_ops import clamp');
        expect(pyText).toContain('assert clamp(x=5, lo=0, hi=3) == 3');

        // Second export skips byte-identical file
        const second = await exportContractTests({ workspaceRoot: tmpDir, outDir: 'tests' });
        expect(second.ok).toBe(true);
        expect(second.writtenFiles).toEqual([]);
        expect(second.skippedUnchangedFiles).toEqual(['test_math_ops_contract.py']);

        // Refuses to overwrite a hand-written test file lacking Slate header
        await fs.writeFile(path.join(tmpDir, 'tests', 'test_math_ops_contract.py'), 'def test_handwritten():\n    assert True\n', 'utf8');
        const blocked = await exportContractTests({ workspaceRoot: tmpDir, outDir: 'tests' });
        expect(blocked.ok).toBe(false);
        expect(blocked.diagnostics[0].message).toContain('Refusing to overwrite existing non-generated test file');
    });

    it('F-010a Phase B (#92): slate_forge_tests sends ONLY stub spec (never impl body) and writes Slate-headed blind pytest file', async () => {
        const SECRET_BODY_SENTINEL = 'MAGIC_INTERNAL_SECRET_IMPLEMENTATION_TOKEN_991';
        await fs.mkdir(path.join(tmpDir, 'slate', 'nodes', 'physics'), { recursive: true });
        await fs.writeFile(
            path.join(tmpDir, 'slate', 'nodes', 'physics', 'energy.json'),
            JSON.stringify({
                slate: 3,
                name: 'energy',
                intent: 'Compute kinetic energy 0.5 * m * v**2',
                contract: 'Raises ValueError if m < 0',
                cases: [{ inputs: { m: 2.0, v: 3.0 }, expected: 9.0, approx: true }],
                code: [
                    'def energy(m: float, v: float) -> float:',
                    `    # ${SECRET_BODY_SENTINEL}`,
                    '    if m < 0:',
                    '        raise ValueError("negative mass")',
                    '    return 0.5 * m * v * v',
                ],
            }, null, 2),
            'utf8',
        );

        const promptPreview = buildBlindTestPrompt({
            nodeId: 'physics/energy',
            moduleName: 'physics',
            signature: 'def energy(m: float, v: float) -> float',
            intent: 'Compute kinetic energy',
            contract: 'Raises ValueError if m < 0',
        });
        expect(promptPreview).not.toContain(SECRET_BODY_SENTINEL);

        const blindSrv = await startFakeJsonServer(() => ({
            payload: {
                choices: [{
                    finish_reason: 'stop',
                    message: {
                        content: [
                            '```python',
                            'def test_energy_zero_velocity():',
                            '    assert energy(5.0, 0.0) == pytest.approx(0.0)',
                            '',
                            'def test_energy_negative_mass_raises():',
                            '    with pytest.raises(ValueError):',
                            '        energy(-1.0, 2.0)',
                            '```',
                        ].join('\n'),
                    },
                }],
            },
        }));
        try {
            const forged = await forgeBlindTests({
                workspaceRoot: tmpDir,
                nodeIds: ['physics/energy'],
                outDir: 'tests',
                isTrusted: true,
                llmOverride: { provider: 'openai-compatible', endpoint: blindSrv.url, model: 'blind-test-model' },
            });
            expect(forged.ok).toBe(true);
            expect(forged.forgedCount).toBe(1);
            expect(forged.writtenFiles).toEqual(['test_physics_blind.py']);
            expect(forged.model).toBe('blind-test-model');

            // Verify the LLM NEVER received the implementation body!
            expect(blindSrv.requests).toHaveLength(1);
            const sentPayloadStr = JSON.stringify(blindSrv.requests[0].body);
            expect(sentPayloadStr).not.toContain(SECRET_BODY_SENTINEL);
            expect(sentPayloadStr).not.toContain('0.5 * m * v * v');
            expect(sentPayloadStr).toContain('def energy(m: float, v: float) -> float');

            const written = await fs.readFile(path.join(tmpDir, 'tests', 'test_physics_blind.py'), 'utf8');
            expect(written).toContain('# Generated by Slate — do not edit by hand.');
            expect(written).toContain('from physics import energy');
            expect(written).toContain('def test_energy_negative_mass_raises():');
        } finally {
            await blindSrv.close();
        }
    });

    it('Greptile regressions: root module naming, scoped compile by nodeId, collision-free test paths, sibling preservation, duplicate blind test namespacing, and class frame header clearance', async () => {
        // 1. Root-level node uses projectModuleName(config.name) = "friction_proj" and exact stamp matching does NOT pull in `increment/helper`
        await fs.writeFile(
            path.join(tmpDir, 'slate', 'nodes', 'inc.json'),
            JSON.stringify({
                slate: 3, name: 'inc', intent: 'Increment', contract: 'x + 1',
                cases: [{ inputs: { x: 1 }, expected: 2 }],
                code: ['def inc(x: int) -> int:', '    return x + 1'],
            }, null, 2),
            'utf8',
        );
        await fs.mkdir(path.join(tmpDir, 'slate', 'nodes', 'increment'), { recursive: true });
        await fs.writeFile(
            path.join(tmpDir, 'slate', 'nodes', 'increment', 'helper.json'),
            JSON.stringify({
                slate: 3, name: 'helper', intent: 'Unrelated helper', contract: 'x + 2',
                code: ['def helper(x: int) -> int:', '    return x + 2'],
            }, null, 2),
            'utf8',
        );
        const scopedRoot = JSON.parse((await server.callTool('slate_compile', { nodeIds: ['inc'] })).content[0].text);
        expect(scopedRoot.ok).toBe(true);
        expect(scopedRoot.writtenFiles).toEqual(['friction_proj.py']);
        expect(scopedRoot.writtenFiles).not.toContain('increment.py');

        const rootExport = await exportContractTests({ workspaceRoot: tmpDir, nodeIds: ['inc'], outDir: 'tests' });
        expect(rootExport.ok).toBe(true);
        expect(rootExport.writtenFiles).toEqual(['test_friction_proj_contract.py']);
        const rootTestText = await fs.readFile(path.join(tmpDir, 'tests', 'test_friction_proj_contract.py'), 'utf8');
        expect(rootTestText).toContain('from friction_proj import inc');

        // 2. Distinct modules mesh.build vs mesh_build and a.mesh vs b.mesh produce unique flat pytest basenames
        await server.callTool('slate_define_stub', {
            stubs: [
                { module: 'mesh/build', name: 'fn_a', signature: 'def fn_a(x: int) -> int', intent: 'A', cases: [{ inputs: { x: 1 }, expected: 1 }] },
                { module: 'mesh_build', name: 'fn_b', signature: 'def fn_b(x: int) -> int', intent: 'B', cases: [{ inputs: { x: 2 }, expected: 2 }] },
                { module: 'a/mesh', name: 'fn_c', signature: 'def fn_c(x: int) -> int', intent: 'C', cases: [{ inputs: { x: 3 }, expected: 3 }] },
                { module: 'b/mesh', name: 'fn_d', signature: 'def fn_d(x: int) -> int', intent: 'D', cases: [{ inputs: { x: 4 }, expected: 4 }] },
            ],
        });
        const distExport = await exportContractTests({ workspaceRoot: tmpDir, modules: ['mesh/build', 'mesh_build', 'a/mesh', 'b/mesh'], outDir: 'tests' });
        expect(distExport.ok).toBe(true);
        expect(distExport.writtenFiles).toEqual([
            'test_a__mesh_contract.py',
            'test_b__mesh_contract.py',
            'test_mesh__build_contract.py',
            'test_mesh_build_contract.py',
        ]);

        // 3. Scoped exportContractTests by single nodeId rebuilds complete affected module (preserves sibling round_val)
        await server.callTool('slate_define_stub', {
            stubs: [
                { module: 'math_ops', name: 'clamp', signature: 'def clamp(x: int) -> int', intent: 'Clamp', cases: [{ inputs: { x: 1 }, expected: 1 }] },
                { module: 'math_ops', name: 'round_val', signature: 'def round_val(x: int) -> int', intent: 'Round', cases: [{ inputs: { x: 2 }, expected: 2 }] },
            ],
        });
        await exportContractTests({ workspaceRoot: tmpDir, modules: ['math_ops'], outDir: 'tests' });
        const singleNodeExport = await exportContractTests({ workspaceRoot: tmpDir, nodeIds: ['math_ops/clamp'], outDir: 'tests' });
        expect(singleNodeExport.ok).toBe(true);
        const mathContract = await fs.readFile(path.join(tmpDir, 'tests', 'test_math_ops_contract.py'), 'utf8');
        expect(mathContract).toContain('test_structured_cases_clamp');
        expect(mathContract).toContain('test_structured_cases_round_val');

        // 4. Blind test-forge namespaces duplicate test names, rejects duplicate shared helpers without modifying disk, and drops deleted nodes on regen
        const dupeSrv = await startFakeJsonServer(() => ({
            payload: {
                choices: [{
                    finish_reason: 'stop',
                    message: { content: 'def test_invalid_input():\n    assert True\n' },
                }],
            },
        }));
        const helperCollisionSrv = await startFakeJsonServer(() => ({
            payload: {
                choices: [{
                    finish_reason: 'stop',
                    message: { content: 'def _shared_helper():\n    return 1\n\ndef test_ok():\n    assert _shared_helper() == 1\n' },
                }],
            },
        }));
        try {
            const blindBoth = await forgeBlindTests({
                workspaceRoot: tmpDir,
                modules: ['math_ops'],
                outDir: 'tests',
                isTrusted: true,
                llmOverride: { provider: 'openai-compatible', endpoint: dupeSrv.url, model: 'm' },
            });
            expect(blindBoth.ok).toBe(true);
            const blindText = await fs.readFile(path.join(tmpDir, 'tests', 'test_math_ops_blind.py'), 'utf8');
            expect(blindText).toContain('def test_clamp_invalid_input():');
            expect(blindText).toContain('def test_round_val_invalid_input():');

            // Duplicate shared helper across siblings is rejected and leaves existing file untouched
            const helperCollision = await forgeBlindTests({
                workspaceRoot: tmpDir,
                modules: ['math_ops'],
                outDir: 'tests',
                isTrusted: true,
                llmOverride: { provider: 'openai-compatible', endpoint: helperCollisionSrv.url, model: 'm' },
            });
            expect(helperCollision.ok).toBe(false);
            expect(helperCollision.diagnostics.some(d => d.message.includes('Duplicate top-level definition(s) [_shared_helper]'))).toBe(true);
            const unchangedAfterCollision = await fs.readFile(path.join(tmpDir, 'tests', 'test_math_ops_blind.py'), 'utf8');
            expect(unchangedAfterCollision).toBe(blindText);

            // Regenerating only clamp preserves round_val block while round_val still exists
            const blindOne = await forgeBlindTests({
                workspaceRoot: tmpDir,
                nodeIds: ['math_ops/clamp'],
                outDir: 'tests',
                isTrusted: true,
                llmOverride: { provider: 'openai-compatible', endpoint: dupeSrv.url, model: 'm' },
            });
            expect(blindOne.ok).toBe(true);
            const blindAfterOne = await fs.readFile(path.join(tmpDir, 'tests', 'test_math_ops_blind.py'), 'utf8');
            expect(blindAfterOne).toContain('def test_clamp_invalid_input():');
            expect(blindAfterOne).toContain('def test_round_val_invalid_input():');

            // Deleting round_val and regenerating math_ops drops round_val block and stale import
            await fs.unlink(path.join(tmpDir, 'slate', 'nodes', 'math_ops', 'round_val.json'));
            const blindAfterDelete = await forgeBlindTests({
                workspaceRoot: tmpDir,
                modules: ['math_ops'],
                outDir: 'tests',
                isTrusted: true,
                llmOverride: { provider: 'openai-compatible', endpoint: dupeSrv.url, model: 'm' },
            });
            expect(blindAfterDelete.ok).toBe(true);
            const blindClean = await fs.readFile(path.join(tmpDir, 'tests', 'test_math_ops_blind.py'), 'utf8');
            expect(blindClean).toContain('from math_ops import clamp');
            expect(blindClean).not.toContain('round_val');
        } finally {
            await dupeSrv.close();
            await helperCollisionSrv.close();
        }

        // 5. Class frame auto-layout clears dynamic header (84 + decorators + fields + intent) and uses 148px row pitch
        await server.callTool('slate_define_class', {
            name: 'models/Grid',
            signature: 'class Grid',
            intent: '2D structured grid',
            decorators: ['@dataclass'],
            fields: ['nx: int', 'ny: int'],
        });
        await server.callTool('slate_define_stub', {
            stubs: [
                { name: 'models/Grid/m1', signature: 'def m1(self) -> int', intent: 'M1', classOwner: 'models/Grid' },
                { name: 'models/Grid/m2', signature: 'def m2(self) -> int', intent: 'M2', classOwner: 'models/Grid' },
            ],
        });
        await server.callTool('slate_auto_layout', {});
        const layout = JSON.parse(await fs.readFile(path.join(tmpDir, 'slate', 'layout.json'), 'utf8'));
        // Expected header: 84 + 22 (decorator) + (2*20 + 22) (fields) + 26 (intent) = 194
        expect(layout.positions['models/Grid/m1'].y).toBe(194);
        expect(layout.positions['models/Grid/m2'].y - layout.positions['models/Grid/m1'].y).toBe(148);
    });

    it('Greptile round-3 regressions: nodeIds with spaces in scoped compile and blind-test rejection paths (syntax, forbidden slate.* import, target redefinition)', async () => {
        // 1. Node ID with space in scoped compile
        await fs.writeFile(
            path.join(tmpDir, 'slate', 'nodes', 'add numbers.json'),
            JSON.stringify({
                slate: 3, name: 'add_numbers', intent: 'Add two ints', contract: 'a + b',
                code: ['def add_numbers(a: int, b: int) -> int:', '    return a + b'],
            }, null, 2),
            'utf8',
        );
        const spacedCompile = JSON.parse((await server.callTool('slate_compile', { nodeIds: ['add numbers'] })).content[0].text);
        expect(spacedCompile.ok).toBe(true);
        expect(spacedCompile.writtenFiles).toContain('friction_proj.py');

        // 2. Blind-test rejection paths: syntax error, forbidden slate.* import, and target redefinition
        await server.callTool('slate_define_stub', {
            module: 'guards',
            name: 'compute',
            signature: 'def compute(x: int) -> int',
            intent: 'Compute value',
            contract: 'Returns int',
        });

        const rejectionCases: Array<{ label: string; content: string; expectedReason: string }> = [
            { label: 'syntax error', content: 'def test_broken(:\n    pass\n', expectedReason: 'syntax errors' },
            { label: 'forbidden slate import', content: 'from slate.nodes import compute\ndef test_imp():\n    assert compute(1) == 1\n', expectedReason: 'Forbidden internal import' },
            { label: 'target redefinition', content: 'def compute(x: int) -> int:\n    return x\ndef test_redef():\n    assert compute(1) == 1\n', expectedReason: 'must not redefine target' },
        ];

        for (const tc of rejectionCases) {
            const badSrv = await startFakeJsonServer(() => ({
                payload: {
                    choices: [{
                        finish_reason: 'stop',
                        message: { content: tc.content },
                    }],
                },
            }));
            try {
                const res = await forgeBlindTests({
                    workspaceRoot: tmpDir,
                    nodeIds: ['guards/compute'],
                    outDir: 'tests',
                    isTrusted: true,
                    llmOverride: { provider: 'openai-compatible', endpoint: badSrv.url, model: 'm' },
                });
                expect(res.ok, tc.label).toBe(false);
                expect(res.failedCount, tc.label).toBe(1);
                expect(res.results[0].reason, tc.label).toContain(tc.expectedReason);
                expect(res.writtenFiles, tc.label).toEqual([]);
            } finally {
                await badSrv.close();
            }
        }
    });
});
