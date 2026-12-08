import { checkCSharpNodeCode, createCSharpStub, parseCSharpModule, replaceCSharpUnit } from '../csharp_adapter';
import type { ParseModuleResult, SourceProposal, UnitParam } from '../harness_protocol';
import {
    BaseLanguageAdapter,
    formatGeneratedHeaderForLanguage,
    isSlateGeneratedContent,
    SlateFormatError,
    type CheckNodeCodeOptions,
    type CreateStubOptions,
    type Jpl60CheckResult,
} from '../language_types';
import type { SlateNode } from '../slate_model';

export class CSharpLanguageAdapter extends BaseLanguageAdapter {
    readonly language = 'csharp' as const;
    readonly displayName = 'C#';
    readonly defaultExtension = '.cs';
    readonly lineCommentPrefix = '//';

    parseModule(source: string, documentPath = '<memory>.cs', nodeId?: string): ParseModuleResult {
        return parseCSharpModule(source, documentPath, nodeId);
    }

    replaceUnit(params: Record<string, unknown>): SourceProposal {
        return replaceCSharpUnit(params);
    }

    createStub(
        name: string,
        params: ReadonlyArray<UnitParam | { name: string; annotation?: string | null; default?: string | null; kind?: UnitParam['kind'] }>,
        returnType: string | null,
        kind: 'function' | 'arrow' | 'method' | 'class' | 'component' | 'operator' = 'method',
        options?: CreateStubOptions,
    ): string {
        if (kind === 'class') {
            const visibility = options?.visibility ?? 'public';
            return `${visibility} class ${name}\n{\n}\n`;
        }
        return createCSharpStub(name, params, returnType, {
            visibility: options?.visibility ?? 'public',
            isStatic: options?.static ?? true,
            async: options?.async ?? false,
        });
    }

    checkNodeCode(
        code: string | readonly string[],
        expectedName: string,
        options?: CheckNodeCodeOptions,
    ): Jpl60CheckResult {
        return checkCSharpNodeCode(
            typeof code === 'string' ? code : [...code],
            expectedName,
            {
                enforceJpl60: options?.enforceJpl60,
                contract: options?.contract,
                requireContract: options?.contract !== undefined,
            },
        );
    }

    override validateEditedNodeCode(
        node: SlateNode,
        nodeId: string,
        code: string,
        options?: { enforceJpl60?: boolean },
    ): Jpl60CheckResult {
        const result = checkCSharpNodeCode(node, nodeId, code, {
            contract: options?.enforceJpl60 ? node.contract : undefined,
            requireContract: options?.enforceJpl60 === true,
        });
        if (node.kind) {
            return { valid: true, lineCount: result.lineCount, executableLines: result.executableLines, diagnostics: [] };
        }
        const structural = result.diagnostics.find(d =>
            d.code === 'csharp-syntax' || d.code === 'node-definition-missing' || d.code === 'node-extra-statements' || d.code === 'node-name-mismatch');
        if (structural) throw new SlateFormatError(structural.message);
        if (options?.enforceJpl60 && !result.valid) throw new SlateFormatError(result.diagnostics[0].message);
        return result;
    }

    override validateIndexedJpl60(ctx: { node: SlateNode; nodeId: string; code: string }): Jpl60CheckResult | null {
        if (ctx.node.kind) return null;
        return checkCSharpNodeCode(ctx.node, ctx.nodeId, ctx.code, { contract: ctx.node.contract, requireContract: true });
    }

    override isValidLeafId(node: SlateNode, leafId: string): boolean {
        if (leafId === node.name) return true;
        return leafId.startsWith(`${node.name}__overload_`)
            && /^\d+$/.test(leafId.slice(`${node.name}__overload_`.length));
    }

    override formatGeneratedHeader(path?: string): string {
        return formatGeneratedHeaderForLanguage(path ?? 'csharp');
    }

    override isGeneratedFile(content: string): boolean {
        return isSlateGeneratedContent(content);
    }
}
