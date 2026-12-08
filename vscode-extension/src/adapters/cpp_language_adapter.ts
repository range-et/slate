import { checkCppNodeCode, createCppStub, parseCppModule, replaceCppUnit } from '../cpp_adapter';
import type { ParseModuleResult, SourceProposal, UnitParam } from '../harness_protocol';
import {
    BaseLanguageAdapter,
    formatGeneratedHeaderForLanguage,
    isSlateGeneratedContent,
    SlateFormatError,
    type CheckNodeCodeOptions,
    type Jpl60CheckResult,
} from '../language_types';
import type { SlateNode } from '../slate_model';

export class CppLanguageAdapter extends BaseLanguageAdapter {
    readonly language: 'cpp' | 'arduino';
    readonly displayName: string;
    readonly defaultExtension: string;
    readonly lineCommentPrefix = '//';

    constructor(language: 'cpp' | 'arduino' = 'cpp') {
        super();
        this.language = language;
        this.displayName = language === 'arduino' ? 'Arduino' : 'C++';
        this.defaultExtension = language === 'arduino' ? '.ino' : '.cpp';
    }

    parseModule(source: string, documentPath = '<memory>.cpp', nodeId?: string): ParseModuleResult {
        return parseCppModule(source, documentPath, nodeId);
    }

    replaceUnit(params: Record<string, unknown>): SourceProposal {
        return replaceCppUnit(params);
    }

    createStub(
        name: string,
        params: ReadonlyArray<UnitParam | { name: string; annotation?: string | null; default?: string | null; kind?: UnitParam['kind'] }>,
        returnType: string | null,
        kind: 'function' | 'arrow' | 'method' | 'class' | 'component' | 'operator' = 'function',
    ): string {
        const unitParams: UnitParam[] = params.map(p => ({
            name: p.name,
            annotation: p.annotation ?? null,
            default: p.default ?? null,
            kind: p.kind ?? 'keyword',
        }));
        return createCppStub(name, unitParams, returnType, kind === 'class' ? 'class' : 'function');
    }

    checkNodeCode(
        code: string | readonly string[],
        expectedName: string,
        options?: CheckNodeCodeOptions,
    ): Jpl60CheckResult {
        const text = typeof code === 'string' ? code : code.join('\n');
        return checkCppNodeCode(text, expectedName, {
            strictTypes: options?.strictTypes,
            enforceJpl60: options?.enforceJpl60,
            contract: options?.contract,
            requireContract: options?.contract !== undefined,
        });
    }

    override validateEditedNodeCode(
        node: SlateNode,
        nodeId: string,
        code: string,
        options?: { enforceJpl60?: boolean },
    ): Jpl60CheckResult {
        const result = checkCppNodeCode(node, nodeId, code, {
            contract: options?.enforceJpl60 ? node.contract : undefined,
            requireContract: options?.enforceJpl60 === true,
        });
        if (node.kind) {
            return { valid: true, lineCount: result.lineCount, executableLines: result.executableLines, diagnostics: [] };
        }
        const structural = result.diagnostics.find(d =>
            d.code === 'cpp-syntax' || d.code === 'node-definition-missing' || d.code === 'node-extra-statements' || d.code === 'node-name-mismatch');
        if (structural) throw new SlateFormatError(structural.message);
        if (options?.enforceJpl60 && !result.valid) throw new SlateFormatError(result.diagnostics[0].message);
        return result;
    }

    override validateIndexedJpl60(ctx: { node: SlateNode; nodeId: string; code: string }): Jpl60CheckResult | null {
        if (ctx.node.kind) return null;
        return checkCppNodeCode(ctx.node, ctx.nodeId, ctx.code, { contract: ctx.node.contract, requireContract: true });
    }

    override isValidLeafId(node: SlateNode, leafId: string): boolean {
        if (leafId === node.name) return true;
        return leafId.startsWith(`${node.name}__overload_`)
            && /^\d+$/.test(leafId.slice(`${node.name}__overload_`.length));
    }

    override formatGeneratedHeader(path?: string): string {
        return formatGeneratedHeaderForLanguage(path ?? this.language);
    }

    override isGeneratedFile(content: string): boolean {
        return isSlateGeneratedContent(content);
    }
}
