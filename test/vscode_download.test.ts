import { describe, expect, it, vi } from 'vitest';
import { downloadTestVSCode, TEST_VSCODE_VERSION } from '../vscode-extension/src/test/vscode_download';

function harness(outcomes: Array<string | unknown>) {
    const versions: string[] = [];
    const sleeps: number[] = [];
    const warnings: string[] = [];
    const download = vi.fn(async (version: string) => {
        versions.push(version);
        const next = outcomes.shift();
        if (typeof next === 'string') return next;
        throw next;
    });
    return {
        versions,
        sleeps,
        warnings,
        download,
        options: {
            download,
            retryDelayMs: 100,
            sleep: async (ms: number) => { sleeps.push(ms); },
            warn: (message: string) => { warnings.push(message); },
        },
    };
}

describe('downloadTestVSCode', () => {
    it('pins VS Code 1.139.0', () => {
        expect(TEST_VSCODE_VERSION).toBe('1.139.0');
    });

    it('returns the executable from the first successful download without waiting', async () => {
        const h = harness(['/cache/code']);
        await expect(downloadTestVSCode(h.options)).resolves.toBe('/cache/code');
        expect(h.versions).toEqual(['1.139.0']);
        expect(h.sleeps).toEqual([]);
        expect(h.warnings).toEqual([]);
    });

    it('retries a transient network failure with linear backoff and returns the later success', async () => {
        const timeout = Object.assign(new Error('connect ETIMEDOUT 150.171.110.195:443'), { code: 'ETIMEDOUT' });
        const h = harness([timeout, new Error('socket hang up'), '/cache/code']);
        await expect(downloadTestVSCode(h.options)).resolves.toBe('/cache/code');
        expect(h.versions).toEqual(['1.139.0', '1.139.0', '1.139.0']);
        expect(h.sleeps).toEqual([100, 200]);
        expect(h.warnings).toEqual([
            'VS Code 1.139.0 download attempt 1/3 failed (connect ETIMEDOUT 150.171.110.195:443); retrying in 100ms.',
            'VS Code 1.139.0 download attempt 2/3 failed (socket hang up); retrying in 200ms.',
        ]);
    });

    it('rethrows the last error once every attempt fails', async () => {
        const last = new Error('still offline');
        const h = harness([new Error('offline'), new Error('offline again'), last, '/never']);
        await expect(downloadTestVSCode(h.options)).rejects.toBe(last);
        expect(h.download).toHaveBeenCalledTimes(3);
        expect(h.sleeps).toEqual([100, 200]);
    });

    it('does not retry when only one attempt is allowed', async () => {
        const failure = new Error('offline');
        const h = harness([failure, '/never']);
        await expect(downloadTestVSCode({ ...h.options, attempts: 1 })).rejects.toBe(failure);
        expect(h.download).toHaveBeenCalledTimes(1);
        expect(h.sleeps).toEqual([]);
    });

    it('describes AggregateError and non-Error rejections in the retry warning', async () => {
        // Node reports dual-stack connect timeouts as an AggregateError with an empty message.
        const aggregate = new AggregateError([new Error('ETIMEDOUT')], '');
        const h = harness([aggregate, 503, '/cache/code']);
        await expect(downloadTestVSCode(h.options)).resolves.toBe('/cache/code');
        expect(h.warnings).toEqual([
            'VS Code 1.139.0 download attempt 1/3 failed (AggregateError); retrying in 100ms.',
            'VS Code 1.139.0 download attempt 2/3 failed (503); retrying in 200ms.',
        ]);
    });

    it.each([0, -1, 1.5, Number.NaN])('rejects %s attempts before downloading', async attempts => {
        const h = harness(['/never']);
        await expect(downloadTestVSCode({ ...h.options, attempts })).rejects.toThrow(
            'VS Code download attempts must be a positive integer',
        );
        expect(h.download).not.toHaveBeenCalled();
    });

    it.each([-1, Number.POSITIVE_INFINITY, Number.NaN])('rejects a %s retry delay before downloading', async retryDelayMs => {
        const h = harness(['/never']);
        await expect(downloadTestVSCode({ ...h.options, retryDelayMs })).rejects.toThrow(
            'VS Code download retry delay must be non-negative',
        );
        expect(h.download).not.toHaveBeenCalled();
    });

    it('accepts a zero retry delay', async () => {
        const h = harness([new Error('offline'), '/cache/code']);
        await expect(downloadTestVSCode({ ...h.options, retryDelayMs: 0 })).resolves.toBe('/cache/code');
        expect(h.sleeps).toEqual([0]);
    });
});
