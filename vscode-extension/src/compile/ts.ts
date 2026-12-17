import * as ts from 'typescript';

import {
    flowSignature,
    MAIN_FLOW,
    outputPorts,
    parseEndpoint,
    regionPorts,
    unitSignature,
    type CallableSignature,
    type RegionPorts,
} from '../flow';
import type { FlowRegion, SlateFlow } from '../harness_protocol';
import {
    GENERATED_SLASH_HEADER,
    isSlateGeneratedContent,
    normalizeCompileOutputPath,
    normalizeLanguage,
    type CanonicalLanguage,
} from '../language_types';
import type { SlateConfig, SlateNode } from '../slate_model';
import {
    assembleTsClassLines,
    checkTsNodeCode,
    classifyTsDeclaration,
    extractTsMethodModifiers,
    isTsTypeOnlySource,
    parseTsMethodNode,
    parseTsModule,
    scriptKindForPath,
    splitTsImport,
    tsIdentifierNames,
    tsTopLevelBindingKinds,
    tsTopLevelBindings,
} from '../ts_adapter';
import { projectModuleName, type CompileDiagnostic, type CompileResult } from './python';

export { GENERATED_SLASH_HEADER as TS_GENERATED_HEADER, type CompileDiagnostic, type CompileResult };

const folderOf = (nodeId: string) => (nodeId.includes('/') ? nodeId.slice(0, nodeId.lastIndexOf('/')) : '');
const dirname = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
const variable = (instanceId: string) => `v_${instanceId.replace(/[^A-Za-z0-9_]/g, '_')}`;

function blockOrder(node: SlateNode): number {
    return node.kind === 'prelude' ? 0 : node.kind === 'epilogue' ? 2 : 1;
}

function commentLines(label: string, text: string): string[] {
    return text.trim()
        ? text
              .trim()
              .split('\n')
              .map((line, index) => `// ${index === 0 ? `${label}: ` : '  '}${line}`)
        : [];
}

/**
 * Compile a literal value from a flow value instance into a TypeScript/JavaScript expression.
 */
export function compileValueToTs(val: unknown): string {
    if (val === undefined) return 'undefined';
    if (val === null) return 'null';
    if (typeof val === 'boolean') return val ? 'true' : 'false';
    if (typeof val === 'number') {
        if (Number.isNaN(val)) return 'NaN';
        if (val === Infinity) return 'Infinity';
        if (val === -Infinity) return '-Infinity';
        return String(val);
    }
    if (typeof val === 'string') {
        const trimmed = val.trim();
        if (trimmed === 'true' || trimmed === 'True') return 'true';
        if (trimmed === 'false' || trimmed === 'False') return 'false';
        if (trimmed === 'null' || trimmed === 'None') return 'null';
        if (trimmed === 'undefined') return 'undefined';
        if (/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(trimmed)) return trimmed;
        if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
            try {
                const parsed = JSON.parse(trimmed);
                if (typeof parsed === 'string') return JSON.stringify(parsed);
            } catch {
                return trimmed;
            }
        }
        if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
            return JSON.stringify(trimmed.slice(1, -1));
        }
        if ((trimmed.startsWith('[') && trimmed.endsWith(']')) || (trimmed.startsWith('{') && trimmed.endsWith('}'))) {
            try {
                const parsed = JSON.parse(trimmed);
                return compileValueToTs(parsed);
            } catch {
                return trimmed;
            }
        }
        if (/[+\-*/%&|^<>=]/.test(trimmed) || /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*\(.*\)$/.test(trimmed)) {
            return trimmed;
        }
        return JSON.stringify(val);
    }
    if (typeof val === 'object') {
        if (val && !Array.isArray(val) && 'expr' in val && typeof (val as { expr?: unknown }).expr === 'string') {
            return (val as { expr: string }).expr;
        }
        if (Array.isArray(val)) {
            return `[${val.map(compileValueToTs).join(', ')}]`;
        }
        const entries = Object.entries(val as Record<string, unknown>).map(
            ([k, v]) => `${JSON.stringify(k)}: ${compileValueToTs(v)}`,
        );
        return `{ ${entries.join(', ')} }`;
    }
    return String(val);
}

/**
 * Extract the callable signature of a TypeScript/JavaScript `SlateNode`.
 */
export function tsNodeSignature(node: SlateNode): CallableSignature | null {
    if (node.kind) return null;
    const ext = typeof node.extra?.extension === 'string' ? node.extra.extension : '.tsx';
    const units = parseTsModule(`${node.code.join('\n')}\n`, `<signature>${ext}`).units;
    const unit = units.find(item => item.parentId === null && item.name === node.name);
    return unit ? unitSignature(unit, units) : null;
}

function ensureExportedDeclaration(lines: string[], defaultExport = false): string[] {
    if (lines.length === 0) return lines;
    const result = [...lines];
    for (let i = 0; i < result.length; i++) {
        const trimmed = result[i].trimStart();
        if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*') || trimmed.startsWith('@')) {
            continue;
        }
        const indent = result[i].match(/^[ \t]*/)?.[0] ?? '';
        if (trimmed.startsWith('export ')) {
            if (defaultExport && !/^export\s+default\b/.test(trimmed)) {
                result[i] = `${indent}export default ${trimmed.slice('export '.length).trimStart()}`;
            }
            break;
        }
        if (/^(?:async\s+)?function\s+|^(?:abstract\s+)?class\s+|^(?:const|let|var|interface|type|enum)\s+/.test(trimmed)) {
            result[i] = `${indent}${defaultExport ? 'export default ' : 'export '}${trimmed}`;
        }
        break;
    }
    return result;
}

/**
 * Merge normalized `import { x } from "mod";` lines by module specifier while preserving default/namespace/side-effect imports.
 */
function mergeTsImports(lines: string[]): string[] {
    const namedByMod = new Map<string, { isType: boolean; specs: string[] }>();
    const orderedEntries: Array<{ kind: 'raw'; line: string } | { kind: 'named'; module: string; isType: boolean }> = [];
    const seenRaw = new Set<string>();

    for (const rawLine of lines) {
        const items = splitTsImport(rawLine);
        if (items.length === 1 && items[0].name !== null && items[0].name !== 'default' && items[0].name !== '*') {
            const item = items[0];
            const importedName = item.name!;
            const key = `${item.isTypeOnly ? 'type:' : ''}${item.module}`;
            const spec = item.binding && item.binding !== importedName ? `${importedName} as ${item.binding}` : importedName;
            const existing = namedByMod.get(key);
            if (!existing) {
                namedByMod.set(key, { isType: Boolean(item.isTypeOnly), specs: [spec] });
                orderedEntries.push({ kind: 'named', module: key, isType: Boolean(item.isTypeOnly) });
            } else if (!existing.specs.includes(spec)) {
                existing.specs.push(spec);
            }
        } else {
            if (!seenRaw.has(rawLine)) {
                seenRaw.add(rawLine);
                orderedEntries.push({ kind: 'raw', line: rawLine });
            }
        }
    }

    const out: string[] = [];
    for (const entry of orderedEntries) {
        if (entry.kind === 'raw') {
            out.push(entry.line);
            continue;
        }
        const group = namedByMod.get(entry.module)!;
        const modSpec = entry.isType ? entry.module.slice('type:'.length) : entry.module;
        let specs = group.specs;
        if (entry.isType) {
            const valGroup = namedByMod.get(modSpec);
            if (valGroup) {
                specs = specs.filter(s => !valGroup.specs.includes(s));
            }
        }
        if (specs.length === 0) continue;
        out.push(`import ${entry.isType ? 'type ' : ''}{ ${specs.join(', ')} } from "${modSpec}";`);
    }
    return out;
}

function relativeModuleSpecifier(fromFile: string, toFile: string): string {
    const stripExt = (p: string) => p.replace(/\.(tsx|ts|jsx|js)$/i, '');
    const fromDir = dirname(fromFile).split('/').filter(Boolean);
    const toStem = stripExt(toFile).replace(/\/index$/, '');
    const toParts = toStem.split('/').filter(Boolean);

    let common = 0;
    while (common < fromDir.length && common < toParts.length && fromDir[common] === toParts[common]) {
        common++;
    }
    const upCount = fromDir.length - common;
    const relParts = [
        ...(upCount === 0 ? ['.'] : Array.from({ length: upCount }, () => '..')),
        ...toParts.slice(common),
    ];
    const rel = relParts.join('/');
    return rel === '.' ? './index' : rel;
}

/**
 * `lib:<path>:<name>` -> `import { <name> } from "<relativeModule>";` relative to `fromOutFile`.
 */
export function tsLibraryImport(target: string, fromOutFile: string, outDir?: string): string | null {
    const match = target.match(/^lib:(.+\.(?:ts|tsx|js|jsx|mjs|cjs)):([A-Za-z_$][A-Za-z0-9_$]*)$/);
    if (!match) return null;
    let relPath = match[1].replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
    if (outDir) {
        const normOutDir = outDir
            .replace(/\\/g, '/')
            .replace(/^(?:\.\/)+/, '')
            .replace(/\/+$/, '');
        if (normOutDir && normOutDir !== '.' && relPath.startsWith(`${normOutDir}/`)) {
            relPath = relPath.slice(normOutDir.length + 1);
        }
    }
    const normFrom = fromOutFile.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
    const relSpec = relativeModuleSpecifier(normFrom, relPath);
    return `import { ${match[2]} } from "${relSpec}";`;
}

type TsLexicalScope = {
    valueBound: Set<string>;
    typeBound: Set<string>;
};

function makeTsScope(): TsLexicalScope {
    return { valueBound: new Set(), typeBound: new Set() };
}

function isVarScopeBoundary(node: ts.Node): boolean {
    return (
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isGetAccessorDeclaration(node) ||
        ts.isSetAccessorDeclaration(node) ||
        ts.isConstructorDeclaration(node) ||
        ts.isClassStaticBlockDeclaration(node) ||
        ts.isModuleDeclaration(node)
    );
}

function collectBindingNames(nameNode: ts.BindingName, bound: Set<string>): void {
    if (ts.isIdentifier(nameNode)) {
        bound.add(nameNode.text);
        return;
    }
    if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
        for (const el of nameNode.elements) {
            if (ts.isBindingElement(el)) collectBindingNames(el.name, bound);
        }
    }
}

function collectVarBindings(node: ts.Node, bound: Set<string>): void {
    if (ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.BlockScoped) === 0) {
        for (const decl of node.declarations) {
            collectBindingNames(decl.name, bound);
        }
        return;
    }
    ts.forEachChild(node, child => {
        if (!isVarScopeBoundary(child)) collectVarBindings(child, bound);
    });
}

function collectImportBindings(stmt: ts.ImportDeclaration, scope: TsLexicalScope, sf: ts.SourceFile): void {
    const parsed = splitTsImport(stmt.getText(sf));
    if (parsed.length > 0) {
        for (const item of parsed) {
            if (!item.binding) continue;
            scope.typeBound.add(item.binding);
            if (!item.isTypeOnly) scope.valueBound.add(item.binding);
        }
        return;
    }
    const clause = stmt.importClause;
    if (!clause) return;
    const clauseTypeOnly = Boolean(clause.isTypeOnly);
    if (clause.name) {
        scope.typeBound.add(clause.name.text);
        if (!clauseTypeOnly) scope.valueBound.add(clause.name.text);
    }
    if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
            scope.typeBound.add(clause.namedBindings.name.text);
            if (!clauseTypeOnly) scope.valueBound.add(clause.namedBindings.name.text);
        } else if (ts.isNamedImports(clause.namedBindings)) {
            for (const el of clause.namedBindings.elements) {
                scope.typeBound.add(el.name.text);
                if (!clauseTypeOnly && !el.isTypeOnly) scope.valueBound.add(el.name.text);
            }
        }
    }
}

function collectDirectLexicalBindings(
    statements: readonly ts.Statement[],
    scope: TsLexicalScope,
    sf: ts.SourceFile,
): void {
    const visitStmt = (stmt: ts.Statement): void => {
        if (ts.isLabeledStatement(stmt)) {
            visitStmt(stmt.statement);
            return;
        }
        if (ts.isVariableStatement(stmt)) {
            for (const decl of stmt.declarationList.declarations) {
                collectBindingNames(decl.name, scope.valueBound);
            }
            return;
        }
        if (ts.isFunctionDeclaration(stmt) && stmt.name) {
            scope.valueBound.add(stmt.name.text);
            return;
        }
        if ((ts.isClassDeclaration(stmt) || ts.isEnumDeclaration(stmt)) && stmt.name) {
            scope.valueBound.add(stmt.name.text);
            scope.typeBound.add(stmt.name.text);
            return;
        }
        if ((ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) && stmt.name) {
            scope.typeBound.add(stmt.name.text);
            return;
        }
        if (ts.isModuleDeclaration(stmt) && ts.isIdentifier(stmt.name)) {
            scope.valueBound.add(stmt.name.text);
            scope.typeBound.add(stmt.name.text);
            return;
        }
        if (ts.isImportDeclaration(stmt)) {
            collectImportBindings(stmt, scope, sf);
            return;
        }
        if (ts.isImportEqualsDeclaration(stmt)) {
            scope.typeBound.add(stmt.name.text);
            if (!stmt.isTypeOnly) scope.valueBound.add(stmt.name.text);
        }
    };
    for (const stmt of statements) visitStmt(stmt);
}

function collectInferTypeNames(node: ts.Node, bound: Set<string>): void {
    if (ts.isInferTypeNode(node)) {
        bound.add(node.typeParameter.name.text);
    }
    ts.forEachChild(node, child => collectInferTypeNames(child, bound));
}

/**
 * Scope-aware free identifier references in TypeScript/JavaScript source: excludes
 * parameters, local variables, destructuring targets, loop/catch bindings, type
 * parameters, nested declarations, imports, property/JSX attribute names, and
 * lowercase intrinsic JSX tags.
 */
export function tsFreeIdentifierNames(
    source: string,
    documentPath = '<memory>',
    options?: { asClassMember?: boolean },
): Set<string> {
    const free = new Set<string>();
    const parseSource = options?.asClassMember
        ? `class __SlateMethodHolder__ {\n${source}\n}\n`
        : source;
    const sf = ts.createSourceFile(
        documentPath,
        parseSource,
        ts.ScriptTarget.Latest,
        true,
        scriptKindForPath(documentPath, parseSource),
    );

    const isBound = (name: string, scopes: TsLexicalScope[], inType: boolean): boolean =>
        scopes.some(scope => (inType ? scope.typeBound : scope.valueBound).has(name));

    const visitDecorators = (node: ts.Node, scopes: TsLexicalScope[]): void => {
        if (!ts.canHaveDecorators(node)) return;
        const decorators = ts.getDecorators(node);
        if (!decorators) return;
        for (const dec of decorators) visit(dec, scopes, false);
    };

    const visitBindingPatternExpressions = (nameNode: ts.BindingName, scopes: TsLexicalScope[]): void => {
        if (ts.isIdentifier(nameNode)) return;
        if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
            for (const el of nameNode.elements) {
                if (!ts.isBindingElement(el)) continue;
                if (el.propertyName && ts.isComputedPropertyName(el.propertyName)) {
                    visit(el.propertyName.expression, scopes, false);
                }
                visitBindingPatternExpressions(el.name, scopes);
                if (el.initializer) visit(el.initializer, scopes, false);
            }
        }
    };

    const visitTypeParameters = (
        typeParams: ts.NodeArray<ts.TypeParameterDeclaration> | undefined,
        scopes: TsLexicalScope[],
    ): TsLexicalScope[] => {
        if (!typeParams || typeParams.length === 0) return scopes;
        const tpScope = makeTsScope();
        for (const tp of typeParams) tpScope.typeBound.add(tp.name.text);
        const tpScopes = [...scopes, tpScope];
        for (const tp of typeParams) {
            if (tp.constraint) visit(tp.constraint, tpScopes, true);
            if (tp.default) visit(tp.default, tpScopes, true);
        }
        return tpScopes;
    };

    const visitParameters = (
        parameters: ts.NodeArray<ts.ParameterDeclaration>,
        typeScopes: TsLexicalScope[],
        paramScope: TsLexicalScope,
        outerScopes: TsLexicalScope[],
    ): TsLexicalScope[] => {
        const paramScopes = [...typeScopes, paramScope];
        for (const param of parameters) {
            visitDecorators(param, outerScopes);
            if (param.type) visit(param.type, typeScopes, true);
            collectBindingNames(param.name, paramScope.valueBound);
            visitBindingPatternExpressions(param.name, paramScopes);
            if (param.initializer) visit(param.initializer, paramScopes, false);
        }
        return paramScopes;
    };

    const visitFunctionLike = (node: ts.FunctionLikeDeclarationBase, scopes: TsLexicalScope[]): void => {
        visitDecorators(node, scopes);
        if (
            (ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) &&
            node.name &&
            ts.isComputedPropertyName(node.name)
        ) {
            visit(node.name.expression, scopes, false);
        }
        const typeScopes = visitTypeParameters(node.typeParameters, scopes);
        const fnScope = makeTsScope();
        if ((ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)) && node.name) {
            fnScope.valueBound.add(node.name.text);
        }
        const fnScopes = visitParameters(node.parameters, typeScopes, fnScope, scopes);
        if (node.type) visit(node.type, fnScopes, true);
        if (node.body) {
            if (ts.isBlock(node.body)) {
                collectVarBindings(node.body, fnScope.valueBound);
            }
            visit(node.body, fnScopes, false);
        }
    };

    const visitSignatureLike = (
        node:
            | ts.FunctionTypeNode
            | ts.ConstructorTypeNode
            | ts.CallSignatureDeclaration
            | ts.ConstructSignatureDeclaration
            | ts.MethodSignature
            | ts.IndexSignatureDeclaration,
        scopes: TsLexicalScope[],
    ): void => {
        if (ts.isMethodSignature(node) && ts.isComputedPropertyName(node.name)) {
            visit(node.name.expression, scopes, false);
        }
        const typeScopes = visitTypeParameters(node.typeParameters, scopes);
        const sigScope = makeTsScope();
        const sigScopes = visitParameters(node.parameters, typeScopes, sigScope, scopes);
        if (node.type) visit(node.type, sigScopes, true);
    };

    const visitVariableDeclarationList = (
        declList: ts.VariableDeclarationList,
        targetScope: TsLexicalScope | null,
        scopes: TsLexicalScope[],
    ): void => {
        if (targetScope && (declList.flags & ts.NodeFlags.BlockScoped) !== 0) {
            for (const decl of declList.declarations) {
                collectBindingNames(decl.name, targetScope.valueBound);
            }
        }
        for (const decl of declList.declarations) {
            if (decl.type) visit(decl.type, scopes, true);
            visitBindingPatternExpressions(decl.name, scopes);
            if (decl.initializer) visit(decl.initializer, scopes, false);
        }
    };

    const visit = (node: ts.Node, scopes: TsLexicalScope[], inType: boolean): void => {
        if (ts.isIdentifier(node)) {
            if (!isBound(node.text, scopes, inType)) free.add(node.text);
            return;
        }
        if (ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node) || ts.isMetaProperty(node) || ts.isBreakOrContinueStatement(node) || ts.isJsxClosingElement(node)) {
            return;
        }
        if (ts.isExportDeclaration(node)) {
            if (!node.moduleSpecifier && node.exportClause && ts.isNamedExports(node.exportClause)) {
                for (const el of node.exportClause.elements) {
                    const target = el.propertyName ?? el.name;
                    if (node.isTypeOnly || el.isTypeOnly) {
                        visit(target, scopes, true);
                    } else if (ts.isIdentifier(target)) {
                        if (!isBound(target.text, scopes, false) && !isBound(target.text, scopes, true)) {
                            free.add(target.text);
                        }
                    } else {
                        visit(target, scopes, false);
                    }
                }
            }
            return;
        }
        if (ts.isComputedPropertyName(node)) {
            visit(node.expression, scopes, false);
            return;
        }
        if (ts.isPropertyAccessExpression(node)) {
            visit(node.expression, scopes, false);
            return;
        }
        if (ts.isQualifiedName(node)) {
            visit(node.left, scopes, inType);
            return;
        }
        if (ts.isShorthandPropertyAssignment(node)) {
            visit(node.name, scopes, false);
            if (node.objectAssignmentInitializer) visit(node.objectAssignmentInitializer, scopes, false);
            return;
        }
        if (ts.isPropertyAssignment(node)) {
            if (ts.isComputedPropertyName(node.name)) visit(node.name.expression, scopes, false);
            visit(node.initializer, scopes, false);
            return;
        }
        if (ts.isPropertyDeclaration(node)) {
            visitDecorators(node, scopes);
            if (ts.isComputedPropertyName(node.name)) visit(node.name.expression, scopes, false);
            if (node.type) visit(node.type, scopes, true);
            if (node.initializer) visit(node.initializer, scopes, false);
            return;
        }
        if (ts.isPropertySignature(node)) {
            if (ts.isComputedPropertyName(node.name)) visit(node.name.expression, scopes, false);
            if (node.type) visit(node.type, scopes, true);
            return;
        }
        if (ts.isEnumDeclaration(node)) {
            visitDecorators(node, scopes);
            for (const member of node.members) {
                if (ts.isComputedPropertyName(member.name)) visit(member.name.expression, scopes, false);
                if (member.initializer) visit(member.initializer, scopes, false);
            }
            return;
        }
        if (ts.isEnumMember(node)) {
            if (ts.isComputedPropertyName(node.name)) visit(node.name.expression, scopes, false);
            if (node.initializer) visit(node.initializer, scopes, false);
            return;
        }
        if (ts.isNamedTupleMember(node)) {
            visit(node.type, scopes, true);
            return;
        }
        if (ts.isLabeledStatement(node)) {
            visit(node.statement, scopes, false);
            return;
        }
        if (ts.isJsxAttribute(node)) {
            if (node.initializer) visit(node.initializer, scopes, false);
            return;
        }
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
            if (ts.isIdentifier(node.tagName)) {
                if (!/^[a-z]/.test(node.tagName.text)) visit(node.tagName, scopes, false);
            } else if (ts.isPropertyAccessExpression(node.tagName)) {
                visit(node.tagName, scopes, false);
            }
            if (node.typeArguments) {
                for (const ta of node.typeArguments) visit(ta, scopes, true);
            }
            visit(node.attributes, scopes, false);
            return;
        }
        if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
            visit(node.expression, scopes, false);
            if (node.typeArguments) {
                for (const ta of node.typeArguments) visit(ta, scopes, true);
            }
            if (node.arguments) {
                for (const arg of node.arguments) visit(arg, scopes, false);
            }
            return;
        }
        if (ts.isTaggedTemplateExpression(node)) {
            visit(node.tag, scopes, false);
            if (node.typeArguments) {
                for (const ta of node.typeArguments) visit(ta, scopes, true);
            }
            visit(node.template, scopes, false);
            return;
        }
        if (ts.isExpressionWithTypeArguments(node)) {
            visit(node.expression, scopes, inType);
            if (node.typeArguments) {
                for (const ta of node.typeArguments) visit(ta, scopes, true);
            }
            return;
        }
        if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node)) {
            visit(node.expression, scopes, false);
            visit(node.type, scopes, true);
            return;
        }
        if (ts.isTypeQueryNode(node)) {
            visit(node.exprName, scopes, false);
            if (node.typeArguments) {
                for (const ta of node.typeArguments) visit(ta, scopes, true);
            }
            return;
        }
        if (ts.isTypeReferenceNode(node)) {
            visit(node.typeName, scopes, true);
            if (node.typeArguments) {
                for (const ta of node.typeArguments) visit(ta, scopes, true);
            }
            return;
        }
        if (ts.isImportTypeNode(node)) {
            if (node.typeArguments) {
                for (const ta of node.typeArguments) visit(ta, scopes, true);
            }
            return;
        }
        if (ts.isTypePredicateNode(node)) {
            if (node.type) visit(node.type, scopes, true);
            return;
        }
        if (ts.isInferTypeNode(node)) {
            if (node.typeParameter.constraint) visit(node.typeParameter.constraint, scopes, true);
            return;
        }
        if (ts.isConditionalTypeNode(node)) {
            visit(node.checkType, scopes, true);
            visit(node.extendsType, scopes, true);
            const inferScope = makeTsScope();
            collectInferTypeNames(node.extendsType, inferScope.typeBound);
            visit(node.trueType, inferScope.typeBound.size > 0 ? [...scopes, inferScope] : scopes, true);
            visit(node.falseType, scopes, true);
            return;
        }
        if (ts.isMappedTypeNode(node)) {
            if (node.typeParameter.constraint) visit(node.typeParameter.constraint, scopes, true);
            if (node.typeParameter.default) visit(node.typeParameter.default, scopes, true);
            const mappedScope = makeTsScope();
            mappedScope.typeBound.add(node.typeParameter.name.text);
            const mappedScopes = [...scopes, mappedScope];
            if (node.nameType) visit(node.nameType, mappedScopes, true);
            if (node.type) visit(node.type, mappedScopes, true);
            return;
        }
        if (
            ts.isFunctionDeclaration(node) ||
            ts.isFunctionExpression(node) ||
            ts.isArrowFunction(node) ||
            ts.isMethodDeclaration(node) ||
            ts.isGetAccessorDeclaration(node) ||
            ts.isSetAccessorDeclaration(node) ||
            ts.isConstructorDeclaration(node)
        ) {
            visitFunctionLike(node, scopes);
            return;
        }
        if (
            ts.isFunctionTypeNode(node) ||
            ts.isConstructorTypeNode(node) ||
            ts.isCallSignatureDeclaration(node) ||
            ts.isConstructSignatureDeclaration(node) ||
            ts.isMethodSignature(node) ||
            ts.isIndexSignatureDeclaration(node)
        ) {
            visitSignatureLike(node, scopes);
            return;
        }
        if (ts.isHeritageClause(node)) {
            const exprInType =
                inType ||
                node.token === ts.SyntaxKind.ImplementsKeyword ||
                (node.parent !== undefined && ts.isInterfaceDeclaration(node.parent));
            for (const t of node.types) {
                visit(t.expression, scopes, exprInType);
                if (t.typeArguments) {
                    for (const ta of t.typeArguments) visit(ta, scopes, true);
                }
            }
            return;
        }
        if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
            visitDecorators(node, scopes);
            const typeScopes = visitTypeParameters(node.typeParameters, scopes);
            if (node.heritageClauses) {
                for (const hc of node.heritageClauses) {
                    visit(hc, typeScopes, hc.token === ts.SyntaxKind.ImplementsKeyword);
                }
            }
            const classScope = makeTsScope();
            if (ts.isClassExpression(node) && node.name) {
                classScope.valueBound.add(node.name.text);
                classScope.typeBound.add(node.name.text);
            }
            const classScopes = [...typeScopes, classScope];
            for (const member of node.members) visit(member, classScopes, false);
            return;
        }
        if (ts.isClassStaticBlockDeclaration(node)) {
            const staticScope = makeTsScope();
            collectVarBindings(node.body, staticScope.valueBound);
            visit(node.body, [...scopes, staticScope], false);
            return;
        }
        if (ts.isInterfaceDeclaration(node)) {
            const typeScopes = visitTypeParameters(node.typeParameters, scopes);
            if (node.heritageClauses) {
                for (const hc of node.heritageClauses) visit(hc, typeScopes, true);
            }
            for (const member of node.members) visit(member, typeScopes, true);
            return;
        }
        if (ts.isTypeAliasDeclaration(node)) {
            const typeScopes = visitTypeParameters(node.typeParameters, scopes);
            visit(node.type, typeScopes, true);
            return;
        }
        if (ts.isBlock(node)) {
            const blockScope = makeTsScope();
            collectDirectLexicalBindings(node.statements, blockScope, sf);
            const blockScopes = [...scopes, blockScope];
            for (const stmt of node.statements) visit(stmt, blockScopes, false);
            return;
        }
        if (ts.isCaseBlock(node)) {
            const caseScope = makeTsScope();
            for (const clause of node.clauses) {
                collectDirectLexicalBindings(clause.statements, caseScope, sf);
            }
            const caseScopes = [...scopes, caseScope];
            for (const clause of node.clauses) visit(clause, caseScopes, false);
            return;
        }
        if (ts.isModuleDeclaration(node)) {
            if (node.body) visit(node.body, scopes, false);
            return;
        }
        if (ts.isModuleBlock(node)) {
            const modScope = makeTsScope();
            for (const stmt of node.statements) {
                if (!isVarScopeBoundary(stmt)) collectVarBindings(stmt, modScope.valueBound);
            }
            collectDirectLexicalBindings(node.statements, modScope, sf);
            const modScopes = [...scopes, modScope];
            for (const stmt of node.statements) visit(stmt, modScopes, false);
            return;
        }
        if (ts.isForStatement(node)) {
            const forScope = makeTsScope();
            const forScopes = [...scopes, forScope];
            if (node.initializer) {
                if (ts.isVariableDeclarationList(node.initializer)) {
                    visitVariableDeclarationList(node.initializer, forScope, forScopes);
                } else {
                    visit(node.initializer, scopes, false);
                }
            }
            if (node.condition) visit(node.condition, forScopes, false);
            if (node.incrementor) visit(node.incrementor, forScopes, false);
            visit(node.statement, forScopes, false);
            return;
        }
        if (ts.isForInStatement(node) || ts.isForOfStatement(node)) {
            const forScope = makeTsScope();
            const forScopes = [...scopes, forScope];
            if (ts.isVariableDeclarationList(node.initializer)) {
                visitVariableDeclarationList(node.initializer, forScope, forScopes);
            } else {
                visit(node.initializer, scopes, false);
            }
            visit(node.expression, forScopes, false);
            visit(node.statement, forScopes, false);
            return;
        }
        if (ts.isCatchClause(node)) {
            const catchScope = makeTsScope();
            const catchScopes = [...scopes, catchScope];
            if (node.variableDeclaration) {
                if (node.variableDeclaration.type) visit(node.variableDeclaration.type, scopes, true);
                collectBindingNames(node.variableDeclaration.name, catchScope.valueBound);
                visitBindingPatternExpressions(node.variableDeclaration.name, catchScopes);
            }
            visit(node.block, catchScopes, false);
            return;
        }
        if (ts.isVariableDeclarationList(node)) {
            visitVariableDeclarationList(node, null, scopes);
            return;
        }
        if (ts.isTypeNode(node)) {
            ts.forEachChild(node, child => visit(child, scopes, true));
            return;
        }
        ts.forEachChild(node, child => visit(child, scopes, inType));
    };

    const moduleScope = makeTsScope();
    for (const stmt of sf.statements) {
        if (!isVarScopeBoundary(stmt)) collectVarBindings(stmt, moduleScope.valueBound);
    }
    collectDirectLexicalBindings(sf.statements, moduleScope, sf);
    const rootScopes = [moduleScope];
    for (const stmt of sf.statements) visit(stmt, rootScopes, false);
    return free;
}

/**
 * Compile a wired `SlateFlow` (including `branch`, `foreach`, and `repeat` control-flow regions)
 * into a TypeScript or JavaScript function `SlateNode`.
 */
export function flowToTsNode(
    flowId: string,
    flow: SlateFlow,
    resolve: (target: string) => { signature: CallableSignature; imports: string[]; isClass?: boolean } | null,
    diagnostics: CompileDiagnostic[],
    options?: { language?: 'typescript' | 'javascript' },
): SlateNode | null {
    const isJs = options?.language === 'javascript';
    const label = `flows/${flowId}`;
    const errors: string[] = [];

    const resolveAny = (target: string) =>
        resolve(target) ?? (target.startsWith('flow:') ? resolve(target.slice('flow:'.length)) : null);

    const signatureToFlow = (sig: CallableSignature): SlateFlow => ({
        name: sig.name,
        inputs: sig.params
            .filter(p => p.kind === 'positional' || p.kind === 'keyword')
            .map(p => ({ name: p.name, annotation: p.annotation })),
        outputs: sig.outputs ?? [{ name: 'out', annotation: sig.returns }],
        instances: [],
        wires: [],
        extra: {},
    });

    const flowLookup = (childFlowId: string): SlateFlow | undefined => {
        const res = resolveAny(childFlowId);
        return res ? signatureToFlow(res.signature) : undefined;
    };

    const signatures = new Map<string, CallableSignature | null>();
    for (const instance of flow.instances) {
        if (instance.kind === 'value') {
            signatures.set(instance.id, null);
            continue;
        }
        if (instance.kind === 'viewer') {
            signatures.set(instance.id, {
                name: 'viewer',
                params: [{ name: 'in', annotation: null, default: null, kind: 'positional' }],
                returns: null,
            });
            continue;
        }
        const resolved = resolveAny(instance.node!);
        if (!resolved) errors.push(`instance ${instance.id} calls ${instance.node}, which does not exist`);
        signatures.set(instance.id, resolved?.signature ?? null);
    }

    const regionsById = new Map<string, FlowRegion>();
    const regionPortMap = new Map<string, RegionPorts>();
    for (const region of flow.regions ?? []) {
        regionsById.set(region.id, region);
        if (region.kind === 'branch') {
            if (!resolveAny(region.thenFlow)) {
                errors.push(`region ${region.id} calls ${region.thenFlow}, which does not exist`);
            }
            if (region.elseFlow && !resolveAny(region.elseFlow)) {
                errors.push(`region ${region.id} calls ${region.elseFlow}, which does not exist`);
            }
        } else {
            if (!resolveAny(region.bodyFlow)) {
                errors.push(`region ${region.id} calls ${region.bodyFlow}, which does not exist`);
            }
        }
        try {
            const rp = regionPorts(region, flowLookup);
            if (region.kind === 'repeat' && rp.outputs.length === 0) {
                const bf = flowLookup(region.bodyFlow);
                if (bf && bf.outputs.length > 0) {
                    const stateName = region.statePorts?.[0] ?? bf.outputs[0].name;
                    rp.outputs.push({
                        id: 'out',
                        name: stateName,
                        annotation: bf.outputs[0].annotation,
                    });
                }
            }
            regionPortMap.set(region.id, rp);
        } catch {
            // Recorded above
        }
    }

    const names = new Map<string, string>();
    for (const instance of flow.instances) {
        const name = variable(instance.id);
        if (names.has(name) || flow.inputs.some(input => input.name === name)) {
            errors.push(`instance ${instance.id} needs a distinct variable name (${name})`);
        }
        names.set(name, instance.id);
    }
    for (const region of flow.regions ?? []) {
        const name = variable(region.id);
        if (names.has(name) || flow.inputs.some(input => input.name === name)) {
            errors.push(`region ${region.id} needs a distinct variable name (${name})`);
        }
        names.set(name, region.id);
    }

    const outputsOf = (id: string) => {
        if (regionsById.has(id)) {
            return regionPortMap.get(id)?.outputs ?? [];
        }
        const signature = signatures.get(id);
        return signature ? outputPorts(signature) : [{ id: 'out', name: 'out', annotation: null }];
    };

    const incoming = new Map<string, string>();
    for (const wire of flow.wires) {
        const from = parseEndpoint(wire.from);
        const to = parseEndpoint(wire.to);
        const fromRegionPorts = from.instance !== null ? regionPortMap.get(from.instance) : undefined;
        const fromOk =
            from.instance === null
                ? from.port.startsWith('input:') && flow.inputs.some(input => `input:${input.name}` === from.port)
                : fromRegionPorts
                  ? fromRegionPorts.outputs.some(port => port.id === from.port) ||
                    (fromRegionPorts.outputs.length === 1 &&
                        (from.port === 'out' || from.port === `out:${fromRegionPorts.outputs[0].name}`))
                  : signatures.has(from.instance) && outputsOf(from.instance).some(port => port.id === from.port);
        const isViewerTo = flow.instances.find(i => i.id === to.instance)?.kind === 'viewer';
        const toRegionPorts = to.instance !== null ? regionPortMap.get(to.instance) : undefined;
        const toOk =
            to.instance === null
                ? to.port.startsWith('output:') && flow.outputs.some(output => `output:${output.name}` === to.port)
                : toRegionPorts
                  ? toRegionPorts.inputs.some(port => port.id === to.port)
                  : signatures.has(to.instance) &&
                    ((signatures.get(to.instance)?.params ?? []).some(param => `in:${param.name}` === to.port) ||
                        (isViewerTo && (to.port === 'in' || to.port === 'in:in')));
        if (!fromOk || !toOk) errors.push(`wire ${wire.from} → ${wire.to} has an unknown endpoint`);
        else if (incoming.has(wire.to)) errors.push(`${wire.to} has more than one wire`);
        else incoming.set(wire.to, wire.from);
    }

    const expression = (endpoint: string) => {
        const { instance, port } = parseEndpoint(endpoint);
        if (instance === null) return port.slice('input:'.length);
        const rPorts = regionPortMap.get(instance);
        if (rPorts && rPorts.outputs.length === 1) {
            return variable(instance);
        }
        return port === 'out' ? variable(instance) : `${variable(instance)}_${port.slice('out:'.length)}`;
    };

    const order: string[] = [];
    const pending = new Set([
        ...flow.instances.map(instance => instance.id),
        ...(flow.regions ?? []).map(region => region.id),
    ]);
    while (pending.size) {
        const ready = [...pending].find(id =>
            [...incoming].every(
                ([to, from]) =>
                    parseEndpoint(to).instance !== id ||
                    parseEndpoint(from).instance === null ||
                    !pending.has(parseEndpoint(from).instance!),
            ),
        );
        if (!ready) {
            errors.push(`instances ${[...pending].join(', ')} form a cycle`);
            break;
        }
        order.push(ready);
        pending.delete(ready);
    }

    const buildPositionalArgs = (
        sig: CallableSignature,
        stepId: string,
        overrides?: ReadonlyMap<string, string>,
    ): string[] => {
        const args: string[] = [];
        for (const param of sig.params) {
            if (param.kind === 'var' || param.kind === 'kwvar') continue;
            if (overrides?.has(param.name)) {
                args.push(overrides.get(param.name)!);
                continue;
            }
            const src = incoming.get(`${stepId}.in:${param.name}`);
            if (!src) {
                if (param.default === null) {
                    errors.push(`${stepId}.in:${param.name} is not wired and has no default`);
                } else {
                    args.push('undefined');
                }
                continue;
            }
            args.push(expression(src));
        }
        while (args.length > 0 && args[args.length - 1] === 'undefined') {
            args.pop();
        }
        return args;
    };

    const body: string[] = [];
    for (const id of order) {
        const region = regionsById.get(id);
        if (region) {
            const rPorts = regionPortMap.get(id);
            if (!rPorts) continue;
            const slug = id.replace(/[^A-Za-z0-9_]/g, '_');

            if (region.kind === 'branch') {
                const thenSig = resolveAny(region.thenFlow)?.signature;
                const elseSig = region.elseFlow ? resolveAny(region.elseFlow)?.signature : undefined;
                if (!thenSig || (region.elseFlow && !elseSig)) continue;

                const condPort = region.conditionPort ?? 'condition';
                const condSource = incoming.get(`${id}.in:${condPort}`);
                if (!condSource) errors.push(`${id}.in:${condPort} is not wired and has no default`);
                const condExpr = condSource ? expression(condSource) : 'false';

                if (thenSig.async === true && flow.async !== true) {
                    errors.push(`async callee "${thenSig.name}" in region "${id}" requires parent flow "${flow.name}" to be marked async: true`);
                }
                if (elseSig?.async === true && flow.async !== true) {
                    errors.push(`async callee "${elseSig.name}" in region "${id}" requires parent flow "${flow.name}" to be marked async: true`);
                }
                const thenCall = `${thenSig.async === true ? 'await ' : ''}${thenSig.name}(${buildPositionalArgs(thenSig, id).join(', ')})`;
                const elseCall = elseSig ? `${elseSig.async === true ? 'await ' : ''}${elseSig.name}(${buildPositionalArgs(elseSig, id).join(', ')})` : null;

                const outVars =
                    rPorts.outputs.length === 1
                        ? [variable(id)]
                        : rPorts.outputs.map(p => `${variable(id)}_${p.name}`);

                for (const ov of outVars) {
                    body.push(`    let ${ov}${!isJs ? ': any' : ''};`);
                }
                body.push(`    if (${condExpr}) {`);
                if (outVars.length === 0) {
                    body.push(`        ${thenCall};`);
                } else if (outVars.length === 1) {
                    body.push(`        ${outVars[0]} = ${thenCall};`);
                } else {
                    body.push(`        [${outVars.join(', ')}] = ${thenCall};`);
                }
                body.push(`    } else {`);
                if (elseCall) {
                    if (outVars.length === 0) {
                        body.push(`        ${elseCall};`);
                    } else if (outVars.length === 1) {
                        body.push(`        ${outVars[0]} = ${elseCall};`);
                    } else {
                        body.push(`        [${outVars.join(', ')}] = ${elseCall};`);
                    }
                } else {
                    for (const ov of outVars) {
                        body.push(`        ${ov} = undefined;`);
                    }
                }
                body.push(`    }`);
                continue;
            }

            if (region.kind === 'foreach') {
                const bodySig = resolveAny(region.bodyFlow)?.signature;
                if (!bodySig) continue;

                const collPort = region.collectionPort ?? 'items';
                const itemPort = region.itemPort ?? 'item';
                const indexPort = region.indexPort ?? 'index';
                const collSource = incoming.get(`${id}.in:${collPort}`);
                if (!collSource) errors.push(`${id}.in:${collPort} is not wired and has no default`);
                const collExpr = collSource ? expression(collSource) : '[]';

                const overrides = new Map<string, string>([
                    [itemPort, 'item'],
                    [indexPort, 'idx'],
                ]);
                if (bodySig.async === true && flow.async !== true) {
                    errors.push(`async body "${bodySig.name}" in region "${id}" requires parent flow "${flow.name}" to be marked async: true`);
                }
                const bodyCall = `${bodySig.async === true ? 'await ' : ''}${bodySig.name}(${buildPositionalArgs(bodySig, id, overrides).join(', ')})`;
                const outVars =
                    rPorts.outputs.length === 1
                        ? [variable(id)]
                        : rPorts.outputs.map(p => `${variable(id)}_${p.name}`);

                for (const ov of outVars) {
                    body.push(`    const ${ov}${!isJs ? ': any[]' : ''} = [];`);
                }
                body.push(`    for (const [idx, item] of Array.from(${collExpr}).entries()) {`);
                if (region.maxIterations !== undefined) {
                    body.push(`        if (idx >= ${region.maxIterations}) break;`);
                }
                if (outVars.length === 0) {
                    body.push(`        ${bodyCall};`);
                } else if (outVars.length === 1) {
                    body.push(`        const _item_${slug} = ${bodyCall};`);
                    body.push(`        ${outVars[0]}.push(_item_${slug});`);
                } else {
                    const itemVars = rPorts.outputs.map(p => `_item_${slug}_${p.name}`);
                    body.push(`        const [${itemVars.join(', ')}] = ${bodyCall};`);
                    for (let i = 0; i < outVars.length; i++) {
                        body.push(`        ${outVars[i]}.push(${itemVars[i]});`);
                    }
                }
                body.push(`    }`);
                continue;
            }

            if (region.kind === 'repeat') {
                const bodySig = resolveAny(region.bodyFlow)?.signature;
                const bodyFlow = flowLookup(region.bodyFlow);
                if (!bodySig || !bodyFlow) continue;

                const inputNames = new Set(bodyFlow.inputs.map(p => p.name));
                const stateNames =
                    region.statePorts && region.statePorts.length > 0
                        ? new Set(region.statePorts)
                        : new Set(bodyFlow.outputs.map(p => p.name).filter(n => inputNames.has(n)));
                const stateOutputs = bodyFlow.outputs.filter(p => stateNames.has(p.name));
                const effectiveStateNames =
                    stateNames.size > 0
                        ? [...stateNames]
                        : bodyFlow.inputs.length > 0
                          ? [bodyFlow.inputs[0].name]
                          : [];

                const stateVarFor = (sName: string) =>
                    (stateOutputs.length === 1 && stateOutputs[0].name === sName) ||
                    (stateOutputs.length === 0 && effectiveStateNames.length === 1 && effectiveStateNames[0] === sName)
                        ? variable(id)
                        : `${variable(id)}_${sName}`;

                const overrides = new Map<string, string>();
                for (const sName of effectiveStateNames) {
                    const src = incoming.get(`${id}.in:${sName}`);
                    if (!src) errors.push(`${id}.in:${sName} is not wired and has no default`);
                    const expr = src ? expression(src) : 'undefined';
                    const sVar = stateVarFor(sName);
                    body.push(`    let ${sVar}${!isJs ? ': any' : ''} = ${expr};`);
                    overrides.set(sName, sVar);
                }

                if (bodySig.async === true && flow.async !== true) {
                    errors.push(`async body "${bodySig.name}" in region "${id}" requires parent flow "${flow.name}" to be marked async: true`);
                }
                const bodyCall = `${bodySig.async === true ? 'await ' : ''}${bodySig.name}(${buildPositionalArgs(bodySig, id, overrides).join(', ')})`;
                const bodyOutputs = bodyFlow.outputs;
                const needsCondDecl = Boolean(region.conditionPort && !stateNames.has(region.conditionPort));
                if (needsCondDecl) {
                    body.push(`    let _cond_${slug}${!isJs ? ': any' : ''} = true;`);
                }

                body.push(`    for (let _iter = 0; _iter < ${region.maxIterations}; _iter++) {`);
                if (bodyOutputs.length === 0) {
                    body.push(`        ${bodyCall};`);
                } else if (bodyOutputs.length === 1) {
                    const outName = bodyOutputs[0].name;
                    const targetVar =
                        stateNames.has(outName) || effectiveStateNames.length === 1
                            ? stateVarFor(effectiveStateNames[0] ?? outName)
                            : `_cond_${slug}`;
                    body.push(`        ${targetVar} = ${bodyCall};`);
                } else {
                    const unpackVars = bodyOutputs.map(p => {
                        if (stateNames.has(p.name)) return stateVarFor(p.name);
                        if (region.conditionPort === p.name) return `_cond_${slug}`;
                        return `_unused_${slug}_${p.name}`;
                    });
                    const unusedDecls = unpackVars.filter(v => v.startsWith(`_unused_${slug}_`));
                    for (const uVar of unusedDecls) {
                        body.push(`        let ${uVar}${!isJs ? ': any' : ''};`);
                    }
                    body.push(`        [${unpackVars.join(', ')}] = ${bodyCall};`);
                }

                const condCheckVar = region.conditionPort
                    ? stateNames.has(region.conditionPort)
                        ? stateVarFor(region.conditionPort)
                        : `_cond_${slug}`
                    : null;
                if (condCheckVar) {
                    body.push(`        if (!${condCheckVar}) break;`);
                }
                body.push(`    }`);
                continue;
            }
        }

        const instance = flow.instances.find(item => item.id === id)!;
        if (instance.kind === 'value') {
            body.push(`    const ${variable(id)} = ${compileValueToTs(instance.value)};`);
            continue;
        }
        if (instance.kind === 'viewer') {
            continue;
        }
        const signature = signatures.get(id);
        if (!signature) continue;
        const resolved = resolveAny(instance.node!);
        const args = buildPositionalArgs(signature, id);
        if (signature.async === true && flow.async !== true) {
            errors.push(`async callee "${signature.name}" in instance "${id}" requires parent flow "${flow.name}" to be marked async: true`);
        }
        const callAwait = signature.async === true ? 'await ' : '';
        const call = `${callAwait}${resolved?.isClass ? 'new ' : ''}${signature.name}(${args.join(', ')})`;
        const outputs = outputPorts(signature);
        if (signature.outputs && signature.outputs.length === 0) {
            body.push(`    ${call};`);
        } else if (signature.outputs && signature.outputs.length > 1) {
            body.push(`    const [${outputs.map(port => expression(`${id}.${port.id}`)).join(', ')}] = ${call};`);
        } else {
            body.push(`    const ${variable(id)} = ${call};`);
        }
    }

    for (const input of flow.inputs) {
        if (!flow.wires.some(wire => wire.from === `input:${input.name}`)) {
            diagnostics.push({ severity: 'warning', message: `${label}: input ${input.name} is unused.` });
        }
    }

    const results = flow.outputs.map(output => {
        const source = incoming.get(`output:${output.name}`);
        if (!source) errors.push(`output ${output.name} is not wired`);
        return source ? expression(source) : 'undefined';
    });

    if (results.length === 1) {
        body.push(`    return ${results[0]};`);
    } else if (results.length > 1) {
        body.push(`    return [${results.join(', ')}];`);
    }

    if (errors.length) {
        for (const message of errors) {
            diagnostics.push({ severity: 'error', message: `${label}: ${message}.` });
        }
        return null;
    }

    const parameters = flow.inputs
        .map(input => (!isJs && input.annotation ? `${input.name}: ${input.annotation}` : input.name))
        .join(', ');
    const annotations = flow.outputs.map(output => output.annotation);
    const returns = isJs
        ? ''
        : flow.outputs.length === 0
          ? ': void'
          : annotations.every(Boolean)
            ? `: ${annotations.length === 1 ? annotations[0] : `[${annotations.join(', ')}]`}`
            : '';

    const tsReturns = flow.async === true && returns
        ? `: Promise<${returns.slice(2)}>`
        : returns;
    const asyncKeyword = flow.async === true ? 'async ' : '';
    const code = [`export ${asyncKeyword}function ${flow.name}(${parameters})${tsReturns} {`, ...body, `}`];
    const used = tsIdentifierNames(code.join('\n'));
    const regionTargets = (flow.regions ?? [])
        .flatMap(r => {
            if (r.kind === 'branch') return r.elseFlow ? [r.thenFlow, r.elseFlow] : [r.thenFlow];
            return [r.bodyFlow];
        })
        .map(t => (t.startsWith('flow:') ? t.slice('flow:'.length) : t));
    const instanceTargets = flow.instances.filter(instance => instance.node).map(instance => instance.node!);
    const targets = [...new Set([...instanceTargets, ...regionTargets])];
    const imports = [...new Set(targets.flatMap(target => resolveAny(target)?.imports ?? []))].filter(line =>
        splitTsImport(line).some(item => item.binding !== null && used.has(item.binding)),
    );

    return {
        name: flow.name,
        language: isJs ? 'javascript' : 'typescript',
        intent: '',
        contract: '',
        context: [],
        examples: [],
        locked: true,
        order: 1e9,
        imports,
        uses: targets.sort(),
        code,
        extra: { flow: true },
    };
}

function normalizeExistingFiles(
    existingFiles?: ReadonlyMap<string, string> | Record<string, string>,
): Map<string, string> {
    if (!existingFiles) return new Map();
    const entries = existingFiles instanceof Map ? [...existingFiles.entries()] : Object.entries(existingFiles);
    const out = new Map<string, string>();
    for (const [k, v] of entries) {
        const norm = normalizeCompileOutputPath(k);
        if (norm) out.set(norm, v);
    }
    return out;
}

function tsClassConstructorSignature(
    classNode: SlateNode,
    ownedMethods: ReadonlyArray<[string, SlateNode]>,
): CallableSignature | null {
    const ext = typeof classNode.extra?.extension === 'string' ? classNode.extra.extension : '.ts';
    const ctorEntry = ownedMethods.find(([, method]) => method.name === 'constructor' || method.name === '__init__');
    if (ctorEntry) {
        const [, ctorNode] = ctorEntry;
        const parsed = parseTsMethodNode(`${ctorNode.code.join('\n')}\n`, `<sig>${ext}`).units;
        const ctorUnit = parsed.find(item => item.parentId === null && item.kind === 'method');
        if (ctorUnit) {
            const params = (ctorUnit.params ?? []).filter(p => p.name !== 'this');
            return { name: classNode.name, params, returns: classNode.name };
        }
    }
    const units = parseTsModule(`${classNode.code.join('\n')}\n`, `<sig>${ext}`).units;
    const unit = units.find(item => item.parentId === null && item.name === classNode.name);
    return unit ? unitSignature(unit, units) : null;
}

/**
 * Compile TypeScript and JavaScript `SlateNode` definitions and wired `SlateFlow` compositions into
 * `.ts`, `.tsx`, `.js`, and `.jsx` files with `// Generated by Slate — do not edit by hand.` headers.
 * Refuses to overwrite any existing file in `existingFiles` that lacks a `// Generated by Slate` header.
 */
export function compileTypeScript(
    sourceNodes: ReadonlyMap<string, SlateNode>,
    config: SlateConfig,
    flows: ReadonlyMap<string, SlateFlow> = new Map(),
    library: ReadonlyMap<string, CallableSignature> = new Map(),
    existingFiles?: ReadonlyMap<string, string> | Record<string, string>,
    options?: { checkJpl60?: boolean },
): CompileResult {
    const diagnostics: CompileDiagnostic[] = [];
    const error = (message: string) => diagnostics.push({ severity: 'error', message });
    const nodes = new Map(sourceNodes);

    let configCanonical: CanonicalLanguage;
    try {
        configCanonical = normalizeLanguage(config.language);
    } catch {
        configCanonical = 'typescript';
    }
    const defaultIsJs = configCanonical === 'javascript';

    const resolve = (target: string) => {
        const clean = target.startsWith('flow:') ? target.slice('flow:'.length) : target;
        const node = sourceNodes.get(clean);
        const flow = node ? undefined : flows.get(clean);
        if (flow) return { signature: flowSignature(flow), imports: [] };
        if (node?.kind === 'class') {
            const owned = [...sourceNodes]
                .filter(([, candidate]) => candidate.classOwner === clean)
                .map(([id, candidate]) => [id, candidate] as [string, SlateNode]);
            const sig = tsClassConstructorSignature(node, owned);
            return sig ? { signature: sig, imports: node.imports ?? [], isClass: true } : null;
        }
        if (node) {
            const ext = typeof node.extra?.extension === 'string' ? node.extra.extension : '.tsx';
            const units = parseTsModule(`${node.code.join('\n')}\n`, `<sig>${ext}`).units;
            const unit = units.find(item => item.parentId === null && item.name === node.name);
            const sig = unit ? unitSignature(unit, units) : null;
            return sig
                ? { signature: sig, imports: node.imports ?? [], isClass: unit?.kind === 'class' }
                : null;
        }
        const libSig = library.get(target) ?? library.get(clean) ?? null;
        return libSig ? { signature: libSig, imports: [] } : null;
    };

    for (const [flowId, flow] of [...flows].sort(([left], [right]) => left.localeCompare(right))) {
        if (flowId === MAIN_FLOW && flow.instances.length === 0 && (!flow.regions || flow.regions.length === 0)) {
            continue;
        }
        if (sourceNodes.has(flowId)) {
            error(`flows/${flowId} has the same id as a node.`);
            continue;
        }
        const flowNode = flowToTsNode(flowId, flow, resolve, diagnostics, {
            language: defaultIsJs ? 'javascript' : 'typescript',
        });
        if (flowNode) nodes.set(flowId, flowNode);
    }

    const valid = new Map<string, SlateNode>();
    for (const [nodeId, node] of nodes) {
        const rawLang = node.language ?? config.language;
        let normLang: CanonicalLanguage | null = null;
        try {
            normLang = normalizeLanguage(rawLang);
        } catch {
            normLang = null;
        }
        if (normLang !== 'typescript' && normLang !== 'javascript') {
            error(`${nodeId}: no TypeScript/JavaScript compiler for language "${rawLang}".`);
            continue;
        }
        const ext = typeof node.extra?.extension === 'string'
            ? node.extra.extension
            : normLang === 'javascript'
              ? '.js'
              : '.ts';
        const parsed = node.classOwner
            ? parseTsMethodNode(`${node.code.join('\n')}\n`, `${nodeId}${ext}`, nodeId)
            : parseTsModule(`${node.code.join('\n')}\n`, `${nodeId}${ext}`, nodeId);
        if (!parsed.valid) {
            error(`${nodeId}: code is not valid TypeScript/JavaScript.`);
            continue;
        }
        valid.set(nodeId, node);
    }

    const topLevelValid = new Map<string, SlateNode>();
    const ownedMethodsByOwner = new Map<string, Array<[string, SlateNode]>>();
    for (const [nodeId, node] of valid) {
        if (!node.classOwner) {
            topLevelValid.set(nodeId, node);
            continue;
        }
        const ownerNode = valid.get(node.classOwner);
        if (!ownerNode || ownerNode.kind !== 'class') {
            error(`${nodeId}: classOwner "${node.classOwner}" does not exist or is not a class frame.`);
            continue;
        }
        const ext = typeof node.extra?.extension === 'string'
            ? node.extra.extension
            : normLangForExt(node, config);
        const parsedMethod = parseTsMethodNode(`${node.code.join('\n')}\n`, `${nodeId}${ext}`, nodeId);
        const topMethodUnits = parsedMethod.units.filter(u => u.parentId === null);
        if (topMethodUnits.length !== 1 || topMethodUnits[0].kind !== 'method' || topMethodUnits[0].name !== node.name) {
            error(`${nodeId}: owned method must define a single method named "${node.name}".`);
            continue;
        }
        const list = ownedMethodsByOwner.get(node.classOwner) ?? [];
        list.push([nodeId, node]);
        ownedMethodsByOwner.set(node.classOwner, list);
    }

    function normLangForExt(node: SlateNode, cfg: SlateConfig): string {
        try {
            return normalizeLanguage(node.language ?? cfg.language) === 'javascript' ? '.js' : '.ts';
        } catch {
            return '.ts';
        }
    }

    const rootModule = projectModuleName(config.name);
    for (const [ownerId, methodList] of ownedMethodsByOwner) {
        methodList.sort(([leftId, left], [rightId, right]) => {
            const leftHasOrder = left.order !== undefined;
            const rightHasOrder = right.order !== undefined;
            if (leftHasOrder && rightHasOrder && left.order !== right.order) {
                return left.order! - right.order!;
            }
            const leftIsCtor = left.name === 'constructor' || left.name === '__init__';
            const rightIsCtor = right.name === 'constructor' || right.name === '__init__';
            if (!leftHasOrder && !rightHasOrder) {
                if (leftIsCtor && !rightIsCtor) return -1;
                if (rightIsCtor && !leftIsCtor) return 1;
            }
            if (leftHasOrder !== rightHasOrder) return leftHasOrder ? -1 : 1;
            return leftId.localeCompare(rightId);
        });

        const ownerNode = valid.get(ownerId)!;
        const ownerExt = typeof ownerNode.extra?.extension === 'string' ? ownerNode.extra.extension : '.ts';
        const ownerFolder = folderOf(ownerId);
        const ownerFile = typeof ownerNode.extra?.modulePath === 'string' && ownerNode.extra.modulePath.trim()
            ? ownerNode.extra.modulePath.trim()
            : (ownerFolder ? `${ownerFolder}${ownerExt}` : `${rootModule}${ownerExt}`);

        const seenSlots = new Map<string, { method?: string; get?: string; set?: string }>();
        for (const [methodId, methodNode] of methodList) {
            const mods = extractTsMethodModifiers(`${methodNode.code.join('\n')}\n`, `${methodId}${ownerExt}`);
            const slot = seenSlots.get(methodNode.name) ?? {};
            const conflictId = mods.accessor === 'get'
                ? (slot.get ?? slot.method)
                : mods.accessor === 'set'
                    ? (slot.set ?? slot.method)
                    : (slot.method ?? slot.get ?? slot.set);
            if (conflictId) {
                error(`${ownerFile}: duplicate method "${methodNode.name}" on class ${ownerNode.name} (${conflictId} vs ${methodId}).`);
            } else {
                if (mods.accessor === 'get') slot.get = methodId;
                else if (mods.accessor === 'set') slot.set = methodId;
                else slot.method = methodId;
                seenSlots.set(methodNode.name, slot);
            }
        }
    }

    if (options?.checkJpl60) {
        for (const [nodeId, node] of valid) {
            if (node.kind === 'prelude' || node.kind === 'epilogue' || node.kind === 'class' || node.kind === 'type') continue;
            const jpl = checkTsNodeCode(node.code, node.name, {
                language: node.language ?? config.language,
                contract: node.contract,
                isMethod: Boolean(node.classOwner),
            });
            for (const diag of jpl.diagnostics) {
                diagnostics.push({ severity: 'warning', message: `${nodeId}: ${diag.message}` });
            }
        }
    }

    const folders = [...new Set([...topLevelValid.keys()].map(folderOf))].sort();
    if (folders.includes('') && folders.includes(rootModule)) {
        error(`Folder ${rootModule}/ collides with the module for root-level nodes.`);
    }
    const hasChildren = (folder: string) => folders.some(other => other !== folder && other.startsWith(`${folder}/`));

    const folderPathMap = new Map<string, string>();
    for (const folder of folders) {
        const implicitMembers = [...topLevelValid].filter(
            ([nodeId, n]) => folderOf(nodeId) === folder && !(typeof n.extra?.modulePath === 'string' && n.extra.modulePath.trim()),
        );
        const membersForExt = implicitMembers.length > 0
            ? implicitMembers
            : [...topLevelValid].filter(([nodeId]) => folderOf(nodeId) === folder);

        const explicitExt = membersForExt
            .map(([, n]) => (typeof n.extra?.extension === 'string' ? n.extra.extension : null))
            .find((e): e is string => Boolean(e));

        const hasJsx = membersForExt.some(([, n]) => {
            const text = n.code.join('\n');
            return /<[A-Za-z][A-Za-z0-9.]*(\s|>|\/)/.test(text) && /return\s*\(?[\s\S]*</.test(text);
        });
        const folderIsJs = membersForExt.every(([, n]) => {
            const l = n.language ?? config.language;
            try {
                return normalizeLanguage(l) === 'javascript';
            } catch {
                return false;
            }
        });

        const ext = explicitExt ?? (folderIsJs ? (hasJsx ? '.jsx' : '.js') : hasJsx ? '.tsx' : '.ts');
        const outPath = !folder
            ? `${rootModule}${ext}`
            : hasChildren(folder)
              ? `${folder}/index${ext}`
              : `${folder}${ext}`;
        folderPathMap.set(folder, outPath);
    }

    const fileMembers = new Map<string, Array<[string, SlateNode]>>();
    const fileForNode = new Map<string, string>();
    const sourceFoldersByFile = new Map<string, Set<string>>();

    for (const [nodeId, node] of topLevelValid) {
        const folder = folderOf(nodeId);
        const rawOutPath = typeof node.extra?.modulePath === 'string' && node.extra.modulePath.trim()
            ? node.extra.modulePath.trim()
            : (folderPathMap.get(folder) ?? `${folder || rootModule}.ts`);
        const normOutPath = normalizeCompileOutputPath(rawOutPath);
        if (!normOutPath) {
            error(`${nodeId}: invalid unsafe modulePath "${rawOutPath}".`);
            continue;
        }
        fileForNode.set(nodeId, normOutPath);
        const list = fileMembers.get(normOutPath) ?? [];
        list.push([nodeId, node]);
        fileMembers.set(normOutPath, list);
        const fset = sourceFoldersByFile.get(normOutPath) ?? new Set<string>();
        fset.add(folder);
        sourceFoldersByFile.set(normOutPath, fset);
    }

    const modulePath = (folder: string) => folderPathMap.get(folder) ?? `${folder || rootModule}.ts`;

    const preludeNames = new Map<string, Set<string>>();
    const preludeBindingKinds = new Map<string, { values: Set<string>; types: Set<string> }>();
    const definitions = new Map<string, string[]>();
    const nodeIsTypeOnly = new Map<string, boolean>();
    for (const [nodeId, node] of topLevelValid) {
        const nodeFile = fileForNode.get(nodeId) ?? modulePath(folderOf(nodeId));
        const codeStr = node.code.join('\n');
        if (node.kind === 'prelude') {
            preludeNames.set(nodeId, tsTopLevelBindings(codeStr, nodeFile));
            preludeBindingKinds.set(nodeId, tsTopLevelBindingKinds(codeStr, nodeFile));
        } else if (!node.kind || node.kind === 'class' || node.kind === 'type') {
            definitions.set(node.name, [...(definitions.get(node.name) ?? []), nodeId]);
            nodeIsTypeOnly.set(nodeId, node.kind === 'type' || isTsTypeOnlySource(codeStr, nodeFile));
        }
    }

    const existingMap = normalizeExistingFiles(existingFiles);
    const files = new Map<string, string>();
    const moduleEdges = new Map<string, Set<string>>();
    const isDefaultExportNode = (node: SlateNode): boolean =>
        node.extra?.defaultExport === true || /^\s*export\s+default\b/.test(node.code.join('\n'));

    for (const [outFilePath, rawMembers] of [...fileMembers.entries()].sort(([a], [b]) => a.localeCompare(b))) {
        if (existingMap.has(outFilePath)) {
            const existingContent = existingMap.get(outFilePath)!;
            if (!isSlateGeneratedContent(existingContent)) {
                error(
                    `Refusing to overwrite existing non-generated file "${outFilePath}" (missing "${GENERATED_SLASH_HEADER}" header).`,
                );
                continue;
            }
        }

        const members = [...rawMembers].sort(
            ([leftId, left], [rightId, right]) =>
                blockOrder(left) - blockOrder(right) ||
                (left.order ?? Number.MAX_SAFE_INTEGER) - (right.order ?? Number.MAX_SAFE_INTEGER) ||
                leftId.localeCompare(rightId),
        );

        const localNames = new Set<string>();
        for (const [nodeId, node] of members) {
            if (node.kind === 'prelude') {
                preludeNames.get(nodeId)!.forEach(name => localNames.add(name));
            } else if (!node.kind || node.kind === 'class' || node.kind === 'type') {
                localNames.add(node.name);
            }
        }

        const external: string[] = [];
        const crossModule: string[] = [];
        const valueOrigins = new Map<string, string>();
        const typeOrigins = new Map<string, string>();
        const bind = (
            name: string,
            origin: string,
            nodeId: string,
            ns: 'value' | 'type' | 'both',
            allowInterfaceMerge = false,
        ) => {
            if (ns === 'value' || ns === 'both') {
                const prevVal = valueOrigins.get(name);
                if (prevVal && prevVal !== origin) {
                    error(`${outFilePath}: name collision on "${name}" (${prevVal} vs ${origin}, in ${nodeId}).`);
                } else {
                    valueOrigins.set(name, origin);
                }
            }
            if (ns === 'type' || ns === 'both') {
                const prevType = typeOrigins.get(name);
                if (prevType && prevType !== origin && !allowInterfaceMerge) {
                    error(`${outFilePath}: name collision on "${name}" (${prevType} vs ${origin}, in ${nodeId}).`);
                } else if (!prevType) {
                    typeOrigins.set(name, origin);
                }
            }
        };

        for (const [nodeId, node] of members) {
            if (node.kind === 'prelude') {
                const kinds = preludeBindingKinds.get(nodeId);
                if (kinds) {
                    for (const v of kinds.values) {
                        bind(v, `prelude ${nodeId}`, nodeId, kinds.types.has(v) ? 'both' : 'value');
                    }
                    for (const t of kinds.types) {
                        if (!kinds.values.has(t)) {
                            bind(t, `prelude ${nodeId}`, nodeId, 'type', true);
                        }
                    }
                }
            } else if (!node.kind) {
                const isTypeOnly = nodeIsTypeOnly.get(nodeId) === true;
                const isIface = isTypeOnly && classifyTsDeclaration(node.code.join('\n'), outFilePath) === 'interface';
                bind(node.name, `node ${nodeId}`, nodeId, isTypeOnly ? 'type' : 'value', isIface);
            } else if (node.kind === 'class') {
                bind(node.name, `node ${nodeId}`, nodeId, 'both', true);
            } else if (node.kind === 'type') {
                const isIface = classifyTsDeclaration(node.code.join('\n'), outFilePath) === 'interface';
                bind(node.name, `node ${nodeId}`, nodeId, 'type', isIface);
            }
        }

        for (const [memberId, memberNode] of members) {
            const unitsToResolve: Array<[string, SlateNode, string | null]> = [
                [memberId, memberNode, memberNode.kind === 'class' ? memberNode.name : null],
            ];
            if (memberNode.kind === 'class') {
                for (const [methodId, methodNode] of ownedMethodsByOwner.get(memberId) ?? []) {
                    unitsToResolve.push([methodId, methodNode, memberNode.name]);
                }
            }
            for (const [nodeId, node, owningClassName] of unitsToResolve) {
                const names = tsFreeIdentifierNames(node.code.join('\n'), outFilePath, {
                    asClassMember: Boolean(node.classOwner),
                });
                const own = new Set<string>();
                for (const line of node.imports) {
                    const parsed = splitTsImport(line);
                    if (!parsed.length) {
                        error(`${nodeId}: "${line}" is not a valid TypeScript/JavaScript import.`);
                    }
                    for (const item of parsed) {
                        external.push(item.line);
                        if (!item.binding) continue;
                        own.add(item.binding);
                        bind(item.binding, `"${item.line}"`, nodeId, item.isTypeOnly ? 'type' : 'both');
                    }
                }

                const importFrom = (targetNodeId: string, name: string, forceTypeOnly?: boolean) => {
                    const targetFile = fileForNode.get(targetNodeId);
                    if (!targetFile || targetFile === outFilePath) return;
                    const relSpec = relativeModuleSpecifier(outFilePath, targetFile);
                    const targetNode = valid.get(targetNodeId);
                    const isType = forceTypeOnly ?? (nodeIsTypeOnly.get(targetNodeId) === true);
                    const typePrefix = isType ? 'type ' : '';
                    const line = targetNode && isDefaultExportNode(targetNode)
                        ? `import ${typePrefix}${name} from "${relSpec}";`
                        : `import ${typePrefix}{ ${name} } from "${relSpec}";`;
                    crossModule.push(line);
                    own.add(name);
                    bind(name, `"${line}"`, nodeId, isType ? 'type' : 'both');
                    moduleEdges.set(outFilePath, (moduleEdges.get(outFilePath) ?? new Set()).add(targetFile));
                };

                for (const target of node.uses) {
                    if (target.startsWith('lib:')) {
                        const externalLib = tsLibraryImport(target, outFilePath, config.compile?.outDir);
                        if (externalLib) {
                            if (!library.has(target)) {
                                error(`${nodeId} uses ${target}, which is not in the library.`);
                            }
                            const item = splitTsImport(externalLib)[0];
                            if (item?.binding && names.has(item.binding)) {
                                crossModule.push(externalLib);
                                own.add(item.binding);
                                bind(item.binding, `"${externalLib}"`, nodeId, item.isTypeOnly ? 'type' : 'both');
                            }
                            continue;
                        }
                    }
                    const rawUsed = valid.get(target);
                    if (!rawUsed) {
                        error(`${nodeId} uses ${target}, which ${nodes.has(target) ? 'did not compile' : 'does not exist'}.`);
                        continue;
                    }
                    const resolvedTargetId = rawUsed.classOwner ? rawUsed.classOwner : target;
                    const used = rawUsed.classOwner ? valid.get(rawUsed.classOwner) : rawUsed;
                    if (!used || fileForNode.get(resolvedTargetId) === outFilePath) continue;
                    if (used.kind === 'prelude') {
                        const pKinds = preludeBindingKinds.get(resolvedTargetId);
                        [...preludeNames.get(resolvedTargetId)!]
                            .filter(name => names.has(name))
                            .forEach(name => {
                                const isTypeBinding = Boolean(pKinds && pKinds.types.has(name) && !pKinds.values.has(name));
                                importFrom(resolvedTargetId, name, isTypeBinding);
                            });
                    } else if ((!used.kind || used.kind === 'class' || used.kind === 'type') && names.has(used.name)) {
                        importFrom(resolvedTargetId, used.name);
                    }
                }

                for (const name of names) {
                    if (name === node.name || name === owningClassName || own.has(name) || localNames.has(name)) continue;
                    const rawCandidates = (definitions.get(name) ?? []).filter(candidate => fileForNode.get(candidate) !== outFilePath);
                    // Collapse declaration-merged siblings in the same target file, preferring the runtime value/class node.
                    const byTargetFile = new Map<string, string>();
                    for (const candidate of rawCandidates) {
                        const tf = fileForNode.get(candidate);
                        if (!tf) continue;
                        const prev = byTargetFile.get(tf);
                        if (!prev || (nodeIsTypeOnly.get(prev) === true && nodeIsTypeOnly.get(candidate) !== true)) {
                            byTargetFile.set(tf, candidate);
                        }
                    }
                    const candidates = [...byTargetFile.values()];
                    if (candidates.length === 1) {
                        importFrom(candidates[0], name);
                    } else if (candidates.length > 1) {
                        error(`${nodeId}: "${name}" matches ${candidates.join(', ')}; add the intended one to "uses".`);
                    }
                }
            }
        }

        const mergedImports = [...mergeTsImports(external), ...mergeTsImports(crossModule)];
        const primaryFolder = [...(sourceFoldersByFile.get(outFilePath) ?? [''])].sort()[0] ?? '';
        const headerSection = [
            GENERATED_SLASH_HEADER,
            `// Source: slate/nodes/${primaryFolder}${primaryFolder ? '/' : ''}`,
        ].join('\n');

        const sections = [headerSection, ...(mergedImports.length ? [mergedImports.join('\n')] : [])];

        const neededFromPrelude = new Set<string>();
        for (const [otherId, otherNode] of valid) {
            const otherFile = otherNode.classOwner ? fileForNode.get(otherNode.classOwner) : fileForNode.get(otherId);
            if (otherFile !== outFilePath && otherNode.uses.some(u => fileForNode.get(u) === outFilePath && valid.get(u)?.kind === 'prelude')) {
                for (const u of otherNode.uses) {
                    if (fileForNode.get(u) === outFilePath && valid.get(u)?.kind === 'prelude') {
                        const pSet = preludeNames.get(u);
                        if (pSet) pSet.forEach(n => neededFromPrelude.add(n));
                    }
                }
            }
        }

        const blocks = members.map(([nodeId, node]) => {
            if (node.kind === 'class') {
                const ownedMethods = ownedMethodsByOwner.get(nodeId) ?? [];
                let frameLines = node.code;
                if (node.extra?.exported !== false || definitions.get(node.name)?.length === 1) {
                    frameLines = ensureExportedDeclaration(frameLines, isDefaultExportNode(node));
                }
                const assembled = assembleTsClassLines(
                    frameLines,
                    ownedMethods.map(([methodId, methodNode]) => ({ id: methodId, node: methodNode })),
                    { includeSlateComments: true },
                );
                return [
                    `// slate: nodes/${nodeId}`,
                    ...commentLines('intent', node.intent),
                    ...commentLines('contract', node.contract),
                    ...assembled,
                ].join('\n');
            }
            let codeLinesOut = node.code;
            if ((!node.kind || node.kind === 'type') && (node.extra?.exported !== false || definitions.get(node.name)?.length === 1)) {
                codeLinesOut = ensureExportedDeclaration(node.code, isDefaultExportNode(node));
            } else if (node.kind === 'prelude' && neededFromPrelude.size > 0) {
                codeLinesOut = ensureExportedDeclaration(node.code);
            }
            return [
                `// slate: ${node.extra?.flow ? 'flows' : 'nodes'}/${nodeId}`,
                ...commentLines('intent', node.intent),
                ...commentLines('contract', node.contract),
                ...codeLinesOut,
            ].join('\n');
        });

        files.set(outFilePath, `${[sections.join('\n\n'), ...blocks].join('\n\n')}\n`);
    }

    const visiting: string[] = [];
    const done = new Set<string>();
    const reported = new Set<string>();
    const visit = (filePath: string) => {
        if (done.has(filePath)) return;
        const at = visiting.indexOf(filePath);
        if (at >= 0) {
            const cycle = [...visiting.slice(at), filePath].join(' → ');
            if (!reported.has(cycle)) diagnostics.push({ severity: 'warning', message: `Import cycle: ${cycle}.` });
            reported.add(cycle);
            return;
        }
        visiting.push(filePath);
        for (const next of [...(moduleEdges.get(filePath) ?? [])].sort()) visit(next);
        visiting.pop();
        done.add(filePath);
    };
    [...fileMembers.keys()].sort().forEach(visit);

    return {
        files: new Map([...files].sort(([left], [right]) => left.localeCompare(right))),
        diagnostics,
    };
}
