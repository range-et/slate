import { downloadAndUnzipVSCode } from '@vscode/test-electron';

/** VS Code build every Extension Host and workbench QA run uses. CI keys its download cache on this file. */
export const TEST_VSCODE_VERSION = '1.139.0';

export interface DownloadTestVSCodeOptions {
    attempts?: number;
    retryDelayMs?: number;
    download?: (version: string) => Promise<string>;
    sleep?: (ms: number) => Promise<void>;
    warn?: (message: string) => void;
}

/**
 * Resolve the pinned VS Code executable, retrying transient update-server failures.
 *
 * A cold download contacts update.code.visualstudio.com; one dropped connection
 * (ETIMEDOUT, ECONNRESET) must not fail the whole launch gate.
 */
export async function downloadTestVSCode(options: DownloadTestVSCodeOptions = {}): Promise<string> {
    const {
        attempts = 3,
        retryDelayMs = 5_000,
        download = downloadAndUnzipVSCode,
        sleep = ms => new Promise<void>(resolve => setTimeout(resolve, ms)),
        warn = console.warn,
    } = options;
    if (!Number.isInteger(attempts) || attempts < 1) throw new Error('VS Code download attempts must be a positive integer');
    if (!Number.isFinite(retryDelayMs) || retryDelayMs < 0) throw new Error('VS Code download retry delay must be non-negative');
    for (let attempt = 1; ; attempt++) {
        try {
            return await download(TEST_VSCODE_VERSION);
        } catch (error) {
            if (attempt >= attempts) throw error;
            const delay = retryDelayMs * attempt;
            const reason = error instanceof Error ? error.message || error.name : String(error);
            warn(`VS Code ${TEST_VSCODE_VERSION} download attempt ${attempt}/${attempts} failed (${reason}); retrying in ${delay}ms.`);
            await sleep(delay);
        }
    }
}
