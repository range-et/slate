import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import {
    buildCiBaselineSnapshot,
    diffCiBaseline,
    fingerprintFinding,
    normalizeFindingTarget,
    parseCiBaselineSnapshot,
    renderCiDeltaMarkdown,
} from '../vscode-extension/src/ci_baseline';
import { verifyProjectCi } from '../vscode-extension/src/ci_verifier';
import { runSlateVerifyCiCli } from '../vscode-extension/src/cli/slate_verify_ci';
import { SlateMcpServer } from '../vscode-extension/src/mcp/slate_mcp_server';

async function writeMinimalPythonProject(dir: string, extra?: { secondNode?: boolean; jplViolation?: boolean }) {
    await fs.mkdir(path.join(dir, 'slate', 'nodes'), { recursive: true });
    await fs.mkdir(path.join(dir, 'slate', 'flows'), { recursive: true });
    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    await fs.mkdir(path.join(dir, 'tests'), { recursive: true });
    await fs.writeFile(
        path.join(dir, 'slate', 'slate.json'),
        JSON.stringify({
            slate: 3,
            name: 'baseline_proj',
            language: 'python',
            compile: { outDir: 'src' },
            ci: { srcRoots: ['src'], testRoots: ['tests'], requireTests: true },
        }, null, 2),
        'utf8',
    );
    await fs.writeFile(
        path.join(dir, 'slate', 'nodes', 'add.json'),
        JSON.stringify({
            slate: 3,
            name: 'add',
            intent: 'Add ints',
            contract: 'Returns a + b',
            cases: [{ inputs: { a: 1, b: 2 }, expected: 3 }],
            code: ['def add(a: int, b: int) -> int:', '    return a + b'],
        }, null, 2),
        'utf8',
    );
    if (extra?.secondNode) {
        const body = extra.jplViolation
            ? Array.from({ length: 62 }, (_, i) => `    x_${i} = ${i}`)
            : ['    return x * 2'];
        await fs.writeFile(
            path.join(dir, 'slate', 'nodes', 'mul2.json'),
            JSON.stringify({
                slate: 3,
                name: 'mul2',
                intent: 'Double x',
                contract: 'Returns 2x',
                cases: [{ inputs: { x: 4 }, expected: 8 }],
                code: ['def mul2(x: int) -> int:', ...body, '    return 0'],
            }, null, 2),
            'utf8',
        );
    }
}

describe('Fingerprinted CI Baseline Diff & PR Architectural Delta (#73)', () => {
    const tempDirs: string[] = [];

    afterEach(async () => {
        for (const dir of tempDirs.splice(0)) {
            await fs.rm(dir, { recursive: true, force: true });
        }
    });

    it('keeps finding fingerprints stable across line-number shifts', () => {
        const msg1 = 'foo.json: line 12:3 function body (64 lines) exceeds limit at bar:12:4';
        const msg2 = 'foo.json: line 88:9 function body (71 lines) exceeds limit at bar:88:14';
        const norm1 = normalizeFindingTarget(msg1);
        const norm2 = normalizeFindingTarget(msg2);
        expect(norm1).toBe(norm2);
        expect(fingerprintFinding('stub', 'JPL60_EXCEEDED', 'foo', norm1)).toBe(
            fingerprintFinding('stub', 'JPL60_EXCEEDED', 'foo', norm2),
        );
    });

    it('validates baseline JSON schema and diffs added/resolved findings, cycles, hubs, and metric deltas', async () => {
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slate-ci-baseline-'));
        tempDirs.push(tmpDir);
        await writeMinimalPythonProject(tmpDir, { secondNode: true, jplViolation: true });

        const reportBefore = verifyProjectCi(tmpDir);
        const baseSnap = buildCiBaselineSnapshot(tmpDir, reportBefore, { deterministic: true });
        expect(baseSnap.generatedAt).toBe('deterministic');
        expect(baseSnap.stats.nodesCount).toBe(2);
        expect(baseSnap.findings.length).toBeGreaterThan(0);

        const roundTrip = parseCiBaselineSnapshot(JSON.stringify(baseSnap));
        expect(roundTrip).toEqual(baseSnap);
        expect(() => parseCiBaselineSnapshot('{not-json')).toThrow(/Invalid CI baseline JSON/);
        expect(() => parseCiBaselineSnapshot(JSON.stringify({ version: 99 }))).toThrow(/Unsupported CI baseline version/);

        // Simulate adding a cycle + fixing mul2's JPL-60 error in current snapshot
        const nextSnap = structuredClone(baseSnap);
        nextSnap.findings = [];
        nextSnap.stats.findingsCount = 0;
        nextSnap.stats.jpl60ViolationsCount = 0;
        nextSnap.unitCycles = ['unit:add -> mul2'];
        nextSnap.stats.unitCyclesCount = 1;
        nextSnap.hubs = [{ nodeId: 'add', visibility: 'core', blastRadius: 2, fanIn: 2, fanOut: 2 }];

        const diff = diffCiBaseline(baseSnap, nextSnap);
        expect(diff.resolvedFindings.length).toBe(baseSnap.findings.length);
        expect(diff.addedFindings).toEqual([]);
        expect(diff.addedCycles).toEqual(['unit:add -> mul2']);
        expect(diff.newHubs.map(h => h.nodeId)).toEqual(['add']);

        const md = renderCiDeltaMarkdown(reportBefore, diff);
        expect(md.startsWith('<!-- slate-ci-delta -->')).toBe(true);
        expect(md).toContain('Slate 4-Pillar CI Verdict');
        expect(md).toContain('Architectural Delta vs. Baseline');
        expect(md).toContain('unit:add -> mul2');
    });

    it('wires --write-baseline, --baseline, and --markdown-summary in CLI and MCP slate_verify_ci', async () => {
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slate-cli-baseline-'));
        tempDirs.push(tmpDir);
        await writeMinimalPythonProject(tmpDir);
        const server = new SlateMcpServer(tmpDir);
        await server.callTool('slate_compile', {});

        const stdoutLines: string[] = [];
        const stderrLines: string[] = [];
        const writeCode = runSlateVerifyCiCli(
            ['--workspace', tmpDir, '--write-baseline', 'slate-baseline.json', '--json'],
            { stdout: s => stdoutLines.push(s), stderr: s => stderrLines.push(s) },
        );
        expect(writeCode).toBe(0);
        expect(stderrLines).toEqual([]);
        const baselineRaw = await fs.readFile(path.join(tmpDir, 'slate-baseline.json'), 'utf8');
        expect(parseCiBaselineSnapshot(baselineRaw).valid).toBe(true);

        // Add second node and diff via CLI
        await writeMinimalPythonProject(tmpDir, { secondNode: true });
        await server.callTool('slate_compile', {});

        stdoutLines.length = 0;
        const diffCode = runSlateVerifyCiCli(
            [
                '--workspace', tmpDir,
                '--baseline', 'slate-baseline.json',
                '--markdown-summary', 'delta.md',
                '--json',
            ],
            { stdout: s => stdoutLines.push(s), stderr: s => stderrLines.push(s) },
        );
        expect(diffCode).toBe(0);
        const parsedOut = JSON.parse(stdoutLines.join('\n'));
        expect(parsedOut.baselineDiff.deltas.nodesCount).toBe(1);
        const deltaMd = await fs.readFile(path.join(tmpDir, 'delta.md'), 'utf8');
        expect(deltaMd).toContain('| Nodes | +1 |');

        // MCP slate_verify_ci compares baseline and rejects traversal paths
        const mcpRes = await server.callTool('slate_verify_ci', {
            writeBaseline: 'next-baseline.json',
            baselinePath: 'slate-baseline.json',
        });
        expect(mcpRes.isError).toBe(false);
        const mcpPayload = JSON.parse(mcpRes.content[0].text);
        expect(mcpPayload.baselineDiff.deltas.nodesCount).toBe(1);
        expect(mcpPayload.markdownSummary).toContain('<!-- slate-ci-delta -->');

        const badPath = await server.callTool('slate_verify_ci', { baselinePath: '../outside.json' });
        expect(badPath.isError).toBe(true);
        expect(badPath.content[0].text).toContain('Path traversal rejected');

        // Reject reserved output roots for writeBaseline (slate/, .git/, .slate/, .vscode/)
        for (const reserved of ['slate/nodes/evil.json', '.git/hook.json', '.slate/baseline.json', '.vscode/settings.json']) {
            const rejected = await server.callTool('slate_verify_ci', { writeBaseline: reserved });
            expect(rejected.isError).toBe(true);
            expect(rejected.content[0].text).toContain('reserved workspace directory');
        }

        // Same-path --baseline X --write-baseline X reads the prior snapshot before overwriting
        stdoutLines.length = 0;
        const samePathCode = runSlateVerifyCiCli(
            [
                '--workspace', tmpDir,
                '--baseline', 'slate-baseline.json',
                '--write-baseline', 'slate-baseline.json',
                '--json',
            ],
            { stdout: s => stdoutLines.push(s), stderr: s => stderrLines.push(s) },
        );
        expect(samePathCode).toBe(0);
        const samePathOut = JSON.parse(stdoutLines.join('\n'));
        expect(samePathOut.baselineDiff.deltas.nodesCount).toBe(1);
        expect(parseCiBaselineSnapshot(await fs.readFile(path.join(tmpDir, 'slate-baseline.json'), 'utf8')).stats.nodesCount).toBe(2);
    });

    it('normalizes projectDir + JPL line-count messages and validates strict baseline schema shapes', () => {
        const projDir = 'C:\\Users\\dev\\my repo';
        const m1 = normalizeFindingTarget(`${projDir}\\slate\\nodes\\a.json (61 lines > 60) at line 10:2`, projDir);
        const m2 = normalizeFindingTarget(`${projDir}/slate/nodes/a.json (75 lines > 60) at line 42:8`, projDir);
        expect(m1).toBe(m2);
        expect(m1).toContain('<n> lines');
        expect(m1).not.toContain('Users');

        expect(() => parseCiBaselineSnapshot(JSON.stringify({
            version: 1,
            generatedAt: 'now',
            projectName: 'demo',
            valid: true,
            pillars: { schema: 'yes', stub: true, code: true, test: true },
            stats: {
                nodesCount: 0, flowsCount: 0, atomicNodesCount: 0, jpl60ViolationsCount: 0,
                coveredNodesCount: 0, missingTestsCount: 0, highComplexityCount: 0,
                lowCohesionClassesCount: 0, findingsCount: 0, unitCyclesCount: 0, moduleCyclesCount: 0,
            },
            unitCycles: [], moduleCycles: [], hubs: [], findings: [],
        }))).toThrow(/CI baseline pillars must be an object with boolean schema\/stub\/code\/test flags/);

        expect(() => parseCiBaselineSnapshot(JSON.stringify({
            version: 1,
            generatedAt: 'now',
            projectName: 'demo',
            valid: true,
            pillars: { schema: true, stub: true, code: true, test: true },
            stats: {},
            unitCycles: [], moduleCycles: [], hubs: [], findings: [],
        }))).toThrow(/CI baseline stats must define finite numeric counts/);

        expect(() => parseCiBaselineSnapshot(JSON.stringify({
            version: 1,
            generatedAt: 'now',
            projectName: 'demo',
            valid: true,
            pillars: { schema: true, stub: true, code: true, test: true },
            stats: {
                nodesCount: 0, flowsCount: 0, atomicNodesCount: 0, jpl60ViolationsCount: 0,
                coveredNodesCount: 0, missingTestsCount: 0, highComplexityCount: 0,
                lowCohesionClassesCount: 0, findingsCount: 0, unitCyclesCount: 0, moduleCyclesCount: 0,
            },
            unitCycles: [], moduleCycles: [], hubs: [], findings: [null],
        }))).toThrow(/CI baseline findings contain a malformed entry/);
    });

    it('escapes Markdown metacharacters/newlines in renderCiDeltaMarkdown and protects non-baseline workspace files in writeBaseline', async () => {
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slate-ci-sec-'));
        tempDirs.push(tmpDir);
        await writeMinimalPythonProject(tmpDir);
        const server = new SlateMcpServer(tmpDir);
        await server.callTool('slate_compile', {});

        // Non-.json, reserved dirs, manifests, and non-baseline .json files are refused
        for (const nonJson of ['.github/workflows/ci.yml', 'src/main.py', 'package.json', 'tsconfig.json']) {
            const rejected = await server.callTool('slate_verify_ci', { writeBaseline: nonJson });
            expect(rejected.isError).toBe(true);
        }
        await fs.writeFile(path.join(tmpDir, 'data.json'), JSON.stringify({ arbitrary: true }), 'utf8');
        const refuseArbitrary = await server.callTool('slate_verify_ci', { writeBaseline: 'data.json' });
        expect(refuseArbitrary.isError).toBe(true);
        expect(refuseArbitrary.content[0].text).toContain('non-baseline');

        // Escaping test for PR comment injection payloads
        const report = verifyProjectCi(tmpDir);
        const baseSnap = buildCiBaselineSnapshot(tmpDir, report, { deterministic: true });
        const curSnap = structuredClone(baseSnap);
        curSnap.unitCycles = ['unit:a`b -> \n## FakeHeader'];
        curSnap.hubs = [{ nodeId: 'a`b|<img src=x>', visibility: 'core', blastRadius: 3, fanIn: 2, fanOut: 1 }];
        curSnap.findings = [{
            fingerprint: 'fp`evil\n',
            pillar: 'stub',
            code: 'TEST',
            nodeId: 'n1',
            normalizedTarget: 'n1',
            rawMessage: 'bad [click](https://evil.example) <script>alert(1)</script>\n## Fake Verdict | pipe',
        }];
        const diff = diffCiBaseline(baseSnap, curSnap);
        const md = renderCiDeltaMarkdown(report, diff);
        expect(md).not.toContain('\n## FakeHeader');
        expect(md).not.toContain('\n## Fake Verdict');
        expect(md).toContain('`unit:ab ->  ## FakeHeader`');
        expect(md).not.toContain('<script>');
        expect(md).toContain('\\[click\\]');
        expect(md).toContain('\\<script\\>');
        expect(md).toContain('\\#\\# Fake Verdict \\| pipe');
    });
});
