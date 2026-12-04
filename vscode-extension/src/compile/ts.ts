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
import type { SlateConfig, SlateNode } from '../slate_folder';
import {
    checkTsNodeCode,
    parseTsModule,
    scriptKindForPath,
    splitTsImport,
    tsIdentifierNames,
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

function ensureExportedDeclaration(lines: string[]): string[] {
    if (lines.length === 0) return lines;
    const result = [...lines];
    for (let i = 0; i < result.length; i++) {
        const trimmed = result[i].trimStart();
        if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*') || trimmed.startsWith('@')) {
            continue;
        }
        if (trimmed.startsWith('export ')) break;
        if (/^(async\s+)?function\s+|^(const|let|var|class|interface|type|enum)\s+/.test(trimmed)) {
            const indent = result[i].match(/^[ \t]*/)?.[0] ?? '';
            result[i] = `${indent}export ${trimmed}`;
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

    return orderedEntries.map(entry => {
        if (entry.kind === 'raw') return entry.line;
        const group = namedByMod.get(entry.module)!;
        const modSpec = entry.isType ? entry.module.slice('type:'.length) : entry.module;
        return `import ${entry.isType ? 'type ' : ''}{ ${group.specs.join(', ')} } from "${modSpec}";`;
    });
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
    bound: Set<string>;
};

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

function collectImportBindings(stmt: ts.ImportDeclaration, bound: Set<string>, sf: ts.SourceFile): void {
    const parsed = splitTsImport(stmt.getText(sf));
    if (parsed.length > 0) {
        for (const item of parsed) {
            if (item.binding) bound.add(item.binding);
        }
        return;
    }
    const clause = stmt.importClause;
    if (!clause) return;
    if (clause.name) bound.add(clause.name.text);
    if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
            bound.add(clause.namedBindings.name.text);
        } else if (ts.isNamedImports(clause.namedBindings)) {
            for (const el of clause.namedBindings.elements) {
                bound.add(el.name.text);
            }
        }
    }
}

function collectDirectLexicalBindings(
    statements: readonly ts.Statement[],
    bound: Set<string>,
    sf: ts.SourceFile,
): void {
    const visitStmt = (stmt: ts.Statement): void => {
        if (ts.isLabeledStatement(stmt)) {
            visitStmt(stmt.statement);
            return;
        }
        if (ts.isVariableStatement(stmt)) {
            for (const decl of stmt.declarationList.declarations) {
                collectBindingNames(decl.name, bound);
            }
            return;
        }
        if (
            (ts.isFunctionDeclaration(stmt) ||
                ts.isClassDeclaration(stmt) ||
                ts.isInterfaceDeclaration(stmt) ||
                ts.isTypeAliasDeclaration(stmt) ||
                ts.isEnumDeclaration(stmt)) &&
            stmt.name
        ) {
            bound.add(stmt.name.text);
            return;
        }
        if (ts.isModuleDeclaration(stmt) && ts.isIdentifier(stmt.name)) {
            bound.add(stmt.name.text);
            return;
        }
        if (ts.isImportDeclaration(stmt)) {
            collectImportBindings(stmt, bound, sf);
            return;
        }
        if (ts.isImportEqualsDeclaration(stmt)) {
            bound.add(stmt.name.text);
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
export function tsFreeIdentifierNames(source: string, documentPath = '<memory>'): Set<string> {
    const free = new Set<string>();
    const sf = ts.createSourceFile(
        documentPath,
        source,
        ts.ScriptTarget.Latest,
        true,
        scriptKindForPath(documentPath, source),
    );

    const isBound = (name: string, scopes: TsLexicalScope[]): boolean =>
        scopes.some(scope => scope.bound.has(name));

    const visitDecorators = (node: ts.Node, scopes: TsLexicalScope[]): void => {
        if (!ts.canHaveDecorators(node)) return;
        const decorators = ts.getDecorators(node);
        if (!decorators) return;
        for (const dec of decorators) visit(dec, scopes);
    };

    const visitBindingPatternExpressions = (nameNode: ts.BindingName, scopes: TsLexicalScope[]): void => {
        if (ts.isIdentifier(nameNode)) return;
        if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
            for (const el of nameNode.elements) {
                if (!ts.isBindingElement(el)) continue;
                if (el.propertyName && ts.isComputedPropertyName(el.propertyName)) {
                    visit(el.propertyName.expression, scopes);
                }
                visitBindingPatternExpressions(el.name, scopes);
                if (el.initializer) visit(el.initializer, scopes);
            }
        }
    };

    const visitTypeParameters = (
        typeParams: ts.NodeArray<ts.TypeParameterDeclaration> | undefined,
        scopes: TsLexicalScope[],
    ): TsLexicalScope[] => {
        if (!typeParams || typeParams.length === 0) return scopes;
        const tpScope: TsLexicalScope = { bound: new Set(typeParams.map(tp => tp.name.text)) };
        const tpScopes = [...scopes, tpScope];
        for (const tp of typeParams) {
            if (tp.constraint) visit(tp.constraint, tpScopes);
            if (tp.default) visit(tp.default, tpScopes);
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
            if (param.type) visit(param.type, typeScopes);
            collectBindingNames(param.name, paramScope.bound);
            visitBindingPatternExpressions(param.name, paramScopes);
            if (param.initializer) visit(param.initializer, paramScopes);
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
            visit(node.name.expression, scopes);
        }
        const typeScopes = visitTypeParameters(node.typeParameters, scopes);
        const fnScope: TsLexicalScope = { bound: new Set() };
        if ((ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)) && node.name) {
            fnScope.bound.add(node.name.text);
        }
        const fnScopes = visitParameters(node.parameters, typeScopes, fnScope, scopes);
        if (node.type) visit(node.type, fnScopes);
        if (node.body) {
            if (ts.isBlock(node.body)) {
                collectVarBindings(node.body, fnScope.bound);
            }
            visit(node.body, fnScopes);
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
            visit(node.name.expression, scopes);
        }
        const typeScopes = visitTypeParameters(node.typeParameters, scopes);
        const sigScope: TsLexicalScope = { bound: new Set() };
        const sigScopes = visitParameters(node.parameters, typeScopes, sigScope, scopes);
        if (node.type) visit(node.type, sigScopes);
    };

    const visitVariableDeclarationList = (
        declList: ts.VariableDeclarationList,
        targetScope: TsLexicalScope | null,
        scopes: TsLexicalScope[],
    ): void => {
        if (targetScope && (declList.flags & ts.NodeFlags.BlockScoped) !== 0) {
            for (const decl of declList.declarations) {
                collectBindingNames(decl.name, targetScope.bound);
            }
        }
        for (const decl of declList.declarations) {
            if (decl.type) visit(decl.type, scopes);
            visitBindingPatternExpressions(decl.name, scopes);
            if (decl.initializer) visit(decl.initializer, scopes);
        }
    };

    const visit = (node: ts.Node, scopes: TsLexicalScope[]): void => {
        if (ts.isIdentifier(node)) {
            if (!isBound(node.text, scopes)) free.add(node.text);
            return;
        }
        if (ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node) || ts.isMetaProperty(node) || ts.isBreakOrContinueStatement(node) || ts.isJsxClosingElement(node)) {
            return;
        }
        if (ts.isExportDeclaration(node)) {
            if (!node.moduleSpecifier && node.exportClause && ts.isNamedExports(node.exportClause)) {
                for (const el of node.exportClause.elements) {
                    visit(el.propertyName ?? el.name, scopes);
                }
            }
            return;
        }
        if (ts.isPropertyAccessExpression(node)) {
            visit(node.expression, scopes);
            return;
        }
        if (ts.isQualifiedName(node)) {
            visit(node.left, scopes);
            return;
        }
        if (ts.isShorthandPropertyAssignment(node)) {
            visit(node.name, scopes);
            if (node.objectAssignmentInitializer) visit(node.objectAssignmentInitializer, scopes);
            return;
        }
        if (ts.isPropertyAssignment(node)) {
            if (ts.isComputedPropertyName(node.name)) visit(node.name.expression, scopes);
            visit(node.initializer, scopes);
            return;
        }
        if (ts.isPropertyDeclaration(node)) {
            visitDecorators(node, scopes);
            if (ts.isComputedPropertyName(node.name)) visit(node.name.expression, scopes);
            if (node.type) visit(node.type, scopes);
            if (node.initializer) visit(node.initializer, scopes);
            return;
        }
        if (ts.isPropertySignature(node)) {
            if (ts.isComputedPropertyName(node.name)) visit(node.name.expression, scopes);
            if (node.type) visit(node.type, scopes);
            return;
        }
        if (ts.isEnumDeclaration(node)) {
            visitDecorators(node, scopes);
            for (const member of node.members) {
                if (ts.isComputedPropertyName(member.name)) visit(member.name.expression, scopes);
                if (member.initializer) visit(member.initializer, scopes);
            }
            return;
        }
        if (ts.isEnumMember(node)) {
            if (ts.isComputedPropertyName(node.name)) visit(node.name.expression, scopes);
            if (node.initializer) visit(node.initializer, scopes);
            return;
        }
        if (ts.isNamedTupleMember(node)) {
            visit(node.type, scopes);
            return;
        }
        if (ts.isLabeledStatement(node)) {
            visit(node.statement, scopes);
            return;
        }
        if (ts.isJsxAttribute(node)) {
            if (node.initializer) visit(node.initializer, scopes);
            return;
        }
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
            if (ts.isIdentifier(node.tagName)) {
                if (!/^[a-z]/.test(node.tagName.text)) visit(node.tagName, scopes);
            } else if (ts.isPropertyAccessExpression(node.tagName)) {
                visit(node.tagName, scopes);
            }
            if (node.typeArguments) {
                for (const ta of node.typeArguments) visit(ta, scopes);
            }
            visit(node.attributes, scopes);
            return;
        }
        if (ts.isImportTypeNode(node)) {
            if (node.typeArguments) {
                for (const ta of node.typeArguments) visit(ta, scopes);
            }
            return;
        }
        if (ts.isTypePredicateNode(node)) {
            if (node.type) visit(node.type, scopes);
            return;
        }
        if (ts.isInferTypeNode(node)) {
            if (node.typeParameter.constraint) visit(node.typeParameter.constraint, scopes);
            return;
        }
        if (ts.isConditionalTypeNode(node)) {
            visit(node.checkType, scopes);
            visit(node.extendsType, scopes);
            const inferScope: TsLexicalScope = { bound: new Set() };
            collectInferTypeNames(node.extendsType, inferScope.bound);
            visit(node.trueType, inferScope.bound.size > 0 ? [...scopes, inferScope] : scopes);
            visit(node.falseType, scopes);
            return;
        }
        if (ts.isMappedTypeNode(node)) {
            if (node.typeParameter.constraint) visit(node.typeParameter.constraint, scopes);
            if (node.typeParameter.default) visit(node.typeParameter.default, scopes);
            const mappedScope: TsLexicalScope = { bound: new Set([node.typeParameter.name.text]) };
            const mappedScopes = [...scopes, mappedScope];
            if (node.nameType) visit(node.nameType, mappedScopes);
            if (node.type) visit(node.type, mappedScopes);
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
        if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
            visitDecorators(node, scopes);
            const typeScopes = visitTypeParameters(node.typeParameters, scopes);
            if (node.heritageClauses) {
                for (const hc of node.heritageClauses) visit(hc, typeScopes);
            }
            const classScope: TsLexicalScope = { bound: new Set() };
            if (ts.isClassExpression(node) && node.name) classScope.bound.add(node.name.text);
            const classScopes = [...typeScopes, classScope];
            for (const member of node.members) visit(member, classScopes);
            return;
        }
        if (ts.isClassStaticBlockDeclaration(node)) {
            const staticScope: TsLexicalScope = { bound: new Set() };
            collectVarBindings(node.body, staticScope.bound);
            visit(node.body, [...scopes, staticScope]);
            return;
        }
        if (ts.isInterfaceDeclaration(node)) {
            const typeScopes = visitTypeParameters(node.typeParameters, scopes);
            if (node.heritageClauses) {
                for (const hc of node.heritageClauses) visit(hc, typeScopes);
            }
            for (const member of node.members) visit(member, typeScopes);
            return;
        }
        if (ts.isTypeAliasDeclaration(node)) {
            const typeScopes = visitTypeParameters(node.typeParameters, scopes);
            visit(node.type, typeScopes);
            return;
        }
        if (ts.isBlock(node)) {
            const blockScope: TsLexicalScope = { bound: new Set() };
            collectDirectLexicalBindings(node.statements, blockScope.bound, sf);
            const blockScopes = [...scopes, blockScope];
            for (const stmt of node.statements) visit(stmt, blockScopes);
            return;
        }
        if (ts.isCaseBlock(node)) {
            const caseScope: TsLexicalScope = { bound: new Set() };
            for (const clause of node.clauses) {
                collectDirectLexicalBindings(clause.statements, caseScope.bound, sf);
            }
            const caseScopes = [...scopes, caseScope];
            for (const clause of node.clauses) visit(clause, caseScopes);
            return;
        }
        if (ts.isModuleDeclaration(node)) {
            if (node.body) visit(node.body, scopes);
            return;
        }
        if (ts.isModuleBlock(node)) {
            const modScope: TsLexicalScope = { bound: new Set() };
            for (const stmt of node.statements) {
                if (!isVarScopeBoundary(stmt)) collectVarBindings(stmt, modScope.bound);
            }
            collectDirectLexicalBindings(node.statements, modScope.bound, sf);
            const modScopes = [...scopes, modScope];
            for (const stmt of node.statements) visit(stmt, modScopes);
            return;
        }
        if (ts.isForStatement(node)) {
            const forScope: TsLexicalScope = { bound: new Set() };
            const forScopes = [...scopes, forScope];
            if (node.initializer) {
                if (ts.isVariableDeclarationList(node.initializer)) {
                    visitVariableDeclarationList(node.initializer, forScope, forScopes);
                } else {
                    visit(node.initializer, scopes);
                }
            }
            if (node.condition) visit(node.condition, forScopes);
            if (node.incrementor) visit(node.incrementor, forScopes);
            visit(node.statement, forScopes);
            return;
        }
        if (ts.isForInStatement(node) || ts.isForOfStatement(node)) {
            const forScope: TsLexicalScope = { bound: new Set() };
            const forScopes = [...scopes, forScope];
            if (ts.isVariableDeclarationList(node.initializer)) {
                visitVariableDeclarationList(node.initializer, forScope, forScopes);
            } else {
                visit(node.initializer, scopes);
            }
            visit(node.expression, forScopes);
            visit(node.statement, forScopes);
            return;
        }
        if (ts.isCatchClause(node)) {
            const catchScope: TsLexicalScope = { bound: new Set() };
            const catchScopes = [...scopes, catchScope];
            if (node.variableDeclaration) {
                if (node.variableDeclaration.type) visit(node.variableDeclaration.type, scopes);
                collectBindingNames(node.variableDeclaration.name, catchScope.bound);
                visitBindingPatternExpressions(node.variableDeclaration.name, catchScopes);
            }
            visit(node.block, catchScopes);
            return;
        }
        if (ts.isVariableDeclarationList(node)) {
            visitVariableDeclarationList(node, null, scopes);
            return;
        }
        ts.forEachChild(node, child => visit(child, scopes));
    };

    const moduleScope: TsLexicalScope = { bound: new Set() };
    for (const stmt of sf.statements) {
        if (!isVarScopeBoundary(stmt)) collectVarBindings(stmt, moduleScope.bound);
    }
    collectDirectLexicalBindings(sf.statements, moduleScope.bound, sf);
    const rootScopes = [moduleScope];
    for (const stmt of sf.statements) visit(stmt, rootScopes);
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

                const thenCall = `${thenSig.name}(${buildPositionalArgs(thenSig, id).join(', ')})`;
                const elseCall = elseSig ? `${elseSig.name}(${buildPositionalArgs(elseSig, id).join(', ')})` : null;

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
                const bodyCall = `${bodySig.name}(${buildPositionalArgs(bodySig, id, overrides).join(', ')})`;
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

                const bodyCall = `${bodySig.name}(${buildPositionalArgs(bodySig, id, overrides).join(', ')})`;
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
        const call = `${resolved?.isClass ? 'new ' : ''}${signature.name}(${args.join(', ')})`;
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

    const code = [`export function ${flow.name}(${parameters})${returns} {`, ...body, `}`];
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
        const parsed = parseTsModule(`${node.code.join('\n')}\n`, `${nodeId}${ext}`, nodeId);
        if (!parsed.valid) {
            error(`${nodeId}: code is not valid TypeScript/JavaScript.`);
            continue;
        }
        valid.set(nodeId, node);
    }

    if (options?.checkJpl60) {
        for (const [nodeId, node] of valid) {
            if (node.kind) continue;
            const jpl = checkTsNodeCode(node.code, node.name, {
                language: node.language ?? config.language,
                contract: node.contract,
            });
            for (const diag of jpl.diagnostics) {
                diagnostics.push({ severity: 'warning', message: `${nodeId}: ${diag.message}` });
            }
        }
    }

    const folders = [...new Set([...valid.keys()].map(folderOf))].sort();
    const rootModule = projectModuleName(config.name);
    if (folders.includes('') && folders.includes(rootModule)) {
        error(`Folder ${rootModule}/ collides with the module for root-level nodes.`);
    }
    const hasChildren = (folder: string) => folders.some(other => other !== folder && other.startsWith(`${folder}/`));

    const folderPathMap = new Map<string, string>();
    for (const folder of folders) {
        const implicitMembers = [...valid].filter(
            ([nodeId, n]) => folderOf(nodeId) === folder && !(typeof n.extra?.modulePath === 'string' && n.extra.modulePath.trim()),
        );
        const membersForExt = implicitMembers.length > 0
            ? implicitMembers
            : [...valid].filter(([nodeId]) => folderOf(nodeId) === folder);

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

    for (const [nodeId, node] of valid) {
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
    const definitions = new Map<string, string[]>();
    for (const [nodeId, node] of valid) {
        if (node.kind === 'prelude') {
            preludeNames.set(nodeId, tsTopLevelBindings(node.code.join('\n'), fileForNode.get(nodeId) ?? modulePath(folderOf(nodeId))));
        } else if (!node.kind) {
            definitions.set(node.name, [...(definitions.get(node.name) ?? []), nodeId]);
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
            } else if (!node.kind) {
                localNames.add(node.name);
            }
        }

        const external: string[] = [];
        const crossModule: string[] = [];
        const origins = new Map<string, string>();
        const bind = (name: string, origin: string, nodeId: string) => {
            const previous = origins.get(name);
            if (previous && previous !== origin) {
                error(`${outFilePath}: name collision on "${name}" (${previous} vs ${origin}, in ${nodeId}).`);
            } else {
                origins.set(name, origin);
            }
        };

        for (const [nodeId, node] of members) {
            if (!node.kind) bind(node.name, `node ${nodeId}`, nodeId);
        }

        for (const [nodeId, node] of members) {
            const names = tsFreeIdentifierNames(node.code.join('\n'), outFilePath);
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
                    bind(item.binding, `"${item.line}"`, nodeId);
                }
            }

            const importFrom = (targetNodeId: string, name: string) => {
                const targetFile = fileForNode.get(targetNodeId);
                if (!targetFile || targetFile === outFilePath) return;
                const relSpec = relativeModuleSpecifier(outFilePath, targetFile);
                const targetNode = valid.get(targetNodeId);
                const line = targetNode && isDefaultExportNode(targetNode)
                    ? `import ${name} from "${relSpec}";`
                    : `import { ${name} } from "${relSpec}";`;
                crossModule.push(line);
                own.add(name);
                bind(name, `"${line}"`, nodeId);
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
                            bind(item.binding, `"${externalLib}"`, nodeId);
                        }
                        continue;
                    }
                }
                const used = valid.get(target);
                if (!used) {
                    error(`${nodeId} uses ${target}, which ${nodes.has(target) ? 'did not compile' : 'does not exist'}.`);
                    continue;
                }
                if (fileForNode.get(target) === outFilePath) continue;
                if (used.kind === 'prelude') {
                    [...preludeNames.get(target)!]
                        .filter(name => names.has(name))
                        .forEach(name => importFrom(target, name));
                } else if (!used.kind && names.has(used.name)) {
                    importFrom(target, used.name);
                }
            }

            for (const name of names) {
                if (name === node.name || own.has(name) || localNames.has(name)) continue;
                const candidates = (definitions.get(name) ?? []).filter(candidate => fileForNode.get(candidate) !== outFilePath);
                if (candidates.length === 1) {
                    importFrom(candidates[0], name);
                } else if (candidates.length > 1) {
                    error(`${nodeId}: "${name}" matches ${candidates.join(', ')}; add the intended one to "uses".`);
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
            if (fileForNode.get(otherId) !== outFilePath && otherNode.uses.some(u => fileForNode.get(u) === outFilePath && valid.get(u)?.kind === 'prelude')) {
                for (const u of otherNode.uses) {
                    if (fileForNode.get(u) === outFilePath && valid.get(u)?.kind === 'prelude') {
                        const pSet = preludeNames.get(u);
                        if (pSet) pSet.forEach(n => neededFromPrelude.add(n));
                    }
                }
            }
        }

        const blocks = members.map(([nodeId, node]) => {
            let codeLinesOut = node.code;
            if (!node.kind && (node.extra?.exported !== false || definitions.get(node.name)?.length === 1)) {
                codeLinesOut = ensureExportedDeclaration(node.code);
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
