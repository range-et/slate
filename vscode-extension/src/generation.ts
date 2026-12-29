import { HarnessDocument, HarnessSnapshot, ParsedUnit, SourcePosition } from './harness_protocol';
import { getLanguageAdapter, tryGetLanguageAdapter } from './language_adapter';
import { DEFAULT_NODE_LANGUAGE } from './slate_model';

export const FORGE_INPUT_BUDGET_TOKENS = 600;
export const DEFAULT_FORGE_OUTPUT_TOKENS = 1536;
export const JPL60_MAX_LINES = 60;
export const UNIT_CHECK_MAX_LINES = 180;

export interface PacketItem {
    id: string;
    path: string;
    qualifiedName: string;
    role: 'target' | 'required-context';
    sourceHash: `sha256:${string}`;
    source: string;
}

export interface NeighborSignatureContext {
    id: string;
    path: string;
    qualifiedName: string;
    signature: string;
    intent: string;
    contract?: string;
    sourceHash: `sha256:${string}`;
}

export interface TargetFingerprint {
    targetId: string;
    sourceHash: string;
    code: string[];
    intent: string;
    contract: string;
    locked: boolean;
    cases?: unknown[];
    imports: string[];
    context: string[];
    uses: string[];
    neighborSignatures: Record<string, { signature: string; sourceHash: string }>;
    occurrence?: { flowId: string; instanceId: string };
}

export interface GenerationPacket {
    targetId: string;
    intent: string;
    contract: string;
    cases?: unknown[];
    retryFeedback?: string;
    items: PacketItem[];
    neighbors?: NeighborSignatureContext[];
    omittedNeighbors?: string[];
    occurrence?: { flowId: string; instanceId: string };
    estimatedInputTokens: number;
    inputBudgetTokens: number;
    outputBudgetTokens: number;
    prompt: string;
    fingerprint?: TargetFingerprint;
    boundInputs?: boolean;
}

export interface ForgeOptions {
    forge?: boolean;
    cases?: unknown[];
    retryFeedback?: string;
    inputBudgetTokens?: number;
    boundInputs?: boolean;
    stubifyTarget?: boolean;
    omitUnitCheck?: boolean;
    patchInstructions?: string;
    requiredSignature?: string;
    neighbors?: Array<{ id: string; signature: string; intent: string }>;
    occurrence?: { flowId: string; instanceId: string };
    fullContextIds?: string[];
    language?: string;
}

export interface ForgeCandidate {
    implementation: string;
    check?: string;
}

export interface CandidateValidationResult {
    valid: boolean;
    lineCount: number;
    checkLineCount?: number;
    diagnostics: string[];
    hoistedImports?: string[];
    normalizedImplementation?: string;
}

/**
 * Splits leading top-level Python imports from a candidate implementation and detects forbidden `slate.*` imports.
 */
export function hoistPythonCandidateImports(
    implementation: string,
    check?: string,
): { implementation: string; imports: string[]; forbiddenImports: string[] } {
    return getLanguageAdapter(DEFAULT_NODE_LANGUAGE).hoistCandidateImports(implementation, check);
}

export class PacketError extends Error {}

function offsetAt(source: string, position: SourcePosition): number {
    let line = 0;
    let offset = 0;
    while (line < position.line && offset < source.length) {
        const next = source.indexOf('\n', offset);
        if (next < 0) return source.length;
        offset = next + 1;
        line++;
    }
    return Math.min(source.length, offset + position.character);
}

function unitSource(source: string, unit: ParsedUnit): string {
    return source.slice(offsetAt(source, unit.ranges.declaration.start), offsetAt(source, unit.ranges.declaration.end)).trimEnd();
}

export function getOccurrenceNeighbors(
    snapshot: HarnessSnapshot,
    occurrence: { flowId: string; instanceId: string },
): string[] {
    const targetFlow = snapshot.flows?.find(f => f.id === occurrence.flowId)?.flow;
    if (!targetFlow) return [];

    const instanceId = occurrence.instanceId;
    const neighborNodeIds = new Set<string>();

    for (const wire of targetFlow.wires) {
        const fromParts = wire.from.split('.');
        const toParts = wire.to.split('.');

        const fromInstId = fromParts[0];
        const toInstId = toParts[0];

        if (toInstId === instanceId && fromInstId && !wire.from.startsWith('input:')) {
            const srcInst = targetFlow.instances.find(i => i.id === fromInstId);
            if (srcInst?.node) neighborNodeIds.add(srcInst.node);
        }

        if (fromInstId === instanceId && toInstId && !wire.to.startsWith('output:')) {
            const dstInst = targetFlow.instances.find(i => i.id === toInstId);
            if (dstInst?.node) neighborNodeIds.add(dstInst.node);
        }
    }

    return Array.from(neighborNodeIds);
}

function findAnyUnit(snapshot: HarnessSnapshot, id: string): { document: HarnessDocument | { path: string; sourceHash: string }; unit: ParsedUnit } | undefined {
    for (const doc of snapshot.documents) {
        for (const unit of doc.units) {
            if (unit.id === id) return { document: doc, unit };
        }
    }
    if (snapshot.library) {
        for (const doc of snapshot.library) {
            for (const unit of doc.units) {
                if (unit.id === id) return { document: { path: doc.path, sourceHash: 'sha256:library' }, unit };
            }
        }
    }
    return undefined;
}

function findUnit(snapshot: HarnessSnapshot, id: string): { document: HarnessDocument; unit: ParsedUnit } {
    const matches = snapshot.documents.flatMap(document => document.units
        .filter(unit => unit.id === id)
        .map(unit => ({ document, unit })));
    if (matches.length !== 1) throw new PacketError(`Unit ${id} resolved to ${matches.length} declarations.`);
    return matches[0];
}

function textField(unit: ParsedUnit, key: 'intent' | 'contract'): string {
    const value = unit.annotation?.[key];
    return typeof value === 'string' ? value.trim() : '';
}

function formatCases(cases: unknown[]): string {
    return cases.map((c, i) => {
        if (typeof c === 'string') return `- Case ${i + 1}: ${c}`;
        if (c && typeof c === 'object') {
            const rec = c as Record<string, unknown>;
            const name = typeof rec.description === 'string' ? rec.description
                : typeof rec.name === 'string' ? rec.name
                : typeof rec.id === 'string' ? rec.id
                : `case_${i + 1}`;
            const approx = rec.approx !== undefined ? JSON.stringify(rec.approx) : undefined;
            if (typeof rec.code === 'string' && rec.code.trim()) {
                let line = `- Case "${name}": code=${JSON.stringify(rec.code.trim())}`;
                if (approx !== undefined) line += ` approx=${approx}`;
                return line;
            }
            const inputs = rec.inputs !== undefined ? JSON.stringify(rec.inputs) : undefined;
            const input = rec.input !== undefined ? JSON.stringify(rec.input) : undefined;
            const expected = rec.expected !== undefined ? JSON.stringify(rec.expected) : undefined;
            const rawError = rec.error !== undefined ? rec.error : rec.expectedError;
            const error = rawError !== undefined ? JSON.stringify(rawError) : undefined;
            let line = `- Case "${name}":`;
            if (inputs !== undefined) line += ` inputs=${inputs}`;
            else if (input !== undefined) line += ` input=${input}`;
            if (expected !== undefined) line += ` expected=${expected}`;
            if (error !== undefined) line += ` error=${error}`;
            if (approx !== undefined) line += ` approx=${approx}`;
            return line;
        }
        return `- Case ${i + 1}: ${JSON.stringify(c)}`;
    }).join('\n');
}

function cleanLines(text: string): string[] {
    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
    return lines;
}

/**
 * Normalizes a neighbor or owning class frame signature consistently between packet fingerprinting
 * and proposal acceptance checks (handling class bases, decorators, and trailing colons).
 */
export function normalizeNeighborSignature(unit: ParsedUnit | undefined, rawCode: string): string {
    if (unit?.signature && unit.signature.trim().length > 0) {
        const sig = unit.signature.trim().replace(/\{\s*\}\s*$/, '').replace(/\{\s*$/, '').trimEnd();
        return sig.endsWith(':') ? sig.slice(0, -1).trimEnd() : sig;
    }
    const lines = cleanLines(rawCode);
    const classIdx = lines.findIndex(line => /^\s*(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\b/.test(line));
    if (unit?.kind === 'class' || classIdx >= 0) {
        if (classIdx >= 0) {
            const decorators: string[] = [];
            for (let i = classIdx - 1; i >= 0; i--) {
                const trimmed = lines[i].trim();
                if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) continue;
                if (trimmed.startsWith('@')) {
                    decorators.unshift(trimmed);
                } else {
                    break;
                }
            }
            const header = lines[classIdx].trim()
                .replace(/\{\s*\}\s*$/, '')
                .replace(/\{\s*$/, '')
                .replace(/:\s*$/, '')
                .trimEnd();
            return [...decorators, header].join(' ');
        }
    }
    const first = lines.find(line => {
        const trimmed = line.trim();
        return trimmed.length > 0 && !trimmed.startsWith('#') && !trimmed.startsWith('//');
    }) ?? lines[0] ?? '';
    const trimmed = first.trim().replace(/\{\s*$/, '').trimEnd();
    return trimmed.endsWith(':') ? trimmed.slice(0, -1).trimEnd() : trimmed;
}

export function buildGenerationPacket(
    snapshot: HarnessSnapshot,
    sources: ReadonlyMap<string, string>,
    targetId: string,
    contextWindowTokens: number,
    outputBudgetTokens: number,
    options?: ForgeOptions,
): GenerationPacket {
    const target = findUnit(snapshot, targetId);
    if (target.unit.identity !== 'durable' || !target.unit.annotation) {
        throw new PacketError('Generation works on a node function; select the node itself.');
    }
    const adapter = (options?.language ? tryGetLanguageAdapter(options.language) : null)
        ?? getLanguageAdapter(DEFAULT_NODE_LANGUAGE);
    if (!['function', 'method'].includes(target.unit.kind)) {
        throw new PacketError('Generation currently supports top-level functions and methods.');
    }
    const returnOptional = adapter.isForgeReturnAnnotationOptional(target.unit);
    if ((!returnOptional && !target.unit.returnAnnotation) || target.unit.parameters == null) {
        throw new PacketError(
            target.unit.parameters == null && returnOptional
                ? 'Generation requires a parameter list.'
                : 'Generation requires a typed parameter list and return annotation.',
        );
    }
    if (target.unit.annotation.locked === true) throw new PacketError('This function is locked.');
    const intent = textField(target.unit, 'intent');
    if (!intent) throw new PacketError('Add an intent before generation.');
    const targetSource = sources.get(target.document.path);
    if (targetSource === undefined) throw new PacketError(`Source for ${target.document.path} is unavailable.`);

    const contract = textField(target.unit, 'contract');
    const cases = options?.cases ?? (Array.isArray(target.unit.annotation.cases) ? target.unit.annotation.cases : undefined);
    const retryFeedback = typeof options?.retryFeedback === 'string' ? options.retryFeedback.trim() : undefined;
    const targetImports = Array.isArray(target.unit.annotation.imports)
        ? (target.unit.annotation.imports as string[])
        : [];
    const targetUses = Array.isArray(target.unit.annotation.uses)
        ? (target.unit.annotation.uses as string[])
        : [];
    const ownerId = target.document.classOwner
        ?? (typeof target.unit.annotation.classOwner === 'string' && target.unit.annotation.classOwner.trim()
            ? target.unit.annotation.classOwner.trim()
            : undefined);
    const ownerDoc = ownerId
        ? snapshot.documents.find(doc => doc.path === `slate/nodes/${ownerId}.json` || doc.id === `node:${ownerId}`)
        : undefined;
    const ownerUnit = ownerDoc?.units.find(u => u.parentId === null);
    const ownerSource = ownerDoc ? sources.get(ownerDoc.path) : undefined;
    const siblingDocs = ownerId
        ? snapshot.documents
            .filter(doc => doc.classOwner === ownerId && doc.path !== target.document.path)
            .sort((left, right) => {
                const lName = left.units[0]?.name ?? '';
                const rName = right.units[0]?.name ?? '';
                const lCtor = lName === adapter.constructorLeafName;
                const rCtor = rName === adapter.constructorLeafName;
                if (lCtor && !rCtor) return -1;
                if (rCtor && !lCtor) return 1;
                return left.id.localeCompare(right.id);
            })
        : [];
    const siblingSignatures = siblingDocs
        .map(doc => {
            const siblingUnit = doc.units.find(u => u.parentId === null);
            if (!siblingUnit) return null;
            return siblingUnit.signature ?? `${siblingUnit.name}(...)`;
        })
        .filter((sig): sig is string => Boolean(sig));
    const occurrenceNeighbors = options?.occurrence
        ? getOccurrenceNeighbors(snapshot, options.occurrence)
        : [];
    const rawContext = Array.isArray(target.unit.annotation.context)
        ? (target.unit.annotation.context as string[]).filter((value): value is string => typeof value === 'string')
        : [];
    const rawDependencies = Array.isArray(target.unit.annotation.dependencies)
        ? target.unit.annotation.dependencies.filter((value): value is string => typeof value === 'string')
        : [];
    const dependencies = options?.occurrence
        ? occurrenceNeighbors
        : options?.forge
            ? Array.from(new Set([...rawDependencies, ...targetUses]))
            : Array.isArray(target.unit.annotation.dependencies)
                ? rawDependencies
                : targetUses;
    const targetContext = Array.isArray(target.unit.annotation.context)
        ? rawContext
        : dependencies;
    const explicitContextIds = new Set(targetContext);
    const hasExplicitContext = targetContext.length > 0;

    const items: PacketItem[] = [{
        id: target.unit.id,
        path: target.document.path,
        qualifiedName: target.unit.qualifiedName,
        role: 'target',
        sourceHash: target.document.sourceHash,
        source: unitSource(targetSource, target.unit),
    }];

    for (const dependencyId of dependencies) {
        if (dependencyId === targetId) continue;
        if (options?.forge) {
            const dependency = findAnyUnit(snapshot, dependencyId);
            if (!dependency) continue;
            const source = sources.get(dependency.document.path);
            if (typeof source !== 'string') continue;
            items.push({
                id: dependency.unit.id,
                path: dependency.document.path,
                qualifiedName: dependency.unit.qualifiedName,
                role: 'required-context',
                sourceHash: dependency.document.sourceHash as `sha256:${string}`,
                source: unitSource(source, dependency.unit),
            });
        } else {
            const dependency = findUnit(snapshot, dependencyId);
            const source = sources.get(dependency.document.path);
            if (source === undefined) throw new PacketError(`Required context ${dependency.unit.qualifiedName} is unavailable.`);
            items.push({
                id: dependency.unit.id,
                path: dependency.document.path,
                qualifiedName: dependency.unit.qualifiedName,
                role: 'required-context',
                sourceHash: dependency.document.sourceHash,
                source: unitSource(source, dependency.unit),
            });
        }
    }

    if (options?.forge) {
        const inputBudgetTokens = options.inputBudgetTokens ?? Math.min(contextWindowTokens - outputBudgetTokens, FORGE_INPUT_BUDGET_TOKENS);
        if (inputBudgetTokens <= 0) throw new PacketError('The output budget must be smaller than the context window.');

        const promptTargetSource = options.stubifyTarget
            ? adapter.stubifyTargetSource(items[0].source, target.unit)
            : items[0].source;
        const casesFormatted = cases && cases.length > 0 ? formatCases(cases) : '';
        const feedbackFormatted = retryFeedback ? `### Bounded Retry Feedback (revised code must fix these issues):\n${retryFeedback}` : '';
        const ownerClassName = ownerUnit?.name ?? (ownerId ? ownerId.split('/').pop() : undefined);
        const ownerFrameSection = ownerDoc && ownerSource
            ? `### Owning class frame: ${ownerClassName ?? ownerDoc.id}\n\`\`\`${adapter.forgeCodeFenceTag}\n${cleanLines(ownerSource).join('\n')}\n\`\`\``
            : '';

        let effectiveOwnerFrameSection = ownerFrameSection;

        const formatForgePrompt = (
            neighborList: readonly NeighborSignatureContext[],
            signatureOnlyList: readonly NeighborSignatureContext[] = [],
            includeSiblingMethods = true,
            ownerFrameOverride = effectiveOwnerFrameSection,
        ): string => {
            const siblingSection = includeSiblingMethods && siblingSignatures.length > 0
                ? `### Sibling methods on ${ownerClassName ?? 'class'} (signatures only):\n${siblingSignatures.map(sig => `- ${sig}`).join('\n')}`
                : '';
            const neighborSection = neighborList.length > 0
                ? `### Reference neighbor signatures:\n${neighborList.map(n =>
                    `### Dependency: ${n.qualifiedName}\nSignature: ${n.signature}${n.intent ? `\nIntent: ${n.intent}` : ''}${n.contract ? `\nContract: ${n.contract}` : ''}`
                ).join('\n\n')}`
                : '';
            const signatureOnlySection = signatureOnlyList.length > 0
                ? `### Additional dependencies in scope (signatures only):\n${signatureOnlyList.map(n => `- ${n.signature}`).join('\n')}`
                : '';

            return adapter.formatForgeInstructions({
                ownerClassName,
                targetName: target.unit.name,
                intent,
                contract,
                targetImports,
                casesFormatted,
                feedbackFormatted,
                ownerFrameSection: ownerFrameOverride,
                siblingSection,
                neighborSection,
                signatureOnlySection,
                promptTargetSource,
                targetUnit: target.unit,
                omitUnitCheck: options.omitUnitCheck,
                patchInstructions: options.patchInstructions,
                requiredSignature: options.requiredSignature,
            });
        };

        let includeSiblingsInPrompt = true;
        let basePrompt = formatForgePrompt([], [], true);
        let coreTokens = Math.ceil(basePrompt.length / 4);
        if (coreTokens > inputBudgetTokens && siblingSignatures.length > 0) {
            includeSiblingsInPrompt = false;
            basePrompt = formatForgePrompt([], [], false);
            coreTokens = Math.ceil(basePrompt.length / 4);
        }
        if (coreTokens > inputBudgetTokens && ownerDoc && ownerSource) {
            const relevanceText = [promptTargetSource, intent, contract, casesFormatted].filter(Boolean).join('\n');
            const label = ownerClassName ?? ownerDoc.id;
            const limits: Array<number | undefined> = [undefined, 8, 4, 2, 1, 0];
            for (const limit of limits) {
                const candidateFrame = adapter.buildCompactedOwnerFrame(ownerSource, label, relevanceText, limit);
                const candidatePrompt = formatForgePrompt([], [], includeSiblingsInPrompt, candidateFrame);
                const candidateTokens = Math.ceil(candidatePrompt.length / 4);
                effectiveOwnerFrameSection = candidateFrame;
                basePrompt = candidatePrompt;
                coreTokens = candidateTokens;
                if (coreTokens <= inputBudgetTokens) {
                    break;
                }
            }
        }
        if (coreTokens > inputBudgetTokens) {
            const codeTokens = Math.ceil(promptTargetSource.length / 4);
            const intentTokens = Math.ceil((intent ?? '').length / 4);
            const contractTokens = Math.ceil((contract ?? '').length / 4);
            const casesTokens = Math.ceil((casesFormatted ?? '').length / 4);
            const feedbackTokens = Math.ceil((options.retryFeedback ?? '').length / 4);
            const importsText = targetImports.length > 0 ? targetImports.join('; ') : '';
            const importsTokens = Math.ceil(importsText.length / 4);
            const ownerFrameTokens = Math.ceil((effectiveOwnerFrameSection ?? '').length / 4);
            const patchTokens = Math.ceil((options.patchInstructions ?? '').length / 4);
            const accounted = codeTokens + intentTokens + contractTokens + casesTokens + feedbackTokens + importsTokens + ownerFrameTokens + patchTokens;
            const boilerplateTokens = Math.max(0, coreTokens - accounted);
            const breakdownParts = [
                `code=${codeTokens}`,
                `intent=${intentTokens}`,
                `contract=${contractTokens}`,
                `cases=${casesTokens}`,
                `feedback=${feedbackTokens}`,
                `imports=${importsTokens}`,
                `boilerplate=${boilerplateTokens}`,
                ...(ownerFrameTokens > 0 ? [`ownerFrame=${ownerFrameTokens}`] : []),
                ...(patchTokens > 0 ? [`patch=${patchTokens}`] : []),
            ];
            const contractRatio = inputBudgetTokens > 0 ? contractTokens / inputBudgetTokens : 0;
            const advisory = contractRatio > 0.6
                ? ` Contract alone uses ~${contractTokens} tokens (${Math.round(contractRatio * 100)}% of budget); consider decomposing the node into smaller atoms or editing slate/nodes/<id>.<ext> directly and running slate_verify_node for small fixes.`
                : '';
            throw new PacketError(
                `Target stub, cases, and feedback require about ${coreTokens} tokens, which exceeds the micro-packet budget of ${inputBudgetTokens} (breakdown: ${breakdownParts.join(', ')}). Refusing oversized target.${advisory}`,
            );
        }

        const allCandidates: NeighborSignatureContext[] = [];
        const usesOnlyIds = new Set<string>();
        const neighborSignatures: Record<string, { signature: string; sourceHash: string }> = {};
        if (ownerId && ownerDoc) {
            neighborSignatures[ownerId] = {
                signature: normalizeNeighborSignature(ownerUnit, ownerSource ?? ''),
                sourceHash: ownerDoc.sourceHash,
            };
        }

        for (const dependencyId of dependencies) {
            if (dependencyId === targetId || dependencyId === ownerId) continue;
            const isUsesOnly = hasExplicitContext && !explicitContextIds.has(dependencyId);
            const dependency = findAnyUnit(snapshot, dependencyId);
            if (!dependency) {
                const preludeDoc = snapshot.documents.find(doc =>
                    (doc.nodeKind === 'prelude' || doc.nodeKind === 'epilogue' || doc.units.length === 0)
                    && (doc.path === `slate/nodes/${dependencyId}.json` || doc.id === `node:${dependencyId}`),
                );
                const preludeSource = preludeDoc ? sources.get(preludeDoc.path) : undefined;
                if (preludeDoc && typeof preludeSource === 'string') {
                    const nonEmptyLines = cleanLines(preludeSource).filter(l => l.trim().length > 0 && !l.trim().startsWith(adapter.lineCommentPrefix));
                    const maxLines = 15;
                    const shown = nonEmptyLines.slice(0, maxLines).map(l => (l.length > 120 ? `${l.slice(0, 117)}...` : l));
                    if (nonEmptyLines.length > maxLines) {
                        shown.push(`${adapter.lineCommentPrefix} ... (${nonEmptyLines.length - maxLines} more line(s))`);
                    }
                    const preludeSnippet = shown.join('\n');
                    const preludeSig = `${adapter.lineCommentPrefix} ${preludeDoc.nodeKind ?? 'prelude'} bindings from ${dependencyId}`;
                    neighborSignatures[dependencyId] = { signature: preludeSig, sourceHash: preludeDoc.sourceHash };
                    if (isUsesOnly) usesOnlyIds.add(dependencyId);
                    allCandidates.push({
                        id: dependencyId,
                        path: preludeDoc.path,
                        qualifiedName: dependencyId,
                        signature: preludeSig,
                        intent: preludeSnippet,
                        sourceHash: preludeDoc.sourceHash as `sha256:${string}`,
                    });
                }
                continue;
            }
            const depUnit = dependency.unit;
            const sig = adapter.formatNeighborFallbackSignature(depUnit, false);
            const promptSig = adapter.formatNeighborFallbackSignature(depUnit, true);
            const depIntent = textField(depUnit, 'intent');
            const depContract = textField(depUnit, 'contract');
            neighborSignatures[dependencyId] = { signature: sig, sourceHash: dependency.document.sourceHash };
            const effectiveUsesOnly = isUsesOnly && !explicitContextIds.has(depUnit.id);
            if (effectiveUsesOnly) usesOnlyIds.add(depUnit.id);

            allCandidates.push({
                id: dependency.unit.id,
                path: dependency.document.path,
                qualifiedName: depUnit.qualifiedName,
                signature: promptSig,
                intent: depIntent,
                contract: effectiveUsesOnly ? undefined : (depContract || undefined),
                sourceHash: dependency.document.sourceHash as `sha256:${string}`,
            });
        }

        if (hasExplicitContext && usesOnlyIds.size > 0) {
            allCandidates.sort((a, b) => {
                const aUsesOnly = usesOnlyIds.has(a.id) ? 1 : 0;
                const bUsesOnly = usesOnlyIds.has(b.id) ? 1 : 0;
                return aUsesOnly - bUsesOnly;
            });
        }

        const fitsBudget = (
            neighborList: readonly NeighborSignatureContext[],
            sigOnlyList: readonly NeighborSignatureContext[] = [],
            withSiblings = includeSiblingsInPrompt,
        ): boolean => Math.ceil(formatForgePrompt(neighborList, sigOnlyList, withSiblings).length / 4) <= inputBudgetTokens;

        let neighbors: NeighborSignatureContext[] = [];
        const signatureOnlyNeighbors: NeighborSignatureContext[] = [];
        const omittedNeighbors: string[] = [];

        if (allCandidates.length > 0) {
            const explicitCandidates = hasExplicitContext && usesOnlyIds.size > 0
                ? allCandidates.filter(c => !usesOnlyIds.has(c.id))
                : allCandidates;
            const usesOnlyCandidates = hasExplicitContext && usesOnlyIds.size > 0
                ? allCandidates.filter(c => usesOnlyIds.has(c.id))
                : [];

            if (fitsBudget(allCandidates)) {
                neighbors = [...allCandidates];
            } else if (explicitCandidates.length > 0 && usesOnlyCandidates.length > 0 && fitsBudget(explicitCandidates, usesOnlyCandidates)) {
                neighbors = [...explicitCandidates];
                signatureOnlyNeighbors.push(...usesOnlyCandidates);
                omittedNeighbors.push(...usesOnlyCandidates.map(c => c.qualifiedName));
            } else {
                const compactCandidates = allCandidates.map(c => ({ ...c, contract: undefined }));
                if (fitsBudget(compactCandidates)) {
                    neighbors = compactCandidates;
                } else {
                    if (includeSiblingsInPrompt && fitsBudget(compactCandidates, [], false)) {
                        includeSiblingsInPrompt = false;
                        neighbors = compactCandidates;
                    } else {
                        const omittedCandidates: NeighborSignatureContext[] = [];
                        for (let i = 0; i < compactCandidates.length; i++) {
                            const candidate = compactCandidates[i];
                            if (fitsBudget([...neighbors, candidate], [...omittedCandidates, ...compactCandidates.slice(i + 1)])) {
                                neighbors.push(candidate);
                            } else {
                                omittedCandidates.push(candidate);
                                omittedNeighbors.push(candidate.qualifiedName);
                            }
                        }
                        for (const candidate of omittedCandidates) {
                            if (fitsBudget(neighbors, [...signatureOnlyNeighbors, candidate])) {
                                signatureOnlyNeighbors.push(candidate);
                            }
                        }
                    }
                }
            }
        }

        const prompt = formatForgePrompt(neighbors, signatureOnlyNeighbors, includeSiblingsInPrompt);
        const estimatedInputTokens = Math.ceil(prompt.length / 4);

        const fingerprint: TargetFingerprint = {
            targetId,
            sourceHash: target.document.sourceHash,
            code: cleanLines(targetSource),
            intent,
            contract,
            locked: target.unit.annotation.locked === true,
            cases,
            imports: targetImports,
            context: targetContext,
            uses: targetUses,
            neighborSignatures,
            occurrence: options?.occurrence,
        };

        return {
            targetId,
            intent,
            contract,
            cases,
            retryFeedback,
            items,
            neighbors,
            omittedNeighbors,
            occurrence: options?.occurrence,
            estimatedInputTokens,
            inputBudgetTokens,
            outputBudgetTokens,
            prompt,
            fingerprint,
            boundInputs: options.boundInputs ?? true,
        };
    }

    // Standard / legacy generation packet behavior
    const context = items.slice(1).map(item =>
        `### Required context: ${item.qualifiedName} (${item.path})\n\`\`\`python\n${item.source}\n\`\`\``
    ).join('\n\n');
    const prompt = [
        `Implement exactly the Python function below.`,
        `Intent: ${intent}`,
        contract ? `Contract: ${contract}` : '',
        `Preserve its decorators, name, signature, and type annotations.`,
        `Return only one complete Python function, with no Markdown fence, imports, module statements, tests, or explanation.`,
        `Context is reference material; it does not imply an import or call dependency.`,
        context,
        `### Target: ${target.unit.qualifiedName} (${target.document.path})\n\`\`\`python\n${items[0].source}\n\`\`\``,
    ].filter(Boolean).join('\n\n');
    const estimatedInputTokens = Math.ceil(prompt.length / 4);
    const inputBudgetTokens = contextWindowTokens - outputBudgetTokens;
    if (inputBudgetTokens <= 0) throw new PacketError('The output budget must be smaller than the context window.');
    if (estimatedInputTokens > inputBudgetTokens) {
        throw new PacketError(`Packet needs about ${estimatedInputTokens} tokens but the input budget is ${inputBudgetTokens}. Required context was not truncated.`);
    }

    const neighborSignatures: Record<string, { signature: string; sourceHash: string }> = {};
    for (const item of items.slice(1)) {
        let sig = item.source.split('\n')[0] ?? '';
        if (adapter.lineCommentPrefix === '#' && sig.endsWith(':')) sig = sig.slice(0, -1).trimEnd();
        neighborSignatures[item.id] = { signature: sig, sourceHash: item.sourceHash };
    }

    const fingerprint: TargetFingerprint = {
        targetId,
        sourceHash: target.document.sourceHash,
        code: cleanLines(targetSource),
        intent,
        contract,
        locked: target.unit.annotation.locked === true,
        cases,
        imports: targetImports,
        context: targetContext,
        uses: targetUses,
        neighborSignatures,
    };

    return {
        targetId,
        intent,
        contract,
        cases,
        retryFeedback,
        items,
        estimatedInputTokens,
        inputBudgetTokens,
        outputBudgetTokens,
        prompt,
        fingerprint,
        boundInputs: options?.boundInputs ?? false,
    };
}

export function buildForgePacket(
    snapshot: HarnessSnapshot,
    sources: ReadonlyMap<string, string>,
    targetId: string,
    options?: ForgeOptions,
): GenerationPacket {
    return buildGenerationPacket(
        snapshot,
        sources,
        targetId,
        FORGE_INPUT_BUDGET_TOKENS + DEFAULT_FORGE_OUTPUT_TOKENS,
        DEFAULT_FORGE_OUTPUT_TOKENS,
        { forge: true, inputBudgetTokens: FORGE_INPUT_BUDGET_TOKENS, boundInputs: true, ...options },
    );
}

function resolveAdapter(language?: string) {
    return (language ? tryGetLanguageAdapter(language) : null) ?? getLanguageAdapter(DEFAULT_NODE_LANGUAGE);
}

export function stripModelEnvelope(value: string, language?: string): string {
    return resolveAdapter(language).stripModelEnvelope(value);
}

export function parseForgeCandidate(raw: string, language?: string): ForgeCandidate {
    return resolveAdapter(language).parseForgeCandidate(raw);
}

export function validateForgeCandidate(
    targetUnit: ParsedUnit,
    candidate: ForgeCandidate,
    language?: string,
): CandidateValidationResult {
    return resolveAdapter(language).validateForgeCandidate(targetUnit, candidate);
}
