import type { Edge, Node } from '@xyflow/react';

import {
    flowSignature, inputPorts, MAIN_FLOW, outputPorts, parseEndpoint, regionPorts, unitSignature, type CallableSignature, type Port,
} from '../../vscode-extension/src/flow';
import { analyzeProjectGraph, type GraphAnalyticsReport } from '../../vscode-extension/src/graph_analytics';
import { classFrameColumns, placeUnpositioned } from './auto_layout';
import type { AgentActivityEvent, BoardNote, ClassCohesionMetrics, ClassFrameField, FlowRegion, HarnessDocument, HarnessSnapshot, HarnessUnit, InstanceRunObservation, NodeGuardrailsReport, NodeUsageInfo, NodeVerificationResult, ObservedValue, Placeholder, SemanticGraphEdgeKind, SlateFlow, TestCase, UnitAnalytics, UnitMetrics } from './types';

const GROUP_COLORS = ['var(--strata-info)', 'var(--strata-end)', 'var(--strata-warning)', 'var(--strata-start)'];

/** Which canvas is showing: the root in Compose or Map view, or one flow. */
export type CanvasScope = { view: 'compose' | 'map'; flow: string | null };
export const ROOT_SCOPE: CanvasScope = { view: 'compose', flow: null };

export type SlateEdgeData = {
    from: string;
    to: string;
    sourceAnnotation: string | null;
    targetAnnotation: string | null;
    mismatch: boolean;
    warning?: string;
    observedValue?: ObservedValue;
    status?: 'executed' | 'failed' | 'not_executed';
    semanticKind?: SemanticGraphEdgeKind;
    inCycle?: boolean;
};

export interface BuildGraphOptions {
    /**
     * Which context links to include on the root canvas:
     * - `'all'` (default): every context edge
     * - `'none'`: no context edges
     * - `ReadonlySet<string>`: only context edges touching one of the given node IDs
     */
    contextFilter?: 'all' | 'none' | ReadonlySet<string>;
}

export type SlateNodeData = {
    label: string;
    detail: string;
    kind: 'document' | 'note' | 'module' | 'ref' | 'placeholder' | 'flow' | 'instance' | 'value' | 'viewer' | 'group' | 'folder' | 'region' | HarnessUnit['kind'];
    identity?: HarnessUnit['identity'];
    invalid?: boolean;
    stale?: boolean;
    container?: boolean;
    groupColor?: string;
    /** Node id whose document the Inspector shows (a ref's or instance's target). */
    path: string;
    unit?: HarnessUnit;
    note?: BoardNote;
    /** The node's intent, shown under its signature. */
    intent?: string;
    /** First diagnostic, shown as a warning badge. */
    problem?: string;
    /** The intent can be edited inline on the node. */
    editableIntent?: boolean;
    /** Data ports (handle ids `in:<param>`, `out`, `out:<name>`, `input:<name>`, `output:<name>`). */
    inputs?: Port[];
    outputs?: Port[];
    /** Context handles (top in, bottom out) for definition nodes on the root canvas. */
    contextPorts?: boolean;
    /** What a ref, instance, or flow node calls. */
    target?: string;
    /** Flow id to enter (flow nodes, instances of flows). */
    flowId?: string;
    broken?: boolean;
    value?: string;
    placeholder?: Placeholder;
    resolvesTo?: string | null;
    /** Find references: the target and its refs are highlighted. */
    highlighted?: boolean;
    /** Per-node verification result badge (S-513). */
    verification?: NodeVerificationResult;
    /** Derived usage info across instances and dependencies (S-502). */
    usage?: NodeUsageInfo;
    /** Execution observation for this instance/node (S-600). */
    execution?: InstanceRunObservation;
    /** Output values observed during flow execution (S-600). */
    observedOutputs?: Record<string, ObservedValue>;
    /** Input values observed during flow execution (S-601). */
    observedInputs?: Record<string, ObservedValue>;
    /** Pinned viewer observing a port or wire (S-601). */
    viewerTarget?: string;
    /** Structured cases on this node or flow (S-602). */
    cases?: TestCase[];
    /** Guardrails report (S-602). */
    guardrails?: NodeGuardrailsReport;
    /** Explicit control-flow region definition (S-800). */
    region?: FlowRegion;
    /** Control-flow region badge (`BRANCH`, `FOREACH`, `REPEAT`). */
    regionBadge?: 'BRANCH' | 'FOREACH' | 'REPEAT';
    /** Referenced child flows for a control-flow region. */
    childFlows?: string[];
    /** Class frame bases (inheritance list) for `kind: 'class'` containers. */
    classBases?: string[];
    /** Class frame decorators (e.g. `@dataclass`) for `kind: 'class'` containers. */
    classDecorators?: string[];
    /** Class frame properties / fields pinned at top of a `class` container. */
    classFields?: ClassFrameField[];
    /** Owning class frame node ID for an owned method node. */
    classOwner?: string;
    /** Number of owned method nodes inside this class frame. */
    methodCount?: number;
    /** Unit complexity/nesting/access metrics (#72). */
    metrics?: UnitMetrics;
    /** Derived graph topology & visibility tier (#71). */
    analytics?: UnitAnalytics;
    /** Class cohesion & coupling metrics for Class-as-Frame nodes (#72). */
    classCohesion?: ClassCohesionMetrics;
    /** On-node overlay annotations attached to this node (`mode === 'overlay'`). */
    annotations?: BoardNote[];
};

function compactOutsideStrings(text: string): string {
    let out = '';
    let quote: string | null = null;
    for (let index = 0; index < text.length; index++) {
        const ch = text[index];
        if (quote) {
            out += ch;
            if (ch === '\\' && index + 1 < text.length) {
                out += text[++index];
            } else if (ch === quote) {
                quote = null;
            }
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            out += ch;
        } else if (!/\s/.test(ch)) {
            out += ch;
        }
    }
    return out;
}

function unquoteAnnotation(raw: string): string {
    let text = raw.trim();
    while (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"') && !text.slice(1, -1).includes('"'))
        || (text.startsWith("'") && text.endsWith("'") && !text.slice(1, -1).includes("'")))) {
        text = text.slice(1, -1).trim();
    }
    // Preserve quotes inside Literal[...] arguments while unquoting forward-reference type names elsewhere.
    const literalSpans: string[] = [];
    const masked = text.replace(/\bLiteral\[(?:[^[\]"']|"[^"\\]*(?:\\.[^"\\]*)*"|'[^'\\]*(?:\\.[^'\\]*)*')*\]/g, match => {
        const idx = literalSpans.length;
        literalSpans.push(match);
        return `__SLATE_LIT_${idx}__`;
    });
    const unquoted = masked.replace(/"([^"\\]+)"|'([^'\\]+)'/g, (_, dq, sq) => (dq ?? sq ?? '').trim());
    return unquoted.replace(/__SLATE_LIT_(\d+)__/g, (_, idx) => literalSpans[Number(idx)] ?? '');
}

/** Stable color per annotation; untyped ("any") is grey. */
export function typeColor(annotation: string | null | undefined): string {
    const type = compactOutsideStrings(unquoteAnnotation(annotation ?? ''));
    if (!type || type === 'Any' || type === 'any') return '#7d8590';
    let hash = 0;
    for (const character of type) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
    return `hsl(${hash % 360} 70% 62%)`;
}

function normalizeType(annotation: string | null | undefined): string | null {
    const compact = compactOutsideStrings(unquoteAnnotation(annotation ?? ''));
    if (!compact || compact === 'Any' || compact === 'any') return null;
    return compact;
}

function splitTopLevelComma(text: string): string[] {
    const parts: string[] = [];
    let depth = 0;
    let quote: string | null = null;
    let start = 0;
    for (let index = 0; index < text.length; index++) {
        const ch = text[index];
        if (quote) {
            if (ch === '\\') index++;
            else if (ch === quote) quote = null;
            continue;
        }
        if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '[' || ch === '(' || ch === '{') depth++;
        else if (ch === ']' || ch === ')' || ch === '}') depth--;
        else if (ch === ',' && depth === 0) {
            parts.push(text.slice(start, index));
            start = index + 1;
        }
    }
    parts.push(text.slice(start));
    return parts.filter(Boolean);
}

function splitTopLevelUnion(type: string): string[] {
    const unwrapped = unquoteAnnotation(type);
    const parts: string[] = [];
    let depth = 0;
    let quote: string | null = null;
    let start = 0;
    for (let index = 0; index < unwrapped.length; index++) {
        const ch = unwrapped[index];
        if (quote) {
            if (ch === '\\') index++;
            else if (ch === quote) quote = null;
            continue;
        }
        if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '[' || ch === '(' || ch === '{') depth++;
        else if (ch === ']' || ch === ')' || ch === '}') depth--;
        else if (ch === '|' && depth === 0) {
            parts.push(unwrapped.slice(start, index));
            start = index + 1;
        }
    }
    parts.push(unwrapped.slice(start));
    const expanded: string[] = [];
    for (const rawPart of parts) {
        const part = unquoteAnnotation(rawPart);
        const opt = part.match(/^(?:typing\.|typing_extensions\.)?Optional\[(.+)\]$/);
        if (opt) expanded.push(...splitTopLevelUnion(opt[1]), 'None');
        else {
            const union = part.match(/^(?:typing\.|typing_extensions\.)?Union\[(.+)\]$/);
            if (union) {
                for (const member of splitTopLevelComma(union[1])) {
                    expanded.push(...splitTopLevelUnion(member));
                }
            } else expanded.push(part);
        }
    }
    return [...new Set(expanded.filter(Boolean))];
}

function canonicalAtom(atom: string): string {
    const stripped = unquoteAnnotation(atom).replace(/\b(?:typing|typing_extensions|collections\.abc|builtins)\./g, '');
    if (stripped === 'List') return 'list';
    if (stripped === 'Dict') return 'dict';
    if (stripped === 'Tuple') return 'tuple';
    if (stripped === 'Set') return 'set';
    if (stripped === 'FrozenSet') return 'frozenset';
    return stripped
        .replace(/\bList\[/g, 'list[')
        .replace(/\bDict\[/g, 'dict[')
        .replace(/\bTuple\[/g, 'tuple[')
        .replace(/\bSet\[/g, 'set[')
        .replace(/\bFrozenSet\[/g, 'frozenset[');
}

function baseCompatible(sourceBase: string, targetBase: string): boolean {
    if (sourceBase === targetBase) return true;
    if (targetBase === 'Sequence' && (sourceBase === 'list' || sourceBase === 'tuple')) return true;
    if ((targetBase === 'Iterable' || targetBase === 'Collection') && ['list', 'tuple', 'set', 'frozenset', 'dict', 'Sequence'].includes(sourceBase)) return true;
    if ((targetBase === 'Mapping' || targetBase === 'MutableMapping') && sourceBase === 'dict') return true;
    return false;
}

function normalizeLiteralToken(raw: string): string {
    const trimmed = raw.trim();
    if (trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))) {
        return `"${trimmed.slice(1, -1)}"`;
    }
    return trimmed;
}

function literalPrimitiveType(raw: string): string | null {
    const token = normalizeLiteralToken(raw);
    if (token.startsWith('"') && token.endsWith('"')) return 'str';
    if (token === 'True' || token === 'False') return 'bool';
    if (token === 'None') return 'None';
    if (/^-?\d+$/.test(token)) return 'int';
    return null;
}

function atomCompatible(sourceAtom: string, targetAtom: string): boolean {
    const source = canonicalAtom(sourceAtom);
    const target = canonicalAtom(targetAtom);
    if (!source || !target || source === 'Any' || source === 'any' || target === 'Any' || target === 'any' || target === 'object') return true;
    if (source === target) return true;
    if (source === 'int' && target === 'float') return true;
    if (source === 'bool' && (target === 'int' || target === 'float')) return true;
    const baseOf = (value: string) => value.includes('[') ? value.slice(0, value.indexOf('[')) : value;
    const argsOf = (value: string) => value.includes('[') && value.endsWith(']') ? value.slice(value.indexOf('[') + 1, -1) : null;
    const sourceBase = baseOf(source);
    const targetBase = baseOf(target);
    const sourceArgs = argsOf(source);
    const targetArgs = argsOf(target);
    if (sourceBase === 'Literal' || targetBase === 'Literal') {
        if (sourceBase === 'Literal' && targetBase === 'Literal') {
            if (sourceArgs === null || targetArgs === null) return true;
            const sLiterals = splitTopLevelComma(sourceArgs).map(normalizeLiteralToken);
            const tLiterals = new Set(splitTopLevelComma(targetArgs).map(normalizeLiteralToken));
            return sLiterals.length > 0 && sLiterals.every(lit => tLiterals.has(lit));
        }
        if (sourceBase === 'Literal' && sourceArgs !== null) {
            const sLiterals = splitTopLevelComma(sourceArgs);
            return sLiterals.length > 0 && sLiterals.every(lit => {
                const prim = literalPrimitiveType(lit);
                return prim !== null && atomCompatible(prim, target);
            });
        }
        return false;
    }
    if (!baseCompatible(sourceBase, targetBase)) return false;
    if (sourceArgs === null || targetArgs === null) return true;
    const sList = splitTopLevelComma(sourceArgs);
    const tList = splitTopLevelComma(targetArgs);
    if (sourceBase === 'tuple' && targetBase === 'tuple') {
        if (tList.length === 2 && tList[1] === '...') {
            return sList.filter(item => item !== '...').every(item => !typesMismatch(item, tList[0]));
        }
        if (sList.length === 2 && sList[1] === '...') {
            return false;
        }
    }
    if (sourceBase === 'tuple' && ['Sequence', 'Iterable', 'Collection'].includes(targetBase) && tList.length === 1) {
        const elements = sList.filter(item => item !== '...');
        return elements.length > 0 && elements.every(item => !typesMismatch(item, tList[0]));
    }
    if ((targetBase === 'Iterable' || targetBase === 'Collection') && sourceBase === 'dict' && tList.length === 1 && sList.length === 2) {
        return !typesMismatch(sList[0], tList[0]);
    }
    if (sList.length !== tList.length) return false;
    return sList.every((sArg, idx) => !typesMismatch(sArg, tList[idx]));
}

/**
 * Whether two port type annotations are incompatible (warned on the wire, never blocked).
 * Untyped (`null`, `""`, `"Any"`, `"any"`) on either side is treated as compatible.
 */
export function typesMismatch(sourceAnnotation: string | null | undefined, targetAnnotation: string | null | undefined): boolean {
    const source = normalizeType(sourceAnnotation);
    const target = normalizeType(targetAnnotation);
    if (!source || !target) return false;
    const sourceMembers = splitTopLevelUnion(source);
    const targetMembers = splitTopLevelUnion(target);
    return !sourceMembers.every(sourceMember => targetMembers.some(targetMember => atomCompatible(sourceMember, targetMember)));
}

export function nodeIdOf(documentPath: string): string {
    return documentPath.replace(/^slate\/nodes\//, '').replace(/\.json$/, '');
}

function folderOf(nodeId: string): string {
    return nodeId.includes('/') ? nodeId.slice(0, nodeId.lastIndexOf('/')) : '';
}

const flowOf = (snapshot: HarnessSnapshot, id: string): SlateFlow | null =>
    snapshot.flows?.find(item => item.id === id)?.flow ?? null;

/** Every callable target: node definitions, class constructors, library units, and flows (main excluded). */
export function callables(snapshot: HarnessSnapshot): Map<string, { signature: CallableSignature; unit?: HarnessUnit; detail: string; group: 'node' | 'flow' | 'library' }> {
    const result = new Map<string, { signature: CallableSignature; unit?: HarnessUnit; detail: string; group: 'node' | 'flow' | 'library' }>();
    const ownedInitByOwner = new Map<string, HarnessUnit>();
    for (const document of snapshot.documents) {
        if (!document.classOwner) continue;
        const top = document.units.find(unit => unit.parentId === null);
        if (top && (top.name === '__init__' || top.name === 'constructor')) {
            ownedInitByOwner.set(document.classOwner, top);
        }
    }
    for (const document of snapshot.documents) {
        if (document.nodeKind === 'prelude' || document.nodeKind === 'epilogue' || document.nodeKind === 'type') continue;
        const top = document.units.find(unit => unit.parentId === null);
        if (!top) continue;
        if (document.nodeKind === 'class' || top.kind === 'class') {
            const docNodeId = nodeIdOf(document.path);
            const ownedInit = ownedInitByOwner.get(docNodeId);
            const sig = ownedInit
                ? {
                    name: top.name,
                    params: ownedInit.name === '__init__'
                        ? (ownedInit.params ?? []).filter((p, idx) => !(idx === 0 && (p.name === 'self' || p.name === 'cls')))
                        : (ownedInit.params ?? []).filter(p => p.name !== 'this'),
                    returns: top.name,
                }
                : unitSignature(top, document.units);
            result.set(top.id, { signature: sig, unit: top, detail: top.signature ?? `class ${top.name}`, group: 'node' });
            continue;
        }
        result.set(top.id, { signature: unitSignature(top, document.units), unit: top, detail: top.signature ?? `class ${top.name}`, group: 'node' });
    }
    for (const document of snapshot.library ?? []) {
        for (const unit of document.units.filter(item => item.parentId === null)) {
            result.set(unit.id, { signature: unitSignature(unit, document.units), unit, detail: `${document.path} · ${unit.signature ?? `class ${unit.name}`}`, group: 'library' });
        }
    }
    for (const item of snapshot.flows ?? []) {
        if (item.flow && item.id !== MAIN_FLOW) result.set(item.id, { signature: flowSignature(item.flow), detail: `flow ${item.id}`, group: 'flow' });
    }
    return result;
}

function portsOf(signature: CallableSignature | undefined): { inputs: Port[]; outputs: Port[] } {
    return signature ? { inputs: inputPorts(signature), outputs: outputPorts(signature) } : { inputs: [], outputs: [] };
}

function directChildren(units: HarnessUnit[], parentId: string): HarnessUnit[] {
    return units.filter(unit => unit.parentId === parentId);
}

/** Root canvas definitions: functions, class frame containers + nested owned methods, and legacy classes. */
function buildDefinitionNodes(
    snapshot: HarnessSnapshot,
    nodes: Node<SlateNodeData>[],
    map: boolean,
    analyticsReport?: GraphAnalyticsReport,
): void {
    const folders = [...new Set(snapshot.documents.map(document => folderOf(nodeIdOf(document.path))))].sort();
    const rows = new Map<string, number>();
    const positions = map ? snapshot.mapPositions ?? {} : snapshot.layout ?? {};
    const targets = callables(snapshot);
    const ownedByClass = new Map<string, HarnessDocument[]>();
    const classFrameIds = new Set<string>();
    for (const doc of snapshot.documents) {
        if (doc.nodeKind === 'class') {
            classFrameIds.add(nodeIdOf(doc.path));
        }
        if (doc.classOwner) {
            const list = ownedByClass.get(doc.classOwner) ?? [];
            list.push(doc);
            ownedByClass.set(doc.classOwner, list);
        }
    }
    for (const [, list] of ownedByClass) {
        list.sort((left, right) => {
            const lName = left.units[0]?.name ?? '';
            const rName = right.units[0]?.name ?? '';
            if (lName === '__init__' || lName === 'constructor') {
                if (rName !== '__init__' && rName !== 'constructor') return -1;
            }
            if (rName === '__init__' || rName === 'constructor') {
                if (lName !== '__init__' && lName !== 'constructor') return 1;
            }
            return nodeIdOf(left.path).localeCompare(nodeIdOf(right.path));
        });
    }
    if (map) {
        folders.forEach((folder, column) => nodes.push({
            id: `folder:${folder}`, type: 'slate', draggable: false, selectable: false,
            position: { x: 80 + column * 340, y: 10 },
            data: { label: folder ? `${folder}/` : 'root', detail: '', kind: 'folder', groupColor: GROUP_COLORS[column % GROUP_COLORS.length], path: folder },
        }));
    }
    for (const document of snapshot.documents) {
        const nodeId = nodeIdOf(document.path);
        if (!map && document.classOwner && classFrameIds.has(document.classOwner)) {
            continue;
        }
        const folder = folderOf(nodeId);
        const column = folders.indexOf(folder);
        const row = rows.get(folder) ?? 0;
        const groupColor = GROUP_COLORS[column % GROUP_COLORS.length];
        // A Compose function node with two ports and a two-line intent renders about 170px tall;
        // the pitch leaves clearance so the next row never covers its bottom context handle.
        const rowPitch = map ? 150 : 200;
        const fallback = { x: 80 + column * 340, y: (map ? 70 : 60) + row * rowPitch };
        if (document.nodeKind === 'prelude' || document.nodeKind === 'epilogue') {
            // Module state: a small node showing the statement it starts with.
            rows.set(folder, row + 1);
            const firstLine = (document.source ?? '').split('\n').find(line => line.trim() && !line.trim().startsWith('#'));
            nodes.push({
                id: nodeId, type: 'slate', position: positions[nodeId] ?? fallback,
                data: {
                    label: document.nodeKind === 'prelude' ? 'module state' : 'module tail', detail: firstLine?.trim() ?? '',
                    kind: 'module', invalid: !document.valid, stale: document.stale, groupColor, path: nodeId,
                    problem: document.diagnostics[0]?.message,
                },
            });
            continue;
        }
        const top = document.units.find(unit => unit.parentId === null);
        const id = top?.id ?? document.id;
        const isClassFrame = document.nodeKind === 'class';
        const ownedDocs = isClassFrame && !map ? (ownedByClass.get(nodeId) ?? []) : [];
        const children = !isClassFrame && top && !map ? directChildren(document.units, top.id) : [];
        const isClass = (isClassFrame || top?.kind === 'class') && !map;
        const classMeta = document.classMeta;
        const intent = typeof top?.annotation?.intent === 'string' ? top.annotation.intent : '';
        const frameHeaderHeight = isClassFrame
            ? 84
                + (classMeta?.decorators?.length ? 22 : 0)
                + (classMeta?.fields?.length ? Math.min(classMeta.fields.length, 4) * 20 + 22 : 0)
                + (intent ? 26 : 0)
            : 58;
        const methodSpacing = 148;
        const methodColumns = classFrameColumns(ownedDocs.length);
        const methodColumnWidth = 284;
        const ports = map ? { inputs: [], outputs: [] } : portsOf(top ? targets.get(top.id)?.signature : undefined);
        const ownedPositions = ownedDocs.map((ownedDoc, index) => {
            const mId = nodeIdOf(ownedDoc.path);
            const mTop = ownedDoc.units.find(unit => unit.parentId === null);
            return positions[mTop?.id ?? mId] ?? {
                x: 24 + (index % methodColumns) * methodColumnWidth,
                y: frameHeaderHeight + Math.floor(index / methodColumns) * methodSpacing,
            };
        });
        const childPositions = children.map((unit, index) => positions[unit.id] ?? { x: 28, y: 58 + index * 96 });
        const maxOwnedRight = ownedPositions.reduce((max, p) => Math.max(max, p.x + 260 + 24), 0);
        const maxOwnedBottom = ownedPositions.reduce((max, p) => Math.max(max, p.y + methodSpacing + 18), 0);
        const maxChildRight = childPositions.reduce((max, p) => Math.max(max, p.x + 260 + 28), 0);
        const maxChildBottom = childPositions.reduce((max, p) => Math.max(max, p.y + 96 + 14), 0);
        const height = isClassFrame && !map
            ? Math.max(frameHeaderHeight + 36, maxOwnedBottom)
            : isClass ? Math.max(132, children.length * 96 + 72, maxChildBottom) : 0;
        const frameWidth = isClassFrame
            ? Math.max(336, maxOwnedRight)
            : Math.max(320, maxChildRight);
        rows.set(folder, row + (isClass ? Math.max(1, Math.ceil(height / rowPitch)) : 1) + (!isClass && ports.inputs.length > 2 ? 1 : 0));
        nodes.push({
            id,
            type: 'slate',
            position: positions[id] ?? fallback,
            style: isClass ? { width: frameWidth, height } : undefined,
            data: {
                label: top?.name ?? nodeId,
                detail: top?.signature ?? (isClassFrame ? `class ${top?.name ?? nodeId}` : (top ? top.qualifiedName : 'unreadable node')),
                kind: isClassFrame ? 'class' : (top?.kind ?? 'document'),
                identity: top?.identity,
                invalid: !document.valid,
                stale: document.stale,
                container: isClass,
                groupColor,
                path: nodeId,
                classOwner: document.classOwner,
                unit: top,
                intent,
                editableIntent: Boolean(top) && !map && (!isClass || isClassFrame),
                classBases: classMeta?.bases,
                classDecorators: classMeta?.decorators,
                classFields: classMeta?.fields,
                methodCount: isClassFrame ? ownedDocs.length : children.length,
                problem: document.diagnostics[0]?.message,
                verification: snapshot.verifications?.[nodeId] ?? document.verification,
                usage: snapshot.usages?.[nodeId] ?? document.usage,
                metrics: document.metrics,
                analytics: document.analytics ?? analyticsReport?.nodes[nodeId],
                classCohesion: document.classCohesion ?? snapshot.classCohesion?.[nodeId],
                cases: document.cases,
                guardrails: snapshot.guardrails?.[nodeId] ?? document.guardrails,
                execution: snapshot.execution?.observations.find(obs => obs.instanceId === nodeId || obs.instanceId === id),
                observedOutputs: snapshot.execution?.observations.find(obs => obs.instanceId === nodeId || obs.instanceId === id)?.outputs,
                ...(isClassFrame ? { inputs: [], outputs: [] } : ports),
                contextPorts: Boolean(top) && !map && !isClassFrame,
            },
        });
        ownedDocs.forEach((ownedDoc, index) => {
            const mId = nodeIdOf(ownedDoc.path);
            const mTop = ownedDoc.units.find(unit => unit.parentId === null);
            const mPorts = portsOf(mTop ? targets.get(mTop.id)?.signature : undefined);
            const mIntent = typeof mTop?.annotation?.intent === 'string' ? mTop.annotation.intent : '';
            const mObs = snapshot.execution?.observations.find(obs => obs.instanceId === mId || obs.instanceId === (mTop?.id ?? mId));
            nodes.push({
                id: mTop?.id ?? mId,
                type: 'slate',
                parentId: id,
                extent: 'parent',
                position: ownedPositions[index],
                data: {
                    label: mTop?.name ?? mId.split('/').pop() ?? mId,
                    detail: mTop?.signature ?? (mTop ? mTop.qualifiedName : 'unreadable method'),
                    kind: 'method',
                    identity: mTop?.identity,
                    invalid: !ownedDoc.valid,
                    stale: ownedDoc.stale,
                    groupColor,
                    path: mId,
                    classOwner: nodeId,
                    unit: mTop,
                    intent: mIntent,
                    editableIntent: Boolean(mTop),
                    problem: ownedDoc.diagnostics[0]?.message,
                    verification: snapshot.verifications?.[mId] ?? ownedDoc.verification,
                    usage: snapshot.usages?.[mId] ?? ownedDoc.usage,
                    metrics: ownedDoc.metrics,
                    analytics: ownedDoc.analytics ?? analyticsReport?.nodes[mId],
                    cases: ownedDoc.cases,
                    guardrails: snapshot.guardrails?.[mId] ?? ownedDoc.guardrails,
                    execution: mObs,
                    observedOutputs: mObs?.outputs,
                    ...mPorts,
                    contextPorts: Boolean(mTop),
                },
            });
        });
        children.forEach((unit, index) => nodes.push({
            id: unit.id,
            type: 'slate',
            parentId: id,
            extent: 'parent',
            position: childPositions[index],
            data: {
                label: unit.name,
                detail: unit.signature ?? unit.qualifiedName,
                kind: unit.kind,
                identity: unit.identity,
                stale: document.stale,
                groupColor,
                path: nodeId,
                unit,
            },
        }));
    }
}

/** A node for something that calls a target: a ref on the root canvas, or an instance in a flow. */
function callerNode(
    snapshot: HarnessSnapshot,
    targets: ReturnType<typeof callables>,
    id: string,
    target: string,
    kind: 'ref' | 'instance',
    position: { x: number; y: number },
): Node<SlateNodeData> {
    const callable = targets.get(target);
    const flowId = callable?.group === 'flow' ? target : undefined;
    const execution = snapshot.execution?.observations.find(obs => obs.instanceId === id);
    return {
        id, type: 'slate', position,
        data: {
            label: callable?.signature.name ?? target.split(/[/:]/).pop() ?? target,
            detail: callable ? `${kind === 'ref' ? '→ ' : ''}${target}` : `missing: ${target}`,
            kind, broken: !callable, path: callable?.group === 'node' ? target : '', unit: callable?.group === 'node' ? callable.unit : undefined,
            target, flowId, groupColor: flowId ? 'var(--strata-warning)' : callable?.group === 'library' ? 'var(--strata-text-secondary)' : undefined,
            usage: callable?.group === 'node' ? snapshot.usages?.[target] : undefined,
            guardrails: callable?.group === 'node' ? snapshot.guardrails?.[target] : undefined,
            cases: flowId ? snapshot.flows?.find(f => f.id === flowId)?.flow?.cases : undefined,
            execution,
            observedOutputs: execution?.outputs,
            ...portsOf(callable?.signature),
        },
    };
}

function valueNode(snapshot: HarnessSnapshot, id: string, value: unknown, position: { x: number; y: number }): Node<SlateNodeData> {
    const execution = snapshot.execution?.observations.find(obs => obs.instanceId === id);
    const valueStr = typeof value === 'string' ? value : JSON.stringify(value ?? null);
    return {
        id, type: 'slate', position,
        data: {
            label: 'value', detail: valueStr, kind: 'value', value: valueStr, path: '',
            outputs: [{ id: 'out', name: 'value', annotation: null }],
            execution,
            observedOutputs: execution?.outputs,
        },
    };
}

function viewerNode(snapshot: HarnessSnapshot, id: string, targetEndpoint: string | undefined, position: { x: number; y: number }): Node<SlateNodeData> {
    const execution = snapshot.execution?.observations.find(obs => obs.instanceId === id);
    return {
        id, type: 'slate', position,
        data: {
            label: 'viewer', detail: targetEndpoint ?? 'Live value viewer', kind: 'viewer', path: '',
            inputs: [{ id: 'in', name: 'in', annotation: null }],
            execution,
            observedInputs: execution?.inputs,
            viewerTarget: targetEndpoint,
        },
    };
}

function regionNode(
    snapshot: HarnessSnapshot,
    targets: ReturnType<typeof callables>,
    region: FlowRegion,
    position: { x: number; y: number },
): Node<SlateNodeData> {
    const flowLookup = (id: string): SlateFlow | undefined => {
        const cleanId = id.startsWith('flow:') ? id.slice('flow:'.length) : id;
        const found = flowOf(snapshot, cleanId);
        if (found) return found;
        const callable = targets.get(cleanId) ?? targets.get(id);
        if (callable) {
            return {
                name: callable.signature.name,
                inputs: callable.signature.params
                    .filter(p => p.kind === 'positional' || p.kind === 'keyword')
                    .map(p => ({ name: p.name, annotation: p.annotation })),
                outputs: callable.signature.outputs ?? [{ name: 'out', annotation: callable.signature.returns }],
                instances: [],
                wires: [],
                extra: {},
            };
        }
        return undefined;
    };

    let ports: { inputs: Port[]; outputs: Port[] } = { inputs: [], outputs: [] };
    let broken = false;
    let problem: string | undefined;
    try {
        ports = regionPorts(region, flowLookup);
    } catch (err) {
        broken = true;
        problem = err instanceof Error ? err.message : String(err);
    }

    const badge = region.kind.toUpperCase() as 'BRANCH' | 'FOREACH' | 'REPEAT';
    const childFlows = region.kind === 'branch'
        ? (region.elseFlow ? [region.thenFlow, region.elseFlow] : [region.thenFlow])
        : [region.bodyFlow];
    const primaryFlow = region.kind === 'branch' ? region.thenFlow : region.bodyFlow;
    const detail = region.kind === 'branch'
        ? `then: ${region.thenFlow}${region.elseFlow ? ` · else: ${region.elseFlow}` : ''}`
        : region.kind === 'foreach'
        ? `body: ${region.bodyFlow}${region.maxIterations ? ` (≤${region.maxIterations})` : ''}`
        : `body: ${region.bodyFlow} (≤${region.maxIterations})`;
    const groupColor = region.kind === 'branch' ? 'var(--strata-warning)'
        : region.kind === 'foreach' ? 'var(--strata-accent-cyan)' : 'var(--strata-accent)';
    const execution = snapshot.execution?.observations.find(obs => obs.instanceId === region.id);

    return {
        id: region.id,
        type: 'slate',
        position,
        data: {
            label: region.label ?? region.id,
            detail,
            kind: 'region',
            region,
            regionBadge: badge,
            childFlows,
            flowId: primaryFlow,
            target: primaryFlow,
            broken,
            problem,
            path: '',
            groupColor,
            execution,
            observedOutputs: execution?.outputs,
            observedInputs: execution?.inputs,
            ...ports,
        },
    };
}

function dataEdges(
    flow: SlateFlow,
    byId: ReadonlyMap<string, Node<SlateNodeData>>,
    snapshot?: HarnessSnapshot,
): Edge[] {
    const nodeFor = (endpoint: string, side: 'from' | 'to') => {
        const { instance, port } = parseEndpoint(endpoint);
        if (instance === null) {
            return { node: side === 'from' ? '__input' : '__output', handle: port };
        }
        const ports = side === 'from' ? byId.get(instance)?.data.outputs : byId.get(instance)?.data.inputs;
        if (side === 'from' && ports && ports.length === 1 && (port === 'out' || port === `out:${ports[0].name}`)) {
            return { node: instance, handle: ports[0].id };
        }
        return { node: instance, handle: port };
    };
    const annotationOf = (endpoint: string, side: 'from' | 'to'): string | null => {
        const { instance, port } = parseEndpoint(endpoint);
        if (instance === null) {
            if (side === 'from') return flow.inputs.find(input => `input:${input.name}` === port)?.annotation ?? null;
            return flow.outputs.find(output => `output:${output.name}` === port)?.annotation ?? null;
        }
        const ports = side === 'from' ? byId.get(instance)?.data.outputs : byId.get(instance)?.data.inputs;
        if (side === 'from' && ports && ports.length === 1 && (port === 'out' || port === `out:${ports[0].name}`)) {
            return ports[0].annotation ?? null;
        }
        return ports?.find(item => item.id === port)?.annotation ?? null;
    };
    return flow.wires.flatMap(wire => {
        const from = nodeFor(wire.from, 'from');
        const to = nodeFor(wire.to, 'to');
        if (!byId.has(from.node) || !byId.has(to.node)) return [];
        const sourceAnnotation = annotationOf(wire.from, 'from');
        const targetAnnotation = annotationOf(wire.to, 'to');
        const mismatch = typesMismatch(sourceAnnotation, targetAnnotation);
        const warning = mismatch ? `${sourceAnnotation} → ${targetAnnotation}` : undefined;

        // Extract live observed value and execution status across wire
        let observedValue: ObservedValue | undefined;
        let status: 'executed' | 'failed' | 'not_executed' | undefined;
        if (snapshot?.execution) {
            const { instance, port } = parseEndpoint(wire.from);
            if (instance !== null) {
                const obs = snapshot.execution.observations.find(o => o.instanceId === instance);
                if (obs) {
                    status = obs.status;
                    const cleanPort = port.replace(/^out:/, '');
                    observedValue = obs.outputs?.[cleanPort] ?? obs.outputs?.out ?? (obs.outputs ? Object.values(obs.outputs)[0] : undefined);
                }
            } else if (wire.from.startsWith('input:')) {
                const inputName = wire.from.slice('input:'.length);
                if (snapshot.execution.flowOutputs?.[inputName]) {
                    observedValue = snapshot.execution.flowOutputs[inputName];
                    status = 'executed';
                }
            }
        }

        let labelText = warning ? `⚠ ${warning}` : undefined;
        if (!labelText && observedValue) {
            labelText = observedValue.repr.length > 24 ? `${observedValue.repr.slice(0, 22)}…` : observedValue.repr;
        } else if (!labelText && status === 'failed') {
            labelText = '⚠ error';
        } else if (!labelText && status === 'not_executed') {
            labelText = '⊘ skipped';
        }

        return [{
            id: `data:${wire.from}->${wire.to}`,
            source: from.node, sourceHandle: from.handle, target: to.node, targetHandle: to.handle,
            className: `slate-edge slate-edge--data${mismatch ? ' slate-edge--mismatch' : ''}${observedValue ? ' slate-edge--has-value' : ''}`,
            style: mismatch
                ? { stroke: 'var(--strata-warning)', strokeWidth: 2, strokeDasharray: '6 4' }
                : { stroke: typeColor(sourceAnnotation), strokeWidth: observedValue ? 2.5 : 2 },
            ...(labelText ? {
                label: labelText,
                labelStyle: { fill: warning || status === 'failed' ? 'var(--strata-warning)' : status === 'not_executed' ? 'var(--strata-text-muted)' : 'var(--strata-accent-cyan)', fontSize: 10, fontWeight: 600 },
                labelShowBg: true,
                labelBgStyle: { fill: 'var(--strata-layer-01)', fillOpacity: 0.95 }
            } : {}),
            data: { from: wire.from, to: wire.to, sourceAnnotation, targetAnnotation, mismatch, ...(warning ? { warning } : {}), observedValue, status } satisfies SlateEdgeData,
        }];
    });
}

function buildRoot(snapshot: HarnessSnapshot, nodes: Node<SlateNodeData>[], edges: Edge[]): void {
    buildDefinitionNodes(snapshot, nodes, false);
    const targets = callables(snapshot);
    const layout = snapshot.layout ?? {};
    const nodeIds = snapshot.documents.map(document => nodeIdOf(document.path));
    const definitionIds = new Set(nodes.map(node => node.id));
    const main = flowOf(snapshot, MAIN_FLOW);
    const refs = new Map<string, string>();
    for (const instance of main?.instances ?? []) {
        if (instance.kind === 'value' || !instance.node) continue;
        if (definitionIds.has(instance.id) || instance.id.startsWith('flow:')) continue;
        refs.set(instance.id, instance.node);
    }
    for (const ref of snapshot.refs ?? []) {
        refs.set(ref.id, ref.target);
    }
    [...refs.entries()].forEach(([id, target], index) =>
        nodes.push(callerNode(snapshot, targets, id, target, 'ref', layout[id] ?? { x: 760, y: 360 + index * 120 })));
    (snapshot.placeholders ?? []).forEach((placeholder, index) => {
        const matches = nodeIds.filter(id => id === placeholder.name || id.split('/').pop() === placeholder.name);
        const resolvesTo = matches.length === 1 ? matches[0] : null;
        nodes.push({
            id: placeholder.id, type: 'slate', position: layout[placeholder.id] ?? { x: 760, y: 60 + index * 110 },
            data: {
                label: placeholder.name, detail: resolvesTo ? `→ ${resolvesTo}` : 'not defined yet', kind: 'placeholder',
                path: '', placeholder, resolvesTo,
            },
        });
    });
    (snapshot.flows ?? []).filter(item => item.id !== MAIN_FLOW).forEach((item, index) => {
        const id = `flow:${item.id}`;
        nodes.push({
            id, type: 'slate', position: layout[id] ?? { x: 1080, y: 60 + index * 170 },
            data: {
                label: item.flow?.name ?? item.id, detail: item.flow ? `flow · ${item.flow.instances.length} nodes` : `unreadable: ${item.problem}`,
                kind: 'flow', flowId: item.id, target: item.id, invalid: !item.flow, path: '', groupColor: 'var(--strata-warning)',
                ...portsOf(item.flow ? flowSignature(item.flow) : undefined),
            },
        });
    });
    if (main) {
        main.instances.filter(instance => instance.kind === 'value')
            .forEach((instance, index) => nodes.push(valueNode(snapshot, instance.id, instance.value ?? '', layout[instance.id] ?? { x: 760, y: 600 + index * 90 })));
        main.instances.filter(instance => instance.kind === 'viewer')
            .forEach((instance, index) => {
                const targetWire = main.wires.find(w => w.to === `${instance.id}.in` || w.to === `${instance.id}.in:in`)?.from;
                nodes.push(viewerNode(snapshot, instance.id, targetWire, layout[instance.id] ?? { x: 760, y: 720 + index * 90 }));
            });
        (main.regions ?? []).forEach((region, index) => {
            nodes.push(regionNode(snapshot, targets, region, layout[region.id] ?? { x: 760, y: 840 + index * 190 }));
        });
        const byId = new Map(nodes.map(node => [node.id, node]));
        edges.push(...dataEdges(main, byId, snapshot));
    }
}

function buildFlow(snapshot: HarnessSnapshot, flowId: string, nodes: Node<SlateNodeData>[], edges: Edge[]): void {
    const flow = flowOf(snapshot, flowId);
    if (!flow) return;
    const targets = callables(snapshot);
    const positions = snapshot.flowPositions?.[flowId] ?? {};
    const groupPort = (prefix: string) => (port: { name: string; annotation: string | null }): Port => ({ id: `${prefix}:${port.name}`, name: port.name, annotation: port.annotation });
    const empty = (prefix: string): Port => ({ id: `${prefix}:+`, name: '+', annotation: null, optional: true });
    const totalItems = flow.instances.length + (flow.regions?.length ?? 0);
    nodes.push({
        id: '__input', type: 'slate', position: positions.__input ?? { x: 40, y: 120 },
        data: { label: 'Group input', detail: flow.name, kind: 'group', path: '', outputs: [...flow.inputs.map(groupPort('input')), empty('input')] },
    });
    nodes.push({
        id: '__output', type: 'slate', position: positions.__output ?? { x: 360 + Math.ceil(totalItems / 3) * 300, y: 120 },
        data: { label: 'Group output', detail: flow.name, kind: 'group', path: '', inputs: [...flow.outputs.map(groupPort('output')), empty('output')] },
    });
    flow.instances.forEach((instance, index) => {
        const position = positions[instance.id] ?? { x: 340 + Math.floor(index / 3) * 300, y: 40 + (index % 3) * 190 };
        const targetWire = flow.wires.find(w => w.to === `${instance.id}.in` || w.to === `${instance.id}.in:in`)?.from;
        nodes.push(instance.kind === 'value'
            ? valueNode(snapshot, instance.id, instance.value ?? '', position)
            : instance.kind === 'viewer'
            ? viewerNode(snapshot, instance.id, targetWire, position)
            : callerNode(snapshot, targets, instance.id, instance.node!, 'instance', position));
    });
    (flow.regions ?? []).forEach((region, rIdx) => {
        const index = flow.instances.length + rIdx;
        const position = positions[region.id] ?? { x: 340 + Math.floor(index / 3) * 300, y: 40 + (index % 3) * 190 };
        nodes.push(regionNode(snapshot, targets, region, position));
    });
    const byId = new Map(nodes.map(node => [node.id, node]));
    edges.push(...dataEdges(flow, byId, snapshot));
}

/** Ids with a saved position on this canvas; everything else gets a packed fallback spot (#85). */
export function savedPositionIds(snapshot: HarnessSnapshot, scope: CanvasScope): Set<string> {
    const positions = scope.flow ? snapshot.flowPositions?.[scope.flow]
        : scope.view === 'map' ? snapshot.mapPositions : snapshot.layout;
    return new Set(Object.keys(positions ?? {}));
}

/** Snapshot with `positions` merged into the scope's saved layout (optimistic local copy of a layout write). */
export function mergeScopePositions(snapshot: HarnessSnapshot, scope: CanvasScope, positions: Record<string, { x: number; y: number }>): HarnessSnapshot {
    if (!Object.keys(positions).length) return snapshot;
    if (scope.flow) {
        const flowPositions = { ...(snapshot.flowPositions ?? {}) };
        flowPositions[scope.flow] = { ...(flowPositions[scope.flow] ?? {}), ...positions };
        return { ...snapshot, flowPositions };
    }
    if (scope.view === 'map') return { ...snapshot, mapPositions: { ...(snapshot.mapPositions ?? {}), ...positions } };
    return { ...snapshot, layout: { ...(snapshot.layout ?? {}), ...positions } };
}

export function buildGraph(
    snapshot: HarnessSnapshot,
    scope: CanvasScope = ROOT_SCOPE,
    options?: BuildGraphOptions,
): { nodes: Node<SlateNodeData>[]; edges: Edge[]; totalContextEdges?: number } {
    const nodes: Node<SlateNodeData>[] = [];
    const edges: Edge[] = [];
    const saved = savedPositionIds(snapshot, scope);
    if (scope.flow) {
        buildFlow(snapshot, scope.flow, nodes, edges);
        attachOverlayAnnotations(snapshot, nodes, scope.flow);
        placeUnpositioned(nodes, saved, { flow: true, edges });
        return { nodes, edges };
    }
    if (scope.view === 'map') {
        const analytics = analyzeProjectGraph(
            { documents: snapshot.documents, flows: snapshot.flows },
            { includePercolation: false, includeImpactSets: false },
        );
        buildDefinitionNodes(snapshot, nodes, true, analytics);
        attachOverlayAnnotations(snapshot, nodes, null);
        placeUnpositioned(nodes, saved);
        const rfIdByNodeId = new Map<string, string>();
        for (const n of nodes) {
            if (n.data.path) rfIdByNodeId.set(n.data.path, n.id);
        }
        for (const edge of analytics.edges) {
            if (edge.kind !== 'extends' && edge.kind !== 'type' && edge.kind !== 'uses') continue;
            const srcId = rfIdByNodeId.get(edge.source);
            const dstId = rfIdByNodeId.get(edge.target);
            if (!srcId || !dstId || srcId === dstId) continue;
            const stroke = edge.inCycle
                ? 'var(--strata-error, #ff6b6b)'
                : edge.kind === 'extends'
                    ? 'var(--strata-info, #62d9ff)'
                    : edge.kind === 'type'
                        ? 'var(--strata-interactive, #8b9dff)'
                        : 'var(--strata-text-secondary, #9da5ad)';
            edges.push({
                id: `semantic:${edge.kind}:${edge.source}:${edge.target}`,
                source: srcId,
                sourceHandle: 'sem-out',
                target: dstId,
                targetHandle: 'sem-in',
                type: 'smoothstep',
                className: `slate-edge slate-edge--semantic slate-edge--${edge.kind}${edge.inCycle ? ' slate-edge--cycle' : ''}`,
                style: {
                    stroke,
                    strokeWidth: edge.kind === 'extends' ? 2.8 : 1.8,
                    ...(edge.kind === 'type' ? { strokeDasharray: '6 4' } : {}),
                },
                data: {
                    from: edge.source,
                    to: edge.target,
                    sourceAnnotation: null,
                    targetAnnotation: null,
                    mismatch: false,
                    semanticKind: edge.kind,
                    inCycle: edge.inCycle,
                } satisfies SlateEdgeData,
            });
        }
        return { nodes, edges };
    }
    const allHaveAnalytics = snapshot.documents.every(d => d.analytics !== undefined);
    const composeAnalytics = allHaveAnalytics
        ? null
        : analyzeProjectGraph({ documents: snapshot.documents, flows: snapshot.flows }, { includePercolation: false, includeImpactSets: false });
    buildRoot(snapshot, nodes, edges);
    for (const n of nodes) {
        if (!n.data.path) continue;
        const doc = snapshot.documents.find(d => nodeIdOf(d.path) === n.data.path);
        if (doc?.metrics) n.data.metrics = doc.metrics;
        n.data.analytics = doc?.analytics ?? composeAnalytics?.nodes[n.data.path];
        n.data.classCohesion = doc?.classCohesion ?? snapshot.classCohesion?.[n.data.path];
    }
    const totalContextEdges = addNotesAndEdges(snapshot, nodes, edges, options?.contextFilter ?? 'all');
    placeUnpositioned(nodes, saved);
    return { nodes, edges, ...(options?.contextFilter && options.contextFilter !== 'all' ? { totalContextEdges } : {}) };
}

function rootOwnedIds(snapshot: HarnessSnapshot): Set<string> {
    const owned = new Set<string>();
    for (const doc of snapshot.documents) {
        const docNodeId = nodeIdOf(doc.path);
        if (docNodeId) owned.add(docNodeId);
        for (const unit of doc.units) owned.add(unit.id);
    }
    for (const entry of snapshot.flows ?? []) {
        owned.add(entry.id);
        owned.add(`flow:${entry.id}`);
        if (entry.id === MAIN_FLOW && entry.flow) {
            for (const inst of entry.flow.instances) owned.add(inst.id);
            for (const region of entry.flow.regions ?? []) owned.add(region.id);
        }
    }
    for (const ph of snapshot.placeholders ?? []) owned.add(ph.id);
    for (const ref of snapshot.refs ?? []) owned.add(ref.id);
    return owned;
}

function uniqueSubflowLocalIdOwner(snapshot: HarnessSnapshot, localId: string): string | null {
    let ownerFlow: string | null = null;
    for (const entry of snapshot.flows ?? []) {
        if (entry.id === MAIN_FLOW || !entry.flow) continue;
        const hasItem = entry.flow.instances.some(inst => inst.id === localId)
            || (entry.flow.regions?.some(region => region.id === localId) ?? false);
        if (!hasItem) continue;
        if (ownerFlow !== null && ownerFlow !== entry.id) return null; // ambiguous across multiple subflows
        ownerFlow = entry.id;
    }
    return ownerFlow;
}

export function formatFlowTarget(flowId: string): string {
    return `flow-card:${flowId}`;
}

export function formatFlowItemTarget(flowId: string, itemId: string): string {
    return `flow-item:${encodeURIComponent(flowId)}:${encodeURIComponent(itemId)}`;
}

function parseFlowItemTarget(attachedTo: string): { flowId: string; itemId: string } | null {
    if (!attachedTo.startsWith('flow-item:')) return null;
    const rest = attachedTo.slice('flow-item:'.length);
    const sep = rest.indexOf(':');
    if (sep <= 0 || sep === rest.length - 1) return null;
    try {
        const flowId = decodeURIComponent(rest.slice(0, sep));
        const itemId = decodeURIComponent(rest.slice(sep + 1));
        return flowId && itemId ? { flowId, itemId } : null;
    } catch {
        return null;
    }
}

function attachOverlayAnnotations(
    snapshot: HarnessSnapshot,
    nodes: Node<SlateNodeData>[],
    flowScope: string | null = null,
): Set<string> {
    const attachedIds = new Set<string>();
    const overlays = (snapshot.notes ?? []).filter((note): note is BoardNote & { attachedTo: string } => note.mode === 'overlay' && Boolean(note.attachedTo));
    if (overlays.length === 0) return attachedIds;
    const exactFlowIds = new Set((snapshot.flows ?? []).map(entry => entry.id));
    const placeholderIds = new Set((snapshot.placeholders ?? []).map(ph => ph.id));
    const rootOwned = flowScope ? rootOwnedIds(snapshot) : null;
    for (const node of nodes) {
        if (node.data.kind === 'note' || node.data.kind === 'folder' || node.data.kind === 'group') continue;
        const effectiveFlow = flowScope ?? MAIN_FLOW;
        const canonicalFlowItemId = formatFlowItemTarget(effectiveFlow, node.id);
        const legacyFlowItemId = `flow:${effectiveFlow}:${node.id}`;
        const legacyCollidesWithFlowCard = exactFlowIds.has(`${effectiveFlow}:${node.id}`);
        const matchKeys = new Set<string>();
        const canMatchUnscopedSubflowId = Boolean(
            flowScope
            && rootOwned
            && !rootOwned.has(node.id)
            && uniqueSubflowLocalIdOwner(snapshot, node.id) === flowScope,
        );
        if (node.data.kind === 'region' || node.data.kind === 'value' || node.data.kind === 'viewer') {
            matchKeys.add(canonicalFlowItemId);
            if (!legacyCollidesWithFlowCard) matchKeys.add(legacyFlowItemId);
            if (!flowScope) {
                matchKeys.add(node.id);
            } else if (canMatchUnscopedSubflowId) {
                matchKeys.add(node.id);
            }
        } else if (node.data.kind === 'ref' || node.data.kind === 'instance') {
            matchKeys.add(canonicalFlowItemId);
            if (!legacyCollidesWithFlowCard) matchKeys.add(legacyFlowItemId);
            if (!flowScope) {
                matchKeys.add(node.id);
            } else if (canMatchUnscopedSubflowId) {
                matchKeys.add(node.id);
            }
            if (!node.data.broken) {
                if (node.data.unit?.id) matchKeys.add(node.data.unit.id);
                if (node.data.target && !node.data.flowId) matchKeys.add(node.data.target);
                if (node.data.flowId) {
                    if (!node.data.flowId.startsWith('flow:') && !node.data.flowId.startsWith('flow-item:') && !node.data.flowId.startsWith('flow-card:')) {
                        matchKeys.add(node.data.flowId);
                    }
                    if (!placeholderIds.has(`flow:${node.data.flowId}`)) {
                        matchKeys.add(`flow:${node.data.flowId}`);
                    }
                }
            }
        } else {
            if (!(node.data.kind === 'flow' && placeholderIds.has(node.id))) {
                matchKeys.add(node.id);
            }
            if (node.data.unit?.id) matchKeys.add(node.data.unit.id);
            if (node.data.placeholder?.id) matchKeys.add(node.data.placeholder.id);
            if (node.data.flowId) {
                if (!node.data.flowId.startsWith('flow:') && !node.data.flowId.startsWith('flow-item:') && !node.data.flowId.startsWith('flow-card:')) {
                    matchKeys.add(node.data.flowId);
                }
                if (!placeholderIds.has(`flow:${node.data.flowId}`)) {
                    matchKeys.add(`flow:${node.data.flowId}`);
                }
            }
        }
        const isFlowLocalKind = node.data.kind === 'region' || node.data.kind === 'value' || node.data.kind === 'viewer' || node.data.kind === 'ref' || node.data.kind === 'instance';
        const isFlowCardOrFlowRef = node.data.kind === 'flow' || ((node.data.kind === 'ref' || node.data.kind === 'instance') && !node.data.broken && Boolean(node.data.flowId));
        const matched = overlays.filter(note => {
            const parsedItem = parseFlowItemTarget(note.attachedTo);
            if (parsedItem) {
                return isFlowLocalKind && parsedItem.flowId === effectiveFlow && parsedItem.itemId === node.id;
            }
            if (note.attachedTo.startsWith('flow-card:')) {
                const flowId = note.attachedTo.slice('flow-card:'.length);
                return Boolean(flowId && isFlowCardOrFlowRef && node.data.flowId === flowId);
            }
            if (note.attachedTo.startsWith('placeholder:')) {
                const phId = note.attachedTo.slice('placeholder:'.length);
                return Boolean(phId && node.data.kind === 'placeholder' && (node.data.placeholder?.id ?? node.id) === phId);
            }
            if (!matchKeys.has(note.attachedTo)) return false;
            // Subflow item pins (e.g. `flow:main:daily:threshold` for `threshold` in `main:daily`)
            // must not alias onto an unrelated main-flow item (`daily:threshold` in `main`), while
            // top-level flow cards (e.g. `flow:jobs:daily`) always keep their own flow pins.
            if (!flowScope && node.data.kind !== 'flow' && isPinnedInSubflow(snapshot, note.attachedTo)) return false;
            return true;
        });
        if (matched.length > 0) {
            node.data.annotations = matched;
            for (const item of matched) attachedIds.add(item.id);
        }
    }
    return attachedIds;
}

function isPinnedInSubflow(snapshot: HarnessSnapshot, attachedTo: string | null | undefined): boolean {
    if (!attachedTo) return false;
    const parsedItem = parseFlowItemTarget(attachedTo);
    if (parsedItem) {
        if (parsedItem.flowId === MAIN_FLOW) return false;
        const entry = (snapshot.flows ?? []).find(f => f.id === parsedItem.flowId);
        if (!entry?.flow) return false;
        return entry.flow.instances.some(inst => inst.id === parsedItem.itemId)
            || (entry.flow.regions?.some(region => region.id === parsedItem.itemId) ?? false);
    }
    if (attachedTo.startsWith('flow-card:') || attachedTo.startsWith('placeholder:')) return false;
    if (attachedTo.startsWith('flow:')) {
        const rest = attachedTo.slice('flow:'.length);
        // If `rest` itself is an exact flow ID (e.g. flow card `jobs:daily`), it targets that
        // flow card on root, not an item named `daily` inside another flow `jobs`.
        if ((snapshot.flows ?? []).some(entry => entry.id === rest)) return false;
        for (const entry of snapshot.flows ?? []) {
            if (entry.id === MAIN_FLOW || !entry.flow) continue;
            const prefix = `${entry.id}:`;
            if (!rest.startsWith(prefix)) continue;
            const localId = rest.slice(prefix.length);
            if (!localId) continue;
            if (entry.flow.instances.some(inst => inst.id === localId)
                || (entry.flow.regions?.some(region => region.id === localId) ?? false)) {
                return true;
            }
        }
        return false;
    }
    const rootOwned = rootOwnedIds(snapshot);
    if (rootOwned.has(attachedTo)) return false;
    return uniqueSubflowLocalIdOwner(snapshot, attachedTo) !== null;
}

function addNotesAndEdges(
    snapshot: HarnessSnapshot,
    nodes: Node<SlateNodeData>[],
    edges: Edge[],
    contextFilter: 'all' | 'none' | ReadonlySet<string>,
): number {
    const pinnedOverlayIds = attachOverlayAnnotations(snapshot, nodes, null);
    for (const [index, note] of (snapshot.notes ?? []).entries()) {
        if (pinnedOverlayIds.has(note.id)) continue;
        if (note.mode === 'overlay' && isPinnedInSubflow(snapshot, note.attachedTo)) continue;
        nodes.push({
            id: note.id,
            type: 'slate',
            position: snapshot.layout?.[note.id] ?? { x: 1400, y: 60 + index * 150 },
            data: {
                label: note.title,
                detail: note.body || 'Board-only note',
                kind: 'note',
                groupColor: 'var(--strata-warning)',
                path: note.mode === 'overlay' ? 'Unattached annotation — slate/layout.json' : 'Board note — slate/layout.json',
                note,
            },
        });
    }

    const nodeIds = new Set(nodes.map(node => node.id));
    const contextEdges = new Map<string, { sourceId: string; targetId: string }>();
    for (const document of snapshot.documents) {
        for (const unit of document.units) {
            const dependencies = unit.annotation?.dependencies;
            if (!Array.isArray(dependencies)) continue;
            for (const dependency of dependencies) {
                if (typeof dependency !== 'string') continue;
                contextEdges.set(`${dependency}:${unit.id}`, { sourceId: dependency, targetId: unit.id });
            }
        }
    }
    for (const edge of snapshot.contextEdges ?? []) {
        if (edge.kind === 'context') contextEdges.set(`${edge.sourceId}:${edge.targetId}`, edge);
    }
    let validContextCount = 0;
    for (const [id, edge] of contextEdges) {
        if (!nodeIds.has(edge.sourceId) || !nodeIds.has(edge.targetId)) continue;
        validContextCount++;
        if (contextFilter === 'none') continue;
        if (contextFilter !== 'all' && !contextFilter.has(edge.sourceId) && !contextFilter.has(edge.targetId)) continue;
        edges.push({
            id: `context:${id}`,
            source: edge.sourceId,
            sourceHandle: 'ctx-out',
            target: edge.targetId,
            targetHandle: 'ctx-in',
            type: 'smoothstep',
            animated: true,
            className: 'slate-edge slate-edge--context',
        });
    }
    for (const note of snapshot.notes ?? []) {
        if (note.mode === 'overlay' || pinnedOverlayIds.has(note.id)) continue;
        if (!note.attachedTo || !nodeIds.has(note.attachedTo)) continue;
        edges.push({
            id: `note:${note.id}:${note.attachedTo}`,
            source: note.id,
            target: note.attachedTo,
            targetHandle: 'ctx-in',
            type: 'smoothstep',
            selectable: false,
            focusable: false,
            interactionWidth: 0,
            className: 'slate-edge slate-edge--note',
        });
    }
    return validContextCount;
}

function isFlowLocalNodeKind(kind: SlateNodeData['kind']): boolean {
    return kind === 'region' || kind === 'value' || kind === 'viewer' || kind === 'ref' || kind === 'instance';
}

function isFlowCardOrFlowRefData(data: SlateNodeData): boolean {
    return data.kind === 'flow' || ((data.kind === 'ref' || data.kind === 'instance') && !data.broken && Boolean(data.flowId));
}

export interface ActivityExpiryController {
    apply(activity: AgentActivityEvent): AgentActivityEvent | null;
    dispose(): void;
}

/** Manages live agent activity auto-expiry timers with deterministic unmount cleanup. */
export function createActivityExpiryController(onExpire: () => void): ActivityExpiryController {
    let timer: ReturnType<typeof globalThis.setTimeout> | null = null;
    let lastTimestamp = -Infinity;
    let lastApplied: AgentActivityEvent | null = null;
    const clear = () => {
        if (timer !== null) {
            globalThis.clearTimeout(timer);
            timer = null;
        }
    };
    return {
        apply(activity: AgentActivityEvent): AgentActivityEvent | null {
            if (typeof activity.timestamp === 'number' && Number.isFinite(activity.timestamp)) {
                if (activity.timestamp < lastTimestamp) {
                    return lastApplied;
                }
                lastTimestamp = activity.timestamp;
            }
            clear();
            if (activity.phase === 'idle') {
                lastApplied = null;
                return null;
            }
            const ttl = activity.ttlMs ?? 5000;
            if (ttl > 0) {
                timer = globalThis.setTimeout(() => {
                    timer = null;
                    lastApplied = null;
                    onExpire();
                }, ttl);
            }
            lastApplied = activity;
            return activity;
        },
        dispose: () => {
            clear();
            lastApplied = null;
        },
    };
}

/** Determine whether a rendered node should show the live agent activity halo. */
export function isNodeActiveForActivity(
    nodeId: string,
    data: SlateNodeData,
    flowScope: string | null,
    targetId: string,
    activity: AgentActivityEvent | null | undefined,
): boolean {
    if (!activity || activity.phase === 'idle') return false;
    const effectiveFlow = flowScope ?? MAIN_FLOW;
    const canonicalScopedId = formatFlowItemTarget(effectiveFlow, nodeId);
    const legacyScopedId = `flow:${effectiveFlow}:${nodeId}`;
    const isFlowLocal = isFlowLocalNodeKind(data.kind);
    const isFlowCardOrRef = isFlowCardOrFlowRefData(data);

    const matchesNodeId = (nid: string): boolean => {
        if (nid.startsWith('flow-card:')) {
            const flowId = nid.slice('flow-card:'.length);
            return Boolean(flowId && isFlowCardOrRef && data.flowId === flowId);
        }
        if (nid.startsWith('placeholder:')) {
            const phId = nid.slice('placeholder:'.length);
            return Boolean(phId && data.kind === 'placeholder' && (data.placeholder?.id ?? nodeId) === phId);
        }
        if (nid.startsWith('flow-item:')) {
            if (!isFlowLocal) return false;
            if (nid === canonicalScopedId) return true;
            const parsed = parseFlowItemTarget(nid);
            return Boolean(parsed && parsed.flowId === effectiveFlow && parsed.itemId === nodeId);
        }
        if (nid.startsWith('flow:')) {
            if (isFlowCardOrRef && data.flowId !== undefined && nid === `flow:${data.flowId}`) return true;
            if (isFlowLocal && nid === legacyScopedId) return true;
            if (data.kind === 'placeholder' && nid === (data.placeholder?.id ?? nodeId)) return true;
            return false;
        }
        return nid === nodeId
            || nid === targetId
            || nid === data.unit?.id
            || ((data.kind === 'ref' || data.kind === 'instance') && nid === data.target)
            || (data.kind === 'flow' && nid === data.flowId);
    };

    return Boolean(
        activity.nodeIds?.some(matchesNodeId)
        || (activity.flowId && isFlowCardOrRef && (data.flowId === activity.flowId || nodeId === `flow:${activity.flowId}`)),
    );
}

/** Resolve an MCP `slate_focus` target against the currently rendered canvas nodes and scope. */
export function resolveFocusTarget(
    nodes: readonly Node<SlateNodeData>[],
    target: string,
    scope: CanvasScope,
): Node<SlateNodeData> | undefined {
    if (target.startsWith('flow-card:')) {
        const flowId = target.slice('flow-card:'.length);
        if (flowId) {
            const flowCard = nodes.find(node => node.data?.kind === 'flow' && node.data?.flowId === flowId);
            if (flowCard) return flowCard;
            const flowCall = nodes.find(node =>
                (node.data?.kind === 'ref' || node.data?.kind === 'instance')
                && !node.data?.broken
                && node.data?.flowId === flowId,
            );
            if (flowCall) return flowCall;
        }
        return nodes.find(node => node.id === target);
    }
    if (target.startsWith('placeholder:')) {
        const phId = target.slice('placeholder:'.length);
        if (phId) {
            const phNode = nodes.find(node =>
                node.data?.kind === 'placeholder' && (node.data?.placeholder?.id ?? node.id) === phId,
            );
            if (phNode) return phNode;
        }
        return nodes.find(node => node.id === target);
    }
    if (target.startsWith('flow-item:')) {
        const parsed = parseFlowItemTarget(target);
        if (parsed) {
            if (scope.view === 'compose' && parsed.flowId === (scope.flow ?? MAIN_FLOW)) {
                return nodes.find(node => isFlowLocalNodeKind(node.data?.kind) && node.id === parsed.itemId)
                    ?? nodes.find(node => node.data?.kind === 'note' && node.id === target);
            }
            return undefined;
        }
    }
    const exact = nodes.find(node => node.id === target);
    if (exact) return exact;
    return nodes.find(node =>
        node.data?.unit?.id === target
        || node.data?.unit?.name === target
        || (node.data as unknown as { name?: string })?.name === target
        || node.data?.label === target
        || node.data?.target === target
        || (node.data?.kind === 'flow' && node.data?.flowId === target),
    );
}

/** Whether a canvas node kind supports pinned on-node overlay annotations. */
export function isAnnotatableNodeKind(kind: SlateNodeData['kind']): boolean {
    return kind !== 'note' && kind !== 'folder' && kind !== 'group';
}

/** Canonical `attachedTo` identifier for pinning an overlay note onto a rendered node. */
export function annotationTargetForNode(id: string, data: SlateNodeData, flowScope: string | null): string {
    const scopedId = formatFlowItemTarget(flowScope ?? MAIN_FLOW, id);
    if (data.kind === 'region' || data.kind === 'value' || data.kind === 'viewer') {
        return scopedId;
    }
    if ((data.kind === 'ref' || data.kind === 'instance') && data.broken) {
        return scopedId;
    }
    if (data.kind === 'placeholder') {
        return `placeholder:${data.placeholder?.id ?? id}`;
    }
    if (data.unit?.id) return data.unit.id;
    if (data.flowId) return formatFlowTarget(data.flowId);
    if (data.target) return data.target;
    return flowScope ? scopedId : id;
}

/** Whether a note represents open human feedback requiring agent attention. */
export function isOpenHumanNote(note: BoardNote): boolean {
    if ((note.status ?? 'open') !== 'open') return false;
    return note.author === 'human' || note.replies?.at(-1)?.author === 'human';
}

/** Format open human canvas annotations into a compact prompt digest for frontier LLMs. */
export function formatOpenNotesPrompt(notes: readonly BoardNote[]): string {
    const open = notes.filter(isOpenHumanNote);
    if (open.length === 0) return '';
    const lines = open.map(note => {
        const target = note.attachedTo ? `@${note.attachedTo}` : '@canvas';
        const tag = note.tag ? ` [${note.tag}]` : '';
        const text = (note.body || note.title).trim().replace(/\s+/g, ' ');
        const latestReply = note.replies?.at(-1);
        const followUpBody = latestReply?.author === 'human' ? latestReply.body.trim().replace(/\s+/g, ' ') : '';
        const followUp = followUpBody ? ` (follow-up: ${followUpBody})` : '';
        return `- ${target}${tag}: ${text}${followUp}`;
    });
    return `Canvas annotations:\n${lines.join('\n')}`;
}

/** Maximum flow-space height below a card occupied by `.slate-node__overlay` (6px gap + 200px max-height + 2px margin). */
export const OVERLAY_MAX_EXTENT_Y = 208;

export interface BoundsNodeLike {
    id: string;
    position: { x: number; y: number };
    measured?: { width?: number; height?: number };
    width?: number;
    height?: number;
    parentId?: string;
    data?: { annotations?: readonly BoardNote[] };
}

export interface ViewportRect {
    x: number;
    y: number;
    width: number;
    height: number;
}

export interface OverlayFitState {
    overlayVisibility: 'expanded' | 'badges' | 'hidden';
    composerNodeId: string | null;
    openThreadNodeId: string | null;
    collapsedNodeIds: ReadonlySet<string>;
}

export interface FitCanvasInstance {
    getNodes(): readonly BoundsNodeLike[];
    fitBounds(bounds: ViewportRect, options?: { padding?: number; duration?: number }): unknown;
    fitView(options?: { padding?: number; duration?: number }): unknown;
}

/** Return the set of node IDs whose floating `.slate-node__overlay` popover is currently rendered. */
export function visibleOverlayNodeIds(
    nodes: readonly BoundsNodeLike[],
    state: OverlayFitState,
): Set<string> {
    const visible = new Set<string>();
    if (state.composerNodeId) visible.add(state.composerNodeId);
    if (state.overlayVisibility === 'hidden') return visible;
    for (const node of nodes) {
        if ((node.data?.annotations?.length ?? 0) === 0) continue;
        const expanded = state.overlayVisibility === 'expanded'
            ? !state.collapsedNodeIds.has(node.id)
            : state.openThreadNodeId === node.id;
        if (expanded) visible.add(node.id);
    }
    return visible;
}

/**
 * Compute flow-space bounds covering all measured nodes plus any visible floating
 * `.slate-node__overlay` popovers extending below their cards.
 * Returns `null` when no overlay is visible or no node has measured dimensions yet.
 */
export function computeCanvasBoundsWithOverlays(
    nodes: readonly BoundsNodeLike[],
    overlayNodeIds: ReadonlySet<string>,
    extraHeight = OVERLAY_MAX_EXTENT_Y,
): ViewportRect | null {
    if (overlayNodeIds.size === 0) return null;
    const byId = new Map(nodes.map(n => [n.id, n]));
    const absPos = (node: BoundsNodeLike): { x: number; y: number } => {
        let x = node.position.x;
        let y = node.position.y;
        const seen = new Set<string>([node.id]);
        let parentId = node.parentId;
        while (parentId && !seen.has(parentId)) {
            seen.add(parentId);
            const parent = byId.get(parentId);
            if (!parent) break;
            x += parent.position.x;
            y += parent.position.y;
            parentId = parent.parentId;
        }
        return { x, y };
    };

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const node of nodes) {
        const w = node.measured?.width ?? node.width;
        const h = node.measured?.height ?? node.height;
        if (!w || !h) continue;
        const pos = absPos(node);
        const bottomExtra = overlayNodeIds.has(node.id) ? extraHeight : 0;
        if (pos.x < minX) minX = pos.x;
        if (pos.y < minY) minY = pos.y;
        if (pos.x + w > maxX) maxX = pos.x + w;
        if (pos.y + h + bottomExtra > maxY) maxY = pos.y + h + bottomExtra;
    }
    if (!Number.isFinite(minX)) return null;
    return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/** Return whether the runtime prefers reduced motion (safely false outside browser contexts). */
export function prefersReducedMotion(): boolean {
    return typeof globalThis.matchMedia === 'function'
        && globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * How far content must move along one axis so the span [start, end] sits inside [min, max]: positive
 * when it spills past `max`, negative past `min`, 0 when it fits. A span longer than the window aligns
 * its start, so the top (or left) of a tall thread stays visible.
 */
export function revealOffset(start: number, end: number, min: number, max: number): number {
    if (start < min || end - start > max - min) return start - min;
    return end > max ? end - max : 0;
}

/**
 * Total `revealOffset` that reveals each span in turn, so a later span wins: reveal a whole editor, then
 * its input row, and the row stays visible even when the editor is taller than the window.
 */
export function revealSpans(spans: readonly (readonly [number, number])[], min: number, max: number): number {
    return spans.reduce((moved, [start, end]) => moved + revealOffset(start - moved, end - moved, min, max), 0);
}

/**
 * Fit the canvas viewport to all nodes, extending flow-space bounds to cover
 * any visible floating `.slate-node__overlay` popovers so short panes never clip threads.
 * Honors `prefers-reduced-motion: reduce` by zeroing JS pan/zoom transition duration.
 */
export function fitCanvasWithOverlays(
    instance: FitCanvasInstance | null | undefined,
    state: OverlayFitState,
    options: { padding: number; duration?: number },
): void {
    if (!instance) return;
    const effectiveOptions = options.duration && prefersReducedMotion()
        ? { ...options, duration: 0 }
        : options;
    const rendered = instance.getNodes();
    const overlays = visibleOverlayNodeIds(rendered, state);
    const bounds = computeCanvasBoundsWithOverlays(rendered, overlays);
    if (bounds) {
        instance.fitBounds(bounds, effectiveOptions);
    } else {
        instance.fitView(effectiveOptions);
    }
}
