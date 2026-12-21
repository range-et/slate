#!/usr/bin/env node
import * as fs from 'fs';
import * as path from 'path';

import {
    buildCiBaselineSnapshot,
    diffCiBaseline,
    parseCiBaselineSnapshot,
    renderCiDeltaMarkdown,
} from '../ci_baseline';
import { formatCiReportText, verifyProjectCi, type CiVerifyOptions } from '../ci_verifier';

export interface CliIo {
    stdout: (text: string) => void;
    stderr: (text: string) => void;
}

const HELP_TEXT = [
    'Usage: slate-verify-ci [options] [workspaceDir]',
    '',
    'Run Slate 4-Pillar CI verification (Schema, Stub, Code parity/drift, Test coverage).',
    '',
    'Options:',
    '  --workspace <dir>         Project root containing slate/slate.json (default: cwd)',
    '  --src-roots <a,b>         Comma-separated source roots for parity checks',
    '  --test-roots <a,b>        Comma-separated test roots for test coverage checks',
    '  --require-tests                  Fail if any atomic node lacks cases, check, or testRoots coverage',
    '  --no-require-tests               Warn instead of failing on missing test coverage',
    '  --allow-library-in-out-dir       Skip declared slate.json library files inside compile.outDir during drift checks (burn-down mode)',
    '  --no-allow-library-in-out-dir      Enforce strict drift checks even for library files in compile.outDir',
    '  --strict-no-overrides            Fail CI if any node contains an active scratchpad override',
    '  --trust-workspace                Trust workspace to execute configured external formatters (e.g. compile.formatter="ruff")',
    '  --write-baseline <path>   Write fingerprinted CI baseline snapshot JSON to <path>',
    '  --baseline <path>         Compare current CI & architecture metrics against baseline snapshot JSON',
    '  --markdown-summary <path> Write deterministic PR architectural delta Markdown to <path>',
    '  --json                           Emit structured JSON report',
    '  -h, --help                Show help',
].join('\n');

function splitRootsFlag(value: string): string[] {
    return value.split(',').map(part => part.trim()).filter(Boolean);
}

/** Run the standalone 4-pillar Slate CI gate CLI and return process exit code (`0` or `1`). */
export function runSlateVerifyCiCli(
    argv: readonly string[],
    io: CliIo = { stdout: s => console.log(s), stderr: s => console.error(s) },
): number {
    let workspaceDir = process.cwd();
    let jsonMode = false;
    let writeBaselinePath: string | undefined;
    let baselinePath: string | undefined;
    let markdownSummaryPath: string | undefined;
    const options: CiVerifyOptions = {};

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--help' || arg === '-h') {
            io.stdout(HELP_TEXT);
            return 0;
        }
        if (arg === '--ci') {
            continue;
        }
        if (arg === '--json') {
            jsonMode = true;
            continue;
        }
        if (arg === '--require-tests') {
            options.requireTests = true;
            continue;
        }
        if (arg === '--no-require-tests') {
            options.requireTests = false;
            continue;
        }
        if (arg === '--allow-library-in-out-dir') {
            options.allowLibraryInOutDir = true;
            continue;
        }
        if (arg === '--no-allow-library-in-out-dir') {
            options.allowLibraryInOutDir = false;
            continue;
        }
        if (arg === '--strict-no-overrides') {
            options.strictNoOverrides = true;
            continue;
        }
        if (arg === '--trust-workspace') {
            options.isTrusted = true;
            continue;
        }
        if (arg === '--write-baseline' && argv[i + 1]) {
            writeBaselinePath = argv[++i];
            continue;
        }
        if (arg.startsWith('--write-baseline=')) {
            writeBaselinePath = arg.slice('--write-baseline='.length);
            continue;
        }
        if (arg === '--baseline' && argv[i + 1]) {
            baselinePath = argv[++i];
            continue;
        }
        if (arg.startsWith('--baseline=')) {
            baselinePath = arg.slice('--baseline='.length);
            continue;
        }
        if (arg === '--markdown-summary' && argv[i + 1]) {
            markdownSummaryPath = argv[++i];
            continue;
        }
        if (arg.startsWith('--markdown-summary=')) {
            markdownSummaryPath = arg.slice('--markdown-summary='.length);
            continue;
        }
        if (arg === '--workspace' && argv[i + 1]) {
            workspaceDir = path.resolve(argv[++i]);
            continue;
        }
        if (arg.startsWith('--workspace=')) {
            workspaceDir = path.resolve(arg.slice('--workspace='.length));
            continue;
        }
        if (arg === '--src-roots' && argv[i + 1]) {
            options.srcRoots = splitRootsFlag(argv[++i]);
            continue;
        }
        if (arg.startsWith('--src-roots=')) {
            options.srcRoots = splitRootsFlag(arg.slice('--src-roots='.length));
            continue;
        }
        if (arg === '--test-roots' && argv[i + 1]) {
            options.testRoots = splitRootsFlag(argv[++i]);
            continue;
        }
        if (arg.startsWith('--test-roots=')) {
            options.testRoots = splitRootsFlag(arg.slice('--test-roots='.length));
            continue;
        }
        if (!arg.startsWith('-')) {
            workspaceDir = path.resolve(arg);
            continue;
        }
        io.stderr(`Unknown option: ${arg}`);
        io.stderr(HELP_TEXT);
        return 1;
    }

    try {
        const report = verifyProjectCi(workspaceDir, options);
        const resolveTargetPath = (raw: string) => path.isAbsolute(raw) ? raw : path.resolve(workspaceDir, raw);
        const needSnapshot = Boolean(writeBaselinePath || baselinePath || markdownSummaryPath);
        const baselineRaw = baselinePath ? fs.readFileSync(resolveTargetPath(baselinePath), 'utf8') : null;
        const baselineSnapshot = baselineRaw !== null ? parseCiBaselineSnapshot(baselineRaw) : null;
        const currentSnapshot = needSnapshot ? buildCiBaselineSnapshot(workspaceDir, report) : undefined;

        if (writeBaselinePath && currentSnapshot) {
            const dest = resolveTargetPath(writeBaselinePath);
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.writeFileSync(dest, `${JSON.stringify(currentSnapshot, null, 2)}\n`, 'utf8');
        }

        let baselineDiff;
        let markdownSummary: string | undefined;
        if (baselineSnapshot && currentSnapshot) {
            baselineDiff = diffCiBaseline(baselineSnapshot, currentSnapshot);
            markdownSummary = renderCiDeltaMarkdown(report, baselineDiff);
        } else if (markdownSummaryPath && currentSnapshot) {
            const emptyBase = {
                ...currentSnapshot,
                valid: true,
                findings: [],
                unitCycles: [],
                moduleCycles: [],
                hubs: [],
                stats: {
                    nodesCount: 0,
                    flowsCount: 0,
                    atomicNodesCount: 0,
                    jpl60ViolationsCount: 0,
                    coveredNodesCount: 0,
                    missingTestsCount: 0,
                    highComplexityCount: 0,
                    lowCohesionClassesCount: 0,
                    findingsCount: 0,
                    unitCyclesCount: 0,
                    moduleCyclesCount: 0,
                },
            };
            baselineDiff = diffCiBaseline(emptyBase, currentSnapshot);
            markdownSummary = renderCiDeltaMarkdown(report, baselineDiff);
        }

        if (markdownSummaryPath && markdownSummary !== undefined) {
            const mdDest = resolveTargetPath(markdownSummaryPath);
            fs.mkdirSync(path.dirname(mdDest), { recursive: true });
            fs.writeFileSync(mdDest, markdownSummary, 'utf8');
        }

        if (jsonMode) {
            const payload = {
                ...report,
                ...(baselineDiff ? { baselineDiff } : {}),
                ...(markdownSummary !== undefined ? { markdownSummary } : {}),
            };
            io.stdout(JSON.stringify(payload, null, 2));
        } else if (report.valid) {
            io.stdout(formatCiReportText(report));
            if (markdownSummary) io.stdout(`\n${markdownSummary}`);
        } else {
            io.stderr(formatCiReportText(report));
            if (markdownSummary) io.stderr(`\n${markdownSummary}`);
        }
        return report.valid ? 0 : 1;
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (jsonMode) {
            io.stdout(JSON.stringify({ valid: false, errors: [message] }, null, 2));
        } else {
            io.stderr(`Slate 4-Pillar CI Verification error: ${message}`);
        }
        return 1;
    }
}

const isDirectCli = process.argv[1] && path.basename(process.argv[1]).startsWith('slate_verify_ci');
if (isDirectCli) {
    process.exitCode = runSlateVerifyCiCli(process.argv.slice(2));
}
