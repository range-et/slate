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
    const cleaned = rawBase.trim().replace(/<.*$/, '').replace(/\(.*$/, '').trim();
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

    const strongConnect = (v: string) => {
        indices.set(v, index);
        lowlink.set(v, index);
        index++;
        stack.push(v);
        onStack.add(v);

        const neighbors = adjacency.get(v) ?? [];
        for (const w of neighbors) {
            if (!indices.has(w)) {
                strongConnect(w);
                lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
            } else if (onStack.has(w)) {
                lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
            }
        }

        if (lowlink.get(v) === indices.get(v)) {
            const component: string[] = [];
            while (stack.length > 0) {
                const w = stack.pop()!;
                onStack.delete(w);
                component.push(w);
                if (w === v) break;
            }
            const hasSelfLoop = component.length === 1 && (adjacency.get(v) ?? []).includes(v);
            if (component.length > 1 || hasSelfLoop) {
                component.sort((a, b) => a.localeCompare(b));
                sccs.push(component);
            }
        }
    };

    for (const node of [...nodes].sort((a, b) => a.localeCompare(b))) {
        if (!indices.has(node)) strongConnect(node);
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
        while (queue.length > 0) {
            const cur = queue.shift()!;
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

/**
 * Compute language-agnostic graph analytics across canonical Slate documents & flows (#71).
 */
export function analyzeProjectGraph(input: {
    documents: readonly HarnessDocument[];
    flows?: readonly HarnessFlow[];
}): GraphAnalyticsReport {
    const docsById = new Map<string, HarnessDocument>();
    for (const doc of input.documents) {
        docsById.set(docNodeId(doc), doc);
    }

    const ownerModules = new Map<string, string>();
    const classIdsByShortName = new Map<string, string[]>();
    for (const [id, doc] of docsById) {
        if (doc.nodeKind === 'class' || doc.nodeKind === 'type') {
            if (doc.nodeKind === 'class') {
                const slash = id.lastIndexOf('/');
                ownerModules.set(id, slash >= 0 ? id.slice(0, slash) : '(root)');
            }
            const shortName = doc.units[0]?.name ?? id.split('/').pop() ?? id;
            classIdsByShortName.set(shortName, [...(classIdsByShortName.get(shortName) ?? []), id]);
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
        // Ownership edge: owned method depends on owning class frame
        if (doc.classOwner && docsById.has(doc.classOwner)) {
            addEdge(id, doc.classOwner, 'ownership');
        }
        // Inheritance/realization edges from classFrame bases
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
        // Dependency / type-reference edges from uses
        for (const depId of doc.uses ?? []) {
            const targetDoc = docsById.get(depId);
            if (!targetDoc) continue;
            const kind: SemanticGraphEdgeKind = targetDoc.nodeKind === 'type' ? 'type' : 'uses';
            addEdge(id, depId, kind);
        }
    }

    // Collect flow callers per unit and subflow call chains
    const flowCallersByUnit = new Map<string, Set<string>>();
    const flowToSubflows = new Map<string, Set<string>>();
    for (const flowEntry of input.flows ?? []) {
        const flow = flowEntry.flow;
        if (!flow || !Array.isArray(flow.instances)) continue;
        const flowLabel = flowEntry.id === MAIN_FLOW ? 'flow:main' : `flow:${flowEntry.id}`;
        for (const inst of flow.instances) {
            if (!inst.node || inst.kind === 'value' || inst.kind === 'viewer') continue;
            if (docsById.has(inst.node)) {
                const set = flowCallersByUnit.get(inst.node) ?? new Set<string>();
                set.add(flowLabel);
                flowCallersByUnit.set(inst.node, set);
            } else if (inst.node.startsWith('flow:')) {
                const subSet = flowToSubflows.get(inst.node) ?? new Set<string>();
                subSet.add(flowLabel);
                flowToSubflows.set(inst.node, subSet);
            }
        }
    }

    const expandImpactedFlows = (directFlows: Iterable<string>): string[] => {
        const visited = new Set<string>();
        const queue = [...directFlows];
        for (const f of queue) visited.add(f);
        while (queue.length > 0) {
            const cur = queue.shift()!;
            for (const callerFlow of flowToSubflows.get(cur) ?? []) {
                if (!visited.has(callerFlow)) {
                    visited.add(callerFlow);
                    queue.push(callerFlow);
                }
            }
        }
        return [...visited].sort((a, b) => a.localeCompare(b));
    };

    const allNodeIds = [...docsById.keys()].sort((a, b) => a.localeCompare(b));
    const outgoingAll = new Map<string, Set<string>>();
    const incomingAll = new Map<string, Set<string>>();
    const dependencyAdj = new Map<string, Set<string>>();
    const undirectedAdj = new Map<string, Set<string>>();
    for (const id of allNodeIds) {
        outgoingAll.set(id, new Set<string>());
        incomingAll.set(id, new Set<string>());
        dependencyAdj.set(id, new Set<string>());
        undirectedAdj.set(id, new Set<string>());
    }

    const edges = [...edgeMap.values()].sort(
        (a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target) || a.kind.localeCompare(b.kind),
    );
    for (const edge of edges) {
        outgoingAll.get(edge.source)?.add(edge.target);
        incomingAll.get(edge.target)?.add(edge.source);
        undirectedAdj.get(edge.source)?.add(edge.target);
        undirectedAdj.get(edge.target)?.add(edge.source);
        if (edge.kind !== 'ownership') {
            dependencyAdj.get(edge.source)?.add(edge.target);
        }
    }

    // Unit-level SCC cycles (exclude ownership edges so class frame <-> owned method is not a fake cycle)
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

    // Module-level SCC cycles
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

    // Reverse-BFS transitive blast radius per unit
    const impactedByNode = new Map<string, string[]>();
    const impactedFlowsByNode = new Map<string, string[]>();
    const blastRadiusByNode = new Map<string, number>();
    for (const startId of allNodeIds) {
        const visited = new Set<string>([startId]);
        const queue = [startId];
        while (queue.length > 0) {
            const cur = queue.shift()!;
            for (const dependent of incomingAll.get(cur) ?? []) {
                if (!visited.has(dependent)) {
                    visited.add(dependent);
                    queue.push(dependent);
                }
            }
        }
        visited.delete(startId);
        const impactedUnits = [...visited].sort((a, b) => a.localeCompare(b));
        impactedByNode.set(startId, impactedUnits);
        const directFlows = flowCallersByUnit.get(startId) ?? [];
        const unitAndCallerFlows = new Set<string>(directFlows);
        for (const unitId of impactedUnits) {
            for (const fc of flowCallersByUnit.get(unitId) ?? []) {
                unitAndCallerFlows.add(fc);
            }
        }
        const totalFlows = expandImpactedFlows(unitAndCallerFlows);
        impactedFlowsByNode.set(startId, totalFlows);
        blastRadiusByNode.set(startId, impactedUnits.length + totalFlows.length);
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

    // Percolation robustness curve S(q)
    const percolationCurve: PercolationPoint[] = [];
    const nTotal = allNodeIds.length;
    if (nTotal > 0) {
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
    const criticalHubShare = nTotal === 0 ? 1 : (criticalPoint?.removedShare ?? 1);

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
    };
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
        const impactedSet = new Set<string>();
        const incomingSet = new Set<string>();
        const outgoingSet = new Set<string>();
        const flowsSet = new Set<string>();
        for (const seed of seedIds) {
            const entry = report.nodes[seed];
            if (!entry) continue;
            for (const u of entry.impactedUnits) if (!seedIds.has(u)) impactedSet.add(u);
            for (const u of entry.incoming) if (!seedIds.has(u)) incomingSet.add(u);
            for (const u of entry.outgoing) if (!seedIds.has(u)) outgoingSet.add(u);
            for (const f of entry.impactedFlows) flowsSet.add(f);
        }
        const impactedFlows = [...flowsSet].sort((a, b) => a.localeCompare(b));
        const transitiveImpactedUnits = [...impactedSet].sort((a, b) => a.localeCompare(b));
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
            fanIn: incomingSet.size + direct.flowCallers.length,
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
    const impactedSet = new Set<string>();
    const flowSet = new Set<string>();
    for (const id of matching) {
        const entry = report.nodes[id];
        for (const u of entry.incoming) if (!matchingSet.has(u)) incomingSet.add(u);
        for (const u of entry.outgoing) if (!matchingSet.has(u)) outgoingSet.add(u);
        for (const u of entry.impactedUnits) if (!matchingSet.has(u)) impactedSet.add(u);
        for (const f of entry.impactedFlows) flowSet.add(f);
    }
    const impactedFlows = [...flowSet].sort((a, b) => a.localeCompare(b));
    const transitiveImpactedUnits = [...impactedSet].sort((a, b) => a.localeCompare(b));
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
        fanIn: incomingSet.size + impactedFlows.length,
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
    for (const doc of documents) {
        docsById.set(docNodeId(doc), doc);
    }

    const result: Record<string, ClassCohesionMetrics> = {};
    for (const [classId, classDoc] of docsById) {
        if (classDoc.nodeKind !== 'class') continue;
        const ownClassName = classDoc.units[0]?.name ?? classId.split('/').pop() ?? classId;
        const ownedDocs = [...docsById.entries()]
            .filter(([, doc]) => doc.classOwner === classId)
            .sort(([a], [b]) => a.localeCompare(b));

        const methods: Array<{ id: string; leafName: string; metrics?: UnitMetrics }> = [];
        const externalRefs = new Set<string>(classDoc.classMeta?.bases ?? []);
        for (const dep of classDoc.uses ?? []) {
            if (dep !== classId && docsById.get(dep)?.classOwner !== classId) {
                externalRefs.add(dep);
            }
        }
        for (const field of classDoc.classMeta?.fields ?? []) {
            if (field.annotation) {
                const base = normalizeBaseClassName(field.annotation);
                if (base && base !== ownClassName && !/^(?:str|int|float|bool|None|Any|string|number|boolean|void|unknown|never|object)$/i.test(base)) {
                    externalRefs.add(base);
                }
            }
        }

        for (const [methodId, methodDoc] of ownedDocs) {
            const metrics = metricsByNode?.[methodId] ?? methodDoc.metrics;
            const leafName = methodDoc.units[0]?.name ?? methodId.split('/').pop() ?? methodId;
            for (const dep of methodDoc.uses ?? []) {
                if (dep !== classId && docsById.get(dep)?.classOwner !== classId) {
                    externalRefs.add(dep);
                }
            }
            for (const ext of metrics?.externalTypes ?? []) {
                if (ext !== ownClassName) externalRefs.add(ext);
            }
            if (!metrics?.isConstructor) {
                methods.push({ id: methodId, leafName, metrics });
            }
        }

        // Connected components over shared fieldAccesses and siblingCalls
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
