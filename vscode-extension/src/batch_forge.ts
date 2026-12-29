import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { readFileWithRetry, writeFileAtomic } from './atomic_fs';
import { runForgeLinter, type ForgeLinterExec } from './forge_linter';

import {
    buildForgePacket,
    FORGE_INPUT_BUDGET_TOKENS,
    PacketError,
    parseForgeCandidate,
    validateForgeCandidate,
    type GenerationPacket,
} from './generation';
import type { HarnessDocument, HarnessSnapshot, NodeVerificationResult, ParsedUnit } from './harness_protocol';
import {
    clampForgeConcurrency,
} from './forge_concurrency';
import {
    ForgeWorkerPool,
    resolveWorkerPool,
} from './forge_worker_pool';
import { checkMergeFingerprint } from './generated/forge_pool_core';
import {
    findTopTiedIds,
    rankCandidates,
    type CandidateScore,
} from './generated/forge_policy_core';
import {
    breakCandidateTieWithReviewer,
    resolveDecisionReviewer,
    reviewForgedCandidate,
    type CandidateReviewVerdict,
    type ResolvedDecisionReviewer,
    type TieBreakVerdict,
} from './decision_reviewer';
import type { SlateForgePolicyMetric } from './slate_model';
import {
    streamLlamaCompletion,
    type LlmConfigInput,
    type UsageSink,
} from './llama_transport';
import { getLanguageAdapter, sourceHash, tryGetLanguageAdapter } from './language_adapter';
import { computeClassCohesion } from './graph_analytics';
import {
    pairedCodeRelPath,
    readNodeFromDisk,
    serializePairedNode,
    writePairedNodeToDisk,
} from './node_storage';
import { DEFAULT_NODE_LANGUAGE } from './slate_model';
import {
    assertSafeNodeId as assertSafeRelativeNodeId,
    codeLines,
    codeText,
    CONFIG_PATH,
    indexNode,
    nodeIdForPath,
    NODES_DIR,
    parseConfig,
    parseNode,
    pathForNodeId,
    serializeNode,
    validateNodeStub,
    type SlateConfig,
    type SlateLlmProvider,
    type SlateNode,
    type ValidateCallMode,
} from './slate_folder';
import { collectExpandedDependencies, runNodeVerification, type VerificationOptions } from './verification_runner';

export const BATCH_FORGE_SYSTEM_PROMPT =
    'You are a constrained local Python component forge engine. Follow JPL-60 rules strictly, provide concise implementation and pytest check (no docstrings or prose), and never import from slate.* or redefine dependencies already in scope. In pytest checks, omit match= on pytest.raises(ValueError) for type-mismatch cases on float/int params (Pydantic validate_call raises ValidationError), and mock dependencies via monkeypatch.setattr(sys.modules[<target>.__module__], "<dep>", ...) (never patch("<targetName>.<dep>") or sys.modules[__name__]). When a return annotation is np.ndarray, wrap 0-d NumPy scalar results with np.asarray(..., dtype=np.float64).';

export const TS_BATCH_FORGE_SYSTEM_PROMPT =
    'You are a constrained local TypeScript/JavaScript component forge engine. Follow JPL-60 rules strictly and provide a concise typed implementation and standalone test() unit check (no JSDoc, prose, or redefinition of dependencies already in scope).';

function forgeLanguageFor(lang?: string): string | null {
    const adapter = lang ? tryGetLanguageAdapter(lang) : getLanguageAdapter(DEFAULT_NODE_LANGUAGE);
    return adapter && adapter.capabilities.forge ? adapter.language : null;
}

export type ForgeNodeLifecycleState =
    | 'queued'
    | 'forging'
    | 'verifying'
    | 'passed'
    | 'failed'
    | 'merged'
    | 'conflict'
    | 'cancelled'
    | 'skipped';

export const DEFAULT_FORGE_POLICY_METRICS: readonly SlateForgePolicyMetric[] = [
    'mutation',
    'complexity',
    'loc',
    'tokens',
];

export interface CandidateGates {
    syntaxAndContract: boolean;
    jpl60: boolean;
    importsDeclared: boolean;
    testsPassed: boolean;
    lintPassed?: boolean;
}

export interface CandidateScorecard extends CandidateScore {
    gates: CandidateGates;
    workerId?: string;
    model?: string;
    selected?: boolean;
    failureReason?: string;
}

export interface BatchForgeOptions {
    workspaceRoot: string;
    nodeIds?: string[];
    allStubs?: boolean;
    concurrency?: number;
    maxRevisions?: number;
    verify?: boolean;
    write?: boolean;
    overwrite?: boolean;
    /** Forge mode: `'forge'` (default) or `'patch'` for surgical edits on existing implemented nodes (#119). */
    mode?: 'forge' | 'patch';
    /** Short surgical change instructions required when `mode: 'patch'` (#119). */
    patchInstructions?: string;
    /** Optional updated function/method signature header for single-node `patch` or `overwrite` calls (#119). */
    signature?: string;
    /** Reuse existing non-empty `node.check` on `overwrite: true` / `patch` (default `true`; pass `false` to regenerate checks) (#118). */
    preserveCheck?: boolean;
    /** Optional per-call micro-packet input token budget override (`>= 256`, clamped to worker context headroom) (#121). */
    inputBudgetTokens?: number;
    /** Optional injectable linter runner for deterministic tests (#120). */
    linterExec?: ForgeLinterExec;
    llmOverride?: LlmConfigInput;
    fallbackLlm?: LlmConfigInput;
    env?: Readonly<Record<string, string | undefined>>;
    verifyTimeoutMs?: number;
    pythonPath?: string;
    validateCall?: ValidateCallMode;
    isTrusted?: boolean;
    approvedCredentialPairings?: ReadonlySet<string> | readonly string[];
    executeCommand?: VerificationOptions['executeCommand'];
    signal?: AbortSignal;
    onNodeForged?: (nodeId: string) => Promise<void> | void;
    /** Records one token-usage line per forge attempt (#84). */
    usageSink?: UsageSink;
    /** Optional pre-built multi-endpoint worker pool (#80). */
    pool?: ForgeWorkerPool;
    /** Optional per-job staging directory (`.slate/staging/<jobId>`) (#81). */
    stagingDir?: string;
    /** When stagingDir is set, auto-merge verified staged nodes into `slate/nodes/` (default true) (#81). */
    autoMerge?: boolean;
    /** Optional lifecycle callback for async job tracking (#81). */
    onNodeState?: (nodeId: string, state: ForgeNodeLifecycleState, detail?: Partial<BatchForgeNodeResult>) => void;
    /** Optional host writer (e.g. VS Code WorkspaceEdit) used during merge (#81). */
    writeNode?: (nodeId: string, node: SlateNode, expectedNodeFingerprint: string) => Promise<'merged' | 'conflict' | 'missing'>;
    /** Number of Best-of-N candidates to fan out per stub (`1..8`, overrides `forge.policy.candidates`) (#82). */
    candidates?: number;
    /** Optional pre-resolved Jev/LLM decision reviewer (overrides `forge.policy.reviewer`) (#83). */
    reviewer?: ResolvedDecisionReviewer | null;
}

export interface BatchForgeNodeResult {
    nodeId: string;
    status: 'forged' | 'failed' | 'skipped';
    reason?: string;
    attempts: number;
    lineCount?: number;
    checkLineCount?: number;
    estimatedInputTokens?: number;
    verification?: NodeVerificationResult;
    written: boolean;
    durationMs: number;
    proposedCode?: string;
    proposedCheck?: string;
    proposedImports?: string[];
    /** Worker ID that produced the result (#80). */
    workerId?: string;
    /** Model identifier that produced the result (#80). */
    model?: string;
    /** Merge outcome when running with a staging overlay (#81). */
    mergeState?: 'merged' | 'conflict' | 'missing' | 'staged';
    /** Per-candidate scorecard when Best-of-N (`candidates > 1`) runs (#82). */
    scorecard?: CandidateScorecard[];
    /** Optional Jev-style reviewer verdict (#83). */
    reviewVerdict?: CandidateReviewVerdict;
    /** Optional non-fatal error message when the advisory decision reviewer failed (#90 / F-007). */
    reviewError?: string;
    /** Optional reviewer tie-break record when candidates tied on all deterministic metrics (#83). */
    tieBreak?: TieBreakVerdict;
    /** True when the reviewer flagged stub test cases as insufficient with high confidence (#83). */
    casesFlagged?: boolean;
    /** Non-fatal pre-forge warnings (e.g. stale on-disk signature vs contract) (#119). */
    warnings?: string[];
}

export interface BatchForgeResult {
    ok: boolean;
    provider: SlateLlmProvider;
    endpoint: string;
    model: string;
    hasApiKey: boolean;
    concurrency: number;
    workers?: number;
    waves: number;
    total: number;
    forgedCount: number;
    failedCount: number;
    skippedCount: number;
    totalAttempts: number;
    totalDurationMs: number;
    results: BatchForgeNodeResult[];
    advisories?: string[];
}

interface IndexedTarget {
    nodeId: string;
    relPath: string;
    fullPath: string;
    node: SlateNode;
    unit: ParsedUnit;
    /** Updated validation unit when caller passes an explicit `signature` override (#119). */
    validationUnit?: ParsedUnit;
    /** Explicit signature header requested by caller (`signature` option) (#119). */
    requiredSignature?: string;
    /** Pre-computed stub source using `requiredSignature` for `overwrite` mode (#119). */
    overrideStubSource?: string;
    /** Non-fatal pre-forge warnings (e.g. stale signature vs contract) (#119). */
    preForgeWarnings?: string[];
    initialHash: string;
    initialNodeFingerprint: string;
    initialInputFingerprint: string;
    language: string;
}

interface WaveForgeContext {
    waveStartNodes: ReadonlyMap<string, SlateNode>;
    waveWrittenText: Map<string, string>;
    withWriteLock: <T>(fn: () => Promise<T>) => Promise<T>;
    withVerifySlot: <T>(fn: () => Promise<T>) => Promise<T>;
}

function createWaveContext(nodesById: ReadonlyMap<string, SlateNode>, maxVerifyConcurrency: number): WaveForgeContext {
    let lockChain: Promise<void> = Promise.resolve();
    const limit = Math.max(1, maxVerifyConcurrency);
    let activeVerifies = 0;
    const verifyWaiters: Array<() => void> = [];
    const acquireVerify = async (): Promise<void> => {
        if (activeVerifies < limit) {
            activeVerifies += 1;
            return;
        }
        await new Promise<void>(resolve => { verifyWaiters.push(resolve); });
        activeVerifies += 1;
    };
    const releaseVerify = (): void => {
        activeVerifies = Math.max(0, activeVerifies - 1);
        const next = verifyWaiters.shift();
        if (next) next();
    };
    return {
        waveStartNodes: new Map<string, SlateNode>(nodesById),
        waveWrittenText: new Map<string, string>(),
        withWriteLock: <T>(fn: () => Promise<T>): Promise<T> => {
            const run = lockChain.then(fn, fn);
            lockChain = run.then(() => undefined, () => undefined);
            return run;
        },
        withVerifySlot: async <T>(fn: () => Promise<T>): Promise<T> => {
            await acquireVerify();
            try {
                return await fn();
            } finally {
                releaseVerify();
            }
        },
    };
}

function collectTransitiveDependencies(
    rootId: string,
    rootNode: SlateNode,
    nodesById: ReadonlyMap<string, SlateNode>,
): { dependencies: Map<string, SlateNode>; missingDeps: string[] } {
    return collectExpandedDependencies(rootId, rootNode, nodesById);
}

/**
 * Collects ONLY explicit `context` and `uses` dependency closures for wave ordering and blocking.
 * Expands `kind: 'class'` targets to owned methods only when a caller explicitly depends on that class frame,
 * and never pulls in `rootNode.classOwner` or sibling methods unconditionally.
 */
function collectExplicitDependencyClosure(
    rootId: string,
    rootNode: SlateNode,
    nodesById: ReadonlyMap<string, SlateNode>,
): Set<string> {
    const methodsByOwner = new Map<string, string[]>();
    for (const [candidateId, candidateNode] of nodesById) {
        if (candidateNode.classOwner) {
            let list = methodsByOwner.get(candidateNode.classOwner);
            if (!list) {
                list = [];
                methodsByOwner.set(candidateNode.classOwner, list);
            }
            list.push(candidateId);
        }
    }
    for (const list of methodsByOwner.values()) {
        list.sort();
    }

    const deps = new Set<string>();
    const visiting = new Set<string>([rootId]);
    const visited = new Set<string>();

    const visit = (depId: string) => {
        if (depId === rootId || visiting.has(depId) || visited.has(depId)) return;
        const depNode = nodesById.get(depId);
        if (!depNode) {
            visited.add(depId);
            return;
        }
        visiting.add(depId);
        for (const subId of [...depNode.context, ...depNode.uses]) {
            visit(subId);
        }
        if (depNode.kind === 'class' && depId !== rootNode.classOwner) {
            for (const methodId of methodsByOwner.get(depId) ?? []) {
                visit(methodId);
            }
        }
        visiting.delete(depId);
        visited.add(depId);
        deps.add(depId);
    };

    for (const depId of [...rootNode.context, ...rootNode.uses]) {
        visit(depId);
    }
    return deps;
}

/**
 * Partitions targets into topological execution waves across explicit `context` + `uses` dependencies
 * (including chains passing through already-implemented non-target nodes when `allNodesById` is supplied)
 * and class `__init__` ordering when `__init__` does not itself depend on the sibling method.
 * Cycles are broken deterministically into a final wave sorted by `nodeId`.
 */
export function partitionTargetsIntoWaves<T extends { target: { nodeId: string; node: SlateNode; language?: string } }>(
    items: readonly T[],
    allNodesById?: ReadonlyMap<string, SlateNode>,
    defaultLanguage?: string,
): T[][] {
    if (items.length === 0) return [];
    const byId = new Map<string, T>();
    const lookupNodes = new Map<string, SlateNode>(allNodesById ?? []);
    for (const item of items) {
        byId.set(item.target.nodeId, item);
        lookupNodes.set(item.target.nodeId, item.target.node);
    }
    const initTargetByOwner = new Map<string, string>();
    const isCtorNode = (node: SlateNode, overrideLang?: string) => {
        const raw = overrideLang ?? node.language ?? defaultLanguage ?? DEFAULT_NODE_LANGUAGE;
        const adapter = tryGetLanguageAdapter(raw) ?? getLanguageAdapter(DEFAULT_NODE_LANGUAGE);
        return node.name === adapter.constructorLeafName;
    };
    for (const item of items) {
        if (item.target.node.classOwner && isCtorNode(item.target.node, item.target.language)) {
            initTargetByOwner.set(item.target.node.classOwner, item.target.nodeId);
        }
    }
    const explicitClosureById = new Map<string, Set<string>>();
    for (const item of items) {
        explicitClosureById.set(
            item.target.nodeId,
            collectExplicitDependencyClosure(item.target.nodeId, item.target.node, lookupNodes),
        );
    }

    const remaining = new Set<string>(byId.keys());
    const depsById = new Map<string, Set<string>>();
    for (const item of items) {
        const explicitClosure = explicitClosureById.get(item.target.nodeId)!;
        const internalDeps = new Set<string>();
        for (const depId of explicitClosure) {
            if (depId !== item.target.nodeId && byId.has(depId)) {
                internalDeps.add(depId);
            }
        }
        if (item.target.node.classOwner && !isCtorNode(item.target.node)) {
            const initId = initTargetByOwner.get(item.target.node.classOwner);
            if (initId && initId !== item.target.nodeId) {
                const initClosure = explicitClosureById.get(initId);
                if (!initClosure?.has(item.target.nodeId)) {
                    internalDeps.add(initId);
                }
            }
        }
        depsById.set(item.target.nodeId, internalDeps);
    }

    const waves: T[][] = [];
    while (remaining.size > 0) {
        const readyIds: string[] = [];
        for (const id of remaining) {
            const deps = depsById.get(id)!;
            let hasUnmet = false;
            for (const depId of deps) {
                if (remaining.has(depId)) {
                    hasUnmet = true;
                    break;
                }
            }
            if (!hasUnmet) {
                readyIds.push(id);
            }
        }
        readyIds.sort((a, b) => a.localeCompare(b));
        if (readyIds.length === 0) {
            const cycleIds = Array.from(remaining).sort((a, b) => a.localeCompare(b));
            waves.push(cycleIds.map(id => byId.get(id)!));
            break;
        }
        waves.push(readyIds.map(id => byId.get(id)!));
        for (const id of readyIds) {
            remaining.delete(id);
        }
    }
    return waves;
}

/** Compacts verbose pytest/validation tracebacks for low-token Frontier Architect replies. */
export function compactFailureReason(raw: string, maxChars = 360): string {
    const clean = raw
        .replace(/\u001b\[[0-9;]*m/g, '')
        .replace(/\r\n?/g, '\n')
        .trim();
    if (!clean) return 'Verification failed.';

    const lines = clean
        .split('\n')
        .map(line => line
            .replace(/[A-Za-z]:\\[^\s:]*?\.slate[\\/]+build[\\/]+(?:ts-verify|verify)[\\/]+[^\s:]+/g, '<verify>')
            .replace(/\/[^\s:]*?\.slate\/build\/(?:ts-verify|verify)\/[^\s:]+/g, '<verify>')
            .trimEnd())
        .filter(line => {
            const trimmed = line.trim();
            if (!trimmed) return false;
            if (/^=+$/.test(trimmed) || /^_+$/.test(trimmed) || /^-+$/.test(trimmed)) return false;
            if (/^=+\s*(?:FAILURES|ERRORS|short test summary info|test session starts)\s*=+$/i.test(trimmed)) return false;
            return true;
        });

    const signalRe = /^(?:FAILED\s|ERROR\s|E\s{2,}|Candidate\s|>?\s*assert\s|Input should be\b|.*(?:TS\d+:|AssertionError|ValueError|TypeError|ZeroDivisionError|ModuleNotFoundError|ImportError|NameError|ValidationError|SyntaxError))/;
    const prioritized = lines.filter(l => signalRe.test(l.trim()));
    const chosen = prioritized.length > 0 ? prioritized : lines.slice(-10);
    let compact = chosen.join('\n').trim();
    if (!compact) compact = clean;
    if (compact.length > maxChars) {
        compact = `${compact.slice(0, maxChars - 3).trimEnd()}...`;
    }
    return compact;
}

/** Formats a compact batch forge summary omitting raw tracebacks and already-written code payloads. */
export function compactBatchForgeResult(result: BatchForgeResult): Record<string, unknown> {
    return {
        ok: result.ok,
        provider: result.provider,
        endpoint: result.endpoint,
        model: result.model,
        hasApiKey: result.hasApiKey,
        concurrency: result.concurrency,
        ...(result.workers !== undefined && result.workers > 1 ? { workers: result.workers } : {}),
        waves: result.waves,
        total: result.total,
        forgedCount: result.forgedCount,
        failedCount: result.failedCount,
        skippedCount: result.skippedCount,
        totalAttempts: result.totalAttempts,
        totalDurationMs: result.totalDurationMs,
        results: result.results.map(item => {
            const verification = item.verification
                ? {
                    state: item.verification.state,
                    ...(item.verification.pydanticValid !== undefined ? { pydanticValid: item.verification.pydanticValid } : {}),
                    ...(item.verification.testsPassed !== undefined ? { testsPassed: item.verification.testsPassed } : {}),
                    ...(item.verification.testsTotal !== undefined ? { testsTotal: item.verification.testsTotal } : {}),
                    ...(item.verification.survivingMutants !== undefined ? { survivingMutants: item.verification.survivingMutants } : {}),
                    ...(item.verification.totalMutants !== undefined ? { totalMutants: item.verification.totalMutants } : {}),
                }
                : undefined;
            return {
                nodeId: item.nodeId,
                status: item.status,
                attempts: item.attempts,
                written: item.written,
                durationMs: item.durationMs,
                ...(item.lineCount !== undefined ? { lineCount: item.lineCount } : {}),
                ...(item.checkLineCount !== undefined ? { checkLineCount: item.checkLineCount } : {}),
                ...(item.estimatedInputTokens !== undefined ? { estimatedInputTokens: item.estimatedInputTokens } : {}),
                ...(item.workerId ? { workerId: item.workerId } : {}),
                ...(item.model ? { model: item.model } : {}),
                ...(item.mergeState ? { mergeState: item.mergeState } : {}),
                ...(item.scorecard ? { scorecard: item.scorecard } : {}),
                ...(item.reviewVerdict ? { reviewVerdict: item.reviewVerdict } : {}),
                ...(item.reviewError ? { reviewError: item.reviewError } : {}),
                ...(item.tieBreak ? { tieBreak: item.tieBreak } : {}),
                ...(item.casesFlagged ? { casesFlagged: true } : {}),
                ...(item.warnings && item.warnings.length > 0 ? { warnings: item.warnings } : {}),
                ...(verification ? { verification } : {}),
                ...(item.status !== 'forged' && item.reason ? { reason: compactFailureReason(item.reason) } : {}),
                ...(!item.written && item.status === 'forged' && item.proposedCode !== undefined ? { proposedCode: item.proposedCode } : {}),
                ...(!item.written && item.status === 'forged' && item.proposedCheck !== undefined ? { proposedCheck: item.proposedCheck } : {}),
                ...(!item.written && item.status === 'forged' && item.proposedImports !== undefined ? { proposedImports: item.proposedImports } : {}),
            };
        }),
    };
}

function computeForgeInputFingerprint(
    node: SlateNode,
    dependencies: ReadonlyMap<string, SlateNode>,
    missingDependencyIds: readonly string[] = [],
): string {
    const depPayload = Array.from(dependencies.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([depId, dep]) => [
            depId,
            {
                language: dep.language ?? null,
                intent: dep.intent,
                contract: dep.contract,
                imports: dep.imports,
                code: codeLines(codeText(dep)),
            },
        ]);
    const payload = {
        language: node.language ?? null,
        kind: node.kind ?? null,
        classOwner: node.classOwner ?? null,
        intent: node.intent,
        contract: node.contract,
        cases: node.cases ?? [],
        check: node.check ?? [],
        context: node.context,
        uses: node.uses,
        imports: node.imports,
        locked: node.locked,
        code: codeLines(codeText(node)),
        dependencies: depPayload,
        missingDependencies: [...missingDependencyIds].sort(),
    };
    return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/**
 * Full single-node input + lock fingerprint used by host merge writers (#81) so edits to
 * `contract`, `intent`, `cases`, `imports`, `uses`, `context`, `check`, `locked`, or `code`
 * in an open dirty buffer are detected as a merge conflict instead of overwritten.
 */
export function computeSingleNodeMergeFingerprint(node: SlateNode): string {
    return computeForgeInputFingerprint(node, new Map(), []);
}

/**
 * Shared automatic stub-selection predicate used by both `batchForgeWorkspace` and
 * `ForgeJobManager` (#81) so async jobs preserve identical exclusions.
 */
export function isAutoForgeCandidate(
    node: SlateNode,
    doc: HarnessDocument,
    nodeId: string,
    defaultLanguage: string,
    overwrite?: boolean,
): boolean {
    const nodeLang = node.language ?? defaultLanguage;
    const canonicalLang = forgeLanguageFor(nodeLang);
    if (node.kind || !canonicalLang || node.locked) return false;
    if (node.extra?.intentionalNotImplemented === true) return false;
    if (node.verification?.state === 'passed' && node.verification.sourceHash === doc.sourceHash) return false;
    const unit = doc.units.find(u => u.id === nodeId);
    if (!unit || unit.identity !== 'durable' || !['function', 'method'].includes(unit.kind)) return false;
    if (!overwrite && !validateNodeStub(node, canonicalLang).valid) return false;
    return true;
}

function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    return Math.max(min, Math.min(max, Math.trunc(value)));
}

function assertSafeNodeId(workspaceRoot: string, rawId: string): { nodeId: string; relPath: string; fullPath: string } {
    const normalized = assertSafeRelativeNodeId(rawId);
    const relPath = pathForNodeId(normalized);
    const nodesRoot = path.resolve(workspaceRoot, NODES_DIR);
    const fullPath = path.resolve(workspaceRoot, relPath);
    const rel = path.relative(nodesRoot, fullPath);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error(`Path traversal rejected: "${rawId}" escapes "${NODES_DIR}".`);
    }
    return { nodeId: normalized, relPath, fullPath };
}

async function discoverNodeFiles(workspaceRoot: string): Promise<string[]> {
    const nodesRoot = path.join(workspaceRoot, ...NODES_DIR.split('/'));
    const results: string[] = [];

    async function walk(dir: string): Promise<void> {
        let entries: fs.Dirent[];
        try {
            entries = await fs.promises.readdir(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                await walk(full);
            } else if (entry.isFile() && entry.name.endsWith('.json')) {
                results.push(path.relative(workspaceRoot, full).replace(/\\/g, '/'));
            }
        }
    }

    await walk(nodesRoot);
    return results.sort();
}

function buildBoundedForgePacket(
    snapshot: HarnessSnapshot,
    sources: ReadonlyMap<string, string>,
    nodeId: string,
    retryFeedback?: string,
    language?: string,
    inputBudgetTokens?: number,
    stubifyTarget?: boolean,
    extraOptions?: { omitUnitCheck?: boolean; patchInstructions?: string; requiredSignature?: string },
): GenerationPacket {
    const baseOpts: {
        language?: string;
        inputBudgetTokens?: number;
        stubifyTarget?: boolean;
        omitUnitCheck?: boolean;
        patchInstructions?: string;
        requiredSignature?: string;
    } = {
        ...(language ? { language } : {}),
        ...(inputBudgetTokens !== undefined ? { inputBudgetTokens } : {}),
        ...(stubifyTarget ? { stubifyTarget: true } : {}),
        ...(extraOptions?.omitUnitCheck ? { omitUnitCheck: true } : {}),
        ...(extraOptions?.patchInstructions ? { patchInstructions: extraOptions.patchInstructions } : {}),
        ...(extraOptions?.requiredSignature ? { requiredSignature: extraOptions.requiredSignature } : {}),
    };
    const fallbackOpts = Object.keys(baseOpts).length > 0 ? baseOpts : undefined;
    if (!retryFeedback?.trim()) {
        return buildForgePacket(snapshot, sources, nodeId, fallbackOpts);
    }
    let current = retryFeedback.trim();
    const maxFeedbackChars = inputBudgetTokens && inputBudgetTokens > 600
        ? Math.min(4000, Math.floor(inputBudgetTokens * 1.5))
        : 600;
    if (current.length > maxFeedbackChars) {
        current = `...${current.slice(-(maxFeedbackChars - 3))}`;
    }
    while (current.length >= 40) {
        try {
            return buildForgePacket(snapshot, sources, nodeId, { ...baseOpts, retryFeedback: current });
        } catch (error) {
            if (!(error instanceof PacketError) || !error.message.includes('micro-packet budget')) {
                throw error;
            }
            const nextLen = Math.floor(current.length / 2);
            if (nextLen < 40) break;
            current = `...${current.slice(-nextLen)}`;
        }
    }
    return buildForgePacket(snapshot, sources, nodeId, fallbackOpts);
}

/** Validate upfront batch forge options shared between `batchForgeWorkspace` and `ForgeJobManager.submit`. */
export function validateBatchForgeOptions(options: Pick<BatchForgeOptions, 'mode' | 'overwrite' | 'patchInstructions' | 'signature' | 'nodeIds' | 'inputBudgetTokens'>): void {
    if (options.mode !== undefined && options.mode !== 'forge' && options.mode !== 'patch') {
        throw new Error(`Invalid forge mode "${String(options.mode)}": expected "forge" or "patch".`);
    }
    if (options.inputBudgetTokens !== undefined) {
        if (typeof options.inputBudgetTokens !== 'number' || !Number.isInteger(options.inputBudgetTokens) || options.inputBudgetTokens < 256) {
            throw new Error(`Invalid inputBudgetTokens (${String(options.inputBudgetTokens)}): must be an integer >= 256.`);
        }
    }
    if (options.nodeIds !== undefined && !Array.isArray(options.nodeIds)) {
        throw new Error('Forge "nodeIds" must be an array of non-empty strings.');
    }
    const requestedIds: string[] = [];
    if (Array.isArray(options.nodeIds)) {
        for (const raw of options.nodeIds) {
            if (typeof raw !== 'string') {
                throw new Error(`Invalid nodeId entry (${String(raw)}): expected a non-empty string.`);
            }
            const trimmed = raw.trim();
            if (trimmed && !requestedIds.includes(trimmed)) requestedIds.push(trimmed);
        }
    }
    if (options.patchInstructions !== undefined && options.mode !== 'patch') {
        throw new Error('Forge "patchInstructions" requires mode="patch" (remove overwrite or pass mode="patch").');
    }
    if (options.mode === 'patch') {
        if (options.overwrite === true) {
            throw new Error('Forge mode="patch" cannot be combined with overwrite=true; use mode="patch" without overwrite.');
        }
        if (requestedIds.length === 0) {
            throw new Error('Forge mode="patch" requires explicit non-empty "nodeIds".');
        }
        if (typeof options.patchInstructions !== 'string' || !options.patchInstructions.trim()) {
            throw new Error('Forge mode="patch" requires non-empty "patchInstructions".');
        }
    }
    if (options.signature !== undefined) {
        if (typeof options.signature !== 'string' || !options.signature.trim()) {
            throw new Error('Forge "signature" override must be a non-empty string.');
        }
        if (requestedIds.length !== 1) {
            throw new Error('Forge "signature" override requires exactly one target in "nodeIds".');
        }
    }
}

function resolveSignatureOverride(
    rawSignature: string,
    targetNode: SlateNode,
    targetUnit: ParsedUnit,
    language: string,
): { validationUnit: ParsedUnit; headerText: string; stubSource: string } {
    const adapter = getLanguageAdapter(language);
    const trimmed = rawSignature.trim();
    const isMethod = Boolean(targetNode.classOwner);
    const decoratorErrors = adapter.validateNodeDecorators(trimmed, {
        isMethod,
        extension: typeof targetNode.extra?.extension === 'string' ? targetNode.extra.extension : undefined,
    });
    if (decoratorErrors.length > 0) {
        throw new Error(`Invalid signature override for "${targetUnit.id}": ${decoratorErrors.join('; ')}`);
    }

    const stubSource = adapter.signatureToStubSource(trimmed);
    const ext = typeof targetNode.extra?.extension === 'string' ? targetNode.extra.extension : adapter.defaultExtension;
    const syntheticNode: SlateNode = {
        ...targetNode,
        code: codeLines(stubSource),
    };
    const parsed = adapter.parseNode(syntheticNode, `<signature>${ext}`, targetUnit.id, stubSource);
    const topUnits = parsed.units.filter(u => u.parentId === null);
    if (!parsed.valid || topUnits.length !== 1 || !['function', 'method'].includes(topUnits[0].kind)) {
        throw new Error(`Invalid signature override for "${targetUnit.id}": must be a single valid ${language} function/method signature.`);
    }
    const parsedUnit = topUnits[0];
    if (parsedUnit.name !== targetNode.name) {
        throw new Error(`Signature override name "${parsedUnit.name}" does not match node "${targetNode.name}".`);
    }
    try {
        adapter.validateEditedNodeCode(syntheticNode, targetUnit.id, stubSource, { enforceJpl60: false });
    } catch (err) {
        throw new Error(`Invalid signature override for "${targetUnit.id}": ${err instanceof Error ? err.message : String(err)}`);
    }
    const astCheck = adapter.validateNodeAst(syntheticNode, `<signature>${ext}`);
    if (!astCheck.valid) {
        throw new Error(`Invalid signature override for "${targetUnit.id}": ${astCheck.errors.join('; ')}`);
    }
    const validationUnit: ParsedUnit = {
        ...parsedUnit,
        id: targetUnit.id,
        qualifiedName: targetUnit.qualifiedName,
        annotation: targetUnit.annotation,
    };
    return { validationUnit, headerText: trimmed, stubSource };
}

/** Extract top-level parameter names from a balanced `(...)` parameter list string. */
function extractParamNamesFromParenList(paramList: string): string[] {
    const parts: string[] = [];
    let depthParen = 0;
    let depthBracket = 0;
    let depthBrace = 0;
    let inQuote: string | null = null;
    let escaped = false;
    let current = '';

    for (let i = 0; i < paramList.length; i++) {
        const ch = paramList[i];
        if (inQuote) {
            current += ch;
            if (escaped) {
                escaped = false;
            } else if (ch === '\\') {
                escaped = true;
            } else if (ch === inQuote) {
                inQuote = null;
            }
            continue;
        }
        if (ch === '\'' || ch === '"' || ch === '`') {
            inQuote = ch;
            current += ch;
            continue;
        }
        if (ch === '(') depthParen++;
        else if (ch === ')') depthParen = Math.max(0, depthParen - 1);
        else if (ch === '[') depthBracket++;
        else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1);
        else if (ch === '{') depthBrace++;
        else if (ch === '}') depthBrace = Math.max(0, depthBrace - 1);

        if (ch === ',' && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
            parts.push(current.trim());
            current = '';
        } else {
            current += ch;
        }
    }
    if (current.trim()) parts.push(current.trim());

    const names: string[] = [];
    for (const part of parts) {
        if (!part || part === '/' || part === '*') continue;
        // Strip default value and type annotation outside nested groups
        const cleaned = part.replace(/^\*+/, '').replace(/^\.\.\./, '').trim();
        const match = cleaned.match(/^([A-Za-z_$][A-Za-z0-9_$]*)/);
        if (match) names.push(match[1]);
    }
    return names;
}

/**
 * Scan `contract` using balanced-parenthesis matching for an explicit signature declaration of `nodeName`
 * (`def <name>(...)` or `function <name>(...)`) and warn if its parameter names differ from the on-disk signature (#119).
 */
export function detectContractSignatureMismatch(
    nodeId: string,
    nodeName: string,
    contract: string,
    diskParams: readonly { name: string }[] | undefined,
    language: string,
): string | null {
    if (!contract || !diskParams) return null;
    const declRe = getLanguageAdapter(language).buildContractDeclarationPattern(nodeName);
    if (!declRe) return null;
    const match = declRe.exec(contract);
    if (!match) return null;

    const openIdx = match.index + match[0].length - 1;
    let depth = 0;
    let inQuote: string | null = null;
    let escaped = false;
    let closeIdx = -1;
    for (let i = openIdx; i < contract.length; i++) {
        const ch = contract[i];
        if (inQuote) {
            if (escaped) escaped = false;
            else if (ch === '\\') escaped = true;
            else if (ch === inQuote) inQuote = null;
            continue;
        }
        if (ch === '\'' || ch === '"' || ch === '`') {
            inQuote = ch;
            continue;
        }
        if (ch === '(') depth++;
        else if (ch === ')') {
            depth--;
            if (depth === 0) {
                closeIdx = i;
                break;
            }
        }
    }
    if (closeIdx < 0) return null;

    const rawParamSection = contract.slice(openIdx + 1, closeIdx).trim();
    if (rawParamSection === '...') return null;

    const contractParams = extractParamNamesFromParenList(rawParamSection);
    const actualParams = diskParams.map(p => p.name);
    if (contractParams.length === actualParams.length && contractParams.every((p, idx) => p === actualParams[idx])) {
        return null;
    }
    return `Contract for "${nodeId}" declares signature parameters (${contractParams.join(', ')}) that differ from on-disk signature (${actualParams.join(', ')}); pass "signature" or update the paired source header first to avoid stale-signature retries.`;
}

function summarizeVerificationFailure(verification: NodeVerificationResult): string {
    if (verification.state === 'mutant_survived') {
        const detail = verification.mutantDiff || verification.diagnostics?.join('; ') || 'Mutant survived.';
        return `Mutmut detected surviving mutant:\n${detail}`;
    }
    return verification.traceback || verification.diagnostics?.join('; ') || 'Verification failed.';
}

interface EvaluatedCandidate {
    id: string;
    passed: boolean;
    scorecard: CandidateScorecard;
    normalizedImpl?: string;
    check?: string;
    hoistedImports: string[];
    mergedTargetImports: string[];
    lineCount?: number;
    checkLineCount?: number;
    estimatedInputTokens?: number;
    verification?: NodeVerificationResult;
    workerId?: string;
    model?: string;
    failureReason?: string;
    retryFeedback?: string;
    packetFatal?: boolean;
    aborted?: boolean;
}

function candidateLabel(index: number): string {
    return String.fromCharCode(65 + (index % 26)) + (index >= 26 ? String(Math.floor(index / 26)) : '');
}

function computeCandidateMetrics(
    code: string,
    language: string,
    fallbackLineCount: number,
): { complexity: number; loc: number } {
    try {
        const adapter = getLanguageAdapter(language);
        const m = adapter.computeUnitMetrics?.({ code: codeLines(code) });
        if (m) {
            return {
                complexity: Math.max(1, m.cyclomatic ?? 1),
                loc: Math.max(1, m.executableLines || m.loc || fallbackLineCount),
            };
        }
    } catch {
        // Fall back to line count if adapter metrics fail.
    }
    const nonBlank = code.split(/\r?\n/).filter(l => l.trim().length > 0).length;
    return { complexity: 1, loc: Math.max(1, nonBlank || fallbackLineCount) };
}

function computeMutationScore(verification?: NodeVerificationResult): number {
    if (!verification) return 1;
    if (verification.state === 'failed' || verification.state === 'mutant_survived') return 0;
    const total = verification.totalMutants ?? 0;
    const surviving = verification.survivingMutants ?? 0;
    if (total > 0) {
        return Math.max(0, Math.min(1, (total - surviving) / total));
    }
    return 1;
}

async function forgeSingleTarget(
    target: IndexedTarget,
    snapshot: HarnessSnapshot,
    sources: ReadonlyMap<string, string>,
    nodesById: ReadonlyMap<string, SlateNode>,
    pool: ForgeWorkerPool,
    config: SlateConfig,
    options: BatchForgeOptions,
    maxRevisions: number,
    waveContext: WaveForgeContext,
): Promise<BatchForgeNodeResult> {
    const startMs = Date.now();
    const primaryLlm = pool.primary.config;
    const shouldVerify = options.verify !== false;
    const shouldWrite = options.write !== false;
    const policyAutoMerge = config.forge?.policy?.autoMerge;
    const shouldAutoMerge = options.stagingDir
        ? (options.autoMerge ?? policyAutoMerge ?? true) !== false
        : (options.autoMerge ?? policyAutoMerge ?? true) !== false;
    const candidateCount = clampInt(options.candidates ?? config.forge?.policy?.candidates, 1, 8, 1);
    const metricOrder: readonly string[] = config.forge?.policy?.metric?.length
        ? config.forge.policy.metric
        : DEFAULT_FORGE_POLICY_METRICS;
    const reviewer = options.reviewer !== undefined
        ? options.reviewer
        : resolveDecisionReviewer({
            reviewer: config.forge?.policy?.reviewer,
            env: options.env as NodeJS.ProcessEnv | undefined,
            isTrusted: options.isTrusted === true,
            approvedCredentialPairings: options.approvedCredentialPairings,
            usageSink: options.usageSink,
        });
    const isPatchMode = options.mode === 'patch';
    const stubifyTarget = !isPatchMode && options.overwrite === true && !validateNodeStub(target.node, target.language).valid;
    const hasPreAuthoredCheck = Boolean(
        target.node.check
        && target.node.check.length > 0
        && options.preserveCheck !== false,
    );
    const validateCallMode = options.validateCall ?? config.verification?.validateCall;
    const activeValidationUnit = target.validationUnit ?? target.unit;
    const packetSources = (!isPatchMode && target.overrideStubSource)
        ? (() => {
            const copy = new Map(sources);
            copy.set(target.relPath, target.overrideStubSource!);
            return copy;
        })()
        : sources;
    const packetSnapshot = (!isPatchMode && target.overrideStubSource && target.validationUnit)
        ? {
            ...snapshot,
            documents: snapshot.documents.map(doc => (
                doc.path === target.relPath
                    ? {
                        ...doc,
                        source: target.overrideStubSource,
                        units: doc.units.map(u => (u.id === target.unit.id ? target.validationUnit! : u)),
                    }
                    : doc
            )),
        }
        : snapshot;

    const { dependencies } = collectTransitiveDependencies(target.nodeId, target.node, nodesById);

    let retryFeedback: string | undefined;
    let lastReason = 'Forge did not produce a valid candidate.';
    let lastVerification: NodeVerificationResult | undefined;
    let lastEstimatedTokens: number | undefined;
    let lastWorkerId: string | undefined;
    let lastModel: string | undefined;
    let lastScorecard: CandidateScorecard[] | undefined;
    let lastReviewVerdict: CandidateReviewVerdict | undefined;
    let lastReviewError: string | undefined;
    let attemptsRun = 0;

    const evaluateCandidate = async (attempt: number, candidateIndex: number): Promise<EvaluatedCandidate> => {
        const id = candidateLabel(candidateIndex);
        const candStartMs = Date.now();
        const temperature = candidateIndex === 0 ? 0.1 : Math.min(0.85, Number((0.1 + candidateIndex * 0.18).toFixed(2)));
        let raw: string;
        let finishReason: string | undefined;
        let activeOutputTokens = primaryLlm.outputTokens;
        let activeInputBudgetTokens = primaryLlm.inputBudgetTokens;
        let estInputTokens = 0;
        let packetError: Error | undefined;
        let workerId: string | undefined;
        let model: string | undefined;
        try {
            const exec = await pool.execute(
                async worker => {
                    finishReason = undefined;
                    packetError = undefined;
                    activeOutputTokens = worker.config.outputTokens;
                    const contextHeadroom = worker.config.contextWindowTokens > worker.config.outputTokens
                        ? worker.config.contextWindowTokens - worker.config.outputTokens
                        : undefined;
                    const configuredBudget = worker.config.inputBudgetTokens ?? FORGE_INPUT_BUDGET_TOKENS;
                    const baseBudget = options.inputBudgetTokens !== undefined
                        ? options.inputBudgetTokens
                        : (isPatchMode ? Math.max(configuredBudget, 1600) : configuredBudget);
                    const effectiveInputBudget = contextHeadroom !== undefined
                        ? Math.min(baseBudget, contextHeadroom)
                        : baseBudget;
                    activeInputBudgetTokens = effectiveInputBudget;
                    let packet: GenerationPacket;
                    try {
                        packet = buildBoundedForgePacket(
                            packetSnapshot,
                            packetSources,
                            target.nodeId,
                            retryFeedback,
                            target.language,
                            effectiveInputBudget,
                            stubifyTarget && !target.overrideStubSource,
                            {
                                omitUnitCheck: hasPreAuthoredCheck,
                                ...(isPatchMode && options.patchInstructions ? { patchInstructions: options.patchInstructions } : {}),
                                ...(isPatchMode && target.requiredSignature ? { requiredSignature: target.requiredSignature } : {}),
                            },
                        );
                        estInputTokens = packet.estimatedInputTokens;
                    } catch (err) {
                        packetError = err instanceof Error ? err : new Error(String(err));
                        throw packetError;
                    }
                    return streamLlamaCompletion(
                        packet.prompt,
                        {
                            endpoint: worker.config.endpoint,
                            model: worker.config.model,
                            outputTokens: worker.config.outputTokens,
                            timeoutMs: worker.config.timeoutMs,
                            apiKey: worker.config.apiKey,
                            temperature,
                            system: getLanguageAdapter(target.language).forgeSystemPrompt,
                            onFinishReason: reason => { finishReason = reason; },
                            ...(options.usageSink ? {
                                usage: {
                                    sink: options.usageSink,
                                    operation: 'forge' as const,
                                    provider: worker.config.provider,
                                    nodeId: target.nodeId,
                                    attempt,
                                    workerId: worker.id,
                                },
                            } : {}),
                        },
                        options.signal ?? new AbortController().signal,
                        () => {},
                    );
                },
                { signal: options.signal },
            );
            raw = exec.value;
            workerId = exec.workerId;
            model = exec.model;
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            const dur = Date.now() - candStartMs;
            return {
                id,
                passed: false,
                scorecard: {
                    id,
                    gatesPassed: false,
                    gates: { syntaxAndContract: false, jpl60: false, importsDeclared: false, testsPassed: false },
                    mutationScore: 0,
                    complexity: Number.MAX_SAFE_INTEGER,
                    loc: Number.MAX_SAFE_INTEGER,
                    tokens: estInputTokens,
                    durationMs: dur,
                    failureReason: compactFailureReason(msg),
                },
                hoistedImports: [],
                mergedTargetImports: [...target.node.imports],
                estimatedInputTokens: estInputTokens || undefined,
                failureReason: msg,
                packetFatal: Boolean(packetError),
                aborted: Boolean(options.signal?.aborted),
            };
        }

        const estTotalTokens = estInputTokens + Math.ceil(raw.length / 4);
        const parsedCandidate = parseForgeCandidate(raw, target.language);
        const candidate = hasPreAuthoredCheck
            ? { implementation: parsedCandidate.implementation }
            : parsedCandidate;
        const validation = validateForgeCandidate(activeValidationUnit, candidate, target.language);
        const jpl60Ok = validation.lineCount <= 60;
        const importsOk = !validation.diagnostics.some(d => /import/i.test(d));

        if (finishReason === 'length') {
            const detail = validation.valid
                ? (hasPreAuthoredCheck
                    ? 'Response hit max_tokens before completing the Implementation section.'
                    : 'Response hit max_tokens before completing both Implementation and Unit Check.')
                : validation.diagnostics.join('; ');
            const reason = `Output truncated at max_tokens=${activeOutputTokens} (finish_reason=length): ${detail}`;
            return {
                id,
                passed: false,
                scorecard: {
                    id,
                    gatesPassed: false,
                    gates: { syntaxAndContract: false, jpl60: jpl60Ok, importsDeclared: importsOk, testsPassed: false },
                    mutationScore: 0,
                    complexity: Number.MAX_SAFE_INTEGER,
                    loc: validation.lineCount,
                    tokens: estTotalTokens,
                    durationMs: Date.now() - candStartMs,
                    workerId,
                    model,
                    failureReason: compactFailureReason(reason),
                },
                hoistedImports: [],
                mergedTargetImports: [...target.node.imports],
                estimatedInputTokens: estInputTokens,
                workerId,
                model,
                failureReason: reason,
                retryFeedback: hasPreAuthoredCheck
                    ? `Previous output was truncated at max_tokens=${activeOutputTokens} before finishing. Omit docstrings/comments and output ONLY the concise implementation. ${validation.valid ? 'Ensure the Implementation section finishes cleanly.' : `Validation error: ${detail}`}`
                    : `Previous output was truncated at max_tokens=${activeOutputTokens} before finishing. Omit docstrings/comments and write compact, programmatic unit tests (e.g. comprehensions instead of large literal grids). ${validation.valid ? 'Ensure both sections finish cleanly.' : `Validation error: ${detail}`}`,
            };
        }
        if (!validation.valid) {
            const reason = validation.diagnostics.join('; ');
            return {
                id,
                passed: false,
                scorecard: {
                    id,
                    gatesPassed: false,
                    gates: { syntaxAndContract: false, jpl60: jpl60Ok, importsDeclared: importsOk, testsPassed: false },
                    mutationScore: 0,
                    complexity: Number.MAX_SAFE_INTEGER,
                    loc: validation.lineCount,
                    tokens: estTotalTokens,
                    durationMs: Date.now() - candStartMs,
                    workerId,
                    model,
                    failureReason: compactFailureReason(reason),
                },
                hoistedImports: [],
                mergedTargetImports: [...target.node.imports],
                estimatedInputTokens: estInputTokens,
                workerId,
                model,
                failureReason: reason,
                retryFeedback: `Candidate validation failed:\n${reason}`,
            };
        }

        if (options.preserveCheck === false && !candidate.check?.trim()) {
            const reason = 'preserveCheck=false requires a non-empty ### Unit Check section to replace the existing check.';
            return {
                id,
                passed: false,
                scorecard: {
                    id,
                    gatesPassed: false,
                    gates: { syntaxAndContract: false, jpl60: jpl60Ok, importsDeclared: importsOk, testsPassed: false },
                    mutationScore: 0,
                    complexity: Number.MAX_SAFE_INTEGER,
                    loc: validation.lineCount,
                    tokens: estTotalTokens,
                    durationMs: Date.now() - candStartMs,
                    workerId,
                    model,
                    failureReason: compactFailureReason(reason),
                },
                hoistedImports: [],
                mergedTargetImports: [...target.node.imports],
                estimatedInputTokens: estInputTokens,
                workerId,
                model,
                failureReason: reason,
                retryFeedback: reason,
            };
        }

        const normalizedImpl = validation.normalizedImplementation ?? candidate.implementation;
        const hoistedImports = validation.hoistedImports ?? [];
        const mergedTargetImports = Array.from(new Set([...target.node.imports, ...hoistedImports]));
        const { complexity, loc } = computeCandidateMetrics(normalizedImpl, target.language, validation.lineCount);

        let verification: NodeVerificationResult | undefined;
        let lintPassedGate: boolean | undefined;
        if (shouldVerify) {
            options.onNodeState?.(target.nodeId, 'verifying', { attempts: attempt, workerId, model });
            const candidateExtra = validateCallMode && target.node.extra?.validateCall === undefined
                ? { ...(target.node.extra ?? {}), validateCall: validateCallMode }
                : target.node.extra;
            const candidateNode: SlateNode = {
                ...target.node,
                imports: mergedTargetImports,
                code: codeLines(normalizedImpl),
                check: hasPreAuthoredCheck
                    ? target.node.check
                    : (candidate.check ? codeLines(candidate.check) : target.node.check),
                ...(candidateExtra !== target.node.extra ? { extra: candidateExtra } : {}),
            };
            const feedbackMaxChars = activeInputBudgetTokens && activeInputBudgetTokens > 600
                ? Math.min(2400, Math.floor(activeInputBudgetTokens * 1.2))
                : 480;

            if (config.verification?.linter) {
                const nonOwnedNodeIds = [...nodesById.entries()]
                    .filter(([, n]) => !n.classOwner)
                    .map(([id]) => id);
                const lintRes = await waveContext.withVerifySlot(() => runForgeLinter({
                    workspaceRoot: options.workspaceRoot,
                    linter: config.verification?.linter,
                    node: candidateNode,
                    nodeId: target.nodeId,
                    language: target.language,
                    dependencies,
                    compileOutDir: config.compile?.outDir,
                    projectName: config.name,
                    allNodeIds: nonOwnedNodeIds,
                    pythonPath: options.pythonPath ?? config.pythonPath,
                    isTrusted: options.isTrusted === true,
                    timeoutMs: options.verifyTimeoutMs ?? 20_000,
                    signal: options.signal,
                    exec: options.linterExec,
                    maxSummaryChars: feedbackMaxChars,
                }));
                if (!lintRes.skipped) {
                    lintPassedGate = lintRes.ok;
                }
                if (!lintRes.ok) {
                    const lintDetail = lintRes.summary || lintRes.errors.join('; ') || 'Linter check failed.';
                    return {
                        id,
                        passed: false,
                        scorecard: {
                            id,
                            gatesPassed: false,
                            gates: {
                                syntaxAndContract: true,
                                jpl60: jpl60Ok,
                                importsDeclared: importsOk,
                                testsPassed: false,
                                lintPassed: false,
                            },
                            mutationScore: 0,
                            complexity,
                            loc,
                            tokens: estTotalTokens,
                            durationMs: Date.now() - candStartMs,
                            workerId,
                            model,
                            failureReason: compactFailureReason(lintDetail),
                        },
                        normalizedImpl,
                        check: candidate.check,
                        hoistedImports,
                        mergedTargetImports,
                        lineCount: validation.lineCount,
                        checkLineCount: validation.checkLineCount,
                        estimatedInputTokens: estInputTokens,
                        workerId,
                        model,
                        failureReason: lintDetail,
                        retryFeedback: `Repository linter (${config.verification.linter}) failed — fix these lint/type violations:\n${compactFailureReason(lintDetail, feedbackMaxChars)}`,
                    };
                }
            }

            verification = await waveContext.withVerifySlot(() => runNodeVerification({
                workspaceRoot: options.workspaceRoot,
                node: candidateNode,
                nodeId: target.nodeId,
                dependencies,
                isTrusted: options.isTrusted === true,
                timeoutMs: options.verifyTimeoutMs ?? 30000,
                pythonPath: options.pythonPath ?? config.pythonPath,
                language: target.language,
                executeCommand: options.executeCommand,
                signal: options.signal,
                ...(candidateCount > 1 ? { isolationKey: `cand_${id}_${attempt}` } : {}),
            }));

            if (verification.state === 'failed' || verification.state === 'mutant_survived') {
                const failureSummary = summarizeVerificationFailure(verification);
                return {
                    id,
                    passed: false,
                    scorecard: {
                        id,
                        gatesPassed: false,
                        gates: {
                            syntaxAndContract: true,
                            jpl60: jpl60Ok,
                            importsDeclared: importsOk,
                            testsPassed: false,
                            ...(lintPassedGate !== undefined ? { lintPassed: lintPassedGate } : {}),
                        },
                        mutationScore: computeMutationScore(verification),
                        complexity,
                        loc,
                        tokens: estTotalTokens,
                        durationMs: Date.now() - candStartMs,
                        workerId,
                        model,
                        failureReason: compactFailureReason(failureSummary),
                    },
                    normalizedImpl,
                    check: candidate.check,
                    hoistedImports,
                    mergedTargetImports,
                    lineCount: validation.lineCount,
                    checkLineCount: validation.checkLineCount,
                    estimatedInputTokens: estInputTokens,
                    verification,
                    workerId,
                    model,
                    failureReason: failureSummary,
                    retryFeedback: verification.state === 'mutant_survived'
                        ? failureSummary
                        : compactFailureReason(failureSummary, feedbackMaxChars),
                };
            }
        }

        const mutationScore = computeMutationScore(verification);
        return {
            id,
            passed: true,
            scorecard: {
                id,
                gatesPassed: true,
                gates: {
                    syntaxAndContract: true,
                    jpl60: jpl60Ok,
                    importsDeclared: importsOk,
                    testsPassed: true,
                    ...(lintPassedGate !== undefined ? { lintPassed: lintPassedGate } : {}),
                },
                mutationScore,
                complexity,
                loc,
                tokens: estTotalTokens,
                durationMs: Date.now() - candStartMs,
                workerId,
                model,
            },
            normalizedImpl,
            check: candidate.check,
            hoistedImports,
            mergedTargetImports,
            lineCount: validation.lineCount,
            checkLineCount: validation.checkLineCount,
            estimatedInputTokens: estInputTokens,
            verification,
            workerId,
            model,
        };
    };

    for (let attempt = 1; attempt <= maxRevisions; attempt++) {
        if (options.signal?.aborted) {
            options.onNodeState?.(target.nodeId, 'cancelled', { attempts: attemptsRun, reason: 'Batch forge cancelled.' });
            return {
                nodeId: target.nodeId,
                status: 'failed',
                reason: 'Batch forge cancelled.',
                attempts: attemptsRun,
                written: false,
                durationMs: Date.now() - startMs,
            };
        }

        attemptsRun = attempt;
        options.onNodeState?.(target.nodeId, 'forging', { attempts: attemptsRun });

        const evaluated = candidateCount === 1
            ? [await evaluateCandidate(attempt, 0)]
            : await Promise.all(Array.from({ length: candidateCount }, (_, k) => evaluateCandidate(attempt, k)));

        if (evaluated.some(e => e.aborted) || options.signal?.aborted) {
            lastReason = evaluated.find(e => e.aborted)?.failureReason ?? 'Batch forge cancelled.';
            options.onNodeState?.(target.nodeId, 'cancelled', { attempts: attemptsRun, reason: lastReason });
            break;
        }

        const scores = evaluated.map(e => e.scorecard);
        if (candidateCount > 1) lastScorecard = scores;
        const rankedIds = rankCandidates(scores, [...metricOrder]);

        if (rankedIds.length === 0) {
            const firstFail = evaluated[0];
            lastEstimatedTokens = firstFail?.estimatedInputTokens ?? lastEstimatedTokens;
            lastWorkerId = firstFail?.workerId ?? lastWorkerId;
            lastModel = firstFail?.model ?? lastModel;
            lastVerification = evaluated.find(e => e.verification)?.verification ?? lastVerification;
            lastReason = evaluated.map(e => e.failureReason).filter(Boolean).join(' | ') || lastReason;
            if (evaluated.every(e => e.packetFatal)) {
                break;
            }
            const baseFeedback = evaluated.find(e => e.retryFeedback)?.retryFeedback ?? lastReason;
            const activeReviewSignature = activeValidationUnit.signature ?? target.requiredSignature ?? target.unit.signature ?? target.node.code[0] ?? '';
            let reviewerHint = '';
            if (reviewer && (reviewer.when === 'all-failed' || reviewer.when === 'always')) {
                const sample = evaluated.find(e => e.normalizedImpl) ?? firstFail;
                const verdict = await reviewForgedCandidate(reviewer, {
                    nodeId: target.nodeId,
                    signature: activeReviewSignature,
                    intent: target.node.intent,
                    contract: target.node.contract,
                    body: sample?.normalizedImpl,
                    cases: target.node.cases?.length ? JSON.stringify(target.node.cases) : '[]',
                    check: (hasPreAuthoredCheck ? target.node.check?.join('\n') : sample?.check) ?? '',
                    caseResults: compactFailureReason(lastReason, 400),
                }, options.signal, err => { lastReviewError = err; });
                if (verdict) {
                    lastReviewVerdict = verdict;
                    lastReviewError = undefined;
                    reviewerHint = verdict.retryHint;
                }
            }
            retryFeedback = reviewerHint ? `${reviewerHint}\n${baseFeedback}` : baseFeedback;
            continue;
        }

        const activeReviewSignature = activeValidationUnit.signature ?? target.requiredSignature ?? target.unit.signature ?? target.node.code[0] ?? '';
        let winnerId = rankedIds[0];
        let tieBreak: TieBreakVerdict | undefined;
        if (candidateCount > 1 && reviewer && (reviewer.when === 'tie' || reviewer.when === 'always')) {
            const tiedIds = findTopTiedIds(scores, [...metricOrder]);
            if (tiedIds.length >= 2) {
                const tb = await breakCandidateTieWithReviewer(reviewer, {
                    nodeId: target.nodeId,
                    signature: activeReviewSignature,
                    intent: target.node.intent,
                    contract: target.node.contract,
                    candidates: tiedIds.map(id => {
                        const cand = evaluated.find(e => e.id === id)!;
                        return {
                            id,
                            body: cand.normalizedImpl ?? '',
                            metrics: `mutation=${cand.scorecard.mutationScore.toFixed(2)}, complexity=${cand.scorecard.complexity}, loc=${cand.scorecard.loc}`,
                        };
                    }),
                }, tiedIds, options.signal, err => { lastReviewError = err; });
                if (tb) {
                    tieBreak = tb;
                    if (tb.applied && tiedIds.includes(tb.winnerId)) {
                        winnerId = tb.winnerId;
                    }
                }
            }
        }

        const winner = evaluated.find(e => e.id === winnerId)!;
        winner.scorecard.selected = true;
        const normalizedImpl = winner.normalizedImpl!;
        const hoistedImports = winner.hoistedImports;
        const mergedTargetImports = winner.mergedTargetImports;
        const verification = winner.verification;
        const candidate = { implementation: normalizedImpl, check: winner.check };
        const validation = { lineCount: winner.lineCount ?? 0, checkLineCount: winner.checkLineCount };
        lastEstimatedTokens = winner.estimatedInputTokens;
        lastWorkerId = winner.workerId;
        lastModel = winner.model;
        lastVerification = verification;

        let reviewVerdict: CandidateReviewVerdict | undefined;
        if (reviewer && reviewer.when === 'always') {
            const verdict = await reviewForgedCandidate(reviewer, {
                nodeId: target.nodeId,
                signature: activeReviewSignature,
                intent: target.node.intent,
                contract: target.node.contract,
                body: normalizedImpl,
                cases: target.node.cases?.length ? JSON.stringify(target.node.cases) : '[]',
                check: (hasPreAuthoredCheck ? target.node.check?.join('\n') : candidate.check) ?? '',
                caseResults: verification ? `${verification.state} (${verification.testsPassed ?? 0}/${verification.testsTotal ?? 0})` : 'not verified',
            }, options.signal, err => { lastReviewError = err; });
            if (verdict) {
                reviewVerdict = verdict;
                lastReviewVerdict = verdict;
                lastReviewError = undefined;
            }
        }

        let mergeState: BatchForgeNodeResult['mergeState'];
        if (options.stagingDir) {
            const stagedNode: SlateNode = {
                ...target.node,
                imports: mergedTargetImports,
                code: codeLines(normalizedImpl),
                ...(!hasPreAuthoredCheck && candidate.check ? { check: codeLines(candidate.check) } : {}),
                ...(verification ? {
                    verification: {
                        ...verification,
                        sourceHash: sourceHash(normalizedImpl),
                        ...(attemptsRun > 1 ? { retryCount: attemptsRun - 1 } : {}),
                    },
                } : {}),
            };
            const stagedPath = path.join(options.stagingDir, 'nodes', `${target.nodeId}.json`);
            await writeFileAtomic(stagedPath, serializeNode(stagedNode));
            if (options.signal?.aborted) {
                options.onNodeState?.(target.nodeId, 'cancelled', { attempts: attemptsRun, workerId: lastWorkerId, model: lastModel, reason: 'Batch forge cancelled.' });
                return {
                    nodeId: target.nodeId,
                    status: 'failed',
                    reason: 'Batch forge cancelled.',
                    attempts: attemptsRun,
                    written: false,
                    durationMs: Date.now() - startMs,
                    workerId: lastWorkerId,
                    model: lastModel,
                };
            }
            mergeState = 'staged';
            options.onNodeState?.(target.nodeId, 'passed', { attempts: attemptsRun, workerId: lastWorkerId, model: lastModel, mergeState });
        }

        let written = false;
        if (shouldWrite && shouldAutoMerge) {
            const writeFailure = await waveContext.withWriteLock(async (): Promise<BatchForgeNodeResult | null> => {
                if (options.signal?.aborted) {
                    options.onNodeState?.(target.nodeId, 'cancelled', { attempts: attemptsRun, workerId: lastWorkerId, model: lastModel, reason: 'Batch forge cancelled.' });
                    return {
                        nodeId: target.nodeId,
                        status: 'failed',
                        reason: 'Batch forge cancelled.',
                        attempts: attemptsRun,
                        written: false,
                        durationMs: Date.now() - startMs,
                        workerId: lastWorkerId,
                        model: lastModel,
                    };
                }
                let diskNode: SlateNode;
                try {
                    diskNode = (await readNodeFromDisk(options.workspaceRoot, target.nodeId, config.language)).node;
                } catch (error) {
                    return {
                        nodeId: target.nodeId,
                        status: 'failed',
                        reason: `Cannot re-read "${target.relPath}" before writing: ${error instanceof Error ? error.message : String(error)}`,
                        attempts: attemptsRun,
                        lineCount: validation.lineCount,
                        checkLineCount: validation.checkLineCount,
                        estimatedInputTokens: lastEstimatedTokens,
                        verification,
                        written: false,
                        durationMs: Date.now() - startMs,
                    };
                }

                if (diskNode.locked) {
                    return {
                        nodeId: target.nodeId,
                        status: 'skipped',
                        reason: 'Node was locked on disk while forging.',
                        attempts: attemptsRun,
                        written: false,
                        durationMs: Date.now() - startMs,
                    };
                }

                const folderOf = (id: string) => (id.includes('/') ? id.slice(0, id.lastIndexOf('/')) : '');
                const preludesByFolder = new Map<string, string[]>();
                const mergedTypesByFolderAndName = new Map<string, string[]>();
                for (const [candidateId, candidateNode] of waveContext.waveStartNodes) {
                    if (candidateNode.kind === 'prelude') {
                        const folder = folderOf(candidateId);
                        let list = preludesByFolder.get(folder);
                        if (!list) {
                            list = [];
                            preludesByFolder.set(folder, list);
                        }
                        list.push(candidateId);
                    }
                    if (candidateNode.kind === 'type') {
                        const key = `${folderOf(candidateId)}::${candidateNode.name}`;
                        let list = mergedTypesByFolderAndName.get(key);
                        if (!list) {
                            list = [];
                            mergedTypesByFolderAndName.set(key, list);
                        }
                        list.push(candidateId);
                    }
                }
                for (const list of preludesByFolder.values()) {
                    list.sort();
                }
                for (const list of mergedTypesByFolderAndName.values()) {
                    list.sort();
                }

                const currentDeps = new Map<string, SlateNode>();
                const currentMissing = new Set<string>();
                const diskVisiting = new Set<string>([target.nodeId]);
                const diskVisited = new Set<string>();
                const visitDiskDep = async (depId: string): Promise<void> => {
                    if (depId === target.nodeId || diskVisiting.has(depId) || diskVisited.has(depId)) return;
                    let depNode: SlateNode;
                    try {
                        const safeDep = assertSafeNodeId(options.workspaceRoot, depId);
                        const depText = await readFileWithRetry(safeDep.fullPath);
                        const waveOwnedText = waveContext.waveWrittenText.get(depId);
                        const waveBaseline = waveContext.waveStartNodes.get(depId);
                        depNode = (waveOwnedText !== undefined && waveOwnedText === depText && waveBaseline)
                            ? waveBaseline
                            : (await readNodeFromDisk(options.workspaceRoot, depId, config.language)).node;
                    } catch {
                        currentMissing.add(depId);
                        diskVisited.add(depId);
                        return;
                    }
                    diskVisiting.add(depId);
                    for (const subId of [...depNode.context, ...depNode.uses]) {
                        await visitDiskDep(subId);
                    }
                    for (const preludeId of preludesByFolder.get(folderOf(depId)) ?? []) {
                        await visitDiskDep(preludeId);
                    }
                    if (depNode.kind === 'class') {
                        for (const [candidateId, candidateNode] of waveContext.waveStartNodes) {
                            if (candidateNode.classOwner === depId) {
                                await visitDiskDep(candidateId);
                            }
                        }
                        for (const mergedTypeId of mergedTypesByFolderAndName.get(`${folderOf(depId)}::${depNode.name}`) ?? []) {
                            await visitDiskDep(mergedTypeId);
                        }
                    } else if (!depNode.kind && !depNode.classOwner) {
                        for (const mergedTypeId of mergedTypesByFolderAndName.get(`${folderOf(depId)}::${depNode.name}`) ?? []) {
                            await visitDiskDep(mergedTypeId);
                        }
                    }
                    if (depNode.classOwner) {
                        await visitDiskDep(depNode.classOwner);
                    }
                    diskVisiting.delete(depId);
                    diskVisited.add(depId);
                    currentDeps.set(depId, depNode);
                };
                const diskExtraSeeds: string[] = [...(preludesByFolder.get(folderOf(target.nodeId)) ?? [])];
                if (diskNode.classOwner) {
                    diskExtraSeeds.push(diskNode.classOwner);
                    for (const [candidateId, candidateNode] of waveContext.waveStartNodes) {
                        if (candidateNode.classOwner === diskNode.classOwner && candidateId !== target.nodeId) {
                            diskExtraSeeds.push(candidateId);
                        }
                    }
                    const diskOwner = waveContext.waveStartNodes.get(diskNode.classOwner);
                    if (diskOwner) {
                        for (const mergedTypeId of mergedTypesByFolderAndName.get(`${folderOf(diskNode.classOwner)}::${diskOwner.name}`) ?? []) {
                            diskExtraSeeds.push(mergedTypeId);
                        }
                    }
                }
                for (const depId of [...diskNode.context, ...diskNode.uses, ...diskExtraSeeds]) {
                    await visitDiskDep(depId);
                }
                const currentHash = sourceHash(codeText(diskNode));
                const fingerprintCheck = checkMergeFingerprint(target.initialHash, currentHash);
                const currentFingerprint = computeForgeInputFingerprint(diskNode, currentDeps, Array.from(currentMissing).sort());
                if (fingerprintCheck !== 'ok' || currentFingerprint !== target.initialInputFingerprint) {
                    const conflictState = fingerprintCheck === 'missing' ? 'missing' : 'conflict';
                    options.onNodeState?.(target.nodeId, 'conflict', {
                        attempts: attemptsRun,
                        workerId: lastWorkerId,
                        model: lastModel,
                        mergeState: conflictState,
                    });
                    return {
                        nodeId: target.nodeId,
                        status: 'failed',
                        reason: `Node "${target.nodeId}" or its verification inputs/dependencies changed on disk while forging; skipped write to avoid overwriting concurrent edits.`,
                        attempts: attemptsRun,
                        lineCount: validation.lineCount,
                        checkLineCount: validation.checkLineCount,
                        estimatedInputTokens: lastEstimatedTokens,
                        verification,
                        written: false,
                        durationMs: Date.now() - startMs,
                        proposedCode: normalizedImpl,
                        proposedCheck: candidate.check,
                        ...(mergedTargetImports.length > 0 ? { proposedImports: mergedTargetImports } : {}),
                        workerId: lastWorkerId,
                        model: lastModel,
                        mergeState: conflictState,
                    };
                }

                diskNode.code = codeLines(normalizedImpl);
                diskNode.imports = Array.from(new Set([...diskNode.imports, ...hoistedImports]));
                if (!hasPreAuthoredCheck && candidate.check) {
                    diskNode.check = codeLines(candidate.check);
                }
                if (verification) {
                    diskNode.verification = {
                        ...verification,
                        sourceHash: sourceHash(codeText(diskNode)),
                        ...(attemptsRun > 1 ? { retryCount: attemptsRun - 1 } : {}),
                    };
                }
                const pairedOut = serializePairedNode(diskNode, target.nodeId, config.language);
                diskNode.codeFile = pairedOut.codeFile;
                diskNode.codeHash = pairedOut.codeHash;
                const serialized = pairedOut.jsonText;
                if (options.writeNode) {
                    const hostOutcome = await options.writeNode(target.nodeId, diskNode, target.initialNodeFingerprint);
                    if (hostOutcome !== 'merged') {
                        options.onNodeState?.(target.nodeId, 'conflict', {
                            attempts: attemptsRun,
                            workerId: lastWorkerId,
                            model: lastModel,
                            mergeState: hostOutcome,
                        });
                        return {
                            nodeId: target.nodeId,
                            status: 'failed',
                            reason: `Node "${target.nodeId}" conflicted with host buffer during merge (${hostOutcome}).`,
                            attempts: attemptsRun,
                            lineCount: validation.lineCount,
                            checkLineCount: validation.checkLineCount,
                            estimatedInputTokens: lastEstimatedTokens,
                            verification,
                            written: false,
                            durationMs: Date.now() - startMs,
                            proposedCode: normalizedImpl,
                            proposedCheck: candidate.check,
                            ...(mergedTargetImports.length > 0 ? { proposedImports: mergedTargetImports } : {}),
                            workerId: lastWorkerId,
                            model: lastModel,
                            mergeState: hostOutcome,
                        };
                    }
                } else {
                    await writePairedNodeToDisk(options.workspaceRoot, target.nodeId, diskNode, config.language);
                }
                waveContext.waveWrittenText.set(target.nodeId, serialized);
                return null;
            });
            if (writeFailure) {
                return writeFailure;
            }
            written = true;
            mergeState = 'merged';
            options.onNodeState?.(target.nodeId, 'merged', {
                attempts: attemptsRun,
                workerId: lastWorkerId,
                model: lastModel,
                mergeState: 'merged',
            });
            await options.onNodeForged?.(target.nodeId);
        }

        const finalVerdict = reviewVerdict ?? lastReviewVerdict;
        const finalCasesFlagged = Boolean(reviewVerdict?.casesFlagged || lastReviewVerdict?.casesFlagged);
        return {
            nodeId: target.nodeId,
            status: 'forged',
            attempts: attemptsRun,
            lineCount: validation.lineCount,
            checkLineCount: validation.checkLineCount,
            estimatedInputTokens: lastEstimatedTokens,
            verification,
            written,
            durationMs: Date.now() - startMs,
            workerId: lastWorkerId,
            model: lastModel,
            ...(mergeState ? { mergeState } : {}),
            ...(lastScorecard ? { scorecard: lastScorecard } : {}),
            ...(finalVerdict ? { reviewVerdict: finalVerdict } : {}),
            ...(lastReviewError ? { reviewError: lastReviewError } : {}),
            ...(tieBreak ? { tieBreak } : {}),
            ...(finalCasesFlagged ? { casesFlagged: true } : {}),
            ...(target.preForgeWarnings && target.preForgeWarnings.length > 0 ? { warnings: target.preForgeWarnings } : {}),
            ...(shouldWrite && shouldAutoMerge ? {} : {
                proposedCode: normalizedImpl,
                ...(!hasPreAuthoredCheck && candidate.check ? { proposedCheck: candidate.check } : {}),
                ...(mergedTargetImports.length > 0 ? { proposedImports: mergedTargetImports } : {}),
            }),
        };
    }

    if (!options.signal?.aborted) {
        options.onNodeState?.(target.nodeId, 'failed', {
            attempts: attemptsRun,
            reason: lastReason,
            workerId: lastWorkerId,
            model: lastModel,
        });
    }
    return {
        nodeId: target.nodeId,
        status: 'failed',
        reason: lastReason,
        attempts: attemptsRun,
        estimatedInputTokens: lastEstimatedTokens,
        verification: lastVerification,
        written: false,
        durationMs: Date.now() - startMs,
        ...(lastWorkerId ? { workerId: lastWorkerId } : {}),
        ...(lastModel ? { model: lastModel } : {}),
        ...(lastScorecard ? { scorecard: lastScorecard } : {}),
        ...(lastReviewVerdict ? { reviewVerdict: lastReviewVerdict } : {}),
        ...(lastReviewError ? { reviewError: lastReviewError } : {}),
        ...(lastReviewVerdict?.casesFlagged ? { casesFlagged: true } : {}),
        ...(target.preForgeWarnings && target.preForgeWarnings.length > 0 ? { warnings: target.preForgeWarnings } : {}),
    };
}

/**
 * Statelessly batch-forges atomic stubs using bounded micro-packets (`<= 600` tokens),
 * JPL-60 validation, optional Pydantic+pytest verification, and bounded revision retries.
 */
export async function batchForgeWorkspace(options: BatchForgeOptions): Promise<BatchForgeResult> {
    validateBatchForgeOptions(options);
    const configPath = path.join(options.workspaceRoot, ...CONFIG_PATH.split('/'));
    let configText: string;
    try {
        configText = await readFileWithRetry(configPath);
    } catch (error) {
        throw new Error(`Cannot read ${CONFIG_PATH}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const config = parseConfig(configText);
    const trusted = options.isTrusted === true;
    const pool = options.pool ?? new ForgeWorkerPool(resolveWorkerPool({
        projectLlm: config.llm,
        override: options.llmOverride,
        fallback: options.fallbackLlm,
        env: options.env ?? process.env,
        isTrusted: trusted,
        approvedCredentialPairings: options.approvedCredentialPairings,
    }));
    const llm = pool.primary.config;
    if (options.verify !== false && !trusted) {
        throw new Error('Workspace is not trusted; refusing to run batch forge verification in an untrusted workspace.');
    }

    const defaultConcurrency = pool.workers.length > 1
        ? pool.totalConcurrency
        : clampForgeConcurrency(llm.concurrency, 3);
    const concurrency = options.concurrency !== undefined
        ? clampForgeConcurrency(options.concurrency, defaultConcurrency)
        : defaultConcurrency;
    const maxRevisions = clampInt(options.maxRevisions, 1, 5, 3);

    if (options.nodeIds !== undefined && !Array.isArray(options.nodeIds)) {
        throw new Error('Forge "nodeIds" must be an array of non-empty strings.');
    }
    const requestedIds: string[] = [];
    if (Array.isArray(options.nodeIds)) {
        for (const raw of options.nodeIds) {
            if (typeof raw !== 'string') {
                throw new Error(`Invalid nodeId entry (${String(raw)}): expected a non-empty string.`);
            }
            const trimmed = raw.trim();
            if (trimmed && !requestedIds.includes(trimmed)) requestedIds.push(trimmed);
        }
    }
    const safeRequested = requestedIds.map(raw => assertSafeNodeId(options.workspaceRoot, raw));

    const nodeFiles = await discoverNodeFiles(options.workspaceRoot);
    const documents: HarnessDocument[] = [];
    const sources = new Map<string, string>();
    const nodesById = new Map<string, SlateNode>();
    const docById = new Map<string, HarnessDocument>();
    const parseErrors = new Map<string, string>();

    for (const relPath of nodeFiles) {
        const nodeId = nodeIdForPath(relPath);
        if (!nodeId) continue;
        const fullPath = path.join(options.workspaceRoot, ...relPath.split('/'));
        const text = await readFileWithRetry(fullPath);
        let pairedCodeText: string | undefined;
        try {
            const rawObj = JSON.parse(text) as { codeFile?: unknown };
            if (typeof rawObj.codeFile === 'string' && rawObj.codeFile) {
                const codeRel = pairedCodeRelPath(nodeId, rawObj.codeFile);
                pairedCodeText = await readFileWithRetry(path.join(options.workspaceRoot, ...codeRel.split('/'))).catch(() => undefined);
            }
        } catch {
            // Invalid JSON reported by indexNode
        }
        const indexed = indexNode(relPath, text, config.language, null, { pairedCodeText });
        documents.push(indexed.document);
        sources.set(relPath, indexed.code);
        docById.set(nodeId, indexed.document);
        if (indexed.node) {
            nodesById.set(nodeId, indexed.node);
        } else {
            parseErrors.set(
                nodeId,
                indexed.document.diagnostics[0]?.message ?? `Failed to parse "${relPath}".`,
            );
        }
    }

    const snapshot: HarnessSnapshot = {
        revision: 1,
        projectName: config.name,
        documents,
    };

    const results: BatchForgeNodeResult[] = [];
    const activeTargets: Array<{ resultIndex: number; target: IndexedTarget }> = [];

    if (safeRequested.length > 0) {
        for (const req of safeRequested) {
            const parseErr = parseErrors.get(req.nodeId);
            if (parseErr) {
                results.push({
                    nodeId: req.nodeId,
                    status: 'failed',
                    reason: parseErr,
                    attempts: 0,
                    written: false,
                    durationMs: 0,
                });
                continue;
            }

            const node = nodesById.get(req.nodeId);
            const doc = docById.get(req.nodeId);
            if (!node || !doc) {
                results.push({
                    nodeId: req.nodeId,
                    status: 'failed',
                    reason: `Node "${req.nodeId}" does not exist.`,
                    attempts: 0,
                    written: false,
                    durationMs: 0,
                });
                continue;
            }

            const nodeLang = node.language ?? config.language;
            const canonicalLang = forgeLanguageFor(nodeLang);
            if (node.kind) {
                results.push({
                    nodeId: req.nodeId,
                    status: 'skipped',
                    reason: node.kind === 'class'
                        ? 'Class frame node cannot be forged directly; forge its owned method nodes instead.'
                        : node.kind === 'type'
                            ? 'Type/interface node cannot be forged as an atomic function.'
                            : `Module ${node.kind} node cannot be forged as an atomic function.`,
                    attempts: 0,
                    written: false,
                    durationMs: 0,
                });
                continue;
            }
            if (!canonicalLang) {
                results.push({
                    nodeId: req.nodeId,
                    status: 'skipped',
                    reason: `Language "${nodeLang}" is not supported by batch forge.`,
                    attempts: 0,
                    written: false,
                    durationMs: 0,
                });
                continue;
            }
            if (node.locked) {
                results.push({
                    nodeId: req.nodeId,
                    status: 'skipped',
                    reason: 'Node is locked.',
                    attempts: 0,
                    written: false,
                    durationMs: 0,
                });
                continue;
            }

            const isPatch = options.mode === 'patch';
            const stubCheck = validateNodeStub(node, canonicalLang);
            if (isPatch) {
                if (stubCheck.valid) {
                    results.push({
                        nodeId: req.nodeId,
                        status: 'failed',
                        reason: 'Forge mode="patch" requires an existing implementation; use mode="forge" for stubs.',
                        attempts: 0,
                        written: false,
                        durationMs: 0,
                    });
                    continue;
                }
            } else if (!options.overwrite) {
                if (!stubCheck.valid) {
                    results.push({
                        nodeId: req.nodeId,
                        status: 'skipped',
                        reason: 'Node already has an implementation (set overwrite: true to regenerate or mode: "patch" to edit in place).',
                        attempts: 0,
                        written: false,
                        durationMs: 0,
                    });
                    continue;
                }
            }

            const unit = doc.units.find(u => u.id === req.nodeId);
            if (!unit || unit.identity !== 'durable' || !['function', 'method'].includes(unit.kind)) {
                results.push({
                    nodeId: req.nodeId,
                    status: 'failed',
                    reason: `Node "${req.nodeId}" does not define a valid durable function or method.`,
                    attempts: 0,
                    written: false,
                    durationMs: 0,
                });
                continue;
            }

            let sigOverride: { validationUnit: ParsedUnit; headerText: string; stubSource: string } | undefined;
            if (options.signature) {
                sigOverride = resolveSignatureOverride(options.signature, node, unit, canonicalLang);
            }
            const preForgeWarnings: string[] = [];
            if (!options.signature && options.overwrite === true) {
                const sigWarn = detectContractSignatureMismatch(req.nodeId, node.name, node.contract, unit.params, canonicalLang);
                if (sigWarn) preForgeWarnings.push(sigWarn);
            }

            const resultIndex = results.length;
            results.push({
                nodeId: req.nodeId,
                status: 'failed',
                attempts: 0,
                written: false,
                durationMs: 0,
            });
            const initialDeps = collectTransitiveDependencies(req.nodeId, node, nodesById);
            activeTargets.push({
                resultIndex,
                target: {
                    nodeId: req.nodeId,
                    relPath: req.relPath,
                    fullPath: req.fullPath,
                    node,
                    unit,
                    ...(sigOverride ? {
                        validationUnit: sigOverride.validationUnit,
                        requiredSignature: sigOverride.headerText,
                        overrideStubSource: sigOverride.stubSource,
                    } : {}),
                    ...(preForgeWarnings.length > 0 ? { preForgeWarnings } : {}),
                    initialHash: doc.sourceHash,
                    initialNodeFingerprint: computeSingleNodeMergeFingerprint(node),
                    initialInputFingerprint: computeForgeInputFingerprint(node, initialDeps.dependencies, initialDeps.missingDeps),
                    language: canonicalLang,
                },
            });
        }
    } else if (options.allStubs !== false) {
        const sortedIds = Array.from(nodesById.keys()).sort();
        for (const nodeId of sortedIds) {
            const node = nodesById.get(nodeId)!;
            const doc = docById.get(nodeId)!;
            const nodeLang = node.language ?? config.language;
            const canonicalLang = forgeLanguageFor(nodeLang);
            if (node.kind || !canonicalLang || node.locked) continue;
            if (node.extra?.intentionalNotImplemented === true) continue;
            if (node.verification?.state === 'passed' && node.verification.sourceHash === doc.sourceHash) continue;
            const unit = doc.units.find(u => u.id === nodeId);
            if (!unit || unit.identity !== 'durable' || !['function', 'method'].includes(unit.kind)) continue;
            if (!validateNodeStub(node, canonicalLang).valid) continue;

            const safe = assertSafeNodeId(options.workspaceRoot, nodeId);
            const resultIndex = results.length;
            results.push({
                nodeId,
                status: 'failed',
                attempts: 0,
                written: false,
                durationMs: 0,
            });
            const initialDeps = collectTransitiveDependencies(nodeId, node, nodesById);
            activeTargets.push({
                resultIndex,
                target: {
                    nodeId,
                    relPath: safe.relPath,
                    fullPath: safe.fullPath,
                    node,
                    unit,
                    initialHash: doc.sourceHash,
                    initialNodeFingerprint: computeSingleNodeMergeFingerprint(node),
                    initialInputFingerprint: computeForgeInputFingerprint(node, initialDeps.dependencies, initialDeps.missingDeps),
                    language: canonicalLang,
                },
            });
        }
    }

    const batchStartMs = Date.now();
    const waves = partitionTargetsIntoWaves(activeTargets, nodesById, config.language);
    const activeTargetIds = new Set(activeTargets.map(a => a.target.nodeId));
    const resultById = new Map<string, BatchForgeNodeResult>();

    for (let waveIdx = 0; waveIdx < waves.length; waveIdx++) {
        const wave = waves[waveIdx];
        const runnableWave: typeof wave = [];

        for (const item of wave) {
            const transitive = collectTransitiveDependencies(item.target.nodeId, item.target.node, nodesById);
            const explicitDeps = collectExplicitDependencyClosure(item.target.nodeId, item.target.node, nodesById);
            let blockedBy: string | undefined;
            if (waveIdx > 0) {
                for (const depId of explicitDeps) {
                    if (!activeTargetIds.has(depId)) continue;
                    const depResult = resultById.get(depId);
                    if (depResult && depResult.status !== 'forged') {
                        const depNode = nodesById.get(depId);
                        const depLang = depNode ? forgeLanguageFor(depNode.language ?? config.language) : null;
                        if (!depNode || !depLang || validateNodeStub(depNode, depLang).valid) {
                            blockedBy = depId;
                            break;
                        }
                    }
                }
            }

            if (blockedBy) {
                const skipped: BatchForgeNodeResult = {
                    nodeId: item.target.nodeId,
                    status: 'skipped',
                    reason: `Skipped because required dependency "${blockedBy}" did not forge in an earlier wave.`,
                    attempts: 0,
                    written: false,
                    durationMs: 0,
                };
                options.onNodeState?.(item.target.nodeId, 'skipped', { reason: skipped.reason });
                results[item.resultIndex] = skipped;
                resultById.set(item.target.nodeId, skipped);
                continue;
            }

            if (waveIdx > 0) {
                item.target.initialInputFingerprint = computeForgeInputFingerprint(
                    item.target.node,
                    transitive.dependencies,
                    transitive.missingDeps,
                );
            }
            runnableWave.push(item);
        }

        const waveContext = createWaveContext(nodesById, concurrency);

        let cursor = 0;
        const workerCount = Math.min(concurrency, runnableWave.length);
        const workers = Array.from({ length: workerCount }, async () => {
            while (cursor < runnableWave.length) {
                const item = runnableWave[cursor++];
                if (!item) break;
                const nodeResult = await forgeSingleTarget(
                    item.target,
                    snapshot,
                    sources,
                    nodesById,
                    pool,
                    config,
                    options,
                    maxRevisions,
                    waveContext,
                );
                results[item.resultIndex] = nodeResult;
                resultById.set(item.target.nodeId, nodeResult);
            }
        });
        await Promise.all(workers);

        // Refresh forged nodes in snapshot/sources/nodesById after each wave (including the final wave for accurate advisories).
        {
            let refreshedAny = false;
            for (const item of runnableWave) {
                const res = resultById.get(item.target.nodeId);
                if (!res || res.status !== 'forged') continue;

                const resolvedAutoMerge = (options.autoMerge ?? config.forge?.policy?.autoMerge ?? true) !== false;
                let nextText: string | null = null;
                let nextPairedCode: string | undefined;
                if (options.write !== false && resolvedAutoMerge && res.written) {
                    try {
                        nextText = await readFileWithRetry(item.target.fullPath);
                        const rawObj = JSON.parse(nextText) as { codeFile?: unknown };
                        if (typeof rawObj.codeFile === 'string' && rawObj.codeFile) {
                            const codeRel = pairedCodeRelPath(item.target.nodeId, rawObj.codeFile);
                            nextPairedCode = await readFileWithRetry(path.join(options.workspaceRoot, ...codeRel.split('/'))).catch(() => undefined);
                        }
                    } catch {
                        nextText = null;
                    }
                } else if (options.stagingDir) {
                    try {
                        nextText = await readFileWithRetry(path.join(options.stagingDir, 'nodes', `${item.target.nodeId}.json`));
                    } catch {
                        nextText = null;
                    }
                } else if (res.proposedCode !== undefined) {
                    const nextNode: SlateNode = {
                        ...item.target.node,
                        code: codeLines(res.proposedCode),
                        ...(res.proposedImports ? { imports: res.proposedImports } : {}),
                        ...(res.proposedCheck ? { check: codeLines(res.proposedCheck) } : {}),
                    };
                    nextText = serializeNode(nextNode);
                }
                if (!nextText) continue;

                const indexed = indexNode(item.target.relPath, nextText, config.language, null, { pairedCodeText: nextPairedCode });
                if (indexed.node) {
                    nodesById.set(item.target.nodeId, indexed.node);
                }
                docById.set(item.target.nodeId, indexed.document);
                sources.set(item.target.relPath, indexed.code);
                const docIdx = documents.findIndex(d => d.path === item.target.relPath);
                if (docIdx >= 0) {
                    documents[docIdx] = indexed.document;
                } else {
                    documents.push(indexed.document);
                }
                refreshedAny = true;
            }
            if (refreshedAny) {
                snapshot.revision += 1;
            }
        }
    }

    const forgedCount = results.filter(r => r.status === 'forged').length;
    const failedCount = results.filter(r => r.status === 'failed').length;
    const skippedCount = results.filter(r => r.status === 'skipped').length;
    const totalAttempts = results.reduce((sum, r) => sum + r.attempts, 0);
    const totalDurationMs = Date.now() - batchStartMs;

    const advisories: string[] = [];
    for (const item of activeTargets) {
        if (item.target.preForgeWarnings?.length) {
            advisories.push(...item.target.preForgeWarnings);
        }
        const doc = docById.get(item.target.nodeId);
        const cyc = doc?.metrics?.cyclomatic ?? 1;
        const nest = doc?.metrics?.maxNesting ?? 0;
        if (cyc >= 10 || nest >= 4) {
            advisories.push(
                `Target "${item.target.nodeId}" has high complexity (cyclomatic=${cyc}, maxNesting=${nest}); consider decomposing before forging.`,
            );
        }
    }
    const touchedOwners = new Set<string>();
    for (const item of activeTargets) {
        if (item.target.node.classOwner) touchedOwners.add(item.target.node.classOwner);
    }
    if (touchedOwners.size > 0) {
        const cohesion = computeClassCohesion(documents);
        for (const ownerId of [...touchedOwners].sort()) {
            const cls = cohesion[ownerId];
            if (cls?.advisory) advisories.push(cls.advisory);
        }
    }

    return {
        ok: failedCount === 0,
        provider: llm.provider,
        endpoint: llm.endpoint,
        model: llm.model,
        hasApiKey: llm.hasApiKey,
        concurrency,
        workers: pool.workers.length,
        waves: waves.length,
        total: results.length,
        forgedCount,
        failedCount,
        skippedCount,
        totalAttempts,
        totalDurationMs,
        results,
        ...(advisories.length > 0 ? { advisories } : {}),
    };
}
