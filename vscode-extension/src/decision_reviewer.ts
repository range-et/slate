/**
 * Optional Jev-style typed decision reviewer (#83).
 *
 * Returns structured typed answers with calibrated probabilities in `[0, 1]` instead of
 * free-form prose. Advisory by default: disabled unless explicitly enabled in `slate.json`,
 * reuses endpoint safety / workspace trust / credential pairing guards, records usage in
 * the per-project ledger (`operation: 'review'`), and never blocks a merge on failure/timeout.
 */
import { z } from 'zod';
import {
    formatReviewerFeedback,
    shouldFlagWeakCases,
} from './generated/forge_policy_core';
import {
    buildUsageRecord,
    evaluateProjectCredentialAccess,
    resolveLlmConfig,
    validateLlmEndpointUrl,
    type UsageSink,
} from './llama_transport';
import type {
    SlateForgeReviewerConfig,
    SlateForgeReviewerProvider,
    SlateForgeReviewerWhen,
    SlateLlmProvider,
} from './slate_model';

export const LIKELY_ISSUE_CHOICES = [
    'none',
    'off_by_one',
    'unhandled_edge_case',
    'wrong_type_or_shape',
    'side_effect_or_io',
    'contract_ambiguous',
    'over_engineered',
] as const;

export type LikelyIssueChoice = typeof LIKELY_ISSUE_CHOICES[number];

export interface DecisionQuestion {
    id: string;
    prompt: string;
    choices: readonly string[];
}

export interface DecisionAnswer {
    questionId: string;
    answer: string;
    probability: number;
}

export interface ReviewerState {
    nodeId: string;
    signature: string;
    intent: string;
    contract: string;
    body?: string;
    cases?: string;
    check?: string;
    caseResults?: string;
    candidates?: Array<{ id: string; body: string; metrics?: string }>;
}

export interface DecisionProvider {
    readonly provider: SlateForgeReviewerProvider;
    decide(
        state: ReviewerState,
        questions: readonly DecisionQuestion[],
        signal?: AbortSignal,
    ): Promise<DecisionAnswer[]>;
}

export interface CandidateReviewVerdict {
    provider: SlateForgeReviewerProvider;
    satisfiesContract?: { answer: boolean; probability: number };
    likelyIssue?: { answer: LikelyIssueChoice; probability: number };
    casesSufficient?: { answer: boolean; probability: number };
    /** One-line retry hint formatted by Slate-forged `formatReviewerFeedback` (empty if below confidence or `none`). */
    retryHint: string;
    /** True when `cases_sufficient = false` with probability >= minConfidence. */
    casesFlagged: boolean;
}

export interface TieBreakVerdict {
    provider: SlateForgeReviewerProvider;
    winnerId: string;
    probability: number;
    applied: boolean;
}

export interface ResolveDecisionProviderInput {
    reviewer?: SlateForgeReviewerConfig;
    env?: NodeJS.ProcessEnv;
    isTrusted: boolean;
    approvedCredentialPairings?: ReadonlySet<string> | readonly string[];
    usageSink?: UsageSink;
}

export interface ResolvedDecisionReviewer {
    provider: DecisionProvider;
    when: SlateForgeReviewerWhen;
    minConfidence: number;
}

const DEFAULT_REVIEWER_PROVIDER: SlateForgeReviewerProvider = 'openrouter';
export const DEFAULT_DECISION_MODEL = 'deepseek/deepseek-v4.1-flash';
const DEFAULT_JEV_ENDPOINT = 'https://openrouter.ai/api/alpha/decisions';
const DEFAULT_JEV_MODEL = 'typesafe/jev-1.14';
const DEFAULT_OPENAI_ENDPOINT = 'https://api.openai.com/v1';
const DEFAULT_OPENAI_MODEL = 'gpt-4o-mini';
const DEFAULT_OPENROUTER_ENDPOINT = 'https://openrouter.ai/api/v1';
const DEFAULT_LLAMA_ENDPOINT = 'http://127.0.0.1:8080';
const DEFAULT_LLAMA_MODEL = 'local';
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_REVIEWER_RESPONSE_BYTES = 262_144;
const MAX_STATE_TEXT_CHARS = 1800;

function truncate(text: string | undefined, maxChars: number): string {
    if (!text) return '';
    const trimmed = text.trim();
    return trimmed.length <= maxChars ? trimmed : `${trimmed.slice(0, maxChars - 3)}...`;
}

function boundState(state: ReviewerState): ReviewerState {
    return {
        nodeId: truncate(state.nodeId, 120),
        signature: truncate(state.signature, 300),
        intent: truncate(state.intent, 400),
        contract: truncate(state.contract, 400),
        ...(state.body !== undefined ? { body: truncate(state.body, MAX_STATE_TEXT_CHARS) } : {}),
        ...(state.cases !== undefined ? { cases: truncate(state.cases, 600) } : {}),
        ...(state.check !== undefined ? { check: truncate(state.check, 600) } : {}),
        ...(state.caseResults !== undefined ? { caseResults: truncate(state.caseResults, 600) } : {}),
        ...(state.candidates ? {
            candidates: state.candidates.slice(0, 8).map(c => ({
                id: truncate(c.id, 32),
                body: truncate(c.body, 900),
                ...(c.metrics ? { metrics: truncate(c.metrics, 160) } : {}),
            })),
        } : {}),
    };
}

const ProbabilitySchema = z.number().refine(n => Number.isFinite(n) && n >= 0 && n <= 1, {
    message: 'must be a finite number in [0, 1]',
});

export const RawDecisionAnswerSchema = z.object({
    questionId: z.string().optional(),
    id: z.string().optional(),
    answer: z.union([z.string(), z.boolean()]),
    probability: ProbabilitySchema,
});

export const RawDecisionAnswersArraySchema = z.array(RawDecisionAnswerSchema);

const DecisionUsageSchema = z.object({
    input_tokens: z.number().finite().nonnegative().optional(),
    output_tokens: z.number().finite().nonnegative().optional(),
    prompt_tokens: z.number().finite().nonnegative().optional(),
    completion_tokens: z.number().finite().nonnegative().optional(),
    cost: z.number().finite().nonnegative().optional(),
});

const OpenRouterDecisionEntrySchema = z.object({
    type: z.string().optional(),
    noul: z.number().optional(),
    probability: z.number().optional(),
    choice: z.string().optional(),
    answer: z.string().optional(),
    probabilities: z.record(z.string(), z.number()).optional(),
    confidence: z.number().optional(),
});

export const JevApiResponseSchema = z.union([
    RawDecisionAnswersArraySchema,
    z.object({
        answers: z.union([
            RawDecisionAnswersArraySchema,
            z.record(z.string(), OpenRouterDecisionEntrySchema),
        ]),
        usage: DecisionUsageSchema.optional(),
    }),
]);

export const StructuredLlmChoiceResponseSchema = z.object({
    choices: z.array(z.object({
        message: z.object({
            content: z.string().min(1),
        }),
    })).min(1),
    usage: DecisionUsageSchema.optional(),
});

export const StructuredLlmInnerAnswersSchema = z.object({
    answers: RawDecisionAnswersArraySchema,
});

/**
 * Strictly validates raw provider answers with Zod + declared choices and `[0, 1]` probability bounds.
 * Throws if any expected question is missing, an answer is outside `choices`, or probability is out of range.
 */
export function validateDecisionAnswers(
    questions: readonly DecisionQuestion[],
    rawAnswers: unknown,
): DecisionAnswer[] {
    const parsedResult = RawDecisionAnswersArraySchema.safeParse(rawAnswers);
    if (!parsedResult.success) {
        const issue = parsedResult.error.issues[0];
        throw new Error(`Decision reviewer response failed schema validation: ${issue?.message ?? parsedResult.error.message}`);
    }
    const byId = new Map<string, DecisionQuestion>();
    for (const q of questions) byId.set(q.id, q);

    const validated: DecisionAnswer[] = [];
    const seen = new Set<string>();
    for (const rec of parsedResult.data) {
        const qId = rec.questionId ?? rec.id ?? '';
        const question = byId.get(qId);
        if (!question) {
            throw new Error(`Decision reviewer returned unknown questionId "${qId}".`);
        }
        if (seen.has(qId)) {
            throw new Error(`Decision reviewer returned duplicate answer for "${qId}".`);
        }
        const answer = typeof rec.answer === 'boolean' ? String(rec.answer) : rec.answer.trim();
        if (!question.choices.includes(answer)) {
            throw new Error(`Decision reviewer answer "${answer}" for "${qId}" is outside declared choices [${question.choices.join(', ')}].`);
        }
        seen.add(qId);
        validated.push({ questionId: qId, answer, probability: rec.probability });
    }
    for (const q of questions) {
        if (!seen.has(q.id)) {
            throw new Error(`Decision reviewer omitted answer for "${q.id}".`);
        }
    }
    return validated;
}

function defaultEndpointFor(provider: SlateForgeReviewerProvider): string {
    if (provider === 'jev') return DEFAULT_JEV_ENDPOINT;
    if (provider === 'openrouter') return DEFAULT_OPENROUTER_ENDPOINT;
    if (provider === 'openai') return DEFAULT_OPENAI_ENDPOINT;
    return DEFAULT_LLAMA_ENDPOINT;
}

function defaultModelFor(provider: SlateForgeReviewerProvider): string {
    if (provider === 'jev') return DEFAULT_JEV_MODEL;
    if (provider === 'openrouter') return DEFAULT_DECISION_MODEL;
    if (provider === 'openai') return DEFAULT_OPENAI_MODEL;
    return DEFAULT_LLAMA_MODEL;
}

function inferReviewerProviderFromEndpoint(endpoint: string): SlateForgeReviewerProvider {
    try {
        const parsed = new URL(endpoint);
        const host = parsed.hostname.toLowerCase();
        if (host === 'openrouter.ai' || host.endsWith('.openrouter.ai')) {
            return parsed.pathname.includes('/decisions') ? 'jev' : 'openrouter';
        }
        if (host === 'api.openai.com' || host.endsWith('.openai.com')) {
            return 'openai';
        }
        if (host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]') {
            return 'llama.cpp';
        }
    } catch {
        // Fall through to default reviewer provider
    }
    return DEFAULT_REVIEWER_PROVIDER;
}

function stripJsonCodeFence(text: string): string {
    const trimmed = text.trim();
    const match = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
    return match ? match[1].trim() : trimmed;
}

function llmProviderFor(provider: SlateForgeReviewerProvider): SlateLlmProvider {
    if (provider === 'openrouter') return 'openrouter';
    if (provider === 'llama.cpp') return 'llama.cpp';
    return 'openai-compatible';
}

function emitReviewUsage(
    sink: UsageSink | undefined,
    params: {
        provider: SlateForgeReviewerProvider;
        endpoint: string;
        model: string;
        nodeId: string;
        promptText: string;
        receivedText: string;
        reported?: { promptTokens?: number; completionTokens?: number; cost?: number };
        succeeded: boolean;
        cancelled: boolean;
        durationMs: number;
    },
): void {
    if (!sink) return;
    try {
        sink.record(buildUsageRecord({
            usage: {
                sink,
                operation: 'review',
                provider: params.provider,
                nodeId: params.nodeId,
            },
            endpoint: params.endpoint,
            model: params.model,
            systemText: '',
            promptText: params.promptText,
            receivedText: params.receivedText,
            reported: params.reported,
            succeeded: params.succeeded,
            cancelled: params.cancelled,
            durationMs: params.durationMs,
        }));
    } catch {
        // Usage telemetry must never break review or forging.
    }
}

interface ProviderTransportConfig {
    provider: SlateForgeReviewerProvider;
    endpoint: string;
    model: string;
    apiKey?: string;
    timeoutMs: number;
    usageSink?: UsageSink;
}

async function fetchJsonWithTimeout(
    url: string,
    body: string,
    apiKey: string | undefined,
    timeoutMs: number,
    signal?: AbortSignal,
): Promise<{ status: number; text: string }> {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new Error('Decision reviewer request timed out.')), timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
    try {
        const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json' };
        if (apiKey) headers.authorization = `Bearer ${apiKey}`;
        const response = await fetch(url, {
            method: 'POST',
            headers,
            body,
            redirect: 'error',
            signal: combined,
        });
        const contentLen = Number(response.headers.get('content-length') ?? '0');
        if (Number.isFinite(contentLen) && contentLen > MAX_REVIEWER_RESPONSE_BYTES) {
            await response.body?.cancel().catch(() => {});
            throw new Error(`Decision reviewer response exceeds ${MAX_REVIEWER_RESPONSE_BYTES} byte cap.`);
        }
        const reader = response.body?.getReader();
        let text = '';
        if (reader) {
            const decoder = new TextDecoder();
            let totalBytes = 0;
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                totalBytes += value.byteLength;
                if (totalBytes > MAX_REVIEWER_RESPONSE_BYTES) {
                    await reader.cancel().catch(() => {});
                    throw new Error(`Decision reviewer response exceeds ${MAX_REVIEWER_RESPONSE_BYTES} byte cap.`);
                }
                text += decoder.decode(value, { stream: true });
            }
            text += decoder.decode();
        } else {
            text = await response.text();
            if (Buffer.byteLength(text, 'utf8') > MAX_REVIEWER_RESPONSE_BYTES) {
                throw new Error(`Decision reviewer response exceeds ${MAX_REVIEWER_RESPONSE_BYTES} byte cap.`);
            }
        }
        return { status: response.status, text };
    } finally {
        clearTimeout(timer);
    }
}

/** Resolves the Jev POST URL and whether it uses OpenRouter's Decisions API (`/api/alpha/decisions`). */
export function resolveJevEndpoint(rawEndpoint: string): { url: string; openRouterDecisions: boolean } {
    const clean = rawEndpoint.replace(/\/+$/, '');
    let host = '';
    try { host = new URL(clean).hostname.toLowerCase(); } catch { host = ''; }
    const isOpenRouterHost = host === 'openrouter.ai' || host.endsWith('.openrouter.ai');
    if (clean.endsWith('/decisions')) {
        return { url: clean, openRouterDecisions: true };
    }
    if (isOpenRouterHost) {
        if (clean.endsWith('/api/v1')) {
            return { url: `${clean.slice(0, -'/api/v1'.length)}/api/alpha/decisions`, openRouterDecisions: true };
        }
        return { url: `${clean}/api/alpha/decisions`, openRouterDecisions: true };
    }
    return {
        url: clean.endsWith('/decide') ? clean : `${clean}/decide`,
        openRouterDecisions: false,
    };
}

function toOpenRouterDecisionsQuestions(questions: readonly DecisionQuestion[]): Record<string, Record<string, unknown>> {
    const out: Record<string, Record<string, unknown>> = {};
    for (const q of questions) {
        const isBool = q.choices.length === 2 && q.choices.includes('true') && q.choices.includes('false');
        if (isBool) {
            out[q.id] = {
                type: 'noul',
                instructions: q.prompt,
                criteria: { true: 'Yes / satisfied', false: 'No / not satisfied' },
            };
        } else {
            const criteria: Record<string, string> = {};
            for (const c of q.choices) criteria[c] = c;
            out[q.id] = {
                type: 'choice',
                instructions: q.prompt,
                criteria,
            };
        }
    }
    return out;
}

function normalizeOpenRouterDecisionsAnswers(
    questions: readonly DecisionQuestion[],
    answersMap: Record<string, unknown>,
): unknown[] {
    const out: Array<{ questionId: string; answer: string; probability: number }> = [];
    for (const q of questions) {
        const raw = answersMap[q.id];
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const rec = raw as Record<string, unknown>;
        if (rec.type === 'noul' || rec.noul !== undefined || (typeof rec.probability === 'number' && rec.choice === undefined)) {
            const pTrue = typeof rec.noul === 'number' ? rec.noul : rec.probability;
            if (typeof pTrue !== 'number' || !Number.isFinite(pTrue) || pTrue < 0 || pTrue > 1) {
                throw new Error(`OpenRouter Decisions noul probability for "${q.id}" must be in [0, 1].`);
            }
            const isTrue = pTrue >= 0.5;
            out.push({
                questionId: q.id,
                answer: isTrue ? 'true' : 'false',
                probability: isTrue ? pTrue : Number((1 - pTrue).toFixed(6)),
            });
        } else {
            const chosen = typeof rec.choice === 'string'
                ? rec.choice
                : (typeof rec.answer === 'string' ? rec.answer : '');
            const probs = rec.probabilities && typeof rec.probabilities === 'object' && !Array.isArray(rec.probabilities)
                ? rec.probabilities as Record<string, unknown>
                : undefined;
            const prob = typeof probs?.[chosen] === 'number'
                ? probs[chosen] as number
                : (typeof rec.probability === 'number'
                    ? rec.probability
                    : (typeof rec.confidence === 'number' ? rec.confidence : Number.NaN));
            out.push({ questionId: q.id, answer: chosen, probability: prob });
        }
    }
    return out;
}

/** Native Jev typed-decision API adapter (OpenRouter `POST /api/alpha/decisions` or custom `/decide`). */
export class JevDecisionProvider implements DecisionProvider {
    readonly provider: SlateForgeReviewerProvider = 'jev';
    private readonly cfg: ProviderTransportConfig;

    constructor(cfg: ProviderTransportConfig) {
        this.cfg = cfg;
    }

    async decide(
        state: ReviewerState,
        questions: readonly DecisionQuestion[],
        signal?: AbortSignal,
    ): Promise<DecisionAnswer[]> {
        const startedAt = Date.now();
        const bounded = boundState(state);
        const cleanEndpoint = this.cfg.endpoint.replace(/\/+$/, '');
        const { url, openRouterDecisions } = resolveJevEndpoint(cleanEndpoint);
        const payload = JSON.stringify(
            openRouterDecisions
                ? {
                    model: this.cfg.model,
                    state: bounded,
                    questions: toOpenRouterDecisionsQuestions(questions),
                }
                : {
                    model: this.cfg.model,
                    state: bounded,
                    questions: questions.map(q => ({ id: q.id, prompt: q.prompt, choices: [...q.choices] })),
                },
        );
        let receivedText = '';
        let succeeded = false;
        let reported: { promptTokens?: number; completionTokens?: number; cost?: number } | undefined;
        try {
            validateLlmEndpointUrl(cleanEndpoint);
            const { status, text } = await fetchJsonWithTimeout(url, payload, this.cfg.apiKey, this.cfg.timeoutMs, signal);
            receivedText = text;
            if (status < 200 || status >= 300) {
                throw new Error(`Jev decision API HTTP ${status}`);
            }
            const parsed = JevApiResponseSchema.parse(JSON.parse(text));
            let rawAnswers: unknown;
            if (Array.isArray(parsed)) {
                rawAnswers = parsed;
            } else {
                if (parsed.usage) {
                    const promptTokens = parsed.usage.input_tokens ?? parsed.usage.prompt_tokens;
                    const completionTokens = parsed.usage.output_tokens ?? parsed.usage.completion_tokens;
                    reported = {
                        ...(promptTokens !== undefined ? { promptTokens } : {}),
                        ...(completionTokens !== undefined ? { completionTokens } : {}),
                        ...(parsed.usage.cost !== undefined ? { cost: parsed.usage.cost } : {}),
                    };
                }
                rawAnswers = Array.isArray(parsed.answers)
                    ? parsed.answers
                    : normalizeOpenRouterDecisionsAnswers(questions, parsed.answers);
            }
            const validated = validateDecisionAnswers(questions, rawAnswers);
            succeeded = true;
            return validated;
        } finally {
            emitReviewUsage(this.cfg.usageSink, {
                provider: this.provider,
                endpoint: this.cfg.endpoint,
                model: this.cfg.model,
                nodeId: state.nodeId,
                promptText: payload,
                receivedText,
                reported,
                succeeded,
                cancelled: Boolean(signal?.aborted),
                durationMs: Date.now() - startedAt,
            });
        }
    }
}

/** OpenAI / OpenRouter / llama.cpp structured-JSON fallback decision adapter. */
export class StructuredLlmDecisionProvider implements DecisionProvider {
    readonly provider: SlateForgeReviewerProvider;
    private readonly cfg: ProviderTransportConfig;

    constructor(cfg: ProviderTransportConfig) {
        this.provider = cfg.provider;
        this.cfg = cfg;
    }

    async decide(
        state: ReviewerState,
        questions: readonly DecisionQuestion[],
        signal?: AbortSignal,
    ): Promise<DecisionAnswer[]> {
        const startedAt = Date.now();
        const bounded = boundState(state);
        const cleanEndpoint = this.cfg.endpoint.replace(/\/+$/, '');
        const url = cleanEndpoint.endsWith('/v1')
            ? `${cleanEndpoint}/chat/completions`
            : `${cleanEndpoint}/v1/chat/completions`;
        const userPrompt = JSON.stringify({
            instruction: 'Answer each typed decision question with an answer strictly from its choices array and a calibrated probability in [0, 1]. Respond ONLY with JSON: {"answers":[{"questionId":"...","answer":"...","probability":0.0}]}.',
            state: bounded,
            questions: questions.map(q => ({ id: q.id, prompt: q.prompt, choices: [...q.choices] })),
        });
        const payload = JSON.stringify({
            model: this.cfg.model,
            messages: [
                {
                    role: 'system',
                    content: 'You are a calibrated discriminative code reviewer. Return ONLY valid JSON matching {"answers":[{"questionId":string,"answer":string,"probability":number}]}.',
                },
                { role: 'user', content: userPrompt },
            ],
            temperature: 0,
            max_tokens: 512,
            ...(this.provider === 'openrouter' ? { reasoning: { enabled: false } } : {}),
            response_format: {
                type: 'json_schema',
                json_schema: {
                    name: 'slate_decision_answers',
                    strict: true,
                    schema: {
                        type: 'object',
                        properties: {
                            answers: {
                                type: 'array',
                                items: {
                                    type: 'object',
                                    properties: {
                                        questionId: { type: 'string' },
                                        answer: { type: 'string' },
                                        probability: { type: 'number' },
                                    },
                                    required: ['questionId', 'answer', 'probability'],
                                    additionalProperties: false,
                                },
                            },
                        },
                        required: ['answers'],
                        additionalProperties: false,
                    },
                },
            },
        });
        let receivedText = '';
        let succeeded = false;
        let reported: { promptTokens?: number; completionTokens?: number; cost?: number } | undefined;
        try {
            validateLlmEndpointUrl(cleanEndpoint);
            const { status, text } = await fetchJsonWithTimeout(url, payload, this.cfg.apiKey, this.cfg.timeoutMs, signal);
            receivedText = text;
            if (status < 200 || status >= 300) {
                throw new Error(`Decision reviewer LLM HTTP ${status}`);
            }
            const parsed = StructuredLlmChoiceResponseSchema.parse(JSON.parse(text));
            if (parsed.usage) {
                reported = {
                    ...(parsed.usage.prompt_tokens !== undefined ? { promptTokens: parsed.usage.prompt_tokens } : {}),
                    ...(parsed.usage.completion_tokens !== undefined ? { completionTokens: parsed.usage.completion_tokens } : {}),
                    ...(parsed.usage.cost !== undefined ? { cost: parsed.usage.cost } : {}),
                };
            }
            const content = stripJsonCodeFence(parsed.choices[0].message.content);
            if (!content) {
                throw new Error('Decision reviewer LLM returned empty content.');
            }
            const inner = StructuredLlmInnerAnswersSchema.parse(JSON.parse(content));
            const validated = validateDecisionAnswers(questions, inner.answers);
            succeeded = true;
            return validated;
        } finally {
            emitReviewUsage(this.cfg.usageSink, {
                provider: this.provider,
                endpoint: this.cfg.endpoint,
                model: this.cfg.model,
                nodeId: state.nodeId,
                promptText: userPrompt,
                receivedText,
                reported,
                succeeded,
                cancelled: Boolean(signal?.aborted),
                durationMs: Date.now() - startedAt,
            });
        }
    }
}

/**
 * Resolve an optional configured reviewer into a `DecisionProvider`, returning `null`
 * when disabled or absent. Enforces endpoint safety, workspace trust, and credential pairing.
 */
export function resolveDecisionReviewer(input: ResolveDecisionProviderInput): ResolvedDecisionReviewer | null {
    const cfg = input.reviewer;
    if (!cfg || cfg.enabled !== true) return null;
    if (!input.isTrusted) return null;

    const explicitEndpoint = cfg.endpoint?.trim();
    const providerKind: SlateForgeReviewerProvider = cfg.provider
        ?? (explicitEndpoint ? inferReviewerProviderFromEndpoint(explicitEndpoint) : DEFAULT_REVIEWER_PROVIDER);
    const endpoint = explicitEndpoint || defaultEndpointFor(providerKind);
    const defaultApiKeyEnv = providerKind === 'openai' ? 'OPENAI_API_KEY' : undefined;
    let resolved: ReturnType<typeof resolveLlmConfig>;
    let access: ReturnType<typeof evaluateProjectCredentialAccess>;
    try {
        validateLlmEndpointUrl(endpoint);
        const effectiveApiKeyEnv = cfg.apiKeyEnv ?? defaultApiKeyEnv;
        const projectLlm = {
            provider: llmProviderFor(providerKind),
            endpoint,
            model: cfg.model ?? defaultModelFor(providerKind),
            ...(effectiveApiKeyEnv ? { apiKeyEnv: effectiveApiKeyEnv } : {}),
        };
        resolved = resolveLlmConfig(projectLlm, undefined, input.env ?? process.env);
        access = evaluateProjectCredentialAccess({
            projectLlm,
            resolved,
            isTrusted: input.isTrusted,
            approvedPairings: input.approvedCredentialPairings,
        });
    } catch {
        // Invalid or non-HTTPS reviewer endpoint disables the advisory reviewer rather than aborting forging.
        return null;
    }
    if (!access.allowRequest || (access.requiresApproval && !access.allowCredential)) {
        return null;
    }

    const transportCfg: ProviderTransportConfig = {
        provider: providerKind,
        endpoint: resolved.endpoint,
        model: resolved.model,
        apiKey: resolved.apiKey,
        timeoutMs: (cfg.timeoutSeconds ?? Math.round(DEFAULT_TIMEOUT_MS / 1000)) * 1000,
        usageSink: input.usageSink,
    };
    const provider: DecisionProvider = providerKind === 'jev'
        ? new JevDecisionProvider(transportCfg)
        : new StructuredLlmDecisionProvider(transportCfg);

    return {
        provider,
        when: cfg.when ?? 'tie',
        minConfidence: typeof cfg.minConfidence === 'number' && Number.isFinite(cfg.minConfidence)
            ? Math.max(0, Math.min(1, cfg.minConfidence))
            : 0.7,
    };
}

const CANDIDATE_REVIEW_QUESTIONS: readonly DecisionQuestion[] = [
    {
        id: 'satisfies_contract',
        prompt: 'Does the forged implementation satisfy the stated intent and contract?',
        choices: ['true', 'false'],
    },
    {
        id: 'likely_issue',
        prompt: 'What is the single most likely defect in this candidate?',
        choices: LIKELY_ISSUE_CHOICES,
    },
    {
        id: 'cases_sufficient',
        prompt: 'Do the stub test cases sufficiently pin down the contract behavior?',
        choices: ['true', 'false'],
    },
];

/**
 * Ask the reviewer for structured verdicts on one candidate. Never throws; returns `null`
 * on any transport, timeout, or schema failure so merges are never blocked.
 */
export async function reviewForgedCandidate(
    reviewer: ResolvedDecisionReviewer,
    state: ReviewerState,
    signal?: AbortSignal,
    onError?: (message: string) => void,
): Promise<CandidateReviewVerdict | null> {
    try {
        const answers = await reviewer.provider.decide(state, CANDIDATE_REVIEW_QUESTIONS, signal);
        const byId = new Map(answers.map(a => [a.questionId, a]));
        const sat = byId.get('satisfies_contract');
        const issue = byId.get('likely_issue');
        const cases = byId.get('cases_sufficient');
        const likelyIssueAnswer = issue?.answer as LikelyIssueChoice | undefined;
        const retryHint = likelyIssueAnswer && issue
            ? formatReviewerFeedback(likelyIssueAnswer, issue.probability, reviewer.minConfidence)
            : '';
        const casesFlagged = cases
            ? shouldFlagWeakCases(cases.answer === 'true', cases.probability, reviewer.minConfidence)
            : false;
        return {
            provider: reviewer.provider.provider,
            ...(sat ? { satisfiesContract: { answer: sat.answer === 'true', probability: sat.probability } } : {}),
            ...(likelyIssueAnswer && issue ? { likelyIssue: { answer: likelyIssueAnswer, probability: issue.probability } } : {}),
            ...(cases ? { casesSufficient: { answer: cases.answer === 'true', probability: cases.probability } } : {}),
            retryHint,
            casesFlagged,
        };
    } catch (error) {
        onError?.(error instanceof Error ? error.message : String(error));
        return null;
    }
}

/**
 * Ask the reviewer to break a tie among candidates that already passed all hard gates and
 * tied on every deterministic metric. Never throws; returns `null` on failure/timeout.
 */
export async function breakCandidateTieWithReviewer(
    reviewer: ResolvedDecisionReviewer,
    state: ReviewerState,
    tiedIds: readonly string[],
    signal?: AbortSignal,
    onError?: (message: string) => void,
): Promise<TieBreakVerdict | null> {
    if (tiedIds.length < 2) return null;
    const question: DecisionQuestion = {
        id: 'best_candidate',
        prompt: 'Among these passing candidates tied on all deterministic metrics, which is cleanest and most faithful to the contract?',
        choices: tiedIds,
    };
    try {
        const answers = await reviewer.provider.decide(state, [question], signal);
        const pick = answers[0];
        if (!pick) return null;
        return {
            provider: reviewer.provider.provider,
            winnerId: pick.answer,
            probability: pick.probability,
            applied: pick.probability >= reviewer.minConfidence,
        };
    } catch (error) {
        onError?.(error instanceof Error ? error.message : String(error));
        return null;
    }
}
