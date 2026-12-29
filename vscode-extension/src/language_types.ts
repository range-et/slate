import type {
    ClassCohesionMetrics,
    ClassFrameMeta,
    HarnessDocument,
    ParsedUnit,
    ParseModuleResult,
    SourceProposal,
    UnitMetrics,
    UnitParam,
} from './harness_protocol';
import type { NodeKind, SlateNode } from './slate_model';

export const FORMAT_VERSION = 3;

export class SlateFormatError extends Error {}

export interface Jpl60CheckResult {
    valid: boolean;
    lineCount: number;
    executableLines: number;
    diagnostics: Array<{ code: string; message: string }>;
}

export function codeText(node: { code: readonly string[] }): string {
    return `${node.code.join('\n')}\n`;
}

export function codeLines(text: string): string[] {
    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
    return lines;
}

export type CanonicalLanguage =
    | 'python'
    | 'typescript'
    | 'javascript'
    | 'csharp'
    | 'cpp'
    | 'arduino'
    | 'prose';

export interface CheckNodeCodeOptions {
    strictTypes?: boolean;
    enforceJpl60?: boolean;
    contract?: string;
    language?: string;
    isMethod?: boolean;
}

export interface CreateStubOptions {
    exported?: boolean;
    async?: boolean;
    arrow?: boolean;
    static?: boolean;
    visibility?: 'public' | 'private' | 'protected' | 'internal';
}

export interface AdapterCapabilities {
    readonly classFrames: boolean;
    readonly typeNodes: boolean;
    readonly ownedMethods: boolean;
    readonly stubs: boolean;
    readonly forge: boolean;
    readonly lspSemantic: boolean;
    readonly mutationTesting: boolean;
}

export interface ClassFrameOptions {
    language?: string;
    exported?: boolean;
    defaultExport?: boolean;
    extension?: string;
    modulePath?: string;
}

export interface StubValidationResult {
    valid: boolean;
    reason?: string;
}

export interface CandidateHoistResult {
    implementation: string;
    imports: string[];
    forbiddenImports: string[];
}

export interface MethodModifierSummary {
    valid: boolean;
    accessibility: 'public' | 'private' | 'protected' | null;
    isStatic: boolean;
    isAsync: boolean;
    isReadonly: boolean;
    isOverride: boolean;
    accessor: 'get' | 'set' | null;
    isConstructor: boolean;
}

export type { ClassCohesionMetrics, UnitMetrics } from './harness_protocol';

export interface SemanticDiagnostic {
    file: string;
    line: number;
    character: number;
    severity: 'error' | 'warning' | 'info';
    code?: string | number;
    message: string;
    source: string;
}

export interface SemanticCheckInput {
    workspaceRoot?: string;
    files: ReadonlyMap<string, string>;
    entryFiles?: readonly string[];
    compilerOptions?: Record<string, unknown>;
    timeoutMs?: number;
}

export interface SemanticCheckResult {
    available: boolean;
    provider: string;
    diagnostics: SemanticDiagnostic[];
    unavailableReason?: string;
}

export interface SemanticProvider {
    readonly name: string;
    checkFiles(input: SemanticCheckInput): Promise<SemanticCheckResult>;
    dispose?(): void;
}

export interface BuildStubNodeOptions {
    name: string;
    signature: string;
    intent: string;
    body?: string;
    ownerId?: string;
    existingNode?: SlateNode | null;
    ownerNode?: SlateNode | null;
    modulePath?: string;
    extension?: string;
    exported?: boolean;
    defaultExport?: boolean;
    isTypeDecl?: boolean;
}

export interface BuildStubNodeResult {
    node: SlateNode;
    code: string[];
    kind?: NodeKind;
    extra: Record<string, unknown>;
}

export interface ForgeCandidateInput {
    implementation: string;
    check?: string;
}

export interface NodeDocumentRefContext {
    node: SlateNode;
    nodeId: string;
    relativePath: string;
    code: string;
}

export interface LanguageAdapter {
    readonly language: CanonicalLanguage;
    readonly displayName: string;
    readonly defaultExtension: string;
    readonly lineCommentPrefix: string;
    readonly identifierPattern: RegExp;
    readonly constructorLeafName: string;
    readonly capabilities: AdapterCapabilities;
    readonly forgeSystemPrompt: string;
    readonly forgeLanguageLabel: string;
    readonly forgeCodeFenceTag: string;

    // Core AST parsing & indexing
    parseModule(source: string, documentPath?: string, nodeId?: string): ParseModuleResult;
    parseNode(node: SlateNode, relativePath: string, nodeId: string, code: string): ParseModuleResult;
    documentPathForNode(node: SlateNode, nodeId: string, relativePath: string): string;
    replaceUnit(params: Record<string, unknown>): SourceProposal | Promise<SourceProposal>;
    createStub(
        name: string,
        params: ReadonlyArray<UnitParam | { name: string; annotation?: string | null; default?: string | null; kind?: UnitParam['kind'] }>,
        returnType: string | null,
        kind?: 'function' | 'arrow' | 'method' | 'class' | 'component' | 'operator',
        options?: CreateStubOptions,
    ): string;
    checkNodeCode(
        code: string | readonly string[],
        expectedName: string,
        options?: CheckNodeCodeOptions,
    ): Jpl60CheckResult;
    validateEditedNodeCode(node: SlateNode, nodeId: string, code: string, options?: { enforceJpl60?: boolean }): Jpl60CheckResult;
    validateNodeDecorators(code: string, options?: { isMethod?: boolean; extension?: string }): string[];
    verifyStaticRubric(node: SlateNode, nodeId: string): { valid: boolean; diagnostics: string[]; errors: string[] } | null;
    signatureToStubSource(rawSignature: string): string;
    buildContractDeclarationPattern(nodeName: string): RegExp | null;
    validateNodeAst(
        node: Partial<SlateNode> & { name?: string; kind?: string; code?: unknown[]; language?: string; classOwner?: string },
        relativePath: string,
    ): { valid: boolean; errors: string[]; warnings: string[]; unit: ParsedUnit | null };
    validateIndexedNode(
        ctx: NodeDocumentRefContext,
        parsed: ParseModuleResult,
        topLevel: readonly ParsedUnit[],
        diagnostics: HarnessDocument['diagnostics'],
        classMeta?: ClassFrameMeta & { name: string },
    ): void;
    validateIndexedJpl60(ctx: NodeDocumentRefContext): Jpl60CheckResult | null;
    isValidLeafId(node: SlateNode, leafId: string, code: string, docPath: string): boolean;

    // Class-as-Frame
    extractClassFrameMetadata(code: string | readonly string[]): ClassFrameMeta & { name: string };
    createClassFrame(
        signature: string,
        intent: string,
        fields?: readonly string[],
        decorators?: readonly string[],
        contract?: string,
        options?: ClassFrameOptions,
    ): SlateNode;
    assertSafeClassFrameImports(imports: readonly string[], nodeId: string): void;
    validateMemberReceiver(paramName: string, index: number, decorators?: readonly string[], isOwnedMethod?: boolean): boolean;

    // MCP stub & case hygiene
    validateNodeStub(node: Pick<SlateNode, 'code' | 'language' | 'classOwner'>): StubValidationResult;
    validateStubText(
        fullCode: string,
        options?: { extension?: string; minBodyStart?: number; expectedHeaderLength?: number; isMethod?: boolean; allowDecorators?: boolean; signature?: string; bodyText?: string },
    ): StubValidationResult;
    createSignatureStubNode(
        signature: string,
        intent: string,
        options?: { classOwner?: string; extension?: string; modulePath?: string; exported?: boolean; defaultExport?: boolean; contract?: string; kind?: 'function' | 'type' },
    ): SlateNode;
    normalizeStubImport(entry: string, nodeId: string): string[];
    validateStubCaseCode(rawCode: string, nodeId: string, singleLineOnly: boolean, allowedCallables?: readonly string[]): void;
    buildStubNode(options: BuildStubNodeOptions): BuildStubNodeResult;
    isTypeDeclarationSignature(signature: string, requestedKind?: string): boolean;
    extractIdentifiers(code: string): Set<string>;

    // Forge packet & candidate validation
    stubifyTargetSource(rawSource: string, unit: ParsedUnit): string;
    formatNeighborFallbackSignature(unit: ParsedUnit, includeSuffix?: boolean): string;
    formatForgeInstructions(params: {
        ownerClassName?: string;
        targetName: string;
        intent: string;
        contract: string;
        targetImports: readonly string[];
        casesFormatted: string;
        feedbackFormatted: string;
        ownerFrameSection: string;
        siblingSection: string;
        neighborSection: string;
        signatureOnlySection: string;
        promptTargetSource: string;
        targetUnit: ParsedUnit;
        omitUnitCheck?: boolean;
        patchInstructions?: string;
        requiredSignature?: string;
    }): string;
    buildCompactedOwnerFrame(ownerSource: string, ownerClassName: string, relevanceText: string, maxBodyLines?: number): string;
    isForgeReturnAnnotationOptional(unit: ParsedUnit): boolean;
    stripModelEnvelope(value: string): string;
    parseForgeCandidate(raw: string): ForgeCandidateInput;
    validateForgeCandidate(targetUnit: ParsedUnit, candidate: ForgeCandidateInput): {
        valid: boolean;
        lineCount: number;
        checkLineCount?: number;
        diagnostics: string[];
        hoistedImports?: string[];
        normalizedImplementation?: string;
    };
    hoistCandidateImports(implementation: string, check?: string): CandidateHoistResult;
    findNestedDefinitions(code: string, options?: { asClassMember?: boolean; docPath?: string }): string[];

    // CI discovery & test inspection
    isSupportedSourceFile(filePath: string): boolean;
    isTestFile(fileName: string, inTestRoot?: boolean): boolean;
    extractTestBodyText(content: string, relativePath: string): { hasExecutableTests: boolean; text: string };
    hasExecutableCodeContent(raw: string): boolean;
    hasUsableStructuredCase(cases: unknown): boolean;
    hasExecutableNodeCheck(node: SlateNode): boolean;
    matchesConstructorInvocation(className: string, methodName: string, text: string): boolean;

    // Metrics & Semantic/LSP
    computeUnitMetrics(node: Pick<SlateNode, 'code'> & Partial<Pick<SlateNode, 'name' | 'kind' | 'classOwner' | 'language'>>): UnitMetrics;
    getSemanticProvider(): SemanticProvider | null;

    // Generated headers & expression validation
    isValidSingleLineExpr(expr: string): boolean;
    formatGeneratedHeader(path?: string): string;
    isGeneratedFile(content: string): boolean;
    dispose?(): void;
}

export abstract class BaseLanguageAdapter implements LanguageAdapter {
    abstract readonly language: CanonicalLanguage;
    abstract readonly displayName: string;
    abstract readonly defaultExtension: string;
    abstract readonly lineCommentPrefix: string;
    readonly identifierPattern: RegExp = /^[A-Za-z_][A-Za-z0-9_]*$/;
    readonly constructorLeafName: string = '__init__';
    readonly capabilities: AdapterCapabilities = {
        classFrames: false,
        typeNodes: false,
        ownedMethods: false,
        stubs: false,
        forge: false,
        lspSemantic: false,
        mutationTesting: false,
    };
    get forgeSystemPrompt(): string {
        return `You are a constrained local ${this.displayName} component forge engine. Follow JPL-60 rules strictly and provide concise typed implementation and unit check.`;
    }
    get forgeLanguageLabel(): string {
        return this.displayName;
    }
    get forgeCodeFenceTag(): string {
        return this.language;
    }

    abstract parseModule(source: string, documentPath?: string, nodeId?: string): ParseModuleResult;
    parseNode(node: SlateNode, relativePath: string, nodeId: string, code: string): ParseModuleResult {
        return this.parseModule(code, this.documentPathForNode(node, nodeId, relativePath), nodeId);
    }
    documentPathForNode(_node: SlateNode, _nodeId: string, relativePath: string): string {
        return relativePath;
    }
    abstract replaceUnit(params: Record<string, unknown>): SourceProposal | Promise<SourceProposal>;
    abstract createStub(
        name: string,
        params: ReadonlyArray<UnitParam | { name: string; annotation?: string | null; default?: string | null; kind?: UnitParam['kind'] }>,
        returnType: string | null,
        kind?: 'function' | 'arrow' | 'method' | 'class' | 'component' | 'operator',
        options?: CreateStubOptions,
    ): string;
    abstract checkNodeCode(
        code: string | readonly string[],
        expectedName: string,
        options?: CheckNodeCodeOptions,
    ): Jpl60CheckResult;

    validateEditedNodeCode(node: SlateNode, nodeId: string, code: string, options?: { enforceJpl60?: boolean }): Jpl60CheckResult {
        const result = this.checkNodeCode(code, node.name, {
            contract: options?.enforceJpl60 ? node.contract : undefined,
            enforceJpl60: options?.enforceJpl60,
            language: this.language,
            isMethod: Boolean(node.classOwner),
        });
        if (options?.enforceJpl60 && !result.valid) {
            throw new SlateFormatError(result.diagnostics[0]?.message ?? `Invalid ${this.displayName} node code for "${nodeId}".`);
        }
        return result;
    }

    validateNodeDecorators(_code: string, _options?: { isMethod?: boolean; extension?: string }): string[] {
        return [];
    }

    verifyStaticRubric(_node: SlateNode, _nodeId: string): { valid: boolean; diagnostics: string[]; errors: string[] } | null {
        return null;
    }

    signatureToStubSource(rawSignature: string): string {
        return rawSignature.trim();
    }

    buildContractDeclarationPattern(_nodeName: string): RegExp | null {
        return null;
    }

    validateNodeAst(
        node: Partial<SlateNode> & { name?: string; kind?: string; code?: unknown[]; language?: string; classOwner?: string },
        relativePath: string,
    ): { valid: boolean; errors: string[]; warnings: string[]; unit: ParsedUnit | null } {
        const rawLines = Array.isArray(node.code) ? node.code : [];
        const lines = rawLines.flatMap(line => String(line).split(/\r?\n/));
        const text = `${lines.join('\n')}\n`;
        const nodeName = typeof node.name === 'string' ? node.name : '';
        if (node.kind === 'prelude' || node.kind === 'epilogue') {
            return { valid: true, errors: [], warnings: [], unit: null };
        }
        const jpl = this.checkNodeCode(text, nodeName, {
            contract: node.contract,
            enforceJpl60: true,
            language: this.language,
            isMethod: Boolean(node.classOwner),
        });
        const errors = jpl.diagnostics.map(d => `${relativePath}: ${d.message}`);
        return { valid: errors.length === 0, errors, warnings: [], unit: null };
    }

    validateIndexedNode(
        ctx: NodeDocumentRefContext,
        _parsed: ParseModuleResult,
        topLevel: readonly ParsedUnit[],
        diagnostics: HarnessDocument['diagnostics'],
        _classMeta?: ClassFrameMeta & { name: string },
    ): void {
        if (topLevel.length > 1) {
            diagnostics.push({
                code: 'node-extra-statements',
                message: 'code must contain exactly one top-level definition; put imports/directives in "imports" and other definitions in their own nodes.',
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
            });
        }
        void ctx;
    }

    validateIndexedJpl60(ctx: NodeDocumentRefContext): Jpl60CheckResult | null {
        if (ctx.node.kind) return null;
        return this.checkNodeCode(ctx.code, ctx.node.name, {
            contract: ctx.node.contract,
            language: this.language,
            isMethod: Boolean(ctx.node.classOwner),
        });
    }

    isValidLeafId(node: SlateNode, leafId: string, _code: string, _docPath: string): boolean {
        return leafId === node.name;
    }

    extractClassFrameMetadata(_code: string | readonly string[]): ClassFrameMeta & { name: string } {
        return { name: '', decorators: [], bases: [], fields: [], hasMethods: false };
    }

    createClassFrame(
        _signature: string,
        _intent: string,
        _fields?: readonly string[],
        _decorators?: readonly string[],
        _contract?: string,
        options?: ClassFrameOptions,
    ): SlateNode {
        throw new SlateFormatError(`Unsupported language "${options?.language ?? this.language}" for class frame.`);
    }

    assertSafeClassFrameImports(_imports: readonly string[], _nodeId: string): void {
        throw new Error(`Class-frame import safety validation is not implemented for language "${this.language}".`);
    }

    validateMemberReceiver(
        _paramName: string,
        _index: number,
        _decorators?: readonly string[],
        _isOwnedMethod?: boolean,
    ): boolean {
        return false;
    }

    validateNodeStub(_node: Pick<SlateNode, 'code' | 'language' | 'classOwner'>): StubValidationResult {
        return {
            valid: false,
            reason: `Stub validation is not implemented for language "${this.language}".`,
        };
    }

    validateStubText(
        _fullCode: string,
        _options?: { extension?: string; minBodyStart?: number; expectedHeaderLength?: number; isMethod?: boolean; allowDecorators?: boolean; signature?: string; bodyText?: string },
    ): StubValidationResult {
        return {
            valid: false,
            reason: `Stub text validation is not implemented for language "${this.language}".`,
        };
    }

    createSignatureStubNode(
        signature: string,
        _intent: string,
        _options?: { classOwner?: string; extension?: string; modulePath?: string; exported?: boolean; defaultExport?: boolean; contract?: string; kind?: 'function' | 'type' },
    ): SlateNode {
        throw new SlateFormatError(`Signature stub creation is not implemented for language "${this.language}" (${signature}).`);
    }

    normalizeStubImport(_entry: string, _nodeId: string): string[] {
        throw new Error(`Import normalization is not implemented for language "${this.language}".`);
    }

    validateStubCaseCode(_rawCode: string, _nodeId: string, _singleLineOnly: boolean, _allowedCallables?: readonly string[]): void {
        throw new Error(`Stub case validation is not implemented for language "${this.language}".`);
    }

    buildStubNode(options: BuildStubNodeOptions): BuildStubNodeResult {
        throw new SlateFormatError(`Stub creation is not implemented for language "${this.language}" (${options.name}).`);
    }

    isTypeDeclarationSignature(_signature: string, _requestedKind?: string): boolean {
        return false;
    }

    extractIdentifiers(code: string): Set<string> {
        return new Set(code.match(/\b[A-Za-z_][A-Za-z0-9_]*\b/g) ?? []);
    }

    stubifyTargetSource(rawSource: string, _unit: ParsedUnit): string {
        return rawSource;
    }

    formatNeighborFallbackSignature(unit: ParsedUnit, _includeSuffix?: boolean): string {
        return unit.signature ?? `${unit.name}(...)`;
    }

    formatForgeInstructions(params: {
        ownerClassName?: string;
        targetName: string;
        intent: string;
        contract: string;
        targetImports: readonly string[];
        casesFormatted: string;
        feedbackFormatted: string;
        ownerFrameSection: string;
        siblingSection: string;
        neighborSection: string;
        signatureOnlySection: string;
        promptTargetSource: string;
        targetUnit: ParsedUnit;
        omitUnitCheck?: boolean;
        patchInstructions?: string;
        requiredSignature?: string;
    }): string {
        return `### Target stub: ${params.targetUnit.qualifiedName}\n\`\`\`${this.forgeCodeFenceTag}\n${params.promptTargetSource}\n\`\`\``;
    }

    buildCompactedOwnerFrame(
        ownerSource: string,
        ownerClassName: string,
        _relevanceText: string,
        _maxBodyLines?: number,
    ): string {
        return `### Owning class frame: ${ownerClassName}\n\`\`\`${this.forgeCodeFenceTag}\n${ownerSource}\n\`\`\``;
    }

    isForgeReturnAnnotationOptional(_unit: ParsedUnit): boolean {
        return false;
    }

    stripModelEnvelope(value: string): string {
        const trimmed = value.trim();
        const fenced = trimmed.match(/^```[A-Za-z0-9_+-]*\s*\n([\s\S]*?)\n```$/i);
        return (fenced?.[1] ?? trimmed).trim();
    }

    parseForgeCandidate(raw: string): ForgeCandidateInput {
        return { implementation: this.stripModelEnvelope(raw) };
    }

    validateForgeCandidate(_targetUnit: ParsedUnit, _candidate: ForgeCandidateInput): {
        valid: boolean;
        lineCount: number;
        checkLineCount?: number;
        diagnostics: string[];
        hoistedImports?: string[];
        normalizedImplementation?: string;
    } {
        return {
            valid: false,
            lineCount: 0,
            diagnostics: [`Forge candidate validation is not supported for language "${this.language}".`],
        };
    }

    hoistCandidateImports(implementation: string, _check?: string): CandidateHoistResult {
        return { implementation, imports: [], forbiddenImports: [] };
    }

    findNestedDefinitions(_code: string, _options?: { asClassMember?: boolean; docPath?: string }): string[] {
        return [];
    }

    isSupportedSourceFile(filePath: string): boolean {
        return filePath.endsWith(this.defaultExtension);
    }

    isTestFile(_fileName: string, _inTestRoot?: boolean): boolean {
        return false;
    }

    extractTestBodyText(content: string, _relativePath: string): { hasExecutableTests: boolean; text: string } {
        return { hasExecutableTests: false, text: content };
    }

    hasExecutableCodeContent(raw: string): boolean {
        return raw
            .replace(/\r\n?/g, '\n')
            .split('\n')
            .some(l => l.trim().length > 0 && !l.trim().startsWith(this.lineCommentPrefix));
    }

    hasUsableStructuredCase(cases: unknown): boolean {
        return Array.isArray(cases) && cases.length > 0;
    }

    hasExecutableNodeCheck(node: SlateNode): boolean {
        return Array.isArray(node.check) && node.check.join('\n').trim().length > 0;
    }

    matchesConstructorInvocation(className: string, methodName: string, text: string): boolean {
        return methodName === this.constructorLeafName
            && new RegExp(`\\b${className.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\(`).test(text);
    }

    computeUnitMetrics(node: Pick<SlateNode, 'code'> & Partial<Pick<SlateNode, 'name' | 'kind' | 'classOwner' | 'language'>>): UnitMetrics {
        const lines = Array.isArray(node.code) ? node.code.flatMap(l => String(l).split(/\r?\n/)) : [];
        const executableLines = lines.filter(l => {
            const trimmed = l.trim();
            return trimmed.length > 0 && !trimmed.startsWith(this.lineCommentPrefix);
        }).length;
        return {
            loc: lines.length,
            executableLines,
            cyclomatic: 1,
            maxNesting: 0,
            isConstructor: Boolean(node.classOwner && node.name === this.constructorLeafName),
        };
    }

    getSemanticProvider(): SemanticProvider | null {
        return null;
    }

    isValidSingleLineExpr(expr: string): boolean {
        return typeof expr === 'string' && expr.trim().length > 0 && !/[\r\n]/.test(expr);
    }

    formatGeneratedHeader(path?: string): string {
        return formatGeneratedHeaderForLanguage(path ?? this.language);
    }

    isGeneratedFile(content: string): boolean {
        return isSlateGeneratedContent(content);
    }

    dispose(): void {}
}

const LANGUAGE_ALIASES: Readonly<Record<string, CanonicalLanguage>> = {
    py: 'python',
    python: 'python',
    python3: 'python',
    ts: 'typescript',
    tsx: 'typescript',
    typescript: 'typescript',
    js: 'javascript',
    jsx: 'javascript',
    javascript: 'javascript',
    mjs: 'javascript',
    cjs: 'javascript',
    cs: 'csharp',
    'c#': 'csharp',
    csharp: 'csharp',
    dotnet: 'csharp',
    cpp: 'cpp',
    'c++': 'cpp',
    cc: 'cpp',
    cxx: 'cpp',
    hpp: 'cpp',
    h: 'cpp',
    c: 'cpp',
    ino: 'arduino',
    arduino: 'arduino',
    pde: 'arduino',
    md: 'prose',
    markdown: 'prose',
    prose: 'prose',
    tex: 'prose',
    latex: 'prose',
};

export const GENERATED_SLASH_HEADER = '// Generated by Slate — do not edit by hand.';
export const GENERATED_SLASH_PREFIX = '// Generated by Slate';
export const GENERATED_HASH_HEADER = '# Generated by Slate — do not edit by hand.';
export const GENERATED_HASH_PREFIX = '# Generated by Slate';
export const GENERATED_MD_HEADER = '<!-- Generated by Slate Prose Mode -->';
export const GENERATED_TEX_HEADER = '% Generated by Slate Prose Mode';
export const RESERVED_OUTPUT_ROOTS = new Set(['slate', '.slate', '.git', '.vscode']);

export const FORBIDDEN_DECORATOR_IDENTIFIERS: ReadonlySet<string> = new Set([
    'eval', 'exec', 'execfile', '__import__', 'compile', 'open',
    'getattr', 'setattr', 'delattr', 'globals', 'locals', 'vars', 'input', 'breakpoint',
    'Function', 'AsyncFunction', 'GeneratorFunction',
    'fetch', 'XMLHttpRequest', 'WebSocket',
    'setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask',
    'require', 'process', 'globalThis', 'global', 'window', 'Reflect', 'Proxy',
    'fs', 'child_process', 'os', 'subprocess', 'sys', 'shutil', 'ctypes', 'builtins', 'importlib', 'runpy', 'pty',
]);

const DUNDER_SEGMENT_RE = /^__.*__$/;
/** Identifiers that are forbidden at the root (`@compile(...)`, `@builtins.compile(...)`) but allowed as non-root framework methods (`@torch.compile(...)`, `@Framework.compile()`). */
const ROOT_ONLY_FORBIDDEN_DECORATOR_IDENTIFIERS: ReadonlySet<string> = new Set(['compile']);

/**
 * Returns the first forbidden builtin/runtime identifier or dunder (`__*__`) segment in a
 * dotted decorator callee path, or `null` when all segments are safe (#68).
 * Checks every segment against `FORBIDDEN_DECORATOR_IDENTIFIERS` and `__*__` dunders (blocking
 * `@site.os.system(...)`, `@pandas.eval(...)`, `@io.open(...)`, `@obj.require(...)`, `@compile(...)`,
 * `@builtins.compile(...)`, and `@foo.__subclasses__()`), permitting only `compile` as a non-root
 * framework attribute (`@torch.compile`, `@Framework.compile`).
 */
export function findForbiddenDecoratorSegment(parts: readonly string[]): string | null {
    for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (DUNDER_SEGMENT_RE.test(part)) {
            return part;
        }
        if (FORBIDDEN_DECORATOR_IDENTIFIERS.has(part)) {
            if (i > 0 && ROOT_ONLY_FORBIDDEN_DECORATOR_IDENTIFIERS.has(part)) {
                continue;
            }
            return part;
        }
    }
    return null;
}

/**
 * Normalize a language identifier or file extension alias into a canonical Slate language.
 * Throws an Error when the language is unknown.
 */
export function normalizeLanguage(lang: string): CanonicalLanguage {
    const cleaned = lang.trim().toLowerCase().replace(/^\./, '');
    const match = LANGUAGE_ALIASES[cleaned];
    if (!match) {
        throw new Error(`Unsupported language "${lang}". Expected one of: python, typescript, javascript, csharp, cpp, arduino, prose.`);
    }
    return match;
}

/**
 * Try normalizing a language or file extension without throwing.
 */
export function tryNormalizeLanguage(lang: string | undefined | null): CanonicalLanguage | null {
    if (!lang || typeof lang !== 'string') return null;
    try {
        return normalizeLanguage(lang);
    } catch {
        return null;
    }
}

/**
 * Infer canonical language from a file path's extension.
 */
export function inferLanguageFromPath(filePath: string): CanonicalLanguage | null {
    const normalized = filePath.replace(/\\/g, '/').trim();
    const dot = normalized.lastIndexOf('.');
    if (dot < 0 || dot === normalized.length - 1) return null;
    const ext = normalized.slice(dot + 1).toLowerCase();
    return LANGUAGE_ALIASES[ext] ?? null;
}

/**
 * Format the standard generated file header for a given language or file path.
 */
export function formatGeneratedHeaderForLanguage(langOrPath: string, sourceHint?: string): string {
    const lang = inferLanguageFromPath(langOrPath) ?? tryNormalizeLanguage(langOrPath) ?? 'typescript';
    if (lang === 'python') {
        return sourceHint
            ? `${GENERATED_HASH_PREFIX} from ${sourceHint}; edit the node files, not this file.`
            : GENERATED_HASH_HEADER;
    }
    if (lang === 'prose') {
        if (langOrPath.toLowerCase().endsWith('.tex')) return GENERATED_TEX_HEADER;
        return GENERATED_MD_HEADER;
    }
    return sourceHint
        ? `${GENERATED_SLASH_HEADER} (${sourceHint})`
        : GENERATED_SLASH_HEADER;
}

/**
 * Check whether a file's content carries a Slate generated marker header.
 */
export function isSlateGeneratedContent(content: string): boolean {
    const trimmed = content.replace(/^\uFEFF/, '').trimStart();
    return (
        trimmed.startsWith(GENERATED_SLASH_PREFIX) ||
        trimmed.startsWith(GENERATED_HASH_PREFIX) ||
        trimmed.startsWith('<!-- Generated by Slate') ||
        trimmed.startsWith('% Generated by Slate')
    );
}

/**
 * Normalize a relative compiler output file path using POSIX rules.
 * Returns null if the path is empty, absolute, contains a drive letter or null byte,
 * or traverses outside the output root via `..`.
 */
export function normalizeCompileOutputPath(rawPath: string): string | null {
    if (typeof rawPath !== 'string' || rawPath.includes('\0')) return null;
    const slashNormalized = rawPath.trim().replace(/\\/g, '/');
    if (!slashNormalized || slashNormalized.startsWith('/') || /^[A-Za-z]:/.test(slashNormalized)) {
        return null;
    }
    const stack: string[] = [];
    for (const seg of slashNormalized.split('/')) {
        if (!seg || seg === '.') continue;
        if (seg === '..') {
            if (stack.length === 0) return null;
            stack.pop();
        } else {
            stack.push(seg);
        }
    }
    return stack.length > 0 ? stack.join('/') : null;
}

/**
 * Normalize an `existingFiles` lookup map or record using POSIX compile output path rules.
 */
export function normalizeExistingFiles(
    existingFiles?: ReadonlyMap<string, string> | Record<string, string>,
): Map<string, string> {
    if (!existingFiles) return new Map();
    const entries = existingFiles instanceof Map ? [...existingFiles.entries()] : Object.entries(existingFiles);
    const out = new Map<string, string>();
    for (const [key, value] of entries) {
        const norm = normalizeCompileOutputPath(key);
        if (norm) out.set(norm, value);
    }
    return out;
}
