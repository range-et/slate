import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import type { GraphAnalyticsReport } from './graph_analytics';
import type { HarnessDocument, UnitMetrics } from './harness_protocol';
import { isPathInsideBase } from './path_safety';

export const CACHE_SCHEMA_VERSION = 1;
export const SLATE_VALIDATOR_EPOCH = '2026-12-08.1';
export const CACHE_DIR_RELATIVE = '.slate/cache';
export const CACHE_INDEX_FILENAME = 'index-v1.json';

/**
 * Resolve extension/validator version tag baked into every cache key so validator bugfixes or
 * new diagnostics automatically invalidate stale cached entries (#77 Security P2).
 */
export function getSlateCacheLogicVersion(): string {
    const candidates = [
        path.resolve(__dirname, 'package.json'),
        path.resolve(__dirname, '../package.json'),
        path.resolve(__dirname, '../../package.json'),
    ];
    for (const pkgPath of candidates) {
        try {
            if (!fs.existsSync(pkgPath)) continue;
            const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { name?: unknown; version?: unknown };
            if (parsed.name === 'slate-code' && typeof parsed.version === 'string' && parsed.version.trim()) {
                return `slate-${parsed.version.trim()}+${SLATE_VALIDATOR_EPOCH}`;
            }
        } catch {
            // Try next candidate
        }
    }
    return `slate-0.1.0+${SLATE_VALIDATOR_EPOCH}`;
}

export const SLATE_CACHE_LOGIC_VERSION = getSlateCacheLogicVersion();

function getPrivateCacheBaseDir(): string {
    if (process.platform === 'win32') {
        return path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'slate', 'workspace-cache');
    }
    if (process.env.XDG_CACHE_HOME && process.env.XDG_CACHE_HOME.trim()) {
        return path.join(path.resolve(process.env.XDG_CACHE_HOME), 'slate', 'workspace-cache');
    }
    const home = os.homedir();
    if (home) {
        return path.join(home, '.cache', 'slate', 'workspace-cache');
    }
    const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'user';
    return path.join(os.tmpdir(), `slate-workspace-cache-${uid}`);
}

/**
 * Resolve a user-private cache root outside the cloned repository so untrusted workspace
 * files (e.g. a committed `.slate/cache/`) can never poison production indexing or CI (#77).
 */
export function getUserCacheStorageDir(workspaceRoot: string, namespace: 'ci' | 'host' = 'ci'): string {
    const absRoot = path.resolve(workspaceRoot);
    let realRoot = absRoot;
    try {
        realRoot = fs.realpathSync(absRoot);
    } catch {
        // Fallback to resolved path when root doesn't exist yet
    }
    const hash = createHash('sha256').update(realRoot, 'utf8').digest('hex').slice(0, 24);
    const leaf = namespace === 'ci' ? hash : `${hash}-${namespace}`;
    return path.join(getPrivateCacheBaseDir(), leaf);
}

export interface DiskCacheOptions {
    cacheDirOverride?: string;
}

export interface CachedAstResult {
    valid: boolean;
    errors: string[];
    warnings: string[];
}

export interface CachedNodeEntry {
    nodeId: string;
    key: string;
    adapterVersion: string;
    configDigest: string;
    contentHash: string;
    directDeps: string[];
    directDependencySignature: string;
    signatureHash: string;
    document?: HarnessDocument;
    code?: string;
    astResult?: CachedAstResult;
    metrics?: UnitMetrics;
}

export interface IncrementalCacheStats {
    hits: number;
    misses: number;
    analyticsHits: number;
    analyticsMisses: number;
    invalidations: number;
    corruptRecoveries: number;
}

interface SerializedCacheFile {
    version: number;
    entries: Record<string, CachedNodeEntry>;
}

export function computeContentHash(text: string): `sha256:${string}` {
    return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

export function computeDirectDependencySignature(
    directDeps: readonly string[],
    depSignatureHashes: ReadonlyMap<string, string>,
): string {
    const normalized = [...new Set(directDeps)].sort((a, b) => a.localeCompare(b));
    const h = createHash('sha256');
    for (const dep of normalized) {
        h.update(`${dep}=${depSignatureHashes.get(dep) ?? ''}\n`);
    }
    return `sha256:${h.digest('hex').slice(0, 24)}`;
}

export function computeNodeCacheKey(parts: {
    adapterVersion: string;
    configDigest: string;
    contentHash: string;
    directDependencySignature: string;
}): string {
    return createHash('sha256')
        .update([
            String(CACHE_SCHEMA_VERSION),
            parts.adapterVersion,
            parts.configDigest,
            parts.contentHash,
            parts.directDependencySignature,
        ].join('\0'))
        .digest('hex');
}

function isValidCachedEntry(val: unknown): val is CachedNodeEntry {
    if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
    const rec = val as Record<string, unknown>;
    if (!(
        typeof rec.nodeId === 'string' && rec.nodeId.length > 0
        && typeof rec.key === 'string' && rec.key.length > 0
        && typeof rec.adapterVersion === 'string'
        && typeof rec.configDigest === 'string'
        && typeof rec.contentHash === 'string'
        && Array.isArray(rec.directDeps)
        && rec.directDeps.every(d => typeof d === 'string')
        && typeof rec.directDependencySignature === 'string'
        && typeof rec.signatureHash === 'string'
    )) {
        return false;
    }
    if (rec.astResult !== undefined) {
        const ar = rec.astResult as Record<string, unknown> | null;
        if (
            !ar || typeof ar !== 'object' || Array.isArray(ar)
            || typeof ar.valid !== 'boolean'
            || !Array.isArray(ar.errors) || !ar.errors.every(e => typeof e === 'string')
            || !Array.isArray(ar.warnings) || !ar.warnings.every(w => typeof w === 'string')
        ) {
            return false;
        }
    }
    if (rec.document !== undefined) {
        const doc = rec.document as Record<string, unknown> | null;
        if (!doc || typeof doc !== 'object' || Array.isArray(doc) || typeof doc.path !== 'string' || !Array.isArray(doc.diagnostics)) {
            return false;
        }
    }
    return true;
}

/**
 * Deterministic content-hash incremental cache for node indexing, Pillar 2 AST verification,
 * metrics, and project graph analytics (#75).
 */
export class IncrementalWorkspaceCache {
    private cleanEntries = new Map<string, CachedNodeEntry>();
    private dirtyEntries = new Map<string, CachedNodeEntry>();
    private cachedAnalytics: { digest: string; report: GraphAnalyticsReport } | null = null;
    readonly stats: IncrementalCacheStats = {
        hits: 0,
        misses: 0,
        analyticsHits: 0,
        analyticsMisses: 0,
        invalidations: 0,
        corruptRecoveries: 0,
    };

    get size(): number {
        return this.cleanEntries.size;
    }

    get dirtySize(): number {
        return this.dirtyEntries.size;
    }

    clear(): void {
        this.cleanEntries.clear();
        this.dirtyEntries.clear();
        this.cachedAnalytics = null;
    }

    getNodeRecord(input: {
        nodeId: string;
        isDirty?: boolean;
        adapterVersion: string;
        configDigest: string;
        contentHash: string;
        directDeps: readonly string[];
        depSignatureHashes?: ReadonlyMap<string, string>;
    }): { hit: true; entry: CachedNodeEntry } | { hit: false; key: string; directDependencySignature: string } {
        const directDependencySignature = computeDirectDependencySignature(
            input.directDeps,
            input.depSignatureHashes ?? new Map(),
        );
        const key = computeNodeCacheKey({
            adapterVersion: input.adapterVersion,
            configDigest: input.configDigest,
            contentHash: input.contentHash,
            directDependencySignature,
        });
        const map = input.isDirty ? this.dirtyEntries : this.cleanEntries;
        const entry = map.get(input.nodeId);
        if (entry && entry.key === key) {
            this.stats.hits++;
            return { hit: true, entry };
        }
        this.stats.misses++;
        return { hit: false, key, directDependencySignature };
    }

    setNodeRecord(entry: CachedNodeEntry, options?: { isDirty?: boolean }): void {
        if (options?.isDirty) {
            this.dirtyEntries.set(entry.nodeId, entry);
        } else {
            this.cleanEntries.set(entry.nodeId, entry);
            this.dirtyEntries.delete(entry.nodeId);
        }
        this.cachedAnalytics = null;
    }

    invalidateTransitive(changedNodeIds: readonly string[]): string[] {
        if (changedNodeIds.length === 0) return [];
        const reverseDeps = new Map<string, Set<string>>();
        const recordReverse = (entry: CachedNodeEntry) => {
            for (const dep of entry.directDeps) {
                const set = reverseDeps.get(dep) ?? new Set<string>();
                set.add(entry.nodeId);
                reverseDeps.set(dep, set);
            }
        };
        for (const e of this.cleanEntries.values()) recordReverse(e);
        for (const e of this.dirtyEntries.values()) recordReverse(e);

        const toInvalidate = new Set<string>();
        const queue = [...changedNodeIds];
        for (const id of queue) toInvalidate.add(id);
        while (queue.length > 0) {
            const cur = queue.shift()!;
            for (const dependent of reverseDeps.get(cur) ?? []) {
                if (!toInvalidate.has(dependent)) {
                    toInvalidate.add(dependent);
                    queue.push(dependent);
                }
            }
        }

        const removed: string[] = [];
        for (const id of [...toInvalidate].sort()) {
            const hadClean = this.cleanEntries.delete(id);
            const hadDirty = this.dirtyEntries.delete(id);
            if (hadClean || hadDirty) {
                this.stats.invalidations++;
                removed.push(id);
            }
        }
        this.cachedAnalytics = null;
        return removed;
    }

    getOrComputeAnalytics(digest: string, compute: () => GraphAnalyticsReport): GraphAnalyticsReport {
        if (this.cachedAnalytics && this.cachedAnalytics.digest === digest) {
            this.stats.analyticsHits++;
            return this.cachedAnalytics.report;
        }
        this.stats.analyticsMisses++;
        const report = compute();
        this.cachedAnalytics = { digest, report };
        return report;
    }

    private isOwnedPrivateStat(stat: fs.Stats, expectedModeMask: number): boolean {
        if (typeof process.getuid === 'function') {
            if (stat.uid !== process.getuid()) return false;
            if ((stat.mode & expectedModeMask) !== 0) return false;
        }
        return true;
    }

    private resolveSafeCachePaths(
        workspaceRoot: string,
        options?: DiskCacheOptions & { createOverrideDir?: boolean },
    ): { cacheDir: string; indexPath: string } | null {
        if (options?.cacheDirOverride) {
            const overrideDir = path.resolve(options.cacheDirOverride);
            let realCacheDir: string;
            if (fs.existsSync(overrideDir)) {
                try {
                    const dirStat = fs.lstatSync(overrideDir);
                    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
                    if (!this.isOwnedPrivateStat(dirStat, 0o077)) return null;
                    realCacheDir = fs.realpathSync(overrideDir);
                } catch {
                    return null;
                }
            } else if (options.createOverrideDir) {
                try {
                    fs.mkdirSync(overrideDir, { recursive: true, mode: 0o700 });
                    const dirStat = fs.lstatSync(overrideDir);
                    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
                    if (typeof process.getuid === 'function') {
                        if (dirStat.uid !== process.getuid()) return null;
                        if ((dirStat.mode & 0o077) !== 0) {
                            fs.chmodSync(overrideDir, 0o700);
                        }
                        if ((fs.lstatSync(overrideDir).mode & 0o077) !== 0) return null;
                    }
                    realCacheDir = fs.realpathSync(overrideDir);
                } catch {
                    return null;
                }
            } else {
                return null;
            }
            const indexPath = path.join(realCacheDir, CACHE_INDEX_FILENAME);
            if (fs.existsSync(indexPath)) {
                try {
                    const fileStat = fs.lstatSync(indexPath);
                    if (fileStat.isSymbolicLink() || !fileStat.isFile()) return null;
                    if (!this.isOwnedPrivateStat(fileStat, 0o077)) return null;
                    const realIdx = fs.realpathSync(indexPath);
                    if (!isPathInsideBase(realCacheDir, realIdx, false)) return null;
                } catch {
                    return null;
                }
            }
            return { cacheDir: realCacheDir, indexPath };
        }
        const absRoot = path.resolve(workspaceRoot);
        let realRoot: string;
        try {
            realRoot = fs.realpathSync(absRoot);
        } catch {
            return null;
        }
        const slateDir = path.join(realRoot, '.slate');
        const cacheDir = path.join(realRoot, CACHE_DIR_RELATIVE);
        for (const dir of [slateDir, cacheDir]) {
            if (fs.existsSync(dir)) {
                try {
                    const stat = fs.lstatSync(dir);
                    if (stat.isSymbolicLink()) return null;
                    const realDir = fs.realpathSync(dir);
                    if (!isPathInsideBase(realRoot, realDir, false)) return null;
                } catch {
                    return null;
                }
            }
        }
        const indexPath = path.join(cacheDir, CACHE_INDEX_FILENAME);
        if (fs.existsSync(indexPath)) {
            try {
                const stat = fs.lstatSync(indexPath);
                if (stat.isSymbolicLink()) return null;
                const realIdx = fs.realpathSync(indexPath);
                if (!isPathInsideBase(realRoot, realIdx, false)) return null;
            } catch {
                return null;
            }
        }
        return { cacheDir, indexPath };
    }

    loadFromDisk(workspaceRoot: string, options?: DiskCacheOptions): boolean {
        const paths = this.resolveSafeCachePaths(workspaceRoot, options);
        if (!paths || !fs.existsSync(paths.indexPath)) return false;
        try {
            const raw = fs.readFileSync(paths.indexPath, 'utf8');
            const parsed = JSON.parse(raw) as Partial<SerializedCacheFile>;
            if (!parsed || typeof parsed !== 'object' || parsed.version !== CACHE_SCHEMA_VERSION || !parsed.entries || typeof parsed.entries !== 'object') {
                this.cleanEntries.clear();
                this.cachedAnalytics = null;
                this.stats.corruptRecoveries++;
                return false;
            }
            const nextMap = new Map<string, CachedNodeEntry>();
            for (const [id, entry] of Object.entries(parsed.entries)) {
                if (!isValidCachedEntry(entry) || entry.nodeId !== id) {
                    this.cleanEntries.clear();
                    this.cachedAnalytics = null;
                    this.stats.corruptRecoveries++;
                    return false;
                }
                nextMap.set(id, entry);
            }
            this.cleanEntries = nextMap;
            this.cachedAnalytics = null;
            return true;
        } catch {
            this.cleanEntries.clear();
            this.cachedAnalytics = null;
            this.stats.corruptRecoveries++;
            return false;
        }
    }

    saveToDisk(workspaceRoot: string, options?: DiskCacheOptions): boolean {
        const paths = this.resolveSafeCachePaths(workspaceRoot, { ...options, createOverrideDir: true });
        if (!paths) return false;
        fs.mkdirSync(paths.cacheDir, { recursive: true, mode: 0o700 });
        const payload: SerializedCacheFile = {
            version: CACHE_SCHEMA_VERSION,
            entries: Object.fromEntries(
                [...this.cleanEntries.entries()].sort(([a], [b]) => a.localeCompare(b)),
            ),
        };
        const tmpPath = path.join(paths.cacheDir, `index-v1.tmp-${process.pid}-${Math.random().toString(16).slice(2)}.json`);
        fs.writeFileSync(tmpPath, `${JSON.stringify(payload)}\n`, { encoding: 'utf8', mode: 0o600 });
        if (typeof process.getuid === 'function') {
            try {
                fs.chmodSync(tmpPath, 0o600);
            } catch {
                // Best-effort permission tightening
            }
        }
        fs.renameSync(tmpPath, paths.indexPath);
        return true;
    }
}
