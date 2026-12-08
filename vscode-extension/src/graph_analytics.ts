import type {
    ClassCohesionMetrics,
    HarnessDocument,
    HarnessFlow,
    SemanticGraphEdgeKind,
    UnitAnalytics,
    UnitMetrics,
    VisibilityTier,
} from './harness_protocol';
import { MAIN_FLOW } from './flow';
import { nodeIdForPath } from './slate_model';

/** Cap above which O(N^2) all-pairs impact sets & percolation curves are skipped automatically (#77 Security P1). */
export const DEFAULT_GRAPH_QUADRATIC_NODE_LIMIT = 1500;
/** Edge cap above which O(V*E) all-pairs traversal & percolation are skipped automatically (#77 Security P2). */
export const DEFAULT_GRAPH_QUADRATIC_EDGE_LIMIT = 20_000;

export interface AnalyzeGraphOptions {
    /** Maximum node count for precomputing O(N^2) all-pairs `impactedUnits` & `percolationCurve` (default 1500). */
    maxNodesForFullImpact?: number;
    /** Maximum edge count for precomputing O(V*E) all-pairs `impactedUnits` & `percolationCurve` (default 20000). */
    maxEdgesForFullImpact?: number;
    /** Explicit toggle for `percolationCurve` calculation (defaults to `withinLimit`). */
    includePercolation?: boolean;
    /** Explicit toggle for precomputing all-pairs `impactedUnits` arrays (defaults to `withinLimit`; `blastRadius` stays exact when within limits). */
    includeImpactSets?: boolean;
}

export interface SemanticGraphEdge {
    source: string;
    target: string;
    kind: SemanticGraphEdgeKind;
    inCycle: boolean;
}

export interface UnitNodeReport extends UnitAnalytics {
    name: string;
    nodeKind: 'function' | 'class' | 'type' | 'prelude' | 'epilogue';
    classOwner?: string;
    module: string;
    incoming: string[];
    outgoing: string[];
    impactedUnits: string[];
    flowCallers: string[];
    impactedFlows: string[];
    /** True when exact transitive blast-radius traversal was skipped due to graph size/edge limits. */
    blastRadiusApproximate?: boolean;
}

export interface CycleGroup {
    id: string;
    scope: 'unit' | 'module';
    members: string[];
    signature: string;
}

export interface PercolationPoint {
    removedCount: number;
    removedShare: number;
    removedNodeId: string | null;
    largestComponentShare: number;
}

export interface GraphAnalyticsReport {
    nodeCount: number;
    edgeCount: number;
    edges: SemanticGraphEdge[];
    nodes: Record<string, UnitNodeReport>;
    medianFanIn: number;
    medianFanOut: number;
    unitCycles: CycleGroup[];
    moduleCycles: CycleGroup[];
    percolationCurve: PercolationPoint[];
    criticalHubShare: number;
    flowParents: Record<string, string[]>;
    truncatedQuadratic?: boolean;
}

export interface BlastRadiusResult {
    target: string;
    resolvedKind: 'unit' | 'class' | 'module';
    resolvedIds: string[];
    visibility?: VisibilityTier;
    inCycle: boolean;
    directIncoming: string[];
    directOutgoing: string[];
    transitiveImpactedUnits: string[];
    impactedFlows: string[];
    blastRadius: number;
    fanIn: number;
    fanOut: number;
    edges: SemanticGraphEdge[];
}

export interface HotspotEntry {
    nodeId: string;
    name: string;
    module: string;
    visibility: VisibilityTier;
    score: number;
    fanIn: number;
    fanOut: number;
    blastRadius: number;
    inCycle: boolean;
    loc?: number;
    cyclomatic?: number;
    maxNesting?: number;
    lcom4?: number;
    cbo?: number;
    reasons: string[];
}

function docNodeId(doc: HarnessDocument): string {
    return nodeIdForPath(doc.path) ?? doc.id;
}

export function moduleOfNode(
    nodeId: string,
    classOwner?: string,
    ownerModules?: ReadonlyMap<string, string>,
): string {
    if (classOwner) {
        const ownerMod = ownerModules?.get(classOwner);
        if (ownerMod) return ownerMod;
        const ownerSlash = classOwner.lastIndexOf('/');
        return ownerSlash >= 0 ? classOwner.slice(0, ownerSlash) : '(root)';
    }
    const slash = nodeId.lastIndexOf('/');
    return slash >= 0 ? nodeId.slice(0, slash) : '(root)';
}

function medianThreshold(values: readonly number[]): number {
    if (values.length === 0) return 1;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const med = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    return Math.max(1, med);
}

function classifyVisibility(fanIn: number, fanOut: number, medIn: number, medOut: number): VisibilityTier {
    if (fanIn >= medIn && fanOut >= medOut) return 'core';
    if (fanIn >= medIn) return 'shared';
    if (fanOut >= medOut) return 'control';
    return 'periphery';
}

function normalizeBaseClassName(rawBase: string): string {
    const cleaned = rawBase.trim().replace(/<.*$/, '').replace(/\(.*$/, '').replace(/\[\]$/, '').trim();
    const parts = cleaned.split('.');
    return parts[parts.length - 1] ?? cleaned;
}

function findStronglyConnectedCycles(
    nodes: readonly string[],
    adjacency: ReadonlyMap<string, readonly string[]>,
    scope: 'unit' | 'module',
): CycleGroup[] {
    let index = 0;
    const indices = new Map<string, number>();
    const lowlink = new Map<string, number>();
    const onStack = new Set<string>();
    const stack: string[] = [];
    const sccs: string[][] = [];

    type DfsFrame = { v: string; neighbors: readonly string[]; nextIdx: number };

    for (const start of [...nodes].sort((a, b) => a.localeCompare(b))) {
        if (indices.has(start)) continue;
        indices.set(start, index);
        lowlink.set(start, index);
        index++;
        stack.push(start);
        onStack.add(start);
        const dfs: DfsFrame[] = [{ v: start, neighbors: adjacency.get(start) ?? [], nextIdx: 0 }];

        while (dfs.length > 0) {
            const frame = dfs[dfs.length - 1];
            if (frame.nextIdx < frame.neighbors.length) {
                const w = frame.neighbors[frame.nextIdx++];
                if (!indices.has(w)) {
                    indices.set(w, index);
                    lowlink.set(w, index);
                    index++;
                    stack.push(w);
                    onStack.add(w);
                    dfs.push({ v: w, neighbors: adjacency.get(w) ?? [], nextIdx: 0 });
                } else if (onStack.has(w)) {
                    lowlink.set(frame.v, Math.min(lowlink.get(frame.v)!, indices.get(w)!));
                }
            } else {
                dfs.pop();
                if (dfs.length > 0) {
                    const parent = dfs[dfs.length - 1];
                    lowlink.set(parent.v, Math.min(lowlink.get(parent.v)!, lowlink.get(frame.v)!));
                }
                if (lowlink.get(frame.v) === indices.get(frame.v)) {
                    const component: string[] = [];
                    while (stack.length > 0) {
                        const w = stack.pop()!;
                        onStack.delete(w);
                        component.push(w);
                        if (w === frame.v) break;
                    }
                    const hasSelfLoop = component.length === 1 && (adjacency.get(frame.v) ?? []).includes(frame.v);
                    if (component.length > 1 || hasSelfLoop) {
                        component.sort((a, b) => a.localeCompare(b));
                        sccs.push(component);
                    }
                }
            }
        }
    }

    sccs.sort((a, b) => a[0].localeCompare(b[0]) || a.length - b.length);
    return sccs.map((members, idx) => ({
        id: `${scope}-cycle-${idx + 1}`,
        scope,
        members,
        signature: `${scope}:${members.join(' -> ')}`,
    }));
}

function largestUndirectedComponentShare(
    activeNodes: ReadonlySet<string>,
    undirectedAdj: ReadonlyMap<string, ReadonlySet<string>>,
    totalCount: number,
): number {
    if (totalCount === 0 || activeNodes.size === 0) return 0;
    const visited = new Set<string>();
    let maxSize = 0;
    for (const start of activeNodes) {
        if (visited.has(start)) continue;
        let size = 0;
        const queue = [start];
        visited.add(start);
        for (let head = 0; head < queue.length; head++) {
            const cur = queue[head];
            size++;
            for (const next of undirectedAdj.get(cur) ?? []) {
                if (activeNodes.has(next) && !visited.has(next)) {
                    visited.add(next);
                    queue.push(next);
                }
            }
        }
        if (size > maxSize) maxSize = size;
    }
    return Number((maxSize / totalCount).toFixed(4));
}

function normalizeFlowTarget(rawTarget: string | undefined, knownFlowIds: ReadonlySet<string>): string | null {
    if (!rawTarget) return null;
    const trimmed = rawTarget.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('flow:')) return trimmed;
    if (knownFlowIds.has(trimmed)) return `flow:${trimmed}`;
    return null;
}

function expandFlowAncestors(
    directFlows: Iterable<string>,
    flowToParents: ReadonlyMap<string, ReadonlySet<string>> | Record<string, readonly string[]>,
): string[] {
    const visited = new Set<string>();
    const queue = [...directFlows];
    for (const f of queue) visited.add(f);
    for (let head = 0; head < queue.length; head++) {
        const cur = queue[head];
        const parents = flowToParents instanceof Map
            ? flowToParents.get(cur)
            : (flowToParents as Record<string, readonly string[]>)[cur];
        for (const parentFlow of parents ?? []) {
            if (!visited.has(parentFlow)) {
                visited.add(parentFlow);
                queue.push(parentFlow);
            }
        }
    }
    return [...visited].sort((a, b) => a.localeCompare(b));
}

/**
 * Compute language-agnostic graph analytics across canonical Slate documents & flows (#71).
 */
export function analyzeProjectGraph(
    input: { documents: readonly HarnessDocument[]; flows?: readonly HarnessFlow[] },
    options?: AnalyzeGraphOptions,
): GraphAnalyticsReport {
    const docsById = new Map<string, HarnessDocument>();
    for (const doc of input.documents) {
        docsById.set(docNodeId(doc), doc);
    }

    const ownerModules = new Map<string, string>();
    const classIdsByShortName = new Map<string, string[]>();
    const ownedMethodsByClass = new Map<string, string[]>();
    for (const [id, doc] of docsById) {
        if (doc.nodeKind === 'class' || doc.nodeKind === 'type') {
            if (doc.nodeKind === 'class') {
                const slash = id.lastIndexOf('/');
                ownerModules.set(id, slash >= 0 ? id.slice(0, slash) : '(root)');
            }
            const shortName = doc.units[0]?.name ?? id.split('/').pop() ?? id;
            classIdsByShortName.set(shortName, [...(classIdsByShortName.get(shortName) ?? []), id]);
        }
        if (doc.classOwner && docsById.has(doc.classOwner)) {
            ownedMethodsByClass.set(doc.classOwner, [...(ownedMethodsByClass.get(doc.classOwner) ?? []), id]);
        }
    }

    const edgeMap = new Map<string, SemanticGraphEdge>();
    const addEdge = (source: string, target: string, kind: SemanticGraphEdgeKind) => {
        if (!source || !target || source === target) return;
        if (!docsById.has(source) || !docsById.has(target)) return;
        const key = `${source}\0${target}\0${kind}`;
        if (!edgeMap.has(key)) {
            edgeMap.set(key, { source, target, kind, inCycle: false });
        }
    };

    for (const [id, doc] of docsById) {
        if (doc.classOwner && docsById.has(doc.classOwner)) {
            addEdge(id, doc.classOwner, 'ownership');
        }
        if (doc.nodeKind === 'class' && doc.classMeta?.bases?.length) {
            const srcModule = moduleOfNode(id, doc.classOwner, ownerModules);
            for (const rawBase of doc.classMeta.bases) {
                if (docsById.has(rawBase)) {
                    addEdge(id, rawBase, 'extends');
                    continue;
                }
                const short = normalizeBaseClassName(rawBase);
                const matches = classIdsByShortName.get(short) ?? [];
                if (matches.length === 1) {
                    addEdge(id, matches[0], 'extends');
                } else if (matches.length > 1) {
                    const sameModule = matches.find(m => moduleOfNode(m, undefined, ownerModules) === srcModule);
                    if (sameModule) addEdge(id, sameModule, 'extends');
                }
            }
        }
        for (const depId of doc.uses ?? []) {
            const targetDoc = docsById.get(depId);
            if (!targetDoc) continue;
            const kind: SemanticGraphEdgeKind = targetDoc.nodeKind === 'type' ? 'type' : 'uses';
            addEdge(id, depId, kind);
        }
    }

    // Collect flow callers (instances, bare flow calls, and region thenFlow/elseFlow/bodyFlow)
    const knownFlowIds = new Set<string>((input.flows ?? []).map(f => f.id));
    const flowCallersByUnit = new Map<string, Set<string>>();
    const flowToParents = new Map<string, Set<string>>();
    const recordFlowTarget = (callerFlowLabel: string, rawTarget: string | undefined) => {
        if (!rawTarget) return;
        const trimmed = rawTarget.trim();
        if (!trimmed) return;
        if (docsById.has(trimmed)) {
            const set = flowCallersByUnit.get(trimmed) ?? new Set<string>();
            set.add(callerFlowLabel);
            flowCallersByUnit.set(trimmed, set);
            return;
        }
        const subflowLabel = normalizeFlowTarget(trimmed, knownFlowIds);
        if (subflowLabel && subflowLabel !== callerFlowLabel) {
            const parentSet = flowToParents.get(subflowLabel) ?? new Set<string>();
            parentSet.add(callerFlowLabel);
            flowToParents.set(subflowLabel, parentSet);
        }
    };

    for (const flowEntry of input.flows ?? []) {
        const flow = flowEntry.flow;
        if (!flow || !Array.isArray(flow.instances)) continue;
        const flowLabel = flowEntry.id === MAIN_FLOW ? 'flow:main' : `flow:${flowEntry.id}`;
        for (const inst of flow.instances) {
            if (!inst.node || inst.kind === 'value' || inst.kind === 'viewer') continue;
            recordFlowTarget(flowLabel, inst.node);
        }
        for (const region of flow.regions ?? []) {
            if (region.kind === 'branch') {
                recordFlowTarget(flowLabel, region.thenFlow);
                recordFlowTarget(flowLabel, region.elseFlow);
            } else {
                recordFlowTarget(flowLabel, region.bodyFlow);
            }
        }
    }

    const allNodeIds = [...docsById.keys()].sort((a, b) => a.localeCompare(b));
    const outgoingAll = new Map<string, Set<string>>();
    const incomingAll = new Map<string, Set<string>>();
    const impactIncoming = new Map<string, Set<string>>();
    const dependencyAdj = new Map<string, Set<string>>();
    const undirectedAdj = new Map<string, Set<string>>();
    for (const id of allNodeIds) {
        outgoingAll.set(id, new Set<string>());
        incomingAll.set(id, new Set<string>());
        impactIncoming.set(id, new Set<string>());
        dependencyAdj.set(id, new Set<string>());
        undirectedAdj.set(id, new Set<string>());
    }

    const edges = [...edgeMap.values()].sort(
        (a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target) || a.kind.localeCompare(b.kind),
    );
    for (const edge of edges) {
        outgoingAll.get(edge.source)?.add(edge.target);
        incomingAll.get(edge.target)?.add(edge.source);
        impactIncoming.get(edge.target)?.add(edge.source);
        undirectedAdj.get(edge.source)?.add(edge.target);
        undirectedAdj.get(edge.target)?.add(edge.source);
        if (edge.kind === 'ownership') {
            // Changing an owned method also impacts its owning class (and callers of that class)
            impactIncoming.get(edge.source)?.add(edge.target);
        } else {
            dependencyAdj.get(edge.source)?.add(edge.target);
        }
    }

    const unitCycles = findStronglyConnectedCycles(
        allNodeIds,
        new Map([...dependencyAdj.entries()].map(([k, v]) => [k, [...v].sort((a, b) => a.localeCompare(b))])),
        'unit',
    );
    const cycleMemberIds = new Set<string>();
    const cycleIdsByNode = new Map<string, string[]>();
    for (const cycle of unitCycles) {
        const membersSet = new Set(cycle.members);
        for (const member of cycle.members) {
            cycleMemberIds.add(member);
            cycleIdsByNode.set(member, [...(cycleIdsByNode.get(member) ?? []), cycle.id]);
        }
        for (const edge of edges) {
            if (edge.kind !== 'ownership' && membersSet.has(edge.source) && membersSet.has(edge.target)) {
                edge.inCycle = true;
            }
        }
    }

    const moduleIds = new Set<string>();
    const moduleAdj = new Map<string, Set<string>>();
    for (const id of allNodeIds) {
        const mod = moduleOfNode(id, docsById.get(id)?.classOwner, ownerModules);
        moduleIds.add(mod);
        if (!moduleAdj.has(mod)) moduleAdj.set(mod, new Set<string>());
    }
    for (const edge of edges) {
        if (edge.kind === 'ownership') continue;
        const srcMod = moduleOfNode(edge.source, docsById.get(edge.source)?.classOwner, ownerModules);
        const dstMod = moduleOfNode(edge.target, docsById.get(edge.target)?.classOwner, ownerModules);
        if (srcMod !== dstMod) {
            moduleAdj.get(srcMod)?.add(dstMod);
        }
    }
    const moduleCycles = findStronglyConnectedCycles(
        [...moduleIds],
        new Map([...moduleAdj.entries()].map(([k, v]) => [k, [...v].sort((a, b) => a.localeCompare(b))])),
        'module',
    );

    const maxNodesForFullImpact = options?.maxNodesForFullImpact ?? DEFAULT_GRAPH_QUADRATIC_NODE_LIMIT;
    const maxEdgesForFullImpact = options?.maxEdgesForFullImpact ?? DEFAULT_GRAPH_QUADRATIC_EDGE_LIMIT;
    const withinLimit = allNodeIds.length <= maxNodesForFullImpact && edges.length <= maxEdgesForFullImpact;
    const retainImpactSets = withinLimit && (options?.includeImpactSets ?? true);
    const computePercolation = withinLimit && (options?.includePercolation ?? true);

    const impactedByNode = new Map<string, string[]>();
    const impactedFlowsByNode = new Map<string, string[]>();
    const blastRadiusByNode = new Map<string, number>();

    if (withinLimit) {
        for (const startId of allNodeIds) {
            const visited = new Set<string>([startId]);
            const queue = [startId];
            for (let head = 0; head < queue.length; head++) {
                const cur = queue[head];
                for (const dependent of impactIncoming.get(cur) ?? []) {
                    if (!visited.has(dependent)) {
                        visited.add(dependent);
                        queue.push(dependent);
                    }
                }
            }
            visited.delete(startId);
            const unitAndCallerFlows = new Set<string>(flowCallersByUnit.get(startId) ?? []);
            for (const unitId of visited) {
                for (const fc of flowCallersByUnit.get(unitId) ?? []) {
                    unitAndCallerFlows.add(fc);
                }
            }
            const totalFlows = expandFlowAncestors(unitAndCallerFlows, flowToParents);
            if (retainImpactSets) {
                impactedByNode.set(startId, [...visited].sort((a, b) => a.localeCompare(b)));
                impactedFlowsByNode.set(startId, totalFlows);
            } else {
                impactedByNode.set(startId, []);
                impactedFlowsByNode.set(startId, []);
            }
            blastRadiusByNode.set(startId, visited.size + totalFlows.length);
        }
    } else {
        for (const id of allNodeIds) {
            const directFlows = flowCallersByUnit.get(id);
            const directIncomingCount = impactIncoming.get(id)?.size ?? 0;
            impactedByNode.set(id, []);
            const expandedFlows = expandFlowAncestors(directFlows ?? [], flowToParents);
            impactedFlowsByNode.set(id, expandedFlows);
            blastRadiusByNode.set(id, directIncomingCount + expandedFlows.length);
        }
    }

    const fanInValues = allNodeIds.map(id => (incomingAll.get(id)?.size ?? 0) + (flowCallersByUnit.get(id)?.size ?? 0));
    const fanOutValues = allNodeIds.map(id => outgoingAll.get(id)?.size ?? 0);
    const medianFanIn = medianThreshold(fanInValues);
    const medianFanOut = medianThreshold(fanOutValues);

    const nodes: Record<string, UnitNodeReport> = {};
    for (const id of allNodeIds) {
        const doc = docsById.get(id)!;
        const incoming = [...(incomingAll.get(id) ?? [])].sort((a, b) => a.localeCompare(b));
        const outgoing = [...(outgoingAll.get(id) ?? [])].sort((a, b) => a.localeCompare(b));
        const flowCallers = [...(flowCallersByUnit.get(id) ?? [])].sort((a, b) => a.localeCompare(b));
        const fanIn = incoming.length + flowCallers.length;
        const fanOut = outgoing.length;
        const blastRadius = blastRadiusByNode.get(id) ?? 0;
        const visibility = classifyVisibility(fanIn, fanOut, medianFanIn, medianFanOut);
        const nodeKind: UnitNodeReport['nodeKind'] = doc.nodeKind ?? 'function';
        nodes[id] = {
            nodeId: id,
            name: doc.units[0]?.name ?? id.split('/').pop() ?? id,
            nodeKind,
            ...(doc.classOwner ? { classOwner: doc.classOwner } : {}),
            module: moduleOfNode(id, doc.classOwner, ownerModules),
            fanIn,
            fanOut,
            blastRadius,
            ...(withinLimit ? {} : { blastRadiusApproximate: true }),
            visibility,
            inCycle: cycleMemberIds.has(id),
            cycleIds: cycleIdsByNode.get(id) ?? [],
            incoming,
            outgoing,
            impactedUnits: impactedByNode.get(id) ?? [],
            flowCallers,
            impactedFlows: impactedFlowsByNode.get(id) ?? [],
        };
    }

    const percolationCurve: PercolationPoint[] = [];
    const nTotal = allNodeIds.length;
    if (computePercolation && nTotal > 0) {
        const active = new Set(allNodeIds);
        percolationCurve.push({
            removedCount: 0,
            removedShare: 0,
            removedNodeId: null,
            largestComponentShare: largestUndirectedComponentShare(active, undirectedAdj, nTotal),
        });
        const removalOrder = [...allNodeIds].sort((a, b) => {
            const degA = nodes[a].fanIn + nodes[a].fanOut;
            const degB = nodes[b].fanIn + nodes[b].fanOut;
            if (degB !== degA) return degB - degA;
            if (nodes[b].blastRadius !== nodes[a].blastRadius) return nodes[b].blastRadius - nodes[a].blastRadius;
            return a.localeCompare(b);
        });
        for (let i = 0; i < removalOrder.length; i++) {
            const removedNodeId = removalOrder[i];
            active.delete(removedNodeId);
            percolationCurve.push({
                removedCount: i + 1,
                removedShare: Number(((i + 1) / nTotal).toFixed(4)),
                removedNodeId,
                largestComponentShare: largestUndirectedComponentShare(active, undirectedAdj, nTotal),
            });
        }
    }
    const criticalPoint = percolationCurve.find(p => p.largestComponentShare <= 0.5);
    const criticalHubShare = nTotal === 0 || percolationCurve.length === 0 ? 1 : (criticalPoint?.removedShare ?? 1);

    const flowParents: Record<string, string[]> = {};
    for (const [k, v] of flowToParents) {
        flowParents[k] = [...v].sort((a, b) => a.localeCompare(b));
    }

    return {
        nodeCount: allNodeIds.length,
        edgeCount: edges.length,
        edges,
        nodes,
        medianFanIn,
        medianFanOut,
        unitCycles,
        moduleCycles,
        percolationCurve,
        criticalHubShare,
        flowParents,
        ...(!withinLimit ? { truncatedQuadratic: true } : {}),
    };
}

function collectSeedReverseReachable(
    report: GraphAnalyticsReport,
    seedIds: ReadonlySet<string>,
): { impactedUnits: string[]; impactedFlows: string[] } {
    const ownedByClass = new Map<string, string[]>();
    for (const u of Object.values(report.nodes)) {
        if (u.classOwner) {
            ownedByClass.set(u.classOwner, [...(ownedByClass.get(u.classOwner) ?? []), u.nodeId]);
        }
    }

    const visited = new Set<string>(seedIds);
    const queue = [...seedIds];
    for (let head = 0; head < queue.length; head++) {
        const cur = queue[head];
        const entry = report.nodes[cur];
        if (!entry) continue;
        for (const inc of entry.incoming) {
            if (!visited.has(inc)) {
                visited.add(inc);
                queue.push(inc);
            }
        }
        // Modifying an owned method impacts its owning class (which then propagates to callers of that class)
        if (entry.classOwner && report.nodes[entry.classOwner] && !visited.has(entry.classOwner)) {
            visited.add(entry.classOwner);
            queue.push(entry.classOwner);
        }
        // Modifying a class frame impacts all of its owned methods
        for (const ownedId of ownedByClass.get(cur) ?? []) {
            if (!visited.has(ownedId)) {
                visited.add(ownedId);
                queue.push(ownedId);
            }
        }
    }
    for (const s of seedIds) visited.delete(s);
    const impactedUnits = [...visited].sort((a, b) => a.localeCompare(b));
    const directAndTransitiveFlows = new Set<string>();
    for (const s of seedIds) {
        for (const fc of report.nodes[s]?.flowCallers ?? []) directAndTransitiveFlows.add(fc);
    }
    for (const u of impactedUnits) {
        for (const fc of report.nodes[u]?.flowCallers ?? []) directAndTransitiveFlows.add(fc);
    }
    const impactedFlows = expandFlowAncestors(directAndTransitiveFlows, report.flowParents);
    return { impactedUnits, impactedFlows };
}

/**
 * Query transitive blast radius & dependency topology for a unit, class frame, or module prefix.
 */
export function queryBlastRadius(
    report: GraphAnalyticsReport,
    targetId: string,
): BlastRadiusResult | null {
    const direct = report.nodes[targetId];
    if (direct) {
        const seedIds = new Set<string>([targetId]);
        if (direct.nodeKind === 'class') {
            for (const unit of Object.values(report.nodes)) {
                if (unit.classOwner === targetId) seedIds.add(unit.nodeId);
            }
        }
        const incomingSet = new Set<string>();
        const outgoingSet = new Set<string>();
        const directFlowSet = new Set<string>();
        for (const seed of seedIds) {
            const entry = report.nodes[seed];
            if (!entry) continue;
            for (const u of entry.incoming) if (!seedIds.has(u)) incomingSet.add(u);
            for (const u of entry.outgoing) if (!seedIds.has(u)) outgoingSet.add(u);
            for (const f of entry.flowCallers) directFlowSet.add(f);
        }
        const { impactedUnits: transitiveImpactedUnits, impactedFlows } = collectSeedReverseReachable(report, seedIds);
        const relevantEdges = report.edges.filter(e => seedIds.has(e.source) || seedIds.has(e.target));
        return {
            target: targetId,
            resolvedKind: direct.nodeKind === 'class' ? 'class' : 'unit',
            resolvedIds: [...seedIds].sort((a, b) => a.localeCompare(b)),
            visibility: direct.visibility,
            inCycle: [...seedIds].some(id => report.nodes[id]?.inCycle),
            directIncoming: [...incomingSet].sort((a, b) => a.localeCompare(b)),
            directOutgoing: [...outgoingSet].sort((a, b) => a.localeCompare(b)),
            transitiveImpactedUnits,
            impactedFlows,
            blastRadius: transitiveImpactedUnits.length + impactedFlows.length,
            fanIn: incomingSet.size + directFlowSet.size,
            fanOut: outgoingSet.size,
            edges: relevantEdges,
        };
    }

    const prefix = targetId.replace(/\/+$/, '');
    const matching = Object.values(report.nodes)
        .filter(n => n.module === prefix || n.nodeId.startsWith(`${prefix}/`))
        .map(n => n.nodeId)
        .sort((a, b) => a.localeCompare(b));
    if (matching.length === 0) return null;

    const matchingSet = new Set(matching);
    const incomingSet = new Set<string>();
    const outgoingSet = new Set<string>();
    const directFlowSet = new Set<string>();
    for (const id of matching) {
        const entry = report.nodes[id];
        for (const u of entry.incoming) if (!matchingSet.has(u)) incomingSet.add(u);
        for (const u of entry.outgoing) if (!matchingSet.has(u)) outgoingSet.add(u);
        for (const f of entry.flowCallers) directFlowSet.add(f);
    }
    const { impactedUnits: transitiveImpactedUnits, impactedFlows } = collectSeedReverseReachable(report, matchingSet);
    return {
        target: prefix,
        resolvedKind: 'module',
        resolvedIds: matching,
        inCycle: matching.some(id => report.nodes[id]?.inCycle),
        directIncoming: [...incomingSet].sort((a, b) => a.localeCompare(b)),
        directOutgoing: [...outgoingSet].sort((a, b) => a.localeCompare(b)),
        transitiveImpactedUnits,
        impactedFlows,
        blastRadius: transitiveImpactedUnits.length + impactedFlows.length,
        fanIn: incomingSet.size + directFlowSet.size,
        fanOut: outgoingSet.size,
        edges: report.edges.filter(e => matchingSet.has(e.source) !== matchingSet.has(e.target)),
    };
}

/**
 * Rank architectural hotspots (hubs, cycles, high fan-out, high complexity, LCOM4 >= 2 classes).
 */
export function rankHotspots(
    report: GraphAnalyticsReport,
    options?: {
        limit?: number;
        metricsByNode?: Record<string, UnitMetrics>;
        cohesionByClass?: Record<string, ClassCohesionMetrics>;
    },
): HotspotEntry[] {
    const entries: HotspotEntry[] = [];
    for (const unit of Object.values(report.nodes)) {
        const m = options?.metricsByNode?.[unit.nodeId];
        const cohesion = options?.cohesionByClass?.[unit.nodeId];
        const reasons: string[] = [];
        let score = unit.blastRadius * 2 + unit.fanIn * 1.5 + unit.fanOut;

        if (unit.visibility === 'core') {
            reasons.push('core-hub');
            score += 6;
        } else if (unit.visibility === 'shared') {
            reasons.push('shared-hub');
            score += 3;
        } else if (unit.visibility === 'control') {
            reasons.push('control-hub');
            score += 2;
        }
        if (unit.inCycle) {
            reasons.push('cycle-participant');
            score += 8;
        }
        if (m?.cyclomatic !== undefined && m.cyclomatic >= 10) {
            reasons.push(`high-cyclomatic(${m.cyclomatic})`);
            score += m.cyclomatic - 7;
        }
        if (m?.maxNesting !== undefined && m.maxNesting >= 4) {
            reasons.push(`deep-nesting(${m.maxNesting})`);
            score += (m.maxNesting - 3) * 2;
        }
        if (cohesion && cohesion.lcom4 >= 2) {
            reasons.push(`low-cohesion(LCOM4=${cohesion.lcom4})`);
            score += cohesion.lcom4 * 3;
        }

        entries.push({
            nodeId: unit.nodeId,
            name: unit.name,
            module: unit.module,
            visibility: unit.visibility,
            score: Math.round(score * 100) / 100,
            fanIn: unit.fanIn,
            fanOut: unit.fanOut,
            blastRadius: unit.blastRadius,
            inCycle: unit.inCycle,
            ...(m ? { loc: m.loc, cyclomatic: m.cyclomatic, maxNesting: m.maxNesting } : {}),
            ...(cohesion ? { lcom4: cohesion.lcom4, cbo: cohesion.cbo } : {}),
            reasons,
        });
    }

    entries.sort((a, b) => b.score - a.score || b.blastRadius - a.blastRadius || a.nodeId.localeCompare(b.nodeId));
    const limit = options?.limit;
    return limit !== undefined && limit >= 0 ? entries.slice(0, limit) : entries;
}

/**
 * Language-agnostic Class-as-Frame cohesion (LCOM4) & coupling (CBO) calculator (#72).
 */
export function computeClassCohesion(
    documents: readonly HarnessDocument[],
    metricsByNode?: Record<string, UnitMetrics>,
): Record<string, ClassCohesionMetrics> {
    const docsById = new Map<string, HarnessDocument>();
    const ownedDocsByClass = new Map<string, Array<[string, HarnessDocument]>>();
    const classOrTypeIdsByShort = new Map<string, string[]>();

    for (const doc of documents) {
        const id = docNodeId(doc);
        docsById.set(id, doc);
        if (doc.classOwner) {
            ownedDocsByClass.set(doc.classOwner, [...(ownedDocsByClass.get(doc.classOwner) ?? []), [id, doc]]);
        }
        if (doc.nodeKind === 'class' || doc.nodeKind === 'type') {
            const short = doc.units[0]?.name ?? id.split('/').pop() ?? id;
            classOrTypeIdsByShort.set(short, [...(classOrTypeIdsByShort.get(short) ?? []), id]);
        }
    }

    const canonicalExternalRef = (rawRef: string, classId: string, ownClassName: string): string | null => {
        const trimmed = rawRef.trim();
        if (!trimmed) return null;
        if (docsById.has(trimmed)) {
            const target = docsById.get(trimmed)!;
            if (trimmed === classId || target.classOwner === classId) return null;
            return target.classOwner ?? trimmed;
        }
        const normalized = normalizeBaseClassName(trimmed);
        if (!normalized || normalized === ownClassName) return null;
        if (/^(?:str|int|float|bool|None|Any|string|number|boolean|void|unknown|never|object)$/i.test(normalized)) {
            return null;
        }
        const matches = classOrTypeIdsByShort.get(normalized);
        if (matches && matches.length === 1) {
            if (matches[0] === classId) return null;
            return matches[0];
        }
        return normalized;
    };

    const result: Record<string, ClassCohesionMetrics> = {};
    for (const [classId, classDoc] of docsById) {
        if (classDoc.nodeKind !== 'class') continue;
        const ownClassName = classDoc.units[0]?.name ?? classId.split('/').pop() ?? classId;
        const ownedDocs = (ownedDocsByClass.get(classId) ?? []).slice().sort(([a], [b]) => a.localeCompare(b));

        const methods: Array<{ id: string; leafName: string; metrics?: UnitMetrics }> = [];
        const externalRefs = new Set<string>();
        const recordRef = (raw: string) => {
            const canonical = canonicalExternalRef(raw, classId, ownClassName);
            if (canonical) externalRefs.add(canonical);
        };

        for (const base of classDoc.classMeta?.bases ?? []) recordRef(base);
        for (const dep of classDoc.uses ?? []) recordRef(dep);
        for (const field of classDoc.classMeta?.fields ?? []) {
            if (field.annotation) recordRef(field.annotation);
        }

        for (const [methodId, methodDoc] of ownedDocs) {
            const metrics = metricsByNode?.[methodId] ?? methodDoc.metrics;
            const leafName = methodDoc.units[0]?.name ?? methodId.split('/').pop() ?? methodId;
            for (const dep of methodDoc.uses ?? []) recordRef(dep);
            for (const ext of metrics?.externalTypes ?? []) recordRef(ext);
            if (!metrics?.isConstructor) {
                methods.push({ id: methodId, leafName, metrics });
            }
        }

        const adj = new Map<string, Set<string>>();
        const byLeafName = new Map<string, string[]>();
        for (const m of methods) {
            adj.set(m.id, new Set<string>());
            byLeafName.set(m.leafName, [...(byLeafName.get(m.leafName) ?? []), m.id]);
        }

        const byField = new Map<string, string[]>();
        for (const m of methods) {
            for (const field of m.metrics?.fieldAccesses ?? []) {
                byField.set(field, [...(byField.get(field) ?? []), m.id]);
            }
            for (const called of m.metrics?.siblingCalls ?? []) {
                for (const targetId of byLeafName.get(called) ?? []) {
                    if (targetId !== m.id) {
                        adj.get(m.id)?.add(targetId);
                        adj.get(targetId)?.add(m.id);
                    }
                }
            }
        }
        for (const users of byField.values()) {
            for (let i = 0; i < users.length; i++) {
                for (let j = i + 1; j < users.length; j++) {
                    adj.get(users[i])?.add(users[j]);
                    adj.get(users[j])?.add(users[i]);
                }
            }
        }

        const visited = new Set<string>();
        const components: string[][] = [];
        for (const m of methods) {
            if (visited.has(m.id)) continue;
            const comp: string[] = [];
            const queue = [m.id];
            visited.add(m.id);
            while (queue.length > 0) {
                const cur = queue.shift()!;
                comp.push(cur);
                for (const next of adj.get(cur) ?? []) {
                    if (!visited.has(next)) {
                        visited.add(next);
                        queue.push(next);
                    }
                }
            }
            comp.sort((a, b) => a.localeCompare(b));
            components.push(comp);
        }
        components.sort((a, b) => a[0].localeCompare(b[0]));

        const lcom4 = components.length;
        const cbo = externalRefs.size;
        const advisory = lcom4 >= 2
            ? `Class "${ownClassName}" has LCOM4=${lcom4} disjoint method clusters (${components.map(c => c.map(id => id.split('/').pop()).join(', ')).join(' | ')}); consider splitting.`
            : undefined;

        result[classId] = {
            classId,
            methodCount: methods.length,
            lcom4,
            cbo,
            components,
            ...(advisory ? { advisory } : {}),
        };
    }
    return result;
}

/**
 * Deterministic browser-safe digest covering all graph-relevant document dependencies and
 * flow instance/region call targets (#77 PR review P1).
 */
export function computeGraphDigest(
    documents: readonly HarnessDocument[],
    flows: readonly HarnessFlow[] = [],
): string {
    const docKeys = [...documents]
        .sort((a, b) => a.path.localeCompare(b.path))
        .map(d => {
            const uses = [...(d.uses ?? [])].sort((a, b) => a.localeCompare(b)).join(',');
            const bases = [...(d.classMeta?.bases ?? [])].sort((a, b) => a.localeCompare(b)).join(',');
            return `${d.path}:${d.sourceHash}:${d.nodeKind ?? ''}:${d.classOwner ?? ''}:${uses}:${bases}`;
        });
    const flowKeys = [...flows]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map(f => {
            if (!f.flow) return `${f.id}:err:${f.problem ?? ''}`;
            const instances = [...f.flow.instances]
                .sort((a, b) => a.id.localeCompare(b.id))
                .map(i => `${i.id}:${i.kind ?? ''}:${i.node}`)
                .join(',');
            const regions = [...(f.flow.regions ?? [])]
                .sort((a, b) => a.id.localeCompare(b.id))
                .map(r => (r.kind === 'branch'
                    ? `${r.id}:branch:${r.thenFlow ?? ''}:${r.elseFlow ?? ''}`
                    : `${r.id}:${r.kind}:${r.bodyFlow ?? ''}`))
                .join(',');
            return `${f.id}:${instances}#${regions}`;
        });
    return `${docKeys.join('|')}||${flowKeys.join('|')}`;
}
