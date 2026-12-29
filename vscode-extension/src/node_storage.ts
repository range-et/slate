/**
 * Unified 1:1 Paired Atom File Storage & Cryptographic `codeHash` Handshake.
 *
 * Every Slate atomic node is stored as a paired set of files under `slate/nodes/`:
 *   - `slate/nodes/<id>.<ext>`  (raw, unescaped source code for py/ts/js/cs/cpp/ino/md)
 *   - `slate/nodes/<id>.json`   (spec/graph metadata + `codeFile` + `codeHash` SHA-256 handshake)
 *
 * Pure Node module (no `vscode` dependency).
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';

import { readFileWithRetry, writeFileAtomic } from './atomic_fs';
import {
    codeLines,
    codeText,
    tryNormalizeLanguage,
    type CanonicalLanguage,
} from './language_types';
import { assertPathInsideRealDir } from './path_safety';
import {
    assertSafeNodeId,
    CONFIG_PATH,
    DEFAULT_NODE_LANGUAGE,
    NODES_DIR,
    nodeIdForPath,
    parseConfig,
    parseNode,
    pathForNodeId,
    serializeNode,
    type SlateNode,
} from './slate_model';

export const LANGUAGE_SOURCE_EXTENSIONS: Readonly<Record<CanonicalLanguage, string>> = Object.freeze({
    python: '.py',
    typescript: '.ts',
    javascript: '.js',
    csharp: '.cs',
    cpp: '.cpp',
    arduino: '.ino',
    prose: '.md',
});

export const PAIRED_SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([
    '.py', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
    '.cs', '.cpp', '.cc', '.cxx', '.hpp', '.h', '.ino', '.md',
]);

const SAFE_CODE_FILE_RE = /^[A-Za-z0-9_.-]+\.[A-Za-z0-9]+$/;

/** Resolve the canonical paired source file extension for any supported Slate language. */
export function extensionForLanguage(language?: string, defaultLanguage: string = DEFAULT_NODE_LANGUAGE): string {
    const normalized = tryNormalizeLanguage(language ?? defaultLanguage) ?? 'python';
    return LANGUAGE_SOURCE_EXTENSIONS[normalized] ?? '.py';
}

/** Validate a paired `codeFile` basename (rejects traversal, path separators, or missing extension). */
export function assertSafeCodeFileName(codeFile: string): string {
    if (
        typeof codeFile !== 'string'
        || !SAFE_CODE_FILE_RE.test(codeFile)
        || codeFile.includes('..')
        || codeFile.includes('/')
        || codeFile.includes('\\')
    ) {
        throw new Error(`Unsafe paired codeFile "${String(codeFile)}": must be a plain basename with extension.`);
    }
    return codeFile;
}

/** Canonical sibling filename for a node ID (e.g. `math/add` + `python` -> `add.py`). */
export function pairedCodeFileName(
    nodeId: string,
    language?: string,
    defaultLanguage: string = DEFAULT_NODE_LANGUAGE,
): string {
    const safeId = assertSafeNodeId(nodeId);
    const leaf = safeId.includes('/') ? safeId.slice(safeId.lastIndexOf('/') + 1) : safeId;
    return assertSafeCodeFileName(`${leaf}${extensionForLanguage(language, defaultLanguage)}`);
}

/** Workspace-relative path for a node's paired code file (`slate/nodes/<dir>/<codeFile>`). */
export function pairedCodeRelPath(nodeId: string, codeFile: string): string {
    const safeId = assertSafeNodeId(nodeId);
    const safeFile = assertSafeCodeFileName(codeFile);
    const folder = safeId.includes('/') ? safeId.slice(0, safeId.lastIndexOf('/')) : '';
    return folder ? `${NODES_DIR}/${folder}/${safeFile}` : `${NODES_DIR}/${safeFile}`;
}

/** Resolve the node ID corresponding to a paired source file path under `slate/nodes/`, or null. */
export function nodeIdForSourcePath(relativePath: string): string | null {
    const normalized = relativePath.replace(/\\/g, '/');
    if (!normalized.startsWith(`${NODES_DIR}/`) || normalized.endsWith('.json')) return null;
    const rel = normalized.slice(NODES_DIR.length + 1);
    const ext = path.posix.extname(rel).toLowerCase();
    if (!PAIRED_SOURCE_EXTENSIONS.has(ext)) return null;
    const stem = rel.slice(0, -ext.length);
    if (!stem || stem !== stem.trim()) return null;
    try {
        return assertSafeNodeId(stem);
    } catch {
        return null;
    }
}

/** Compute canonical SHA-256 contract handshake digest over normalized LF code text. */
export function computeCodeHash(code: string | readonly string[]): string {
    const lines = typeof code === 'string' ? codeLines(code) : [...code];
    const normalized = lines.length > 0 ? `${lines.join('\n')}\n` : '';
    return `sha256:${crypto.createHash('sha256').update(normalized, 'utf8').digest('hex')}`;
}

/**
 * Extract leading top-level import/using/include directives from a paired source file
 * so developers can add imports directly in `<id>.<ext>` without manually editing `<id>.json`.
 * Prose (`.md`), `prelude`, and `epilogue` nodes are returned untouched.
 */
export function extractTopLevelImportsFromCode(
    rawCode: string,
    language: CanonicalLanguage,
    nodeKind?: SlateNode['kind'],
): { imports: string[]; bodyLines: string[] } {
    const lines = codeLines(rawCode);
    if (language === 'prose' || nodeKind === 'prelude' || nodeKind === 'epilogue') {
        return { imports: [], bodyLines: lines };
    }

    const isImportLine = (trimmed: string): boolean => {
        if (language === 'python') {
            // Leave multiline parenthesized or backslash-continued imports untouched so they never split mid-statement.
            if (trimmed.endsWith('\\') || (trimmed.includes('(') && !trimmed.includes(')'))) return false;
            return /^(?:import\s+\S+|from\s+\S+\s+import\s+.+)$/.test(trimmed);
        }
        if (language === 'typescript' || language === 'javascript') {
            if (trimmed.includes('{') && !trimmed.includes('}')) return false;
            return /^import\s+(?:type\s+)?(?:[\s\S]+?\s+from\s+['"][^'"]+['"]|['"][^'"]+['"]);?$/.test(trimmed);
        }
        if (language === 'csharp') {
            return /^using\s+[A-Za-z_][A-Za-z0-9_.]*\s*;$/.test(trimmed);
        }
        if (language === 'cpp' || language === 'arduino') {
            return /^#\s*include\s+[<"][^>"]+[>"]$/.test(trimmed);
        }
        return false;
    };

    const imports: string[] = [];
    let idx = 0;
    while (idx < lines.length) {
        const line = lines[idx];
        const trimmed = line.trim();
        if (trimmed === '') {
            idx += 1;
            continue;
        }
        if (line === line.trimStart() && isImportLine(trimmed)) {
            imports.push(trimmed);
            idx += 1;
            continue;
        }
        break;
    }
    if (imports.length === 0) {
        return { imports: [], bodyLines: lines };
    }
    while (idx < lines.length && lines[idx].trim() === '') idx += 1;
    return { imports, bodyLines: lines.slice(idx) };
}

export interface HydratedNodeResult {
    node: SlateNode;
    isPaired: boolean;
    codeFile?: string;
    expectedCodeHash?: string;
    actualCodeHash: string;
    handshakeValid: boolean;
    handshakeError?: string;
}

/**
 * Hydrate a parsed `SlateNode` JSON with its paired `<id>.<ext>` source text,
 * verify the cryptographic `codeHash` handshake, merge top-level imports, and
 * automatically mark `verification.state = 'stale'` on handshake mismatch.
 */
export function hydratePairedNode(
    parsed: SlateNode,
    rawCodeText: string | undefined,
    defaultLanguage: string = DEFAULT_NODE_LANGUAGE,
): HydratedNodeResult {
    if (!parsed.codeFile) {
        const actualCodeHash = computeCodeHash(parsed.code);
        return {
            node: parsed,
            isPaired: false,
            actualCodeHash,
            handshakeValid: true,
        };
    }
    if (rawCodeText === undefined) {
        return {
            node: parsed,
            isPaired: true,
            codeFile: parsed.codeFile,
            expectedCodeHash: parsed.codeHash,
            actualCodeHash: computeCodeHash([]),
            handshakeValid: false,
            handshakeError: `Missing paired source file "${parsed.codeFile}" for node "${parsed.name}".`,
        };
    }

    const actualCodeHash = computeCodeHash(rawCodeText);
    const expectedCodeHash = parsed.codeHash;
    const handshakeValid = Boolean(expectedCodeHash && expectedCodeHash === actualCodeHash);
    const handshakeError = handshakeValid
        ? undefined
        : expectedCodeHash
            ? `Code hash handshake mismatch for "${parsed.codeFile}" (expected ${expectedCodeHash}, got ${actualCodeHash}). File was edited outside Slate; re-verify or run "slate sync-hashes".`
            : `Missing "codeHash" contract handshake in node JSON for paired file "${parsed.codeFile}".`;

    const lang = tryNormalizeLanguage(parsed.language ?? defaultLanguage) ?? 'python';
    const { imports: extractedImports, bodyLines } = extractTopLevelImportsFromCode(rawCodeText, lang, parsed.kind);
    const mergedImports = [...parsed.imports];
    for (const imp of extractedImports) {
        if (!mergedImports.includes(imp)) mergedImports.push(imp);
    }

    const verification = parsed.verification
        ? (!handshakeValid
            ? { ...parsed.verification, state: 'stale' as const }
            : parsed.verification)
        : undefined;

    return {
        node: {
            ...parsed,
            imports: mergedImports,
            code: bodyLines,
            ...(verification ? { verification } : {}),
        },
        isPaired: true,
        codeFile: parsed.codeFile,
        expectedCodeHash,
        actualCodeHash,
        handshakeValid,
        handshakeError,
    };
}

export interface SerializedPairedNode {
    codeFile: string;
    codeHash: string;
    codeRelPath: string;
    jsonRelPath: string;
    codeText: string;
    jsonText: string;
}

/**
 * Serialize a `SlateNode` into canonical 1:1 paired files (`<id>.<ext>` + `<id>.json`)
 * with a freshly sealed `codeHash` SHA-256 handshake.
 */
export function serializePairedNode(
    node: SlateNode,
    nodeId: string,
    defaultLanguage: string = DEFAULT_NODE_LANGUAGE,
): SerializedPairedNode {
    const safeId = assertSafeNodeId(nodeId);
    const codeFile = node.codeFile
        ? assertSafeCodeFileName(node.codeFile)
        : pairedCodeFileName(safeId, node.language, defaultLanguage);
    const normalizedCode = codeText(node);
    const codeHash = computeCodeHash(normalizedCode);
    const sealedNode: SlateNode = {
        ...node,
        codeFile,
        codeHash,
    };
    return {
        codeFile,
        codeHash,
        codeRelPath: pairedCodeRelPath(safeId, codeFile),
        jsonRelPath: pathForNodeId(safeId),
        codeText: normalizedCode,
        jsonText: serializeNode(sealedNode, { paired: true }),
    };
}

async function assertSafePairedWriteTarget(realRoot: string, targetPath: string): Promise<void> {
    await assertPathInsideRealDir(realRoot, targetPath, false);
    try {
        const stat = await fsp.lstat(targetPath);
        if (stat.isSymbolicLink()) {
            throw new Error(`Refusing to write through symlinked node file "${path.relative(realRoot, targetPath)}".`);
        }
    } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
}

async function assertSafePairedReadTarget(realRoot: string, targetPath: string): Promise<void> {
    const stat = await fsp.lstat(targetPath);
    if (stat.isSymbolicLink()) {
        throw new Error(`Refusing to read through symlinked node file "${path.relative(realRoot, targetPath)}".`);
    }
    const realTarget = await fsp.realpath(targetPath);
    const rel = path.relative(realRoot, realTarget);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error(`Path traversal rejected: "${path.relative(realRoot, targetPath)}" escapes workspace root.`);
    }
}

function assertSafePairedReadTargetSync(realRoot: string, targetPath: string): void {
    const stat = fs.lstatSync(targetPath);
    if (stat.isSymbolicLink()) {
        throw new Error(`Refusing to read through symlinked node file "${path.relative(realRoot, targetPath)}".`);
    }
    const realTarget = fs.realpathSync(targetPath);
    const rel = path.relative(realRoot, realTarget);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error(`Path traversal rejected: "${path.relative(realRoot, targetPath)}" escapes workspace root.`);
    }
}

const pairedWriteQueues = new Map<string, Promise<void>>();

async function serializePairedWrite<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = pairedWriteQueues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>(resolve => { release = resolve; });
    const tail = prev.then(() => next);
    pairedWriteQueues.set(key, tail);
    await prev;
    try {
        return await fn();
    } finally {
        release();
        if (pairedWriteQueues.get(key) === tail) {
            pairedWriteQueues.delete(key);
        }
    }
}

/** Write a node as canonical paired `<id>.<ext>` + `<id>.json` safely inside the real workspace root. */
export async function writePairedNodeToDisk(
    workspaceRoot: string,
    nodeId: string,
    node: SlateNode,
    defaultLanguage: string = DEFAULT_NODE_LANGUAGE,
): Promise<SerializedPairedNode> {
    const serialized = serializePairedNode(node, nodeId, defaultLanguage);
    const realRoot = await fsp.realpath(path.resolve(workspaceRoot));
    const rawQueueKey = `${realRoot}\0${assertSafeNodeId(nodeId)}`;
    const queueKey = process.platform === 'win32' ? rawQueueKey.toLowerCase() : rawQueueKey;
    return serializePairedWrite(queueKey, async () => {
        const absCode = path.join(realRoot, ...serialized.codeRelPath.split('/'));
        const absJson = path.join(realRoot, ...serialized.jsonRelPath.split('/'));
        await assertSafePairedWriteTarget(realRoot, absCode);
        await assertSafePairedWriteTarget(realRoot, absJson);
        await fsp.mkdir(path.dirname(absJson), { recursive: true });
        await assertSafePairedWriteTarget(realRoot, absCode);
        await assertSafePairedWriteTarget(realRoot, absJson);

        let previousCode: string | null = null;
        try {
            previousCode = await readFileWithRetry(absCode);
        } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
        }

        await writeFileAtomic(absCode, serialized.codeText);
        try {
            await writeFileAtomic(absJson, serialized.jsonText);
        } catch (jsonErr) {
            // Best-effort rollback so `<id>.<ext>` never diverges from `<id>.json` codeHash on disk.
            if (previousCode !== null) {
                await writeFileAtomic(absCode, previousCode).catch(() => {});
            } else {
                await fsp.unlink(absCode).catch(() => {});
            }
            throw jsonErr;
        }
        return serialized;
    });
}

/** Synchronously load & hydrate a node (paired or legacy inline) from disk. */
export function readNodeFromDiskSync(
    workspaceRoot: string,
    nodeId: string,
    defaultLanguage: string = DEFAULT_NODE_LANGUAGE,
): HydratedNodeResult {
    const realRoot = fs.realpathSync(path.resolve(workspaceRoot));
    const jsonRel = pathForNodeId(nodeId);
    const absJson = path.join(realRoot, ...jsonRel.split('/'));
    assertSafePairedReadTargetSync(realRoot, absJson);
    const parsed = parseNode(fs.readFileSync(absJson, 'utf8'));
    if (!parsed.codeFile) {
        return hydratePairedNode(parsed, undefined, defaultLanguage);
    }
    const codeRel = pairedCodeRelPath(nodeId, parsed.codeFile);
    const absCode = path.join(realRoot, ...codeRel.split('/'));
    let rawCode: string | undefined;
    try {
        assertSafePairedReadTargetSync(realRoot, absCode);
        rawCode = fs.readFileSync(absCode, 'utf8');
    } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
    return hydratePairedNode(parsed, rawCode, defaultLanguage);
}

/** Asynchronously load & hydrate a node (paired or legacy inline) from disk. */
export async function readNodeFromDisk(
    workspaceRoot: string,
    nodeId: string,
    defaultLanguage: string = DEFAULT_NODE_LANGUAGE,
): Promise<HydratedNodeResult> {
    const realRoot = await fsp.realpath(path.resolve(workspaceRoot));
    const jsonRel = pathForNodeId(nodeId);
    const absJson = path.join(realRoot, ...jsonRel.split('/'));
    await assertSafePairedReadTarget(realRoot, absJson);
    const parsed = parseNode(await readFileWithRetry(absJson));
    if (!parsed.codeFile) {
        return hydratePairedNode(parsed, undefined, defaultLanguage);
    }
    const codeRel = pairedCodeRelPath(nodeId, parsed.codeFile);
    const absCode = path.join(realRoot, ...codeRel.split('/'));
    let rawCode: string | undefined;
    try {
        await assertSafePairedReadTarget(realRoot, absCode);
        rawCode = await readFileWithRetry(absCode);
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    return hydratePairedNode(parsed, rawCode, defaultLanguage);
}

function walkFilesSync(dir: string, prefix = ''): string[] {
    if (!fs.existsSync(dir)) return [];
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue;
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) out.push(...walkFilesSync(path.join(dir, entry.name), rel));
        else if (entry.isFile()) out.push(rel);
    }
    return out.sort();
}

/** Find any source files under `slate/nodes/` that lack a corresponding paired `.json` file. */
export function findOrphanNodeSourceFilesSync(workspaceRoot: string): string[] {
    const nodesDir = path.join(workspaceRoot, ...NODES_DIR.split('/'));
    const allFiles = walkFilesSync(nodesDir);
    const jsonRelSet = new Set(allFiles.filter(f => f.endsWith('.json')));
    const claimedCodeFiles = new Set<string>();

    for (const jsonRel of jsonRelSet) {
        const nodeId = jsonRel.slice(0, -'.json'.length);
        try {
            const parsed = parseNode(fs.readFileSync(path.join(nodesDir, jsonRel), 'utf8'));
            if (parsed.codeFile) {
                const folder = nodeId.includes('/') ? nodeId.slice(0, nodeId.lastIndexOf('/')) : '';
                claimedCodeFiles.add(folder ? `${folder}/${parsed.codeFile}` : parsed.codeFile);
            }
        } catch {
            // Schema errors are reported separately
        }
    }

    const orphans: string[] = [];
    for (const rel of allFiles) {
        if (rel.endsWith('.json')) continue;
        const ext = path.posix.extname(rel).toLowerCase();
        if (!PAIRED_SOURCE_EXTENSIONS.has(ext)) continue;
        if (!claimedCodeFiles.has(rel)) {
            orphans.push(`${NODES_DIR}/${rel}`);
        }
    }
    return orphans.sort();
}

export interface NodeMigrationResult {
    ok: boolean;
    dryRun: boolean;
    migrated: string[];
    alreadyPaired: string[];
    errors: string[];
}

/**
 * Forced migration: convert every legacy inline `"code": [...]` node in `slate/nodes/`
 * to canonical 1:1 paired `<id>.<ext>` + `<id>.json` with a sealed `codeHash` handshake.
 */
export async function migrateWorkspaceNodesToPaired(
    workspaceRoot: string,
    options?: { dryRun?: boolean },
): Promise<NodeMigrationResult> {
    const dryRun = options?.dryRun === true;
    const migrated: string[] = [];
    const alreadyPaired: string[] = [];
    const errors: string[] = [];

    const configPath = path.join(workspaceRoot, ...CONFIG_PATH.split('/'));
    let defaultLanguage: string = DEFAULT_NODE_LANGUAGE;
    if (fs.existsSync(configPath)) {
        try {
            defaultLanguage = parseConfig(await fsp.readFile(configPath, 'utf8')).language;
        } catch (err) {
            errors.push(`Invalid ${CONFIG_PATH}: ${err instanceof Error ? err.message : String(err)}`);
            return { ok: false, dryRun, migrated, alreadyPaired, errors };
        }
    }

    const nodesDir = path.join(workspaceRoot, ...NODES_DIR.split('/'));
    const jsonFiles = walkFilesSync(nodesDir).filter(f => f.endsWith('.json'));
    for (const relJson of jsonFiles) {
        const fullRel = `${NODES_DIR}/${relJson}`;
        const nodeId = nodeIdForPath(fullRel);
        if (!nodeId) continue;
        try {
            const absJson = path.join(nodesDir, relJson);
            const rawText = await fsp.readFile(absJson, 'utf8');
            const parsed = parseNode(rawText);
            const rawObj = JSON.parse(rawText) as Record<string, unknown>;
            const hasInlineCode = Object.prototype.hasOwnProperty.call(rawObj, 'code');
            if (parsed.codeFile && parsed.codeHash && !hasInlineCode) {
                alreadyPaired.push(nodeId);
                continue;
            }
            if (parsed.codeFile && !hasInlineCode) {
                // Paired node missing codeHash: load existing paired source instead of overwriting with [].
                const hydrated = await readNodeFromDisk(workspaceRoot, nodeId, defaultLanguage);
                if (hydrated.handshakeError?.startsWith('Missing paired source file')) {
                    errors.push(`${fullRel}: ${hydrated.handshakeError}`);
                    continue;
                }
                if (!dryRun) {
                    const realRoot = await fsp.realpath(path.resolve(workspaceRoot));
                    await assertSafePairedWriteTarget(realRoot, absJson);
                    const repaired: SlateNode = {
                        ...parsed,
                        codeHash: hydrated.actualCodeHash,
                        ...(parsed.verification ? { verification: { ...parsed.verification, state: 'stale' } } : {}),
                    };
                    await writeFileAtomic(absJson, serializeNode(repaired, { paired: true }));
                }
                migrated.push(nodeId);
                continue;
            }
            const planned = serializePairedNode(parsed, nodeId, defaultLanguage);
            const absPlannedCode = path.join(workspaceRoot, ...planned.codeRelPath.split('/'));
            if (fs.existsSync(absPlannedCode)) {
                const stat = await fsp.lstat(absPlannedCode);
                if (stat.isSymbolicLink()) {
                    errors.push(`${fullRel}: refusing to migrate into symlinked file "${planned.codeRelPath}".`);
                    continue;
                }
                const existingCode = await fsp.readFile(absPlannedCode, 'utf8');
                if (computeCodeHash(existingCode) !== planned.codeHash) {
                    errors.push(`${fullRel}: conflicting existing source file "${planned.codeRelPath}" differs from inline code; resolve manually before migrating.`);
                    continue;
                }
            }
            if (!dryRun) {
                await writePairedNodeToDisk(workspaceRoot, nodeId, parsed, defaultLanguage);
            }
            migrated.push(nodeId);
        } catch (err) {
            errors.push(`${fullRel}: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    return {
        ok: errors.length === 0,
        dryRun,
        migrated: migrated.sort(),
        alreadyPaired: alreadyPaired.sort(),
        errors,
    };
}

export interface SyncHashesResult {
    ok: boolean;
    dryRun: boolean;
    synced: string[];
    upToDate: string[];
    errors: string[];
}

/**
 * Re-seal `codeHash` in `<id>.json` after intentional out-of-band edits to `<id>.<ext>`,
 * marking `verification.state = 'stale'` so stale test badges are never trusted.
 */
export async function syncWorkspaceCodeHashes(
    workspaceRoot: string,
    options?: { nodeIds?: string[]; dryRun?: boolean },
): Promise<SyncHashesResult> {
    const dryRun = options?.dryRun === true;
    const filter = options?.nodeIds?.length ? new Set(options.nodeIds.map(assertSafeNodeId)) : null;
    const synced: string[] = [];
    const upToDate: string[] = [];
    const errors: string[] = [];

    const configPath = path.join(workspaceRoot, ...CONFIG_PATH.split('/'));
    let defaultLanguage: string = DEFAULT_NODE_LANGUAGE;
    if (fs.existsSync(configPath)) {
        try {
            defaultLanguage = parseConfig(await fsp.readFile(configPath, 'utf8')).language;
        } catch (err) {
            errors.push(`Invalid ${CONFIG_PATH}: ${err instanceof Error ? err.message : String(err)}`);
            return { ok: false, dryRun, synced, upToDate, errors };
        }
    }

    const nodesDir = path.join(workspaceRoot, ...NODES_DIR.split('/'));
    const jsonFiles = walkFilesSync(nodesDir).filter(f => f.endsWith('.json'));
    for (const relJson of jsonFiles) {
        const nodeId = nodeIdForPath(`${NODES_DIR}/${relJson}`);
        if (!nodeId || (filter && !filter.has(nodeId))) continue;
        try {
            const hydrated = await readNodeFromDisk(workspaceRoot, nodeId, defaultLanguage);
            if (!hydrated.isPaired) {
                if (!dryRun) {
                    await writePairedNodeToDisk(workspaceRoot, nodeId, hydrated.node, defaultLanguage);
                }
                synced.push(nodeId);
                continue;
            }
            if (!hydrated.codeFile || hydrated.handshakeError?.startsWith('Missing paired source file')) {
                errors.push(`${nodeId}: ${hydrated.handshakeError}`);
                continue;
            }
            if (hydrated.handshakeValid) {
                upToDate.push(nodeId);
                continue;
            }
            if (!dryRun) {
                const realRoot = await fsp.realpath(path.resolve(workspaceRoot));
                const absJson = path.join(realRoot, ...pathForNodeId(nodeId).split('/'));
                await assertSafePairedWriteTarget(realRoot, absJson);
                const parsed = parseNode(await fsp.readFile(absJson, 'utf8'));
                const updated: SlateNode = {
                    ...parsed,
                    codeHash: hydrated.actualCodeHash,
                    ...(parsed.verification ? { verification: { ...parsed.verification, state: 'stale' } } : {}),
                };
                await writeFileAtomic(absJson, serializeNode(updated, { paired: true }));
            }
            synced.push(nodeId);
        } catch (err) {
            errors.push(`${nodeId}: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    return {
        ok: errors.length === 0,
        dryRun,
        synced: synced.sort(),
        upToDate: upToDate.sort(),
        errors,
    };
}
