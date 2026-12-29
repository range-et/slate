import type { ClassFrameMeta, HarnessDocument, ParseModuleResult } from './harness_protocol';
import { getLanguageAdapter, tryGetLanguageAdapter } from './language_adapter';
import {
    codeLines,
    codeText,
    FORMAT_VERSION,
    SlateFormatError,
    type ClassFrameOptions,
    type Jpl60CheckResult,
    type LanguageAdapter,
    type StubValidationResult,
} from './language_types';
import { hydratePairedNode } from './node_storage';
import {
    applyPointDelta,
    assertSafeNodeId,
    CONFIG_PATH,
    DEFAULT_NODE_LANGUAGE,
    emptyLayout,
    LAYOUT_PATH,
    mergeBoardNotes,
    mergeFlowPositions,
    mergeLayouts,
    nodeIdForPath,
    NODES_DIR,
    parseConfig,
    parseLayout,
    parseNode,
    pathForNodeId,
    serializeConfig,
    serializeLayout,
    serializeNode,
    SLATE_DIR,
    type NodeKind,
    type SlateCiConfig,
    type SlateConfig,
    type SlateLayout,
    type SlateLlmConfig,
    type SlateLlmProvider,
    type SlateNode,
    type SlateVerificationConfig,
    type ValidateCallMode,
    type VerificationLinter,
} from './slate_model';

export {
    applyPointDelta,
    assertSafeNodeId,
    codeLines,
    codeText,
    CONFIG_PATH,
    DEFAULT_NODE_LANGUAGE,
    emptyLayout,
    FORMAT_VERSION,
    LAYOUT_PATH,
    mergeBoardNotes,
    mergeFlowPositions,
    mergeLayouts,
    nodeIdForPath,
    NODES_DIR,
    parseConfig,
    parseLayout,
    parseNode,
    pathForNodeId,
    serializeConfig,
    serializeLayout,
    serializeNode,
    SLATE_DIR,
    SlateFormatError,
    type ClassFrameOptions,
    type Jpl60CheckResult,
    type NodeKind,
    type SlateCiConfig,
    type SlateConfig,
    type SlateLayout,
    type SlateLlmConfig,
    type SlateLlmProvider,
    type SlateNode,
    type SlateVerificationConfig,
    type StubValidationResult,
    type ValidateCallMode,
    type VerificationLinter,
};

const ZERO_RANGE = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };

/** True when a TS/JS owned-method node's leaf file ID matches `<name>__get` or `<name>__set` for that accessor kind. */
export function isValidTsAccessorLeafId(
    leafId: string,
    memberName: string,
    accessor: 'get' | 'set' | null,
): boolean {
    return (accessor === 'get' && leafId === `${memberName}__get`)
        || (accessor === 'set' && leafId === `${memberName}__set`);
}

/**
 * Index one node file as a HarnessDocument through the resolved `LanguageAdapter`.
 * Unit ranges are relative to the node's joined `code` text.
 */
export function indexNode(
    relativePath: string,
    text: string,
    defaultLanguage: string,
    version: number | null,
    options?: { checkJpl60?: boolean; pairedCodeText?: string },
): { document: HarnessDocument; node: SlateNode | null; code: string } {
    const nodeId = nodeIdForPath(relativePath) ?? relativePath;
    const base = { id: `node:${nodeId}`, path: relativePath, version, stale: false };
    const fallbackAdapter = getLanguageAdapter(DEFAULT_NODE_LANGUAGE);
    let node: SlateNode;
    let handshakeDiagnostic: { code: string; message: string; range: typeof ZERO_RANGE } | null = null;
    try {
        const parsedRaw = parseNode(text);
        if (parsedRaw.codeFile) {
            const hydrated = hydratePairedNode(parsedRaw, options?.pairedCodeText, defaultLanguage);
            node = hydrated.node;
            if (!hydrated.handshakeValid && hydrated.handshakeError) {
                handshakeDiagnostic = {
                    code: 'code-hash-mismatch',
                    message: `${relativePath}: ${hydrated.handshakeError}`,
                    range: ZERO_RANGE,
                };
            }
        } else {
            node = parsedRaw;
        }
    } catch (error) {
        const parsed = fallbackAdapter.parseModule('', relativePath);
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
    const adapter = tryGetLanguageAdapter(rawLanguage);
    if (!adapter) {
        const parsed = fallbackAdapter.parseModule('', relativePath);
        return {
            document: {
                ...parsed, ...base, valid: false,
                diagnostics: [{ code: 'node-language', message: `No adapter for language "${rawLanguage}" yet.`, range: ZERO_RANGE }],
            },
            node,
            code,
        };
    }

    const docPath = adapter.documentPathForNode(node, nodeId, relativePath);
    const parsed: ParseModuleResult = adapter.parseNode(node, relativePath, nodeId, code);
    const diagnostics = [...parsed.diagnostics, ...(handshakeDiagnostic ? [handshakeDiagnostic] : [])];

    if (node.kind === 'prelude' || node.kind === 'epilogue') {
        return {
            document: { ...parsed, ...base, source: code, nodeKind: node.kind, imports: node.imports, uses: node.uses, units: [], diagnostics },
            node,
            code,
        };
    }

    const isClassFrame = node.kind === 'class';
    const isTypeNode = node.kind === 'type';
    const classMeta: (ClassFrameMeta & { name: string }) | undefined = isClassFrame && adapter.capabilities.classFrames
        ? adapter.extractClassFrameMetadata(code)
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

        const ctx = { node, nodeId, relativePath, code };
        adapter.validateIndexedNode(ctx, parsed, topLevel, diagnostics, classMeta);

        const leafId = nodeId.split('/').pop() ?? nodeId;
        if (!adapter.isValidLeafId(node, leafId, code, docPath)) {
            diagnostics.push({ code: 'node-name-mismatch', message: `File name must match name "${node.name}".`, range: ZERO_RANGE });
        }

        if (options?.checkJpl60) {
            const jpl = adapter.validateIndexedJpl60(ctx);
            if (jpl) {
                for (const diag of jpl.diagnostics) {
                    if (diag.code === 'node-definition-missing' || diag.code === 'node-extra-statements' || diag.code === 'node-name-mismatch' || diag.code === 'class-frame-has-methods') continue;
                    diagnostics.push({ code: diag.code, message: diag.message, range: ZERO_RANGE });
                }
            }
        }
    }

    const metrics = adapter.computeUnitMetrics(node);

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
            metrics,
            verification: node.verification,
            cases: (node.cases as HarnessDocument['cases']),
            diagnostics,
        },
        node,
        code,
    };
}

function resolveAdapterOrDefault(language?: string): LanguageAdapter {
    return (language ? tryGetLanguageAdapter(language) : null) ?? getLanguageAdapter(DEFAULT_NODE_LANGUAGE);
}

/** Whether parameter `paramName` at `index` is an implicit receiver parameter on an owned method. */
export function isMethodReceiverParam(
    paramName: string,
    index: number,
    decorators: readonly string[] = [],
    isOwnedMethod = false,
    language: string = DEFAULT_NODE_LANGUAGE,
): boolean {
    return resolveAdapterOrDefault(language).validateMemberReceiver(paramName, index, decorators, isOwnedMethod);
}

/** Extracts decorators, class name, base classes, attribute fields, and whether any method exists in class source. */
export function extractClassFrameMetadata(
    code: string | readonly string[],
    language: string = DEFAULT_NODE_LANGUAGE,
): ClassFrameMeta & { name: string } {
    return resolveAdapterOrDefault(language).extractClassFrameMetadata(code);
}

/** Check JPL-60 rules via the resolved language adapter. */
export function checkJpl60(node: SlateNode, code?: string): Jpl60CheckResult {
    const adapter = resolveAdapterOrDefault(node.language);
    const resolvedCode = code ?? codeText(node);
    return adapter.validateIndexedJpl60({ node, nodeId: node.name, relativePath: '<node>', code: resolvedCode })
        ?? adapter.checkNodeCode(resolvedCode, node.name, { contract: node.contract, language: adapter.language, isMethod: Boolean(node.classOwner) });
}

/** Validate replacement code for a node via the resolved language adapter. */
export function checkNodeCode(
    node: SlateNode,
    nodeId: string,
    code: string,
    options?: { enforceJpl60?: boolean; language?: string },
): Jpl60CheckResult {
    return resolveAdapterOrDefault(options?.language ?? node.language).validateEditedNodeCode(node, nodeId, code, options);
}

/** A new node from a typed TypeScript/JavaScript signature (top-level function or owned class method). */
export function tsNodeFromSignature(
    signature: string,
    intent: string,
    language: 'typescript' | 'javascript' = 'typescript',
    extension?: string,
    options?: { classOwner?: string },
): SlateNode {
    return getLanguageAdapter(language).createSignatureStubNode(signature, intent, {
        classOwner: options?.classOwner,
        extension,
    });
}

/** A new `kind: 'type'` node from a TypeScript `interface` or `type` alias declaration. */
export function tsTypeNodeFromDeclaration(
    declaration: string,
    intent: string,
    extension = '.ts',
    options?: { modulePath?: string; exported?: boolean; defaultExport?: boolean; contract?: string },
): SlateNode {
    return getLanguageAdapter('typescript').createSignatureStubNode(declaration, intent, {
        ...options,
        extension,
        kind: 'type',
    });
}

/** A new node from a typed Python signature such as `def clamp(x: int) -> int`. */
export function nodeFromSignature(signature: string, intent: string): SlateNode {
    return getLanguageAdapter(DEFAULT_NODE_LANGUAGE).createSignatureStubNode(signature, intent);
}

/** A new class frame node (`kind: 'class'`) from a class header for any language supporting class frames. */
export function classFrameFromHeader(
    signature: string,
    intent: string,
    fields: readonly string[] = [],
    decorators: readonly string[] = [],
    contract = '',
    options?: ClassFrameOptions,
): SlateNode {
    const adapter = options?.language
        ? tryGetLanguageAdapter(options.language)
        : getLanguageAdapter(DEFAULT_NODE_LANGUAGE);
    if (!adapter) {
        throw new SlateFormatError(`Unsupported language "${options?.language}" for class frame.`);
    }
    return adapter.createClassFrame(signature, intent, fields, decorators, contract, options);
}

/** Validates that a Python atomic stub body contains only permitted stub constructs. */
export function validateStubBody(signature: string, bodyText: string): StubValidationResult {
    return getLanguageAdapter(DEFAULT_NODE_LANGUAGE).validateStubText('', { signature, bodyText });
}

/** Validates a TypeScript/JavaScript function or owned-method stub source. */
export function validateTsStubSource(
    fullCode: string,
    extension = '.tsx',
    options?: { minBodyStart?: number; isMethod?: boolean },
): StubValidationResult {
    return getLanguageAdapter('typescript').validateStubText(fullCode, {
        extension,
        minBodyStart: options?.minBodyStart,
        isMethod: options?.isMethod,
    });
}

/** Validates a TypeScript/JavaScript signature + stub body combination. */
export function validateTsStubBody(
    signature: string,
    bodyText: string,
    extension = '.tsx',
    options?: { isMethod?: boolean },
): StubValidationResult {
    return getLanguageAdapter('typescript').validateStubText('', {
        signature,
        bodyText,
        extension,
        isMethod: options?.isMethod,
    });
}

/** Validates whether an existing node's code is an unimplemented atomic stub via the resolved adapter. */
export function validateNodeStub(
    node: Pick<SlateNode, 'code' | 'language' | 'classOwner'>,
    defaultLanguage: string = DEFAULT_NODE_LANGUAGE,
): StubValidationResult {
    const rawLang = node.language ?? defaultLanguage;
    const adapter = tryGetLanguageAdapter(rawLang);
    if (!adapter) {
        return {
            valid: false,
            reason: `Stub validation is not available for unsupported language "${rawLang}".`,
        };
    }
    return adapter.validateNodeStub(node);
}
