import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { UsageRecord } from '../vscode-extension/src/harness_protocol';
import {
    buildUsageRecord,
    estimateTokensFromChars,
    parseTimingsFromChunk,
    parseUsageFromChunk,
    streamLlamaCompletion,
    usageOutcomeFor,
    type UsageSink,
} from '../vscode-extension/src/llama_transport';
import { formatTokenCount, formatUsd } from '../vscode-extension/src/generated/usage_core';
import {
    aggregateUsage,
    breakdownUsage,
    parseLedgerText,
    resolveSafeLedgerPaths,
    sanitizeUsageRecord,
    UsageLedger,
} from '../vscode-extension/src/usage_ledger';
import { startFakeLlamaServer, type FakeLlamaServer } from './support/fake_llama_server';

function rec(overrides: Partial<UsageRecord> = {}): UsageRecord {
    return {
        ts: '2026-12-09T10:00:00.000Z', operation: 'forge', provider: 'openrouter', model: 'qwen/qwen3-coder-next',
        host: 'openrouter.ai', promptTokens: 100, completionTokens: 50, durationMs: 1000, outcome: 'ok', estimated: false,
        ...overrides,
    };
}

class MemorySink implements UsageSink {
    records: UsageRecord[] = [];
    record(record: UsageRecord): void { this.records.push(record); }
}

describe('Slate-forged usage atoms (generated/usage_core)', () => {
    it('parses OpenAI/OpenRouter usage chunks, ignoring invalid numbers', () => {
        expect(parseUsageFromChunk({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 7.4, prompt_tokens_details: { cached_tokens: 3 }, cost: 0.0012 } }))
            .toEqual({ promptTokens: 12, completionTokens: 7, cachedTokens: 3, cost: 0.0012 });
        expect(parseUsageFromChunk({ usage: { prompt_tokens: -1, completion_tokens: 5, cost: 'free' } })).toEqual({ completionTokens: 5 });
        expect(parseUsageFromChunk({ usage: { prompt_tokens: Number.NaN } })).toBeNull();
        expect(parseUsageFromChunk({ choices: [{ delta: { content: 'x' } }] })).toBeNull();
        expect(parseUsageFromChunk(null)).toBeNull();
        expect(parseUsageFromChunk('usage')).toBeNull();
    });

    it('parses llama.cpp timings as a fallback', () => {
        expect(parseTimingsFromChunk({ timings: { prompt_n: 120, predicted_n: 40 } })).toEqual({ promptTokens: 120, completionTokens: 40 });
        expect(parseTimingsFromChunk({ timings: { prompt_n: 9, predicted_n: 'n/a' } })).toEqual({ promptTokens: 9 });
        expect(parseTimingsFromChunk({ timings: {} })).toBeNull();
        expect(parseTimingsFromChunk({ usage: {} })).toBeNull();
    });

    it('estimates tokens, maps outcomes and formats counts and cost', () => {
        expect([estimateTokensFromChars(''), estimateTokensFromChars('abcd'), estimateTokensFromChars('abcde')]).toEqual([0, 1, 2]);
        expect(usageOutcomeFor(true, 'length', true)).toBe('cancelled');
        expect(usageOutcomeFor(false, 'length', true)).toBe('truncated');
        expect(usageOutcomeFor(false, 'stop', true)).toBe('ok');
        expect(usageOutcomeFor(false, null, false)).toBe('error');
        expect([0, -5, 999, 1000, 1234, 12345, 3456789, 45_000_000, Number.NaN].map(formatTokenCount))
            .toEqual(['0', '0', '999', '1k', '1.2k', '12k', '3.5M', '45M', '0']);
        expect([0, -1, 0.0004, 0.01, 1.234].map(formatUsd)).toEqual(['$0.00', '$0.00', '<$0.01', '$0.01', '$1.23']);
    });
});

describe('buildUsageRecord', () => {
    const base = {
        usage: { sink: new MemorySink(), operation: 'forge' as const, nodeId: 'math/clamp', attempt: 2 },
        endpoint: 'https://user@openrouter.ai/api/v1?key=secret', model: 'qwen', systemText: 'sys', promptText: 'prompt text', // slate-pii-ignore
        receivedText: 'out', succeeded: true, cancelled: false, durationMs: 12.6, now: new Date('2026-12-09T00:00:00Z'),
    };

    it('prefers reported usage, keeps only the endpoint host, and carries cost/cache/node/attempt', () => {
        const record = buildUsageRecord({ ...base, reported: { promptTokens: 10, completionTokens: 4, cachedTokens: 2, cost: 0.5 } });
        expect(record).toMatchObject({
            host: 'openrouter.ai', provider: 'openrouter', promptTokens: 10, completionTokens: 4, cachedTokens: 2, cost: 0.5,
            nodeId: 'math/clamp', attempt: 2, outcome: 'ok', estimated: false, durationMs: 13, ts: '2026-12-09T00:00:00.000Z',
        });
        expect(JSON.stringify(record)).not.toContain('secret');
    });

    it('falls back to llama.cpp timings, then to a chars/4 estimate', () => {
        expect(buildUsageRecord({ ...base, timings: { promptTokens: 7, completionTokens: 3 } })).toMatchObject({ promptTokens: 7, completionTokens: 3, estimated: false });
        expect(buildUsageRecord({ ...base, finishReason: 'length' })).toMatchObject({ promptTokens: 4, completionTokens: 1, estimated: true, outcome: 'truncated' });
        expect(buildUsageRecord({ ...base, endpoint: 'not a url', succeeded: false }).host).toBe('');
    });
});

describe('streamLlamaCompletion usage capture', () => {
    let server: FakeLlamaServer | undefined;
    afterEach(async () => { await server?.close(); server = undefined; });

    it('requests include_usage and records exactly one record per request (estimated when no usage is sent)', async () => {
        server = await startFakeLlamaServer(['def f() -> int:\n', '    return 1\n']);
        const sink = new MemorySink();
        const text = await streamLlamaCompletion('prompt', {
            endpoint: server.url, model: 'tiny', outputTokens: 64, timeoutMs: 5000, usage: { sink, operation: 'generate', nodeId: 'f' },
        }, new AbortController().signal, () => {});
        expect(text).toContain('return 1');
        expect(server.requests[0]).toMatchObject({ stream: true, stream_options: { include_usage: true } });
        expect(server.requests[0]).not.toHaveProperty('usage');
        expect(sink.records).toHaveLength(1);
        expect(sink.records[0]).toMatchObject({ operation: 'generate', nodeId: 'f', outcome: 'ok', estimated: true, host: new URL(server.url).host });
    });

    it('records an error outcome when the stream fails and never lets a throwing sink break the completion', async () => {
        server = await startFakeLlamaServer([], { streamError: 'boom' });
        const sink = new MemorySink();
        await expect(streamLlamaCompletion('p', { endpoint: server.url, model: 'm', outputTokens: 8, timeoutMs: 5000, usage: { sink, operation: 'forge' } },
            new AbortController().signal, () => {})).rejects.toThrow('boom');
        expect(sink.records.map(r => r.outcome)).toEqual(['error']);
        await server.close();

        server = await startFakeLlamaServer(['ok']);
        const throwing: UsageSink = { record() { throw new Error('disk full'); } };
        await expect(streamLlamaCompletion('p', { endpoint: server.url, model: 'm', outputTokens: 8, timeoutMs: 5000, usage: { sink: throwing, operation: 'forge' } },
            new AbortController().signal, () => {})).resolves.toBe('ok');
    });

    it('records cancelled when the caller aborts', async () => {
        server = await startFakeLlamaServer(['slow'], { delayMs: 500 });
        const sink = new MemorySink();
        const controller = new AbortController();
        const pending = streamLlamaCompletion('p', { endpoint: server.url, model: 'm', outputTokens: 8, timeoutMs: 5000, usage: { sink, operation: 'describe' } },
            controller.signal, () => {});
        setTimeout(() => controller.abort(), 50);
        await expect(pending).rejects.toThrow('cancelled');
        expect(sink.records.map(r => r.outcome)).toEqual(['cancelled']);
    });
});

describe('usage ledger', () => {
    let root: string;
    beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'slate-usage-')); });
    afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

    it('sanitizes untrusted records and skips malformed, oversized or invalid ledger lines', () => {
        expect(sanitizeUsageRecord(rec({ model: 'm\u0000odel', promptTokens: 1e12 }))).toMatchObject({ model: 'model', promptTokens: 1e9 });
        expect(sanitizeUsageRecord({ ...rec(), operation: 'hack' })).toBeNull();
        expect(sanitizeUsageRecord({ ...rec(), ts: 'yesterday' })).toBeNull();
        expect(sanitizeUsageRecord([])).toBeNull();
        const text = [JSON.stringify(rec()), '{bad json', JSON.stringify({ ...rec(), estimated: 'no' }), `{"x":"${'a'.repeat(5000)}"}`, ''].join('\n');
        const parsed = parseLedgerText(text);
        expect(parsed.records).toHaveLength(1);
        expect(parsed.skippedLines).toBe(3);
    });

    it('aggregates session/today/all-time totals, wasted tokens and sorted bounded breakdowns', () => {
        const now = new Date(2026, 11, 9, 15, 0, 0);
        const todayTs = new Date(2026, 11, 9, 9, 0, 0).toISOString();
        const records = [
            rec({ ts: new Date(2026, 11, 1).toISOString(), model: 'a', nodeId: 'x', cost: 1 }),
            rec({ ts: todayTs, model: 'b', nodeId: 'y', outcome: 'error', promptTokens: 300, completionTokens: 0 }),
            rec({ ts: todayTs, model: 'b', nodeId: 'y', estimated: true }),
        ];
        const summary = aggregateUsage(records, records.slice(2), { now, nodeLimit: 1, recentLimit: 2, skippedLines: 4 });
        expect(summary.allTime).toMatchObject({ requests: 3, totalTokens: 600, cost: 1, wastedTokens: 300, estimatedRequests: 1 });
        expect(summary.today).toMatchObject({ requests: 2, totalTokens: 450 });
        expect(summary.session).toMatchObject({ requests: 1, totalTokens: 150 });
        expect(summary.byModel.map(row => row.key)).toEqual(['b', 'a']);
        expect(summary.byNode).toHaveLength(1);
        expect(summary.recent).toHaveLength(2);
        expect(summary.skippedLines).toBe(4);
        expect(breakdownUsage(records, () => undefined, 5)).toEqual([]);
    });

    it('appends serialized lines under concurrency, writes a .gitignore, and summarizes with the session', async () => {
        const ledger = new UsageLedger(root);
        const seen: string[] = [];
        ledger.onRecord(record => seen.push(record.nodeId ?? ''));
        for (let i = 0; i < 25; i++) ledger.record(rec({ nodeId: `n${i}` }));
        ledger.record({ ...rec(), operation: 'nope' } as unknown as UsageRecord);
        await ledger.flush();
        const lines = fs.readFileSync(ledger.ledgerPath, 'utf8').trim().split('\n');
        expect(lines).toHaveLength(25);
        for (const line of lines) expect(() => JSON.parse(line)).not.toThrow();
        expect(fs.readFileSync(path.join(root, '.slate', 'usage', '.gitignore'), 'utf8')).toBe('*\n');
        expect(seen).toHaveLength(25);
        const summary = await ledger.summarize();
        expect(summary.allTime.requests).toBe(25);
        expect(summary.session.requests).toBe(25);
        // A fresh instance (new session) still sees the persisted ledger.
        expect((await new UsageLedger(root).summarize()).session.requests).toBe(0);
    });

    it('returns an empty summary without creating files when no ledger exists', async () => {
        const summary = await new UsageLedger(root).summarize();
        expect(summary.allTime.requests).toBe(0);
        expect(fs.existsSync(path.join(root, '.slate'))).toBe(false);
        expect(resolveSafeLedgerPaths(root, false)).toBeNull();
    });

    it('streams the full ledger across chunk boundaries without dropping older all-time totals', async () => {
        const usageDir = path.join(root, '.slate', 'usage');
        fs.mkdirSync(usageDir, { recursive: true });
        const lines: string[] = [];
        for (let i = 0; i < 30; i++) {
            lines.push(JSON.stringify(rec({
                ts: new Date(2026, 0, 1, 0, i).toISOString(),
                nodeId: i === 0 ? 'earliest_node' : `node_${i}`,
                promptTokens: 100,
                completionTokens: 50,
                cost: 0.01,
            })));
            if (i === 10) lines.push(`{"oversized":"${'x'.repeat(5000)}"}`);
        }
        const ledgerPath = path.join(usageDir, 'ledger.jsonl');
        fs.writeFileSync(ledgerPath, `${lines.join('\n')}\n`, 'utf8');
        expect(fs.statSync(ledgerPath).size).toBeGreaterThan(8 * 1024);

        // Small chunk size (1024 bytes) forces multi-chunk streaming across the entire file.
        const ledger = new UsageLedger(root, { maxReadBytes: 1024 });
        const summary = await ledger.summarize({ recentLimit: 3, nodeLimit: 50 });
        expect(summary.allTime.requests).toBe(30);
        expect(summary.allTime.totalTokens).toBe(4500);
        expect(summary.allTime.cost).toBeCloseTo(0.3, 6);
        expect(summary.skippedLines).toBe(1);
        expect(summary.byNode.some(row => row.key === 'earliest_node')).toBe(true);
        expect(summary.recent).toHaveLength(3);
        expect(summary.recent[0].nodeId).toBe('node_29');

        // Hard scan ceiling stops early on oversized untrusted ledgers and surfaces an explicit warning.
        const capped = await new UsageLedger(root, { maxReadBytes: 1024, maxScanBytes: 2048 }).summarize();
        expect(capped.allTime.requests).toBeLessThan(30);
        expect(capped.allTime.requests).toBeGreaterThan(0);
        expect(capped.error).toMatch(/scan limit/i);

        // Distinct breakdown keys are capped and overflow rolls into "(other)".
        const many = Array.from({ length: 2050 }, (_, i) => rec({ nodeId: `u_${i}`, promptTokens: 1, completionTokens: 0 }));
        const bounded = aggregateUsage(many, [], { nodeLimit: 5 });
        expect(bounded.allTime.requests).toBe(2050);
        expect(bounded.byNode[0]).toMatchObject({ key: '(other)', requests: 50 });
    });

    it('refuses a symlinked .slate directory and reports the error instead of writing through it', async () => {
        const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'slate-usage-outside-'));
        try {
            try {
                fs.symlinkSync(outside, path.join(root, '.slate'), 'junction');
            } catch {
                return; // Symlinks/junctions unavailable in this environment.
            }
            const ledger = new UsageLedger(root);
            ledger.record(rec());
            await ledger.flush();
            expect(ledger.lastError).toMatch(/symlink/i);
            expect(fs.existsSync(path.join(outside, 'usage'))).toBe(false);
            const summary = await ledger.summarize();
            expect(summary.error).toMatch(/symlink/i);
            expect(summary.allTime.requests).toBe(1); // falls back to session records
        } finally {
            fs.rmSync(outside, { recursive: true, force: true });
        }
    });
});
