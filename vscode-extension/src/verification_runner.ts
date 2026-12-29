import { parser as pyParser } from '@lezer/python';
import * as child_process from 'child_process';
import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import { builtinModules } from 'module';
import * as path from 'path';
import * as ts from 'typescript';
import { pathToFileURL } from 'url';
import type { NodeVerificationResult, VerificationState } from './harness_protocol';
import { normalizeCompileOutputPath, tryNormalizeLanguage } from './language_types';
import type { SlateNode } from './slate_folder';
import { codeText } from './slate_folder';
import { identifierNames, parseModule, sourceHash, splitImport, topLevelBindings, type PythonImport } from './python_adapter';
import {
    assembleTsClassLines,
    containsJsxSyntax,
    extractTsMethodModifiers,
    parseTsMethodNode,
    parseTsModule,
    scriptKindForPath,
    splitTsImport,
} from './ts_adapter';

export type PythonValidateCallMode = 'strict' | 'lax' | 'off';

function isValidValidateCallMode(value: unknown): value is PythonValidateCallMode {
    return value === 'strict' || value === 'lax' || value === 'off';
}

export interface GeneratedVerification {
    moduleContent: string;
    testContent: string;
    hasChecks: boolean;
}

/**
 * Collects transitive `context` + `uses` dependencies while expanding `classOwner` frames/siblings,
 * split `kind: 'class'` frames with all of their owned methods, and same-folder `kind: 'prelude'` nodes.
 */
export function collectExpandedDependencies(
    rootId: string,
    rootNode: SlateNode,
    allNodes: ReadonlyMap<string, SlateNode>,
): { dependencies: Map<string, SlateNode>; missingDeps: string[] } {
    const folderOf = (id: string) => (id.includes('/') ? id.slice(0, id.lastIndexOf('/')) : '');
    const methodsByOwner = new Map<string, string[]>();
    const preludesByFolder = new Map<string, string[]>();
    const mergedTypesByFolderAndName = new Map<string, string[]>();
    for (const [candidateId, candidateNode] of allNodes) {
        if (candidateNode.classOwner) {
            let list = methodsByOwner.get(candidateNode.classOwner);
            if (!list) {
                list = [];
                methodsByOwner.set(candidateNode.classOwner, list);
            }
            list.push(candidateId);
        }
        if (candidateNode.kind === 'prelude') {
            const folder = folderOf(candidateId);
            let list = preludesByFolder.get(folder);
            if (!list) {
                list = [];
                preludesByFolder.set(folder, list);
            }
            list.push(candidateId);
        }
        if (candidateNode.kind === 'type') {
            const key = `${folderOf(candidateId)}::${candidateNode.name}`;
            let list = mergedTypesByFolderAndName.get(key);
            if (!list) {
                list = [];
                mergedTypesByFolderAndName.set(key, list);
            }
            list.push(candidateId);
        }
    }
    for (const list of methodsByOwner.values()) {
        list.sort();
    }
    for (const list of preludesByFolder.values()) {
        list.sort();
    }
    for (const list of mergedTypesByFolderAndName.values()) {
        list.sort();
    }

    const dependencies = new Map<string, SlateNode>();
    const missingSet = new Set<string>();
    const visiting = new Set<string>([rootId]);
    const visited = new Set<string>();

    const visit = (depId: string) => {
        if (depId === rootId || visiting.has(depId) || visited.has(depId)) return;
        const depNode = allNodes.get(depId);
        if (!depNode) {
            missingSet.add(depId);
            visited.add(depId);
            return;
        }
        visiting.add(depId);
        for (const subId of [...(depNode.context ?? []), ...(depNode.uses ?? [])]) {
            visit(subId);
        }
        for (const preludeId of preludesByFolder.get(folderOf(depId)) ?? []) {
            visit(preludeId);
        }
        if (depNode.kind === 'class') {
            for (const methodId of methodsByOwner.get(depId) ?? []) {
                visit(methodId);
            }
            for (const mergedTypeId of mergedTypesByFolderAndName.get(`${folderOf(depId)}::${depNode.name}`) ?? []) {
                visit(mergedTypeId);
            }
        } else if (!depNode.kind && !depNode.classOwner) {
            for (const mergedTypeId of mergedTypesByFolderAndName.get(`${folderOf(depId)}::${depNode.name}`) ?? []) {
                visit(mergedTypeId);
            }
        }
        if (depNode.classOwner) {
            visit(depNode.classOwner);
        }
        visiting.delete(depId);
        visited.add(depId);
        dependencies.set(depId, depNode);
    };

    const extraSeeds: string[] = [...(preludesByFolder.get(folderOf(rootId)) ?? [])];
    if (rootNode.classOwner) {
        extraSeeds.push(rootNode.classOwner);
        for (const methodId of methodsByOwner.get(rootNode.classOwner) ?? []) {
            if (methodId !== rootId) {
                extraSeeds.push(methodId);
            }
        }
        const rootOwnerNode = allNodes.get(rootNode.classOwner);
        if (rootOwnerNode) {
            for (const mergedTypeId of mergedTypesByFolderAndName.get(`${folderOf(rootNode.classOwner)}::${rootOwnerNode.name}`) ?? []) {
                extraSeeds.push(mergedTypeId);
            }
        }
    } else if (rootNode.kind === 'class') {
        for (const methodId of methodsByOwner.get(rootId) ?? []) {
            extraSeeds.push(methodId);
        }
        for (const mergedTypeId of mergedTypesByFolderAndName.get(`${folderOf(rootId)}::${rootNode.name}`) ?? []) {
            extraSeeds.push(mergedTypeId);
        }
    } else if (!rootNode.kind) {
        for (const mergedTypeId of mergedTypesByFolderAndName.get(`${folderOf(rootId)}::${rootNode.name}`) ?? []) {
            extraSeeds.push(mergedTypeId);
        }
    }

    for (const depId of [...(rootNode.context ?? []), ...(rootNode.uses ?? []), ...extraSeeds]) {
        visit(depId);
    }
    return { dependencies, missingDeps: Array.from(missingSet).sort() };
}

function sortPythonMethods(methods: Array<[string, SlateNode]>): Array<[string, SlateNode]> {
    return [...methods].sort(([leftId, left], [rightId, right]) => {
        const leftHasOrder = left.order !== undefined;
        const rightHasOrder = right.order !== undefined;
        if (leftHasOrder && rightHasOrder && left.order !== right.order) {
            return left.order! - right.order!;
        }
        if (!leftHasOrder && !rightHasOrder) {
            if (left.name === '__init__' && right.name !== '__init__') return -1;
            if (right.name === '__init__' && left.name !== '__init__') return 1;
        }
        if (leftHasOrder !== rightHasOrder) return leftHasOrder ? -1 : 1;
        return leftId.localeCompare(rightId);
    });
}

function assemblePythonClassLines(
    frameNode: SlateNode,
    methods: Array<[string, SlateNode]>,
    targetMethod?: SlateNode,
    headerComment?: string,
): string[] {
    const out: string[] = [];
    const sorted = sortPythonMethods(methods);
    const frameLines = [...frameNode.code];
    while (frameLines.length > 0 && frameLines[frameLines.length - 1].trim() === '') frameLines.pop();
    if (
        (sorted.length > 0 || targetMethod)
        && frameLines.length > 0
        && /^[ \t]+(?:pass|\.\.\.)[ \t]*(?:#.*)?$/.test(frameLines[frameLines.length - 1])
    ) {
        frameLines.pop();
    }
    if (headerComment) {
        out.push(headerComment);
    }
    out.push(...frameLines);
    for (const [, methodNode] of sorted) {
        out.push('');
        out.push(`    # ${targetMethod ? 'Sibling' : 'Owned'} method: ${methodNode.name}`);
        out.push(...methodNode.code.map(l => (l.length > 0 ? `    ${l}` : '')));
    }
    if (targetMethod) {
        out.push('');
        out.push(`    # Target method: ${targetMethod.name}`);
        out.push(...targetMethod.code.map(l => (l.length > 0 ? `    ${l}` : '')));
    }
    return out;
}

const OWNER_CLASS_SENTINEL = '__slate_owner_class__';

function collectCallableDefIdentifiers(
    unit: { decorators?: string[]; params?: Array<{ default?: string | null }> },
    out: Set<string>,
): void {
    for (const dec of unit.decorators ?? []) {
        for (const ident of identifierNames(dec)) {
            out.add(ident);
        }
    }
    for (const param of unit.params ?? []) {
        if (param.default) {
            for (const ident of identifierNames(param.default)) {
                out.add(ident);
            }
        }
    }
}

function extractDefinitionTimeIdentifiers(depNode: SlateNode): Set<string> {
    const code = codeText(depNode);
    if (depNode.kind === 'prelude' || depNode.kind === 'epilogue' || depNode.kind === 'class') {
        return new Set(identifierNames(code));
    }
    const parsed = parseModule(`${code}\n`, '<def-order>', depNode.name);
    const topUnit = parsed.units.find(u => u.parentId === null);
    if (topUnit?.kind === 'function') {
        const idents = new Set<string>();
        collectCallableDefIdentifiers(topUnit, idents);
        return idents;
    }
    if (topUnit?.kind === 'class') {
        const lines = code.replace(/\r\n?/g, '\n').split('\n');
        const classUnitIds = new Set(parsed.units.filter(u => u.kind === 'class').map(u => u.id));
        const methodUnits = parsed.units.filter(
            u => u.parentId !== null && classUnitIds.has(u.parentId) && u.kind === 'method',
        );
        const excludedLines = new Set<number>();
        const idents = new Set<string>();
        for (const unit of methodUnits) {
            for (let line = unit.ranges.declaration.start.line; line <= unit.ranges.declaration.end.line; line++) {
                excludedLines.add(line);
            }
            collectCallableDefIdentifiers(unit, idents);
        }
        const frameOnly = lines.filter((_, idx) => !excludedLines.has(idx)).join('\n');
        for (const ident of identifierNames(frameOnly)) {
            idents.add(ident);
        }
        return idents;
    }
    return new Set(identifierNames(code));
}

function orderDefinitionDependencies(
    emittedDeps: Array<[string, SlateNode]>,
    allDeps: ReadonlyMap<string, SlateNode>,
    ownerId?: string,
    ownerNode?: SlateNode,
    methodsByClassDep?: ReadonlyMap<string, Array<[string, SlateNode]>>,
): { preOwnerDeps: Array<[string, SlateNode]>; postOwnerDeps: Array<[string, SlateNode]> } {
    if (emittedDeps.length === 0) {
        return { preOwnerDeps: [], postOwnerDeps: [] };
    }

    const emittedById = new Map<string, SlateNode>(emittedDeps);
    const orderIndex = new Map<string, number>();
    const nameToIds = new Map<string, string[]>();
    const preludeBindings = new Map<string, Set<string>>();
    emittedDeps.forEach(([id, dep], idx) => {
        orderIndex.set(id, idx);
        if (dep.kind === 'prelude') {
            preludeBindings.set(id, topLevelBindings(codeText(dep)));
        } else if (dep.name) {
            const list = nameToIds.get(dep.name) ?? [];
            list.push(id);
            nameToIds.set(dep.name, list);
        }
    });

    const defDepsById = new Map<string, Set<string>>();
    for (const [depId, depNode] of emittedDeps) {
        const explicitTargetsByName = new Map<string, string[]>();
        const addExplicit = (name: string, targetId: string) => {
            const list = explicitTargetsByName.get(name) ?? [];
            if (!list.includes(targetId)) list.push(targetId);
            explicitTargetsByName.set(name, list);
        };
        const ownedMethods = depNode.kind === 'class' ? (methodsByClassDep?.get(depId) ?? []) : [];
        const refSources = [depNode, ...ownedMethods.map(([, methodNode]) => methodNode)];
        for (const refSource of refSources) {
            for (const rawRef of [...refSource.context, ...refSource.uses]) {
                const ownerMatch = ownerId && (rawRef === ownerId || allDeps.get(rawRef)?.classOwner === ownerId);
                if (ownerMatch) {
                    if (ownerNode?.name) addExplicit(ownerNode.name, OWNER_CLASS_SENTINEL);
                    continue;
                }
                const resolvedId = emittedById.has(rawRef) ? rawRef : allDeps.get(rawRef)?.classOwner;
                if (!resolvedId || !emittedById.has(resolvedId) || resolvedId === depId) continue;
                const targetNode = emittedById.get(resolvedId)!;
                if (targetNode.kind === 'prelude') {
                    explicitTargetsByName.set(`__prelude__:${resolvedId}`, [resolvedId]);
                    for (const binding of preludeBindings.get(resolvedId) ?? []) {
                        addExplicit(binding, resolvedId);
                    }
                } else if (targetNode.name) {
                    addExplicit(targetNode.name, resolvedId);
                }
            }
        }

        const defIdents = extractDefinitionTimeIdentifiers(depNode);
        for (const [, methodNode] of ownedMethods) {
            for (const ident of extractDefinitionTimeIdentifiers(methodNode)) {
                defIdents.add(ident);
            }
        }

        const ownPreludeBindings = depNode.kind === 'prelude' ? preludeBindings.get(depId) : undefined;
        const deps = new Set<string>();
        for (const [key, targets] of explicitTargetsByName) {
            if (key.startsWith('__prelude__:')) {
                for (const targetId of targets) deps.add(targetId);
            }
        }
        for (const ident of defIdents) {
            if (ident === depNode.name) continue;
            if (ownPreludeBindings?.has(ident)) continue;
            const explicit = explicitTargetsByName.get(ident);
            if (explicit && explicit.length > 0) {
                for (const targetId of explicit) deps.add(targetId);
            } else if (ownerId && ownerNode?.name === ident) {
                deps.add(OWNER_CLASS_SENTINEL);
            } else {
                const matched = nameToIds.get(ident);
                if (matched && matched.length === 1 && matched[0] !== depId) {
                    deps.add(matched[0]);
                } else if (depNode.kind !== 'prelude') {
                    for (const [pId, bindings] of preludeBindings) {
                        if (pId !== depId && bindings.has(ident)) {
                            deps.add(pId);
                        }
                    }
                }
            }
        }
        defDepsById.set(depId, deps);
    }

    const ownerDependents = new Set<string>();
    if (ownerId) {
        let changed = true;
        while (changed) {
            changed = false;
            for (const [depId] of emittedDeps) {
                if (ownerDependents.has(depId)) continue;
                const deps = defDepsById.get(depId)!;
                if (deps.has(OWNER_CLASS_SENTINEL) || Array.from(deps).some(d => ownerDependents.has(d))) {
                    ownerDependents.add(depId);
                    changed = true;
                }
            }
        }
    }

    const topoSortSlice = (slice: Array<[string, SlateNode]>): Array<[string, SlateNode]> => {
        const sliceIds = new Set(slice.map(([id]) => id));
        const remaining = new Set(sliceIds);
        const sorted: Array<[string, SlateNode]> = [];
        while (remaining.size > 0) {
            const ready = Array.from(remaining).filter(id => {
                const deps = defDepsById.get(id)!;
                for (const d of deps) {
                    if (sliceIds.has(d) && remaining.has(d)) return false;
                }
                return true;
            });
            const pickPool = ready.length > 0 ? ready : Array.from(remaining);
            pickPool.sort((a, b) => {
                const aPrelude = emittedById.get(a)?.kind === 'prelude' ? 0 : 1;
                const bPrelude = emittedById.get(b)?.kind === 'prelude' ? 0 : 1;
                if (aPrelude !== bPrelude) return aPrelude - bPrelude;
                return (orderIndex.get(a) ?? 0) - (orderIndex.get(b) ?? 0);
            });
            const chosen = pickPool[0];
            remaining.delete(chosen);
            sorted.push([chosen, emittedById.get(chosen)!]);
        }
        return sorted;
    };

    const preSlice = emittedDeps.filter(([id]) => !ownerDependents.has(id));
    const postSlice = emittedDeps.filter(([id]) => ownerDependents.has(id));
    return {
        preOwnerDeps: topoSortSlice(preSlice),
        postOwnerDeps: topoSortSlice(postSlice),
    };
}

/** Resolves the Python binary to use, checking explicit config, environment variables, and platform paths. */
export function resolvePythonPath(configuredPath?: string, workspaceRoot?: string): string {
    if (configuredPath && configuredPath.trim().length > 0) {
        const trimmed = configuredPath.trim();
        if (workspaceRoot && !path.isAbsolute(trimmed) && (trimmed.includes('/') || trimmed.includes('\\') || trimmed.startsWith('.'))) {
            return path.resolve(workspaceRoot, trimmed);
        }
        return trimmed;
    }
    if (process.env.PYTHON_BIN && process.env.PYTHON_BIN.trim().length > 0) {
        return process.env.PYTHON_BIN.trim();
    }
    if (process.env.PYTHON && process.env.PYTHON.trim().length > 0) {
        return process.env.PYTHON.trim();
    }
    if (process.platform === 'win32') {
        const localAppData = process.env.LOCALAPPDATA || '';
        const standardBase = path.join(localAppData, 'Programs', 'Python');
        if (fs.existsSync(standardBase)) {
            try {
                const entries = fs.readdirSync(standardBase);
                for (const entry of entries) {
                    const candidate = path.join(standardBase, entry, 'python.exe');
                    if (fs.existsSync(candidate)) {
                        return candidate;
                    }
                }
            } catch {
                // Ignore readdir error
            }
        }
        for (const fixed of ['C:\\Python312\\python.exe', 'C:\\Python311\\python.exe', 'C:\\Python310\\python.exe']) {
            if (fs.existsSync(fixed)) {
                return fixed;
            }
        }
    }
    return 'python3';
}

function toPythonLiteral(value: unknown): string {
    if (value === null || value === undefined) return 'None';
    if (typeof value === 'boolean') return value ? 'True' : 'False';
    if (typeof value === 'number') {
        if (Number.isNaN(value)) return "float('nan')";
        if (value === Infinity) return "float('inf')";
        if (value === -Infinity) return "float('-inf')";
        return String(value);
    }
    if (typeof value === 'string') return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(toPythonLiteral).join(', ')}]`;
    if (typeof value === 'object') {
        return `{${Object.entries(value as Record<string, unknown>)
            .map(([k, v]) => `${JSON.stringify(k)}: ${toPythonLiteral(v)}`)
            .join(', ')}}`;
    }
    return JSON.stringify(value);
}

const CASE_METADATA_KEYS = new Set(['name', 'id', 'description', 'error', 'expectedError', 'expected', 'return', 'output', 'approx', 'init']);

const FLOAT_RETURN_RE = /^\s*(?:float|Optional\[float\]|float\s*\|\s*None|None\s*\|\s*float)\s*$/;
const PY_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TS_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function indentMultilineCodeBlock(rawCode: string, indent = '    '): string[] {
    const rawLines = rawCode.replace(/\r\n?/g, '\n').split('\n');
    while (rawLines.length > 0 && rawLines[0].trim() === '') rawLines.shift();
    while (rawLines.length > 0 && rawLines[rawLines.length - 1].trim() === '') rawLines.pop();
    if (rawLines.length === 0) return [];
    const indents = rawLines
        .filter(line => line.trim().length > 0)
        .map(line => line.match(/^[ \t]*/)?.[0].length ?? 0);
    const minIndent = indents.length > 0 ? Math.min(...indents) : 0;
    return rawLines.map(line => {
        if (line.trim().length === 0) return '';
        return `${indent}${line.slice(minIndent)}`;
    });
}

function assertPathInsideDir(baseDir: string, targetPath: string, label: string): void {
    const resolvedBase = path.resolve(baseDir);
    const resolvedTarget = path.resolve(targetPath);
    const rel = path.relative(
        process.platform === 'win32' ? resolvedBase.toLowerCase() : resolvedBase,
        process.platform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget,
    );
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error(`Path traversal rejected: ${label} "${targetPath}" escapes "${baseDir}".`);
    }
}

/** Formats structured cases into executable pytest test assertions. */
export function formatCasesAsPython(
    nodeName: string,
    cases: unknown[],
    options?: { returnAnnotation?: string | null; ownerClassName?: string; isStaticMethod?: boolean },
): string[] {
    if (!PY_IDENTIFIER.test(nodeName)) {
        throw new Error(`Invalid Python identifier for verification: "${nodeName}".`);
    }
    if (options?.ownerClassName && !PY_IDENTIFIER.test(options.ownerClassName)) {
        throw new Error(`Invalid Python owner class identifier for verification: "${options.ownerClassName}".`);
    }
    const lines: string[] = [];
    lines.push(`def test_structured_cases_${nodeName}():`);
    if (cases.length === 0) {
        lines.push('    pass');
        return lines;
    }

    const isFloatReturn = Boolean(options?.returnAnnotation && FLOAT_RETURN_RE.test(options.returnAnnotation));
    let emittedBodyLine = false;

    const formatArgList = (inputs: unknown, fallbackObj?: Record<string, unknown>): string | null => {
        if (inputs && typeof inputs === 'object' && !Array.isArray(inputs)) {
            const kwargs = Object.entries(inputs as Record<string, unknown>)
                .map(([k, v]) => {
                    if (!PY_IDENTIFIER.test(k)) {
                        throw new Error(`Invalid Python keyword argument name in test case: "${k}".`);
                    }
                    return `${k}=${toPythonLiteral(v)}`;
                })
                .join(', ');
            return kwargs;
        }
        if (Array.isArray(inputs)) {
            return inputs.map(v => toPythonLiteral(v)).join(', ');
        }
        if (fallbackObj) {
            const keys = Object.keys(fallbackObj).filter(k => !CASE_METADATA_KEYS.has(k));
            if (keys.length > 0) {
                return keys.map(k => {
                    if (!PY_IDENTIFIER.test(k)) {
                        throw new Error(`Invalid Python keyword argument name in test case: "${k}".`);
                    }
                    return `${k}=${toPythonLiteral(fallbackObj[k])}`;
                }).join(', ');
            }
        }
        return null;
    };

    cases.forEach((item, index) => {
        if (!item || typeof item !== 'object') {
            const raw = String(item);
            if (/[\r\n]/.test(raw)) {
                throw new Error(`Plain string test case ${index + 1} must be single-line.`);
            }
            const str = raw.trim();
            if (str.startsWith('assert ')) {
                lines.push(`    # Case ${index + 1}`);
                lines.push(`    ${str}`);
                emittedBodyLine = true;
            } else if (str.length > 0) {
                lines.push(`    # Case ${index + 1}`);
                lines.push(`    assert ${str}`);
                emittedBodyLine = true;
            }
            return;
        }

        const obj = item as Record<string, unknown>;
        lines.push(`    # Case ${index + 1}`);
        if (typeof obj.code === 'string') {
            const blockLines = indentMultilineCodeBlock(obj.code, '    ');
            if (blockLines.length > 0) {
                lines.push(...blockLines);
                emittedBodyLine = true;
            }
            return;
        }

        const expected = obj.expected ?? obj.return ?? obj.output;
        const expectedError = typeof obj.error === 'string' && obj.error.trim()
            ? obj.error.trim()
            : (typeof obj.expectedError === 'string' && obj.expectedError.trim() ? obj.expectedError.trim() : undefined);
        const inputs = obj.inputs ?? obj.input ?? obj.args ?? obj.params;
        const argString = formatArgList(inputs, obj);

        let callExpr: string | null = null;
        if (argString !== null) {
            if (options?.ownerClassName) {
                if (options.isStaticMethod) {
                    callExpr = `${options.ownerClassName}.${nodeName}(${argString})`;
                } else if (nodeName === '__init__') {
                    callExpr = `${options.ownerClassName}(${argString})`;
                } else {
                    const initArgString = obj.init !== undefined ? (formatArgList(obj.init) ?? '') : '';
                    lines.push(`    _inst_${index} = ${options.ownerClassName}(${initArgString})`);
                    callExpr = `_inst_${index}.${nodeName}(${argString})`;
                }
            } else {
                callExpr = `${nodeName}(${argString})`;
            }
        }

        if (!callExpr) {
            lines.push(`    # Untyped case: ${JSON.stringify(obj)}`);
        } else if (expectedError) {
            const excClass = /^[A-Za-z_][A-Za-z0-9_]*$/.test(expectedError) ? expectedError : 'Exception';
            lines.push(`    with pytest.raises(${excClass}):`);
            lines.push(`        ${callExpr}`);
            emittedBodyLine = true;
        } else if (expected !== undefined) {
            const approxFlag = obj.approx;
            if (
                typeof expected === 'number'
                && Number.isFinite(expected)
                && approxFlag !== false
                && (
                    typeof approxFlag === 'number'
                    || approxFlag === true
                    || isFloatReturn
                    || !Number.isInteger(expected)
                )
            ) {
                if (typeof approxFlag === 'number' && Number.isFinite(approxFlag) && approxFlag > 0) {
                    lines.push(`    assert ${callExpr} == pytest.approx(${toPythonLiteral(expected)}, abs=${approxFlag})`);
                } else {
                    lines.push(`    assert ${callExpr} == pytest.approx(${toPythonLiteral(expected)}, rel=1e-9, abs=1e-12)`);
                }
            } else {
                lines.push(`    assert ${callExpr} == ${toPythonLiteral(expected)}`);
            }
            emittedBodyLine = true;
        } else {
            lines.push(`    ${callExpr}`);
            emittedBodyLine = true;
        }
    });

    if (!emittedBodyLine) {
        lines.push('    pass');
    }

    return lines;
}

function buildTsPositionalArgs(paramNames: readonly string[], rec: Record<string, unknown>, keyList: readonly string[]): string[] | null {
    if (paramNames.length === 0 || keyList.length === 0) return null;
    if (!keyList.every(k => paramNames.includes(k))) return null;
    const maxIdx = Math.max(...keyList.map(k => paramNames.indexOf(k)));
    const args: string[] = [];
    for (let idx = 0; idx <= maxIdx; idx++) {
        const paramName = paramNames[idx];
        args.push(Object.prototype.hasOwnProperty.call(rec, paramName) ? JSON.stringify(rec[paramName]) : 'undefined');
    }
    return args;
}

/** Formats structured cases into standalone TypeScript/JavaScript test() blocks (including owned class methods and constructors). */
export function formatCasesAsTs(
    node: SlateNode,
    cases: unknown[],
    language: 'typescript' | 'javascript' = 'typescript',
    options?: { ownerClassName?: string; isStaticMethod?: boolean; isConstructor?: boolean },
): string[] {
    if (!TS_IDENTIFIER.test(node.name)) {
        throw new Error(`Invalid TypeScript/JavaScript identifier for verification: "${node.name}".`);
    }
    if (options?.ownerClassName && !TS_IDENTIFIER.test(options.ownerClassName)) {
        throw new Error(`Invalid TypeScript/JavaScript owner class identifier for verification: "${options.ownerClassName}".`);
    }
    const extHint = typeof node.extra?.extension === 'string'
        ? node.extra.extension
        : (language === 'javascript' ? '.js' : '.ts');
    const isMethod = Boolean(node.classOwner) || Boolean(options?.ownerClassName);
    const parsed = isMethod
        ? parseTsMethodNode(codeText(node), `<cases>${extHint}`, node.name)
        : parseTsModule(codeText(node), `<cases>${extHint}`, node.name);
    const targetUnit = parsed.units.find(u => u.parentId === null && u.name === node.name);
    const methodMods = isMethod ? extractTsMethodModifiers(codeText(node), `<cases>${extHint}`) : null;
    const isConstructor = options?.isConstructor ?? (Boolean(isMethod) && (node.name === 'constructor' || methodMods?.isConstructor === true));
    const isStaticMethod = options?.isStaticMethod ?? Boolean(methodMods?.isStatic);
    const accessorKind = isMethod ? (methodMods?.accessor ?? null) : null;
    const paramNames = (targetUnit?.params ?? []).filter(p => p.name !== 'this').map(p => p.name);
    const hasAwaitInCodeCase = cases.some(
        c => c && typeof c === 'object' && typeof (c as { code?: unknown }).code === 'string' && /\bawait\b/.test((c as { code: string }).code),
    );
    const isAsync = Boolean(targetUnit?.async)
        || Boolean(targetUnit?.returnAnnotation && /^\s*Promise\s*</.test(targetUnit.returnAnnotation))
        || hasAwaitInCodeCase;

    const formatInitArgList = (rawInit: unknown): string => {
        if (rawInit === undefined) return '';
        if (Array.isArray(rawInit)) return rawInit.map(v => JSON.stringify(v)).join(', ');
        if (rawInit && typeof rawInit === 'object') return Object.values(rawInit as Record<string, unknown>).map(v => JSON.stringify(v)).join(', ');
        return JSON.stringify(rawInit);
    };

    const lines: string[] = [];
    lines.push(`test(${JSON.stringify(`structured cases for ${node.name}`)}, ${isAsync ? 'async ' : ''}() => {`);
    if (cases.length === 0) {
        lines.push('});');
        return lines;
    }

    cases.forEach((item, index) => {
        if (!item || typeof item !== 'object') {
            const raw = String(item);
            if (/[\r\n]/.test(raw)) {
                throw new Error(`Plain string test case ${index + 1} must be single-line.`);
            }
            const str = raw.trim();
            if (str.length > 0) {
                lines.push(`    // Case ${index + 1}`);
                lines.push(str.startsWith('expect(') ? `    ${str}` : `    expect(${str}).toBeTruthy();`);
            }
            return;
        }

        const obj = item as Record<string, unknown>;
        lines.push(`    // Case ${index + 1}`);
        if (typeof obj.code === 'string') {
            lines.push(...indentMultilineCodeBlock(obj.code, '    '));
            return;
        }

        const hasExpected = Object.prototype.hasOwnProperty.call(obj, 'expected')
            || Object.prototype.hasOwnProperty.call(obj, 'return')
            || Object.prototype.hasOwnProperty.call(obj, 'output');
        const expected = Object.prototype.hasOwnProperty.call(obj, 'expected')
            ? obj.expected
            : Object.prototype.hasOwnProperty.call(obj, 'return')
                ? obj.return
                : obj.output;
        const expectedError = typeof obj.error === 'string' && obj.error.trim()
            ? obj.error.trim()
            : (typeof obj.expectedError === 'string' && obj.expectedError.trim() ? obj.expectedError.trim() : undefined);
        const inputs = obj.inputs ?? obj.input ?? obj.args ?? obj.params;

        let formattedArgs: string | null = null;
        if (Array.isArray(inputs)) {
            formattedArgs = inputs.map(v => JSON.stringify(v)).join(', ');
        } else if (inputs && typeof inputs === 'object') {
            const rec = inputs as Record<string, unknown>;
            const recKeys = Object.keys(rec);
            const posArgs = buildTsPositionalArgs(paramNames, rec, recKeys);
            if (posArgs) {
                formattedArgs = posArgs.join(', ');
            } else if (paramNames.length === 1) {
                formattedArgs = JSON.stringify(rec);
            } else {
                formattedArgs = Object.values(rec).map(v => JSON.stringify(v)).join(', ');
            }
        } else if (inputs !== undefined) {
            formattedArgs = JSON.stringify(inputs);
        } else {
            const keys = Object.keys(obj).filter(k => !CASE_METADATA_KEYS.has(k));
            if (keys.length > 0) {
                const posArgs = buildTsPositionalArgs(paramNames, obj, keys);
                formattedArgs = posArgs ? posArgs.join(', ') : keys.map(k => JSON.stringify(obj[k])).join(', ');
            }
        }

        if (formattedArgs === null && accessorKind === 'get') {
            formattedArgs = '';
        }

        let callExpr: string | null = null;
        if (formattedArgs !== null) {
            if (options?.ownerClassName) {
                if (isConstructor) {
                    callExpr = `new ${options.ownerClassName}(${formattedArgs})`;
                } else if (accessorKind === 'get') {
                    if (isStaticMethod) {
                        callExpr = `${options.ownerClassName}.${node.name}`;
                    } else {
                        lines.push(`    const _inst_${index} = new ${options.ownerClassName}(${formatInitArgList(obj.init)});`);
                        callExpr = `_inst_${index}.${node.name}`;
                    }
                } else if (accessorKind === 'set') {
                    if (formattedArgs.trim().length > 0) {
                        if (isStaticMethod) {
                            callExpr = `(${options.ownerClassName}.${node.name} = ${formattedArgs})`;
                        } else {
                            lines.push(`    const _inst_${index} = new ${options.ownerClassName}(${formatInitArgList(obj.init)});`);
                            callExpr = `(_inst_${index}.${node.name} = ${formattedArgs})`;
                        }
                    }
                } else if (isStaticMethod) {
                    callExpr = `${options.ownerClassName}.${node.name}(${formattedArgs})`;
                } else {
                    lines.push(`    const _inst_${index} = new ${options.ownerClassName}(${formatInitArgList(obj.init)});`);
                    callExpr = `_inst_${index}.${node.name}(${formattedArgs})`;
                }
            } else {
                callExpr = `${node.name}(${formattedArgs})`;
            }
        }

        if (!callExpr) {
            lines.push(`    // Untyped case: ${JSON.stringify(obj)}`);
        } else if (expectedError) {
            if (isAsync) {
                lines.push(`    {`);
                lines.push(`        let __caught: unknown = null;`);
                lines.push(`        try {`);
                lines.push(`            await ${callExpr};`);
                lines.push(`        } catch (err) {`);
                lines.push(`            __caught = err;`);
                lines.push(`        }`);
                lines.push(`        expect(() => { if (__caught) throw __caught; }).toThrow(${JSON.stringify(expectedError)});`);
                lines.push(`    }`);
            } else {
                lines.push(`    expect(() => { ${callExpr}; }).toThrow(${JSON.stringify(expectedError)});`);
            }
        } else if (hasExpected) {
            const awaitedExpr = isAsync ? `await ${callExpr}` : callExpr;
            const approxFlag = obj.approx;
            if (typeof expected === 'number' && Number.isFinite(expected) && approxFlag !== false) {
                if (typeof approxFlag === 'number' && Number.isFinite(approxFlag) && approxFlag > 0) {
                    lines.push(`    expect(Math.abs((${awaitedExpr}) - (${JSON.stringify(expected)}))).toBeLessThanOrEqual(${approxFlag});`);
                } else if (approxFlag === true) {
                    lines.push(`    expect(${awaitedExpr}).toBeCloseTo(${JSON.stringify(expected)}, 6);`);
                } else {
                    lines.push(`    expect(${awaitedExpr}).toEqual(${JSON.stringify(expected)});`);
                }
            } else {
                lines.push(`    expect(${awaitedExpr}).toEqual(${JSON.stringify(expected)});`);
            }
        } else {
            lines.push(`    ${isAsync ? 'await ' : ''}${callExpr};`);
        }
    });

    lines.push('});');
    return lines;
}

function hasRelativePythonImports(source: string): boolean {
    const normalized = source.replace(/\r\n?/g, '\n');
    const cursor = pyParser.parse(normalized).cursor();
    do {
        if (cursor.name !== 'ImportStatement') continue;
        const stmt = normalized.slice(cursor.from, cursor.to);
        if (splitImport(stmt).some(item => item.module.startsWith('.'))) {
            return true;
        }
    } while (cursor.next());
    return /^[ \t]*from[ \t]+\.+[A-Za-z0-9_.]*[ \t]+import[ \t]+/m.test(normalized);
}

function resolvePythonPkgSegments(node: SlateNode, nodeId?: string): string[] {
    const ownerOrId = node.classOwner ?? nodeId ?? '';
    const norm = normalizeCompileOutputPath(ownerOrId);
    if (!norm) return [];
    const parts = norm.split('/');
    if (parts.length <= 1) return [];
    const folderParts = parts.slice(0, -1);
    return folderParts.every(seg => PY_IDENTIFIER.test(seg)) ? folderParts : [];
}

function extractCheckFutureAndImports(checkLines: readonly string[]): {
    futureImports: string[];
    bodyLines: string[];
    importedLines: Set<string>;
} {
    const normalized = checkLines.join('\n').replace(/\r\n?/g, '\n');
    const tree = pyParser.parse(normalized);
    const futureImports: string[] = [];
    const seenFuture = new Set<string>();
    const importedLines = new Set<string>();
    const removeSpans: Array<{ from: number; to: number }> = [];

    for (let child = tree.topNode.firstChild; child; child = child.nextSibling) {
        if (child.name !== 'ImportStatement') continue;
        const stmt = normalized.slice(child.from, child.to);
        const items = splitImport(stmt);
        if (items.length === 0) continue;
        if (items.every(item => item.module === '__future__')) {
            for (const item of items) {
                if (!seenFuture.has(item.line)) {
                    seenFuture.add(item.line);
                    futureImports.push(item.line);
                }
            }
            let spanFrom = child.from;
            let spanTo = child.to;
            const lineStart = normalized.lastIndexOf('\n', spanFrom - 1) + 1;
            if (/^[ \t]*$/.test(normalized.slice(lineStart, spanFrom))) {
                spanFrom = lineStart;
            }
            if (normalized[spanTo] === '\n') {
                spanTo += 1;
            }
            removeSpans.push({ from: spanFrom, to: spanTo });
        } else {
            for (const item of items) {
                importedLines.add(item.line);
            }
        }
    }

    if (removeSpans.length === 0) {
        return { futureImports, bodyLines: [...checkLines], importedLines };
    }

    let stripped = '';
    let pos = 0;
    for (const span of removeSpans) {
        stripped += normalized.slice(pos, span.from);
        pos = span.to;
    }
    stripped += normalized.slice(pos);
    const bodyLines = stripped.split('\n');
    while (bodyLines.length > 0 && bodyLines[0].trim() === '') bodyLines.shift();
    while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1].trim() === '') bodyLines.pop();
    return { futureImports, bodyLines, importedLines };
}

function buildPythonValidateCallBlock(
    targetExpr: string,
    mode: PythonValidateCallMode,
    kind: 'function' | 'ownerMember',
    memberName?: string,
): string {
    if (mode === 'off') return '';
    const strictFlag = mode === 'strict' ? 'True' : 'False';
    const applyLines = kind === 'ownerMember'
        ? [
            `    _slate_raw_member = ${targetExpr}.__dict__.get(${JSON.stringify(memberName)})`,
            `    if isinstance(_slate_raw_member, staticmethod):`,
            `        setattr(${targetExpr}, ${JSON.stringify(memberName)}, staticmethod(_slate_wrap_validate_call(_slate_raw_member.__func__, _slate_cfg)))`,
            `    elif isinstance(_slate_raw_member, classmethod):`,
            `        setattr(${targetExpr}, ${JSON.stringify(memberName)}, classmethod(_slate_wrap_validate_call(_slate_raw_member.__func__, _slate_cfg)))`,
            `    elif _slate_raw_member is not None and not isinstance(_slate_raw_member, property):`,
            `        setattr(${targetExpr}, ${JSON.stringify(memberName)}, _slate_wrap_validate_call(_slate_raw_member, _slate_cfg))`,
        ].join('\n')
        : `    ${targetExpr} = _slate_wrap_validate_call(${targetExpr}, _slate_cfg)`;

    return `
# Pydantic contract validation (S-513)
try:
    import functools as _slate_functools, inspect as _slate_inspect, numbers as _slate_numbers, types as _slate_types
    from typing import Any as _slate_Any
    from pydantic import ConfigDict, validate_call
    def _slate_norm_ret(_slate_v):
        if isinstance(_slate_v, bool):
            return _slate_v
        if type(_slate_v).__module__ == 'numpy' and isinstance(_slate_v, _slate_numbers.Integral):
            return int(_slate_v)
        if type(_slate_v) is tuple:
            return tuple(_slate_norm_ret(_slate_x) for _slate_x in _slate_v)
        if isinstance(_slate_v, list):
            return [_slate_norm_ret(_slate_x) for _slate_x in _slate_v]
        if isinstance(_slate_v, dict):
            return {_slate_norm_ret(_slate_k): _slate_norm_ret(_slate_val) for _slate_k, _slate_val in _slate_v.items()}
        return _slate_v
    def _slate_patch_reval_validator(_slate_vc):
        try:
            from pydantic._internal._generate_schema import GenerateSchema as _SlateGenerateSchema
            from pydantic.plugin._schema_validator import create_schema_validator as _slate_create_sv
            import pydantic_core as _slate_pc
            _slate_w = _slate_vc.__closure__[0].cell_contents.__self__
            if getattr(_slate_w.config_wrapper, 'revalidate_instances', 'never') != 'never':
                return _slate_vc
            def _slate_patch_schema(_slate_obj):
                _slate_changed = False
                if isinstance(_slate_obj, dict):
                    _slate_out = {}
                    for _slate_k, _slate_v in _slate_obj.items():
                        _slate_pv, _slate_c = _slate_patch_schema(_slate_v)
                        _slate_out[_slate_k] = _slate_pv
                        if _slate_c:
                            _slate_changed = True
                    if _slate_out.get('type') == 'model' and isinstance(_slate_out.get('cls'), type):
                        _slate_mcfg = _slate_out.get('config')
                        if isinstance(_slate_mcfg, dict) and _slate_mcfg.get('revalidate_instances') in ('always', 'subclass-instances'):
                            _slate_changed = True
                            _slate_cls = _slate_out['cls']
                            _slate_ref = _slate_out.pop('ref', None)
                            _slate_wrapped_schema = _slate_pc.core_schema.union_schema([
                                _slate_pc.core_schema.is_instance_schema(_slate_cls),
                                _slate_out,
                            ])
                            if _slate_ref is not None:
                                _slate_wrapped_schema['ref'] = _slate_ref
                            return _slate_wrapped_schema, True
                    return _slate_out, _slate_changed
                if isinstance(_slate_obj, list):
                    _slate_list = []
                    for _slate_item in _slate_obj:
                        _slate_pv, _slate_c = _slate_patch_schema(_slate_item)
                        _slate_list.append(_slate_pv)
                        if _slate_c:
                            _slate_changed = True
                    return _slate_list, _slate_changed
                return _slate_obj, False
            _slate_core_cfg = _slate_w.config_wrapper.core_config(title=_slate_w.qualname)
            _slate_gs = _SlateGenerateSchema(_slate_w.config_wrapper, _slate_w.ns_resolver)
            _slate_patched, _slate_did = _slate_patch_schema(_slate_gs.clean_schema(_slate_gs.generate_schema(_slate_w.function)))
            if _slate_did:
                _slate_w.__pydantic_validator__ = _slate_create_sv(
                    _slate_patched, _slate_w.schema_type, _slate_w.module, _slate_w.qualname,
                    'validate_call', _slate_core_cfg, _slate_w.config_wrapper.plugin_settings,
                )
            if _slate_w.validate_return:
                _slate_sig = _slate_inspect.signature(_slate_w.function)
                _slate_rt = _slate_sig.return_annotation if _slate_sig.return_annotation is not _slate_sig.empty else _slate_Any
                _slate_gs_ret = _SlateGenerateSchema(_slate_w.config_wrapper, _slate_w.ns_resolver)
                _slate_patched_ret, _slate_did_ret = _slate_patch_schema(_slate_gs_ret.clean_schema(_slate_gs_ret.generate_schema(_slate_rt)))
                if _slate_did_ret:
                    _slate_ret_sv = _slate_create_sv(
                        _slate_patched_ret, _slate_w.schema_type, _slate_w.module, _slate_w.qualname,
                        'validate_call', _slate_core_cfg, _slate_w.config_wrapper.plugin_settings,
                    )
                    _slate_w.__return_pydantic_validator__ = _slate_ret_sv.validate_python
        except Exception:
            pass
        return _slate_vc
    def _slate_wrap_validate_call(_slate_fn, _slate_cfg):
        if isinstance(_slate_fn, type) or not hasattr(_slate_fn, '__globals__'):
            try:
                return _slate_patch_reval_validator(validate_call(config=_slate_cfg, validate_return=True)(_slate_fn))
            except Exception:
                return _slate_fn
        _slate_sig = _slate_inspect.signature(_slate_fn)
        _slate_parts = []
        _slate_in_posonly = False
        _slate_seen_kw_star = False
        for _slate_p in _slate_sig.parameters.values():
            if _slate_p.kind == _slate_inspect.Parameter.POSITIONAL_ONLY:
                _slate_in_posonly = True
                _slate_parts.append(f'{_slate_p.name}=None' if _slate_p.default is not _slate_inspect.Parameter.empty else _slate_p.name)
                continue
            if _slate_in_posonly:
                _slate_parts.append('/')
                _slate_in_posonly = False
            if _slate_p.kind == _slate_inspect.Parameter.POSITIONAL_OR_KEYWORD:
                _slate_parts.append(f'{_slate_p.name}=None' if _slate_p.default is not _slate_inspect.Parameter.empty else _slate_p.name)
            elif _slate_p.kind == _slate_inspect.Parameter.VAR_POSITIONAL:
                _slate_parts.append(f'*{_slate_p.name}')
                _slate_seen_kw_star = True
            elif _slate_p.kind == _slate_inspect.Parameter.KEYWORD_ONLY:
                if not _slate_seen_kw_star:
                    _slate_parts.append('*')
                    _slate_seen_kw_star = True
                _slate_parts.append(f'{_slate_p.name}=None' if _slate_p.default is not _slate_inspect.Parameter.empty else _slate_p.name)
            elif _slate_p.kind == _slate_inspect.Parameter.VAR_KEYWORD:
                _slate_parts.append(f'**{_slate_p.name}')
        if _slate_in_posonly:
            _slate_parts.append('/')
        _slate_ns = {}
        exec(f"def _slate_arg_stub({', '.join(_slate_parts)}): return None", _slate_ns)
        _slate_arg_fn = _slate_types.FunctionType(_slate_ns['_slate_arg_stub'].__code__, _slate_fn.__globals__, _slate_fn.__name__, _slate_fn.__defaults__)
        _slate_arg_fn.__kwdefaults__ = _slate_fn.__kwdefaults__
        _slate_anns = getattr(_slate_fn, '__annotations__', {})
        _slate_arg_fn.__annotations__ = {k: v for k, v in _slate_anns.items() if k != 'return'}
        _slate_arg_fn.__qualname__ = _slate_fn.__qualname__
        _slate_arg_fn.__module__ = _slate_fn.__module__
        if hasattr(_slate_fn, '__type_params__'):
            _slate_arg_fn.__type_params__ = _slate_fn.__type_params__
        _slate_arg_validator = _slate_patch_reval_validator(validate_call(config=_slate_cfg, validate_return=False)(_slate_arg_fn))
        _slate_ret_validator = None
        _slate_ret_ann = _slate_anns.get('return', _slate_inspect.Signature.empty)
        if _slate_ret_ann is not _slate_inspect.Signature.empty and _slate_ret_ann is not _slate_Any and _slate_ret_ann != 'Any' and _slate_ret_ann != 'typing.Any':
            _slate_rns = {}
            exec('def _slate_ret_stub(_slate_ret_val): return _slate_ret_val', _slate_rns)
            _slate_ret_fn = _slate_types.FunctionType(_slate_rns['_slate_ret_stub'].__code__, _slate_fn.__globals__, _slate_fn.__name__)
            _slate_ret_fn.__annotations__ = {'_slate_ret_val': _slate_ret_ann, 'return': _slate_ret_ann}
            _slate_ret_fn.__qualname__ = _slate_fn.__qualname__
            _slate_ret_fn.__module__ = _slate_fn.__module__
            if hasattr(_slate_fn, '__type_params__'):
                _slate_ret_fn.__type_params__ = _slate_fn.__type_params__
            _slate_ret_validator = _slate_patch_reval_validator(validate_call(config=_slate_cfg, validate_return=True)(_slate_ret_fn))
        if _slate_inspect.iscoroutinefunction(_slate_fn):
            @_slate_functools.wraps(_slate_fn)
            async def _slate_wrapped(*_slate_args, **_slate_kwargs):
                _slate_arg_validator(*_slate_args, **_slate_kwargs)
                _slate_res = await _slate_fn(*_slate_args, **_slate_kwargs)
                if _slate_ret_validator is not None:
                    _slate_ret_validator(_slate_norm_ret(_slate_res))
                return _slate_res
        else:
            @_slate_functools.wraps(_slate_fn)
            def _slate_wrapped(*_slate_args, **_slate_kwargs):
                _slate_arg_validator(*_slate_args, **_slate_kwargs)
                _slate_res = _slate_fn(*_slate_args, **_slate_kwargs)
                if _slate_ret_validator is not None:
                    _slate_ret_validator(_slate_norm_ret(_slate_res))
                return _slate_res
        return _slate_wrapped
    _slate_cfg = ConfigDict(strict=${strictFlag}, arbitrary_types_allowed=True, revalidate_instances='never')
${applyLines}
except Exception:
    pass
`;
}

/** Generates python module and pytest test code for scoped per-node verification. */
export function generateVerificationFiles(
    node: SlateNode,
    dependencies?: Map<string, SlateNode>,
    nodeId?: string,
    options?: { validateCall?: PythonValidateCallMode; configOutDir?: string },
): GeneratedVerification {
    const hasCases = Array.isArray(node.cases) && node.cases.length > 0;
    const hasCheck = Array.isArray(node.check) && node.check.length > 0;
    const hasChecks = hasCases || hasCheck;

    if (!hasChecks) {
        return { moduleContent: '', testContent: '', hasChecks: false };
    }
    if (!PY_IDENTIFIER.test(node.name)) {
        throw new Error(`Invalid Python identifier for verification: "${node.name}".`);
    }

    const validateCallMode: PythonValidateCallMode = options?.validateCall
        ?? (isValidValidateCallMode(node.extra?.validateCall) ? node.extra.validateCall : 'strict');

    const futureImports: string[] = ['from __future__ import annotations'];
    const regularImports: string[] = ['import sys', 'import typing'];
    const seenImports = new Set<string>([...futureImports, ...regularImports]);
    const pushImport = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed || seenImports.has(trimmed)) return;
        seenImports.add(trimmed);
        if (trimmed.startsWith('from __future__ ')) {
            futureImports.push(trimmed);
        } else {
            regularImports.push(trimmed);
        }
    };

    const ownerNode = node.classOwner ? dependencies?.get(node.classOwner) : undefined;
    if (node.classOwner && !ownerNode) {
        throw new Error(`Owned method "${nodeId ?? node.name}" requires owning class frame "${node.classOwner}" in verification dependencies.`);
    }

    const depClassFrameIds = new Set<string>();
    const methodsByClassDep = new Map<string, Array<[string, SlateNode]>>();
    if (dependencies && dependencies.size > 0) {
        for (const [depId, depNode] of dependencies.entries()) {
            if (depNode === node || (nodeId ? depId === nodeId : depId === node.name)) continue;
            if (depNode.kind === 'class' && depNode !== ownerNode) {
                depClassFrameIds.add(depId);
            }
        }
        for (const [depId, depNode] of dependencies.entries()) {
            if (depNode === node || (nodeId ? depId === nodeId : depId === node.name)) continue;
            if (depNode.classOwner && depClassFrameIds.has(depNode.classOwner) && depNode.classOwner !== node.classOwner) {
                let list = methodsByClassDep.get(depNode.classOwner);
                if (!list) {
                    list = [];
                    methodsByClassDep.set(depNode.classOwner, list);
                }
                list.push([depId, depNode]);
            }
        }
    }

    const siblingMethods: Array<[string, SlateNode]> = [];
    const targetOwnedMethods: Array<[string, SlateNode]> = [];
    const emittedDepEntries: Array<[string, SlateNode]> = [];
    const depExportNames = new Set<string>();
    const preludeExportNames = new Set<string>();
    const depExtraImportsById = new Map<string, string[]>();
    if (dependencies && dependencies.size > 0) {
        for (const [depId, depNode] of dependencies.entries()) {
            if (depNode === node || (nodeId ? depId === nodeId : depId === node.name)) continue;
            if (ownerNode && depNode === ownerNode) {
                for (const imp of depNode.imports ?? []) {
                    pushImport(imp);
                }
                continue;
            }
            if (node.classOwner && depNode.classOwner === node.classOwner) {
                for (const imp of depNode.imports ?? []) {
                    pushImport(imp);
                }
                siblingMethods.push([depId, depNode]);
                continue;
            }
            if (node.kind === 'class' && nodeId && depNode.classOwner === nodeId) {
                for (const imp of depNode.imports ?? []) {
                    pushImport(imp);
                }
                targetOwnedMethods.push([depId, depNode]);
                continue;
            }
            if (depNode.classOwner && depClassFrameIds.has(depNode.classOwner)) {
                const list = depExtraImportsById.get(depNode.classOwner) ?? [];
                for (const imp of depNode.imports ?? []) {
                    list.push(imp);
                }
                if (list.length > 0) depExtraImportsById.set(depNode.classOwner, list);
                continue;
            }
            emittedDepEntries.push([depId, depNode]);
        }
    }

    const { preOwnerDeps, postOwnerDeps } = orderDefinitionDependencies(
        emittedDepEntries,
        dependencies ?? new Map<string, SlateNode>(),
        node.classOwner,
        ownerNode,
        methodsByClassDep,
    );

    const folderOf = (id: string): string => (id.includes('/') ? id.slice(0, id.lastIndexOf('/')) : '');
    const targetFolder = nodeId ? folderOf(node.classOwner ?? nodeId) : null;
    const explicitTargetPreludeIds = new Set<string>([...(node.context ?? []), ...(node.uses ?? [])]);
    const isolatedForeignFolders = new Set<string>();
    if (targetFolder !== null) {
        for (const [depId, depNode] of emittedDepEntries) {
            if (depNode.kind !== 'prelude') continue;
            const depFolder = folderOf(depId);
            if (depFolder !== targetFolder && !explicitTargetPreludeIds.has(depId)) {
                isolatedForeignFolders.add(depFolder);
            }
        }
        // Any foreign folder whose dependency explicitly uses an isolated prelude must also run in its own isolated scope
        // so target-folder or unrelated preludes never collide with it.
        let added = true;
        while (added) {
            added = false;
            for (const [depId, depNode] of emittedDepEntries) {
                if (depNode.kind === 'prelude') continue;
                const depFolder = folderOf(depId);
                if (depFolder === targetFolder || isolatedForeignFolders.has(depFolder)) continue;
                const owned = depNode.kind === 'class' ? (methodsByClassDep.get(depId) ?? []).map(([, m]) => m) : [];
                const refs = [depNode, ...owned].flatMap(n => [...(n.context ?? []), ...(n.uses ?? [])]);
                for (const refId of refs) {
                    const refNode = dependencies?.get(refId);
                    if (refNode?.kind === 'prelude' && isolatedForeignFolders.has(folderOf(refId))) {
                        isolatedForeignFolders.add(depFolder);
                        added = true;
                        break;
                    }
                }
            }
        }
    }

    for (const [depId, depNode] of emittedDepEntries) {
        const depFolder = folderOf(depId);
        const isIsolated = isolatedForeignFolders.size > 0 && isolatedForeignFolders.has(depFolder);
        const combinedImps = [...(depNode.imports ?? []), ...(depExtraImportsById.get(depId) ?? [])];
        for (const imp of combinedImps) {
            if (isIsolated && !imp.trim().startsWith('from __future__ ')) continue;
            pushImport(imp);
        }
    }

    for (const imp of node.imports ?? []) {
        pushImport(imp);
    }

    const regularImportBindings = new Set<string>();
    const targetPreludeBindingNames = new Set<string>();
    const preludeBindingListById = new Map<string, string[]>();
    const foreignFolderModNames = new Map<string, string>();
    const getForeignModName = (folder: string): string => {
        let modName = foreignFolderModNames.get(folder);
        if (!modName) {
            const slug = (folder || 'root').replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '') || 'ns';
            modName = `_slate_dep_${foreignFolderModNames.size}_${slug}`;
            foreignFolderModNames.set(folder, modName);
        }
        return modName;
    };
    const foreignPackageForFolder = (folder: string): string => {
        if (!folder) return '';
        const parts = folder.split('/').filter(Boolean);
        return parts.length > 0 && parts.every(seg => PY_IDENTIFIER.test(seg)) ? parts.join('.') : '';
    };

    if (isolatedForeignFolders.size > 0) {
        for (const imp of regularImports) {
            for (const item of splitImport(imp) as PythonImport[]) {
                if (item.binding) regularImportBindings.add(item.binding);
            }
        }
        for (const [depId, depNode] of emittedDepEntries) {
            if (depNode.kind !== 'prelude') continue;
            const depFolder = folderOf(depId);
            const bindings = Array.from(topLevelBindings(codeText(depNode))).filter(
                b => PY_IDENTIFIER.test(b) && !b.startsWith('_slate_') && !regularImportBindings.has(b),
            );
            preludeBindingListById.set(depId, bindings);
            if (depFolder === targetFolder || explicitTargetPreludeIds.has(depId)) {
                for (const binding of bindings) {
                    targetPreludeBindingNames.add(binding);
                }
            }
        }
    }

    let hasIsolatedForeignDep = false;
    const emitDepBlock = (targetBlocks: string[], [depId, depNode]: [string, SlateNode]): void => {
        const depFolder = folderOf(depId);
        const isIsolatedForeign = isolatedForeignFolders.size > 0 && isolatedForeignFolders.has(depFolder);

        if (isIsolatedForeign) {
            const depLines = depNode.kind === 'class'
                ? assemblePythonClassLines(depNode, methodsByClassDep.get(depId) ?? [], undefined)
                : depNode.code;
            const localImps = Array.from(new Set(
                [...(depNode.imports ?? []), ...(depExtraImportsById.get(depId) ?? [])]
                    .map(l => l.trim())
                    .filter(l => l.length > 0 && !l.startsWith('from __future__ ')),
            ));
            if (depLines.length === 0 && localImps.length === 0) return;

            hasIsolatedForeignDep = true;
            const exportNames: string[] = [];
            if (depNode.kind === 'prelude') {
                if (explicitTargetPreludeIds.has(depId)) {
                    for (const binding of topLevelBindings(codeText(depNode))) {
                        if (PY_IDENTIFIER.test(binding)) {
                            preludeExportNames.add(binding);
                            if (!regularImportBindings.has(binding)) {
                                exportNames.push(binding);
                            }
                        }
                    }
                }
            } else {
                const srcTextForBindings = depLines.join('\n');
                for (const binding of topLevelBindings(srcTextForBindings)) {
                    if (
                        PY_IDENTIFIER.test(binding)
                        && !binding.startsWith('_slate_')
                        && !regularImportBindings.has(binding)
                    ) {
                        exportNames.push(binding);
                    }
                }
                if (depNode.kind === 'class') {
                    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(depNode.name) && topLevelBindings(codeText(depNode)).has(depNode.name)) {
                        depExportNames.add(depNode.name);
                    }
                } else if (
                    !depNode.classOwner
                    && /^[A-Za-z_][A-Za-z0-9_]*$/.test(depNode.name)
                    && topLevelBindings(codeText(depNode)).has(depNode.name)
                ) {
                    depExportNames.add(depNode.name);
                }
            }

            const explicitPreludeImports: Array<[string, string[]]> = [];
            const seenExplicitPreludeIds = new Set<string>();
            const ownedForRefs = depNode.kind === 'class' ? (methodsByClassDep.get(depId) ?? []).map(([, m]) => m) : [];
            for (const refSource of [depNode, ...ownedForRefs]) {
                for (const refId of [...(refSource.context ?? []), ...(refSource.uses ?? [])]) {
                    if (seenExplicitPreludeIds.has(refId)) continue;
                    seenExplicitPreludeIds.add(refId);
                    const refNode = dependencies?.get(refId);
                    if (!refNode || refNode.kind !== 'prelude') continue;
                    const srcFolder = folderOf(refId);
                    if (srcFolder === depFolder || !isolatedForeignFolders.has(srcFolder)) continue;
                    const pBindings = preludeBindingListById.get(refId) ?? [];
                    if (pBindings.length > 0) {
                        explicitPreludeImports.push([srcFolder, pBindings]);
                    }
                }
            }

            const modName = getForeignModName(depFolder);
            const pkgName = foreignPackageForFolder(depFolder);
            const srcText = [...localImps, ...depLines].join('\n');
            targetBlocks.push(`\n# Isolated context (${depFolder || 'root'}): ${depNode.name}`);
            targetBlocks.push(
                `_slate_exec_dep(${JSON.stringify(depFolder)}, ${JSON.stringify(modName)}, ${JSON.stringify(pkgName)}, ${JSON.stringify(srcText)}, ${JSON.stringify(`<dep:${depId}>`)}, ${JSON.stringify(exportNames)}, ${JSON.stringify(explicitPreludeImports)})`,
            );
            return;
        }

        if (depNode.kind === 'class') {
            targetBlocks.push(...assemblePythonClassLines(
                depNode,
                methodsByClassDep.get(depId) ?? [],
                undefined,
                `\n# Context class: ${depNode.name}`,
            ));
            if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(depNode.name) && topLevelBindings(codeText(depNode)).has(depNode.name)) {
                depExportNames.add(depNode.name);
            }
            return;
        }
        if (depNode.code.length > 0) {
            targetBlocks.push(`\n# Context: ${depNode.name}`);
            targetBlocks.push(...depNode.code);
            if (depNode.kind === 'prelude') {
                for (const binding of topLevelBindings(codeText(depNode))) {
                    if (PY_IDENTIFIER.test(binding)) {
                        preludeExportNames.add(binding);
                    }
                }
            } else if (
                !depNode.classOwner
                && /^[A-Za-z_][A-Za-z0-9_]*$/.test(depNode.name)
                && topLevelBindings(codeText(depNode)).has(depNode.name)
            ) {
                depExportNames.add(depNode.name);
            }
        }
    };

    const depCodeBlocks: string[] = [];
    for (const entry of preOwnerDeps) {
        emitDepBlock(depCodeBlocks, entry);
    }
    const postOwnerDepBlocks: string[] = [];
    for (const entry of postOwnerDeps) {
        emitDepBlock(postOwnerDepBlocks, entry);
    }

    const moduleParts: string[] = [
        '# Auto-generated verification module for Slate atomic node',
        ...futureImports,
        ...regularImports,
    ];

    if (hasIsolatedForeignDep) {
        const sortedTargetPreludeNames = Array.from(targetPreludeBindingNames).sort();
        moduleParts.push(
            `\n# Isolated cross-folder dependency namespace helper`,
            `import __future__ as _slate_dep_future, types as _slate_dep_types`,
            `_slate_dep_ns_mods = {}`,
            `_slate_shared_exports = {}`,
            `_slate_target_prelude_names = set(${JSON.stringify(sortedTargetPreludeNames)})`,
            `def _slate_exec_dep(_slate_folder_key, _slate_mod_name, _slate_pkg_name, _slate_src, _slate_label, _slate_exports, _slate_explicit_preludes):`,
            `    _slate_mod = _slate_dep_ns_mods.get(_slate_folder_key)`,
            `    if _slate_mod is None:`,
            `        if _slate_pkg_name:`,
            `            try:`,
            `                __import__(_slate_pkg_name)`,
            `            except Exception:`,
            `                pass`,
            `            _slate_full_name = f'{_slate_pkg_name}.{_slate_mod_name}'`,
            `            _slate_mod = _slate_dep_types.ModuleType(_slate_full_name)`,
            `            _slate_mod.__package__ = _slate_pkg_name`,
            `            sys.modules[_slate_full_name] = _slate_mod`,
            `        else:`,
            `            _slate_mod = _slate_dep_types.ModuleType(_slate_mod_name)`,
            `            sys.modules[_slate_mod_name] = _slate_mod`,
            `        _slate_mod.__dict__['__builtins__'] = __builtins__`,
            `        _slate_dep_ns_mods[_slate_folder_key] = _slate_mod`,
            `    for _slate_src_folder, _slate_pnames in _slate_explicit_preludes:`,
            `        _slate_src_mod = _slate_dep_ns_mods.get(_slate_src_folder)`,
            `        if _slate_src_mod is not None:`,
            `            for _slate_pn in _slate_pnames:`,
            `                if _slate_pn in _slate_src_mod.__dict__ and _slate_pn not in _slate_mod.__dict__:`,
            `                    _slate_mod.__dict__[_slate_pn] = _slate_src_mod.__dict__[_slate_pn]`,
            `    for _slate_k, _slate_v in list(globals().items()):`,
            `        if _slate_k.startswith('_slate_') or _slate_k in ('__name__', '__doc__', '__package__', '__loader__', '__spec__', '__file__', '__cached__', '__builtins__'):`,
            `            continue`,
            `        if _slate_k in _slate_target_prelude_names:`,
            `            continue`,
            `        if _slate_k not in _slate_mod.__dict__:`,
            `            _slate_mod.__dict__[_slate_k] = _slate_v`,
            `    for _slate_k, _slate_v in _slate_shared_exports.items():`,
            `        if _slate_k not in _slate_mod.__dict__:`,
            `            _slate_mod.__dict__[_slate_k] = _slate_v`,
            `    exec(compile(_slate_src, _slate_label, 'exec', flags=_slate_dep_future.annotations.compiler_flag), _slate_mod.__dict__)`,
            `    for _slate_exp in _slate_exports:`,
            `        if _slate_exp in _slate_mod.__dict__:`,
            `            _slate_val = _slate_mod.__dict__[_slate_exp]`,
            `            _slate_shared_exports[_slate_exp] = _slate_val`,
            `            globals()[_slate_exp] = _slate_val`,
        );
    }

    if (depCodeBlocks.length > 0) {
        moduleParts.push('# Dependent context nodes');
        moduleParts.push(...depCodeBlocks);
    }

    let ownerIsStaticMethod = false;
    if (ownerNode) {
        moduleParts.push(...assemblePythonClassLines(
            ownerNode,
            siblingMethods,
            node,
            `\n# Owning class frame: ${ownerNode.name}`,
        ));
        const parsedMethod = parseModule(`${codeText(node)}\n`, '<verify-method>', node.name);
        const methodUnit = parsedMethod.units.find(u => u.parentId === null && u.name === node.name);
        ownerIsStaticMethod = Boolean(methodUnit?.decorators.some(d => d === 'staticmethod' || d.endsWith('.staticmethod')));
        const validateBlock = buildPythonValidateCallBlock(ownerNode.name, validateCallMode, 'ownerMember', node.name);
        if (validateBlock) {
            moduleParts.push(validateBlock);
        }
        if (postOwnerDepBlocks.length > 0) {
            moduleParts.push('# Dependent subclass/downstream nodes');
            moduleParts.push(...postOwnerDepBlocks);
        }
    } else {
        if (postOwnerDepBlocks.length > 0) {
            moduleParts.push(...postOwnerDepBlocks);
        }
        if (node.kind === 'class' && targetOwnedMethods.length > 0) {
            moduleParts.push(...assemblePythonClassLines(node, targetOwnedMethods, undefined, `\n# Target class: ${node.name}`));
        } else {
            moduleParts.push(`\n# Target implementation: ${node.name}`);
            moduleParts.push(...node.code);
        }

        const validateBlock = buildPythonValidateCallBlock(node.name, validateCallMode, 'function');
        if (validateBlock) {
            moduleParts.push(validateBlock);
        }
    }

    const moduleContent = moduleParts.join('\n') + '\n';
    const pkgSegments = hasRelativePythonImports(moduleContent) ? resolvePythonPkgSegments(node, nodeId) : [];
    const implImportModule = pkgSegments.length > 0
        ? `${pkgSegments.join('.')}.${node.name}_impl`
        : `${node.name}_impl`;

    const checkExtracted = hasCheck && node.check
        ? extractCheckFutureAndImports(node.check)
        : { futureImports: [] as string[], bodyLines: [] as string[], importedLines: new Set<string>() };

    let casesLines: string[] = [];
    if (hasCases && node.cases) {
        const parsedTarget = parseModule(`${codeText(node)}\n`, '<verify>', node.name);
        const targetUnit = parsedTarget.units.find(u => u.parentId === null && u.name === node.name);
        casesLines = formatCasesAsPython(node.name, node.cases, {
            returnAnnotation: targetUnit?.returnAnnotation,
            ownerClassName: ownerNode?.name,
            isStaticMethod: ownerIsStaticMethod,
        });
    }

    const primaryExportName = ownerNode ? ownerNode.name : node.name;
    const checkBodyText = checkExtracted.bodyLines.join('\n');
    const checkTopBindings = checkBodyText.length > 0
        ? topLevelBindings(checkBodyText)
        : new Set<string>();
    const referencedTestNames = new Set<string>();
    if (checkBodyText.length > 0) {
        for (const ident of identifierNames(checkBodyText)) {
            referencedTestNames.add(ident);
        }
    }
    if (casesLines.length > 0) {
        for (const ident of identifierNames(casesLines.join('\n'))) {
            referencedTestNames.add(ident);
        }
    }

    const extraTestImportSet = new Set<string>();
    for (const name of depExportNames) {
        if (name !== primaryExportName && name !== node.name && name !== 'pytest' && !checkTopBindings.has(name)) {
            extraTestImportSet.add(name);
        }
    }
    for (const name of preludeExportNames) {
        if (
            referencedTestNames.has(name)
            && name !== primaryExportName
            && name !== node.name
            && name !== 'pytest'
            && !checkTopBindings.has(name)
        ) {
            extraTestImportSet.add(name);
        }
    }
    const extraTestImports = Array.from(extraTestImportSet).sort();

    const referencedNodeImports: string[] = [];
    const seenTestImportLines = new Set<string>(['import pytest', ...checkExtracted.importedLines]);
    for (const rawImp of node.imports ?? []) {
        for (const item of splitImport(rawImp) as PythonImport[]) {
            if (item.module === '__future__' || item.module.startsWith('.')) continue;
            if (!item.binding) continue;
            if (!referencedTestNames.has(item.binding)) continue;
            if (checkTopBindings.has(item.binding)) continue;
            if (item.binding === primaryExportName || item.binding === node.name || item.binding === 'pytest') continue;
            if (extraTestImportSet.has(item.binding)) continue;
            if (seenTestImportLines.has(item.line)) continue;
            seenTestImportLines.add(item.line);
            referencedNodeImports.push(item.line);
        }
    }

    const isPytestTestName = (name: string) => name.startsWith('test') || name.startsWith('Test');
    const safeTestImports = extraTestImports.filter(name => !isPytestTestName(name));
    const pytestCollidingImports = extraTestImports.filter(isPytestTestName);
    const nextSafePyIdentifier = (base: string, reserved: Set<string>): string => {
        if (!reserved.has(base)) {
            reserved.add(base);
            return base;
        }
        let suffix = 1;
        while (reserved.has(`${base}_${suffix}`)) {
            suffix += 1;
        }
        const chosen = `${base}_${suffix}`;
        reserved.add(chosen);
        return chosen;
    };

    let nonCollectedHelperLines: string[] = [];
    if (pytestCollidingImports.length > 0) {
        const reservedNames = new Set<string>([
            'pytest',
            primaryExportName,
            ...depExportNames,
            ...preludeExportNames,
            ...checkTopBindings,
        ]);
        const userText = `${checkBodyText}\n${hasCases && node.cases ? JSON.stringify(node.cases) : ''}`;
        for (const match of userText.matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) {
            reservedNames.add(match[0]);
        }
        const helperClsName = nextSafePyIdentifier('_SlateNonTestClass', reservedNames);
        const helperFnName = nextSafePyIdentifier('_slate_mark_helper', reservedNames);
        nonCollectedHelperLines = [
            `class ${helperClsName}:`,
            `    def __init__(self, target_cls, inherited=True):`,
            `        self._target_cls = target_cls`,
            `        self._inherited = inherited`,
            `    def __get__(self, obj, owner=None):`,
            `        return False if owner is self._target_cls else self._inherited`,
            `def ${helperFnName}(obj):`,
            `    if isinstance(obj, type):`,
            `        try:`,
            `            obj.__test__ = ${helperClsName}(obj, getattr(obj, '__test__', True))`,
            `        except Exception:`,
            `            pass`,
            `        return obj`,
            `    try:`,
            `        obj.__test__ = False`,
            `        return obj`,
            `    except Exception:`,
            `        if callable(obj):`,
            `            def _wrapped(*_args, **_kwargs):`,
            `                return obj(*_args, **_kwargs)`,
            `            _wrapped.__test__ = False`,
            `            return _wrapped`,
            `        return obj`,
            `from ${implImportModule} import ${pytestCollidingImports.join(', ')}`,
            ...pytestCollidingImports.map(name => `${name} = ${helperFnName}(${name})`),
            `del ${helperClsName}, ${helperFnName}`,
        ];
    }

    const testParts: string[] = [
        '# Auto-generated pytest check file for Slate atomic node',
        ...checkExtracted.futureImports,
        'import pytest',
        ...referencedNodeImports,
        `from ${implImportModule} import ${primaryExportName}`,
        ...(safeTestImports.length > 0 ? [`from ${implImportModule} import ${safeTestImports.join(', ')}`] : []),
        ...nonCollectedHelperLines,
    ];

    if (checkExtracted.bodyLines.length > 0) {
        testParts.push('\n# Target unit check');
        testParts.push(...checkExtracted.bodyLines);
    }

    if (hasCases && node.cases) {
        testParts.push('\n# Structured cases');
        testParts.push(...casesLines);
    }

    return {
        moduleContent,
        testContent: testParts.join('\n') + '\n',
        hasChecks: true,
    };
}

export interface VerificationOptions {
    workspaceRoot: string;
    node: SlateNode;
    nodeId: string;
    dependencies?: Map<string, SlateNode>;
    isTrusted: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
    pythonPath?: string;
    language?: string;
    validateCall?: PythonValidateCallMode;
    configOutDir?: string;
    moduleMocks?: Readonly<Record<string, string>>;
    /** Optional safe subdirectory suffix isolating parallel Best-of-N candidate verifications (#82). */
    isolationKey?: string;
    executeCommand?: (cmd: string, args: string[], cwd: string, timeoutMs: number, signal?: AbortSignal) => Promise<{ code: number; stdout: string; stderr: string; timedOut?: boolean }>;
}

function defaultExecute(
    cmd: string,
    args: string[],
    cwd: string,
    timeoutMs: number,
    signal?: AbortSignal,
): Promise<{ code: number; stdout: string; stderr: string; timedOut?: boolean }> {
    return new Promise(resolve => {
        let stdout = '';
        let stderr = '';
        let timedOut = false;

        if (signal?.aborted) {
            resolve({ code: -1, stdout: '', stderr: 'Verification cancelled', timedOut: false });
            return;
        }

        if (process.platform === 'win32' && /\.(?:bat|cmd)$/i.test(cmd.trim())) {
            resolve({
                code: -1,
                stdout: '',
                stderr: `Refusing to execute batch file "${cmd}" with shell disabled. Point slate.verification.pythonPath (or PYTHON_BIN) directly to python.exe.`,
                timedOut: false,
            });
            return;
        }

        const env: NodeJS.ProcessEnv = {
            ...process.env,
            PYTHONDONTWRITEBYTECODE: '1',
            ...(process.versions.electron && cmd === process.execPath ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
        };
        const proc = child_process.spawn(cmd, args, {
            cwd,
            shell: false,
            env,
        });

        const timer = setTimeout(() => {
            timedOut = true;
            try {
                proc.kill();
            } catch {}
        }, timeoutMs);

        const onAbort = () => {
            try {
                proc.kill();
            } catch {}
        };
        signal?.addEventListener('abort', onAbort, { once: true });

        proc.stdout?.on('data', d => { stdout += d.toString(); });
        proc.stderr?.on('data', d => { stderr += d.toString(); });

        proc.on('close', code => {
            clearTimeout(timer);
            if (signal) signal.removeEventListener('abort', onAbort);
            resolve({ code: code ?? (timedOut ? -1 : 0), stdout, stderr, timedOut });
        });

        proc.on('error', err => {
            clearTimeout(timer);
            if (signal) signal.removeEventListener('abort', onAbort);
            resolve({ code: -1, stdout, stderr: `${stderr}\n${err.message}`, timedOut });
        });
    });
}

function parsePytestSummary(output: string): { passed: number; total: number; failed: number } {
    const passedMatch = output.match(/(\d+)\s+passed/);
    const failedMatch = output.match(/(\d+)\s+failed/);
    const errorMatch = output.match(/(\d+)\s+error/);

    const passed = passedMatch ? parseInt(passedMatch[1], 10) : 0;
    const failed = (failedMatch ? parseInt(failedMatch[1], 10) : 0) + (errorMatch ? parseInt(errorMatch[1], 10) : 0);
    const total = passed + failed;

    return { passed, total: total || (passed > 0 ? passed : 0), failed };
}

function extractTraceback(stdout: string, stderr: string): string {
    const text = `${stdout}\n${stderr}`;
    const failureSection = text.indexOf('FAILURES');
    if (failureSection !== -1) {
        return text.slice(failureSection).trim();
    }
    const errorSection = text.indexOf('ERRORS');
    if (errorSection !== -1) {
        return text.slice(errorSection).trim();
    }
    const tbIndex = text.indexOf('Traceback (most recent call last):');
    if (tbIndex !== -1) {
        return text.slice(tbIndex).trim();
    }
    return text.trim();
}

/** Runs scoped verification (Pydantic + pytest + mutmut for Python; strict tsc + isolated Node runner for TS/JS). */
export async function runNodeVerification(options: VerificationOptions): Promise<NodeVerificationResult> {
    const effectiveLang = tryNormalizeLanguage(options.language ?? options.node.language) ?? 'python';
    if (effectiveLang === 'typescript' || effectiveLang === 'javascript') {
        return runTsNodeVerification({ ...options, language: effectiveLang });
    }

    const {
        workspaceRoot,
        node,
        nodeId,
        dependencies,
        isTrusted,
        timeoutMs = 15000,
        pythonPath: rawPythonPath,
        validateCall,
        configOutDir: rawConfigOutDir,
        executeCommand = defaultExecute,
        signal,
    } = options;

    const currentHash = sourceHash(codeText(node));

    if (signal?.aborted) {
        return {
            nodeId,
            state: 'failed',
            timestamp: Date.now(),
            sourceHash: currentHash,
            diagnostics: ['Verification was cancelled.'],
        };
    }

    if (!isTrusted) {
        return {
            nodeId,
            state: 'failed',
            timestamp: Date.now(),
            sourceHash: currentHash,
            diagnostics: ['Workspace is not trusted. Cannot execute verification.'],
        };
    }

    if (!PY_IDENTIFIER.test(node.name)) {
        return {
            nodeId,
            state: 'failed',
            timestamp: Date.now(),
            sourceHash: currentHash,
            diagnostics: [`Invalid Python identifier "${node.name}".`],
        };
    }

    let configOutDir = rawConfigOutDir;
    let projectValidateCall: PythonValidateCallMode | undefined;
    const needValidateCallFromCfg = validateCall === undefined && !isValidValidateCallMode(node.extra?.validateCall);
    if (configOutDir === undefined || needValidateCallFromCfg) {
        try {
            const slateCfgPath = path.join(workspaceRoot, 'slate', 'slate.json');
            if (fs.existsSync(slateCfgPath)) {
                const rawCfg = JSON.parse(await fs.promises.readFile(slateCfgPath, 'utf8')) as {
                    compile?: { outDir?: unknown };
                    verification?: { validateCall?: unknown };
                };
                if (configOutDir === undefined && typeof rawCfg?.compile?.outDir === 'string') {
                    configOutDir = rawCfg.compile.outDir;
                }
                if (needValidateCallFromCfg && isValidValidateCallMode(rawCfg?.verification?.validateCall)) {
                    projectValidateCall = rawCfg.verification.validateCall;
                }
            }
        } catch {
            // Ignore malformed or unreadable slate.json during verification
        }
    }

    const validateCallMode = validateCall
        ?? (isValidValidateCallMode(node.extra?.validateCall) ? node.extra.validateCall : undefined)
        ?? projectValidateCall;

    let generated: GeneratedVerification;
    try {
        generated = generateVerificationFiles(node, dependencies, nodeId, { validateCall: validateCallMode, configOutDir });
    } catch (error) {
        return {
            nodeId,
            state: 'failed',
            timestamp: Date.now(),
            sourceHash: currentHash,
            diagnostics: [error instanceof Error ? error.message : String(error)],
        };
    }
    const { moduleContent, testContent, hasChecks } = generated;

    if (!hasChecks) {
        return {
            nodeId,
            state: 'untested',
            timestamp: Date.now(),
            sourceHash: currentHash,
            diagnostics: ['Node has no check or cases; status is untested.'],
        };
    }

    const pythonPath = resolvePythonPath(rawPythonPath, workspaceRoot);
    const normNodeRel = normalizeCompileOutputPath(nodeId);
    const pyRelSegments = normNodeRel
        ? normNodeRel.split('/')
        : [`${nodeId.replace(/[^a-zA-Z0-9_-]/g, '_')}-${createHash('sha256').update(nodeId).digest('hex').slice(0, 12)}`];
    const rawIso = options.isolationKey?.trim();
    const safeIso = rawIso && /^[A-Za-z0-9_-]{1,32}$/.test(rawIso) ? rawIso : undefined;
    const buildDir = safeIso
        ? path.join(workspaceRoot, '.slate', 'build', 'verify', ...pyRelSegments, safeIso)
        : path.join(workspaceRoot, '.slate', 'build', 'verify', ...pyRelSegments);
    await fs.promises.mkdir(buildDir, { recursive: true });
    for (const staleEntry of ['__pycache__', '.pytest_cache', '.mutmut-cache', 'mutants', 'conftest.py']) {
        await fs.promises.rm(path.join(buildDir, staleEntry), { recursive: true, force: true });
    }

    const pkgSegments = hasRelativePythonImports(moduleContent) ? resolvePythonPkgSegments(node, nodeId) : [];
    const foreignPkgSegmentLists: string[][] = [];
    if (dependencies && dependencies.size > 0) {
        for (const [depId, depNode] of dependencies.entries()) {
            const combinedDepSrc = [...(depNode.imports ?? []), ...depNode.code].join('\n');
            if (hasRelativePythonImports(combinedDepSrc)) {
                const segs = resolvePythonPkgSegments(depNode, depId);
                if (segs.length > 0) foreignPkgSegmentLists.push(segs);
            }
        }
    }
    const allPkgPrefixes = new Map<string, string[]>();
    for (const segList of [pkgSegments, ...foreignPkgSegmentLists]) {
        for (let idx = 0; idx < segList.length; idx++) {
            const prefix = segList.slice(0, idx + 1);
            allPkgPrefixes.set(prefix.join('/'), prefix);
        }
    }
    const normConfigOutDir = configOutDir ? normalizeCompileOutputPath(configOutDir) : null;
    let moduleFile: string;
    let mutmutTargetRel: string;

    if (allPkgPrefixes.size > 0) {
        const rootSearchBases: string[] = [];
        const addBase = (candidate: string) => {
            const resolved = path.resolve(candidate);
            if (!rootSearchBases.includes(resolved) && fs.existsSync(resolved)) {
                try {
                    if (fs.statSync(resolved).isDirectory()) rootSearchBases.push(resolved);
                } catch {}
            }
        };
        if (normConfigOutDir) addBase(path.join(workspaceRoot, normConfigOutDir));
        addBase(path.join(workspaceRoot, 'src'));
        addBase(workspaceRoot);

        for (const prefix of [...allPkgPrefixes.values()].sort((a, b) => a.length - b.length || a.join('/').localeCompare(b.join('/')))) {
            const prefixDir = path.join(buildDir, ...prefix);
            await fs.promises.mkdir(prefixDir, { recursive: true });
            const initFile = path.join(prefixDir, '__init__.py');
            assertPathInsideDir(buildDir, initFile, 'initFile');
            const pkgExtraDirs: string[] = [];
            for (const base of rootSearchBases) {
                const candidate = path.join(base, ...prefix);
                try {
                    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
                        pkgExtraDirs.push(candidate);
                    }
                } catch {}
            }
            const initContent = [
                `__path__ = __import__('pkgutil').extend_path(__path__, __name__)`,
                `for _slate_pkg_dir in ${JSON.stringify(pkgExtraDirs)}:`,
                `    if _slate_pkg_dir not in __path__:`,
                `        __path__.append(_slate_pkg_dir)`,
                `import os as _slate_os`,
                `for _slate_pkg_dir in ${JSON.stringify(pkgExtraDirs)}:`,
                `    _slate_real_init = _slate_os.path.join(_slate_pkg_dir, '__init__.py')`,
                `    if _slate_os.path.isfile(_slate_real_init):`,
                `        with open(_slate_real_init, 'r', encoding='utf-8') as _slate_f:`,
                `            _slate_real_src = _slate_f.read()`,
                `        if _slate_real_src.strip():`,
                `            _slate_prev_file = __file__`,
                `            _slate_saved_path = list(__path__)`,
                `            try:`,
                `                __file__ = _slate_real_init`,
                `                exec(compile(_slate_real_src, _slate_real_init, 'exec'), globals())`,
                `            finally:`,
                `                __file__ = _slate_prev_file`,
                `                _slate_new_path = list(globals().get('__path__', []))`,
                `                _slate_merged_path = []`,
                `                for _slate_p in [*_slate_saved_path, *_slate_new_path]:`,
                `                    if _slate_p not in _slate_merged_path:`,
                `                        _slate_merged_path.append(_slate_p)`,
                `                __path__ = _slate_merged_path`,
                `            break`,
                `for _slate_k in [k for k in list(globals()) if k.startswith('_slate_')]:`,
                `    globals().pop(_slate_k, None)`,
                `globals().pop('_slate_k', None)`,
                '',
            ].join('\n');
            await fs.promises.writeFile(initFile, initContent, 'utf8');
        }

        const conftestFile = path.join(buildDir, 'conftest.py');
        assertPathInsideDir(buildDir, conftestFile, 'conftestFile');
        const conftestContent = [
            `import os, sys`,
            `_slate_build_dir = os.path.dirname(os.path.abspath(__file__))`,
            `for _slate_p in reversed([_slate_build_dir, *${JSON.stringify(rootSearchBases)}]):`,
            `    if _slate_p in sys.path:`,
            `        sys.path.remove(_slate_p)`,
            `    sys.path.insert(0, _slate_p)`,
            '',
        ].join('\n');
        await fs.promises.writeFile(conftestFile, conftestContent, 'utf8');
    }

    if (pkgSegments.length > 0) {
        const pkgDir = path.join(buildDir, ...pkgSegments);
        await fs.promises.mkdir(pkgDir, { recursive: true });
        moduleFile = path.join(pkgDir, `${node.name}_impl.py`);
        mutmutTargetRel = [...pkgSegments, `${node.name}_impl.py`].join('/');
    } else {
        moduleFile = path.join(buildDir, `${node.name}_impl.py`);
        mutmutTargetRel = `${node.name}_impl.py`;
    }

    const testFile = path.join(buildDir, `test_${node.name}.py`);
    assertPathInsideDir(buildDir, moduleFile, 'moduleFile');
    assertPathInsideDir(buildDir, testFile, 'testFile');

    await fs.promises.writeFile(moduleFile, moduleContent, 'utf8');
    await fs.promises.writeFile(testFile, testContent, 'utf8');

    // 1. Run pytest
    const pytestRes = await executeCommand(pythonPath, ['-m', 'pytest', `test_${node.name}.py`, '-v'], buildDir, timeoutMs, signal);

    if (signal?.aborted) {
        return {
            nodeId,
            state: 'failed',
            timestamp: Date.now(),
            sourceHash: currentHash,
            diagnostics: ['Verification was cancelled.'],
        };
    }

    if (pytestRes.timedOut) {
        return {
            nodeId,
            state: 'failed',
            timestamp: Date.now(),
            sourceHash: currentHash,
            diagnostics: [`Verification timed out after ${timeoutMs}ms`],
        };
    }

    const combinedOutput = `${pytestRes.stdout}\n${pytestRes.stderr}`;
    const { passed, total, failed } = parsePytestSummary(combinedOutput);
    const pydanticValid = !combinedOutput.includes('ValidationError') && !combinedOutput.includes('pydantic_core._pydantic_core.ValidationError');

    if (pytestRes.code !== 0 || failed > 0 || !pydanticValid) {
        return {
            nodeId,
            state: 'failed',
            timestamp: Date.now(),
            sourceHash: currentHash,
            pydanticValid,
            testsPassed: passed,
            testsTotal: total,
            traceback: extractTraceback(pytestRes.stdout, pytestRes.stderr),
            diagnostics: [
                !pydanticValid ? 'Pydantic contract/type validation failed' : 'Pytest check failed',
            ],
        };
    }

    // 2. Pytest passed -> run scoped mutmut mutation testing if available
    const mutmutCheck = await executeCommand(pythonPath, ['-m', 'mutmut', '--version'], buildDir, 5000, signal);
    const mutmutOutCheck = `${mutmutCheck.stdout} ${mutmutCheck.stderr}`;
    const mutmutAvailable = mutmutCheck.code === 0 && !mutmutOutCheck.includes('WSL');

    if (!mutmutAvailable) {
        const reason = mutmutOutCheck.includes('WSL')
            ? 'mutmut requires Linux/WSL environment'
            : 'mutmut not found in environment';
        return {
            nodeId,
            state: 'passed',
            timestamp: Date.now(),
            sourceHash: currentHash,
            pydanticValid: true,
            testsPassed: passed,
            testsTotal: total,
            diagnostics: [`Pytest passed; mutmut mutation testing skipped (${reason}).`],
        };
    }

    // Run mutmut against target module
    const mutmutRun = await executeCommand(
        pythonPath,
        ['-m', 'mutmut', 'run', '--paths-to-mutate', mutmutTargetRel, '--tests-dir', '.'],
        buildDir,
        timeoutMs,
        signal,
    );

    if (signal?.aborted) {
        return {
            nodeId,
            state: 'failed',
            timestamp: Date.now(),
            sourceHash: currentHash,
            diagnostics: ['Verification was cancelled.'],
        };
    }

    if (mutmutRun.timedOut) {
        return {
            nodeId,
            state: 'passed',
            timestamp: Date.now(),
            sourceHash: currentHash,
            pydanticValid: true,
            testsPassed: passed,
            testsTotal: total,
            diagnostics: [`Pytest passed; mutmut mutation testing timed out after ${timeoutMs}ms.`],
        };
    }

    const mutmutOut = `${mutmutRun.stdout}\n${mutmutRun.stderr}`;
    const survivingMatch = mutmutOut.match(/(\d+)\s+survived/i) || mutmutOut.match(/survived\s*:\s*(\d+)/i);
    const killedMatch = mutmutOut.match(/(\d+)\s+killed/i) || mutmutOut.match(/killed\s*:\s*(\d+)/i);

    const surviving = survivingMatch ? parseInt(survivingMatch[1], 10) : 0;
    const killed = killedMatch ? parseInt(killedMatch[1], 10) : 0;
    const totalMutants = surviving + killed;

    if (mutmutRun.code !== 0 && totalMutants === 0) {
        return {
            nodeId,
            state: 'passed',
            timestamp: Date.now(),
            sourceHash: currentHash,
            pydanticValid: true,
            testsPassed: passed,
            testsTotal: total,
            diagnostics: [`Pytest passed; mutmut execution note: ${mutmutRun.stderr.slice(0, 100) || 'completed'}`],
        };
    }

    if (surviving > 0) {
        // Retrieve mutant diff
        const showRes = await executeCommand(pythonPath, ['-m', 'mutmut', 'show', '1'], buildDir, 5000);
        return {
            nodeId,
            state: 'mutant_survived',
            timestamp: Date.now(),
            sourceHash: currentHash,
            pydanticValid: true,
            testsPassed: passed,
            testsTotal: total,
            survivingMutants: surviving,
            totalMutants,
            mutantDiff: showRes.stdout.trim() || 'Mutant survived test suite without triggering failure.',
            diagnostics: [`${surviving} surviving mutant(s) detected by mutmut; test suite lacks mutant detection power.`],
        };
    }

    return {
        nodeId,
        state: 'passed',
        timestamp: Date.now(),
        sourceHash: currentHash,
        pydanticValid: true,
        testsPassed: passed,
        testsTotal: total,
        survivingMutants: 0,
        totalMutants: totalMutants > 0 ? totalMutants : undefined,
    };
}

function buildTsHarnessSource(isEsm: boolean): string {
    const header = isEsm
        ? `import { pathToFileURL } from 'node:url';\nimport { isDeepStrictEqual } from 'node:util';`
        : `const { isDeepStrictEqual } = require('node:util');`;
    const loadEntry = isEsm
        ? `await import(pathToFileURL(testEntry).href);`
        : `require(testEntry);`;
    return `${header}

const __slateTests = [];
function describe(_name, fn) { fn(); }
function test(name, fn) { __slateTests.push({ name: String(name), fn }); }
const it = test;

function makeMatchers(actual, negated) {
    const check = (pass, message) => {
        const ok = negated ? !pass : pass;
        if (!ok) throw new Error(negated ? 'Negated expectation failed: ' + message : message);
    };
    return {
        toBe: (expected) => check(Object.is(actual, expected), 'Expected ' + JSON.stringify(expected) + ', received ' + JSON.stringify(actual)),
        toEqual: (expected) => check(isDeepStrictEqual(actual, expected), 'Expected deep equal ' + JSON.stringify(expected) + ', received ' + JSON.stringify(actual)),
        toStrictEqual: (expected) => check(isDeepStrictEqual(actual, expected), 'Expected strict equal ' + JSON.stringify(expected) + ', received ' + JSON.stringify(actual)),
        toBeTruthy: () => check(Boolean(actual), 'Expected truthy value, received ' + JSON.stringify(actual)),
        toBeFalsy: () => check(!actual, 'Expected falsy value, received ' + JSON.stringify(actual)),
        toBeNull: () => check(actual === null, 'Expected null, received ' + JSON.stringify(actual)),
        toBeUndefined: () => check(actual === undefined, 'Expected undefined, received ' + JSON.stringify(actual)),
        toBeDefined: () => check(actual !== undefined, 'Expected defined value, received undefined'),
        toBeNaN: () => check(typeof actual === 'number' && Number.isNaN(actual), 'Expected NaN, received ' + String(actual)),
        toBeInstanceOf: (ctor) => check(typeof ctor === 'function' && actual instanceof ctor, 'Expected value to be instance of ' + (ctor && ctor.name ? ctor.name : String(ctor))),
        toContain: (item) => {
            const has = typeof actual === 'string'
                ? actual.includes(String(item))
                : Array.isArray(actual) || actual instanceof Set
                    ? [...actual].includes(item)
                    : false;
            check(has, 'Expected ' + JSON.stringify(actual) + ' to contain ' + JSON.stringify(item));
        },
        toHaveLength: (len) => check(actual != null && actual.length === len, 'Expected length ' + len + ', received ' + (actual ? actual.length : actual)),
        toBeGreaterThan: (n) => check(typeof actual === 'number' && actual > n, 'Expected ' + actual + ' > ' + n),
        toBeGreaterThanOrEqual: (n) => check(typeof actual === 'number' && actual >= n, 'Expected ' + actual + ' >= ' + n),
        toBeLessThan: (n) => check(typeof actual === 'number' && actual < n, 'Expected ' + actual + ' < ' + n),
        toBeLessThanOrEqual: (n) => check(typeof actual === 'number' && actual <= n, 'Expected ' + actual + ' <= ' + n),
        toBeCloseTo: (n, precision = 2) => {
            const diff = Math.abs(Number(actual) - n);
            check(diff < Math.pow(10, -precision) / 2, 'Expected ' + actual + ' to be close to ' + n);
        },
        toMatch: (pat) => check(pat instanceof RegExp ? pat.test(String(actual)) : String(actual).includes(String(pat)), 'Expected ' + JSON.stringify(actual) + ' to match ' + String(pat)),
        toThrow: (expected) => {
            if (typeof actual !== 'function') throw new Error('toThrow requires a function');
            let threw = false;
            let caught = null;
            try { actual(); } catch (e) { threw = true; caught = e; }
            let matched = threw;
            if (threw && expected !== undefined) {
                const msg = caught && caught.message ? caught.message : String(caught);
                matched = expected instanceof RegExp ? expected.test(msg) : msg.includes(String(expected));
            }
            check(matched, expected !== undefined ? 'Expected function to throw matching ' + String(expected) : 'Expected function to throw');
        },
    };
}

function expect(actual) {
    return Object.assign(makeMatchers(actual, false), { not: makeMatchers(actual, true) });
}

globalThis.describe = describe;
globalThis.test = test;
globalThis.it = it;
globalThis.expect = expect;
globalThis.__slateJsx = (tag, props, ...children) => ({ type: tag, props: props || {}, children });
globalThis.__slateFragment = Symbol.for('slate.fragment');

(async () => {
    const testEntry = process.argv[2];
    const failures = [];
    let passed = 0;
    let failed = 0;
    try {
        ${loadEntry}
    } catch (err) {
        failed += 1;
        failures.push('module load: ' + (err && err.stack ? err.stack : String(err)));
    }
    for (const t of __slateTests) {
        try {
            await t.fn();
            passed += 1;
        } catch (err) {
            failed += 1;
            failures.push(t.name + ': ' + (err && err.stack ? err.stack : String(err)));
        }
    }
    const total = passed + failed;
    console.log('SLATE_TS_VERIFY_RESULT:' + JSON.stringify({ passed, failed, total, failures }));
    process.exit(failed > 0 ? 1 : 0);
})();
`;
}

const TS_HARNESS_SOURCE = buildTsHarnessSource(false);
const TS_ESM_HARNESS_SOURCE = buildTsHarnessSource(true);

const TS_PRELUDE_DECLARATIONS = `
declare function describe(name: string, fn: () => void): void;
declare function it(name: string, fn: () => void | Promise<void>): void;
declare function test(name: string, fn: () => void | Promise<void>): void;
interface SlateExpectMatchers {
    toBe(expected: unknown): void;
    toEqual(expected: unknown): void;
    toStrictEqual(expected: unknown): void;
    toBeTruthy(): void;
    toBeFalsy(): void;
    toBeNull(): void;
    toBeUndefined(): void;
    toBeDefined(): void;
    toBeNaN(): void;
    toBeInstanceOf(ctor: abstract new (...args: any[]) => unknown): void;
    toContain(item: unknown): void;
    toHaveLength(len: number): void;
    toBeGreaterThan(n: number): void;
    toBeGreaterThanOrEqual(n: number): void;
    toBeLessThan(n: number): void;
    toBeLessThanOrEqual(n: number): void;
    toBeCloseTo(n: number, precision?: number): void;
    toMatch(pattern: RegExp | string): void;
    toThrow(expected?: string | RegExp): void;
}
declare function expect(actual: unknown): SlateExpectMatchers & { not: SlateExpectMatchers };
declare module 'vitest' {
    export { describe, it, test, expect };
}
`;

const TS_FALLBACK_NO_LIB_DECLARATIONS = `
type PropertyKey = string | number | symbol;
interface Array<T> {
    readonly length: number;
    [n: number]: T;
    push(...items: T[]): number;
    pop(): T | undefined;
    map<U>(fn: (value: T, index: number, array: T[]) => U): U[];
    filter(fn: (value: T, index: number, array: T[]) => unknown): T[];
    reduce<U>(fn: (acc: U, value: T, index: number) => U, init: U): U;
    forEach(fn: (value: T, index: number) => void): void;
    some(fn: (value: T, index: number) => unknown): boolean;
    every(fn: (value: T, index: number) => unknown): boolean;
    find(fn: (value: T, index: number) => unknown): T | undefined;
    includes(value: T): boolean;
    indexOf(value: T): number;
    slice(start?: number, end?: number): T[];
    join(sep?: string): string;
    sort(cmp?: (a: T, b: T) => number): this;
    [Symbol.iterator](): IterableIterator<T>;
}
interface ReadonlyArray<T> extends Array<T> {}
interface Iterable<T> { [Symbol.iterator](): Iterator<T>; }
interface Iterator<T> { next(): { value: T; done: boolean }; }
interface IterableIterator<T> extends Iterable<T>, Iterator<T> {}
interface SymbolConstructor { readonly iterator: unique symbol; }
declare var Symbol: SymbolConstructor;
interface Function {}
interface Object {}
interface RegExp { test(input: string): boolean; exec(input: string): string[] | null; }
interface String {
    readonly length: number;
    trim(): string;
    trimStart(): string;
    trimEnd(): string;
    toLowerCase(): string;
    toUpperCase(): string;
    includes(search: string): boolean;
    startsWith(search: string): boolean;
    endsWith(search: string): boolean;
    indexOf(search: string): number;
    slice(start?: number, end?: number): string;
    split(sep: string | RegExp): string[];
    replace(search: string | RegExp, replace: string): string;
    match(pat: RegExp): string[] | null;
}
interface Boolean {}
interface Number { toFixed(digits?: number): string; }
interface IArguments {}
interface Error { name: string; message: string; stack?: string; }
declare var Error: { new (message?: string): Error; (message?: string): Error; };
interface Promise<T> { then<U>(fn?: (val: T) => U | Promise<U>): Promise<U>; catch(fn?: (err: unknown) => unknown): Promise<T>; }
interface Set<T> { add(val: T): this; has(val: T): boolean; delete(val: T): boolean; readonly size: number; }
interface Map<K, V> { get(k: K): V | undefined; set(k: K, v: V): this; has(k: K): boolean; delete(k: K): boolean; readonly size: number; }
type Record<K extends keyof any, T> = { [P in K]: T };
type Partial<T> = { [P in keyof T]?: T[P] };
type Readonly<T> = { readonly [P in keyof T]: T[P] };
declare var Array: { isArray(arg: unknown): arg is unknown[]; from<T>(it: Iterable<T>): T[]; };
declare var Object: { keys(o: object): string[]; values<T>(o: Record<string, T>): T[]; entries<T>(o: Record<string, T>): [string, T][]; assign<T extends object, U>(t: T, u: U): T & U; is(a: unknown, b: unknown): boolean; };
declare var Math: { min(...vals: number[]): number; max(...vals: number[]): number; floor(x: number): number; ceil(x: number): number; round(x: number): number; abs(x: number): number; sqrt(x: number): number; pow(x: number, y: number): number; };
declare var JSON: { stringify(v: unknown): string; parse(text: string): unknown; };
declare var Number: { isNaN(v: unknown): boolean; isFinite(v: unknown): boolean; isInteger(v: unknown): boolean; (v?: unknown): number; };
declare var String: { (v?: unknown): string; };
declare var Boolean: { (v?: unknown): boolean; };
declare var console: { log(...args: unknown[]): void; error(...args: unknown[]): void; warn(...args: unknown[]): void; };
`;

function resolveTypeScriptLibDir(): string | undefined {
    try {
        const tsEntry = require.resolve('typescript');
        const dir = path.dirname(tsEntry);
        if (fs.existsSync(path.join(dir, 'lib.es2022.d.ts')) || fs.existsSync(path.join(dir, 'lib.d.ts'))) {
            return dir;
        }
    } catch {
        // Standalone bundle without node_modules/typescript on disk
    }
    return undefined;
}

function hasWorkspaceReactTypes(startDir: string): boolean {
    let dir = path.resolve(startDir);
    for (let i = 0; i < 6; i++) {
        if (fs.existsSync(path.join(dir, 'node_modules', '@types', 'react'))) return true;
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    return false;
}

function inspectTsModuleDeclarations(
    source: string,
    fileName: string,
): {
    allSymbols: string[];
    valueSymbols: string[];
    typeSymbols: string[];
    exportedVariables: string[];
    unexportedValues: string[];
    unexportedTypes: string[];
} {
    const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKindForPath(fileName, source));
    const allSymbols: string[] = [];
    const valueSymbols: string[] = [];
    const typeSymbols: string[] = [];
    const exportedVariables: string[] = [];
    const unexportedValues: string[] = [];
    const unexportedTypes: string[] = [];
    const seen = new Set<string>();
    const seenValues = new Set<string>();
    const seenTypes = new Set<string>();
    const seenExportedVars = new Set<string>();
    const seenNamedExportedVal = new Set<string>();
    const seenUnexportedVal = new Set<string>();
    const seenUnexportedType = new Set<string>();

    const collectBindingNames = (binding: ts.BindingName, out: string[]): void => {
        if (ts.isIdentifier(binding)) {
            out.push(binding.text);
        } else if (ts.isObjectBindingPattern(binding) || ts.isArrayBindingPattern(binding)) {
            for (const el of binding.elements) {
                if (ts.isBindingElement(el)) {
                    collectBindingNames(el.name, out);
                }
            }
        }
    };

    const record = (names: readonly string[], isNamedExport: boolean, kind: 'value' | 'type' | 'both') => {
        for (const sym of names) {
            if (!sym) continue;
            if (!seen.has(sym)) {
                seen.add(sym);
                allSymbols.push(sym);
            }
            if ((kind === 'value' || kind === 'both') && !seenValues.has(sym)) {
                seenValues.add(sym);
                valueSymbols.push(sym);
            }
            if ((kind === 'type' || kind === 'both') && !seenTypes.has(sym)) {
                seenTypes.add(sym);
                typeSymbols.push(sym);
            }
            if (isNamedExport && (kind === 'value' || kind === 'both')) {
                seenNamedExportedVal.add(sym);
            }
            if (!isNamedExport) {
                if (kind === 'type') {
                    if (!seenUnexportedType.has(sym)) {
                        seenUnexportedType.add(sym);
                        unexportedTypes.push(sym);
                    }
                } else if (!seenUnexportedVal.has(sym)) {
                    seenUnexportedVal.add(sym);
                    unexportedValues.push(sym);
                }
            }
        }
    };

    for (const stmt of sf.statements) {
        if (ts.isImportDeclaration(stmt)) continue;
        const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
        const hasExport = Boolean(mods?.some(m => m.kind === ts.SyntaxKind.ExportKeyword));
        const hasDefault = Boolean(mods?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword));
        const isNamedExport = hasExport && !hasDefault;

        if (ts.isVariableStatement(stmt)) {
            const names: string[] = [];
            for (const decl of stmt.declarationList.declarations) {
                collectBindingNames(decl.name, names);
            }
            record(names, isNamedExport, 'value');
            if (isNamedExport) {
                for (const sym of names) {
                    if (sym && !seenExportedVars.has(sym)) {
                        seenExportedVars.add(sym);
                        exportedVariables.push(sym);
                    }
                }
            }
        } else if (ts.isFunctionDeclaration(stmt)) {
            if (stmt.name) record([stmt.name.text], isNamedExport, 'value');
        } else if (ts.isClassDeclaration(stmt) || ts.isEnumDeclaration(stmt)) {
            if (stmt.name) record([stmt.name.text], isNamedExport, 'both');
        } else if (ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) {
            record([stmt.name.text], isNamedExport, 'type');
        }
    }

    const finalUnexportedTypes = unexportedTypes.filter(sym => !seenNamedExportedVal.has(sym));
    return { allSymbols, valueSymbols, typeSymbols, exportedVariables, unexportedValues, unexportedTypes: finalUnexportedTypes };
}

function collectTsReferencedNamespaces(
    source: string,
    fileName: string,
): { valueRefs: Set<string>; typeRefs: Set<string> } {
    const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKindForPath(fileName, source));
    const host: ts.CompilerHost = {
        getSourceFile: (requested) => (requested === fileName ? sf : undefined),
        writeFile: () => {},
        getCurrentDirectory: () => '',
        getDirectories: () => [],
        fileExists: (requested) => requested === fileName,
        readFile: () => undefined,
        getCanonicalFileName: (name) => name,
        useCaseSensitiveFileNames: () => true,
        getNewLine: () => '\n',
        getDefaultLibFileName: () => '__slate_no_lib.d.ts',
    };
    const program = ts.createProgram(
        [fileName],
        {
            allowJs: true,
            noLib: true,
            noResolve: true,
            jsx: ts.JsxEmit.Preserve,
            target: ts.ScriptTarget.Latest,
            module: ts.ModuleKind.ESNext,
        },
        host,
    );
    const checker = program.getTypeChecker();
    const isLocallyResolved = (sym: ts.Symbol | undefined): boolean =>
        Boolean(sym?.declarations && sym.declarations.some(decl => decl.getSourceFile() === sf));

    const valueRefs = new Set<string>();
    const typeRefs = new Set<string>();

    const recordEntityNameRoot = (name: ts.EntityName, target: Set<string>): void => {
        let cur: ts.EntityName = name;
        while (ts.isQualifiedName(cur)) {
            cur = cur.left;
        }
        if (ts.isIdentifier(cur) && !isLocallyResolved(checker.getSymbolAtLocation(cur))) {
            target.add(cur.text);
        }
    };

    const visitDecorators = (node: ts.Node): void => {
        if (!ts.canHaveDecorators(node)) return;
        for (const dec of ts.getDecorators(node) ?? []) {
            visit(dec, false);
        }
    };

    const visitBindingPattern = (binding: ts.BindingName): void => {
        if (ts.isIdentifier(binding)) return;
        for (const el of binding.elements) {
            if (!ts.isBindingElement(el)) continue;
            if (el.propertyName && ts.isComputedPropertyName(el.propertyName)) {
                visit(el.propertyName.expression, false);
            }
            visitBindingPattern(el.name);
            if (el.initializer) visit(el.initializer, false);
        }
    };

    const visit = (node: ts.Node, inType: boolean): void => {
        if (ts.isImportDeclaration(node) || ts.isJsxClosingElement(node)) return;
        visitDecorators(node);

        if (ts.isVariableDeclaration(node) || ts.isParameter(node)) {
            visitBindingPattern(node.name);
            if (node.type) visit(node.type, true);
            if (node.initializer) visit(node.initializer, false);
            return;
        }

        if (
            ts.isFunctionDeclaration(node)
            || ts.isFunctionExpression(node)
            || ts.isArrowFunction(node)
            || ts.isMethodDeclaration(node)
            || ts.isMethodSignature(node)
            || ts.isGetAccessorDeclaration(node)
            || ts.isSetAccessorDeclaration(node)
            || ts.isConstructorDeclaration(node)
            || ts.isCallSignatureDeclaration(node)
            || ts.isConstructSignatureDeclaration(node)
            || ts.isFunctionTypeNode(node)
            || ts.isConstructorTypeNode(node)
        ) {
            if ('name' in node && node.name && ts.isComputedPropertyName(node.name)) {
                visit(node.name.expression, false);
            }
            for (const tp of node.typeParameters ?? []) visit(tp, true);
            for (const param of node.parameters) visit(param, false);
            if (node.type) visit(node.type, true);
            if ('body' in node && node.body) visit(node.body, false);
            return;
        }

        if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
            for (const tp of node.typeParameters ?? []) visit(tp, true);
            for (const hc of node.heritageClauses ?? []) {
                const isImplements = hc.token === ts.SyntaxKind.ImplementsKeyword;
                for (const t of hc.types) {
                    visit(t.expression, isImplements);
                    for (const ta of t.typeArguments ?? []) visit(ta, true);
                }
            }
            for (const member of node.members) visit(member, false);
            return;
        }

        if (ts.isInterfaceDeclaration(node)) {
            for (const tp of node.typeParameters ?? []) visit(tp, true);
            for (const hc of node.heritageClauses ?? []) {
                for (const t of hc.types) visit(t, true);
            }
            for (const member of node.members) visit(member, true);
            return;
        }

        if (ts.isTypeAliasDeclaration(node)) {
            for (const tp of node.typeParameters ?? []) visit(tp, true);
            visit(node.type, true);
            return;
        }

        if (ts.isEnumDeclaration(node)) {
            for (const member of node.members) {
                if (ts.isComputedPropertyName(member.name)) {
                    visit(member.name.expression, false);
                }
                if (member.initializer) visit(member.initializer, false);
            }
            return;
        }

        if (ts.isTypeParameterDeclaration(node)) {
            if (node.constraint) visit(node.constraint, true);
            if (node.default) visit(node.default, true);
            return;
        }

        if (ts.isTypePredicateNode(node)) {
            if (node.type) visit(node.type, true);
            return;
        }

        if (ts.isInferTypeNode(node)) {
            visit(node.typeParameter, true);
            return;
        }

        if (ts.isNamedTupleMember(node)) {
            visit(node.type, true);
            return;
        }

        if (ts.isImportTypeNode(node)) {
            for (const ta of node.typeArguments ?? []) visit(ta, true);
            return;
        }

        if (ts.isTypeQueryNode(node)) {
            recordEntityNameRoot(node.exprName, valueRefs);
            for (const ta of node.typeArguments ?? []) visit(ta, true);
            return;
        }

        if (ts.isTypeReferenceNode(node)) {
            recordEntityNameRoot(node.typeName, typeRefs);
            for (const ta of node.typeArguments ?? []) visit(ta, true);
            return;
        }

        if (ts.isTypeNode(node)) {
            ts.forEachChild(node, child => visit(child, true));
            return;
        }

        if (ts.isPropertyAccessExpression(node)) {
            visit(node.expression, inType);
            return;
        }

        if (ts.isPropertyAssignment(node)) {
            if (ts.isComputedPropertyName(node.name)) {
                visit(node.name.expression, false);
            }
            visit(node.initializer, false);
            return;
        }

        if (ts.isShorthandPropertyAssignment(node)) {
            if (!isLocallyResolved(checker.getShorthandAssignmentValueSymbol(node))) {
                valueRefs.add(node.name.text);
            }
            if (node.objectAssignmentInitializer) {
                visit(node.objectAssignmentInitializer, false);
            }
            return;
        }

        if (ts.isPropertyDeclaration(node) || ts.isPropertySignature(node)) {
            if (ts.isComputedPropertyName(node.name)) {
                visit(node.name.expression, false);
            }
            if (node.type) visit(node.type, true);
            if ('initializer' in node && node.initializer) visit(node.initializer, false);
            return;
        }

        if (ts.isExportDeclaration(node)) {
            if (node.moduleSpecifier) return;
            if (node.exportClause && ts.isNamedExports(node.exportClause)) {
                for (const spec of node.exportClause.elements) {
                    if (isLocallyResolved(checker.getExportSpecifierLocalTargetSymbol(spec))) continue;
                    const ref = spec.propertyName ?? spec.name;
                    if (node.isTypeOnly || spec.isTypeOnly) {
                        typeRefs.add(ref.text);
                    } else {
                        valueRefs.add(ref.text);
                        typeRefs.add(ref.text);
                    }
                }
            }
            return;
        }

        if (ts.isExportAssignment(node)) {
            if (ts.isIdentifier(node.expression)) {
                if (!isLocallyResolved(checker.getSymbolAtLocation(node.expression))) {
                    valueRefs.add(node.expression.text);
                    typeRefs.add(node.expression.text);
                }
            } else {
                visit(node.expression, false);
            }
            return;
        }

        if (ts.isLabeledStatement(node)) {
            visit(node.statement, false);
            return;
        }

        if (ts.isBreakOrContinueStatement(node)) {
            return;
        }

        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
            if (ts.isPropertyAccessExpression(node.tagName)) {
                visit(node.tagName, false);
            } else if (ts.isIdentifier(node.tagName)) {
                if (!/^[a-z]/.test(node.tagName.text) && !isLocallyResolved(checker.getSymbolAtLocation(node.tagName))) {
                    valueRefs.add(node.tagName.text);
                }
            }
            for (const ta of node.typeArguments ?? []) visit(ta, true);
            visit(node.attributes, false);
            return;
        }

        if (ts.isJsxAttribute(node)) {
            if (node.initializer) visit(node.initializer, false);
            return;
        }

        if (ts.isIdentifier(node)) {
            if (!isLocallyResolved(checker.getSymbolAtLocation(node))) {
                (inType ? typeRefs : valueRefs).add(node.text);
            }
            return;
        }

        ts.forEachChild(node, child => visit(child, inType));
    };

    ts.forEachChild(sf, child => visit(child, false));
    return { valueRefs, typeRefs };
}

function stripInjectedImports(lines: readonly string[], symbolNames: ReadonlySet<string>, stripTestImports: boolean): string[] {
    const out: string[] = [];
    for (const line of lines) {
        if (!/^\s*import\b/.test(line)) {
            out.push(line);
            continue;
        }
        const parsed = splitTsImport(line);
        if (parsed.length === 0) {
            out.push(line);
            continue;
        }
        const kept = parsed.filter(item => {
            if (stripTestImports && (item.module === 'vitest' || item.module === '@jest/globals' || item.module === 'node:test')) {
                return false;
            }
            if ((item.module.startsWith('./') || item.module.startsWith('../')) && item.binding !== null && symbolNames.has(item.binding)) {
                return false;
            }
            return true;
        });
        for (const item of kept) {
            out.push(item.line);
        }
    }
    return out;
}

function dedupeNormalizedImports(lines: readonly string[]): { lines: string[]; bindings: Set<string> } {
    const out: string[] = [];
    const seen = new Set<string>();
    const bindings = new Set<string>();
    for (const raw of lines) {
        const trimmed = raw.trim();
        if (!trimmed) continue;
        const parsed = splitTsImport(trimmed);
        if (parsed.length > 0) {
            for (const item of parsed) {
                if (item.binding) bindings.add(item.binding);
                if (!seen.has(item.line)) {
                    seen.add(item.line);
                    out.push(item.line);
                }
            }
        } else if (!seen.has(trimmed)) {
            seen.add(trimmed);
            out.push(trimmed);
        }
    }
    return { lines: out, bindings };
}

function runStrictTsTypecheck(
    workspaceRoot: string,
    virtualFiles: ReadonlyMap<string, string>,
    checkedFiles: readonly string[],
    useStandaloneJsx: boolean,
    allowJs = false,
): string[] {
    const tsLibDir = resolveTypeScriptLibDir();
    const compilerOptions: ts.CompilerOptions = {
        strict: true,
        noEmit: true,
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        ...(useStandaloneJsx
            ? { jsx: ts.JsxEmit.React, jsxFactory: '__slateJsx', jsxFragmentFactory: '__slateFragment' }
            : { jsx: ts.JsxEmit.ReactJSX }),
        ...(allowJs ? { allowJs: true } : {}),
        esModuleInterop: true,
        skipLibCheck: true,
        ...(tsLibDir ? { lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'] } : { noLib: true }),
    };

    const host = ts.createCompilerHost(compilerOptions, true);
    const normMap = new Map<string, string>();
    for (const [k, v] of virtualFiles.entries()) {
        normMap.set(path.resolve(k).toLowerCase(), v);
    }

    const resolveVirtualOrLib = (fileName: string): { key: string; content: string } | undefined => {
        const resolved = path.resolve(fileName).toLowerCase();
        const direct = normMap.get(resolved);
        if (direct !== undefined) return { key: fileName, content: direct };
        if (tsLibDir) {
            const base = path.basename(fileName);
            if (/^lib(?:\.[^.]+)*\.d\.ts$/i.test(base)) {
                const libCandidate = path.join(tsLibDir, base);
                if (fs.existsSync(libCandidate)) {
                    return { key: libCandidate, content: fs.readFileSync(libCandidate, 'utf8') };
                }
            }
        }
        return undefined;
    };

    const origFileExists = host.fileExists.bind(host);
    const origDirectoryExists = host.directoryExists?.bind(host);
    const origReadFile = host.readFile.bind(host);
    const origGetSourceFile = host.getSourceFile.bind(host);

    const virtualDirs = new Set<string>();
    for (const k of virtualFiles.keys()) {
        let dir = path.dirname(path.resolve(k));
        for (let i = 0; i < 6; i++) {
            virtualDirs.add(dir.toLowerCase());
            const parent = path.dirname(dir);
            if (parent === dir) break;
            dir = parent;
        }
    }

    host.getDefaultLibFileName = (opts) => tsLibDir
        ? path.join(tsLibDir, ts.getDefaultLibFileName(opts))
        : '__slate_lib_none.d.ts';
    host.fileExists = (fileName) => resolveVirtualOrLib(fileName) !== undefined || origFileExists(fileName);
    host.directoryExists = (dirName) => virtualDirs.has(path.resolve(dirName).toLowerCase()) || Boolean(origDirectoryExists?.(dirName));
    host.readFile = (fileName) => resolveVirtualOrLib(fileName)?.content ?? origReadFile(fileName);
    host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) => {
        const hit = resolveVirtualOrLib(fileName);
        if (hit !== undefined) {
            return ts.createSourceFile(fileName, hit.content, languageVersion, true);
        }
        return origGetSourceFile(fileName, languageVersion, onError, shouldCreate);
    };
    host.getCurrentDirectory = () => workspaceRoot;
    host.writeFile = () => {};

    const roots = Array.from(virtualFiles.keys());
    const program = ts.createProgram(roots, compilerOptions, host);
    const checkedSet = new Set(checkedFiles.map(f => path.resolve(f).toLowerCase()));
    const allDiags = ts.getPreEmitDiagnostics(program);
    const messages: string[] = [];

    for (const d of allDiags) {
        if (d.file && !checkedSet.has(path.resolve(d.file.fileName).toLowerCase())) continue;
        const msg = ts.flattenDiagnosticMessageText(d.messageText, '\n');
        if (d.file && d.start !== undefined) {
            const { line, character } = d.file.getLineAndCharacterOfPosition(d.start);
            messages.push(`${path.basename(d.file.fileName)}(${line + 1},${character + 1}): TS${d.code}: ${msg}`);
        } else {
            messages.push(`TS${d.code}: ${msg}`);
        }
    }
    return messages;
}

const WS_EXT_REL_PROBES = [
    '',
    '.ts',
    '.tsx',
    '.js',
    '.jsx',
    '.cjs',
    '.mjs',
    '.d.ts',
    '/index.ts',
    '/index.tsx',
    '/index.js',
    '/index.jsx',
    '/index.cjs',
    '/index.mjs',
    '/index.d.ts',
] as const;

const MAX_WS_RELATIVE_IMPORT_DEPTH = 16;

interface WsExtModule {
    canonicalPath: string;
    moduleBase: string;
    virtualExt: string;
    isDeclaration: boolean;
    needsJsx: boolean;
    tsPath: string;
    cjsPath: string;
    source: string;
}

function isPathInsideOrEqualDir(baseDir: string, targetPath: string): boolean {
    const resolvedBase = path.resolve(baseDir);
    const resolvedTarget = path.resolve(targetPath);
    const normBase = process.platform === 'win32' ? resolvedBase.toLowerCase() : resolvedBase;
    const normTarget = process.platform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget;
    if (normTarget === normBase) return true;
    const rel = path.relative(normBase, normTarget);
    return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function pkgSegmentsForTsNode(node: SlateNode, nodeId?: string): string[] {
    const ownerOrId = node.classOwner ?? nodeId ?? '';
    const normOwnerOrId = normalizeCompileOutputPath(ownerOrId);
    return normOwnerOrId ? normOwnerOrId.split('/').slice(0, -1) : [];
}

function buildTsWorkspaceSearchDirs(
    realWsRoot: string,
    forNode: SlateNode,
    forNodeId?: string,
    configOutDir?: string,
): string[] {
    const pkgSegments = pkgSegmentsForTsNode(forNode, forNodeId);
    const normConfigOutDir = configOutDir ? normalizeCompileOutputPath(configOutDir) : null;
    const rawBases: string[] = [];
    if (normConfigOutDir) rawBases.push(path.join(realWsRoot, normConfigOutDir));
    rawBases.push(path.join(realWsRoot, 'src'));
    rawBases.push(realWsRoot);

    const candidateDirs: string[] = [];
    const seen = new Set<string>();
    const pushIfExistingDir = (dirPath: string): void => {
        const resolved = path.resolve(dirPath);
        let realDir: string;
        try {
            if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) return;
            realDir = fs.realpathSync(resolved);
        } catch {
            return;
        }
        if (!isPathInsideOrEqualDir(realWsRoot, realDir)) return;
        const key = process.platform === 'win32' ? realDir.toLowerCase() : realDir;
        if (seen.has(key)) return;
        seen.add(key);
        candidateDirs.push(realDir);
    };

    if (pkgSegments.length > 0) {
        for (const base of rawBases) {
            pushIfExistingDir(path.join(base, ...pkgSegments));
        }
    }
    for (const base of rawBases) {
        pushIfExistingDir(base);
    }
    return candidateDirs;
}

function resolveRelativeWorkspaceFile(
    specifier: string,
    searchDirs: readonly string[],
    realWsRoot: string,
): string | null {
    if (!specifier || specifier.includes('\0')) {
        throw new Error(`Invalid relative import specifier "${specifier}".`);
    }
    let anyDirStayedInside = false;
    for (const dir of searchDirs) {
        const baseTarget = path.resolve(dir, specifier);
        if (isPathInsideOrEqualDir(realWsRoot, baseTarget)) {
            anyDirStayedInside = true;
        }
        const candidates: string[] = WS_EXT_REL_PROBES.map(ext =>
            ext === '' ? baseTarget : ext.startsWith('/') ? path.join(baseTarget, ext.slice(1)) : `${baseTarget}${ext}`,
        );
        if (/\.(?:js|jsx|mjs|cjs)$/i.test(specifier)) {
            const stem = baseTarget.replace(/\.(?:js|jsx|mjs|cjs)$/i, '');
            candidates.push(`${stem}.ts`, `${stem}.tsx`);
        }
        for (const candidate of candidates) {
            let isFile = false;
            try {
                isFile = fs.existsSync(candidate) && fs.statSync(candidate).isFile();
            } catch {
                isFile = false;
            }
            if (!isFile) continue;
            const realCandidate = fs.realpathSync(candidate);
            assertPathInsideDir(realWsRoot, realCandidate, 'relativeImport');
            return realCandidate;
        }
    }
    if (!anyDirStayedInside && searchDirs.length > 0) {
        assertPathInsideDir(realWsRoot, path.resolve(searchDirs[0], specifier), 'relativeImport');
    }
    return null;
}

function rewriteAnyModuleSpecifiers(
    source: string,
    fileName: string,
    transformSpec: (spec: string) => string | null,
): string {
    const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKindForPath(fileName, source));
    const edits: Array<{ from: number; to: number; text: string }> = [];

    const considerLiteral = (lit: ts.StringLiteralLike): void => {
        const rewritten = transformSpec(lit.text);
        if (!rewritten || rewritten === lit.text) return;
        edits.push({
            from: lit.getStart(sf),
            to: lit.getEnd(),
            text: JSON.stringify(rewritten),
        });
    };

    const visit = (astNode: ts.Node): void => {
        if (ts.isImportDeclaration(astNode) && ts.isStringLiteralLike(astNode.moduleSpecifier)) {
            considerLiteral(astNode.moduleSpecifier);
        } else if (ts.isExportDeclaration(astNode) && astNode.moduleSpecifier && ts.isStringLiteralLike(astNode.moduleSpecifier)) {
            considerLiteral(astNode.moduleSpecifier);
        } else if (
            ts.isImportEqualsDeclaration(astNode)
            && ts.isExternalModuleReference(astNode.moduleReference)
            && ts.isStringLiteralLike(astNode.moduleReference.expression)
        ) {
            considerLiteral(astNode.moduleReference.expression);
        } else if (ts.isCallExpression(astNode) && astNode.arguments.length >= 1 && ts.isStringLiteralLike(astNode.arguments[0])) {
            const isStaticRequire = ts.isIdentifier(astNode.expression) && astNode.expression.text === 'require' && astNode.arguments.length === 1;
            const isDynamicImport = astNode.expression.kind === ts.SyntaxKind.ImportKeyword;
            if (isStaticRequire || isDynamicImport) {
                considerLiteral(astNode.arguments[0]);
            }
        }
        ts.forEachChild(astNode, visit);
    };
    ts.forEachChild(sf, visit);

    if (edits.length === 0) return source;
    edits.sort((a, b) => b.from - a.from);
    let out = source;
    for (const edit of edits) {
        out = out.slice(0, edit.from) + edit.text + out.slice(edit.to);
    }
    return out;
}

const NODE_BUILTIN_SET = new Set<string>([
    ...builtinModules,
    ...builtinModules.map(m => (m.startsWith('node:') ? m : `node:${m}`)),
]);

function collectExternalSpecifiers(sources: ReadonlyArray<{ fileName: string; code: string }>): string[] {
    const specs = new Set<string>();
    const addSpec = (raw: string): void => {
        if (!raw || raw.startsWith('./') || raw.startsWith('../') || raw.startsWith('/')) return;
        if (raw === 'vitest' || raw === '@jest/globals' || raw === 'node:test') return;
        if (NODE_BUILTIN_SET.has(raw)) return;
        specs.add(raw);
    };
    for (const entry of sources) {
        const sf = ts.createSourceFile(entry.fileName, entry.code, ts.ScriptTarget.Latest, true, scriptKindForPath(entry.fileName, entry.code));
        const visit = (astNode: ts.Node): void => {
            if (ts.isImportDeclaration(astNode) && ts.isStringLiteralLike(astNode.moduleSpecifier)) {
                addSpec(astNode.moduleSpecifier.text);
            } else if (ts.isExportDeclaration(astNode) && astNode.moduleSpecifier && ts.isStringLiteralLike(astNode.moduleSpecifier)) {
                addSpec(astNode.moduleSpecifier.text);
            } else if (ts.isCallExpression(astNode) && astNode.arguments.length >= 1 && ts.isStringLiteralLike(astNode.arguments[0])) {
                const isStaticRequire = ts.isIdentifier(astNode.expression) && astNode.expression.text === 'require' && astNode.arguments.length === 1;
                const isDynamicImport = astNode.expression.kind === ts.SyntaxKind.ImportKeyword;
                if (isStaticRequire || isDynamicImport) {
                    addSpec(astNode.arguments[0].text);
                }
            }
            ts.forEachChild(astNode, visit);
        };
        ts.forEachChild(sf, visit);
    }
    return [...specs];
}

function fileContainsEsmSyntax(filePath: string): boolean {
    try {
        const content = fs.readFileSync(filePath, 'utf8');
        const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
        return sf.statements.some(stmt =>
            ts.isImportDeclaration(stmt)
            || ts.isExportDeclaration(stmt)
            || ts.isExportAssignment(stmt)
            || (ts.canHaveModifiers(stmt) && Boolean(ts.getModifiers(stmt)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword))),
        );
    } catch {
        return false;
    }
}

function pickExportTarget(entry: unknown, preferImport: boolean): { target: string | null; importOnly: boolean } {
    if (typeof entry === 'string') return { target: entry, importOnly: false };
    if (Array.isArray(entry)) {
        for (const item of entry) {
            const res = pickExportTarget(item, preferImport);
            if (res.target) return res;
        }
        return { target: null, importOnly: false };
    }
    if (entry && typeof entry === 'object') {
        const rec = entry as Record<string, unknown>;
        const hasRequire = Object.prototype.hasOwnProperty.call(rec, 'require');
        const hasImport = Object.prototype.hasOwnProperty.call(rec, 'import');
        const importOnly = hasImport && !hasRequire;
        const order = preferImport
            ? ['import', 'node', 'default', 'require']
            : ['node', 'import', 'default', 'require'];
        for (const key of order) {
            if (Object.prototype.hasOwnProperty.call(rec, key)) {
                const res = pickExportTarget(rec[key], preferImport);
                if (res.target) {
                    return { target: res.target, importOnly: importOnly || res.importOnly };
                }
            }
        }
    }
    return { target: null, importOnly: false };
}

function resolveExportFieldTarget(
    exportsField: unknown,
    subpath: string,
): { relTarget: string | null; importOnly: boolean } {
    if (!exportsField) return { relTarget: null, importOnly: false };
    const lookupKey = subpath ? `./${subpath}` : '.';
    if (typeof exportsField === 'string' || Array.isArray(exportsField)) {
        if (lookupKey !== '.') return { relTarget: null, importOnly: false };
        const picked = pickExportTarget(exportsField, true);
        return { relTarget: picked.target, importOnly: picked.importOnly };
    }
    if (typeof exportsField === 'object') {
        const rec = exportsField as Record<string, unknown>;
        const keys = Object.keys(rec);
        const isConditionMap = keys.some(k => !k.startsWith('.'));
        if (isConditionMap) {
            if (lookupKey !== '.') return { relTarget: null, importOnly: false };
            const picked = pickExportTarget(rec, true);
            return { relTarget: picked.target, importOnly: picked.importOnly };
        }
        if (Object.prototype.hasOwnProperty.call(rec, lookupKey)) {
            const picked = pickExportTarget(rec[lookupKey], true);
            return { relTarget: picked.target, importOnly: picked.importOnly };
        }
        for (const pattern of keys) {
            const starIdx = pattern.indexOf('*');
            if (starIdx < 0) continue;
            const prefix = pattern.slice(0, starIdx);
            const suffix = pattern.slice(starIdx + 1);
            if (lookupKey.startsWith(prefix) && lookupKey.endsWith(suffix) && lookupKey.length >= prefix.length + suffix.length) {
                const starMatch = lookupKey.slice(prefix.length, lookupKey.length - suffix.length);
                const picked = pickExportTarget(rec[pattern], true);
                if (picked.target) {
                    return { relTarget: picked.target.replace(/\*/g, starMatch), importOnly: picked.importOnly };
                }
            }
        }
    }
    return { relTarget: null, importOnly: false };
}

function detectAndResolveExternalEsm(
    workspaceRoot: string,
    specifiers: readonly string[],
): { needsEsm: boolean; urlRewrites: Map<string, string> } {
    let needsEsm = false;
    const urlRewrites = new Map<string, string>();
    if (specifiers.length === 0) return { needsEsm, urlRewrites };

    const searchRoots: string[] = [];
    let dir = path.resolve(workspaceRoot);
    for (let i = 0; i < 8; i++) {
        searchRoots.push(dir);
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }

    const probeFile = (candidate: string): string | null => {
        const attempts = candidate.endsWith('.js') || candidate.endsWith('.mjs') || candidate.endsWith('.cjs')
            ? [candidate]
            : [candidate, `${candidate}.mjs`, `${candidate}.js`, `${candidate}.cjs`, path.join(candidate, 'index.mjs'), path.join(candidate, 'index.js')];
        for (const p of attempts) {
            try {
                if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
            } catch {
                // Ignore stat errors
            }
        }
        return null;
    };

    for (const spec of specifiers) {
        const parts = spec.split('/');
        const isScoped = spec.startsWith('@') && parts.length >= 2;
        const pkgName = isScoped ? `${parts[0]}/${parts[1]}` : parts[0];
        const subpath = isScoped ? parts.slice(2).join('/') : parts.slice(1).join('/');

        for (const root of searchRoots) {
            const pkgDir = path.join(root, 'node_modules', ...pkgName.split('/'));
            if (!fs.existsSync(pkgDir)) continue;

            let pkgJson: { type?: string; main?: string; module?: string; exports?: unknown } | null = null;
            const pkgJsonPath = path.join(pkgDir, 'package.json');
            if (fs.existsSync(pkgJsonPath)) {
                try {
                    pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
                } catch {
                    pkgJson = null;
                }
            }

            let resolvedFile: string | null = null;
            let importOnly = false;
            if (pkgJson?.exports) {
                const exp = resolveExportFieldTarget(pkgJson.exports, subpath);
                importOnly = exp.importOnly;
                if (exp.relTarget) {
                    resolvedFile = probeFile(path.resolve(pkgDir, exp.relTarget));
                }
            }
            if (!resolvedFile) {
                if (!subpath) {
                    const entryCandidate = pkgJson?.module ?? pkgJson?.main ?? 'index.js';
                    resolvedFile = probeFile(path.resolve(pkgDir, entryCandidate))
                        ?? probeFile(path.join(pkgDir, 'index.mjs'))
                        ?? probeFile(path.join(pkgDir, 'index.js'));
                } else {
                    resolvedFile = probeFile(path.resolve(pkgDir, subpath));
                }
            }
            if (!resolvedFile) break;

            const isEsmFile = resolvedFile.endsWith('.mjs')
                || (!resolvedFile.endsWith('.cjs') && (pkgJson?.type === 'module' || importOnly || fileContainsEsmSyntax(resolvedFile)));
            if (isEsmFile) {
                needsEsm = true;
                urlRewrites.set(spec, pathToFileURL(resolvedFile).href);
            } else if (subpath && !resolvedFile.endsWith('.cjs') && !pkgJson?.exports) {
                urlRewrites.set(spec, pathToFileURL(resolvedFile).href);
            }
            break;
        }
    }

    return { needsEsm, urlRewrites };
}

function sortTsVerificationMethods(methods: ReadonlyArray<[string, SlateNode]>): Array<[string, SlateNode]> {
    return [...methods].sort(([leftId, left], [rightId, right]) => {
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
}

function rewriteRelativeModuleSpecifiers(
    source: string,
    fileName: string,
    isInternal: (spec: string) => boolean,
    resolveSpec: (spec: string) => string | null,
): string {
    return rewriteAnyModuleSpecifiers(source, fileName, (spec) => {
        if (!spec.startsWith('./') && !spec.startsWith('../')) return null;
        if (isInternal(spec)) return null;
        return resolveSpec(spec);
    });
}

function classifyWsExtFile(filePath: string): { virtualExt: string; isDeclaration: boolean } {
    const lower = filePath.toLowerCase();
    if (lower.endsWith('.d.ts')) return { virtualExt: '.d.ts', isDeclaration: true };
    if (lower.endsWith('.tsx')) return { virtualExt: '.tsx', isDeclaration: false };
    if (lower.endsWith('.ts')) return { virtualExt: '.ts', isDeclaration: false };
    if (lower.endsWith('.jsx')) return { virtualExt: '.jsx', isDeclaration: false };
    if (lower.endsWith('.js') || lower.endsWith('.cjs') || lower.endsWith('.mjs')) {
        return { virtualExt: '.js', isDeclaration: false };
    }
    return { virtualExt: '.ts', isDeclaration: false };
}

function materializeWorkspaceRelativeImports(params: {
    workspaceRoot: string;
    buildDir: string;
    nodeId?: string;
    node: SlateNode;
    configOutDir?: string;
    safeBase: string;
    depModules: Array<{ depId: string; dep: SlateNode; tsPath: string; source: string }>;
    implTsPath: string;
    implSource: string;
    testTsPath: string;
    testSource: string;
}): { implSource: string; testSource: string; wsExtModules: WsExtModule[] } {
    const { workspaceRoot, buildDir, nodeId, node, configOutDir, safeBase, depModules, implTsPath, implSource, testTsPath, testSource } = params;
    const realWsRoot = fs.realpathSync(path.resolve(workspaceRoot));
    const wsExtDir = path.join(buildDir, '__ws_ext');
    const searchDirsByFolder = new Map<string, string[]>();
    const getSearchDirsForNode = (forNodeId: string | undefined, forNode: SlateNode): string[] => {
        const cacheKey = pkgSegmentsForTsNode(forNode, forNodeId).join('/');
        let dirs = searchDirsByFolder.get(cacheKey);
        if (!dirs) {
            dirs = buildTsWorkspaceSearchDirs(realWsRoot, forNode, forNodeId, configOutDir);
            searchDirsByFolder.set(cacheKey, dirs);
        }
        return dirs;
    };

    const materializedByPath = new Map<string, WsExtModule>();
    const wsExtModules: WsExtModule[] = [];
    const isInternalRoot = (spec: string): boolean =>
        /^\.\/__slate_dep_\d+$/.test(spec)
        || spec === `./${safeBase}_impl`
        || spec.startsWith('./__ws_ext/');
    const isInternalExt = (spec: string): boolean => /^\.\/ws_\d+_[A-Za-z0-9_-]+$/.test(spec);

    const materializeFile = (resolvedAbsPath: string, depth: number): WsExtModule => {
        if (depth > MAX_WS_RELATIVE_IMPORT_DEPTH) {
            throw new Error(`Relative workspace import depth exceeded limit (${MAX_WS_RELATIVE_IMPORT_DEPTH}) at "${resolvedAbsPath}".`);
        }
        const canonicalPath = fs.realpathSync(resolvedAbsPath);
        assertPathInsideDir(realWsRoot, canonicalPath, 'relativeImport');
        const cacheKey = process.platform === 'win32' ? canonicalPath.toLowerCase() : canonicalPath;
        const existing = materializedByPath.get(cacheKey);
        if (existing) return existing;

        const { virtualExt, isDeclaration } = classifyWsExtFile(canonicalPath);
        const rawStem = path.basename(canonicalPath)
            .replace(/\.(?:d\.ts|ts|tsx|js|jsx|cjs|mjs)$/i, '')
            .replace(/[^a-zA-Z0-9_-]/g, '_') || 'mod';
        const moduleBase = `ws_${materializedByPath.size}_${rawStem}`;
        const extTsPath = path.join(wsExtDir, `${moduleBase}${virtualExt}`);
        const extCjsPath = path.join(wsExtDir, `${moduleBase}.cjs`);
        assertPathInsideDir(buildDir, extTsPath, 'wsExtTsPath');
        assertPathInsideDir(buildDir, extCjsPath, 'wsExtCjsPath');

        const rawContent = fs.readFileSync(canonicalPath, 'utf8');
        const needsJsx = !isDeclaration && (virtualExt === '.tsx' || virtualExt === '.jsx' || containsJsxSyntax(rawContent, virtualExt));
        const entry: WsExtModule = {
            canonicalPath,
            moduleBase,
            virtualExt,
            isDeclaration,
            needsJsx,
            tsPath: extTsPath,
            cjsPath: extCjsPath,
            source: rawContent,
        };
        materializedByPath.set(cacheKey, entry);
        wsExtModules.push(entry);

        const parentDir = path.dirname(canonicalPath);
        entry.source = rewriteRelativeModuleSpecifiers(rawContent, extTsPath, isInternalExt, (subSpec) => {
            const subResolved = resolveRelativeWorkspaceFile(subSpec, [parentDir], realWsRoot);
            if (!subResolved) return null;
            const subMod = materializeFile(subResolved, depth + 1);
            return `./${subMod.moduleBase}`;
        });
        return entry;
    };

    const resolveFromNode = (forNodeId: string | undefined, forNode: SlateNode) => (spec: string): string | null => {
        const resolved = resolveRelativeWorkspaceFile(spec, getSearchDirsForNode(forNodeId, forNode), realWsRoot);
        if (!resolved) return null;
        const mod = materializeFile(resolved, 0);
        return `./__ws_ext/${mod.moduleBase}`;
    };

    for (const depSpec of depModules) {
        depSpec.source = rewriteRelativeModuleSpecifiers(
            depSpec.source,
            depSpec.tsPath,
            isInternalRoot,
            resolveFromNode(depSpec.depId, depSpec.dep),
        );
    }
    const resolveForTarget = resolveFromNode(nodeId, node);
    const nextImplSource = rewriteRelativeModuleSpecifiers(implSource, implTsPath, isInternalRoot, resolveForTarget);
    const nextTestSource = rewriteRelativeModuleSpecifiers(testSource, testTsPath, isInternalRoot, resolveForTarget);

    return { implSource: nextImplSource, testSource: nextTestSource, wsExtModules };
}

/** Runs scoped TypeScript/JavaScript verification (strict tsc typecheck + isolated Node harness). */
async function runTsNodeVerification(
    options: VerificationOptions & { language: 'typescript' | 'javascript' },
): Promise<NodeVerificationResult> {
    const {
        workspaceRoot,
        node,
        nodeId,
        dependencies,
        isTrusted,
        timeoutMs = 15000,
        executeCommand = defaultExecute,
        signal,
        language,
        configOutDir: rawConfigOutDir,
        moduleMocks,
    } = options;

    const currentHash = sourceHash(codeText(node));
    if (signal?.aborted) {
        return { nodeId, state: 'failed', timestamp: Date.now(), sourceHash: currentHash, diagnostics: ['Verification was cancelled.'] };
    }
    if (!isTrusted) {
        return { nodeId, state: 'failed', timestamp: Date.now(), sourceHash: currentHash, diagnostics: ['Workspace is not trusted. Cannot execute verification.'] };
    }

    const hasCases = Array.isArray(node.cases) && node.cases.length > 0;
    const hasCheck = Array.isArray(node.check) && node.check.length > 0;
    if (!hasCases && !hasCheck) {
        return {
            nodeId,
            state: 'untested',
            timestamp: Date.now(),
            sourceHash: currentHash,
            diagnostics: ['Node has no check or cases; status is untested.'],
        };
    }

    if (!TS_IDENTIFIER.test(node.name)) {
        return {
            nodeId,
            state: 'failed',
            timestamp: Date.now(),
            sourceHash: currentHash,
            diagnostics: [`Invalid TypeScript/JavaScript identifier "${node.name}".`],
        };
    }

    const ownerNode = node.classOwner ? dependencies?.get(node.classOwner) : undefined;
    if (node.classOwner && !ownerNode) {
        return {
            nodeId,
            state: 'failed',
            timestamp: Date.now(),
            sourceHash: currentHash,
            diagnostics: [`Owned method "${nodeId || node.name}" requires owning class frame "${node.classOwner}" in verification dependencies.`],
        };
    }

    let configOutDir = rawConfigOutDir;
    if (configOutDir === undefined) {
        try {
            const slateCfgPath = path.join(workspaceRoot, 'slate', 'slate.json');
            if (fs.existsSync(slateCfgPath)) {
                const rawCfg = JSON.parse(await fs.promises.readFile(slateCfgPath, 'utf8')) as { compile?: { outDir?: unknown } };
                if (typeof rawCfg?.compile?.outDir === 'string') {
                    configOutDir = rawCfg.compile.outDir;
                }
            }
        } catch {
            // Ignore malformed or unreadable slate.json during verification
        }
    }

    const idHash = createHash('sha256').update(nodeId).digest('hex').slice(0, 12);
    const runNonce = randomUUID().slice(0, 8);
    const safeNodeDir = `${nodeId.replace(/[^a-zA-Z0-9_-]/g, '_')}-${idHash}-${runNonce}`;
    const buildDir = path.join(workspaceRoot, '.slate', 'build', 'ts-verify', safeNodeDir);
    fs.mkdirSync(buildDir, { recursive: true });

    try {
        const allDepEntries = dependencies
            ? Array.from(dependencies.entries()).filter(([depId, d]) => depId !== nodeId && d !== node && d.code.length > 0)
            : [];

        const depClassFrameIds = new Set<string>();
        const depClassNameById = new Map<string, string>();
        for (const [depId, dep] of allDepEntries) {
            if (dep.kind === 'class' && dep !== ownerNode) {
                depClassFrameIds.add(depId);
                depClassNameById.set(depId, dep.name);
            }
        }

        const siblingMethods: Array<[string, SlateNode]> = [];
        const targetOwnedMethods: Array<[string, SlateNode]> = [];
        const ownerMergedTypes: Array<[string, SlateNode]> = [];
        const targetMergedTypes: Array<[string, SlateNode]> = [];
        const methodsByClassDep = new Map<string, Array<[string, SlateNode]>>();
        const mergedTypesByClassDep = new Map<string, Array<[string, SlateNode]>>();
        const standaloneDepEntries: Array<[string, SlateNode]> = [];

        for (const [depId, dep] of allDepEntries) {
            if (ownerNode && dep === ownerNode) continue;
            if (node.classOwner && dep.classOwner === node.classOwner) {
                siblingMethods.push([depId, dep]);
                continue;
            }
            if (node.kind === 'class' && dep.classOwner === nodeId) {
                targetOwnedMethods.push([depId, dep]);
                continue;
            }
            if (ownerNode && dep.kind === 'type' && dep.name === ownerNode.name) {
                ownerMergedTypes.push([depId, dep]);
                continue;
            }
            if (!ownerNode && dep.kind === 'type' && dep.name === node.name) {
                targetMergedTypes.push([depId, dep]);
                continue;
            }
            if (dep.classOwner && depClassFrameIds.has(dep.classOwner)) {
                const list = methodsByClassDep.get(dep.classOwner) ?? [];
                list.push([depId, dep]);
                methodsByClassDep.set(dep.classOwner, list);
                continue;
            }
            if (dep.kind === 'type') {
                let matchedClassId: string | null = null;
                for (const [clsId, clsName] of depClassNameById) {
                    if (clsName === dep.name) {
                        matchedClassId = clsId;
                        break;
                    }
                }
                if (matchedClassId) {
                    const list = mergedTypesByClassDep.get(matchedClassId) ?? [];
                    list.push([depId, dep]);
                    mergedTypesByClassDep.set(matchedClassId, list);
                    continue;
                }
            }
            standaloneDepEntries.push([depId, dep]);
        }

        const primaryExportName = ownerNode ? ownerNode.name : node.name;
        const safeBase = primaryExportName;

        const targetModuleExtraCode = [
            ...(ownerNode ? ownerNode.code : []),
            ...siblingMethods.flatMap(([, m]) => m.code),
            ...targetOwnedMethods.flatMap(([, m]) => m.code),
            ...ownerMergedTypes.flatMap(([, t]) => t.code),
            ...targetMergedTypes.flatMap(([, t]) => t.code),
        ].join('\n');
        const extHint = typeof (ownerNode ?? node).extra?.extension === 'string'
            ? String((ownerNode ?? node).extra.extension)
            : typeof node.extra?.extension === 'string'
                ? node.extra.extension
                : undefined;
        const combinedJsxSource = `${targetModuleExtraCode}\n${node.code.join('\n')}\n${node.check?.join('\n') ?? ''}`;
        const needsJsx = containsJsxSyntax(combinedJsxSource, extHint);
        const ext = language === 'javascript' ? (needsJsx ? '.jsx' : '.js') : (needsJsx ? '.tsx' : '.ts');

        // Prepare each standalone/class-assembled dependency in its own isolated module so per-module imports never clash
        interface DepModuleSpec {
            depId: string;
            dep: SlateNode;
            rawCodeLines: string[];
            rawImports: string[];
            moduleBase: string;
            ext: string;
            tsPath: string;
            cjsPath: string;
            mjsPath: string;
            needsJsx: boolean;
            exportedSymbols: string[];
            exportedValues: Set<string>;
            exportedTypes: Set<string>;
            source: string;
        }

        const depSpecsRaw = standaloneDepEntries.map(([depId, dep], idx) => {
            const depExtHint = typeof dep.extra?.extension === 'string' ? dep.extra.extension : undefined;
            const depOwnedMethods = dep.kind === 'class' ? sortTsVerificationMethods(methodsByClassDep.get(depId) ?? []) : [];
            const depMergedTypes = dep.kind === 'class' ? (mergedTypesByClassDep.get(depId) ?? []) : [];
            const assembledLines: string[] = [];
            for (const [, tNode] of depMergedTypes) {
                assembledLines.push(...tNode.code);
            }
            if (dep.kind === 'class') {
                assembledLines.push(
                    ...assembleTsClassLines(
                        dep.code,
                        depOwnedMethods.map(([id, m]) => ({ id, labelPrefix: 'Owned', node: m })),
                        { memberComments: true },
                    ),
                );
            } else {
                assembledLines.push(...dep.code);
            }
            const combinedDepImports = [
                ...(dep.imports ?? []),
                ...depOwnedMethods.flatMap(([, m]) => m.imports ?? []),
                ...depMergedTypes.flatMap(([, t]) => t.imports ?? []),
            ];
            const depBodyText = assembledLines.join('\n');
            const depNeedsJsx = containsJsxSyntax(depBodyText, depExtHint);
            const depExt = language === 'javascript' ? (depNeedsJsx ? '.jsx' : '.js') : (depNeedsJsx ? '.tsx' : '.ts');
            const moduleBase = `__slate_dep_${idx}`;
            const decls = inspectTsModuleDeclarations(depBodyText, `${moduleBase}${depExt}`);
            const exportedSymbols = decls.allSymbols.length > 0
                ? decls.allSymbols
                : (!dep.kind || dep.kind === 'class' ? [dep.name] : []);
            const exportedValues = new Set<string>(decls.allSymbols.length > 0 ? decls.valueSymbols : (!dep.kind || dep.kind === 'class' ? [dep.name] : []));
            const exportedTypes = new Set<string>(decls.allSymbols.length > 0 ? decls.typeSymbols : []);
            return {
                depId,
                dep,
                rawCodeLines: assembledLines,
                rawImports: combinedDepImports,
                moduleBase,
                ext: depExt,
                tsPath: path.join(buildDir, `${moduleBase}${depExt}`),
                cjsPath: path.join(buildDir, `${moduleBase}.cjs`),
                mjsPath: path.join(buildDir, `${moduleBase}.mjs`),
                needsJsx: depNeedsJsx,
                decls,
                exportedSymbols,
                exportedValues,
                exportedTypes,
            };
        });

        const canImportDepSymbol = (
            depSpec: { exportedValues: ReadonlySet<string>; exportedTypes: ReadonlySet<string> },
            sym: string,
            boundValues: ReadonlySet<string>,
            boundTypes: ReadonlySet<string>,
        ): boolean => !(depSpec.exportedValues.has(sym) && boundValues.has(sym))
            && !(depSpec.exportedTypes.has(sym) && boundTypes.has(sym));

        const recordDepSymbol = (
            sym: string,
            boundValues: Set<string>,
            boundTypes: Set<string>,
        ): void => {
            boundValues.add(sym);
            boundTypes.add(sym);
        };

        type DepImportCandidate = {
            moduleBase: string;
            exportedSymbols: readonly string[];
            exportedValues: ReadonlySet<string>;
            exportedTypes: ReadonlySet<string>;
        };

        const emitAllDepImports = (
            depSpecs: readonly DepImportCandidate[],
            refs: { valueRefs: ReadonlySet<string>; typeRefs: ReadonlySet<string> },
            boundValues: Set<string>,
            boundTypes: Set<string>,
            outLines: string[],
        ): void => {
            const perDep = new Map<string, { valueNeeded: string[]; typeOnlyNeeded: string[] }>();
            const tryAcquire = (depSpec: DepImportCandidate, sym: string): void => {
                if (!canImportDepSymbol(depSpec, sym, boundValues, boundTypes)) return;
                let entry = perDep.get(depSpec.moduleBase);
                if (!entry) {
                    entry = { valueNeeded: [], typeOnlyNeeded: [] };
                    perDep.set(depSpec.moduleBase, entry);
                }
                if (depSpec.exportedValues.has(sym)) {
                    entry.valueNeeded.push(sym);
                } else {
                    entry.typeOnlyNeeded.push(sym);
                }
                recordDepSymbol(sym, boundValues, boundTypes);
            };

            // Pass 1: dual providers when a symbol needs both value and type namespaces
            for (const depSpec of depSpecs) {
                for (const sym of depSpec.exportedSymbols) {
                    if (
                        depSpec.exportedValues.has(sym) && depSpec.exportedTypes.has(sym)
                        && refs.valueRefs.has(sym) && refs.typeRefs.has(sym)
                    ) {
                        tryAcquire(depSpec, sym);
                    }
                }
            }
            // Pass 2: value providers whenever a value reference exists, so an earlier
            // type-only dependency does not reserve the name and block required runtime bindings
            for (const depSpec of depSpecs) {
                for (const sym of depSpec.exportedSymbols) {
                    if (depSpec.exportedValues.has(sym) && refs.valueRefs.has(sym)) {
                        tryAcquire(depSpec, sym);
                    }
                }
            }
            // Pass 3: remaining type-only providers for remaining type references
            for (const depSpec of depSpecs) {
                for (const sym of depSpec.exportedSymbols) {
                    if (depSpec.exportedTypes.has(sym) && refs.typeRefs.has(sym)) {
                        tryAcquire(depSpec, sym);
                    }
                }
            }

            for (const depSpec of depSpecs) {
                const entry = perDep.get(depSpec.moduleBase);
                if (!entry) continue;
                if (entry.valueNeeded.length > 0) {
                    entry.valueNeeded.sort();
                    outLines.push(`import { ${entry.valueNeeded.join(', ')} } from './${depSpec.moduleBase}';`);
                }
                if (entry.typeOnlyNeeded.length > 0) {
                    entry.typeOnlyNeeded.sort();
                    outLines.push(`import type { ${entry.typeOnlyNeeded.join(', ')} } from './${depSpec.moduleBase}';`);
                }
            }
        };

        const availableSymbols = new Set<string>([
            primaryExportName,
            node.name,
            ...depSpecsRaw.flatMap(d => (d.dep.kind ? d.exportedSymbols : [d.dep.name, ...d.exportedSymbols])),
        ]);

        const depModules: DepModuleSpec[] = depSpecsRaw.map((spec) => {
            const {
                depId,
                dep,
                rawCodeLines,
                rawImports,
                moduleBase,
                ext: depExt,
                tsPath,
                cjsPath,
                mjsPath,
                needsJsx: depNeedsJsx,
                decls,
                exportedSymbols,
                exportedValues,
                exportedTypes,
            } = spec;
            const depImports = dedupeNormalizedImports(stripInjectedImports(rawImports, availableSymbols, false));
            const depLines = stripInjectedImports(rawCodeLines, availableSymbols, false);
            const depText = depLines.join('\n');
            const depRefs = collectTsReferencedNamespaces(depText, `dep_${dep.name}${depExt}`);
            const boundValuesInDep = new Set<string>([...depImports.bindings, ...decls.valueSymbols]);
            const boundTypesInDep = new Set<string>([...depImports.bindings, ...decls.typeSymbols, ...decls.exportedVariables]);
            const depParts: string[] = [...depImports.lines];

            emitAllDepImports(
                depSpecsRaw.filter(other => other.dep !== dep),
                depRefs,
                boundValuesInDep,
                boundTypesInDep,
                depParts,
            );

            // Support mutual recursion (helper calling target function or owning class)
            if (
                (depRefs.valueRefs.has(primaryExportName) || depRefs.typeRefs.has(primaryExportName))
                && !boundValuesInDep.has(primaryExportName)
                && !boundTypesInDep.has(primaryExportName)
            ) {
                depParts.push(`import { ${primaryExportName} } from './${safeBase}_impl';`);
                recordDepSymbol(primaryExportName, boundValuesInDep, boundTypesInDep);
            }

            depParts.push(...depLines);
            if (decls.unexportedValues.length > 0) {
                depParts.push(`export { ${decls.unexportedValues.join(', ')} };`);
            } else if (decls.allSymbols.length === 0 && (!dep.kind || dep.kind === 'class')) {
                depParts.push(`export { ${dep.name} };`);
            }
            if (decls.unexportedTypes.length > 0) {
                depParts.push(`export type { ${decls.unexportedTypes.join(', ')} };`);
            }

            return {
                depId,
                dep,
                rawCodeLines,
                rawImports,
                moduleBase,
                ext: depExt,
                tsPath,
                cjsPath,
                mjsPath,
                needsJsx: depNeedsJsx,
                exportedSymbols,
                exportedValues,
                exportedTypes,
                source: depParts.join('\n') + '\n',
            };
        });

        // Build target module: assemble class frame + siblings + target method when node.classOwner is set,
        // and inline any same-name declaration-merged `kind: 'type'` companion.
        let assembledTargetCodeLines: string[];
        let rawTargetImports: string[];
        if (ownerNode) {
            const sortedOwnerMethods = sortTsVerificationMethods(siblingMethods).map(([id, m]) => ({
                id,
                labelPrefix: 'Sibling',
                node: m,
            }));
            sortedOwnerMethods.push({ id: nodeId, labelPrefix: 'Target', node });
            assembledTargetCodeLines = [
                ...ownerMergedTypes.flatMap(([, t]) => t.code),
                ...assembleTsClassLines(ownerNode.code, sortedOwnerMethods, { memberComments: true }),
            ];
            rawTargetImports = [
                ...(ownerNode.imports ?? []),
                ...siblingMethods.flatMap(([, m]) => m.imports ?? []),
                ...ownerMergedTypes.flatMap(([, t]) => t.imports ?? []),
                ...(node.imports ?? []),
            ];
        } else if (node.kind === 'class' && targetOwnedMethods.length > 0) {
            const sortedOwned = sortTsVerificationMethods(targetOwnedMethods).map(([id, m]) => ({
                id,
                labelPrefix: 'Owned',
                node: m,
            }));
            assembledTargetCodeLines = [
                ...targetMergedTypes.flatMap(([, t]) => t.code),
                ...assembleTsClassLines(node.code, sortedOwned, { memberComments: true }),
            ];
            rawTargetImports = [
                ...targetMergedTypes.flatMap(([, t]) => t.imports ?? []),
                ...(node.imports ?? []),
                ...targetOwnedMethods.flatMap(([, m]) => m.imports ?? []),
            ];
        } else {
            assembledTargetCodeLines = [
                ...targetMergedTypes.flatMap(([, t]) => t.code),
                ...node.code,
            ];
            rawTargetImports = [
                ...targetMergedTypes.flatMap(([, t]) => t.imports ?? []),
                ...(node.imports ?? []),
            ];
        }

        const targetImports = dedupeNormalizedImports(stripInjectedImports(rawTargetImports, availableSymbols, false));
        const targetLines = stripInjectedImports(assembledTargetCodeLines, availableSymbols, false);
        const targetText = targetLines.join('\n');
        const targetRefs = collectTsReferencedNamespaces(targetText, `target${ext}`);
        const targetDecls = inspectTsModuleDeclarations(targetText, `target${ext}`);
        const boundValuesInTarget = new Set<string>([...targetImports.bindings, ...targetDecls.valueSymbols]);
        const boundTypesInTarget = new Set<string>([...targetImports.bindings, ...targetDecls.typeSymbols, ...targetDecls.exportedVariables]);

        const implParts: string[] = [...targetImports.lines];
        emitAllDepImports(depModules, targetRefs, boundValuesInTarget, boundTypesInTarget, implParts);
        implParts.push(...targetLines);

        if (targetDecls.unexportedValues.includes(primaryExportName) || !targetDecls.allSymbols.includes(primaryExportName)) {
            implParts.push(`export { ${primaryExportName} };`);
        }
        const implSource = implParts.join('\n') + '\n';

        // Build test module importing primaryExportName (plus any dep symbols directly referenced in testBody)
        const targetMods = ownerNode
            ? extractTsMethodModifiers(codeText(node), `${node.name}${ext}`)
            : null;
        const testBodyLines: string[] = [];
        if (hasCheck && node.check) {
            testBodyLines.push(...stripInjectedImports(node.check, availableSymbols, true));
        }
        if (hasCases && node.cases) {
            testBodyLines.push(...formatCasesAsTs(node, node.cases, language, {
                ownerClassName: ownerNode?.name,
                isStaticMethod: Boolean(targetMods?.isStatic),
                isConstructor: Boolean(ownerNode && (node.name === 'constructor' || targetMods?.isConstructor)),
            }));
        }
        const testBodyText = testBodyLines.join('\n');
        const testRefs = collectTsReferencedNamespaces(testBodyText, `test_${safeBase}${ext}`);
        const testDecls = inspectTsModuleDeclarations(testBodyText, `test_${safeBase}${ext}`);
        const boundValuesInTest = new Set<string>([primaryExportName, ...testDecls.valueSymbols]);
        const boundTypesInTest = new Set<string>([primaryExportName, ...testDecls.typeSymbols, ...testDecls.exportedVariables]);
        for (const line of testBodyLines) {
            if (/^\s*import\b/.test(line)) {
                for (const item of splitTsImport(line)) {
                    if (item.binding) {
                        boundValuesInTest.add(item.binding);
                        boundTypesInTest.add(item.binding);
                    }
                }
            }
        }
        const testHeader: string[] = [`import { ${primaryExportName} } from './${safeBase}_impl';`];
        for (const line of targetImports.lines) {
            for (const item of splitTsImport(line)) {
                if (item.module.startsWith('./') || item.module.startsWith('../')) continue;
                if (item.module === 'vitest' || item.module === '@jest/globals' || item.module === 'node:test') continue;
                if (!item.binding) continue;
                const needsValue = !item.isTypeOnly && testRefs.valueRefs.has(item.binding) && !boundValuesInTest.has(item.binding);
                const needsType = testRefs.typeRefs.has(item.binding) && !boundTypesInTest.has(item.binding);
                if (!needsValue && !needsType) continue;
                if (boundValuesInTest.has(item.binding) || boundTypesInTest.has(item.binding)) continue;
                testHeader.push(item.line);
                boundValuesInTest.add(item.binding);
                boundTypesInTest.add(item.binding);
            }
        }
        emitAllDepImports(depModules, testRefs, boundValuesInTest, boundTypesInTest, testHeader);
        const rawTestSource = [...testHeader, ...testBodyLines].join('\n') + '\n';

        const implTsPath = path.join(buildDir, `${safeBase}_impl${ext}`);
        const testTsPath = path.join(buildDir, `${safeBase}_test${ext}`);
        const preludePath = path.join(buildDir, '__slate_prelude.d.ts');
        assertPathInsideDir(buildDir, implTsPath, 'implTsPath');
        assertPathInsideDir(buildDir, testTsPath, 'testTsPath');

        const materialized = materializeWorkspaceRelativeImports({
            workspaceRoot,
            buildDir,
            nodeId,
            node,
            configOutDir,
            safeBase,
            depModules,
            implTsPath,
            implSource,
            testTsPath,
            testSource: rawTestSource,
        });
        let finalImplSource = materialized.implSource;
        let testSource = materialized.testSource;
        const wsExtModules = materialized.wsExtModules;

        // Materialize optional isolated module mocks (`options.moduleMocks` or `node.extra.verifyMocks`)
        const rawMocks: Record<string, string> = {};
        if (node.extra?.verifyMocks && typeof node.extra.verifyMocks === 'object' && !Array.isArray(node.extra.verifyMocks)) {
            for (const [k, v] of Object.entries(node.extra.verifyMocks as Record<string, unknown>)) {
                if (typeof v === 'string') rawMocks[k] = v;
            }
        }
        if (moduleMocks) {
            for (const [k, v] of Object.entries(moduleMocks)) {
                if (typeof v === 'string') rawMocks[k] = v;
            }
        }
        interface MockModuleSpec {
            specifier: string;
            moduleBase: string;
            tsPath: string;
            cjsPath: string;
            mjsPath: string;
            source: string;
        }
        const mockModules: MockModuleSpec[] = [];
        const mockSpecToRootRel = new Map<string, string>();
        const mockSpecToNestedRel = new Map<string, string>();
        const mockSpecToSiblingRel = new Map<string, string>();
        const mockEntries = Object.entries(rawMocks);
        if (mockEntries.length > 0) {
            const mocksDir = path.join(buildDir, '__mocks');
            mockEntries.forEach(([spec, mockCode], idx) => {
                const moduleBase = `mock_${idx}`;
                const mockTsPath = path.join(mocksDir, `${moduleBase}.ts`);
                const mockCjsPath = path.join(mocksDir, `${moduleBase}.cjs`);
                const mockMjsPath = path.join(mocksDir, `${moduleBase}.mjs`);
                assertPathInsideDir(buildDir, mockTsPath, 'mockTsPath');
                mockModules.push({ specifier: spec, moduleBase, tsPath: mockTsPath, cjsPath: mockCjsPath, mjsPath: mockMjsPath, source: mockCode });
                mockSpecToRootRel.set(spec, `./__mocks/${moduleBase}`);
                mockSpecToNestedRel.set(spec, `../__mocks/${moduleBase}`);
                mockSpecToSiblingRel.set(spec, `./${moduleBase}`);
            });
            for (const mockMod of mockModules) {
                mockMod.source = rewriteAnyModuleSpecifiers(
                    mockMod.source,
                    mockMod.tsPath,
                    s => (s !== mockMod.specifier ? (mockSpecToSiblingRel.get(s) ?? null) : null),
                );
            }
            for (const depSpec of depModules) {
                depSpec.source = rewriteAnyModuleSpecifiers(depSpec.source, depSpec.tsPath, s => mockSpecToRootRel.get(s) ?? null);
            }
            for (const extMod of wsExtModules) {
                extMod.source = rewriteAnyModuleSpecifiers(extMod.source, extMod.tsPath, s => mockSpecToNestedRel.get(s) ?? null);
            }
            finalImplSource = rewriteAnyModuleSpecifiers(finalImplSource, implTsPath, s => mockSpecToRootRel.get(s) ?? null);
            testSource = rewriteAnyModuleSpecifiers(testSource, testTsPath, s => mockSpecToRootRel.get(s) ?? null);
        }

        const anyNeedsJsx = needsJsx || depModules.some(d => d.needsJsx) || wsExtModules.some(m => m.needsJsx);
        const useStandaloneJsx = anyNeedsJsx && !hasWorkspaceReactTypes(workspaceRoot);
        const jsxFallback = useStandaloneJsx
            ? '\ndeclare namespace JSX { interface IntrinsicElements { [elem: string]: unknown; } interface Element { type: unknown; props: Record<string, unknown>; children?: unknown[]; } }\ndeclare function __slateJsx(tag: unknown, props: unknown, ...children: unknown[]): JSX.Element;\ndeclare const __slateFragment: unique symbol;\n'
            : '';
        const preludeContent = (resolveTypeScriptLibDir() ? '' : TS_FALLBACK_NO_LIB_DECLARATIONS) + TS_PRELUDE_DECLARATIONS + jsxFallback;

        if (language === 'typescript') {
            const virtualFiles = new Map<string, string>([[preludePath, preludeContent]]);
            const checkedFiles: string[] = [];
            for (const mockMod of mockModules) {
                virtualFiles.set(mockMod.tsPath, mockMod.source);
            }
            for (const depSpec of depModules) {
                virtualFiles.set(depSpec.tsPath, depSpec.source);
                checkedFiles.push(depSpec.tsPath);
            }
            for (const extMod of wsExtModules) {
                virtualFiles.set(extMod.tsPath, extMod.source);
            }
            virtualFiles.set(implTsPath, finalImplSource);
            virtualFiles.set(testTsPath, testSource);
            checkedFiles.push(implTsPath, testTsPath);

            const hasJsWorkspaceExt = wsExtModules.some(m => !m.isDeclaration && (m.virtualExt === '.js' || m.virtualExt === '.jsx'));
            const typeErrors = runStrictTsTypecheck(workspaceRoot, virtualFiles, checkedFiles, useStandaloneJsx, hasJsWorkspaceExt);
            if (typeErrors.length > 0) {
                return {
                    nodeId,
                    state: 'failed',
                    timestamp: Date.now(),
                    sourceHash: currentHash,
                    pydanticValid: false,
                    traceback: typeErrors.join('\n'),
                    diagnostics: typeErrors,
                };
            }
        }

        const externalSpecs = collectExternalSpecifiers([
            ...mockModules.map(m => ({ fileName: m.tsPath, code: m.source })),
            ...depModules.map(d => ({ fileName: d.tsPath, code: d.source })),
            ...wsExtModules.filter(w => !w.isDeclaration).map(w => ({ fileName: w.tsPath, code: w.source })),
            { fileName: implTsPath, code: finalImplSource },
            { fileName: testTsPath, code: testSource },
        ]);
        const { needsEsm, urlRewrites } = detectAndResolveExternalEsm(workspaceRoot, externalSpecs);

        const runtimeExt = needsEsm ? '.mjs' : '.cjs';
        const transpileOpts: ts.TranspileOptions = {
            compilerOptions: {
                target: ts.ScriptTarget.ES2022,
                module: needsEsm ? ts.ModuleKind.ESNext : ts.ModuleKind.CommonJS,
                ...(useStandaloneJsx
                    ? { jsx: ts.JsxEmit.React, jsxFactory: '__slateJsx', jsxFragmentFactory: '__slateFragment' }
                    : { jsx: ts.JsxEmit.ReactJSX }),
                esModuleInterop: true,
            },
            reportDiagnostics: true,
        };

        const rewriteForRuntimeRoot = (src: string, fileName: string): string => {
            if (!needsEsm) return src;
            return rewriteAnyModuleSpecifiers(src, fileName, spec => urlRewrites.get(spec) ?? null);
        };
        const depTranspiled = depModules.map(depSpec => ({
            spec: depSpec,
            result: ts.transpileModule(rewriteForRuntimeRoot(depSpec.source, depSpec.tsPath), { ...transpileOpts, fileName: depSpec.tsPath }),
        }));
        const mockTranspiled = mockModules.map(mockMod => ({
            mock: mockMod,
            result: ts.transpileModule(rewriteForRuntimeRoot(mockMod.source, mockMod.tsPath), { ...transpileOpts, fileName: mockMod.tsPath }),
        }));
        const wsExtTranspiled = wsExtModules
            .filter(extMod => !extMod.isDeclaration)
            .map(extMod => ({
                mod: extMod,
                result: ts.transpileModule(rewriteForRuntimeRoot(extMod.source, extMod.tsPath), { ...transpileOpts, fileName: extMod.tsPath }),
            }));
        const implTranspiled = ts.transpileModule(rewriteForRuntimeRoot(finalImplSource, implTsPath), { ...transpileOpts, fileName: implTsPath });
        const testTranspiled = ts.transpileModule(rewriteForRuntimeRoot(testSource, testTsPath), { ...transpileOpts, fileName: testTsPath });
        const syntaxErrors = [
            ...mockTranspiled.flatMap(m => m.result.diagnostics ?? []),
            ...depTranspiled.flatMap(d => d.result.diagnostics ?? []),
            ...wsExtTranspiled.flatMap(w => w.result.diagnostics ?? []),
            ...(implTranspiled.diagnostics ?? []),
            ...(testTranspiled.diagnostics ?? []),
        ]
            .filter(d => d.category === ts.DiagnosticCategory.Error)
            .map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
        if (syntaxErrors.length > 0) {
            return {
                nodeId,
                state: 'failed',
                timestamp: Date.now(),
                sourceHash: currentHash,
                pydanticValid: false,
                traceback: syntaxErrors.join('\n'),
                diagnostics: syntaxErrors,
            };
        }

        const testBase = `${safeBase}_test`;
        const implRunPath = path.join(buildDir, `${safeBase}_impl${runtimeExt}`);
        const testRunPath = path.join(buildDir, `${testBase}${runtimeExt}`);
        const harnessPath = path.join(buildDir, `__slate_harness${runtimeExt}`);
        assertPathInsideDir(buildDir, implRunPath, 'implRunPath');
        assertPathInsideDir(buildDir, testRunPath, 'testRunPath');

        const escapedSafeBase = safeBase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const wsExtModuleBases = new Set(wsExtModules.map(m => m.moduleBase));
        const mockModuleBases = new Set(mockModules.map(m => m.moduleBase));
        const internalRootRe = new RegExp(`^\\.\\/(?:__slate_dep_\\d+|${escapedSafeBase}_impl|__ws_ext\\/ws_\\d+_[A-Za-z0-9_-]+|__mocks\\/mock_\\d+)$`);

        const rewriteLocalRuntimeSpecs = (jsCode: string, fileLabel: string): string => {
            if (needsEsm) {
                return rewriteAnyModuleSpecifiers(jsCode, fileLabel, (spec) => {
                    if (internalRootRe.test(spec)) {
                        if (spec.startsWith('./__ws_ext/') && !wsExtModuleBases.has(spec.slice('./__ws_ext/'.length))) return null;
                        if (spec.startsWith('./__mocks/') && !mockModuleBases.has(spec.slice('./__mocks/'.length))) return null;
                        return `${spec}.mjs`;
                    }
                    return null;
                });
            }
            return jsCode.replace(
                new RegExp(`require\\((['"])(\\.\\/(?:__slate_dep_\\d+|${escapedSafeBase}_impl|__ws_ext\\/ws_\\d+_[A-Za-z0-9_-]+|__mocks\\/mock_\\d+))\\1\\)`, 'g'),
                (full, quote: string, target: string) => {
                    if (target.startsWith('./__ws_ext/') && !wsExtModuleBases.has(target.slice('./__ws_ext/'.length))) return full;
                    if (target.startsWith('./__mocks/') && !mockModuleBases.has(target.slice('./__mocks/'.length))) return full;
                    return `require(${quote}${target}.cjs${quote})`;
                },
            );
        };
        const rewriteWsExtRuntimeSpecs = (jsCode: string, fileLabel: string): string => {
            if (needsEsm) {
                return rewriteAnyModuleSpecifiers(jsCode, fileLabel, (spec) => {
                    const extMatch = spec.match(/^\.\/(ws_\d+_[A-Za-z0-9_-]+)$/);
                    if (extMatch && wsExtModuleBases.has(extMatch[1])) return `./${extMatch[1]}.mjs`;
                    const mockMatch = spec.match(/^\.\.\/__mocks\/(mock_\d+)$/);
                    if (mockMatch && mockModuleBases.has(mockMatch[1])) return `../__mocks/${mockMatch[1]}.mjs`;
                    return null;
                });
            }
            let out = jsCode.replace(
                /require\((['"])\.\/(ws_\d+_[A-Za-z0-9_-]+)\1\)/g,
                (full, quote: string, base: string) => (wsExtModuleBases.has(base) ? `require(${quote}./${base}.cjs${quote})` : full),
            );
            out = out.replace(
                /require\((['"])\.\.\/__mocks\/(mock_\d+)\1\)/g,
                (full, quote: string, base: string) => (mockModuleBases.has(base) ? `require(${quote}../__mocks/${base}.cjs${quote})` : full),
            );
            return out;
        };

        const rewriteMockRuntimeSpecs = (jsCode: string, fileLabel: string): string => {
            if (needsEsm) {
                return rewriteAnyModuleSpecifiers(jsCode, fileLabel, (spec) => {
                    const mockMatch = spec.match(/^\.\/(mock_\d+)$/);
                    if (mockMatch && mockModuleBases.has(mockMatch[1])) return `./${mockMatch[1]}.mjs`;
                    return null;
                });
            }
            return jsCode.replace(
                /require\((['"])\.\/(mock_\d+)\1\)/g,
                (full, quote: string, base: string) => (mockModuleBases.has(base) ? `require(${quote}./${base}.cjs${quote})` : full),
            );
        };

        if (mockTranspiled.length > 0) {
            fs.mkdirSync(path.join(buildDir, '__mocks'), { recursive: true });
            for (const item of mockTranspiled) {
                const outPath = needsEsm ? item.mock.mjsPath : item.mock.cjsPath;
                fs.writeFileSync(outPath, rewriteMockRuntimeSpecs(item.result.outputText, item.mock.tsPath), 'utf8');
            }
        }
        if (wsExtTranspiled.length > 0) {
            fs.mkdirSync(path.join(buildDir, '__ws_ext'), { recursive: true });
            for (const item of wsExtTranspiled) {
                const outPath = needsEsm ? path.join(buildDir, '__ws_ext', `${item.mod.moduleBase}.mjs`) : item.mod.cjsPath;
                fs.writeFileSync(outPath, rewriteWsExtRuntimeSpecs(item.result.outputText, item.mod.tsPath), 'utf8');
            }
        }
        for (const item of depTranspiled) {
            const outPath = needsEsm ? item.spec.mjsPath : item.spec.cjsPath;
            fs.writeFileSync(outPath, rewriteLocalRuntimeSpecs(item.result.outputText, item.spec.tsPath), 'utf8');
        }
        fs.writeFileSync(implRunPath, rewriteLocalRuntimeSpecs(implTranspiled.outputText, implTsPath), 'utf8');
        fs.writeFileSync(testRunPath, rewriteLocalRuntimeSpecs(testTranspiled.outputText, testTsPath), 'utf8');
        fs.writeFileSync(harnessPath, needsEsm ? TS_ESM_HARNESS_SOURCE : TS_HARNESS_SOURCE, 'utf8');

    const runRes = await executeCommand(process.execPath, [harnessPath, testRunPath], buildDir, timeoutMs, signal);
    if (signal?.aborted) {
        return { nodeId, state: 'failed', timestamp: Date.now(), sourceHash: currentHash, diagnostics: ['Verification was cancelled.'] };
    }
    if (runRes.timedOut) {
        return { nodeId, state: 'failed', timestamp: Date.now(), sourceHash: currentHash, pydanticValid: true, diagnostics: [`Node verification timed out after ${timeoutMs}ms.`] };
    }

    const marker = runRes.stdout.split(/\r?\n/).find(l => l.startsWith('SLATE_TS_VERIFY_RESULT:'));
    if (marker) {
        try {
            const parsed = JSON.parse(marker.slice('SLATE_TS_VERIFY_RESULT:'.length)) as {
                passed?: number;
                failed?: number;
                total?: number;
                failures?: string[];
            };
            const passed = parsed.passed ?? 0;
            const total = parsed.total ?? 0;
            const failed = parsed.failed ?? 0;
            const failures = Array.isArray(parsed.failures) ? parsed.failures : [];
            if (runRes.code === 0 && failed === 0 && passed > 0) {
                return {
                    nodeId,
                    state: 'passed',
                    timestamp: Date.now(),
                    sourceHash: currentHash,
                    pydanticValid: true,
                    testsPassed: passed,
                    testsTotal: total,
                };
            }
            return {
                nodeId,
                state: 'failed',
                timestamp: Date.now(),
                sourceHash: currentHash,
                pydanticValid: true,
                testsPassed: passed,
                testsTotal: total,
                traceback: failures.join('\n') || runRes.stderr.trim() || runRes.stdout.trim(),
                diagnostics: failures.length > 0 ? failures : ['Node unit check failed.'],
            };
        } catch {
            // Fall through to generic failure handling
        }
    }

    const fallbackMsg = `${runRes.stderr}\n${runRes.stdout}`.trim() || `Node verification exited with code ${runRes.code}.`;
    return {
        nodeId,
        state: runRes.code === 0 ? 'passed' : 'failed',
        timestamp: Date.now(),
        sourceHash: currentHash,
        pydanticValid: true,
        traceback: runRes.code === 0 ? undefined : fallbackMsg,
        diagnostics: runRes.code === 0 ? undefined : [fallbackMsg],
    };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
            nodeId,
            state: 'failed',
            timestamp: Date.now(),
            sourceHash: currentHash,
            diagnostics: [message],
        };
    } finally {
        try {
            fs.rmSync(buildDir, { recursive: true, force: true });
        } catch {
            // Best-effort cleanup of per-run verification scratch dir
        }
    }
}

/** Determines if an existing verification result is stale against current node contents. */
export function isVerificationStale(
    verification: NodeVerificationResult | undefined,
    node: SlateNode,
): boolean {
    if (!verification) return false;
    const currentHash = sourceHash(codeText(node));
    return verification.sourceHash !== currentHash;
}

export interface RevisionAttempt {
    attempt: number;
    candidateCode?: string;
    candidateCheck?: string;
    result: NodeVerificationResult;
    feedback?: string;
}

export interface RevisionLoopResult {
    nodeId: string;
    success: boolean;
    attempts: RevisionAttempt[];
    finalResult: NodeVerificationResult;
    lastCandidate?: { implementation: string; check?: string };
}

export interface RevisionLoopOptions {
    nodeId: string;
    node: SlateNode;
    maxRevisions?: number;
    forgeCandidate: (feedback: string) => Promise<{ implementation: string; check?: string } | null>;
    verifyCandidate: (candidateNode: SlateNode) => Promise<NodeVerificationResult>;
}

/** Executes bounded local retry loop (up to 3 revisions) feeding failure feedback to llama.cpp forge. */
export async function runRevisionLoop(options: RevisionLoopOptions): Promise<RevisionLoopResult> {
    const { nodeId, node, maxRevisions = 3, forgeCandidate, verifyCandidate } = options;
    const attempts: RevisionAttempt[] = [];

    // Attempt 0: verify current node
    let currentResult = await verifyCandidate(node);
    attempts.push({
        attempt: 0,
        result: currentResult,
    });

    if (currentResult.state === 'passed') {
        return {
            nodeId,
            success: true,
            attempts,
            finalResult: currentResult,
        };
    }

    let lastCandidate: { implementation: string; check?: string } | undefined;

    for (let revision = 1; revision <= maxRevisions; revision++) {
        let feedbackDetail = currentResult.state === 'mutant_survived' && currentResult.mutantDiff
            ? currentResult.mutantDiff
            : currentResult.traceback || currentResult.diagnostics?.join('\n') || 'Verification failed.';

        // Bounded retry feedback: truncate to fit comfortably within the 600-token micro-packet budget
        if (feedbackDetail.length > 300) {
            feedbackDetail = feedbackDetail.slice(-300);
        }

        const feedback = currentResult.state === 'mutant_survived'
            ? `Mutmut detected surviving mutant:\n${feedbackDetail}`
            : `Validation failed:\n${feedbackDetail}`;

        const forged = await forgeCandidate(feedback);
        if (!forged) break;

        lastCandidate = forged;
        const candidateNode: SlateNode = {
            ...node,
            code: forged.implementation.replace(/\r\n?/g, '\n').split('\n'),
            check: forged.check ? forged.check.replace(/\r\n?/g, '\n').split('\n') : node.check,
        };

        currentResult = await verifyCandidate(candidateNode);
        currentResult.retryCount = revision;

        attempts.push({
            attempt: revision,
            candidateCode: forged.implementation,
            candidateCheck: forged.check,
            result: currentResult,
            feedback,
        });

        if (currentResult.state === 'passed') {
            return {
                nodeId,
                success: true,
                attempts,
                finalResult: currentResult,
                lastCandidate,
            };
        }
    }

    return {
        nodeId,
        success: false,
        attempts,
        finalResult: currentResult,
        lastCandidate,
    };
}
