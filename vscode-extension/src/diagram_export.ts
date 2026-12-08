import {
    analyzeProjectGraph,
    computeClassCohesion,
    queryBlastRadius,
    type GraphAnalyticsReport,
} from './graph_analytics';
import type { ClassCohesionMetrics, HarnessDocument, HarnessSnapshot, SemanticGraphEdgeKind } from './harness_protocol';
import { nodeIdForPath } from './slate_model';

export interface ClassDiagramMember {
    name: string;
    detail: string;
    visibility: '+' | '-' | '#';
    isStatic?: boolean;
}

export interface ClassDiagramNode {
    id: string;
    mermaidId: string;
    name: string;
    stereotype: 'class' | 'interface' | 'type';
    fields: ClassDiagramMember[];
    methods: ClassDiagramMember[];
    lcom4?: number;
    cbo?: number;
}

export interface ClassDiagramEdge {
    source: string;
    target: string;
    sourceMermaidId: string;
    targetMermaidId: string;
    kind: Extract<SemanticGraphEdgeKind, 'extends' | 'type' | 'uses'>;
    inCycle: boolean;
}

export interface ClassDiagramModel {
    projectName: string;
    nodes: ClassDiagramNode[];
    edges: ClassDiagramEdge[];
}

function docNodeId(doc: HarnessDocument): string {
    return nodeIdForPath(doc.path) ?? doc.id;
}

function sanitizeMermaidId(raw: string, used: Set<string>): string {
    const base = raw.replace(/[^A-Za-z0-9_]/g, '_').replace(/^(\d)/, '_$1') || 'Node';
    let candidate = base;
    let counter = 2;
    while (used.has(candidate)) {
        candidate = `${base}_${counter++}`;
    }
    used.add(candidate);
    return candidate;
}

function escapeXml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function memberVisibility(raw: string): '+' | '-' | '#' {
    const trimmed = raw.trim();
    if (/^(?:private\b|def\s+__?|_\w)/.test(trimmed)) return '-';
    if (/^protected\b/.test(trimmed)) return '#';
    return '+';
}

function extractTypeMembers(source: string): ClassDiagramMember[] {
    const members: ClassDiagramMember[] = [];
    for (const line of source.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || /^(?:export\s+)?(?:interface|type)\b/.test(trimmed) || trimmed === '{' || trimmed === '}' || trimmed.startsWith('//')) {
            continue;
        }
        const cleaned = trimmed.replace(/[;,]$/, '');
        if (cleaned.length > 0 && cleaned.length <= 80) {
            members.push({ name: cleaned.split(/[?:(]/)[0]?.trim() || cleaned, detail: cleaned, visibility: '+' });
        }
        if (members.length >= 10) break;
    }
    return members;
}

/**
 * Pure-data Class Diagram builder transforming Slate Class-as-Frame & kind:"type" nodes
 * + Graph Analytics edges into a language-agnostic model (#74).
 */
export function buildClassDiagramModel(
    snapshot: Pick<HarnessSnapshot, 'projectName' | 'documents' | 'flows' | 'classCohesion'>,
    analyticsReport?: GraphAnalyticsReport,
): ClassDiagramModel {
    const report = analyticsReport ?? analyzeProjectGraph(
        { documents: snapshot.documents, flows: snapshot.flows },
        { includePercolation: false },
    );
    const cohesionMap: Record<string, ClassCohesionMetrics> = snapshot.classCohesion ?? computeClassCohesion(snapshot.documents);

    const docsById = new Map<string, HarnessDocument>();
    for (const doc of snapshot.documents) docsById.set(docNodeId(doc), doc);

    const diagramDocs = snapshot.documents
        .filter(doc => doc.nodeKind === 'class' || doc.nodeKind === 'type')
        .sort((a, b) => docNodeId(a).localeCompare(docNodeId(b)));

    const usedMermaidIds = new Set<string>();
    const mermaidIdByNodeId = new Map<string, string>();
    const diagramNodeIds = new Set<string>();
    for (const doc of diagramDocs) {
        const id = docNodeId(doc);
        diagramNodeIds.add(id);
        mermaidIdByNodeId.set(id, sanitizeMermaidId(id, usedMermaidIds));
    }

    const ownedByClass = new Map<string, HarnessDocument[]>();
    for (const doc of snapshot.documents) {
        if (!doc.classOwner) continue;
        ownedByClass.set(doc.classOwner, [...(ownedByClass.get(doc.classOwner) ?? []), doc]);
    }

    const nodes: ClassDiagramNode[] = diagramDocs.map(doc => {
        const id = docNodeId(doc);
        const name = doc.units[0]?.name ?? id.split('/').pop() ?? id;
        const src = doc.source ?? '';
        const stereotype: ClassDiagramNode['stereotype'] = doc.nodeKind === 'type'
            ? (/\binterface\s+/.test(src) ? 'interface' : 'type')
            : 'class';

        const fields: ClassDiagramMember[] = doc.nodeKind === 'type'
            ? extractTypeMembers(src)
            : (doc.classMeta?.fields ?? []).map(f => ({
                name: f.name,
                detail: `${f.name}${f.annotation ? `: ${f.annotation}` : ''}`,
                visibility: memberVisibility(f.raw),
            }));

        const methods: ClassDiagramMember[] = (ownedByClass.get(id) ?? [])
            .slice()
            .sort((a, b) => (a.units[0]?.name ?? docNodeId(a)).localeCompare(b.units[0]?.name ?? docNodeId(b)))
            .map(mDoc => {
                const sig = mDoc.units[0]?.signature ?? mDoc.units[0]?.name ?? docNodeId(mDoc).split('/').pop() ?? 'method';
                const cleanSig = sig.replace(/^(?:public|private|protected)\s+/, '').trim();
                return {
                    name: mDoc.units[0]?.name ?? cleanSig,
                    detail: cleanSig,
                    visibility: memberVisibility(sig),
                    isStatic: /\bstatic\b/.test(sig),
                };
            });

        const cohesion = cohesionMap[id];
        return {
            id,
            mermaidId: mermaidIdByNodeId.get(id)!,
            name,
            stereotype,
            fields,
            methods,
            ...(cohesion ? { lcom4: cohesion.lcom4, cbo: cohesion.cbo } : {}),
        };
    });

    // Lift edges between class frames / type nodes (folding owned methods to their owning class frame)
    const liftedEdges = new Map<string, ClassDiagramEdge>();
    const mapEndpoint = (rawId: string): string => docsById.get(rawId)?.classOwner ?? rawId;
    for (const edge of report.edges) {
        if (edge.kind !== 'extends' && edge.kind !== 'type' && edge.kind !== 'uses') continue;
        const src = mapEndpoint(edge.source);
        const dst = mapEndpoint(edge.target);
        if (src === dst || !diagramNodeIds.has(src) || !diagramNodeIds.has(dst)) continue;
        const key = `${src}\0${dst}\0${edge.kind}`;
        const existing = liftedEdges.get(key);
        if (existing) {
            if (edge.inCycle) existing.inCycle = true;
        } else {
            liftedEdges.set(key, {
                source: src,
                target: dst,
                sourceMermaidId: mermaidIdByNodeId.get(src)!,
                targetMermaidId: mermaidIdByNodeId.get(dst)!,
                kind: edge.kind,
                inCycle: edge.inCycle,
            });
        }
    }

    const edges = [...liftedEdges.values()].sort(
        (a, b) => a.source.localeCompare(b.source) || a.target.localeCompare(b.target) || a.kind.localeCompare(b.kind),
    );

    return {
        projectName: snapshot.projectName,
        nodes,
        edges,
    };
}

/**
 * Render valid Mermaid `classDiagram` Markdown text from a `ClassDiagramModel`.
 */
export function renderClassDiagramMermaid(model: ClassDiagramModel): string {
    const lines: string[] = ['classDiagram'];
    if (model.nodes.length === 0) {
        lines.push('    %% No class frames or type nodes in snapshot');
        return lines.join('\n');
    }
    for (const node of model.nodes) {
        lines.push(`    class ${node.mermaidId}["${node.name.replace(/"/g, "'")}"] {`);
        if (node.stereotype !== 'class') {
            lines.push(`        <<${node.stereotype}>>`);
        }
        for (const field of node.fields) {
            lines.push(`        ${field.visibility}${field.detail.replace(/[{}]/g, '')}`);
        }
        for (const method of node.methods) {
            lines.push(`        ${method.visibility}${method.detail.replace(/[{}]/g, '')}${method.isStatic ? '$' : ''}`);
        }
        lines.push('    }');
    }
    for (const edge of model.edges) {
        const arrow = edge.kind === 'extends' ? '--|>' : edge.kind === 'type' ? '..>' : '-->';
        const cycleNote = edge.inCycle ? ' : cycle' : '';
        lines.push(`    ${edge.sourceMermaidId} ${arrow} ${edge.targetMermaidId}${cycleNote}`);
    }
    return lines.join('\n');
}

/**
 * Render a deterministic self-contained SVG class diagram from a `ClassDiagramModel`.
 */
export function renderClassDiagramSvg(model: ClassDiagramModel): string {
    const cols = Math.max(1, Math.min(3, model.nodes.length || 1));
    const cardW = 240;
    const gapX = 56;
    const gapY = 56;
    const pad = 24;

    const cardBoxes = model.nodes.map((node, idx) => {
        const col = idx % cols;
        const row = Math.floor(idx / cols);
        const visibleRows = 1 + (node.stereotype !== 'class' ? 1 : 0) + Math.min(node.fields.length, 6) + Math.min(node.methods.length, 8);
        const cardH = Math.max(76, 36 + visibleRows * 16);
        const x = pad + col * (cardW + gapX);
        const y = pad + row * (220 + gapY);
        return { node, x, y, w: cardW, h: cardH };
    });

    const boxById = new Map(cardBoxes.map(b => [b.node.id, b]));
    const width = Math.max(320, pad * 2 + cols * cardW + Math.max(0, cols - 1) * gapX);
    const maxY = cardBoxes.reduce((m, b) => Math.max(m, b.y + b.h), 120);
    const height = maxY + pad;

    const clipToBoxBorder = (
        centerFrom: { x: number; y: number },
        centerTo: { x: number; y: number },
        box: { x: number; y: number; w: number; h: number },
        margin = 0,
    ): { x: number; y: number } => {
        const dx = centerTo.x - centerFrom.x;
        const dy = centerTo.y - centerFrom.y;
        if (dx === 0 && dy === 0) return { x: centerFrom.x, y: centerFrom.y };
        const halfW = box.w / 2 + margin;
        const halfH = box.h / 2 + margin;
        const sx = dx !== 0 ? halfW / Math.abs(dx) : Number.POSITIVE_INFINITY;
        const sy = dy !== 0 ? halfH / Math.abs(dy) : Number.POSITIVE_INFINITY;
        const t = Math.min(sx, sy);
        return {
            x: Math.round((centerFrom.x + dx * t) * 10) / 10,
            y: Math.round((centerFrom.y + dy * t) * 10) / 10,
        };
    };

    const svgLines: string[] = [
        `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" style="font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)" font-size="11">`,
        '  <defs>',
        '    <marker id="arrow-uses" markerWidth="10" markerHeight="7" refX="9" refY="3.5" orient="auto"><polygon points="0 0, 10 3.5, 0 7" fill="var(--strata-text-secondary, #9da5ad)"/></marker>',
        '    <marker id="arrow-extends" markerWidth="12" markerHeight="10" refX="11" refY="5" orient="auto"><polygon points="0 0, 12 5, 0 10" fill="var(--strata-bg, #101214)" stroke="var(--strata-info, #62d9ff)" stroke-width="1.5"/></marker>',
        '    <marker id="arrow-cycle" markerWidth="10" markerHeight="7" refX="9" refY="3.5" orient="auto"><polygon points="0 0, 10 3.5, 0 7" fill="var(--strata-error, #ff6b6b)"/></marker>',
        '  </defs>',
        `  <rect width="${width}" height="${height}" fill="var(--strata-bg, #101214)"/>`,
    ];

    for (const box of cardBoxes) {
        const { node, x, y, w, h } = box;
        svgLines.push(`  <g data-node-id="${escapeXml(node.id)}">`);
        svgLines.push(`    <rect x="${x}" y="${y}" width="${w}" height="${h}" fill="var(--strata-layer-01, #191d21)" stroke="var(--strata-border, #30353a)" stroke-width="1.2"/>`);
        svgLines.push(`    <rect x="${x}" y="${y}" width="${w}" height="28" fill="var(--strata-layer-02, #232830)"/>`);
        let cursorY = y + 18;
        svgLines.push(`    <text x="${x + 10}" y="${cursorY}" fill="var(--strata-text-primary, #f3f4f6)" font-weight="bold">${escapeXml(node.name)}</text>`);
        cursorY += 24;
        if (node.stereotype !== 'class') {
            svgLines.push(`    <text x="${x + 10}" y="${cursorY}" fill="var(--strata-text-secondary, #9da5ad)">&lt;&lt;${escapeXml(node.stereotype)}&gt;&gt;</text>`);
            cursorY += 16;
        }
        for (const field of node.fields.slice(0, 6)) {
            svgLines.push(`    <text x="${x + 10}" y="${cursorY}" fill="var(--strata-text-primary, #f3f4f6)">${escapeXml(`${field.visibility} ${field.detail}`.slice(0, 34))}</text>`);
            cursorY += 16;
        }
        for (const method of node.methods.slice(0, 8)) {
            svgLines.push(`    <text x="${x + 10}" y="${cursorY}" fill="var(--strata-info, #62d9ff)">${escapeXml(`${method.visibility} ${method.detail}`.slice(0, 34))}</text>`);
            cursorY += 16;
        }
        svgLines.push('  </g>');
    }

    for (const edge of model.edges) {
        const src = boxById.get(edge.source);
        const dst = boxById.get(edge.target);
        if (!src || !dst) continue;
        const srcCenter = { x: src.x + src.w / 2, y: src.y + src.h / 2 };
        const dstCenter = { x: dst.x + dst.w / 2, y: dst.y + dst.h / 2 };
        const start = clipToBoxBorder(srcCenter, dstCenter, src, 0);
        const end = clipToBoxBorder(dstCenter, srcCenter, dst, 3);
        const stroke = edge.inCycle
            ? 'var(--strata-error, #ff6b6b)'
            : edge.kind === 'extends'
                ? 'var(--strata-info, #62d9ff)'
                : edge.kind === 'type'
                    ? 'var(--strata-interactive, #8b9dff)'
                    : 'var(--strata-text-secondary, #9da5ad)';
        const dash = edge.kind === 'type' ? ' stroke-dasharray="6 4"' : '';
        const strokeWidth = edge.kind === 'extends' ? '2.5' : '1.6';
        const marker = edge.inCycle ? 'url(#arrow-cycle)' : edge.kind === 'extends' ? 'url(#arrow-extends)' : 'url(#arrow-uses)';
        svgLines.push(`  <line x1="${start.x}" y1="${start.y}" x2="${end.x}" y2="${end.y}" stroke="${stroke}" stroke-width="${strokeWidth}"${dash} marker-end="${marker}"/>`);
    }
    svgLines.push('</svg>');
    return svgLines.join('\n');
}

/**
 * Build compact, token-budgeted Markdown AI Context for a selected Slate node or module (#74).
 */
export function buildNodeAiContextMarkdown(
    snapshot: Pick<HarnessSnapshot, 'projectName' | 'documents' | 'flows' | 'classCohesion' | 'usages'>,
    nodeId: string,
    options?: { analytics?: GraphAnalyticsReport; maxChars?: number },
): string {
    const maxChars = options?.maxChars ?? 2400;
    const report = options?.analytics ?? analyzeProjectGraph(
        { documents: snapshot.documents, flows: snapshot.flows },
        { includePercolation: false },
    );
    const doc = snapshot.documents.find(d => docNodeId(d) === nodeId);
    const unit = doc?.units.find(u => u.parentId === null) ?? doc?.units[0];
    const blast = queryBlastRadius(report, nodeId);
    const cohesionMap = snapshot.classCohesion ?? computeClassCohesion(snapshot.documents);
    const cohesion = doc?.classCohesion ?? cohesionMap[nodeId] ?? (doc?.classOwner ? cohesionMap[doc.classOwner] : undefined);

    const lines: string[] = [
        `# Slate Context: \`${nodeId}\``,
        `- **Project:** ${snapshot.projectName}`,
        `- **Kind:** ${doc?.nodeKind ?? unit?.kind ?? blast?.resolvedKind ?? 'unit'}${doc?.classOwner ? ` (owner: \`${doc.classOwner}\`)` : ''}`,
    ];
    if (unit?.signature) {
        lines.push(`- **Signature:** \`${unit.signature}\``);
    }
    const intent = typeof unit?.annotation?.intent === 'string' ? unit.annotation.intent : '';
    const contract = typeof unit?.annotation?.contract === 'string' ? unit.annotation.contract : '';
    if (intent) lines.push(`- **Intent:** ${intent}`);
    if (contract) lines.push(`- **Contract:** ${contract}`);

    if (doc?.metrics) {
        lines.push(
            `- **Metrics:** LOC=${doc.metrics.loc}, exec=${doc.metrics.executableLines}, cyclomatic=${doc.metrics.cyclomatic ?? 1}, maxNesting=${doc.metrics.maxNesting ?? 0}`,
        );
    }
    if (cohesion) {
        lines.push(`- **Class Cohesion:** LCOM4=${cohesion.lcom4}, CBO=${cohesion.cbo}, methods=${cohesion.methodCount}`);
        if (cohesion.advisory) lines.push(`  - Advisory: ${cohesion.advisory}`);
    }
    if (blast) {
        lines.push(
            `- **Topology:** visibility=${blast.visibility ?? 'module'}, fanIn=${blast.fanIn}, fanOut=${blast.fanOut}, blastRadius=${blast.blastRadius}, inCycle=${blast.inCycle}`,
        );
        lines.push(`- **Incoming:** ${blast.directIncoming.length > 0 ? blast.directIncoming.join(', ') : '(none)'}`);
        lines.push(`- **Outgoing:** ${blast.directOutgoing.length > 0 ? blast.directOutgoing.join(', ') : '(none)'}`);
        if (blast.transitiveImpactedUnits.length > 0) {
            lines.push(`- **Transitive Impact:** ${blast.transitiveImpactedUnits.slice(0, 12).join(', ')}${blast.transitiveImpactedUnits.length > 12 ? ', ...' : ''}`);
        }
    }
    if (doc && doc.diagnostics.length > 0) {
        lines.push('', '## Open Findings');
        for (const diag of doc.diagnostics) {
            lines.push(`- [${diag.code}] ${diag.message}`);
        }
    }

    const full = lines.join('\n');
    if (full.length <= maxChars) return full;
    const suffix = '\n... (truncated)';
    return `${full.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`;
}
