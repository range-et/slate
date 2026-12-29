/**
 * Optional, trust-gated async repository linter / typecheck gate (`ruff check`, `mypy`)
 * for Slate forge verification loops and `slate_verify_node` (#120).
 *
 * Security & runtime guarantees:
 * - Strictly allowlisted tool enum (`'ruff' | 'mypy' | 'ruff+mypy'`) — never arbitrary shell strings.
 * - Strictly trust-gated (`isTrusted === true` required; fails closed when untrusted).
 * - Strictly async `child_process.spawn` with `shell: false`, `windowsHide: true`, timeout, and `AbortSignal`.
 * - Temporary `mypy` files are written under `os.tmpdir()` (zero workspace symlink hazards) and always cleaned up.
 * - Candidate diagnostics are filtered strictly to `[candidateStartLine, candidateEndLine]` and remapped to
 *   1-based candidate line numbers, eliminating false `F821` / `mypy` noise from in-scope dependencies or class frames.
 */
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { getLanguageAdapter } from './language_adapter';
import { codeLines, codeText, tryNormalizeLanguage } from './language_types';
import type { SlateNode, VerificationLinter } from './slate_model';

const MAX_OUTPUT_BYTES = 256 * 1024;
const DEFAULT_LINT_TIMEOUT_MS = 20_000;
const PY_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MYPY_LINE_RE = /^((?:[A-Za-z]:)?[^:\r\n]+):(\d+)(?::(\d+))?:\s*(error|warning|note):\s*(.+?)(?:\s+\[([^\]]+)\])?\s*$/;

export interface ForgeLintDiagnostic {
    tool: 'ruff' | 'mypy';
    line: number;
    column?: number;
    code?: string;
    message: string;
}

export interface ForgeLintResult {
    ok: boolean;
    skipped?: boolean;
    diagnostics: ForgeLintDiagnostic[];
    errors: string[];
    summary?: string;
}

export interface ForgeLintExecResult {
    exitCode: number | null;
    stdout: string;
    stderr: string;
    error?: NodeJS.ErrnoException;
    timedOut?: boolean;
    aborted?: boolean;
}

export type ForgeLinterExec = (
    command: string,
    args: readonly string[],
    options: { cwd: string; stdin?: string; timeoutMs: number; signal?: AbortSignal },
) => Promise<ForgeLintExecResult>;

export interface RunForgeLinterOptions {
    workspaceRoot: string;
    linter?: VerificationLinter;
    node: SlateNode;
    nodeId: string;
    language?: string;
    dependencies?: ReadonlyMap<string, SlateNode>;
    compileOutDir?: string;
    pythonPath?: string;
    isTrusted: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
    exec?: ForgeLinterExec;
    maxSummaryChars?: number;
}

export interface PythonLintHarness {
    source: string;
    candidateStartLine: number;
    candidateEndLine: number;
    stdinFilename: string;
}

/** Async `child_process.spawn` runner with `shell: false`, timeout, AbortSignal, and bounded buffers. */
export async function defaultForgeLinterExec(
    command: string,
    args: readonly string[],
    options: { cwd: string; stdin?: string; timeoutMs: number; signal?: AbortSignal },
): Promise<ForgeLintExecResult> {
    if (options.signal?.aborted) {
        return { exitCode: null, stdout: '', stderr: '', aborted: true };
    }
    return new Promise<ForgeLintExecResult>(resolve => {
        let settled = false;
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        let aborted = false;

        const child = spawn(command, [...args], {
            cwd: options.cwd,
            shell: false,
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
        });

        const finish = (result: ForgeLintExecResult): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            options.signal?.removeEventListener('abort', onAbort);
            resolve(result);
        };

        const killChild = (): void => {
            try {
                child.kill();
            } catch {
                // ignore
            }
        };

        const onAbort = (): void => {
            aborted = true;
            killChild();
        };
        options.signal?.addEventListener('abort', onAbort, { once: true });

        const timer = setTimeout(() => {
            timedOut = true;
            killChild();
        }, Math.max(500, options.timeoutMs));

        child.stdout?.on('data', chunk => {
            if (stdout.length < MAX_OUTPUT_BYTES) {
                stdout += String(chunk).slice(0, MAX_OUTPUT_BYTES - stdout.length);
            }
        });
        child.stderr?.on('data', chunk => {
            if (stderr.length < MAX_OUTPUT_BYTES) {
                stderr += String(chunk).slice(0, MAX_OUTPUT_BYTES - stderr.length);
            }
        });

        child.on('error', err => {
            finish({ exitCode: null, stdout, stderr, error: err as NodeJS.ErrnoException, timedOut, aborted });
        });

        child.on('close', exitCode => {
            finish({ exitCode, stdout, stderr, timedOut, aborted });
        });

        if (options.stdin !== undefined) {
            child.stdin?.on('error', () => {});
            child.stdin?.end(options.stdin, 'utf8');
        } else {
            child.stdin?.end();
        }
    });
}

function isDisallowedBatchScript(exePath: string): boolean {
    const lower = exePath.toLowerCase();
    return lower.endsWith('.bat') || lower.endsWith('.cmd');
}

/**
 * Resolve a Python linter executable safely on Windows/POSIX without `shell: true`:
 * 1. Sibling binary beside `pythonPath` (e.g. `.venv/Scripts/ruff.exe`, `.venv/bin/mypy`)
 * 2. `[pythonPath, '-m', tool]` when `pythonPath` is configured and exists
 * 3. Bare `tool` (`ruff` / `mypy`) on `PATH`
 */
export function resolvePythonLinterInvocation(
    tool: 'ruff' | 'mypy',
    workspaceRoot: string,
    pythonPath?: string,
): { command: string; prefixArgs: string[] } {
    if (pythonPath && pythonPath.trim()) {
        const rawPy = pythonPath.trim();
        const resolvedPy = path.isAbsolute(rawPy) ? rawPy : path.resolve(workspaceRoot, rawPy);
        if (!isDisallowedBatchScript(resolvedPy) && fs.existsSync(resolvedPy)) {
            const dir = path.dirname(resolvedPy);
            const candidates = process.platform === 'win32'
                ? [`${tool}.exe`, tool]
                : [tool];
            for (const cand of candidates) {
                const sibling = path.join(dir, cand);
                if (!isDisallowedBatchScript(sibling) && fs.existsSync(sibling)) {
                    return { command: sibling, prefixArgs: [] };
                }
            }
            return { command: resolvedPy, prefixArgs: ['-m', tool] };
        }
    }
    return { command: tool, prefixArgs: [] };
}

function compiledPythonStdinFilename(nodeId: string, compileOutDir?: string): string {
    const cleanId = nodeId.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const folder = cleanId.includes('/') ? cleanId.slice(0, cleanId.lastIndexOf('/')) : '';
    const relModule = folder ? `${folder}.py` : `${cleanId || 'module'}.py`;
    if (compileOutDir && compileOutDir.trim()) {
        const normOut = compileOutDir.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
        return `${normOut}/${relModule}`;
    }
    return relModule;
}

function indentBlock(text: string, spaces: number): string {
    const pad = ' '.repeat(spaces);
    return codeLines(text).map(line => (line.trim().length > 0 ? `${pad}${line}` : '')).join('\n');
}

function buildStubForDependency(depNode: SlateNode, fallbackName: string): string | null {
    const pyAdapter = getLanguageAdapter('python');
    const raw = codeText(depNode);
    const parsed = pyAdapter.parseModule(`${raw}\n`, `<dep:${depNode.name}>`);
    const topUnit = parsed.units.find(u => u.parentId === null);
    if (topUnit && (topUnit.kind === 'function' || topUnit.kind === 'method')) {
        const stub = pyAdapter.stubifyTargetSource(raw, topUnit);
        if (stub.trim()) return stub;
    }
    if (PY_IDENT_RE.test(fallbackName)) {
        return `${fallbackName}: Any = ...`;
    }
    return null;
}

/**
 * Assemble an isolated Python lint buffer that hoists `from __future__` to line 1,
 * provides real typed signatures for in-scope dependencies & preludes, wraps owned
 * class methods inside their owning class frame (`self` + fields + sibling methods),
 * and records the exact 1-based `[candidateStartLine, candidateEndLine]` range.
 */
export function buildPythonLintHarness(
    node: SlateNode,
    nodeId: string,
    dependencies?: ReadonlyMap<string, SlateNode>,
    compileOutDir?: string,
): PythonLintHarness {
    const futureImports = new Set<string>();
    const normalImports = new Set<string>();
    const addImport = (line: string): void => {
        const trimmed = line.trim();
        if (!trimmed) return;
        if (/^from\s+__future__\s+import\s+/.test(trimmed)) {
            futureImports.add(trimmed);
        } else {
            normalImports.add(trimmed);
        }
    };

    for (const imp of node.imports) addImport(imp);
    const deps = dependencies ?? new Map<string, SlateNode>();
    for (const dep of deps.values()) {
        for (const imp of dep.imports) addImport(imp);
    }

    const preambleSections: string[] = [];
    if (futureImports.size > 0) {
        preambleSections.push([...futureImports].sort().join('\n'));
    }
    normalImports.add('from typing import Any');
    if (normalImports.size > 0) {
        preambleSections.push([...normalImports].join('\n'));
    }

    const definedNames = new Set<string>();
    if (node.name) definedNames.add(node.name);

    // 1. Folder preludes
    const sortedDepEntries = [...deps.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    for (const [, depNode] of sortedDepEntries) {
        if (depNode.kind === 'prelude') {
            const preludeText = codeText(depNode).trim();
            if (preludeText) preambleSections.push(preludeText);
        }
    }

    // 2. Non-owner dependency classes and standalone functions
    const ownerId = node.classOwner?.trim() || undefined;
    const ownerMethodsByClass = new Map<string, SlateNode[]>();
    for (const [, depNode] of sortedDepEntries) {
        if (depNode.classOwner) {
            const list = ownerMethodsByClass.get(depNode.classOwner) ?? [];
            list.push(depNode);
            ownerMethodsByClass.set(depNode.classOwner, list);
        }
    }

    for (const [depId, depNode] of sortedDepEntries) {
        if (depNode.kind === 'prelude' || depNode.kind === 'epilogue') continue;
        if (depId === ownerId) continue;
        if (depNode.classOwner) continue;
        if (depNode.kind === 'class') {
            const classCode = codeText(depNode).trim();
            const methods = ownerMethodsByClass.get(depId) ?? [];
            const methodStubs: string[] = [];
            for (const m of methods) {
                const s = buildStubForDependency(m, m.name);
                if (s) methodStubs.push(indentBlock(s, 4));
            }
            if (classCode) {
                preambleSections.push(methodStubs.length > 0 ? `${classCode}\n${methodStubs.join('\n')}` : classCode);
                definedNames.add(depNode.name);
            }
            continue;
        }
        const stub = buildStubForDependency(depNode, depNode.name);
        if (stub) {
            preambleSections.push(stub);
            definedNames.add(depNode.name);
        }
    }

    // 3. Fallback Any bindings for any unresolved `uses` names
    const fallbackBindings: string[] = [];
    for (const useId of node.uses) {
        if (deps.has(useId)) continue;
        const leaf = useId.includes('/') ? useId.slice(useId.lastIndexOf('/') + 1) : useId;
        if (PY_IDENT_RE.test(leaf) && !definedNames.has(leaf)) {
            fallbackBindings.push(`${leaf}: Any = ...`);
            definedNames.add(leaf);
        }
    }
    if (fallbackBindings.length > 0) {
        preambleSections.push(fallbackBindings.join('\n'));
    }

    const rawCandidateLines = codeLines(codeText(node));
    const candidateLineCount = Math.max(1, rawCandidateLines.length);

    let fullSource: string;
    let candidateStartLine: number;

    if (ownerId) {
        const ownerNode = deps.get(ownerId);
        const rawOwnerLines = ownerNode ? codeLines(codeText(ownerNode)) : ['class _SlateOwner:'];
        // Strip trailing placeholder body (`pass` / `...`) on an empty class frame before appending methods
        const ownerLines = [...rawOwnerLines];
        while (ownerLines.length > 0 && ownerLines[ownerLines.length - 1].trim() === '') {
            ownerLines.pop();
        }
        const classHeaderIdx = ownerLines.findIndex(line => /^\s*class\b/.test(line));
        if (classHeaderIdx >= 0 && ownerLines.length === classHeaderIdx + 2) {
            const onlyBodyLine = ownerLines[classHeaderIdx + 1].trim();
            if (onlyBodyLine === 'pass' || onlyBodyLine === '...') {
                ownerLines.pop();
            }
        }
        const ownerHeaderBlock = ownerLines.join('\n') || 'class _SlateOwner:';
        const ownerHasBodyLines = classHeaderIdx >= 0
            ? ownerLines.slice(classHeaderIdx + 1).some(line => line.trim().length > 0)
            : ownerLines.length > 1;
        const siblingMethods = (ownerMethodsByClass.get(ownerId) ?? []).filter(m => m.name !== node.name);
        const siblingBlocks: string[] = [];
        for (const sib of siblingMethods) {
            const s = buildStubForDependency(sib, sib.name);
            if (s) siblingBlocks.push(indentBlock(s, 4));
        }
        const classPrefixParts: string[] = [ownerHeaderBlock];
        if (siblingBlocks.length > 0) {
            classPrefixParts.push(siblingBlocks.join('\n\n'));
        }
        const classPrefix = ownerHasBodyLines && siblingBlocks.length > 0
            ? `${ownerHeaderBlock}\n\n${siblingBlocks.join('\n\n')}`
            : classPrefixParts.join('\n');
        const needsBlankLineBeforeMethod = ownerHasBodyLines || siblingBlocks.length > 0;
        const preambleText = [...preambleSections, classPrefix].filter(Boolean).join('\n\n');
        const prefixLines = preambleText ? preambleText.split('\n') : [];
        const indentedCandidate = indentBlock(rawCandidateLines.join('\n'), 4);
        if (needsBlankLineBeforeMethod) {
            // One blank line before method avoids false Ruff E301 when class fields or sibling methods precede it
            candidateStartLine = prefixLines.length + 2;
            fullSource = `${preambleText}\n\n${indentedCandidate}\n`;
        } else {
            candidateStartLine = prefixLines.length + 1;
            fullSource = `${preambleText}\n${indentedCandidate}\n`;
        }
    } else {
        const preambleText = preambleSections.filter(Boolean).join('\n\n');
        if (preambleText) {
            const prefixLines = preambleText.split('\n');
            // Two blank lines between preamble and candidate (PEP 8 / ruff E302 clean!)
            candidateStartLine = prefixLines.length + 3;
            fullSource = `${preambleText}\n\n\n${rawCandidateLines.join('\n')}\n`;
        } else {
            candidateStartLine = 1;
            fullSource = `${rawCandidateLines.join('\n')}\n`;
        }
    }

    const candidateEndLine = candidateStartLine + candidateLineCount - 1;
    return {
        source: fullSource,
        candidateStartLine,
        candidateEndLine,
        stdinFilename: compiledPythonStdinFilename(nodeId, compileOutDir),
    };
}

/** Parse `ruff check --output-format json` stdout and filter to candidate line bounds. */
export function parseRuffJsonOutput(
    stdout: string,
    candidateStartLine: number,
    candidateEndLine: number,
): { diagnostics: ForgeLintDiagnostic[]; parseError?: string } {
    const trimmed = stdout.trim();
    if (!trimmed) return { diagnostics: [] };
    let parsed: unknown;
    try {
        parsed = JSON.parse(trimmed);
    } catch (err) {
        return {
            diagnostics: [],
            parseError: `Failed to parse ruff JSON output: ${err instanceof Error ? err.message : String(err)}`,
        };
    }
    if (!Array.isArray(parsed)) {
        return { diagnostics: [], parseError: 'Unexpected non-array JSON output from ruff check.' };
    }
    const diagnostics: ForgeLintDiagnostic[] = [];
    for (const item of parsed) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const loc = rec.location as { row?: unknown; column?: unknown } | undefined;
        const row = typeof loc?.row === 'number' ? loc.row : 0;
        if (row < candidateStartLine || row > candidateEndLine) continue;
        const col = typeof loc?.column === 'number' ? loc.column : undefined;
        const code = typeof rec.code === 'string' && rec.code ? rec.code : undefined;
        const message = typeof rec.message === 'string' ? rec.message.trim() : 'Ruff violation';
        diagnostics.push({
            tool: 'ruff',
            line: row - candidateStartLine + 1,
            ...(col !== undefined ? { column: col } : {}),
            ...(code ? { code } : {}),
            message,
        });
    }
    return { diagnostics };
}

function normalizePathForCompare(rawPath: string, baseDir?: string): string {
    const resolved = path.isAbsolute(rawPath) || /^[A-Za-z]:[\\/]/.test(rawPath)
        ? rawPath
        : (baseDir ? path.resolve(baseDir, rawPath) : rawPath);
    const normalized = resolved.replace(/\\/g, '/').replace(/\/+/g, '/');
    return process.platform === 'win32' || /^[A-Za-z]:\//.test(normalized)
        ? normalized.toLowerCase()
        : normalized;
}

function mypyDiagnosticMatchesTargetFile(diagPath: string, expectedFilePath: string, baseDir?: string): boolean {
    const cleanDiag = diagPath.trim();
    if (!cleanDiag) return false;
    const normExpected = normalizePathForCompare(expectedFilePath, baseDir);
    if (!cleanDiag.includes('/') && !cleanDiag.includes('\\')) {
        const expectedBase = path.posix.basename(normExpected);
        const diagBase = (process.platform === 'win32' || /^[A-Za-z]:\//.test(normExpected))
            ? cleanDiag.toLowerCase()
            : cleanDiag;
        return diagBase === expectedBase;
    }
    const normDiag = normalizePathForCompare(cleanDiag, baseDir);
    return normDiag === normExpected;
}

/** Parse `mypy --no-color-output --show-error-codes` stdout safely (Windows drive letters & target-file filtering). */
export function parseMypyOutput(
    stdout: string,
    candidateStartLine: number,
    candidateEndLine: number,
    expectedFilePath?: string,
    cwd?: string,
): ForgeLintDiagnostic[] {
    const diagnostics: ForgeLintDiagnostic[] = [];
    for (const rawLine of stdout.split(/\r?\n/)) {
        const match = rawLine.match(MYPY_LINE_RE);
        if (!match) continue;
        const filePath = match[1];
        const row = Number(match[2]);
        const col = match[3] ? Number(match[3]) : undefined;
        const severity = match[4];
        const message = match[5].trim();
        const code = match[6]?.trim() || undefined;
        if (severity !== 'error') continue;
        if (expectedFilePath && !mypyDiagnosticMatchesTargetFile(filePath, expectedFilePath, cwd)) {
            continue;
        }
        if (!Number.isFinite(row) || row < candidateStartLine || row > candidateEndLine) continue;
        diagnostics.push({
            tool: 'mypy',
            line: row - candidateStartLine + 1,
            ...(col !== undefined && Number.isFinite(col) ? { column: col } : {}),
            ...(code ? { code } : {}),
            message,
        });
    }
    return diagnostics;
}

export function formatLintSummary(
    diagnostics: readonly ForgeLintDiagnostic[],
    errors: readonly string[],
    maxChars = 600,
): string {
    const lines: string[] = [];
    for (const err of errors) {
        lines.push(`Linter error: ${err}`);
    }
    for (const d of diagnostics.slice(0, 12)) {
        const tag = d.code ? `${d.tool} ${d.code}` : d.tool;
        lines.push(`[${tag}] line ${d.line}: ${d.message}`);
    }
    if (diagnostics.length > 12) {
        lines.push(`... (${diagnostics.length - 12} more lint diagnostic(s))`);
    }
    const text = lines.join('\n');
    if (text.length <= maxChars) return text;
    return `${text.slice(0, Math.max(40, maxChars - 3))}...`;
}

/**
 * Run the configured trust-gated repo linter (`ruff`, `mypy`, or `ruff+mypy`) on a single candidate node.
 */
export async function runForgeLinter(options: RunForgeLinterOptions): Promise<ForgeLintResult> {
    const linter = options.linter;
    if (!linter) {
        return { ok: true, skipped: true, diagnostics: [], errors: [] };
    }
    const lang = tryNormalizeLanguage(options.language ?? options.node.language ?? 'python') ?? 'python';
    if (lang !== 'python') {
        return { ok: true, skipped: true, diagnostics: [], errors: [] };
    }
    if (!options.isTrusted) {
        const msg = `verification.linter="${linter}" requires a trusted workspace (pass --trust-workspace or trust the VS Code workspace).`;
        return { ok: false, diagnostics: [], errors: [msg], summary: formatLintSummary([], [msg], options.maxSummaryChars) };
    }

    const exec = options.exec ?? defaultForgeLinterExec;
    const timeoutMs = options.timeoutMs ?? DEFAULT_LINT_TIMEOUT_MS;
    const harness = buildPythonLintHarness(options.node, options.nodeId, options.dependencies, options.compileOutDir);
    const tools: Array<'ruff' | 'mypy'> = linter === 'ruff+mypy' ? ['ruff', 'mypy'] : [linter];
    const diagnostics: ForgeLintDiagnostic[] = [];
    const errors: string[] = [];

    for (const tool of tools) {
        if (options.signal?.aborted) {
            errors.push(`Linter "${tool}" aborted.`);
            break;
        }
        const inv = resolvePythonLinterInvocation(tool, options.workspaceRoot, options.pythonPath);
        if (tool === 'ruff') {
            const res = await exec(
                inv.command,
                [...inv.prefixArgs, 'check', '--output-format', 'json', '--stdin-filename', harness.stdinFilename, '-'],
                { cwd: options.workspaceRoot, stdin: harness.source, timeoutMs, signal: options.signal },
            );
            if (res.aborted) {
                errors.push('ruff check aborted.');
                continue;
            }
            if (res.timedOut) {
                errors.push(`ruff check timed out after ${timeoutMs}ms.`);
                continue;
            }
            if (res.error) {
                const detail = res.error.code === 'ENOENT'
                    ? 'ruff executable not found on PATH (install ruff or remove verification.linter from slate.json).'
                    : res.error.message;
                errors.push(detail);
                continue;
            }
            const parsed = parseRuffJsonOutput(res.stdout, harness.candidateStartLine, harness.candidateEndLine);
            if (parsed.parseError) {
                const stderr = res.stderr.trim();
                errors.push(stderr ? `${parsed.parseError} (${stderr})` : parsed.parseError);
                continue;
            }
            if (res.exitCode !== 0 && res.exitCode !== 1 && parsed.diagnostics.length === 0) {
                const detail = (res.stderr || res.stdout || `exit code ${res.exitCode}`).trim();
                errors.push(`ruff check failed: ${detail}`);
                continue;
            }
            diagnostics.push(...parsed.diagnostics);
        } else {
            let tmpDir: string | null = null;
            try {
                tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'slate-lint-'));
                const leaf = (options.node.name && PY_IDENT_RE.test(options.node.name)) ? options.node.name : 'candidate';
                const tmpFile = path.join(tmpDir, `${leaf}.py`);
                await fs.promises.writeFile(tmpFile, harness.source, 'utf8');
                const res = await exec(
                    inv.command,
                    [...inv.prefixArgs, '--no-color-output', '--show-error-codes', '--follow-imports=silent', tmpFile],
                    { cwd: options.workspaceRoot, timeoutMs, signal: options.signal },
                );
                if (res.aborted) {
                    errors.push('mypy aborted.');
                    continue;
                }
                if (res.timedOut) {
                    errors.push(`mypy timed out after ${timeoutMs}ms.`);
                    continue;
                }
                if (res.error) {
                    const detail = res.error.code === 'ENOENT'
                        ? 'mypy executable not found on PATH (install mypy or remove verification.linter from slate.json).'
                        : res.error.message;
                    errors.push(detail);
                    continue;
                }
                const parsed = parseMypyOutput(res.stdout, harness.candidateStartLine, harness.candidateEndLine, tmpFile, options.workspaceRoot);
                if (res.exitCode !== 0 && res.exitCode !== 1 && parsed.length === 0) {
                    const detail = (res.stderr || res.stdout || `exit code ${res.exitCode}`).trim();
                    errors.push(`mypy failed: ${detail}`);
                    continue;
                }
                diagnostics.push(...parsed);
            } finally {
                if (tmpDir) {
                    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
                }
            }
        }
    }

    const ok = diagnostics.length === 0 && errors.length === 0;
    return {
        ok,
        diagnostics,
        errors,
        ...(ok ? {} : { summary: formatLintSummary(diagnostics, errors, options.maxSummaryChars) }),
    };
}
