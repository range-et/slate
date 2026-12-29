/**
 * Optional, trust-gated async repository linter / typecheck gate (`ruff check`, `mypy`)
 * for Slate forge verification loops, `slate_verify_node`, and `slate_scratchpad` (#120).
 *
 * Security & runtime guarantees:
 * - Strictly allowlisted tool enum (`'ruff' | 'mypy' | 'ruff+mypy'`) — never arbitrary shell strings.
 * - Strictly trust-gated (`isTrusted === true` required; fails closed when untrusted).
 * - Strictly async `child_process.spawn` with `shell: false`, `windowsHide: true`, timeout, and `AbortSignal`.
 * - Fail-closed on non-zero exit with empty stdout (e.g. `python -m ruff` when `ruff` is not installed).
 * - Temporary `mypy` files are written under `os.tmpdir()` (zero workspace symlink hazards) and always cleaned up.
 * - Target imports (`node.imports`) and candidate body lines `[candidateStartLine, candidateEndLine]` are both
 *   checked and remapped, while synthetic dependency imports and stubs are excluded from diagnostics.
 */
import { parser as pythonParser } from '@lezer/python';
import type { SyntaxNode } from '@lezer/common';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { projectModuleName } from './compile/python';
import { getLanguageAdapter } from './language_adapter';
import { codeLines, codeText, tryNormalizeLanguage } from './language_types';
import type { SlateNode, VerificationLinter } from './slate_model';

const MAX_OUTPUT_BYTES = 256 * 1024;
const DEFAULT_LINT_TIMEOUT_MS = 20_000;
const PY_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FUTURE_IMPORT_RE = /^from\s+__future__\s+import\s+/;
const MYPY_LINE_RE = /^((?:[A-Za-z]:)?[^:\r\n]+):(\d+)(?::(\d+))?:\s*(error|warning|note):\s*(.+?)(?:\s+\[([^\]]+)\])?\s*$/;

export interface ForgeLintDiagnostic {
    tool: 'ruff' | 'mypy';
    /** 1-based line inside candidate code, or `0` when reported on a target `node.imports` line. */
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
    projectName?: string;
    /** Known workspace node IDs (or map of ID -> node) so `--stdin-filename` matches `compile/python.ts` `modulePath` (`__init__.py` vs `.py`). */
    allNodeIds?: Iterable<string>;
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
    /** Optional exact map of 1-based harness line -> 1-based candidate line (used when prelude `from __future__` lines are hoisted above dependencies). */
    candidateLineMap?: ReadonlyMap<number, number>;
    /** 1-based harness line numbers holding target `node.imports` so Ruff/mypy import errors (e.g. F401) are reported. */
    targetImportLines: ReadonlySet<number>;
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
        }, Math.max(50, options.timeoutMs));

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

function folderOfNodeId(nodeId: string): string {
    const clean = nodeId.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    return clean.includes('/') ? clean.slice(0, clean.lastIndexOf('/')) : '';
}

/**
 * Compute the compiled Python module path matching `compile/python.ts` `modulePath`:
 * - Root-level nodes (`add`) -> `<outDir>/<projectModuleName(projectName)>.py`
 * - Folder with child subfolders (`a/b` when `a/b/c/...` exists) -> `<outDir>/a/b/__init__.py`
 * - Leaf folder (`a/b/fn`) -> `<outDir>/a/b.py`
 * - Owned class methods compile into their `classOwner`'s module folder.
 */
export function compiledPythonStdinFilename(
    nodeId: string,
    compileOutDir?: string,
    options?: { projectName?: string; classOwner?: string; allNodeIds?: Iterable<string>; ownedNodeIds?: ReadonlySet<string> },
): string {
    const effectiveId = options?.classOwner?.trim() || nodeId;
    const folder = folderOfNodeId(effectiveId);
    let relModule: string;
    if (!folder) {
        relModule = `${projectModuleName(options?.projectName || 'project')}.py`;
    } else {
        let hasChildFolder = false;
        if (options?.allNodeIds) {
            const prefix = `${folder}/`;
            for (const otherId of options.allNodeIds) {
                if (options.ownedNodeIds?.has(otherId)) continue;
                const otherFolder = folderOfNodeId(otherId);
                if (otherFolder.startsWith(prefix)) {
                    hasChildFolder = true;
                    break;
                }
            }
        }
        relModule = hasChildFolder ? `${folder}/__init__.py` : `${folder}.py`;
    }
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

interface HoistedFutureStmt {
    key: string;
    lines: string[];
    origLines: number[];
}

function lineNumberAtOffset(text: string, offset: number): number {
    let line = 1;
    const limit = Math.min(offset, text.length);
    for (let i = 0; i < limit; i++) {
        if (text.charCodeAt(i) === 10) line += 1;
    }
    return line;
}

const NON_DOCSTRING_PREFIX_RE = /^(?:[bBfF]|[rR][bBfF]|[bBfF][rR])/;

/** True ONLY for plain Unicode string literals (and their parenthesized/implicit concatenations), rejecting bytes/f-strings. */
function isPythonDocstringExpr(node: SyntaxNode, src: string): boolean {
    if (node.name === 'String') {
        return !NON_DOCSTRING_PREFIX_RE.test(src.slice(node.from, node.to));
    }
    if (node.name === 'ContinuedString') {
        let count = 0;
        for (let c: SyntaxNode | null = node.firstChild; c; c = c.nextSibling) {
            if (c.name === 'Comment') continue;
            if (!isPythonDocstringExpr(c, src)) return false;
            count += 1;
        }
        return count > 0;
    }
    if (node.name === 'ParenthesizedExpression') {
        const inner: SyntaxNode[] = [];
        for (let c: SyntaxNode | null = node.firstChild; c; c = c.nextSibling) {
            if (c.name !== '(' && c.name !== ')' && c.name !== 'Comment') inner.push(c);
        }
        return inner.length === 1 && isPythonDocstringExpr(inner[0], src);
    }
    return false;
}

/**
 * Use `@lezer/python` AST to split ONLY genuine leading top-level `from __future__ import ...`
 * statements (including multiline parenthesized imports and optional leading plain-Unicode
 * module docstrings BEFORE any future import, rejecting bytes/f-strings and post-future strings,
 * ignoring string literal interiors, and stopping immediately at the first non-future statement).
 */
export function splitLeadingFutureImportsAst(raw: string): {
    leadingDocstring?: { lines: string[]; origLines: number[] };
    futures: HoistedFutureStmt[];
    bodyEntries: Array<{ text: string; origLine: number }>;
    remaining: string;
} {
    const normalized = raw.replace(/\r\n?/g, '\n');
    const allLines = normalized.split('\n');
    if (allLines.length > 1 && allLines[allLines.length - 1] === '') {
        allLines.pop();
    }
    const tree = pythonParser.parse(`${normalized}\n`);
    const futures: HoistedFutureStmt[] = [];
    const hoistedLineNums = new Set<number>();
    let candidateDocstring: { lines: string[]; origLines: number[] } | undefined;

    for (let child: SyntaxNode | null = tree.topNode.firstChild; child; child = child.nextSibling) {
        if (child.name === 'Comment') continue;
        // Python PEP 236 allows an optional plain-Unicode module docstring ONLY BEFORE any `from __future__` import
        if (!candidateDocstring && futures.length === 0 && child.name === 'ExpressionStatement') {
            const exprChild = child.firstChild;
            if (exprChild && !exprChild.nextSibling && isPythonDocstringExpr(exprChild, normalized)) {
                const startLine = lineNumberAtOffset(normalized, child.from);
                const endLine = lineNumberAtOffset(normalized, Math.max(child.from, child.to - 1));
                const docLines: string[] = [];
                const docOrigLines: number[] = [];
                for (let ln = startLine; ln <= endLine && ln <= allLines.length; ln++) {
                    docLines.push(allLines[ln - 1]);
                    docOrigLines.push(ln);
                }
                candidateDocstring = { lines: docLines, origLines: docOrigLines };
                continue;
            }
        }
        if (child.name === 'ImportStatement') {
            const stmtText = normalized.slice(child.from, child.to).trim();
            if (FUTURE_IMPORT_RE.test(stmtText)) {
                const startLine = lineNumberAtOffset(normalized, child.from);
                const endLine = lineNumberAtOffset(normalized, Math.max(child.from, child.to - 1));
                const stmtLines: string[] = [];
                const origLines: number[] = [];
                for (let ln = startLine; ln <= endLine && ln <= allLines.length; ln++) {
                    stmtLines.push(allLines[ln - 1]);
                    origLines.push(ln);
                    hoistedLineNums.add(ln);
                }
                futures.push({
                    key: stmtText.replace(/\s+/g, ' '),
                    lines: stmtLines,
                    origLines,
                });
                continue;
            }
        }
        // First non-future code statement: stop immediately so misplaced `from __future__` stays untouched!
        break;
    }

    // Hoist the leading docstring along with `from __future__` so Ruff D100 still recognizes the module docstring at line 1
    let leadingDocstring: { lines: string[]; origLines: number[] } | undefined;
    if (candidateDocstring && futures.length > 0) {
        leadingDocstring = candidateDocstring;
        for (const ln of candidateDocstring.origLines) hoistedLineNums.add(ln);
    }

    const bodyEntries: Array<{ text: string; origLine: number }> = [];
    for (let i = 0; i < allLines.length; i++) {
        if (!hoistedLineNums.has(i + 1)) {
            bodyEntries.push({ text: allLines[i], origLine: i + 1 });
        }
    }
    if (futures.length > 0) {
        while (bodyEntries.length > 0 && bodyEntries[0].text.trim() === '') {
            bodyEntries.shift();
        }
    }
    return {
        ...(leadingDocstring ? { leadingDocstring } : {}),
        futures,
        bodyEntries,
        remaining: bodyEntries.map(e => e.text).join('\n').trim(),
    };
}

export function comparePreludeOrder(leftId: string, left: SlateNode, rightId: string, right: SlateNode): number {
    return (left.order ?? Number.MAX_SAFE_INTEGER) - (right.order ?? Number.MAX_SAFE_INTEGER)
        || leftId.localeCompare(rightId);
}

/**
 * Assemble an isolated Python lint buffer that hoists `from __future__` to line 1 (including
 * from `_prelude` nodes), tracks target `node.imports` lines separately from synthetic
 * dependency imports so target import violations (e.g. Ruff `F401` / mypy) are caught,
 * provides real typed signatures for in-scope dependencies & preludes, wraps owned class
 * methods inside their owning class frame (`self` + fields + sibling methods), and records
 * exact 1-based `[candidateStartLine, candidateEndLine]` bounds.
 */
export function buildPythonLintHarness(
    node: SlateNode,
    nodeId: string,
    dependencies?: ReadonlyMap<string, SlateNode>,
    compileOutDir?: string,
    pathOptions?: { projectName?: string; allNodeIds?: Iterable<string> },
): PythonLintHarness {
    const deps = dependencies ?? new Map<string, SlateNode>();
    const ownedNodeIds = new Set<string>();
    for (const [depId, depNode] of deps) {
        if (depNode.classOwner) ownedNodeIds.add(depId);
    }
    if (node.classOwner) ownedNodeIds.add(nodeId);

    const stdinFilename = compiledPythonStdinFilename(nodeId, compileOutDir, {
        projectName: pathOptions?.projectName,
        classOwner: node.classOwner,
        allNodeIds: pathOptions?.allNodeIds,
        ownedNodeIds,
    });

    const rawCandidateText = codeText(node);
    const rawCandidateLines = codeLines(rawCandidateText);
    const futureStmtsByKey = new Map<string, { lines: string[]; origLines?: number[] }>();
    const addFutureStmt = (stmt: HoistedFutureStmt, isCandidate: boolean): void => {
        const existing = futureStmtsByKey.get(stmt.key);
        if (!existing) {
            futureStmtsByKey.set(stmt.key, {
                lines: stmt.lines,
                ...(isCandidate ? { origLines: stmt.origLines } : {}),
            });
        } else if (isCandidate && !existing.origLines) {
            existing.origLines = stmt.origLines;
        }
    };
    const targetNormalImports: string[] = [];
    const targetNormalSet = new Set<string>();
    const depOnlyNormalImports = new Set<string>();

    // For prelude candidates, use AST-exact splitting so ONLY genuine leading `from __future__`
    // statements (including multiline `from __future__ import (...)`) are hoisted while string
    // interiors and misplaced `from __future__` statements remain intact for Ruff/Python to check.
    let candidateBodyEntries: Array<{ text: string; origLine: number }>;
    let hoistedCandidateDocstring: { lines: string[]; origLines: number[] } | undefined;
    let hasHoistedCandidateFuture = false;
    if (node.kind === 'prelude') {
        const split = splitLeadingFutureImportsAst(rawCandidateText);
        if (split.futures.length > 0) {
            hasHoistedCandidateFuture = true;
            hoistedCandidateDocstring = split.leadingDocstring;
            for (const f of split.futures) addFutureStmt(f, true);
        }
        candidateBodyEntries = split.bodyEntries;
    } else {
        candidateBodyEntries = rawCandidateLines.map((text, idx) => ({ text, origLine: idx + 1 }));
    }
    const candidateBodyLines = candidateBodyEntries.map(e => e.text);
    const candidateBodyLineCount = Math.max(1, candidateBodyLines.length);

    for (const imp of node.imports) {
        const trimmed = imp.trim();
        if (!trimmed) continue;
        if (FUTURE_IMPORT_RE.test(trimmed)) {
            addFutureStmt({ key: trimmed.replace(/\s+/g, ' '), lines: [trimmed], origLines: [] }, false);
        } else if (!targetNormalSet.has(trimmed)) {
            targetNormalSet.add(trimmed);
            targetNormalImports.push(trimmed);
        }
    }

    const sortedDepEntries = [...deps.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    const depPreludeEntries: Array<[string, SlateNode]> = [];
    for (const [depId, depNode] of sortedDepEntries) {
        for (const imp of depNode.imports) {
            const trimmed = imp.trim();
            if (!trimmed) continue;
            if (FUTURE_IMPORT_RE.test(trimmed)) {
                addFutureStmt({ key: trimmed.replace(/\s+/g, ' '), lines: [trimmed], origLines: [] }, false);
            } else if (!targetNormalSet.has(trimmed)) {
                depOnlyNormalImports.add(trimmed);
            }
        }
        if (depNode.kind === 'prelude') {
            depPreludeEntries.push([depId, depNode]);
        }
    }
    // Sort dependency preludes matching `compile/python.ts` `(order, nodeId)` order.
    // When linting a prelude candidate, same-folder sibling preludes that compile AFTER it are
    // emitted AFTER the candidate so import-time NameErrors are caught while deferred function
    // references remain valid.
    depPreludeEntries.sort(([leftId, left], [rightId, right]) => comparePreludeOrder(leftId, left, rightId, right));
    const preCandidatePreludeBodies: string[] = [];
    const postCandidatePreludeBodies: string[] = [];
    const targetFolder = folderOfNodeId(nodeId);
    for (const [depId, depNode] of depPreludeEntries) {
        const split = splitLeadingFutureImportsAst(codeText(depNode));
        for (const f of split.futures) addFutureStmt(f, false);
        if (!split.remaining) continue;
        const emitsAfterCandidate = node.kind === 'prelude'
            && folderOfNodeId(depId) === targetFolder
            && comparePreludeOrder(depId, depNode, nodeId, node) > 0;
        if (emitsAfterCandidate) {
            postCandidatePreludeBodies.push(split.remaining);
        } else {
            preCandidatePreludeBodies.push(split.remaining);
        }
    }

    const definedNames = new Set<string>();
    if (node.name) definedNames.add(node.name);

    const ownerId = node.classOwner?.trim() || undefined;
    const ownerMethodsByClass = new Map<string, SlateNode[]>();
    for (const [, depNode] of sortedDepEntries) {
        if (depNode.classOwner) {
            const list = ownerMethodsByClass.get(depNode.classOwner) ?? [];
            list.push(depNode);
            ownerMethodsByClass.set(depNode.classOwner, list);
        }
    }

    const depStubSections: string[] = [];
    let needsTypingAny = false;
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
                if (s) {
                    if (s.includes(': Any = ...')) needsTypingAny = true;
                    methodStubs.push(indentBlock(s, 4));
                }
            }
            if (classCode) {
                depStubSections.push(methodStubs.length > 0 ? `${classCode}\n${methodStubs.join('\n')}` : classCode);
                definedNames.add(depNode.name);
            }
            continue;
        }
        const stub = buildStubForDependency(depNode, depNode.name);
        if (stub) {
            if (stub.includes(': Any = ...')) needsTypingAny = true;
            depStubSections.push(stub);
            definedNames.add(depNode.name);
        }
    }

    const fallbackBindings: string[] = [];
    for (const useId of node.uses) {
        if (deps.has(useId)) continue;
        const leaf = useId.includes('/') ? useId.slice(useId.lastIndexOf('/') + 1) : useId;
        if (PY_IDENT_RE.test(leaf) && !definedNames.has(leaf)) {
            fallbackBindings.push(`${leaf}: Any = ...`);
            definedNames.add(leaf);
            needsTypingAny = true;
        }
    }
    // Pre-compute owner sibling method stubs before finalizing `needsTypingAny` so any
    // unparseable sibling fallback (`name: Any = ...`) also brings `from typing import Any` into scope.
    const ownerSiblingBlocks: string[] = [];
    if (ownerId) {
        const siblingMethods = (ownerMethodsByClass.get(ownerId) ?? []).filter(m => m.name !== node.name);
        for (const sib of siblingMethods) {
            const s = buildStubForDependency(sib, sib.name);
            if (s) {
                if (s.includes(': Any = ...')) needsTypingAny = true;
                ownerSiblingBlocks.push(indentBlock(s, 4));
            }
        }
    }

    if (needsTypingAny && !targetNormalSet.has('from typing import Any')) {
        depOnlyNormalImports.add('from typing import Any');
    }

    // Build preamble line-by-line so `targetImportLines` and `candidateLineMap` record exact 1-based line numbers.
    const preambleLines: string[] = [];
    const targetImportLines = new Set<number>();
    const candidateLineMap = new Map<number, number>();
    const appendSection = (linesToAdd: readonly string[], trackAsTargetImport = false): void => {
        if (linesToAdd.length === 0) return;
        if (preambleLines.length > 0) preambleLines.push('');
        for (const l of linesToAdd) {
            preambleLines.push(l);
            if (trackAsTargetImport) {
                targetImportLines.add(preambleLines.length);
            }
        }
    };

    if (hoistedCandidateDocstring) {
        for (let i = 0; i < hoistedCandidateDocstring.lines.length; i++) {
            preambleLines.push(hoistedCandidateDocstring.lines[i]);
            candidateLineMap.set(preambleLines.length, hoistedCandidateDocstring.origLines[i]);
        }
    }
    if (futureStmtsByKey.size > 0) {
        const sortedKeys = [...futureStmtsByKey.keys()].sort();
        for (const key of sortedKeys) {
            const entry = futureStmtsByKey.get(key)!;
            for (let i = 0; i < entry.lines.length; i++) {
                preambleLines.push(entry.lines[i]);
                if (entry.origLines && entry.origLines[i] !== undefined) {
                    candidateLineMap.set(preambleLines.length, entry.origLines[i]);
                }
            }
        }
    }
    // Emit target + dependency normal imports as one contiguous block (no synthetic blank line
    // between them) while tracking only `targetNormalImports` rows in `targetImportLines`.
    const depNormalList = [...depOnlyNormalImports];
    if (targetNormalImports.length > 0 || depNormalList.length > 0) {
        if (preambleLines.length > 0) preambleLines.push('');
        for (const l of targetNormalImports) {
            preambleLines.push(l);
            targetImportLines.add(preambleLines.length);
        }
        for (const l of depNormalList) {
            preambleLines.push(l);
        }
    }
    for (const prelude of preCandidatePreludeBodies) {
        appendSection(prelude.split('\n'), false);
    }
    for (const stubSec of depStubSections) {
        appendSection(stubSec.split('\n'), false);
    }
    if (fallbackBindings.length > 0) {
        appendSection(fallbackBindings, false);
    }

    let fullSource: string;
    let candidateStartLine: number;

    if (ownerId) {
        const ownerNode = deps.get(ownerId);
        const rawOwnerLines = ownerNode ? codeLines(codeText(ownerNode)) : ['class _SlateOwner:'];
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
        const classPrefix = ownerHasBodyLines && ownerSiblingBlocks.length > 0
            ? `${ownerHeaderBlock}\n\n${ownerSiblingBlocks.join('\n\n')}`
            : [ownerHeaderBlock, ...(ownerSiblingBlocks.length > 0 ? [ownerSiblingBlocks.join('\n\n')] : [])].join('\n');
        appendSection(classPrefix.split('\n'), false);
        const needsBlankLineBeforeMethod = ownerHasBodyLines || ownerSiblingBlocks.length > 0;
        const indentedCandidate = indentBlock(candidateBodyLines.join('\n'), 4);
        if (needsBlankLineBeforeMethod) {
            candidateStartLine = preambleLines.length + 2;
            fullSource = `${preambleLines.join('\n')}\n\n${indentedCandidate}\n`;
        } else {
            candidateStartLine = preambleLines.length + 1;
            fullSource = `${preambleLines.join('\n')}\n${indentedCandidate}\n`;
        }
    } else if (candidateBodyEntries.length === 0) {
        candidateStartLine = 1;
        fullSource = preambleLines.length > 0 ? `${preambleLines.join('\n')}\n` : '\n';
    } else if (preambleLines.length > 0) {
        // Two blank lines between preamble and top-level function/class (PEP 8 / Ruff E302 clean)
        candidateStartLine = preambleLines.length + 3;
        fullSource = `${preambleLines.join('\n')}\n\n\n${candidateBodyLines.join('\n')}\n`;
    } else {
        candidateStartLine = 1;
        fullSource = `${candidateBodyLines.join('\n')}\n`;
    }

    for (let i = 0; i < candidateBodyEntries.length; i++) {
        candidateLineMap.set(candidateStartLine + i, candidateBodyEntries[i].origLine);
    }
    const candidateEndLine = candidateStartLine + candidateBodyLineCount - 1;

    // For class frame candidates (`kind: 'class'`), append owned methods indented inside the class
    // body AFTER `candidateEndLine` (outside candidateLineMap) so class-level imports referenced
    // only in owned method annotations/bodies do not trigger false Ruff `F401` diagnostics.
    if (node.kind === 'class' && !ownerId) {
        const ownMethods = ownerMethodsByClass.get(nodeId) ?? [];
        if (ownMethods.length > 0) {
            const methodBlocks = ownMethods
                .map(m => indentBlock(codeText(m).trim(), 4))
                .filter(Boolean);
            if (methodBlocks.length > 0) {
                fullSource = `${fullSource.replace(/\n+$/, '')}\n\n${methodBlocks.join('\n\n')}\n`;
            }
        }
    }

    if (postCandidatePreludeBodies.length > 0) {
        fullSource = `${fullSource.replace(/\n+$/, '')}\n\n\n${postCandidatePreludeBodies.join('\n\n')}\n`;
    }

    return {
        source: fullSource,
        candidateStartLine,
        candidateEndLine,
        ...(hasHoistedCandidateFuture ? { candidateLineMap } : {}),
        targetImportLines,
        stdinFilename,
    };
}

// Module-level import ordering/placement rules belong to `compile/python.ts` + formatter,
// not isolated single-atom lint harnesses that prepend synthetic dependency imports.
const IGNORED_TARGET_IMPORT_RUFF_CODES = new Set(['I001', 'I002', 'E402']);

/** Parse `ruff check --output-format json` stdout and filter to candidate body & target import lines. */
export function parseRuffJsonOutput(
    stdout: string,
    candidateStartLine: number,
    candidateEndLine: number,
    targetImportLines?: ReadonlySet<number>,
    candidateLineMap?: ReadonlyMap<number, number>,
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
        const mappedLine = candidateLineMap
            ? candidateLineMap.get(row)
            : (row >= candidateStartLine && row <= candidateEndLine ? row - candidateStartLine + 1 : undefined);
        const inCandidate = mappedLine !== undefined;
        const inTargetImport = Boolean(targetImportLines?.has(row));
        if (!inCandidate && !inTargetImport) continue;
        const col = typeof loc?.column === 'number' ? loc.column : undefined;
        const code = typeof rec.code === 'string' && rec.code ? rec.code : undefined;
        if (!inCandidate && inTargetImport && code && IGNORED_TARGET_IMPORT_RUFF_CODES.has(code)) {
            continue;
        }
        const message = typeof rec.message === 'string' ? rec.message.trim() : 'Ruff violation';
        diagnostics.push({
            tool: 'ruff',
            line: inCandidate ? mappedLine : 0,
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

/** Parse `mypy --no-color-output --show-error-codes` stdout safely (Windows drive letters, target-file & target-import filtering). */
export function parseMypyOutput(
    stdout: string,
    candidateStartLine: number,
    candidateEndLine: number,
    expectedFilePath?: string,
    cwd?: string,
    targetImportLines?: ReadonlySet<number>,
    candidateLineMap?: ReadonlyMap<number, number>,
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
        if (!Number.isFinite(row)) continue;
        const mappedLine = candidateLineMap
            ? candidateLineMap.get(row)
            : (row >= candidateStartLine && row <= candidateEndLine ? row - candidateStartLine + 1 : undefined);
        const inCandidate = mappedLine !== undefined;
        const inTargetImport = Boolean(targetImportLines?.has(row));
        if (!inCandidate && !inTargetImport) continue;
        diagnostics.push({
            tool: 'mypy',
            line: inCandidate ? mappedLine : 0,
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
        const loc = d.line === 0 ? 'import' : `line ${d.line}`;
        lines.push(`[${tag}] ${loc}: ${d.message}`);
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
    const harness = buildPythonLintHarness(
        options.node,
        options.nodeId,
        options.dependencies,
        options.compileOutDir,
        { projectName: options.projectName, allNodeIds: options.allNodeIds },
    );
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
            // Fail closed when ruff (or `python -m ruff`) exits non-zero with empty stdout (e.g. `No module named ruff`).
            if (res.exitCode !== 0 && res.stdout.trim() === '') {
                const detail = (res.stderr || `exit code ${res.exitCode}`).trim();
                errors.push(`ruff check failed: ${detail}`);
                continue;
            }
            const parsed = parseRuffJsonOutput(
                res.stdout,
                harness.candidateStartLine,
                harness.candidateEndLine,
                harness.targetImportLines,
                harness.candidateLineMap,
            );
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
                // Fail closed when mypy (or `python -m mypy`) exits non-zero with empty stdout (e.g. `No module named mypy`).
                if (res.exitCode !== 0 && res.stdout.trim() === '') {
                    const detail = (res.stderr || `exit code ${res.exitCode}`).trim();
                    errors.push(`mypy failed: ${detail}`);
                    continue;
                }
                const parsed = parseMypyOutput(
                    res.stdout,
                    harness.candidateStartLine,
                    harness.candidateEndLine,
                    tmpFile,
                    options.workspaceRoot,
                    harness.targetImportLines,
                    harness.candidateLineMap,
                );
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
