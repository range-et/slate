/**
 * Atomic file writes & lightweight cross-process lockfile retry for concurrent
 * multi-agent / 3-tier swarm workflows (e.g. parallel sub-architects writing
 * `slate/layout.json` or `.slate/usage.json` in the same workspace).
 */
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';

const RETRYABLE_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'UNKNOWN']);
const WINDOWS_UNKNOWN_ERRNO = -4094;
const FS_RETRY_DELAYS_MS = [15, 30, 60, 120, 240] as const;

function sleepMs(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/** True for transient Windows/NTFS sharing, antivirus, or indexer errors (`EPERM`, `EBUSY`, `EACCES`, `UNKNOWN` / errno `-4094`). */
export function isRetryableFsError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const e = err as NodeJS.ErrnoException;
    return (typeof e.code === 'string' && RETRYABLE_FS_CODES.has(e.code)) || e.errno === WINDOWS_UNKNOWN_ERRNO;
}

async function withFsRetry<T>(operation: () => Promise<T>): Promise<T> {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= FS_RETRY_DELAYS_MS.length; attempt++) {
        try {
            return await operation();
        } catch (err) {
            lastErr = err;
            if (isRetryableFsError(err) && attempt < FS_RETRY_DELAYS_MS.length) {
                await sleepMs(FS_RETRY_DELAYS_MS[attempt]);
                continue;
            }
            throw err;
        }
    }
    throw lastErr;
}

/** Read a UTF-8 file with bounded backoff retries on transient Windows FS errors. */
export async function readFileWithRetry(filePath: string): Promise<string> {
    return withFsRetry(() => fs.promises.readFile(filePath, 'utf8'));
}

/** Write UTF-8 content via temp file + rename (retrying transient Windows open/write/rename errors including UNKNOWN -4094). */
export async function writeFileAtomic(targetPath: string, content: string): Promise<void> {
    const dir = path.dirname(targetPath);
    await fs.promises.mkdir(dir, { recursive: true });
    const tmpPath = path.join(dir, `.${path.basename(targetPath)}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`);
    try {
        await withFsRetry(() => fs.promises.writeFile(tmpPath, content, 'utf8'));
        await withFsRetry(() => fs.promises.rename(tmpPath, targetPath));
    } catch (err) {
        await fs.promises.unlink(tmpPath).catch(() => {});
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

    await fs.promises.mkdir(path.dirname(lockFilePath), { recursive: true });
    let handle: fs.promises.FileHandle | null = null;
    let consecutiveMissingPermissionErrors = 0;
    while (!handle) {
        try {
            handle = await fs.promises.open(lockFilePath, 'wx');
            try {
                await handle.writeFile(JSON.stringify({ pid: process.pid, ts: Date.now() }), 'utf8');
            } catch (writeErr) {
                await handle.close().catch(() => {});
                handle = null;
                await fs.promises.unlink(lockFilePath).catch(() => {});
                throw writeErr;
            }
        } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code;
            if (code !== 'EEXIST' && !isRetryableFsError(err)) throw err;
            let lockMissing = false;
            try {
                const stat = await fs.promises.stat(lockFilePath);
                consecutiveMissingPermissionErrors = 0;
                if (Date.now() - stat.mtimeMs > staleLockMs) {
                    await fs.promises.unlink(lockFilePath).catch(() => {});
                }
            } catch (statErr) {
                const statCode = (statErr as NodeJS.ErrnoException)?.code;
                if (statCode === 'ENOENT') {
                    lockMissing = true;
                }
            }
            if (lockMissing && code !== 'EEXIST') {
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
        await fs.promises.unlink(lockFilePath).catch(() => {});
    }
}
