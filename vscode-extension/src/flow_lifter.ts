/**
 * Deterministic straight-line function-to-Flow lifter (Slice 4 / #98 / #18).
 *
 * Converts a straight-line atomic function (assignments of calls to existing
 * project nodes/flows + a final return statement) into a composable `SlateFlow`,
 * migrating structured `cases` and preserving the exact parameter/return ports.
 */

import { emptyFlow, parseFlow, serializeFlow, type CallableSignature } from './flow';
import type { FlowInstance, FlowPort, FlowWire, SlateFlow, TestCase } from './harness_protocol';
import type { SlateNode } from './slate_folder';

export interface LiftCallTarget {
    id: string;
    name: string;
    signature: CallableSignature;
}

export interface LiftToFlowResult {
    flow: SlateFlow;
    serialized: string;
    instanceCount: number;
    wireCount: number;
    migratedCases: number;
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

function splitTopLevelArgs(raw: string): string[] {
    const out: string[] = [];
    let current = '';
    let depth = 0;
    let quote: string | null = null;
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        if (quote) {
            current += ch;
            if (ch === '\\' && i + 1 < raw.length) {
                current += raw[++i];
            } else if (ch === quote) {
                quote = null;
            }
            continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') {
            quote = ch;
            current += ch;
        } else if (ch === '(' || ch === '[' || ch === '{') {
            depth++;
            current += ch;
        } else if (ch === ')' || ch === ']' || ch === '}') {
            depth--;
            current += ch;
        } else if (ch === ',' && depth === 0) {
            if (current.trim()) out.push(current.trim());
            current = '';
        } else {
            current += ch;
        }
    }
    if (current.trim()) out.push(current.trim());
    return out;
}

function parseCallExpr(expr: string): { callee: string; args: string[] } | null {
    const trimmed = expr.trim().replace(/;$/, '').trim();
    const openIdx = trimmed.indexOf('(');
    if (openIdx <= 0 || !trimmed.endsWith(')')) return null;
    const callee = trimmed.slice(0, openIdx).trim();
    if (!IDENT.test(callee)) return null;
    // Ensure the opening '(' matches the final ')'
    let depth = 0;
    let quote: string | null = null;
    for (let i = openIdx; i < trimmed.length; i++) {
        const ch = trimmed[i];
        if (quote) {
            if (ch === '\\') { i++; continue; }
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') quote = ch;
        else if (ch === '(') depth++;
        else if (ch === ')') {
            depth--;
            if (depth === 0 && i < trimmed.length - 1) return null;
        }
    }
    if (depth !== 0) return null;
    const inner = trimmed.slice(openIdx + 1, -1);
    return { callee, args: splitTopLevelArgs(inner) };
}

function stripTrailingSemicolon(line: string): string {
    return line.trim().replace(/;$/, '').trim();
}

function extractBodyLines(codeLines: readonly string[]): string[] {
    // Skip header line(s) until opening body (':' for Python, '{' for TS/JS)
    const body: string[] = [];
    let inBody = false;
    let braceDepth = 0;
    for (const raw of codeLines) {
        const trimmed = raw.trim();
        if (!inBody) {
            if (trimmed.endsWith(':')) {
                inBody = true;
            } else if (trimmed.includes('{')) {
                inBody = true;
                braceDepth = 1;
            }
            continue;
        }
        if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) continue;
        if (braceDepth > 0 && trimmed === '}') {
            braceDepth--;
            if (braceDepth === 0) break;
            continue;
        }
        // Skip single-line Python docstrings at top of body
        if (body.length === 0 && ((trimmed.startsWith('"""') && trimmed.endsWith('"""')) || (trimmed.startsWith("'''") && trimmed.endsWith("'''")))) {
            continue;
        }
        body.push(stripTrailingSemicolon(trimmed));
    }
    return body;
}

/**
 * Deterministically lift a straight-line atomic node into an equivalent `SlateFlow`.
 * Throws a descriptive Error if the function uses control flow or unresolved callees.
 */
export function liftStraightLineNodeToFlow(options: {
    flowName: string;
    node: SlateNode;
    nodeSignature: CallableSignature;
    targetsByName: ReadonlyMap<string, LiftCallTarget>;
    ambiguousNames?: ReadonlyMap<string, string[]>;
}): LiftToFlowResult {
    const { flowName, node, nodeSignature, targetsByName, ambiguousNames } = options;
    for (const p of nodeSignature.params) {
        if (p.default !== null && p.default !== undefined) {
            throw new Error(
                `Parameter "${p.name}" of "${node.name}" has default value "${p.default}"; straight-line flow lifting requires parameters without defaults so signatures and cases are preserved.`,
            );
        }
    }
    const bodyLines = extractBodyLines(node.code);
    if (bodyLines.length === 0) {
        throw new Error(`Node "${node.name}" has an empty body and cannot be lifted into a flow.`);
    }

    const inputs: FlowPort[] = nodeSignature.params.map(p => ({
        name: p.name,
        annotation: p.annotation ?? null,
    }));
    const outputName = 'result';
    const outputs: FlowPort[] = [{
        name: outputName,
        annotation: nodeSignature.returns ?? null,
    }];

    const varToEndpoint = new Map<string, string>();
    for (const inp of inputs) {
        varToEndpoint.set(inp.name, `input:${inp.name}`);
    }

    const instances: FlowInstance[] = [];
    const wires: FlowWire[] = [];
    let stepIndex = 0;
    let valueIndex = 0;

    const resolveArgEndpoint = (argExpr: string): string => {
        const trimmed = argExpr.trim();
        if (varToEndpoint.has(trimmed)) {
            return varToEndpoint.get(trimmed)!;
        }
        // Literal constant -> value instance
        if (/^(?:-?\d+(?:\.\d+)?|True|False|true|false|None|null|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')$/.test(trimmed)) {
            valueIndex++;
            const valId = `val_${valueIndex}`;
            instances.push({ id: valId, kind: 'value', value: trimmed });
            return `${valId}.out`;
        }
        throw new Error(
            `Unsupported argument expression "${trimmed}" while lifting "${node.name}". `
            + 'Straight-line lifting supports parameter/variable references and scalar literals.',
        );
    };

    const wireCall = (varName: string | null, callExpr: string): string => {
        const parsed = parseCallExpr(callExpr);
        if (!parsed) {
            throw new Error(
                `Unsupported expression "${callExpr}" in "${node.name}". `
                + 'Only direct calls to existing Slate nodes/flows can be lifted straight-line.',
            );
        }
        const ambiguous = ambiguousNames?.get(parsed.callee);
        if (ambiguous && ambiguous.length > 1) {
            throw new Error(
                `Ambiguous callee "${parsed.callee}" in "${node.name}" matches multiple targets (${ambiguous.join(', ')}). Disambiguate via node.uses before lifting.`,
            );
        }
        const target = targetsByName.get(parsed.callee);
        if (!target) {
            throw new Error(
                `Unresolved callee "${parsed.callee}" in "${node.name}". `
                + 'Define it as a Slate node or flow before lifting.',
            );
        }
        stepIndex++;
        const instId = varName && IDENT.test(varName) && !instances.some(i => i.id === varName)
            ? varName
            : `step_${stepIndex}`;
        instances.push({ id: instId, node: target.id });

        let positionalIdx = 0;
        for (const rawArg of parsed.args) {
            const kwMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/.exec(rawArg);
            let portName: string;
            let expr: string;
            if (kwMatch) {
                portName = kwMatch[1];
                expr = kwMatch[2];
            } else {
                const param = target.signature.params[positionalIdx];
                if (!param) {
                    throw new Error(`Too many positional arguments (${parsed.args.length}) for "${target.name}" in "${node.name}".`);
                }
                portName = param.name;
                expr = rawArg;
                positionalIdx++;
            }
            const fromEp = resolveArgEndpoint(expr);
            wires.push({ from: fromEp, to: `${instId}.in:${portName}` });
        }
        const outEp = `${instId}.out`;
        if (varName) varToEndpoint.set(varName, outEp);
        return outEp;
    };

    let sawReturn = false;
    for (const line of bodyLines) {
        if (/^(?:if|for|while|try|except|with|match|switch|throw|raise)\b/.test(line)) {
            throw new Error(
                `Control-flow statement "${line}" in "${node.name}" cannot be lifted as a straight-line flow. `
                + 'Use branch/foreach/repeat regions via slate_wire_flow.',
            );
        }
        if (line.startsWith('return ')) {
            const retExpr = line.slice('return '.length).trim();
            const retEp = varToEndpoint.has(retExpr)
                ? varToEndpoint.get(retExpr)!
                : wireCall(null, retExpr);
            wires.push({ from: retEp, to: `output:${outputName}` });
            sawReturn = true;
            break;
        }
        const assignMatch = /^(?:(?:const|let|var)\s+)?([A-Za-z_][A-Za-z0-9_]*)(?:\s*:\s*[^=]+)?\s*=\s*(.+)$/.exec(line);
        if (!assignMatch) {
            throw new Error(`Unsupported statement "${line}" in "${node.name}" for straight-line flow lifting.`);
        }
        wireCall(assignMatch[1], assignMatch[2]);
    }

    if (!sawReturn) {
        throw new Error(`Node "${node.name}" must end with a return statement to be lifted into a flow.`);
    }

    // Migrate structured node.cases that have inputs objects
    const migratedCases: TestCase[] = [];
    if (Array.isArray(node.cases)) {
        for (let i = 0; i < node.cases.length; i++) {
            const c = node.cases[i] as Record<string, unknown>;
            const rawInputs = (c.inputs ?? c.input) as Record<string, unknown> | undefined;
            if (rawInputs && typeof rawInputs === 'object' && !Array.isArray(rawInputs)) {
                const tc: TestCase = {
                    id: typeof c.id === 'string' ? c.id : (typeof c.name === 'string' ? c.name : `case_${i + 1}`),
                    inputs: rawInputs,
                };
                if (typeof c.description === 'string') tc.description = c.description;
                if (c.expected !== undefined) tc.expected = c.expected;
                if (typeof c.error === 'string') tc.error = c.error;
                migratedCases.push(tc);
            }
        }
    }

    const flow: SlateFlow = {
        ...emptyFlow(flowName),
        inputs,
        outputs,
        instances,
        wires,
        ...(migratedCases.length > 0 ? { cases: migratedCases } : {}),
    };
    const serialized = serializeFlow(flow);
    const validated = parseFlow(serialized);
    return {
        flow: validated,
        serialized,
        instanceCount: validated.instances.length,
        wireCount: validated.wires.length,
        migratedCases: migratedCases.length,
    };
}
