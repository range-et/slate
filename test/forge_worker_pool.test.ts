import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { batchForgeWorkspace } from '../vscode-extension/src/batch_forge';
import {
    classifyWorkerFailure,
    ForgeWorkerPool,
    listUnapprovedWorkerPairings,
    resolveWorkerPool,
    type ResolvedForgeWorker,
} from '../vscode-extension/src/forge_worker_pool';
import { sanitizeUsageRecord } from '../vscode-extension/src/usage_ledger';
import type { UsageRecord } from '../vscode-extension/src/harness_protocol';
import {
    checkMergeFingerprint,
    computeJobStatus,
    nextWorkerCooldownMs,
    selectNextWorker,
} from '../vscode-extension/src/generated/forge_pool_core';
import { credentialPairingKey, LlamaTransportError } from '../vscode-extension/src/llama_transport';
import { parseConfig, serializeConfig, serializeNode } from '../vscode-extension/src/slate_folder';
import { startFakeLlamaServer, type FakeLlamaServer } from './support/fake_llama_server';

function makeWorker(id: string, concurrency = 2, weight = 1, model = `model-${id}`): ResolvedForgeWorker {
    return {
        id,
        weight,
        config: {
            provider: 'llama.cpp',
            endpoint: `http://127.0.0.1:8080`,
            model,
            hasApiKey: false,
            concurrency,
            timeoutSeconds: 30,
            timeoutMs: 30_000,
            outputTokens: 512,
            contextWindowTokens: 4096,
        },
    };
}

describe('Slate-forged worker-pool & job atoms (generated/forge_pool_core)', () => {
    it('selectNextWorker picks least busy, respects exclusions/cooldowns/full slots, and breaks ties deterministically', () => {
        expect(selectNextWorker([], 1000, [])).toBeNull();
        expect(selectNextWorker([
            { id: 'w1', concurrency: 4, weight: 1, inFlight: 2, cooldownUntilMs: 0 },
            { id: 'w2', concurrency: 4, weight: 1, inFlight: 1, cooldownUntilMs: 0 },
        ], 1000, [])).toBe('w2');
        expect(selectNextWorker([
            { id: 'w1', concurrency: 2, weight: 1, inFlight: 0, cooldownUntilMs: 0 },
            { id: 'w2', concurrency: 2, weight: 1, inFlight: 0, cooldownUntilMs: 2500 },
            { id: 'w3', concurrency: 2, weight: 1, inFlight: 2, cooldownUntilMs: 0 },
            { id: 'w4', concurrency: 2, weight: 1, inFlight: 1, cooldownUntilMs: 0 },
        ], 1000, ['w1'])).toBe('w4');
        expect(selectNextWorker([
            { id: 'z', concurrency: 4, weight: 1, inFlight: 0, cooldownUntilMs: 0 },
            { id: 'b', concurrency: 4, weight: 3, inFlight: 0, cooldownUntilMs: 0 },
            { id: 'a', concurrency: 4, weight: 3, inFlight: 0, cooldownUntilMs: 0 },
        ], 1000, [])).toBe('a');
    });

    it('nextWorkerCooldownMs scales by failure kind and clamps to maxMs', () => {
        expect(nextWorkerCooldownMs('transport', 1, 1000, 30_000)).toBe(1000);
        expect(nextWorkerCooldownMs('rate_limit', 1, 1000, 30_000)).toBe(2000);
        expect(nextWorkerCooldownMs('timeout', 2, 1000, 30_000)).toBe(3000);
        expect(nextWorkerCooldownMs('rate_limit', 12, 1000, 15_000)).toBe(15_000);
        expect(nextWorkerCooldownMs('transport', 1, 0, 10_000)).toBe(0);
    });

    it('computeJobStatus and checkMergeFingerprint roll up states deterministically', () => {
        expect(computeJobStatus([])).toBe('completed');
        expect(computeJobStatus(['queued', 'queued'])).toBe('queued');
        expect(computeJobStatus(['merged', 'forging'])).toBe('running');
        expect(computeJobStatus(['merged', 'queued'])).toBe('running');
        expect(computeJobStatus(['merged', 'skipped'])).toBe('completed');
        expect(computeJobStatus(['merged', 'conflict'])).toBe('partial');
        expect(computeJobStatus(['failed', 'cancelled'])).toBe('cancelled');
        expect(computeJobStatus(['failed'])).toBe('failed');
        expect(checkMergeFingerprint('sha256:a', 'sha256:a')).toBe('ok');
        expect(checkMergeFingerprint('sha256:a', 'sha256:b')).toBe('conflict');
        expect(checkMergeFingerprint('sha256:a', null)).toBe('missing');
        expect(checkMergeFingerprint('sha256:a', '  ')).toBe('missing');
    });
});

describe('slate.json llm.workers parsing & per-worker trust checks (#80)', () => {
    it('round-trips valid llm.workers and rejects raw secrets, duplicate IDs, and bad shapes', () => {
        const cfg = parseConfig(JSON.stringify({
            slate: 3,
            name: 'pool-demo',
            language: 'python',
            llm: {
                workers: [
                    { id: 'local-1', provider: 'llama.cpp', endpoint: 'http://127.0.0.1:8080', model: 'qwen-local', concurrency: 2, weight: 2 },
                    { id: 'openrouter-1', provider: 'openrouter', endpoint: 'https://openrouter.ai/api/v1', model: 'qwen/qwen3-coder-next', apiKeyEnv: 'OPENROUTER_API_KEY', concurrency: 4, weight: 1 },
                ],
            },
        }));
        expect(cfg.llm?.workers).toHaveLength(2);
        const reparsed = parseConfig(serializeConfig(cfg));
        expect(reparsed.llm?.workers).toEqual(cfg.llm?.workers);

        expect(() => parseConfig(JSON.stringify({
            slate: 3, name: 'x', language: 'python',
            llm: { workers: [{ id: 'w1', endpoint: 'http://127.0.0.1:8080', apiKey: 'sk-secret' }] },
        }))).toThrow(/raw API keys/i);

        expect(() => parseConfig(JSON.stringify({
            slate: 3, name: 'x', language: 'python',
            llm: { workers: [{ id: 'dup', endpoint: 'http://127.0.0.1:8080' }, { id: 'dup', endpoint: 'http://127.0.0.1:8081' }] },
        }))).toThrow(/duplicate worker id/i);

        expect(() => parseConfig(JSON.stringify({
            slate: 3, name: 'x', language: 'python',
            llm: { workers: [] },
        }))).toThrow(/1 to 16/);
    });

    it('enforces endpoint safety, workspace trust, and credential pairing approval per worker', () => {
        const projectLlm = {
            workers: [
                { id: 'local', provider: 'llama.cpp' as const, endpoint: 'http://127.0.0.1:8080', model: 'local', concurrency: 2 },
                { id: 'remote', provider: 'openrouter' as const, endpoint: 'https://openrouter.ai/api/v1', model: 'qwen/qwen3-coder-next', apiKeyEnv: 'TEST_POOL_KEY', concurrency: 2 },
            ],
        };
        const env = { TEST_POOL_KEY: 'secret-value' };

        expect(() => resolveWorkerPool({ projectLlm, env, isTrusted: false })).toThrow(/not trusted/i);
        expect(() => resolveWorkerPool({ projectLlm, env, isTrusted: true, approvedCredentialPairings: [] }))
            .toThrow(/Worker "remote".*approval/i);

        const approved = [credentialPairingKey('https://openrouter.ai/api/v1', 'TEST_POOL_KEY')];
        const workers = resolveWorkerPool({ projectLlm, env, isTrusted: true, approvedCredentialPairings: approved });
        expect(workers.map(w => w.id)).toEqual(['local', 'remote']);
        expect(workers[1].config.hasApiKey).toBe(true);

        // Non-loopback plain http is rejected per worker.
        expect(() => resolveWorkerPool({
            projectLlm: { workers: [{ id: 'bad', endpoint: 'http://example.com/v1' }] },
            isTrusted: true,
        })).toThrow(/Worker "bad".*https/i);
    });
});

describe('ForgeWorkerPool scheduling and failover', () => {
    it('enforces per-worker concurrency, fails over on 429/timeout/transport, and does not fail over on 401', async () => {
        let clock = 10_000;
        const pool = new ForgeWorkerPool([makeWorker('w1', 1, 2), makeWorker('w2', 1, 1)], {
            now: () => clock,
            cooldownBaseMs: 500,
            cooldownMaxMs: 5000,
            sleep: async ms => { clock += ms; },
        });

        expect(classifyWorkerFailure(new LlamaTransportError('HTTP 429 rate limit'))).toBe('rate_limit');
        expect(classifyWorkerFailure(new LlamaTransportError('HTTP 401 Unauthorized'))).toBeNull();

        // w1 (higher weight) is picked first, hits 429, cools down, and task fails over to w2.
        const attempts: string[] = [];
        const res = await pool.execute(async worker => {
            attempts.push(worker.id);
            if (worker.id === 'w1') throw new LlamaTransportError('llama.cpp returned HTTP 429');
            return `ok-from-${worker.id}`;
        });
        expect(attempts).toEqual(['w1', 'w2']);
        expect(res).toMatchObject({ value: 'ok-from-w2', workerId: 'w2', model: 'model-w2' });

        // During w1's cooldown, next call goes directly to w2.
        const second = await pool.execute(async worker => worker.id);
        expect(second.workerId).toBe('w2');

        // Once clock advances past cooldown, w1 is eligible again and wins on higher weight.
        clock += 2000;
        const third = await pool.execute(async worker => worker.id);
        expect(third.workerId).toBe('w1');

        // 401 is non-retryable and does not fail over.
        const authAttempts: string[] = [];
        await expect(pool.execute(async worker => {
            authAttempts.push(worker.id);
            throw new LlamaTransportError('llama.cpp returned HTTP 401: Unauthorized');
        })).rejects.toThrow(/401/);
        expect(authAttempts).toEqual(['w1']);
    });
});

describe('Multi-endpoint batchForgeWorkspace integration (#80)', () => {
    let tmpDir: string;
    let servers: FakeLlamaServer[] = [];
    let failServer: http.Server | undefined;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slate-pool-e2e-'));
        fs.mkdirSync(path.join(tmpDir, 'slate', 'nodes'), { recursive: true });
        servers = [];
    });

    afterEach(async () => {
        for (const s of servers) await s.close();
        if (failServer) {
            await new Promise<void>(resolve => failServer!.close(() => resolve()));
            failServer = undefined;
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('spreads packets across two healthy fake servers and fails over when one endpoint returns HTTP 500', async () => {
        const makeReply = (req: Record<string, unknown>) => {
            const prompt = String((req as { messages?: Array<{ content?: string }> }).messages?.[1]?.content ?? '');
            const match = /def (fn_\d+)\(/.exec(prompt);
            const name = match?.[1] ?? 'fn_0';
            return [`### Implementation\n\`\`\`python\ndef ${name}(x: int) -> int:\n    return x + 1\n\`\`\`\n\n### Unit Check\n\`\`\`python\ndef test_${name}():\n    assert ${name}(2) == 3\n\`\`\``];
        };
        const s1 = await startFakeLlamaServer(makeReply, { delayMs: 25 });
        const s2 = await startFakeLlamaServer(makeReply, { delayMs: 25 });
        servers.push(s1, s2);

        fs.writeFileSync(path.join(tmpDir, 'slate', 'slate.json'), JSON.stringify({
            slate: 3,
            name: 'multi-worker',
            language: 'python',
            llm: {
                workers: [
                    { id: 'worker-a', provider: 'llama.cpp', endpoint: s1.url, model: 'qwen-a', concurrency: 2, weight: 1 },
                    { id: 'worker-b', provider: 'llama.cpp', endpoint: s2.url, model: 'qwen-b', concurrency: 2, weight: 1 },
                ],
            },
        }, null, 2));

        for (let i = 0; i < 4; i++) {
            const name = `fn_${i}`;
            fs.writeFileSync(path.join(tmpDir, 'slate', 'nodes', `${name}.json`), serializeNode({
                name,
                intent: `Increment ${name}`,
                contract: 'Returns x + 1',
                imports: [],
                uses: [],
                context: [],
                code: [`def ${name}(x: int) -> int:`, '    raise NotImplementedError'],
                cases: [{ name: 'c1', inputs: { x: 2 }, expected: 3 }],
                examples: [],
                locked: false,
                extra: {},
            }));
        }

        const result = await batchForgeWorkspace({
            workspaceRoot: tmpDir,
            allStubs: true,
            isTrusted: true,
            verify: false,
        });
        expect(result.ok).toBe(true);
        expect(result.forgedCount).toBe(4);
        expect(result.workers).toBe(2);
        expect(s1.requests.length).toBeGreaterThan(0);
        expect(s2.requests.length).toBeGreaterThan(0);
        expect(new Set(result.results.map(r => r.workerId))).toEqual(new Set(['worker-a', 'worker-b']));

        // Now configure one failing HTTP 500 endpoint + one healthy endpoint and verify failover succeeds.
        failServer = http.createServer((_req, res) => {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'upstream down' } }));
        });
        await new Promise<void>(resolve => failServer!.listen(0, '127.0.0.1', resolve));
        const failAddr = failServer.address();
        const failUrl = `http://127.0.0.1:${typeof failAddr === 'object' && failAddr ? failAddr.port : 0}`;

        fs.writeFileSync(path.join(tmpDir, 'slate', 'slate.json'), JSON.stringify({
            slate: 3,
            name: 'failover',
            language: 'python',
            llm: {
                workers: [
                    { id: 'broken', provider: 'llama.cpp', endpoint: failUrl, model: 'bad', concurrency: 2, weight: 4 },
                    { id: 'healthy', provider: 'llama.cpp', endpoint: s1.url, model: 'good', concurrency: 2, weight: 1 },
                ],
            },
        }, null, 2));
        fs.writeFileSync(path.join(tmpDir, 'slate', 'nodes', 'fn_9.json'), serializeNode({
            name: 'fn_9',
            intent: 'Increment fn_9',
            contract: 'Returns x + 1',
            imports: [],
            uses: [],
            context: [],
            code: ['def fn_9(x: int) -> int:', '    raise NotImplementedError'],
            cases: [],
            examples: [],
            locked: false,
            extra: {},
        }));

        const failover = await batchForgeWorkspace({
            workspaceRoot: tmpDir,
            nodeIds: ['fn_9'],
            isTrusted: true,
            verify: false,
        });
        expect(failover.ok).toBe(true);
        expect(failover.results[0]).toMatchObject({ status: 'forged', workerId: 'healthy', model: 'good', written: true });
    });

    it('records workerId in usage sink, lists unapproved worker pairings, and routes packets by worker inputBudgetTokens', async () => {
        const sTight = await startFakeLlamaServer(() => 'unused');
        const sWide = await startFakeLlamaServer(
            ['### Implementation\n```python\ndef big_stub(x: int) -> int:\n    return x + 1\n```\n\n### Unit Check\n```python\ndef test_big_stub():\n    assert big_stub(2) == 3\n```'],
        );
        servers.push(sTight, sWide);

        const unapproved = listUnapprovedWorkerPairings({
            projectLlm: {
                workers: [
                    { id: 'or-1', provider: 'openrouter', endpoint: 'https://openrouter.ai/api/v1', model: 'qwen/qwen3-coder-next', apiKeyEnv: 'OPENROUTER_API_KEY' },
                ],
            },
            env: { OPENROUTER_API_KEY: 'sk-test-secret' },
            isTrusted: true,
        });
        expect(unapproved).toHaveLength(1);
        expect(unapproved[0]).toMatchObject({ id: 'or-1', apiKeyEnv: 'OPENROUTER_API_KEY' });

        fs.writeFileSync(path.join(tmpDir, 'slate', 'slate.json'), JSON.stringify({
            slate: 3,
            name: 'budget-routing',
            language: 'python',
            llm: {
                workers: [
                    { id: 'tight-worker', provider: 'llama.cpp', endpoint: sTight.url, model: 'small', inputBudgetTokens: 256, weight: 4 },
                    { id: 'wide-worker', provider: 'llama.cpp', endpoint: sWide.url, model: 'large', inputBudgetTokens: 1200, weight: 1 },
                ],
            },
        }, null, 2));
        fs.writeFileSync(path.join(tmpDir, 'slate', 'nodes', 'big_stub.json'), serializeNode({
            name: 'big_stub',
            intent: `Increment x by one. ${'detailed specification '.repeat(60)}`,
            contract: 'Returns x + 1 for any integer input.',
            imports: [],
            uses: [],
            context: [],
            code: ['def big_stub(x: int) -> int:', '    raise NotImplementedError'],
            cases: [{ name: 'c1', inputs: { x: 2 }, expected: 3 }],
            examples: [],
            locked: false,
            extra: {},
        }));

        const usageRecords: UsageRecord[] = [];
        const res = await batchForgeWorkspace({
            workspaceRoot: tmpDir,
            nodeIds: ['big_stub'],
            isTrusted: true,
            verify: false,
            usageSink: { record: rec => usageRecords.push(rec) },
        });
        expect(res.ok).toBe(true);
        expect(res.results[0]).toMatchObject({ status: 'forged', workerId: 'wide-worker', model: 'large', written: true });
        expect(sTight.requests.length).toBe(0);
        expect(sWide.requests.length).toBe(1);
        expect(usageRecords.length).toBe(1);
        expect(usageRecords[0].workerId).toBe('wide-worker');
        expect(sanitizeUsageRecord(usageRecords[0])?.workerId).toBe('wide-worker');
    });
});
