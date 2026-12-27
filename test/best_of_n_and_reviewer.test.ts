import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { batchForgeWorkspace } from '../vscode-extension/src/batch_forge';
import {
    DEFAULT_DECISION_MODEL,
    JevDecisionProvider,
    resolveDecisionReviewer,
    resolveJevEndpoint,
    reviewForgedCandidate,
    StructuredLlmDecisionProvider,
    validateDecisionAnswers,
} from '../vscode-extension/src/decision_reviewer';
import { ForgeJobManager } from '../vscode-extension/src/forge_jobs';
import { credentialPairingKey } from '../vscode-extension/src/llama_transport';
import { readNodeFromDiskSync } from '../vscode-extension/src/node_storage';
import {
    findTopTiedIds,
    formatReviewerFeedback,
    rankCandidates,
    shouldFlagWeakCases,
    type CandidateScore,
} from '../vscode-extension/src/generated/forge_policy_core';
import type { UsageRecord } from '../vscode-extension/src/harness_protocol';
import { parseConfig, parseNode, serializeConfig, serializeNode } from '../vscode-extension/src/slate_folder';
import { startFakeLlamaServer, type FakeLlamaServer } from './support/fake_llama_server';

function makeCandidate(overrides: Partial<CandidateScore> & { id: string }): CandidateScore {
    return {
        gatesPassed: true,
        mutationScore: 1,
        complexity: 1,
        loc: 4,
        tokens: 100,
        durationMs: 20,
        ...overrides,
    };
}

describe('Slate-forged forge_policy_core atoms (#82, #83)', () => {
    it('rankCandidates excludes failed gates and ranks deterministically with tie-breaks', () => {
        const items: CandidateScore[] = [
            makeCandidate({ id: 'A', gatesPassed: false, mutationScore: 1, complexity: 1, loc: 1 }),
            makeCandidate({ id: 'B', mutationScore: 0.75, complexity: 1, loc: 3 }),
            makeCandidate({ id: 'C', mutationScore: 1.0, complexity: 3, loc: 5 }),
            makeCandidate({ id: 'D', mutationScore: 1.0, complexity: 2, loc: 8 }),
            makeCandidate({ id: 'E', mutationScore: 1.0, complexity: 2, loc: 4, tokens: 120 }),
            makeCandidate({ id: 'F', mutationScore: 1.0, complexity: 2, loc: 4, tokens: 90 }),
        ];
        expect(rankCandidates(items, ['mutation', 'complexity', 'loc', 'tokens'])).toEqual(['F', 'E', 'D', 'C', 'B']);

        // Identical metrics break ties lexicographically by id.
        const tied: CandidateScore[] = [
            makeCandidate({ id: 'B' }),
            makeCandidate({ id: 'A' }),
        ];
        expect(rankCandidates(tied, ['mutation', 'complexity', 'loc', 'tokens', 'latency'])).toEqual(['A', 'B']);
    });

    it('findTopTiedIds returns only passing candidates tied for first across metricOrder', () => {
        const items: CandidateScore[] = [
            makeCandidate({ id: 'C', mutationScore: 1, complexity: 2, loc: 5, tokens: 120 }),
            makeCandidate({ id: 'A', mutationScore: 1, complexity: 2, loc: 5, tokens: 90 }),
            makeCandidate({ id: 'B', mutationScore: 1, complexity: 3, loc: 4, tokens: 50 }),
            makeCandidate({ id: 'Z', gatesPassed: false, mutationScore: 1, complexity: 1, loc: 1 }),
        ];
        expect(findTopTiedIds(items, ['mutation', 'complexity', 'loc'])).toEqual(['A', 'C']);
        expect(findTopTiedIds(items, ['mutation', 'complexity', 'loc', 'tokens'])).toEqual(['A']);
        expect(findTopTiedIds([makeCandidate({ id: 'X', gatesPassed: false })], ['mutation'])).toEqual([]);
    });

    it('formatReviewerFeedback and shouldFlagWeakCases enforce confidence and bounds', () => {
        expect(formatReviewerFeedback('off_by_one', 0.85, 0.7)).toBe('Reviewer hint: likely_issue=off_by_one (p=0.85).');
        expect(formatReviewerFeedback('none', 0.99, 0.7)).toBe('');
        expect(formatReviewerFeedback('', 0.99, 0.7)).toBe('');
        expect(formatReviewerFeedback('off_by_one', 0.69, 0.7)).toBe('');
        expect(formatReviewerFeedback('off_by_one', 1.2, 0.7)).toBe('');
        expect(formatReviewerFeedback('off_by_one', Number.NaN, 0.7)).toBe('');

        expect(shouldFlagWeakCases(false, 0.8, 0.7)).toBe(true);
        expect(shouldFlagWeakCases(false, 0.65, 0.7)).toBe(false);
        expect(shouldFlagWeakCases(true, 0.99, 0.7)).toBe(false);
        expect(shouldFlagWeakCases(false, -0.1, 0.7)).toBe(false);
    });
});

describe('slate.json forge.policy schema (#82, #83)', () => {
    it('round-trips valid forge.policy and rejects raw secrets and invalid bounds', () => {
        const config = parseConfig(JSON.stringify({
            slate: 3,
            name: 'policy-demo',
            language: 'python',
            forge: {
                policy: {
                    candidates: 3,
                    metric: ['mutation', 'complexity', 'loc', 'tokens'],
                    autoMerge: true,
                    reviewer: {
                        enabled: true,
                        provider: 'jev',
                        endpoint: 'https://api.jevai.net/v1',
                        apiKeyEnv: 'JEV_API_KEY',
                        when: 'tie',
                        minConfidence: 0.75,
                        timeoutSeconds: 10,
                    },
                },
            },
        }));
        expect(config.forge?.policy?.candidates).toBe(3);
        expect(config.forge?.policy?.reviewer?.minConfidence).toBe(0.75);
        expect(parseConfig(serializeConfig(config))).toEqual(config);

        expect(() => parseConfig(JSON.stringify({
            slate: 3, name: 'bad', language: 'python',
            forge: { policy: { candidates: 9 } },
        }))).toThrow(/candidates/);

        expect(() => parseConfig(JSON.stringify({
            slate: 3, name: 'bad', language: 'python',
            forge: { policy: { reviewer: { apiKey: 'sk-raw-secret' } } },
        }))).toThrow(/raw secret/);

        expect(() => parseConfig(JSON.stringify({
            slate: 3, name: 'bad', language: 'python',
            forge: { policy: { reviewer: { minConfidence: 1.5 } } },
        }))).toThrow(/minConfidence/);
    });
});

describe('Decision reviewer validation & adapters (#83)', () => {
    const servers: http.Server[] = [];

    afterEach(async () => {
        while (servers.length > 0) {
            const s = servers.pop()!;
            await new Promise<void>(resolve => s.close(() => resolve()));
        }
    });

    it('is disabled by default and strictly validates choices and [0, 1] probabilities', () => {
        expect(resolveDecisionReviewer({ isTrusted: true })).toBeNull();
        expect(resolveDecisionReviewer({ reviewer: { enabled: false, provider: 'jev' }, isTrusted: true })).toBeNull();
        expect(resolveDecisionReviewer({ reviewer: { enabled: true, provider: 'jev', endpoint: 'http://127.0.0.1:9999' }, isTrusted: false })).toBeNull();

        const questions = [{ id: 'q1', prompt: 'Pick', choices: ['A', 'B'] }];
        expect(validateDecisionAnswers(questions, [{ questionId: 'q1', answer: 'A', probability: 0.9 }]))
            .toEqual([{ questionId: 'q1', answer: 'A', probability: 0.9 }]);
        expect(() => validateDecisionAnswers(questions, [{ questionId: 'q1', answer: 'C', probability: 0.9 }]))
            .toThrow(/outside declared choices/);
        expect(() => validateDecisionAnswers(questions, [{ questionId: 'q1', answer: 'A', probability: 1.5 }]))
            .toThrow(/finite number in \[0, 1\]/);
        expect(() => validateDecisionAnswers(questions, [{ questionId: 'q1', answer: 'A', probability: -0.01 }]))
            .toThrow(/finite number in \[0, 1\]/);
        expect(() => validateDecisionAnswers(questions, [])).toThrow(/omitted answer/);
    });

    it('defaults enabled reviewers to OpenRouter deepseek/deepseek-v4.1-flash, disables OpenRouter reasoning, and preserves Jev opt-in', async () => {
        expect(DEFAULT_DECISION_MODEL).toBe('deepseek/deepseek-v4.1-flash');

        // Default provider resolution when provider, endpoint & model are omitted (requires approved OpenRouter pairing + key)
        const orPairing = credentialPairingKey('https://openrouter.ai/api/v1', 'OPENROUTER_API_KEY');
        const resolvedDefault = resolveDecisionReviewer({
            reviewer: { enabled: true },
            isTrusted: true,
            env: { OPENROUTER_API_KEY: 'test-key-not-real' },
            approvedCredentialPairings: [orPairing],
        });
        expect(resolvedDefault).not.toBeNull();
        expect(resolvedDefault!.provider).toBeInstanceOf(StructuredLlmDecisionProvider);
        expect(resolvedDefault!.provider.provider).toBe('openrouter');

        // Explicit provider: 'jev' continues to resolve JevDecisionProvider
        const jevPairing = credentialPairingKey('https://openrouter.ai/api/alpha/decisions', 'OPENROUTER_API_KEY');
        const resolvedJev = resolveDecisionReviewer({
            reviewer: { enabled: true, provider: 'jev', apiKeyEnv: 'OPENROUTER_API_KEY' },
            isTrusted: true,
            env: { OPENROUTER_API_KEY: 'test-key-not-real' },
            approvedCredentialPairings: [jevPairing],
        });
        expect(resolvedJev).not.toBeNull();
        expect(resolvedJev!.provider).toBeInstanceOf(JevDecisionProvider);
        expect(resolvedJev!.provider.provider).toBe('jev');

        // Explicit provider: 'openai' defaults apiKeyEnv to OPENAI_API_KEY and model to gpt-4o-mini
        const openaiPairing = credentialPairingKey('https://api.openai.com/v1', 'OPENAI_API_KEY');
        const resolvedOpenAiDefault = resolveDecisionReviewer({
            reviewer: { enabled: true, provider: 'openai' },
            isTrusted: true,
            env: { OPENAI_API_KEY: 'test-openai-not-real' },
            approvedCredentialPairings: [openaiPairing],
        });
        expect(resolvedOpenAiDefault).not.toBeNull();
        expect(resolvedOpenAiDefault!.provider).toBeInstanceOf(StructuredLlmDecisionProvider);
        expect(resolvedOpenAiDefault!.provider.provider).toBe('openai');

        // Verify wire payloads through resolveDecisionReviewer (no explicit model):
        // - omitted provider + loopback endpoint -> infers llama.cpp (works even with OPENROUTER_API_KEY in env!), model:'local', reasoning omitted
        // - explicit openrouter -> DEFAULT_DECISION_MODEL + max_tokens:512 + reasoning:{enabled:false}
        // - explicit openai -> gpt-4o-mini + max_tokens:512, reasoning omitted, markdown ```json``` fence stripped
        // - explicit jev -> typesafe/jev-1.14
        const seenPayloads: Array<Record<string, unknown>> = [];
        let wrapWithCodeFence = false;
        let sendOversized = false;
        let sendSlowOversizedHeader = false;
        const payloadServer = http.createServer((req, res) => {
            let body = '';
            req.on('data', chunk => { body += String(chunk); });
            req.on('end', () => {
                seenPayloads.push(JSON.parse(body) as Record<string, unknown>);
                if (sendSlowOversizedHeader) {
                    res.writeHead(200, {
                        'content-type': 'application/json',
                        'content-length': String(300_000),
                    });
                    res.write('{');
                    req.on('close', () => { if (!res.writableEnded) res.end(); });
                    return;
                }
                res.writeHead(200, { 'content-type': 'application/json' });
                if (sendOversized) {
                    res.end(JSON.stringify({ padding: 'x'.repeat(300_000) }));
                    return;
                }
                if (req.url?.includes('/api/alpha/decisions')) {
                    res.end(JSON.stringify({
                        answers: { best_candidate: { type: 'choice', choice: 'A', confidence: 0.9 } },
                    }));
                    return;
                }
                const rawJson = JSON.stringify({
                    answers: [{ questionId: 'best_candidate', answer: 'A', probability: 0.9 }],
                });
                res.end(JSON.stringify({
                    choices: [{
                        message: {
                            content: wrapWithCodeFence ? `\`\`\`json\n${rawJson}\n\`\`\`` : rawJson,
                        },
                    }],
                }));
            });
        });
        await new Promise<void>(resolve => payloadServer.listen(0, '127.0.0.1', resolve));
        servers.push(payloadServer);
        const port = (payloadServer.address() as { port: number }).port;
        const state = { nodeId: 'fn', signature: 'def fn() -> int', intent: 'Return 1', contract: 'Returns 1' };
        const questions = [{ id: 'best_candidate', prompt: 'Pick', choices: ['A', 'B'] }];

        // Omitted provider + loopback endpoint infers llama.cpp without leaking host OPENROUTER_API_KEY
        const resolvedInferredLocal = resolveDecisionReviewer({
            reviewer: { enabled: true, endpoint: `http://127.0.0.1:${port}` },
            isTrusted: true,
            env: { OPENROUTER_API_KEY: 'host-key-must-not-break-loopback' },
        });
        const resolvedOrLocal = resolveDecisionReviewer({
            reviewer: { enabled: true, provider: 'openrouter', endpoint: `http://127.0.0.1:${port}` },
            isTrusted: true,
            env: {},
        });
        const resolvedOpenAi = resolveDecisionReviewer({
            reviewer: { enabled: true, provider: 'openai', endpoint: `http://127.0.0.1:${port}` },
            isTrusted: true,
            env: {},
        });
        const resolvedJevLocal = resolveDecisionReviewer({
            reviewer: { enabled: true, provider: 'jev', endpoint: `http://127.0.0.1:${port}/api/alpha/decisions` },
            isTrusted: true,
            env: {},
        });

        expect(resolvedInferredLocal).not.toBeNull();
        expect(resolvedInferredLocal!.provider.provider).toBe('llama.cpp');
        expect(resolvedOrLocal).not.toBeNull();
        expect(resolvedOpenAi).not.toBeNull();
        expect(resolvedJevLocal).not.toBeNull();

        await resolvedInferredLocal!.provider.decide(state, questions);
        await resolvedOrLocal!.provider.decide(state, questions);
        wrapWithCodeFence = true;
        await resolvedOpenAi!.provider.decide(state, questions);
        wrapWithCodeFence = false;
        await resolvedJevLocal!.provider.decide(state, questions);

        expect(seenPayloads).toHaveLength(4);
        expect(seenPayloads[0]).toMatchObject({ model: 'local', max_tokens: 512 });
        expect('reasoning' in seenPayloads[0]).toBe(false);
        expect(seenPayloads[1]).toMatchObject({
            model: DEFAULT_DECISION_MODEL,
            max_tokens: 512,
            reasoning: { enabled: false },
        });
        expect(seenPayloads[2]).toMatchObject({ model: 'gpt-4o-mini', max_tokens: 512 });
        expect('reasoning' in seenPayloads[2]).toBe(false);
        expect(seenPayloads[3]).toMatchObject({ model: 'typesafe/jev-1.14' });

        // Oversized >256 KiB response is rejected cleanly by byte cap (both streamed & slow Content-Length header)
        sendOversized = true;
        await expect(resolvedOrLocal!.provider.decide(state, questions)).rejects.toThrow(/byte cap/i);
        sendOversized = false;

        sendSlowOversizedHeader = true;
        await expect(resolvedOrLocal!.provider.decide(state, questions)).rejects.toThrow(/byte cap/i);
        sendSlowOversizedHeader = false;

        // Non-loopback endpoint inference when provider is omitted
        const inferredOrDecisions = resolveDecisionReviewer({
            reviewer: { enabled: true, endpoint: 'https://openrouter.ai/api/alpha/decisions', apiKeyEnv: 'OPENROUTER_API_KEY' },
            isTrusted: true,
            env: { OPENROUTER_API_KEY: 'test-or-key' },
            approvedCredentialPairings: [credentialPairingKey('https://openrouter.ai/api/alpha/decisions', 'OPENROUTER_API_KEY')],
        });
        expect(inferredOrDecisions?.provider.provider).toBe('jev');

        const inferredOrChat = resolveDecisionReviewer({
            reviewer: { enabled: true, endpoint: 'https://openrouter.ai/api/v1', apiKeyEnv: 'OPENROUTER_API_KEY' },
            isTrusted: true,
            env: { OPENROUTER_API_KEY: 'test-or-key' },
            approvedCredentialPairings: [credentialPairingKey('https://openrouter.ai/api/v1', 'OPENROUTER_API_KEY')],
        });
        expect(inferredOrChat?.provider.provider).toBe('openrouter');

        const inferredOpenAi = resolveDecisionReviewer({
            reviewer: { enabled: true, endpoint: 'https://api.openai.com/v1' },
            isTrusted: true,
            env: { OPENAI_API_KEY: 'test-oa-key' },
            approvedCredentialPairings: [credentialPairingKey('https://api.openai.com/v1', 'OPENAI_API_KEY')],
        });
        expect(inferredOpenAi?.provider.provider).toBe('openai');

        const inferredCustomFallback = resolveDecisionReviewer({
            reviewer: { enabled: true, endpoint: 'https://llm.example.com/v1', apiKeyEnv: 'CUSTOM_KEY' },
            isTrusted: true,
            env: { CUSTOM_KEY: 'test-custom-key' },
            approvedCredentialPairings: [credentialPairingKey('https://llm.example.com/v1', 'CUSTOM_KEY')],
        });
        expect(inferredCustomFallback?.provider.provider).toBe('openrouter');

        // Self-hosting repo slate/slate.json uses the OpenRouter DeepSeek reviewer default
        const selfhostCfg = parseConfig(fs.readFileSync(path.resolve(__dirname, '..', 'slate', 'slate.json'), 'utf8'));
        expect(selfhostCfg.forge?.policy?.reviewer).toMatchObject({
            enabled: true,
            provider: 'openrouter',
            endpoint: 'https://openrouter.ai/api/v1',
            model: DEFAULT_DECISION_MODEL,
        });
    });

    it('supports both Jev native adapter and OpenAI/OpenRouter structured JSON fallback and records usage', async () => {
        const jevServer = http.createServer((req, res) => {
            req.on('data', () => {});
            req.on('end', () => {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({
                    answers: [{ questionId: 'best_candidate', answer: 'B', probability: 0.88 }],
                    usage: { prompt_tokens: 42, completion_tokens: 8, cost: 0.0001 },
                }));
            });
        });
        await new Promise<void>(resolve => jevServer.listen(0, '127.0.0.1', resolve));
        servers.push(jevServer);
        const jevPort = (jevServer.address() as { port: number }).port;

        const llmServer = http.createServer((req, res) => {
            req.on('data', () => {});
            req.on('end', () => {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({
                    choices: [{
                        message: {
                            content: JSON.stringify({
                                answers: [{ questionId: 'best_candidate', answer: 'A', probability: 0.77 }],
                            }),
                        },
                    }],
                    usage: { prompt_tokens: 60, completion_tokens: 15 },
                }));
            });
        });
        await new Promise<void>(resolve => llmServer.listen(0, '127.0.0.1', resolve));
        servers.push(llmServer);
        const llmPort = (llmServer.address() as { port: number }).port;

        const usageRecords: UsageRecord[] = [];
        const usageSink = { record: (rec: UsageRecord) => usageRecords.push(rec) };
        const state = { nodeId: 'fn', signature: 'def fn(x: int) -> int', intent: 'Add 1', contract: 'x + 1' };
        const questions = [{ id: 'best_candidate', prompt: 'Pick best', choices: ['A', 'B'] }];

        const jev = new JevDecisionProvider({
            provider: 'jev',
            endpoint: `http://127.0.0.1:${jevPort}`,
            model: 'jev-1',
            timeoutMs: 5000,
            usageSink,
        });
        expect(await jev.decide(state, questions)).toEqual([{ questionId: 'best_candidate', answer: 'B', probability: 0.88 }]);

        const llm = new StructuredLlmDecisionProvider({
            provider: 'openrouter',
            endpoint: `http://127.0.0.1:${llmPort}`,
            model: 'qwen/qwen3-coder-next',
            timeoutMs: 5000,
            usageSink,
        });
        expect(await llm.decide(state, questions)).toEqual([{ questionId: 'best_candidate', answer: 'A', probability: 0.77 }]);

        expect(usageRecords).toHaveLength(2);
        expect(usageRecords[0]).toMatchObject({ operation: 'review', provider: 'jev', promptTokens: 42, completionTokens: 8 });
        expect(usageRecords[1]).toMatchObject({ operation: 'review', provider: 'openrouter', promptTokens: 60, completionTokens: 15 });

        // OpenRouter native Decisions API (`POST /api/alpha/decisions`, e.g. typesafe/jev-1.14)
        expect(resolveJevEndpoint('https://openrouter.ai/api/v1')).toEqual({
            url: 'https://openrouter.ai/api/alpha/decisions',
            openRouterDecisions: true,
        });
        expect(resolveJevEndpoint('https://openrouter.ai/api/alpha/decisions')).toEqual({
            url: 'https://openrouter.ai/api/alpha/decisions',
            openRouterDecisions: true,
        });
        let seenDecisionsBody: Record<string, unknown> | undefined;
        const orDecisionsServer = http.createServer((req, res) => {
            let body = '';
            req.on('data', chunk => { body += String(chunk); });
            req.on('end', () => {
                seenDecisionsBody = JSON.parse(body) as Record<string, unknown>;
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({
                    model: 'typesafe/jev-1.14-20260917',
                    answers: {
                        cases_sufficient: { type: 'noul', probability: 0.12, confidence: 0.88 },
                        likely_issue: { type: 'choice', choice: 'off_by_one', probabilities: { none: 0.09, off_by_one: 0.91 }, confidence: 0.9 },
                    },
                    usage: { input_tokens: 310, output_tokens: 0, cost: 0.000013 },
                }));
            });
        });
        await new Promise<void>(resolve => orDecisionsServer.listen(0, '127.0.0.1', resolve));
        servers.push(orDecisionsServer);
        const orPort = (orDecisionsServer.address() as { port: number }).port;

        const orJev = new JevDecisionProvider({
            provider: 'jev',
            endpoint: `http://127.0.0.1:${orPort}/api/alpha/decisions`,
            model: 'typesafe/jev-1.14',
            timeoutMs: 5000,
            usageSink,
        });
        const orAnswers = await orJev.decide(state, [
            { id: 'cases_sufficient', prompt: 'Enough cases?', choices: ['true', 'false'] },
            { id: 'likely_issue', prompt: 'Likely issue?', choices: ['none', 'off_by_one'] },
        ]);
        expect((seenDecisionsBody?.questions as Record<string, { type: string }>)?.cases_sufficient?.type).toBe('noul');
        expect((seenDecisionsBody?.questions as Record<string, { type: string }>)?.likely_issue?.type).toBe('choice');
        expect(orAnswers).toEqual([
            { questionId: 'cases_sufficient', answer: 'false', probability: 0.88 },
            { questionId: 'likely_issue', answer: 'off_by_one', probability: 0.91 },
        ]);
        expect(usageRecords[2]).toMatchObject({
            operation: 'review',
            provider: 'jev',
            model: 'typesafe/jev-1.14',
            promptTokens: 310,
            completionTokens: 0,
        });

        // Boundary & invalid OpenRouter Decisions responses: noul p=0.5 -> true, choice fallback to confidence,
        // and out-of-range / missing / unknown-choice answers rejected cleanly.
        let nextOrBody: unknown = {
            answers: {
                q_bool: { type: 'noul', probability: 0.5 },
                q_choice: { type: 'choice', choice: 'B', confidence: 0.74 },
            },
        };
        const edgeOrServer = http.createServer((req, res) => {
            req.on('data', () => {});
            req.on('end', () => {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify(nextOrBody));
            });
        });
        await new Promise<void>(resolve => edgeOrServer.listen(0, '127.0.0.1', resolve));
        servers.push(edgeOrServer);
        const edgePort = (edgeOrServer.address() as { port: number }).port;
        const edgeJev = new JevDecisionProvider({
            provider: 'jev',
            endpoint: `http://127.0.0.1:${edgePort}/api/alpha/decisions`,
            model: 'typesafe/jev-1.14',
            timeoutMs: 5000,
        });
        const edgeQs = [
            { id: 'q_bool', prompt: 'Bool?', choices: ['true', 'false'] },
            { id: 'q_choice', prompt: 'Pick?', choices: ['A', 'B'] },
        ];
        expect(await edgeJev.decide(state, edgeQs)).toEqual([
            { questionId: 'q_bool', answer: 'true', probability: 0.5 },
            { questionId: 'q_choice', answer: 'B', probability: 0.74 },
        ]);
        nextOrBody = { answers: { q_bool: { type: 'noul', probability: 1.2 }, q_choice: { type: 'choice', choice: 'A', confidence: 0.8 } } };
        await expect(edgeJev.decide(state, edgeQs)).rejects.toThrow(/\[0, 1\]/);
        nextOrBody = { answers: { q_bool: { type: 'noul', probability: 0.8 }, q_choice: { type: 'choice', choice: 'Z', confidence: 0.8 } } };
        await expect(edgeJev.decide(state, edgeQs)).rejects.toThrow(/outside declared choices/);
        nextOrBody = { answers: { q_bool: { type: 'noul', probability: 0.8 } } };
        await expect(edgeJev.decide(state, edgeQs)).rejects.toThrow(/omitted answer/);
    });

    it('handles reviewer timeouts, cancellation, malformed JSON, and invalid non-HTTPS endpoints safely', async () => {
        // Non-HTTPS off-loopback reviewer URL disables reviewer instead of throwing.
        expect(resolveDecisionReviewer({
            reviewer: { enabled: true, provider: 'jev', endpoint: 'http://10.0.0.5:8080' },
            isTrusted: true,
        })).toBeNull();

        // Malformed JSON server
        const badJsonServer = http.createServer((req, res) => {
            req.on('data', () => {});
            req.on('end', () => {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end('{not-valid-json');
            });
        });
        await new Promise<void>(resolve => badJsonServer.listen(0, '127.0.0.1', resolve));
        servers.push(badJsonServer);
        const badPort = (badJsonServer.address() as { port: number }).port;

        // Slow server for timeout & abort cancellation
        const slowServer = http.createServer((req, res) => {
            req.on('data', () => {});
            req.on('end', () => {
                setTimeout(() => {
                    if (!res.writableEnded) {
                        res.writeHead(200, { 'content-type': 'application/json' });
                        res.end(JSON.stringify({ answers: [] }));
                    }
                }, 400);
            });
        });
        await new Promise<void>(resolve => slowServer.listen(0, '127.0.0.1', resolve));
        servers.push(slowServer);
        const slowPort = (slowServer.address() as { port: number }).port;

        const state = { nodeId: 'fn', signature: 'def fn() -> int', intent: 'Return 1', contract: 'Returns 1' };
        const q = [{ id: 'best_candidate', prompt: 'Pick', choices: ['A', 'B'] }];

        const badJev = new JevDecisionProvider({ provider: 'jev', endpoint: `http://127.0.0.1:${badPort}`, model: 'jev-1', timeoutMs: 2000 });
        await expect(badJev.decide(state, q)).rejects.toThrow();
        expect(await reviewForgedCandidate({ provider: badJev, when: 'always', minConfidence: 0.7 }, state)).toBeNull();

        const badLlm = new StructuredLlmDecisionProvider({ provider: 'llama.cpp', endpoint: `http://127.0.0.1:${badPort}`, model: 'm', timeoutMs: 2000 });
        await expect(badLlm.decide(state, q)).rejects.toThrow();

        const slowJev = new JevDecisionProvider({ provider: 'jev', endpoint: `http://127.0.0.1:${slowPort}`, model: 'jev-1', timeoutMs: 50 });
        await expect(slowJev.decide(state, q)).rejects.toThrow();
        expect(await reviewForgedCandidate({ provider: slowJev, when: 'always', minConfidence: 0.7 }, state)).toBeNull();

        const ac = new AbortController();
        const cancelJev = new JevDecisionProvider({ provider: 'jev', endpoint: `http://127.0.0.1:${slowPort}`, model: 'jev-1', timeoutMs: 5000 });
        const pending = cancelJev.decide(state, q, ac.signal);
        ac.abort();
        await expect(pending).rejects.toThrow();
    });
});

describe('Best-of-N & Jev reviewer batchForgeWorkspace integration (#82, #83)', () => {
    let tmpDir: string;
    let llama: FakeLlamaServer | undefined;
    let jevServer: http.Server | undefined;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slate-bestofn-'));
        fs.mkdirSync(path.join(tmpDir, 'slate', 'nodes'), { recursive: true });
    });

    afterEach(async () => {
        await llama?.close();
        llama = undefined;
        if (jevServer) {
            await new Promise<void>(resolve => jevServer!.close(() => resolve()));
            jevServer = undefined;
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('picks the best passing candidate among 3 (1 fails case, 2 pass with different complexity/LOC) and auto-merges it', async () => {
        let callIdx = 0;
        const replies = [
            // Candidate A: fails test case (returns x + 2 instead of x + 1)
            '### Implementation\n```python\ndef add_one(x: int) -> int:\n    return x + 2\n```\n\n### Unit Check\n```python\ndef test_add_one():\n    assert add_one(4) == 5\n```',
            // Candidate B: passes, but higher cyclomatic complexity and more LOC
            '### Implementation\n```python\ndef add_one(x: int) -> int:\n    if x == 0:\n        return 1\n    elif x > 0:\n        return x + 1\n    else:\n        return x + 1\n```\n\n### Unit Check\n```python\ndef test_add_one():\n    assert add_one(4) == 5\n```',
            // Candidate C: passes, lowest complexity & fewest LOC -> deterministic winner!
            '### Implementation\n```python\ndef add_one(x: int) -> int:\n    return x + 1\n```\n\n### Unit Check\n```python\ndef test_add_one():\n    assert add_one(4) == 5\n```',
        ];
        llama = await startFakeLlamaServer(() => replies[callIdx++ % replies.length]);

        fs.writeFileSync(path.join(tmpDir, 'slate', 'slate.json'), JSON.stringify({
            slate: 3,
            name: 'best-of-3',
            language: 'python',
            llm: { provider: 'llama.cpp', endpoint: llama.url, model: 'qwen-local', concurrency: 3 },
            forge: {
                policy: {
                    candidates: 3,
                    metric: ['mutation', 'complexity', 'loc', 'tokens'],
                    autoMerge: true,
                },
            },
        }, null, 2));
        fs.writeFileSync(path.join(tmpDir, 'slate', 'nodes', 'add_one.json'), serializeNode({
            name: 'add_one',
            intent: 'Return x + 1',
            contract: 'Returns x + 1 for any int x',
            imports: [],
            uses: [],
            context: [],
            code: ['def add_one(x: int) -> int:', '    raise NotImplementedError'],
            cases: [{ name: 'c1', inputs: { x: 4 }, expected: 5 }],
            examples: [],
            locked: false,
            extra: {},
        }));

        const res = await batchForgeWorkspace({
            workspaceRoot: tmpDir,
            nodeIds: ['add_one'],
            isTrusted: true,
            verify: true,
        });
        expect(res.ok).toBe(true);
        const item = res.results[0];
        expect(item.status).toBe('forged');
        expect(item.written).toBe(true);
        expect(item.scorecard).toHaveLength(3);
        const failedCard = item.scorecard!.find(c => !c.gatesPassed);
        const selectedCard = item.scorecard!.find(c => c.selected);
        expect(failedCard).toBeDefined();
        expect(selectedCard?.complexity).toBe(1);
        expect(selectedCard?.loc).toBe(2);

        const merged = readNodeFromDiskSync(tmpDir, 'add_one', 'python').node;
        expect(merged.code).toEqual(['def add_one(x: int) -> int:', '    return x + 1']);
    }, 30000);

    it('keeps node as stub when all candidates fail, injects reviewer retryHint, preserves casesFlagged across retries, and honors forge.policy.autoMerge: false', async () => {
        let revCalls = 0;
        const promptsSeen: string[] = [];
        llama = await startFakeLlamaServer(req => {
            const prompt = req.messages.map(m => m.content).join('\n');
            promptsSeen.push(prompt);
            if (prompt.includes('no_merge_fn')) {
                return '### Implementation\n```python\ndef no_merge_fn(x: int) -> int:\n    return x + 1\n```\n\n### Unit Check\n```python\ndef test_no_merge_fn():\n    assert no_merge_fn(4) == 5\n```';
            }
            revCalls += 1;
            // First 2 calls (attempt 1, 2 candidates): both fail case
            if (revCalls <= 2) {
                return '### Implementation\n```python\ndef inc(x: int) -> int:\n    return x - 1\n```\n\n### Unit Check\n```python\ndef test_inc():\n    assert inc(4) == 5\n```';
            }
            // Attempt 2: both pass with identical complexity/LOC (tied!)
            return '### Implementation\n```python\ndef inc(x: int) -> int:\n    return x + 1\n```\n\n### Unit Check\n```python\ndef test_inc():\n    assert inc(4) == 5\n```';
        });

        let jevCallCount = 0;
        let sawCasesEvidence = false;
        jevServer = http.createServer((req, res) => {
            let body = '';
            req.on('data', chunk => { body += String(chunk); });
            req.on('end', () => {
                jevCallCount += 1;
                const parsed = JSON.parse(body) as { state?: { cases?: string; check?: string }; questions: Array<{ id: string }> };
                if (parsed.state?.cases?.includes('"expected":5')) sawCasesEvidence = true;
                const qIds = parsed.questions.map(q => q.id);
                if (qIds.includes('best_candidate')) {
                    // Simulate reviewer HTTP 500 on tie-break -> must NOT block merge!
                    res.writeHead(500, { 'content-type': 'application/json' });
                    res.end('internal error');
                    return;
                }
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({
                    answers: [
                        { questionId: 'satisfies_contract', answer: revCalls > 2 ? 'true' : 'false', probability: 0.9 },
                        { questionId: 'likely_issue', answer: revCalls > 2 ? 'none' : 'off_by_one', probability: 0.85 },
                        { questionId: 'cases_sufficient', answer: 'false', probability: 0.82 },
                    ],
                }));
            });
        });
        await new Promise<void>(resolve => jevServer!.listen(0, '127.0.0.1', resolve));
        const jevPort = (jevServer.address() as { port: number }).port;

        fs.writeFileSync(path.join(tmpDir, 'slate', 'slate.json'), JSON.stringify({
            slate: 3,
            name: 'reviewer-e2e',
            language: 'python',
            llm: { provider: 'llama.cpp', endpoint: llama.url, model: 'qwen-local', concurrency: 2 },
            forge: {
                policy: {
                    candidates: 2,
                    metric: ['mutation', 'complexity', 'loc'],
                    autoMerge: true,
                    reviewer: {
                        enabled: true,
                        provider: 'jev',
                        endpoint: `http://127.0.0.1:${jevPort}`,
                        when: 'all-failed',
                        minConfidence: 0.7,
                    },
                },
            },
        }, null, 2));
        fs.writeFileSync(path.join(tmpDir, 'slate', 'nodes', 'inc.json'), serializeNode({
            name: 'inc',
            intent: 'Return x + 1',
            contract: 'Returns x + 1',
            imports: [],
            uses: [],
            context: [],
            code: ['def inc(x: int) -> int:', '    raise NotImplementedError'],
            cases: [{ name: 'c1', inputs: { x: 4 }, expected: 5 }],
            examples: [],
            locked: false,
            extra: {},
        }));

        const res = await batchForgeWorkspace({
            workspaceRoot: tmpDir,
            nodeIds: ['inc'],
            isTrusted: true,
            verify: true,
            maxRevisions: 2,
        });
        expect(res.ok).toBe(true);
        expect(res.results[0].status).toBe('forged');
        expect(res.results[0].written).toBe(true);
        expect(res.results[0].attempts).toBe(2);
        // Attempt 2 prompt received the one-line reviewer retry hint from attempt 1's all-failed verdict!
        expect(promptsSeen[2]).toContain('Reviewer hint: likely_issue=off_by_one (p=0.85).');
        // Cases evidence was sent to the reviewer, and high-confidence cases_sufficient=false survived into the successful retry!
        expect(sawCasesEvidence).toBe(true);
        expect(res.results[0].casesFlagged).toBe(true);
        expect(jevCallCount).toBeGreaterThanOrEqual(1);

        // Also verify ForgeJobManager.submit honors forge.policy.autoMerge: false without overwriting slate/nodes/.
        fs.writeFileSync(path.join(tmpDir, 'slate', 'slate.json'), JSON.stringify({
            slate: 3,
            name: 'policy-no-automerge',
            language: 'python',
            llm: { provider: 'llama.cpp', endpoint: llama.url, model: 'qwen-local' },
            forge: { policy: { autoMerge: false } },
        }, null, 2));
        fs.writeFileSync(path.join(tmpDir, 'slate', 'nodes', 'no_merge_fn.json'), serializeNode({
            name: 'no_merge_fn',
            intent: 'Return x + 1',
            contract: 'Returns x + 1',
            imports: [],
            uses: [],
            context: [],
            code: ['def no_merge_fn(x: int) -> int:', '    raise NotImplementedError'],
            cases: [],
            examples: [],
            locked: false,
            extra: {},
        }));
        const manager = new ForgeJobManager(tmpDir);
        const sub = await manager.submit({ nodeIds: ['no_merge_fn'], isTrusted: true, verify: false });
        await manager.waitFor(sub.jobId);
        const st = manager.status(sub.jobId);
        expect(st.ok).toBe(true);
        expect(st.counts.passed).toBe(1);
        expect(fs.existsSync(path.join(tmpDir, '.slate', 'staging', sub.jobId, 'nodes', 'no_merge_fn.json'))).toBe(true);
        expect(parseNode(fs.readFileSync(path.join(tmpDir, 'slate', 'nodes', 'no_merge_fn.json'), 'utf8')).code)
            .toContain('    raise NotImplementedError');
    }, 30000);
});
