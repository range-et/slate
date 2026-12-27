/**
 * Atomic file writes & lightweight cross-process lockfile retry for concurrent
 * multi-agent / 3-tier swarm workflows (e.g. parallel sub-architects writing
 * `slate/layout.json` or `.slate/usage.json` in the same workspace).
 */
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { randomUUID } from 'crypto';

const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function sleepMs(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/** Write UTF-8 content via temp file + rename (with Windows EPERM/EBUSY retry). */
export async function writeFileAtomic(targetPath: string, content: string): Promise<void> {
    const dir = path.dirname(targetPath);
    await fsp.mkdir(dir, { recursive: true });
    const tmpPath = path.join(dir, `.${path.basename(targetPath)}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`);
    try {
        await fsp.writeFile(tmpPath, content, 'utf8');
        let lastErr: unknown;
        for (let attempt = 0; attempt < 5; attempt++) {
            try {
                await fsp.rename(tmpPath, targetPath);
                return;
            } catch (err) {
                lastErr = err;
                const code = (err as NodeJS.ErrnoException)?.code;
                if (code && RETRYABLE_RENAME_CODES.has(code) && attempt < 4) {
                    await sleepMs(15 * (attempt + 1));
                    continue;
                }
                throw err;
            }
        }
        throw lastErr;
    } catch (err) {
        await fsp.unlink(tmpPath).catch(() => {});
        throw err;
    }
}

/** Synchronous atomic temp-file-and-rename write for sync paths (e.g. UsageLedger). */
export function writeFileAtomicSync(targetPath: string, content: string): void {
    const dir = path.dirname(targetPath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = path.join(dir, `.${path.basename(targetPath)}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`);
    try {
        fs.writeFileSync(tmpPath, content, 'utf8');
        fs.renameSync(tmpPath, targetPath);
    } catch (err) {
        try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
        throw err;
    }
}

export interface LockOptions {
    timeoutMs?: number;
    staleLockMs?: number;
    retryDelayMs?: number;
}

/**
 * Execute `fn` while holding an exclusive advisory lockfile (`O_CREAT | O_EXCL`).
 * Automatically reclaims stale locks left by crashed processes.
 */
export async function withFileLock<T>(
    lockFilePath: string,
    fn: () => Promise<T>,
    options?: LockOptions,
): Promise<T> {
    const timeoutMs = options?.timeoutMs ?? 5_000;
    const staleLockMs = options?.staleLockMs ?? 15_000;
    const retryDelayMs = options?.retryDelayMs ?? 25;
    const deadline = Date.now() + timeoutMs;

    await fsp.mkdir(path.dirname(lockFilePath), { recursive: true });
    let handle: fsp.FileHandle | null = null;
    let consecutiveMissingPermissionErrors = 0;
    while (!handle) {
        try {
            handle = await fsp.open(lockFilePath, 'wx');
            try {
                await handle.writeFile(JSON.stringify({ pid: process.pid, ts: Date.now() }), 'utf8');
            } catch (writeErr) {
                await handle.close().catch(() => {});
                handle = null;
                await fsp.unlink(lockFilePath).catch(() => {});
                throw writeErr;
            }
        } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code !== 'EEXIST' && !RETRYABLE_RENAME_CODES.has(code ?? '')) throw err;
            let lockMissing = false;
            try {
                const stat = await fsp.stat(lockFilePath);
                consecutiveMissingPermissionErrors = 0;
                if (Date.now() - stat.mtimeMs > staleLockMs) {
                    await fsp.unlink(lockFilePath).catch(() => {});
                }
            } catch (statErr) {
                const statCode = (statErr as NodeJS.ErrnoException)?.code;
                if (statCode === 'ENOENT') {
                    lockMissing = true;
                }
            }
            if (lockMissing && code && code !== 'EEXIST') {
                consecutiveMissingPermissionErrors += 1;
                if (consecutiveMissingPermissionErrors >= 4) {
                    throw err;
                }
            }
            if (Date.now() >= deadline) {
                throw new Error(`Timed out waiting for workspace lock "${path.basename(lockFilePath)}" after ${timeoutMs}ms.`);
            }
            await sleepMs(retryDelayMs);
        }
    }

    try {
        return await fn();
    } finally {
        await handle.close().catch(() => {});
        await fsp.unlink(lockFilePath).catch(() => {});
    }
}
