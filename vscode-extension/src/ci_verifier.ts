import Ajv, { type ValidateFunction } from 'ajv';
import * as fs from 'fs';
import * as path from 'path';

import { formatCompiledFiles } from './compile_formatter';
import { EMBEDDED_FLOW_SCHEMA, EMBEDDED_NODE_SCHEMA } from './contract_schemas';
import { canEmitFlowNamedTuple, flowResultClassName, parseFlow, unitSignature, type CallableSignature } from './flow';
import { isScratchpadOverride } from './generated/scratchpad_core';
import type { ParsedUnit, SlateFlow } from './harness_protocol';
import { compileProjectForLanguage, getLanguageAdapter, tryGetLanguageAdapter, type LanguageAdapter } from './language_adapter';
import {
    computeContentHash,
    getUserCacheStorageDir,
    IncrementalWorkspaceCache,
    SLATE_CACHE_LOGIC_VERSION,
} from './incremental_cache';
import {
    computeCodeHash,
    findOrphanNodeSourceFilesSync,
    hydratePairedNode,
    pairedCodeRelPath,
    readNodeFromDiskSync,
} from './node_storage';
import { DEFAULT_NODE_LANGUAGE, parseConfig, parseNode, type SlateCiConfig, type SlateConfig, type SlateNode } from './slate_folder';

export interface ResolvedCiConfig {
    srcRoots: string[];
    testRoots: string[];
    requireTests: boolean;
    allowLibraryInOutDir: boolean;
}

export interface CiVerifyOptions {
    srcRoots?: string[];
    testRoots?: string[];
    requireTests?: boolean;
    allowLibraryInOutDir?: boolean;
    strictNoOverrides?: boolean;
    isTrusted?: boolean;
    cache?: IncrementalWorkspaceCache;
    dirtyBuffers?: ReadonlyMap<string, string>;
}

export interface SchemaCheckResult {
    valid: boolean;
    errors: string[];
}

export interface AstCheckResult {
    valid: boolean;
    errors: string[];
    warnings: string[];
    unit: ParsedUnit | null;
}

export interface LibraryReadResult {
    documents: Array<{ path: string; units: ParsedUnit[]; valid: boolean }>;
    libraryFiles: Set<string>;
    libraryUnits: Set<string>;
}

export interface ParityCheckResult {
    valid: boolean;
    errors: string[];
    documentedUnits: string[];
    scannedFiles: string[];
    srcRoots: string[];
}

export interface DriftCheckResult {
    valid: boolean;
    errors: string[];
    warnings: string[];
    filesChecked: string[];
    skippedLibraryFiles: string[];
}

export interface TestPillarResult {
    valid: boolean;
    errors: string[];
    warnings: string[];
    testRoots: string[];
    requireTests: boolean;
    testFilesScanned: string[];
    coveredNodes: string[];
    missingNodes: string[];
    coveredFlows?: string[];
    missingFlows?: string[];
    unmappedTestFiles: string[];
}

export interface CiPillarStatus {
    valid: boolean;
    errors: string[];
    warnings?: string[];
}

export interface CiVerificationReport {
    valid: boolean;
    projectDir: string;
    config: ResolvedCiConfig;
    pillars: {
        schema: CiPillarStatus;
        stub: CiPillarStatus;
        code: CiPillarStatus & {
            parityFilesChecked: string[];
            driftFilesChecked: string[];
            skippedLibraryFiles?: string[];
        };
        test: TestPillarResult;
    };
    errors: string[];
    warnings: string[];
    stats: {
        nodesCount: number;
        flowsCount: number;
        atomicNodesCount: number;
        scratchpadOverridesCount?: number;
        parityFilesChecked: number;
        driftFilesChecked: number;
        testFilesScanned: number;
        coveredNodesCount: number;
        missingTestsCount: number;
    };
    scratchpadOverrides?: string[];
}

let cachedValidators: {
    validateNodeAjv: ValidateFunction;
    validateFlowAjv: ValidateFunction;
} | null = null;

function loadSchemaObject(filename: string, fallback: unknown): unknown {
    const candidates = [
        path.resolve(__dirname, '..', '..', 'contracts', filename),
        path.resolve(__dirname, '..', 'contracts', filename),
        path.resolve(__dirname, '..', '..', '..', 'contracts', filename),
    ];
    for (const candidate of candidates) {
        try {
            if (fs.existsSync(candidate)) {
                return JSON.parse(fs.readFileSync(candidate, 'utf8'));
            }
        } catch {
            // Fall back to embedded schema
        }
    }
    return fallback;
}

function getValidators(): { validateNodeAjv: ValidateFunction; validateFlowAjv: ValidateFunction } {
    if (cachedValidators) return cachedValidators;
    const ajv = new Ajv({ allErrors: true, allowUnionTypes: true });
    const nodeSchema = loadSchemaObject('slate-node.schema.json', EMBEDDED_NODE_SCHEMA);
    const flowSchema = loadSchemaObject('slate-flow.schema.json', EMBEDDED_FLOW_SCHEMA);
    cachedValidators = {
        validateNodeAjv: ajv.compile(nodeSchema as Record<string, unknown>),
        validateFlowAjv: ajv.compile(flowSchema as Record<string, unknown>),
    };
    return cachedValidators;
}

function normalizeRelativeRoot(raw: string, label: string): string {
    if (typeof raw !== 'string' || /[\0\r\n]/.test(raw)) {
        throw new Error(`${label} entries must be relative paths without control characters.`);
    }
    const norm = raw.trim().replace(/\\/g, '/').replace(/\/+$/, '');
    if (!norm) {
        throw new Error(`${label} entries must be non-empty relative paths.`);
    }
    if (norm.startsWith('/') || /^[A-Za-z]:/.test(norm)) {
        throw new Error(`Unsafe ${label} path "${raw}": must be relative to the project root.`);
    }
    if (norm.split('/').some(seg => seg === '..' || seg === '.')) {
        throw new Error(`Unsafe ${label} path "${raw}": "." and ".." segments are rejected.`);
    }
    return norm;
}

function normalizeRootArray(roots: readonly string[] | undefined, label: string): string[] | undefined {
    if (roots === undefined) return undefined;
    if (!Array.isArray(roots)) {
        throw new Error(`${label} must be an array of relative path strings.`);
    }
    const out: string[] = [];
    const seen = new Set<string>();
    for (const entry of roots) {
        const norm = normalizeRelativeRoot(entry, label);
        if (!seen.has(norm)) {
            seen.add(norm);
            out.push(norm);
        }
    }
    return out;
}

/**
 * Resolves effective CI roots and strictness from `slate.json` `ci` config plus optional CLI/MCP overrides.
 */
export function resolveCiConfig(config?: SlateConfig | null, overrides?: Partial<SlateCiConfig>): ResolvedCiConfig {
    const defaultSrc = normalizeRelativeRoot(config?.compile?.outDir ?? 'src', 'compile.outDir');
    const overrideSrc = normalizeRootArray(overrides?.srcRoots, 'srcRoots');
    const configSrc = normalizeRootArray(config?.ci?.srcRoots, 'slate.json ci.srcRoots');
    const srcRoots = overrideSrc && overrideSrc.length > 0
        ? overrideSrc
        : (configSrc && configSrc.length > 0 ? configSrc : [defaultSrc]);

    const overrideTests = normalizeRootArray(overrides?.testRoots, 'testRoots');
    const configTests = normalizeRootArray(config?.ci?.testRoots, 'slate.json ci.testRoots');
    const testRoots = overrideTests && overrideTests.length > 0
        ? overrideTests
        : (configTests && configTests.length > 0 ? configTests : ['tests', 'test']);

    const requireTests = typeof overrides?.requireTests === 'boolean'
        ? overrides.requireTests
        : (config?.ci?.requireTests === true);

    const allowLibraryInOutDir = typeof overrides?.allowLibraryInOutDir === 'boolean'
        ? overrides.allowLibraryInOutDir
        : (config?.ci?.allowLibraryInOutDir === true);

    return { srcRoots, testRoots, requireTests, allowLibraryInOutDir };
}

/** Validate a node object against `contracts/slate-node.schema.json` using Ajv plus whitespace/JPL-60 checks. */
export function validateNodeSchema(data: unknown, sourceLabel = '<node>'): SchemaCheckResult {
    const errors: string[] = [];
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return { valid: false, errors: [`${sourceLabel}: must be a JSON object`] };
    }
    const record = data as Record<string, unknown>;
    const { validateNodeAjv } = getValidators();
    const valid = validateNodeAjv(record);
    if (!valid && validateNodeAjv.errors) {
        for (const err of validateNodeAjv.errors) {
            const missingProp = typeof (err.params as { missingProperty?: unknown })?.missingProperty === 'string'
                ? `/${(err.params as { missingProperty: string }).missingProperty}`
                : '';
            const loc = err.instancePath ? err.instancePath : missingProp;
            errors.push(`${sourceLabel}: ${loc} ${err.message}`.trim());
        }
    }

    if (typeof record.intent === 'string' && record.intent.trim().length === 0) {
        errors.push(`${sourceLabel}: "intent" is required and must be a non-empty string`);
    }
    if (typeof record.contract === 'string' && record.contract.trim().length === 0) {
        errors.push(`${sourceLabel}: "contract" is required documentation and must be a non-empty string`);
    }
    const isExemptLineLimit = record.kind === 'class' || record.kind === 'prelude' || record.kind === 'epilogue' || record.kind === 'type';
    if (!isExemptLineLimit && Array.isArray(record.code)) {
        const flatLines = record.code.flatMap(line => (typeof line === 'string' ? line.split(/\r?\n/) : [line]));
        if (flatLines.length > 60) {
            errors.push(`${sourceLabel}: code exceeds JPL-60 limit of 60 lines (${flatLines.length} lines > 60)`);
        }
    }

    return { valid: errors.length === 0, errors };
}

/** Validate a flow object against `contracts/slate-flow.schema.json` using Ajv. */
export function validateFlowSchema(data: unknown, sourceLabel = '<flow>'): SchemaCheckResult {
    const errors: string[] = [];
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return { valid: false, errors: [`${sourceLabel}: must be a JSON object`] };
    }
    const { validateFlowAjv } = getValidators();
    const valid = validateFlowAjv(data);
    if (!valid && validateFlowAjv.errors) {
        for (const err of validateFlowAjv.errors) {
            const missingProp = typeof (err.params as { missingProperty?: unknown })?.missingProperty === 'string'
                ? `/${(err.params as { missingProperty: string }).missingProperty}`
                : '';
            const loc = err.instancePath ? err.instancePath : missingProp;
            errors.push(`${sourceLabel}: ${loc} ${err.message}`.trim());
        }
    }

    return { valid: errors.length === 0, errors };
}

/** Validate node AST via the resolved LanguageAdapter: strict typing, JPL-60, and single definition match. */
function resolveAdapterOrDefault(rawLang?: string): LanguageAdapter {
    return (rawLang ? tryGetLanguageAdapter(rawLang) : null) ?? getLanguageAdapter(DEFAULT_NODE_LANGUAGE);
}

/** Validate an individual Slate node AST against its language adapter. */
export function validateNodeAst(
    node: Partial<SlateNode> & { name?: string; kind?: string; code?: unknown[]; language?: string },
    relativePath = '<node>',
    defaultLanguage?: string,
): AstCheckResult {
    const rawLang = node.language ?? defaultLanguage ?? DEFAULT_NODE_LANGUAGE;
    const adapter = tryGetLanguageAdapter(rawLang);
    if (!adapter) {
        return {
            valid: false,
            errors: [`${relativePath}: Unsupported language "${rawLang}".`],
            warnings: [],
            unit: null,
        };
    }
    return adapter.validateNodeAst(node, relativePath);
}

/** Read and index all library documents and files declared in `config.library`. */
export function readProjectLibrary(projectDir: string, config: SlateConfig): LibraryReadResult {
    const documents: Array<{ path: string; units: ParsedUnit[]; valid: boolean }> = [];
    const libraryFiles = new Set<string>();
    const libraryUnits = new Set<string>();
    const adapter = resolveAdapterOrDefault(config.language);
    const realRoot = fs.existsSync(projectDir) ? fs.realpathSync(path.resolve(projectDir)) : path.resolve(projectDir);

    function visit(relativePath: string): void {
        const cleaned = relativePath.replace(/\\/g, '/').trim();
        if (!cleaned || path.isAbsolute(cleaned) || /^[A-Za-z]:/.test(cleaned) || cleaned.split('/').includes('..')) {
            return;
        }
        const fullPath = path.resolve(realRoot, cleaned);
        const lexRel = path.relative(realRoot, fullPath);
        if (lexRel.startsWith('..') || path.isAbsolute(lexRel)) return;
        if (!fs.existsSync(fullPath)) return;
        let lstat: fs.Stats;
        try {
            lstat = fs.lstatSync(fullPath);
        } catch {
            return;
        }
        if (lstat.isSymbolicLink()) return;
        const realFull = fs.realpathSync(fullPath);
        const realRel = path.relative(realRoot, realFull);
        if (realRel.startsWith('..') || path.isAbsolute(realRel)) return;
        if (lstat.isDirectory()) {
            for (const entry of fs.readdirSync(realFull, { withFileTypes: true })) {
                if (entry.isSymbolicLink() || entry.name.startsWith('.') || entry.name === '__pycache__' || entry.name === 'node_modules') continue;
                const childRel = `${cleaned.replace(/\/+$/, '')}/${entry.name}`;
                if (entry.isDirectory() || (entry.isFile() && adapter.isSupportedSourceFile(entry.name))) {
                    visit(childRel);
                }
            }
            return;
        }
        if (!adapter.isSupportedSourceFile(cleaned)) return;
        const normalizedRel = path.normalize(cleaned).replace(/\\/g, '/');
        libraryFiles.add(normalizedRel);
        const text = fs.readFileSync(realFull, 'utf8');
        const parsed = adapter.parseModule(text, cleaned);
        documents.push({
            path: normalizedRel,
            units: parsed.units,
            valid: parsed.valid,
        });
        for (const unit of parsed.units) {
            libraryUnits.add(unit.name);
        }
    }

    for (const entry of config.library ?? []) {
        visit(entry.replace(/\\/g, '/'));
    }

    return { documents, libraryFiles, libraryUnits };
}

function listJsonFiles(dir: string): string[] {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { recursive: true })
        .map(String)
        .filter(name => name.endsWith('.json'))
        .map(name => name.replace(/\\/g, '/'))
        .sort();
}

const SKIP_PARITY_DIRS = new Set(['tests', 'test', 'vendor', '__pycache__', '.venv', 'venv', 'env', 'node_modules', '.git', 'slate', '.slate']);

/**
 * Scan configured `srcRoots` (not the whole repo) to ensure 100% of defined functions
 * originate from and map to a documented `slate/nodes/`, `slate/flows/`, or `slate.json` library unit.
 */
export function checkProjectParity(projectDir: string, options?: { srcRoots?: string[] }): ParityCheckResult {
    const errors: string[] = [];
    const configPath = path.join(projectDir, 'slate', 'slate.json');
    if (!fs.existsSync(configPath)) {
        return { valid: true, errors: [], documentedUnits: [], scannedFiles: [], srcRoots: [] };
    }

    const config = parseConfig(fs.readFileSync(configPath, 'utf8'));
    const resolvedCi = resolveCiConfig(config, options?.srcRoots ? { srcRoots: options.srcRoots } : undefined);
    const projectAdapter = resolveAdapterOrDefault(config.language);
    const nodesDir = path.join(projectDir, 'slate', 'nodes');
    const flowsDir = path.join(projectDir, 'slate', 'flows');
    const documentedUnits = new Set<string>();
    const parsedNodes = new Map<string, SlateNode>();
    const classFrameMethods = new Map<string, Set<string>>();

    for (const file of listJsonFiles(nodesDir)) {
        try {
            const nodeId = file.slice(0, -'.json'.length);
            const node = readNodeFromDiskSync(projectDir, nodeId, config.language).node;
            parsedNodes.set(nodeId, node);
            if (!node.classOwner) {
                documentedUnits.add(node.name);
                documentedUnits.add(nodeId);
            }
            if (node.kind === 'class' && !classFrameMethods.has(node.name)) {
                classFrameMethods.set(node.name, new Set<string>());
            }
        } catch {
            // Node parse errors reported by schema/AST pillars
        }
    }
    for (const [, node] of parsedNodes) {
        if (!node.classOwner) continue;
        const ownerNode = parsedNodes.get(node.classOwner);
        if (ownerNode?.kind === 'class') {
            const methods = classFrameMethods.get(ownerNode.name) ?? new Set<string>();
            methods.add(node.name);
            classFrameMethods.set(ownerNode.name, methods);
        }
    }

    const reservedFlowResultNames = new Map<string, Set<string>>();
    const addReserved = (folder: string, name: string) => {
        let set = reservedFlowResultNames.get(folder);
        if (!set) {
            set = new Set<string>();
            reservedFlowResultNames.set(folder, set);
        }
        set.add(name);
    };
    const extractImportBindings = (impLine: string): string[] => {
        const trimmed = impLine.trim();
        const fromMatch = trimmed.match(/^from\s+\S+\s+import\s+(.+)$/);
        if (fromMatch && fromMatch[1].trim() !== '*') {
            return fromMatch[1].split(',').map(part => {
                const asMatch = part.trim().match(/^(?:[A-Za-z_][A-Za-z0-9_]*)\s+as\s+([A-Za-z_][A-Za-z0-9_]*)$/);
                return asMatch ? asMatch[1] : part.trim();
            }).filter(name => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name));
        }
        const impMatch = trimmed.match(/^import\s+(.+)$/);
        if (impMatch) {
            return impMatch[1].split(',').map(part => {
                const asMatch = part.trim().match(/^\S+\s+as\s+([A-Za-z_][A-Za-z0-9_]*)$/);
                return asMatch ? asMatch[1] : part.trim().split('.')[0];
            }).filter(name => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name));
        }
        return [];
    };
    for (const [nodeId, node] of parsedNodes) {
        const folder = nodeId.includes('/') ? nodeId.slice(0, nodeId.lastIndexOf('/')) : '';
        if (node.kind === 'prelude') {
            for (const line of node.code) {
                for (const b of extractImportBindings(line)) addReserved(folder, b);
                const m = line.match(/^(?:(?:async\s+)?def|class)\s+([A-Za-z_][A-Za-z0-9_]*)\b|^([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=]+)?=/);
                const binding = m?.[1] ?? m?.[2];
                if (binding) addReserved(folder, binding);
            }
        } else if (!node.classOwner) {
            addReserved(folder, node.name);
        }
    }
    for (const file of listJsonFiles(flowsDir)) {
        try {
            const flow = parseFlow(fs.readFileSync(path.join(flowsDir, file), 'utf8'));
            const flowId = file.slice(0, -'.json'.length);
            documentedUnits.add(flow.name);
            documentedUnits.add(flowId);
            if (canEmitFlowNamedTuple(flow)) {
                const folder = flowId.includes('/') ? flowId.slice(0, flowId.lastIndexOf('/')) : '';
                const folderSet = new Set<string>(reservedFlowResultNames.get(folder) ?? []);
                folderSet.add(flow.name);
                for (const input of flow.inputs) folderSet.add(input.name);
                for (const inst of flow.instances) {
                    if (!inst.node) continue;
                    const targetNode = parsedNodes.get(inst.node);
                    for (const imp of targetNode?.imports ?? []) {
                        for (const b of extractImportBindings(imp)) folderSet.add(b);
                    }
                }
                const resultClass = flowResultClassName(flow.name, folderSet);
                addReserved(folder, resultClass);
                addReserved(folder, flow.name);
                documentedUnits.add(resultClass);
            }
        } catch {
            // Flow parse errors reported by schema pillar
        }
    }

    const { libraryFiles, libraryUnits } = readProjectLibrary(projectDir, config);
    for (const unitName of libraryUnits) {
        documentedUnits.add(unitName);
    }

    const scannedFiles: string[] = [];
    const seenFiles = new Set<string>();

    function collectSourceFiles(dir: string, relativeTo: string): void {
        if (!fs.existsSync(dir)) return;
        const stat = fs.statSync(dir);
        if (stat.isFile()) {
            const normalizedRel = path.normalize(relativeTo).replace(/\\/g, '/');
            if (!projectAdapter.isTestFile(path.basename(normalizedRel), false)
                && !libraryFiles.has(normalizedRel)
                && !seenFiles.has(normalizedRel)) {
                seenFiles.add(normalizedRel);
                scannedFiles.push(normalizedRel);
            }
            return;
        }
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const entryRel = relativeTo ? `${relativeTo}/${entry.name}` : entry.name;
            const normalizedRel = path.normalize(entryRel).replace(/\\/g, '/');
            if (entry.isDirectory()) {
                if (SKIP_PARITY_DIRS.has(entry.name)) continue;
                collectSourceFiles(path.join(dir, entry.name), entryRel);
            } else if (entry.isFile() && projectAdapter.isSupportedSourceFile(entry.name)) {
                if (projectAdapter.isTestFile(entry.name, false)) continue;
                if (libraryFiles.has(normalizedRel)) continue;
                if (!seenFiles.has(normalizedRel)) {
                    seenFiles.add(normalizedRel);
                    scannedFiles.push(normalizedRel);
                }
            }
        }
    }

    const shouldScan = Boolean(config.compile || config.ci?.srcRoots || (options?.srcRoots && options.srcRoots.length > 0));
    if (shouldScan) {
        for (const rootRel of resolvedCi.srcRoots) {
            collectSourceFiles(path.resolve(projectDir, rootRel), rootRel);
        }
    }

    for (const relativePath of scannedFiles.sort()) {
        const fullPath = path.resolve(projectDir, relativePath);
        const content = fs.readFileSync(fullPath, 'utf8');
        const parsed = projectAdapter.parseModule(content, relativePath);
        if (!parsed.valid) continue;

        for (const unit of parsed.units) {
            if (unit.parentId === null && unit.kind === 'function') {
                if (!documentedUnits.has(unit.name)) {
                    errors.push(
                        `[ROGUE_FUNCTION] Undocumented function "${unit.name}" found at ${relativePath}:${unit.ranges.name.start.line + 1}. Every defined function must originate from and map to a documented slate/nodes/ or slate/flows/ unit.`,
                    );
                }
            } else if (unit.parentId === null && unit.kind === 'class') {
                const isTypeDecl = Boolean(unit.signature?.startsWith('interface ') || unit.signature?.startsWith('type '));
                if (!documentedUnits.has(unit.name)) {
                    errors.push(
                        `[ROGUE_CLASS] Undocumented ${isTypeDecl ? 'type' : 'class'} "${unit.name}" found at ${relativePath}:${unit.ranges.name.start.line + 1}. Every defined ${isTypeDecl ? 'type/interface' : 'class'} must originate from and map to a documented slate/nodes/ unit.`,
                    );
                } else if (!isTypeDecl) {
                    const frameMethods = classFrameMethods.get(unit.name);
                    if (frameMethods && !libraryUnits.has(unit.name)) {
                        for (const member of parsed.units) {
                            if (member.parentId === unit.id && member.kind === 'method' && !frameMethods.has(member.name)) {
                                errors.push(
                                    `[ROGUE_METHOD] Undocumented method "${unit.name}.${member.name}" found at ${relativePath}:${member.ranges.name.start.line + 1}. Every method on class "${unit.name}" must map to an owned node under slate/nodes/.`,
                                );
                            }
                        }
                    }
                }
            }
        }
    }

    return {
        valid: errors.length === 0,
        errors,
        documentedUnits: [...documentedUnits],
        scannedFiles,
        srcRoots: resolvedCi.srcRoots,
    };
}

/** Verify compiled output matches committed disk output in `compile.outDir` (default `src`). */
export function checkProjectDrift(projectDir: string, options?: { allowLibraryInOutDir?: boolean; isTrusted?: boolean }): DriftCheckResult {
    const errors: string[] = [];
    const warnings: string[] = [];
    const filesChecked: string[] = [];
    const skippedLibraryFiles: string[] = [];
    const configPath = path.join(projectDir, 'slate', 'slate.json');
    if (!fs.existsSync(configPath)) {
        return { valid: true, errors: [], warnings: [], filesChecked, skippedLibraryFiles };
    }

    const config = parseConfig(fs.readFileSync(configPath, 'utf8'));
    if (!config.compile) {
        return { valid: true, errors: [], warnings: [], filesChecked, skippedLibraryFiles };
    }

    const projectAdapter = resolveAdapterOrDefault(config.language);
    const { allowLibraryInOutDir } = resolveCiConfig(config, options);
    const outDirRel = (config.compile.outDir ?? 'src').replace(/\\/g, '/').replace(/\/+$/, '');
    const outDir = path.resolve(projectDir, outDirRel);
    if (!fs.existsSync(outDir)) {
        errors.push(`[COMPILE_DRIFT] Output directory "${outDirRel}" does not exist in project ${projectDir}. Compiled output must be generated and committed.`);
        return { valid: false, errors, warnings, filesChecked, skippedLibraryFiles };
    }

    const nodes = new Map<string, SlateNode>();
    for (const file of listJsonFiles(path.join(projectDir, 'slate', 'nodes'))) {
        const nodeId = file.slice(0, -'.json'.length);
        nodes.set(nodeId, readNodeFromDiskSync(projectDir, nodeId, config.language).node);
    }

    const flows = new Map<string, SlateFlow>();
    for (const file of listJsonFiles(path.join(projectDir, 'slate', 'flows'))) {
        const flowId = file.slice(0, -'.json'.length);
        flows.set(flowId, parseFlow(fs.readFileSync(path.join(projectDir, 'slate', 'flows', file), 'utf8')));
    }

    const library = new Map<string, CallableSignature>();
    const { documents, libraryFiles } = readProjectLibrary(projectDir, config);
    for (const doc of documents) {
        for (const unit of doc.units.filter(item => item.parentId === null)) {
            const sig = unitSignature(unit, doc.units);
            if (sig) library.set(`lib:${doc.path}:${unit.name}`, sig);
        }
    }

    const rawResult = compileProjectForLanguage(nodes, config, flows, library);
    const formatted = formatCompiledFiles(rawResult.files, config.compile?.formatter, projectDir, {
        isTrusted: options?.isTrusted ?? false,
    });
    const result = {
        files: formatted.files,
        diagnostics: [...rawResult.diagnostics, ...formatted.diagnostics],
    };

    for (const diag of result.diagnostics) {
        if (diag.severity === 'error') {
            errors.push(`Compile error in ${projectDir}: ${diag.message}`);
        }
    }

    const compiledRelativePaths = new Set<string>();
    for (const [relPath, expectedText] of result.files) {
        compiledRelativePaths.add(relPath);
        const diskFile = path.join(outDir, relPath);
        filesChecked.push(relPath);

        if (!fs.existsSync(diskFile)) {
            errors.push(`[COMPILE_DRIFT] Missing compiled file on disk: ${path.join(outDirRel, relPath)}`);
            continue;
        }

        const diskContent = fs.readFileSync(diskFile, 'utf8').replace(/\r\n/g, '\n');
        const expectedNormalized = expectedText.replace(/\r\n/g, '\n');
        if (diskContent !== expectedNormalized) {
            errors.push(`[COMPILE_DRIFT] File content mismatch in ${path.join(outDirRel, relPath)}. Compile output does not match committed disk file.`);
        }
    }

    if (fs.existsSync(outDir)) {
        const cleanOutPrefix = outDirRel.replace(/^\.\//, '');
        const diskFiles = fs.readdirSync(outDir, { recursive: true })
            .map(String)
            .filter(name => projectAdapter.isSupportedSourceFile(name))
            .map(name => name.replace(/\\/g, '/'));

        for (const diskRel of diskFiles) {
            if (!compiledRelativePaths.has(diskRel)) {
                const cleanDiskRel = diskRel.replace(/^\.\//, '');
                const projectRel = cleanOutPrefix && cleanOutPrefix !== '.'
                    ? `${cleanOutPrefix}/${cleanDiskRel}`
                    : cleanDiskRel;
                if (libraryFiles.has(projectRel) && allowLibraryInOutDir) {
                    skippedLibraryFiles.push(projectRel);
                    warnings.push(`[LIBRARY_BURN_DOWN] Library file "${projectRel}" inside "${outDirRel}" skipped during compile drift check (ci.allowLibraryInOutDir=true).`);
                    continue;
                }
                const hint = libraryFiles.has(projectRel)
                    ? ' (file is listed in slate.json library; set ci.allowLibraryInOutDir: true or pass --allow-library-in-out-dir during incremental burn-down)'
                    : '';
                errors.push(`[COMPILE_DRIFT] Unexpected extra file in ${outDirRel}: ${diskRel}${hint}`);
            }
        }
    }

    return {
        valid: errors.length === 0,
        errors,
        warnings,
        filesChecked,
        skippedLibraryFiles,
    };
}

function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collectTestFilesUnderRoots(projectDir: string, testRoots: readonly string[], adapter: LanguageAdapter): string[] {
    const files: string[] = [];
    const seen = new Set<string>();

    function visit(fullPath: string, relPath: string): void {
        if (!fs.existsSync(fullPath)) return;
        const stat = fs.statSync(fullPath);
        if (stat.isFile()) {
            const base = path.basename(relPath);
            if (adapter.isTestFile(base, true) && !seen.has(relPath)) {
                seen.add(relPath);
                files.push(relPath);
            }
            return;
        }
        for (const entry of fs.readdirSync(fullPath, { withFileTypes: true })) {
            if (entry.name.startsWith('.') || entry.name === '__pycache__' || entry.name === 'node_modules') continue;
            const childRel = `${relPath}/${entry.name}`;
            visit(path.join(fullPath, entry.name), childRel);
        }
    }

    for (const rootRel of testRoots) {
        visit(path.resolve(projectDir, rootRel), rootRel);
    }
    return files.sort();
}

/**
 * Pillar 4: Verify atomic node test coverage across `node.cases`, `node.check`, and `testRoots`,
 * reporting missing coverage and unmapped test files cleanly.
 */
export function checkProjectTests(
    projectDir: string,
    options?: { testRoots?: string[]; requireTests?: boolean },
): TestPillarResult {
    const configPath = path.join(projectDir, 'slate', 'slate.json');
    if (!fs.existsSync(configPath)) {
        return {
            valid: true,
            errors: [],
            warnings: [],
            testRoots: options?.testRoots ?? ['tests', 'test'],
            requireTests: options?.requireTests === true,
            testFilesScanned: [],
            coveredNodes: [],
            missingNodes: [],
            unmappedTestFiles: [],
        };
    }

    const config = parseConfig(fs.readFileSync(configPath, 'utf8'));
    const resolvedCi = resolveCiConfig(config, options);
    const projectAdapter = resolveAdapterOrDefault(config.language);

    const nodesById = new Map<string, SlateNode>();
    const atomicNodes: Array<{ nodeId: string; node: SlateNode; ownerClassName?: string }> = [];
    const classNames = new Set<string>();
    for (const file of listJsonFiles(path.join(projectDir, 'slate', 'nodes'))) {
        try {
            const nodeId = file.slice(0, -'.json'.length);
            const node = readNodeFromDiskSync(projectDir, nodeId, config.language).node;
            nodesById.set(nodeId, node);
            if (node.kind === 'class') {
                classNames.add(node.name);
            }
        } catch {
            // Node parse errors reported by schema/AST pillars
        }
    }
    for (const [nodeId, node] of nodesById) {
        if (node.kind === 'prelude' || node.kind === 'epilogue' || node.kind === 'class' || node.kind === 'type') continue;
        const ownerClassName = node.classOwner ? nodesById.get(node.classOwner)?.name : undefined;
        atomicNodes.push({ nodeId, node, ownerClassName });
    }

    const flowNames = new Set<string>();
    const flowEntries: Array<{ flowId: string; flow: SlateFlow }> = [];
    for (const file of listJsonFiles(path.join(projectDir, 'slate', 'flows'))) {
        try {
            const flowId = file.slice(0, -'.json'.length);
            const flow = parseFlow(fs.readFileSync(path.join(projectDir, 'slate', 'flows', file), 'utf8'));
            flowNames.add(flow.name);
            flowEntries.push({ flowId, flow });
        } catch {
            // Flow parse errors reported by schema pillar
        }
    }

    const testFilesScanned = collectTestFilesUnderRoots(projectDir, resolvedCi.testRoots, projectAdapter);
    const parsedTests = testFilesScanned.map(relPath => {
        const content = fs.readFileSync(path.resolve(projectDir, relPath), 'utf8');
        const extracted = projectAdapter.extractTestBodyText(content, relPath);
        return { relPath, ...extracted };
    });

    const coveredByExternalTests = new Set<string>();
    const unmappedTestFiles: string[] = [];

    for (const testEntry of parsedTests) {
        if (!testEntry.hasExecutableTests) {
            unmappedTestFiles.push(testEntry.relPath);
            continue;
        }
        let mappedAny = false;
        for (const { nodeId, node, ownerClassName } of atomicNodes) {
            const nodeAdapter = resolveAdapterOrDefault(node.language ?? config.language);
            const namePattern = new RegExp(`\\b${escapeRegExp(node.name)}\\b`);
            const initMatch = Boolean(
                ownerClassName
                && nodeAdapter.matchesConstructorInvocation(ownerClassName, node.name, testEntry.text),
            );
            const methodOnClassMatch = Boolean(
                ownerClassName
                && new RegExp(`\\b${escapeRegExp(ownerClassName)}\\b`).test(testEntry.text)
                && (node.name === nodeAdapter.constructorLeafName || namePattern.test(testEntry.text)),
            );
            if (namePattern.test(testEntry.text) || initMatch || methodOnClassMatch) {
                coveredByExternalTests.add(nodeId);
                mappedAny = true;
            }
        }
        if (!mappedAny) {
            for (const clsName of classNames) {
                if (new RegExp(`\\b${escapeRegExp(clsName)}\\b`).test(testEntry.text)) {
                    mappedAny = true;
                    break;
                }
            }
        }
        if (!mappedAny) {
            for (const flowName of flowNames) {
                if (new RegExp(`\\b${escapeRegExp(flowName)}\\b`).test(testEntry.text)) {
                    mappedAny = true;
                    break;
                }
            }
        }
        if (!mappedAny) {
            unmappedTestFiles.push(testEntry.relPath);
        }
    }

    const coveredNodes: string[] = [];
    const missingNodes: string[] = [];
    const errors: string[] = [];
    const warnings: string[] = [];

    for (const { nodeId, node } of atomicNodes) {
        const nodeAdapter = resolveAdapterOrDefault(node.language ?? config.language);
        const hasCases = nodeAdapter.hasUsableStructuredCase(node.cases);
        const hasCheck = nodeAdapter.hasExecutableNodeCheck(node);
        const hasExternal = coveredByExternalTests.has(nodeId);
        if (hasCases || hasCheck || hasExternal) {
            coveredNodes.push(nodeId);
        } else {
            missingNodes.push(nodeId);
            const msg = `[MISSING_TEST] Atomic node "${nodeId}" (${node.name}) has no node.cases, node.check, or mapped test in ${resolvedCi.testRoots.join(', ')}.`;
            if (resolvedCi.requireTests) {
                errors.push(msg);
            } else {
                warnings.push(msg);
            }
        }
    }

    const coveredFlows: string[] = [];
    const missingFlows: string[] = [];
    for (const { flowId, flow } of flowEntries) {
        if (flowId === 'main' && flow.instances.length === 0 && (flow.regions ?? []).length === 0) continue;
        const hasCases = Array.isArray(flow.cases) && flow.cases.length > 0;
        const hasExternal = parsedTests.some(t => t.hasExecutableTests && new RegExp(`\\b${escapeRegExp(flow.name)}\\b`).test(t.text));
        if (hasCases || hasExternal) {
            coveredFlows.push(flowId);
        } else {
            missingFlows.push(flowId);
            warnings.push(`[MISSING_FLOW_TEST] Flow "${flowId}" (${flow.name}) has no flow.cases or mapped test in ${resolvedCi.testRoots.join(', ')}.`);
        }
    }

    for (const unmapped of unmappedTestFiles) {
        warnings.push(`[UNMAPPED_TEST] Test file "${unmapped}" does not reference any documented Slate node or flow.`);
    }

    return {
        valid: errors.length === 0,
        errors,
        warnings,
        testRoots: resolvedCi.testRoots,
        requireTests: resolvedCi.requireTests,
        testFilesScanned,
        coveredNodes,
        missingNodes,
        coveredFlows,
        missingFlows,
        unmappedTestFiles,
    };
}

/**
 * Execute all 4 Slate CI pillars against a project directory:
 * 1. Schema (`slate/nodes/` & `slate/flows/` against `contracts/slate-*.schema.json`)
 * 2. Stub (strict typing, JPL-60 `<= 60` lines, non-empty intent + contract)
 * 3. Code (`srcRoots` parity + compile drift)
 * 4. Test (`testRoots` + `node.cases`/`node.check` coverage)
 */
export function verifyProjectCi(projectDir: string, options?: CiVerifyOptions): CiVerificationReport {
    const resolvedProjectDir = path.resolve(projectDir);
    const configPath = path.join(resolvedProjectDir, 'slate', 'slate.json');
    if (!fs.existsSync(configPath)) {
        throw new Error(`No Slate project found at "${resolvedProjectDir}" (missing slate/slate.json).`);
    }
    const config = parseConfig(fs.readFileSync(configPath, 'utf8'));
    const resolvedCi = resolveCiConfig(config, options);

    const schemaErrors: string[] = [];
    const stubErrors: string[] = [];
    const stubWarnings: string[] = [];
    let nodesCount = 0;
    let flowsCount = 0;
    let atomicNodesCount = 0;
    const scratchpadOverrides: string[] = [];

    const nodesDir = path.join(resolvedProjectDir, 'slate', 'nodes');
    const parsedNodeRecords = new Map<string, Record<string, unknown>>();
    const nodeFiles = listJsonFiles(nodesDir);
    const ownedDiskCache = !options?.cache;
    const userCacheDir = ownedDiskCache ? getUserCacheStorageDir(resolvedProjectDir) : null;
    const cache = options?.cache ?? new IncrementalWorkspaceCache();
    if (userCacheDir) {
        cache.loadFromDisk(resolvedProjectDir, { cacheDirOverride: userCacheDir });
    }
    const dirtyBuffers = options?.dirtyBuffers;
    for (const orphan of findOrphanNodeSourceFilesSync(resolvedProjectDir)) {
        schemaErrors.push(
            `[ORPHAN_NODE_SOURCE] Orphan source file "${orphan}" has no paired .json metadata file under slate/nodes/.`,
        );
    }

    const rawByNodeId = new Map<string, { file: string; raw: string; isDirty: boolean; contentHash: string }>();
    for (const file of nodeFiles) {
        nodesCount++;
        const nodeId = file.slice(0, -'.json'.length);
        const relPath = `slate/nodes/${file}`;
        const fullPath = path.join(nodesDir, file);
        let raw: string;
        let isDirty = false;
        const dirtyText = dirtyBuffers?.get(relPath) ?? dirtyBuffers?.get(file);
        if (dirtyText !== undefined) {
            raw = dirtyText;
            isDirty = true;
        } else {
            try {
                raw = fs.readFileSync(fullPath, 'utf8');
            } catch (err) {
                schemaErrors.push(`${file}: read failure: ${err instanceof Error ? err.message : String(err)}`);
                continue;
            }
        }
        let data: Record<string, unknown>;
        try {
            data = JSON.parse(raw) as Record<string, unknown>;
        } catch (err) {
            schemaErrors.push(`${file}: not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
            continue;
        }

        let pairedCodeRaw = '';
        if (typeof data.codeFile === 'string' && data.codeFile.trim()) {
            try {
                const codeRel = pairedCodeRelPath(nodeId, data.codeFile);
                const dirtyCode = dirtyBuffers?.get(codeRel) ?? dirtyBuffers?.get(data.codeFile);
                let rawCodeText: string | undefined;
                if (dirtyCode !== undefined) {
                    rawCodeText = dirtyCode;
                    isDirty = true;
                } else {
                    const absCode = path.join(resolvedProjectDir, ...codeRel.split('/'));
                    if (fs.existsSync(absCode)) {
                        rawCodeText = fs.readFileSync(absCode, 'utf8');
                    }
                }
                if (rawCodeText === undefined) {
                    schemaErrors.push(`[MISSING_CODE_FILE] ${file}: missing paired source file "${codeRel}".`);
                } else {
                    pairedCodeRaw = rawCodeText;
                    const actualHash = computeCodeHash(rawCodeText);
                    if (typeof data.codeHash !== 'string' || data.codeHash !== actualHash) {
                        schemaErrors.push(
                            `[CODE_HASH_MISMATCH] ${file}: paired file "${codeRel}" hash mismatch (expected ${String(data.codeHash ?? 'none')}, got ${actualHash}). Re-verify or run "slate sync-hashes".`,
                        );
                    }
                    try {
                        const hydrated = hydratePairedNode(parseNode(raw), rawCodeText, config.language);
                        data = {
                            ...data,
                            code: hydrated.node.code,
                            imports: hydrated.node.imports,
                        };
                    } catch {
                        // Schema validation below will report malformed fields
                    }
                }
            } catch (err) {
                schemaErrors.push(`${file}: ${err instanceof Error ? err.message : String(err)}`);
            }
        }

        parsedNodeRecords.set(nodeId, data);
        rawByNodeId.set(nodeId, { file, raw, isDirty, contentHash: computeContentHash(`${raw}\0${pairedCodeRaw}`) });
    }

    const signatureHashes = new Map<string, string>();
    for (const [nodeId, data] of parsedNodeRecords) {
        const sigCode = Array.isArray(data.code) ? String(data.code[0] ?? '') : '';
        signatureHashes.set(nodeId, computeContentHash(`${String(data.kind ?? '')}\0${String(data.name ?? '')}\0${sigCode}`));
    }

    const configDigest = computeContentHash(JSON.stringify({ language: config.language, ci: resolvedCi }));
    for (const [nodeId, meta] of rawByNodeId) {
        const data = parsedNodeRecords.get(nodeId)!;
        if (data.kind !== 'prelude' && data.kind !== 'epilogue' && data.kind !== 'class' && data.kind !== 'type') {
            atomicNodesCount++;
        }

        const schemaRes = validateNodeSchema(data, meta.file);
        if (!schemaRes.valid) {
            schemaErrors.push(...schemaRes.errors);
        }

        const directDeps = [
            ...(Array.isArray(data.uses) ? data.uses.filter((u): u is string => typeof u === 'string') : []),
            ...(typeof data.classOwner === 'string' && data.classOwner ? [data.classOwner] : []),
        ];
        const rawLang = (typeof data.language === 'string' ? data.language : config.language) ?? DEFAULT_NODE_LANGUAGE;
        const adapterVersion = `${SLATE_CACHE_LOGIC_VERSION}:v1:${rawLang}`;
        const cacheLookup = cache?.getNodeRecord({
            nodeId,
            isDirty: meta.isDirty,
            adapterVersion,
            configDigest,
            contentHash: meta.contentHash,
            directDeps,
            depSignatureHashes: signatureHashes,
        });
        if (cacheLookup?.hit && cacheLookup.entry.astResult) {
            if (!cacheLookup.entry.astResult.valid) {
                stubErrors.push(...cacheLookup.entry.astResult.errors);
            }
            stubWarnings.push(...cacheLookup.entry.astResult.warnings);
            continue;
        }

        const astRes = validateNodeAst(data as Partial<SlateNode>, meta.file, config.language);
        if (!astRes.valid) {
            stubErrors.push(...astRes.errors);
        }
        stubWarnings.push(...astRes.warnings);

        if (cache && cacheLookup && !cacheLookup.hit) {
            cache.setNodeRecord({
                nodeId,
                key: cacheLookup.key,
                adapterVersion,
                configDigest,
                contentHash: meta.contentHash,
                directDeps,
                directDependencySignature: cacheLookup.directDependencySignature,
                signatureHash: signatureHashes.get(nodeId) ?? '',
                astResult: {
                    valid: astRes.valid,
                    errors: [...astRes.errors],
                    warnings: [...astRes.warnings],
                },
            }, { isDirty: meta.isDirty });
        }
    }
    if (userCacheDir && (!dirtyBuffers || dirtyBuffers.size === 0)) {
        try {
            cache.saveToDisk(resolvedProjectDir, { cacheDirOverride: userCacheDir });
        } catch {
            // Best-effort external cache write
        }
    }

    for (const [nodeId, data] of parsedNodeRecords) {
        const prov = data.provenance as { author?: unknown } | undefined;
        if (typeof prov?.author === 'string' && isScratchpadOverride(prov.author)) {
            scratchpadOverrides.push(nodeId);
            const msg = `[SCRATCHPAD_OVERRIDE] Node "${nodeId}" contains a governed scratchpad override.`;
            if (options?.strictNoOverrides) {
                stubErrors.push(msg);
            } else {
                stubWarnings.push(msg);
            }
        }
        if (typeof data.classOwner === 'string' && data.classOwner.trim()) {
            const ownerId = data.classOwner.trim();
            const ownerRec = parsedNodeRecords.get(ownerId);
            if (!ownerRec || ownerRec.kind !== 'class') {
                stubErrors.push(`${nodeId}.json: [ORPHAN_METHOD] Owned method references missing or non-class-frame classOwner "${ownerId}".`);
            }
        }
    }

    const flowsDir = path.join(resolvedProjectDir, 'slate', 'flows');
    for (const file of listJsonFiles(flowsDir)) {
        flowsCount++;
        const fullPath = path.join(flowsDir, file);
        let data: unknown;
        try {
            data = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
        } catch (err) {
            schemaErrors.push(`${file}: not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
            continue;
        }
        const schemaRes = validateFlowSchema(data, file);
        if (!schemaRes.valid) {
            schemaErrors.push(...schemaRes.errors);
        }
    }

    const parityRes = checkProjectParity(resolvedProjectDir, { srcRoots: resolvedCi.srcRoots });
    const driftRes = checkProjectDrift(resolvedProjectDir, {
        allowLibraryInOutDir: resolvedCi.allowLibraryInOutDir,
        isTrusted: options?.isTrusted,
    });
    const codeErrors = [...parityRes.errors, ...driftRes.errors];

    const testRes = checkProjectTests(resolvedProjectDir, {
        testRoots: resolvedCi.testRoots,
        requireTests: resolvedCi.requireTests,
    });

    const errors = [...schemaErrors, ...stubErrors, ...codeErrors, ...testRes.errors];
    const warnings = [...stubWarnings, ...driftRes.warnings, ...testRes.warnings];

    return {
        valid: errors.length === 0,
        projectDir: resolvedProjectDir,
        config: resolvedCi,
        pillars: {
            schema: { valid: schemaErrors.length === 0, errors: schemaErrors },
            stub: { valid: stubErrors.length === 0, errors: stubErrors, warnings: stubWarnings },
            code: {
                valid: codeErrors.length === 0,
                errors: codeErrors,
                ...(driftRes.warnings.length > 0 ? { warnings: driftRes.warnings } : {}),
                parityFilesChecked: parityRes.scannedFiles,
                driftFilesChecked: driftRes.filesChecked,
                ...(driftRes.skippedLibraryFiles.length > 0 ? { skippedLibraryFiles: driftRes.skippedLibraryFiles } : {}),
            },
            test: testRes,
        },
        errors,
        warnings,
        stats: {
            nodesCount,
            flowsCount,
            atomicNodesCount,
            scratchpadOverridesCount: scratchpadOverrides.length,
            parityFilesChecked: parityRes.scannedFiles.length,
            driftFilesChecked: driftRes.filesChecked.length,
            testFilesScanned: testRes.testFilesScanned.length,
            coveredNodesCount: testRes.coveredNodes.length,
            missingTestsCount: testRes.missingNodes.length,
        },
        scratchpadOverrides,
    };
}

/** Backwards-compatible project validator combining all 4 pillars. */
export function validateProjectContracts(projectDir: string, options?: CiVerifyOptions) {
    const report = verifyProjectCi(projectDir, options);
    return {
        valid: report.valid,
        errors: report.errors,
        warnings: report.warnings,
        nodesCount: report.stats.nodesCount,
        flowsCount: report.stats.flowsCount,
        report,
    };
}

/** Top-level runner verifying either specified directories or default Slate example projects. */
export function verifyAll(projectDirs: string[] = [], options?: CiVerifyOptions) {
    const repoRoot = path.resolve(__dirname, '..', '..');
    let targets = projectDirs;
    if (targets.length === 0) {
        const candidates = [
            path.join(repoRoot, 'examples', 'flow_demo'),
            path.join(repoRoot, 'examples', 'llama_demo'),
        ];
        targets = candidates.filter(dir => fs.existsSync(path.join(dir, 'slate', 'slate.json')));
    }

    const allErrors: string[] = [];
    const allWarnings: string[] = [];
    const reports: CiVerificationReport[] = [];
    let totalNodes = 0;
    let totalFlows = 0;

    for (const target of targets) {
        const report = verifyProjectCi(target, options);
        reports.push(report);
        totalNodes += report.stats.nodesCount;
        totalFlows += report.stats.flowsCount;
        allErrors.push(...report.errors);
        allWarnings.push(...report.warnings);
    }

    return {
        success: allErrors.length === 0,
        errors: allErrors,
        warnings: allWarnings,
        reports,
        stats: {
            projectsCount: targets.length,
            nodesCount: totalNodes,
            flowsCount: totalFlows,
        },
    };
}

/** Format a human-readable 4-pillar CI report for CLI output. */
export function formatCiReportText(report: CiVerificationReport): string {
    const lines: string[] = [];
    const badge = (ok: boolean) => (ok ? 'PASS' : 'FAIL');
    lines.push(`Slate 4-Pillar CI Verification: ${report.valid ? 'PASSED' : 'FAILED'} (${report.projectDir})`);
    lines.push(`  Scope: srcRoots=[${report.config.srcRoots.join(', ')}], testRoots=[${report.config.testRoots.join(', ')}], requireTests=${report.config.requireTests}, allowLibraryInOutDir=${report.config.allowLibraryInOutDir}`);
    lines.push(`  [1/4 Schema] ${badge(report.pillars.schema.valid)} (${report.stats.nodesCount} nodes, ${report.stats.flowsCount} flows)`);
    lines.push(`  [2/4 Stub]   ${badge(report.pillars.stub.valid)} (strict typing, JPL-60 <=60 lines, intent+contract)`);
    lines.push(`  [3/4 Code]   ${badge(report.pillars.code.valid)} (parity files=${report.stats.parityFilesChecked}, drift files=${report.stats.driftFilesChecked})`);
    lines.push(`  [4/4 Test]   ${badge(report.pillars.test.valid)} (covered=${report.stats.coveredNodesCount}/${report.stats.atomicNodesCount}, missing=${report.stats.missingTestsCount}, testFiles=${report.stats.testFilesScanned})`);
    if (report.pillars.test.unmappedTestFiles.length > 0) {
        lines.push(`  Unmapped test files (${report.pillars.test.unmappedTestFiles.length}): ${report.pillars.test.unmappedTestFiles.join(', ')}`);
    }
    if (report.warnings.length > 0) {
        lines.push(`Warnings (${report.warnings.length}):`);
        for (const w of report.warnings) lines.push(`  ! ${w}`);
    }
    if (report.errors.length > 0) {
        lines.push(`Violations (${report.errors.length}):`);
        for (const e of report.errors) lines.push(`  ✗ ${e}`);
    }
    return lines.join('\n');
}
