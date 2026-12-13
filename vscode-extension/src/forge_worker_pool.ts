/**
 * Multi-endpoint forge worker pool (#80).
 *
 * Routes micro-packets across one or more LLM endpoints/models with per-worker concurrency,
 * deterministic least-busy scheduling (Slate-forged `selectNextWorker` / `nextWorkerCooldownMs`),
 * bounded failover on 429/timeout/transport errors, and per-worker trust & credential enforcement.
 */
import {
    nextWorkerCooldownMs,
    selectNextWorker,
    type WorkerSlot,
} from './generated/forge_pool_core';
import { PacketError } from './generation';
import {
    evaluateProjectCredentialAccess,
    LlamaTransportError,
    resolveLlmConfig,
    validateLlmEndpointUrl,
    type LlmConfigInput,
    type ResolvedLlmConfig,
} from './llama_transport';
import type { SlateLlmConfig, SlateLlmWorkerConfig } from './slate_model';

export interface ResolvedForgeWorker {
    id: string;
    weight: number;
    config: ResolvedLlmConfig;
}

export interface ResolveWorkerPoolInput {
    projectLlm?: SlateLlmConfig;
    override?: LlmConfigInput;
    fallback?: LlmConfigInput;
    env?: Readonly<Record<string, string | undefined>>;
    isTrusted: boolean;
    approvedCredentialPairings?: ReadonlySet<string> | readonly string[];
}

export interface WorkerExecutionResult<T> {
    value: T;
    workerId: string;
    model: string;
    provider: string;
    endpoint: string;
}

export interface ForgeWorkerPoolOptions {
    now?: () => number;
    cooldownBaseMs?: number;
    cooldownMaxMs?: number;
    maxFailovers?: number;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const DEFAULT_COOLDOWN_BASE_MS = 1000;
const DEFAULT_COOLDOWN_MAX_MS = 15_000;
const MAX_POOL_CONCURRENCY = 32;

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
        return Promise.reject(new LlamaTransportError('Generation cancelled.'));
    }
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            reject(new LlamaTransportError('Generation cancelled.'));
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

/** Classify whether an error should trigger worker cooldown & failover to another worker. */
export function classifyWorkerFailure(error: unknown): 'rate_limit' | 'timeout' | 'transport' | null {
    const msg = error instanceof Error ? error.message : String(error ?? '');
    if (/cancelled|aborted/i.test(msg)) return null;
    if (/HTTP 401|HTTP 403|Unauthorized|Forbidden/i.test(msg)) return null;
    if (/HTTP 429|rate limit/i.test(msg)) return 'rate_limit';
    if (/timed out|timeout|ETIMEDOUT/i.test(msg)) return 'timeout';
    if (
        error instanceof LlamaTransportError
        || /HTTP 5\d\d|Could not reach|ECONNREFUSED|ECONNRESET|disconnected|empty stream|fetch failed/i.test(msg)
    ) {
        return 'transport';
    }
    return null;
}

function workerToProjectLlm(worker: SlateLlmWorkerConfig, parent?: SlateLlmConfig): SlateLlmConfig {
    return {
        ...(worker.provider ? { provider: worker.provider } : {}),
        endpoint: worker.endpoint,
        ...(worker.model ? { model: worker.model } : {}),
        ...(worker.apiKeyEnv ? { apiKeyEnv: worker.apiKeyEnv } : {}),
        ...(worker.concurrency !== undefined ? { concurrency: worker.concurrency } : {}),
        timeoutSeconds: worker.timeoutSeconds ?? parent?.timeoutSeconds,
        outputTokens: worker.outputTokens ?? parent?.outputTokens,
        contextWindow: worker.contextWindow ?? parent?.contextWindow,
        inputBudgetTokens: worker.inputBudgetTokens ?? parent?.inputBudgetTokens,
    };
}

export interface WorkerAccessRequirement {
    id: string;
    endpoint: string;
    apiKeyEnv?: string;
    pairingKey: string;
    reason?: string;
}

/**
 * Inspect configured `llm.workers` (or single `llm`) and return any workers whose
 * project credential pairing requires explicit user approval before dispatch (#80).
 */
export function listUnapprovedWorkerPairings(input: ResolveWorkerPoolInput): WorkerAccessRequirement[] {
    const overrideDirectsEndpoint = Boolean(input.override?.endpoint?.trim() || input.override?.provider);
    const configuredWorkers = !overrideDirectsEndpoint && input.projectLlm?.workers?.length
        ? input.projectLlm.workers
        : null;
    if (!configuredWorkers) return [];

    const needed: WorkerAccessRequirement[] = [];
    const seenKeys = new Set<string>();
    for (const entry of configuredWorkers) {
        const workerProjectLlm = workerToProjectLlm(entry, input.projectLlm);
        const resolved = resolveLlmConfig(workerProjectLlm, input.fallback, input.env, input.override);
        validateLlmEndpointUrl(resolved.endpoint);
        const access = evaluateProjectCredentialAccess({
            projectLlm: workerProjectLlm,
            override: input.override,
            fallback: input.fallback,
            resolved,
            isTrusted: input.isTrusted,
            approvedPairings: input.approvedCredentialPairings,
        });
        if (!access.allowRequest) {
            throw new Error(`Worker "${entry.id}": ${access.reason ?? 'Workspace is not trusted; refusing request to configured LLM endpoint.'}`);
        }
        if (access.requiresApproval && !access.allowCredential && access.pairingKey && !seenKeys.has(access.pairingKey)) {
            seenKeys.add(access.pairingKey);
            needed.push({
                id: entry.id,
                endpoint: resolved.endpoint,
                apiKeyEnv: resolved.apiKeyEnv,
                pairingKey: access.pairingKey,
                reason: access.reason,
            });
        }
    }
    return needed;
}

/**
 * Resolve `slate.json` `llm.workers` (or wrap a single `llm` config into a 1-worker pool)
 * and enforce endpoint URL safety + workspace trust / credential pairing checks per worker.
 */
export function resolveWorkerPool(input: ResolveWorkerPoolInput): ResolvedForgeWorker[] {
    const overrideDirectsEndpoint = Boolean(input.override?.endpoint?.trim() || input.override?.provider);
    const configuredWorkers = !overrideDirectsEndpoint && input.projectLlm?.workers?.length
        ? input.projectLlm.workers
        : null;

    if (!configuredWorkers) {
        const resolved = resolveLlmConfig(input.projectLlm, input.fallback, input.env, input.override);
        validateLlmEndpointUrl(resolved.endpoint);
        const access = evaluateProjectCredentialAccess({
            projectLlm: input.projectLlm,
            override: input.override,
            fallback: input.fallback,
            resolved,
            isTrusted: input.isTrusted,
            approvedPairings: input.approvedCredentialPairings,
        });
        if (!access.allowRequest) {
            throw new Error(access.reason ?? 'Workspace is not trusted; refusing request to configured LLM endpoint.');
        }
        if (access.requiresApproval && !access.allowCredential) {
            throw new Error(access.reason ?? 'Explicit user approval required before sending credentials to configured LLM endpoint.');
        }
        return [{ id: 'default', weight: 1, config: resolved }];
    }

    const workers: ResolvedForgeWorker[] = [];
    for (const entry of configuredWorkers) {
        const workerProjectLlm = workerToProjectLlm(entry, input.projectLlm);
        const resolved = resolveLlmConfig(workerProjectLlm, input.fallback, input.env, input.override);
        try {
            validateLlmEndpointUrl(resolved.endpoint);
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            throw new Error(`Worker "${entry.id}": ${detail}`);
        }
        const access = evaluateProjectCredentialAccess({
            projectLlm: workerProjectLlm,
            override: input.override,
            fallback: input.fallback,
            resolved,
            isTrusted: input.isTrusted,
            approvedPairings: input.approvedCredentialPairings,
        });
        if (!access.allowRequest) {
            throw new Error(`Worker "${entry.id}": ${access.reason ?? 'Workspace is not trusted; refusing request to configured LLM endpoint.'}`);
        }
        if (access.requiresApproval && !access.allowCredential) {
            throw new Error(`Worker "${entry.id}": ${access.reason ?? 'Explicit user approval required before sending credentials to configured LLM endpoint.'}`);
        }
        const weight = typeof entry.weight === 'number' && Number.isFinite(entry.weight)
            ? Math.max(1, Math.min(16, Math.trunc(entry.weight)))
            : 1;
        workers.push({ id: entry.id, weight, config: resolved });
    }
    return workers;
}

/**
 * Deterministic multi-worker scheduler with per-worker concurrency, cooldown backoff, and failover.
 */
export class ForgeWorkerPool {
    readonly workers: readonly ResolvedForgeWorker[];
    private readonly workerById: Map<string, ResolvedForgeWorker>;
    private readonly slots: WorkerSlot[];
    private readonly consecutiveFailures = new Map<string, number>();
    private readonly waiters: Array<() => void> = [];
    private readonly now: () => number;
    private readonly cooldownBaseMs: number;
    private readonly cooldownMaxMs: number;
    private readonly maxFailovers: number;
    private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

    constructor(workers: readonly ResolvedForgeWorker[], options: ForgeWorkerPoolOptions = {}) {
        if (!workers.length) throw new Error('ForgeWorkerPool requires at least one worker.');
        this.workers = [...workers];
        this.workerById = new Map(workers.map(w => [w.id, w]));
        this.slots = workers.map(w => ({
            id: w.id,
            concurrency: Math.max(1, w.config.concurrency),
            weight: Math.max(1, w.weight),
            inFlight: 0,
            cooldownUntilMs: 0,
        }));
        this.now = options.now ?? (() => Date.now());
        this.cooldownBaseMs = options.cooldownBaseMs ?? DEFAULT_COOLDOWN_BASE_MS;
        this.cooldownMaxMs = options.cooldownMaxMs ?? DEFAULT_COOLDOWN_MAX_MS;
        this.maxFailovers = options.maxFailovers ?? Math.min(Math.max(0, workers.length - 1), 3);
        this.sleep = options.sleep ?? defaultSleep;
    }

    /** Combined concurrency across all workers (clamped 1..32). */
    get totalConcurrency(): number {
        const sum = this.slots.reduce((acc, s) => acc + s.concurrency, 0);
        return Math.max(1, Math.min(MAX_POOL_CONCURRENCY, sum));
    }

    /** Primary worker (used for summary metadata when a batch runs across the pool). */
    get primary(): ResolvedForgeWorker {
        return this.workers[0];
    }

    /** Current slot snapshots (for diagnostics & tests). */
    snapshotSlots(): WorkerSlot[] {
        return this.slots.map(s => ({ ...s }));
    }

    private wakeWaiters(): void {
        while (this.waiters.length > 0) {
            const wake = this.waiters.shift();
            wake?.();
        }
    }

    private waitForSlotChange(signal?: AbortSignal, timeoutMs?: number): Promise<void> {
        if (signal?.aborted) {
            return Promise.reject(new LlamaTransportError('Generation cancelled.'));
        }
        return new Promise((resolve, reject) => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const cleanup = () => {
                if (timer) clearTimeout(timer);
                signal?.removeEventListener('abort', onAbort);
                const idx = this.waiters.indexOf(onWake);
                if (idx >= 0) this.waiters.splice(idx, 1);
            };
            const onWake = () => {
                cleanup();
                resolve();
            };
            const onAbort = () => {
                cleanup();
                reject(new LlamaTransportError('Generation cancelled.'));
            };
            this.waiters.push(onWake);
            signal?.addEventListener('abort', onAbort, { once: true });
            if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
                timer = setTimeout(onWake, timeoutMs);
            }
        });
    }

    private async acquire(excludeIds: string[], signal?: AbortSignal): Promise<ResolvedForgeWorker | null> {
        while (true) {
            if (signal?.aborted) throw new LlamaTransportError('Generation cancelled.');
            const nowMs = this.now();
            const pickedId = selectNextWorker(this.slots, nowMs, excludeIds);
            if (pickedId) {
                const slot = this.slots.find(s => s.id === pickedId)!;
                slot.inFlight += 1;
                return this.workerById.get(pickedId)!;
            }
            const remaining = this.slots.filter(s => !excludeIds.includes(s.id) && s.concurrency >= 1);
            if (remaining.length === 0) return null;

            const hasBusy = remaining.some(s => s.inFlight >= s.concurrency && s.cooldownUntilMs <= nowMs);
            const soonestCooldown = remaining
                .filter(s => s.cooldownUntilMs > nowMs)
                .reduce((min, s) => Math.min(min, s.cooldownUntilMs - nowMs), Number.POSITIVE_INFINITY);

            if (hasBusy) {
                await this.waitForSlotChange(signal, Number.isFinite(soonestCooldown) ? Math.max(1, soonestCooldown) : undefined);
            } else if (Number.isFinite(soonestCooldown)) {
                await this.sleep(Math.max(1, soonestCooldown), signal);
            } else {
                return null;
            }
        }
    }

    private release(workerId: string): void {
        const slot = this.slots.find(s => s.id === workerId);
        if (slot && slot.inFlight > 0) {
            slot.inFlight -= 1;
        }
        this.wakeWaiters();
    }

    /**
     * Acquire the least-busy eligible worker, run `fn`, and on 429/timeout/transport error
     * cool down that worker and fail over to a different worker up to `maxFailovers` times.
     */
    async execute<T>(
        fn: (worker: ResolvedForgeWorker) => Promise<T>,
        options: { signal?: AbortSignal; maxFailovers?: number } = {},
    ): Promise<WorkerExecutionResult<T>> {
        const excluded: string[] = [];
        const maxAttempts = 1 + Math.max(0, options.maxFailovers ?? this.maxFailovers);
        let lastError: unknown;

        for (let attempt = 0; attempt < maxAttempts; attempt++) {
            const worker = await this.acquire(excluded, options.signal);
            if (!worker) break;
            try {
                const value = await fn(worker);
                this.consecutiveFailures.set(worker.id, 0);
                return {
                    value,
                    workerId: worker.id,
                    model: worker.config.model,
                    provider: worker.config.provider,
                    endpoint: worker.config.endpoint,
                };
            } catch (error) {
                lastError = error;
                // If a packet exceeds a specific worker's inputBudgetTokens, try another worker
                // with a larger budget without cooling down this worker for smaller packets.
                if (
                    error instanceof PacketError
                    && (error.message.includes('micro-packet budget') || error.message.includes('input budget'))
                ) {
                    excluded.push(worker.id);
                    if (excluded.length >= this.workers.length) {
                        throw error;
                    }
                    // Budget mismatch is a per-worker capability mismatch, not a transport failure;
                    // do not burn failover attempts so larger-budget workers can still be tried.
                    attempt -= 1;
                    continue;
                }
                const failureKind = classifyWorkerFailure(error);
                if (!failureKind || options.signal?.aborted) {
                    throw error;
                }
                const nextFailures = (this.consecutiveFailures.get(worker.id) ?? 0) + 1;
                this.consecutiveFailures.set(worker.id, nextFailures);
                const cooldown = nextWorkerCooldownMs(failureKind, nextFailures, this.cooldownBaseMs, this.cooldownMaxMs);
                const slot = this.slots.find(s => s.id === worker.id);
                if (slot && cooldown > 0) {
                    slot.cooldownUntilMs = Math.max(slot.cooldownUntilMs, this.now() + cooldown);
                }
                excluded.push(worker.id);
                if (excluded.length >= this.workers.length) {
                    throw error;
                }
            } finally {
                this.release(worker.id);
            }
        }

        throw lastError ?? new Error('No eligible forge workers available.');
    }
}
