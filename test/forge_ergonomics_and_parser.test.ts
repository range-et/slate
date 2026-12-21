import * as fs from 'fs/promises';
import { createServer, type Server } from 'node:http';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    batchForgeWorkspace,
    partitionTargetsIntoWaves,
} from '../vscode-extension/src/batch_forge';
import {
    buildForgePacket,
    FORGE_INPUT_BUDGET_TOKENS,
    JPL60_MAX_LINES,
    UNIT_CHECK_MAX_LINES,
    validateForgeCandidate,
} from '../vscode-extension/src/generation';
import { resolveLlmConfig } from '../vscode-extension/src/llama_transport';
import { readNodeFromDisk } from '../vscode-extension/src/node_storage';
import {
    mapNormalizedOffset,
    normalizeTrailingDotFloats,
    parseModule,
} from '../vscode-extension/src/python_adapter';
import {
    indexNode,
    nodeFromSignature,
    parseNode,
    serializeNode,
    validateNodeStub,
    validateStubBody,
    type SlateNode,
} from '../vscode-extension/src/slate_folder';

function makeStubNode(
    name: string,
    signature: string,
    intent: string,
    cases?: unknown[],
    overrides?: Partial<SlateNode>,
): SlateNode {
    return {
        name,
        intent,
        contract: 'Follow exact parameter and return types.',
        context: [],
        cases,
        examples: [],
        describedBy: 'human',
        locked: false,
        imports: [],
        uses: [],
        code: [`${signature}:`, '    raise NotImplementedError'],
        extra: {},
        ...overrides,
    };
}

async function writeProject(
    root: string,
    configExtra: Record<string, unknown>,
    nodes: Record<string, SlateNode>,
): Promise<void> {
    await fs.mkdir(path.join(root, 'slate', 'nodes'), { recursive: true });
    await fs.writeFile(
        path.join(root, 'slate', 'slate.json'),
        JSON.stringify({ slate: 3, name: 'ergonomics_demo', language: 'python', ...configExtra }, null, 2),
        'utf8',
    );
    for (const [id, node] of Object.entries(nodes)) {
        const dest = path.join(root, 'slate', 'nodes', `${id}.json`);
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.writeFile(dest, serializeNode(node), 'utf8');
    }
}

async function startCustomSseServer(
    handler: (
        body: { model?: string; messages?: Array<{ role: string; content: string }> },
    ) => Promise<string> | string,
): Promise<{ url: string; close(): Promise<void> }> {
    const server: Server = createServer((req, res) => {
        if (req.method === 'GET' && req.url === '/v1/models') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ data: [{ id: 'tiny-local' }] }));
            return;
        }
        if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
            res.writeHead(404).end();
            return;
        }
        let raw = '';
        req.setEncoding('utf8');
        req.on('data', chunk => { raw += chunk; });
        req.on('end', async () => {
            try {
                const parsed = JSON.parse(raw);
                const text = await handler(parsed);
                res.writeHead(200, {
                    'content-type': 'text/event-stream',
                    'cache-control': 'no-cache',
                    connection: 'keep-alive',
                });
                res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
                res.end('data: [DONE]\n\n');
            } catch (error) {
                res.writeHead(500, { 'content-type': 'text/plain' });
                res.end(error instanceof Error ? error.message : String(error));
            }
        });
    });
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Server failed to bind');
    return {
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((resolve, reject) => {
            server.close(err => (err ? reject(err) : resolve()));
            server.closeAllConnections();
        }),
    };
}

describe('Issue #64: parser & stub validation fixes', () => {
    it('normalizes trailing-dot Python floats outside strings/comments and maps ranges back accurately (F-02, F-59)', () => {
        const sample = [
            'def fn(rtol: float = 0.) -> list[float]:',
            '    # comment with 1. and 2.',
            '    s = "string 0. and 10."',
            '    t = """triple 1_000."""',
            '    r = rf\'raw 2.\'',
            '    val = [1., 0., 10., 1_000., 1.e5]',
            '    _el = ...',
            '    return val',
            '',
        ].join('\n');

        const norm = normalizeTrailingDotFloats(sample);
        expect(norm.text).toContain('rtol: float = 0.0');
        expect(norm.text).toContain('[1.0, 0.0, 10.0, 1_000.0, 1.e5]');
        expect(norm.text).toContain('# comment with 1. and 2.');
        expect(norm.text).toContain('"string 0. and 10."');
        expect(norm.text).toContain('"""triple 1_000."""');
        expect(norm.text).toContain("rf'raw 2.'");
        expect(norm.text).toContain('_el = ...');

        // Exact offset mapping check on [1., 0.]
        const arrNorm = normalizeTrailingDotFloats('[1., 0.]');
        expect(arrNorm.text).toBe('[1.0, 0.0]');
        expect(arrNorm.insertedOffsets).toEqual([3, 8]);
        expect(mapNormalizedOffset(1, arrNorm.insertedOffsets)).toBe(1);
        expect(mapNormalizedOffset(4, arrNorm.insertedOffsets)).toBe(3);
        expect(mapNormalizedOffset(6, arrNorm.insertedOffsets)).toBe(5);
        expect(mapNormalizedOffset(9, arrNorm.insertedOffsets)).toBe(7);

        const parsed = parseModule(sample, 'sample.py', 'fn');
        expect(parsed.valid).toBe(true);
        expect(parsed.units).toHaveLength(1);
        expect(parsed.units[0].params?.[0]).toMatchObject({ name: 'rtol', annotation: 'float', default: '0.' });
        expect(parsed.units[0].ranges.name).toEqual({
            start: { line: 0, character: 4 },
            end: { line: 0, character: 6 },
        });
        expect(parsed.units[0].ranges.declaration.end.line).toBe(7);

        // Real syntax errors still fail cleanly
        const broken = parseModule('def broken(rtol: float = 0.:\n    return 1.\n', 'broken.py');
        expect(broken.valid).toBe(false);

        // Stub validation & nodeFromSignature accept trailing-dot float defaults
        const stubNode = nodeFromSignature('def step(rtol: float = 0.) -> float', 'Compute step');
        expect(validateNodeStub(stubNode).valid).toBe(true);
        expect(validateStubBody('def step(rtol: float = 0.) -> float', 'raise NotImplementedError').valid).toBe(true);
    });

    it('builds valid forge packets for 0-parameter Python functions (F-19)', () => {
        const zeroArg = indexNode('slate/nodes/main.json', JSON.stringify({
            slate: 3,
            name: 'main',
            intent: 'Return exit code zero',
            contract: 'Returns int 0',
            code: ['def main() -> int:', '    raise NotImplementedError'],
        }), 'python', 1);
        const snapshot = { revision: 1, projectName: 'zero_arg', documents: [zeroArg.document] };
        const sources = new Map([[zeroArg.document.path, zeroArg.code]]);
        const packet = buildForgePacket(snapshot, sources, 'main');
        expect(packet.targetId).toBe('main');
        expect(packet.prompt).toContain('def main() -> int:');
    });

    it('accepts decorated Python stubs with safe dotted/literal decorators while rejecting executable decorators and decorated class frames (F-12)', () => {
        const decoratedStub: SlateNode = makeStubNode('advance', 'def advance(self) -> None', 'Advance state', undefined, {
            classOwner: 'Sim',
            code: ['@torch.no_grad()', 'def advance(self) -> None:', '    raise NotImplementedError'],
        });
        expect(validateNodeStub(decoratedStub).valid).toBe(true);

        const literalArgDecoratorStub: SlateNode = makeStubNode('cached_step', 'def cached_step(x: int) -> int', 'Cached step', undefined, {
            code: ['@functools.lru_cache(maxsize=128)', '@route("/v1", methods=["GET"])', 'def cached_step(x: int) -> int:', '    raise NotImplementedError'],
        });
        expect(validateNodeStub(literalArgDecoratorStub).valid).toBe(true);

        const execArgDecorator: SlateNode = makeStubNode('evil', 'def evil() -> None', 'Unsafe decorator arg', undefined, {
            code: ['@register(__import__("os").system("echo x"))', 'def evil() -> None:', '    raise NotImplementedError'],
        });
        expect(validateNodeStub(execArgDecorator).valid).toBe(false);

        const lambdaDecorator: SlateNode = makeStubNode('evil_lambda', 'def evil_lambda() -> None', 'Unsafe lambda decorator', undefined, {
            code: ['@deco(lambda x: x)', 'def evil_lambda() -> None:', '    raise NotImplementedError'],
        });
        expect(validateNodeStub(lambdaDecorator).valid).toBe(false);

        const callCalleeDecorator: SlateNode = makeStubNode('evil_callee', 'def evil_callee() -> None', 'Unsafe call callee', undefined, {
            code: ['@get_deco()()', 'def evil_callee() -> None:', '    raise NotImplementedError'],
        });
        expect(validateNodeStub(callCalleeDecorator).valid).toBe(false);

        const varArgDecorator: SlateNode = makeStubNode('evil_var', 'def evil_var() -> None', 'Unsafe variable decorator arg', undefined, {
            code: ['@deco(CONFIG)', 'def evil_var() -> None:', '    raise NotImplementedError'],
        });
        expect(validateNodeStub(varArgDecorator).valid).toBe(false);

        const decoratedClass = makeStubNode('Sim', 'class Sim', 'Class', undefined, {
            code: ['@dataclass', 'class Sim:', '    pass'],
        });
        expect(validateNodeStub(decoratedClass).valid).toBe(false);
    });
});

describe('Issues #64/#65/#66: batch forge orchestration, budgets, and guardrails', () => {
    let tmpDir: string;
    let activeServer: { url: string; close(): Promise<void> } | undefined;

    beforeEach(async () => {
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slate-ergonomics-'));
    });

    afterEach(async () => {
        await activeServer?.close();
        activeServer = undefined;
        await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    it('skips intentionalNotImplemented and already-passed NotImplementedError stubs in allStubs discovery (F-07) and picks up decorated stubs (F-12)', async () => {
        const passedStub = makeStubNode('passed_stub', 'def passed_stub(self) -> None', 'Passed abstract stub', undefined, {
            code: ['def passed_stub(self) -> None:', '    raise NotImplementedError'],
        });
        const indexedPassed = indexNode('slate/nodes/passed_stub.json', serializeNode(passedStub), 'python', 1);
        passedStub.verification = {
            nodeId: 'passed_stub',
            state: 'passed',
            timestamp: 1,
            sourceHash: indexedPassed.document.sourceHash,
        };

        await writeProject(
            tmpDir,
            { llm: { provider: 'openai-compatible', model: 'tiny-local' } },
            {
                abstract_fn: makeStubNode('abstract_fn', 'def abstract_fn() -> None', 'Intentional abstract', undefined, {
                    extra: { intentionalNotImplemented: true },
                }),
                passed_stub: passedStub,
                advance: makeStubNode('advance', 'def advance() -> int', 'Return 1', undefined, {
                    code: ['@staticmethod', 'def advance() -> int:', '    raise NotImplementedError'],
                }),
            },
        );

        const forgedTargets: string[] = [];
        activeServer = await startCustomSseServer(body => {
            const prompt = String(body.messages?.[1]?.content ?? '');
            forgedTargets.push(prompt);
            return [
                '### Implementation',
                '```python',
                '@staticmethod',
                'def advance() -> int:',
                '    return 1',
                '```',
                '### Unit Check',
                '```python',
                'def test_advance():',
                '    assert advance() == 1',
                '```',
            ].join('\n');
        });

        const res = await batchForgeWorkspace({
            workspaceRoot: tmpDir,
            isTrusted: true,
            allStubs: true,
            verify: false,
            llmOverride: { endpoint: activeServer.url },
        });
        expect(res.ok, JSON.stringify(res)).toBe(true);
        expect(res.total).toBe(1);
        expect(res.results.map(r => r.nodeId)).toEqual(['advance']);
        expect(forgedTargets).toHaveLength(1);
    });

    it('clamps llm.inputBudgetTokens, scales retryFeedback retention, and handles concurrent same-wave writes (F-01, F-10)', async () => {
        const resolved = resolveLlmConfig(
            { provider: 'llama.cpp', contextWindow: 4096, outputTokens: 1024, inputBudgetTokens: 99999 },
            undefined,
            {},
        );
        expect(resolved.inputBudgetTokens).toBe(4096 - 1024);

        await writeProject(
            tmpDir,
            {
                llm: {
                    provider: 'openai-compatible',
                    model: 'tiny-local',
                    contextWindow: 4096,
                    outputTokens: 1024,
                    inputBudgetTokens: 1800,
                    concurrency: 2,
                },
            },
            {
                peer_a: makeStubNode('peer_a', 'def peer_a(x: int) -> int', 'Add 1', undefined, { context: ['peer_b'] }),
                peer_b: makeStubNode('peer_b', 'def peer_b(x: int) -> int', 'Add 2', undefined, { context: ['peer_a'] }),
            },
        );

        let attemptA = 0;
        const promptsA: string[] = [];
        const longFeedbackDetail = `AssertionError: mismatch_${'z'.repeat(900)}`;
        activeServer = await startCustomSseServer(async body => {
            const prompt = String(body.messages?.[1]?.content ?? '');
            if (prompt.includes('### Target stub: peer_a')) {
                promptsA.push(prompt);
                attemptA += 1;
                if (attemptA === 1) {
                    return '### Implementation\n```python\ndef peer_a(x: int) -> int:\n    return x\n```\n### Unit Check\n```python\ndef test_peer_a():\n    assert peer_a(1) == 2\n```';
                }
                return '### Implementation\n```python\ndef peer_a(x: int) -> int:\n    return x + 1\n```\n### Unit Check\n```python\ndef test_peer_a():\n    assert peer_a(1) == 2\n```';
            }
            return '### Implementation\n```python\ndef peer_b(x: int) -> int:\n    return x + 2\n```\n### Unit Check\n```python\ndef test_peer_b():\n    assert peer_b(1) == 3\n```';
        });

        const exec = vi.fn(async (_cmd: string, args: string[], cwd: string) => {
            if (args.includes('mutmut')) return { code: 1, stdout: '', stderr: 'not installed' };
            if (cwd.includes('peer_a') && attemptA === 1) {
                return { code: 1, stdout: '', stderr: longFeedbackDetail };
            }
            return { code: 0, stdout: '1 passed', stderr: '' };
        });

        const res = await batchForgeWorkspace({
            workspaceRoot: tmpDir,
            isTrusted: true,
            allStubs: true,
            maxRevisions: 2,
            llmOverride: { endpoint: activeServer.url },
            executeCommand: exec,
        });
        expect(res.ok, JSON.stringify(res)).toBe(true);
        expect(res.forgedCount).toBe(2);
        // Expanded inputBudgetTokens (1800) retains >600 chars of retry feedback
        expect(promptsA[1]).toContain('z'.repeat(700));
    });

    it('passes stubified skeleton in prompt when overwrite=true while keeping disk-hash check on real file (F-33)', async () => {
        const longBody = Array.from({ length: 45 }, (_, i) => `    v_${i} = x + ${i}`);
        await writeProject(
            tmpDir,
            { llm: { provider: 'openai-compatible', model: 'tiny-local' } },
            {
                retarget: makeStubNode('retarget', 'def retarget(x: int) -> int', 'Return x * 2', undefined, {
                    code: ['def retarget(x: int) -> int:', ...longBody, '    return v_0'],
                }),
            },
        );

        let seenPrompt = '';
        activeServer = await startCustomSseServer(body => {
            seenPrompt = String(body.messages?.[1]?.content ?? '');
            return '### Implementation\n```python\ndef retarget(x: int) -> int:\n    return x * 2\n```\n### Unit Check\n```python\ndef test_retarget():\n    assert retarget(3) == 6\n```';
        });

        const res = await batchForgeWorkspace({
            workspaceRoot: tmpDir,
            isTrusted: true,
            nodeIds: ['retarget'],
            overwrite: true,
            verify: false,
            llmOverride: { endpoint: activeServer.url },
        });
        expect(res.ok, JSON.stringify(res)).toBe(true);
        expect(seenPrompt).toContain('raise NotImplementedError');
        expect(seenPrompt).not.toContain('v_44');
        expect(Math.ceil(seenPrompt.length / 4)).toBeLessThanOrEqual(FORGE_INPUT_BUDGET_TOKENS);
    });

    it('orders intra-class dependencies cleanly and does not block independent siblings when __init__ fails (F-18, F-30, F-53)', async () => {
        const frame: SlateNode = {
            name: 'Solver',
            kind: 'class',
            intent: 'Stateful solver',
            contract: 'Holds state',
            context: [],
            examples: [],
            describedBy: 'human',
            locked: false,
            imports: [],
            uses: [],
            code: ['class Solver:', '    pass'],
            extra: {},
        };
        const eqStub = makeStubNode('_equilibrium', 'def _equilibrium(self, x: int) -> int', 'Equilibrium helper', undefined, {
            classOwner: 'Solver',
        });
        const initStub = makeStubNode('__init__', 'def __init__(self, x: int) -> None', 'Initialize using _equilibrium', undefined, {
            classOwner: 'Solver',
            context: ['Solver/_equilibrium'],
        });
        const advanceStub = makeStubNode('advance', 'def advance(self) -> int', 'Advance step', undefined, {
            classOwner: 'Solver',
        });
        const diagStub = makeStubNode('diagnostics', 'def diagnostics(self) -> int', 'Report diagnostics after advance', undefined, {
            classOwner: 'Solver',
            context: ['Solver/advance'],
        });
        const resetStub = makeStubNode('reset', 'def reset(self) -> None', 'Reset state', undefined, {
            classOwner: 'Solver',
        });
        const nativeStub = makeStubNode('native_available', 'def native_available() -> bool', 'Check native', undefined, {
            classOwner: 'Solver',
            code: ['@staticmethod', 'def native_available() -> bool:', '    raise NotImplementedError'],
        });

        const waves = partitionTargetsIntoWaves([
            { target: { nodeId: 'Solver/__init__', node: initStub } },
            { target: { nodeId: 'Solver/_equilibrium', node: eqStub } },
            { target: { nodeId: 'Solver/advance', node: advanceStub } },
            { target: { nodeId: 'Solver/diagnostics', node: diagStub } },
            { target: { nodeId: 'Solver/reset', node: resetStub } },
            { target: { nodeId: 'Solver/native_available', node: nativeStub } },
        ]);
        const waveIds = waves.map(w => w.map(i => i.target.nodeId));
        // _equilibrium is in wave 0; __init__ waits for _equilibrium in wave 1;
        // advance/reset/native_available wait for __init__ in wave 2; diagnostics waits for advance in wave 3.
        expect(waveIds).toEqual([
            ['Solver/_equilibrium'],
            ['Solver/__init__'],
            ['Solver/advance', 'Solver/native_available', 'Solver/reset'],
            ['Solver/diagnostics'],
        ]);

        // Now verify failed __init__ does NOT block independent siblings reset / native_available
        await writeProject(
            tmpDir,
            { llm: { provider: 'openai-compatible', model: 'tiny-local' } },
            {
                Solver: frame,
                'Solver/__init__': makeStubNode('__init__', 'def __init__(self, x: int) -> None', 'Init', undefined, {
                    classOwner: 'Solver',
                }),
                'Solver/reset': resetStub,
                'Solver/native_available': nativeStub,
            },
        );

        activeServer = await startCustomSseServer(body => {
            const prompt = String(body.messages?.[1]?.content ?? '');
            if (prompt.includes('### Target stub: __init__')) {
                return 'not valid python';
            }
            if (prompt.includes('### Target stub: reset')) {
                return '### Implementation\n```python\ndef reset(self) -> None:\n    self.x = 0\n```';
            }
            return '### Implementation\n```python\n@staticmethod\ndef native_available() -> bool:\n    return True\n```';
        });

        const res = await batchForgeWorkspace({
            workspaceRoot: tmpDir,
            isTrusted: true,
            allStubs: true,
            maxRevisions: 1,
            verify: false,
            llmOverride: { endpoint: activeServer.url },
        });
        expect(res.failedCount).toBe(1);
        expect(res.skippedCount).toBe(0);
        expect(res.forgedCount).toBe(2);
        expect(res.results.find(r => r.nodeId === 'Solver/reset')?.status).toBe('forged');
        expect(res.results.find(r => r.nodeId === 'Solver/native_available')?.status).toBe('forged');
    });

    it('prioritizes explicit context over uses-only neighbors, preserves pre-authored node.check, includes _prelude constants, catches uses shadowing, and allows <=180-line checks (F-03, F-05, F-13, F-16, F-21, F-38, F-58)', async () => {
        // F-58: explicit context retains contract while uses-only drops contract / demotes to signature-only
        const ctxNode = indexNode('slate/nodes/ctx_helper.json', JSON.stringify({
            slate: 3, name: 'ctx_helper', intent: 'Primary helper', contract: 'CRITICAL_CONTRACT_MARKER',
            code: ['def ctx_helper(x: int) -> int:', '    return x'],
        }), 'python', 1);
        const usesNodes = [1, 2, 3, 4].map(i => indexNode(`slate/nodes/use_${i}.json`, JSON.stringify({
            slate: 3, name: `use_${i}`, intent: `Auxiliary compiler reference ${i} `.repeat(4),
            contract: `USES_CONTRACT_${i} `.repeat(8),
            code: [`def use_${i}(x: int) -> int:`, '    return x'],
        }), 'python', 1));
        const preludeNode = indexNode('slate/nodes/_prelude.json', JSON.stringify({
            slate: 3, name: '_prelude', kind: 'prelude',
            code: ['CASES = [1, 2, 3]', 'FACES = 6'],
        }), 'python', 1);
        const targetNode = indexNode('slate/nodes/compose.json', JSON.stringify({
            slate: 3, name: 'compose', intent: 'Combine ctx_helper and _prelude',
            contract: 'Returns int',
            context: ['ctx_helper', '_prelude'],
            uses: usesNodes.map(u => u.document.units[0].id),
            code: ['def compose(x: int) -> int:', '    raise NotImplementedError'],
        }), 'python', 1);

        const snapshot = {
            revision: 1,
            projectName: 'ctx_vs_uses',
            documents: [ctxNode.document, preludeNode.document, ...usesNodes.map(u => u.document), targetNode.document],
        };
        const sources = new Map([
            [ctxNode.document.path, ctxNode.code],
            [preludeNode.document.path, preludeNode.code],
            ...usesNodes.map(u => [u.document.path, u.code] as const),
            [targetNode.document.path, targetNode.code],
        ]);
        const packet = buildForgePacket(snapshot, sources, 'compose');
        expect(packet.estimatedInputTokens).toBeLessThanOrEqual(FORGE_INPUT_BUDGET_TOKENS);
        expect(packet.prompt).toContain('CRITICAL_CONTRACT_MARKER');
        expect(packet.prompt).not.toContain('USES_CONTRACT_1');
        // F-16: _prelude bindings visible in forge packet
        expect(packet.prompt).toContain('CASES = [1, 2, 3]');
        expect(packet.prompt).toContain('FACES = 6');

        // F-05: nested def shadowing a `uses` node is rejected even when `context` is empty
        const usesOnlyTarget = indexNode('slate/nodes/caller.json', JSON.stringify({
            slate: 3, name: 'caller', intent: 'Call helper_u',
            context: [],
            uses: ['sub/helper_u'],
            code: ['def caller(x: int) -> int:', '    raise NotImplementedError'],
        }), 'python', 1);
        const shadowRes = validateForgeCandidate(usesOnlyTarget.document.units[0], {
            implementation: 'def caller(x: int) -> int:\n    def helper_u(y: int) -> int:\n        return y\n    return helper_u(x)',
        });
        expect(shadowRes.valid).toBe(false);
        expect(shadowRes.diagnostics.some(d => d.includes('helper_u') && d.includes('redefining them locally'))).toBe(true);

        // F-13, F-21, F-38: 75-line unit check passes while 61-line implementation fails JPL-60
        expect(JPL60_MAX_LINES).toBe(60);
        expect(UNIT_CHECK_MAX_LINES).toBe(180);
        const check75 = ['def test_caller():', ...Array.from({ length: 73 }, (_, i) => `    v_${i} = ${i}`), '    assert caller(1) == 1'].join('\n');
        expect(validateForgeCandidate(usesOnlyTarget.document.units[0], {
            implementation: 'def caller(x: int) -> int:\n    return x',
            check: check75,
        }).valid).toBe(true);
        const impl61 = ['def caller(x: int) -> int:', ...Array.from({ length: 59 }, (_, i) => `    v_${i} = ${i}`), '    return x'].join('\n');
        expect(validateForgeCandidate(usesOnlyTarget.document.units[0], {
            implementation: impl61,
        }).valid).toBe(false);
        const check181 = ['def test_caller():', ...Array.from({ length: 179 }, (_, i) => `    v_${i} = ${i}`), '    assert caller(1) == 1'].join('\n');
        const overCheck = validateForgeCandidate(usesOnlyTarget.document.units[0], {
            implementation: 'def caller(x: int) -> int:\n    return x',
            check: check181,
        });
        expect(overCheck.valid).toBe(false);
        expect(overCheck.diagnostics.some(d => d.includes('180 lines'))).toBe(true);

        // F-03: pre-authored node.check on a stub is preserved during batchForgeWorkspace (verification & write)
        const preCheck = ['def test_preauthored():', '    assert guarded(5) == 10'];
        await writeProject(
            tmpDir,
            {
                llm: { provider: 'openai-compatible', model: 'tiny-local' },
                verification: { validateCall: 'lax' },
            },
            {
                guarded: makeStubNode('guarded', 'def guarded(x: int) -> int', 'Double x', undefined, {
                    check: preCheck,
                }),
            },
        );
        activeServer = await startCustomSseServer(() => [
            '### Implementation',
            '```python',
            'def guarded(x: int) -> int:',
            '    return x * 2',
            '```',
            '### Unit Check',
            '```python',
            'def test_guarded():',
            '    assert guarded(0) == 0',
            '```',
        ].join('\n'));

        const exec = vi.fn(async (_cmd: string, args: string[]) => {
            if (args.includes('mutmut')) return { code: 1, stdout: '', stderr: 'not installed' };
            return { code: 0, stdout: '1 passed', stderr: '' };
        });
        const forgeRes = await batchForgeWorkspace({
            workspaceRoot: tmpDir,
            isTrusted: true,
            allStubs: true,
            llmOverride: { endpoint: activeServer.url },
            executeCommand: exec,
        });
        expect(forgeRes.ok, JSON.stringify(forgeRes)).toBe(true);
        const guardedDisk = parseNode(await fs.readFile(path.join(tmpDir, 'slate', 'nodes', 'guarded.json'), 'utf8'));
        expect(guardedDisk.check).toEqual(preCheck);
    });

    it('writes forged stub cleanly when an implicit same-folder _prelude node exists without explicit context/uses', async () => {
        await writeProject(
            tmpDir,
            {
                llm: { provider: 'openai-compatible', model: 'tiny-local' },
            },
            {
                'app/_prelude': {
                    name: '_prelude',
                    kind: 'prelude',
                    intent: 'Shared module constants',
                    contract: 'Defines SCALE',
                    context: [],
                    examples: [],
                    describedBy: 'human',
                    locked: true,
                    imports: [],
                    uses: [],
                    code: ['SCALE = 2'],
                    extra: {},
                },
                'app/double_scaled': makeStubNode(
                    'double_scaled',
                    'def double_scaled(x: int) -> int',
                    'Multiply x by SCALE',
                    undefined,
                    {
                        contract: 'Return x * SCALE.',
                        context: [],
                        uses: [],
                    },
                ),
            },
        );

        activeServer = await startCustomSseServer(() => [
            '### Implementation',
            '```python',
            'def double_scaled(x: int) -> int:',
            '    return x * SCALE',
            '```',
            '### Unit Check',
            '```python',
            'def test_double_scaled():',
            '    assert double_scaled(3) == 6',
            '```',
        ].join('\n'));

        const exec = vi.fn(async (_cmd: string, args: string[]) => {
            if (args.includes('mutmut')) return { code: 1, stdout: '', stderr: 'not installed' };
            return { code: 0, stdout: '1 passed', stderr: '' };
        });

        const res = await batchForgeWorkspace({
            workspaceRoot: tmpDir,
            isTrusted: true,
            allStubs: true,
            write: true,
            verify: true,
            llmOverride: { endpoint: activeServer.url },
            executeCommand: exec,
        });

        expect(res.ok, JSON.stringify(res)).toBe(true);
        expect(res.forgedCount).toBe(1);
        expect(res.results).toHaveLength(1);
        expect(res.results[0].written).toBe(true);

        const writtenNode = (await readNodeFromDisk(tmpDir, 'app/double_scaled', 'python')).node;
        expect(writtenNode.code.join('\n')).toContain('return x * SCALE');
    });

    it('rejects dangerous builtin and dunder decorator callees while allowing safe decorators (#68)', () => {
        const dangerous = [
            '@exec("print(1)")',
            '@eval("1+1")',
            '@compile("x", "f", "exec")',
            '@open("/tmp/pwn", "w")',
            '@__import__("os")',
            '@getattr("a", "b")',
            '@setattr("a", "b", 1)',
            '@delattr("a", "b")',
            '@globals()',
            '@locals()',
            '@vars()',
            '@input("prompt")',
            '@breakpoint()',
            '@builtins.eval("1")',
            '@pandas.eval("1+1")',
            '@io.open("/tmp/pwn", "w")',
            '@site.os.system("id")',
            '@foo.__subclasses__()',
            '@pkg.obj.__globals__',
        ];
        for (const dec of dangerous) {
            const node = makeStubNode('bad_dec', 'def bad_dec(x: int) -> int', 'Test', undefined, {
                code: [dec, 'def bad_dec(x: int) -> int:', '    raise NotImplementedError'],
            });
            const check = validateNodeStub(node, 'python');
            expect(check.valid, `Expected ${dec} to be rejected`).toBe(false);
            expect(check.reason).toMatch(/Forbidden (?:builtin\/runtime|dunder) identifier/);
        }

        const safe = [
            '@staticmethod',
            '@classmethod',
            '@property',
            '@functools.lru_cache(maxsize=16)',
            '@dataclass(frozen=True)',
            '@torch.compile(mode="reduce-overhead")',
        ];
        for (const dec of safe) {
            const node = makeStubNode('ok_dec', 'def ok_dec(x: int) -> int', 'Test', undefined, {
                code: [dec, 'def ok_dec(x: int) -> int:', '    raise NotImplementedError'],
            });
            const check = validateNodeStub(node, 'python');
            expect(check.valid, `Expected ${dec} to be allowed: ${check.reason ?? ''}`).toBe(true);
        }
    });
});
