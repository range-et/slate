import * as ts from 'typescript';

import { codeLines, normalizeLanguage, type CanonicalLanguage } from '../language_types';
import { EPILOGUE, PRELUDE, type PortReport } from './python_importer';
import { extractTsClassFrameMetadata } from '../adapters/ts_language_adapter';
import type { NodeKind, SlateNode } from '../slate_model';
import {
    parseTsModule,
    scriptKindForPath,
    splitTsImport,
    tsIdentifierNames,
    tsTopLevelBindings,
    type TsImport,
} from '../ts_adapter';

export { EPILOGUE, PRELUDE, type PortReport };

const SUPPORTED_EXTENSIONS = ['.tsx', '.ts', '.jsx', '.js'] as const;
export type TsFileExtension = (typeof SUPPORTED_EXTENSIONS)[number];

interface TsSplitMethod {
    name: string;
    code: string;
}

interface TsDefinition {
    name: string;
    storageName: string;
    code: string;
    kind?: NodeKind;
    isTypeOnly: boolean;
    exported: boolean;
    defaultExport: boolean;
    methods?: TsSplitMethod[];
}

interface TsModuleScan {
    path: string;
    folder: string;
    extension: TsFileExtension;
    language: 'typescript' | 'javascript';
    imports: TsImport[];
    definitions: TsDefinition[];
    prelude: string;
    epilogue: string;
}

const join = (...parts: string[]) => parts.filter(Boolean).join('/');
const dirname = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');

function detectExtension(filePath: string): TsFileExtension | null {
    const lower = filePath.toLowerCase();
    if (lower.endsWith('.d.ts')) return null;
    for (const ext of SUPPORTED_EXTENSIONS) {
        if (lower.endsWith(ext)) return ext;
    }
    return null;
}

function moduleFolder(path: string, ext: TsFileExtension): string {
    const stem = path.slice(0, -ext.length);
    if (stem === 'index') return '';
    return stem.endsWith('/index') ? stem.slice(0, -'/index'.length) : stem;
}

function normalizePath(path: string): string {
    return path.replace(/\\/g, '/').replace(/^\.\//, '');
}

function dedentTsBlock(raw: string, baseIndentLen: number): string {
    return raw.replace(/\r\n?/g, '\n').split('\n').map(line => {
        if (!line.trim()) return '';
        let cut = 0;
        while (cut < baseIndentLen && cut < line.length && (line[cut] === ' ' || line[cut] === '\t')) {
            cut++;
        }
        return line.slice(cut);
    }).join('\n');
}

function splitTsClassNode(
    stmt: ts.ClassDeclaration,
    classFrom: number,
    className: string,
    source: string,
    sf: ts.SourceFile,
    filePath: string,
    warnings: string[],
): { frameCode: string; methods: TsSplitMethod[] } | null {
    const hasStaticBlock = stmt.members.some(m => ts.isClassStaticBlockDeclaration(m));
    if (hasStaticBlock) {
        warnings.push(`${filePath}: class ${className} kept monolithic (contains static initializer block).`);
        return null;
    }

    for (const member of stmt.members) {
        if (ts.isPropertyDeclaration(member) && member.initializer) {
            let init: ts.Expression = member.initializer;
            while (ts.isParenthesizedExpression(init) || ts.isAsExpression(init) || ts.isSatisfiesExpression(init)) {
                init = init.expression;
            }
            if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
                const propName = member.name.getText(sf).trim();
                warnings.push(`${filePath}: class ${className} kept monolithic (contains function-valued property "${propName}").`);
                return null;
            }
        }
    }

    const rawMethods: Array<{ name: string; from: number; memberStart: number; to: number }> = [];
    for (const member of stmt.members) {
        if (
            ts.isMethodDeclaration(member)
            || ts.isGetAccessorDeclaration(member)
            || ts.isSetAccessorDeclaration(member)
            || ts.isConstructorDeclaration(member)
        ) {
            if (!ts.isConstructorDeclaration(member) && member.name && ts.isComputedPropertyName(member.name)) {
                warnings.push(`${filePath}: class ${className} kept monolithic (computed method property name).`);
                return null;
            }
            const methodName = ts.isConstructorDeclaration(member)
                ? 'constructor'
                : member.name!.getText(sf).trim();
            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(methodName)) {
                warnings.push(`${filePath}: class ${className} kept monolithic (non-identifier method name "${methodName}").`);
                return null;
            }
            const memberStart = member.getStart(sf);
            const comments = ts.getLeadingCommentRanges(source, member.getFullStart());
            const from = comments && comments.length > 0 ? comments[0].pos : memberStart;
            rawMethods.push({ name: methodName, from, memberStart, to: member.getEnd() });
        }
    }

    if (rawMethods.length === 0) {
        return { frameCode: source.slice(classFrom, stmt.getEnd()).trimEnd(), methods: [] };
    }

    const methodNames = rawMethods.map(m => m.name);
    if (new Set(methodNames).size !== methodNames.length) {
        warnings.push(`${filePath}: class ${className} kept monolithic (duplicate method or getter/setter name).`);
        return null;
    }

    const methods: TsSplitMethod[] = rawMethods.map(m => {
        const fromLineStart = source.lastIndexOf('\n', m.from - 1) + 1;
        const memberLineStart = source.lastIndexOf('\n', m.memberStart - 1) + 1;
        const prefixOnFromLine = source.slice(fromLineStart, m.from);
        const hasLeadingCode = !/^[ \t]*$/.test(prefixOnFromLine);
        const memberIndent = source.slice(memberLineStart, m.memberStart).match(/^[ \t]*/)?.[0].length ?? 0;

        if (!hasLeadingCode) {
            const rawSlice = source.slice(fromLineStart, m.to);
            return {
                name: m.name,
                code: dedentTsBlock(rawSlice, memberIndent).trimEnd(),
            };
        }

        const rawSlice = source.slice(m.from, m.to);
        const nlIdx = rawSlice.indexOf('\n');
        const normalizedCode = nlIdx < 0
            ? rawSlice.trimStart().trimEnd()
            : `${rawSlice.slice(0, nlIdx).trimStart()}\n${dedentTsBlock(rawSlice.slice(nlIdx + 1), memberIndent)}`.trimEnd();
        return {
            name: m.name,
            code: normalizedCode,
        };
    });

    const segments: string[] = [];
    let cursor = classFrom;
    const stmtEnd = stmt.getEnd();
    for (const m of rawMethods) {
        const fromLineStart = source.lastIndexOf('\n', m.from - 1) + 1;
        const prefixOnFromLine = source.slice(fromLineStart, m.from);
        const hasLeadingCode = !/^[ \t]*$/.test(prefixOnFromLine);
        const cutFrom = hasLeadingCode ? m.from : fromLineStart;
        const rawSeg = source.slice(cursor, Math.max(cursor, cutFrom));
        segments.push(hasLeadingCode ? rawSeg.replace(/[ \t]+$/, '') : rawSeg);
        cursor = m.to;
        if (cursor < stmtEnd && source[cursor] === ';') cursor++;
        while (cursor < stmtEnd && (source[cursor] === ' ' || source[cursor] === '\t')) cursor++;
        if (!hasLeadingCode) {
            if (cursor < stmtEnd && source[cursor] === '\r') cursor++;
            if (cursor < stmtEnd && source[cursor] === '\n') cursor++;
        }
    }
    segments.push(source.slice(cursor, stmtEnd));
    let frameCode = segments.join('').replace(/\r\n?/g, '\n').replace(/\n[ \t]*\n\}/g, '\n}').trimEnd();
    // Collapse `class Foo {\n}` cleanly
    frameCode = frameCode.replace(/\{\n[ \t]*\}$/, '{}');
    const frameLang = filePath.endsWith('.js') || filePath.endsWith('.jsx') ? 'javascript' : 'typescript';
    if (extractTsClassFrameMetadata(frameCode, frameLang).hasMethods) {
        warnings.push(`${filePath}: class ${className} kept monolithic (frame contains method-like members).`);
        return null;
    }
    const checkSf = ts.createSourceFile(filePath, `${frameCode}\n`, ts.ScriptTarget.Latest, true, scriptKindForPath(filePath, frameCode));
    const parseDiags = (checkSf as unknown as { parseDiagnostics?: readonly unknown[] }).parseDiagnostics ?? [];
    if (parseDiags.length > 0) {
        warnings.push(`${filePath}: class ${className} kept monolithic (frame parse check failed).`);
        return null;
    }

    return { frameCode, methods };
}

function topLevelDefinitionInfo(
    stmt: ts.Statement,
    sf: ts.SourceFile,
): { name: string; isTypeOnly: boolean; kind?: NodeKind } | null {
    if (ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) {
        return { name: stmt.name.text, isTypeOnly: true, kind: 'type' };
    }
    if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isEnumDeclaration(stmt)) && stmt.name) {
        return { name: stmt.name.text, isTypeOnly: false };
    }
    if (ts.isVariableStatement(stmt) && stmt.declarationList.declarations.length === 1) {
        const decl = stmt.declarationList.declarations[0];
        if (ts.isIdentifier(decl.name) && decl.initializer) {
            if (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer)) {
                return { name: decl.name.text, isTypeOnly: false };
            }
            if (ts.isCallExpression(decl.initializer) && decl.initializer.arguments.length > 0) {
                const firstArg = decl.initializer.arguments[0];
                if (ts.isArrowFunction(firstArg) || ts.isFunctionExpression(firstArg)) {
                    return { name: decl.name.text, isTypeOnly: false };
                }
            }
        }
    }
    void sf;
    return null;
}

function isExportedStatement(stmt: ts.Statement): boolean {
    if (!ts.canHaveModifiers(stmt)) return false;
    const mods = ts.getModifiers(stmt);
    return Boolean(mods?.some(m => m.kind === ts.SyntaxKind.ExportKeyword));
}

function isDefaultExportStatement(stmt: ts.Statement): boolean {
    if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) return true;
    if (!ts.canHaveModifiers(stmt)) return false;
    const mods = ts.getModifiers(stmt);
    return Boolean(mods?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword));
}

function scanTsModule(
    path: string,
    source: string,
    ext: TsFileExtension,
    defaultLanguage: 'typescript' | 'javascript',
    warnings: string[],
    splitClasses: boolean,
): TsModuleScan {
    const sf = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, scriptKindForPath(path, source));
    const language: 'typescript' | 'javascript' =
        ext === '.js' || ext === '.jsx' ? 'javascript' : defaultLanguage;

    const imports: TsImport[] = [];
    const definitions: TsDefinition[] = [];
    const buckets = { prelude: [] as string[], epilogue: [] as string[] };
    const defined = new Set<string>();
    let bucket: 'prelude' | 'epilogue' = 'prelude';

    const reservedDeclNames = new Set<string>();
    for (const stmt of sf.statements) {
        const info = topLevelDefinitionInfo(stmt, sf);
        if (info && info.name !== PRELUDE && info.name !== EPILOGUE) {
            reservedDeclNames.add(info.name);
        }
    }

    const usedStorageNames = new Set<string>();
    const allocateStorageName = (baseName: string, suffix: string): string => {
        let candidate = `${baseName}${suffix}`;
        if (!usedStorageNames.has(candidate) && !reservedDeclNames.has(candidate)) {
            usedStorageNames.add(candidate);
            return candidate;
        }
        let n = 2;
        while (usedStorageNames.has(`${baseName}${suffix}_${n}`) || reservedDeclNames.has(`${baseName}${suffix}_${n}`)) n++;
        candidate = `${baseName}${suffix}_${n}`;
        usedStorageNames.add(candidate);
        return candidate;
    };

    for (const stmt of sf.statements) {
        const fullText = source.slice(stmt.getStart(sf), stmt.getEnd()).trim();
        if (!fullText) continue;

        if (ts.isImportDeclaration(stmt)) {
            imports.push(...splitTsImport(fullText));
            continue;
        }

        const defInfo = topLevelDefinitionInfo(stmt, sf);
        if (defInfo !== null) {
            const defName = defInfo.name;
            if (defName === PRELUDE || defName === EPILOGUE) {
                warnings.push(`${path}: ${defName} is a reserved node name; it stays in the ${bucket}.`);
                buckets[bucket].push(fullText);
                continue;
            }

            let storageName = defName;
            const existingSameName = definitions.filter(d => d.name === defName);
            if (existingSameName.length > 0) {
                const existingTypeOnly = existingSameName.filter(d => d.isTypeOnly);
                const existingValue = existingSameName.filter(d => !d.isTypeOnly);
                if (defInfo.isTypeOnly && existingValue.length > 0) {
                    // TS declaration merging (`class Foo` before `interface Foo`): keep both!
                    storageName = allocateStorageName(defName, '__type');
                } else if (!defInfo.isTypeOnly && existingTypeOnly.length > 0 && existingValue.length === 0) {
                    // TS declaration merging (`interface Foo` before `class Foo`): promote type entry to `__type`.
                    for (const prevType of existingTypeOnly) {
                        prevType.storageName = allocateStorageName(defName, '__type');
                    }
                    usedStorageNames.add(defName);
                } else if (defInfo.isTypeOnly && ts.isInterfaceDeclaration(stmt) && existingValue.length === 0) {
                    // Merge multiple `interface Foo` declarations in the same file.
                    storageName = allocateStorageName(defName, '__type');
                } else {
                    warnings.push(`${path}: ${defName} is defined more than once; kept the last definition.`);
                    for (let i = definitions.length - 1; i >= 0; i--) {
                        if (definitions[i].name === defName && !definitions[i].isTypeOnly) {
                            usedStorageNames.delete(definitions[i].storageName);
                            definitions.splice(i, 1);
                        }
                    }
                    usedStorageNames.add(defName);
                }
            } else {
                usedStorageNames.add(storageName);
            }

            if (splitClasses && ts.isClassDeclaration(stmt) && stmt.name) {
                const split = splitTsClassNode(stmt, stmt.getStart(sf), defName, source, sf, path, warnings);
                if (split) {
                    definitions.push({
                        name: defName,
                        storageName,
                        code: split.frameCode,
                        kind: 'class',
                        isTypeOnly: false,
                        exported: isExportedStatement(stmt),
                        defaultExport: isDefaultExportStatement(stmt),
                        methods: split.methods,
                    });
                    defined.add(defName);
                    continue;
                }
            }

            definitions.push({
                name: defName,
                storageName,
                code: fullText,
                kind: defInfo.kind,
                isTypeOnly: defInfo.isTypeOnly,
                exported: isExportedStatement(stmt),
                defaultExport: isDefaultExportStatement(stmt),
            });
            defined.add(defName);
            continue;
        }

        const stmtIds = tsIdentifierNames(fullText, path);
        if (bucket === 'prelude' && [...stmtIds].some(name => defined.has(name))) {
            bucket = 'epilogue';
        }
        buckets[bucket].push(fullText);
    }

    return {
        path,
        folder: moduleFolder(path, ext),
        extension: ext,
        language,
        imports,
        definitions,
        prelude: buckets.prelude.join('\n'),
        epilogue: buckets.epilogue.join('\n'),
    };
}

function toEntries(files: ReadonlyMap<string, string> | Record<string, string>): Array<[string, string]> {
    if (files instanceof Map) {
        return [...files.entries()].map(([k, v]) => [normalizePath(k), v]);
    }
    return Object.entries(files).map(([k, v]) => [normalizePath(k), v]);
}

function resolveRelativeImport(fromPath: string, specifier: string): string | null {
    if (!specifier.startsWith('.')) return null;
    const parts = dirname(fromPath).split('/').filter(Boolean);
    for (const seg of specifier.split('/')) {
        if (!seg || seg === '.') continue;
        if (seg === '..') parts.pop();
        else parts.push(seg);
    }
    const resolved = parts.join('/');
    // Strip known extensions if present on the import specifier
    for (const ext of ['.tsx', '.ts', '.jsx', '.js', '.mjs', '.cjs']) {
        if (resolved.toLowerCase().endsWith(ext)) {
            const stem = resolved.slice(0, -ext.length);
            return stem === 'index' ? '' : stem.endsWith('/index') ? stem.slice(0, -'/index'.length) : stem;
        }
    }
    return resolved === 'index' ? '' : resolved.endsWith('/index') ? resolved.slice(0, -'/index'.length) : resolved;
}

/**
 * Port a TypeScript or JavaScript project (`.ts`, `.tsx`, `.js`, `.jsx`) into atomic `SlateNode` definitions.
 * Preserves module path and extension metadata in `node.extra.modulePath` and `node.extra.extension`.
 */
export function portTsProject(
    files: ReadonlyMap<string, string> | Record<string, string>,
    language: 'typescript' | 'javascript' | string = 'typescript',
    options?: { splitClasses?: boolean },
): { nodes: Map<string, SlateNode>; report: PortReport } {
    const splitClasses = options?.splitClasses !== false;
    const canonicalLang: CanonicalLanguage = normalizeLanguage(language);
    const defaultLang: 'typescript' | 'javascript' =
        canonicalLang === 'javascript' ? 'javascript' : 'typescript';

    const warnings: string[] = [];
    const scans: TsModuleScan[] = [];
    const sortedEntries = toEntries(files).sort(([left], [right]) => left.localeCompare(right));

    for (const [path, source] of sortedEntries) {
        const ext = detectExtension(path);
        if (!ext) continue;
        const parsed = parseTsModule(source, path);
        if (!parsed.valid) {
            warnings.push(`${path}: could not be parsed; not ported.`);
            continue;
        }
        scans.push(scanTsModule(path, source, ext, defaultLang, warnings, splitClasses));
    }

    const byFolder = new Map<string, TsModuleScan>();
    for (const scan of scans) {
        byFolder.set(scan.folder, scan);
    }
    const preludeNames = new Map(scans.map(scan => [scan.folder, tsTopLevelBindings(scan.prelude, scan.path)]));

    const resolveTargetFolder = (scan: TsModuleScan, moduleSpec: string): string | null => {
        const rel = resolveRelativeImport(scan.path, moduleSpec);
        if (rel !== null) {
            if (byFolder.has(rel)) return rel;
            return null;
        }
        if (byFolder.has(moduleSpec)) return moduleSpec;
        return null;
    };

    const nodes = new Map<string, SlateNode>();
    let preludes = 0;
    let epilogues = 0;

    for (const scan of scans) {
        const kept: TsImport[] = [];
        const provided = new Map<string, string>();

        for (const item of scan.imports) {
            const targetFolder = item.binding ? resolveTargetFolder(scan, item.module) : null;
            if (targetFolder === null || !item.binding || !item.name) {
                kept.push(item);
                continue;
            }
            const target = byFolder.get(targetFolder)!;
            if (item.name === '*') {
                warnings.push(`${scan.path}: namespace import "${item.line}" from ported module kept as is.`);
                kept.push(item);
            } else if (item.name !== 'default' && item.binding !== item.name) {
                warnings.push(`${scan.path}: aliased import "${item.line}" kept as is.`);
                kept.push(item);
            } else if (item.name === 'default') {
                const candidates = target.definitions.filter(d => d.defaultExport && d.name === item.binding);
                const defaultDef = (item.isTypeOnly
                    ? candidates.find(d => d.isTypeOnly) ?? candidates[0]
                    : candidates.find(d => !d.isTypeOnly) ?? candidates[0])
                    ?? (target.definitions.filter(d => d.defaultExport).length === 1
                        ? target.definitions.find(d => d.defaultExport)
                        : undefined);
                if (defaultDef && defaultDef.name === item.binding) {
                    provided.set(item.binding, join(targetFolder, defaultDef.storageName));
                } else {
                    kept.push(item);
                }
            } else {
                const lookupName = item.name;
                const candidates = target.definitions.filter(d => d.name === lookupName);
                const matchedDef = item.isTypeOnly
                    ? (candidates.find(d => d.isTypeOnly) ?? candidates[0])
                    : (candidates.find(d => !d.isTypeOnly) ?? candidates[0]);
                if (matchedDef) {
                    provided.set(item.binding, join(targetFolder, matchedDef.storageName));
                } else if (preludeNames.get(targetFolder)?.has(lookupName)) {
                    provided.set(item.binding, join(targetFolder, PRELUDE));
                } else {
                    kept.push(item);
                }
            }
        }

        const ownPrelude = preludeNames.get(scan.folder)!;
        const localValueNames = new Set(scan.definitions.filter(d => !d.isTypeOnly).map(d => d.name));
        const localAllNames = new Set(scan.definitions.map(d => d.name));
        const defsByName = new Map<string, TsDefinition[]>();
        for (const d of scan.definitions) {
            const list = defsByName.get(d.name) ?? [];
            list.push(d);
            defsByName.set(d.name, list);
        }

        const makeNode = (
            name: string,
            storageName: string,
            code: string,
            kind?: NodeKind,
            order?: number,
            exported?: boolean,
            defaultExport?: boolean,
            classOwner?: string,
            extraNamesSource?: string,
        ): SlateNode => {
            const namesSource = classOwner ? `class __H__ {\n${code}\n}` : code;
            const names = tsIdentifierNames(namesSource, scan.path);
            if (extraNamesSource) {
                for (const id of tsIdentifierNames(extraNamesSource, scan.path)) names.add(id);
            }
            const uses = new Set<string>();
            for (const [binding, targetNodeId] of provided) {
                if (names.has(binding)) uses.add(targetNodeId);
            }
            for (const [otherName, list] of defsByName) {
                if (!names.has(otherName)) continue;
                for (const other of list) {
                    if (other.storageName === storageName) continue;
                    // Do not add a self-edge from an owned method to its owning class (which is already linked by classOwner)
                    if (classOwner && join(scan.folder, other.storageName) === classOwner) continue;
                    uses.add(join(scan.folder, other.storageName));
                }
            }
            if (kind !== 'prelude' && [...ownPrelude].some(binding => names.has(binding) && !localAllNames.has(binding))) {
                uses.add(join(scan.folder, PRELUDE));
            }
            const extra: Record<string, unknown> = classOwner
                ? { extension: scan.extension }
                : {
                    modulePath: scan.path,
                    extension: scan.extension,
                    ...(exported !== undefined ? { exported } : {}),
                    ...(defaultExport ? { defaultExport: true } : {}),
                };
            return {
                name,
                language: scan.language,
                kind,
                ...(classOwner ? { classOwner } : {}),
                order,
                intent: '',
                contract: '',
                context: [],
                examples: [],
                locked: false,
                imports: [...new Set(kept.filter(item => item.binding === null || names.has(item.binding)).map(item => item.line))],
                uses: [...uses].sort(),
                code: codeLines(code),
                extra,
            };
        };

        if (scan.prelude.trim()) {
            nodes.set(join(scan.folder, PRELUDE), makeNode(PRELUDE, PRELUDE, scan.prelude, 'prelude'));
            preludes++;
        }
        scan.definitions.forEach((def, order) => {
            const nodeId = join(scan.folder, def.storageName);
            const node = makeNode(def.name, def.storageName, def.code, def.kind, order, def.exported, def.defaultExport);
            if (!def.isTypeOnly && localValueNames.has(def.name)) {
                // Ensure declaration-merged type siblings are pulled in via `uses`
                for (const mergedType of (defsByName.get(def.name) ?? []).filter(d => d.storageName !== def.storageName)) {
                    const mergedId = join(scan.folder, mergedType.storageName);
                    if (!node.uses.includes(mergedId)) {
                        node.uses = [...node.uses, mergedId].sort();
                    }
                }
            }
            nodes.set(nodeId, node);
            if (def.kind === 'class' && def.methods && def.methods.length > 0) {
                def.methods.forEach((method, methodOrder) => {
                    const methodId = join(nodeId, method.name);
                    nodes.set(
                        methodId,
                        makeNode(method.name, `${def.storageName}/${method.name}`, method.code, undefined, methodOrder, undefined, undefined, nodeId),
                    );
                });
            }
            if (ownPrelude.has(def.name)) {
                warnings.push(`${nodeId}: the prelude also binds ${def.name}.`);
            }
        });
        if (scan.epilogue.trim()) {
            nodes.set(join(scan.folder, EPILOGUE), makeNode(EPILOGUE, EPILOGUE, scan.epilogue, 'epilogue'));
            epilogues++;
        }
    }

    return {
        nodes,
        report: {
            modules: scans.map(s => s.path),
            nodes: [...nodes.values()].filter(n => n.kind !== 'prelude' && n.kind !== 'epilogue').length,
            preludes,
            epilogues,
            warnings,
        },
    };
}
