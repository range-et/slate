import type {
    BoardNote,
    CanvasRef,
    NoteAuthor,
    NoteMode,
    NoteReply,
    NoteStatus,
    NoteTag,
    NodeVerificationResult,
    Placeholder,
    Point,
} from './harness_protocol';
import {
    FORMAT_VERSION,
    SlateFormatError,
    type CanonicalLanguage,
} from './language_types';

// Pure workspace model & JSON/path helpers for `slate/`: zero parser or language-adapter dependencies.

export const SLATE_DIR = 'slate';
export const NODES_DIR = `${SLATE_DIR}/nodes`;
export const CONFIG_PATH = `${SLATE_DIR}/slate.json`;
export const LAYOUT_PATH = `${SLATE_DIR}/layout.json`;
export const DEFAULT_NODE_LANGUAGE: CanonicalLanguage = 'python';

export type SlateLlmProvider = 'llama.cpp' | 'ollama' | 'openrouter' | 'openai-compatible';

export interface SlateLlmWorkerConfig {
    id: string;
    provider?: SlateLlmProvider;
    endpoint: string;
    model?: string;
    apiKeyEnv?: string;
    concurrency?: number;
    weight?: number;
    timeoutSeconds?: number;
    outputTokens?: number;
    contextWindow?: number;
    inputBudgetTokens?: number;
}

export interface SlateLlmConfig {
    provider?: SlateLlmProvider;
    endpoint?: string;
    model?: string;
    apiKeyEnv?: string;
    concurrency?: number;
    timeoutSeconds?: number;
    outputTokens?: number;
    contextWindow?: number;
    inputBudgetTokens?: number;
    /** Optional multi-endpoint worker pool (#80). */
    workers?: SlateLlmWorkerConfig[];
}

export interface SlateCiConfig {
    srcRoots?: string[];
    testRoots?: string[];
    requireTests?: boolean;
    allowLibraryInOutDir?: boolean;
}

export type ValidateCallMode = 'strict' | 'lax' | 'off';
export type VerificationLinter = 'ruff' | 'mypy' | 'ruff+mypy';

export interface SlateVerificationConfig {
    validateCall?: ValidateCallMode;
    linter?: VerificationLinter;
}

export interface SlateConfig {
    slate: 3;
    name: string;
    language: string;
    /** Pinned Slate tool SemVer (e.g. "0.2.0") this project was compiled/verified against. */
    slateToolVersion?: string;
    compile?: { outDir: string; emitInitPy?: boolean; formatter?: 'ruff' };
    /** Read-only library files (relative to the project root), callable from flows and refs. */
    library?: string[];
    /** Optional Python interpreter path (e.g. ".venv/bin/python" or ".venv/Scripts/python.exe"). */
    pythonPath?: string;
    /** Optional 4-pillar CI/CD scoping configuration. */
    ci?: SlateCiConfig;
    /** Optional verification behavior configuration. */
    verification?: SlateVerificationConfig;
    /** Non-secret LLM provider/endpoint settings for local or remote OpenAI-compatible servers. */
    llm?: SlateLlmConfig;
    /** Optional Best-of-N forge policy and Jev-style decision reviewer settings (#82, #83). */
    forge?: SlateForgeConfig;
}

export type SlateForgePolicyMetric = 'mutation' | 'complexity' | 'loc' | 'tokens' | 'latency';
export type SlateForgeReviewerProvider = 'jev' | 'openai' | 'openrouter' | 'llama.cpp';
export type SlateForgeReviewerWhen = 'tie' | 'all-failed' | 'always';

export interface SlateForgeReviewerConfig {
    /** Opt-in flag; disabled by default so nothing is sent unless explicitly enabled. */
    enabled?: boolean;
    /** Decision provider adapter (`jev` native API or OpenAI/OpenRouter/llama.cpp structured fallback). */
    provider?: SlateForgeReviewerProvider;
    /** Base URL for the reviewer endpoint. */
    endpoint?: string;
    /** Optional model identifier (for OpenAI/OpenRouter/llama.cpp fallback). */
    model?: string;
    /** Environment variable name holding the reviewer API key (never raw secrets). */
    apiKeyEnv?: string;
    /** When to consult the reviewer (`tie`, `all-failed`, or `always`; default `tie`). */
    when?: SlateForgeReviewerWhen;
    /** Minimum calibrated probability in `[0, 1]` required to apply a verdict (default `0.7`). */
    minConfidence?: number;
    /** Per-review request timeout in seconds (`1..120`, default `15`). */
    timeoutSeconds?: number;
}

export interface SlateForgePolicyConfig {
    /** Number of Best-of-N candidates to fan out per stub (`1..8`, default `1`). */
    candidates?: number;
    /** Deterministic ranking priority among passing candidates (default `['mutation', 'complexity', 'loc', 'tokens']`). */
    metric?: SlateForgePolicyMetric[];
    /** Auto-merge the winning passing candidate into `slate/nodes/` (default `true`). */
    autoMerge?: boolean;
    /** Optional Jev-style typed decision reviewer settings (#83). */
    reviewer?: SlateForgeReviewerConfig;
}

export interface SlateForgeConfig {
    policy?: SlateForgePolicyConfig;
}

export interface SlateLayout {
    positions: Record<string, Point>;
    notes: BoardNote[];
    refs: CanvasRef[];
    placeholders: Placeholder[];
    mapPositions: Record<string, Point>;
    flowPositions: Record<string, Record<string, Point>>;
}

export type NodeKind = 'prelude' | 'epilogue' | 'class' | 'type';

export interface SlateNode {
    name: string;
    language?: string;
    intent: string;
    contract: string;
    context: string[];
    cases?: unknown[];
    check?: string[];
    verification?: NodeVerificationResult;
    examples: string[];
    describedBy?: 'human' | 'llama';
    locked: boolean;
    /** Special node kind: `prelude`/`epilogue` module state, `class` frame container, or `type` TS interface/type declaration. */
    kind?: NodeKind;
    /** Owning class frame node ID when this atomic node is a class method. */
    classOwner?: string;
    /** Compile order within the output module (importer-assigned); otherwise node id order. */
    order?: number;
    imports: string[];
    /** Node ids this node references; compile turns cross-module ones into imports. */
    uses: string[];
    code: string[];
    /** Paired sibling source filename (basename only, e.g. "add.py", "layout_core.ts", "intro.md"). */
    codeFile?: string;
    /** Cryptographic SHA-256 handshake over normalized LF contents of `codeFile` (`sha256:<64-hex>`). */
    codeHash?: string;
    /** Unknown keys, preserved on write. */
    extra: Record<string, unknown>;
}

const NODE_KEYS = ['slate', 'name', 'language', 'kind', 'classOwner', 'intent', 'contract', 'context', 'cases', 'check', 'verification', 'examples', 'describedBy', 'locked', 'order', 'imports', 'uses', 'code', 'codeFile', 'codeHash'];
const CODE_FILE_BASENAME = /^[A-Za-z0-9_.-]+\.[A-Za-z0-9]+$/;
const CODE_HASH_PATTERN = /^sha256:[0-9a-f]{64}$/;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function stringList(value: unknown, label: string): string[] {
    if (value === undefined) return [];
    if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) {
        throw new SlateFormatError(`${label} must be a list of strings`);
    }
    return value;
}

function optionalString(value: unknown, label: string): string {
    if (value === undefined) return '';
    if (typeof value !== 'string') throw new SlateFormatError(`${label} must be a string`);
    return value;
}

const LLM_PROVIDERS = new Set<SlateLlmProvider>(['llama.cpp', 'ollama', 'openrouter', 'openai-compatible']);
const FORGE_METRICS = new Set<SlateForgePolicyMetric>(['mutation', 'complexity', 'loc', 'tokens', 'latency']);
const REVIEWER_PROVIDERS = new Set<SlateForgeReviewerProvider>(['jev', 'openai', 'openrouter', 'llama.cpp']);
const REVIEWER_WHEN = new Set<SlateForgeReviewerWhen>(['tie', 'all-failed', 'always']);
const SECRET_LLM_KEYS = new Set(['apikey', 'api_key', 'token', 'secret', 'authorization']);
const ENV_VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function boundedInteger(value: unknown, label: string, min: number, max?: number): number {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || (max !== undefined && value > max)) {
        const range = max !== undefined ? `between ${min} and ${max}` : `>= ${min}`;
        throw new SlateFormatError(`${label} must be an integer ${range}`);
    }
    return value;
}

const WORKER_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

function parseLlmWorkerConfig(value: unknown, index: number): SlateLlmWorkerConfig {
    const prefix = `slate.json llm.workers[${index}]`;
    if (!isRecord(value)) throw new SlateFormatError(`${prefix} must be an object`);
    for (const key of Object.keys(value)) {
        if (SECRET_LLM_KEYS.has(key.toLowerCase())) {
            throw new SlateFormatError(`${prefix} must not contain raw API keys; set "apiKeyEnv" to an environment variable name instead.`);
        }
    }
    if (typeof value.id !== 'string' || !WORKER_ID_PATTERN.test(value.id.trim())) {
        throw new SlateFormatError(`${prefix}.id must be a non-empty identifier (1-64 characters: letters, digits, ".", "_", "-")`);
    }
    if (typeof value.endpoint !== 'string') {
        throw new SlateFormatError(`${prefix}.endpoint must be a string`);
    }
    const endpoint = value.endpoint.trim();
    if (!/^https?:\/\//i.test(endpoint)) {
        throw new SlateFormatError(`${prefix}.endpoint must start with http:// or https://`);
    }
    try {
        new URL(endpoint);
    } catch {
        throw new SlateFormatError(`${prefix}.endpoint must be a valid URL`);
    }
    const worker: SlateLlmWorkerConfig = { id: value.id.trim(), endpoint };
    if (value.provider !== undefined) {
        if (typeof value.provider !== 'string' || !LLM_PROVIDERS.has(value.provider as SlateLlmProvider)) {
            throw new SlateFormatError(`${prefix}.provider must be one of "llama.cpp", "ollama", "openrouter", or "openai-compatible"`);
        }
        worker.provider = value.provider as SlateLlmProvider;
    }
    if (value.model !== undefined) {
        if (typeof value.model !== 'string' || !value.model.trim()) {
            throw new SlateFormatError(`${prefix}.model must be a non-empty string`);
        }
        worker.model = value.model.trim();
    }
    if (value.apiKeyEnv !== undefined) {
        if (typeof value.apiKeyEnv !== 'string') {
            throw new SlateFormatError(`${prefix}.apiKeyEnv must be an environment variable name`);
        }
        const envName = value.apiKeyEnv.trim();
        if (/^(?:sk-|bearer\s+)/i.test(envName) || !ENV_VAR_NAME.test(envName)) {
            throw new SlateFormatError(`${prefix}.apiKeyEnv must be an environment variable name (e.g. "OPENROUTER_API_KEY"), not a raw API key`);
        }
        worker.apiKeyEnv = envName;
    }
    if (value.concurrency !== undefined) {
        worker.concurrency = boundedInteger(value.concurrency, `${prefix}.concurrency`, 1, 16);
    }
    if (value.weight !== undefined) {
        worker.weight = boundedInteger(value.weight, `${prefix}.weight`, 1, 16);
    }
    if (value.timeoutSeconds !== undefined) {
        worker.timeoutSeconds = boundedInteger(value.timeoutSeconds, `${prefix}.timeoutSeconds`, 5);
    }
    if (value.outputTokens !== undefined) {
        worker.outputTokens = boundedInteger(value.outputTokens, `${prefix}.outputTokens`, 64);
    }
    if (value.contextWindow !== undefined) {
        worker.contextWindow = boundedInteger(value.contextWindow, `${prefix}.contextWindow`, 1024);
    }
    if (value.inputBudgetTokens !== undefined) {
        worker.inputBudgetTokens = boundedInteger(value.inputBudgetTokens, `${prefix}.inputBudgetTokens`, 256);
    }
    return worker;
}

function parseLlmConfig(value: unknown): SlateLlmConfig {
    if (!isRecord(value)) throw new SlateFormatError('slate.json llm must be an object');
    for (const key of Object.keys(value)) {
        if (SECRET_LLM_KEYS.has(key.toLowerCase())) {
            throw new SlateFormatError('slate.json llm must not contain raw API keys; set "apiKeyEnv" to an environment variable name instead.');
        }
    }
    const llm: SlateLlmConfig = {};
    if (value.provider !== undefined) {
        if (typeof value.provider !== 'string' || !LLM_PROVIDERS.has(value.provider as SlateLlmProvider)) {
            throw new SlateFormatError('slate.json llm.provider must be one of "llama.cpp", "ollama", "openrouter", or "openai-compatible"');
        }
        llm.provider = value.provider as SlateLlmProvider;
    }
    if (value.endpoint !== undefined) {
        if (typeof value.endpoint !== 'string') throw new SlateFormatError('slate.json llm.endpoint must be a string');
        const endpoint = value.endpoint.trim();
        if (!/^https?:\/\//i.test(endpoint)) {
            throw new SlateFormatError('slate.json llm.endpoint must start with http:// or https://');
        }
        try {
            new URL(endpoint);
        } catch {
            throw new SlateFormatError('slate.json llm.endpoint must be a valid URL');
        }
        llm.endpoint = endpoint;
    }
    if (value.model !== undefined) {
        if (typeof value.model !== 'string' || !value.model.trim()) {
            throw new SlateFormatError('slate.json llm.model must be a non-empty string');
        }
        llm.model = value.model.trim();
    }
    if (value.apiKeyEnv !== undefined) {
        if (typeof value.apiKeyEnv !== 'string') {
            throw new SlateFormatError('slate.json llm.apiKeyEnv must be an environment variable name');
        }
        const envName = value.apiKeyEnv.trim();
        if (/^(?:sk-|bearer\s+)/i.test(envName) || !ENV_VAR_NAME.test(envName)) {
            throw new SlateFormatError('slate.json llm.apiKeyEnv must be an environment variable name (e.g. "OPENROUTER_API_KEY"), not a raw API key');
        }
        llm.apiKeyEnv = envName;
    }
    if (value.concurrency !== undefined) {
        llm.concurrency = boundedInteger(value.concurrency, 'slate.json llm.concurrency', 1, 16);
    }
    if (value.timeoutSeconds !== undefined) {
        llm.timeoutSeconds = boundedInteger(value.timeoutSeconds, 'slate.json llm.timeoutSeconds', 5);
    }
    if (value.outputTokens !== undefined) {
        llm.outputTokens = boundedInteger(value.outputTokens, 'slate.json llm.outputTokens', 64);
    }
    if (value.contextWindow !== undefined) {
        llm.contextWindow = boundedInteger(value.contextWindow, 'slate.json llm.contextWindow', 1024);
    }
    if (value.inputBudgetTokens !== undefined) {
        llm.inputBudgetTokens = boundedInteger(value.inputBudgetTokens, 'slate.json llm.inputBudgetTokens', 256);
    }
    if (value.workers !== undefined) {
        if (!Array.isArray(value.workers) || value.workers.length === 0 || value.workers.length > 16) {
            throw new SlateFormatError('slate.json llm.workers must be an array of 1 to 16 worker objects');
        }
        const seenIds = new Set<string>();
        const workers: SlateLlmWorkerConfig[] = [];
        for (let i = 0; i < value.workers.length; i++) {
            const parsed = parseLlmWorkerConfig(value.workers[i], i);
            if (seenIds.has(parsed.id)) {
                throw new SlateFormatError(`slate.json llm.workers contains duplicate worker id "${parsed.id}"`);
            }
            seenIds.add(parsed.id);
            workers.push(parsed);
        }
        llm.workers = workers;
    }
    return llm;
}

function parseRootList(value: unknown, label: string): string[] {
    const items = stringList(value, label);
    return items.map(raw => {
        if (/[\0\r\n]/.test(raw)) {
            throw new SlateFormatError(`${label} entries must not contain control characters`);
        }
        const norm = raw.trim().replace(/\\/g, '/').replace(/\/+$/, '');
        if (!norm) {
            throw new SlateFormatError(`${label} entries must be non-empty relative paths`);
        }
        if (norm.startsWith('/') || /^[A-Za-z]:/.test(norm)) {
            throw new SlateFormatError(`${label} entries must be relative paths (got "${raw}")`);
        }
        const segments = norm.split('/');
        if (segments.some(seg => seg === '..' || seg === '.')) {
            throw new SlateFormatError(`${label} entries must not contain "." or ".." path segments (got "${raw}")`);
        }
        return norm;
    });
}

function parseCiConfig(value: unknown): SlateCiConfig {
    if (!isRecord(value)) throw new SlateFormatError('slate.json ci must be an object');
    const ci: SlateCiConfig = {};
    if (value.srcRoots !== undefined) {
        ci.srcRoots = parseRootList(value.srcRoots, 'slate.json ci.srcRoots');
    }
    if (value.testRoots !== undefined) {
        ci.testRoots = parseRootList(value.testRoots, 'slate.json ci.testRoots');
    }
    if (value.requireTests !== undefined) {
        if (typeof value.requireTests !== 'boolean') {
            throw new SlateFormatError('slate.json ci.requireTests must be true or false');
        }
        ci.requireTests = value.requireTests;
    }
    if (value.allowLibraryInOutDir !== undefined) {
        if (typeof value.allowLibraryInOutDir !== 'boolean') {
            throw new SlateFormatError('slate.json ci.allowLibraryInOutDir must be true or false');
        }
        ci.allowLibraryInOutDir = value.allowLibraryInOutDir;
    }
    return ci;
}

const VALIDATE_CALL_MODES = new Set<ValidateCallMode>(['strict', 'lax', 'off']);
const VERIFICATION_LINTERS = new Set<VerificationLinter>(['ruff', 'mypy', 'ruff+mypy']);

function parseVerificationConfig(value: unknown): SlateVerificationConfig {
    if (!isRecord(value)) throw new SlateFormatError('slate.json verification must be an object');
    const verification: SlateVerificationConfig = {};
    if (value.validateCall !== undefined) {
        if (typeof value.validateCall !== 'string' || !VALIDATE_CALL_MODES.has(value.validateCall as ValidateCallMode)) {
            throw new SlateFormatError('slate.json verification.validateCall must be "strict", "lax", or "off"');
        }
        verification.validateCall = value.validateCall as ValidateCallMode;
    }
    if (value.linter !== undefined) {
        if (typeof value.linter !== 'string' || !VERIFICATION_LINTERS.has(value.linter as VerificationLinter)) {
            throw new SlateFormatError('slate.json verification.linter must be "ruff", "mypy", or "ruff+mypy"');
        }
        verification.linter = value.linter as VerificationLinter;
    }
    return verification;
}

function parsePythonPath(value: unknown): string {
    if (typeof value !== 'string' || /[\0\r\n]/.test(value) || !value.trim()) {
        throw new SlateFormatError('slate.json pythonPath must be a non-empty string');
    }
    return value.trim();
}

function parseForgeReviewerConfig(value: unknown, label = 'slate.json forge.policy.reviewer'): SlateForgeReviewerConfig {
    if (!isRecord(value)) throw new SlateFormatError(`${label} must be an object`);
    for (const key of Object.keys(value)) {
        if (SECRET_LLM_KEYS.has(key.toLowerCase())) {
            throw new SlateFormatError(`${label} must not contain raw secret field "${key}"; use "apiKeyEnv" instead`);
        }
    }
    const reviewer: SlateForgeReviewerConfig = {};
    if (value.enabled !== undefined) {
        if (typeof value.enabled !== 'boolean') throw new SlateFormatError(`${label}.enabled must be a boolean`);
        reviewer.enabled = value.enabled;
    }
    if (value.provider !== undefined) {
        if (typeof value.provider !== 'string' || !REVIEWER_PROVIDERS.has(value.provider as SlateForgeReviewerProvider)) {
            throw new SlateFormatError(`${label}.provider must be one of: ${Array.from(REVIEWER_PROVIDERS).join(', ')}`);
        }
        reviewer.provider = value.provider as SlateForgeReviewerProvider;
    }
    if (value.endpoint !== undefined) {
        if (typeof value.endpoint !== 'string' || !value.endpoint.trim()) {
            throw new SlateFormatError(`${label}.endpoint must be a non-empty string`);
        }
        const trimmed = value.endpoint.trim();
        let parsed: URL;
        try {
            parsed = new URL(trimmed);
        } catch {
            throw new SlateFormatError(`${label}.endpoint must be a valid http:// or https:// URL`);
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            throw new SlateFormatError(`${label}.endpoint must use http:// or https://`);
        }
        reviewer.endpoint = trimmed;
    }
    if (value.model !== undefined) {
        if (typeof value.model !== 'string' || !value.model.trim()) {
            throw new SlateFormatError(`${label}.model must be a non-empty string`);
        }
        reviewer.model = value.model.trim();
    }
    if (value.apiKeyEnv !== undefined) {
        if (typeof value.apiKeyEnv !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(value.apiKeyEnv.trim())) {
            throw new SlateFormatError(`${label}.apiKeyEnv must be an environment variable name like JEV_API_KEY`);
        }
        reviewer.apiKeyEnv = value.apiKeyEnv.trim();
    }
    if (value.when !== undefined) {
        if (typeof value.when !== 'string' || !REVIEWER_WHEN.has(value.when as SlateForgeReviewerWhen)) {
            throw new SlateFormatError(`${label}.when must be one of: ${Array.from(REVIEWER_WHEN).join(', ')}`);
        }
        reviewer.when = value.when as SlateForgeReviewerWhen;
    }
    if (value.minConfidence !== undefined) {
        if (typeof value.minConfidence !== 'number' || !Number.isFinite(value.minConfidence) || value.minConfidence < 0 || value.minConfidence > 1) {
            throw new SlateFormatError(`${label}.minConfidence must be a number between 0 and 1`);
        }
        reviewer.minConfidence = value.minConfidence;
    }
    if (value.timeoutSeconds !== undefined) {
        reviewer.timeoutSeconds = boundedInteger(value.timeoutSeconds, `${label}.timeoutSeconds`, 1, 120);
    }
    return reviewer;
}

export function parseForgeConfig(value: unknown): SlateForgeConfig {
    if (!isRecord(value)) throw new SlateFormatError('slate.json forge must be an object');
    const forge: SlateForgeConfig = {};
    if (value.policy !== undefined) {
        if (!isRecord(value.policy)) throw new SlateFormatError('slate.json forge.policy must be an object');
        const policy: SlateForgePolicyConfig = {};
        if (value.policy.candidates !== undefined) {
            policy.candidates = boundedInteger(value.policy.candidates, 'slate.json forge.policy.candidates', 1, 8);
        }
        if (value.policy.metric !== undefined) {
            if (!Array.isArray(value.policy.metric) || value.policy.metric.length === 0) {
                throw new SlateFormatError('slate.json forge.policy.metric must be a non-empty list of metrics');
            }
            const seen = new Set<string>();
            const metrics: SlateForgePolicyMetric[] = [];
            for (const item of value.policy.metric) {
                if (typeof item !== 'string' || !FORGE_METRICS.has(item as SlateForgePolicyMetric)) {
                    throw new SlateFormatError(`slate.json forge.policy.metric entries must be one of: ${Array.from(FORGE_METRICS).join(', ')}`);
                }
                if (!seen.has(item)) {
                    seen.add(item);
                    metrics.push(item as SlateForgePolicyMetric);
                }
            }
            policy.metric = metrics;
        }
        if (value.policy.autoMerge !== undefined) {
            if (typeof value.policy.autoMerge !== 'boolean') {
                throw new SlateFormatError('slate.json forge.policy.autoMerge must be a boolean');
            }
            policy.autoMerge = value.policy.autoMerge;
        }
        if (value.policy.reviewer !== undefined) {
            policy.reviewer = parseForgeReviewerConfig(value.policy.reviewer);
        }
        forge.policy = policy;
    }
    return forge;
}

export function parseConfig(text: string): SlateConfig {
    let value: unknown;
    try {
        value = JSON.parse(text);
    } catch (error) {
        throw new SlateFormatError(`slate.json is not valid JSON: ${(error as Error).message}`);
    }
    if (!isRecord(value)) throw new SlateFormatError('slate.json must be an object');
    if (value.slate !== FORMAT_VERSION) throw new SlateFormatError(`slate.json must declare "slate": ${FORMAT_VERSION}`);
    if (typeof value.name !== 'string' || !value.name.trim()) throw new SlateFormatError('slate.json needs a name');
    const language = value.language === undefined ? DEFAULT_NODE_LANGUAGE : value.language;
    if (typeof language !== 'string') throw new SlateFormatError('slate.json language must be a string');
    const config: SlateConfig = { slate: FORMAT_VERSION, name: value.name, language };
    if (value.slateToolVersion !== undefined) {
        if (typeof value.slateToolVersion !== 'string' || !value.slateToolVersion.trim()) {
            throw new SlateFormatError('slate.json slateToolVersion must be a non-empty string');
        }
        config.slateToolVersion = value.slateToolVersion.trim();
    }
    if (value.compile !== undefined) {
        if (!isRecord(value.compile) || typeof value.compile.outDir !== 'string') {
            throw new SlateFormatError('slate.json compile.outDir must be a string');
        }
        if (value.compile.emitInitPy !== undefined && typeof value.compile.emitInitPy !== 'boolean') {
            throw new SlateFormatError('slate.json compile.emitInitPy must be true or false');
        }
        if (value.compile.formatter !== undefined && value.compile.formatter !== 'ruff') {
            throw new SlateFormatError('slate.json compile.formatter must be "ruff"');
        }
        config.compile = {
            outDir: value.compile.outDir,
            ...(value.compile.emitInitPy === true ? { emitInitPy: true } : {}),
            ...(value.compile.formatter === 'ruff' ? { formatter: 'ruff' as const } : {}),
        };
    }
    if (value.library !== undefined) config.library = stringList(value.library, 'slate.json library');
    if (value.pythonPath !== undefined) config.pythonPath = parsePythonPath(value.pythonPath);
    if (value.ci !== undefined) config.ci = parseCiConfig(value.ci);
    if (value.verification !== undefined) config.verification = parseVerificationConfig(value.verification);
    if (value.llm !== undefined) config.llm = parseLlmConfig(value.llm);
    if (value.forge !== undefined) config.forge = parseForgeConfig(value.forge);
    return config;
}

export function serializeConfig(config: SlateConfig): string {
    const value: Record<string, unknown> = {
        slate: FORMAT_VERSION,
        name: config.name,
        language: config.language,
    };
    if (config.slateToolVersion !== undefined) value.slateToolVersion = config.slateToolVersion;
    if (config.compile !== undefined) {
        value.compile = {
            outDir: config.compile.outDir,
            ...(config.compile.emitInitPy === true ? { emitInitPy: true } : {}),
            ...(config.compile.formatter === 'ruff' ? { formatter: 'ruff' } : {}),
        };
    }
    if (config.library !== undefined) value.library = config.library;
    if (config.pythonPath !== undefined) value.pythonPath = parsePythonPath(config.pythonPath);
    if (config.ci !== undefined) value.ci = parseCiConfig(config.ci);
    if (config.verification !== undefined) value.verification = parseVerificationConfig(config.verification);
    if (config.llm !== undefined) value.llm = parseLlmConfig(config.llm);
    if (config.forge !== undefined) value.forge = parseForgeConfig(config.forge);
    return `${JSON.stringify(value, null, 2)}\n`;
}

export function emptyLayout(): SlateLayout {
    return { positions: {}, notes: [], refs: [], placeholders: [], mapPositions: {}, flowPositions: {} };
}

function points(value: unknown): Record<string, Point> {
    const result: Record<string, Point> = {};
    if (!isRecord(value)) return result;
    for (const [id, point] of Object.entries(value)) {
        if (isRecord(point) && Number.isFinite(point.x) && Number.isFinite(point.y)) result[id] = { x: point.x as number, y: point.y as number };
    }
    return result;
}

const NOTE_MODES = new Set<NoteMode>(['board', 'overlay']);
const NOTE_AUTHORS = new Set<NoteAuthor>(['human', 'agent']);
const NOTE_STATUSES = new Set<NoteStatus>(['open', 'addressed', 'resolved']);
const NOTE_TAGS = new Set<NoteTag>(['fix', 'change', 'question', 'keep', 'split']);

function parseBoardNote(raw: unknown): BoardNote | null {
    if (!isRecord(raw)) return null;
    if (typeof raw.id !== 'string' || typeof raw.title !== 'string' || typeof raw.body !== 'string') return null;
    if (raw.attachedTo !== null && typeof raw.attachedTo !== 'string') return null;
    const note: BoardNote = {
        id: raw.id,
        title: raw.title,
        body: raw.body,
        attachedTo: raw.attachedTo,
    };
    if (typeof raw.mode === 'string' && NOTE_MODES.has(raw.mode as NoteMode)) note.mode = raw.mode as NoteMode;
    if (typeof raw.author === 'string' && NOTE_AUTHORS.has(raw.author as NoteAuthor)) note.author = raw.author as NoteAuthor;
    if (typeof raw.status === 'string' && NOTE_STATUSES.has(raw.status as NoteStatus)) note.status = raw.status as NoteStatus;
    if (typeof raw.tag === 'string' && NOTE_TAGS.has(raw.tag as NoteTag)) note.tag = raw.tag as NoteTag;
    if (Array.isArray(raw.replies)) {
        const replies: NoteReply[] = [];
        for (const item of raw.replies) {
            if (!isRecord(item)) continue;
            if (typeof item.id !== 'string' || typeof item.body !== 'string') continue;
            const author: NoteAuthor = typeof item.author === 'string' && NOTE_AUTHORS.has(item.author as NoteAuthor)
                ? (item.author as NoteAuthor)
                : 'human';
            const createdAt = typeof item.createdAt === 'string' ? item.createdAt : '';
            replies.push({ id: item.id, author, body: item.body, createdAt });
        }
        if (replies.length > 0) note.replies = replies;
    }
    if (typeof raw.createdAt === 'string' && raw.createdAt) note.createdAt = raw.createdAt;
    if (typeof raw.updatedAt === 'string' && raw.updatedAt) note.updatedAt = raw.updatedAt;
    return note;
}

function mergeNoteReplies(
    latestReplies: readonly NoteReply[] | undefined,
    nextReplies: readonly NoteReply[] | undefined,
): NoteReply[] | undefined {
    const latestList = latestReplies ?? [];
    const nextList = nextReplies ?? [];
    if (latestList.length === 0 && nextList.length === 0) return undefined;
    const seen = new Set<string>();
    const combined: Array<{ reply: NoteReply; order: number }> = [];
    let order = 0;
    for (const reply of latestList) {
        if (seen.has(reply.id)) continue;
        seen.add(reply.id);
        combined.push({ reply, order: order++ });
    }
    for (const reply of nextList) {
        if (seen.has(reply.id)) continue;
        seen.add(reply.id);
        combined.push({ reply, order: order++ });
    }
    combined.sort((a, b) => {
        if (a.reply.createdAt < b.reply.createdAt) return -1;
        if (a.reply.createdAt > b.reply.createdAt) return 1;
        return a.order - b.order;
    });
    return combined.map(entry => entry.reply);
}

function mergeDivergedNote(
    latestNote: BoardNote,
    baseNote: BoardNote | undefined,
    nextNote: BoardNote,
): BoardNote {
    const latestUpdatedAt = latestNote.updatedAt ?? '';
    const nextUpdatedAt = nextNote.updatedAt ?? '';
    const latestIsNewer = latestUpdatedAt > nextUpdatedAt;

    const mergeScalar = <K extends 'title' | 'body' | 'attachedTo' | 'mode' | 'author' | 'tag'>(
        field: K,
    ): BoardNote[K] => {
        if (!baseNote) {
            return latestNote[field] === nextNote[field]
                ? nextNote[field]
                : (latestIsNewer ? latestNote[field] : nextNote[field]);
        }
        const latestChanged = latestNote[field] !== baseNote[field];
        const nextChanged = nextNote[field] !== baseNote[field];
        if (nextChanged && !latestChanged) return nextNote[field];
        if (latestChanged && !nextChanged) return latestNote[field];
        if (!latestChanged && !nextChanged) return latestNote[field];
        if (latestNote[field] === nextNote[field]) return nextNote[field];
        return latestIsNewer ? latestNote[field] : nextNote[field];
    };

    const baseReplyIds = new Set((baseNote?.replies ?? []).map(reply => reply.id));
    const latestAddedHumanReopen = latestNote.status === 'open'
        && (latestNote.replies ?? []).some(reply => reply.author === 'human' && !baseReplyIds.has(reply.id));
    const nextAddedHumanReopen = nextNote.status === 'open'
        && (nextNote.replies ?? []).some(reply => reply.author === 'human' && !baseReplyIds.has(reply.id));

    let status: NoteStatus | undefined;
    if (latestAddedHumanReopen || nextAddedHumanReopen) {
        status = 'open';
    } else if (!baseNote) {
        status = latestNote.status === nextNote.status
            ? nextNote.status
            : (latestIsNewer ? latestNote.status : nextNote.status);
    } else {
        const latestStatusChanged = latestNote.status !== baseNote.status;
        const nextStatusChanged = nextNote.status !== baseNote.status;
        if (nextStatusChanged && !latestStatusChanged) {
            status = nextNote.status;
        } else if (latestStatusChanged && !nextStatusChanged) {
            status = latestNote.status;
        } else if (!latestStatusChanged && !nextStatusChanged) {
            status = latestNote.status;
        } else if (latestNote.status === nextNote.status) {
            status = nextNote.status;
        } else {
            status = latestIsNewer ? latestNote.status : nextNote.status;
        }
    }

    const merged: BoardNote = {
        id: latestNote.id,
        title: mergeScalar('title'),
        body: mergeScalar('body'),
        attachedTo: mergeScalar('attachedTo'),
    };
    const mode = mergeScalar('mode');
    if (mode !== undefined) merged.mode = mode;
    const author = mergeScalar('author');
    if (author !== undefined) merged.author = author;
    if (status !== undefined) merged.status = status;
    const tag = mergeScalar('tag');
    if (tag !== undefined) merged.tag = tag;
    const replies = mergeNoteReplies(latestNote.replies, nextNote.replies);
    if (replies !== undefined) merged.replies = replies;
    const createdAt = latestNote.createdAt ?? nextNote.createdAt ?? baseNote?.createdAt;
    if (createdAt !== undefined) merged.createdAt = createdAt;
    const updatedAt = latestNote.updatedAt && nextNote.updatedAt
        ? (latestNote.updatedAt >= nextNote.updatedAt ? latestNote.updatedAt : nextNote.updatedAt)
        : (latestNote.updatedAt ?? nextNote.updatedAt);
    if (updatedAt !== undefined) merged.updatedAt = updatedAt;
    return merged;
}

/**
 * Three-way merge of layout notes by ID so concurrent human canvas annotations are never
 * clobbered when an MCP tool (e.g. auto-layout or stub placement) writes layout.json.
 */
export function mergeBoardNotes(
    latest: readonly BoardNote[],
    base: readonly BoardNote[],
    next: readonly BoardNote[],
): BoardNote[] {
    const baseById = new Map(base.map(n => [n.id, n]));
    const nextById = new Map(next.map(n => [n.id, n]));
    const result: BoardNote[] = [];
    const emitted = new Set<string>();

    for (const note of latest) {
        const wasInBase = baseById.has(note.id);
        const nextNote = nextById.get(note.id);
        if (wasInBase && !nextNote) {
            // Explicitly deleted between base -> next.
            continue;
        }
        if (nextNote) {
            const baseNote = baseById.get(note.id);
            const nextChanged = !baseNote || JSON.stringify(baseNote) !== JSON.stringify(nextNote);
            const latestChanged = !baseNote || JSON.stringify(baseNote) !== JSON.stringify(note);
            if (!nextChanged) {
                result.push(note);
            } else if (!latestChanged) {
                result.push(nextNote);
            } else {
                result.push(mergeDivergedNote(note, baseNote, nextNote));
            }
        } else {
            // Added concurrently in latest after base was read: preserve it.
            result.push(note);
        }
        emitted.add(note.id);
    }
    for (const note of next) {
        // Delete wins over concurrent edit: if a note existed in base and is absent from
        // latest, it was deleted concurrently on disk and must never be resurrected.
        if (emitted.has(note.id) || baseById.has(note.id)) continue;
        result.push(note);
        emitted.add(note.id);
    }
    return result;
}

/** Three-way merge of canvas position maps with delete-wins over concurrent edits. */
export function applyPointDelta(
    latestMap: Record<string, Point>,
    baseMap: Record<string, Point>,
    nextMap: Record<string, Point>,
): Record<string, Point> {
    const merged: Record<string, Point> = { ...latestMap };
    for (const key of Object.keys(baseMap)) {
        if (!(key in nextMap)) delete merged[key];
    }
    for (const [key, pt] of Object.entries(nextMap)) {
        const prev = baseMap[key];
        // Delete wins over concurrent edit: if key existed in base and was deleted in latest,
        // do not resurrect it even if next moved its coordinates.
        if (prev && !(key in latestMap)) continue;
        if (!prev || prev.x !== pt.x || prev.y !== pt.y) {
            merged[key] = pt;
        }
    }
    return merged;
}

/** Three-way merge of per-flow position scopes with per-key delete-wins over concurrent edits. */
export function mergeFlowPositions(
    latestFlows: SlateLayout['flowPositions'],
    baseFlows: SlateLayout['flowPositions'],
    nextFlows: SlateLayout['flowPositions'],
): SlateLayout['flowPositions'] {
    const mergedFlowPositions: SlateLayout['flowPositions'] = {};
    const allFlowKeys = new Set([
        ...Object.keys(latestFlows),
        ...Object.keys(baseFlows),
        ...Object.keys(nextFlows),
    ]);
    for (const flowKey of allFlowKeys) {
        const mergedEntries = applyPointDelta(
            latestFlows[flowKey] ?? {},
            baseFlows[flowKey] ?? {},
            nextFlows[flowKey] ?? {},
        );
        if (Object.keys(mergedEntries).length > 0) {
            mergedFlowPositions[flowKey] = mergedEntries;
        }
    }
    return mergedFlowPositions;
}

/** Three-way merge of full SlateLayout records (notes + root/map/flow positions). */
export function mergeLayouts(latest: SlateLayout, base: SlateLayout, next: SlateLayout): SlateLayout {
    return {
        ...latest,
        notes: mergeBoardNotes(latest.notes, base.notes, next.notes),
        refs: next.refs,
        placeholders: next.placeholders,
        positions: applyPointDelta(latest.positions, base.positions, next.positions),
        mapPositions: applyPointDelta(latest.mapPositions, base.mapPositions, next.mapPositions),
        flowPositions: mergeFlowPositions(latest.flowPositions, base.flowPositions, next.flowPositions),
    };
}

export function parseLayout(text: string | undefined): SlateLayout {
    if (text === undefined || !text.trim()) return emptyLayout();
    const value: unknown = JSON.parse(text);
    if (!isRecord(value)) throw new SlateFormatError('layout.json must be an object');
    const positions = points(value.positions);
    const notes = Array.isArray(value.notes)
        ? value.notes.map(parseBoardNote).filter((note): note is BoardNote => note !== null)
        : [];
    const refs = Array.isArray(value.refs)
        ? value.refs.filter((ref): ref is CanvasRef => isRecord(ref) && typeof ref.id === 'string' && typeof ref.target === 'string')
            .map(ref => ({ id: ref.id, target: ref.target }))
        : [];
    const placeholders = Array.isArray(value.placeholders)
        ? value.placeholders.filter((item): item is Placeholder => isRecord(item) && typeof item.id === 'string' && typeof item.name === 'string'
            && (item.signature === undefined || typeof item.signature === 'string'))
            .map(item => item.signature ? { id: item.id, name: item.name, signature: item.signature } : { id: item.id, name: item.name })
        : [];
    const flowPositions: SlateLayout['flowPositions'] = {};
    if (isRecord(value.flowPositions)) for (const [flow, entries] of Object.entries(value.flowPositions)) flowPositions[flow] = points(entries);
    return { positions, notes, refs, placeholders, mapPositions: points(value.mapPositions), flowPositions };
}

/** Empty sections are omitted so older layout files stay unchanged; layout keeps placement only. */
export function serializeLayout(layout: SlateLayout): string {
    const value: Record<string, unknown> = { positions: layout.positions, notes: layout.notes };
    if (layout.refs.length) value.refs = layout.refs;
    if (layout.placeholders.length) value.placeholders = layout.placeholders;
    if (Object.keys(layout.mapPositions).length) value.mapPositions = layout.mapPositions;
    if (Object.keys(layout.flowPositions).length) value.flowPositions = layout.flowPositions;
    return `${JSON.stringify(value, null, 2)}\n`;
}

export function parseNode(text: string): SlateNode {
    let value: unknown;
    try {
        value = JSON.parse(text);
    } catch (error) {
        throw new SlateFormatError(`not valid JSON: ${(error as Error).message}`);
    }
    if (!isRecord(value)) throw new SlateFormatError('a node must be a JSON object');
    if (value.slate !== FORMAT_VERSION) throw new SlateFormatError(`a node must declare "slate": ${FORMAT_VERSION}`);
    if (typeof value.name !== 'string' || !NAME.test(value.name)) throw new SlateFormatError('name must be an identifier');
    if (value.language !== undefined && typeof value.language !== 'string') throw new SlateFormatError('language must be a string');
    if (value.describedBy !== undefined && value.describedBy !== 'human' && value.describedBy !== 'llama') {
        throw new SlateFormatError('describedBy must be "human" or "llama"');
    }
    if (value.locked !== undefined && typeof value.locked !== 'boolean') throw new SlateFormatError('locked must be true or false');
    if (value.kind !== undefined && value.kind !== 'prelude' && value.kind !== 'epilogue' && value.kind !== 'class' && value.kind !== 'type') {
        throw new SlateFormatError('kind must be "prelude", "epilogue", "class", or "type"');
    }
    let classOwner: string | undefined;
    if (value.classOwner !== undefined) {
        if (typeof value.classOwner !== 'string' || !value.classOwner.trim()) {
            throw new SlateFormatError('classOwner must be a non-empty class node ID');
        }
        classOwner = assertSafeNodeId(value.classOwner);
        if (value.kind !== undefined) {
            throw new SlateFormatError('a node cannot declare both "kind" and "classOwner"');
        }
    }
    if (value.order !== undefined && !Number.isInteger(value.order)) throw new SlateFormatError('order must be an integer');
    let codeFile: string | undefined;
    if (value.codeFile !== undefined) {
        if (typeof value.codeFile !== 'string' || !CODE_FILE_BASENAME.test(value.codeFile) || value.codeFile.includes('..')) {
            throw new SlateFormatError(`codeFile must be a safe basename with extension (got "${String(value.codeFile)}")`);
        }
        codeFile = value.codeFile;
    }
    let codeHash: string | undefined;
    if (value.codeHash !== undefined) {
        if (typeof value.codeHash !== 'string' || !CODE_HASH_PATTERN.test(value.codeHash)) {
            throw new SlateFormatError('codeHash must be a sha256:<64-hex> digest');
        }
        codeHash = value.codeHash;
    }
    const extra: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) if (!NODE_KEYS.includes(key)) extra[key] = item;
    return {
        name: value.name,
        language: value.language as string | undefined,
        intent: optionalString(value.intent, 'intent'),
        contract: optionalString(value.contract, 'contract'),
        context: stringList(value.context, 'context'),
        cases: Array.isArray(value.cases) ? value.cases : undefined,
        check: value.check !== undefined ? stringList(value.check, 'check') : undefined,
        verification: isRecord(value.verification) ? value.verification as unknown as NodeVerificationResult : undefined,
        examples: stringList(value.examples, 'examples'),
        describedBy: value.describedBy as SlateNode['describedBy'],
        locked: value.locked === true,
        kind: value.kind as NodeKind | undefined,
        classOwner,
        order: value.order as number | undefined,
        imports: stringList(value.imports, 'imports'),
        uses: stringList(value.uses, 'uses'),
        code: value.code !== undefined ? stringList(value.code, 'code') : [],
        ...(codeFile ? { codeFile } : {}),
        ...(codeHash ? { codeHash } : {}),
        extra,
    };
}

export function serializeNode(node: SlateNode, options?: { paired?: boolean }): string {
    const value: Record<string, unknown> = { slate: FORMAT_VERSION, name: node.name };
    if (node.language) value.language = node.language;
    if (node.kind) value.kind = node.kind;
    if (node.classOwner) value.classOwner = node.classOwner;
    if (node.intent) value.intent = node.intent;
    if (node.contract) value.contract = node.contract;
    if (node.context.length) value.context = node.context;
    if (node.cases?.length) value.cases = node.cases;
    if (node.check?.length) value.check = node.check;
    if (node.verification) value.verification = node.verification;
    if (node.examples.length) value.examples = node.examples;
    if (node.describedBy) value.describedBy = node.describedBy;
    value.locked = node.locked;
    if (node.order !== undefined) value.order = node.order;
    if (node.imports.length) value.imports = node.imports;
    if (node.uses.length) value.uses = node.uses;
    Object.assign(value, node.extra);
    if (options?.paired === true && node.codeFile && node.codeHash) {
        value.codeFile = node.codeFile;
        value.codeHash = node.codeHash;
    } else {
        value.code = node.code;
    }
    return `${JSON.stringify(value, null, 2)}\n`;
}

/** Validate a relative node ID (`clamp`, `math/double`) and reject traversal or control chars. */
export function assertSafeNodeId(rawId: string): string {
    if (typeof rawId !== 'string' || /[\0\r\n]/.test(rawId)) {
        throw new SlateFormatError(`Path traversal rejected: "${String(rawId)}" is not a valid node ID.`);
    }
    const normalized = rawId.trim().replace(/\\/g, '/');
    if (!normalized || normalized.startsWith('/') || normalized.endsWith('/') || /^[A-Za-z]:/.test(normalized)) {
        throw new SlateFormatError(`Path traversal rejected: "${rawId}" is not a valid node ID.`);
    }
    const segments = normalized.split('/');
    if (segments.some(seg => !seg || seg === '.' || seg === '..')) {
        throw new SlateFormatError(`Path traversal rejected: "${rawId}" contains unsafe path segments.`);
    }
    return normalized;
}

export function nodeIdForPath(relativePath: string): string | null {
    const normalized = relativePath.replace(/\\/g, '/');
    if (!normalized.startsWith(`${NODES_DIR}/`) || !normalized.endsWith('.json')) return null;
    const candidate = normalized.slice(NODES_DIR.length + 1, -'.json'.length);
    if (candidate !== candidate.trim()) return null;
    try {
        return assertSafeNodeId(candidate);
    } catch {
        return null;
    }
}

export function pathForNodeId(nodeId: string): string {
    return `${NODES_DIR}/${assertSafeNodeId(nodeId)}.json`;
}
