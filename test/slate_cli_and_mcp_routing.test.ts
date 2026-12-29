import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import {
    MCP_TOOLS,
    SLATE_INSTRUCTIONS_PROMPT_NAME,
    SLATE_INSTRUCTIONS_URI,
    SLATE_MCP_INSTRUCTIONS,
    SlateMcpServer,
    type McpToolCallResult,
} from '../vscode-extension/src/mcp/slate_mcp_server';
import { loadExtensionModule, runSlateCli, translateCommandArgs } from '../scripts/slate-cli.mjs';

const tempDirs: string[] = [];

async function makeSlateWorkspace(name: string, nodes: Record<string, Record<string, unknown>> = {}): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), `slate-slice1-${name}-`));
    tempDirs.push(dir);
    await fs.mkdir(path.join(dir, 'slate', 'nodes'), { recursive: true });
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
    for (const [nodeId, nodeJson] of Object.entries(nodes)) {
        const nodePath = path.join(dir, 'slate', 'nodes', `${nodeId}.json`);
        await fs.mkdir(path.dirname(nodePath), { recursive: true });
        await fs.writeFile(nodePath, JSON.stringify(nodeJson, null, 2), 'utf8');
    }
    return dir;
}

afterEach(async () => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()!;
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
});

describe('Slice 1 (#95): Built-in Frontier Architect System Prompt via MCP', () => {
    it('returns instructions and resources/prompts capabilities on initialize', async () => {
        const ws = await makeSlateWorkspace('init-test');
        const server = new SlateMcpServer(ws);
        try {
            const resp = await server.handleRequest({ jsonrpc: '2.0', id: 1, method: 'initialize' });
            expect(resp).toBeTruthy();
            expect('result' in resp!).toBe(true);
            const result = (resp as { result: Record<string, unknown> }).result;
            expect(result.instructions).toBe(SLATE_MCP_INSTRUCTIONS);
            expect(String(result.instructions)).toContain('Core Atomic Library');
            expect(String(result.instructions)).toContain('Composable Reusable Flows');
            expect(String(result.instructions)).toContain('workspace');
            expect(result.capabilities).toEqual({
                tools: {},
                resources: {},
                prompts: {},
            });
        } finally {
            server.close();
        }
    });

    it('exposes slate://instructions via resources/list and resources/read and rejects unknown URIs', async () => {
        const ws = await makeSlateWorkspace('res-test');
        const server = new SlateMcpServer(ws);
        try {
            const listResp = await server.handleRequest({ jsonrpc: '2.0', id: 2, method: 'resources/list' });
            const resources = ((listResp as { result: { resources: Array<{ uri: string }> } }).result).resources;
            expect(resources.some(r => r.uri === SLATE_INSTRUCTIONS_URI)).toBe(true);

            const readResp = await server.handleRequest({
                jsonrpc: '2.0',
                id: 3,
                method: 'resources/read',
                params: { uri: SLATE_INSTRUCTIONS_URI },
            });
            const contents = ((readResp as { result: { contents: Array<{ uri: string; text: string }> } }).result).contents;
            expect(contents).toHaveLength(1);
            expect(contents[0].uri).toBe(SLATE_INSTRUCTIONS_URI);
            expect(contents[0].text).toBe(SLATE_MCP_INSTRUCTIONS);

            const errResp = await server.handleRequest({
                jsonrpc: '2.0',
                id: 4,
                method: 'resources/read',
                params: { uri: 'slate://does-not-exist' },
            });
            expect('error' in errResp!).toBe(true);
            expect((errResp as { error: { code: number } }).error.code).toBe(-32602);
        } finally {
            server.close();
        }
    });

    it('exposes slate-architect-instructions via prompts/list and prompts/get and rejects unknown prompts', async () => {
        const ws = await makeSlateWorkspace('prompt-test');
        const server = new SlateMcpServer(ws);
        try {
            const listResp = await server.handleRequest({ jsonrpc: '2.0', id: 5, method: 'prompts/list' });
            const prompts = ((listResp as { result: { prompts: Array<{ name: string }> } }).result).prompts;
            expect(prompts.some(p => p.name === SLATE_INSTRUCTIONS_PROMPT_NAME)).toBe(true);

            const getResp = await server.handleRequest({
                jsonrpc: '2.0',
                id: 6,
                method: 'prompts/get',
                params: { name: SLATE_INSTRUCTIONS_PROMPT_NAME },
            });
            const messages = ((getResp as { result: { messages: Array<{ content: { text: string } }> } }).result).messages;
            expect(messages).toHaveLength(1);
            expect(messages[0].content.text).toBe(SLATE_MCP_INSTRUCTIONS);

            const errResp = await server.handleRequest({
                jsonrpc: '2.0',
                id: 7,
                method: 'prompts/get',
                params: { name: 'unknown-prompt' },
            });
            expect('error' in errResp!).toBe(true);
            expect((errResp as { error: { code: number } }).error.code).toBe(-32602);
        } finally {
            server.close();
        }
    });
});

describe('Slice 1 (#95): Per-call workspace routing on MCP tools', () => {
    it('declares optional workspace property on every MCP tool schema', () => {
        expect(MCP_TOOLS.length).toBeGreaterThan(0);
        for (const tool of MCP_TOOLS) {
            const props = tool.inputSchema.properties as Record<string, { type?: string }>;
            expect(props.workspace?.type).toBe('string');
        }
    });

    it('routes slate_find and slate_define_stub to an alternate workspace without modifying the default workspace', async () => {
        const wsA = await makeSlateWorkspace('ws-a', {
            alpha: {
                slate: 3,
                name: 'alpha',
                code: ['def alpha(x: int) -> int:', '    return x + 1'],
                intent: 'Alpha atom in workspace A',
            },
        });
        const wsB = await makeSlateWorkspace('ws-b', {
            beta: {
                slate: 3,
                name: 'beta',
                code: ['def beta(x: int) -> int:', '    return x * 2'],
                intent: 'Beta atom in workspace B',
            },
        });

        const server = new SlateMcpServer(wsA, undefined, {
            isTrusted: true,
            allowedWorkspaces: [wsB],
        });
        try {
            // Default workspace returns alpha
            const findA = await server.callTool('slate_find', { query: '' });
            expect(findA.isError).toBe(false);
            expect(findA.content[0].text).toContain('alpha');
            expect(findA.content[0].text).not.toContain('beta');

            // Allowlisted alternate workspace returns beta
            const findB = await server.callTool('slate_find', { query: '', workspace: wsB });
            expect(findB.isError, findB.content[0].text).toBe(false);
            expect(findB.content[0].text).toContain('beta');
            expect(findB.content[0].text).not.toContain('alpha');

            // Unlisted workspace is rejected (Greptile P1 security #1)
            const wsC = await makeSlateWorkspace('ws-unlisted');
            const deniedC = await server.callTool('slate_find', { query: '', workspace: wsC });
            expect(deniedC.isError).toBe(true);
            expect(deniedC.content[0].text).toMatch(/allowedWorkspaces/i);

            // Strict tool (slate_define_stub) strips workspace before validation and writes only to wsB
            const stubB = await server.callTool('slate_define_stub', {
                workspace: wsB,
                name: 'gamma',
                signature: 'def gamma(n: int) -> int:',
                intent: 'Gamma stub in workspace B',
                contract: 'Returns n squared.',
            });
            expect(stubB.isError, stubB.content[0].text).toBe(false);

            const gammaInB = await fs.stat(path.join(wsB, 'slate', 'nodes', 'gamma.json')).then(() => true, () => false);
            const gammaInA = await fs.stat(path.join(wsA, 'slate', 'nodes', 'gamma.json')).then(() => true, () => false);
            expect(gammaInB).toBe(true);
            expect(gammaInA).toBe(false);
        } finally {
            server.close();
        }
    });

    it('rejects invalid, relative, missing, or non-directory workspace arguments cleanly', async () => {
        const wsA = await makeSlateWorkspace('ws-validate');
        const dummyFile = path.join(wsA, 'not-a-dir.txt');
        await fs.writeFile(dummyFile, 'hello', 'utf8');

        const server = new SlateMcpServer(wsA);
        try {
            const cases: Array<{ label: string; workspace: unknown; match: RegExp }> = [
                { label: 'empty string', workspace: '   ', match: /non-empty absolute/i },
                { label: 'relative path', workspace: '../relative', match: /absolute directory path/i },
                { label: 'null byte', workspace: `${wsA}\0evil`, match: /non-empty absolute/i },
                { label: 'missing dir', workspace: path.join(wsA, 'does-not-exist'), match: /not found/i },
                { label: 'file path', workspace: dummyFile, match: /not a directory/i },
                { label: 'non-string', workspace: 12345, match: /non-empty absolute/i },
            ];

            for (const c of cases) {
                const res: McpToolCallResult = await server.callTool('slate_find', { workspace: c.workspace });
                expect(res.isError, c.label).toBe(true);
                expect(res.content[0].text, c.label).toMatch(c.match);
            }
        } finally {
            server.close();
        }
    });
});

describe('Slice 1 (#95): Unified slate CLI entrypoint', () => {
    function captureIo(cwd?: string) {
        let out = '';
        let err = '';
        return {
            io: {
                stdout: (t: string) => { out += t; },
                stderr: (t: string) => { err += t; },
                cwd,
            },
            stdout: () => out,
            stderr: () => err,
        };
    }

    it('registers bin.slate in root package.json', async () => {
        const pkg = JSON.parse(await fs.readFile(path.resolve(__dirname, '..', 'package.json'), 'utf8'));
        expect(pkg.bin?.slate).toBe('./scripts/slate-cli.mjs');
    });

    it('prints help, canonical instructions, and tool list', async () => {
        const helpCap = captureIo();
        expect(await runSlateCli(['--help'], helpCap.io)).toBe(0);
        expect(helpCap.stdout()).toContain('Usage: slate <command>');
        expect(helpCap.stdout()).toContain('instructions');
        expect(helpCap.stdout()).toContain('forge');

        const instrCap = captureIo();
        expect(await runSlateCli(['instructions'], instrCap.io)).toBe(0);
        expect(instrCap.stdout()).toContain('Slate Harness System Prompt');
        expect(instrCap.stdout()).toContain('slate_verify_node');

        const toolsCap = captureIo();
        expect(await runSlateCli(['tools'], toolsCap.io)).toBe(0);
        const tools = JSON.parse(toolsCap.stdout()) as Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }>;
        expect(tools.some(t => t.name === 'slate_wire_flow')).toBe(true);
        expect(tools.every(t => Boolean(t.inputSchema.properties.workspace))).toBe(true);
    });

    it('runs find, compile, verify, and call against a real temporary workspace', async () => {
        const ws = await makeSlateWorkspace('cli_demo', {
            'math_ops/double': {
                slate: 3,
                name: 'double',
                code: ['def double(x: int) -> int:', '    return x * 2'],
                intent: 'Doubles an integer.',
                contract: 'Returns 2 * x.',
                cases: [{ name: 'basic', inputs: { x: 3 }, expected: 6 }],
            },
        });

        const findCap = captureIo(ws);
        expect(await runSlateCli(['find', '--workspace', ws], findCap.io)).toBe(0);
        expect(findCap.stdout()).toContain('double');

        const compileCap = captureIo(ws);
        expect(await runSlateCli(['compile', '--workspace', ws], compileCap.io)).toBe(0);
        const compiledPy = await fs.readFile(path.join(ws, 'src', 'math_ops.py'), 'utf8');
        expect(compiledPy).toContain('def double(x: int) -> int:');

        const verifyCap = captureIo(ws);
        expect(await runSlateCli(['verify', '--workspace', ws], verifyCap.io)).toBe(0);
        expect(verifyCap.stdout()).toContain('PASS');

        const callCap = captureIo(ws);
        expect(await runSlateCli(['call', 'slate_find', '--workspace', ws], callCap.io)).toBe(0);
        expect(callCap.stdout()).toContain('double');
    });

    it('fails cleanly on unknown commands or missing call tool name', async () => {
        const unknownCap = captureIo();
        expect(await runSlateCli(['not-a-command'], unknownCap.io)).toBe(1);
        expect(unknownCap.stderr()).toContain('Unknown Slate command');

        const badCallCap = captureIo();
        expect(await runSlateCli(['call'], badCallCap.io)).toBe(1);
        expect(badCallCap.stderr()).toContain('requires a tool name');
    });

    it('F-011: distinguishes missing build artifacts from nested MODULE_NOT_FOUND and runtime load errors', async () => {
        const tmpOut = await fs.mkdtemp(path.join(os.tmpdir(), 'slate-cli-load-'));
        tempDirs.push(tmpOut);

        // 1. Truly missing file -> reports build output missing
        expect(() => loadExtensionModule('mcp/does_not_exist.js', tmpOut))
            .toThrow(/Slate extension build output missing/i);

        // 2. Existing file with nested MODULE_NOT_FOUND -> does NOT falsely say build output missing
        await fs.mkdir(path.join(tmpOut, 'mcp'), { recursive: true });
        await fs.writeFile(
            path.join(tmpOut, 'mcp', 'nested_missing.js'),
            "require('./nonexistent_nested_dep_xyz');\n",
            'utf8',
        );
        try {
            loadExtensionModule('mcp/nested_missing.js', tmpOut);
            expect.unreachable('expected nested_missing.js to throw');
        } catch (err) {
            const msg = (err as Error).message;
            expect(msg).not.toMatch(/build output missing/i);
            expect(msg).toMatch(/nested dependency missing/i);
            expect(msg).toContain('nonexistent_nested_dep_xyz');
        }

        // 3. Existing file with runtime init error -> reports actual error
        await fs.writeFile(
            path.join(tmpOut, 'mcp', 'runtime_boom.js'),
            "throw new TypeError('init exploded');\n",
            'utf8',
        );
        try {
            loadExtensionModule('mcp/runtime_boom.js', tmpOut);
            expect.unreachable('expected runtime_boom.js to throw');
        } catch (err) {
            const msg = (err as Error).message;
            expect(msg).not.toMatch(/build output missing/i);
            expect(msg).toContain('init exploded');
        }
    });

    it('F-013: translates positional args and shorthand flags cleanly and rejects invalid combinations', async () => {
        expect(translateCommandArgs('verify-flow', ['dcsctl/voice_pipeline', '--workspace', '/repo', '--trust-workspace']))
            .toEqual({
                forwarded: ['--workspace', '/repo', '--trust-workspace'],
                shorthandArgs: { flow: 'dcsctl/voice_pipeline' },
            });

        expect(translateCommandArgs('lift', ['math/calc', '--dry-run', '--flow-id=calc_flow']))
            .toEqual({
                forwarded: [],
                shorthandArgs: { nodeId: 'math/calc', dryRun: true, flowId: 'calc_flow' },
            });

        expect(translateCommandArgs('compile', ['--dry-run', '--modules', 'a,b', '--modules=c']))
            .toEqual({
                forwarded: [],
                shorthandArgs: { dryRun: true, modules: ['a', 'b', 'c'] },
            });

        expect(translateCommandArgs('forge', ['mod/a', 'mod/b', '--candidates', '3', '--no-write', '--verbose']))
            .toEqual({
                forwarded: [],
                shorthandArgs: { nodeIds: ['mod/a', 'mod/b'], candidates: 3, write: false, verbose: true },
            });

        expect(translateCommandArgs('run-flow', ['main', '--inputs', '{"x":42}', '--timeout-ms', '5000']))
            .toEqual({
                forwarded: [],
                shorthandArgs: { flow: 'main', inputs: { x: 42 }, timeoutMs: 5000 },
            });

        expect(translateCommandArgs('find', ['quad', '--limit', '5', '--compact', '--open-notes-only']))
            .toEqual({
                forwarded: [],
                shorthandArgs: { query: 'quad', limit: 5, compact: true, openNotesOnly: true },
            });
        expect(() => translateCommandArgs('find', ['--limit', '0']))
            .toThrow(/positive integer/i);

        // Rejects mixing shorthand with --args
        expect(() => translateCommandArgs('compile', ['--dry-run', '--args', '{}']))
            .toThrow(/Cannot combine shorthand/i);

        // Rejects invalid integer, unknown option, extra positional, and missing value before another option
        expect(() => translateCommandArgs('audit-composition', ['--min-uses', '-1']))
            .toThrow(/non-negative integer/i);
        expect(() => translateCommandArgs('compile', ['--bogus-flag']))
            .toThrow(/Unknown option/i);
        expect(() => translateCommandArgs('lift', ['a', 'b']))
            .toThrow(/Unexpected positional/i);
        expect(() => translateCommandArgs('compile', ['--out-dir', '--dry-run']))
            .toThrow(/requires a value.*--out-dir=/i);
        expect(() => translateCommandArgs('compile', ['--modules', '-h']))
            .toThrow(/requires a value/i);
        expect(() => translateCommandArgs('compile', ['--workspace', '--dry-run']))
            .toThrow(/requires a value.*--workspace=/i);

        // Values starting with `--` are allowed via explicit `--flag=value` syntax
        expect(translateCommandArgs('compile', ['--out-dir=--literal', '--dry-run']))
            .toEqual({
                forwarded: [],
                shorthandArgs: { outDir: '--literal', dryRun: true },
            });

        // Preserves legacy `--verbose` forwarding on non-forge commands while keeping forge's tool-level `verbose: true`
        expect(translateCommandArgs('compile', ['--verbose']))
            .toEqual({
                forwarded: ['--verbose'],
                shorthandArgs: null,
            });
        expect(translateCommandArgs('compile', ['--dry-run', '--verbose']))
            .toEqual({
                forwarded: ['--verbose'],
                shorthandArgs: { dryRun: true },
            });

        // End-to-end shorthand CLI execution against real workspace: find, compile --dry-run, lift --dry-run, check-updates --skip-remote
        const ws = await makeSlateWorkspace('cli_shorthand', {
            'ops/double': {
                slate: 3,
                name: 'double',
                code: ['def double(x: int) -> int:', '    return x * 2'],
                intent: 'Doubles an integer.',
                contract: 'Returns 2 * x.',
            },
            'ops/quad': {
                slate: 3,
                name: 'quad',
                uses: ['ops/double'],
                code: ['def quad(x: int) -> int:', '    a = double(x)', '    return double(a)'],
                intent: 'Quadruples an integer.',
                contract: 'Returns 4 * x.',
                cases: [{ name: 'basic', inputs: { x: 3 }, expected: 12 }],
            },
        });

        const findCap = captureIo(ws);
        expect(await runSlateCli(['find', 'quad', '--workspace', ws], findCap.io)).toBe(0);
        expect(findCap.stdout()).toContain('ops/quad');

        const findCompactCap = captureIo(ws);
        expect(await runSlateCli(['find', 'ops', '--limit', '1', '--compact', '--workspace', ws], findCompactCap.io)).toBe(0);
        const findCompactJson = JSON.parse(findCompactCap.stdout()) as { ok: boolean; nodes: unknown[]; truncated?: boolean };
        expect(findCompactJson.ok).toBe(true);
        expect(findCompactJson.nodes).toHaveLength(1);
        expect(findCompactJson.truncated).toBe(true);

        const compileCap = captureIo(ws);
        expect(await runSlateCli(['compile', '--dry-run', '--verbose', '--modules', 'ops', '--workspace', ws], compileCap.io)).toBe(0);
        const compileJson = JSON.parse(compileCap.stdout());
        expect(compileJson.dryRun).toBe(true);
        expect(compileJson.writtenFiles).toEqual([]);

        const liftCap = captureIo(ws);
        expect(await runSlateCli(['lift', 'ops/quad', '--dry-run', '--flow-id', 'quad_flow', '--workspace', ws], liftCap.io)).toBe(0);
        const liftJson = JSON.parse(liftCap.stdout());
        expect(liftJson.ok).toBe(true);
        expect(liftJson.dryRun).toBe(true);
        expect(liftJson.flowId).toBe('quad_flow');
        const writtenFlowExists = await fs.stat(path.join(ws, 'slate', 'flows', 'quad_flow.json')).then(() => true, () => false);
        expect(writtenFlowExists).toBe(false);

        const updCap = captureIo(ws);
        expect(await runSlateCli(['check-updates', '--skip-remote', '--workspace', ws], updCap.io)).toBe(0);
        const updJson = JSON.parse(updCap.stdout());
        expect(updJson.status).toBe('offline');
    });
});
