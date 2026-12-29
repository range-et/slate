import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import * as fs from 'fs/promises';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';

import {
    BATCH_FORGE_SYSTEM_PROMPT,
    batchForgeWorkspace,
    detectContractSignatureMismatch,
} from '../vscode-extension/src/batch_forge';
import {
    normalizePythonDefaultExpr,
    PYTHON_BATCH_FORGE_SYSTEM_PROMPT,
} from '../vscode-extension/src/adapters/python_language_adapter';
import type { ResolvedDecisionReviewer } from '../vscode-extension/src/decision_reviewer';
import {
    buildPythonLintHarness,
    comparePreludeOrder,
    compiledPythonStdinFilename,
    defaultForgeLinterExec,
    formatLintSummary,
    parseMypyOutput,
    parseRuffJsonOutput,
    resolvePythonLinterInvocation,
    runForgeLinter,
    splitLeadingFutureImportsAst,
    type ForgeLinterExec,
} from '../vscode-extension/src/forge_linter';
import { ForgeJobManager } from '../vscode-extension/src/forge_jobs';
import { buildForgePacket, PacketError } from '../vscode-extension/src/generation';
import { getLanguageAdapter } from '../vscode-extension/src/language_adapter';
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
        expect(harness.stdinFilename).toBe('src/app/pkg.py');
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
            expect(args).toContain('src/lint_demo/lint_demo.py');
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

        // Verify optional `ownerFrame=` and `patch=` breakdown fields on oversized packets
        const ownerCls = makeNode({
            name: 'BigOwner',
            kind: 'class',
            code: ['class BigOwner:', '    value: int'],
        });
        const ownedMeth = makeNode({
            name: 'compute',
            classOwner: 'BigOwner',
            intent: 'Compute value',
            contract: longContract,
            code: ['def compute(self, x: int) -> int:', '    pass'],
        });
        const ownerDoc = indexNode('slate/nodes/BigOwner.json', serializeNode(ownerCls), 'python', 1).document;
        const ownedDoc = indexNode('slate/nodes/BigOwner/compute.json', serializeNode(ownedMeth), 'python', 1).document;
        let ownerPatchErr = '';
        try {
            buildForgePacket(
                { revision: 1, documents: [ownerDoc, ownedDoc], flows: [] },
                new Map([[ownerDoc.path, ownerDoc.source ?? ''], [ownedDoc.path, ownedDoc.source ?? '']]),
                ownedDoc.units[0].id,
                {
                    language: 'python',
                    inputBudgetTokens: 600,
                    patchInstructions: 'Adjust the clamping boundary to handle negative numbers cleanly.',
                },
            );
        } catch (err) {
            expect(err).toBeInstanceOf(PacketError);
            ownerPatchErr = (err as Error).message;
        }
        expect(ownerPatchErr).toMatch(/ownerFrame=\d+/);
        expect(ownerPatchErr).toMatch(/patch=\d+/);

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

describe('Holistic PR #122 regressions: linter fail-closed/imports/prelude/exec, Python signature parity, reviewer signature, preserveCheck:false, and fast-check properties', () => {
    it('fails candidate omitting ### Unit Check when preserveCheck:false and succeeds once provided', async () => {
        const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'slate-regen-check-missing-'));
        let call = 0;
        const llm = await startFakeLlmServer(() => {
            call += 1;
            if (call === 1) {
                return [
                    '### Implementation',
                    '```python',
                    'def double_it(x: int) -> int:',
                    '    return x * 2',
                    '```',
                ].join('\n');
            }
            return [
                '### Implementation',
                '```python',
                'def double_it(x: int) -> int:',
                '    return x * 2',
                '```',
                '### Unit Check',
                '```python',
                'def test_double_it_fresh():',
                '    assert double_it(5) == 10',
                '```',
            ].join('\n');
        });
        try {
            await fs.mkdir(path.join(ws, 'slate', 'nodes'), { recursive: true });
            await fs.writeFile(
                path.join(ws, 'slate', 'slate.json'),
                serializeConfig({
                    slate: 3,
                    name: 'regen_missing_demo',
                    language: 'python',
                    llm: { provider: 'llama.cpp', endpoint: llm.url, model: 'local' },
                }),
                'utf8',
            );
            await writePairedNodeToDisk(ws, 'double_it', makeNode({
                name: 'double_it',
                intent: 'Double x',
                contract: 'Return x * 2',
                check: ['def test_old():', '    assert double_it(2) == 4'],
                code: ['def double_it(x: int) -> int:', '    return x + x'],
            }), 'python');

            const res = await batchForgeWorkspace({
                workspaceRoot: ws,
                nodeIds: ['double_it'],
                overwrite: true,
                preserveCheck: false,
                maxRevisions: 2,
                isTrusted: true,
            });
            expect(res.forgedCount, JSON.stringify(res.results)).toBe(1);
            expect(res.results[0].attempts).toBe(2);
            expect(llm.prompts[1]).toContain('### Unit Check');
            const after = await readNodeFromDisk(ws, 'double_it', 'python');
            expect(after.node.check?.join('\n')).toContain('test_double_it_fresh');
        } finally {
            await llm.close();
            await fs.rm(ws, { recursive: true, force: true }).catch(() => {});
        }
    }, 30_000);

    it('enforces Python async, decorators, param.kind, and param.default parity in validateForgeCandidate, ignores prose ellipsis, preserves TS `: {}` return types, and validates mode/patch/overwrite conflicts', async () => {
        const pyAdapter = getLanguageAdapter('python');
        const tsAdapter = getLanguageAdapter('typescript');

        const parseTarget = (src: string) => {
            const parsed = pyAdapter.parseModule(`${src}\n`, '<target>');
            return parsed.units.find(u => u.parentId === null)!;
        };

        // 1. Dropped async rejected
        const asyncTarget = parseTarget('async def fetch(x: int) -> int:\n    pass');
        const asyncBad = pyAdapter.validateForgeCandidate(asyncTarget, { implementation: 'def fetch(x: int) -> int:\n    return x' });
        expect(asyncBad.valid).toBe(false);
        expect(asyncBad.diagnostics.join(' ')).toMatch(/async/i);
        expect(pyAdapter.validateForgeCandidate(asyncTarget, { implementation: 'async def fetch(x: int) -> int:\n    return x' }).valid).toBe(true);

        // 2. Dropped or altered decorator rejected
        const decTarget = parseTarget('@staticmethod\ndef helper(x: int) -> int:\n    pass');
        const decDrop = pyAdapter.validateForgeCandidate(decTarget, { implementation: 'def helper(x: int) -> int:\n    return x' });
        expect(decDrop.valid).toBe(false);
        expect(decDrop.diagnostics.join(' ')).toMatch(/decorator/i);
        const decSwap = pyAdapter.validateForgeCandidate(decTarget, { implementation: '@classmethod\ndef helper(x: int) -> int:\n    return x' });
        expect(decSwap.valid).toBe(false);
        expect(decSwap.diagnostics.join(' ')).toMatch(/decorator/i);
        expect(pyAdapter.validateForgeCandidate(decTarget, { implementation: '@staticmethod\ndef helper(x: int) -> int:\n    return x' }).valid).toBe(true);

        // 3. Altered param.kind (positional-only `/`, `*args`, `**kwargs`) rejected
        const kindTarget = parseTarget('def combine(x: int, /, *items: int, **opts: int) -> int:\n    pass');
        const kindBad = pyAdapter.validateForgeCandidate(kindTarget, { implementation: 'def combine(x: int, items: int, opts: int) -> int:\n    return x' });
        expect(kindBad.valid).toBe(false);
        expect(kindBad.diagnostics.join(' ')).toMatch(/kind/i);
        expect(pyAdapter.validateForgeCandidate(kindTarget, { implementation: 'def combine(x: int, /, *items: int, **opts: int) -> int:\n    return x' }).valid).toBe(true);

        // 4. Dropped or altered param.default rejected; benign whitespace reformatting accepted; string content preserved
        const defTarget = parseTarget('def calc(x: int, tax: int = 0) -> int:\n    pass');
        const defDrop = pyAdapter.validateForgeCandidate(defTarget, { implementation: 'def calc(x: int, tax: int) -> int:\n    return x + tax' });
        expect(defDrop.valid).toBe(false);
        expect(defDrop.diagnostics.join(' ')).toMatch(/default/i);
        const defAlter = pyAdapter.validateForgeCandidate(defTarget, { implementation: 'def calc(x: int, tax: int = 5) -> int:\n    return x + tax' });
        expect(defAlter.valid).toBe(false);
        expect(defAlter.diagnostics.join(' ')).toMatch(/default/i);
        expect(pyAdapter.validateForgeCandidate(defTarget, { implementation: 'def calc(x: int, tax: int = 0) -> int:\n    return x + tax' }).valid).toBe(true);

        const tupleDefTarget = parseTarget('def pair(pt: tuple[int, int] = (1,2), label: str = "(1,2)") -> int:\n    pass');
        expect(pyAdapter.validateForgeCandidate(tupleDefTarget, { implementation: 'def pair(pt: tuple[int, int] = (1, 2), label: str = "(1,2)") -> int:\n    return pt[0]' }).valid).toBe(true);
        const strSpaceMismatch = pyAdapter.validateForgeCandidate(tupleDefTarget, { implementation: 'def pair(pt: tuple[int, int] = (1, 2), label: str = "(1, 2)") -> int:\n    return pt[0]' });
        expect(strSpaceMismatch.valid).toBe(false);
        expect(strSpaceMismatch.diagnostics.join(' ')).toMatch(/default/i);

        // 5. Prose ellipsis `def fn(...)` does not trigger false signature mismatch
        expect(detectContractSignatureMismatch(
            'mod/fn',
            'fn',
            'Calls def fn(...) with validated arguments.',
            [{ name: 'x' }, { name: 'y' }],
            'python',
        )).toBeNull();

        // 6. TS signatureToStubSource preserves `: {}` return type while stripping trailing `{` or `{}` body
        expect(tsAdapter.signatureToStubSource('export function makeEmpty(): {}')).toBe(
            'export function makeEmpty(): {} {\n    throw new Error("TODO");\n}',
        );
        expect(tsAdapter.signatureToStubSource('export function makeEmpty(): {} {')).toBe(
            'export function makeEmpty(): {} {\n    throw new Error("TODO");\n}',
        );
        expect(tsAdapter.signatureToStubSource('export function makeEmpty(): number {}')).toBe(
            'export function makeEmpty(): number {\n    throw new Error("TODO");\n}',
        );

        // 7. Upfront rejection of patchInstructions without mode:'patch' AND mode:'patch' + overwrite:true
        const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'slate-opt-conflicts-'));
        try {
            await fs.mkdir(path.join(ws, 'slate', 'nodes'), { recursive: true });
            await fs.writeFile(
                path.join(ws, 'slate', 'slate.json'),
                serializeConfig({ slate: 3, name: 'opt_conflicts', language: 'python' }),
                'utf8',
            );
            await expect(batchForgeWorkspace({
                workspaceRoot: ws,
                nodeIds: ['a'],
                mode: 'bogus' as any,
                isTrusted: true,
            })).rejects.toThrow(/Invalid forge mode/i);

            await expect(batchForgeWorkspace({
                workspaceRoot: ws,
                nodeIds: ['a'],
                overwrite: true,
                signature: '   ',
                isTrusted: true,
            })).rejects.toThrow(/must be a non-empty string/i);

            await expect(batchForgeWorkspace({
                workspaceRoot: ws,
                nodeIds: ['a'],
                patchInstructions: 'Forgot mode: patch',
                isTrusted: true,
            })).rejects.toThrow(/patchInstructions.*requires mode="patch"/i);

            await expect(batchForgeWorkspace({
                workspaceRoot: ws,
                nodeIds: ['a'],
                mode: 'patch',
                overwrite: true,
                patchInstructions: 'Cannot combine with overwrite',
                isTrusted: true,
            })).rejects.toThrow(/cannot be combined with overwrite/i);

            const mgr = new ForgeJobManager(ws);
            await expect(mgr.submit({
                nodeIds: ['a'],
                patchInstructions: 'Forgot mode: patch',
                isTrusted: true,
            })).rejects.toThrow(/patchInstructions.*requires mode="patch"/i);

            await expect(mgr.submit({
                nodeIds: ['a'],
                mode: 'patch',
                overwrite: true,
                patchInstructions: 'Cannot combine with overwrite',
                isTrusted: true,
            })).rejects.toThrow(/cannot be combined with overwrite/i);
        } finally {
            await fs.rm(ws, { recursive: true, force: true }).catch(() => {});
        }
    }, 30_000);

    it('passes overridden signature (not stale disk signature) to decision reviewer, applies tie-break winner selection, and surfaces preForgeWarnings', async () => {
        const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'slate-reviewer-sig-'));
        const seenSignatures: string[] = [];
        // Route deterministically by prompt target & candidate temperature (A=0.1, B=0.28) so concurrent arrival order never flakes
        const llm = await startFakeLlmServer((reqBody) => {
            const userMsg = Array.isArray(reqBody.messages)
                ? String(reqBody.messages.find((m: any) => m.role === 'user')?.content ?? '')
                : '';
            if (userMsg.includes('warn_fn')) {
                return [
                    '### Implementation',
                    '```python',
                    'def warn_fn(x: int) -> int:',
                    '    return x + 1',
                    '```',
                    '### Unit Check',
                    '```python',
                    'def test_warn_fn():',
                    '    assert warn_fn(2) == 3',
                    '```',
                ].join('\n');
            }
            if (Number(reqBody.temperature) > 0.2) {
                return [
                    '### Implementation',
                    '```python',
                    'def add_bonus(x: int, bonus: int = 0) -> int:',
                    '    return bonus + x',
                    '```',
                ].join('\n');
            }
            return [
                '### Implementation',
                '```python',
                'def add_bonus(x: int, bonus: int = 0) -> int:',
                '    return x + bonus',
                '```',
            ].join('\n');
        });
        const mockReviewer: ResolvedDecisionReviewer = {
            when: 'always',
            minConfidence: 0.7,
            provider: {
                provider: 'llama.cpp',
                decide: async (state, questions) => {
                    seenSignatures.push(state.signature);
                    return questions.map(q => ({
                        questionId: q.id,
                        answer: q.id === 'best_candidate'
                            ? q.choices[1]
                            : (q.choices.includes('yes') ? 'yes' : 'none'),
                        probability: 0.95,
                    }));
                },
            },
        };
        try {
            await fs.mkdir(path.join(ws, 'slate', 'nodes'), { recursive: true });
            await fs.writeFile(
                path.join(ws, 'slate', 'slate.json'),
                serializeConfig({
                    slate: 3,
                    name: 'reviewer_sig_demo',
                    language: 'python',
                    llm: { provider: 'llama.cpp', endpoint: llm.url, model: 'local' },
                }),
                'utf8',
            );
            await writePairedNodeToDisk(ws, 'add_bonus', makeNode({
                name: 'add_bonus',
                intent: 'Add optional bonus',
                contract: 'Return x + bonus',
                check: ['def test_add_bonus():', '    assert add_bonus(5) == 5'],
                code: ['def add_bonus(x: int) -> int:', '    return x'],
            }), 'python');
            await writePairedNodeToDisk(ws, 'warn_fn', makeNode({
                name: 'warn_fn',
                intent: 'Increment x',
                contract: 'Implement def warn_fn(x: int, extra_arg: int = 0) -> int returning x + 1',
                code: ['def warn_fn(x: int) -> int:', '    pass'],
            }), 'python');

            const res = await batchForgeWorkspace({
                workspaceRoot: ws,
                nodeIds: ['add_bonus'],
                mode: 'patch',
                patchInstructions: 'Add optional bonus parameter.',
                signature: 'def add_bonus(x: int, bonus: int = 0) -> int:',
                candidates: 2,
                reviewer: mockReviewer,
                isTrusted: true,
            });
            expect(res.forgedCount, JSON.stringify(res.results)).toBe(1);
            expect(res.results[0].tieBreak?.applied).toBe(true);
            expect(res.results[0].tieBreak?.winnerId).toBe('B');
            expect(seenSignatures.length).toBeGreaterThanOrEqual(2);
            for (const sig of seenSignatures) {
                expect(sig).toContain('bonus: int = 0');
            }
            const mergedBonus = await readNodeFromDisk(ws, 'add_bonus', 'python');
            expect(mergedBonus.node.code.join('\n')).toContain('return bonus + x');

            // Verify preForgeWarnings plumbing when contract declares an extra param not in disk stub
            const warnRes = await batchForgeWorkspace({
                workspaceRoot: ws,
                nodeIds: ['warn_fn'],
                isTrusted: true,
            });
            expect(warnRes.forgedCount, JSON.stringify(warnRes.results)).toBe(1);
            expect(warnRes.results[0].warnings?.join(' ')).toContain('extra_arg');
            expect(warnRes.advisories?.join(' ')).toContain('extra_arg');
        } finally {
            await llm.close();
            await fs.rm(ws, { recursive: true, force: true }).catch(() => {});
        }
    }, 30_000);

    it('covers forge_linter fail-closed missing modules, target node.imports diagnostics, _prelude __future__ hoisting, compiledPythonStdinFilename, resolvePythonLinterInvocation, formatLintSummary, parseRuffJsonOutput, and defaultForgeLinterExec', async () => {
        // 1. compiledPythonStdinFilename matches compile/python.ts modulePath rules
        expect(compiledPythonStdinFilename('classify', 'src/app', { projectName: 'My App!' })).toBe('src/app/my_app_.py');
        expect(compiledPythonStdinFilename('a/b/fn', 'src/app', {
            projectName: 'app',
            allNodeIds: ['a/b/fn', 'a/b/sub/other'],
        })).toBe('src/app/a/b/__init__.py');
        expect(compiledPythonStdinFilename('pkg/Service/compute', 'src/app', {
            projectName: 'app',
            classOwner: 'pkg/Service',
            allNodeIds: ['pkg/Service', 'pkg/Service/compute'],
            ownedNodeIds: new Set(['pkg/Service/compute']),
        })).toBe('src/app/pkg.py');

        // 2. _prelude dependency containing `from __future__ import annotations` hoists to line 1 (no SyntaxError)
        const preludeDep = makeNode({
            name: '_prelude',
            kind: 'prelude',
            code: ['from __future__ import annotations', 'SCALE = 2'],
        });
        const fnNode = makeNode({
            name: 'scale',
            imports: ['import os'],
            uses: ['pkg/_prelude'],
            code: ['def scale(x: int) -> int:', '    return x * SCALE'],
        });
        const hWithDep = buildPythonLintHarness(fnNode, 'pkg/scale', new Map([['pkg/_prelude', preludeDep]]), 'src/app');
        const depLines = hWithDep.source.split('\n');
        expect(depLines[0]).toBe('from __future__ import annotations');
        expect(depLines.filter(l => l.includes('from __future__')).length).toBe(1);
        expect(hWithDep.targetImportLines.size).toBe(1);
        const [targetImpRow] = [...hWithDep.targetImportLines];
        expect(depLines[targetImpRow - 1]).toBe('import os');

        // Prelude candidate itself containing `from __future__` retains sibling prelude deps ordered
        // matching `compile/python.ts` `(order, id)`, hoists multiline future imports intact via AST,
        // ignores string interiors, and leaves misplaced future imports in place for Ruff to catch.
        const laterSiblingLimits = makeNode({
            name: 'z_limits',
            kind: 'prelude',
            code: ['LIMIT = 10'],
        });
        const earlierSiblingLimits = makeNode({
            name: 'a_limits',
            kind: 'prelude',
            order: 0,
            code: ['BASE = 5'],
        });
        const futurePreludeCand = makeNode({
            name: '_prelude',
            kind: 'prelude',
            order: 1,
            code: [
                'from __future__ import (',
                '    annotations,',
                ')',
                '',
                'DOC = """',
                'from __future__ import annotations',
                '"""',
                'def default_limit() -> int:',
                '    return BASE + LIMIT * 2',
            ],
        });
        const hPrelCand = buildPythonLintHarness(
            futurePreludeCand,
            'ops/_prelude',
            new Map([['ops/z_limits', laterSiblingLimits], ['ops/a_limits', earlierSiblingLimits]]),
        );
        const hPrelLines = hPrelCand.source.split('\n');
        // Multiline `from __future__ import (...)` hoisted intact as lines 1..3
        expect(hPrelLines.slice(0, 3)).toEqual(['from __future__ import (', '    annotations,', ')']);
        // Earlier prelude (`order: 0`) emits BEFORE candidate; later prelude (`z_limits`) emits AFTER candidate (matching compile/python.ts)
        const baseRow = hPrelLines.findIndex(l => l.trim() === 'BASE = 5') + 1;
        const returnLimitRow = hPrelLines.findIndex(l => l.includes('return BASE + LIMIT * 2')) + 1;
        const laterLimitRow = hPrelLines.findIndex(l => l.trim() === 'LIMIT = 10') + 1;
        expect(baseRow).toBeGreaterThan(3);
        expect(returnLimitRow).toBeGreaterThan(baseRow);
        expect(laterLimitRow).toBeGreaterThan(returnLimitRow);
        // Triple-quoted string interior containing `from __future__` stays intact inside body
        expect(hPrelCand.source).toContain('DOC = """\nfrom __future__ import annotations\n"""');
        expect(hPrelCand.candidateLineMap?.get(returnLimitRow)).toBe(9);
        const prelRuff = parseRuffJsonOutput(JSON.stringify([
            { code: 'F401', message: 'dep noise before', location: { row: baseRow, column: 1 } },
            { code: 'F401', message: 'dep noise after', location: { row: laterLimitRow, column: 1 } },
            { code: 'E999', message: 'real hit', location: { row: returnLimitRow, column: 5 } },
        ]), hPrelCand.candidateStartLine, hPrelCand.candidateEndLine, hPrelCand.targetImportLines, hPrelCand.candidateLineMap);
        expect(prelRuff.diagnostics).toEqual([{ tool: 'ruff', line: 9, column: 5, code: 'E999', message: 'real hit' }]);
        const prelMypy = parseMypyOutput(
            `prel.py:${baseRow}: error: dep noise [misc]\nprel.py:${returnLimitRow}: error: real hit [misc]\n`,
            hPrelCand.candidateStartLine,
            hPrelCand.candidateEndLine,
            'prel.py',
            undefined,
            hPrelCand.targetImportLines,
            hPrelCand.candidateLineMap,
        );
        expect(prelMypy).toEqual([{ tool: 'mypy', line: 9, code: 'misc', message: 'real hit' }]);

        // Misplaced `from __future__` after a statement is NOT hoisted above it (Ruff/Python still catches SyntaxError/F404)
        const misplacedFuture = makeNode({
            name: '_bad_prelude',
            kind: 'prelude',
            code: ['LIMIT = 10', 'from __future__ import annotations'],
        });
        const hMisplaced = buildPythonLintHarness(misplacedFuture, 'ops/_bad_prelude');
        const misplacedLines = hMisplaced.source.split('\n');
        expect(misplacedLines.indexOf('LIMIT = 10')).toBeLessThan(misplacedLines.indexOf('from __future__ import annotations'));

        // Class frame candidate appends owned methods AFTER candidateEndLine so class imports used by owned methods do not false-fail F401
        const clsFrame = makeNode({
            name: 'Loader',
            kind: 'class',
            imports: ['from pathlib import Path', 'import os'],
            code: ['class Loader:', '    root: str'],
        });
        const clsMethod = makeNode({
            name: 'load',
            classOwner: 'pkg/Loader',
            code: ['def load(self, p: Path) -> str:', '    return str(p)'],
        });
        const { collectExpandedDependencies } = await import('../vscode-extension/src/verification_runner');
        const expandedCls = collectExpandedDependencies('pkg/Loader', clsFrame, new Map([['pkg/Loader', clsFrame], ['pkg/Loader/load', clsMethod]]));
        expect(expandedCls.dependencies.has('pkg/Loader/load')).toBe(true);
        const hCls = buildPythonLintHarness(clsFrame, 'pkg/Loader', expandedCls.dependencies);
        const hClsLines = hCls.source.split('\n');
        const loadRow = hClsLines.findIndex(l => l.includes('def load(self, p: Path) -> str:')) + 1;
        expect(loadRow).toBeGreaterThan(hCls.candidateEndLine);
        // Diagnostics inside appended owned method (after candidateEndLine) are filtered out
        expect(parseRuffJsonOutput(
            JSON.stringify([{ code: 'E999', message: 'owned method noise', location: { row: loadRow, column: 5 } }]),
            hCls.candidateStartLine,
            hCls.candidateEndLine,
            hCls.targetImportLines,
            hCls.candidateLineMap,
        ).diagnostics).toEqual([]);

        // Verify both TypeScript AND Python `kind: 'class'` frames with a `check` + owned methods pass `runNodeVerification` cleanly
        const classVerifyWs = await fs.mkdtemp(path.join(os.tmpdir(), 'slate-class-check-verify-'));
        try {
            const tsCls = makeNode({
                name: 'Counter',
                language: 'typescript',
                kind: 'class',
                check: ['test("Counter", () => { const c = new Counter(); expect(c.ping()).toBe(1); });'],
                code: ['export class Counter {', '    value: number = 0;', '}'],
            });
            const tsMeth = makeNode({
                name: 'ping',
                language: 'typescript',
                classOwner: 'pkg/Counter',
                code: ['ping(): number {', '    return 1;', '}'],
            });
            const tsExpanded = collectExpandedDependencies('pkg/Counter', tsCls, new Map([['pkg/Counter', tsCls], ['pkg/Counter/ping', tsMeth]]));
            const tsClassVer = await runNodeVerification({
                workspaceRoot: classVerifyWs,
                node: tsCls,
                nodeId: 'pkg/Counter',
                dependencies: tsExpanded.dependencies,
                isTrusted: true,
                language: 'typescript',
            });
            expect(tsClassVer.state, JSON.stringify(tsClassVer)).toBe('passed');

            const pyCls = makeNode({
                name: 'PyCounter',
                language: 'python',
                kind: 'class',
                check: ['def test_py_counter():', '    c = PyCounter()', '    c.value = 7', '    assert c.value == 7 and c.ping() == 1'],
                code: ['class PyCounter:', '    _val: int = 0'],
            });
            const pyGetter = makeNode({
                name: 'value',
                language: 'python',
                classOwner: 'pkg/PyCounter',
                order: 0,
                code: ['@property', 'def value(self) -> int:', '    return self._val'],
            });
            // Explicitly ordered method with higher `order` (exercises `leftHasOrder && rightHasOrder && left.order !== right.order`)
            const pyReset = makeNode({
                name: 'reset',
                language: 'python',
                classOwner: 'pkg/PyCounter',
                order: 1,
                code: ['def reset(self) -> None:', '    self._val = 0'],
            });
            // Unordered `@value.setter` whose ID (`set_value`) sorts alphabetically BEFORE `value` must still emit AFTER `order: 0` getter
            const pySetter = makeNode({
                name: 'set_value',
                language: 'python',
                classOwner: 'pkg/PyCounter',
                code: ['@value.setter', 'def value(self, v: int) -> None:', '    self._val = v'],
            });
            const pyMeth = makeNode({
                name: 'ping',
                language: 'python',
                classOwner: 'pkg/PyCounter',
                code: ['def ping(self) -> int:', '    return 1'],
            });
            const pyExpanded = collectExpandedDependencies(
                'pkg/PyCounter',
                pyCls,
                new Map([
                    ['pkg/PyCounter', pyCls],
                    ['pkg/PyCounter/set_value', pySetter],
                    ['pkg/PyCounter/reset', pyReset],
                    ['pkg/PyCounter/value', pyGetter],
                    ['pkg/PyCounter/ping', pyMeth],
                ]),
            );
            const pyClassVer = await runNodeVerification({
                workspaceRoot: classVerifyWs,
                node: pyCls,
                nodeId: 'pkg/PyCounter',
                dependencies: pyExpanded.dependencies,
                isTrusted: true,
                language: 'python',
            });
            expect(pyClassVer.state, JSON.stringify(pyClassVer)).toBe('passed');
        } finally {
            await fs.rm(classVerifyWs, { recursive: true, force: true }).catch(() => {});
        }

        // 3. Target node.imports F401/mypy errors reported with line=0, while synthetic dep imports and module-level isort (I001/I002/E402) are excluded
        const depWithImport = makeNode({
            name: 'helper',
            imports: ['import json'],
            code: ['def helper(x: int) -> int:', '    return x'],
        });
        const hImp = buildPythonLintHarness(fnNode, 'pkg/scale', new Map([['pkg/helper', depWithImport]]));
        const hImpLines = hImp.source.split('\n');
        const depJsonRow = hImpLines.findIndex(l => l.trim() === 'import json') + 1;
        const [targetOsRow] = [...hImp.targetImportLines];
        // Target & dependency imports form a single contiguous import block (no synthetic blank line between them)
        expect(depJsonRow).toBe(targetOsRow + 1);
        const ruffImpParsed = parseRuffJsonOutput(JSON.stringify([
            { code: 'F401', message: '`json` unused in dep', location: { row: depJsonRow, column: 8 } },
            { code: 'I001', message: 'Import block is un-sorted or un-formatted', location: { row: targetOsRow, column: 1 } },
            { code: 'I002', message: 'Missing required import', location: { row: targetOsRow, column: 1 } },
            { code: 'E402', message: 'Module level import not at top of file', location: { row: targetOsRow, column: 1 } },
            { code: 'F401', message: '`os` unused in target', location: { row: targetOsRow, column: 8 } },
        ]), hImp.candidateStartLine, hImp.candidateEndLine, hImp.targetImportLines);
        expect(ruffImpParsed.diagnostics).toEqual([
            { tool: 'ruff', line: 0, column: 8, code: 'F401', message: '`os` unused in target' },
        ]);

        const mypyImpOut = [
            `scale.py:${depJsonRow}: error: Dep import error [import-not-found]`,
            `scale.py:${targetOsRow}: error: Target import error [import-not-found]`,
        ].join('\n');
        expect(parseMypyOutput(mypyImpOut, hImp.candidateStartLine, hImp.candidateEndLine, 'scale.py', undefined, hImp.targetImportLines)).toEqual([
            { tool: 'mypy', line: 0, code: 'import-not-found', message: 'Target import error' },
        ]);

        // 4. parseRuffJsonOutput rejects invalid JSON and non-array JSON
        expect(parseRuffJsonOutput('{broken', 1, 5).parseError).toMatch(/Failed to parse ruff JSON output/i);
        expect(parseRuffJsonOutput('{"not":"array"}', 1, 5).parseError).toMatch(/non-array JSON/i);

        // 5. formatLintSummary formats line=0 as `import`, caps >12 diagnostics, and truncates to maxChars
        const manyDiags = Array.from({ length: 15 }, (_, i) => ({
            tool: 'ruff' as const,
            line: i === 0 ? 0 : i,
            code: `E${100 + i}`,
            message: `Diagnostic number ${i}`,
        }));
        const fullSummary = formatLintSummary(manyDiags, [], 2000);
        expect(fullSummary).toContain('[ruff E100] import: Diagnostic number 0');
        expect(fullSummary).toContain('... (3 more lint diagnostic(s))');
        const shortSummary = formatLintSummary(manyDiags, [], 60);
        expect(shortSummary.length).toBeLessThanOrEqual(60);
        expect(shortSummary.endsWith('...')).toBe(true);

        // 6. Fail-closed on `python -m ruff` / `python -m mypy` exitCode=1 + empty stdout (No module named ...),
        //    while exitCode=1 with non-empty preamble-only diagnostics still passes!
        const missingModExec: ForgeLinterExec = async (_cmd, args) => ({
            exitCode: 1,
            stdout: '',
            stderr: args.includes('check') ? 'python: No module named ruff' : 'python: No module named mypy',
        });
        const ruffMissing = await runForgeLinter({
            workspaceRoot: process.cwd(),
            linter: 'ruff',
            node: fnNode,
            nodeId: 'pkg/scale',
            isTrusted: true,
            exec: missingModExec,
        });
        expect(ruffMissing.ok).toBe(false);
        expect(ruffMissing.errors[0]).toMatch(/No module named ruff/);

        const mypyMissing = await runForgeLinter({
            workspaceRoot: process.cwd(),
            linter: 'mypy',
            node: fnNode,
            nodeId: 'pkg/scale',
            isTrusted: true,
            exec: missingModExec,
        });
        expect(mypyMissing.ok).toBe(false);
        expect(mypyMissing.errors[0]).toMatch(/No module named mypy/);

        const preambleOnlyExec: ForgeLinterExec = async (_cmd, args) => {
            if (args.includes('check')) {
                return { exitCode: 1, stdout: JSON.stringify([{ code: 'F401', message: 'preamble', location: { row: 1, column: 1 } }]), stderr: '' };
            }
            const tmpPath = args[args.length - 1];
            return { exitCode: 1, stdout: `${tmpPath}:1: error: preamble only [misc]\n`, stderr: '' };
        };
        const preamblePass = await runForgeLinter({
            workspaceRoot: process.cwd(),
            linter: 'ruff+mypy',
            node: makeNode({ name: 'clean', code: ['def clean(x: int) -> int:', '    return x'] }),
            nodeId: 'pkg/clean',
            dependencies: new Map([['pkg/helper', depWithImport]]),
            isTrusted: true,
            exec: preambleOnlyExec,
        });
        expect(preamblePass.ok, JSON.stringify(preamblePass)).toBe(true);

        // 7. resolvePythonLinterInvocation with pythonPath (sibling binary, -m fallback, .bat/.cmd refusal)
        const fakeVenv = await fs.mkdtemp(path.join(os.tmpdir(), 'slate-venv-resolve-'));
        try {
            const pyBin = path.join(fakeVenv, process.platform === 'win32' ? 'python.exe' : 'python');
            await fs.writeFile(pyBin, '', 'utf8');
            // Without sibling ruff -> falls back to `[pythonPath, '-m', 'ruff']`
            const fallbackInv = resolvePythonLinterInvocation('ruff', fakeVenv, pyBin);
            expect(fallbackInv).toEqual({ command: pyBin, prefixArgs: ['-m', 'ruff'] });

            // With sibling .bat only -> still falls back to `-m ruff` (refuses batch script)
            await fs.writeFile(path.join(fakeVenv, 'ruff.bat'), '@echo pwn', 'utf8');
            expect(resolvePythonLinterInvocation('ruff', fakeVenv, pyBin)).toEqual({ command: pyBin, prefixArgs: ['-m', 'ruff'] });

            // With real sibling binary -> selects sibling directly
            const sibBin = path.join(fakeVenv, process.platform === 'win32' ? 'ruff.exe' : 'ruff');
            await fs.writeFile(sibBin, '', 'utf8');
            expect(resolvePythonLinterInvocation('ruff', fakeVenv, pyBin)).toEqual({ command: sibBin, prefixArgs: [] });
        } finally {
            await fs.rm(fakeVenv, { recursive: true, force: true }).catch(() => {});
        }

        // 8. defaultForgeLinterExec real subprocess: stdout/stderr/stdin, pre-aborted & live AbortSignal, timeout, output cap
        const okSub = await defaultForgeLinterExec(process.execPath, ['-e', 'process.stdout.write("out"); process.stderr.write("err");'], {
            cwd: process.cwd(),
            timeoutMs: 5000,
        });
        expect(okSub.exitCode).toBe(0);
        expect(okSub.stdout).toBe('out');
        expect(okSub.stderr).toBe('err');

        const preAbort = new AbortController();
        preAbort.abort();
        const preAbortedRes = await defaultForgeLinterExec(process.execPath, ['-e', ''], {
            cwd: process.cwd(),
            timeoutMs: 5000,
            signal: preAbort.signal,
        });
        expect(preAbortedRes.aborted).toBe(true);

        const liveAbort = new AbortController();
        setTimeout(() => liveAbort.abort(), 40);
        const liveAbortedRes = await defaultForgeLinterExec(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], {
            cwd: process.cwd(),
            timeoutMs: 5000,
            signal: liveAbort.signal,
        });
        expect(liveAbortedRes.aborted).toBe(true);

        const timedOutRes = await defaultForgeLinterExec(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], {
            cwd: process.cwd(),
            timeoutMs: 80,
        });
        expect(timedOutRes.timedOut).toBe(true);

        const cappedRes = await defaultForgeLinterExec(process.execPath, ['-e', 'process.stdout.write("A".repeat(400000))'], {
            cwd: process.cwd(),
            timeoutMs: 5000,
        });
        expect(cappedRes.exitCode).toBe(0);
        expect(Buffer.byteLength(cappedRes.stdout, 'utf8')).toBeLessThanOrEqual(256 * 1024);
    }, 30_000);

    it('property-tests detectContractSignatureMismatch and buildPythonLintHarness line-offset remapping with seeded fast-check', () => {
        const pyIdentArb = fc.stringMatching(/^[a-z][a-z0-9_]{1,8}$/)
            .filter(s => !['def', 'for', 'in', 'if', 'as', 'is', 'or', 'and', 'not', 'return', 'pass', 'class', 'none', 'true', 'false'].includes(s));

        // Property 1: balanced-paren parameter parser handles arbitrary nested brackets/parens/quoted strings containing commas/parens
        fc.assert(
            fc.property(
                fc.uniqueArray(pyIdentArb, { minLength: 1, maxLength: 4 }),
                fc.constantFrom(
                    'Callable[[int, str], tuple[int, int]]',
                    'dict[str, tuple[int, str]]',
                    'int = (1, 2)[0]',
                    'str = "a, (b), c"',
                    "str = 'x, )y(, z'",
                ),
                (paramNames, typeOrDefault) => {
                    const decl = `def target_fn(${paramNames.map(p => `${p}: ${typeOrDefault}`).join(', ')}) -> None`;
                    expect(detectContractSignatureMismatch(
                        'mod/target_fn',
                        'target_fn',
                        decl,
                        paramNames.map(name => ({ name })),
                        'python',
                    )).toBeNull();

                    // Adding an extra param in the contract must ALWAYS be flagged
                    const extraDecl = `def target_fn(${[...paramNames, 'extra_param'].map(p => `${p}: ${typeOrDefault}`).join(', ')}) -> None`;
                    const mismatch = detectContractSignatureMismatch(
                        'mod/target_fn',
                        'target_fn',
                        extraDecl,
                        paramNames.map(name => ({ name })),
                        'python',
                    );
                    expect(mismatch).not.toBeNull();
                    expect(mismatch!).toContain('extra_param');
                },
            ),
            { seed: 20261229, numRuns: 50 },
        );

        // Property 2: buildPythonLintHarness + parseRuffJsonOutput/parseMypyOutput line remapping invariants
        fc.assert(
            fc.property(
                fc.uniqueArray(fc.constantFrom('import math', 'import os', 'import re', 'import sys'), { minLength: 0, maxLength: 3 }),
                fc.uniqueArray(fc.constantFrom('import json', 'import time'), { minLength: 0, maxLength: 2 }),
                fc.integer({ min: 1, max: 6 }),
                (targetImports, depImports, extraBodyLines) => {
                    const body = [
                        'def sample(x: int) -> int:',
                        ...Array.from({ length: extraBodyLines }, (_, i) => `    v${i} = x + ${i}`),
                        '    return x',
                    ];
                    const node = makeNode({ name: 'sample', imports: targetImports, code: body });
                    const dep = makeNode({ name: 'dep_fn', imports: depImports, code: ['def dep_fn(a: int) -> int:', '    return a'] });
                    const harness = buildPythonLintHarness(node, 'pkg/sample', new Map([['pkg/dep_fn', dep]]));

                    // Candidate span length MUST equal body.length
                    expect(harness.candidateEndLine - harness.candidateStartLine + 1).toBe(body.length);

                    // Every candidate line k in [0..body.length-1] remaps to exact 1-based k+1 in both ruff and mypy
                    const k = extraBodyLines; // last line (`return x`)
                    const targetRow = harness.candidateStartLine + k;
                    const ruffHit = parseRuffJsonOutput(
                        JSON.stringify([{ code: 'E999', message: 'hit', location: { row: targetRow, column: 1 } }]),
                        harness.candidateStartLine,
                        harness.candidateEndLine,
                        harness.targetImportLines,
                    );
                    expect(ruffHit.diagnostics).toHaveLength(1);
                    expect(ruffHit.diagnostics[0].line).toBe(k + 1);

                    const mypyHit = parseMypyOutput(
                        `sample.py:${targetRow}: error: hit [misc]`,
                        harness.candidateStartLine,
                        harness.candidateEndLine,
                        'sample.py',
                        undefined,
                        harness.targetImportLines,
                    );
                    expect(mypyHit).toHaveLength(1);
                    expect(mypyHit[0].line).toBe(k + 1);

                    // Every target import row remaps to line=0, while non-target preamble row 1 is excluded
                    for (const impRow of harness.targetImportLines) {
                        const impHit = parseRuffJsonOutput(
                            JSON.stringify([{ code: 'F401', message: 'unused', location: { row: impRow, column: 1 } }]),
                            harness.candidateStartLine,
                            harness.candidateEndLine,
                            harness.targetImportLines,
                        );
                        expect(impHit.diagnostics).toEqual([{ tool: 'ruff', line: 0, column: 1, code: 'F401', message: 'unused' }]);
                    }
                    if (!harness.targetImportLines.has(1) && harness.candidateStartLine > 1) {
                        const preambleIgnored = parseRuffJsonOutput(
                            JSON.stringify([{ code: 'F401', message: 'noise', location: { row: 1, column: 1 } }]),
                            harness.candidateStartLine,
                            harness.candidateEndLine,
                            harness.targetImportLines,
                        );
                        expect(preambleIgnored.diagnostics).toEqual([]);
                    }
                },
            ),
            { seed: 20261229, numRuns: 50 },
        );

        // Property 3: normalizePythonDefaultExpr whitespace/comment invariance & String/FormatString/escape preservation
        fc.assert(
            fc.property(
                fc.integer({ min: 0, max: 99 }),
                fc.integer({ min: 0, max: 99 }),
                fc.stringMatching(/^[a-z0-9]{1,6}$/),
                fc.constantFrom(' ', '   ', '\t'),
                (a, b, word, wsPad) => {
                    // Whitespace and trailing inline `# comment` around tuples/dicts/arithmetic normalize identically
                    expect(normalizePythonDefaultExpr(`(${a},${wsPad}${b})`)).toBe(normalizePythonDefaultExpr(`(${a}, ${b})`));
                    expect(normalizePythonDefaultExpr(`{"k":${wsPad}${a}}  # default note`)).toBe(normalizePythonDefaultExpr(`{"k": ${a}}`));
                    // String literal internal spacing & escapes are preserved verbatim
                    expect(normalizePythonDefaultExpr(`"${word}\\"${wsPad}x"`)).not.toBe(normalizePythonDefaultExpr(`"${word}\\"x"`));
                    expect(normalizePythonDefaultExpr(`"${word}\\\\${a}"`)).toBe(`"${word}\\\\${a}"`);
                    // FormatString (`f"..."`) internal spacing is preserved verbatim
                    expect(normalizePythonDefaultExpr(`f"${word}${wsPad}{x}"`)).not.toBe(normalizePythonDefaultExpr(`f"${word}{x}"`));
                    expect(normalizePythonDefaultExpr(`f"${word} {x}"`)).toBe(`f"${word} {x}"`);
                    // Empty / null / undefined stay empty and never equal explicit defaults
                    expect(normalizePythonDefaultExpr(null)).toBe('');
                    expect(normalizePythonDefaultExpr(undefined)).toBe('');
                    expect(normalizePythonDefaultExpr(`${a}`)).not.toBe('');
                },
            ),
            { seed: 20261229, numRuns: 50 },
        );

        // Property 4: AST-exact prelude splitting, `comparePreludeOrder` strict weak order, and `candidateLineMap` fidelity
        fc.assert(
            fc.property(
                fc.array(fc.constantFrom('# header note', ''), { minLength: 0, maxLength: 3 }),
                fc.constantFrom(
                    null,
                    ['"Module documentation."'],
                    ['("Parenthesized documentation.")'],
                    ['("Continued "', ' "documentation.")'],
                ),
                fc.constantFrom(
                    ['from __future__ import annotations'],
                    ['from __future__ import (', '    annotations,', ')'],
                ),
                fc.constantFrom('\n', '\r\n'),
                fc.integer({ min: 1, max: 4 }),
                (leadingNoise, docstringLines, futureLines, eol, bodyCount) => {
                    const bodyLines = [
                        ...Array.from({ length: bodyCount }, (_, i) => `VAL_${i} = ${i}`),
                        'DOC_STR = """',
                        'from __future__ import annotations',
                        '"""',
                    ];
                    const fullLines = [
                        ...leadingNoise,
                        ...(docstringLines ?? []),
                        ...futureLines,
                        '',
                        ...bodyLines,
                    ];
                    const raw = fullLines.join(eol);
                    const split = splitLeadingFutureImportsAst(raw);
                    expect(split.futures).toHaveLength(1);
                    expect(split.futures[0].lines).toEqual(futureLines);
                    // Triple-quoted string interior containing `from __future__` must never be stripped
                    expect(split.remaining).toContain('DOC_STR = """\nfrom __future__ import annotations\n"""');

                    // Build full lint harness with a helper dep (forces preamble insertion) and verify exact candidateLineMap
                    const prelNode = makeNode({ name: '_prelude', kind: 'prelude', code: raw.split(eol) });
                    const helperDep = makeNode({ name: 'helper', code: ['def helper(x: int) -> int:', '    return x'] });
                    const h = buildPythonLintHarness(prelNode, 'ops/_prelude', new Map([['ops/helper', helperDep]]));
                    const hLines = h.source.split('\n');
                    // Leading module docstring (when present) stays at line 1 BEFORE `from __future__` (Ruff D100 + PEP 236 compliant)
                    const expectedHeader = [...(docstringLines ?? []), ...futureLines];
                    expect(hLines.slice(0, expectedHeader.length)).toEqual(expectedHeader);
                    // Every body assignment line remaps via `candidateLineMap` to its exact 1-based original line
                    const lastAssign = `VAL_${bodyCount - 1} = ${bodyCount - 1}`;
                    const expectedOrigLine = fullLines.indexOf(lastAssign) + 1;
                    const harnessRow = hLines.indexOf(lastAssign) + 1;
                    expect(harnessRow).toBeGreaterThan(0);
                    expect(h.candidateLineMap?.get(harnessRow)).toBe(expectedOrigLine);

                    // Misplaced `from __future__` after a real assignment, bytes literal `(b"...")`, f-string `f"..."`, or post-future string must NEVER be hoisted
                    const badRaw = ['X = 1', ...futureLines].join(eol);
                    expect(splitLeadingFutureImportsAst(badRaw).futures).toEqual([]);
                    expect(splitLeadingFutureImportsAst(['(b"notes")', ...futureLines].join(eol)).futures).toEqual([]);
                    expect(splitLeadingFutureImportsAst(['(f"notes")', ...futureLines].join(eol)).futures).toEqual([]);
                    expect(splitLeadingFutureImportsAst(['"a" b"b"', ...futureLines].join(eol)).futures).toEqual([]);
                    const postFutureDoc = ['from __future__ import annotations', '"not a docstring"', 'from __future__ import generator_stop'].join(eol);
                    expect(splitLeadingFutureImportsAst(postFutureDoc).futures).toHaveLength(1);
                },
            ),
            { seed: 20261229, numRuns: 50 },
        );

        const preludeItemArb = fc.record({
            id: fc.constantFrom('ops/_prelude', 'ops/a_init', 'ops/m_mid', 'ops/z_tail'),
            order: fc.option(fc.integer({ min: 0, max: 3 }), { nil: undefined }),
        });
        fc.assert(
            fc.property(preludeItemArb, preludeItemArb, preludeItemArb, (a, b, c) => {
                const nA = makeNode({ name: 'p', kind: 'prelude', code: ['X = 1'], ...(a.order !== undefined ? { order: a.order } : {}) });
                const nB = makeNode({ name: 'p', kind: 'prelude', code: ['X = 1'], ...(b.order !== undefined ? { order: b.order } : {}) });
                const nC = makeNode({ name: 'p', kind: 'prelude', code: ['X = 1'], ...(c.order !== undefined ? { order: c.order } : {}) });
                // Irreflexive
                expect(comparePreludeOrder(a.id, nA, a.id, nA)).toBe(0);
                // Antisymmetric
                const ab = Math.sign(comparePreludeOrder(a.id, nA, b.id, nB));
                const ba = Math.sign(comparePreludeOrder(b.id, nB, a.id, nA));
                expect(ab + ba).toBe(0);
                // Transitive
                const bc = Math.sign(comparePreludeOrder(b.id, nB, c.id, nC));
                const ac = Math.sign(comparePreludeOrder(a.id, nA, c.id, nC));
                if (ab <= 0 && bc <= 0) expect(ac).toBeLessThanOrEqual(0);
                // Explicit order always precedes undefined order; equal orders tie-break via localeCompare
                if (a.order !== undefined && b.order === undefined) {
                    expect(comparePreludeOrder(a.id, nA, b.id, nB)).toBeLessThan(0);
                }
                if (a.order === b.order) {
                    expect(Math.sign(comparePreludeOrder(a.id, nA, b.id, nB))).toBe(Math.sign(a.id.localeCompare(b.id)));
                }
            }),
            { seed: 20261229, numRuns: 50 },
        );
    });
});
