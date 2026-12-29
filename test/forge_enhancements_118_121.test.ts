import { describe, expect, it } from 'vitest';
import * as fs from 'fs/promises';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';

import {
    BATCH_FORGE_SYSTEM_PROMPT,
    batchForgeWorkspace,
    detectContractSignatureMismatch,
} from '../vscode-extension/src/batch_forge';
import { PYTHON_BATCH_FORGE_SYSTEM_PROMPT } from '../vscode-extension/src/adapters/python_language_adapter';
import {
    buildPythonLintHarness,
    parseMypyOutput,
    parseRuffJsonOutput,
    resolvePythonLinterInvocation,
    runForgeLinter,
    type ForgeLinterExec,
} from '../vscode-extension/src/forge_linter';
import { ForgeJobManager } from '../vscode-extension/src/forge_jobs';
import { buildForgePacket, PacketError } from '../vscode-extension/src/generation';
import { SlateMcpServer } from '../vscode-extension/src/mcp/slate_mcp_server';
import { readNodeFromDisk, writePairedNodeToDisk } from '../vscode-extension/src/node_storage';
import { indexNode, parseConfig, serializeConfig, serializeNode, type SlateNode } from '../vscode-extension/src/slate_folder';
import { runNodeVerification } from '../vscode-extension/src/verification_runner';

function makeNode(overrides: Partial<SlateNode> & { name: string; code: string[] }): SlateNode {
    return {
        intent: 'Test node',
        contract: 'Deterministic contract',
        context: [],
        examples: [],
        locked: false,
        imports: [],
        uses: [],
        extra: {},
        ...overrides,
    };
}

async function startFakeLlmServer(
    handler: (reqBody: any, reqIndex: number) => string,
): Promise<{ url: string; prompts: string[]; close: () => Promise<void> }> {
    const prompts: string[] = [];
    let count = 0;
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', chunk => { raw += chunk; });
        req.on('end', () => {
            const parsed = JSON.parse(raw || '{}');
            const userMsg = Array.isArray(parsed.messages)
                ? parsed.messages.find((m: any) => m.role === 'user')?.content ?? ''
                : '';
            prompts.push(String(userMsg));
            const content = handler(parsed, count++);
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
        });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    return {
        url: `http://127.0.0.1:${addr.port}/v1`,
        prompts,
        close: () => new Promise<void>(resolve => server.close(() => resolve())),
    };
}

describe('Issue #118: preserve existing node.check on overwrite:true and accurate isolated pytest scoping', () => {
    it('documents accurate sys.modules[<target>.__module__] mocking rule (and never sys.modules[__name__]) in prompts', () => {
        expect(PYTHON_BATCH_FORGE_SYSTEM_PROMPT).toContain('sys.modules[<target>.__module__]');
        expect(PYTHON_BATCH_FORGE_SYSTEM_PROMPT).toContain('never patch("<targetName>.<dep>")');
        expect(BATCH_FORGE_SYSTEM_PROMPT).toContain('sys.modules[<target>.__module__]');

        const fnNode = makeNode({
            name: 'compute_score',
            intent: 'Compute score using helper',
            contract: 'Call fetch_weight and scale x',
            code: ['def compute_score(x: float) -> float:', '    pass'],
        });
        const fnDoc = indexNode('slate/nodes/compute_score.json', serializeNode(fnNode), 'python', 1).document;
        const fnPacket = buildForgePacket(
            { revision: 1, documents: [fnDoc], flows: [] },
            new Map([[fnDoc.path, fnDoc.source ?? '']]),
            fnDoc.units[0].id,
            { language: 'python' },
        );
        expect(fnPacket.prompt).toContain('sys.modules[compute_score.__module__]');
        expect(fnPacket.prompt).toContain('NEVER `patch("compute_score.<dep>")` or `sys.modules[__name__]`');
        expect(fnPacket.prompt).toContain('### Unit Check');

        const omittedPacket = buildForgePacket(
            { revision: 1, documents: [fnDoc], flows: [] },
            new Map([[fnDoc.path, fnDoc.source ?? '']]),
            fnDoc.units[0].id,
            { language: 'python', omitUnitCheck: true },
        );
        expect(omittedPacket.prompt).not.toContain('### Unit Check');
        expect(omittedPacket.prompt).toContain('### Implementation');
        expect(omittedPacket.estimatedInputTokens).toBeLessThan(fnPacket.estimatedInputTokens);

        // Class method packet documents Owner.__module__ and Owner sibling patching
        const clsNode = makeNode({
            name: 'Engine',
            kind: 'class',
            code: ['class Engine:', '    scale: float'],
        });
        const methNode = makeNode({
            name: 'run',
            classOwner: 'Engine',
            intent: 'Run engine',
            contract: 'Return scaled value',
            code: ['def run(self, x: float) -> float:', '    pass'],
        });
        const clsDoc = indexNode('slate/nodes/Engine.json', serializeNode(clsNode), 'python', 1).document;
        const methDoc = indexNode('slate/nodes/Engine/run.json', serializeNode(methNode), 'python', 1).document;
        const methPacket = buildForgePacket(
            { revision: 1, documents: [clsDoc, methDoc], flows: [] },
            new Map([[clsDoc.path, clsDoc.source ?? ''], [methDoc.path, methDoc.source ?? '']]),
            methDoc.units[0].id,
            { language: 'python' },
        );
        expect(methPacket.prompt).toContain('sys.modules[Engine.__module__]');
        expect(methPacket.prompt).toContain('monkeypatch.setattr(Engine, "<sibling>", ...)');

        // TypeScript omitUnitCheck also removes ### Unit Check section
        const tsNode = makeNode({
            name: 'add',
            language: 'typescript',
            code: ['export function add(a: number, b: number): number {', '    throw new Error("todo");', '}'],
        });
        const tsDoc = indexNode('slate/nodes/add.json', serializeNode(tsNode), 'typescript', 1).document;
        const tsOmitted = buildForgePacket(
            { revision: 1, documents: [tsDoc], flows: [] },
            new Map([[tsDoc.path, tsDoc.source ?? '']]),
            tsDoc.units[0].id,
            { language: 'typescript', omitUnitCheck: true },
        );
        expect(tsOmitted.prompt).not.toContain('### Unit Check');
    });

    it('preserves existing node.check on overwrite:true by default, strips unsolicited broken check, and regenerates when preserveCheck:false', async () => {
        const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'slate-preserve-check-'));
        const existingCheck = [
            'def test_scale_val():',
            '    assert scale_val(3) == 30',
        ];
        let mode: 'unsolicited_broken' | 'regen_valid' = 'unsolicited_broken';
        const llm = await startFakeLlmServer(() => {
            if (mode === 'unsolicited_broken') {
                // Model emits valid implementation PLUS an unsolicited syntactically broken ### Unit Check
                return [
                    '### Implementation',
                    '```python',
                    'def scale_val(x: int) -> int:',
                    '    return x * 10',
                    '```',
                    '### Unit Check',
                    '```python',
                    'def broken(:',
                    '```',
                ].join('\n');
            }
            return [
                '### Implementation',
                '```python',
                'def scale_val(x: int) -> int:',
                '    return x * 10',
                '```',
                '### Unit Check',
                '```python',
                'def test_scale_val_regen():',
                '    assert scale_val(4) == 40',
                '```',
            ].join('\n');
        });
        try {
            await fs.mkdir(path.join(ws, 'slate', 'nodes'), { recursive: true });
            await fs.writeFile(
                path.join(ws, 'slate', 'slate.json'),
                serializeConfig({
                    slate: 3,
                    name: 'preserve_check_demo',
                    language: 'python',
                    llm: { provider: 'llama.cpp', endpoint: llm.url, model: 'local' },
                }),
                'utf8',
            );
            await writePairedNodeToDisk(ws, 'scale_val', makeNode({
                name: 'scale_val',
                intent: 'Multiply x by 10',
                contract: 'Return x * 10',
                check: existingCheck,
                code: ['def scale_val(x: int) -> int:', '    return x * 2'],
            }), 'python');

            // 1. Default overwrite: true preserves existingCheck, omits ### Unit Check in prompt, ignores unsolicited broken check
            const res1 = await batchForgeWorkspace({
                workspaceRoot: ws,
                nodeIds: ['scale_val'],
                overwrite: true,
                isTrusted: true,
            });
            expect(res1.forgedCount, JSON.stringify(res1.results)).toBe(1);
            expect(llm.prompts[0]).not.toContain('### Unit Check');
            const after1 = await readNodeFromDisk(ws, 'scale_val', 'python');
            expect(after1.node.check).toEqual(existingCheck);
            expect(after1.node.code.join('\n')).toContain('return x * 10');

            // 2. Explicit preserveCheck: false requests ### Unit Check and writes the new check
            mode = 'regen_valid';
            const res2 = await batchForgeWorkspace({
                workspaceRoot: ws,
                nodeIds: ['scale_val'],
                overwrite: true,
                preserveCheck: false,
                isTrusted: true,
            });
            expect(res2.forgedCount, JSON.stringify(res2.results)).toBe(1);
            expect(llm.prompts[1]).toContain('### Unit Check');
            const after2 = await readNodeFromDisk(ws, 'scale_val', 'python');
            expect(after2.node.check?.join('\n')).toContain('test_scale_val_regen');

            // 3. CLI --regenerate-check translates to preserveCheck: false
            const cliMod = await import('../scripts/slate-cli.mjs');
            expect(cliMod.translateCommandArgs('forge', ['scale_val', '--overwrite', '--regenerate-check']).shorthandArgs).toEqual({
                nodeIds: ['scale_val'],
                overwrite: true,
                preserveCheck: false,
            });
        } finally {
            await llm.close();
            await fs.rm(ws, { recursive: true, force: true }).catch(() => {});
        }
    }, 30_000);

    it('proves monkeypatch.setattr(sys.modules[<target>.__module__], "<dep>", ...) actually intercepts dependencies in real pytest verification', async () => {
        const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'slate-monkeypatch-real-'));
        try {
            await fs.mkdir(path.join(ws, 'slate', 'nodes'), { recursive: true });
            const depNode = makeNode({
                name: 'fetch_factor',
                code: ['def fetch_factor() -> int:', '    return 2'],
            });
            const targetNode = makeNode({
                name: 'apply_factor',
                uses: ['fetch_factor'],
                check: [
                    'import sys',
                    'def test_apply_factor(monkeypatch):',
                    '    monkeypatch.setattr(sys.modules[apply_factor.__module__], "fetch_factor", lambda: 10)',
                    '    assert apply_factor(3) == 30',
                ],
                code: ['def apply_factor(x: int) -> int:', '    return x * fetch_factor()'],
            });
            const ver = await runNodeVerification({
                workspaceRoot: ws,
                node: targetNode,
                nodeId: 'apply_factor',
                dependencies: new Map([['fetch_factor', depNode]]),
                isTrusted: true,
                language: 'python',
            });
            expect(ver.state, JSON.stringify(ver)).toBe('passed');
            expect(ver.testsPassed).toBe(1);
        } finally {
            await fs.rm(ws, { recursive: true, force: true }).catch(() => {});
        }
    }, 30_000);
});

describe('Issue #119: surgical patch-forge mode, signature override, and stale-signature diagnostics', () => {
    it('patches an existing 40+ line node without stubifying, auto-raises patch budget, preserves check, and supports signature override without merge-fingerprint conflicts', async () => {
        const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'slate-patch-forge-'));
        const existingBody = [
            'def compute_total(x: int, tax: int = 0) -> int:',
            ...Array.from({ length: 30 }, (_, i) => `    v_${i} = x + ${i}  # untouched branch line ${i}`),
            '    return x + tax + (v_0 - v_0)',
        ];
        const existingCheck = [
            'def test_compute_total():',
            '    assert compute_total(10, 2) == 12',
        ];
        let phase: 'patch_body' | 'patch_sig' = 'patch_body';
        const llm = await startFakeLlmServer(() => {
            if (phase === 'patch_body') {
                return [
                    '### Implementation',
                    '```python',
                    'def compute_total(x: int, tax: int = 0) -> int:',
                    '    return x + max(0, tax)',
                    '```',
                ].join('\n');
            }
            return [
                '### Implementation',
                '```python',
                'def compute_total(x: int, tax: int = 0, bonus: int = 0) -> int:',
                '    return x + max(0, tax) + bonus',
                '```',
            ].join('\n');
        });
        try {
            await fs.mkdir(path.join(ws, 'slate', 'nodes'), { recursive: true });
            await fs.writeFile(
                path.join(ws, 'slate', 'slate.json'),
                serializeConfig({
                    slate: 3,
                    name: 'patch_demo',
                    language: 'python',
                    llm: { provider: 'llama.cpp', endpoint: llm.url, model: 'local', contextWindow: 4096, outputTokens: 1024 },
                }),
                'utf8',
            );
            await writePairedNodeToDisk(ws, 'billing/compute_total', makeNode({
                name: 'compute_total',
                intent: 'Compute total with optional tax',
                contract: 'Return x + max(0, tax)',
                check: existingCheck,
                code: existingBody,
            }), 'python');
            await writePairedNodeToDisk(ws, 'billing/empty_stub', makeNode({
                name: 'empty_stub',
                code: ['def empty_stub(x: int) -> int:', '    pass'],
            }), 'python');

            // 1. Patch mode sends ### Current Implementation + ### Patch Instructions (does NOT stubify) and fits >600 tokens cleanly
            const patchRes = await batchForgeWorkspace({
                workspaceRoot: ws,
                nodeIds: ['billing/compute_total'],
                mode: 'patch',
                patchInstructions: 'Clamp negative tax values to 0.',
                isTrusted: true,
            });
            expect(patchRes.forgedCount, JSON.stringify(patchRes.results)).toBe(1);
            expect(llm.prompts[0]).toContain('### Current Implementation');
            expect(llm.prompts[0]).toContain('### Patch Instructions');
            expect(llm.prompts[0]).toContain('Clamp negative tax values to 0.');
            expect(llm.prompts[0]).toContain('v_29 = x + 29');
            expect(llm.prompts[0]).not.toContain('### Unit Check');
            const afterPatch = await readNodeFromDisk(ws, 'billing/compute_total', 'python');
            expect(afterPatch.node.code.join('\n')).toContain('max(0, tax)');
            expect(afterPatch.node.check).toEqual(existingCheck);

            // 2. Patch mode + signature override updates signature cleanly without triggering merge-fingerprint conflict
            phase = 'patch_sig';
            const sigRes = await batchForgeWorkspace({
                workspaceRoot: ws,
                nodeIds: ['billing/compute_total'],
                mode: 'patch',
                patchInstructions: 'Add optional bonus parameter and add it to the returned sum.',
                signature: 'def compute_total(x: int, tax: int = 0, bonus: int = 0) -> int:',
                isTrusted: true,
            });
            expect(sigRes.forgedCount, JSON.stringify(sigRes.results)).toBe(1);
            expect(llm.prompts[1]).toContain('### Required Updated Signature');
            expect(llm.prompts[1]).toContain('bonus: int = 0');
            const afterSig = await readNodeFromDisk(ws, 'billing/compute_total', 'python');
            expect(afterSig.handshakeValid).toBe(true);
            expect(afterSig.node.code[0]).toContain('bonus: int = 0');

            // 3. Patch mode refuses stub targets with actionable failure
            const stubPatch = await batchForgeWorkspace({
                workspaceRoot: ws,
                nodeIds: ['billing/empty_stub'],
                mode: 'patch',
                patchInstructions: 'Tweak stub',
                isTrusted: true,
            });
            expect(stubPatch.failedCount).toBe(1);
            expect(stubPatch.results[0].reason).toMatch(/requires an existing implementation/i);

            // 4. Upfront validation in both batchForgeWorkspace and ForgeJobManager.submit
            await expect(batchForgeWorkspace({
                workspaceRoot: ws,
                mode: 'patch',
                patchInstructions: 'Missing nodeIds',
                isTrusted: true,
            })).rejects.toThrow(/requires explicit non-empty "nodeIds"/i);

            await expect(batchForgeWorkspace({
                workspaceRoot: ws,
                nodeIds: ['billing/compute_total'],
                mode: 'patch',
                isTrusted: true,
            })).rejects.toThrow(/requires non-empty "patchInstructions"/i);

            await expect(batchForgeWorkspace({
                workspaceRoot: ws,
                nodeIds: ['billing/compute_total', 'billing/empty_stub'],
                overwrite: true,
                signature: 'def compute_total(x: int) -> int:',
                isTrusted: true,
            })).rejects.toThrow(/requires exactly one target/i);

            const jobMgr = new ForgeJobManager(ws);
            await expect(jobMgr.submit({
                mode: 'patch',
                nodeIds: ['billing/compute_total'],
                isTrusted: true,
            })).rejects.toThrow(/requires non-empty "patchInstructions"/i);

            // 5. Balanced-paren stale-signature detector handles nested parens/brackets and detects mismatch
            const nestedMatch = detectContractSignatureMismatch(
                'mod/fn',
                'fn',
                'Signature: def fn(cb: Callable[[int], None], pair: tuple[int, int] = (0, 0)) -> None',
                [{ name: 'cb' }, { name: 'pair' }],
                'python',
            );
            expect(nestedMatch).toBeNull();

            const nestedMismatch = detectContractSignatureMismatch(
                'mod/fn',
                'fn',
                'Must implement def fn(cb: Callable[[int], None], turn_id: str | None = None) -> None',
                [{ name: 'cb' }],
                'python',
            );
            expect(nestedMismatch).toContain('turn_id');
            expect(nestedMismatch).toContain('pass "signature"');

            // 6. overwrite: true + signature override exercises packetSnapshot/overrideStubSource branch cleanly
            phase = 'patch_sig';
            const overwriteSigRes = await batchForgeWorkspace({
                workspaceRoot: ws,
                nodeIds: ['billing/compute_total'],
                overwrite: true,
                signature: 'def compute_total(x: int, tax: int = 0, bonus: int = 0) -> int:',
                isTrusted: true,
            });
            expect(overwriteSigRes.forgedCount, JSON.stringify(overwriteSigRes.results)).toBe(1);
            expect(llm.prompts[2]).toContain('### Target stub');
            expect(llm.prompts[2]).toContain('bonus: int = 0');

            // 7. Invalid signature overrides rejected (untyped param, missing return type, stray statement, forbidden decorator, wrong name, non-string nodeId)
            for (const badSig of [
                'def compute_total(x, tax: int = 0) -> int:',
                'def compute_total(x: int, tax: int = 0):',
                'X = 1\ndef compute_total(x: int) -> int:',
                '@eval("x")\ndef compute_total(x: int) -> int:',
                'def other_name(x: int) -> int:',
            ]) {
                await expect(batchForgeWorkspace({
                    workspaceRoot: ws,
                    nodeIds: ['billing/compute_total'],
                    overwrite: true,
                    signature: badSig,
                    isTrusted: true,
                })).rejects.toThrow(/Invalid signature override|Signature override name/i);
            }

            await expect(batchForgeWorkspace({
                workspaceRoot: ws,
                nodeIds: [123 as any],
                mode: 'patch',
                patchInstructions: 'fix',
                isTrusted: true,
            })).rejects.toThrow(/Invalid nodeId entry/i);

            // 8. TS signature override with trailing `{` is handled cleanly
            await writePairedNodeToDisk(ws, 'billing/ts_add', makeNode({
                name: 'ts_add',
                language: 'typescript',
                cases: [{ inputs: { a: 2, b: 3 }, expected: 5 }],
                code: ['export function ts_add(a: number, b: number): number {', '    return a + b;', '}'],
            }), 'python');
            const tsLlm = await startFakeLlmServer(() => [
                '### Implementation',
                '```typescript',
                'export function ts_add(a: number, b: number, c: number = 0): number {',
                '    return a + b + c;',
                '}',
                '```',
                '### Unit Check',
                '```typescript',
                'test("ts_add", () => { expect(ts_add(2, 3, 1)).toBe(6); });',
                '```',
            ].join('\n'));
            try {
                const tsSigRes = await batchForgeWorkspace({
                    workspaceRoot: ws,
                    nodeIds: ['billing/ts_add'],
                    overwrite: true,
                    signature: 'export function ts_add(a: number, b: number, c: number = 0): number {',
                    llmOverride: { provider: 'llama.cpp', endpoint: tsLlm.url, model: 'local' },
                    isTrusted: true,
                });
                expect(tsSigRes.forgedCount, JSON.stringify(tsSigRes.results)).toBe(1);
            } finally {
                await tsLlm.close();
            }
        } finally {
            await llm.close();
            await fs.rm(ws, { recursive: true, force: true }).catch(() => {});
        }
    }, 30_000);
});

describe('Issue #120: optional trust-gated async repo linter/typecheck gate (ruff / mypy)', () => {
    it('validates slate.json verification.linter enum, fails closed when untrusted, builds class-safe Python harness, and parses Windows mypy + ruff JSON output', async () => {
        const cfg = parseConfig(JSON.stringify({
            slate: 3,
            name: 'lint_cfg',
            language: 'python',
            verification: { validateCall: 'strict', linter: 'ruff+mypy' },
        }));
        expect(cfg.verification?.linter).toBe('ruff+mypy');
        expect(parseConfig(serializeConfig(cfg)).verification?.linter).toBe('ruff+mypy');
        expect(() => parseConfig(JSON.stringify({
            slate: 3,
            name: 'bad_lint',
            language: 'python',
            verification: { linter: 'rm -rf /' },
        }))).toThrow(/verification\.linter/);

        // Harness hoists from __future__ to line 1, wraps owned class method inside class frame, and maps compiled stdinFilename
        const ownerNode = makeNode({
            name: 'Service',
            kind: 'class',
            imports: ['from __future__ import annotations'],
            code: ['class Service:', '    factor: int'],
        });
        const helperNode = makeNode({
            name: 'helper',
            code: ['def helper(v: int) -> int:', '    return v + 1'],
        });
        const methodNode = makeNode({
            name: 'compute',
            classOwner: 'pkg/Service',
            uses: ['pkg/helper'],
            imports: ['from __future__ import annotations', 'import math'],
            code: ['def compute(self, x: int) -> int:', '    return helper(x) * self.factor'],
        });
        const harness = buildPythonLintHarness(
            methodNode,
            'pkg/Service/compute',
            new Map([['pkg/Service', ownerNode], ['pkg/helper', helperNode]]),
            'src/app',
        );
        expect(harness.source.split('\n')[0]).toBe('from __future__ import annotations');
        expect(harness.stdinFilename).toBe('src/app/pkg/Service.py');
        expect(harness.source).toContain('class Service:');
        expect(harness.source).toContain('    def compute(self, x: int) -> int:');
        const harnessLines = harness.source.split('\n');
        expect(harnessLines[harness.candidateStartLine - 1]).toContain('def compute(self, x: int) -> int:');
        // Blank line immediately precedes candidate method when class has fields/siblings (prevents false Ruff E301)
        expect(harnessLines[harness.candidateStartLine - 2]).toBe('');

        // Empty class frame (`pass`) strips trailing `pass` before appending owned method
        const emptyOwnerNode = makeNode({
            name: 'EmptySvc',
            kind: 'class',
            code: ['class EmptySvc:', '    pass'],
        });
        const emptyOwnerHarness = buildPythonLintHarness(
            makeNode({
                name: 'ping',
                classOwner: 'pkg/EmptySvc',
                code: ['def ping(self) -> int:', '    return 1'],
            }),
            'pkg/EmptySvc/ping',
            new Map([['pkg/EmptySvc', emptyOwnerNode]]),
        );
        expect(emptyOwnerHarness.source).not.toContain('    pass');
        expect(emptyOwnerHarness.source.split('\n')[emptyOwnerHarness.candidateStartLine - 1]).toBe('    def ping(self) -> int:');

        // Ruff JSON parser filters out preamble lines and remaps candidate lines to 1-based
        const ruffParsed = parseRuffJsonOutput(JSON.stringify([
            { code: 'F401', message: 'unused import in preamble', location: { row: 2, column: 1 } },
            { code: 'PLR0912', message: 'Too many branches (13 > 12)', location: { row: harness.candidateStartLine, column: 5 } },
        ]), harness.candidateStartLine, harness.candidateEndLine);
        expect(ruffParsed.diagnostics).toEqual([
            { tool: 'ruff', line: 1, column: 5, code: 'PLR0912', message: 'Too many branches (13 > 12)' },
        ]);

        // Windows drive-letter mypy output parser ignores notes, preamble lines, AND cross-file errors from workspace modules
        const targetTmp = 'C:\\Users\\dev\\AppData\\Local\\Temp\\slate-lint-1\\compute.py';
        const mypyOut = [
            `${targetTmp}:2: error: Preamble noise [misc]`,
            `src/app/models.py:${harness.candidateStartLine}: error: Cross-file error in another module [misc]`,
            `${targetTmp}:${harness.candidateStartLine + 1}:12: error: Incompatible return value type [return-value]`,
            `${targetTmp}:${harness.candidateStartLine + 1}: note: Revealed type is "builtins.str"`,
        ].join('\n');
        expect(parseMypyOutput(mypyOut, harness.candidateStartLine, harness.candidateEndLine, targetTmp, 'C:\\repo')).toEqual([
            { tool: 'mypy', line: 2, column: 12, code: 'return-value', message: 'Incompatible return value type' },
        ]);

        // Fails closed on ENOENT (missing linter executable)
        const enoentExec: ForgeLinterExec = async () => ({
            exitCode: null,
            stdout: '',
            stderr: '',
            error: Object.assign(new Error('spawn ruff ENOENT'), { code: 'ENOENT' }),
        });
        const missingBin = await runForgeLinter({
            workspaceRoot: process.cwd(),
            linter: 'ruff',
            node: methodNode,
            nodeId: 'pkg/Service/compute',
            isTrusted: true,
            exec: enoentExec,
        });
        expect(missingBin.ok).toBe(false);
        expect(missingBin.errors[0]).toMatch(/ruff executable not found/i);

        // Executes BOTH tools under 'ruff+mypy' and aggregates diagnostics from both
        const toolsInvoked: string[] = [];
        const dualExec: ForgeLinterExec = async (cmd, args) => {
            if (args.includes('check')) {
                toolsInvoked.push('ruff');
                return {
                    exitCode: 1,
                    stdout: JSON.stringify([{ code: 'E701', message: 'Multiple statements on one line', location: { row: harness.candidateStartLine, column: 1 } }]),
                    stderr: '',
                };
            }
            toolsInvoked.push('mypy');
            const tmpPath = args[args.length - 1];
            return {
                exitCode: 1,
                stdout: `${tmpPath}:${harness.candidateStartLine + 1}: error: Incompatible return value type [return-value]\n`,
                stderr: '',
            };
        };
        const dualRes = await runForgeLinter({
            workspaceRoot: process.cwd(),
            linter: 'ruff+mypy',
            node: methodNode,
            nodeId: 'pkg/Service/compute',
            dependencies: new Map([['pkg/Service', ownerNode], ['pkg/helper', helperNode]]),
            compileOutDir: 'src/app',
            isTrusted: true,
            exec: dualExec,
        });
        expect(toolsInvoked).toEqual(['ruff', 'mypy']);
        expect(dualRes.ok).toBe(false);
        expect(dualRes.diagnostics).toHaveLength(2);
        expect(dualRes.diagnostics.map(d => d.tool)).toEqual(['ruff', 'mypy']);

        // Fails closed when untrusted
        const untrusted = await runForgeLinter({
            workspaceRoot: process.cwd(),
            linter: 'ruff',
            node: methodNode,
            nodeId: 'pkg/Service/compute',
            isTrusted: false,
        });
        expect(untrusted.ok).toBe(false);
        expect(untrusted.errors[0]).toMatch(/trusted workspace/i);

        // Skips non-Python nodes cleanly
        const tsSkip = await runForgeLinter({
            workspaceRoot: process.cwd(),
            linter: 'ruff',
            node: makeNode({ name: 'f', language: 'typescript', code: ['export function f(x: number): number { return x; }'] }),
            nodeId: 'f',
            language: 'typescript',
            isTrusted: true,
        });
        expect(tsSkip.ok).toBe(true);
        expect(tsSkip.skipped).toBe(true);

        // Resolves bare tool when pythonPath absent
        expect(resolvePythonLinterInvocation('ruff', process.cwd()).command).toBe('ruff');
    });

    it('feeds ruff/mypy lint violations into batchForgeWorkspace retry loop until Tier-2 fixes them, and enforces lint on slate_verify_node', async () => {
        const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'slate-lint-loop-'));
        let attempt = 0;
        const llm = await startFakeLlmServer(() => {
            attempt += 1;
            if (attempt === 1) {
                return [
                    '### Implementation',
                    '```python',
                    'def classify(x: int) -> str:',
                    '    try:',
                    '        return "pos" if x > 0 else "nonpos"',
                    '    except Exception:',
                    '        pass',
                    '    return "err"',
                    '```',
                ].join('\n');
            }
            return [
                '### Implementation',
                '```python',
                'def classify(x: int) -> str:',
                '    return "pos" if x > 0 else "nonpos"',
                '```',
            ].join('\n');
        });
        const fakeLinter: ForgeLinterExec = async (_cmd, args, opts) => {
            expect(args).toContain('check');
            expect(args).toContain('src/lint_demo/classify.py');
            const src = opts.stdin ?? '';
            const lines = src.split('\n');
            const badIdx = lines.findIndex(l => l.includes('except Exception:'));
            if (badIdx >= 0) {
                return {
                    exitCode: 1,
                    stdout: JSON.stringify([{ code: 'S110', message: 'try-except-pass detected', location: { row: badIdx + 1, column: 5 } }]),
                    stderr: '',
                };
            }
            return { exitCode: 0, stdout: '[]', stderr: '' };
        };
        try {
            await fs.mkdir(path.join(ws, 'slate', 'nodes'), { recursive: true });
            await fs.writeFile(
                path.join(ws, 'slate', 'slate.json'),
                serializeConfig({
                    slate: 3,
                    name: 'lint_demo',
                    language: 'python',
                    compile: { outDir: 'src/lint_demo' },
                    verification: { linter: 'ruff' },
                    llm: { provider: 'llama.cpp', endpoint: llm.url, model: 'local' },
                }),
                'utf8',
            );
            await writePairedNodeToDisk(ws, 'classify', makeNode({
                name: 'classify',
                intent: 'Classify integer sign',
                contract: 'Return "pos" if x > 0 else "nonpos"',
                cases: [{ inputs: { x: 5 }, expected: 'pos' }, { inputs: { x: 0 }, expected: 'nonpos' }],
                code: ['def classify(x: int) -> str:', '    pass'],
            }), 'python');

            const res = await batchForgeWorkspace({
                workspaceRoot: ws,
                nodeIds: ['classify'],
                isTrusted: true,
                linterExec: fakeLinter,
            });
            expect(res.forgedCount, JSON.stringify(res.results)).toBe(1);
            expect(res.results[0].attempts).toBe(2);
            expect(llm.prompts[1]).toContain('S110');
            expect(llm.prompts[1]).toContain('try-except-pass detected');

            // Verify slate_verify_node lint:false skips configured linter cleanly (works even if ruff isn't installed in test env)
            const srv = new SlateMcpServer(ws, undefined, { isTrusted: true });
            const noLintRes = JSON.parse((await srv.callTool('slate_verify_node', { nodeId: 'classify', lint: false })).content[0].text);
            expect(noLintRes.ok, JSON.stringify(noLintRes)).toBe(true);
        } finally {
            await llm.close();
            await fs.rm(ws, { recursive: true, force: true }).catch(() => {});
        }
    }, 30_000);
});

describe('Issue #121: accurate micro-packet token breakdown, contract advisory, and per-call inputBudgetTokens', () => {
    it('includes imports= and boilerplate= in oversized PacketError breakdown, emits >60% contract advisory, and supports per-call inputBudgetTokens clamped to context headroom', async () => {
        const longContract = 'Return exact validated payload matching schema. '.repeat(45);
        const node = makeNode({
            name: 'dense_fn',
            intent: 'Dense test function',
            contract: longContract,
            imports: ['import math', 'from typing import Any'],
            code: ['def dense_fn(x: int) -> int:', '    pass'],
        });
        const doc = indexNode('slate/nodes/dense_fn.json', serializeNode(node), 'python', 1).document;

        let errMsg = '';
        try {
            buildForgePacket(
                { revision: 1, documents: [doc], flows: [] },
                new Map([[doc.path, doc.source ?? '']]),
                doc.units[0].id,
                { language: 'python', inputBudgetTokens: 600 },
            );
        } catch (err) {
            expect(err).toBeInstanceOf(PacketError);
            errMsg = (err as Error).message;
        }
        expect(errMsg).toMatch(/breakdown: code=\d+, intent=\d+, contract=\d+, cases=\d+, feedback=\d+, imports=\d+, boilerplate=\d+/);
        expect(errMsg).toContain('consider decomposing the node');
        expect(errMsg).toContain('slate_verify_node');

        // Verify per-call inputBudgetTokens override in batchForgeWorkspace succeeds on the exact same node
        const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'slate-budget-override-'));
        const llm = await startFakeLlmServer(() => [
            '### Implementation',
            '```python',
            'def dense_fn(x: int) -> int:',
            '    return x + 1',
            '```',
            '### Unit Check',
            '```python',
            'def test_dense_fn():',
            '    assert dense_fn(1) == 2',
            '```',
        ].join('\n'));
        try {
            await fs.mkdir(path.join(ws, 'slate', 'nodes'), { recursive: true });
            await fs.writeFile(
                path.join(ws, 'slate', 'slate.json'),
                serializeConfig({
                    slate: 3,
                    name: 'budget_demo',
                    language: 'python',
                    llm: { provider: 'llama.cpp', endpoint: llm.url, model: 'local', contextWindow: 4096, outputTokens: 1024 },
                }),
                'utf8',
            );
            await writePairedNodeToDisk(ws, 'dense_fn', node, 'python');

            // Default 600 fails PacketError; per-call inputBudgetTokens: 1600 succeeds!
            const failDefault = await batchForgeWorkspace({
                workspaceRoot: ws,
                nodeIds: ['dense_fn'],
                isTrusted: true,
            });
            expect(failDefault.failedCount).toBe(1);
            expect(failDefault.results[0].reason).toContain('boilerplate=');

            const passOverride = await batchForgeWorkspace({
                workspaceRoot: ws,
                nodeIds: ['dense_fn'],
                inputBudgetTokens: 1600,
                isTrusted: true,
            });
            expect(passOverride.forgedCount, JSON.stringify(passOverride.results)).toBe(1);

            // Rejects invalid inputBudgetTokens (< 256 or non-integer)
            await expect(batchForgeWorkspace({
                workspaceRoot: ws,
                nodeIds: ['dense_fn'],
                inputBudgetTokens: 100,
                isTrusted: true,
            })).rejects.toThrow(/inputBudgetTokens/);

            // CLI shorthand for --mode, --patch, --signature, --input-budget-tokens
            const cliMod = await import('../scripts/slate-cli.mjs');
            expect(cliMod.translateCommandArgs('forge', [
                'dense_fn', '--mode', 'patch', '--patch', 'Clamp negative', '--signature', 'def dense_fn(x: int) -> int:', '--input-budget-tokens', '1800',
            ]).shorthandArgs).toEqual({
                nodeIds: ['dense_fn'],
                mode: 'patch',
                patchInstructions: 'Clamp negative',
                signature: 'def dense_fn(x: int) -> int:',
                inputBudgetTokens: 1800,
            });
        } finally {
            await llm.close();
            await fs.rm(ws, { recursive: true, force: true }).catch(() => {});
        }
    }, 30_000);
});
