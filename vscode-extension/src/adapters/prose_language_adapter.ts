import type { ParseModuleResult, SourceProposal, UnitParam } from '../harness_protocol';
import {
    BaseLanguageAdapter,
    codeLines,
    formatGeneratedHeaderForLanguage,
    isSlateGeneratedContent,
    type AdapterCapabilities,
    type BuildStubNodeOptions,
    type BuildStubNodeResult,
    type CheckNodeCodeOptions,
    type Jpl60CheckResult,
    type StubValidationResult,
} from '../language_types';
import { parseProseModule, parseProseNode, proseStub, verifyProseNode } from '../prose_adapter';
import type { SlateNode } from '../slate_model';

export class ProseLanguageAdapter extends BaseLanguageAdapter {
    readonly language = 'prose' as const;
    readonly displayName = 'Prose';
    readonly defaultExtension = '.md';
    readonly lineCommentPrefix = '%';
    override readonly capabilities: AdapterCapabilities = {
        classFrames: false,
        typeNodes: false,
        ownedMethods: false,
        stubs: true,
        forge: false,
        lspSemantic: false,
        mutationTesting: false,
    };

    override validateNodeStub(node: Pick<SlateNode, 'code' | 'language' | 'classOwner'>): StubValidationResult {
        const synthetic: SlateNode = {
            name: 'passage',
            language: 'prose',
            intent: '',
            contract: '',
            context: [],
            examples: [],
            locked: false,
            imports: [],
            uses: [],
            code: node.code,
            extra: {},
        };
        const parsed = parseProseNode(synthetic, 'passage');
        return parsed.bodyText
            ? { valid: false, reason: 'Prose template already has a body.' }
            : { valid: true };
    }

    parseModule(source: string, documentPath = '<memory>.md', nodeId?: string): ParseModuleResult {
        const lines = codeLines(source);
        const name = (nodeId ?? documentPath.replace(/\.(?:md|tex)$/i, '')).split('/').pop() || 'passage';
        const node: SlateNode = {
            name,
            language: 'prose',
            intent: '',
            contract: '',
            context: [],
            examples: [],
            locked: false,
            imports: [],
            uses: [],
            code: lines,
            extra: {},
        };
        return parseProseModule(source, documentPath, nodeId ?? name, node);
    }

    override parseNode(node: SlateNode, relativePath: string, nodeId: string, code: string): ParseModuleResult {
        return parseProseModule(code, relativePath, nodeId, node);
    }

    override verifyStaticRubric(node: SlateNode, nodeId: string): { valid: boolean; diagnostics: string[]; errors: string[] } {
        const res = verifyProseNode(node, { nodeId });
        return {
            valid: res.valid,
            diagnostics: res.diagnostics.map(d => d.message),
            errors: res.diagnostics.filter(d => d.severity === 'error').map(d => d.message),
        };
    }

    replaceUnit(params: Record<string, unknown>): SourceProposal {
        const replacement = typeof params.replacement === 'string' ? params.replacement : '';
        const rawExpected = typeof params.expectedHash === 'string' ? params.expectedHash : '';
        const baseSourceHash: `sha256:${string}` = rawExpected.startsWith('sha256:')
            ? (rawExpected as `sha256:${string}`)
            : 'sha256:prose-base';
        return {
            baseSourceHash,
            proposedSourceHash: 'sha256:prose-replaced',
            edits: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: replacement }],
            proposedSource: replacement,
            parsed: this.parseModule(replacement, String(params.path ?? '<memory>.md')),
        };
    }

    createStub(
        name: string,
        params: ReadonlyArray<UnitParam | { name: string; annotation?: string | null; default?: string | null; kind?: UnitParam['kind'] }>,
        returnType: string | null,
    ): string {
        const formattedParams = params
            .map(p => `${p.name}: ${p.annotation?.trim() || 'passage'}`)
            .join(', ');
        const ret = returnType?.trim() || 'passage';
        return `operator ${name}(${formattedParams}) -> ${ret}:\n    `;
    }

    checkNodeCode(
        code: string | readonly string[],
        expectedName: string,
        options?: CheckNodeCodeOptions,
    ): Jpl60CheckResult {
        const lines = typeof code === 'string' ? codeLines(code) : [...code];
        const node: SlateNode = {
            name: expectedName,
            language: 'prose',
            intent: '',
            contract: options?.contract ?? '',
            context: [],
            examples: [],
            locked: false,
            imports: [],
            uses: [],
            code: lines,
            extra: {},
        };
        const verified = verifyProseNode(node, { nodeId: expectedName });
        return {
            valid: verified.valid,
            lineCount: lines.length,
            executableLines: lines.filter(l => l.trim().length > 0).length,
            diagnostics: verified.diagnostics
                .filter(d => d.severity === 'error')
                .map(d => ({ code: d.code, message: d.message })),
        };
    }

    override validateIndexedNode(): void {}

    override normalizeStubImport(entry: string, nodeId: string): string[] {
        throw new Error(`Prose stub "${nodeId}" cannot declare code imports ("${entry.trim()}").`);
    }

    override validateStubCaseCode(_rawCode: string, nodeId: string): void {
        throw new Error(`Prose stub "${nodeId}" cannot define executable case code.`);
    }

    override buildStubNode(options: BuildStubNodeOptions): BuildStubNodeResult {
        const leafName = options.name.split('/').pop()!;
        const initialNode = proseStub(options.signature, leafName, options.intent);
        if (initialNode.name !== options.name && leafName !== initialNode.name) {
            throw new Error(`Signature function name "${initialNode.name}" does not match provided name "${options.name}".`);
        }
        if (options.body?.trim()) {
            throw new Error('Architect prose stubs accept a signature without body text.');
        }
        return {
            node: initialNode,
            code: initialNode.code,
            kind: options.existingNode?.kind,
            extra: { ...(options.existingNode?.extra ?? {}) },
        };
    }

    override isSupportedSourceFile(filePath: string): boolean {
        return /\.(?:md|markdown|tex)$/i.test(filePath);
    }

    override formatGeneratedHeader(path?: string): string {
        return formatGeneratedHeaderForLanguage(path ?? 'prose');
    }

    override isGeneratedFile(content: string): boolean {
        return isSlateGeneratedContent(content);
    }
}
