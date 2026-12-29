import { parser as pythonParser } from '@lezer/python';
import type { SyntaxNode } from '@lezer/common';
import * as child_process from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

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
    normalizeCompileOutputPath,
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
import {
    findForbiddenSlateImports,
    findNestedPythonDefinitions,
    hoistLeadingPythonImports,
    identifierNames,
    isForbiddenSlateModule,
    mapNormalizedOffset,
    parseModule,
    parseNormalizedPython,
    parseNormalizedPythonTree,
    PythonAdapter,
    splitImport,
} from '../python_adapter';
import type { SlateNode } from '../slate_model';

const ZERO_RANGE = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
const JPL60_MAX_LINES = 60;
const UNIT_CHECK_MAX_LINES = 180;

export const PYTHON_BATCH_FORGE_SYSTEM_PROMPT =
    'You are a constrained local Python component forge engine. Follow JPL-60 rules strictly, provide concise implementation and pytest check (no docstrings or prose), and never import from slate.* or redefine dependencies already in scope. In pytest checks, omit match= on pytest.raises(ValueError) for type-mismatch cases on float/int params (Pydantic validate_call raises ValidationError), and mock dependencies via monkeypatch.setattr(sys.modules[<target>.__module__], "<dep>", ...) (never patch("<targetName>.<dep>") or sys.modules[__name__]). When a return annotation is np.ndarray, wrap 0-d NumPy scalar results with np.asarray(..., dtype=np.float64).';

export const FORBIDDEN_CLASS_FRAME_PY_MODULES = new Set([
    'os', 'sys', 'subprocess', 'shutil', 'pathlib', 'io', 'tempfile', 'glob', 'socket', 'ssl',
    'http', 'urllib', 'ftplib', 'smtplib', 'ctypes', 'cffi', 'importlib', 'runpy', 'pty',
    'builtins', 'pickle', 'marshal', 'shelve', 'sqlite3', 'webbrowser', 'code', 'codeop',
    'signal', 'fcntl', 'mmap', 'multiprocessing', 'threading', 'concurrent', 'venv', 'pip',
    'ensurepip', 'commands', 'popen2',
]);

const ALLOWED_CLASS_FIELD_NODES = new Set([':', 'Comment', 'AssignStatement', 'ExpressionStatement']);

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

const PY_CASE_METADATA_KEYS = new Set([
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

function extraPythonStatements(source: string): number {
    const allowed = new Set(['FunctionDefinition', 'ClassDefinition', 'DecoratedStatement', 'Comment']);
    let count = 0;
    for (let child = parseNormalizedPythonTree(source).topNode.firstChild; child; child = child.nextSibling) {
        if (!allowed.has(child.name)) count++;
    }
    return count;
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

function validatePythonStubDecorator(decNode: SyntaxNode, source: string): StubValidationResult | null {
    const snippet = source.slice(decNode.from, decNode.to).trim();
    if (decNode.type.isError || hasSyntaxErrorOrForbiddenChild(decNode, new Set())) {
        return { valid: false, reason: `Invalid decorator syntax in stub: "${snippet}".` };
    }
    const kids = directNodeChildren(decNode).filter(c => c.name !== 'At' && c.name !== '@' && c.name !== 'Comment');
    if (kids.length === 0) {
        return { valid: false, reason: `Unsafe or malformed decorator in stub: "${snippet}".` };
    }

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

    const forbiddenSegment = findForbiddenDecoratorSegment(nameParts);
    if (forbiddenSegment) {
        const kind = FORBIDDEN_DECORATOR_IDENTIFIERS.has(forbiddenSegment) ? 'builtin/runtime' : 'dunder';
        return {
            valid: false,
            reason: `Forbidden ${kind} identifier "${forbiddenSegment}" in decorator: "${snippet}".`,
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

export function validatePythonStubSource(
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
            if (inner && inner.name === 'String') continue;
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
                return { valid: false, reason: 'Bare "raise" statement without exception is not a valid stub.' };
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

export function validatePythonStubBody(signature: string, bodyText: string): StubValidationResult {
    const cleanSig = signature.replace(/\r\n?/g, '\n').trim().replace(/:$/, '').trimEnd();
    const cleanLines = bodyText.replace(/\r\n?/g, '\n').split('\n');
    const indentedBody = cleanLines.map(l => l.startsWith('    ') ? l : `    ${l}`).join('\n');
    return validatePythonStubSource(`${cleanSig}:\n${indentedBody}\n`, { expectedHeaderLength: cleanSig.length });
}

export function extractPythonClassFrameMetadata(code: string | readonly string[]): ClassFrameMeta & { name: string } {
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

export function checkPythonJpl60(node: SlateNode, code?: string): Jpl60CheckResult {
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
            const meta = extractPythonClassFrameMetadata(lines);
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

    if (!node.kind && lines.length > JPL60_MAX_LINES) {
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

export function nodeFromPythonSignature(signature: string, intent: string): SlateNode {
    const header = signature.replace(/\r\n?/g, '\n').trim().replace(/:$/, '').trimEnd();
    const code = [`${header}:`, '    raise NotImplementedError'];
    const full = `${code.join('\n')}\n`;
    const parsed = parseModule(full, '<new node>');
    const unit = parsed.valid && parsed.units.length === 1 ? parsed.units[0] : null;
    const stubCheck = validatePythonStubSource(full, { expectedHeaderLength: header.length });
    if (!unit || unit.kind !== 'function' || extraPythonStatements(full) > 0 || !stubCheck.valid) {
        throw new SlateFormatError('enter one function signature, e.g. def clamp(value: int, lower: int, upper: int) -> int');
    }
    return {
        name: unit.name,
        intent: intent.trim(),
        contract: '',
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

export function pythonClassFrameFromHeader(
    signature: string,
    intent: string,
    fields: readonly string[] = [],
    decorators: readonly string[] = [],
    contract = '',
): SlateNode {
    const decoratorLines = decorators
        .map(d => d.replace(/\r\n?/g, '\n').trim())
        .filter(Boolean)
        .map(d => (d.startsWith('@') ? d : `@${d}`));
    for (const dec of decoratorLines) {
        if (/[\r\n]/.test(dec)) {
            throw new SlateFormatError(`Decorator "${dec}" must be single-line.`);
        }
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

export class PythonSemanticProvider implements SemanticProvider {
    readonly name = 'basedpyright';

    constructor(private readonly spawnFn: typeof child_process.spawnSync = child_process.spawnSync) {}

    async checkFiles(input: SemanticCheckInput): Promise<SemanticCheckResult> {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'slate-py-sem-'));
        try {
            for (const [relPath, content] of input.files) {
                const safeRel = normalizeCompileOutputPath(relPath);
                if (!safeRel) continue;
                const dest = path.join(tmpRoot, safeRel);
                fs.mkdirSync(path.dirname(dest), { recursive: true });
                fs.writeFileSync(dest, content, 'utf8');
            }
            const envOverride = process.env.SLATE_PYRIGHT_BIN?.trim();
            const candidates = envOverride ? [envOverride] : ['basedpyright', 'pyright'];
            for (const bin of candidates) {
                const proc = this.spawnFn(bin, ['--outputjson', tmpRoot], {
                    encoding: 'utf8',
                    timeout: input.timeoutMs ?? 15000,
                });
                const errCode = (proc.error as NodeJS.ErrnoException | undefined)?.code;
                if (errCode === 'ENOENT') continue;
                if (proc.error || proc.signal || (proc.status !== 0 && proc.status !== 1)) {
                    const reason = proc.error
                        ? proc.error.message
                        : proc.signal
                            ? `${bin} terminated by signal ${proc.signal}`
                            : `${bin} exited with status ${proc.status}: ${(proc.stderr || '').trim() || 'no output'}`;
                    return {
                        available: false,
                        provider: bin,
                        diagnostics: [],
                        unavailableReason: reason,
                    };
                }
                if (!proc.stdout?.trim()) {
                    if (proc.status === 0) {
                        return {
                            available: true,
                            provider: bin,
                            diagnostics: [],
                        };
                    }
                    return {
                        available: false,
                        provider: bin,
                        diagnostics: [],
                        unavailableReason: `${bin} exited with status ${proc.status} without diagnostic output: ${(proc.stderr || '').trim() || 'no output'}`,
                    };
                }
                try {
                    const parsed = JSON.parse(proc.stdout) as {
                        generalDiagnostics?: Array<{
                            file?: string;
                            severity?: string;
                            message?: string;
                            rule?: string;
                            range?: { start?: { line?: number; character?: number } };
                        }>;
                    };
                    const diagnostics: SemanticDiagnostic[] = (parsed.generalDiagnostics ?? []).map(d => ({
                        file: d.file ? path.relative(tmpRoot, d.file).replace(/\\/g, '/') : '<module>',
                        line: (d.range?.start?.line ?? 0) + 1,
                        character: (d.range?.start?.character ?? 0) + 1,
                        severity: d.severity === 'error' ? 'error' : d.severity === 'warning' ? 'warning' : 'info',
                        code: d.rule,
                        message: d.message ?? '',
                        source: bin,
                    }));
                    return { available: true, provider: bin, diagnostics };
                } catch {
                    return {
                        available: false,
                        provider: bin,
                        diagnostics: [],
                        unavailableReason: `${bin} returned unparseable output.`,
                    };
                }
            }
            return {
                available: false,
                provider: this.name,
                diagnostics: [],
                unavailableReason: 'basedpyright / pyright executable not found on PATH.',
            };
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    }
}

/**
 * Canonicalize a Python parameter default expression using Lezer tokens so benign spacing
 * reformats (e.g. `(1,2)` vs `(1, 2)`) match while preserving string literal contents verbatim
 * and distinguishing absent defaults from explicit defaults.
 */
export function normalizePythonDefaultExpr(raw: string | null | undefined): string {
    const trimmed = (raw ?? '').trim();
    if (!trimmed) return '';
    const prefix = '_x = ';
    const src = `${prefix}${trimmed}\n`;
    const tree = pythonParser.parse(src);
    const tokens: string[] = [];
    const walk = (node: SyntaxNode): void => {
        if (node.to <= prefix.length) return;
        if (node.name === 'Comment') return;
        if (node.name === 'String' || node.name === 'FormatString') {
            tokens.push(src.slice(node.from, node.to));
            return;
        }
        if (!node.firstChild) {
            if (node.from >= prefix.length) {
                const text = src.slice(node.from, node.to).trim();
                if (text) tokens.push(text);
            }
            return;
        }
        for (let child: SyntaxNode | null = node.firstChild; child; child = child.nextSibling) {
            walk(child);
        }
    };
    walk(tree.topNode);
    return tokens.join(' ');
}

export class PythonLanguageAdapter extends BaseLanguageAdapter {
    readonly language = 'python' as const;
    readonly displayName = 'Python';
    readonly defaultExtension = '.py';
    readonly lineCommentPrefix = '#';
    readonly identifierPattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
    readonly constructorLeafName = '__init__';
    readonly capabilities: AdapterCapabilities = {
        classFrames: true,
        typeNodes: false,
        ownedMethods: true,
        stubs: true,
        forge: true,
        lspSemantic: true,
        mutationTesting: true,
    };
    override get forgeSystemPrompt(): string { return PYTHON_BATCH_FORGE_SYSTEM_PROMPT; }
    override get forgeLanguageLabel(): string { return 'Python'; }
    override get forgeCodeFenceTag(): string { return 'python'; }

    private readonly inner = new PythonAdapter();
    private readonly semanticProvider = new PythonSemanticProvider();

    parseModule(source: string, documentPath = '<memory>.py', nodeId?: string): ParseModuleResult {
        return parseModule(source, documentPath, nodeId);
    }

    replaceUnit(params: Record<string, unknown>): Promise<SourceProposal> {
        return this.inner.replaceUnit(params);
    }

    createStub(
        name: string,
        params: ReadonlyArray<UnitParam | { name: string; annotation?: string | null; default?: string | null; kind?: UnitParam['kind'] }>,
        returnType: string | null,
        kind: 'function' | 'arrow' | 'method' | 'class' | 'component' | 'operator' = 'function',
        options?: CreateStubOptions,
    ): string {
        if (kind === 'class') {
            return `class ${name}:\n    pass\n`;
        }
        const formattedParams = params
            .map(p => {
                const ann = p.annotation?.trim() ? `: ${p.annotation.trim()}` : '';
                const def = p.default?.trim() ? ` = ${p.default.trim()}` : '';
                return `${p.name}${ann}${def}`;
            })
            .join(', ');
        const ret = returnType?.trim() ? ` -> ${returnType.trim()}` : '';
        const prefix = options?.async ? 'async def' : 'def';
        return `${prefix} ${name}(${formattedParams})${ret}:\n    raise NotImplementedError\n`;
    }

    checkNodeCode(
        code: string | readonly string[],
        expectedName: string,
        options?: CheckNodeCodeOptions,
    ): Jpl60CheckResult {
        const lines = typeof code === 'string' ? codeLines(code) : [...code];
        const syntheticNode: SlateNode = {
            name: expectedName,
            language: 'python',
            intent: '',
            contract: options?.contract ?? 'contract',
            context: [],
            examples: [],
            locked: false,
            imports: [],
            uses: [],
            code: lines,
            extra: {},
        };
        return checkPythonJpl60(syntheticNode, lines.join('\n'));
    }

    override validateEditedNodeCode(
        node: SlateNode,
        nodeId: string,
        code: string,
        options?: { enforceJpl60?: boolean },
    ): Jpl60CheckResult {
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
            if (this.extractClassFrameMetadata(code).hasMethods) {
                throw new SlateFormatError(`Class frame "${node.name}" cannot contain method definitions; define methods as owned nodes instead.`);
            }
        } else if (node.classOwner && topLevel[0].kind !== 'function' && topLevel[0].kind !== 'method') {
            throw new SlateFormatError(`owned method "${node.name}" must contain a function definition.`);
        }
        const result = checkPythonJpl60(node, code);
        if (options?.enforceJpl60 && !result.valid) {
            throw new SlateFormatError(result.diagnostics[0].message);
        }
        return result;
    }

    override validateNodeDecorators(code: string): string[] {
        const source = `${codeLines(code).join('\n')}\n`;
        const { tree, text: normalized } = parseNormalizedPython(source);
        const errors: string[] = [];
        const checkArgList = (argList: SyntaxNode, snippet: string): void => {
            const visitArg = (argNode: SyntaxNode): void => {
                if (argNode.name === 'LambdaExpression') {
                    errors.push(`Forbidden lambda expression in decorator arguments: "${snippet}".`);
                    return;
                }
                if (argNode.name === 'VariableName' || argNode.name === 'PropertyName') {
                    const ident = normalized.slice(argNode.from, argNode.to).trim();
                    const forbidden = findForbiddenDecoratorSegment([ident]);
                    if (forbidden) {
                        const kind = FORBIDDEN_DECORATOR_IDENTIFIERS.has(forbidden) ? 'builtin/runtime' : 'dunder';
                        errors.push(`Forbidden ${kind} identifier "${forbidden}" in decorator arguments: "${snippet}".`);
                    }
                }
                for (let c = argNode.firstChild; c; c = c.nextSibling) {
                    visitArg(c);
                }
            };
            visitArg(argList);
        };
        const visit = (node: SyntaxNode): void => {
            if (node.name === 'Decorator') {
                const snippet = normalized.slice(node.from, node.to).trim();
                const kids = directNodeChildren(node).filter(c => c.name !== 'At' && c.name !== '@' && c.name !== 'Comment');
                if (kids.length === 0) {
                    errors.push(`Unsafe or malformed decorator: "${snippet}".`);
                } else {
                    let nameParts: string[] | null = null;
                    let argList: SyntaxNode | null = null;
                    if (kids[0].name === 'VariableName') {
                        const parts: string[] = [normalized.slice(kids[0].from, kids[0].to)];
                        let idx = 1;
                        while (
                            idx + 1 < kids.length
                            && kids[idx].name === '.'
                            && (kids[idx + 1].name === 'VariableName' || kids[idx + 1].name === 'PropertyName')
                        ) {
                            parts.push(normalized.slice(kids[idx + 1].from, kids[idx + 1].to));
                            idx += 2;
                        }
                        if (idx === kids.length - 1 && kids[idx].name === 'ArgList') {
                            argList = kids[idx];
                            idx += 1;
                        }
                        if (idx === kids.length) nameParts = parts;
                    } else if (kids.length === 1 && isDottedPythonName(kids[0])) {
                        nameParts = dottedPythonNameParts(kids[0], normalized);
                    } else if (kids.length === 1 && kids[0].name === 'CallExpression') {
                        const callKids = directNodeChildren(kids[0]).filter(c => c.name !== 'Comment');
                        if (callKids.length === 2 && isDottedPythonName(callKids[0]) && callKids[1].name === 'ArgList') {
                            nameParts = dottedPythonNameParts(callKids[0], normalized);
                            argList = callKids[1];
                        }
                    }
                    if (!nameParts || nameParts.length === 0) {
                        errors.push(`Arbitrary expressions are refused in decorators: "${snippet}".`);
                    } else {
                        const forbidden = findForbiddenDecoratorSegment(nameParts);
                        if (forbidden) {
                            const kind = FORBIDDEN_DECORATOR_IDENTIFIERS.has(forbidden) ? 'builtin/runtime' : 'dunder';
                            errors.push(`Forbidden ${kind} identifier "${forbidden}" in decorator: "${snippet}".`);
                        }
                        if (argList) {
                            checkArgList(argList, snippet);
                        }
                    }
                }
            }
            for (let child = node.firstChild; child; child = child.nextSibling) {
                visit(child);
            }
        };
        visit(tree.topNode);
        return errors;
    }

    override signatureToStubSource(rawSignature: string): string {
        const trimmed = rawSignature.trim();
        const header = trimmed.endsWith(':') ? trimmed : `${trimmed}:`;
        return `${header}\n    pass`;
    }

    override buildContractDeclarationPattern(nodeName: string): RegExp {
        const escaped = nodeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return new RegExp(`\\b(?:async\\s+)?def\\s+${escaped}\\s*\\(`, 'g');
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

        if (node.kind === 'prelude' || node.kind === 'epilogue') {
            const parsed = parseModule(text, relativePath);
            if (!parsed.valid) {
                errors.push(`${relativePath}: Python syntax error in module ${node.kind}: ${parsed.diagnostics.map(d => d.message).join('; ')}`);
            }
            return { valid: errors.length === 0, errors, warnings, unit: null };
        }

        if (node.kind === 'type') {
            errors.push(`${relativePath}: kind "type" is only supported for TypeScript interface or type alias nodes.`);
            return { valid: false, errors, warnings, unit: null };
        }

        if (node.kind === 'class') {
            const parsedClass = parseModule(text, relativePath, nodeName);
            if (!parsedClass.valid) {
                errors.push(`${relativePath}: Python syntax error in class frame "${nodeName}": ${parsedClass.diagnostics.map(d => d.message).join('; ')}`);
                return { valid: false, errors, warnings, unit: null };
            }
            const topLevelClass = parsedClass.units.filter(u => u.parentId === null);
            if (topLevelClass.length !== 1 || topLevelClass[0].name !== nodeName || topLevelClass[0].kind !== 'class') {
                errors.push(`${relativePath}: class frame "${nodeName}" must contain exactly one class definition named "${nodeName}".`);
                return { valid: false, errors, warnings, unit: null };
            }
            const classMeta = extractPythonClassFrameMetadata(lines);
            if (classMeta.hasMethods) {
                errors.push(`${relativePath}: [CLASS_FRAME_METHOD] Class frame "${nodeName}" cannot embed methods; define methods as owned nodes instead.`);
            }
            return { valid: errors.length === 0, errors, warnings, unit: topLevelClass[0] };
        }

        const isOwnedMethod = typeof node.classOwner === 'string' && node.classOwner.trim().length > 0;
        const parsed = parseModule(text, relativePath, nodeName);
        if (!parsed.valid) {
            errors.push(`${relativePath}: Python syntax error: ${parsed.diagnostics.map(d => d.message).join('; ')}`);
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

        if (isOwnedMethod && definition.params) {
            const isStatic = definition.decorators.some(d => d === 'staticmethod' || d.endsWith('.staticmethod'));
            if (!isStatic && (definition.params.length === 0 || (definition.params[0].name !== 'self' && definition.params[0].name !== 'cls'))) {
                errors.push(`${relativePath}: [METHOD_RECEIVER] Owned method "${nodeName}" must accept "self" or "cls" as its first parameter unless decorated with @staticmethod`);
            }
        }

        if (definition.params) {
            definition.params.forEach((param, idx) => {
                if (isMethodReceiverParam(param.name, idx, definition.decorators, isOwnedMethod)) {
                    return;
                }
                if (!param.annotation || param.annotation.trim().length === 0) {
                    errors.push(`${relativePath}: [STRICT_TYPING] Parameter "${param.name}" in function "${nodeName}" is missing a type annotation`);
                }
            });
        }

        if (!definition.returnAnnotation || definition.returnAnnotation.trim().length === 0) {
            errors.push(`${relativePath}: [STRICT_TYPING] Function "${nodeName}" is missing a return type annotation (-> ReturnType)`);
        }

        if (lines.length > JPL60_MAX_LINES) {
            errors.push(`${relativePath}: [JPL-60] Function "${nodeName}" exceeds 60 total lines (${lines.length} lines > 60). Split or refactor into stubs and a flow.`);
        }

        const executable = lines.filter(line => {
            const trimmed = line.trim();
            return trimmed.length > 0 && !trimmed.startsWith('#');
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
        if (ctx.node.kind === 'type') {
            diagnostics.push({
                code: 'node-definition-missing',
                message: `Type node "${ctx.node.name}" requires language "typescript".`,
                range: ZERO_RANGE,
            });
        }
        if (ctx.node.kind === 'class' && classMeta?.hasMethods) {
            diagnostics.push({
                code: 'class-frame-has-methods',
                message: `Class frame "${ctx.node.name}" must contain only the class header and attributes/fields; move methods into owned method nodes.`,
                range: ZERO_RANGE,
            });
        }
        if (topLevel.length > 1 || extraPythonStatements(ctx.code) > 0) {
            diagnostics.push({
                code: 'node-extra-statements',
                message: 'code must contain exactly one definition; put imports in "imports" and other definitions in their own nodes.',
                range: ZERO_RANGE,
            });
        }
    }

    override validateIndexedJpl60(ctx: NodeDocumentRefContext): Jpl60CheckResult {
        return checkPythonJpl60(ctx.node, ctx.code);
    }

    override extractClassFrameMetadata(code: string | readonly string[]): ClassFrameMeta & { name: string } {
        return extractPythonClassFrameMetadata(code);
    }

    override createClassFrame(
        signature: string,
        intent: string,
        fields: readonly string[] = [],
        decorators: readonly string[] = [],
        contract = '',
    ): SlateNode {
        return pythonClassFrameFromHeader(signature, intent, fields, decorators, contract);
    }

    override assertSafeClassFrameImports(imports: readonly string[], nodeId: string): void {
        for (const line of imports) {
            for (const item of splitImport(line)) {
                const rootMod = item.module.split('.')[0];
                if (FORBIDDEN_CLASS_FRAME_PY_MODULES.has(rootMod)) {
                    throw new Error(
                        `Forbidden built-in module "${item.module}" in class frame "${nodeId}" imports: executable side-effect modules belong inside forged method bodies.`,
                    );
                }
            }
        }
    }

    override validateMemberReceiver(
        paramName: string,
        index: number,
        decorators: readonly string[] = [],
        isOwnedMethod = false,
    ): boolean {
        return isMethodReceiverParam(paramName, index, decorators, isOwnedMethod);
    }

    override validateNodeStub(node: Pick<SlateNode, 'code' | 'language' | 'classOwner'>): StubValidationResult {
        return validatePythonStubSource(codeText(node), { allowDecorators: true });
    }

    override validateStubText(
        fullCode: string,
        options?: { expectedHeaderLength?: number; allowDecorators?: boolean; signature?: string; bodyText?: string },
    ): StubValidationResult {
        if (options?.signature !== undefined && options?.bodyText !== undefined) {
            return validatePythonStubBody(options.signature, options.bodyText);
        }
        return validatePythonStubSource(fullCode, {
            expectedHeaderLength: options?.expectedHeaderLength,
            allowDecorators: options?.allowDecorators,
        });
    }

    override createSignatureStubNode(signature: string, intent: string): SlateNode {
        return nodeFromPythonSignature(signature, intent);
    }

    override normalizeStubImport(entry: string, nodeId: string): string[] {
        const trimmed = entry.trim();
        if (!trimmed) return [];
        if (/[\r\n]/.test(trimmed)) {
            throw new Error(`Invalid multi-line Python import "${trimmed}" in stub "${nodeId}".`);
        }
        const mod = parseModule(`${trimmed}\n`, '<stub-import>');
        const tree = pythonParser.parse(`${trimmed}\n`);
        const first = tree.topNode.firstChild;
        if (!mod.valid || mod.units.length > 0 || !first || first.nextSibling !== null || first.name !== 'ImportStatement') {
            throw new Error(`Invalid Python import "${trimmed}" in stub "${nodeId}".`);
        }
        const parsed = splitImport(trimmed);
        if (parsed.length === 0) {
            throw new Error(`Invalid Python import "${trimmed}" in stub "${nodeId}".`);
        }
        const out: string[] = [];
        for (const item of parsed) {
            if (isForbiddenSlateModule(item.module)) {
                throw new Error(`Forbidden internal import "${trimmed}" in stub "${nodeId}": dependencies are imported automatically from context/uses.`);
            }
            if (!out.includes(item.line)) out.push(item.line);
        }
        return out;
    }

    override validateStubCaseCode(
        rawCode: string,
        nodeId: string,
        singleLineOnly: boolean,
        allowedCallables: readonly string[] = [],
    ): void {
        if (singleLineOnly && /[\r\n]/.test(rawCode)) {
            throw new Error(`Plain string case in stub "${nodeId}" must be single-line.`);
        }
        const tree = pythonParser.parse(`${rawCode}\n`);
        type Node = typeof tree.topNode;
        const target = nodeId.split('/').pop()!;
        const functions = new Set([target, ...allowedCallables, 'range', 'int', 'set', 'len', 'list', 'tuple', 'sorted', 'abs']);
        const exceptions = new Set(['ValueError', 'TypeError', 'IndexError', 'KeyError', 'RuntimeError',
            'ArithmeticError', 'ZeroDivisionError', 'AssertionError', 'OverflowError']);
        const containers = new Set(['Script', 'StatementGroup', 'ExpressionStatement', 'AssertStatement',
            'WithStatement', 'Body', 'ArgList', 'UnaryExpression', 'BinaryExpression', 'ParenthesizedExpression',
            'TupleExpression', 'ArrayExpression', 'DictionaryExpression', 'SetExpression']);
        const leaves = new Set(['Number', 'String', 'Boolean', 'None', 'ArithOp', 'CompareOp', 'BitOp',
            'assert', 'with', 'is', 'in', 'and', 'or', 'not', '(', ')', '[', ']', '{', '}', ',', ':', ';', 'AssignOp']);
        const value = (n: Node) => rawCode.slice(n.from, n.to);
        const reject = (n?: Node | null, detail?: string): never => {
            const rawSnippet = n ? value(n).replace(/\s+/g, ' ').trim() : '';
            const snippet = rawSnippet.length > 60 ? `${rawSnippet.slice(0, 57)}...` : rawSnippet;
            const where = n
                ? `disallowed ${n.name}${snippet ? ` ("${snippet}")` : ''}`
                : 'disallowed syntax';
            const extra = detail ? ` (${detail})` : '';
            throw new Error(`Unsupported Python case form in stub "${nodeId}": ${where}${extra}.`);
        };
        const bind = (n: Node | null, locals: Set<string>) => {
            if (!n || n.name !== 'VariableName' || !/^[A-Za-z][A-Za-z0-9_]*$|^_$/.test(value(n))
                || functions.has(value(n)) || exceptions.has(value(n)) || value(n) === 'pytest') return reject(n, 'invalid binding target');
            locals.add(value(n));
        };
        const visit = (n: Node, locals: Set<string>): void => {
            if (n.type.isError) reject(n, 'syntax error');
            if (n.name === 'ImportStatement' && /^import[ \t]+pytest$/.test(value(n))) return;
            if (n.name === 'AssignStatement') {
                const lhs = n.firstChild;
                const op = lhs?.nextSibling;
                const rhs = op?.nextSibling;
                if (!lhs || !op || value(op) !== '=' || !rhs || rhs.nextSibling) return reject(n, 'only simple assignments are allowed');
                visit(rhs, locals);
                if (lhs.name === 'VariableName') bind(lhs, locals);
                else if (lhs.name === 'MemberExpression') visit(lhs, locals);
                else reject(lhs, 'invalid assignment target');
                return;
            }
            if (n.name === 'ArrayComprehensionExpression') {
                const expr = n.firstChild?.nextSibling;
                const clause = expr?.nextSibling;
                const variable = clause?.nextSibling;
                const iterable = variable?.nextSibling?.nextSibling;
                if (!expr || clause?.name !== 'for' || !variable || variable.nextSibling?.name !== 'in'
                    || !iterable || iterable.nextSibling?.name !== ']') return reject(n, 'only simple list comprehensions are allowed');
                visit(iterable, locals);
                const inner = new Set(locals);
                bind(variable, inner);
                visit(expr, inner);
                return;
            }
            if (n.name === 'CallExpression') {
                const callee = n.firstChild;
                const args = callee?.nextSibling;
                if (!callee || args?.name !== 'ArgList' || args.nextSibling) return reject(n, 'invalid call expression');
                if (value(callee) === 'pytest.raises') {
                    const exception = args.firstChild?.nextSibling;
                    if (n.parent?.name !== 'WithStatement' || exception?.name !== 'VariableName'
                        || !exceptions.has(value(exception)) || exception.nextSibling?.name !== ')') reject(n, 'use "with pytest.raises(<ExceptionType>):" with a single built-in exception');
                } else {
                    if (!(callee.name === 'VariableName' && functions.has(value(callee))) && value(callee) !== 'pytest.approx') reject(callee, 'callable is not allowed in stub cases');
                    visit(args, locals);
                }
                return;
            }
            if (n.name === 'WithStatement' && value(n.firstChild?.nextSibling?.firstChild ?? n) !== 'pytest.raises') reject(n, 'only "with pytest.raises(...)" is allowed');
            if (n.name === 'VariableName') {
                if (!locals.has(value(n)) && !(n.parent?.name === 'ArgList' && n.nextSibling?.name === 'AssignOp')) reject(n, 'unbound identifier');
                return;
            }
            if (leaves.has(n.name)) return;
            if (n.name === 'MemberExpression' ? n.firstChild?.nextSibling?.name !== '[' : !containers.has(n.name)) reject(n);
            for (let child = n.firstChild; child; child = child.nextSibling) visit(child, locals);
        };
        visit(tree.topNode, new Set());
    }

    override buildStubNode(options: BuildStubNodeOptions): BuildStubNodeResult {
        const stubBody = (options.body ?? 'raise NotImplementedError').replace(/\r\n?/g, '\n').trim();
        const initialNode = nodeFromPythonSignature(options.signature, options.intent);
        const leafName = options.name.split('/').pop() ?? options.name;
        if (initialNode.name !== options.name && leafName !== initialNode.name) {
            throw new Error(`Signature function name "${initialNode.name}" does not match provided name "${options.name}".`);
        }
        const validation = validatePythonStubBody(options.signature, stubBody);
        if (!validation.valid) {
            throw new Error(validation.reason);
        }
        const header = options.signature.replace(/\r\n?/g, '\n').trim().replace(/:$/, '').trimEnd();
        const bodyLines = stubBody.split('\n').map(l => l.startsWith('    ') ? l : `    ${l}`);
        return {
            node: initialNode,
            code: [`${header}:`, ...bodyLines],
            kind: options.existingNode?.kind,
            extra: { ...(options.existingNode?.extra ?? {}) },
        };
    }

    override stubifyTargetSource(rawSource: string, unit: ParsedUnit): string {
        const { tree, insertedOffsets, errors } = parseNormalizedPython(rawSource);
        if (errors.length === 0) {
            let funcNode = tree.topNode.firstChild;
            while (funcNode && funcNode.name === 'Comment') funcNode = funcNode.nextSibling;
            if (funcNode?.name === 'DecoratedStatement') {
                let inner = funcNode.firstChild;
                while (inner && inner.name !== 'FunctionDefinition') inner = inner.nextSibling;
                funcNode = inner;
            }
            if (funcNode?.name === 'FunctionDefinition') {
                let bodyNode = funcNode.firstChild;
                while (bodyNode && bodyNode.name !== 'Body') bodyNode = bodyNode.nextSibling;
                if (bodyNode) {
                    const headerEnd = mapNormalizedOffset(bodyNode.from, insertedOffsets);
                    return `${rawSource.slice(0, headerEnd).trimEnd()}:\n    raise NotImplementedError`;
                }
            }
        }
        const decLines = (unit.decorators ?? []).map(d => `@${d}`);
        const sig = unit.signature?.trim().replace(/:\s*$/, '') || `def ${unit.name}(${unit.parameters ?? ''})${unit.returnAnnotation ? ` -> ${unit.returnAnnotation}` : ''}`;
        return [...decLines, `${sig}:`, '    raise NotImplementedError'].join('\n');
    }

    override formatNeighborFallbackSignature(unit: ParsedUnit, includeSuffix = false): string {
        let sig = unit.signature;
        if (!sig) {
            const params = unit.parameters ?? '';
            const ret = unit.returnAnnotation ? ` -> ${unit.returnAnnotation}` : '';
            sig = `def ${unit.name}(${params})${ret}`;
        }
        if (sig.endsWith(':')) sig = sig.slice(0, -1).trimEnd();
        return includeSuffix ? `${sig}:` : sig;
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
        const isPatch = Boolean(patchInstructions?.trim());
        const unitLabel = ownerClassName ? `method for class ${ownerClassName}` : 'function';
        const headerTask = isPatch
            ? (omitUnitCheck
                ? `Apply the surgical patch below to the existing Python ${unitLabel} (keep untouched logic intact).`
                : `Apply the surgical patch below to the existing Python ${unitLabel} and output its pytest unit check.`)
            : (omitUnitCheck
                ? `Implement the Python ${unitLabel} below (JPL-60, <=60 lines).`
                : `Implement the Python ${unitLabel} below and its pytest unit check (JPL-60, <=60 lines).`);
        const mockScopeRule = ownerClassName
            ? `- Pytest check: define \`def test_${targetName}():\` constructing \`${ownerClassName}\` (use pytest.approx for floats). Module deps live in \`${ownerClassName}.__module__\`: mock via \`monkeypatch.setattr(sys.modules[${ownerClassName}.__module__], "<dep>", ...)\` or sibling via \`monkeypatch.setattr(${ownerClassName}, "<sibling>", ...)\` — NEVER \`patch("${targetName}.<dep>")\` or \`sys.modules[__name__]\`.`
            : `- Pytest check: define \`def test_${targetName}():\` verifying contract/cases (use pytest.approx for floats). Target and deps live in \`${targetName}.__module__\`: mock via \`monkeypatch.setattr(sys.modules[${targetName}.__module__], "<dep>", ...)\` — NEVER \`patch("${targetName}.<dep>")\` or \`sys.modules[__name__]\`.`;
        const outputLines = [
            `Output format:`,
            `### Implementation`,
            `\`\`\`python`,
            `def ${targetName}(...):`,
            `    ...`,
            `\`\`\``,
            ...(omitUnitCheck ? [] : [
                `### Unit Check`,
                `\`\`\`python`,
                `def test_${targetName}():`,
                `    ...`,
                `\`\`\``,
            ]),
        ];
        return [
            `Constrained local forge engine (JPL-60). ${headerTask}`,
            `Intent: ${intent}`,
            contract ? `Contract: ${contract}` : '',
            isPatch ? `### Patch Instructions\n${patchInstructions!.trim()}` : '',
            requiredSignature ? `### Required Updated Signature\n\`\`\`python\n${requiredSignature.trim()}\n\`\`\`` : '',
            targetImports.length > 0 ? `Pre-declared imports (already at module top): ${targetImports.join('; ')}` : '',
            casesFormatted ? `Structured Cases:\n${casesFormatted}` : '',
            feedbackFormatted,
            [
                `Rules:`,
                `- Preserve decorators, name, signature, and parameter/return types${requiredSignature ? ' (matching Required Updated Signature)' : ''}; <=60 lines, bounded control flow (JPL-60).`,
                ownerClassName
                    ? `- Output ONLY the unindented \`def ${targetName}(...):\` method (no \`class ${ownerClassName}:\` wrapper).`
                    : '',
                ownerClassName
                    ? `- ${ownerClassName} and listed dependencies are already in scope; NEVER import from slate.* or redefine listed dependencies.`
                    : `- Listed dependencies are already in scope; NEVER import from slate.* or redefine listed dependencies.`,
                !omitUnitCheck ? mockScopeRule : '',
            ].filter(Boolean).join('\n'),
            ownerFrameSection,
            siblingSection,
            neighborSection,
            signatureOnlySection,
            `${isPatch ? '### Current Implementation' : '### Target stub'}: ${targetUnit.qualifiedName}\n\`\`\`python\n${promptTargetSource}\n\`\`\``,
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
        const classIdx = lines.findIndex(line => /^\s*class\b/.test(line));
        const headerEndIdx = classIdx >= 0 ? classIdx : 0;
        const headerLines = lines.slice(0, headerEndIdx + 1);
        const bodyLines = lines.slice(headerEndIdx + 1).filter(line => line.trim().length > 0);
        if (bodyLines.length === 0) {
            return `### Owning class frame: ${ownerClassName}\n\`\`\`python\n${headerLines.join('\n')}\n\`\`\``;
        }
        const referencedIds = new Set<string>();
        for (const m of relevanceText.matchAll(/\bself\.([A-Za-z_][A-Za-z0-9_]*)\b/g)) referencedIds.add(m[1]);
        for (const m of relevanceText.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g)) referencedIds.add(m[1]);

        const relevantBody: string[] = [];
        const otherBody: string[] = [];
        const fieldLineRe = /^\s*(?:self\.)?([A-Za-z_][A-Za-z0-9_]*)\s*(?::|=)/;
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
            compactedLines.push(`    # ... (${omittedCount} frame line(s) omitted)`);
        }
        return `### Owning class frame: ${ownerClassName}\n\`\`\`python\n${compactedLines.join('\n')}\n\`\`\``;
    }

    override stripModelEnvelope(value: string): string {
        const trimmed = value.trim();
        const fenced = trimmed.match(/^```(?:python)?\s*\n([\s\S]*?)\n```$/i);
        return (fenced?.[1] ?? trimmed).trim();
    }

    override parseForgeCandidate(raw: string): ForgeCandidateInput {
        const text = raw.trim();
        const testSplitRegex = /\n(?=(?:async\s+)?def\s+test_)/i;
        const allFencesRegex = /```(?:python)?\s*\n([\s\S]*?)\n```/gi;
        const implHeaderRegex = /(?:^|\n)###\s*(?:Implementation|Function|Code)[\s\S]*?(?=(?:\n###\s*(?:Unit\s*Check|Check|Test|Tests|Pytest)|$))/i;
        const checkHeaderRegex = /(?:^|\n)###\s*(?:Unit\s*Check|Check|Test|Tests|Pytest)([\s\S]*)$/i;
        const sectionFenceRegex = /(?:^|\r?\n)```(?:python)?[ \t]*\r?\n([\s\S]*?)\r?\n```(?=[ \t]*(?:\r?\n|$))/i;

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
        const hoisted = this.hoistCandidateImports(candidate.implementation, candidate.check);
        if (hoisted.forbiddenImports.length > 0) {
            diagnostics.push(
                `Candidate must not import internal Slate modules (${hoisted.forbiddenImports.join(', ')}); target and dependency functions are already in scope.`,
            );
        }

        const cleanImpl = hoisted.implementation;
        const implText = cleanImpl.endsWith('\n') ? cleanImpl : `${cleanImpl}\n`;
        const parsedImpl = parseModule(implText, '<candidate>', targetUnit.name);
        if (!parsedImpl.valid) {
            diagnostics.push('Candidate implementation is not valid Python.');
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
                findNestedPythonDefinitions(implText).filter(name => declaredDepNames.has(name)),
            ));
            if (redefined.length > 0) {
                diagnostics.push(
                    `Candidate must call declared dependencies (${redefined.join(', ')}) already in scope instead of redefining them locally.`,
                );
            }
        }

        const implUnits = parsedImpl.units.filter(u => u.parentId === null);
        if (implUnits.length !== 1 || implUnits[0].name !== targetUnit.name) {
            diagnostics.push(`Candidate must contain exactly one function definition named "${targetUnit.name}".`);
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
            const expectedDecorators = (targetUnit.decorators ?? []).map(d => d.trim()).filter(Boolean);
            const actualDecorators = (generatedUnit.decorators ?? []).map(d => d.trim()).filter(Boolean);
            if (
                expectedDecorators.length !== actualDecorators.length
                || expectedDecorators.some((dec, idx) => dec !== actualDecorators[idx])
            ) {
                diagnostics.push(
                    `Candidate decorators (${actualDecorators.join(', ') || 'none'}) do not match target (${expectedDecorators.join(', ') || 'none'}).`,
                );
            }
            if (targetUnit.params && generatedUnit.params) {
                if (generatedUnit.params.length !== targetUnit.params.length) {
                    diagnostics.push(`Candidate parameter count does not match target stub (expected ${targetUnit.params.length}, got ${generatedUnit.params.length}).`);
                } else {
                    for (let i = 0; i < targetUnit.params.length; i++) {
                        const tp = targetUnit.params[i];
                        const gp = generatedUnit.params[i];
                        if (gp.name !== tp.name) {
                            diagnostics.push(`Candidate parameter ${i + 1} named "${gp.name}" does not match target parameter "${tp.name}".`);
                        }
                        if ((gp.kind ?? 'keyword') !== (tp.kind ?? 'keyword')) {
                            diagnostics.push(`Candidate parameter "${tp.name}" kind "${gp.kind ?? 'keyword'}" does not match target "${tp.kind ?? 'keyword'}".`);
                        }
                        if (normalizePythonDefaultExpr(gp.default) !== normalizePythonDefaultExpr(tp.default)) {
                            diagnostics.push(`Candidate parameter "${tp.name}" default value "${gp.default ?? ''}" does not match target "${tp.default ?? ''}".`);
                        }
                        if ((gp.annotation ?? '').trim() !== (tp.annotation ?? '').trim()) {
                            diagnostics.push(`Candidate parameter "${tp.name}" type annotation "${gp.annotation ?? ''}" does not match target "${tp.annotation ?? ''}".`);
                        }
                    }
                }
            }
            const expectedRet = (targetUnit.returnAnnotation ?? '').trim();
            const actualRet = (generatedUnit.returnAnnotation ?? '').trim();
            if (expectedRet !== actualRet) {
                diagnostics.push(`Candidate return type annotation "${actualRet}" does not match target "${expectedRet}".`);
            }
        }

        let checkLineCount: number | undefined;
        if (candidate.check) {
            const checkText = candidate.check.endsWith('\n') ? candidate.check : `${candidate.check}\n`;
            const parsedCheck = parseModule(checkText, '<check>');
            if (!parsedCheck.valid) {
                diagnostics.push('Candidate unit check is not valid Python.');
            } else {
                const hasTestFunction = parsedCheck.units.some(u =>
                    (u.parentId === null && (u.kind === 'function' || u.kind === 'method') && (u.name.startsWith('test_') || u.name.startsWith('test')))
                    || (u.kind === 'class' && u.name.startsWith('Test')),
                );
                if (!hasTestFunction) {
                    diagnostics.push('Candidate unit check must define at least one top-level pytest test function (e.g. def test_...(): ...).');
                }
            }
            const checkLines = candidate.check.replace(/\r\n?/g, '\n').split('\n');
            while (checkLines.length > 0 && checkLines[checkLines.length - 1].trim() === '') checkLines.pop();
            checkLineCount = checkLines.length;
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
        const hoisted = hoistLeadingPythonImports(implementation);
        if (!check) return hoisted;
        const forbiddenSet = new Set<string>(hoisted.forbiddenImports);
        for (const bad of findForbiddenSlateImports(check)) forbiddenSet.add(bad);
        return {
            implementation: hoisted.implementation,
            imports: hoisted.imports,
            forbiddenImports: Array.from(forbiddenSet),
        };
    }

    override findNestedDefinitions(code: string): string[] {
        return findNestedPythonDefinitions(code);
    }

    override isSupportedSourceFile(filePath: string): boolean {
        return filePath.endsWith('.py');
    }

    override isTestFile(fileName: string, inTestRoot = true): boolean {
        if (inTestRoot) {
            return fileName.endsWith('.py') && fileName !== '__init__.py' && fileName !== 'conftest.py';
        }
        return fileName.startsWith('test_') || fileName.endsWith('_test.py');
    }

    override extractTestBodyText(content: string, relativePath: string): { hasExecutableTests: boolean; text: string } {
        const parsed = parseModule(content, relativePath);
        if (parsed.valid) {
            const lines = content.replace(/\r\n?/g, '\n').split('\n');
            const classesWithInit = new Set<string>();
            for (const unit of parsed.units) {
                if (unit.kind === 'method' && unit.name === '__init__' && unit.parentId !== null) {
                    classesWithInit.add(unit.parentId);
                }
            }
            const collectableClassIds = new Set<string>();
            for (const unit of parsed.units) {
                if (
                    unit.kind === 'class'
                    && unit.parentId === null
                    && unit.name.startsWith('Test')
                    && !classesWithInit.has(unit.id)
                ) {
                    collectableClassIds.add(unit.id);
                }
            }
            const testChunks: string[] = [];
            for (const unit of parsed.units) {
                const isTopTestFn = unit.kind === 'function' && unit.parentId === null && unit.name.startsWith('test_');
                const isCollectableTestMethod = unit.kind === 'method'
                    && unit.parentId !== null
                    && unit.name.startsWith('test_')
                    && collectableClassIds.has(unit.parentId);
                if (isTopTestFn || isCollectableTestMethod) {
                    const start = Math.max(0, unit.ranges.declaration.start.line);
                    const end = Math.min(lines.length - 1, unit.ranges.declaration.end.line);
                    testChunks.push(lines.slice(start, end + 1).join('\n'));
                }
            }
            return { hasExecutableTests: testChunks.length > 0, text: testChunks.join('\n') };
        }
        const hasPyTests = /^\s*(?:async\s+)?def\s+test_[A-Za-z0-9_]*\s*\(/m.test(content);
        return { hasExecutableTests: hasPyTests, text: content };
    }

    override hasExecutableCodeContent(raw: string): boolean {
        const lines = raw.replace(/\r\n?/g, '\n').split('\n');
        return lines.some(line => {
            const trimmed = line.trim();
            return trimmed.length > 0 && !trimmed.startsWith('#') && trimmed !== 'pass' && trimmed !== '...';
        });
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
            const hasInlineParams = Object.keys(rec).some(k => !PY_CASE_METADATA_KEYS.has(k));
            return (inputs !== null && typeof inputs === 'object') || hasInlineParams;
        });
    }

    override hasExecutableNodeCheck(node: SlateNode): boolean {
        if (!Array.isArray(node.check) || node.check.length === 0) return false;
        const checkText = node.check.join('\n');
        if (checkText.trim().length === 0) return false;
        const parsed = parseModule(checkText, '<node.check>');
        if (!parsed.valid) return false;
        return this.extractTestBodyText(checkText, '<node.check>').hasExecutableTests;
    }

    override extractIdentifiers(code: string): Set<string> {
        return identifierNames(code);
    }

    override computeUnitMetrics(node: Pick<SlateNode, 'code'> & Partial<Pick<SlateNode, 'name' | 'kind' | 'classOwner' | 'language'>>): UnitMetrics {
        const lines = Array.isArray(node.code) ? node.code.flatMap(l => String(l).split(/\r?\n/)) : [];
        const raw = codeText(node);
        const executableLines = lines.filter(l => {
            const trimmed = l.trim();
            return trimmed.length > 0 && !trimmed.startsWith('#');
        }).length;

        const BUILTIN_PY_TYPES = new Set([
            'self', 'cls', 'int', 'float', 'str', 'bool', 'bytes', 'bytearray', 'None', 'Any',
            'object', 'list', 'dict', 'set', 'tuple', 'frozenset', 'type', 'Exception',
            'List', 'Dict', 'Set', 'Tuple', 'Optional', 'Union', 'Callable', 'Iterable',
            'Iterator', 'Sequence', 'Mapping', 'MutableMapping', 'Literal', 'Final', 'ClassVar', 'Self',
        ]);
        let cyclomatic = 1;
        let maxNesting = 0;
        const fieldAccesses = new Set<string>();
        const siblingCalls = new Set<string>();
        const externalTypes = new Set<string>();

        const tree = pythonParser.parse(raw);
        const NESTING_NODES = new Set(['IfStatement', 'ForStatement', 'WhileStatement', 'TryStatement', 'WithStatement', 'MatchStatement']);

        const collectTypes = (sn: SyntaxNode) => {
            if (sn.name === 'VariableName') {
                const text = raw.slice(sn.from, sn.to);
                if (text && !BUILTIN_PY_TYPES.has(text) && text !== node.name) {
                    externalTypes.add(text);
                }
            }
            for (let ch = sn.firstChild; ch; ch = ch.nextSibling) collectTypes(ch);
        };

        const visit = (sn: SyntaxNode, depth: number) => {
            const isNesting = NESTING_NODES.has(sn.name);
            const nextDepth = isNesting ? depth + 1 : depth;
            if (isNesting && nextDepth > maxNesting) maxNesting = nextDepth;

            if (
                sn.name === 'IfStatement'
                || sn.name === 'ForStatement'
                || sn.name === 'WhileStatement'
                || sn.name === 'ConditionalExpression'
                || sn.name === 'CaseClause'
                || sn.name === 'elif'
                || sn.name === 'except'
            ) {
                cyclomatic++;
            } else if (sn.name === 'BinaryExpression') {
                for (let ch = sn.firstChild; ch; ch = ch.nextSibling) {
                    if (ch.name === 'and' || ch.name === 'or') cyclomatic++;
                }
            } else if (sn.name === 'TypeDef') {
                collectTypes(sn);
            } else if (sn.name === 'MemberExpression') {
                const obj = sn.firstChild;
                const prop = sn.lastChild;
                if (obj?.name === 'VariableName' && prop?.name === 'PropertyName') {
                    const objName = raw.slice(obj.from, obj.to);
                    const propName = raw.slice(prop.from, prop.to);
                    if (objName === 'self' || objName === 'cls') {
                        const isCallee = sn.parent?.name === 'CallExpression' && sn.parent.firstChild?.from === sn.from;
                        if (isCallee) siblingCalls.add(propName);
                        else fieldAccesses.add(propName);
                    }
                }
            }

            for (let ch = sn.firstChild; ch; ch = ch.nextSibling) {
                visit(ch, nextDepth);
            }
        };
        visit(tree.topNode, 0);

        return {
            loc: lines.length,
            executableLines,
            cyclomatic,
            maxNesting,
            fieldAccesses: [...fieldAccesses].sort(),
            siblingCalls: [...siblingCalls].sort(),
            externalTypes: [...externalTypes].sort(),
            isConstructor: Boolean(node.classOwner && node.name === this.constructorLeafName),
        };
    }

    override getSemanticProvider(): SemanticProvider {
        return this.semanticProvider;
    }

    override isValidSingleLineExpr(expr: string): boolean {
        if (typeof expr !== 'string') return false;
        const trimmed = expr.trim();
        if (!trimmed || /[\r\n]/.test(trimmed) || trimmed.endsWith('\\')) return false;
        const tree = pythonParser.parse(`${trimmed}\n`);
        const top = tree.topNode;
        const first = top.firstChild;
        if (!first || first.nextSibling !== null || first.name !== 'ExpressionStatement') return false;
        if (first.from !== 0 || first.to !== trimmed.length) return false;
        const cursor = tree.cursor();
        const visit = (): boolean => {
            if (cursor.type.isError || cursor.name === 'Comment' || cursor.name === 'YieldExpression' || cursor.name === 'AwaitExpression') {
                return false;
            }
            if (cursor.firstChild()) {
                do {
                    if (!visit()) return false;
                } while (cursor.nextSibling());
                cursor.parent();
            }
            return true;
        };
        return visit();
    }

    override formatGeneratedHeader(targetPath?: string): string {
        return formatGeneratedHeaderForLanguage(targetPath ?? 'python');
    }

    override isGeneratedFile(content: string): boolean {
        return isSlateGeneratedContent(content);
    }

    override dispose(): void {
        this.inner.dispose();
    }
}
