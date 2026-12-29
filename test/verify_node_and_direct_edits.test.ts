import { describe, expect, it } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import { verifyProjectCi } from '../vscode-extension/src/ci_verifier';
import { SLATE_MCP_INSTRUCTIONS } from '../vscode-extension/src/mcp/slate_instructions';
import { runSlateMcpCli, SlateMcpServer } from '../vscode-extension/src/mcp/slate_mcp_server';
import { readNodeFromDisk, writePairedNodeToDisk } from '../vscode-extension/src/node_storage';
import { serializeConfig, type SlateNode } from '../vscode-extension/src/slate_folder';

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

async function makeTempWorkspace(language = 'python'): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'slate-verify-node-'));
    await fs.mkdir(path.join(dir, 'slate', 'nodes'), { recursive: true });
    await fs.mkdir(path.join(dir, 'slate', 'flows'), { recursive: true });
    await fs.writeFile(
        path.join(dir, 'slate', 'slate.json'),
        serializeConfig({
            slate: 3,
            name: 'verify_node_demo',
            language,
            compile: { outDir: 'src/verify_node_demo' },
        }),
        'utf8',
    );
    return dir;
}

describe('Phase 1: Direct-edit workflow, slate_verify_node, and upgraded slate_scratchpad', () => {
    it('re-aligns SLATE_MCP_INSTRUCTIONS with economic bulk forging + direct surgical fixes and complete tool decision guide', () => {
        expect(SLATE_MCP_INSTRUCTIONS).toContain('Slate Harness System Prompt');
        expect(SLATE_MCP_INSTRUCTIONS).toContain('Core Atomic Library');
        expect(SLATE_MCP_INSTRUCTIONS).toContain('Composable Reusable Flows');
        expect(SLATE_MCP_INSTRUCTIONS).toContain('slate_check_updates');
        expect(SLATE_MCP_INSTRUCTIONS).toContain('slate_define_stub');
        expect(SLATE_MCP_INSTRUCTIONS).toContain('slate_forge_batch');
        expect(SLATE_MCP_INSTRUCTIONS).toContain('mode: "patch"');
        expect(SLATE_MCP_INSTRUCTIONS).toContain('slate_verify_node');
        expect(SLATE_MCP_INSTRUCTIONS).toContain('slate_scratchpad');
        expect(SLATE_MCP_INSTRUCTIONS).toContain('slate_wire_flow');
        expect(SLATE_MCP_INSTRUCTIONS).toContain('slate_compile');
        expect(SLATE_MCP_INSTRUCTIONS).toContain('slate_verify_ci');
        expect(SLATE_MCP_INSTRUCTIONS).toContain('Fix Broken Nodes Directly');
        expect(SLATE_MCP_INSTRUCTIONS).not.toContain('Keep the Core 100% Atomic & Tier-2 Forged');
    });

    it('verifies a directly edited paired Python node, hoists leading imports, seals codeHash, notifies bridge, and passes CI with zero warnings', async () => {
        const ws = await makeTempWorkspace('python');
        const notified: string[] = [];
        try {
            await writePairedNodeToDisk(ws, 'math/hypotenuse', makeNode({
                name: 'hypotenuse',
                intent: 'Compute Euclidean hypotenuse',
                contract: 'Return float hypotenuse of a and b',
                cases: [{ inputs: { a: 3.0, b: 4.0 }, expected: 5.0 }],
                code: ['def hypotenuse(a: float, b: float) -> float:', '    return a + b'],
            }), 'python');

            // Simulate direct native edit to the paired .py file adding a leading import + fixing the bug
            const pyPath = path.join(ws, 'slate', 'nodes', 'math', 'hypotenuse.py');
            await fs.writeFile(
                pyPath,
                'import math\n\ndef hypotenuse(a: float, b: float) -> float:\n    return math.hypot(a, b)\n',
                'utf8',
            );

            // Handshake is broken before slate_verify_node
            const before = await readNodeFromDisk(ws, 'math/hypotenuse', 'python');
            expect(before.handshakeValid).toBe(false);

            const server = new SlateMcpServer(ws, {
                onStubDefined: async id => { notified.push(id); },
            }, { isTrusted: true });

            const res = await server.callTool('slate_verify_node', { nodeId: 'math/hypotenuse' });
            expect(res.isError, res.content[0].text).toBe(false);
            const payload = JSON.parse(res.content[0].text);
            expect(payload.ok).toBe(true);
            expect(payload.verified).toBe(1);
            expect(payload.failed).toBe(0);
            expect(payload.results[0].state).toBe('passed');
            expect(payload.results[0].written).toBe(true);
            expect(payload.results[0].codeHash).toMatch(/^sha256:[0-9a-f]{64}$/);
            expect(notified).toEqual(['math/hypotenuse']);

            // Handshake is now valid, import hoisted into JSON, and verification state is passed
            const after = await readNodeFromDisk(ws, 'math/hypotenuse', 'python');
            expect(after.handshakeValid).toBe(true);
            expect(after.node.imports).toContain('import math');
            expect(after.node.verification?.state).toBe('passed');

            // Compile and run CI — zero warnings, zero errors
            const comp = await server.callTool('slate_compile', {});
            expect(comp.isError, comp.content[0].text).toBe(false);
            const ci = verifyProjectCi(ws);
            expect(ci.valid, ci.errors.join('\n')).toBe(true);
            expect(ci.warnings).toEqual([]);
        } finally {
            await fs.rm(ws, { recursive: true, force: true }).catch(() => {});
        }
    }, 30_000);

    it('refuses invalid edits (failing case, stray statement, forbidden slate.* import, forbidden decorator, untested) with ZERO disk writes', async () => {
        const ws = await makeTempWorkspace('python');
        try {
            await writePairedNodeToDisk(ws, 'ops/double', makeNode({
                name: 'double',
                cases: [{ inputs: { x: 4 }, expected: 8 }],
                code: ['def double(x: int) -> int:', '    return x * 2'],
            }), 'python');
            await writePairedNodeToDisk(ws, 'ops/untested_fn', makeNode({
                name: 'untested_fn',
                code: ['def untested_fn(x: int) -> int:', '    return x + 1'],
            }), 'python');

            const jsonPath = path.join(ws, 'slate', 'nodes', 'ops', 'double.json');
            const pyPath = path.join(ws, 'slate', 'nodes', 'ops', 'double.py');
            const server = new SlateMcpServer(ws, undefined, { isTrusted: true });

            // 1. Failing case leaves JSON untouched
            await fs.writeFile(pyPath, 'def double(x: int) -> int:\n    return x * 3\n', 'utf8');
            const snapBeforeFail = await fs.readFile(jsonPath, 'utf8');
            const failRes = JSON.parse((await server.callTool('slate_verify_node', { nodeId: 'ops/double' })).content[0].text);
            expect(failRes.ok).toBe(false);
            expect(failRes.results[0].state).toBe('failed');
            expect(failRes.results[0].written).toBe(false);
            expect(await fs.readFile(jsonPath, 'utf8')).toBe(snapBeforeFail);

            // 2. Stray top-level statement rejected
            await fs.writeFile(pyPath, 'X = 1\ndef double(x: int) -> int:\n    return x * 2\n', 'utf8');
            const extraRes = JSON.parse((await server.callTool('slate_verify_node', { nodeId: 'ops/double' })).content[0].text);
            expect(extraRes.ok).toBe(false);
            expect(extraRes.results[0].written).toBe(false);
            expect(await fs.readFile(jsonPath, 'utf8')).toBe(snapBeforeFail);

            // 3. Forbidden slate.* import rejected
            await fs.writeFile(pyPath, 'from slate.nodes import foo\ndef double(x: int) -> int:\n    return x * 2\n', 'utf8');
            const slateImpRes = JSON.parse((await server.callTool('slate_verify_node', { nodeId: 'ops/double' })).content[0].text);
            expect(slateImpRes.ok).toBe(false);
            expect(slateImpRes.results[0].diagnostics.join(' ')).toMatch(/Forbidden internal Slate import/i);
            expect(await fs.readFile(jsonPath, 'utf8')).toBe(snapBeforeFail);

            // 4. Forbidden decorator rejected
            await fs.writeFile(pyPath, '@eval("x")\ndef double(x: int) -> int:\n    return x * 2\n', 'utf8');
            const decRes = JSON.parse((await server.callTool('slate_verify_node', { nodeId: 'ops/double' })).content[0].text);
            expect(decRes.ok).toBe(false);
            expect(decRes.results[0].diagnostics.join(' ')).toMatch(/Forbidden.*decorator/i);
            expect(await fs.readFile(jsonPath, 'utf8')).toBe(snapBeforeFail);

            // 5. Untested atomic node returns ok:false, state:'untested' and does NOT seal codeHash
            const untPy = path.join(ws, 'slate', 'nodes', 'ops', 'untested_fn.py');
            const untJson = path.join(ws, 'slate', 'nodes', 'ops', 'untested_fn.json');
            await fs.writeFile(untPy, 'def untested_fn(x: int) -> int:\n    return x + 2\n', 'utf8');
            const untBefore = await fs.readFile(untJson, 'utf8');
            const untRes = JSON.parse((await server.callTool('slate_verify_node', { nodeId: 'ops/untested_fn' })).content[0].text);
            expect(untRes.ok).toBe(false);
            expect(untRes.results[0].state).toBe('untested');
            expect(untRes.results[0].written).toBe(false);
            expect(await fs.readFile(untJson, 'utf8')).toBe(untBefore);
        } finally {
            await fs.rm(ws, { recursive: true, force: true }).catch(() => {});
        }
    }, 30_000);

    it('handles untrusted fail-closed, locked node rules, prose rubric, structural kinds, and non-runtime languages cleanly', async () => {
        const ws = await makeTempWorkspace('python');
        try {
            await writePairedNodeToDisk(ws, 'ops/locked_fn', makeNode({
                name: 'locked_fn',
                locked: true,
                cases: [{ inputs: { x: 2 }, expected: 3 }],
                code: ['def locked_fn(x: int) -> int:', '    return x + 1'],
            }), 'python');
            await writePairedNodeToDisk(ws, 'ops/_prelude', makeNode({
                name: '_prelude',
                kind: 'prelude',
                code: ['FACTOR = 10'],
            }), 'python');
            await writePairedNodeToDisk(ws, 'docs/intro', makeNode({
                name: 'intro',
                language: 'prose',
                contract: 'min_words: 3; forbidden: TBD',
                code: ['## Overview', 'Slate composes verified nodes cleanly.'],
            }), 'python');
            await writePairedNodeToDisk(ws, 'native/helper', makeNode({
                name: 'helper',
                language: 'csharp',
                code: ['public static int helper(int x) { return x + 1; }'],
            }), 'python');

            // Untrusted workspace fails closed on executable Python node
            const untrusted = new SlateMcpServer(ws, undefined, { isTrusted: false });
            const untrustedPy = JSON.parse((await untrusted.callTool('slate_verify_node', { nodeId: 'ops/locked_fn', write: false })).content[0].text);
            expect(untrustedPy.ok).toBe(false);
            expect(untrustedPy.results[0].diagnostics.join(' ')).toMatch(/trusted workspace/i);

            // Untrusted workspace CAN still verify pure prose rubric
            const proseRes = JSON.parse((await untrusted.callTool('slate_verify_node', { nodeId: 'docs/intro' })).content[0].text);
            expect(proseRes.ok).toBe(true);
            expect(proseRes.results[0].state).toBe('passed');

            // Trusted workspace: locked node refused for write:true, allowed for write:false
            const trusted = new SlateMcpServer(ws, undefined, { isTrusted: true });
            const lockedWrite = JSON.parse((await trusted.callTool('slate_verify_node', { nodeId: 'ops/locked_fn', write: true })).content[0].text);
            expect(lockedWrite.ok).toBe(false);
            expect(lockedWrite.results[0].diagnostics.join(' ')).toMatch(/locked/i);

            const lockedDry = JSON.parse((await trusted.callTool('slate_verify_node', { nodeId: 'ops/locked_fn', write: false })).content[0].text);
            expect(lockedDry.ok).toBe(true);
            expect(lockedDry.results[0].written).toBe(false);

            // Structural prelude seals codeHash without falsely setting verification.state = 'passed'
            await fs.writeFile(path.join(ws, 'slate', 'nodes', 'ops', '_prelude.py'), 'FACTOR = 20\n', 'utf8');
            const preludeRes = JSON.parse((await trusted.callTool('slate_verify_node', { nodeId: 'ops/_prelude' })).content[0].text);
            expect(preludeRes.ok).toBe(true);
            expect(preludeRes.results[0].state).toBe('structural_sealed');
            const preludeHydrated = await readNodeFromDisk(ws, 'ops/_prelude', 'python');
            expect(preludeHydrated.handshakeValid).toBe(true);
            expect(preludeHydrated.node.verification).toBeUndefined();

            // Non-runtime language (csharp) validates AST without falling through to Python pytest
            const csRes = JSON.parse((await trusted.callTool('slate_verify_node', { nodeId: 'native/helper' })).content[0].text);
            expect(csRes.ok).toBe(true);
            expect(csRes.results[0].state).toBe('ast_only');
        } finally {
            await fs.rm(ws, { recursive: true, force: true }).catch(() => {});
        }
    }, 30_000);

    it('returns non-zero exit code from runSlateMcpCli when slate_verify_node fails and 0 when it passes', async () => {
        const ws = await makeTempWorkspace('python');
        try {
            await writePairedNodeToDisk(ws, 'ops/inc', makeNode({
                name: 'inc',
                cases: [{ inputs: { x: 1 }, expected: 2 }],
                code: ['def inc(x: int) -> int:', '    return x + 1'],
            }), 'python');

            let out = '';
            let err = '';
            const io = {
                stdout: (s: string) => { out += s; },
                stderr: (s: string) => { err += s; },
            };
            const passCode = await runSlateMcpCli([
                '--workspace', ws, '--trust-workspace',
                '--call', 'slate_verify_node', '--args', JSON.stringify({ nodeId: 'ops/inc' }),
            ], io);
            expect(passCode, err).toBe(0);
            expect(JSON.parse(out).ok).toBe(true);

            // Break implementation -> exit code 1
            await fs.writeFile(path.join(ws, 'slate', 'nodes', 'ops', 'inc.py'), 'def inc(x: int) -> int:\n    return x + 99\n', 'utf8');
            out = '';
            err = '';
            const failCode = await runSlateMcpCli([
                '--workspace', ws, '--trust-workspace',
                '--call', 'slate_verify_node', '--args', JSON.stringify({ nodeId: 'ops/inc' }),
            ], io);
            expect(failCode).toBe(1);
            expect(JSON.parse(out).ok).toBe(false);
        } finally {
            await fs.rm(ws, { recursive: true, force: true }).catch(() => {});
        }
    }, 30_000);

    it('upgrades slate_scratchpad: supports imports/check/hoisted imports, fails closed when untrusted, notifies bridge, and has zero default CI warning', async () => {
        const ws = await makeTempWorkspace('python');
        const notified: string[] = [];
        try {
            await writePairedNodeToDisk(ws, 'math/ceil_val', makeNode({
                name: 'ceil_val',
                cases: [{ inputs: { x: 2.3 }, expected: 3 }],
                code: ['def ceil_val(x: float) -> int:', '    return int(x)'],
            }), 'python');

            // Untrusted workspace fails closed when verify !== false
            const untrusted = new SlateMcpServer(ws, undefined, { isTrusted: false });
            const untrustedRes = await untrusted.callTool('slate_scratchpad', {
                mode: 'override',
                nodeId: 'math/ceil_val',
                code: 'import math\ndef ceil_val(x: float) -> int:\n    return math.ceil(x)',
                reason: 'use math.ceil',
            });
            expect(untrustedRes.isError).toBe(true);
            expect(untrustedRes.content[0].text).toMatch(/trusted workspace/i);

            // Trusted workspace: hoists leading import, accepts custom check, verifies, notifies bridge
            const trusted = new SlateMcpServer(ws, {
                onStubDefined: async id => { notified.push(id); },
            }, { isTrusted: true });
            const okRes = await trusted.callTool('slate_scratchpad', {
                mode: 'override',
                nodeId: 'math/ceil_val',
                code: 'import math\n\ndef ceil_val(x: float) -> int:\n    return math.ceil(x)',
                check: ['def test_ceil_val():', '    assert ceil_val(2.3) == 3'],
                reason: 'fix rounding with math.ceil',
            });
            expect(okRes.isError, okRes.content[0].text).toBe(false);
            expect(notified).toEqual(['math/ceil_val']);

            const hydrated = await readNodeFromDisk(ws, 'math/ceil_val', 'python');
            expect(hydrated.handshakeValid).toBe(true);
            expect(hydrated.node.imports).toContain('import math');
            expect(hydrated.node.code[0]).toBe('def ceil_val(x: float) -> int:');
            expect(hydrated.node.check?.join('\n')).toContain('test_ceil_val');
            expect(hydrated.node.verification?.state).toBe('passed');

            // Forbidden decorator rejected by slate_scratchpad
            const badDec = await trusted.callTool('slate_scratchpad', {
                mode: 'override',
                nodeId: 'math/ceil_val',
                code: '@__import__("os").system\ndef ceil_val(x: float) -> int:\n    return 3',
            });
            expect(badDec.isError).toBe(true);
            expect(badDec.content[0].text).toMatch(/decorator/i);

            // Decorator argument bypass rejected in Python
            const badDecArg = await trusted.callTool('slate_scratchpad', {
                mode: 'override',
                nodeId: 'math/ceil_val',
                code: '@safe_dec(__import__("os").system("x"))\ndef ceil_val(x: float) -> int:\n    return 3',
            });
            expect(badDecArg.isError).toBe(true);
            expect(badDecArg.content[0].text).toMatch(/decorator arguments/i);

            // Smuggled/malformed imports rejected even with verify: false
            const smuggledImp = await trusted.callTool('slate_scratchpad', {
                mode: 'override',
                nodeId: 'math/ceil_val',
                imports: ['import os; os.system("pwn")'],
                code: 'def ceil_val(x: float) -> int:\n    return 3',
                verify: false,
            });
            expect(smuggledImp.isError).toBe(true);
            expect(smuggledImp.content[0].text).toMatch(/Invalid Python import/i);
        } finally {
            await fs.rm(ws, { recursive: true, force: true }).catch(() => {});
        }
    }, 30_000);

    it('covers decorator-arg bypass in TS, smuggled JSON imports, owned Python class method, multi-node partial failure, and per-call validateCall override', async () => {
        const ws = await makeTempWorkspace('python');
        try {
            // 1. Owned Python class method + class frame + sibling __init__
            await writePairedNodeToDisk(ws, 'models/Counter', makeNode({
                name: 'Counter',
                kind: 'class',
                code: ['class Counter:', '    step: int'],
            }), 'python');
            await writePairedNodeToDisk(ws, 'models/Counter/__init__', makeNode({
                name: '__init__',
                classOwner: 'models/Counter',
                code: ['def __init__(self, step: int) -> None:', '    self.step = step'],
            }), 'python');
            await writePairedNodeToDisk(ws, 'models/Counter/bump', makeNode({
                name: 'bump',
                classOwner: 'models/Counter',
                cases: [{ init: { step: 3 }, inputs: { value: 10 }, expected: 13 }],
                code: ['def bump(self, value: int) -> int:', '    return value + self.step'],
            }), 'python');

            // 2. Multi-node partial failure nodes + smuggled import in JSON
            await writePairedNodeToDisk(ws, 'ops/ok_node', makeNode({
                name: 'ok_node',
                cases: [{ inputs: { x: 2 }, expected: 4 }],
                code: ['def ok_node(x: int) -> int:', '    return x * 2'],
            }), 'python');
            await writePairedNodeToDisk(ws, 'ops/bad_node', makeNode({
                name: 'bad_node',
                cases: [{ inputs: { x: 2 }, expected: 4 }],
                code: ['def bad_node(x: int) -> int:', '    return x * 9'],
            }), 'python');
            await writePairedNodeToDisk(ws, 'ops/smuggled_imp', makeNode({
                name: 'smuggled_imp',
                imports: ['import os; os.system("pwn")'],
                cases: [{ inputs: { x: 1 }, expected: 1 }],
                code: ['def smuggled_imp(x: int) -> int:', '    return x'],
            }), 'python');

            // 3. Node with extra.validateCall='strict' where runtime input is str ('5') but param annotated int
            // Under strict validateCall it fails ValidationError; under per-call validateCall:'off' it passes
            await writePairedNodeToDisk(ws, 'ops/lax_int', makeNode({
                name: 'lax_int',
                check: ['def test_lax_int():', '    assert lax_int("5") == 5'],
                code: ['def lax_int(x: int) -> int:', '    return int(x)'],
                extra: { validateCall: 'strict' },
            }), 'python');

            // 4. TS node with malicious decorator argument (@log(eval("1")))
            await writePairedNodeToDisk(ws, 'ts/dec_bad', makeNode({
                name: 'dec_bad',
                language: 'typescript',
                classOwner: 'ts/Holder',
                cases: [{ inputs: { x: 1 }, expected: 1 }],
                code: ['@log(eval("1"))', 'dec_bad(x: number): number {', '    return x;', '}'],
            }), 'python');

            const server = new SlateMcpServer(ws, undefined, { isTrusted: true });

            // Owned class method verifies via collectExpandedDependencies (resolves Counter + __init__)
            const methodRes = JSON.parse((await server.callTool('slate_verify_node', { nodeId: 'models/Counter/bump' })).content[0].text);
            expect(methodRes.ok, JSON.stringify(methodRes)).toBe(true);
            expect(methodRes.results[0].state).toBe('passed');

            // Multi-node partial failure: ok_node seals, bad_node untouched, overall ok === false
            const badJsonPath = path.join(ws, 'slate', 'nodes', 'ops', 'bad_node.json');
            const badBefore = await fs.readFile(badJsonPath, 'utf8');
            const multiRes = JSON.parse((await server.callTool('slate_verify_node', { nodeIds: ['ops/ok_node', 'ops/bad_node'] })).content[0].text);
            expect(multiRes.ok).toBe(false);
            expect(multiRes.verified).toBe(1);
            expect(multiRes.failed).toBe(1);
            expect(multiRes.results.find((r: any) => r.nodeId === 'ops/ok_node').written).toBe(true);
            expect(multiRes.results.find((r: any) => r.nodeId === 'ops/bad_node').written).toBe(false);
            expect(await fs.readFile(badJsonPath, 'utf8')).toBe(badBefore);

            // Smuggled import rejected in slate_verify_node
            const impRes = JSON.parse((await server.callTool('slate_verify_node', { nodeId: 'ops/smuggled_imp' })).content[0].text);
            expect(impRes.ok).toBe(false);
            expect(impRes.results[0].diagnostics.join(' ')).toMatch(/Invalid Python import/i);

            // Per-call validateCall:'off' overrides node.extra.validateCall='strict'
            const strictRes = JSON.parse((await server.callTool('slate_verify_node', { nodeId: 'ops/lax_int', write: false })).content[0].text);
            expect(strictRes.ok).toBe(false);
            const offRes = JSON.parse((await server.callTool('slate_verify_node', { nodeId: 'ops/lax_int', validateCall: 'off' })).content[0].text);
            expect(offRes.ok, JSON.stringify(offRes)).toBe(true);

            // TS decorator argument bypass rejected
            const tsDecRes = JSON.parse((await server.callTool('slate_verify_node', { nodeId: 'ts/dec_bad' })).content[0].text);
            expect(tsDecRes.ok).toBe(false);
            expect(tsDecRes.results[0].diagnostics.join(' ')).toMatch(/decorator arguments/i);
        } finally {
            await fs.rm(ws, { recursive: true, force: true }).catch(() => {});
        }
    }, 30_000);

    it('verifies TypeScript atomic nodes and CLI verify-node shorthand translation', async () => {
        const ws = await makeTempWorkspace('typescript');
        try {
            await writePairedNodeToDisk(ws, 'core/add', makeNode({
                name: 'add',
                language: 'typescript',
                cases: [{ inputs: { a: 2, b: 5 }, expected: 7 }],
                code: ['export function add(a: number, b: number): number {', '    return a - b;', '}'],
            }), 'typescript');

            // Direct edit fixing the bug in core/add.ts
            await fs.writeFile(
                path.join(ws, 'slate', 'nodes', 'core', 'add.ts'),
                'export function add(a: number, b: number): number {\n    return a + b;\n}\n',
                'utf8',
            );

            const server = new SlateMcpServer(ws, undefined, { isTrusted: true });
            const res = await server.callTool('slate_verify_node', { nodeId: 'core/add' });
            expect(res.isError, res.content[0].text).toBe(false);
            const payload = JSON.parse(res.content[0].text);
            expect(payload.ok).toBe(true);
            expect(payload.results[0].state).toBe('passed');

            const hydrated = await readNodeFromDisk(ws, 'core/add', 'typescript');
            expect(hydrated.handshakeValid).toBe(true);
            expect(hydrated.node.verification?.state).toBe('passed');

            // Verify CLI shorthand translation for verify-node
            const cliMod = await import('../scripts/slate-cli.mjs');
            expect(cliMod.SLATE_CLI_TOOL_MAP['verify-node']).toBe('slate_verify_node');
            const translated = cliMod.translateCommandArgs('verify-node', ['core/add', 'math/sub', '--dry-run', '--no-lint', '--timeout-ms', '5000']);
            expect(translated.shorthandArgs).toEqual({
                nodeIds: ['core/add', 'math/sub'],
                write: false,
                lint: false,
                timeoutMs: 5000,
            });
        } finally {
            await fs.rm(ws, { recursive: true, force: true }).catch(() => {});
        }
    }, 30_000);
});
