import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';

import {
    redactPiiMatch,
    scanLineForContactPii,
    scanLineForFinancialPii,
    scanLineForLocalPaths,
    scanLineForSecrets,
    type PiiFinding,
} from './generated/pii_core';

export interface WorkspacePiiFinding {
    file: string;
    rule: string;
    redacted: string;
    line: number;
    column: number;
    context?: string;
}

export interface PiiScanOptions {
    /** Prefer `git ls-files -z` when workspaceRoot is inside a git repository (default: true). */
    useGitLsFiles?: boolean;
    /** Additional relative path/prefix ignore rules on top of `.slate-pii-ignore`. */
    extraIgnoreRules?: readonly string[];
    /** Maximum file size in bytes to scan as text (default: 2 MiB). */
    maxTextBytes?: number;
}

export interface PiiScanReport {
    ok: boolean;
    workspaceRoot: string;
    filesScanned: number;
    filesSkipped: number;
    findings: WorkspacePiiFinding[];
}

export const PII_IGNORE_FILENAME = '.slate-pii-ignore';

const DEFAULT_IGNORED_DIRS = new Set([
    '.git',
    'node_modules',
    'dist',
    'out',
    '.venv',
    'venv',
    'reports',
    'playwright-report',
    'test-results',
    '.vscode-test',
    '.slate',
    '__pycache__',
]);

const DEFAULT_IGNORED_BASENAMES = new Set([
    'package-lock.json',
    'yarn.lock',
    'pnpm-lock.yaml',
    'Cargo.lock',
    'poetry.lock',
    'composer.lock',
    'Gemfile.lock',
]);

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_TEXT_CHUNKS = new Set(['tEXt', 'iTXt', 'zTXt', 'eXIf']);
const MAX_PNG_METADATA_DECOMPRESSED_BYTES = 262_144;
const DEFAULT_MAX_TEXT_BYTES = 2 * 1024 * 1024;

function normalizeRelPath(relPath: string): string {
    return relPath.replace(/\\/g, '/').replace(/^\.\/+/, '');
}

/** Run all Slate-forged line-level PII & secret scanners and sort deterministically. */
export function scanLineForAllPii(line: string, lineNumber: number): PiiFinding[] {
    if (line.includes('slate-pii-ignore')) return [];
    const findings: PiiFinding[] = [
        ...scanLineForContactPii(line, lineNumber),
        ...scanLineForFinancialPii(line, lineNumber),
        ...scanLineForLocalPaths(line, lineNumber),
        ...scanLineForSecrets(line, lineNumber),
    ];
    findings.sort((a, b) => a.line - b.line || a.column - b.column || a.rule.localeCompare(b.rule));
    return findings;
}

/** Parse optional `.slate-pii-ignore` file at the workspace root. */
export function loadPiiIgnoreRules(workspaceRoot: string): string[] {
    const ignorePath = path.join(workspaceRoot, PII_IGNORE_FILENAME);
    if (!fs.existsSync(ignorePath)) return [];
    try {
        const stat = fs.lstatSync(ignorePath);
        if (!stat.isFile() || stat.isSymbolicLink()) return [];
    } catch {
        return [];
    }
    const raw = fs.readFileSync(ignorePath, 'utf8');
    const rules: string[] = [];
    for (const rawLine of raw.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const normalized = normalizeRelPath(trimmed);
        if (!normalized || normalized.startsWith('/') || normalized.split('/').includes('..')) continue;
        rules.push(normalized);
    }
    return rules;
}

/** Test whether a workspace-relative POSIX path matches any ignore rule. */
export function isPathIgnoredByPiiRules(relPath: string, rules: readonly string[]): boolean {
    const norm = normalizeRelPath(relPath);
    for (const rawRule of rules) {
        const rule = normalizeRelPath(rawRule);
        if (!rule) continue;
        if (rule.endsWith('/')) {
            if (norm.startsWith(rule)) return true;
            continue;
        }
        if (rule.startsWith('*.')) {
            const suffix = rule.slice(1);
            if (norm.endsWith(suffix)) return true;
            continue;
        }
        if (norm === rule || norm.startsWith(`${rule}/`)) return true;
    }
    return false;
}

function decodePngTextChunk(type: string, data: Buffer): string {
    if (type === 'tEXt') {
        return data.toString('utf8').replace(/\0/g, ': ');
    }
    if (type === 'eXIf') {
        return data.toString('latin1').replace(/[^\x20-\x7e]+/g, ' ');
    }
    if (type === 'zTXt') {
        const nul = data.indexOf(0);
        if (nul < 0 || nul + 2 > data.length) return '';
        const keyword = data.subarray(0, nul).toString('utf8');
        try {
            const inflated = zlib.inflateSync(data.subarray(nul + 2), { maxOutputLength: MAX_PNG_METADATA_DECOMPRESSED_BYTES });
            return `${keyword}: ${inflated.toString('utf8')}`;
        } catch {
            return keyword;
        }
    }
    if (type === 'iTXt') {
        const nul = data.indexOf(0);
        if (nul < 0 || nul + 3 > data.length) return '';
        const keyword = data.subarray(0, nul).toString('utf8');
        const compressionFlag = data[nul + 1];
        const rest = data.subarray(nul + 3);
        const langEnd = rest.indexOf(0);
        if (langEnd < 0) return keyword;
        const transEnd = rest.indexOf(0, langEnd + 1);
        if (transEnd < 0) return keyword;
        const payload = rest.subarray(transEnd + 1);
        if (compressionFlag === 1) {
            try {
                const inflated = zlib.inflateSync(payload, { maxOutputLength: MAX_PNG_METADATA_DECOMPRESSED_BYTES });
                return `${keyword}: ${inflated.toString('utf8')}`;
            } catch {
                return keyword;
            }
        }
        return `${keyword}: ${payload.toString('utf8')}`;
    }
    return '';
}

/** Inspect PNG text/EXIF metadata chunks for accidentally embedded PII or local paths. */
export function scanPngMetadataForPii(buffer: Buffer, relPath: string): WorkspacePiiFinding[] {
    if (buffer.length < 8 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return [];
    const findings: WorkspacePiiFinding[] = [];
    let offset = 8;
    while (offset + 12 <= buffer.length) {
        const length = buffer.readUInt32BE(offset);
        const type = buffer.subarray(offset + 4, offset + 8).toString('ascii');
        const dataStart = offset + 8;
        const dataEnd = dataStart + length;
        if (dataEnd + 4 > buffer.length) break;
        if (PNG_TEXT_CHUNKS.has(type) && length > 0) {
            const decoded = decodePngTextChunk(type, buffer.subarray(dataStart, dataEnd));
            for (const line of decoded.split(/\r?\n/)) {
                for (const hit of scanLineForAllPii(line, 0)) {
                    findings.push({
                        file: normalizeRelPath(relPath),
                        rule: hit.rule,
                        redacted: redactPiiMatch(hit.match, hit.rule),
                        line: 0,
                        column: 0,
                        context: `PNG ${type} chunk`,
                    });
                }
            }
        }
        offset = dataEnd + 4;
    }
    return findings;
}

function listFilesViaGit(workspaceRoot: string): string[] | null {
    try {
        const topRaw = execFileSync('git', ['rev-parse', '--show-toplevel'], {
            cwd: workspaceRoot,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
        if (!topRaw) return null;
        const realWorkspace = fs.realpathSync(workspaceRoot);
        const realTop = fs.realpathSync(topRaw);
        const relFromTop = path.relative(realTop, realWorkspace);
        if (relFromTop.startsWith('..') || path.isAbsolute(relFromTop)) return null;

        const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
            cwd: workspaceRoot,
            encoding: 'buffer',
            maxBuffer: 32 * 1024 * 1024,
            stdio: ['ignore', 'pipe', 'ignore'],
        });
        return out
            .toString('utf8')
            .split('\0')
            .map(normalizeRelPath)
            .filter(Boolean);
    } catch {
        return null;
    }
}

function walkWorkspaceFiles(workspaceRoot: string): string[] {
    const results: string[] = [];
    const visit = (dirAbs: string, relPrefix: string): void => {
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(dirAbs, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            if (entry.isSymbolicLink()) continue;
            if (entry.name === '.git') continue;
            const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
            if (entry.isDirectory()) {
                if (DEFAULT_IGNORED_DIRS.has(entry.name)) continue;
                const childAbs = path.join(dirAbs, entry.name);
                // Skip nested git submodules / embedded git repos (matching `git ls-files`)
                if (fs.existsSync(path.join(childAbs, '.git'))) continue;
                visit(childAbs, rel);
            } else if (entry.isFile()) {
                results.push(normalizeRelPath(rel));
            }
        }
    };
    visit(workspaceRoot, '');
    return results.sort();
}

function isLikelyBinary(buf: Buffer): boolean {
    const sampleLen = Math.min(buf.length, 8192);
    for (let i = 0; i < sampleLen; i++) {
        if (buf[i] === 0) return true;
    }
    return false;
}

/** Scan all eligible files in a workspace for PII, local user paths, and leaked secrets. */
export function scanWorkspaceForPii(
    workspaceRoot: string,
    options: PiiScanOptions = {},
): PiiScanReport {
    const absRoot = path.resolve(workspaceRoot);
    let rootStat: fs.Stats;
    try {
        rootStat = fs.statSync(absRoot);
    } catch {
        throw new Error(`PII scan target does not exist: "${absRoot}".`);
    }
    if (!rootStat.isDirectory()) {
        throw new Error(`PII scan target is not a directory: "${absRoot}".`);
    }
    const ignoreRules = [
        ...loadPiiIgnoreRules(absRoot),
        ...(options.extraIgnoreRules ?? []).map(normalizeRelPath).filter(Boolean),
    ];
    const maxTextBytes = options.maxTextBytes ?? DEFAULT_MAX_TEXT_BYTES;
    const candidates = (options.useGitLsFiles !== false ? listFilesViaGit(absRoot) : null)
        ?? walkWorkspaceFiles(absRoot);

    const findings: WorkspacePiiFinding[] = [];
    let filesScanned = 0;
    let filesSkipped = 0;

    for (const relPath of candidates) {
        const normRel = normalizeRelPath(relPath);
        const baseName = path.posix.basename(normRel);
        if (DEFAULT_IGNORED_BASENAMES.has(baseName) || isPathIgnoredByPiiRules(normRel, ignoreRules)) {
            filesSkipped++;
            continue;
        }
        const absFile = path.join(absRoot, normRel);
        let stat: fs.Stats;
        try {
            stat = fs.lstatSync(absFile);
        } catch {
            filesSkipped++;
            continue;
        }
        if (stat.isSymbolicLink() || !stat.isFile()) {
            filesSkipped++;
            continue;
        }

        if (normRel.toLowerCase().endsWith('.png')) {
            if (stat.size > 16 * 1024 * 1024) {
                filesSkipped++;
                continue;
            }
            filesScanned++;
            const pngBuf = fs.readFileSync(absFile);
            findings.push(...scanPngMetadataForPii(pngBuf, normRel));
            continue;
        }

        if (stat.size > maxTextBytes) {
            filesSkipped++;
            continue;
        }

        const buf = fs.readFileSync(absFile);
        if (isLikelyBinary(buf)) {
            filesSkipped++;
            continue;
        }

        filesScanned++;
        const lines = buf.toString('utf8').split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
            const lineHits = scanLineForAllPii(lines[i], i + 1);
            for (const hit of lineHits) {
                findings.push({
                    file: normRel,
                    rule: hit.rule,
                    redacted: redactPiiMatch(hit.match, hit.rule),
                    line: hit.line,
                    column: hit.column,
                });
            }
        }
    }

    findings.sort((a, b) =>
        a.file.localeCompare(b.file)
        || a.line - b.line
        || a.column - b.column
        || a.rule.localeCompare(b.rule),
    );

    return {
        ok: findings.length === 0,
        workspaceRoot: absRoot,
        filesScanned,
        filesSkipped,
        findings,
    };
}

/** Format a PII scan report with redacted previews only (never echoing raw values). */
export function formatPiiReportText(report: PiiScanReport): string {
    if (report.ok) {
        return `✓ PII & Secret Scan PASSED (${report.filesScanned} files scanned, ${report.filesSkipped} skipped, 0 findings).`;
    }
    const lines = [
        `✗ PII & Secret Scan FAILED (${report.findings.length} finding(s) across ${report.filesScanned} files):`,
    ];
    for (const f of report.findings) {
        const loc = f.line > 0 ? `${f.file}:${f.line}:${f.column}` : `${f.file}${f.context ? ` (${f.context})` : ''}`;
        lines.push(`  - [${f.rule}] ${loc} -> ${f.redacted}`);
    }
    lines.push('Sanitize the finding(s) above, or add an inline `slate-pii-ignore` comment / `.slate-pii-ignore` entry for vetted synthetic test fixtures.');
    return lines.join('\n');
}
