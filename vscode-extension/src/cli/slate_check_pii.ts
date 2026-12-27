#!/usr/bin/env node
import * as path from 'path';

import { formatPiiReportText, scanWorkspaceForPii, type PiiScanOptions } from '../pii_scanner';

export interface PiiCliIo {
    stdout: (text: string) => void;
    stderr: (text: string) => void;
}

const HELP_TEXT = [
    'Usage: slate-check-pii [options] [workspaceDir]',
    '',
    'Scan a workspace for PII (emails, SSNs, phones, payment cards, local user paths), secrets, and PNG metadata leaks.',
    '',
    'Options:',
    '  --workspace <dir>   Target directory to scan (default: cwd)',
    '  --no-git            Walk filesystem directly instead of using git ls-files',
    '  --ignore <path>     Additional relative file or directory prefix to ignore (repeatable)',
    '  --json              Emit structured redacted JSON report',
    '  -h, --help          Show help',
].join('\n');

/** Run the standalone Slate PII & Secret Scan CLI and return process exit code (`0`, `1`, or `2`). */
export function runSlateCheckPiiCli(
    argv: readonly string[],
    io: PiiCliIo = { stdout: s => console.log(s), stderr: s => console.error(s) },
): number {
    let workspaceDir = process.cwd();
    let jsonMode = false;
    let useGitLsFiles = true;
    const extraIgnoreRules: string[] = [];

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--help' || arg === '-h') {
            io.stdout(HELP_TEXT);
            return 0;
        }
        if (arg === '--json') {
            jsonMode = true;
            continue;
        }
        if (arg === '--no-git') {
            useGitLsFiles = false;
            continue;
        }
        if (arg === '--workspace') {
            const val = argv[i + 1];
            if (!val || val.startsWith('-')) {
                io.stderr('Missing value for --workspace');
                return 2;
            }
            workspaceDir = path.resolve(argv[++i]);
            continue;
        }
        if (arg.startsWith('--workspace=')) {
            const val = arg.slice('--workspace='.length);
            if (!val) {
                io.stderr('Missing value for --workspace');
                return 2;
            }
            workspaceDir = path.resolve(val);
            continue;
        }
        if (arg === '--ignore') {
            const val = argv[i + 1];
            if (!val || val.startsWith('-')) {
                io.stderr('Missing value for --ignore');
                return 2;
            }
            extraIgnoreRules.push(argv[++i]);
            continue;
        }
        if (arg.startsWith('--ignore=')) {
            const val = arg.slice('--ignore='.length);
            if (!val) {
                io.stderr('Missing value for --ignore');
                return 2;
            }
            extraIgnoreRules.push(val);
            continue;
        }
        if (arg.startsWith('-')) {
            io.stderr(`Unknown option: ${arg}`);
            return 2;
        }
        workspaceDir = path.resolve(arg);
    }

    const options: PiiScanOptions = {
        useGitLsFiles,
        extraIgnoreRules,
    };
    let report: ReturnType<typeof scanWorkspaceForPii>;
    try {
        report = scanWorkspaceForPii(workspaceDir, options);
    } catch (err) {
        io.stderr(err instanceof Error ? err.message : String(err));
        return 2;
    }

    if (jsonMode) {
        io.stdout(JSON.stringify(report, null, 2));
    } else if (report.ok) {
        io.stdout(formatPiiReportText(report));
    } else {
        io.stderr(formatPiiReportText(report));
    }

    return report.ok ? 0 : 1;
}

if (require.main === module) {
    process.exit(runSlateCheckPiiCli(process.argv.slice(2)));
}
