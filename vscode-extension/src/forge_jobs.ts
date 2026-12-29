/**
 * Async forge job manager with per-job staging overlay and fingerprint-checked auto-merge (#81).
 *
 * Each submitted job gets an isolated staging directory under `<root>/.slate/staging/<jobId>/`,
 * writes verified candidates there before auto-merging into `slate/nodes/`, and persists a
 * `job.json` manifest for crash/restart recovery. Uses Slate-forged `computeJobStatus` and
 * `checkMergeFingerprint` from `generated/forge_pool_core.ts`.
 */
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { writeFileAtomic } from './atomic_fs';

import {
    batchForgeWorkspace,
    compactBatchForgeResult,
    compactFailureReason,
    isAutoForgeCandidate,
    validateBatchForgeOptions,
    type BatchForgeNodeResult,
    type BatchForgeOptions,
    type BatchForgeResult,
    type ForgeNodeLifecycleState,
} from './batch_forge';
import { ForgeWorkerPool, resolveWorkerPool } from './forge_worker_pool';
import { computeJobStatus } from './generated/forge_pool_core';
import { pairedCodeRelPath } from './node_storage';
import { isPathInsideBase } from './path_safety';
import {
    assertSafeNodeId,
    CONFIG_PATH,
    indexNode,
    nodeIdForPath,
    NODES_DIR,
    parseConfig,
} from './slate_folder';

export const STAGING_DIR_RELATIVE = path.join('.slate', 'staging');
export const DEFAULT_MAX_ACTIVE_JOBS = 4;
export const DEFAULT_MAX_RETAINED_JOBS = 64;
const JOB_ID_PATTERN = /^[A-Za-z0-9_-]{4,64}$/;
const JOB_MANIFEST_FILENAME = 'job.json';

export interface ForgeJobManagerOptions {
    /** Maximum concurrently active (queued/running) forge jobs (default 4). */
    maxActiveJobs?: number;
    /** Maximum finished job records kept in memory before pruning (default 64). */
    maxRetainedJobs?: number;
}

export type ForgeJobOverallStatus = 'queued' | 'running' | 'completed' | 'partial' | 'failed' | 'cancelled';

export interface ForgeJobNodeEntry {
    nodeId: string;
    state: ForgeNodeLifecycleState;
    attempts: number;
    workerId?: string;
    model?: string;
    reason?: string;
    written?: boolean;
    mergeState?: 'merged' | 'conflict' | 'missing' | 'staged';
}

export interface ForgeJobManifest {
    jobId: string;
    status: ForgeJobOverallStatus;
    createdAt: string;
    updatedAt: string;
    finishedAt?: string;
    autoMerge: boolean;
    nodes: Record<string, ForgeJobNodeEntry>;
    error?: string;
    persistError?: string;
    result?: BatchForgeResult;
}

export interface SubmitForgeJobOptions extends Omit<BatchForgeOptions, 'workspaceRoot' | 'stagingDir' | 'onNodeState' | 'signal'> {
    /** Auto-merge passing staged nodes into `slate/nodes/` (default true). */
    autoMerge?: boolean;
}

export interface ForgeJobSubmitResponse {
    ok: true;
    jobId: string;
    status: ForgeJobOverallStatus;
    total: number;
    nodes: string[];
    workers: number;
    concurrency: number;
}

export interface ForgeJobStatusResponse {
    ok: boolean;
    jobId: string;
    status: ForgeJobOverallStatus;
    done: boolean;
    createdAt: string;
    updatedAt: string;
    finishedAt?: string;
    total: number;
    counts: Record<ForgeNodeLifecycleState, number>;
    nodes: ForgeJobNodeEntry[];
    error?: string;
    persistError?: string;
}

interface ActiveJobRecord {
    manifest: ForgeJobManifest;
    stagingDir: string;
    controller: AbortController;
    promise: Promise<BatchForgeResult | null>;
    writeQueue: Promise<void>;
    completed: boolean;
}

function checkSafeDir(realRoot: string, dir: string): 'missing' | 'ok' | string {
    let stat: fs.Stats;
    try {
        stat = fs.lstatSync(dir);
    } catch {
        return 'missing';
    }
    if (stat.isSymbolicLink()) return `refusing symlinked ${path.relative(realRoot, dir) || dir}`;
    if (!stat.isDirectory()) return `${path.relative(realRoot, dir)} is not a directory`;
    try {
        const real = fs.realpathSync(dir);
        if (!isPathInsideBase(realRoot, real, false)) {
            return `${path.relative(realRoot, dir)} resolves outside the workspace`;
        }
    } catch {
        return `cannot resolve ${path.relative(realRoot, dir)}`;
    }
    return 'ok';
}

/**
 * Resolve `<root>/.slate/staging/<jobId>` safely, refusing symlinks or workspace escapes.
 */
export function resolveSafeStagingDir(
    workspaceRoot: string,
    jobId: string,
    create: boolean,
): { stagingRoot: string; jobDir: string } | { error: string } | null {
    if (!JOB_ID_PATTERN.test(jobId)) {
        return { error: `Invalid forge jobId "${jobId}".` };
    }
    let realRoot: string;
    try {
        realRoot = fs.realpathSync(path.resolve(workspaceRoot));
    } catch {
        return { error: 'Forge staging: workspace root does not exist.' };
    }
    const slateDir = path.join(realRoot, '.slate');
    const stagingRoot = path.join(realRoot, STAGING_DIR_RELATIVE);
    const jobDir = path.join(stagingRoot, jobId);
    for (const dir of [slateDir, stagingRoot, jobDir]) {
        let state = checkSafeDir(realRoot, dir);
        if (state === 'missing') {
            if (!create) return null;
            try {
                fs.mkdirSync(dir, { mode: 0o700 });
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
                    return { error: `Forge staging: cannot create ${path.relative(realRoot, dir)}.` };
                }
            }
            state = checkSafeDir(realRoot, dir);
            if (state === 'ok' && dir === stagingRoot) {
                try {
                    fs.writeFileSync(path.join(stagingRoot, '.gitignore'), '*\n', { flag: 'wx', mode: 0o600 });
                } catch {
                    // Already present.
                }
            }
        }
        if (state !== 'ok') return { error: `Forge staging: ${state}.` };
    }
    return { stagingRoot, jobDir };
}

async function discoverCandidateStubIds(
    workspaceRoot: string,
    defaultLanguage: string,
    requestedIds?: string[],
    overwrite?: boolean,
): Promise<string[]> {
    if (Array.isArray(requestedIds) && requestedIds.length > 0) {
        const dedup = Array.from(new Set(requestedIds.map(id => id.trim()).filter(Boolean)));
        for (const id of dedup) assertSafeNodeId(id);
        return dedup;
    }
    const nodesRoot = path.join(workspaceRoot, ...NODES_DIR.split('/'));
    if (!fs.existsSync(nodesRoot)) return [];
    const ids: string[] = [];
    const walk = async (dir: string): Promise<void> => {
        const entries = await fs.promises.readdir(dir, { withFileTypes: true });
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                await walk(full);
            } else if (entry.isFile() && entry.name.endsWith('.json')) {
                const rel = path.relative(workspaceRoot, full).replace(/\\/g, '/');
                const nodeId = nodeIdForPath(rel);
                if (!nodeId) continue;
                try {
                    const text = await fs.promises.readFile(full, 'utf8');
                    let pairedCodeText: string | undefined;
                    try {
                        const rawObj = JSON.parse(text) as { codeFile?: unknown };
                        if (typeof rawObj.codeFile === 'string' && rawObj.codeFile) {
                            const codeRel = pairedCodeRelPath(nodeId, rawObj.codeFile);
                            pairedCodeText = await fs.promises.readFile(path.join(workspaceRoot, ...codeRel.split('/')), 'utf8').catch(() => undefined);
                        }
                    } catch {
                        // Handled by indexNode
                    }
                    const indexed = indexNode(rel, text, defaultLanguage, null, { pairedCodeText });
                    if (!indexed.node) continue;
                    if (!isAutoForgeCandidate(indexed.node, indexed.document, nodeId, defaultLanguage, overwrite)) {
                        continue;
                    }
                    ids.push(nodeId);
                } catch {
                    // Unreadable nodes are handled during batchForgeWorkspace.
                }
            }
        }
    };
    await walk(nodesRoot);
    return ids;
}

function emptyCounts(): Record<ForgeNodeLifecycleState, number> {
    return {
        queued: 0,
        forging: 0,
        verifying: 0,
        passed: 0,
        failed: 0,
        merged: 0,
        conflict: 0,
        cancelled: 0,
        skipped: 0,
    };
}

function buildStatusView(manifest: ForgeJobManifest, inFlight = false): ForgeJobStatusResponse {
    const entries = Object.values(manifest.nodes).sort((a, b) => a.nodeId.localeCompare(b.nodeId));
    const counts = emptyCounts();
    for (const entry of entries) {
        counts[entry.state] = (counts[entry.state] ?? 0) + 1;
    }
    let status = computeJobStatus(entries.map(e => e.state));
    if (inFlight && status !== 'queued' && status !== 'running') {
        status = 'running';
    }
    const done = !inFlight && status !== 'queued' && status !== 'running';
    return {
        ok: status !== 'failed' && !manifest.error && !manifest.persistError,
        jobId: manifest.jobId,
        status,
        done,
        createdAt: manifest.createdAt,
        updatedAt: manifest.updatedAt,
        ...(manifest.finishedAt ? { finishedAt: manifest.finishedAt } : {}),
        total: entries.length,
        counts,
        nodes: entries,
        ...(manifest.error ? { error: manifest.error } : {}),
        ...(manifest.persistError ? { persistError: manifest.persistError } : {}),
    };
}

/**
 * Manages asynchronous forge jobs, per-job staging overlays, crash recovery, and cancellation (#81).
 */
export class ForgeJobManager {
    readonly workspaceRoot: string;
    readonly maxActiveJobs: number;
    readonly maxRetainedJobs: number;
    private readonly jobs = new Map<string, ActiveJobRecord>();

    constructor(workspaceRoot: string, options: ForgeJobManagerOptions = {}) {
        this.workspaceRoot = path.resolve(workspaceRoot);
        this.maxActiveJobs = typeof options.maxActiveJobs === 'number' && Number.isFinite(options.maxActiveJobs) && options.maxActiveJobs >= 1
            ? Math.trunc(options.maxActiveJobs)
            : DEFAULT_MAX_ACTIVE_JOBS;
        this.maxRetainedJobs = typeof options.maxRetainedJobs === 'number' && Number.isFinite(options.maxRetainedJobs) && options.maxRetainedJobs >= 1
            ? Math.trunc(options.maxRetainedJobs)
            : DEFAULT_MAX_RETAINED_JOBS;
    }

    private countActiveJobs(): number {
        let active = 0;
        for (const record of this.jobs.values()) {
            if (!record.completed) active += 1;
        }
        return active;
    }

    private pruneCompletedJobs(): void {
        if (this.jobs.size <= this.maxRetainedJobs) return;
        // First prune completed jobs whose manifest was safely persisted to disk.
        for (const [id, record] of this.jobs) {
            if (this.jobs.size <= this.maxRetainedJobs) break;
            if (record.completed && !record.manifest.persistError) {
                this.jobs.delete(id);
            }
        }
        // Keep failed-save records recoverable in memory up to a hard 2x safety cap.
        const hardCap = this.maxRetainedJobs * 2;
        if (this.jobs.size <= hardCap) return;
        for (const [id, record] of this.jobs) {
            if (this.jobs.size <= hardCap) break;
            if (record.completed) {
                this.jobs.delete(id);
            }
        }
    }

    private persistManifest(record: ActiveJobRecord): void {
        const manifestPath = path.join(record.stagingDir, JOB_MANIFEST_FILENAME);
        const payload = JSON.stringify(record.manifest, null, 2);
        record.writeQueue = record.writeQueue
            .then(async () => {
                if (!fs.existsSync(record.stagingDir)) return;
                await writeFileAtomic(manifestPath, payload);
                record.manifest.persistError = undefined;
            })
            .catch(error => {
                const detail = error instanceof Error ? error.message : String(error);
                record.manifest.persistError = compactFailureReason(`Failed to persist job manifest: ${detail}`);
            });
    }

    private readPersistedManifest(jobId: string): ForgeJobManifest | null {
        const resolved = resolveSafeStagingDir(this.workspaceRoot, jobId, false);
        if (!resolved || 'error' in resolved) return null;
        const manifestPath = path.join(resolved.jobDir, JOB_MANIFEST_FILENAME);
        try {
            const raw = fs.readFileSync(manifestPath, 'utf8');
            const parsed = JSON.parse(raw) as ForgeJobManifest;
            if (!parsed || typeof parsed !== 'object' || parsed.jobId !== jobId || !parsed.nodes) {
                return null;
            }
            // Any non-terminal nodes persisted from a previous process were interrupted by a restart.
            for (const entry of Object.values(parsed.nodes)) {
                if (entry.state === 'queued' || entry.state === 'forging' || entry.state === 'verifying') {
                    entry.state = 'cancelled';
                    entry.reason = entry.reason ?? 'Interrupted by server restart.';
                }
            }
            parsed.status = computeJobStatus(Object.values(parsed.nodes).map(e => e.state));
            return parsed;
        } catch {
            return null;
        }
    }

    /**
     * Submit an asynchronous forge job. Returns immediately with `jobId` while workers
     * forge into `.slate/staging/<jobId>/nodes/` and auto-merge verified nodes.
     */
    async submit(options: SubmitForgeJobOptions = {}): Promise<ForgeJobSubmitResponse> {
        const activeCount = this.countActiveJobs();
        if (activeCount >= this.maxActiveJobs) {
            throw new Error(`Too many active forge jobs (${activeCount}/${this.maxActiveJobs}); wait for running jobs to finish or cancel them first.`);
        }
        const configPath = path.join(this.workspaceRoot, ...CONFIG_PATH.split('/'));
        let configText: string;
        try {
            configText = await fs.promises.readFile(configPath, 'utf8');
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
        if (options.verify !== false && !trusted) {
            throw new Error('Workspace is not trusted; refusing to run forge job verification in an untrusted workspace.');
        }
        validateBatchForgeOptions(options);

        const targetIds = await discoverCandidateStubIds(
            this.workspaceRoot,
            config.language,
            options.nodeIds,
            options.overwrite,
        );

        const jobId = `job_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`;
        const staging = resolveSafeStagingDir(this.workspaceRoot, jobId, true);
        if (!staging || 'error' in staging) {
            throw new Error(staging?.error ?? 'Could not initialize forge staging directory.');
        }

        const nowIso = new Date().toISOString();
        const nodes: Record<string, ForgeJobNodeEntry> = {};
        for (const id of targetIds) {
            nodes[id] = { nodeId: id, state: 'queued', attempts: 0 };
        }
        const autoMerge = options.autoMerge ?? config.forge?.policy?.autoMerge ?? true;
        const manifest: ForgeJobManifest = {
            jobId,
            status: computeJobStatus(targetIds.map(() => 'queued')),
            createdAt: nowIso,
            updatedAt: nowIso,
            autoMerge,
            nodes,
        };
        const controller = new AbortController();
        const record: ActiveJobRecord = {
            manifest,
            stagingDir: staging.jobDir,
            controller,
            promise: Promise.resolve(null),
            writeQueue: Promise.resolve(),
            completed: false,
        };
        this.jobs.set(jobId, record);
        this.pruneCompletedJobs();
        this.persistManifest(record);

        const runJob = async (): Promise<BatchForgeResult | null> => {
            try {
                const result = await batchForgeWorkspace({
                    ...options,
                    workspaceRoot: this.workspaceRoot,
                    nodeIds: targetIds.length > 0 ? targetIds : options.nodeIds,
                    allStubs: targetIds.length === 0 ? options.allStubs : false,
                    pool,
                    stagingDir: staging.jobDir,
                    autoMerge,
                    signal: controller.signal,
                    onNodeState: (nodeId, state, detail) => {
                        const existing = record.manifest.nodes[nodeId] ?? { nodeId, state: 'queued', attempts: 0 };
                        record.manifest.nodes[nodeId] = {
                            ...existing,
                            state,
                            attempts: detail?.attempts ?? existing.attempts,
                            ...(detail?.workerId ? { workerId: detail.workerId } : {}),
                            ...(detail?.model ? { model: detail.model } : {}),
                            ...(detail?.reason ? { reason: compactFailureReason(detail.reason) } : {}),
                            ...(detail?.mergeState ? { mergeState: detail.mergeState } : {}),
                        };
                        record.manifest.updatedAt = new Date().toISOString();
                        record.manifest.status = computeJobStatus(Object.values(record.manifest.nodes).map(n => n.state));
                        this.persistManifest(record);
                    },
                });
                // Reconcile final results into manifest entries (handles skipped/failed/conflict/merged).
                for (const item of result.results) {
                    const entry = record.manifest.nodes[item.nodeId] ?? { nodeId: item.nodeId, state: 'queued', attempts: 0 };
                    const finalState = this.finalStateFor(item, controller.signal.aborted);
                    record.manifest.nodes[item.nodeId] = {
                        ...entry,
                        state: finalState,
                        attempts: item.attempts,
                        written: item.written,
                        ...(item.workerId ? { workerId: item.workerId } : {}),
                        ...(item.model ? { model: item.model } : {}),
                        ...(item.mergeState ? { mergeState: item.mergeState } : {}),
                        ...(item.reason ? { reason: compactFailureReason(item.reason) } : {}),
                    };
                }
                for (const entry of Object.values(record.manifest.nodes)) {
                    if (entry.state === 'queued' || entry.state === 'forging' || entry.state === 'verifying') {
                        entry.state = controller.signal.aborted ? 'cancelled' : 'skipped';
                    }
                }
                record.manifest.result = result;
                record.manifest.updatedAt = new Date().toISOString();
                record.manifest.finishedAt = record.manifest.updatedAt;
                record.manifest.status = computeJobStatus(Object.values(record.manifest.nodes).map(n => n.state));
                this.persistManifest(record);
                await record.writeQueue;
                // Clean up staged node payloads after merge/cancel (keep job.json for result inspection).
                if (autoMerge || controller.signal.aborted) {
                    await fs.promises.rm(path.join(staging.jobDir, 'nodes'), { recursive: true, force: true }).catch(() => undefined);
                }
                return result;
            } catch (error) {
                const msg = error instanceof Error ? error.message : String(error);
                record.manifest.error = compactFailureReason(msg);
                for (const entry of Object.values(record.manifest.nodes)) {
                    if (entry.state === 'queued' || entry.state === 'forging' || entry.state === 'verifying') {
                        entry.state = controller.signal.aborted ? 'cancelled' : 'failed';
                        entry.reason = entry.reason ?? record.manifest.error;
                    }
                }
                record.manifest.updatedAt = new Date().toISOString();
                record.manifest.finishedAt = record.manifest.updatedAt;
                record.manifest.status = computeJobStatus(Object.values(record.manifest.nodes).map(n => n.state));
                this.persistManifest(record);
                await record.writeQueue;
                await fs.promises.rm(path.join(staging.jobDir, 'nodes'), { recursive: true, force: true }).catch(() => undefined);
                return null;
            } finally {
                record.completed = true;
                this.pruneCompletedJobs();
            }
        };

        record.promise = runJob();

        return {
            ok: true,
            jobId,
            status: manifest.status,
            total: targetIds.length,
            nodes: targetIds,
            workers: pool.workers.length,
            concurrency: options.concurrency ?? pool.totalConcurrency,
        };
    }

    private finalStateFor(item: BatchForgeNodeResult, aborted: boolean): ForgeNodeLifecycleState {
        if (item.mergeState === 'merged') return 'merged';
        if (item.mergeState === 'conflict' || item.mergeState === 'missing') return 'conflict';
        if (item.status === 'forged') return item.written ? 'merged' : 'passed';
        if (item.status === 'skipped') return 'skipped';
        if (aborted && /cancel/i.test(item.reason ?? '')) return 'cancelled';
        return 'failed';
    }

    /** Current per-node status for an active or persisted job. */
    status(jobId: string): ForgeJobStatusResponse {
        const active = this.jobs.get(jobId);
        if (active) return buildStatusView(active.manifest, !active.completed);
        const persisted = this.readPersistedManifest(jobId);
        if (persisted) return buildStatusView(persisted, false);
        throw new Error(`Unknown forge job "${jobId}".`);
    }

    /** Compact or verbose results for a job (or in-progress status if still running). */
    results(jobId: string, options: { verbose?: boolean } = {}): Record<string, unknown> {
        const active = this.jobs.get(jobId);
        const manifest = active?.manifest ?? this.readPersistedManifest(jobId);
        if (!manifest) throw new Error(`Unknown forge job "${jobId}".`);
        const view = buildStatusView(manifest, active ? !active.completed : false);
        if (!view.done) {
            return { ...view, ready: false };
        }
        if (manifest.result) {
            const payload = options.verbose === true
                ? (manifest.result as unknown as Record<string, unknown>)
                : compactBatchForgeResult(manifest.result);
            return {
                ...payload,
                jobId,
                jobStatus: view.status,
                done: true,
                ready: true,
                counts: view.counts,
                ...(view.persistError ? { persistError: view.persistError } : {}),
            };
        }
        return { ...view, ready: true };
    }

    /** Cancel an active job and clean up its staged node payloads. */
    async cancel(jobId: string): Promise<{ ok: boolean; jobId: string; status: ForgeJobOverallStatus; cancelled: boolean }> {
        const active = this.jobs.get(jobId);
        if (!active) {
            const persisted = this.readPersistedManifest(jobId);
            if (!persisted) throw new Error(`Unknown forge job "${jobId}".`);
            return { ok: true, jobId, status: persisted.status, cancelled: false };
        }
        const before = buildStatusView(active.manifest, !active.completed);
        if (before.done) {
            return { ok: true, jobId, status: before.status, cancelled: false };
        }
        active.controller.abort();
        await active.promise.catch(() => null);
        await active.writeQueue;
        const after = buildStatusView(active.manifest, !active.completed);
        return { ok: true, jobId, status: after.status, cancelled: true };
    }

    /** Wait for an active job to complete (used by blocking callers and tests). */
    async waitFor(jobId: string): Promise<BatchForgeResult | null> {
        const active = this.jobs.get(jobId);
        if (!active) {
            const persisted = this.readPersistedManifest(jobId);
            if (!persisted) throw new Error(`Unknown forge job "${jobId}".`);
            return persisted.result ?? null;
        }
        return active.promise;
    }

    /** Cancel all active jobs on shutdown. */
    dispose(): void {
        for (const record of this.jobs.values()) {
            record.controller.abort();
        }
    }
}
