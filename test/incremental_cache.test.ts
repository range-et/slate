import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import { verifyProjectCi } from '../vscode-extension/src/ci_verifier';
import { analyzeProjectGraph } from '../vscode-extension/src/graph_analytics';
import {
    CACHE_DIR_RELATIVE,
    CACHE_INDEX_FILENAME,
    getUserCacheStorageDir,
    IncrementalWorkspaceCache,
    SLATE_CACHE_LOGIC_VERSION,
} from '../vscode-extension/src/incremental_cache';
import { indexNode } from '../vscode-extension/src/slate_folder';

describe('Incremental Content-Hash Cache (#75)', () => {
    const tempDirs: string[] = [];

    afterEach(async () => {
        for (const dir of tempDirs.splice(0)) {
            await fs.rm(dir, { recursive: true, force: true });
        }
    });

    it('hits unchanged entries, transitively invalidates dependents, and isolates dirty buffers', async () => {
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slate-inc-cache-'));
        tempDirs.push(tmpDir);
        await fs.mkdir(path.join(tmpDir, 'slate', 'nodes'), { recursive: true });
        await fs.mkdir(path.join(tmpDir, 'src'), { recursive: true });
        await fs.mkdir(path.join(tmpDir, 'tests'), { recursive: true });
        await fs.writeFile(
            path.join(tmpDir, 'slate', 'slate.json'),
            JSON.stringify({ slate: 3, name: 'cache_proj', language: 'python' }, null, 2),
            'utf8',
        );
        const leafRaw = JSON.stringify({
            slate: 3,
            name: 'leaf',
            intent: 'Leaf fn',
            contract: 'Returns 1',
            code: ['def leaf() -> int:', '    return 1'],
        }, null, 2);
        const callerRaw = JSON.stringify({
            slate: 3,
            name: 'caller',
            intent: 'Caller fn',
            contract: 'Calls leaf',
            uses: ['leaf'],
            code: ['def caller() -> int:', '    return leaf() + 1'],
        }, null, 2);
        const unrelatedRaw = JSON.stringify({
            slate: 3,
            name: 'unrelated',
            intent: 'Unrelated fn',
            contract: 'Returns 9',
            code: ['def unrelated() -> int:', '    return 9'],
        }, null, 2);
        await fs.writeFile(path.join(tmpDir, 'slate', 'nodes', 'leaf.json'), leafRaw, 'utf8');
        await fs.writeFile(path.join(tmpDir, 'slate', 'nodes', 'caller.json'), callerRaw, 'utf8');
        await fs.writeFile(path.join(tmpDir, 'slate', 'nodes', 'unrelated.json'), unrelatedRaw, 'utf8');

        const cache = new IncrementalWorkspaceCache();
        verifyProjectCi(tmpDir, { cache });
        expect(cache.size).toBe(3);
        expect(cache.stats.misses).toBe(3);
        expect(cache.stats.hits).toBe(0);

        // Repeat CI verification hits all 3 entries with 0 misses
        verifyProjectCi(tmpDir, { cache });
        expect(cache.stats.hits).toBe(3);
        expect(cache.stats.misses).toBe(3);

        // Dirty buffer supersedes disk cleanly without overwriting clean entries
        const dirtyCallerRaw = JSON.stringify({
            slate: 3,
            name: 'caller',
            intent: 'Dirty broken intent',
            contract: 'Bad AST syntax',
            uses: ['leaf'],
            code: ['def caller( -> int:', '    return 0'],
        }, null, 2);
        const dirtyReport = verifyProjectCi(tmpDir, {
            cache,
            dirtyBuffers: new Map([['slate/nodes/caller.json', dirtyCallerRaw]]),
        });
        expect(dirtyReport.valid).toBe(false);
        expect(cache.dirtySize).toBe(1);
        expect(cache.size).toBe(3);

        // Clean verify after closing dirty buffer recovers clean result immediately
        const cleanAfter = verifyProjectCi(tmpDir, { cache });
        expect(cleanAfter.valid).toBe(true);

        // Transitive invalidation drops leaf + caller while keeping unrelated
        const invalidated = cache.invalidateTransitive(['leaf']);
        expect(invalidated).toEqual(['caller', 'leaf']);
        expect(cache.size).toBe(1);
        const hitsBefore = cache.stats.hits;
        const missesBefore = cache.stats.misses;
        verifyProjectCi(tmpDir, { cache });
        expect(cache.stats.hits - hitsBefore).toBe(1);
        expect(cache.stats.misses - missesBefore).toBe(2);

        // Analytics memoization caches identical graph digests
        const docLeaf = indexNode('slate/nodes/leaf.json', leafRaw, 'python', null).document;
        const a1 = cache.getOrComputeAnalytics('g-v1', () => analyzeProjectGraph({ documents: [docLeaf] }));
        const a2 = cache.getOrComputeAnalytics('g-v1', () => {
            throw new Error('should not recompute');
        });
        expect(a2).toBe(a1);
        expect(cache.stats.analyticsHits).toBe(1);
    });

    it('persists index-v1.json safely and recovers cleanly from corrupt JSON, version mismatch, and symlink escapes', async () => {
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slate-inc-disk-'));
        tempDirs.push(tmpDir);

        const cache = new IncrementalWorkspaceCache();
        cache.setNodeRecord({
            nodeId: 'alpha',
            key: 'k1',
            adapterVersion: 'v1:python',
            configDigest: 'cfg',
            contentHash: 'h1',
            directDeps: [],
            directDependencySignature: 'sig0',
            signatureHash: 's1',
            astResult: { valid: true, errors: [], warnings: [] },
        });
        expect(cache.saveToDisk(tmpDir)).toBe(true);

        const diskIndex = path.join(tmpDir, CACHE_DIR_RELATIVE, CACHE_INDEX_FILENAME);
        const reloaded = new IncrementalWorkspaceCache();
        expect(reloaded.loadFromDisk(tmpDir)).toBe(true);
        expect(reloaded.size).toBe(1);

        // Corrupt JSON recovery
        await fs.writeFile(diskIndex, '{bad-json', 'utf8');
        expect(reloaded.loadFromDisk(tmpDir)).toBe(false);
        expect(reloaded.size).toBe(0);
        expect(reloaded.stats.corruptRecoveries).toBe(1);

        // Version mismatch recovery
        await fs.writeFile(diskIndex, JSON.stringify({ version: 999, entries: {} }), 'utf8');
        expect(reloaded.loadFromDisk(tmpDir)).toBe(false);
        expect(reloaded.stats.corruptRecoveries).toBe(2);

        // Invalid entry shape recovery
        await fs.writeFile(diskIndex, JSON.stringify({ version: 1, entries: { bad: { nope: true } } }), 'utf8');
        expect(reloaded.loadFromDisk(tmpDir)).toBe(false);
        expect(reloaded.stats.corruptRecoveries).toBe(3);

        // Symlinked cache dir pointing outside workspace must be refused
        const symlinkWorkDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slate-inc-sym-'));
        const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slate-inc-outside-'));
        tempDirs.push(symlinkWorkDir, outsideDir);
        await fs.mkdir(path.join(symlinkWorkDir, '.slate'), { recursive: true });
        await fs.symlink(outsideDir, path.join(symlinkWorkDir, '.slate', 'cache'), process.platform === 'win32' ? 'junction' : 'dir');
        expect(cache.saveToDisk(symlinkWorkDir)).toBe(false);
    });

    it('isolates verifyProjectCi disk cache outside untrusted workspace roots and validates nested astResult/document fields', async () => {
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slate-inc-userdir-'));
        const userCacheDir = getUserCacheStorageDir(tmpDir);
        const hostCacheDir = getUserCacheStorageDir(tmpDir, 'host');
        expect(hostCacheDir).not.toBe(userCacheDir);
        tempDirs.push(tmpDir, userCacheDir, hostCacheDir);

        const resolvedUser = path.resolve(userCacheDir);
        const resolvedWork = path.resolve(tmpDir);
        expect(resolvedUser.startsWith(resolvedWork + path.sep)).toBe(false);
        if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
            expect(resolvedUser.startsWith(path.resolve(process.env.LOCALAPPDATA))).toBe(true);
        } else if (process.platform !== 'win32') {
            expect(resolvedUser).not.toContain(`${path.sep}slate-workspace-cache${path.sep}`);
        }

        await fs.mkdir(path.join(tmpDir, 'slate', 'nodes'), { recursive: true });
        await fs.mkdir(path.join(tmpDir, 'slate', 'flows'), { recursive: true });
        await fs.writeFile(
            path.join(tmpDir, 'slate', 'slate.json'),
            JSON.stringify({ slate: 3, name: 'usercache', language: 'python' }, null, 2),
            'utf8',
        );
        await fs.writeFile(
            path.join(tmpDir, 'slate', 'nodes', 'ok.json'),
            JSON.stringify({
                slate: 3,
                name: 'ok',
                intent: 'Return 1',
                contract: 'Returns 1',
                code: ['def ok() -> int:', '    return 1'],
            }, null, 2),
            'utf8',
        );

        const r1 = verifyProjectCi(tmpDir);
        expect(r1.valid).toBe(true);
        // Untrusted workspace must NOT have .slate/cache created inside it
        await expect(fs.stat(path.join(tmpDir, CACHE_DIR_RELATIVE, CACHE_INDEX_FILENAME))).rejects.toThrow();
        // User-private cache storage WAS populated outside workspace with logic version baked in
        const userIndexPath = path.join(userCacheDir, CACHE_INDEX_FILENAME);
        const rawUserCache = await fs.readFile(userIndexPath, 'utf8');
        const parsedUserCache = JSON.parse(rawUserCache);
        expect(parsedUserCache.entries.ok.astResult.valid).toBe(true);
        expect(parsedUserCache.entries.ok.adapterVersion).toContain(SLATE_CACHE_LOGIC_VERSION);

        // Bumping adapterVersion (simulating validator upgrade) invalidates stale cached verdict cleanly
        const upgradedCache = new IncrementalWorkspaceCache();
        expect(upgradedCache.loadFromDisk(tmpDir, { cacheDirOverride: userCacheDir })).toBe(true);
        const staleHit = upgradedCache.getNodeRecord({
            nodeId: 'ok',
            adapterVersion: 'slate-9.9.9+next:v1:python',
            configDigest: parsedUserCache.entries.ok.configDigest,
            contentHash: parsedUserCache.entries.ok.contentHash,
            directDeps: [],
        });
        expect(staleHit.hit).toBe(false);

        // Corrupt nested astResult (missing boolean valid / non-array errors) fails validation cleanly
        await fs.writeFile(userIndexPath, JSON.stringify({
            version: 1,
            entries: {
                ok: {
                    nodeId: 'ok',
                    key: 'k',
                    adapterVersion: 'v1:python',
                    configDigest: 'cfg',
                    contentHash: 'h',
                    directDeps: [],
                    directDependencySignature: 'sig',
                    signatureHash: 'sh',
                    astResult: { valid: 'yes', errors: 'not-array', warnings: [] },
                },
            },
        }), 'utf8');
        const checkReload = new IncrementalWorkspaceCache();
        expect(checkReload.loadFromDisk(tmpDir, { cacheDirOverride: userCacheDir })).toBe(false);
        expect(checkReload.stats.corruptRecoveries).toBe(1);

        if (process.platform !== 'win32') {
            const privDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slate-inc-priv-'));
            tempDirs.push(privDir);
            await fs.chmod(privDir, 0o700);
            const privCache = new IncrementalWorkspaceCache();
            privCache.setNodeRecord({
                nodeId: 'ok',
                key: 'k-priv',
                adapterVersion: 'v1:python',
                configDigest: 'cfg',
                contentHash: 'h',
                directDeps: [],
                directDependencySignature: 'sig',
                signatureHash: 'sh',
                astResult: { valid: true, errors: [], warnings: [] },
            });
            expect(privCache.saveToDisk(tmpDir, { cacheDirOverride: privDir })).toBe(true);
            const privIdx = path.join(privDir, CACHE_INDEX_FILENAME);
            const idxStat = await fs.stat(privIdx);
            expect(idxStat.mode & 0o077).toBe(0);

            await fs.chmod(privIdx, 0o644);
            const rejectedFileCache = new IncrementalWorkspaceCache();
            expect(rejectedFileCache.loadFromDisk(tmpDir, { cacheDirOverride: privDir })).toBe(false);
            await fs.chmod(privIdx, 0o600);

            await fs.chmod(privDir, 0o777);
            expect(rejectedFileCache.loadFromDisk(tmpDir, { cacheDirOverride: privDir })).toBe(false);
            await fs.chmod(privDir, 0o700);
        }
    });
});
