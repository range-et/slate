import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';

import { isPathInsideBase } from '../path_safety';

import type {
    ClassFrameField,
    ClassFrameMeta,
    HarnessDocument,
    ParsedUnit,
    ParseModuleResult,
    SourceProposal,
    UnitMetrics,
    UnitParam,
} from '../harness_protocol';
import {
    BaseLanguageAdapter,
    codeLines,
    codeText,
    findForbiddenDecoratorSegment,
    FORBIDDEN_DECORATOR_IDENTIFIERS,
    formatGeneratedHeaderForLanguage,
    isSlateGeneratedContent,
    SlateFormatError,
    type AdapterCapabilities,
    type BuildStubNodeOptions,
    type BuildStubNodeResult,
    type CandidateHoistResult,
    type CheckNodeCodeOptions,
    type ClassFrameOptions,
    type CreateStubOptions,
    type ForgeCandidateInput,
    type Jpl60CheckResult,
    type NodeDocumentRefContext,
    type SemanticCheckInput,
    type SemanticCheckResult,
    type SemanticDiagnostic,
    type SemanticProvider,
    type StubValidationResult,
} from '../language_types';
import type { SlateNode } from '../slate_model';
import {
    checkTsNodeCode,
    classifyTsDeclaration,
    containsJsxSyntax,
    createTsStub,
    extractTsMethodModifiers,
    findForbiddenSlateTsImports,
    findNestedTsDefinitions,
    hoistLeadingTsImports,
    parseTsMethodNode,
    parseTsModule,
    replaceTsUnit,
    scriptKindForPath,
    splitTsImport,
    tsIdentifierNames,
} from '../ts_adapter';

const ZERO_RANGE = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
const JPL60_MAX_LINES = 60;
const UNIT_CHECK_MAX_LINES = 180;
const VIRTUAL_ROOT = '/slate-virtual/';

export const TS_BATCH_FORGE_SYSTEM_PROMPT =
    'You are a constrained local TypeScript/JavaScript component forge engine. Follow JPL-60 rules strictly and provide a concise typed implementation and standalone test() unit check (no JSDoc, prose, or redefinition of dependencies already in scope).';

export const FORBIDDEN_CLASS_FRAME_TS_MODULES = new Set([
    'fs', 'promises', 'child_process', 'os', 'net', 'dgram', 'http', 'https', 'http2',
    'tls', 'dns', 'cluster', 'worker_threads', 'vm', 'v8', 'inspector', 'repl',
    'module', 'process', 'readline',
]);

const TS_CASE_METADATA_KEYS = new Set([
    'name',
    'id',
    'description',
    'error',
    'expectedError',
    'expected',
    'return',
    'output',
    'approx',
    'init',
]);

function cleanLines(text: string): string[] {
    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
    return lines;
}

/** True when a TS/JS owned-method node's leaf file ID matches `<name>__get` or `<name>__set` for that accessor kind. */
export function isValidTsAccessorLeafId(
    leafId: string,
    memberName: string,
    accessor: 'get' | 'set' | null,
): boolean {
    return (accessor === 'get' && leafId === `${memberName}__get`)
        || (accessor === 'set' && leafId === `${memberName}__set`);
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
    const forbiddenSegment = findForbiddenDecoratorSegment(calleeParts);
    if (forbiddenSegment) {
        const kind = FORBIDDEN_DECORATOR_IDENTIFIERS.has(forbiddenSegment) ? 'builtin/runtime' : 'dunder';
        return `Forbidden ${kind} identifier "${forbiddenSegment}" in class frame decorator "${dec.getText(sf)}".`;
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

export function extractTsClassFrameMetadata(
    code: string | readonly string[],
    language: 'typescript' | 'javascript' = 'typescript',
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

export function tsClassFrameFromHeader(
    signature: string,
    intent: string,
    fields: readonly string[] = [],
    decorators: readonly string[] = [],
    contract = '',
    options?: ClassFrameOptions & { language?: 'typescript' | 'javascript' },
): SlateNode {
    const canonicalLang = options?.language === 'javascript' ? 'javascript' : 'typescript';
    const decoratorLines = decorators
        .map(d => d.replace(/\r\n?/g, '\n').trim())
        .filter(Boolean)
        .map(d => (d.startsWith('@') ? d : `@${d}`));
    for (const dec of decoratorLines) {
        if (/[\r\n]/.test(dec)) {
            throw new SlateFormatError(`Decorator "${dec}" must be single-line.`);
        }
    }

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
    const clsName = cls.name!.text;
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
        if (ts.isIndexSignatureDeclaration(member)) continue;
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

function tsExportKind(signature?: string | null): 'default' | 'named' | 'none' {
    const trimmed = (signature ?? '').trimStart();
    if (trimmed.startsWith('export default ')) return 'default';
    if (trimmed.startsWith('export ')) return 'named';
    return 'none';
}

function resolveTsLibDir(workspaceRoot?: string): string | null {
    const roots = [workspaceRoot, __dirname].filter((d): d is string => Boolean(d));
    for (const root of roots) {
        let dir = path.resolve(root);
        for (let i = 0; i < 6; i++) {
            const candidate = path.join(dir, 'node_modules', 'typescript', 'lib');
            if (fs.existsSync(path.join(candidate, 'lib.es2022.d.ts')) || fs.existsSync(path.join(candidate, 'lib.d.ts'))) {
                return candidate;
            }
            const parent = path.dirname(dir);
            if (parent === dir) break;
            dir = parent;
        }
    }
    try {
        const dir = path.dirname(require.resolve('typescript'));
        if (fs.existsSync(path.join(dir, 'lib.es2022.d.ts')) || fs.existsSync(path.join(dir, 'lib.d.ts'))) {
            return dir;
        }
    } catch {
        // Standalone bundle without node_modules/typescript on disk
    }
    return null;
}

export class TypeScriptSemanticProvider implements SemanticProvider {
    readonly name = 'typescript';

    async checkFiles(input: SemanticCheckInput): Promise<SemanticCheckResult> {
        const tsLibDir = resolveTsLibDir(input.workspaceRoot);
        const virtualMap = new Map<string, string>();
        const entryPaths: string[] = [];
        for (const [rawRel, content] of input.files) {
            const norm = rawRel.replace(/\\/g, '/').replace(/^\/+/, '');
            const fullVirtual = `${VIRTUAL_ROOT}${norm}`;
            virtualMap.set(fullVirtual, content);
            entryPaths.push(fullVirtual);
        }
        const roots = input.entryFiles?.length
            ? input.entryFiles.map(f => `${VIRTUAL_ROOT}${f.replace(/\\/g, '/').replace(/^\/+/, '')}`)
            : entryPaths;

        const userOpts = (input.compilerOptions as ts.CompilerOptions | undefined) ?? {};
        const compilerOptions: ts.CompilerOptions = {
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.ESNext,
            moduleResolution: ts.ModuleResolutionKind.Bundler,
            strict: true,
            noEmit: true,
            skipLibCheck: true,
            jsx: ts.JsxEmit.Preserve,
            ...userOpts,
            ...(userOpts.paths && !userOpts.baseUrl ? { baseUrl: VIRTUAL_ROOT } : {}),
        };

        const resolveLibPath = (fileName: string): string | null => {
            if (!tsLibDir) return null;
            const base = path.posix.basename(fileName.replace(/\\/g, '/'));
            if (!/^lib(?:\.[a-z0-9_.-]+)?\.d\.ts$/i.test(base)) return null;
            const diskCandidate = path.join(tsLibDir, base);
            return fs.existsSync(diskCandidate) ? diskCandidate : null;
        };

        let workspaceRealRoot: string | null = null;
        if (input.workspaceRoot) {
            try {
                workspaceRealRoot = fs.realpathSync(path.resolve(input.workspaceRoot));
            } catch {
                workspaceRealRoot = null;
            }
        }
        const tsLibDirNorm = tsLibDir ? path.resolve(tsLibDir) : null;
        const toWorkspaceDiskPath = (fileName: string): string | null => {
            if (!workspaceRealRoot) return null;
            const norm = fileName.replace(/\\/g, '/');
            let candidate: string | null = null;
            if (norm.startsWith(VIRTUAL_ROOT)) {
                const rel = norm.slice(VIRTUAL_ROOT.length);
                candidate = path.resolve(workspaceRealRoot, rel);
            } else if (path.isAbsolute(fileName)) {
                candidate = path.resolve(fileName);
            }
            if (!candidate || !isPathInsideBase(workspaceRealRoot, candidate, true)) {
                return null;
            }
            try {
                const realCandidate = fs.realpathSync(candidate);
                return isPathInsideBase(workspaceRealRoot, realCandidate, true) ? realCandidate : null;
            } catch {
                return null;
            }
        };
        const virtualDirs = new Set<string>([VIRTUAL_ROOT.replace(/\/$/, '')]);
        for (const vPath of virtualMap.keys()) {
            let dir = path.posix.dirname(vPath);
            while (dir && dir !== '/') {
                virtualDirs.add(dir);
                const parent = path.posix.dirname(dir);
                if (parent === dir) break;
                dir = parent;
            }
        }

        const defaultHost = ts.createCompilerHost(compilerOptions, true);
        const hostFileExists = (fileName: string): boolean => {
            const norm = fileName.replace(/\\/g, '/');
            if (virtualMap.has(norm)) return true;
            if (resolveLibPath(fileName) !== null) return true;
            const diskCandidate = toWorkspaceDiskPath(fileName);
            if (diskCandidate) {
                try {
                    if (fs.statSync(diskCandidate).isFile()) return true;
                } catch {
                    // ignore missing disk file
                }
            }
            return false;
        };
        const hostReadFile = (fileName: string): string | undefined => {
            const norm = fileName.replace(/\\/g, '/');
            if (virtualMap.has(norm)) return virtualMap.get(norm);
            const lib = resolveLibPath(fileName);
            if (lib) return fs.readFileSync(lib, 'utf8');
            const diskCandidate = toWorkspaceDiskPath(fileName);
            if (diskCandidate) {
                try {
                    if (fs.statSync(diskCandidate).isFile()) {
                        return fs.readFileSync(diskCandidate, 'utf8');
                    }
                } catch {
                    // ignore unreadable disk file
                }
            }
            return undefined;
        };
        const hostDirectoryExists = (dirName: string): boolean => {
            const norm = dirName.replace(/\\/g, '/').replace(/\/+$/, '');
            if (virtualDirs.has(norm)) return true;
            if (tsLibDirNorm && path.resolve(dirName) === tsLibDirNorm) return true;
            const diskCandidate = toWorkspaceDiskPath(dirName);
            if (diskCandidate) {
                try {
                    if (fs.statSync(diskCandidate).isDirectory()) return true;
                } catch {
                    // ignore missing directory
                }
            }
            return false;
        };
        const moduleResolutionHost: ts.ModuleResolutionHost = {
            fileExists: hostFileExists,
            readFile: hostReadFile,
            directoryExists: hostDirectoryExists,
            getCurrentDirectory: () => VIRTUAL_ROOT.replace(/\/$/, ''),
            getDirectories: dirName => {
                const diskCandidate = toWorkspaceDiskPath(dirName);
                if (diskCandidate) {
                    try {
                        return fs.readdirSync(diskCandidate, { withFileTypes: true })
                            .filter(entry => entry.isDirectory())
                            .map(entry => entry.name);
                    } catch {
                        return [];
                    }
                }
                return [];
            },
            realpath: p => {
                const norm = p.replace(/\\/g, '/');
                if (virtualMap.has(norm) || !workspaceRealRoot) return p;
                const realCandidate = toWorkspaceDiskPath(p);
                if (!realCandidate) return p;
                const rel = path.relative(workspaceRealRoot, realCandidate).replace(/\\/g, '/');
                return rel ? `${VIRTUAL_ROOT}${rel}` : VIRTUAL_ROOT.replace(/\/$/, '');
            },
        };

        const host: ts.CompilerHost = {
            ...defaultHost,
            getCurrentDirectory: () => VIRTUAL_ROOT.replace(/\/$/, ''),
            getDefaultLibFileName: opts => {
                const defName = ts.getDefaultLibFileName(opts);
                return tsLibDir ? path.join(tsLibDir, defName) : `${VIRTUAL_ROOT}__lib/${defName}`;
            },
            fileExists: hostFileExists,
            readFile: hostReadFile,
            directoryExists: hostDirectoryExists,
            getSourceFile: (fileName, languageVersion) => {
                const norm = fileName.replace(/\\/g, '/');
                if (virtualMap.has(norm)) {
                    const text = virtualMap.get(norm)!;
                    return ts.createSourceFile(norm, text, languageVersion, true, scriptKindForPath(norm, text));
                }
                const lib = resolveLibPath(fileName);
                if (lib) {
                    const text = fs.readFileSync(lib, 'utf8');
                    return ts.createSourceFile(fileName, text, languageVersion, true, ts.ScriptKind.TS);
                }
                const diskText = hostReadFile(fileName);
                if (diskText !== undefined) {
                    return ts.createSourceFile(norm, diskText, languageVersion, true, scriptKindForPath(norm, diskText));
                }
                return undefined;
            },
            resolveModuleNames: (moduleNames, containingFile) => moduleNames.map(spec =>
                ts.resolveModuleName(spec, containingFile, compilerOptions, moduleResolutionHost).resolvedModule,
            ),
        };

        const program = ts.createProgram(roots, compilerOptions, host);
        const allDiags = ts.getPreEmitDiagnostics(program);
        const diagnostics: SemanticDiagnostic[] = allDiags.map(diag => {
            const rawFile = diag.file?.fileName?.replace(/\\/g, '/') ?? '<module>';
            const file = rawFile.startsWith(VIRTUAL_ROOT) ? rawFile.slice(VIRTUAL_ROOT.length) : rawFile;
            let line = 1;
            let character = 1;
            if (diag.file && diag.start !== undefined) {
                const pos = diag.file.getLineAndCharacterOfPosition(diag.start);
                line = pos.line + 1;
                character = pos.character + 1;
            }
            const severity: SemanticDiagnostic['severity'] =
                diag.category === ts.DiagnosticCategory.Error ? 'error'
                    : diag.category === ts.DiagnosticCategory.Warning ? 'warning'
                    : 'info';
            return {
                file,
                line,
                character,
                severity,
                code: `TS${diag.code}`,
                message: ts.flattenDiagnosticMessageText(diag.messageText, '\n'),
                source: 'typescript',
            };
        });

        return {
            available: true,
            provider: this.name,
            diagnostics,
        };
    }
}

export class TypeScriptLanguageAdapter extends BaseLanguageAdapter {
    readonly language: 'typescript' | 'javascript';
    readonly displayName: string;
    readonly defaultExtension: string;
    readonly lineCommentPrefix = '//';
    readonly identifierPattern = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
    readonly constructorLeafName = 'constructor';
    readonly capabilities: AdapterCapabilities;
    private readonly _forgeLanguageLabel: string;
    private readonly _forgeCodeFenceTag: string;

    private readonly semanticProvider = new TypeScriptSemanticProvider();

    constructor(language: 'typescript' | 'javascript' = 'typescript') {
        super();
        this.language = language;
        this.displayName = language === 'javascript' ? 'JavaScript' : 'TypeScript';
        this.defaultExtension = language === 'javascript' ? '.js' : '.ts';
        this._forgeLanguageLabel = this.displayName;
        this._forgeCodeFenceTag = language === 'javascript' ? 'js' : 'ts';
        this.capabilities = {
            classFrames: true,
            typeNodes: language === 'typescript',
            ownedMethods: true,
            stubs: true,
            forge: true,
            lspSemantic: true,
            mutationTesting: false,
        };
    }

    override get forgeSystemPrompt(): string { return TS_BATCH_FORGE_SYSTEM_PROMPT; }
    override get forgeLanguageLabel(): string { return this._forgeLanguageLabel; }
    override get forgeCodeFenceTag(): string { return this._forgeCodeFenceTag; }

    parseModule(source: string, documentPath = '<memory>.tsx', nodeId?: string): ParseModuleResult {
        return parseTsModule(source, documentPath, nodeId);
    }

    override documentPathForNode(node: SlateNode, nodeId: string): string {
        const ext = typeof node.extra?.extension === 'string' && node.extra.extension
            ? node.extra.extension
            : this.defaultExtension;
        if (typeof node.extra?.modulePath === 'string' && node.extra.modulePath) {
            return node.extra.modulePath;
        }
        return `${nodeId}${ext}`;
    }

    override parseNode(node: SlateNode, relativePath: string, nodeId: string, code: string): ParseModuleResult {
        const docPath = this.documentPathForNode(node, nodeId);
        void relativePath;
        return node.classOwner
            ? parseTsMethodNode(code, docPath, nodeId)
            : parseTsModule(code, docPath, nodeId);
    }

    replaceUnit(params: Record<string, unknown>): SourceProposal {
        return replaceTsUnit(params);
    }

    createStub(
        name: string,
        params: ReadonlyArray<UnitParam | { name: string; annotation?: string | null; default?: string | null; kind?: UnitParam['kind'] }>,
        returnType: string | null,
        kind: 'function' | 'arrow' | 'method' | 'class' | 'component' | 'operator' = 'function',
        options?: CreateStubOptions,
    ): string {
        return createTsStub(name, params, returnType, kind, { ...options, language: this.language });
    }

    checkNodeCode(
        code: string | readonly string[],
        expectedName: string,
        options?: CheckNodeCodeOptions,
    ): Jpl60CheckResult {
        return checkTsNodeCode(code, expectedName, {
            language: this.language,
            ...options,
        });
    }

    override validateEditedNodeCode(
        node: SlateNode,
        nodeId: string,
        code: string,
        options?: { enforceJpl60?: boolean },
    ): Jpl60CheckResult {
        const ext = typeof node.extra?.extension === 'string' ? node.extra.extension : this.defaultExtension;
        const lines = codeLines(code);
        if (node.kind === 'prelude' || node.kind === 'epilogue') {
            const parsed = parseTsModule(`${lines.join('\n')}\n`, `${nodeId}${ext}`, nodeId);
            if (!parsed.valid) throw new SlateFormatError('code is not valid TypeScript/JavaScript');
            return { valid: true, lineCount: lines.length, executableLines: lines.length, diagnostics: [] };
        }
        if (node.kind === 'class') {
            const parsed = parseTsModule(`${lines.join('\n')}\n`, `${nodeId}${ext}`, nodeId);
            if (!parsed.valid) throw new SlateFormatError('code is not valid TypeScript/JavaScript');
            const topLevel = parsed.units.filter(u => u.parentId === null);
            const declKind = classifyTsDeclaration(code, `${nodeId}${ext}`);
            if (topLevel.length !== 1 || topLevel[0].name !== node.name || declKind !== 'class') {
                throw new SlateFormatError(`class frame "${node.name}" must contain a class definition named "${node.name}".`);
            }
            if (this.extractClassFrameMetadata(code).hasMethods) {
                throw new SlateFormatError(`Class frame "${node.name}" cannot contain method definitions; define methods as owned nodes instead.`);
            }
            return { valid: true, lineCount: lines.length, executableLines: lines.length, diagnostics: [] };
        }
        if (node.kind === 'type') {
            const parsed = parseTsModule(`${lines.join('\n')}\n`, `${nodeId}${ext}`, nodeId);
            if (!parsed.valid) throw new SlateFormatError('code is not valid TypeScript/JavaScript');
            const topLevel = parsed.units.filter(u => u.parentId === null);
            const declKind = classifyTsDeclaration(code, `${nodeId}${ext}`);
            if (topLevel.length !== 1 || topLevel[0].name !== node.name || (declKind !== 'interface' && declKind !== 'type')) {
                throw new SlateFormatError(`type node "${node.name}" must contain a single interface or type alias named "${node.name}".`);
            }
            return { valid: true, lineCount: lines.length, executableLines: lines.length, diagnostics: [] };
        }
        const result = checkTsNodeCode(code, node.name, {
            contract: options?.enforceJpl60 ? node.contract : undefined,
            enforceJpl60: false,
            language: this.language,
            isMethod: Boolean(node.classOwner),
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

    override validateNodeDecorators(code: string, options?: { isMethod?: boolean; extension?: string }): string[] {
        const ext = options?.extension ?? this.defaultExtension;
        const raw = `${codeLines(code).join('\n')}\n`;
        const wrapped = options?.isMethod ? `class __SlateDecoratorCheck__ {\n${raw}\n}\n` : raw;
        const scriptKind = ext.endsWith('tsx') ? ts.ScriptKind.TSX
            : ext.endsWith('jsx') ? ts.ScriptKind.JSX
            : this.language === 'javascript' ? ts.ScriptKind.JS : ts.ScriptKind.TS;
        const sf = ts.createSourceFile(`<decorators>${ext}`, wrapped, ts.ScriptTarget.Latest, true, scriptKind);
        const errors: string[] = [];
        const checkArgNode = (argNode: ts.Node, decText: string): void => {
            if (ts.isArrowFunction(argNode) || ts.isFunctionExpression(argNode)) {
                errors.push(`Forbidden function expression in decorator arguments: "${decText}".`);
                return;
            }
            if (argNode.kind === ts.SyntaxKind.ImportKeyword) {
                errors.push(`Forbidden dynamic import() in decorator arguments: "${decText}".`);
                return;
            }
            if (ts.isIdentifier(argNode) || ts.isPrivateIdentifier(argNode)) {
                const forbidden = findForbiddenDecoratorSegment([argNode.text]);
                if (forbidden) {
                    const kind = FORBIDDEN_DECORATOR_IDENTIFIERS.has(forbidden) ? 'builtin/runtime' : 'dunder';
                    errors.push(`Forbidden ${kind} identifier "${forbidden}" in decorator arguments: "${decText}".`);
                }
            }
            ts.forEachChild(argNode, child => checkArgNode(child, decText));
        };
        const visit = (n: ts.Node): void => {
            if (ts.isDecorator(n)) {
                const decText = n.getText(sf);
                const expr = n.expression;
                const calleeParts = ts.isCallExpression(expr)
                    ? tsDottedIdentifierParts(expr.expression)
                    : tsDottedIdentifierParts(expr);
                if (!calleeParts || calleeParts.length === 0) {
                    errors.push(`Arbitrary expressions are refused in decorators: "${decText}".`);
                } else {
                    const forbidden = findForbiddenDecoratorSegment(calleeParts);
                    if (forbidden) {
                        const kind = FORBIDDEN_DECORATOR_IDENTIFIERS.has(forbidden) ? 'builtin/runtime' : 'dunder';
                        errors.push(`Forbidden ${kind} identifier "${forbidden}" in decorator: "${decText}".`);
                    }
                    if (ts.isCallExpression(expr)) {
                        for (const arg of expr.arguments) {
                            checkArgNode(arg, decText);
                        }
                    }
                }
            }
            ts.forEachChild(n, visit);
        };
        visit(sf);
        return errors;
    }

    override signatureToStubSource(rawSignature: string): string {
        let cleanHeader = rawSignature.trim().replace(/;\s*$/, '').trim();
        if (cleanHeader.endsWith('{') && !cleanHeader.endsWith('{}')) {
            cleanHeader = cleanHeader.slice(0, -1).trimEnd();
        } else if (/\{\s*\}$/.test(cleanHeader) && !/:\s*\{\s*\}$/.test(cleanHeader)) {
            cleanHeader = cleanHeader.replace(/\{\s*\}$/, '').trimEnd();
        }
        return `${cleanHeader} {\n    throw new Error("TODO");\n}`;
    }

    override buildContractDeclarationPattern(nodeName: string): RegExp {
        const escaped = nodeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`\\b(?:async\\s+)?function\\s+${escaped}\\s*\\(`, 'g');
    }

    override validateNodeAst(
        node: Partial<SlateNode> & { name?: string; kind?: string; code?: unknown[]; language?: string; classOwner?: string },
        relativePath: string,
    ): { valid: boolean; errors: string[]; warnings: string[]; unit: ParsedUnit | null } {
        const errors: string[] = [];
        const warnings: string[] = [];
        const rawLines = Array.isArray(node.code) ? node.code : [];
        const lines = rawLines.flatMap(line => String(line).split(/\r?\n/));
        const text = `${lines.join('\n')}\n`;
        const nodeName = typeof node.name === 'string' ? node.name : '';
        const tsDocPath = relativePath.replace(/\.json$/, this.defaultExtension);

        if (node.kind === 'prelude' || node.kind === 'epilogue') {
            const parsed = parseTsModule(text, tsDocPath);
            if (!parsed.valid) {
                errors.push(`${relativePath}: TypeScript/JavaScript syntax error in module ${node.kind}: ${parsed.diagnostics.map(d => d.message).join('; ')}`);
            }
            return { valid: errors.length === 0, errors, warnings, unit: null };
        }

        if (node.kind === 'type') {
            if (this.language === 'javascript') {
                errors.push(`${relativePath}: kind "type" is only supported for TypeScript interface or type alias nodes.`);
                return { valid: false, errors, warnings, unit: null };
            }
            const parsedType = parseTsModule(text, tsDocPath, nodeName);
            if (!parsedType.valid) {
                errors.push(`${relativePath}: TypeScript syntax error in type declaration "${nodeName}": ${parsedType.diagnostics.map(d => d.message).join('; ')}`);
                return { valid: false, errors, warnings, unit: null };
            }
            const topLevelType = parsedType.units.filter(u => u.parentId === null);
            const declKind = classifyTsDeclaration(text, tsDocPath);
            if (topLevelType.length !== 1 || topLevelType[0].name !== nodeName || (declKind !== 'interface' && declKind !== 'type')) {
                errors.push(`${relativePath}: type node "${nodeName}" must contain a single TypeScript interface or type alias named "${nodeName}".`);
                return { valid: false, errors, warnings, unit: null };
            }
            return { valid: true, errors, warnings, unit: topLevelType[0] };
        }

        if (node.kind === 'class') {
            const parsedClass = parseTsModule(text, tsDocPath, nodeName);
            if (!parsedClass.valid) {
                errors.push(`${relativePath}: TypeScript/JavaScript syntax error in class frame "${nodeName}": ${parsedClass.diagnostics.map(d => d.message).join('; ')}`);
                return { valid: false, errors, warnings, unit: null };
            }
            const topLevelClass = parsedClass.units.filter(u => u.parentId === null);
            const isValidTsClass = classifyTsDeclaration(text, tsDocPath) === 'class';
            if (topLevelClass.length !== 1 || topLevelClass[0].name !== nodeName || topLevelClass[0].kind !== 'class' || !isValidTsClass) {
                errors.push(`${relativePath}: class frame "${nodeName}" must contain exactly one class definition named "${nodeName}".`);
                return { valid: false, errors, warnings, unit: null };
            }
            const classMeta = extractTsClassFrameMetadata(lines, this.language);
            if (classMeta.hasMethods) {
                errors.push(`${relativePath}: [CLASS_FRAME_METHOD] Class frame "${nodeName}" cannot embed methods; define methods as owned nodes instead.`);
            }
            return { valid: errors.length === 0, errors, warnings, unit: topLevelClass[0] };
        }

        const isOwnedMethod = typeof node.classOwner === 'string' && node.classOwner.trim().length > 0;
        const parsed = isOwnedMethod
            ? parseTsMethodNode(text, tsDocPath, nodeName)
            : parseTsModule(text, tsDocPath, nodeName);

        if (!parsed.valid) {
            errors.push(`${relativePath}: TypeScript/JavaScript syntax error: ${parsed.diagnostics.map(d => d.message).join('; ')}`);
            return { valid: false, errors, warnings, unit: null };
        }

        const topLevel = parsed.units.filter(unit => unit.parentId === null);
        if (topLevel.length !== 1 || topLevel[0].name !== nodeName) {
            errors.push(`${relativePath}: code must contain exactly one definition named "${nodeName}" (found ${topLevel.length}: ${topLevel.map(u => u.name).join(', ') || 'none'})`);
            return { valid: false, errors, warnings, unit: null };
        }

        const definition = topLevel[0];
        if (definition.kind !== 'function' && !(isOwnedMethod && definition.kind === 'method')) {
            errors.push(`${relativePath}: atomic unit "${nodeName}" must be a function, but is "${definition.kind}"`);
        }

        if (this.language === 'typescript') {
            if (definition.params) {
                definition.params.forEach(param => {
                    if (!param.annotation || param.annotation.trim().length === 0) {
                        errors.push(`${relativePath}: [STRICT_TYPING] Parameter "${param.name}" in function "${nodeName}" is missing a type annotation`);
                    }
                });
            }

            const tsMethodMods = isOwnedMethod ? extractTsMethodModifiers(text, tsDocPath) : null;
            const exemptReturnType = Boolean(
                isOwnedMethod
                && (nodeName === 'constructor' || tsMethodMods?.isConstructor || tsMethodMods?.accessor === 'set'),
            );
            if (!exemptReturnType && (!definition.returnAnnotation || definition.returnAnnotation.trim().length === 0)) {
                errors.push(`${relativePath}: [STRICT_TYPING] Function "${nodeName}" is missing a return type annotation (-> ReturnType)`);
            }
        }

        if (lines.length > JPL60_MAX_LINES) {
            errors.push(`${relativePath}: [JPL-60] Function "${nodeName}" exceeds 60 total lines (${lines.length} lines > 60). Split or refactor into stubs and a flow.`);
        }

        const executable = lines.filter(line => {
            const trimmed = line.trim();
            return trimmed.length > 0 && !trimmed.startsWith('//');
        });
        if (executable.length > JPL60_MAX_LINES) {
            errors.push(`${relativePath}: [JPL-60] Function "${nodeName}" exceeds 60 executable lines (${executable.length} lines > 60). Split or refactor into stubs and a flow.`);
        }

        return { valid: errors.length === 0, errors, warnings, unit: definition };
    }

    override validateIndexedNode(
        ctx: NodeDocumentRefContext,
        _parsed: ParseModuleResult,
        topLevel: readonly ParsedUnit[],
        diagnostics: HarnessDocument['diagnostics'],
        classMeta?: ClassFrameMeta & { name: string },
    ): void {
        if (ctx.node.kind === 'class' && classifyTsDeclaration(ctx.code, `${ctx.nodeId}.tsx`) !== 'class') {
            diagnostics.push({
                code: 'node-definition-missing',
                message: `Class frame "${ctx.node.name}" must contain a class declaration.`,
                range: ZERO_RANGE,
            });
        }
        if (ctx.node.kind === 'type') {
            const declKind = classifyTsDeclaration(ctx.code, `${ctx.nodeId}.ts`);
            if (declKind !== 'interface' && declKind !== 'type') {
                diagnostics.push({
                    code: 'node-definition-missing',
                    message: `Type node "${ctx.node.name}" must contain a TypeScript interface or type alias declaration.`,
                    range: ZERO_RANGE,
                });
            }
        }
        if (ctx.node.kind === 'class' && classMeta?.hasMethods) {
            diagnostics.push({
                code: 'class-frame-has-methods',
                message: `Class frame "${ctx.node.name}" must contain only the class header and attributes/fields; move methods into owned method nodes.`,
                range: ZERO_RANGE,
            });
        }
        if (topLevel.length > 1) {
            diagnostics.push({
                code: 'node-extra-statements',
                message: 'code must contain exactly one top-level definition; put imports/directives in "imports" and other definitions in their own nodes.',
                range: ZERO_RANGE,
            });
        }
    }

    override isValidLeafId(node: SlateNode, leafId: string, code: string): boolean {
        if (leafId === node.name) return true;
        if (node.kind === 'type' && leafId.startsWith(node.name) && /^__type(?:_\d+)?$/.test(leafId.slice(node.name.length))) {
            return true;
        }
        if (node.classOwner) {
            return isValidTsAccessorLeafId(
                leafId,
                node.name,
                extractTsMethodModifiers(code, `${node.name}${this.defaultExtension}`).accessor,
            );
        }
        return false;
    }

    override extractClassFrameMetadata(code: string | readonly string[]): ClassFrameMeta & { name: string } {
        return extractTsClassFrameMetadata(code, this.language);
    }

    override createClassFrame(
        signature: string,
        intent: string,
        fields: readonly string[] = [],
        decorators: readonly string[] = [],
        contract = '',
        options?: ClassFrameOptions,
    ): SlateNode {
        return tsClassFrameFromHeader(signature, intent, fields, decorators, contract, {
            ...options,
            language: this.language,
        });
    }

    override assertSafeClassFrameImports(imports: readonly string[], nodeId: string): void {
        for (const line of imports) {
            for (const item of splitTsImport(line)) {
                if (/^import\s+type\b/.test(item.line.trim())) continue;
                const bare = item.module.replace(/\\/g, '/').trim().replace(/^node:/i, '');
                const rootMod = bare.split('/')[0];
                if (FORBIDDEN_CLASS_FRAME_TS_MODULES.has(rootMod)) {
                    throw new Error(
                        `Forbidden built-in module "${item.module}" in class frame "${nodeId}" imports: executable side-effect modules belong inside forged method bodies.`,
                    );
                }
            }
        }
    }

    override validateNodeStub(node: Pick<SlateNode, 'code' | 'language' | 'classOwner'>): StubValidationResult {
        return validateTsStubSource(codeText(node), this.language === 'javascript' ? '.jsx' : '.tsx', {
            isMethod: Boolean(node.classOwner),
        });
    }

    override validateStubText(
        fullCode: string,
        options?: { extension?: string; minBodyStart?: number; isMethod?: boolean; signature?: string; bodyText?: string },
    ): StubValidationResult {
        const ext = options?.extension ?? (this.language === 'javascript' ? '.jsx' : '.tsx');
        if (options?.signature !== undefined && options?.bodyText !== undefined) {
            return validateTsStubBody(options.signature, options.bodyText, ext, { isMethod: options?.isMethod });
        }
        return validateTsStubSource(fullCode, ext, {
            minBodyStart: options?.minBodyStart,
            isMethod: options?.isMethod,
        });
    }

    override createSignatureStubNode(
        signature: string,
        intent: string,
        options?: { classOwner?: string; extension?: string; modulePath?: string; exported?: boolean; defaultExport?: boolean; contract?: string; kind?: 'function' | 'type' },
    ): SlateNode {
        if (options?.kind === 'type') {
            return tsTypeNodeFromDeclaration(signature, intent, options.extension ?? '.ts', {
                modulePath: options.modulePath,
                exported: options.exported,
                defaultExport: options.defaultExport,
                contract: options.contract,
            });
        }
        return tsNodeFromSignature(signature, intent, this.language, options?.extension, {
            classOwner: options?.classOwner,
        });
    }

    override normalizeStubImport(entry: string, nodeId: string): string[] {
        const trimmed = entry.trim();
        if (!trimmed) return [];
        const parsed = splitTsImport(trimmed);
        if (parsed.length === 0) {
            throw new Error(`Invalid ${this.language} import "${trimmed}" in stub "${nodeId}".`);
        }
        const out: string[] = [];
        for (const item of parsed) {
            const normMod = item.module.replace(/\\/g, '/').trim();
            if (/(?:^|\/)slate\/(?:nodes|flows)(?:$|\/)/i.test(normMod) || normMod === 'slate' || normMod.startsWith('slate/')) {
                throw new Error(`Forbidden internal import "${trimmed}" in stub "${nodeId}": dependencies are imported automatically from context/uses.`);
            }
            if (!out.includes(item.line)) out.push(item.line);
        }
        return out;
    }

    override validateStubCaseCode(rawCode: string, nodeId: string, singleLineOnly: boolean): void {
        if (singleLineOnly && /[\r\n]/.test(rawCode)) {
            throw new Error(`Plain string case in stub "${nodeId}" must be single-line.`);
        }
        const sf = ts.createSourceFile('<case>.tsx', rawCode, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
        const diags = (sf as unknown as { parseDiagnostics?: ts.DiagnosticWithLocation[] }).parseDiagnostics ?? [];
        if (diags.length > 0) {
            throw new Error(`Invalid ${this.language} syntax in case for stub "${nodeId}".`);
        }
        const forbiddenIds = new Set(['eval', 'Function', 'require', 'process', 'child_process', 'fs']);
        const visit = (node: ts.Node): void => {
            if (
                ts.isFunctionDeclaration(node)
                || ts.isClassDeclaration(node)
                || ts.isClassExpression(node)
                || ts.isImportDeclaration(node)
                || ts.isImportEqualsDeclaration(node)
            ) {
                throw new Error(`Declarations and imports are forbidden in stub "${nodeId}" case code.`);
            }
            if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
                throw new Error(`Dynamic import() is forbidden in stub "${nodeId}" case code.`);
            }
            if (ts.isIdentifier(node) && forbiddenIds.has(node.text)) {
                throw new Error(`Forbidden identifier "${node.text}" in stub "${nodeId}" case.`);
            }
            ts.forEachChild(node, visit);
        };
        ts.forEachChild(sf, visit);
    }

    override isTypeDeclarationSignature(signature: string, requestedKind?: string): boolean {
        return requestedKind === 'type' || /^(?:export\s+(?:default\s+)?)?(?:interface|type)\s+[A-Za-z_$]/.test(signature);
    }

    override extractIdentifiers(code: string): Set<string> {
        return tsIdentifierNames(code);
    }

    override buildStubNode(options: BuildStubNodeOptions): BuildStubNodeResult {
        const modPath = options.modulePath?.trim();
        const existingExt = typeof options.existingNode?.extra?.extension === 'string'
            ? options.existingNode.extra.extension.trim()
            : typeof options.ownerNode?.extra?.extension === 'string'
                ? options.ownerNode.extra.extension.trim()
                : '';
        const ext = options.extension?.trim()
            || existingExt
            || (modPath?.endsWith('.tsx') ? '.tsx'
                : modPath?.endsWith('.jsx') ? '.jsx'
                : modPath?.endsWith('.js') ? '.js'
                : modPath?.endsWith('.ts') ? '.ts'
                : this.language === 'javascript' ? '.js'
                : options.signature.includes('JSX') ? '.tsx' : '.ts');

        let extra: Record<string, unknown> = { ...(options.existingNode?.extra ?? {}) };
        if (options.isTypeDecl) {
            if (this.language === 'javascript') {
                throw new Error(`Type/interface declaration "${options.name}" requires language "typescript".`);
            }
            if (options.body?.trim()) {
                throw new Error(`Type/interface declaration "${options.name}" must pass the full declaration in "signature" without a separate "body".`);
            }
            const initialNode = tsTypeNodeFromDeclaration(options.signature, options.intent, ext, {
                modulePath: modPath,
                exported: options.exported,
                defaultExport: options.defaultExport,
            });
            const leafName = options.name.split('/').pop() ?? options.name;
            const isMergedTypeLeaf = leafName.startsWith(initialNode.name)
                && /^__type(?:_\d+)?$/.test(leafName.slice(initialNode.name.length));
            if (leafName !== initialNode.name && !isMergedTypeLeaf) {
                throw new Error(`Type declaration name "${initialNode.name}" does not match provided name "${options.name}".`);
            }
            extra = { ...extra, ...initialNode.extra };
            return { node: initialNode, code: initialNode.code, kind: 'type', extra };
        }

        const initialNode = tsNodeFromSignature(options.signature, options.intent, this.language, ext, {
            classOwner: options.ownerId,
        });
        const leafName = options.name.split('/').pop() ?? options.name;
        const methodMods = options.ownerId ? extractTsMethodModifiers(initialNode.code.join('\n'), `<stub>${ext}`) : null;
        const isAccessorLeaf = Boolean(options.ownerId && methodMods && isValidTsAccessorLeafId(leafName, initialNode.name, methodMods.accessor));
        if (initialNode.name !== options.name && leafName !== initialNode.name && !isAccessorLeaf) {
            throw new Error(`Signature function name "${initialNode.name}" does not match provided name "${options.name}".`);
        }
        const rawBody = (options.body ?? '').trim();
        const stubBody = rawBody || 'throw new Error("Not implemented");';
        const validation = validateTsStubBody(options.signature, stubBody, ext, { isMethod: Boolean(options.ownerId) });
        if (!validation.valid) {
            throw new Error(validation.reason);
        }
        let code: string[];
        if (!rawBody) {
            code = initialNode.code;
        } else {
            const cleanSig = options.signature.replace(/\r\n?/g, '\n').trim().replace(/[;{]\s*$/, '').trim();
            const normBody = stubBody.replace(/\r\n?/g, '\n');
            const block = normBody.startsWith('{') && normBody.endsWith('}')
                ? normBody
                : `{\n${normBody.split('\n').map(l => `    ${l}`).join('\n')}\n}`;
            code = codeLines(`${cleanSig} ${block}`);
        }
        extra = {
            ...extra,
            extension: ext,
            ...(!options.ownerId && modPath ? { modulePath: modPath.replace(/\\/g, '/').replace(/^\.\//, '') } : {}),
            ...(!options.ownerId && options.exported !== undefined ? { exported: options.exported } : {}),
            ...(!options.ownerId && options.defaultExport !== undefined ? { defaultExport: options.defaultExport } : {}),
        };
        return {
            node: initialNode,
            code,
            kind: options.existingNode?.kind,
            extra,
        };
    }

    override stubifyTargetSource(rawSource: string, unit: ParsedUnit): string {
        const rawSig = unit.signature?.trim();
        if (rawSig) {
            const sig = rawSig.replace(/\{\s*$/, '').trimEnd();
            const suffix = sig.endsWith('=>') ? ';' : '';
            return `${sig} {\n    throw new Error('Not implemented');\n}${suffix}`;
        }
        return rawSource;
    }

    override formatNeighborFallbackSignature(unit: ParsedUnit): string {
        if (unit.signature) return unit.signature;
        const params = unit.parameters ?? '';
        const ret = unit.returnAnnotation ? `: ${unit.returnAnnotation}` : '';
        return `function ${unit.name}(${params})${ret}`;
    }

    override isForgeReturnAnnotationOptional(unit: ParsedUnit): boolean {
        if (this.language === 'javascript') return true;
        return unit.name === 'constructor' || /\bset\s+[A-Za-z_$]/.test(unit.signature ?? '');
    }

    override formatForgeInstructions(params: {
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
        const {
            ownerClassName,
            targetName,
            intent,
            contract,
            targetImports,
            casesFormatted,
            feedbackFormatted,
            ownerFrameSection,
            siblingSection,
            neighborSection,
            signatureOnlySection,
            promptTargetSource,
            targetUnit,
            omitUnitCheck,
            patchInstructions,
            requiredSignature,
        } = params;
        const isTs = this.language === 'typescript';
        const isPatch = Boolean(patchInstructions?.trim());
        const isCtorOrSetter = this.isForgeReturnAnnotationOptional(targetUnit);
        const typeRule = isTs ? ' type annotations' : '';
        const strictRule = isTs ? ', strictly typed,' : '';
        const retExample = isTs && !isCtorOrSetter ? ': ...' : '';
        const implExampleLine = ownerClassName
            ? `${targetName}(...)${retExample} {`
            : `export function ${targetName}(...)${retExample} {`;
        const unitLabel = ownerClassName ? `${this.displayName} method for class ${ownerClassName}` : `${this.displayName} function`;
        const headerTask = isPatch
            ? (omitUnitCheck
                ? `Apply the surgical patch below to the existing ${unitLabel} (keep untouched logic intact).`
                : `Apply the surgical patch below to the existing ${unitLabel} and output its standalone unit check.`)
            : (omitUnitCheck
                ? `Implement the ${unitLabel} below (JPL-60, <=60 lines).`
                : `Implement the ${unitLabel} below and its standalone unit check (JPL-60, <=60 lines).`);
        const outputLines = [
            `Output format:`,
            `### Implementation`,
            `\`\`\`${this.forgeCodeFenceTag}`,
            implExampleLine,
            `    ...`,
            `}`,
            `\`\`\``,
            ...(omitUnitCheck ? [] : [
                `### Unit Check`,
                `\`\`\`${this.forgeCodeFenceTag}`,
                `test('${targetName}', () => {`,
                `    ...`,
                `});`,
                `\`\`\``,
            ]),
        ];
        return [
            `Constrained local forge engine (JPL-60). ${headerTask}`,
            `Intent: ${intent}`,
            contract ? `Contract: ${contract}` : '',
            isPatch ? `### Patch Instructions\n${patchInstructions!.trim()}` : '',
            requiredSignature ? `### Required Updated Signature\n\`\`\`${this.forgeCodeFenceTag}\n${requiredSignature.trim()}\n\`\`\`` : '',
            targetImports.length > 0 ? `Pre-declared imports (already at module top): ${targetImports.join('; ')}` : '',
            casesFormatted ? `Structured Cases:\n${casesFormatted}` : '',
            feedbackFormatted,
            [
                `Rules:`,
                ownerClassName
                    ? `- Preserve method modifiers (static/async/private/protected/public), name, signature, and parameter${isCtorOrSetter ? `${typeRule} (constructors have no return annotation)` : `/return${typeRule}`}${requiredSignature ? ' (matching Required Updated Signature)' : ''}.`
                    : `- Preserve export modifiers, function name, signature, and parameter/return${typeRule}${requiredSignature ? ' (matching Required Updated Signature)' : ''}.`,
                ownerClassName
                    ? `- Output ONLY the unindented method definition (no \`class ${ownerClassName} {\` wrapper or \`export\`).`
                    : '',
                `- <=60 lines${strictRule} with bounded control flow (JPL-60).`,
                ownerClassName
                    ? `- ${ownerClassName} and listed dependencies are in scope; NEVER import from slate.* or redefine listed dependencies.`
                    : `- Call only listed dependencies or standard ${this.displayName} built-ins; NEVER import from slate.* or redefine listed dependencies.`,
                !omitUnitCheck
                    ? (ownerClassName
                        ? `- Unit check: use test('${targetName}', () => { ... }) calling ${ownerClassName} with expect(...) assertions (no imports needed).`
                        : `- Unit check: use test('${targetName}', () => { ... }) with expect(...) assertions (no imports needed).`)
                    : '',
            ].filter(Boolean).join('\n'),
            ownerFrameSection,
            siblingSection,
            neighborSection,
            signatureOnlySection,
            `${isPatch ? '### Current Implementation' : '### Target stub'}: ${targetUnit.qualifiedName}\n\`\`\`${this.forgeCodeFenceTag}\n${promptTargetSource}\n\`\`\``,
            outputLines.join('\n'),
        ].filter(Boolean).join('\n\n');
    }

    override buildCompactedOwnerFrame(
        ownerSource: string,
        ownerClassName: string,
        relevanceText: string,
        maxBodyLines?: number,
    ): string {
        const lines = cleanLines(ownerSource);
        const classIdx = lines.findIndex(line => /^\s*(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\b/.test(line));
        const headerEndIdx = classIdx >= 0 ? classIdx : 0;
        const headerLines = lines.slice(0, headerEndIdx + 1);
        const rawBody = lines.slice(headerEndIdx + 1).filter(line => line.trim().length > 0);
        const hasTrailingBrace = rawBody.length > 0 && rawBody[rawBody.length - 1].trim() === '}';
        const bodyLines = hasTrailingBrace ? rawBody.slice(0, -1) : rawBody;
        if (bodyLines.length === 0) {
            const fullHeader = hasTrailingBrace ? [...headerLines, '}'] : headerLines;
            return `### Owning class frame: ${ownerClassName}\n\`\`\`${this.forgeCodeFenceTag}\n${fullHeader.join('\n')}\n\`\`\``;
        }
        const referencedIds = new Set<string>();
        for (const m of relevanceText.matchAll(/\bthis\.([A-Za-z_$][A-Za-z0-9_$]*)\b/g)) referencedIds.add(m[1]);
        for (const m of relevanceText.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g)) referencedIds.add(m[1]);

        const relevantBody: string[] = [];
        const otherBody: string[] = [];
        const fieldLineRe = /^\s*(?:(?:public|private|protected|readonly|static|declare|override)\s+)*([A-Za-z_$][A-Za-z0-9_$]*)\s*[?!]?\s*(?::|=|;)/;
        for (const line of bodyLines) {
            const fieldMatch = line.match(fieldLineRe);
            if (fieldMatch && referencedIds.has(fieldMatch[1])) relevantBody.push(line);
            else otherBody.push(line);
        }

        let kept: string[];
        if (maxBodyLines === undefined) {
            kept = relevantBody.length > 0 ? relevantBody : bodyLines.slice(0, 8);
        } else if (maxBodyLines <= 0) {
            kept = [];
        } else {
            kept = [...relevantBody, ...otherBody].slice(0, maxBodyLines);
        }

        const omittedCount = bodyLines.length - kept.length;
        const compactedLines = [...headerLines, ...kept];
        if (omittedCount > 0) {
            compactedLines.push(`    // ... (${omittedCount} frame line(s) omitted)`);
        }
        if ((headerLines[headerLines.length - 1]?.includes('{') || hasTrailingBrace) && !headerLines[headerLines.length - 1]?.trim().endsWith('}')) {
            compactedLines.push('}');
        }
        return `### Owning class frame: ${ownerClassName}\n\`\`\`${this.forgeCodeFenceTag}\n${compactedLines.join('\n')}\n\`\`\``;
    }

    override stripModelEnvelope(value: string): string {
        const trimmed = value.trim();
        const fenced = trimmed.match(/^```(?:typescript|tsx?|javascript|jsx?)?\s*\n([\s\S]*?)\n```$/i);
        return (fenced?.[1] ?? trimmed).trim();
    }

    override parseForgeCandidate(raw: string): ForgeCandidateInput {
        const text = raw.trim();
        const testSplitRegex = /\n(?=(?:(?:export\s+)?(?:(?:async\s+)?function\s+test\w*|(?:test|it|describe)\s*\()))/;
        const allFencesRegex = /```(?:typescript|tsx?|javascript|jsx?|python)?\s*\n([\s\S]*?)\n```/gi;
        const implHeaderRegex = /(?:^|\n)###\s*(?:Implementation|Function|Code)[\s\S]*?(?=(?:\n###\s*(?:Unit\s*Check|Check|Test|Tests|Pytest)|$))/i;
        const checkHeaderRegex = /(?:^|\n)###\s*(?:Unit\s*Check|Check|Test|Tests|Pytest)([\s\S]*)$/i;
        const sectionFenceRegex = /(?:^|\r?\n)```(?:typescript|tsx?|javascript|jsx?)?[ \t]*\r?\n([\s\S]*?)\r?\n```(?=[ \t]*(?:\r?\n|$))/i;

        const extractSectionCode = (sectionText: string): string => {
            const direct = this.stripModelEnvelope(sectionText);
            if (direct !== sectionText.trim()) return direct;
            const fenced = sectionText.match(sectionFenceRegex);
            return fenced ? fenced[1].trim() : direct;
        };

        const implMatch = text.match(implHeaderRegex);
        const checkMatch = text.match(checkHeaderRegex);
        if (implMatch) {
            const rawImpl = implMatch[0].replace(/(?:^|\n)###\s*(?:Implementation|Function|Code)\s*/i, '').trim();
            const strippedImpl = extractSectionCode(rawImpl);
            if (checkMatch) {
                return {
                    implementation: strippedImpl,
                    check: extractSectionCode(checkMatch[1].trim()) || undefined,
                };
            }
            const testSplit = strippedImpl.search(testSplitRegex);
            if (testSplit !== -1) {
                return {
                    implementation: strippedImpl.slice(0, testSplit).trim(),
                    check: strippedImpl.slice(testSplit).trim() || undefined,
                };
            }
            return { implementation: strippedImpl };
        }

        const fences = [...text.matchAll(allFencesRegex)].map(m => m[1].trim());
        if (fences.length >= 2) {
            return { implementation: fences[0], check: fences[1] };
        }
        if (fences.length === 1) {
            const single = fences[0];
            const testSplit = single.search(testSplitRegex);
            if (testSplit !== -1) {
                return {
                    implementation: single.slice(0, testSplit).trim(),
                    check: single.slice(testSplit).trim() || undefined,
                };
            }
            return { implementation: single };
        }

        const stripped = this.stripModelEnvelope(text);
        const testSplit = stripped.search(testSplitRegex);
        if (testSplit !== -1) {
            return {
                implementation: stripped.slice(0, testSplit).trim(),
                check: stripped.slice(testSplit).trim() || undefined,
            };
        }
        return { implementation: stripped };
    }

    override validateForgeCandidate(targetUnit: ParsedUnit, candidate: ForgeCandidateInput) {
        const diagnostics: string[] = [];
        const isMethod = targetUnit.kind === 'method' || Boolean(targetUnit.annotation?.classOwner);
        const prelimNeedsJsx = Boolean(
            targetUnit.returnAnnotation?.includes('JSX')
            || containsJsxSyntax(candidate.implementation),
        );
        const prelimExt = this.language === 'javascript' ? (prelimNeedsJsx ? '.jsx' : '.js') : (prelimNeedsJsx ? '.tsx' : '.ts');
        const hoisted = hoistLeadingTsImports(candidate.implementation, `<candidate>${prelimExt}`);
        const checkNeedsJsx = Boolean(candidate.check && (prelimNeedsJsx || containsJsxSyntax(candidate.check)));
        const checkPrelimExt = this.language === 'javascript' ? (checkNeedsJsx ? '.jsx' : '.js') : (checkNeedsJsx ? '.tsx' : '.ts');
        const forbiddenCheckImports = candidate.check
            ? findForbiddenSlateTsImports(candidate.check, `<check>${checkPrelimExt}`)
            : [];
        const allForbidden = Array.from(new Set([...hoisted.forbiddenImports, ...forbiddenCheckImports]));
        if (allForbidden.length > 0) {
            diagnostics.push(
                `Candidate must not import internal Slate modules (${allForbidden.join(', ')}); target and dependency functions are already in scope.`,
            );
        }

        const cleanImpl = hoisted.implementation;
        const needsJsx = Boolean(
            targetUnit.returnAnnotation?.includes('JSX')
            || containsJsxSyntax(cleanImpl),
        );
        const implExt = this.language === 'javascript' ? (needsJsx ? '.jsx' : '.js') : (needsJsx ? '.tsx' : '.ts');
        const implText = cleanImpl.endsWith('\n') ? cleanImpl : `${cleanImpl}\n`;
        const parsedImpl = isMethod
            ? parseTsMethodNode(implText, `<candidate>${implExt}`, targetUnit.name)
            : parseTsModule(implText, `<candidate>${implExt}`, targetUnit.name);
        if (!parsedImpl.valid) {
            diagnostics.push(`Candidate implementation is not valid ${this.displayName}.`);
        }

        const rawDeps = [
            ...(Array.isArray(targetUnit.annotation?.dependencies) ? targetUnit.annotation.dependencies : []),
            ...(Array.isArray(targetUnit.annotation?.context) ? targetUnit.annotation.context : []),
            ...(Array.isArray(targetUnit.annotation?.uses) ? targetUnit.annotation.uses : []),
        ];
        const declaredDepNames = new Set(
            rawDeps
                .filter((dep): dep is string => typeof dep === 'string')
                .map(dep => dep.split('/').pop()?.trim() ?? '')
                .filter(name => name.length > 0 && name !== targetUnit.name),
        );
        if (declaredDepNames.size > 0 && parsedImpl.valid) {
            const redefined = Array.from(new Set(
                findNestedTsDefinitions(implText, `<candidate>${implExt}`, { asClassMember: isMethod }).filter(name => declaredDepNames.has(name)),
            ));
            if (redefined.length > 0) {
                diagnostics.push(
                    `Candidate must call declared dependencies (${redefined.join(', ')}) already in scope instead of redefining them locally.`,
                );
            }
        }

        const implUnits = parsedImpl.units.filter(u => u.parentId === null);
        if (implUnits.length !== 1 || implUnits[0].name !== targetUnit.name) {
            diagnostics.push(`Candidate must contain exactly one definition named "${targetUnit.name}".`);
        }

        const implLines = cleanLines(cleanImpl);
        const lineCount = implLines.length;
        if (lineCount === 0) {
            diagnostics.push('Candidate implementation is empty.');
        }
        if (lineCount > JPL60_MAX_LINES) {
            diagnostics.push(`Candidate exceeds JPL-60 limit of 60 lines (${lineCount} lines).`);
        }

        if (implUnits.length === 1 && implUnits[0].name === targetUnit.name) {
            const generatedUnit = implUnits[0];
            if (Boolean(generatedUnit.async) !== Boolean(targetUnit.async)) {
                diagnostics.push(`Candidate async modifier (${Boolean(generatedUnit.async)}) does not match target (${Boolean(targetUnit.async)}).`);
            }
            if (isMethod) {
                const actualMods = extractTsMethodModifiers(implText, `<candidate>${implExt}`);
                const expectedMods = targetUnit.signature
                    ? extractTsMethodModifiers(`${targetUnit.signature} {}`, `<target>${implExt}`)
                    : null;
                if (expectedMods?.valid && actualMods.valid) {
                    if (this.language === 'typescript' && actualMods.accessibility !== expectedMods.accessibility) {
                        diagnostics.push(`Candidate visibility "${actualMods.accessibility ?? 'default'}" does not match target "${expectedMods.accessibility ?? 'default'}".`);
                    }
                    if (actualMods.isStatic !== expectedMods.isStatic) {
                        diagnostics.push(`Candidate static modifier (${actualMods.isStatic}) does not match target (${expectedMods.isStatic}).`);
                    }
                    if (actualMods.isOverride !== expectedMods.isOverride) {
                        diagnostics.push(`Candidate override modifier (${actualMods.isOverride}) does not match target (${expectedMods.isOverride}).`);
                    }
                    if (actualMods.accessor !== expectedMods.accessor) {
                        diagnostics.push(`Candidate accessor kind "${actualMods.accessor ?? 'method'}" does not match target "${expectedMods.accessor ?? 'method'}".`);
                    }
                }
            } else {
                const expectedExport = tsExportKind(targetUnit.signature);
                const actualExport = tsExportKind(generatedUnit.signature);
                if (expectedExport !== actualExport) {
                    diagnostics.push(`Candidate export modifier "${actualExport}" does not match target "${expectedExport}".`);
                }
            }
            const targetParams = (targetUnit.params ?? []).filter(p => p.name !== 'self' && p.name !== 'this');
            const generatedParams = (generatedUnit.params ?? []).filter(p => p.name !== 'self' && p.name !== 'this');
            if (generatedParams.length !== targetParams.length) {
                diagnostics.push(`Candidate parameter count does not match target stub (expected ${targetParams.length}, got ${generatedParams.length}).`);
            } else {
                for (let i = 0; i < targetParams.length; i++) {
                    const tp = targetParams[i];
                    const gp = generatedParams[i];
                    if (gp.name !== tp.name) {
                        diagnostics.push(`Candidate parameter ${i + 1} named "${gp.name}" does not match target parameter "${tp.name}".`);
                    }
                    if ((gp.kind ?? 'keyword') !== (tp.kind ?? 'keyword')) {
                        diagnostics.push(`Candidate parameter "${tp.name}" kind "${gp.kind ?? 'keyword'}" does not match target "${tp.kind ?? 'keyword'}".`);
                    }
                    if ((gp.default ?? '').trim() !== (tp.default ?? '').trim()) {
                        diagnostics.push(`Candidate parameter "${tp.name}" default/optional value "${gp.default ?? ''}" does not match target "${tp.default ?? ''}".`);
                    }
                    if (this.language === 'typescript' && (gp.annotation ?? '').trim() !== (tp.annotation ?? '').trim()) {
                        diagnostics.push(`Candidate parameter "${tp.name}" type annotation "${gp.annotation ?? ''}" does not match target "${tp.annotation ?? ''}".`);
                    }
                }
            }
            if (this.language === 'typescript') {
                const actualMods = isMethod ? extractTsMethodModifiers(implText, `<candidate>${implExt}`) : null;
                const isCtorOrSetter = targetUnit.name === 'constructor' || actualMods?.accessor === 'set';
                const expectedRet = isCtorOrSetter ? '' : (targetUnit.returnAnnotation ?? '').trim();
                const actualRet = (generatedUnit.returnAnnotation ?? '').trim();
                const explicitRetRe = /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function\b[^(]*\([^)]*\)|const\s+[A-Za-z_$][A-Za-z0-9_$]*\s*=\s*(?:async\s*)?\([^)]*\))\s*:\s*JSX\.Element\b/;
                const inferredJsxFromUntypedComponent = expectedRet === '' && actualRet === 'JSX.Element' && needsJsx && !explicitRetRe.test(cleanImpl);
                if (expectedRet !== actualRet && !inferredJsxFromUntypedComponent) {
                    diagnostics.push(`Candidate return type annotation "${actualRet}" does not match target "${expectedRet}".`);
                }
            }
        }

        let checkLineCount: number | undefined;
        if (candidate.check) {
            const finalCheckNeedsJsx = needsJsx || containsJsxSyntax(candidate.check);
            const checkExt = this.language === 'javascript' ? (finalCheckNeedsJsx ? '.jsx' : '.js') : (finalCheckNeedsJsx ? '.tsx' : '.ts');
            const checkText = candidate.check.endsWith('\n') ? candidate.check : `${candidate.check}\n`;
            const parsedCheck = parseTsModule(checkText, `<check>${checkExt}`);
            if (!parsedCheck.valid) {
                diagnostics.push(`Candidate unit check is not valid ${this.displayName}.`);
            } else {
                const hasTestCall = /\b(?:test|it|describe)\s*\(/.test(checkText)
                    || parsedCheck.units.some(u => u.parentId === null && u.kind === 'function' && u.name.startsWith('test'));
                if (!hasTestCall) {
                    diagnostics.push('Candidate unit check must define at least one test case (e.g. test(...) or function test_...()).');
                }
            }
            checkLineCount = cleanLines(candidate.check).length;
            if (checkLineCount > UNIT_CHECK_MAX_LINES) {
                diagnostics.push(`Candidate unit check exceeds ${UNIT_CHECK_MAX_LINES} lines (${checkLineCount} lines).`);
            }
        }

        return {
            valid: diagnostics.length === 0,
            lineCount,
            checkLineCount,
            diagnostics,
            ...(hoisted.imports.length > 0 ? { hoistedImports: hoisted.imports } : {}),
            normalizedImplementation: cleanImpl,
        };
    }

    override hoistCandidateImports(implementation: string, check?: string): CandidateHoistResult {
        const implExt = containsJsxSyntax(implementation) ? '.tsx' : this.defaultExtension;
        const hoisted = hoistLeadingTsImports(implementation, `<candidate>${implExt}`);
        if (!check) return hoisted;
        const checkExt = containsJsxSyntax(check) ? '.tsx' : this.defaultExtension;
        const forbiddenSet = new Set<string>([
            ...hoisted.forbiddenImports,
            ...findForbiddenSlateTsImports(check, `<check>${checkExt}`),
        ]);
        return {
            implementation: hoisted.implementation,
            imports: hoisted.imports,
            forbiddenImports: Array.from(forbiddenSet),
        };
    }

    override findNestedDefinitions(code: string, options?: { asClassMember?: boolean; docPath?: string }): string[] {
        return findNestedTsDefinitions(code, options?.docPath ?? `<unit>${this.defaultExtension}`, {
            asClassMember: options?.asClassMember,
        });
    }

    override isSupportedSourceFile(filePath: string): boolean {
        return /\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(filePath);
    }

    override isTestFile(fileName: string, _inTestRoot = true): boolean {
        return /\.(?:test|spec)\.(?:ts|tsx|js|jsx|mjs|cjs)$/.test(fileName);
    }

    override extractTestBodyText(content: string): { hasExecutableTests: boolean; text: string } {
        const stripped = content
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/\/\/.*$/gm, '');
        const hasTests = /\b(?:test|it)\s*\(/.test(stripped);
        return { hasExecutableTests: hasTests, text: stripped };
    }

    override hasExecutableCodeContent(raw: string): boolean {
        const stripped = raw
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/\/\/.*$/gm, '');
        return stripped.trim().length > 0;
    }

    override hasUsableStructuredCase(cases: unknown): boolean {
        if (!Array.isArray(cases) || cases.length === 0) return false;
        return cases.some(c => {
            if (!c || typeof c !== 'object') {
                const raw = String(c);
                if (/[\r\n]/.test(raw)) return false;
                return this.hasExecutableCodeContent(raw);
            }
            if (Array.isArray(c)) return false;
            const rec = c as Record<string, unknown>;
            if (typeof rec.code === 'string') return this.hasExecutableCodeContent(rec.code);
            const inputs = rec.inputs ?? rec.input ?? rec.args ?? rec.params;
            const hasInlineParams = Object.keys(rec).some(k => !TS_CASE_METADATA_KEYS.has(k));
            return inputs !== undefined || hasInlineParams;
        });
    }

    override hasExecutableNodeCheck(node: SlateNode): boolean {
        if (!Array.isArray(node.check) || node.check.length === 0) return false;
        const checkText = node.check.join('\n');
        if (checkText.trim().length === 0) return false;
        return this.extractTestBodyText(checkText).hasExecutableTests;
    }

    override matchesConstructorInvocation(className: string, methodName: string, text: string): boolean {
        if (methodName !== this.constructorLeafName && methodName !== '__init__') return false;
        const escaped = className.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`\\b(?:new\\s+)?${escaped}(?:\\s*<[^>]*>)?\\s*\\(`).test(text);
    }

    override computeUnitMetrics(node: Pick<SlateNode, 'code'> & Partial<Pick<SlateNode, 'name' | 'kind' | 'classOwner' | 'language'>>): UnitMetrics {
        const lines = Array.isArray(node.code) ? node.code.flatMap(l => String(l).split(/\r?\n/)) : [];
        const raw = codeText(node);
        const executableLines = lines.filter(l => {
            const trimmed = l.trim();
            return trimmed.length > 0 && !trimmed.startsWith('//') && !trimmed.startsWith('/*') && !trimmed.startsWith('*');
        }).length;

        const BUILTIN_TS_TYPES = new Set([
            'Array', 'ReadonlyArray', 'Map', 'ReadonlyMap', 'Set', 'ReadonlySet', 'WeakMap', 'WeakSet',
            'Record', 'Partial', 'Required', 'Readonly', 'Pick', 'Omit', 'Exclude', 'Extract', 'NonNullable',
            'Promise', 'Awaited', 'ReturnType', 'Parameters', 'InstanceType', 'ThisType', 'Error', 'RegExp',
            'Date', 'Uint8Array', 'Float32Array', 'Float64Array', 'Int32Array',
        ]);
        const wrapPrefix = node.classOwner ? 'class __SlateMetricsOwner {\n' : '';
        const wrapSuffix = node.classOwner ? '\n}' : '';
        const wrappedSource = `${wrapPrefix}${raw}${wrapSuffix}`;
        const sf = ts.createSourceFile(`<metrics>${this.defaultExtension}`, wrappedSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

        let cyclomatic = 1;
        let maxNesting = 0;
        const fieldAccesses = new Set<string>();
        const siblingCalls = new Set<string>();
        const externalTypes = new Set<string>();
        const typeParamNames = new Set<string>();

        const collectTypeParams = (tn: ts.Node) => {
            if (ts.isTypeParameterDeclaration(tn)) typeParamNames.add(tn.name.text);
            ts.forEachChild(tn, collectTypeParams);
        };
        collectTypeParams(sf);

        const isNestingNode = (sn: ts.Node): boolean =>
            ts.isIfStatement(sn)
            || ts.isForStatement(sn)
            || ts.isForInStatement(sn)
            || ts.isForOfStatement(sn)
            || ts.isWhileStatement(sn)
            || ts.isDoStatement(sn)
            || ts.isTryStatement(sn)
            || ts.isSwitchStatement(sn)
            || ts.isConditionalExpression(sn);

        const visit = (sn: ts.Node, depth: number) => {
            const isElseIf = ts.isIfStatement(sn) && ts.isIfStatement(sn.parent) && sn.parent.elseStatement === sn;
            const increases = isNestingNode(sn) && !isElseIf;
            const nextDepth = increases ? depth + 1 : depth;
            if (increases && nextDepth > maxNesting) maxNesting = nextDepth;

            if (
                ts.isIfStatement(sn)
                || ts.isForStatement(sn)
                || ts.isForInStatement(sn)
                || ts.isForOfStatement(sn)
                || ts.isWhileStatement(sn)
                || ts.isDoStatement(sn)
                || ts.isCaseClause(sn)
                || ts.isCatchClause(sn)
                || ts.isConditionalExpression(sn)
            ) {
                cyclomatic++;
            } else if (ts.isBinaryExpression(sn)) {
                const op = sn.operatorToken.kind;
                if (
                    op === ts.SyntaxKind.AmpersandAmpersandToken
                    || op === ts.SyntaxKind.BarBarToken
                    || op === ts.SyntaxKind.QuestionQuestionToken
                ) {
                    cyclomatic++;
                }
            } else if (ts.isPropertyAccessExpression(sn) && sn.expression.kind === ts.SyntaxKind.ThisKeyword) {
                const memberName = sn.name.text;
                const isCallee = ts.isCallExpression(sn.parent) && sn.parent.expression === sn;
                if (isCallee) siblingCalls.add(memberName);
                else fieldAccesses.add(memberName);
            } else if (ts.isTypeReferenceNode(sn)) {
                const rawName = ts.isIdentifier(sn.typeName)
                    ? sn.typeName.text
                    : ts.isQualifiedName(sn.typeName)
                        ? sn.typeName.right.text
                        : '';
                if (
                    rawName
                    && !BUILTIN_TS_TYPES.has(rawName)
                    && !typeParamNames.has(rawName)
                    && rawName !== node.name
                    && rawName !== '__SlateMetricsOwner'
                ) {
                    externalTypes.add(rawName);
                }
            }

            ts.forEachChild(sn, child => visit(child, nextDepth));
        };
        visit(sf, 0);

        return {
            loc: lines.length,
            executableLines,
            cyclomatic,
            maxNesting,
            fieldAccesses: [...fieldAccesses].sort(),
            siblingCalls: [...siblingCalls].sort(),
            externalTypes: [...externalTypes].sort(),
            isConstructor: Boolean(node.classOwner && (node.name === this.constructorLeafName || node.name === '__init__')),
        };
    }

    override getSemanticProvider(): SemanticProvider {
        return this.semanticProvider;
    }

    override formatGeneratedHeader(targetPath?: string): string {
        return formatGeneratedHeaderForLanguage(targetPath ?? this.language);
    }

    override isGeneratedFile(content: string): boolean {
        return isSlateGeneratedContent(content);
    }
}
