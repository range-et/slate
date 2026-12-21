import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import { checkProjectParity } from '../vscode-extension/src/ci_verifier';
import { formatCompiledFiles } from '../vscode-extension/src/compile_formatter';
import { buildPytestAutoCompileConftest, exportContractTests } from '../vscode-extension/src/contract_tests';
import { runSlateVerifyCiCli } from '../vscode-extension/src/cli/slate_verify_ci';
import { SlateMcpServer, runSlateMcpCli } from '../vscode-extension/src/mcp/slate_mcp_server';
import { parseConfig, serializeConfig, serializeNode } from '../vscode-extension/src/slate_model';

const tmpDirs: string[] = [];

function makeTempProject(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slate-ergonomics-'));
    tmpDirs.push(dir);
    fs.mkdirSync(path.join(dir, 'slate', 'nodes', 'math'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'slate', 'flows'), { recursive: true });
    fs.writeFileSync(
        path.join(dir, 'slate', 'slate.json'),
        serializeConfig({ slate: 3, name: 'demo', language: 'python', compile: { outDir: 'src' } }),
        'utf8',
    );
    fs.writeFileSync(
        path.join(dir, 'slate', 'nodes', 'math', 'add.json'),
        serializeNode({
            name: 'add',
            intent: 'Add two ints',
            contract: 'Returns a + b',
            context: [],
            cases: [{ input: { a: 2, b: 3 }, expected: 5 }],
            examples: [],
            locked: false,
            imports: [],
            uses: [],
            code: ['def add(a: int, b: int) -> int:', '    return a + b'],
            extra: {},
        }),
        'utf8',
    );
    return dir;
}

afterEach(() => {
    while (tmpDirs.length > 0) {
        const dir = tmpDirs.pop()!;
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

describe('Slice 2 — compile --check, ruff formatter, pytest conftest, verify --ci', () => {
    it('parses and serializes compile.formatter="ruff" and rejects unsupported formatters', () => {
        const raw = serializeConfig({
            slate: 3,
            name: 'demo',
            language: 'python',
            compile: { outDir: 'src', formatter: 'ruff' },
        });
        const parsed = parseConfig(raw);
        expect(parsed.compile?.formatter).toBe('ruff');
        expect(() => parseConfig(JSON.stringify({
            slate: 3,
            name: 'demo',
            language: 'python',
            compile: { outDir: 'src', formatter: 'black' },
        }))).toThrow(/compile\.formatter/);
    });

    it('formatCompiledFiles formats only .py files with ruff and surfaces actionable errors', () => {
        const input = new Map([
            ['math.py', 'def add(a:int,b:int)->int:\n    return a+b\n'],
            ['notes.md', '# hello\n'],
        ]);
        const ok = formatCompiledFiles(input, 'ruff', process.cwd(), (relPath, content) => ({
            ok: true,
            output: content.replace('a+b', 'a + b'),
        }));
        expect(ok.diagnostics).toEqual([]);
        expect(ok.files.get('math.py')).toContain('return a + b');
        expect(ok.files.get('notes.md')).toBe('# hello\n');

        const err = formatCompiledFiles(input, 'ruff', process.cwd(), () => ({
            ok: false,
            error: 'ruff executable not found on PATH',
        }));
        expect(err.diagnostics).toHaveLength(1);
        expect(err.diagnostics[0].severity).toBe('error');
        expect(err.diagnostics[0].message).toContain('compile.formatter="ruff" failed');
    });

    it('slate compile --check returns exit code 1 when stale/missing and 0 when up-to-date', async () => {
        const dir = makeTempProject();
        let out = '';
        let err = '';
        const io = {
            stdout: (s: string) => { out += s; },
            stderr: (s: string) => { err += s; },
            cwd: dir,
        };

        // Before compiling: --check fails with exit code 1 and staleFiles=['math.py']
        const codeMissing = await runSlateMcpCli(
            ['--call', 'slate_compile', '--workspace', dir, '--args', JSON.stringify({ check: true })],
            io,
        );
        expect(codeMissing).toBe(1);
        expect(err).toBe('');
        const missingReport = JSON.parse(out);
        expect(missingReport.ok).toBe(false);
        expect(missingReport.check).toBe(true);
        expect(missingReport.upToDate).toBe(false);
        expect(missingReport.staleFiles).toEqual(['math.py']);
        expect(fs.existsSync(path.join(dir, 'src', 'math.py'))).toBe(false);

        // Compile normally
        const server = new SlateMcpServer(dir);
        try {
            const compiled = await server.toolCompile({});
            expect(compiled.ok).toBe(true);
        } finally {
            server.close();
        }

        // Now --check passes with exit code 0
        out = '';
        const codeFresh = await runSlateMcpCli(
            ['--call', 'slate_compile', '--workspace', dir, '--args', JSON.stringify({ check: true })],
            io,
        );
        expect(codeFresh).toBe(0);
        const freshReport = JSON.parse(out);
        expect(freshReport.ok).toBe(true);
        expect(freshReport.upToDate).toBe(true);
        expect(freshReport.staleFiles).toEqual([]);

        // Edit src/math.py to introduce drift -> --check fails again
        fs.appendFileSync(path.join(dir, 'src', 'math.py'), '\n# drift\n', 'utf8');
        out = '';
        const codeDrift = await runSlateMcpCli(
            ['--call', 'slate_compile', '--workspace', dir, '--args', JSON.stringify({ check: true })],
            io,
        );
        expect(codeDrift).toBe(1);
        expect(JSON.parse(out).staleFiles).toEqual(['math.py']);
    });

    it('exportContractTests withConftest generates a Slate-managed pytest auto-compile hook', async () => {
        const dir = makeTempProject();
        const res = await exportContractTests({
            workspaceRoot: dir,
            outDir: 'tests',
            withConftest: true,
        });
        expect(res.ok).toBe(true);
        expect(res.files).toContain('conftest.py');
        const conftestText = fs.readFileSync(path.join(dir, 'tests', 'conftest.py'), 'utf8');
        expect(conftestText).toBe(buildPytestAutoCompileConftest('src'));
        expect(conftestText).toContain('# Generated by Slate');
        expect(conftestText).toContain('def pytest_configure(config)');
        expect(conftestText).toContain('SLATE_SKIP_AUTO_COMPILE');
    });

    it('slate verify --ci accepts --ci flag cleanly with zero BOM', async () => {
        const dir = makeTempProject();
        const server = new SlateMcpServer(dir);
        try {
            await server.toolCompile({});
        } finally {
            server.close();
        }
        let out = '';
        let err = '';
        const code = runSlateVerifyCiCli(['--ci', '--json', '--workspace', dir], {
            stdout: s => { out += s; },
            stderr: s => { err += s; },
        });
        expect(code).toBe(0);
        expect(err).toBe('');
        expect(out.startsWith('\uFEFF')).toBe(false);
        const report = JSON.parse(out);
        expect(report.valid).toBe(true);

        // Untrusted slate verify --ci refuses to spawn compile.formatter="ruff" without --trust-workspace
        fs.writeFileSync(
            path.join(dir, 'slate', 'slate.json'),
            serializeConfig({ slate: 3, name: 'demo', language: 'python', compile: { outDir: 'src', formatter: 'ruff' } }),
            'utf8',
        );
        out = '';
        const untrustedCode = runSlateVerifyCiCli(['--ci', '--json', '--workspace', dir], {
            stdout: s => { out += s; },
            stderr: s => { err += s; },
        });
        expect(untrustedCode).toBe(1);
        expect(JSON.parse(out).errors.some((e: string) => e.includes('requires a trusted workspace'))).toBe(true);
    });

    it('scripts/verify-contracts.mjs blocks ruff formatter without --trust-workspace and forwards --trust-workspace when passed', async () => {
        const dir = makeTempProject();
        const server = new SlateMcpServer(dir);
        try {
            await server.toolCompile({});
        } finally {
            server.close();
        }
        fs.writeFileSync(
            path.join(dir, 'slate', 'slate.json'),
            serializeConfig({ slate: 3, name: 'demo', language: 'python', compile: { outDir: 'src', formatter: 'ruff' } }),
            'utf8',
        );
        const scriptPath = path.resolve(process.cwd(), 'scripts', 'verify-contracts.mjs');

        // Without --trust-workspace: must block ruff formatter with trust error
        const untrusted = spawnSync(process.execPath, [scriptPath, '--json', dir], { encoding: 'utf8' });
        expect(untrusted.status).toBe(1);
        const untrustedJson = JSON.parse(untrusted.stdout);
        expect(untrustedJson.errors.some((e: string) => e.includes('requires a trusted workspace'))).toBe(true);

        // With --trust-workspace: must NOT fail with trust error (reaches formatter layer)
        const trusted = spawnSync(process.execPath, [scriptPath, '--json', '--trust-workspace', dir], { encoding: 'utf8' });
        const trustedJson = JSON.parse(trusted.stdout);
        expect(trustedJson.errors.some((e: string) => e.includes('requires a trusted workspace'))).toBe(false);
    });

    it('checkProjectParity accepts generated NamedTuple result class when callee imports or prelude conflict with base name', async () => {
        const dir = makeTempProject();
        // Add a helper node importing a binding named PairResult so the flow emits PairResult2
        fs.writeFileSync(
            path.join(dir, 'slate', 'nodes', 'math', 'scale.json'),
            serializeNode({
                name: 'scale',
                intent: 'Double an integer',
                contract: 'Returns x * 2',
                context: [],
                cases: [{ input: { x: 2 }, expected: 4 }],
                examples: [],
                locked: false,
                imports: ['from math import sin as PairResult'],
                uses: [],
                code: ['def scale(x: int) -> int:', '    _ = PairResult', '    return x * 2'],
                extra: {},
            }),
            'utf8',
        );
        fs.mkdirSync(path.join(dir, 'slate', 'flows', 'math'), { recursive: true });
        fs.writeFileSync(
            path.join(dir, 'slate', 'flows', 'math', 'pair.json'),
            JSON.stringify({
                slate: 3,
                name: 'pair',
                inputs: [{ name: 'n', annotation: 'int' }],
                outputs: [{ name: 'once', annotation: 'int' }, { name: 'twice', annotation: 'int' }],
                instances: [{ id: 's', node: 'math/scale' }],
                wires: [
                    { from: 'input:n', to: 'output:once' },
                    { from: 'input:n', to: 's.in:x' },
                    { from: 's.out', to: 'output:twice' },
                ],
            }, null, 2),
            'utf8',
        );
        const server = new SlateMcpServer(dir, undefined, { isTrusted: true });
        try {
            const compiled = await server.toolCompile({});
            expect(compiled.ok).toBe(true);
        } finally {
            server.close();
        }
        const compiledPy = fs.readFileSync(path.join(dir, 'src', 'math.py'), 'utf8');
        expect(compiledPy).toContain('class PairResult2(NamedTuple):');
        const parity = checkProjectParity(dir);
        expect(parity.valid, JSON.stringify(parity.errors)).toBe(true);
        expect(parity.documentedUnits).toContain('PairResult2');
    });
});
