import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const fsp = fs.promises;

import {
    isRetryableFsError,
    readFileWithRetry,
    withFileLock,
    writeFileAtomic,
} from '../vscode-extension/src/atomic_fs';
import { readNodeFromDisk, writePairedNodeToDisk } from '../vscode-extension/src/node_storage';
import { type SlateNode } from '../vscode-extension/src/slate_folder';

function makeErrnoError(code: string | undefined, errno: number, syscall: string): NodeJS.ErrnoException {
    const err = new Error(`${code ?? 'ERR'} (${errno}): ${syscall}`) as NodeJS.ErrnoException;
    if (code !== undefined) err.code = code;
    err.errno = errno;
    err.syscall = syscall;
    return err;
}

function makeNode(name: string, body: string): SlateNode {
    return {
        name,
        intent: `Test ${name}`,
        contract: 'Deterministic',
        context: [],
        examples: [],
        locked: false,
        imports: [],
        uses: [],
        code: [`def ${name}(x: int) -> int:`, `    ${body}`],
        extra: {},
    };
}

describe('Issue #117: Windows UNKNOWN (-4094) retries, paired rollback, and concurrency hardening', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('classifies EPERM, EBUSY, EACCES, UNKNOWN, and errno -4094 (even without code) as retryable', () => {
        expect(isRetryableFsError(makeErrnoError('UNKNOWN', -4094, 'open'))).toBe(true);
        expect(isRetryableFsError(makeErrnoError(undefined, -4094, 'open'))).toBe(true);
        expect(isRetryableFsError(makeErrnoError('EPERM', -4048, 'rename'))).toBe(true);
        expect(isRetryableFsError(makeErrnoError('EBUSY', -4082, 'rename'))).toBe(true);
        expect(isRetryableFsError(makeErrnoError('EACCES', -4092, 'open'))).toBe(true);
        expect(isRetryableFsError(makeErrnoError('ENOENT', -4058, 'open'))).toBe(false);
        expect(isRetryableFsError(new Error('generic'))).toBe(false);
        expect(isRetryableFsError(null)).toBe(false);
    });

    it('retries transient UNKNOWN (-4094) on both writeFile (open) and rename inside writeFileAtomic', async () => {
        const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'slate-atomic-retry-'));
        try {
            const target = path.join(dir, 'node.json');
            const origWriteFile = fsp.writeFile.bind(fsp);
            const origRename = fsp.rename.bind(fsp);
            let writeFails = 2;
            let renameFails = 2;

            vi.spyOn(fsp, 'writeFile').mockImplementation(((p: any, data: any, opts: any) => {
                if (String(p).includes('.tmp.') && writeFails > 0) {
                    writeFails -= 1;
                    return Promise.reject(makeErrnoError('UNKNOWN', -4094, 'open'));
                }
                return origWriteFile(p, data, opts);
            }) as typeof fsp.writeFile);

            vi.spyOn(fsp, 'rename').mockImplementation(((from: any, to: any) => {
                if (renameFails > 0) {
                    renameFails -= 1;
                    return Promise.reject(makeErrnoError('UNKNOWN', -4094, 'rename'));
                }
                return origRename(from, to);
            }) as typeof fsp.rename);

            await writeFileAtomic(target, '{"ok":true}\n');
            expect(writeFails).toBe(0);
            expect(renameFails).toBe(0);
            expect(await fsp.readFile(target, 'utf8')).toBe('{"ok":true}\n');
            // No leaked .tmp files
            const entries = await fsp.readdir(dir);
            expect(entries).toEqual(['node.json']);
        } finally {
            await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
        }
    });

    it('cleans up temp file and rethrows when UNKNOWN (-4094) persists beyond retry budget', async () => {
        const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'slate-atomic-fail-'));
        try {
            const target = path.join(dir, 'node.json');
            vi.spyOn(fsp, 'rename').mockRejectedValue(makeErrnoError('UNKNOWN', -4094, 'rename'));
            await expect(writeFileAtomic(target, '{"ok":false}\n')).rejects.toThrow(/UNKNOWN \(-4094\)/);
            const entries = await fsp.readdir(dir);
            expect(entries).toEqual([]);
        } finally {
            await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
        }
    });

    it('retries transient UNKNOWN (-4094) in readFileWithRetry and fast-fails withFileLock on missing lock dir with codeless -4094', async () => {
        const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'slate-read-lock-'));
        try {
            const file = path.join(dir, 'data.txt');
            await fsp.writeFile(file, 'hello', 'utf8');
            const origReadFile = fsp.readFile.bind(fsp);
            let fails = 2;
            vi.spyOn(fsp, 'readFile').mockImplementation(((p: any, opts: any) => {
                if (fails > 0) {
                    fails -= 1;
                    return Promise.reject(makeErrnoError('UNKNOWN', -4094, 'open'));
                }
                return origReadFile(p, opts);
            }) as typeof fsp.readFile);

            expect(await readFileWithRetry(file)).toBe('hello');
            expect(fails).toBe(0);

            vi.restoreAllMocks();
            // Persistent codeless errno -4094 when lock file doesn't exist must fast-fail (not hang until timeoutMs)
            vi.spyOn(fsp, 'open').mockRejectedValue(makeErrnoError(undefined, -4094, 'open'));
            const lockPath = path.join(dir, 'test.lock');
            const started = Date.now();
            await expect(withFileLock(lockPath, async () => 'nope', { timeoutMs: 4000, retryDelayMs: 5 })).rejects.toThrow(/-4094/);
            expect(Date.now() - started).toBeLessThan(2000);
        } finally {
            await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
        }
    });

    it('rolls back absCode when absJson fails in writePairedNodeToDisk (both overwrite and brand-new node)', async () => {
        const ws = await fsp.mkdtemp(path.join(os.tmpdir(), 'slate-pair-rollback-'));
        try {
            // Seed an initial valid paired node
            await writePairedNodeToDisk(ws, 'ops/existing', makeNode('existing', 'return x + 1'), 'python');

            // Make rename fail ONLY for .json targets
            const origRename = fsp.rename.bind(fsp);
            vi.spyOn(fsp, 'rename').mockImplementation(((from: any, to: any) => {
                if (String(to).endsWith('.json')) {
                    return Promise.reject(makeErrnoError('UNKNOWN', -4094, 'rename'));
                }
                return origRename(from, to);
            }) as typeof fsp.rename);

            // 1. Overwriting existing node rolls back .py to previous version (codeHash stays valid!)
            await expect(
                writePairedNodeToDisk(ws, 'ops/existing', makeNode('existing', 'return x + 999'), 'python'),
            ).rejects.toThrow(/UNKNOWN \(-4094\)/);

            vi.restoreAllMocks();
            const hydratedExisting = await readNodeFromDisk(ws, 'ops/existing', 'python');
            expect(hydratedExisting.handshakeValid).toBe(true);
            expect(hydratedExisting.node.code.join('\n')).toContain('return x + 1');

            // 2. Brand-new node unlinks orphaned .py if .json write fails
            vi.spyOn(fsp, 'rename').mockImplementation(((from: any, to: any) => {
                if (String(to).endsWith('.json')) {
                    return Promise.reject(makeErrnoError('UNKNOWN', -4094, 'rename'));
                }
                return origRename(from, to);
            }) as typeof fsp.rename);

            await expect(
                writePairedNodeToDisk(ws, 'ops/brand_new', makeNode('brand_new', 'return x * 2'), 'python'),
            ).rejects.toThrow(/UNKNOWN \(-4094\)/);

            vi.restoreAllMocks();
            const orphanPy = path.join(ws, 'slate', 'nodes', 'ops', 'brand_new.py');
            await expect(fsp.access(orphanPy)).rejects.toThrow();
        } finally {
            await fsp.rm(ws, { recursive: true, force: true }).catch(() => {});
        }
    });

    it('survives parallel multi-node and same-node writePairedNodeToDisk + concurrent readNodeFromDisk stress test', async () => {
        const ws = await fsp.mkdtemp(path.join(os.tmpdir(), 'slate-pair-stress-'));
        try {
            const nodeIds = Array.from({ length: 12 }, (_, i) => `pkg/node_${i}`);
            // Seed all 12 nodes
            await Promise.all(
                nodeIds.map((id, i) => writePairedNodeToDisk(ws, id, makeNode(`node_${i}`, `return x + ${i}`), 'python')),
            );

            // Blast concurrent writes across all 12 nodes AND repeated writes to the SAME node while reading concurrently
            const writeOps: Array<Promise<unknown>> = [];
            for (let round = 1; round <= 6; round++) {
                for (let i = 0; i < nodeIds.length; i++) {
                    writeOps.push(
                        writePairedNodeToDisk(ws, nodeIds[i], makeNode(`node_${i}`, `return x + ${round * 100 + i}`), 'python'),
                    );
                }
            }
            const readOps: Array<Promise<void>> = [];
            for (let r = 0; r < 24; r++) {
                const id = nodeIds[r % nodeIds.length];
                readOps.push(
                    readNodeFromDisk(ws, id, 'python').then(res => {
                        expect(res.node.name).toBe(id.split('/').pop());
                    }),
                );
            }

            await Promise.all([...writeOps, ...readOps]);

            // Every single node must have an intact, valid codeHash handshake after concurrent burst
            for (const id of nodeIds) {
                const finalRead = await readNodeFromDisk(ws, id, 'python');
                expect(finalRead.handshakeValid, `${id}: ${finalRead.handshakeError}`).toBe(true);
            }
        } finally {
            await fsp.rm(ws, { recursive: true, force: true }).catch(() => {});
        }
    }, 30_000);
});
