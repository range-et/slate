import { createHash } from 'crypto';

import { parser } from '@lezer/python';
import type { SyntaxNode, Tree } from '@lezer/common';

import type { ParseModuleResult, ParsedUnit, SourcePosition, SourceProposal, SourceRange, UnitParam } from './harness_protocol';

type ParsedDetails = ParseModuleResult & {
    tree: Tree;
    offsets: Map<string, {
        code: { from: number; to: number };
    }>;
};

export class AdapterError extends Error {}

export function sourceHash(source: string): `sha256:${string}` {
    return `sha256:${createHash('sha256').update(source, 'utf8').digest('hex')}`;
}

function stableId(documentPath: string, kind: ParsedUnit['kind'], qualifiedName: string): string {
    const hex = createHash('sha1').update(`slate:${documentPath}:${kind}:${qualifiedName}`).digest('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function lineStarts(source: string): number[] {
    const starts = [0];
    for (let index = 0; index < source.length; index++) {
        if (source[index] === '\n') starts.push(index + 1);
    }
    return starts;
}

function positionAt(starts: number[], offset: number): SourcePosition {
    let low = 0;
    let high = starts.length;
    while (low + 1 < high) {
        const middle = Math.floor((low + high) / 2);
        if (starts[middle] <= offset) low = middle;
        else high = middle;
    }
    return { line: low, character: offset - starts[low] };
}

function rangeAt(starts: number[], from: number, to: number): SourceRange {
    return { start: positionAt(starts, from), end: positionAt(starts, to) };
}

function directChildren(node: SyntaxNode): SyntaxNode[] {
    const children: SyntaxNode[] = [];
    for (let child = node.firstChild; child; child = child.nextSibling) children.push(child);
    return children;
}

function firstDirect(node: SyntaxNode, name: string): SyntaxNode | null {
    return directChildren(node).find(child => child.name === name) ?? null;
}

function meaningfulEnd(source: string, to: number): number {
    while (to > 0 && (source[to - 1] === '\n' || source[to - 1] === '\r')) to--;
    return to;
}

function declarationIndent(source: string, from: number): string {
    const lineStart = source.lastIndexOf('\n', from - 1) + 1;
    return source.slice(lineStart, from).match(/^[ \t]*/)?.[0] ?? '';
}

function normalizeParameters(raw: string): string {
    const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const lines = normalized.split('\n');
    if (lines.length === 1) return normalized;
    if (lines[0].trim() === '') lines.shift();
    const closedOnOwnLine = lines.at(-1)?.trim() === '';
    if (closedOnOwnLine) lines.pop();
    const indents = lines.filter(line => line.trim()).map(line => line.match(/^[ \t]*/)?.[0].length ?? 0);
    const common = indents.length ? Math.min(...indents) : 0;
    const value = lines.map(line => line.slice(common)).join('\n');
    return closedOnOwnLine ? `${value}\n` : value;
}

/**
 * Normalizes trailing-dot Python float literals (e.g., `0.`, `1.`, `[1., 0.]`) to `0.0` outside strings and comments
 * so `@lezer/python` (which rejects `1.` without a trailing fractional digit) can parse valid Python modules and stubs.
 */
export function normalizeTrailingDotFloats(source: string): { text: string; insertedOffsets: number[] } {
    const out: string[] = [];
    const insertedOffsets: number[] = [];
    let outLen = 0;
    let i = 0;

    const pushSlice = (from: number, to: number) => {
        if (to <= from) return;
        out.push(source.slice(from, to));
        outLen += to - from;
    };

    while (i < source.length) {
        const ch = source[i];
        if (ch === '#') {
            const nl = source.indexOf('\n', i);
            const end = nl >= 0 ? nl : source.length;
            pushSlice(i, end);
            i = end;
            continue;
        }

        let quotePrefixLen = -1;
        if (ch === '\'' || ch === '"') {
            quotePrefixLen = 0;
        } else if (i === 0 || !/[A-Za-z0-9_]/.test(source[i - 1])) {
            const prefixMatch = source.slice(i, i + 3).match(/^(rf|fr|rb|br|[rufb])(['"])/i);
            if (prefixMatch) {
                quotePrefixLen = prefixMatch[1].length;
            }
        }
        if (quotePrefixLen >= 0) {
            const quotePos = i + quotePrefixLen;
            const quoteChar = source[quotePos];
            const isTriple = source.slice(quotePos, quotePos + 3) === quoteChar.repeat(3);
            let j = quotePos + (isTriple ? 3 : 1);
            while (j < source.length) {
                if (source[j] === '\\') {
                    j += 2;
                    continue;
                }
                if (isTriple) {
                    if (source.slice(j, j + 3) === quoteChar.repeat(3)) {
                        j += 3;
                        break;
                    }
                    j++;
                } else {
                    if (source[j] === quoteChar) {
                        j++;
                        break;
                    }
                    if (source[j] === '\n' || source[j] === '\r') {
                        break;
                    }
                    j++;
                }
            }
            pushSlice(i, j);
            i = j;
            continue;
        }

        if (ch >= '0' && ch <= '9') {
            const prev = i > 0 ? source[i - 1] : '';
            let j = i + 1;
            while (j < source.length && ((source[j] >= '0' && source[j] <= '9') || source[j] === '_')) {
                j++;
            }
            if (!/[A-Za-z0-9_.]/.test(prev) && source[j - 1] !== '_' && source[j] === '.') {
                const next = j + 1 < source.length ? source[j + 1] : '';
                if (!/[A-Za-z0-9_.]/.test(next)) {
                    pushSlice(i, j + 1);
                    insertedOffsets.push(outLen);
                    out.push('0');
                    outLen += 1;
                    i = j + 1;
                    continue;
                }
            }
            pushSlice(i, j);
            i = j;
            continue;
        }

        let j = i + 1;
        while (j < source.length) {
            const c = source[j];
            if (c === '#' || c === '\'' || c === '"' || (c >= '0' && c <= '9') || c === 'r' || c === 'R' || c === 'u' || c === 'U' || c === 'f' || c === 'F' || c === 'b' || c === 'B') {
                break;
            }
            j++;
        }
        pushSlice(i, j);
        i = j;
    }

    return { text: out.join(''), insertedOffsets };
}

/** Maps a character offset in normalized Python text back to the original unnormalized source offset. */
export function mapNormalizedOffset(normOffset: number, insertedOffsets: readonly number[]): number {
    if (insertedOffsets.length === 0) return normOffset;
    let low = 0;
    let high = insertedOffsets.length;
    while (low < high) {
        const mid = (low + high) >>> 1;
        if (insertedOffsets[mid] < normOffset) low = mid + 1;
        else high = mid;
    }
    return normOffset - low;
}

/**
 * Parses Python source with `@lezer/python`, falling back to trailing-dot float normalization only
 * when the raw source has syntax errors that normalization resolves cleanly.
 */
export function parseNormalizedPython(source: string): {
    tree: Tree;
    text: string;
    insertedOffsets: number[];
    errors: SyntaxNode[];
} {
    const tree = parser.parse(source);
    const errors = syntaxErrors(tree);
    if (errors.length === 0) {
        return { tree, text: source, insertedOffsets: [], errors };
    }
    const normalized = normalizeTrailingDotFloats(source);
    if (normalized.insertedOffsets.length > 0) {
        const normTree = parser.parse(normalized.text);
        const normErrors = syntaxErrors(normTree);
        if (normErrors.length === 0) {
            return {
                tree: normTree,
                text: normalized.text,
                insertedOffsets: normalized.insertedOffsets,
                errors: [],
            };
        }
    }
    return { tree, text: source, insertedOffsets: [], errors };
}

/** Parses Python source to a Lezer `Tree`, normalizing trailing-dot float literals when needed. */
export function parseNormalizedPythonTree(source: string): Tree {
    return parseNormalizedPython(source).tree;
}

/** Split a ParamList at top-level commas; a lone `/` marks the preceding params positional-only. */
function structuredParams(list: SyntaxNode, source: string, insertedOffsets: readonly number[] = []): UnitParam[] {
    const mapOffset = (offset: number) => mapNormalizedOffset(offset, insertedOffsets);
    const params: UnitParam[] = [];
    const children = directChildren(list).filter(child => child.name !== '(' && child.name !== ')');
    let group: SyntaxNode[] = [];
    let from = mapOffset(list.from) + 1;
    const flush = (to: number) => {
        const text = source.slice(from, to).trim();
        if (text === '/') params.forEach(param => { if (param.kind === 'keyword') param.kind = 'positional'; });
        const name = group.find(child => child.name === 'VariableName');
        if (name) {
            const type = group.find(child => child.name === 'TypeDef');
            const assign = group.findIndex(child => child.name === 'AssignOp');
            const star = group.find(child => child.name === '*' || child.name === '**');
            params.push({
                name: source.slice(mapOffset(name.from), mapOffset(name.to)),
                annotation: type ? source.slice(mapOffset(type.from), mapOffset(type.to)).replace(/^\s*:\s*/, '').trim() : null,
                default: assign >= 0 && group[assign + 1]
                    ? source.slice(mapOffset(group[assign + 1].from), mapOffset(group.at(-1)!.to)).trim()
                    : null,
                kind: star?.name === '**' ? 'kwvar' : star ? 'var' : 'keyword',
            });
        }
        group = [];
    };
    for (const child of children) {
        if (child.name === ',') {
            flush(mapOffset(child.from));
            from = mapOffset(child.to);
        } else {
            group.push(child);
        }
    }
    flush(mapOffset(list.to) - 1);
    return params;
}

function syntaxErrors(tree: Tree): SyntaxNode[] {
    const errors: SyntaxNode[] = [];
    const cursor = tree.cursor();
    const visit = () => {
        if (cursor.type.isError) errors.push(cursor.node);
        if (cursor.firstChild()) {
            do visit(); while (cursor.nextSibling());
            cursor.parent();
        }
    };
    visit();
    return errors;
}

// nodeId: when parsing a slate/nodes file, the top-level definition named like
// the file (the last path segment of nodeId) takes nodeId as its durable id.
function parseDetailed(source: string, documentPath: string, nodeId?: string): ParsedDetails {
    const nodeName = nodeId?.split('/').pop();
    const { tree, insertedOffsets, errors } = parseNormalizedPython(source);
    const starts = lineStarts(source);
    if (errors.length > 0) {
        const first = errors[0];
        return {
            path: documentPath,
            sourceHash: sourceHash(source),
            valid: false,
            units: [],
            diagnostics: [{
                code: 'python-syntax',
                message: 'Python syntax could not be parsed at this position.',
                range: rangeAt(starts, first.from, Math.max(first.from, first.to)),
            }],
            tree,
            offsets: new Map(),
        };
    }

    const mapOffset = (offset: number) => mapNormalizedOffset(offset, insertedOffsets);
    const units: ParsedUnit[] = [];
    const offsets: ParsedDetails['offsets'] = new Map();

    const addUnit = (node: SyntaxNode, wrapper: SyntaxNode, parent: ParsedUnit | null): ParsedUnit => {
        const isClass = node.name === 'ClassDefinition';
        const nameNode = firstDirect(node, 'VariableName');
        if (!nameNode) throw new AdapterError(`Python declaration in ${documentPath} has no name`);
        const nameFrom = mapOffset(nameNode.from);
        const nameTo = mapOffset(nameNode.to);
        const name = source.slice(nameFrom, nameTo);
        const qualifiedName = parent ? `${parent.qualifiedName}.${name}` : name;
        let kind: ParsedUnit['kind'];
        if (isClass) kind = parent ? 'nested_class' : 'class';
        else if (parent && ['class', 'nested_class'].includes(parent.kind)) kind = 'method';
        else kind = parent ? 'nested_function' : 'function';
        const isNode = !parent && nodeName !== undefined && name === nodeName;
        const id = isNode ? nodeId! : stableId(documentPath, kind, qualifiedName);
        const declarationFrom = mapOffset(wrapper.from);
        const declarationTo = meaningfulEnd(source, mapOffset(node.to));
        const declaration = rangeAt(starts, declarationFrom, declarationTo);
        const decorators = wrapper.name === 'DecoratedStatement'
            ? directChildren(wrapper)
                .filter(child => child.name === 'Decorator')
                .map(child => source.slice(mapOffset(child.from), mapOffset(child.to)).trim().replace(/^@/, ''))
            : [];
        const unit: ParsedUnit = {
            id,
            identity: isNode ? 'durable' : 'provisional',
            kind,
            name,
            qualifiedName,
            parentId: parent?.id ?? null,
            ranges: {
                name: rangeAt(starts, nameFrom, nameTo),
                declaration,
            },
            annotation: null,
            decorators,
        };
        if (!isClass) {
            const params = firstDirect(node, 'ParamList');
            const returnType = directChildren(node).find(child => child.name === 'TypeDef' && child.from > (params?.to ?? 0));
            const rawParams = params ? source.slice(mapOffset(params.from) + 1, mapOffset(params.to) - 1) : '';
            const parameters = normalizeParameters(rawParams);
            const returnAnnotation = returnType
                ? source.slice(mapOffset(returnType.from), mapOffset(returnType.to)).replace(/^\s*->\s*/, '').trim()
                : null;
            const asynchronous = directChildren(node).some(child => child.name === 'async');
            unit.async = asynchronous;
            unit.parameters = parameters;
            unit.params = params ? structuredParams(params, source, insertedOffsets) : [];
            unit.returnAnnotation = returnAnnotation;
            unit.signature = `${asynchronous ? 'async ' : ''}def ${name}(${parameters})${returnAnnotation ? ` -> ${returnAnnotation}` : ''}`;
        }
        units.push(unit);
        offsets.set(id, {
            code: { from: mapOffset(node.from), to: declarationTo },
        });
        return unit;
    };

    const visit = (node: SyntaxNode, parent: ParsedUnit | null): void => {
        if (node.name === 'DecoratedStatement') {
            const declaration = directChildren(node).find(child =>
                child.name === 'FunctionDefinition' || child.name === 'ClassDefinition'
            );
            if (!declaration) return;
            const unit = addUnit(declaration, node, parent);
            for (const child of directChildren(declaration)) visit(child, unit);
            return;
        }
        if (node.name === 'FunctionDefinition' || node.name === 'ClassDefinition') {
            const unit = addUnit(node, node, parent);
            for (const child of directChildren(node)) visit(child, unit);
            return;
        }
        for (const child of directChildren(node)) visit(child, parent);
    };
    visit(tree.topNode, null);

    return { path: documentPath, sourceHash: sourceHash(source), valid: true, units, diagnostics: [], tree, offsets };
}

export function parseModule(source: string, documentPath = '<memory>', nodeId?: string): ParseModuleResult {
    const { tree: _tree, offsets: _offsets, ...result } = parseDetailed(source, documentPath, nodeId);
    return result;
}

/** One binding of an import statement, normalized to its own line. */
export interface PythonImport {
    /** e.g. `from typing import Dict as D` or `import a.b`. */
    line: string;
    /** Name bound in the importing module; null for `*`. */
    binding: string | null;
    /** Module as written, including leading dots for relative imports. */
    module: string;
    /** Imported name for `from` imports; null for plain `import`. */
    name: string | null;
}

/** Split an import statement (`ImportStatement` node or its text) into one import per binding. */
export function splitImport(statement: string): PythonImport[] {
    const node = parser.parse(statement).topNode.firstChild;
    if (!node || node.name !== 'ImportStatement') return [];
    const tokens = directChildren(node)
        .filter(child => !['(', ')'].includes(child.name))
        .map(child => ({ name: child.name, text: statement.slice(child.from, child.to) }));
    const imports: PythonImport[] = [];
    if (tokens[0]?.name === 'from') {
        const importAt = tokens.findIndex(token => token.name === 'import');
        const module = tokens.slice(1, importAt).map(token => token.text).join('');
        const rest = tokens.slice(importAt + 1);
        for (let index = 0; index < rest.length; index++) {
            const token = rest[index];
            if (token.name === '*') imports.push({ line: `from ${module} import *`, binding: null, module, name: '*' });
            if (token.name !== 'VariableName') continue;
            const alias = rest[index + 1]?.name === 'as' ? rest[index + 2]?.text : undefined;
            imports.push({
                line: `from ${module} import ${token.text}${alias ? ` as ${alias}` : ''}`,
                binding: alias ?? token.text,
                module,
                name: token.text,
            });
            if (alias) index += 2;
        }
        return imports;
    }
    let dotted: string[] = [];
    const flush = (alias?: string) => {
        if (!dotted.length) return;
        const module = dotted.join('.');
        imports.push({ line: `import ${module}${alias ? ` as ${alias}` : ''}`, binding: alias ?? dotted[0], module, name: null });
        dotted = [];
    };
    for (let index = 1; index < tokens.length; index++) {
        const token = tokens[index];
        if (token.name === 'VariableName') dotted.push(token.text);
        else if (token.name === 'as') { flush(tokens[index + 1]?.text); index++; }
        else if (token.name === ',') flush();
    }
    flush();
    return imports;
}

/** Whether a parsed Python module path refers to internal `slate` / `slate.*` pseudo-modules. */
export function isForbiddenSlateModule(moduleName: string): boolean {
    const clean = moduleName.replace(/^\.+/, '');
    return clean === 'slate' || clean.startsWith('slate.');
}

function subtreeHasSyntaxError(node: SyntaxNode): boolean {
    let bad = node.type.isError;
    if (bad) return true;
    const cursor = node.cursor();
    const visit = (): boolean => {
        if (cursor.type.isError) return true;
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

/** Find any `slate` / `slate.*` import statements anywhere inside a Python source string. */
export function findForbiddenSlateImports(source: string): string[] {
    const normalized = source.replace(/\r\n?/g, '\n');
    const found: string[] = [];
    const pushUnique = (line: string) => {
        if (!found.includes(line)) found.push(line);
    };
    const cursor = parser.parse(normalized).cursor();
    do {
        if (cursor.name !== 'ImportStatement') continue;
        const stmt = normalized.slice(cursor.from, cursor.to).trim();
        const items = splitImport(stmt);
        if (items.length > 0) {
            for (const item of items) {
                if (isForbiddenSlateModule(item.module)) pushUnique(item.line);
            }
        } else if (/^\s*(?:from|import)\s+slate(?:\.|\s|,|$)/.test(stmt)) {
            pushUnique(stmt);
        }
    } while (cursor.next());
    return found;
}

/** Hoist valid leading top-level Python imports out of a candidate implementation and flag any `slate.*` imports. */
export function hoistLeadingPythonImports(source: string): {
    implementation: string;
    imports: string[];
    forbiddenImports: string[];
} {
    const normalized = source.replace(/\r\n?/g, '\n');
    const tree = parser.parse(normalized);
    const imports: string[] = [];
    const forbiddenSet = new Set<string>(findForbiddenSlateImports(normalized));
    const stripSpans: Array<{ from: number; to: number }> = [];

    for (const child of directChildren(tree.topNode)) {
        if (child.name === 'Comment') continue;
        if (child.name !== 'ImportStatement') break;
        if (subtreeHasSyntaxError(child)) break;
        const stmt = normalized.slice(child.from, child.to).trim();
        const items = splitImport(stmt);
        if (items.length === 0) break;
        for (const item of items) {
            if (isForbiddenSlateModule(item.module)) {
                forbiddenSet.add(item.line);
            } else if (!imports.includes(item.line)) {
                imports.push(item.line);
            }
        }
        stripSpans.push({ from: child.from, to: child.to });
    }

    let stripped = normalized;
    if (stripSpans.length > 0) {
        let out = '';
        let pos = 0;
        for (const span of stripSpans) {
            out += normalized.slice(pos, span.from);
            pos = span.to;
        }
        out += normalized.slice(pos);
        stripped = out;
    }

    const lines = stripped.split('\n');
    while (lines.length > 0 && lines[0].trim() === '') lines.shift();
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();

    return {
        implementation: lines.join('\n'),
        imports,
        forbiddenImports: Array.from(forbiddenSet),
    };
}

/** Every `VariableName` in the source: references, parameters, and assignment targets. */
export function identifierNames(source: string): Set<string> {
    const names = new Set<string>();
    const { tree, text } = parseNormalizedPython(source);
    const cursor = tree.cursor();
    do {
        if (cursor.name === 'VariableName') names.add(text.slice(cursor.from, cursor.to));
    } while (cursor.next());
    return names;
}

/** Names bound by top-level statements: assignment targets, definitions (also conditional ones), and imports. */
export function topLevelBindings(source: string): Set<string> {
    const names = new Set<string>();
    const { tree, text } = parseNormalizedPython(source);
    const visit = (node: SyntaxNode) => {
        if (node.name === 'AssignStatement') {
            const assignAt = directChildren(node).map(child => child.name).lastIndexOf('AssignOp');
            directChildren(node).slice(0, assignAt)
                .filter(child => child.name === 'VariableName')
                .forEach(child => names.add(text.slice(child.from, child.to)));
        } else if (node.name === 'FunctionDefinition' || node.name === 'ClassDefinition') {
            const name = firstDirect(node, 'VariableName');
            if (name) names.add(text.slice(name.from, name.to));
            return;
        } else if (node.name === 'ImportStatement') {
            for (const item of splitImport(text.slice(node.from, node.to))) if (item.binding) names.add(item.binding);
            return;
        }
        if (['Script', 'Body', 'IfStatement', 'TryStatement', 'WithStatement', 'DecoratedStatement'].includes(node.name)) {
            for (const child of directChildren(node)) visit(child);
        }
    };
    visit(tree.topNode);
    return names;
}

/** Return names of nested functions or classes defined directly inside a function body (excluding methods inside local classes). */
export function findNestedPythonDefinitions(source: string): string[] {
    const names: string[] = [];
    const { tree, text } = parseNormalizedPython(source);
    const visit = (node: SyntaxNode, scope: 'module' | 'function' | 'class') => {
        if (node.name === 'FunctionDefinition') {
            if (scope === 'function') {
                const name = firstDirect(node, 'VariableName');
                if (name) names.push(text.slice(name.from, name.to));
            }
            for (const child of directChildren(node)) visit(child, 'function');
            return;
        }
        if (node.name === 'ClassDefinition') {
            if (scope === 'function') {
                const name = firstDirect(node, 'VariableName');
                if (name) names.push(text.slice(name.from, name.to));
            }
            for (const child of directChildren(node)) visit(child, 'class');
            return;
        }
        for (const child of directChildren(node)) visit(child, scope);
    };
    visit(tree.topNode, 'module');
    return names;
}

function requireFresh(source: string, expectedHash: unknown): void {
    const actual = sourceHash(source);
    if (expectedHash !== actual) throw new AdapterError(`stale source: expected ${String(expectedHash)}, current ${actual}`);
}

function requireString(params: Record<string, unknown>, key: string): string {
    if (typeof params[key] !== 'string') throw new AdapterError(`${key} must be a string`);
    return params[key] as string;
}

function requireUnit(parsed: ParsedDetails, unitId: string): ParsedUnit {
    const matches = parsed.units.filter(unit => unit.id === unitId);
    if (matches.length !== 1) throw new AdapterError(`unit id ${JSON.stringify(unitId)} resolved to ${matches.length} declarations; expected exactly one`);
    return matches[0];
}

function proposal(source: string, documentPath: string, from: number, to: number, newText: string): SourceProposal {
    const starts = lineStarts(source);
    const proposedSource = source.slice(0, from) + newText + source.slice(to);
    const parsed = parseModule(proposedSource, documentPath);
    if (!parsed.valid) throw new AdapterError('proposed edit produces invalid Python');
    return {
        baseSourceHash: sourceHash(source),
        proposedSourceHash: sourceHash(proposedSource),
        edits: [{ range: rangeAt(starts, from, to), newText }],
        proposedSource,
        parsed,
    };
}

function indentBlock(value: string, indent: string): string {
    // The edit starts at the declaration token; its existing leading whitespace
    // is outside the replacement range. Only subsequent lines need the prefix.
    return value.split('\n').map((line, index) => index === 0 ? line : `${indent}${line}`).join('\n');
}

export class PythonAdapter {
    async parseModule(source: string, documentPath: string, nodeId?: string): Promise<ParseModuleResult> {
        return parseModule(source, documentPath, nodeId);
    }

    async replaceUnit(params: Record<string, unknown>): Promise<SourceProposal> {
        const source = requireString(params, 'source');
        const documentPath = requireString(params, 'path');
        requireFresh(source, params.expectedHash);
        const nodeId = typeof params.nodeId === 'string' ? params.nodeId : undefined;
        const parsed = parseDetailed(source, documentPath, nodeId);
        const unit = requireUnit(parsed, requireString(params, 'unitId'));
        if (!['function', 'method'].includes(unit.kind)) throw new AdapterError('only top-level functions and methods can be replaced');
        if (unit.annotation?.locked === true) throw new AdapterError('unit is locked');
        const replacement = requireString(params, 'replacement').trim();
        const candidate = parseDetailed(`${replacement}\n`, '<replacement>');
        const topLevelStatements = directChildren(candidate.tree.topNode);
        if (!candidate.valid || candidate.units.length !== 1 || candidate.units[0].parentId !== null
            || topLevelStatements.length !== 1 || topLevelStatements[0].name !== 'FunctionDefinition') {
            throw new AdapterError('replacement must contain exactly one valid function');
        }
        if (candidate.units[0].name !== unit.name || candidate.units[0].signature !== unit.signature || candidate.units[0].decorators.length > 0) {
            throw new AdapterError('replacement must preserve the function name, signature, and decorators');
        }
        const target = parsed.offsets.get(unit.id)!.code;
        const indent = declarationIndent(source, target.from);
        return proposal(source, documentPath, target.from, target.to, indentBlock(replacement, indent));
    }

    dispose(): void {}
}
