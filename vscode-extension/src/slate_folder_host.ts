import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import { withFileLock } from './atomic_fs';
import { FLOWS_DIR, flowIdForPath, MAIN_FLOW, migrateRootOccurrences, parseFlow, pathForFlowId, serializeFlow, unitSignature, type CallableSignature } from './flow';
import type { CanvasRef, HarnessDocument, HarnessFlow, LibraryDocument, Point, SlateFlow } from './harness_protocol';
import { getLanguageAdapter } from './language_adapter';
import { computeContentHash, getUserCacheStorageDir, IncrementalWorkspaceCache, SLATE_CACHE_LOGIC_VERSION } from './incremental_cache';
import { inferLanguageFromPath, tryNormalizeLanguage, type CanonicalLanguage } from './language_types';
import { assertPathInsideRealDir, isPathInsideBase } from './path_safety';
import { parseModule } from './python_adapter';
import {
    hydratePairedNode,
    nodeIdForSourcePath,
    pairedCodeRelPath,
    serializePairedNode,
} from './node_storage';
import {
    assertSafeNodeId, CONFIG_PATH, emptyLayout, indexNode, LAYOUT_PATH, mergeBoardNotes, NODES_DIR, nodeIdForPath, parseConfig, parseLayout, parseNode, pathForNodeId,
    serializeLayout, SlateConfig, SlateLayout, SlateNode,
} from './slate_folder';

function cloneLayout(layout: SlateLayout): SlateLayout {
    return JSON.parse(JSON.stringify(layout)) as SlateLayout;
}

function applyPointDelta(
    latestMap: Record<string, Point>,
    baseMap: Record<string, Point>,
    nextMap: Record<string, Point>,
): Record<string, Point> {
    const merged: Record<string, Point> = { ...latestMap };
    for (const key of Object.keys(baseMap)) {
        if (!(key in nextMap)) delete merged[key];
    }
    for (const [key, pt] of Object.entries(nextMap)) {
        const prev = baseMap[key];
        if (!prev || prev.x !== pt.x || prev.y !== pt.y) {
            merged[key] = pt;
        }
    }
    return merged;
}

function mergeFlowPositions(
    latestFlows: SlateLayout['flowPositions'],
    baseFlows: SlateLayout['flowPositions'],
    nextFlows: SlateLayout['flowPositions'],
): SlateLayout['flowPositions'] {
    const mergedFlowPositions: SlateLayout['flowPositions'] = {};
    for (const [flowKey, entries] of Object.entries(latestFlows)) {
        mergedFlowPositions[flowKey] = { ...entries };
    }
    for (const flowKey of Object.keys(baseFlows)) {
        if (!(flowKey in nextFlows)) delete mergedFlowPositions[flowKey];
    }
    for (const [flowKey, nextEntries] of Object.entries(nextFlows)) {
        const mergedEntries = applyPointDelta(
            latestFlows[flowKey] ?? {},
            baseFlows[flowKey] ?? {},
            nextEntries,
        );
        if (Object.keys(mergedEntries).length > 0) {
            mergedFlowPositions[flowKey] = mergedEntries;
        } else {
            delete mergedFlowPositions[flowKey];
        }
    }
    return mergedFlowPositions;
}

function mergeLayouts(latest: SlateLayout, base: SlateLayout, next: SlateLayout): SlateLayout {
    return {
        ...latest,
        notes: mergeBoardNotes(latest.notes, base.notes, next.notes),
        refs: next.refs,
        placeholders: next.placeholders,
        positions: applyPointDelta(latest.positions, base.positions, next.positions),
        mapPositions: applyPointDelta(latest.mapPositions, base.mapPositions, next.mapPositions),
        flowPositions: mergeFlowPositions(latest.flowPositions, base.flowPositions, next.flowPositions),
    };
}

export interface FolderIndex {
    config: SlateConfig;
    documents: HarnessDocument[];
    flows: HarnessFlow[];
    library: LibraryDocument[];
    /** Node code text keyed by document path; unit ranges are relative to it. */
    sources: Map<string, string>;
}

/** Filesystem side of the decoupled slate/ folder. The panel owns the webview. */
export class SlateFolderHost {
    layout: SlateLayout = emptyLayout();
    private lastSyncedLayout: SlateLayout = emptyLayout();
    private deferredRefs: CanvasRef[] = [];
    private pendingUnindexedRefs = false;
    private layoutVersion: number | null = null;
    private lastLayoutText: string | null = null;
    private observedDiskLayoutText: string | null | undefined = undefined;
    private readonly flowVersions = new Map<string, number | null>();
    private readonly lastGood = new Map<string, { document: HarnessDocument; code: string }>();
    readonly indexCache = new IncrementalWorkspaceCache();
    private indexCacheLoaded = false;

    removeDeferredRefs(ids: Iterable<string>): void {
        const set = new Set(ids);
        this.deferredRefs = this.deferredRefs.filter(ref => !set.has(ref.id));
    }

    constructor(readonly root: vscode.Uri) {}

    static async detect(root: vscode.Uri): Promise<boolean> {
        try {
            await vscode.workspace.fs.stat(vscode.Uri.joinPath(root, ...CONFIG_PATH.split('/')));
            return true;
        } catch {
            return false;
        }
    }

    uri(relativePath: string): vscode.Uri {
        if (typeof relativePath !== 'string' || /[\0\r\n]/.test(relativePath)) {
            throw new Error(`Path traversal rejected: invalid relative path "${String(relativePath)}".`);
        }
        const normalized = relativePath.trim().replace(/\\/g, '/');
        if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
            throw new Error(`Path traversal rejected: "${relativePath}" must be a relative workspace path.`);
        }
        const segments = normalized.split('/');
        if (segments.some(seg => !seg || seg === '.' || seg === '..')) {
            throw new Error(`Path traversal rejected: "${relativePath}" contains unsafe path segments.`);
        }
        const joined = vscode.Uri.joinPath(this.root, ...segments);
        if (!isPathInsideBase(this.root.fsPath, joined.fsPath, false)) {
            throw new Error(`Path traversal rejected: "${relativePath}" escapes workspace root.`);
        }
        return joined;
    }

    relative(uri: vscode.Uri): string {
        return path.relative(this.root.fsPath, uri.fsPath).replace(/\\/g, '/');
    }

    /** Node id for a node JSON or paired source file URI, or null. */
    nodeId(uri: vscode.Uri): string | null {
        const rel = this.relative(uri);
        return nodeIdForPath(rel) ?? nodeIdForSourcePath(rel);
    }

    nodePattern(): vscode.RelativePattern {
        return new vscode.RelativePattern(this.root, `${NODES_DIR}/**/*.json`);
    }

    /** File watcher pattern covering both node JSON and paired source files (.py/.ts/.js/.cs/.cpp/.ino/.md). */
    nodeWatchPattern(): vscode.RelativePattern {
        return new vscode.RelativePattern(this.root, `${NODES_DIR}/**/*`);
    }

    flowPattern(): vscode.RelativePattern {
        return new vscode.RelativePattern(this.root, `${FLOWS_DIR}/**/*.json`);
    }

    layoutPattern(): vscode.RelativePattern {
        return new vscode.RelativePattern(this.root, LAYOUT_PATH);
    }

    configPattern(): vscode.RelativePattern {
        return new vscode.RelativePattern(this.root, CONFIG_PATH);
    }

    async hasExternalLayoutChange(): Promise<boolean> {
        const current = (await this.read(LAYOUT_PATH))?.text ?? null;
        return current !== this.lastLayoutText;
    }

    /** Parsed flows by id; unreadable flow files are reported with a problem. */
    async readFlows(): Promise<HarnessFlow[]> {
        const flows: HarnessFlow[] = [];
        this.flowVersions.clear();
        for (const uri of await vscode.workspace.findFiles(this.flowPattern())) {
            const id = flowIdForPath(this.relative(uri));
            const file = id ? await this.read(pathForFlowId(id)) : undefined;
            if (!id || !file) continue;
            this.flowVersions.set(id, file.version);
            try {
                flows.push({ id, flow: parseFlow(file.text) });
            } catch (error) {
                flows.push({ id, flow: null, problem: (error as Error).message });
            }
        }
        return flows.sort((left, right) => left.id.localeCompare(right.id));
    }

    async writeFlow(flowId: string, flow: SlateFlow): Promise<void> {
        if (flowId === MAIN_FLOW && this.pendingUnindexedRefs && this.deferredRefs.length > 0) {
            const migrated = migrateRootOccurrences(flow, this.deferredRefs, this.layout.positions, [], []);
            if (migrated.main) flow = migrated.main;
            this.layout.positions = migrated.positions;
            this.pendingUnindexedRefs = false;
        }
        const uri = this.uri(pathForFlowId(flowId));
        await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, '..'));
        await this.writeText(uri, serializeFlow(flow));
        if (flowId === MAIN_FLOW && (this.deferredRefs.length > 0 || this.layout.refs.length > 0)) {
            // main.json now holds the migrated root instances; drop the deferred legacy refs.
            this.deferredRefs = [];
            this.layout.refs = [];
            await this.writeLayout();
        }
    }

    /** Apply a region edit as one undoable change across its flows and layout. */
    async writeRegionEdit(flows: ReadonlyMap<string, SlateFlow>, includeLayout: boolean): Promise<void> {
        const replacements = new Map<string, string>();
        for (const [id, flow] of flows) {
            const migrated = id === MAIN_FLOW && this.pendingUnindexedRefs && this.deferredRefs.length > 0
                ? migrateRootOccurrences(flow, this.deferredRefs, this.layout.positions, [], []) : undefined;
            if (migrated) this.layout.positions = migrated.positions;
            const text = serializeFlow(migrated?.main ?? flow);
            parseFlow(text);
            replacements.set(pathForFlowId(id), text);
        }
        if (flows.has(MAIN_FLOW) && (this.deferredRefs.length || this.layout.refs.length)) {
            this.pendingUnindexedRefs = false;
            this.deferredRefs = [];
            this.layout.refs = [];
            includeLayout = true;
        }
        if (includeLayout) replacements.set(LAYOUT_PATH, this.layoutText());

        const edit = new vscode.WorkspaceEdit();
        const touched: vscode.Uri[] = [];
        for (const [relative, text] of replacements) {
            const uri = this.uri(relative);
            const existing = await this.read(relative);
            if (existing?.text === text) continue;
            if (existing) {
                const doc = await vscode.workspace.openTextDocument(uri);
                if (doc.getText() !== existing.text) throw new Error(relative + ' changed during the region edit.');
                edit.replace(uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), text);
            } else {
                edit.createFile(uri, { ignoreIfExists: false });
                edit.insert(uri, new vscode.Position(0, 0), text);
            }
            touched.push(uri);
        }
        if (!touched.length) return;
        if (!await vscode.workspace.applyEdit(edit)) throw new Error('VS Code rejected the region edit.');
        for (const uri of touched) {
            if (!await (await vscode.workspace.openTextDocument(uri)).save()) {
                throw new Error('Could not save ' + this.relative(uri) + '. The edits remain in the editor.');
            }
        }
        if (includeLayout) {
            this.lastLayoutText = replacements.get(LAYOUT_PATH) ?? this.lastLayoutText;
            this.lastSyncedLayout = cloneLayout(this.layout);
        }
    }

    /** Library files from slate.json `library` (files or folders), with top-level ids `lib:<path>:<name>`. */
    async readLibrary(config: SlateConfig): Promise<LibraryDocument[]> {
        const documents: LibraryDocument[] = [];
        const projectLang = tryNormalizeLanguage(config.language) ?? 'python';
        const matchesProjectFamily = (fileLang: CanonicalLanguage | null): boolean => {
            if (!fileLang) return false;
            if (projectLang === 'typescript' || projectLang === 'javascript') {
                return fileLang === 'typescript' || fileLang === 'javascript';
            }
            if (projectLang === 'cpp' || projectLang === 'arduino') {
                return fileLang === 'cpp' || fileLang === 'arduino';
            }
            return fileLang === projectLang;
        };
        const rootReal = this.root.scheme === 'file'
            ? await fs.promises.realpath(this.root.fsPath).catch(() => path.resolve(this.root.fsPath))
            : null;
        const visit = async (relativePath: string): Promise<void> => {
            let uri: vscode.Uri;
            try {
                uri = this.uri(relativePath);
                if (rootReal !== null) {
                    await assertPathInsideRealDir(rootReal, uri.fsPath, false);
                }
            } catch (error) {
                documents.push({
                    path: relativePath,
                    units: [],
                    problem: error instanceof Error ? error.message : String(error),
                });
                return;
            }
            let type: vscode.FileType;
            try {
                type = (await vscode.workspace.fs.stat(uri)).type;
            } catch {
                documents.push({ path: relativePath, units: [], problem: 'not found' });
                return;
            }
            if (type & vscode.FileType.Directory) {
                for (const [name, childType] of await vscode.workspace.fs.readDirectory(uri)) {
                    const isDir = (childType & vscode.FileType.Directory) !== 0;
                    const skipDir = name.startsWith('.') || ['__pycache__', 'node_modules', 'dist', 'build', 'bin', 'obj'].includes(name);
                    if (isDir ? !skipDir : !name.endsWith('.d.ts') && matchesProjectFamily(inferLanguageFromPath(name))) {
                        await visit(`${relativePath.replace(/\/+$/, '')}/${name}`);
                    }
                }
                return;
            }
            const fileLang = inferLanguageFromPath(relativePath) ?? projectLang;
            const sourceText = (await this.read(relativePath))?.text ?? '';
            const parsed = fileLang === 'python'
                ? parseModule(sourceText, relativePath)
                : await getLanguageAdapter(fileLang).parseModule(sourceText, relativePath);
            const ids = new Map(parsed.units.filter(unit => unit.parentId === null).map(unit => [unit.id, `lib:${relativePath}:${unit.name}`]));
            documents.push({
                path: relativePath,
                units: parsed.units.map(unit => ({ ...unit, id: ids.get(unit.id) ?? unit.id, parentId: unit.parentId && (ids.get(unit.parentId) ?? unit.parentId), annotation: null })),
                problem: parsed.valid ? undefined : parsed.diagnostics[0]?.message,
            });
        };
        for (const entry of config.library ?? []) {
            const cleaned = entry.replace(/\\/g, '/').trim();
            const trimmed = cleaned.length > 1 ? cleaned.replace(/\/+$/, '') : cleaned;
            await visit(trimmed);
        }
        return documents.sort((left, right) => left.path.localeCompare(right.path));
    }

    /** Callable signatures of library top-level units, for compile. */
    static librarySignatures(library: LibraryDocument[]): Map<string, CallableSignature> {
        const signatures = new Map<string, CallableSignature>();
        for (const document of library) {
            for (const unit of document.units.filter(item => item.parentId === null)) signatures.set(unit.id, unitSignature(unit, document.units));
        }
        return signatures;
    }

    async readLayout(): Promise<SlateLayout> {
        return parseLayout((await this.read(LAYOUT_PATH))?.text);
    }

    private isDirty(relativePath: string): boolean {
        const uri = this.uri(relativePath);
        return vscode.workspace.textDocuments.some(document => document.uri.toString() === uri.toString() && document.isDirty);
    }

    private async read(relativePath: string): Promise<{ text: string; version: number | null } | undefined> {
        const uri = this.uri(relativePath);
        const open = vscode.workspace.textDocuments.find(document => document.uri.toString() === uri.toString());
        if (open?.isDirty) return { text: open.getText(), version: open.version };
        try {
            return { text: new TextDecoder().decode(await vscode.workspace.fs.readFile(uri)), version: open?.version ?? null };
        } catch {
            return undefined;
        }
    }

    async index(): Promise<FolderIndex> {
        const userCacheDir = this.root.scheme === 'file' ? getUserCacheStorageDir(this.root.fsPath, 'host') : null;
        if (userCacheDir && !this.indexCacheLoaded) {
            this.indexCache.loadFromDisk(this.root.fsPath, { cacheDirOverride: userCacheDir });
            this.indexCacheLoaded = true;
        }
        const configFile = await this.read(CONFIG_PATH);
        if (!configFile) throw new Error(`${CONFIG_PATH} is missing.`);
        const config = parseConfig(configFile.text);
        const uris = await vscode.workspace.findFiles(this.nodePattern());
        const documents: HarnessDocument[] = [];
        const sources = new Map<string, string>();
        const configDigest = computeContentHash(config.language);
        const changedIds: string[] = [];
        for (const uri of uris) {
            const relativePath = this.relative(uri);
            const nodeId = nodeIdForPath(relativePath) ?? relativePath;
            let file = await this.read(relativePath);
            if (!file) continue;
            let dirty = this.isDirty(relativePath);
            let pairedCodeText: string | undefined;

            // Forced boot migration: convert clean legacy inline-code JSON nodes into 1:1 paired files
            // only when the workspace is trusted and the resolved targets are non-symlinked paths inside root.
            try {
                const rawObj = JSON.parse(file.text) as Record<string, unknown>;
                const hasInlineCode = Object.prototype.hasOwnProperty.call(rawObj, 'code');
                const hasPairedMeta = typeof rawObj.codeFile === 'string' && typeof rawObj.codeHash === 'string';
                if (!dirty && hasInlineCode && !hasPairedMeta && vscode.workspace.isTrusted) {
                    const legacyNode = parseNode(file.text);
                    const paired = serializePairedNode(legacyNode, nodeId, config.language);
                    const codeUri = this.uri(paired.codeRelPath);
                    let safeToWrite = true;
                    if (this.root.scheme === 'file') {
                        const rootReal = await fs.promises.realpath(this.root.fsPath).catch(() => path.resolve(this.root.fsPath));
                        await assertPathInsideRealDir(rootReal, codeUri.fsPath, false);
                        await assertPathInsideRealDir(rootReal, uri.fsPath, false);
                        for (const targetFs of [codeUri.fsPath, uri.fsPath]) {
                            try {
                                const st = await fs.promises.lstat(targetFs);
                                if (st.isSymbolicLink()) safeToWrite = false;
                            } catch (lstatErr) {
                                if ((lstatErr as NodeJS.ErrnoException)?.code !== 'ENOENT') safeToWrite = false;
                            }
                        }
                    }
                    if (safeToWrite) {
                        await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(codeUri, '..'));
                        await vscode.workspace.fs.writeFile(codeUri, new TextEncoder().encode(paired.codeText));
                        await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(paired.jsonText));
                        file = { text: paired.jsonText, version: file.version };
                        pairedCodeText = paired.codeText;
                    }
                } else if (typeof rawObj.codeFile === 'string' && rawObj.codeFile) {
                    const codeRel = pairedCodeRelPath(nodeId, rawObj.codeFile);
                    const codeFile = await this.read(codeRel);
                    if (this.isDirty(codeRel)) dirty = true;
                    pairedCodeText = codeFile?.text;
                }
            } catch {
                // Invalid JSON is handled below by indexNode
            }

            const contentHash = computeContentHash(`${file.text}\0${pairedCodeText ?? ''}`);
            const adapterVersion = `${SLATE_CACHE_LOGIC_VERSION}:index:${config.language}`;
            const lookup = this.indexCache.getNodeRecord({
                nodeId,
                isDirty: dirty,
                adapterVersion,
                configDigest,
                contentHash,
                directDeps: [],
            });
            let document: HarnessDocument;
            let code: string;
            if (lookup.hit && lookup.entry.document && lookup.entry.code !== undefined) {
                document = { ...lookup.entry.document, version: file.version };
                code = lookup.entry.code;
            } else {
                changedIds.push(nodeId);
                const indexed = indexNode(relativePath, file.text, config.language, file.version, {
                    checkJpl60: true,
                    pairedCodeText,
                });
                document = indexed.document;
                code = indexed.code;
                const cacheKey = lookup.hit ? lookup.entry.key : lookup.key;
                const directDepSig = lookup.hit ? lookup.entry.directDependencySignature : lookup.directDependencySignature;
                this.indexCache.setNodeRecord({
                    nodeId,
                    key: cacheKey,
                    adapterVersion,
                    configDigest,
                    contentHash,
                    directDeps: [...(document.uses ?? []), ...(document.classOwner ? [document.classOwner] : [])],
                    directDependencySignature: directDepSig,
                    signatureHash: document.sourceHash,
                    document,
                    code,
                }, { isDirty: dirty });
            }
            const previous = this.lastGood.get(relativePath);
            if (document.valid) this.lastGood.set(relativePath, { document, code });
            else if (previous) {
                // Keep the last good graph visible, marked stale, while the node is broken.
                document.units = previous.document.units;
                document.stale = true;
            }
            sources.set(relativePath, document.stale && previous ? previous.code : code);
            documents.push(document);
        }
        if (changedIds.length > 0 && userCacheDir) {
            try {
                this.indexCache.saveToDisk(this.root.fsPath, { cacheDirOverride: userCacheDir });
            } catch {
                // Best-effort cache persistence outside repo
            }
        }
        documents.sort((left, right) => left.path.localeCompare(right.path));
        const flows = await this.readFlows();
        try {
            const layoutFile = await this.read(LAYOUT_PATH);
            this.layoutVersion = layoutFile?.version ?? null;
            this.lastLayoutText = layoutFile?.text ?? null;
            this.pendingUnindexedRefs = false;
            // In place, so actions holding `layout` keep writing the live object.
            Object.assign(this.layout, parseLayout(layoutFile?.text));
            this.lastSyncedLayout = cloneLayout(this.layout);
        } catch (error) {
            throw new Error(`${LAYOUT_PATH}: ${(error as Error).message}`);
        }
        const mainEntry = flows.find(item => item.id === MAIN_FLOW);
        if (!mainEntry || mainEntry.flow !== null) {
            const definitionIds = documents.flatMap(document => [
                ...(document.nodeKind ? [nodeIdForPath(document.path)!] : []),
                ...document.units.map(unit => unit.id),
            ]).filter(Boolean);
            const flowIds = flows.filter(item => item.id !== MAIN_FLOW).map(item => item.id);
            const migrated = migrateRootOccurrences(mainEntry?.flow ?? null, this.layout.refs, this.layout.positions, definitionIds, flowIds);
            this.deferredRefs = [];
            if (migrated.changed) {
                if (!this.isDirty(LAYOUT_PATH) && !this.isDirty(pathForFlowId(MAIN_FLOW))) {
                    // main.json first: legacy refs leave layout.json only once main.json holds them.
                    if (migrated.main) await this.writeFlow(MAIN_FLOW, migrated.main);
                    this.layout.positions = migrated.positions;
                    this.layout.refs = [];
                    await this.writeLayout();
                } else {
                    // Dirty buffer: migrate in memory only; layout writes keep the legacy refs
                    // until main.json is written, so they are never dropped from disk early.
                    this.deferredRefs = this.layout.refs;
                    this.layout.positions = migrated.positions;
                    this.layout.refs = [];
                }
                if (migrated.main) {
                    if (mainEntry) mainEntry.flow = migrated.main;
                    else {
                        flows.push({ id: MAIN_FLOW, flow: migrated.main });
                        flows.sort((left, right) => left.id.localeCompare(right.id));
                    }
                }
            }
        }
        return { config, documents, sources, flows, library: await this.readLibrary(config) };
    }

    /** Every node file, parsed (dirty buffers included); unreadable files are reported, not thrown. */
    async readNodes(): Promise<{ config: SlateConfig; nodes: Map<string, SlateNode>; errors: string[] }> {
        const configFile = await this.read(CONFIG_PATH);
        if (!configFile) throw new Error(`${CONFIG_PATH} is missing.`);
        const config = parseConfig(configFile.text);
        const nodes = new Map<string, SlateNode>();
        const errors: string[] = [];
        for (const uri of await vscode.workspace.findFiles(this.nodePattern())) {
            const relativePath = this.relative(uri);
            const nodeId = nodeIdForPath(relativePath)!;
            const file = await this.read(relativePath);
            try {
                if (!file) continue;
                const parsed = parseNode(file.text);
                if (parsed.codeFile) {
                    const codeFile = await this.read(pairedCodeRelPath(nodeId, parsed.codeFile));
                    nodes.set(nodeId, hydratePairedNode(parsed, codeFile?.text, config.language).node);
                } else {
                    nodes.set(nodeId, parsed);
                }
            } catch (error) {
                errors.push(`${relativePath}: ${(error as Error).message}`);
            }
        }
        return { config, nodes, errors };
    }

    async readConfigText(): Promise<string> {
        const file = await this.read(CONFIG_PATH);
        if (!file) throw new Error(`${CONFIG_PATH} is missing.`);
        return file.text;
    }

    hasUnsyncedDirtyFlow(): boolean {
        if (this.pendingUnindexedRefs) return true;
        return vscode.workspace.textDocuments.some(document => {
            if (!document.isDirty) return false;
            const relative = this.relative(document.uri);
            if (relative === LAYOUT_PATH) return this.layoutVersion !== document.version;
            const id = flowIdForPath(relative);
            return id !== null && this.flowVersions.get(id) !== document.version;
        });
    }

    async syncDirtyLayout(): Promise<void> {
        const dirty = this.isDirty(LAYOUT_PATH);
        const file = await this.read(LAYOUT_PATH);
        this.observedDiskLayoutText = dirty ? undefined : (file?.text ?? null);
        if (!file) {
            this.lastSyncedLayout = emptyLayout();
            return;
        }
        const latest = parseLayout(file.text);
        if (latest.refs.length > 0 && file.version !== this.layoutVersion) {
            this.pendingUnindexedRefs = true;
        }
        this.deferredRefs = latest.refs;
        const mergedPositions = applyPointDelta(latest.positions, this.lastSyncedLayout.positions, this.layout.positions);
        const mergedMapPositions = applyPointDelta(latest.mapPositions, this.lastSyncedLayout.mapPositions, this.layout.mapPositions);
        const mergedFlowPositions = mergeFlowPositions(latest.flowPositions, this.lastSyncedLayout.flowPositions, this.layout.flowPositions);
        Object.assign(this.layout, {
            ...latest,
            refs: [],
            positions: mergedPositions,
            mapPositions: mergedMapPositions,
            flowPositions: mergedFlowPositions,
        });
        this.lastSyncedLayout = cloneLayout(latest);
    }

    layoutText(): string {
        const refs = [...this.deferredRefs, ...this.layout.refs.filter(ref => !this.deferredRefs.some(item => item.id === ref.id))];
        return serializeLayout({ ...this.layout, refs });
    }

    async writeLayout(): Promise<void> {
        const layoutUri = this.uri(LAYOUT_PATH);
        const observedDiskText = this.observedDiskLayoutText;
        this.observedDiskLayoutText = undefined;

        const serializeWithDeferredRefs = (layout: SlateLayout): string => {
            const refs = [...this.deferredRefs, ...layout.refs.filter(ref => !this.deferredRefs.some(item => item.id === ref.id))];
            return serializeLayout({ ...layout, refs });
        };

        if (this.root.scheme !== 'file') {
            const nextLayout = cloneLayout(this.layout);
            const text = serializeWithDeferredRefs(nextLayout);
            const prevLast = this.lastLayoutText;
            this.lastLayoutText = text;
            try {
                await this.writeText(layoutUri, text, observedDiskText);
                this.lastSyncedLayout = nextLayout;
            } catch (error) {
                this.lastLayoutText = prevLast;
                throw error;
            }
            return;
        }

        const lockPath = path.join(this.root.fsPath, '.slate', '.layout.lock');
        await withFileLock(lockPath, async () => {
            let latestDiskText: string | null | undefined = observedDiskText;
            let latestLayout: SlateLayout | null = null;
            if (!this.isDirty(LAYOUT_PATH)) {
                try {
                    const diskText = new TextDecoder().decode(await vscode.workspace.fs.readFile(layoutUri));
                    latestDiskText = diskText;
                    latestLayout = parseLayout(diskText);
                } catch (err) {
                    const code = (err as { code?: string })?.code;
                    latestDiskText = (code === 'ENOENT' || code === 'FileNotFound') ? null : undefined;
                    latestLayout = null;
                }
            }

            const merged = latestLayout
                ? mergeLayouts(latestLayout, this.lastSyncedLayout, this.layout)
                : cloneLayout(this.layout);
            const text = serializeWithDeferredRefs(merged);
            const prevLast = this.lastLayoutText;
            this.lastLayoutText = text;
            try {
                await this.writeText(layoutUri, text, latestDiskText);
                Object.assign(this.layout, merged);
                this.lastSyncedLayout = cloneLayout(merged);
            } catch (error) {
                this.lastLayoutText = prevLast;
                throw error;
            }
        });
    }

    private async writeText(uri: vscode.Uri, text: string, observedDiskText?: string | null): Promise<void> {
        const open = vscode.workspace.textDocuments.find(document => !document.isClosed && document.uri.toString() === uri.toString());
        if (open) {
            if (!open.isDirty && text === open.getText()) {
                if (observedDiskText !== undefined) {
                    if (observedDiskText === text) return;
                } else {
                    try {
                        if (new TextDecoder().decode(await vscode.workspace.fs.readFile(uri)) === text) return;
                    } catch {
                        // Missing or unreadable on disk (e.g. replaced by a directory); fall through to fs.writeFile so disk is restored or the error surfaces.
                    }
                }
                await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(text));
                return;
            }
            if (text !== open.getText()) {
                const edit = new vscode.WorkspaceEdit();
                edit.replace(open.uri, new vscode.Range(open.positionAt(0), open.positionAt(open.getText().length)), text);
                if (!await vscode.workspace.applyEdit(edit)) throw new Error(`VS Code rejected the edit to ${this.relative(uri)}.`);
            }
            if (open.isDirty && !await open.save()) throw new Error(`VS Code could not save ${this.relative(uri)}.`);
            return;
        }
        await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(text));
    }

    /** Current node from its (possibly dirty) JSON and paired source documents. */
    async readNode(nodeId: string): Promise<SlateNode> {
        const file = await this.read(pathForNodeId(nodeId));
        if (!file) throw new Error(`Node ${nodeId} does not exist.`);
        const parsed = parseNode(file.text);
        if (!parsed.codeFile) return parsed;
        const configFile = await this.read(CONFIG_PATH);
        const defaultLanguage = configFile ? parseConfig(configFile.text).language : 'python';
        const codeFile = await this.read(pairedCodeRelPath(nodeId, parsed.codeFile));
        return hydratePairedNode(parsed, codeFile?.text, defaultLanguage).node;
    }

    /** Rewrite and save paired `<id>.<ext>` + `<id>.json` in one undoable edit; return JSON doc version. */
    async writeNode(nodeId: string, node: SlateNode): Promise<number> {
        const configFile = await this.read(CONFIG_PATH);
        const defaultLanguage = configFile ? parseConfig(configFile.text).language : 'python';
        const paired = serializePairedNode(node, nodeId, defaultLanguage);
        const jsonUri = this.uri(paired.jsonRelPath);
        const codeUri = this.uri(paired.codeRelPath);

        const jsonDoc = await vscode.workspace.openTextDocument(jsonUri);
        const edit = new vscode.WorkspaceEdit();
        let changed = false;

        let codeDoc: vscode.TextDocument | null = null;
        try {
            await vscode.workspace.fs.stat(codeUri);
            codeDoc = await vscode.workspace.openTextDocument(codeUri);
            if (codeDoc.getText() !== paired.codeText) {
                edit.replace(codeDoc.uri, new vscode.Range(codeDoc.positionAt(0), codeDoc.positionAt(codeDoc.getText().length)), paired.codeText);
                changed = true;
            }
        } catch {
            edit.createFile(codeUri, { ignoreIfExists: true });
            edit.insert(codeUri, new vscode.Position(0, 0), paired.codeText);
            changed = true;
        }

        if (paired.jsonText !== jsonDoc.getText()) {
            edit.replace(jsonDoc.uri, new vscode.Range(jsonDoc.positionAt(0), jsonDoc.positionAt(jsonDoc.getText().length)), paired.jsonText);
            changed = true;
        }

        if (!changed) return jsonDoc.version;
        if (!await vscode.workspace.applyEdit(edit)) throw new Error('VS Code rejected the node edit.');
        const appliedVersion = jsonDoc.version;
        if (jsonDoc.isDirty && !await jsonDoc.save()) {
            throw new Error('VS Code could not save the node. The edited buffer is still available.');
        }
        const savedCodeDoc = codeDoc ?? await vscode.workspace.openTextDocument(codeUri);
        if (savedCodeDoc.isDirty && !await savedCodeDoc.save()) {
            throw new Error(`VS Code could not save ${paired.codeRelPath}.`);
        }
        return appliedVersion;
    }

    async createNode(node: SlateNode, position: { x: number; y: number }): Promise<string> {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(node.name)) {
            throw new Error(`Invalid node name "${node.name}": must be a valid identifier.`);
        }
        const nodeId = assertSafeNodeId(node.name);
        const configFile = await this.read(CONFIG_PATH);
        const defaultLanguage = configFile ? parseConfig(configFile.text).language : 'python';
        const freshNode: SlateNode = { ...node, codeFile: undefined, codeHash: undefined };
        const paired = serializePairedNode(freshNode, nodeId, defaultLanguage);
        const uri = this.uri(paired.jsonRelPath);
        const codeUri = this.uri(paired.codeRelPath);
        try {
            await vscode.workspace.fs.stat(uri);
            throw new Error(`Node ${nodeId} already exists.`);
        } catch (error) {
            if (error instanceof Error && error.message.startsWith('Node ')) throw error;
        }
        const edit = new vscode.WorkspaceEdit();
        edit.createFile(codeUri, { ignoreIfExists: false });
        edit.insert(codeUri, new vscode.Position(0, 0), paired.codeText);
        edit.createFile(uri, { ignoreIfExists: false });
        edit.insert(uri, new vscode.Position(0, 0), paired.jsonText);
        if (!await vscode.workspace.applyEdit(edit)) throw new Error('VS Code rejected the new node.');
        await (await vscode.workspace.openTextDocument(codeUri)).save();
        await (await vscode.workspace.openTextDocument(uri)).save();
        await this.syncDirtyLayout();
        this.layout.positions[nodeId] = position;
        await this.writeLayout();
        return nodeId;
    }

    /** Line of the `"codeFile"` or `"code"` key, for revealing a node file. */
    static codeLine(text: string): number {
        const lines = text.split('\n');
        const index = lines.findIndex(line => line.trimStart().startsWith('"codeFile"') || line.trimStart().startsWith('"code"'));
        return Math.max(0, index);
    }
}
