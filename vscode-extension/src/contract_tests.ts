/**
 * Contract-only test export (Phase A, deterministic / zero LLM) and isolated blind test-forge
 * (Phase B, stub-only prompt that never exposes forged implementation bodies) (#92 / F-010a).
 *
 * Pure Node module (no `vscode` dependency).
 */
import * as fs from 'fs/promises';
import * as path from 'path';

import {
    assertSafeNodeId,
    codeText,
    CONFIG_PATH,
    DEFAULT_NODE_LANGUAGE,
    NODES_DIR,
    nodeIdForPath,
    parseConfig,
    parseNode,
    type SlateConfig,
    type SlateNode,
} from './slate_folder';
import { getLanguageAdapter, tryGetLanguageAdapter } from './language_adapter';
import { isSlateGeneratedContent, normalizeCompileOutputPath } from './language_types';
import {
    evaluateProjectCredentialAccess,
    resolveLlmConfig,
    streamLlamaCompletion,
    type LlmConfigInput,
    type UsageSink,
} from './llama_transport';
import { assertPathInsideRealDir, assertSafeCompileOutDir, caseCollisionKey } from './path_safety';
import { projectModuleName } from './compile/python';
import { findForbiddenSlateImports, parseModule } from './python_adapter';
import { formatCasesAsPython } from './verification_runner';

export const BLIND_TEST_FORGE_SYSTEM_PROMPT =
    'You are an independent Python contract test author. You are shown ONLY a function signature, intent, contract, and seed cases — never the implementation. Write concise, thorough pytest test functions (def test_...) covering edge cases, boundary values, and error contracts. Output ONLY valid Python code (no prose or markdown outside an optional ```python fence). Never import from slate.* or redefine the target function.';

export interface ContractTestExportOptions {
    workspaceRoot: string;
    outDir?: string;
    modules?: string[];
    nodeIds?: string[];
    dryRun?: boolean;
}

export interface ContractTestExportResult {
    ok: boolean;
    outDir: string;
    dryRun: boolean;
    fileCount: number;
    nodeCount: number;
    files: string[];
    writtenFiles: string[];
    skippedUnchangedFiles: string[];
    diagnostics: Array<{ severity: 'error' | 'warning'; message: string }>;
}

export interface BlindTestTargetInput {
    nodeId: string;
    moduleName: string;
    signature: string;
    intent: string;
    contract: string;
    cases?: unknown[];
    ownerClassHeader?: string;
    ownerClassName?: string;
    imports?: string[];
}

export interface BlindTestForgeOptions {
    workspaceRoot: string;
    outDir?: string;
    modules?: string[];
    nodeIds?: string[];
    dryRun?: boolean;
    llmOverride?: LlmConfigInput;
    fallbackLlm?: LlmConfigInput;
    env?: Readonly<Record<string, string | undefined>>;
    isTrusted?: boolean;
    approvedCredentialPairings?: ReadonlySet<string> | readonly string[];
    usageSink?: UsageSink;
    signal?: AbortSignal;
}

export interface BlindTestNodeOutcome {
    nodeId: string;
    moduleName: string;
    status: 'forged' | 'failed' | 'skipped';
    testCount?: number;
    reason?: string;
}

export interface BlindTestForgeResult {
    ok: boolean;
    outDir: string;
    dryRun: boolean;
    model: string;
    endpoint: string;
    fileCount: number;
    forgedCount: number;
    failedCount: number;
    files: string[];
    writtenFiles: string[];
    skippedUnchangedFiles: string[];
    results: BlindTestNodeOutcome[];
    diagnostics: Array<{ severity: 'error' | 'warning'; message: string }>;
}

const PY_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

async function walkNodeFiles(workspaceRoot: string): Promise<string[]> {
    const out: string[] = [];
    const nodesRoot = path.join(workspaceRoot, ...NODES_DIR.split('/'));
    const scan = async (dir: string): Promise<void> => {
        let entries: string[];
        try {
            entries = await fs.readdir(dir);
        } catch {
            return;
        }
        for (const entry of entries.sort()) {
            const full = path.join(dir, entry);
            const stat = await fs.lstat(full).catch(() => null);
            if (!stat || stat.isSymbolicLink()) continue;
            if (stat.isDirectory()) {
                await scan(full);
            } else if (stat.isFile() && entry.endsWith('.json')) {
                const rel = path.relative(workspaceRoot, full).replace(/\\/g, '/');
                out.push(rel);
            }
        }
    };
    await scan(nodesRoot);
    return out;
}

async function loadWorkspaceNodes(workspaceRoot: string): Promise<{
    config: SlateConfig;
    nodes: Map<string, SlateNode>;
    diagnostics: Array<{ severity: 'error' | 'warning'; message: string }>;
}> {
    const configPath = path.join(workspaceRoot, ...CONFIG_PATH.split('/'));
    const configRaw = await fs.readFile(configPath, 'utf8');
    const config = parseConfig(configRaw);
    const nodes = new Map<string, SlateNode>();
    const diagnostics: Array<{ severity: 'error' | 'warning'; message: string }> = [];

    for (const rel of await walkNodeFiles(workspaceRoot)) {
        const id = nodeIdForPath(rel);
        if (!id) continue;
        try {
            const raw = await fs.readFile(path.join(workspaceRoot, ...rel.split('/')), 'utf8');
            nodes.set(id, parseNode(raw));
        } catch (err) {
            diagnostics.push({
                severity: 'error',
                message: `Invalid node "${rel}": ${err instanceof Error ? err.message : String(err)}`,
            });
        }
    }
    return { config, nodes, diagnostics };
}

/** Resolves the dotted Python import module path for a node using the Python compiler's naming rule. */
export function pythonModuleNameForNode(
    nodeId: string,
    node: SlateNode,
    allNodes: ReadonlyMap<string, SlateNode>,
    config?: Pick<SlateConfig, 'name'>,
): string {
    const baseId = node.classOwner && allNodes.has(node.classOwner) ? node.classOwner : nodeId;
    if (!baseId.includes('/')) {
        return projectModuleName(config?.name ?? 'project');
    }
    const folder = baseId.slice(0, baseId.lastIndexOf('/'));
    return folder.split('/').filter(Boolean).join('.');
}

function testRelPathForModule(moduleName: string, suffix: 'contract' | 'blind'): string {
    const parts = moduleName
        .split('.')
        .filter(Boolean)
        .map(seg => seg.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '') || 'mod');
    // Join dotted package segments with `__` so `mesh.build` (`test_mesh__build_...`)
    // never collides with `mesh_build` (`test_mesh_build_...`), and `a.mesh` vs `b.mesh`
    // keep distinct pytest module basenames (`test_a__mesh_...` vs `test_b__mesh_...`).
    const stem = parts.length > 0 ? parts.join('__') : 'project';
    return `test_${stem}_${suffix}.py`;
}

function nodeTestPrefix(nodeId: string): string {
    const leaf = nodeId.includes('/') ? nodeId.slice(nodeId.lastIndexOf('/') + 1) : nodeId;
    return leaf.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '') || 'node';
}

function namespaceBlindTestFunctions(snippet: string, nodeId: string): string {
    const prefix = `test_${nodeTestPrefix(nodeId)}_`;
    return snippet.replace(/^((?:async\s+)?def\s+)(test_[A-Za-z0-9_]*)(\s*\()/gm, (_m, defKw: string, fnName: string, openParen: string) => {
        if (fnName.startsWith(prefix)) return `${defKw}${fnName}${openParen}`;
        const suffix = fnName.slice('test_'.length);
        return `${defKw}${prefix}${suffix}${openParen}`;
    });
}

function parseExistingBlindBlocks(existingContent: string): {
    symbols: string[];
    blocks: Map<string, string>;
} {
    const symbols: string[] = [];
    const importMatch = existingContent.match(/^from\s+\S+\s+import\s+(.+)$/m);
    if (importMatch) {
        for (const sym of importMatch[1].split(',').map(s => s.trim()).filter(Boolean)) {
            if (PY_IDENT_RE.test(sym) && !symbols.includes(sym)) symbols.push(sym);
        }
    }
    const blocks = new Map<string, string>();
    const markerRe = /^# slate-blind:\s*(\S+)\s*$/gm;
    const matches: Array<{ nodeId: string; start: number }> = [];
    for (const m of existingContent.matchAll(markerRe)) {
        if (m.index !== undefined) {
            matches.push({ nodeId: m[1], start: m.index });
        }
    }
    for (let i = 0; i < matches.length; i++) {
        const end = i + 1 < matches.length ? matches[i + 1].start : existingContent.length;
        const block = existingContent.slice(matches[i].start, end).trim();
        if (block) blocks.set(matches[i].nodeId, block);
    }
    return { symbols, blocks };
}

function findDuplicateTopLevelDefs(source: string): string[] {
    const parsed = parseModule(`${source}\n`, '<assembled-blind-test>');
    const seen = new Set<string>();
    const dupes = new Set<string>();
    for (const unit of parsed.units) {
        if (unit.parentId !== null) continue;
        if (unit.kind === 'function' || unit.kind === 'class') {
            if (seen.has(unit.name)) dupes.add(unit.name);
            else seen.add(unit.name);
        }
    }
    return Array.from(dupes).sort();
}

function matchesSelection(
    nodeId: string,
    moduleName: string,
    nodeIdFilters: ReadonlySet<string>,
    moduleFilters: readonly string[],
): boolean {
    if (nodeIdFilters.size === 0 && moduleFilters.length === 0) return true;
    if (nodeIdFilters.has(nodeId)) return true;
    const slashMod = moduleName.replace(/\./g, '/');
    for (const raw of moduleFilters) {
        const clean = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '').replace(/\.py$/i, '');
        if (!clean) continue;
        const dotMod = clean.replace(/\//g, '.');
        if (moduleName === dotMod || slashMod === clean || moduleName.startsWith(`${dotMod}.`) || slashMod.startsWith(`${clean}/`)) {
            return true;
        }
    }
    return false;
}

function extractPythonSignatureInfo(node: SlateNode): {
    signature: string;
    returnAnnotation: string | null;
    isStaticMethod: boolean;
} {
    const src = codeText(node);
    const parsed = parseModule(`${src}\n`, '<contract-test>', node.name);
    const unit = parsed.units.find(u => u.parentId === null && (u.kind === 'function' || u.kind === 'method'));
    const decorators = unit?.decorators ?? [];
    const isStaticMethod = decorators.some(d => d.trim() === 'staticmethod');
    const adapter = getLanguageAdapter('python');
    const stubSrc = unit
        ? adapter.stubifyTargetSource(src, unit)
        : `${(node.code[0] ?? `def ${node.name}():`).trimEnd()}\n    raise NotImplementedError`;
    // Keep only signature + decorators (strip the stub body line)
    const sigLines = stubSrc.replace(/\r\n?/g, '\n').split('\n').filter(line => !/^\s+raise NotImplementedError\s*$/.test(line));
    return {
        signature: sigLines.join('\n').trim(),
        returnAnnotation: unit?.returnAnnotation ?? null,
        isStaticMethod,
    };
}

/**
 * Deterministically exports stub `cases` from Python atomic nodes into runnable
 * `test_<module>_contract.py` files with Slate generated headers and overwrite protection.
 */
export async function exportContractTests(options: ContractTestExportOptions): Promise<ContractTestExportResult> {
    const { config, nodes, diagnostics } = await loadWorkspaceNodes(options.workspaceRoot);
    const targetRelRaw = (options.outDir ?? 'tests').trim() || 'tests';
    const { normalizedOutDir, resolvedOut, realOut } = await assertSafeCompileOutDir(options.workspaceRoot, targetRelRaw);

    const nodeIdFilters = new Set(
        (options.nodeIds ?? []).filter(id => typeof id === 'string' && id.trim().length > 0).map(id => assertSafeNodeId(id)),
    );
    const moduleFilters = (options.modules ?? []).filter(m => typeof m === 'string' && m.trim().length > 0);
    const dryRun = options.dryRun === true;

    const allByModule = new Map<string, Array<{ nodeId: string; node: SlateNode; ownerNode?: SlateNode }>>();
    const affectedModules = new Set<string>();

    for (const [nodeId, node] of Array.from(nodes.entries()).sort(([a], [b]) => a.localeCompare(b))) {
        const lang = (node.language ?? config.language ?? DEFAULT_NODE_LANGUAGE).toLowerCase();
        if (lang !== 'python') continue;
        if (node.kind === 'class' || node.kind === 'prelude' || node.kind === 'epilogue' || node.kind === 'type') continue;
        if (!Array.isArray(node.cases) || node.cases.length === 0) continue;

        const moduleName = pythonModuleNameForNode(nodeId, node, nodes, config);
        const ownerNode = node.classOwner ? nodes.get(node.classOwner) : undefined;
        const list = allByModule.get(moduleName) ?? [];
        list.push({ nodeId, node, ownerNode });
        allByModule.set(moduleName, list);

        if (matchesSelection(nodeId, moduleName, nodeIdFilters, moduleFilters)) {
            affectedModules.add(moduleName);
        }
    }

    const byModule = new Map<string, Array<{ nodeId: string; node: SlateNode; ownerNode?: SlateNode }>>();
    for (const moduleName of Array.from(affectedModules).sort()) {
        const entries = allByModule.get(moduleName);
        if (entries && entries.length > 0) {
            byModule.set(moduleName, entries);
        }
    }

    const plannedFiles = new Map<string, string>();
    const seenCaseKeys = new Map<string, string>();
    let totalNodes = 0;

    for (const [moduleName, entries] of Array.from(byModule.entries()).sort(([a], [b]) => a.localeCompare(b))) {
        const importedSymbols = new Set<string>();
        const testBlocks: string[] = [];

        for (const { nodeId, node, ownerNode } of entries) {
            const sigInfo = extractPythonSignatureInfo(node);
            const symbol = ownerNode ? ownerNode.name : node.name;
            if (PY_IDENT_RE.test(symbol)) {
                importedSymbols.add(symbol);
            }
            try {
                const rawLines = formatCasesAsPython(node.name, node.cases ?? [], {
                    returnAnnotation: sigInfo.returnAnnotation,
                    ...(ownerNode ? { ownerClassName: ownerNode.name, isStaticMethod: sigInfo.isStaticMethod } : {}),
                });
                if (ownerNode && rawLines.length > 0) {
                    rawLines[0] = `def test_structured_cases_${ownerNode.name}_${node.name}():`;
                }
                testBlocks.push(`# slate: ${nodeId}\n${rawLines.join('\n')}`);
                totalNodes++;
            } catch (err) {
                diagnostics.push({
                    severity: 'error',
                    message: `Failed to export contract cases for "${nodeId}": ${err instanceof Error ? err.message : String(err)}`,
                });
            }
        }

        if (testBlocks.length === 0) continue;
        const symbolsSorted = Array.from(importedSymbols).sort();
        const fileName = testRelPathForModule(moduleName, 'contract');
        const normRel = normalizeCompileOutputPath(fileName);
        if (!normRel) {
            diagnostics.push({ severity: 'error', message: `Refusing unsafe test filename "${fileName}".` });
            continue;
        }
        const cKey = caseCollisionKey(normRel);
        const prior = seenCaseKeys.get(cKey);
        if (prior) {
            diagnostics.push({
                severity: 'error',
                message: `Refusing colliding contract test destination "${normRel}" (conflicts with "${prior}").`,
            });
            continue;
        }
        seenCaseKeys.set(cKey, normRel);
        const contentLines = [
            '# Generated by Slate — do not edit by hand.',
            `# Contract-only tests exported deterministically from slate/nodes (${moduleName}).`,
            'import pytest',
            ...(symbolsSorted.length > 0 ? [`from ${moduleName} import ${symbolsSorted.join(', ')}`] : []),
            '',
            ...testBlocks.flatMap(block => [block, '']),
        ];
        plannedFiles.set(normRel, `${contentLines.join('\n').trimEnd()}\n`);
    }

    const writtenFiles: string[] = [];
    const skippedUnchangedFiles: string[] = [];
    const generatedPaths = Array.from(plannedFiles.keys()).sort();

    for (const relFile of generatedPaths) {
        const absOut = path.resolve(resolvedOut, relFile);
        await assertPathInsideRealDir(realOut, absOut, false);
        let existing: string | undefined;
        try {
            existing = await fs.readFile(absOut, 'utf8');
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
                diagnostics.push({
                    severity: 'error',
                    message: `Cannot inspect existing test file "${relFile}": ${(err as Error).message}`,
                });
                continue;
            }
        }
        if (existing !== undefined && !isSlateGeneratedContent(existing)) {
            diagnostics.push({
                severity: 'error',
                message: `Refusing to overwrite existing non-generated test file "${relFile}" (missing Slate generated header).`,
            });
        }
    }

    const hasErrors = diagnostics.some(d => d.severity === 'error');
    if (!dryRun && !hasErrors) {
        await fs.mkdir(resolvedOut, { recursive: true });
        const resolvedRealOut = await fs.realpath(resolvedOut);
        for (const relFile of generatedPaths) {
            const absOut = path.resolve(resolvedOut, relFile);
            await assertPathInsideRealDir(resolvedRealOut, absOut, false);
            const nextContent = plannedFiles.get(relFile)!;
            const prevContent = await fs.readFile(absOut, 'utf8').catch(() => undefined);
            if (prevContent !== undefined && prevContent === nextContent) {
                skippedUnchangedFiles.push(relFile);
                continue;
            }
            await fs.mkdir(path.dirname(absOut), { recursive: true });
            await fs.writeFile(absOut, nextContent, 'utf8');
            writtenFiles.push(relFile);
        }
    }

    return {
        ok: !hasErrors,
        outDir: normalizedOutDir,
        dryRun,
        fileCount: generatedPaths.length,
        nodeCount: totalNodes,
        files: generatedPaths,
        writtenFiles,
        skippedUnchangedFiles,
        diagnostics,
    };
}

/**
 * Builds the strictly blind test-forge user prompt containing ONLY the stub signature,
 * intent, contract, optional class frame header, and seed cases — NEVER the implementation body.
 */
export function buildBlindTestPrompt(target: BlindTestTargetInput): string {
    const lines: string[] = [
        `Target node: ${target.nodeId}`,
        `Import symbol from module "${target.moduleName}": ${target.ownerClassName ?? target.nodeId.split('/').pop()}`,
        '',
        'Signature (stub only):',
        target.signature,
    ];
    if (target.ownerClassHeader) {
        lines.push('', 'Owning class frame (fields/header only, no method bodies):', target.ownerClassHeader);
    }
    lines.push(
        '',
        `Intent: ${target.intent || '(none)'}`,
        `Contract: ${target.contract || '(none)'}`,
    );
    if (target.cases && target.cases.length > 0) {
        lines.push('', `Seed cases (JSON): ${JSON.stringify(target.cases)}`);
    }
    lines.push(
        '',
        'Write 3-6 concise pytest test functions (`def test_...():`) covering boundary values, invalid inputs, and edge cases implied by the contract.',
        'Assume `pytest` and the target symbol are already imported in the module.',
        'Do NOT redefine the target function or import from `slate.*`.',
    );
    return lines.join('\n');
}

function extractPythonCodeFromLlm(raw: string): string {
    const fenced = raw.match(/```(?:python|py)?\s*\r?\n([\s\S]*?)```/i);
    return (fenced ? fenced[1] : raw).replace(/\r\n?/g, '\n').trim();
}

function validateBlindTestSnippet(code: string, targetName: string): { valid: boolean; testCount: number; reason?: string } {
    if (!code.trim()) {
        return { valid: false, testCount: 0, reason: 'Blind test-forge returned empty output.' };
    }
    const parsed = parseModule(`${code}\n`, '<blind-test>');
    if (!parsed.valid) {
        return { valid: false, testCount: 0, reason: 'Blind test-forge output contains Python syntax errors.' };
    }
    const forbidden = findForbiddenSlateImports(code);
    if (forbidden.length > 0) {
        return { valid: false, testCount: 0, reason: `Forbidden internal import(s): ${forbidden.join(', ')}` };
    }
    const redefinesTarget = parsed.units.some(u => u.parentId === null && u.name === targetName);
    if (redefinesTarget) {
        return { valid: false, testCount: 0, reason: `Blind test-forge output must not redefine target "${targetName}".` };
    }
    const testFns = parsed.units.filter(u => u.parentId === null && u.kind === 'function' && u.name.startsWith('test_'));
    if (testFns.length === 0) {
        return { valid: false, testCount: 0, reason: 'Blind test-forge output contains no top-level `def test_...` functions.' };
    }
    return { valid: true, testCount: testFns.length };
}

/**
 * Isolated blind test-forge pass: asks a (potentially distinct) LLM model to author edge-case
 * pytest suites from ONLY stub signatures, intent, contract, and seed cases — never showing the
 * forged implementation body.
 */
export async function forgeBlindTests(options: BlindTestForgeOptions): Promise<BlindTestForgeResult> {
    const { config, nodes, diagnostics } = await loadWorkspaceNodes(options.workspaceRoot);
    const targetRelRaw = (options.outDir ?? 'tests').trim() || 'tests';
    const { normalizedOutDir, resolvedOut, realOut } = await assertSafeCompileOutDir(options.workspaceRoot, targetRelRaw);

    const mergedProject: LlmConfigInput = {
        ...(config.llm ?? {}),
        ...(options.llmOverride ?? {}),
    };
    const llm = resolveLlmConfig(mergedProject, options.fallbackLlm, options.env ?? process.env);

    const access = evaluateProjectCredentialAccess({
        projectLlm: config.llm,
        fallback: options.fallbackLlm,
        override: options.llmOverride,
        resolved: llm,
        isTrusted: options.isTrusted === true,
        approvedPairings: options.approvedCredentialPairings,
    });
    if (!access.allowRequest || (access.requiresApproval && !access.allowCredential)) {
        throw new Error(access.reason ?? 'Blind test-forge request blocked by workspace trust/credential policy.');
    }

    const nodeIdFilters = new Set(
        (options.nodeIds ?? []).filter(id => typeof id === 'string' && id.trim().length > 0).map(id => assertSafeNodeId(id)),
    );
    const moduleFilters = (options.modules ?? []).filter(m => typeof m === 'string' && m.trim().length > 0);
    const dryRun = options.dryRun === true;

    const selected: Array<{ nodeId: string; node: SlateNode; moduleName: string; ownerNode?: SlateNode }> = [];
    for (const [nodeId, node] of Array.from(nodes.entries()).sort(([a], [b]) => a.localeCompare(b))) {
        const lang = (node.language ?? config.language ?? DEFAULT_NODE_LANGUAGE).toLowerCase();
        const adapter = tryGetLanguageAdapter(lang);
        if (!adapter || lang !== 'python') continue;
        if (node.kind === 'class' || node.kind === 'prelude' || node.kind === 'epilogue' || node.kind === 'type') continue;
        const moduleName = pythonModuleNameForNode(nodeId, node, nodes, config);
        if (!matchesSelection(nodeId, moduleName, nodeIdFilters, moduleFilters)) continue;
        const ownerNode = node.classOwner ? nodes.get(node.classOwner) : undefined;
        selected.push({ nodeId, node, moduleName, ownerNode });
    }

    const results: BlindTestNodeOutcome[] = [];
    const byModule = new Map<string, { symbols: Set<string>; blocksByNode: Map<string, string> }>();

    for (const item of selected) {
        const sigInfo = extractPythonSignatureInfo(item.node);
        const targetSymbol = item.ownerNode ? item.ownerNode.name : item.node.name;
        const prompt = buildBlindTestPrompt({
            nodeId: item.nodeId,
            moduleName: item.moduleName,
            signature: sigInfo.signature,
            intent: item.node.intent,
            contract: item.node.contract,
            cases: item.node.cases,
            ...(item.ownerNode ? {
                ownerClassName: item.ownerNode.name,
                ownerClassHeader: codeText(item.ownerNode),
            } : {}),
        });

        try {
            const raw = await streamLlamaCompletion(
                prompt,
                {
                    endpoint: llm.endpoint,
                    model: llm.model,
                    outputTokens: llm.outputTokens,
                    timeoutMs: llm.timeoutMs,
                    apiKey: access.allowCredential ? llm.apiKey : undefined,
                    temperature: 0.2,
                    system: BLIND_TEST_FORGE_SYSTEM_PROMPT,
                    ...(options.usageSink ? {
                        usage: {
                            sink: options.usageSink,
                            operation: 'forge' as const,
                            provider: llm.provider,
                            nodeId: `${item.nodeId}#blind-tests`,
                        },
                    } : {}),
                },
                options.signal ?? new AbortController().signal,
                () => {},
            );
            const snippet = namespaceBlindTestFunctions(extractPythonCodeFromLlm(raw), item.nodeId);
            const validation = validateBlindTestSnippet(snippet, targetSymbol);
            if (!validation.valid) {
                results.push({
                    nodeId: item.nodeId,
                    moduleName: item.moduleName,
                    status: 'failed',
                    reason: validation.reason,
                });
                continue;
            }
            const bucket = byModule.get(item.moduleName) ?? { symbols: new Set<string>(), blocksByNode: new Map<string, string>() };
            if (PY_IDENT_RE.test(targetSymbol)) {
                bucket.symbols.add(targetSymbol);
            }
            bucket.blocksByNode.set(item.nodeId, `# slate-blind: ${item.nodeId}\n${snippet}`);
            byModule.set(item.moduleName, bucket);
            results.push({
                nodeId: item.nodeId,
                moduleName: item.moduleName,
                status: 'forged',
                testCount: validation.testCount,
            });
        } catch (err) {
            results.push({
                nodeId: item.nodeId,
                moduleName: item.moduleName,
                status: 'failed',
                reason: err instanceof Error ? err.message : String(err),
            });
        }
    }

    const plannedFiles = new Map<string, string>();
    const seenCaseKeys = new Map<string, string>();
    for (const [moduleName, bucket] of Array.from(byModule.entries()).sort(([a], [b]) => a.localeCompare(b))) {
        const fileName = testRelPathForModule(moduleName, 'blind');
        const normRel = normalizeCompileOutputPath(fileName);
        if (!normRel) {
            diagnostics.push({ severity: 'error', message: `Refusing unsafe test filename "${fileName}".` });
            continue;
        }
        const cKey = caseCollisionKey(normRel);
        const prior = seenCaseKeys.get(cKey);
        if (prior) {
            diagnostics.push({
                severity: 'error',
                message: `Refusing colliding blind test destination "${normRel}" (conflicts with "${prior}").`,
            });
            continue;
        }
        seenCaseKeys.set(cKey, normRel);

        const absOut = path.resolve(resolvedOut, normRel);
        await assertPathInsideRealDir(realOut, absOut, false);
        const existing = await fs.readFile(absOut, 'utf8').catch(() => undefined);
        if (existing !== undefined && !isSlateGeneratedContent(existing)) {
            diagnostics.push({
                severity: 'error',
                message: `Refusing to overwrite existing non-generated test file "${normRel}" (missing Slate generated header).`,
            });
            continue;
        }

        const mergedBlocks = new Map<string, string>();
        if (existing !== undefined) {
            const parsedExisting = parseExistingBlindBlocks(existing);
            for (const [prevNodeId, prevBlock] of parsedExisting.blocks.entries()) {
                // Only retain prior blocks for nodes that still exist in this module;
                // drop deleted/renamed nodes so stale imports cannot break pytest loading.
                const prevNode = nodes.get(prevNodeId);
                if (!prevNode) continue;
                if (pythonModuleNameForNode(prevNodeId, prevNode, nodes, config) !== moduleName) continue;
                mergedBlocks.set(prevNodeId, prevBlock);
            }
        }
        for (const [newNodeId, newBlock] of bucket.blocksByNode.entries()) {
            mergedBlocks.set(newNodeId, newBlock);
        }

        // Rebuild imports strictly from the blocks that remain in the module.
        const mergedSymbols = new Set<string>();
        for (const remainingNodeId of mergedBlocks.keys()) {
            const nodeObj = nodes.get(remainingNodeId);
            if (!nodeObj) continue;
            const ownerObj = nodeObj.classOwner ? nodes.get(nodeObj.classOwner) : undefined;
            const sym = ownerObj ? ownerObj.name : nodeObj.name;
            if (PY_IDENT_RE.test(sym)) mergedSymbols.add(sym);
        }

        const symbolsSorted = Array.from(mergedSymbols).sort();
        const orderedBlocks = Array.from(mergedBlocks.entries())
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([, block]) => block);
        const contentLines = [
            '# Generated by Slate — do not edit by hand.',
            `# Blind contract tests forged from stub specifications only (${moduleName}).`,
            'import pytest',
            ...(symbolsSorted.length > 0 ? [`from ${moduleName} import ${symbolsSorted.join(', ')}`] : []),
            '',
            ...orderedBlocks.flatMap(s => [s, '']),
        ];
        const fullContent = `${contentLines.join('\n').trimEnd()}\n`;
        const duplicateNames = findDuplicateTopLevelDefs(fullContent);
        if (duplicateNames.length > 0) {
            diagnostics.push({
                severity: 'error',
                message: `Duplicate top-level definition(s) [${duplicateNames.join(', ')}] in blind test file "${normRel}".`,
            });
            continue;
        }
        plannedFiles.set(normRel, fullContent);
    }

    const generatedPaths = Array.from(plannedFiles.keys()).sort();

    const writtenFiles: string[] = [];
    const skippedUnchangedFiles: string[] = [];
    const hasErrors = diagnostics.some(d => d.severity === 'error');
    const failedCount = results.filter(r => r.status === 'failed').length;
    const forgedCount = results.filter(r => r.status === 'forged').length;

    if (!dryRun && !hasErrors) {
        await fs.mkdir(resolvedOut, { recursive: true });
        const resolvedRealOut = await fs.realpath(resolvedOut);
        for (const relFile of generatedPaths) {
            const absOut = path.resolve(resolvedOut, relFile);
            await assertPathInsideRealDir(resolvedRealOut, absOut, false);
            const nextContent = plannedFiles.get(relFile)!;
            const prevContent = await fs.readFile(absOut, 'utf8').catch(() => undefined);
            if (prevContent !== undefined && prevContent === nextContent) {
                skippedUnchangedFiles.push(relFile);
                continue;
            }
            await fs.mkdir(path.dirname(absOut), { recursive: true });
            await fs.writeFile(absOut, nextContent, 'utf8');
            writtenFiles.push(relFile);
        }
    }

    return {
        ok: !hasErrors && failedCount === 0,
        outDir: normalizedOutDir,
        dryRun,
        model: llm.model,
        endpoint: llm.endpoint,
        fileCount: generatedPaths.length,
        forgedCount,
        failedCount,
        files: generatedPaths,
        writtenFiles,
        skippedUnchangedFiles,
        results,
        diagnostics,
    };
}
