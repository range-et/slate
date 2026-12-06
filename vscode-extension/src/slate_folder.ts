import type { SyntaxNode } from '@lezer/common';
import * as ts from 'typescript';

import { checkCppNodeCode, parseCppModule } from './cpp_adapter';
import { checkCSharpNodeCode, parseCSharpModule } from './csharp_adapter';
import type { BoardNote, CanvasRef, ClassFrameField, ClassFrameMeta, HarnessDocument, NodeVerificationResult, ParseModuleResult, Placeholder, Point } from './harness_protocol';
import {
    codeLines,
    codeText,
    FORMAT_VERSION,
    SlateFormatError,
    tryNormalizeLanguage,
    type Jpl60CheckResult,
} from './language_types';
import { mapNormalizedOffset, parseModule, parseNormalizedPython, parseNormalizedPythonTree } from './python_adapter';
import { parseProseModule } from './prose_adapter';
import {
    checkTsNodeCode,
    classifyTsDeclaration,
    extractTsMethodModifiers,
    parseTsMethodNode,
    parseTsModule,
    scriptKindForPath,
} from './ts_adapter';

/** True when a TS/JS owned-method node's leaf file ID matches `<name>__get` or `<name>__set` for that accessor kind. */
export function isValidTsAccessorLeafId(
    leafId: string,
    memberName: string,
    accessor: 'get' | 'set' | null,
): boolean {
    return (accessor === 'get' && leafId === `${memberName}__get`)
        || (accessor === 'set' && leafId === `${memberName}__set`);
}

export {
    codeLines,
    codeText,
    FORMAT_VERSION,
    SlateFormatError,
    type Jpl60CheckResult,
};

// The decoupled `slate/` folder: slate.json, layout.json, and one JSON file per
// node under nodes/. See SLATE_HARNESS_PLAN.md → "Workspace format".

export const SLATE_DIR = 'slate';
export const NODES_DIR = `${SLATE_DIR}/nodes`;
export const CONFIG_PATH = `${SLATE_DIR}/slate.json`;
export const LAYOUT_PATH = `${SLATE_DIR}/layout.json`;

export type SlateLlmProvider = 'llama.cpp' | 'ollama' | 'openrouter' | 'openai-compatible';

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
}

export interface SlateCiConfig {
    srcRoots?: string[];
    testRoots?: string[];
    requireTests?: boolean;
    allowLibraryInOutDir?: boolean;
}

export type ValidateCallMode = 'strict' | 'lax' | 'off';

export interface SlateVerificationConfig {
    validateCall?: ValidateCallMode;
}

export interface SlateConfig {
    slate: 3;
    name: string;
    language: string;
    compile?: { outDir: string };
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
}

export interface SlateLayout {
    positions: Record<string, Point>;
    notes: BoardNote[];
    refs: CanvasRef[];
    placeholders: Placeholder[];
    mapPositions: Record<string, Point>;
    flowPositions: Record<string, Record<string, Point>>;
}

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
    /** Unknown keys, preserved on write. */
    extra: Record<string, unknown>;
}

export type NodeKind = 'prelude' | 'epilogue' | 'class' | 'type';

const NODE_KEYS = ['slate', 'name', 'language', 'kind', 'classOwner', 'intent', 'contract', 'context', 'cases', 'check', 'verification', 'examples', 'describedBy', 'locked', 'order', 'imports', 'uses', 'code'];
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ZERO_RANGE = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };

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
const SECRET_LLM_KEYS = new Set(['apikey', 'api_key', 'token', 'secret', 'authorization']);
const ENV_VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function boundedInteger(value: unknown, label: string, min: number, max?: number): number {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || (max !== undefined && value > max)) {
        const range = max !== undefined ? `between ${min} and ${max}` : `>= ${min}`;
        throw new SlateFormatError(`${label} must be an integer ${range}`);
    }
    return value;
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

function parseVerificationConfig(value: unknown): SlateVerificationConfig {
    if (!isRecord(value)) throw new SlateFormatError('slate.json verification must be an object');
    const verification: SlateVerificationConfig = {};
    if (value.validateCall !== undefined) {
        if (typeof value.validateCall !== 'string' || !VALIDATE_CALL_MODES.has(value.validateCall as ValidateCallMode)) {
            throw new SlateFormatError('slate.json verification.validateCall must be "strict", "lax", or "off"');
        }
        verification.validateCall = value.validateCall as ValidateCallMode;
    }
    return verification;
}

function parsePythonPath(value: unknown): string {
    if (typeof value !== 'string' || /[\0\r\n]/.test(value) || !value.trim()) {
        throw new SlateFormatError('slate.json pythonPath must be a non-empty string');
    }
    return value.trim();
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
    const language = value.language === undefined ? 'python' : value.language;
    if (typeof language !== 'string') throw new SlateFormatError('slate.json language must be a string');
    const config: SlateConfig = { slate: FORMAT_VERSION, name: value.name, language };
    if (value.compile !== undefined) {
        if (!isRecord(value.compile) || typeof value.compile.outDir !== 'string') {
            throw new SlateFormatError('slate.json compile.outDir must be a string');
        }
        config.compile = { outDir: value.compile.outDir };
    }
    if (value.library !== undefined) config.library = stringList(value.library, 'slate.json library');
    if (value.pythonPath !== undefined) config.pythonPath = parsePythonPath(value.pythonPath);
    if (value.ci !== undefined) config.ci = parseCiConfig(value.ci);
    if (value.verification !== undefined) config.verification = parseVerificationConfig(value.verification);
    if (value.llm !== undefined) config.llm = parseLlmConfig(value.llm);
    return config;
}

export function serializeConfig(config: SlateConfig): string {
    const value: Record<string, unknown> = {
        slate: FORMAT_VERSION,
        name: config.name,
        language: config.language,
    };
    if (config.compile !== undefined) value.compile = { outDir: config.compile.outDir };
    if (config.library !== undefined) value.library = config.library;
    if (config.pythonPath !== undefined) value.pythonPath = parsePythonPath(config.pythonPath);
    if (config.ci !== undefined) value.ci = parseCiConfig(config.ci);
    if (config.verification !== undefined) value.verification = parseVerificationConfig(config.verification);
    if (config.llm !== undefined) value.llm = parseLlmConfig(config.llm);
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

export function parseLayout(text: string | undefined): SlateLayout {
    if (text === undefined || !text.trim()) return emptyLayout();
    const value: unknown = JSON.parse(text);
    if (!isRecord(value)) throw new SlateFormatError('layout.json must be an object');
    const positions = points(value.positions);
    const notes = Array.isArray(value.notes)
        ? value.notes.filter((note): note is BoardNote => isRecord(note)
            && typeof note.id === 'string' && typeof note.title === 'string' && typeof note.body === 'string'
            && (note.attachedTo === null || typeof note.attachedTo === 'string'))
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
        code: stringList(value.code, 'code'),
        extra,
    };
}

export function serializeNode(node: SlateNode): string {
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
    value.code = node.code;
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

/** Top-level Python statements other than the definition (imports belong in `imports`). */
function extraPythonStatements(source: string): number {
    const allowed = new Set(['FunctionDefinition', 'ClassDefinition', 'DecoratedStatement', 'Comment']);
    let count = 0;
    for (let child = parseNormalizedPythonTree(source).topNode.firstChild; child; child = child.nextSibling) {
        if (!allowed.has(child.name)) count++;
    }
    return count;
}

/**
 * Index one node file as a HarnessDocument. Unit ranges are relative to the
 * node's code text (the `code` lines joined), which is also what `sources` holds.
 */
export function indexNode(
    relativePath: string,
    text: string,
    defaultLanguage: string,
    version: number | null,
    options?: { checkJpl60?: boolean },
): { document: HarnessDocument; node: SlateNode | null; code: string } {
    const nodeId = nodeIdForPath(relativePath) ?? relativePath;
    const base = { id: `node:${nodeId}`, path: relativePath, version, stale: false };
    let node: SlateNode;
    try {
        node = parseNode(text);
    } catch (error) {
        const parsed = parseModule('', relativePath);
        return {
            document: {
                ...parsed, ...base, valid: false,
                diagnostics: [{ code: 'node-format', message: `${relativePath}: ${(error as Error).message}`, range: ZERO_RANGE }],
            },
            node: null,
            code: '',
        };
    }
    const code = codeText(node);
    const rawLanguage = node.language ?? defaultLanguage;
    const canonical = tryNormalizeLanguage(rawLanguage);
    if (!canonical) {
        const parsed = parseModule('', relativePath);
        return {
            document: {
                ...parsed, ...base, valid: false,
                diagnostics: [{ code: 'node-language', message: `No adapter for language "${rawLanguage}" yet.`, range: ZERO_RANGE }],
            },
            node,
            code,
        };
    }

    let parsed: ParseModuleResult;
    if (canonical === 'prose') {
        parsed = parseProseModule(code, relativePath, nodeId, node);
    } else if (canonical === 'typescript' || canonical === 'javascript') {
        const ext = typeof node.extra.extension === 'string'
            ? node.extra.extension
            : (canonical === 'javascript' ? '.js' : '.ts');
        const tsDocPath = typeof node.extra.modulePath === 'string' && node.extra.modulePath
            ? node.extra.modulePath
            : `${nodeId}${ext}`;
        parsed = node.classOwner
            ? parseTsMethodNode(code, tsDocPath, nodeId)
            : parseTsModule(code, tsDocPath, nodeId);
    } else if (canonical === 'csharp') {
        parsed = parseCSharpModule(code, relativePath, nodeId);
    } else if (canonical === 'cpp' || canonical === 'arduino') {
        parsed = parseCppModule(code, relativePath, nodeId);
    } else {
        parsed = parseModule(code, relativePath, nodeId);
    }

    const diagnostics = [...parsed.diagnostics];
    if (node.kind === 'prelude' || node.kind === 'epilogue') {
        // Module state: any statements; conditional definitions inside it are not separate nodes.
        return { document: { ...parsed, ...base, source: code, nodeKind: node.kind, imports: node.imports, uses: node.uses, units: [], diagnostics }, node, code };
    }
    const isClassFrame = node.kind === 'class';
    const isTypeNode = node.kind === 'type';
    const classMeta = isClassFrame && (canonical === 'python' || canonical === 'typescript' || canonical === 'javascript')
        ? extractClassFrameMetadata(code, canonical)
        : undefined;
    if (parsed.valid) {
        const topLevel = parsed.units.filter(unit => unit.parentId === null);
        const definition = topLevel.find(unit => unit.id === nodeId);
        if (!definition) {
            diagnostics.push({ code: 'node-definition-missing', message: `code must define ${node.name}.`, range: ZERO_RANGE });
        } else {
            if (node.classOwner && definition.kind === 'function') {
                definition.kind = 'method';
            }
            definition.annotation = {
                intent: node.intent,
                contract: node.contract,
                dependencies: node.context,
                context: node.context,
                cases: node.cases,
                imports: node.imports,
                uses: node.uses,
                examples: node.examples,
                verification: node.verification,
                locked: node.locked,
                ...(node.classOwner ? { classOwner: node.classOwner } : {}),
            };
        }
        if (isClassFrame && (canonical === 'typescript' || canonical === 'javascript')) {
            if (classifyTsDeclaration(code, `${nodeId}.tsx`) !== 'class') {
                diagnostics.push({
                    code: 'node-definition-missing',
                    message: `Class frame "${node.name}" must contain a class declaration.`,
                    range: ZERO_RANGE,
                });
            }
        }
        if (isTypeNode) {
            const declKind = classifyTsDeclaration(code, `${nodeId}.ts`);
            if (declKind !== 'interface' && declKind !== 'type') {
                diagnostics.push({
                    code: 'node-definition-missing',
                    message: `Type node "${node.name}" must contain a TypeScript interface or type alias declaration.`,
                    range: ZERO_RANGE,
                });
            }
        }
        if (isClassFrame && (canonical === 'python' || canonical === 'typescript' || canonical === 'javascript') && classMeta?.hasMethods) {
            diagnostics.push({
                code: 'class-frame-has-methods',
                message: `Class frame "${node.name}" must contain only the class header and attributes/fields; move methods into owned method nodes.`,
                range: ZERO_RANGE,
            });
        }
        if (canonical === 'python' && (topLevel.length > 1 || extraPythonStatements(code) > 0)) {
            diagnostics.push({
                code: 'node-extra-statements',
                message: 'code must contain exactly one definition; put imports in "imports" and other definitions in their own nodes.',
                range: ZERO_RANGE,
            });
        } else if (canonical !== 'python' && canonical !== 'prose' && topLevel.length > 1) {
            diagnostics.push({
                code: 'node-extra-statements',
                message: 'code must contain exactly one top-level definition; put imports/directives in "imports" and other definitions in their own nodes.',
                range: ZERO_RANGE,
            });
        }
        const leafId = nodeId.split('/').pop() ?? nodeId;
        const isOverloadId = (canonical === 'csharp' || canonical === 'cpp' || canonical === 'arduino')
            && leafId.startsWith(`${node.name}__overload_`)
            && /^\d+$/.test(leafId.slice(`${node.name}__overload_`.length));
        const isMergedTypeId = isTypeNode
            && leafId.startsWith(node.name)
            && /^__type(?:_\d+)?$/.test(leafId.slice(node.name.length));
        const isAccessorId = Boolean(node.classOwner)
            && (canonical === 'typescript' || canonical === 'javascript')
            && isValidTsAccessorLeafId(
                leafId,
                node.name,
                extractTsMethodModifiers(code, `${nodeId}${canonical === 'javascript' ? '.js' : '.ts'}`).accessor,
            );
        if (leafId !== node.name && !isOverloadId && !isMergedTypeId && !isAccessorId) {
            diagnostics.push({ code: 'node-name-mismatch', message: `File name must match name "${node.name}".`, range: ZERO_RANGE });
        }
        if (options?.checkJpl60) {
            let jpl: Jpl60CheckResult | null = null;
            if (canonical === 'python') {
                jpl = checkJpl60(node, code);
            } else if (!node.kind && (canonical === 'typescript' || canonical === 'javascript')) {
                jpl = checkTsNodeCode(code, node.name, {
                    contract: node.contract,
                    language: canonical,
                    isMethod: Boolean(node.classOwner),
                });
            } else if (!node.kind && canonical === 'csharp') {
                jpl = checkCSharpNodeCode(node, nodeId, code, { contract: node.contract, requireContract: true });
            } else if (!node.kind && (canonical === 'cpp' || canonical === 'arduino')) {
                jpl = checkCppNodeCode(node, nodeId, code, { contract: node.contract, requireContract: true });
            }
            if (jpl) {
                for (const diag of jpl.diagnostics) {
                    if (diag.code === 'node-definition-missing' || diag.code === 'node-extra-statements' || diag.code === 'node-name-mismatch' || diag.code === 'class-frame-has-methods') continue;
                    diagnostics.push({ code: diag.code, message: diag.message, range: ZERO_RANGE });
                }
            }
        }
    }
    return {
        document: {
            ...parsed,
            ...base,
            source: code,
            ...(isClassFrame ? { nodeKind: 'class' as const } : isTypeNode ? { nodeKind: 'type' as const } : {}),
            ...(node.classOwner ? { classOwner: node.classOwner } : {}),
            ...(classMeta ? { classMeta } : {}),
            imports: node.imports,
            uses: node.uses,
            verification: node.verification,
            cases: (node.cases as any),
            diagnostics,
        },
        node,
        code,
    };
}

/** Whether parameter `paramName` at `index` is an implicit `self`/`cls` receiver on an owned method (not `@staticmethod`). */
export function isMethodReceiverParam(
    paramName: string,
    index: number,
    decorators: readonly string[] = [],
    isOwnedMethod = false,
): boolean {
    if (!isOwnedMethod || index !== 0) return false;
    const isStatic = decorators.some(dec => {
        const clean = dec.trim().replace(/^@/, '');
        return clean === 'staticmethod' || clean.endsWith('.staticmethod');
    });
    if (isStatic) return false;
    return paramName === 'self' || paramName === 'cls';
}

function extractTsClassFrameMetadata(
    code: string | readonly string[],
    language: 'typescript' | 'javascript',
): ClassFrameMeta & { name: string } {
    const empty: ClassFrameMeta & { name: string } = { name: '', decorators: [], bases: [], fields: [], hasMethods: false };
    const source = `${typeof code === 'string' ? code.replace(/\r\n?/g, '\n') : codeLines(code.join('\n')).join('\n')}\n`;
    const ext = language === 'javascript' ? '.jsx' : '.tsx';
    const sf = ts.createSourceFile(`<class>${ext}`, source, ts.ScriptTarget.Latest, true, scriptKindForPath(`<class>${ext}`, source));
    const diags = (sf as unknown as { parseDiagnostics?: readonly unknown[] }).parseDiagnostics ?? [];
    if (diags.length > 0) return empty;
    const stmts = sf.statements.filter(s => !ts.isEmptyStatement(s));
    if (stmts.length !== 1 || !ts.isClassDeclaration(stmts[0])) return empty;
    const cls = stmts[0];
    const className = cls.name?.text ?? '';
    const decorators = (ts.canHaveDecorators(cls) ? ts.getDecorators(cls) ?? [] : [])
        .map(d => `@${d.expression.getText(sf).trim()}`);
    const bases: string[] = [];
    for (const hc of cls.heritageClauses ?? []) {
        for (const t of hc.types) {
            bases.push(t.getText(sf).trim());
        }
    }
    const fields: ClassFrameField[] = [];
    let hasMethods = false;
    for (const member of cls.members) {
        if (
            ts.isMethodDeclaration(member)
            || ts.isConstructorDeclaration(member)
            || ts.isGetAccessorDeclaration(member)
            || ts.isSetAccessorDeclaration(member)
            || ts.isClassStaticBlockDeclaration(member)
        ) {
            hasMethods = true;
            continue;
        }
        if (ts.isPropertyDeclaration(member)) {
            if (member.initializer) {
                let init: ts.Expression = member.initializer;
                while (ts.isParenthesizedExpression(init) || ts.isAsExpression(init) || ts.isSatisfiesExpression(init)) {
                    init = init.expression;
                }
                if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
                    hasMethods = true;
                    continue;
                }
            }
            const fieldName = member.name.getText(sf).trim();
            const ann = member.type ? member.type.getText(sf).trim() : null;
            const defVal = member.initializer ? member.initializer.getText(sf).trim() : null;
            fields.push({
                name: fieldName,
                annotation: ann && ann.length > 0 ? ann : null,
                defaultValue: defVal && defVal.length > 0 ? defVal : null,
                raw: member.getText(sf).trim(),
            });
        } else if (ts.isIndexSignatureDeclaration(member)) {
            const raw = member.getText(sf).trim();
            const ann = member.type ? member.type.getText(sf).trim() : null;
            fields.push({
                name: member.parameters.map(p => p.getText(sf).trim()).join(', '),
                annotation: ann && ann.length > 0 ? ann : null,
                defaultValue: null,
                raw,
            });
        }
    }
    return { name: className, decorators, bases, fields, hasMethods };
}

/** Extracts decorators, class name, base classes, attribute fields, and whether any method exists in Python or TS/JS class source. */
export function extractClassFrameMetadata(
    code: string | readonly string[],
    language: string = 'python',
): ClassFrameMeta & { name: string } {
    const canonical = tryNormalizeLanguage(language);
    if (canonical === 'typescript' || canonical === 'javascript') {
        return extractTsClassFrameMetadata(code, canonical);
    }
    const source = `${typeof code === 'string' ? code.replace(/\r\n?/g, '\n') : codeLines(code.join('\n')).join('\n')}\n`;
    const { tree, insertedOffsets, errors } = parseNormalizedPython(source);
    const mapOffset = (offset: number) => mapNormalizedOffset(offset, insertedOffsets);

    if (errors.length > 0) {
        return { name: '', decorators: [], bases: [], fields: [], hasMethods: false };
    }

    let classNode: SyntaxNode | null = null;
    const decorators: string[] = [];
    for (let child = tree.topNode.firstChild; child; child = child.nextSibling) {
        if (child.name === 'Comment') continue;
        if (child.name === 'ClassDefinition') {
            if (classNode) return { name: '', decorators: [], bases: [], fields: [], hasMethods: false };
            classNode = child;
        } else if (child.name === 'DecoratedStatement') {
            const innerClass = directNodeChildren(child).find(c => c.name === 'ClassDefinition') ?? null;
            if (!innerClass || classNode) return { name: '', decorators: [], bases: [], fields: [], hasMethods: false };
            classNode = innerClass;
            for (const dec of directNodeChildren(child).filter(c => c.name === 'Decorator')) {
                const rawDec = source.slice(mapOffset(dec.from), mapOffset(dec.to)).trim();
                if (rawDec) decorators.push(rawDec);
            }
        } else {
            return { name: '', decorators: [], bases: [], fields: [], hasMethods: false };
        }
    }

    if (!classNode) {
        return { name: '', decorators: [], bases: [], fields: [], hasMethods: false };
    }

    const nameNode = directNodeChildren(classNode).find(c => c.name === 'VariableName') ?? null;
    const className = nameNode ? source.slice(mapOffset(nameNode.from), mapOffset(nameNode.to)) : '';

    const bases: string[] = [];
    const argList = directNodeChildren(classNode).find(c => c.name === 'ArgList') ?? null;
    if (argList) {
        let segStart = mapOffset(argList.from) + 1;
        for (const item of directNodeChildren(argList)) {
            if (item.name === ',') {
                const baseText = source.slice(segStart, mapOffset(item.from)).trim();
                if (baseText) bases.push(baseText);
                segStart = mapOffset(item.to);
            }
        }
        const tailText = source.slice(segStart, mapOffset(argList.to) - 1).trim();
        if (tailText) bases.push(tailText);
    }

    const fields: ClassFrameField[] = [];
    let hasMethods = false;
    const bodyNode = directNodeChildren(classNode).find(c => c.name === 'Body') ?? null;
    if (bodyNode) {
        for (const stmt of directNodeChildren(bodyNode)) {
            if (stmt.name === ':' || stmt.name === 'Comment') continue;
            if (stmt.name === 'FunctionDefinition' || stmt.name === 'ClassDefinition' || stmt.name === 'DecoratedStatement') {
                hasMethods = true;
                continue;
            }
            if (stmt.name === 'AssignStatement') {
                const parts = directNodeChildren(stmt);
                const fieldVar = parts.find(p => p.name === 'VariableName');
                if (!fieldVar) continue;
                const typeDef = parts.find(p => p.name === 'TypeDef');
                const assignOpIdx = parts.findIndex(p => p.name === 'AssignOp');
                const fieldName = source.slice(mapOffset(fieldVar.from), mapOffset(fieldVar.to));
                const annotation = typeDef ? source.slice(mapOffset(typeDef.from), mapOffset(typeDef.to)).replace(/^\s*:\s*/, '').trim() : null;
                const defaultValue = assignOpIdx >= 0 && parts[assignOpIdx + 1]
                    ? source.slice(mapOffset(parts[assignOpIdx + 1].from), mapOffset(stmt.to)).trim()
                    : null;
                fields.push({
                    name: fieldName,
                    annotation: annotation && annotation.length > 0 ? annotation : null,
                    defaultValue: defaultValue && defaultValue.length > 0 ? defaultValue : null,
                    raw: source.slice(mapOffset(stmt.from), mapOffset(stmt.to)).trim(),
                });
            }
        }
    }

    return { name: className, decorators, bases, fields, hasMethods };
}

/** Check JPL-60 rules: <=60 lines per function/method, explicit parameter & return type annotations, contract documentation. */
export function checkJpl60(node: SlateNode, code?: string): Jpl60CheckResult {
    const rawLines = code !== undefined ? codeLines(code) : node.code;
    const lines = rawLines.flatMap(line => line.split(/\r?\n/));
    const executable = lines.filter(l => l.trim().length > 0 && !l.trim().startsWith('#')).length;
    const diagnostics: Array<{ code: string; message: string }> = [];

    if (node.kind === 'class') {
        const source = `${lines.join('\n')}\n`;
        const parsed = parseModule(source, '<class-frame>', node.name);
        if (!parsed.valid) {
            diagnostics.push({
                code: 'jpl60-class-syntax',
                message: `Class frame "${node.name}" does not contain valid Python.`,
            });
        } else {
            const topLevel = parsed.units.filter(u => u.parentId === null);
            const classUnit = topLevel.find(u => u.kind === 'class' && u.name === node.name);
            if (!classUnit || topLevel.length !== 1 || extraPythonStatements(source) > 0) {
                diagnostics.push({
                    code: 'jpl60-class-definition',
                    message: `Class frame "${node.name}" must contain exactly one class named "${node.name}".`,
                });
            }
            const meta = extractClassFrameMetadata(lines);
            if (meta.hasMethods) {
                diagnostics.push({
                    code: 'class-frame-has-methods',
                    message: `Class frame "${node.name}" must not embed methods; define methods as owned nodes instead.`,
                });
            }
        }
        if (!node.contract || !node.contract.trim()) {
            diagnostics.push({
                code: 'jpl60-contract-missing',
                message: `Node "${node.name}" is missing contract documentation.`,
            });
        }
        return {
            valid: diagnostics.length === 0,
            lineCount: lines.length,
            executableLines: executable,
            diagnostics,
        };
    }

    if (!node.kind && lines.length > 60) {
        diagnostics.push({
            code: 'jpl60-line-count',
            message: `Node "${node.name}" exceeds JPL-60 limit: ${lines.length} lines (>60). Split or refactor into stubs and a flow composition.`,
        });
    }

    if (!node.kind) {
        const source = `${lines.join('\n')}\n`;
        const parsed = parseModule(source, '<node>', node.name);
        if (parsed.valid) {
            const def = parsed.units.find(u => u.parentId === null && u.name === node.name);
            if (def && (def.kind === 'function' || def.kind === 'method')) {
                const isOwnedMethod = Boolean(node.classOwner);
                if (isOwnedMethod && def.params) {
                    const isStatic = def.decorators.some(d => d === 'staticmethod' || d.endsWith('.staticmethod'));
                    if (!isStatic && (def.params.length === 0 || (def.params[0].name !== 'self' && def.params[0].name !== 'cls'))) {
                        diagnostics.push({
                            code: 'jpl60-method-receiver',
                            message: `Owned method "${node.name}" must take "self" or "cls" as its first parameter unless decorated with @staticmethod.`,
                        });
                    }
                }
                if (def.params) {
                    def.params.forEach((p, idx) => {
                        if (isMethodReceiverParam(p.name, idx, def.decorators, isOwnedMethod)) return;
                        if (!p.annotation || !p.annotation.trim()) {
                            diagnostics.push({
                                code: 'jpl60-param-annotation',
                                message: `Parameter "${p.name}" in "${node.name}" is missing a type annotation.`,
                            });
                        }
                    });
                }
                if (!def.returnAnnotation || !def.returnAnnotation.trim()) {
                    diagnostics.push({
                        code: 'jpl60-return-annotation',
                        message: `Function "${node.name}" is missing a return type annotation (-> ReturnType).`,
                    });
                }
            }
        }
    }

    if (!node.contract || !node.contract.trim()) {
        diagnostics.push({
            code: 'jpl60-contract-missing',
            message: `Node "${node.name}" is missing contract documentation.`,
        });
    }

    return {
        valid: diagnostics.length === 0,
        lineCount: lines.length,
        executableLines: executable,
        diagnostics,
    };
}

/** Validate replacement code for a node: one definition with the node's name (any statements for module state). */
export function checkNodeCode(
    node: SlateNode,
    nodeId: string,
    code: string,
    options?: { enforceJpl60?: boolean; language?: string },
): Jpl60CheckResult {
    const canonical = tryNormalizeLanguage(options?.language ?? node.language) ?? 'python';
    if (canonical === 'typescript' || canonical === 'javascript') {
        const ext = typeof node.extra?.extension === 'string'
            ? node.extra.extension
            : (canonical === 'javascript' ? '.js' : '.ts');
        if (node.kind === 'prelude' || node.kind === 'epilogue') {
            const parsed = parseTsModule(`${codeLines(code).join('\n')}\n`, `${nodeId}${ext}`, nodeId);
            if (!parsed.valid) throw new SlateFormatError('code is not valid TypeScript/JavaScript');
            return { valid: true, lineCount: codeLines(code).length, executableLines: codeLines(code).length, diagnostics: [] };
        }
        if (node.kind === 'class') {
            const parsed = parseTsModule(`${codeLines(code).join('\n')}\n`, `${nodeId}${ext}`, nodeId);
            if (!parsed.valid) throw new SlateFormatError('code is not valid TypeScript/JavaScript');
            const topLevel = parsed.units.filter(u => u.parentId === null);
            const declKind = classifyTsDeclaration(code, `${nodeId}${ext}`);
            if (topLevel.length !== 1 || topLevel[0].name !== node.name || declKind !== 'class') {
                throw new SlateFormatError(`class frame "${node.name}" must contain a class definition named "${node.name}".`);
            }
            if (extractClassFrameMetadata(code, canonical).hasMethods) {
                throw new SlateFormatError(`Class frame "${node.name}" cannot contain method definitions; define methods as owned nodes instead.`);
            }
            return { valid: true, lineCount: codeLines(code).length, executableLines: codeLines(code).length, diagnostics: [] };
        }
        if (node.kind === 'type') {
            const parsed = parseTsModule(`${codeLines(code).join('\n')}\n`, `${nodeId}${ext}`, nodeId);
            if (!parsed.valid) throw new SlateFormatError('code is not valid TypeScript/JavaScript');
            const topLevel = parsed.units.filter(u => u.parentId === null);
            const declKind = classifyTsDeclaration(code, `${nodeId}${ext}`);
            if (topLevel.length !== 1 || topLevel[0].name !== node.name || (declKind !== 'interface' && declKind !== 'type')) {
                throw new SlateFormatError(`type node "${node.name}" must contain a single interface or type alias named "${node.name}".`);
            }
            return { valid: true, lineCount: codeLines(code).length, executableLines: codeLines(code).length, diagnostics: [] };
        }
        const isMethod = Boolean(node.classOwner);
        const result = checkTsNodeCode(code, node.name, {
            contract: options?.enforceJpl60 ? node.contract : undefined,
            enforceJpl60: false,
            language: canonical,
            isMethod,
        });
        const structural = result.diagnostics.find(d =>
            d.code === 'ts-syntax'
            || d.code === 'ts-method-syntax'
            || d.code === 'node-definition-missing'
            || d.code === 'node-extra-statements'
            || d.code === 'node-name-mismatch');
        if (structural) throw new SlateFormatError(structural.message);
        if (options?.enforceJpl60 && !result.valid) throw new SlateFormatError(result.diagnostics[0].message);
        return result;
    }
    if (canonical === 'csharp') {
        const result = checkCSharpNodeCode(node, nodeId, code, {
            contract: options?.enforceJpl60 ? node.contract : undefined,
            requireContract: options?.enforceJpl60 === true,
        });
        if (node.kind) return { valid: true, lineCount: codeLines(code).length, executableLines: codeLines(code).length, diagnostics: [] };
        const structural = result.diagnostics.find(d =>
            d.code === 'csharp-syntax' || d.code === 'node-definition-missing' || d.code === 'node-extra-statements' || d.code === 'node-name-mismatch');
        if (structural) throw new SlateFormatError(structural.message);
        if (options?.enforceJpl60 && !result.valid) throw new SlateFormatError(result.diagnostics[0].message);
        return result;
    }
    if (canonical === 'cpp' || canonical === 'arduino') {
        const result = checkCppNodeCode(node, nodeId, code, {
            contract: options?.enforceJpl60 ? node.contract : undefined,
            requireContract: options?.enforceJpl60 === true,
        });
        if (node.kind) return { valid: true, lineCount: codeLines(code).length, executableLines: codeLines(code).length, diagnostics: [] };
        const structural = result.diagnostics.find(d =>
            d.code === 'cpp-syntax' || d.code === 'node-definition-missing' || d.code === 'node-extra-statements' || d.code === 'node-name-mismatch');
        if (structural) throw new SlateFormatError(structural.message);
        if (options?.enforceJpl60 && !result.valid) throw new SlateFormatError(result.diagnostics[0].message);
        return result;
    }

    const source = `${codeLines(code).join('\n')}\n`;
    const parsed = parseModule(source, '<node>', nodeId);
    if (!parsed.valid) throw new SlateFormatError('code is not valid Python');
    if (node.kind === 'prelude' || node.kind === 'epilogue') {
        return { valid: true, lineCount: codeLines(code).length, executableLines: codeLines(code).length, diagnostics: [] };
    }
    const topLevel = parsed.units.filter(unit => unit.parentId === null);
    if (topLevel.length !== 1 || topLevel[0].name !== node.name || extraPythonStatements(source) > 0) {
        throw new SlateFormatError(`code must contain exactly one definition named ${node.name} (put imports in "imports")`);
    }
    if (node.kind === 'class') {
        if (topLevel[0].kind !== 'class') {
            throw new SlateFormatError(`class frame "${node.name}" must contain a class definition.`);
        }
        if (extractClassFrameMetadata(code).hasMethods) {
            throw new SlateFormatError(`Class frame "${node.name}" cannot contain method definitions; define methods as owned nodes instead.`);
        }
    } else if (node.classOwner && topLevel[0].kind !== 'function' && topLevel[0].kind !== 'method') {
        throw new SlateFormatError(`owned method "${node.name}" must contain a function definition.`);
    }
    const result = checkJpl60(node, code);
    if (options?.enforceJpl60 && !result.valid) {
        throw new SlateFormatError(result.diagnostics[0].message);
    }
    return result;
}

/** A new node from a typed TypeScript/JavaScript signature (top-level function or owned class method). */
export function tsNodeFromSignature(
    signature: string,
    intent: string,
    language: 'typescript' | 'javascript' = 'typescript',
    extension?: string,
    options?: { classOwner?: string },
): SlateNode {
    const trimmed = signature.replace(/\r\n?/g, '\n').trim().replace(/[;{]\s*$/, '').trim();
    const isMethod = Boolean(options?.classOwner);
    const body = '{\n    throw new Error("Not implemented");\n}';
    const full = `${trimmed} ${body}`;
    const ext = extension ?? (language === 'javascript' ? '.js' : '.ts');
    const stubCheck = validateTsStubSource(`${full}\n`, ext, { minBodyStart: trimmed.length, isMethod });
    if (!stubCheck.valid) {
        throw new SlateFormatError(
            stubCheck.reason
            ?? (isMethod
                ? 'enter one method signature, e.g. public add(x: number): void or constructor(value: number)'
                : 'enter one TypeScript/JavaScript signature, e.g. export function clamp(value: number, lower: number, upper: number): number'),
        );
    }
    const parsed = isMethod
        ? parseTsMethodNode(`${full}\n`, `<new>${ext}`)
        : parseTsModule(`${full}\n`, `<new>${ext}`);
    const topLevel = parsed.units.filter(u => u.parentId === null);
    const unit = parsed.valid && topLevel.length === 1 ? topLevel[0] : null;
    if (!unit || (isMethod ? unit.kind !== 'method' : !['function', 'class'].includes(unit.kind))) {
        throw new SlateFormatError(
            isMethod
                ? 'enter one method signature, e.g. public add(x: number): void or constructor(value: number)'
                : 'enter one TypeScript/JavaScript signature, e.g. export function clamp(value: number, lower: number, upper: number): number',
        );
    }
    return {
        name: unit.name,
        language,
        ...(options?.classOwner ? { classOwner: options.classOwner } : {}),
        intent: intent.trim(),
        contract: '',
        context: [],
        examples: [],
        describedBy: 'human',
        locked: false,
        imports: [],
        uses: [],
        code: codeLines(full),
        extra: extension ? { extension } : {},
    };
}

/** A new `kind: 'type'` node from a TypeScript `interface` or `type` alias declaration. */
export function tsTypeNodeFromDeclaration(
    declaration: string,
    intent: string,
    extension = '.ts',
    options?: { modulePath?: string; exported?: boolean; defaultExport?: boolean; contract?: string },
): SlateNode {
    const clean = declaration.replace(/\r\n?/g, '\n').trim();
    const docName = `<type>${extension}`;
    const parsed = parseTsModule(`${clean}\n`, docName);
    if (!parsed.valid) {
        throw new SlateFormatError(parsed.diagnostics[0]?.message ?? 'Invalid TypeScript interface or type alias declaration.');
    }
    const declKind = classifyTsDeclaration(`${clean}\n`, docName);
    const topLevel = parsed.units.filter(u => u.parentId === null);
    if ((declKind !== 'interface' && declKind !== 'type') || topLevel.length !== 1) {
        throw new SlateFormatError('Type node must contain exactly one TypeScript interface or type alias declaration.');
    }
    const unit = topLevel[0];
    const sf = ts.createSourceFile(docName, `${clean}\n`, ts.ScriptTarget.Latest, true, scriptKindForPath(docName, clean));
    const stmt = sf.statements[0];
    const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) ?? [] : [];
    const hasExport = mods.some(m => m.kind === ts.SyntaxKind.ExportKeyword);
    const hasDefault = mods.some(m => m.kind === ts.SyntaxKind.DefaultKeyword);
    const exported = options?.exported ?? hasExport;
    const defaultExport = options?.defaultExport ?? hasDefault;
    let finalCode = clean;
    if (exported && !hasExport) {
        finalCode = `export ${defaultExport ? 'default ' : ''}${clean}`;
    } else if (defaultExport && !hasDefault && hasExport) {
        finalCode = clean.replace(/^export\s+/, 'export default ');
    }
    const extra: Record<string, unknown> = { extension };
    if (options?.modulePath) {
        extra.modulePath = options.modulePath.replace(/\\/g, '/').replace(/^\.\//, '');
    }
    extra.exported = exported;
    if (defaultExport) extra.defaultExport = true;

    return {
        name: unit.name,
        language: 'typescript',
        kind: 'type',
        intent: intent.trim(),
        contract: options?.contract?.trim() || `TypeScript ${declKind} declaration`,
        context: [],
        examples: [],
        describedBy: 'human',
        locked: false,
        imports: [],
        uses: [],
        code: codeLines(finalCode),
        extra,
    };
}

/** A new node from a typed Python signature such as `def clamp(x: int) -> int`. */
export function nodeFromSignature(signature: string, intent: string): SlateNode {
    const header = signature.replace(/\r\n?/g, '\n').trim().replace(/:$/, '').trimEnd();
    const code = [`${header}:`, '    raise NotImplementedError'];
    const full = `${code.join('\n')}\n`;
    const parsed = parseModule(full, '<new node>');
    const unit = parsed.valid && parsed.units.length === 1 ? parsed.units[0] : null;
    const stubCheck = validateStubSource(full, { expectedHeaderLength: header.length });
    if (!unit || unit.kind !== 'function' || extraPythonStatements(full) > 0 || !stubCheck.valid) {
        throw new SlateFormatError('enter one function signature, e.g. def clamp(value: int, lower: int, upper: int) -> int');
    }
    return {
        name: unit.name, intent: intent.trim(), contract: '', context: [], examples: [],
        describedBy: 'human', locked: false, imports: [], uses: [], code, extra: {},
    };
}

const ALLOWED_CLASS_FIELD_NODES = new Set([':', 'Comment', 'AssignStatement', 'ExpressionStatement']);

export interface ClassFrameOptions {
    language?: 'python' | 'typescript' | 'javascript' | string;
    exported?: boolean;
    defaultExport?: boolean;
    extension?: string;
    modulePath?: string;
}

/** A new class frame node (`kind: 'class'`) from a class header for Python (`class ConvBlock(nn.Module)`) or TypeScript/JavaScript (`export class Graph`). */
export function classFrameFromHeader(
    signature: string,
    intent: string,
    fields: readonly string[] = [],
    decorators: readonly string[] = [],
    contract = '',
    options?: ClassFrameOptions,
): SlateNode {
    const canonicalLang = options?.language ? tryNormalizeLanguage(options.language) : 'python';
    if (options?.language && canonicalLang !== 'python' && canonicalLang !== 'typescript' && canonicalLang !== 'javascript') {
        throw new SlateFormatError(`Unsupported language "${options.language}" for class frame.`);
    }
    const decoratorLines = decorators
        .map(d => d.replace(/\r\n?/g, '\n').trim())
        .filter(Boolean)
        .map(d => (d.startsWith('@') ? d : `@${d}`));
    for (const dec of decoratorLines) {
        if (/[\r\n]/.test(dec)) {
            throw new SlateFormatError(`Decorator "${dec}" must be single-line.`);
        }
    }

    if (canonicalLang === 'typescript' || canonicalLang === 'javascript') {
        let cleanHeader = signature
            .replace(/\r\n?/g, '\n')
            .trim()
            .replace(/\{\s*\}\s*$/, '')
            .replace(/\{\s*$/, '')
            .replace(/;\s*$/, '')
            .trim();
        if (!cleanHeader || /\bfunction\b/.test(cleanHeader.split(/\s+/)[0] ?? '')) {
            throw new SlateFormatError('enter one TypeScript/JavaScript class header, e.g. export class Graph');
        }
        const headerHasExport = /^export\s+/.test(cleanHeader);
        const headerHasDefault = /^export\s+default\s+/.test(cleanHeader);
        const wantExport = options?.exported ?? headerHasExport;
        const wantDefault = options?.defaultExport ?? headerHasDefault;
        if (wantExport && !headerHasExport) {
            cleanHeader = `export ${wantDefault ? 'default ' : ''}${cleanHeader}`;
        } else if (wantDefault && headerHasExport && !headerHasDefault) {
            cleanHeader = cleanHeader.replace(/^export\s+/, 'export default ');
        }

        const cleanFields = fields
            .flatMap(f => f.replace(/\r\n?/g, '\n').split('\n'))
            .map(line => line.trim())
            .filter(Boolean)
            .map(line => (line.startsWith('//') || line.startsWith('/*') || line.startsWith('*') || line.endsWith(';') || line.endsWith('{') || line.endsWith('}')) ? line : `${line};`);

        const code = cleanFields.length > 0
            ? [...decoratorLines, `${cleanHeader} {`, ...cleanFields.map(f => `    ${f}`), '}']
            : [...decoratorLines, `${cleanHeader} {}`];
        const full = `${code.join('\n')}\n`;
        const modPath = options?.modulePath?.trim().replace(/\\/g, '/').replace(/^\.\//, '');
        const ext = options?.extension?.trim()
            || (modPath?.endsWith('.tsx') ? '.tsx'
                : modPath?.endsWith('.jsx') ? '.jsx'
                : modPath?.endsWith('.js') ? '.js'
                : modPath?.endsWith('.ts') ? '.ts'
                : canonicalLang === 'javascript' ? '.js' : '.ts');
        const sf = ts.createSourceFile(`<class>${ext}`, full, ts.ScriptTarget.Latest, true, scriptKindForPath(`<class>${ext}`, full));
        const parseDiags = (sf as unknown as { parseDiagnostics?: readonly ts.DiagnosticWithLocation[] }).parseDiagnostics ?? [];
        if (parseDiags.length > 0) {
            const msg = ts.flattenDiagnosticMessageText(parseDiags[0].messageText, '\n');
            throw new SlateFormatError(`Invalid ${canonicalLang} syntax in class frame: ${msg}`);
        }
        const stmts = sf.statements.filter(s => !ts.isEmptyStatement(s));
        if (stmts.length !== 1 || !ts.isClassDeclaration(stmts[0]) || !stmts[0].name) {
            throw new SlateFormatError('enter one TypeScript/JavaScript class header, e.g. export class Graph');
        }
        const cls = stmts[0];
        const clsName = stmts[0].name.text;
        for (const dec of (ts.canHaveDecorators(cls) ? ts.getDecorators(cls) ?? [] : [])) {
            const decErr = validateTsClassDecorator(dec, sf);
            if (decErr) throw new SlateFormatError(decErr);
        }
        for (const hc of cls.heritageClauses ?? []) {
            if (hc.token === ts.SyntaxKind.ExtendsKeyword) {
                for (const t of hc.types) {
                    if (!isDottedTsIdentifierExpr(t.expression)) {
                        throw new SlateFormatError(
                            `Class frame extends clause must name a dotted identifier (refused "${t.expression.getText(sf)}").`,
                        );
                    }
                }
            }
        }
        for (const member of cls.members) {
            if (ts.isPropertyDeclaration(member)) {
                if (ts.isComputedPropertyName(member.name)) {
                    throw new SlateFormatError(
                        `Computed property names are refused in class frame fields (refused "${member.name.getText(sf)}").`,
                    );
                }
                for (const dec of (ts.canHaveDecorators(member) ? ts.getDecorators(member) ?? [] : [])) {
                    const decErr = validateTsClassDecorator(dec, sf);
                    if (decErr) throw new SlateFormatError(decErr);
                }
                if (member.initializer) {
                    let init: ts.Expression = member.initializer;
                    while (ts.isParenthesizedExpression(init) || ts.isAsExpression(init) || ts.isSatisfiesExpression(init)) {
                        init = init.expression;
                    }
                    if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
                        throw new SlateFormatError(
                            `Class frame body only allows typed fields/properties (refused function-valued property "${member.name.getText(sf)}"). Move methods into owned method nodes.`,
                        );
                    }
                    if (!isPureTsLiteralExpr(init)) {
                        throw new SlateFormatError(
                            `Class frame field initializer for "${member.name.getText(sf)}" must be a pure literal value (refused: "${member.initializer.getText(sf)}").`,
                        );
                    }
                }
                continue;
            }
            if (ts.isIndexSignatureDeclaration(member)) {
                continue;
            }
            throw new SlateFormatError(
                `Class frame body only allows typed fields/properties (refused "${member.getText(sf).trim()}"). Move methods into owned method nodes.`,
            );
        }

        const clsMods = ts.canHaveModifiers(cls) ? ts.getModifiers(cls) ?? [] : [];
        const clsHasExport = clsMods.some(m => m.kind === ts.SyntaxKind.ExportKeyword);
        const clsHasDefault = clsMods.some(m => m.kind === ts.SyntaxKind.DefaultKeyword);
        const extra: Record<string, unknown> = {
            extension: ext,
            ...(modPath ? { modulePath: modPath } : {}),
            exported: wantExport || clsHasExport,
            ...(wantDefault || clsHasDefault ? { defaultExport: true } : {}),
        };
        return {
            name: clsName,
            language: canonicalLang,
            kind: 'class',
            intent: intent.trim(),
            contract: contract.trim(),
            context: [],
            examples: [],
            describedBy: 'human',
            locked: false,
            imports: [],
            uses: [],
            code,
            extra,
        };
    }

    const cleanHeader = signature.replace(/\r\n?/g, '\n').trim().replace(/:$/, '').trimEnd();
    if (!cleanHeader || /\bdef\b/.test(cleanHeader.split(/\s+/)[0] ?? '')) {
        throw new SlateFormatError('enter one class header, e.g. class ConvBlock(nn.Module)');
    }
    const cleanFields = fields
        .flatMap(f => f.replace(/\r\n?/g, '\n').split('\n'))
        .map(line => line.trim())
        .filter(Boolean);
    const bodyLines = cleanFields.length > 0 ? cleanFields.map(f => `    ${f}`) : ['    pass'];
    const code = [...decoratorLines, `${cleanHeader}:`, ...bodyLines];
    const full = `${code.join('\n')}\n`;

    const { tree, text: normFull, insertedOffsets } = parseNormalizedPython(full);
    const mapOffset = (offset: number) => mapNormalizedOffset(offset, insertedOffsets);
    if (hasSyntaxErrorOrForbiddenChild(tree.topNode, new Set())) {
        throw new SlateFormatError('Invalid Python syntax in class frame.');
    }
    const parsed = parseModule(full, '<new class>');
    const topLevel = parsed.units.filter(u => u.parentId === null);
    const unit = parsed.valid && topLevel.length === 1 ? topLevel[0] : null;
    if (!unit || unit.kind !== 'class' || extraPythonStatements(full) > 0) {
        throw new SlateFormatError('enter one class header, e.g. class ConvBlock(nn.Module)');
    }

    const topKids = directNodeChildren(tree.topNode).filter(c => c.name !== 'Comment');
    const decOrClass = topKids.length === 1 ? topKids[0] : null;
    const classNode = decOrClass?.name === 'DecoratedStatement'
        ? directNodeChildren(decOrClass).find(c => c.name === 'ClassDefinition') ?? null
        : decOrClass?.name === 'ClassDefinition'
            ? decOrClass
            : null;
    if (decOrClass?.name === 'DecoratedStatement') {
        for (const dec of directNodeChildren(decOrClass).filter(c => c.name === 'Decorator')) {
            const decErr = validatePythonStubDecorator(dec, normFull);
            if (decErr) {
                throw new SlateFormatError(decErr.reason ?? 'Invalid decorator in class frame.');
            }
        }
    }
    const argListNode = classNode ? directNodeChildren(classNode).find(c => c.name === 'ArgList') ?? null : null;
    if (argListNode && hasSyntaxErrorOrForbiddenChild(argListNode, FORBIDDEN_PYTHON_TYPEDEF_NODES)) {
        throw new SlateFormatError(
            `Arbitrary expressions are refused in class frame base classes: "${normFull.slice(argListNode.from, argListNode.to).trim()}".`,
        );
    }
    const bodyNode = classNode ? directNodeChildren(classNode).find(c => c.name === 'Body') ?? null : null;
    if (!bodyNode) {
        throw new SlateFormatError('Class frame must have a valid body.');
    }
    for (const stmt of directNodeChildren(bodyNode)) {
        if (!ALLOWED_CLASS_FIELD_NODES.has(stmt.name)) {
            if (stmt.name === 'PassStatement' || (stmt.name === 'ExpressionStatement' && stmt.firstChild?.name === 'Ellipsis')) {
                continue;
            }
            throw new SlateFormatError(
                `Class frame body only allows typed attributes/fields or pass (refused ${stmt.name}: "${normFull.slice(stmt.from, stmt.to).trim()}"). Move methods into owned method nodes.`,
            );
        }
        if (stmt.name === 'ExpressionStatement') {
            const inner = stmt.firstChild;
            if (!inner || (inner.name !== 'String' && inner.name !== 'Ellipsis')) {
                throw new SlateFormatError(
                    `Class frame body only allows docstrings, fields, or pass (refused expression "${full.slice(mapOffset(stmt.from), mapOffset(stmt.to)).trim()}").`,
                );
            }
        } else if (stmt.name === 'AssignStatement') {
            const kids = directNodeChildren(stmt).filter(c => c.name !== 'Comment');
            for (const kid of kids) {
                if (kid.name === 'TypeDef' && hasSyntaxErrorOrForbiddenChild(kid, FORBIDDEN_PYTHON_TYPEDEF_NODES)) {
                    throw new SlateFormatError(
                        `Arbitrary expressions are refused in class field type annotations: "${normFull.slice(kid.from, kid.to).trim()}".`,
                    );
                }
                if (kid.name === 'UpdateOp') {
                    throw new SlateFormatError(
                        `Augmented assignment is refused in class frame fields: "${normFull.slice(stmt.from, stmt.to).trim()}".`,
                    );
                }
            }
            const assignIdx = kids.findIndex(k => k.name === 'AssignOp');
            if (assignIdx >= 0) {
                const rhsNodes = kids.slice(assignIdx + 1);
                if (rhsNodes.length !== 1 || !isPurePythonLiteralNode(rhsNodes[0], normFull)) {
                    throw new SlateFormatError(
                        `Class frame field initializer must be a pure Python literal value (refused: "${normFull.slice(stmt.from, stmt.to).trim()}").`,
                    );
                }
            }
        }
    }

    return {
        name: unit.name,
        kind: 'class',
        intent: intent.trim(),
        contract: contract.trim(),
        context: [],
        examples: [],
        describedBy: 'human',
        locked: false,
        imports: [],
        uses: [],
        code,
        extra: {},
    };
}

export interface StubValidationResult {
    valid: boolean;
    reason?: string;
}

function directNodeChildren(node: SyntaxNode): SyntaxNode[] {
    const out: SyntaxNode[] = [];
    for (let c = node.firstChild; c; c = c.nextSibling) out.push(c);
    return out;
}

function hasSyntaxErrorOrForbiddenChild(node: SyntaxNode, forbiddenNames: ReadonlySet<string>): boolean {
    const cursor = node.cursor();
    const visit = (): boolean => {
        if (cursor.type.isError || forbiddenNames.has(cursor.name)) return true;
        if (cursor.firstChild()) {
            do {
                if (visit()) return true;
            } while (cursor.nextSibling());
            cursor.parent();
        }
        return false;
    };
    return visit();
}

const FORBIDDEN_PYTHON_TYPEDEF_NODES = new Set([
    'CallExpression',
    'LambdaExpression',
    'FormatString',
    'FormatReplacement',
    'ArrayComprehensionExpression',
    'SetComprehensionExpression',
    'DictionaryComprehensionExpression',
    'GeneratorExpression',
    'YieldExpression',
    'AwaitExpression',
    'NamedExpression',
]);

function isPurePythonLiteralNode(node: SyntaxNode, source: string): boolean {
    if (node.type.isError) return false;
    switch (node.name) {
        case 'Number':
        case 'Boolean':
        case 'None':
        case 'Ellipsis':
            return true;
        case 'String':
            return !hasSyntaxErrorOrForbiddenChild(node, new Set(['FormatString', 'FormatReplacement']));
        case 'UnaryExpression': {
            const kids = directNodeChildren(node).filter(c => c.name !== 'Comment');
            if (kids.length !== 2 || kids[0].name !== 'ArithOp' || kids[1].name !== 'Number') return false;
            const op = source.slice(kids[0].from, kids[0].to).trim();
            return op === '+' || op === '-';
        }
        case 'ParenthesizedExpression':
        case 'TupleExpression':
        case 'ArrayExpression':
        case 'SetExpression': {
            const skip = new Set(['(', ')', '[', ']', '{', '}', ',', 'Comment']);
            for (const child of directNodeChildren(node)) {
                if (skip.has(child.name)) continue;
                if (!isPurePythonLiteralNode(child, source)) return false;
            }
            return true;
        }
        case 'DictionaryExpression': {
            const skip = new Set(['{', '}', ',', ':', 'Comment']);
            for (const child of directNodeChildren(node)) {
                if (skip.has(child.name)) continue;
                if (!isPurePythonLiteralNode(child, source)) return false;
            }
            return true;
        }
        default:
            return false;
    }
}

function validatePythonStubSignature(funcNode: SyntaxNode, source: string): StubValidationResult | null {
    for (const child of directNodeChildren(funcNode)) {
        if (child.name === 'TypeDef') {
            if (hasSyntaxErrorOrForbiddenChild(child, FORBIDDEN_PYTHON_TYPEDEF_NODES)) {
                return {
                    valid: false,
                    reason: `Arbitrary expressions are refused in stub type annotations: "${source.slice(child.from, child.to).trim()}".`,
                };
            }
        } else if (child.name === 'ParamList') {
            const paramChildren = directNodeChildren(child).filter(c => c.name !== '(' && c.name !== ')' && c.name !== 'Comment');
            let group: SyntaxNode[] = [];
            const validateGroup = (): StubValidationResult | null => {
                for (const item of group) {
                    if (item.name === 'TypeDef' && hasSyntaxErrorOrForbiddenChild(item, FORBIDDEN_PYTHON_TYPEDEF_NODES)) {
                        return {
                            valid: false,
                            reason: `Arbitrary expressions are refused in stub parameter annotations: "${source.slice(item.from, item.to).trim()}".`,
                        };
                    }
                }
                const assignIdx = group.findIndex(item => item.name === 'AssignOp');
                if (assignIdx >= 0) {
                    const defaultExprs = group.slice(assignIdx + 1);
                    if (defaultExprs.length !== 1 || !isPurePythonLiteralNode(defaultExprs[0], source)) {
                        const snippet = defaultExprs.map(n => source.slice(n.from, n.to)).join(' ').trim();
                        return {
                            valid: false,
                            reason: `Parameter default in stub must be a pure Python literal value (refused: "${snippet}").`,
                        };
                    }
                }
                group = [];
                return null;
            };
            for (const item of paramChildren) {
                if (item.name === ',') {
                    const err = validateGroup();
                    if (err) return err;
                } else {
                    group.push(item);
                }
            }
            const tailErr = validateGroup();
            if (tailErr) return tailErr;
        }
    }
    return null;
}

const FORBIDDEN_DECORATOR_IDENTIFIERS = new Set([
    'eval', 'exec', 'execfile', '__import__', 'compile', 'open',
    'Function', 'AsyncFunction', 'GeneratorFunction',
    'fetch', 'XMLHttpRequest', 'WebSocket',
    'setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask',
    'require', 'process', 'globalThis', 'global', 'window', 'Reflect', 'Proxy',
    'fs', 'child_process', 'os', 'subprocess', 'sys', 'shutil', 'ctypes', 'builtins', 'importlib', 'runpy', 'pty',
]);

function isDottedPythonName(node: SyntaxNode): boolean {
    if (node.type.isError) return false;
    if (node.name === 'VariableName') return true;
    if (node.name === 'MemberExpression') {
        const kids = directNodeChildren(node).filter(c => c.name !== 'Comment');
        return kids.length === 3 && kids[1].name === '.' && kids[2].name === 'PropertyName' && isDottedPythonName(kids[0]);
    }
    return false;
}

function dottedPythonNameParts(node: SyntaxNode, source: string): string[] | null {
    if (node.type.isError) return null;
    if (node.name === 'VariableName') return [source.slice(node.from, node.to)];
    if (node.name === 'MemberExpression') {
        const kids = directNodeChildren(node).filter(c => c.name !== 'Comment');
        if (kids.length === 3 && kids[1].name === '.' && kids[2].name === 'PropertyName') {
            const left = dottedPythonNameParts(kids[0], source);
            if (!left) return null;
            return [...left, source.slice(kids[2].from, kids[2].to)];
        }
    }
    return null;
}

function validatePythonStubDecorator(decNode: SyntaxNode, source: string): StubValidationResult | null {
    const snippet = source.slice(decNode.from, decNode.to).trim();
    if (decNode.type.isError || hasSyntaxErrorOrForbiddenChild(decNode, new Set())) {
        return { valid: false, reason: `Invalid decorator syntax in stub: "${snippet}".` };
    }
    const kids = directNodeChildren(decNode).filter(c => c.name !== 'At' && c.name !== '@' && c.name !== 'Comment');
    if (kids.length === 0) {
        return { valid: false, reason: `Unsafe or malformed decorator in stub: "${snippet}".` };
    }

    // In @lezer/python, Decorator holds either flat [VariableName, ('.', VariableName|PropertyName)*, optional ArgList]
    // or an Expression/MemberExpression/CallExpression child.
    let argList: SyntaxNode | null = null;
    let nameParts: string[] = [];
    if (kids[0].name === 'VariableName') {
        nameParts.push(source.slice(kids[0].from, kids[0].to));
        let idx = 1;
        while (
            idx + 1 < kids.length
            && kids[idx].name === '.'
            && (kids[idx + 1].name === 'VariableName' || kids[idx + 1].name === 'PropertyName')
        ) {
            nameParts.push(source.slice(kids[idx + 1].from, kids[idx + 1].to));
            idx += 2;
        }
        if (idx === kids.length - 1 && kids[idx].name === 'ArgList') {
            argList = kids[idx];
            idx += 1;
        }
        if (idx !== kids.length) {
            return {
                valid: false,
                reason: `Stub decorator callee must be a dotted identifier with literal arguments (refused: "${snippet}").`,
            };
        }
    } else if (kids.length === 1 && isDottedPythonName(kids[0])) {
        nameParts = dottedPythonNameParts(kids[0], source) ?? [];
    } else if (kids.length === 1 && kids[0].name === 'CallExpression') {
        const callKids = directNodeChildren(kids[0]).filter(c => c.name !== 'Comment');
        if (callKids.length !== 2 || !isDottedPythonName(callKids[0]) || callKids[1].name !== 'ArgList') {
            return {
                valid: false,
                reason: `Stub decorator callee must be a dotted identifier with literal arguments (refused: "${snippet}").`,
            };
        }
        nameParts = dottedPythonNameParts(callKids[0], source) ?? [];
        argList = callKids[1];
    } else {
        return {
            valid: false,
            reason: `Arbitrary expressions are refused in stub decorators (refused: "${snippet}").`,
        };
    }

    const forbiddenRoot = nameParts.length > 0 && FORBIDDEN_DECORATOR_IDENTIFIERS.has(nameParts[0]) ? nameParts[0] : null;
    if (forbiddenRoot) {
        return {
            valid: false,
            reason: `Forbidden builtin/runtime identifier "${forbiddenRoot}" in decorator: "${snippet}".`,
        };
    }

    if (!argList) {
        return null;
    }

    const argChildren = directNodeChildren(argList).filter(c => c.name !== '(' && c.name !== ')' && c.name !== 'Comment');
    let group: SyntaxNode[] = [];
    const validateArgGroup = (): StubValidationResult | null => {
        if (group.length === 0) return null;
        if (group.length === 1 && isPurePythonLiteralNode(group[0], source)) {
            group = [];
            return null;
        }
        if (
            group.length === 3
            && group[0].name === 'VariableName'
            && group[1].name === 'AssignOp'
            && source.slice(group[1].from, group[1].to).trim() === '='
            && isPurePythonLiteralNode(group[2], source)
        ) {
            group = [];
            return null;
        }
        const argSnippet = group.map(n => source.slice(n.from, n.to)).join(' ').trim();
        return {
            valid: false,
            reason: `Stub decorator arguments must be pure Python literals (refused: "${argSnippet}").`,
        };
    };
    for (const item of argChildren) {
        if (item.name === ',') {
            const err = validateArgGroup();
            if (err) return err;
        } else {
            group.push(item);
        }
    }
    return validateArgGroup();
}

function validateStubSource(
    fullCode: string,
    options?: { expectedHeaderLength?: number; allowDecorators?: boolean },
): StubValidationResult {
    const { tree, text: normCode, insertedOffsets } = parseNormalizedPython(fullCode);
    const mapOffset = (offset: number) => mapNormalizedOffset(offset, insertedOffsets);
    if (hasSyntaxErrorOrForbiddenChild(tree.topNode, new Set())) {
        return { valid: false, reason: 'Invalid Python syntax in stub.' };
    }

    let funcNode: SyntaxNode | null = null;
    for (let cur = tree.topNode.firstChild; cur; cur = cur.nextSibling) {
        if (cur.name === 'Comment') continue;
        if (cur.name === 'FunctionDefinition') {
            if (funcNode) {
                return { valid: false, reason: 'Stub must contain exactly one function definition.' };
            }
            funcNode = cur;
            continue;
        }
        if (options?.allowDecorators && cur.name === 'DecoratedStatement') {
            if (funcNode) {
                return { valid: false, reason: 'Stub must contain exactly one function definition.' };
            }
            const children = directNodeChildren(cur);
            const hasClass = children.some(c => c.name === 'ClassDefinition');
            const funcs = children.filter(c => c.name === 'FunctionDefinition');
            if (hasClass || funcs.length !== 1) {
                return {
                    valid: false,
                    reason: 'Decorated stub must wrap a single function definition.',
                };
            }
            for (const dec of children.filter(c => c.name === 'Decorator')) {
                const decErr = validatePythonStubDecorator(dec, normCode);
                if (decErr) return decErr;
            }
            funcNode = funcs[0];
            continue;
        }
        return {
            valid: false,
            reason: `Stub must contain only a single function definition (refused top-level ${cur.name}).`,
        };
    }
    if (!funcNode) {
        return { valid: false, reason: 'No valid function definition found.' };
    }

    const sigErr = validatePythonStubSignature(funcNode, normCode);
    if (sigErr) return sigErr;

    let bodyNode: SyntaxNode | null = null;
    for (let cur = funcNode.firstChild; cur; cur = cur.nextSibling) {
        if (cur.name === 'Body') {
            bodyNode = cur;
            break;
        }
    }
    if (!bodyNode) {
        return { valid: false, reason: 'No function body found.' };
    }
    if (options?.expectedHeaderLength !== undefined && mapOffset(bodyNode.from) !== options.expectedHeaderLength) {
        return { valid: false, reason: 'Function signature contains unexpected trailing tokens or body.' };
    }

    let hasStubStatement = false;
    for (let stmt = bodyNode.firstChild; stmt; stmt = stmt.nextSibling) {
        if (stmt.name === ':' || stmt.name === 'Comment') continue;
        if (stmt.name === 'PassStatement') {
            hasStubStatement = true;
            continue;
        }
        if (stmt.name === 'ExpressionStatement') {
            const inner = stmt.firstChild;
            if (inner && inner.name === 'String') {
                continue;
            }
            if (inner && inner.name === 'Ellipsis') {
                hasStubStatement = true;
                continue;
            }
            return {
                valid: false,
                reason: `Arbitrary expression in function body is refused: "${normCode.slice(stmt.from, stmt.to).trim()}". Only stubs (pass, ..., raise NotImplementedError) are permitted.`,
            };
        }
        if (stmt.name === 'RaiseStatement') {
            const raisedText = normCode.slice(stmt.from, stmt.to).trim();
            let exprNode: SyntaxNode | null = null;
            for (let c = stmt.firstChild; c; c = c.nextSibling) {
                if (c.name === 'raise' || c.name === 'Comment') continue;
                exprNode = c;
                break;
            }
            if (!exprNode) {
                return {
                    valid: false,
                    reason: 'Bare "raise" statement without exception is not a valid stub.',
                };
            }

            if (exprNode.name === 'VariableName') {
                const nameText = normCode.slice(exprNode.from, exprNode.to).trim();
                if (nameText === 'NotImplementedError') {
                    hasStubStatement = true;
                    continue;
                }
                return {
                    valid: false,
                    reason: `Only NotImplementedError may be raised in an atomic stub (found: "${nameText}").`,
                };
            }

            if (exprNode.name === 'CallExpression') {
                const callee = exprNode.firstChild;
                if (!callee || normCode.slice(callee.from, callee.to).trim() !== 'NotImplementedError') {
                    return {
                        valid: false,
                        reason: `Only NotImplementedError may be raised in an atomic stub (found: "${raisedText}").`,
                    };
                }
                const argList = callee.nextSibling;
                if (argList && argList.name === 'ArgList') {
                    let argCount = 0;
                    let invalidArg = false;
                    for (let arg = argList.firstChild; arg; arg = arg.nextSibling) {
                        if (arg.name === '(' || arg.name === ')' || arg.name === ',' || arg.name === 'Comment') continue;
                        argCount++;
                        if (arg.name !== 'String') {
                            invalidArg = true;
                            break;
                        }
                    }
                    if (invalidArg || argCount > 1) {
                        return {
                            valid: false,
                            reason: `NotImplementedError argument must be an optional literal string message; arbitrary expressions or calls are refused in stubs (found: "${raisedText}").`,
                        };
                    }
                }
                hasStubStatement = true;
                continue;
            }

            return {
                valid: false,
                reason: `Only NotImplementedError (or NotImplementedError("message")) may be raised in an atomic stub (found: "${raisedText}").`,
            };
        }
        return {
            valid: false,
            reason: `Arbitrary function body implementations are strictly refused. Frontier Architect only authors atomic stubs (pass, ..., or raise NotImplementedError). Statement: ${stmt.name} ("${normCode.slice(stmt.from, stmt.to).trim()}"). Body implementations must be forged by the Tier 2 local model.`,
        };
    }

    if (!hasStubStatement) {
        return {
            valid: false,
            reason: 'Function body must contain an atomic stub statement (pass, ..., or raise NotImplementedError).',
        };
    }

    return { valid: true };
}

/**
 * Validates that an atomic stub contains ONLY permitted stub constructs:
 * `pass`, `...`, `raise NotImplementedError`, docstrings, comments, whitespace.
 * Strictly refuses any arbitrary implementation statements (returns, math, loops, assignments).
 */
export function validateStubBody(signature: string, bodyText: string): StubValidationResult {
    const cleanSig = signature.replace(/\r\n?/g, '\n').trim().replace(/:$/, '').trimEnd();
    const cleanLines = bodyText.replace(/\r\n?/g, '\n').split('\n');
    const indentedBody = cleanLines.map(l => l.startsWith('    ') ? l : `    ${l}`).join('\n');
    return validateStubSource(`${cleanSig}:\n${indentedBody}\n`, { expectedHeaderLength: cleanSig.length });
}

function tsDottedIdentifierParts(expr: ts.Expression): string[] | null {
    const parts: string[] = [];
    let cur = expr;
    while (ts.isPropertyAccessExpression(cur)) {
        parts.unshift(cur.name.text);
        cur = cur.expression;
    }
    if (!ts.isIdentifier(cur)) return null;
    parts.unshift(cur.text);
    return parts;
}

function isDottedTsIdentifierExpr(expr: ts.Expression): boolean {
    return tsDottedIdentifierParts(expr) !== null;
}

function validateTsClassDecorator(dec: ts.Decorator, sf: ts.SourceFile): string | null {
    const expr = dec.expression;
    const calleeParts = ts.isCallExpression(expr)
        ? tsDottedIdentifierParts(expr.expression)
        : tsDottedIdentifierParts(expr);
    if (!calleeParts) {
        return ts.isCallExpression(expr)
            ? `Class frame decorator "${dec.getText(sf)}" must target a dotted identifier.`
            : `Class frame decorator "${dec.getText(sf)}" must be a dotted identifier with pure literal arguments.`;
    }
    const forbiddenRoot = calleeParts.length > 0 && FORBIDDEN_DECORATOR_IDENTIFIERS.has(calleeParts[0]) ? calleeParts[0] : null;
    if (forbiddenRoot) {
        return `Forbidden builtin/runtime identifier "${forbiddenRoot}" in class frame decorator "${dec.getText(sf)}".`;
    }
    if (ts.isCallExpression(expr)) {
        for (const arg of expr.arguments) {
            if (ts.isSpreadElement(arg) || !isPureTsLiteralExpr(arg)) {
                return `Class frame decorator arguments must be pure literal values (refused "${arg.getText(sf)}").`;
            }
        }
    }
    return null;
}

function isPureTsLiteralExpr(expr: ts.Expression): boolean {
    let cur = expr;
    while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
    if (
        ts.isNumericLiteral(cur)
        || ts.isStringLiteral(cur)
        || ts.isNoSubstitutionTemplateLiteral(cur)
        || cur.kind === ts.SyntaxKind.TrueKeyword
        || cur.kind === ts.SyntaxKind.FalseKeyword
        || cur.kind === ts.SyntaxKind.NullKeyword
        || (ts.isIdentifier(cur) && cur.text === 'undefined')
    ) {
        return true;
    }
    if (
        ts.isPrefixUnaryExpression(cur)
        && (cur.operator === ts.SyntaxKind.PlusToken || cur.operator === ts.SyntaxKind.MinusToken)
        && ts.isNumericLiteral(cur.operand)
    ) {
        return true;
    }
    if (ts.isArrayLiteralExpression(cur)) {
        return cur.elements.every(el => !ts.isSpreadElement(el) && isPureTsLiteralExpr(el));
    }
    if (ts.isObjectLiteralExpression(cur)) {
        return cur.properties.every(prop =>
            ts.isPropertyAssignment(prop)
            && !ts.isComputedPropertyName(prop.name)
            && isPureTsLiteralExpr(prop.initializer));
    }
    return false;
}

function validateTsBindingName(nameNode: ts.BindingName): StubValidationResult | null {
    if (ts.isIdentifier(nameNode)) return null;
    if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
        for (const el of nameNode.elements) {
            if (ts.isOmittedExpression(el)) continue;
            if (el.propertyName && ts.isComputedPropertyName(el.propertyName)) {
                return { valid: false, reason: 'Computed property names are refused in stub parameters.' };
            }
            if (el.initializer && !isPureTsLiteralExpr(el.initializer)) {
                return { valid: false, reason: 'Parameter default values in stubs must be pure literal values.' };
            }
            const nested = validateTsBindingName(el.name);
            if (nested) return nested;
        }
        return null;
    }
    return { valid: false, reason: 'Unsupported binding pattern in stub parameter.' };
}

function validateTsStubParams(params: ts.NodeArray<ts.ParameterDeclaration>): StubValidationResult | null {
    for (const param of params) {
        const paramDecorators = ts.canHaveDecorators(param) ? ts.getDecorators(param) : undefined;
        if (paramDecorators && paramDecorators.length > 0) {
            return { valid: false, reason: 'Decorators are refused in atomic stub parameters.' };
        }
        if (param.initializer && !isPureTsLiteralExpr(param.initializer)) {
            return { valid: false, reason: 'Parameter default values in stubs must be pure literal values.' };
        }
        const bindingErr = validateTsBindingName(param.name);
        if (bindingErr) return bindingErr;
    }
    return null;
}

/** Validates that a TypeScript/JavaScript function or owned-method stub body contains ONLY empty blocks or `throw new Error("...")`. */
export function validateTsStubSource(
    fullCode: string,
    extension = '.tsx',
    options?: { minBodyStart?: number; isMethod?: boolean },
): StubValidationResult {
    const parsed = options?.isMethod
        ? parseTsMethodNode(fullCode, `<stub>${extension}`)
        : parseTsModule(fullCode, `<stub>${extension}`);
    if (!parsed.valid) {
        return { valid: false, reason: parsed.diagnostics[0]?.message ?? 'Invalid TypeScript/JavaScript stub syntax.' };
    }
    const wrapperPrefix = options?.isMethod ? 'class __SlateMethodHolder__ {\n' : '';
    const parseInput = options?.isMethod ? `${wrapperPrefix}${fullCode}\n}\n` : fullCode;
    const sf = ts.createSourceFile(`<stub>${extension}`, parseInput, ts.ScriptTarget.Latest, true, scriptKindForPath(`<stub>${extension}`, parseInput));
    if (sf.statements.length !== 1) {
        return { valid: false, reason: 'Stub must contain exactly one top-level declaration.' };
    }
    let bodyBlock: ts.Block | null = null;
    let params: ts.NodeArray<ts.ParameterDeclaration> | null = null;
    if (options?.isMethod) {
        const cls = sf.statements[0];
        if (!ts.isClassDeclaration(cls) || cls.members.length !== 1) {
            return { valid: false, reason: 'Method stub must contain exactly one class member declaration.' };
        }
        const member = cls.members[0];
        const memberDecorators = ts.canHaveDecorators(member) ? ts.getDecorators(member) : undefined;
        if (memberDecorators && memberDecorators.length > 0) {
            return { valid: false, reason: 'Decorators are refused in atomic stubs.' };
        }
        if (
            ts.isMethodDeclaration(member)
            || ts.isConstructorDeclaration(member)
            || ts.isGetAccessorDeclaration(member)
            || ts.isSetAccessorDeclaration(member)
        ) {
            bodyBlock = member.body ?? null;
            params = member.parameters;
        }
    } else {
        const stmt = sf.statements[0];
        const stmtDecorators = ts.canHaveDecorators(stmt) ? ts.getDecorators(stmt) : undefined;
        if (stmtDecorators && stmtDecorators.length > 0) {
            return { valid: false, reason: 'Decorators are refused in atomic stubs.' };
        }
        if (ts.isFunctionDeclaration(stmt)) {
            bodyBlock = stmt.body ?? null;
            params = stmt.parameters;
        } else if (ts.isVariableStatement(stmt) && stmt.declarationList.declarations.length === 1) {
            let init = stmt.declarationList.declarations[0].initializer;
            while (init && (ts.isAsExpression(init) || ts.isSatisfiesExpression(init) || ts.isParenthesizedExpression(init))) {
                init = init.expression;
            }
            if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
                if (!ts.isBlock(init.body)) {
                    return {
                        valid: false,
                        reason: 'Expression-bodied arrow functions are refused in stubs; use a block stub `{ throw new Error("Not implemented"); }`.',
                    };
                }
                bodyBlock = init.body;
                params = init.parameters;
            }
        }
    }
    if (!bodyBlock || !params) {
        return { valid: false, reason: 'No function body block found in TypeScript/JavaScript stub.' };
    }
    const adjustedBodyStart = bodyBlock.getStart(sf) - wrapperPrefix.length;
    if (options?.minBodyStart !== undefined && adjustedBodyStart < options.minBodyStart) {
        return { valid: false, reason: 'TypeScript/JavaScript signature contains unexpected body tokens.' };
    }
    const paramErr = validateTsStubParams(params);
    if (paramErr) return paramErr;

    for (const inner of bodyBlock.statements) {
        if (ts.isEmptyStatement(inner)) continue;
        if (ts.isThrowStatement(inner)) {
            const expr = inner.expression;
            if (
                expr
                && ts.isNewExpression(expr)
                && ts.isIdentifier(expr.expression)
                && (expr.expression.text === 'Error' || expr.expression.text === 'NotImplementedError')
            ) {
                const args = expr.arguments;
                if (!args || args.length === 0) continue;
                if (args.length === 1 && (ts.isStringLiteral(args[0]) || ts.isNoSubstitutionTemplateLiteral(args[0]))) {
                    continue;
                }
                return {
                    valid: false,
                    reason: `throw new ${expr.expression.text}(...) argument must be a single literal string message; arbitrary expressions are refused in stubs.`,
                };
            }
            return {
                valid: false,
                reason: `Only throw new Error("...") or throw new NotImplementedError("...") is permitted in an atomic stub (found: "${inner.getText(sf).trim()}").`,
            };
        }
        return {
            valid: false,
            reason: `Arbitrary function body implementations are strictly refused. Frontier Architect only authors atomic stubs ({} or throw new Error("...")). Statement: "${inner.getText(sf).trim()}". Body implementations must be forged by the Tier 2 local model.`,
        };
    }

    return { valid: true };
}

/** Validates a TypeScript/JavaScript signature + stub body combination. */
export function validateTsStubBody(
    signature: string,
    bodyText: string,
    extension = '.tsx',
    options?: { isMethod?: boolean },
): StubValidationResult {
    const cleanSig = signature.replace(/\r\n?/g, '\n').trim().replace(/[;{]\s*$/, '').trim();
    const trimmedBody = bodyText.replace(/\r\n?/g, '\n').trim();
    const block = trimmedBody.startsWith('{') && trimmedBody.endsWith('}')
        ? trimmedBody
        : `{\n${trimmedBody.split('\n').map(l => `    ${l}`).join('\n')}\n}`;
    return validateTsStubSource(`${cleanSig} ${block}\n`, extension, {
        minBodyStart: cleanSig.length,
        isMethod: options?.isMethod,
    });
}

/** Validates whether an existing node's code is an unimplemented atomic stub. */
export function validateNodeStub(
    node: Pick<SlateNode, 'code' | 'language' | 'classOwner'>,
    defaultLanguage = 'python',
): StubValidationResult {
    const canonical = tryNormalizeLanguage(node.language ?? defaultLanguage) ?? 'python';
    if (canonical === 'typescript' || canonical === 'javascript') {
        return validateTsStubSource(codeText(node), canonical === 'javascript' ? '.jsx' : '.tsx', {
            isMethod: Boolean(node.classOwner),
        });
    }
    return validateStubSource(codeText(node), { allowDecorators: true });
}
