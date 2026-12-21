import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import type { CiVerificationReport } from './ci_verifier';
import { flowIdForPath, parseFlow } from './flow';
import { analyzeProjectGraph, computeClassCohesion } from './graph_analytics';
import type { HarnessDocument, HarnessFlow, VisibilityTier } from './harness_protocol';
import { pairedCodeRelPath } from './node_storage';
import { CONFIG_PATH, DEFAULT_NODE_LANGUAGE, indexNode, parseConfig } from './slate_folder';

export const CI_BASELINE_VERSION = 1;

export type CiPillarName = 'schema' | 'stub' | 'code' | 'test';

export interface FingerprintedFinding {
    fingerprint: string;
    pillar: CiPillarName;
    code: string;
    nodeId: string;
    normalizedTarget: string;
    rawMessage: string;
}

export interface BaselineHubEntry {
    nodeId: string;
    visibility: Extract<VisibilityTier, 'core' | 'shared'>;
    blastRadius: number;
    fanIn: number;
    fanOut: number;
}

export interface CiBaselineStats {
    nodesCount: number;
    flowsCount: number;
    atomicNodesCount: number;
    jpl60ViolationsCount: number;
    coveredNodesCount: number;
    missingTestsCount: number;
    highComplexityCount: number;
    lowCohesionClassesCount: number;
    findingsCount: number;
    unitCyclesCount: number;
    moduleCyclesCount: number;
}

export interface CiBaselineSnapshot {
    version: number;
    generatedAt: string;
    projectName: string;
    valid: boolean;
    pillars: {
        schema: boolean;
        stub: boolean;
        code: boolean;
        test: boolean;
    };
    stats: CiBaselineStats;
    findings: FingerprintedFinding[];
    unitCycles: string[];
    moduleCycles: string[];
    hubs: BaselineHubEntry[];
}

export interface CiBaselineDiff {
    baselineValid: boolean;
    currentValid: boolean;
    addedFindings: FingerprintedFinding[];
    resolvedFindings: FingerprintedFinding[];
    unchangedFindingsCount: number;
    addedCycles: string[];
    resolvedCycles: string[];
    newHubs: BaselineHubEntry[];
    demotedHubs: BaselineHubEntry[];
    promotedHubs: Array<{ nodeId: string; from: VisibilityTier; to: VisibilityTier }>;
    deltas: {
        nodesCount: number;
        atomicNodesCount: number;
        jpl60ViolationsCount: number;
        coveredNodesCount: number;
        missingTestsCount: number;
        highComplexityCount: number;
        lowCohesionClassesCount: number;
        findingsCount: number;
        unitCyclesCount: number;
        moduleCyclesCount: number;
    };
}

export function normalizeFindingTarget(message: string, projectDir?: string): string {
    let text = message;
    if (projectDir) {
        const resolved = path.resolve(projectDir);
        const posixResolved = resolved.replace(/\\/g, '/');
        for (const variant of new Set([resolved, posixResolved, projectDir])) {
            if (variant) text = text.split(variant).join('<workspace>');
        }
    }
    return text
        .replace(/<workspace>[^\s:"']*/g, seg => seg.replace(/\\/g, '/'))
        .replace(/\bline\s+\d+(?::\d+)?\b/gi, 'line <n>')
        .replace(/:\d+(?::\d+)?\b/g, ':<line>')
        .replace(/\(\s*\d+\s+lines?(?:\s*>\s*\d+)?\s*\)/gi, '(<n> lines)')
        .replace(/\b\d+\s+lines?(?:\s*>\s*\d+)?\b/gi, '<n> lines')
        .replace(/\s+/g, ' ')
        .trim();
}

export function fingerprintFinding(
    pillar: string,
    code: string,
    nodeId: string,
    normalizedTarget: string,
): string {
    return createHash('sha256')
        .update(`${pillar}\0${code}\0${nodeId}\0${normalizedTarget}`)
        .digest('hex')
        .slice(0, 16);
}

function extractFindingMeta(pillar: CiPillarName, message: string, projectDir?: string): FingerprintedFinding {
    const codeMatch = message.match(/^\[([A-Z0-9_]+)\]\s*(.*)$/);
    const code = codeMatch ? codeMatch[1] : `${pillar.toUpperCase()}_ERROR`;
    const body = codeMatch ? codeMatch[2] : message;
    const nodeMatch = body.match(/(?:node|unit|class|frame|method)\s+"([^"]+)"/i) ?? body.match(/^"([^"]+)"/) ?? body.match(/([^\s:]+\.json)/);
    const nodeId = nodeMatch ? nodeMatch[1].replace(/^slate\/nodes\//, '').replace(/\.json$/, '') : '';
    const normalizedTarget = normalizeFindingTarget(body, projectDir);
    return {
        fingerprint: fingerprintFinding(pillar, code, nodeId, normalizedTarget),
        pillar,
        code,
        nodeId,
        normalizedTarget,
        rawMessage: message,
    };
}

function listJsonRelative(dir: string): string[] {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { recursive: true })
        .map(String)
        .filter(name => name.endsWith('.json'))
        .map(name => name.replace(/\\/g, '/'))
        .sort();
}

export function buildCiBaselineSnapshot(
    projectDir: string,
    report: CiVerificationReport,
    options?: { deterministic?: boolean },
): CiBaselineSnapshot {
    const configPath = path.join(projectDir, CONFIG_PATH);
    let projectName = path.basename(projectDir);
    let defaultLanguage: string = DEFAULT_NODE_LANGUAGE;
    if (fs.existsSync(configPath)) {
        try {
            const cfg = parseConfig(fs.readFileSync(configPath, 'utf8'));
            projectName = cfg.name || projectName;
            defaultLanguage = cfg.language || DEFAULT_NODE_LANGUAGE;
        } catch {
            // Keep fallbacks when config itself failed schema check
        }
    }

    const documents: HarnessDocument[] = [];
    for (const rel of listJsonRelative(path.join(projectDir, 'slate', 'nodes'))) {
        const nodeRel = `slate/nodes/${rel}`;
        const nodeId = rel.slice(0, -'.json'.length);
        try {
            const raw = fs.readFileSync(path.join(projectDir, 'slate', 'nodes', rel), 'utf8');
            let pairedCodeText: string | undefined;
            try {
                const rawObj = JSON.parse(raw) as { codeFile?: unknown };
                if (typeof rawObj.codeFile === 'string' && rawObj.codeFile) {
                    const codeRel = pairedCodeRelPath(nodeId, rawObj.codeFile);
                    const absCode = path.join(projectDir, ...codeRel.split('/'));
                    if (fs.existsSync(absCode)) pairedCodeText = fs.readFileSync(absCode, 'utf8');
                }
            } catch {
                // Handled by indexNode
            }
            const indexed = indexNode(nodeRel, raw, defaultLanguage, null, { checkJpl60: true, pairedCodeText });
            documents.push(indexed.document);
        } catch {
            // Ignore unreadable node files (already captured by Pillar 1/2 errors)
        }
    }
    const flows: HarnessFlow[] = [];
    for (const rel of listJsonRelative(path.join(projectDir, 'slate', 'flows'))) {
        const flowRel = `slate/flows/${rel}`;
        const flowId = flowIdForPath(flowRel);
        if (!flowId) continue;
        try {
            const raw = fs.readFileSync(path.join(projectDir, 'slate', 'flows', rel), 'utf8');
            flows.push({ id: flowId, flow: parseFlow(raw) });
        } catch {
            // Ignore unreadable flow files
        }
    }

    const analytics = analyzeProjectGraph({ documents, flows });
    const cohesion = computeClassCohesion(documents);

    const findings: FingerprintedFinding[] = [];
    const pushPillarFindings = (pillar: CiPillarName, errs: readonly string[]) => {
        for (const err of errs) {
            findings.push(extractFindingMeta(pillar, err, report.projectDir || projectDir));
        }
    };
    pushPillarFindings('schema', report.pillars.schema.errors);
    pushPillarFindings('stub', report.pillars.stub.errors);
    pushPillarFindings('code', report.pillars.code.errors);
    pushPillarFindings('test', report.pillars.test.errors);
    findings.sort((a, b) => a.fingerprint.localeCompare(b.fingerprint) || a.rawMessage.localeCompare(b.rawMessage));

    const hubs: BaselineHubEntry[] = Object.values(analytics.nodes)
        .filter((n): n is typeof n & { visibility: 'core' | 'shared' } => n.visibility === 'core' || n.visibility === 'shared')
        .map(n => ({
            nodeId: n.nodeId,
            visibility: n.visibility,
            blastRadius: n.blastRadius,
            fanIn: n.fanIn,
            fanOut: n.fanOut,
        }))
        .sort((a, b) => a.nodeId.localeCompare(b.nodeId));

    const unitCycles = analytics.unitCycles.map(c => c.signature).sort();
    const moduleCycles = analytics.moduleCycles.map(c => c.signature).sort();

    const jpl60ViolationsCount = report.pillars.stub.errors.filter(e => /exceeds 60|JPL-60/i.test(e)).length;
    let highComplexityCount = 0;
    for (const doc of documents) {
        const cyc = doc.metrics?.cyclomatic ?? 1;
        const nest = doc.metrics?.maxNesting ?? 0;
        if (cyc >= 10 || nest >= 4) highComplexityCount++;
    }
    const lowCohesionClassesCount = Object.values(cohesion).filter(c => c.lcom4 >= 2).length;

    return {
        version: CI_BASELINE_VERSION,
        generatedAt: options?.deterministic ? 'deterministic' : new Date().toISOString(),
        projectName,
        valid: report.valid,
        pillars: {
            schema: report.pillars.schema.valid,
            stub: report.pillars.stub.valid,
            code: report.pillars.code.valid,
            test: report.pillars.test.valid,
        },
        stats: {
            nodesCount: report.stats.nodesCount,
            flowsCount: report.stats.flowsCount,
            atomicNodesCount: report.stats.atomicNodesCount,
            jpl60ViolationsCount,
            coveredNodesCount: report.stats.coveredNodesCount,
            missingTestsCount: report.stats.missingTestsCount,
            highComplexityCount,
            lowCohesionClassesCount,
            findingsCount: findings.length,
            unitCyclesCount: unitCycles.length,
            moduleCyclesCount: moduleCycles.length,
        },
        findings,
        unitCycles,
        moduleCycles,
        hubs,
    };
}

export function parseCiBaselineSnapshot(rawJson: string): CiBaselineSnapshot {
    let parsed: unknown;
    try {
        parsed = JSON.parse(rawJson);
    } catch (err) {
        throw new Error(`Invalid CI baseline JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('CI baseline must be a JSON object.');
    }
    const obj = parsed as Record<string, unknown>;
    if (obj.version !== CI_BASELINE_VERSION) {
        throw new Error(`Unsupported CI baseline version "${String(obj.version)}"; expected ${CI_BASELINE_VERSION}.`);
    }
    if (typeof obj.valid !== 'boolean' || typeof obj.projectName !== 'string' || typeof obj.generatedAt !== 'string') {
        throw new Error('CI baseline must define boolean valid and string projectName/generatedAt.');
    }
    const pillars = obj.pillars as Record<string, unknown> | undefined;
    if (
        !pillars || typeof pillars !== 'object' || Array.isArray(pillars)
        || typeof pillars.schema !== 'boolean' || typeof pillars.stub !== 'boolean'
        || typeof pillars.code !== 'boolean' || typeof pillars.test !== 'boolean'
    ) {
        throw new Error('CI baseline pillars must be an object with boolean schema/stub/code/test flags.');
    }
    const stats = obj.stats as Record<string, unknown> | undefined;
    const requiredStatKeys = [
        'nodesCount', 'flowsCount', 'atomicNodesCount', 'jpl60ViolationsCount',
        'coveredNodesCount', 'missingTestsCount', 'highComplexityCount',
        'lowCohesionClassesCount', 'findingsCount', 'unitCyclesCount', 'moduleCyclesCount',
    ] as const;
    if (
        !stats || typeof stats !== 'object' || Array.isArray(stats)
        || !requiredStatKeys.every(k => typeof stats[k] === 'number' && Number.isFinite(stats[k]))
    ) {
        throw new Error('CI baseline stats must define finite numeric counts for all required metrics.');
    }
    if (!Array.isArray(obj.findings) || !Array.isArray(obj.unitCycles) || !Array.isArray(obj.moduleCycles) || !Array.isArray(obj.hubs)) {
        throw new Error('CI baseline is missing required array fields (findings, unitCycles, moduleCycles, hubs).');
    }
    for (const c of [...obj.unitCycles, ...obj.moduleCycles]) {
        if (typeof c !== 'string') {
            throw new Error('CI baseline cycle lists must contain only strings.');
        }
    }
    for (const f of obj.findings) {
        if (
            !f || typeof f !== 'object' || Array.isArray(f)
            || typeof (f as Record<string, unknown>).fingerprint !== 'string'
            || typeof (f as Record<string, unknown>).pillar !== 'string'
            || typeof (f as Record<string, unknown>).code !== 'string'
            || typeof (f as Record<string, unknown>).nodeId !== 'string'
            || typeof (f as Record<string, unknown>).normalizedTarget !== 'string'
            || typeof (f as Record<string, unknown>).rawMessage !== 'string'
        ) {
            throw new Error('CI baseline findings contain a malformed entry.');
        }
    }
    for (const h of obj.hubs) {
        const rec = h as Record<string, unknown>;
        if (
            !h || typeof h !== 'object' || Array.isArray(h)
            || typeof rec.nodeId !== 'string'
            || (rec.visibility !== 'core' && rec.visibility !== 'shared')
            || typeof rec.blastRadius !== 'number' || !Number.isFinite(rec.blastRadius)
            || typeof rec.fanIn !== 'number' || !Number.isFinite(rec.fanIn)
            || typeof rec.fanOut !== 'number' || !Number.isFinite(rec.fanOut)
        ) {
            throw new Error('CI baseline hubs contain a malformed entry.');
        }
    }
    return obj as unknown as CiBaselineSnapshot;
}

export function diffCiBaseline(
    baseline: CiBaselineSnapshot,
    current: CiBaselineSnapshot,
): CiBaselineDiff {
    const baseByFp = new Map<string, FingerprintedFinding>();
    for (const f of baseline.findings) baseByFp.set(f.fingerprint, f);
    const currByFp = new Map<string, FingerprintedFinding>();
    for (const f of current.findings) currByFp.set(f.fingerprint, f);

    const addedFindings: FingerprintedFinding[] = [];
    let unchangedFindingsCount = 0;
    for (const [fp, f] of currByFp) {
        if (baseByFp.has(fp)) unchangedFindingsCount++;
        else addedFindings.push(f);
    }
    const resolvedFindings: FingerprintedFinding[] = [];
    for (const [fp, f] of baseByFp) {
        if (!currByFp.has(fp)) resolvedFindings.push(f);
    }

    const baseCycles = new Set([...baseline.unitCycles, ...baseline.moduleCycles]);
    const currCycles = new Set([...current.unitCycles, ...current.moduleCycles]);
    const addedCycles = [...currCycles].filter(c => !baseCycles.has(c)).sort();
    const resolvedCycles = [...baseCycles].filter(c => !currCycles.has(c)).sort();

    const baseHubs = new Map<string, BaselineHubEntry>();
    for (const h of baseline.hubs) baseHubs.set(h.nodeId, h);
    const currHubs = new Map<string, BaselineHubEntry>();
    for (const h of current.hubs) currHubs.set(h.nodeId, h);

    const newHubs: BaselineHubEntry[] = [];
    const promotedHubs: Array<{ nodeId: string; from: VisibilityTier; to: VisibilityTier }> = [];
    for (const [id, cur] of currHubs) {
        const prev = baseHubs.get(id);
        if (!prev) newHubs.push(cur);
        else if (prev.visibility !== cur.visibility) promotedHubs.push({ nodeId: id, from: prev.visibility, to: cur.visibility });
    }
    const demotedHubs: BaselineHubEntry[] = [];
    for (const [id, prev] of baseHubs) {
        if (!currHubs.has(id)) demotedHubs.push(prev);
    }

    addedFindings.sort((a, b) => a.fingerprint.localeCompare(b.fingerprint));
    resolvedFindings.sort((a, b) => a.fingerprint.localeCompare(b.fingerprint));
    newHubs.sort((a, b) => a.nodeId.localeCompare(b.nodeId));
    demotedHubs.sort((a, b) => a.nodeId.localeCompare(b.nodeId));
    promotedHubs.sort((a, b) => a.nodeId.localeCompare(b.nodeId));

    return {
        baselineValid: baseline.valid,
        currentValid: current.valid,
        addedFindings,
        resolvedFindings,
        unchangedFindingsCount,
        addedCycles,
        resolvedCycles,
        newHubs,
        demotedHubs,
        promotedHubs,
        deltas: {
            nodesCount: current.stats.nodesCount - baseline.stats.nodesCount,
            atomicNodesCount: current.stats.atomicNodesCount - baseline.stats.atomicNodesCount,
            jpl60ViolationsCount: current.stats.jpl60ViolationsCount - baseline.stats.jpl60ViolationsCount,
            coveredNodesCount: current.stats.coveredNodesCount - baseline.stats.coveredNodesCount,
            missingTestsCount: current.stats.missingTestsCount - baseline.stats.missingTestsCount,
            highComplexityCount: current.stats.highComplexityCount - baseline.stats.highComplexityCount,
            lowCohesionClassesCount: current.stats.lowCohesionClassesCount - baseline.stats.lowCohesionClassesCount,
            findingsCount: current.stats.findingsCount - baseline.stats.findingsCount,
            unitCyclesCount: current.stats.unitCyclesCount - baseline.stats.unitCyclesCount,
            moduleCyclesCount: current.stats.moduleCyclesCount - baseline.stats.moduleCyclesCount,
        },
    };
}

function signedDelta(n: number): string {
    return n > 0 ? `+${n}` : `${n}`;
}

function stripControlAndNewlines(value: string): string {
    return value
        .replace(/[\r\n\u2028\u2029]+/g, ' ')
        .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '')
        .trim();
}

function escapeMarkdownCode(value: string): string {
    return stripControlAndNewlines(value).replace(/`/g, '');
}

function escapeMarkdownProse(value: string): string {
    return stripControlAndNewlines(value).replace(/([\\*_[\]<>`#|~])/g, '\\$1');
}

export function renderCiDeltaMarkdown(
    report: CiVerificationReport,
    diff: CiBaselineDiff,
): string {
    const passBadge = (ok: boolean) => (ok ? 'PASS' : 'FAIL');
    const lines: string[] = [
        '<!-- slate-ci-delta -->',
        `## Slate 4-Pillar CI Verdict: **${report.valid ? 'PASSED' : 'FAILED'}**`,
        '',
        '| Pillar | Status | Errors |',
        '| --- | --- | ---: |',
        `| 1/4 Schema | ${passBadge(report.pillars.schema.valid)} | ${report.pillars.schema.errors.length} |`,
        `| 2/4 Stub & JPL-60 | ${passBadge(report.pillars.stub.valid)} | ${report.pillars.stub.errors.length} |`,
        `| 3/4 Code Parity & Drift | ${passBadge(report.pillars.code.valid)} | ${report.pillars.code.errors.length} |`,
        `| 4/4 Test Coverage | ${passBadge(report.pillars.test.valid)} | ${report.pillars.test.errors.length} |`,
        '',
        '### Architectural Delta vs. Baseline',
        '',
        '| Metric | Delta |',
        '| --- | ---: |',
        `| Nodes | ${signedDelta(diff.deltas.nodesCount)} |`,
        `| Atomic Units | ${signedDelta(diff.deltas.atomicNodesCount)} |`,
        `| Covered Nodes | ${signedDelta(diff.deltas.coveredNodesCount)} |`,
        `| JPL-60 Violations | ${signedDelta(diff.deltas.jpl60ViolationsCount)} |`,
        `| High-Complexity Units | ${signedDelta(diff.deltas.highComplexityCount)} |`,
        `| Low-Cohesion Classes (LCOM4 >= 2) | ${signedDelta(diff.deltas.lowCohesionClassesCount)} |`,
        `| Unit Cycles | ${signedDelta(diff.deltas.unitCyclesCount)} |`,
        `| Module Cycles | ${signedDelta(diff.deltas.moduleCyclesCount)} |`,
        `| CI Findings | ${signedDelta(diff.deltas.findingsCount)} (+${diff.addedFindings.length} / -${diff.resolvedFindings.length}) |`,
    ];

    if (diff.addedCycles.length > 0) {
        lines.push('', `**Added Cycles (${diff.addedCycles.length}):**`);
        for (const c of diff.addedCycles) lines.push(`- \`${escapeMarkdownCode(c)}\``);
    }
    if (diff.resolvedCycles.length > 0) {
        lines.push('', `**Resolved Cycles (${diff.resolvedCycles.length}):**`);
        for (const c of diff.resolvedCycles) lines.push(`- \`${escapeMarkdownCode(c)}\``);
    }
    if (diff.newHubs.length > 0) {
        lines.push('', `**New Core/Shared Hubs (${diff.newHubs.length}):**`);
        for (const h of diff.newHubs) lines.push(`- \`${escapeMarkdownCode(h.nodeId)}\` (${h.visibility}, blastRadius=${h.blastRadius})`);
    }
    if (diff.demotedHubs.length > 0) {
        lines.push('', `**Demoted Hubs (${diff.demotedHubs.length}):**`);
        for (const h of diff.demotedHubs) lines.push(`- \`${escapeMarkdownCode(h.nodeId)}\` (was ${h.visibility})`);
    }
    if (diff.addedFindings.length > 0) {
        lines.push('', `**New Findings (${diff.addedFindings.length}):**`);
        for (const f of diff.addedFindings) lines.push(`- [${escapeMarkdownProse(f.pillar)}] \`${escapeMarkdownCode(f.fingerprint)}\`: ${escapeMarkdownProse(f.rawMessage)}`);
    }
    if (diff.resolvedFindings.length > 0) {
        lines.push('', `**Resolved Findings (${diff.resolvedFindings.length}):**`);
        for (const f of diff.resolvedFindings) lines.push(`- [${escapeMarkdownProse(f.pillar)}] \`${escapeMarkdownCode(f.fingerprint)}\`: ${escapeMarkdownProse(f.rawMessage)}`);
    }
    lines.push('');
    return lines.join('\n');
}
