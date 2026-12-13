/**
 * Optional Jev-style typed decision reviewer (#83).
 *
 * Returns structured typed answers with calibrated probabilities in `[0, 1]` instead of
 * free-form prose. Advisory by default: disabled unless explicitly enabled in `slate.json`,
 * reuses endpoint safety / workspace trust / credential pairing guards, records usage in
 * the per-project ledger (`operation: 'review'`), and never blocks a merge on failure/timeout.
 */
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

const DEFAULT_JEV_ENDPOINT = 'https://openrouter.ai/api/alpha/decisions';
const DEFAULT_JEV_MODEL = 'typesafe/jev-1.14';
const DEFAULT_OPENAI_ENDPOINT = 'https://api.openai.com/v1';
const DEFAULT_OPENROUTER_ENDPOINT = 'https://openrouter.ai/api/v1';
const DEFAULT_LLAMA_ENDPOINT = 'http://127.0.0.1:8080';
const DEFAULT_TIMEOUT_MS = 15_000;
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

/**
 * Strictly validates raw provider answers against the declared choices and `[0, 1]` probability bounds.
 * Throws if any expected question is missing, an answer is outside `choices`, or probability is out of range.
 */
export function validateDecisionAnswers(
    questions: readonly DecisionQuestion[],
    rawAnswers: unknown,
): DecisionAnswer[] {
    if (!Array.isArray(rawAnswers)) {
        throw new Error('Decision reviewer returned non-array answers.');
    }
    const byId = new Map<string, DecisionQuestion>();
    for (const q of questions) byId.set(q.id, q);

    const validated: DecisionAnswer[] = [];
    const seen = new Set<string>();
    for (const entry of rawAnswers) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            throw new Error('Decision reviewer answer entry must be an object.');
        }
        const rec = entry as Record<string, unknown>;
        const qId = typeof rec.questionId === 'string'
            ? rec.questionId
            : (typeof rec.id === 'string' ? rec.id : '');
        const question = byId.get(qId);
        if (!question) {
            throw new Error(`Decision reviewer returned unknown questionId "${qId}".`);
        }
        if (seen.has(qId)) {
            throw new Error(`Decision reviewer returned duplicate answer for "${qId}".`);
        }
        const answer = typeof rec.answer === 'boolean'
            ? String(rec.answer)
            : (typeof rec.answer === 'string' ? rec.answer.trim() : '');
        if (!question.choices.includes(answer)) {
            throw new Error(`Decision reviewer answer "${answer}" for "${qId}" is outside declared choices [${question.choices.join(', ')}].`);
        }
        const prob = rec.probability;
        if (typeof prob !== 'number' || !Number.isFinite(prob) || prob < 0 || prob > 1) {
            throw new Error(`Decision reviewer probability "${String(prob)}" for "${qId}" must be a finite number in [0, 1].`);
        }
        seen.add(qId);
        validated.push({ questionId: qId, answer, probability: prob });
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
        const text = await response.text();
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
        if (rec.type === 'noul' || (typeof rec.probability === 'number' && rec.choice === undefined)) {
            const pTrue = rec.probability;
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
            const parsed = JSON.parse(text) as Record<string, unknown>;
            if (parsed.usage && typeof parsed.usage === 'object') {
                const u = parsed.usage as Record<string, unknown>;
                const promptTokens = typeof u.input_tokens === 'number'
                    ? u.input_tokens
                    : (typeof u.prompt_tokens === 'number' ? u.prompt_tokens : undefined);
                const completionTokens = typeof u.output_tokens === 'number'
                    ? u.output_tokens
                    : (typeof u.completion_tokens === 'number' ? u.completion_tokens : undefined);
                reported = {
                    ...(promptTokens !== undefined ? { promptTokens } : {}),
                    ...(completionTokens !== undefined ? { completionTokens } : {}),
                    ...(typeof u.cost === 'number' ? { cost: u.cost } : {}),
                };
            }
            let rawAnswers: unknown;
            if (Array.isArray(parsed)) {
                rawAnswers = parsed;
            } else if (Array.isArray(parsed.answers)) {
                rawAnswers = parsed.answers;
            } else if (parsed.answers && typeof parsed.answers === 'object') {
                rawAnswers = normalizeOpenRouterDecisionsAnswers(questions, parsed.answers as Record<string, unknown>);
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
            max_tokens: 256,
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
            const parsed = JSON.parse(text) as Record<string, unknown>;
            if (parsed.usage && typeof parsed.usage === 'object') {
                const u = parsed.usage as Record<string, unknown>;
                reported = {
                    ...(typeof u.prompt_tokens === 'number' ? { promptTokens: u.prompt_tokens } : {}),
                    ...(typeof u.completion_tokens === 'number' ? { completionTokens: u.completion_tokens } : {}),
                    ...(typeof u.cost === 'number' ? { cost: u.cost } : {}),
                };
            }
            const choices = parsed.choices as Array<{ message?: { content?: string } }> | undefined;
            const content = choices?.[0]?.message?.content;
            if (typeof content !== 'string' || !content.trim()) {
                throw new Error('Decision reviewer LLM returned empty content.');
            }
            const inner = JSON.parse(content.trim()) as Record<string, unknown>;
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

    const providerKind: SlateForgeReviewerProvider = cfg.provider ?? 'jev';
    const endpoint = (cfg.endpoint?.trim() || defaultEndpointFor(providerKind));
    let resolved: ReturnType<typeof resolveLlmConfig>;
    let access: ReturnType<typeof evaluateProjectCredentialAccess>;
    try {
        validateLlmEndpointUrl(endpoint);
        const projectLlm = {
            provider: llmProviderFor(providerKind),
            endpoint,
            model: cfg.model ?? (providerKind === 'jev' ? DEFAULT_JEV_MODEL : 'qwen/qwen3-coder-next'),
            ...(cfg.apiKeyEnv ? { apiKeyEnv: cfg.apiKeyEnv } : {}),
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
    } catch {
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
    } catch {
        return null;
    }
}
