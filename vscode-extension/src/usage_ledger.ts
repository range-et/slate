/**
 * Per-project token usage ledger (#84).
 *
 * Appends one JSON line per LLM request to `<root>/.slate/usage/ledger.jsonl` and aggregates
 * the ledger into a `UsageSummary`. Pure Node `fs` (no `vscode` import) so the Extension Host
 * panel and the Slate MCP server share it. Ledger content is treated as untrusted input.
 */
import * as fs from 'fs';
import * as path from 'path';

import type {
    UsageBreakdownRow,
    UsageOperation,
    UsageOutcome,
    UsageRecord,
    UsageSummary,
    UsageTotals,
} from './harness_protocol';
import type { UsageSink } from './llama_transport';
import { isPathInsideBase } from './path_safety';

export type { UsageSink };

export const USAGE_DIR_RELATIVE = path.join('.slate', 'usage');
export const USAGE_LEDGER_FILENAME = 'ledger.jsonl';
/** Lines longer than this (bytes) are refused on write and skipped on read. */
export const MAX_LEDGER_LINE_BYTES = 4096;
/** Only the tail of the ledger is read for summaries. */
export const MAX_LEDGER_READ_BYTES = 5 * 1024 * 1024;
export const DEFAULT_RECENT_LIMIT = 20;
export const DEFAULT_NODE_LIMIT = 10;
const MAX_RECENT_LIMIT = 200;
const MAX_NODE_LIMIT = 100;
const MAX_MODEL_ROWS = 50;
const MAX_TOKENS_PER_FIELD = 1e9;
const MAX_DURATION_MS = 7 * 24 * 3600 * 1000;

const OPERATIONS: readonly UsageOperation[] = ['forge', 'generate', 'revision', 'describe', 'review'];
const OUTCOMES: readonly UsageOutcome[] = ['ok', 'truncated', 'error', 'cancelled'];
const STRING_LIMITS = { provider: 64, model: 200, host: 255, nodeId: 300 } as const;

function clampString(value: unknown, max: number): string | undefined {
    if (typeof value !== 'string') return undefined;
    const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
    return cleaned.slice(0, max);
}

function count(value: unknown): number | undefined {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
    return Math.min(MAX_TOKENS_PER_FIELD, Math.round(value));
}

/**
 * Validate and normalize an untrusted record. Returns null when required fields are missing or
 * of the wrong type; strings are clamped and optional invalid fields dropped.
 */
export function sanitizeUsageRecord(value: unknown): UsageRecord | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const v = value as Record<string, unknown>;
    if (typeof v.ts !== 'string' || v.ts.length > 40) return null;
    const time = Date.parse(v.ts);
    if (!Number.isFinite(time)) return null;
    if (!OPERATIONS.includes(v.operation as UsageOperation)) return null;
    if (!OUTCOMES.includes(v.outcome as UsageOutcome)) return null;
    const provider = clampString(v.provider, STRING_LIMITS.provider);
    const model = clampString(v.model, STRING_LIMITS.model);
    const host = clampString(v.host, STRING_LIMITS.host);
    if (provider === undefined || model === undefined || host === undefined) return null;
    const promptTokens = count(v.promptTokens);
    const completionTokens = count(v.completionTokens);
    const durationMs = count(v.durationMs);
    if (promptTokens === undefined || completionTokens === undefined || durationMs === undefined) return null;
    if (typeof v.estimated !== 'boolean') return null;
    const record: UsageRecord = {
        ts: new Date(time).toISOString(),
        operation: v.operation as UsageOperation,
        provider,
        model,
        host,
        promptTokens,
        completionTokens,
        durationMs: Math.min(MAX_DURATION_MS, durationMs),
        outcome: v.outcome as UsageOutcome,
        estimated: v.estimated,
    };
    const nodeId = clampString(v.nodeId, STRING_LIMITS.nodeId);
    if (nodeId) record.nodeId = nodeId;
    if (typeof v.attempt === 'number' && Number.isInteger(v.attempt) && v.attempt > 0 && v.attempt <= 1000) {
        record.attempt = v.attempt;
    }
    const cached = count(v.cachedTokens);
    if (cached !== undefined) record.cachedTokens = cached;
    if (typeof v.cost === 'number' && Number.isFinite(v.cost) && v.cost >= 0 && v.cost < 1e6) record.cost = v.cost;
    return record;
}

/** Parse ledger text into valid records, counting malformed, oversized or invalid lines. */
export function parseLedgerText(text: string): { records: UsageRecord[]; skippedLines: number } {
    const records: UsageRecord[] = [];
    let skippedLines = 0;
    for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        if (Buffer.byteLength(line, 'utf8') > MAX_LEDGER_LINE_BYTES) {
            skippedLines++;
            continue;
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(line);
        } catch {
            skippedLines++;
            continue;
        }
        const record = sanitizeUsageRecord(parsed);
        if (record) records.push(record);
        else skippedLines++;
    }
    return { records, skippedLines };
}

export function emptyUsageTotals(): UsageTotals {
    return {
        requests: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        cost: 0,
        wastedTokens: 0,
        estimatedRequests: 0,
    };
}

/** Add one record into running totals (mutates and returns `totals`). */
export function addUsageToTotals(totals: UsageTotals, record: UsageRecord): UsageTotals {
    const tokens = record.promptTokens + record.completionTokens;
    totals.requests++;
    totals.promptTokens += record.promptTokens;
    totals.completionTokens += record.completionTokens;
    totals.totalTokens += tokens;
    totals.cost += record.cost ?? 0;
    if (record.outcome !== 'ok') totals.wastedTokens += tokens;
    if (record.estimated) totals.estimatedRequests++;
    return totals;
}

export function totalUsage(records: readonly UsageRecord[]): UsageTotals {
    const totals = emptyUsageTotals();
    for (const record of records) addUsageToTotals(totals, record);
    return totals;
}

/** Group records by key, sorted by totalTokens desc (then key asc), bounded to `limit` rows. */
export function breakdownUsage(
    records: readonly UsageRecord[],
    keyOf: (record: UsageRecord) => string | undefined,
    limit: number,
): UsageBreakdownRow[] {
    const groups = new Map<string, UsageBreakdownRow>();
    for (const record of records) {
        const key = keyOf(record);
        if (key === undefined) continue;
        let row = groups.get(key);
        if (!row) {
            row = { key, ...emptyUsageTotals() };
            groups.set(key, row);
        }
        addUsageToTotals(row, record);
    }
    return [...groups.values()]
        .sort((a, b) => b.totalTokens - a.totalTokens || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
        .slice(0, Math.max(0, limit));
}

/** Local calendar date key (YYYY-MM-DD) for "today" grouping. */
export function localDateKey(date: Date): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function clampLimit(value: number | undefined, fallback: number, max: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    return Math.max(0, Math.min(max, Math.trunc(value)));
}

export interface AggregateUsageOptions {
    now?: Date;
    recentLimit?: number;
    nodeLimit?: number;
    skippedLines?: number;
    error?: string;
}

/** Pure aggregation of ledger records (all time) and session records into a summary. */
export function aggregateUsage(
    records: readonly UsageRecord[],
    sessionRecords: readonly UsageRecord[],
    options: AggregateUsageOptions = {},
): UsageSummary {
    const now = options.now ?? new Date();
    const todayKey = localDateKey(now);
    const recentLimit = clampLimit(options.recentLimit, DEFAULT_RECENT_LIMIT, MAX_RECENT_LIMIT);
    const nodeLimit = clampLimit(options.nodeLimit, DEFAULT_NODE_LIMIT, MAX_NODE_LIMIT);
    const today = records.filter(record => localDateKey(new Date(record.ts)) === todayKey);
    const recent = records
        .map((record, index) => ({ record, index, time: Date.parse(record.ts) }))
        .sort((a, b) => b.time - a.time || b.index - a.index)
        .slice(0, recentLimit)
        .map(entry => entry.record);
    return {
        session: totalUsage(sessionRecords),
        today: totalUsage(today),
        allTime: totalUsage(records),
        byModel: breakdownUsage(records, record => record.model || '(unknown)', MAX_MODEL_ROWS),
        byOperation: breakdownUsage(records, record => record.operation, OPERATIONS.length),
        byNode: breakdownUsage(records, record => record.nodeId, nodeLimit),
        recent,
        skippedLines: options.skippedLines ?? 0,
        ...(options.error ? { error: options.error } : {}),
    };
}

interface LedgerPaths {
    usageDir: string;
    ledgerPath: string;
}

function checkDir(realRoot: string, dir: string): 'missing' | 'ok' | string {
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
        if (!isPathInsideBase(realRoot, real, false)) return `${path.relative(realRoot, dir)} resolves outside the workspace`;
    } catch {
        return `cannot resolve ${path.relative(realRoot, dir)}`;
    }
    return 'ok';
}

/**
 * Resolve `.slate/usage/ledger.jsonl` safely: refuses symlinked or escaping `.slate`,
 * `.slate/usage` and ledger file (mirrors incremental_cache `resolveSafeCachePaths`).
 * With `create`, missing directories are created (and a `*` .gitignore written).
 */
export function resolveSafeLedgerPaths(workspaceRoot: string, create: boolean): LedgerPaths | { error: string } | null {
    let realRoot: string;
    try {
        realRoot = fs.realpathSync(path.resolve(workspaceRoot));
    } catch {
        return { error: 'Usage ledger: workspace root does not exist.' };
    }
    const slateDir = path.join(realRoot, '.slate');
    const usageDir = path.join(realRoot, USAGE_DIR_RELATIVE);
    for (const dir of [slateDir, usageDir]) {
        let state = checkDir(realRoot, dir);
        if (state === 'missing') {
            if (!create) return null;
            try {
                fs.mkdirSync(dir, { mode: 0o700 });
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
                    return { error: `Usage ledger: cannot create ${path.relative(realRoot, dir)}.` };
                }
            }
            state = checkDir(realRoot, dir);
            if (state === 'ok' && dir === usageDir) {
                try {
                    fs.writeFileSync(path.join(usageDir, '.gitignore'), '*\n', { flag: 'wx', mode: 0o600 });
                } catch {
                    // Already present (or racing creator); never follow or overwrite.
                }
            }
        }
        if (state !== 'ok') return { error: `Usage ledger: ${state}.` };
    }
    const ledgerPath = path.join(usageDir, USAGE_LEDGER_FILENAME);
    try {
        const stat = fs.lstatSync(ledgerPath);
        if (stat.isSymbolicLink()) return { error: 'Usage ledger: refusing symlinked ledger file.' };
        if (!stat.isFile()) return { error: 'Usage ledger: ledger path is not a regular file.' };
        const real = fs.realpathSync(ledgerPath);
        if (!isPathInsideBase(realRoot, real, false)) return { error: 'Usage ledger: ledger file resolves outside the workspace.' };
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { error: 'Usage ledger: cannot inspect ledger file.' };
    }
    return { usageDir, ledgerPath };
}

const NOFOLLOW = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;

export interface UsageSummarizeOptions {
    now?: Date;
    recentLimit?: number;
    nodeLimit?: number;
}

export interface UsageLedgerOptions {
    maxReadBytes?: number;
}

/** Appends usage records to the workspace ledger and summarizes it (#84). */
export class UsageLedger implements UsageSink {
    readonly workspaceRoot: string;
    private readonly sessionRecords: UsageRecord[] = [];
    private readonly listeners = new Set<(record: UsageRecord) => void>();
    private queue: Promise<void> = Promise.resolve();
    private writeError: string | undefined;
    private readonly maxReadBytes: number;

    constructor(workspaceRoot: string, options: UsageLedgerOptions = {}) {
        this.workspaceRoot = path.resolve(workspaceRoot);
        this.maxReadBytes = clampLimit(options.maxReadBytes, MAX_LEDGER_READ_BYTES, MAX_LEDGER_READ_BYTES) || MAX_LEDGER_READ_BYTES;
    }

    get ledgerPath(): string {
        return path.join(this.workspaceRoot, USAGE_DIR_RELATIVE, USAGE_LEDGER_FILENAME);
    }

    /** Last write refusal/failure, if any. */
    get lastError(): string | undefined {
        return this.writeError;
    }

    /** Records seen by this instance (the "session"), oldest first. */
    session(): readonly UsageRecord[] {
        return this.sessionRecords;
    }

    /** Subscribe to accepted records; returns an unsubscribe function. */
    onRecord(listener: (record: UsageRecord) => void): () => void {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }

    /** Accept one record: validate, track in session, notify listeners, and queue the append. Never throws. */
    record(record: UsageRecord): void {
        const clean = sanitizeUsageRecord(record);
        if (!clean) return;
        const line = JSON.stringify(clean);
        if (Buffer.byteLength(line, 'utf8') > MAX_LEDGER_LINE_BYTES) return;
        this.sessionRecords.push(clean);
        for (const listener of [...this.listeners]) {
            try { listener(clean); } catch { /* listeners must not break accounting */ }
        }
        this.queue = this.queue.then(() => this.append(line)).catch(() => undefined);
    }

    /** Resolves when every queued append has finished. */
    flush(): Promise<void> {
        return this.queue;
    }

    private async append(line: string): Promise<void> {
        const paths = resolveSafeLedgerPaths(this.workspaceRoot, true);
        if (!paths || 'error' in paths) {
            this.writeError = paths?.error ?? 'Usage ledger: unavailable.';
            return;
        }
        let handle: fs.promises.FileHandle | undefined;
        try {
            handle = await fs.promises.open(
                paths.ledgerPath,
                fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | NOFOLLOW,
                0o600,
            );
            await handle.appendFile(`${line}\n`, 'utf8');
            this.writeError = undefined;
        } catch (error) {
            this.writeError = `Usage ledger: write failed (${(error as NodeJS.ErrnoException).code ?? 'error'}).`;
        } finally {
            await handle?.close().catch(() => undefined);
        }
    }

    private async readLedger(): Promise<{ text: string; error?: string }> {
        const paths = resolveSafeLedgerPaths(this.workspaceRoot, false);
        if (!paths) return { text: '' };
        if ('error' in paths) return { text: '', error: paths.error };
        let handle: fs.promises.FileHandle | undefined;
        try {
            handle = await fs.promises.open(paths.ledgerPath, fs.constants.O_RDONLY | NOFOLLOW);
            const stat = await handle.stat();
            if (!stat.isFile()) return { text: '', error: 'Usage ledger: ledger path is not a regular file.' };
            const length = Math.min(stat.size, this.maxReadBytes);
            const start = stat.size - length;
            const buffer = Buffer.alloc(length);
            let offset = 0;
            while (offset < length) {
                const { bytesRead } = await handle.read(buffer, offset, length - offset, start + offset);
                if (bytesRead === 0) break;
                offset += bytesRead;
            }
            let text = buffer.subarray(0, offset).toString('utf8');
            if (start > 0) {
                // Drop the partial first line of a tail read.
                const newline = text.indexOf('\n');
                text = newline >= 0 ? text.slice(newline + 1) : '';
            }
            return { text };
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { text: '' };
            return { text: '', error: `Usage ledger: read failed (${(error as NodeJS.ErrnoException).code ?? 'error'}).` };
        } finally {
            await handle?.close().catch(() => undefined);
        }
    }

    /** Summarize the ledger (tail-bounded) plus this instance's session records. */
    async summarize(options: UsageSummarizeOptions = {}): Promise<UsageSummary> {
        await this.flush();
        const { text, error } = await this.readLedger();
        const { records, skippedLines } = parseLedgerText(text);
        const effectiveError = error ?? this.writeError;
        // When the ledger cannot be read, fall back to session records so the panel is not empty.
        const source = error ? this.sessionRecords : records;
        return aggregateUsage(source, this.sessionRecords, {
            ...options,
            skippedLines,
            ...(effectiveError ? { error: effectiveError } : {}),
        });
    }
}
