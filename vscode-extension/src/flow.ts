import { parser as pythonParser } from '@lezer/python';
import type {
    CanvasRef,
    FlowBranchRegion,
    FlowForeachRegion,
    FlowInstance,
    FlowPort,
    FlowRegion,
    FlowRegionKind,
    FlowRepeatRegion,
    FlowWire,
    ParsedUnit,
    SlateFlow,
    TestCase,
    UnitParam,
} from './harness_protocol';

// Flows (slate/flows/<id>.json): instances of nodes, flows, library units, or
// literal values, connected by data wires, with named inputs and outputs.
// Pure and language-agnostic; shared by the host, compile, and the webview.

export const FLOWS_DIR = 'slate/flows';
/** The root canvas's data wires live in this flow. */
export const MAIN_FLOW = 'main';
const FLOW_KEYS = ['slate', 'name', 'inputs', 'outputs', 'instances', 'wires', 'cases', 'regions', 'async'];
const FLOW_INSTANCE_ID = /^[A-Za-z0-9_:/-]+$/;
const FLOW_REGION_ID = /^[A-Za-z0-9_-]+$/;

export class FlowFormatError extends Error {}

const PYTHON_KEYWORDS = new Set([
    'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break',
    'class', 'continue', 'def', 'del', 'elif', 'else', 'except', 'finally',
    'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'nonlocal',
    'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield',
]);

/** True when a flow has >1 outputs and every output name is a valid Python NamedTuple field name. */
export function canEmitFlowNamedTuple(flow: Pick<SlateFlow, 'outputs'>): boolean {
    if (flow.outputs.length <= 1) return false;
    const seen = new Set<string>();
    for (const output of flow.outputs) {
        if (
            !output.name
            || output.name.startsWith('_')
            || PYTHON_KEYWORDS.has(output.name)
            || !/^[A-Za-z][A-Za-z0-9_]*$/.test(output.name)
            || seen.has(output.name)
        ) {
            return false;
        }
        seen.add(output.name);
    }
    return true;
}

/** Deterministic PascalCase NamedTuple class name for a multi-output flow, avoiding collisions. */
export function flowResultClassName(flowName: string, reservedNames?: ReadonlySet<string>): string {
    const pascal = flowName
        .split(/[^A-Za-z0-9]+/)
        .filter(Boolean)
        .map(part => part.charAt(0).toUpperCase() + part.slice(1))
        .join('');
    const base = `${pascal || 'Flow'}Result`;
    if (!reservedNames || !reservedNames.has(base)) return base;
    let suffix = 2;
    while (reservedNames.has(`${base}${suffix}`)) suffix += 1;
    return `${base}${suffix}`;
}

/** Validate a relative flow ID (`main`, `pkg/run`) and reject path traversal or control chars. */
export function assertSafeFlowId(rawId: string): string {
    if (typeof rawId !== 'string' || /[\0\r\n]/.test(rawId)) {
        throw new FlowFormatError(`Path traversal rejected: invalid flow id "${String(rawId)}".`);
    }
    const normalized = rawId.trim().replace(/\\/g, '/');
    if (!normalized || normalized.startsWith('/') || normalized.endsWith('/') || /^[A-Za-z]:/.test(normalized)) {
        throw new FlowFormatError(`Path traversal rejected: invalid flow id "${rawId}".`);
    }
    const segments = normalized.split('/');
    if (segments.some(seg => !seg || seg === '.' || seg === '..')) {
        throw new FlowFormatError(`Path traversal rejected: "${rawId}" contains unsafe path segments.`);
    }
    return normalized;
}

export function flowIdForPath(relativePath: string): string | null {
    const normalized = relativePath.replace(/\\/g, '/');
    if (!normalized.startsWith(`${FLOWS_DIR}/`) || !normalized.endsWith('.json')) return null;
    const candidate = normalized.slice(FLOWS_DIR.length + 1, -'.json'.length);
    if (candidate !== candidate.trim()) return null;
    try {
        return assertSafeFlowId(candidate);
    } catch {
        return null;
    }
}

export function pathForFlowId(flowId: string): string {
    return `${FLOWS_DIR}/${assertSafeFlowId(flowId)}.json`;
}

export function emptyFlow(name: string): SlateFlow {
    return { name, inputs: [], outputs: [], instances: [], wires: [], extra: {} };
}

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

function ports(value: unknown, label: string): FlowPort[] {
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw new FlowFormatError(`${label} must be a list`);
    return value.map(item => {
        if (!isRecord(item) || typeof item.name !== 'string' || !IDENTIFIER.test(item.name)) throw new FlowFormatError(`${label} entries need an identifier name`);
        if (item.annotation !== undefined && item.annotation !== null && typeof item.annotation !== 'string') throw new FlowFormatError(`${label} annotation must be a string`);
        return { name: item.name, annotation: (item.annotation as string | undefined) ?? null };
    });
}

export function parseFlow(text: string): SlateFlow {
    let value: unknown;
    try {
        value = JSON.parse(text);
    } catch (error) {
        throw new FlowFormatError(`not valid JSON: ${(error as Error).message}`);
    }
    if (!isRecord(value) || value.slate !== 3) throw new FlowFormatError('a flow must be an object declaring "slate": 3');
    if (typeof value.name !== 'string' || !IDENTIFIER.test(value.name)) throw new FlowFormatError('name must be an identifier');
    const instances = value.instances === undefined ? [] : value.instances;
    if (!Array.isArray(instances)) throw new FlowFormatError('instances must be a list');
    const parsedInstances = instances.map((item): FlowInstance => {
        if (!isRecord(item) || typeof item.id !== 'string' || !FLOW_INSTANCE_ID.test(item.id)) {
            throw new FlowFormatError('instances need an id without dots (allowed characters: letters, digits, _, :, /, -)');
        }
        if (item.kind === 'value') return { id: item.id, kind: 'value', value: typeof item.value === 'string' ? item.value : JSON.stringify(item.value ?? null) };
        if (item.kind === 'viewer') return { id: item.id, kind: 'viewer', pinned: item.pinned !== false };
        if (typeof item.node !== 'string') throw new FlowFormatError(`instance ${item.id} needs a node`);
        return { id: item.id, node: item.node };
    });
    const ids = parsedInstances.map(item => item.id);
    if (new Set(ids).size !== ids.length) throw new FlowFormatError('instance ids must be unique');
    const wires = value.wires === undefined ? [] : value.wires;
    if (!Array.isArray(wires) || !wires.every(wire => isRecord(wire) && typeof wire.from === 'string' && typeof wire.to === 'string')) {
        throw new FlowFormatError('wires must be a list of { from, to }');
    }
    const extra: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) if (!FLOW_KEYS.includes(key)) extra[key] = item;
    const rawRegions = value.regions;
    let parsedRegions: FlowRegion[] | undefined;
    if (rawRegions !== undefined) {
        if (!Array.isArray(rawRegions)) throw new FlowFormatError('regions must be a list');
        parsedRegions = rawRegions.map((item): FlowRegion => {
            if (!isRecord(item) || typeof item.id !== 'string' || !FLOW_REGION_ID.test(item.id)) {
                throw new FlowFormatError('regions need an id without dots (allowed characters: letters, digits, _, -)');
            }
            if (item.kind !== 'branch' && item.kind !== 'foreach' && item.kind !== 'repeat') {
                throw new FlowFormatError(`region ${item.id} kind must be branch, foreach, or repeat`);
            }
            if (item.label !== undefined && typeof item.label !== 'string') {
                throw new FlowFormatError(`region ${item.id} label must be a string`);
            }
            if (item.kind === 'branch') {
                if (typeof item.thenFlow !== 'string' || !item.thenFlow) {
                    throw new FlowFormatError(`branch region ${item.id} needs a thenFlow`);
                }
                if (item.elseFlow !== undefined && (typeof item.elseFlow !== 'string' || !item.elseFlow)) {
                    throw new FlowFormatError(`branch region ${item.id} elseFlow must be a non-empty string`);
                }
                if (item.conditionPort !== undefined && (typeof item.conditionPort !== 'string' || !IDENTIFIER.test(item.conditionPort))) {
                    throw new FlowFormatError(`branch region ${item.id} conditionPort must be an identifier`);
                }
                return {
                    id: item.id,
                    kind: 'branch',
                    thenFlow: item.thenFlow,
                    ...(item.elseFlow ? { elseFlow: item.elseFlow } : {}),
                    ...(item.conditionPort ? { conditionPort: item.conditionPort } : {}),
                    ...(item.label ? { label: item.label } : {}),
                };
            }
            if (item.kind === 'foreach') {
                if (typeof item.bodyFlow !== 'string' || !item.bodyFlow) {
                    throw new FlowFormatError(`foreach region ${item.id} needs a bodyFlow`);
                }
                if (item.collectionPort !== undefined && (typeof item.collectionPort !== 'string' || !IDENTIFIER.test(item.collectionPort))) {
                    throw new FlowFormatError(`foreach region ${item.id} collectionPort must be an identifier`);
                }
                if (item.itemPort !== undefined && (typeof item.itemPort !== 'string' || !IDENTIFIER.test(item.itemPort))) {
                    throw new FlowFormatError(`foreach region ${item.id} itemPort must be an identifier`);
                }
                if (item.indexPort !== undefined && (typeof item.indexPort !== 'string' || !IDENTIFIER.test(item.indexPort))) {
                    throw new FlowFormatError(`foreach region ${item.id} indexPort must be an identifier`);
                }
                if (item.maxIterations !== undefined && (typeof item.maxIterations !== 'number' || !Number.isInteger(item.maxIterations) || item.maxIterations <= 0)) {
                    throw new FlowFormatError(`foreach region ${item.id} maxIterations must be a positive integer`);
                }
                return {
                    id: item.id,
                    kind: 'foreach',
                    bodyFlow: item.bodyFlow,
                    ...(item.collectionPort ? { collectionPort: item.collectionPort } : {}),
                    ...(item.itemPort ? { itemPort: item.itemPort } : {}),
                    ...(item.indexPort ? { indexPort: item.indexPort } : {}),
                    ...(item.maxIterations ? { maxIterations: item.maxIterations } : {}),
                    ...(item.label ? { label: item.label } : {}),
                };
            }
            // repeat
            if (typeof item.bodyFlow !== 'string' || !item.bodyFlow) {
                throw new FlowFormatError(`repeat region ${item.id} needs a bodyFlow`);
            }
            if (typeof item.maxIterations !== 'number' || !Number.isInteger(item.maxIterations) || item.maxIterations <= 0) {
                throw new FlowFormatError(`repeat region ${item.id} needs a positive integer maxIterations`);
            }
            if (item.statePorts !== undefined) {
                if (!Array.isArray(item.statePorts) || !item.statePorts.every(p => typeof p === 'string' && IDENTIFIER.test(p))) {
                    throw new FlowFormatError(`repeat region ${item.id} statePorts must be a list of identifiers`);
                }
            }
            if (item.conditionPort !== undefined && (typeof item.conditionPort !== 'string' || !IDENTIFIER.test(item.conditionPort))) {
                throw new FlowFormatError(`repeat region ${item.id} conditionPort must be an identifier`);
            }
            return {
                id: item.id,
                kind: 'repeat',
                bodyFlow: item.bodyFlow,
                maxIterations: item.maxIterations,
                ...(item.statePorts ? { statePorts: item.statePorts as string[] } : {}),
                ...(item.conditionPort ? { conditionPort: item.conditionPort } : {}),
                ...(item.label ? { label: item.label } : {}),
            };
        });
        const regionIds = parsedRegions.map(r => r.id);
        if (new Set(regionIds).size !== regionIds.length) {
            throw new FlowFormatError('region ids must be unique');
        }
        for (const rId of regionIds) {
            if (ids.includes(rId)) {
                throw new FlowFormatError(`region id ${rId} collides with an instance id`);
            }
        }
    }
    const rawCases = value.cases ?? (isRecord(value.extra) ? value.extra.cases : undefined);
    const parsedCases: TestCase[] | undefined = Array.isArray(rawCases) ? rawCases.map((c, i) => {
        if (!isRecord(c)) return { id: `case_${i + 1}`, inputs: {} };
        return {
            id: typeof c.id === 'string' ? c.id : `case_${i + 1}`,
            description: typeof c.description === 'string' ? c.description : undefined,
            inputs: isRecord(c.inputs) ? c.inputs as Record<string, unknown> : {},
            expected: c.expected ?? c.output,
            error: typeof c.error === 'string' ? c.error : undefined,
        };
    }) : undefined;
    const isAsync = value.async === true ? true : undefined;
    if (value.async !== undefined && typeof value.async !== 'boolean') {
        throw new FlowFormatError('flow "async" must be true or false');
    }
    return {
        name: value.name,
        inputs: ports(value.inputs, 'inputs'),
        outputs: ports(value.outputs, 'outputs'),
        instances: parsedInstances,
        wires: (wires as FlowWire[]).map(wire => ({ from: wire.from, to: wire.to })),
        ...(parsedRegions ? { regions: parsedRegions } : {}),
        ...(isAsync ? { async: true } : {}),
        cases: parsedCases,
        extra,
    };
}

export function serializeFlow(flow: SlateFlow): string {
    const obj: Record<string, unknown> = {
        slate: 3,
        name: flow.name,
        inputs: flow.inputs,
        outputs: flow.outputs,
        instances: flow.instances,
        wires: flow.wires,
    };
    if (flow.regions && flow.regions.length > 0) {
        obj.regions = flow.regions;
    }
    if (flow.cases && flow.cases.length > 0) {
        obj.cases = flow.cases;
    }
    if (flow.async === true) {
        obj.async = true;
    }
    Object.assign(obj, flow.extra);
    return `${JSON.stringify(obj, null, 2)}\n`;
}

// Signatures and ports

export interface CallableSignature {
    name: string;
    params: UnitParam[];
    returns: string | null;
    /** Flows only: named outputs (a tuple when more than one). */
    outputs?: FlowPort[];
    /** True when the callable is async (`async def` / `async function`). */
    async?: boolean;
}

export interface Port {
    /** Handle id: `in:<param>`, `out`, or `out:<name>`. */
    id: string;
    name: string;
    annotation: string | null;
    /** Inputs with a default may stay unwired. */
    optional?: boolean;
}

/** A function's parameters, or a class's constructor (`__init__`/`constructor`) parameters without `self`/`cls`. */
export function unitSignature(unit: ParsedUnit, units: ParsedUnit[]): CallableSignature {
    if (unit.kind === 'class' || unit.kind === 'nested_class') {
        const init = units.find(
            candidate => candidate.parentId === unit.id && (candidate.name === '__init__' || candidate.name === 'constructor'),
        );
        const rawParams = init?.params ?? [];
        const params = init?.name === '__init__' && (rawParams[0]?.name === 'self' || rawParams[0]?.name === 'cls')
            ? rawParams.slice(1)
            : rawParams.filter(p => p.name !== 'this');
        return { name: unit.name, params, returns: unit.name };
    }
    return {
        name: unit.name,
        params: unit.params ?? [],
        returns: unit.returnAnnotation ?? null,
        ...(unit.async === true ? { async: true } : {}),
    };
}

export function flowSignature(flow: SlateFlow): CallableSignature {
    return {
        name: flow.name,
        params: flow.inputs.map(input => ({ name: input.name, annotation: input.annotation, default: null, kind: 'keyword' })),
        returns: flow.outputs.length === 1 ? flow.outputs[0].annotation : null,
        outputs: flow.outputs,
        ...(flow.async === true ? { async: true } : {}),
    };
}

export function inputPorts(signature: CallableSignature): Port[] {
    return signature.params
        .filter(param => param.kind === 'positional' || param.kind === 'keyword')
        .map(param => ({ id: `in:${param.name}`, name: param.name, annotation: param.annotation, optional: param.default !== null }));
}

export function outputPorts(signature: CallableSignature): Port[] {
    if (!signature.outputs) return [{ id: 'out', name: 'out', annotation: signature.returns }];
    if (signature.outputs.length === 1) return [{ id: 'out', name: signature.outputs[0].name, annotation: signature.outputs[0].annotation }];
    return signature.outputs.map(output => ({ id: `out:${output.name}`, name: output.name, annotation: output.annotation }));
}

export function parseEndpoint(value: string): { instance: string | null; port: string } {
    if (value.startsWith('input:') || value.startsWith('output:')) return { instance: null, port: value };
    const dot = value.indexOf('.');
    return dot < 0 ? { instance: value, port: 'out' } : { instance: value.slice(0, dot), port: value.slice(dot + 1) };
}

export function uniqueName(base: string, taken: Iterable<string>): string {
    const used = new Set(taken);
    const clean = base.replace(/[^A-Za-z0-9_]/g, '_').replace(/^(?=[0-9])/, '_') || 'value';
    if (!used.has(clean)) return clean;
    let index = 2;
    while (used.has(`${clean}_${index}`)) index++;
    return `${clean}_${index}`;
}

export type ValueType = 'number' | 'boolean' | 'string' | 'json' | 'null' | 'expr';

export function inferValueType(val: unknown): ValueType {
    if (val === undefined || val === null) return 'null';
    if (typeof val === 'boolean') return 'boolean';
    if (typeof val === 'number') return 'number';
    if (typeof val === 'object') {
        if (isRecord(val) && 'expr' in val) return 'expr';
        return 'json';
    }
    if (typeof val === 'string') {
        const trimmed = val.trim();
        if (trimmed === 'null' || trimmed === 'None') return 'null';
        if (trimmed === 'true' || trimmed === 'false' || trimmed === 'True' || trimmed === 'False') return 'boolean';
        if (/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(trimmed)) return 'number';
        if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
            return 'json';
        }
        if (/[+\-*/%&|^<>=]/.test(trimmed) || /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*\(.*\)$/.test(trimmed)) {
            return 'expr';
        }
        return 'string';
    }
    return 'string';
}

export function parseValueLiteral(raw: unknown): { type: ValueType; value: unknown; text: string; error?: string } {
    const type = inferValueType(raw);
    if (raw === undefined || raw === null) {
        return { type: 'null', value: null, text: 'null' };
    }
    if (typeof raw === 'boolean') {
        return { type: 'boolean', value: raw, text: raw ? 'true' : 'false' };
    }
    if (typeof raw === 'number') {
        return { type: 'number', value: raw, text: String(raw) };
    }
    if (typeof raw === 'object') {
        if (isRecord(raw) && 'expr' in raw) {
            return { type: 'expr', value: raw, text: String(raw.expr) };
        }
        return { type: 'json', value: raw, text: JSON.stringify(raw) };
    }
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (type === 'null') return { type: 'null', value: null, text: 'null' };
        if (type === 'boolean') {
            const b = trimmed.toLowerCase() === 'true';
            return { type: 'boolean', value: b, text: b ? 'true' : 'false' };
        }
        if (type === 'number') {
            const n = Number(trimmed);
            return { type: 'number', value: n, text: trimmed };
        }
        if (type === 'json') {
            try {
                const parsed = JSON.parse(trimmed);
                return { type: 'json', value: parsed, text: trimmed };
            } catch (e) {
                return { type: 'json', value: trimmed, text: trimmed, error: (e as Error).message };
            }
        }
        if (type === 'expr') {
            return { type: 'expr', value: { expr: trimmed }, text: trimmed };
        }
        if ((trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
            (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)) {
            return { type: 'string', value: trimmed.slice(1, -1), text: trimmed };
        }
        return { type: 'string', value: raw, text: raw };
    }
    return { type: 'string', value: String(raw), text: String(raw) };
}

/** Validate that `expr` parses as a single single-line Python expression without comments or yield/await. */
export function isValidSingleLinePythonExpr(expr: string): boolean {
    if (typeof expr !== 'string') return false;
    const trimmed = expr.trim();
    if (!trimmed || /[\r\n]/.test(trimmed) || trimmed.endsWith('\\')) return false;
    const tree = pythonParser.parse(`${trimmed}\n`);
    const top = tree.topNode;
    const first = top.firstChild;
    if (!first || first.nextSibling !== null || first.name !== 'ExpressionStatement') return false;
    if (first.from !== 0 || first.to !== trimmed.length) return false;
    const cursor = tree.cursor();
    const visit = (): boolean => {
        if (cursor.type.isError || cursor.name === 'Comment' || cursor.name === 'YieldExpression' || cursor.name === 'AwaitExpression') {
            return false;
        }
        if (cursor.firstChild()) {
            do {
                if (!visit()) return false;
            } while (cursor.nextSibling());
            cursor.parent();
        }
        return true;
    };
    return visit();
}

function compileJsonLiteralToPython(val: unknown): string {
    if (val === undefined || val === null) return 'None';
    if (typeof val === 'boolean') return val ? 'True' : 'False';
    if (typeof val === 'number') {
        if (Number.isNaN(val)) return 'float("nan")';
        if (val === Infinity) return 'float("inf")';
        if (val === -Infinity) return 'float("-inf")';
        return String(val);
    }
    if (typeof val === 'string') return JSON.stringify(val);
    if (Array.isArray(val)) {
        return `[${val.map(compileJsonLiteralToPython).join(', ')}]`;
    }
    if (typeof val === 'object') {
        const entries = Object.entries(val as Record<string, unknown>)
            .map(([k, v]) => `${JSON.stringify(k)}: ${compileJsonLiteralToPython(v)}`);
        return `{${entries.join(', ')}}`;
    }
    return JSON.stringify(String(val));
}

/** Validate a flow value instance for Python codegen; returns null when safe or an error message. */
export function validateFlowValueForPython(val: unknown): string | null {
    if (val === undefined || val === null || typeof val === 'boolean' || typeof val === 'number') return null;
    if (isRecord(val) && 'expr' in val) {
        return typeof val.expr === 'string' && isValidSingleLinePythonExpr(val.expr)
            ? null
            : 'Value expression must be a valid single-line Python expression.';
    }
    if (typeof val !== 'string') return null;
    const trimmed = val.trim();
    if (trimmed === 'True' || trimmed === 'true' || trimmed === 'False' || trimmed === 'false' || trimmed === 'None' || trimmed === 'null') {
        return null;
    }
    if (/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(trimmed)) return null;
    if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
        try {
            const parsed = JSON.parse(trimmed);
            return typeof parsed === 'string' ? null : 'Quoted string value must be a JSON string.';
        } catch {
            return 'Malformed quoted string value literal.';
        }
    }
    if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
        return /[\r\n]/.test(trimmed) ? 'Quoted string value must not span multiple lines.' : null;
    }
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
        try {
            JSON.parse(trimmed);
            return null;
        } catch {
            return 'Malformed JSON value literal.';
        }
    }
    if (inferValueType(val) === 'expr' && !isValidSingleLinePythonExpr(trimmed)) {
        return 'Value expression must be a valid single-line Python expression.';
    }
    return null;
}

export function compileValueToPython(val: unknown): string {
    if (val === undefined || val === null) return 'None';
    if (typeof val === 'boolean') return val ? 'True' : 'False';
    if (typeof val === 'number') {
        if (Number.isNaN(val)) return 'float("nan")';
        if (val === Infinity) return 'float("inf")';
        if (val === -Infinity) return 'float("-inf")';
        return String(val);
    }
    if (typeof val === 'string') {
        const trimmed = val.trim();
        if (trimmed === 'True' || trimmed === 'true') return 'True';
        if (trimmed === 'False' || trimmed === 'false') return 'False';
        if (trimmed === 'None' || trimmed === 'null') return 'None';
        if (/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(trimmed)) return trimmed;
        if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
            try {
                const parsed = JSON.parse(trimmed);
                if (typeof parsed === 'string') return JSON.stringify(parsed);
            } catch {
                return JSON.stringify(val);
            }
            return JSON.stringify(val);
        }
        if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
            return JSON.stringify(trimmed.slice(1, -1));
        }
        if ((trimmed.startsWith('[') && trimmed.endsWith(']')) || (trimmed.startsWith('{') && trimmed.endsWith('}'))) {
            try {
                const parsed = JSON.parse(trimmed);
                return compileJsonLiteralToPython(parsed);
            } catch {
                return JSON.stringify(val);
            }
        }
        if (/[+\-*/%&|^<>=]/.test(trimmed) || /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*\(.*\)$/.test(trimmed)) {
            return isValidSingleLinePythonExpr(trimmed) ? trimmed : JSON.stringify(val);
        }
        return JSON.stringify(val);
    }
    if (typeof val === 'object') {
        if (isRecord(val) && 'expr' in val && typeof val.expr === 'string') {
            return isValidSingleLinePythonExpr(val.expr) ? val.expr.trim() : JSON.stringify(val.expr);
        }
        return compileJsonLiteralToPython(val);
    }
    return JSON.stringify(String(val));
}

// Edits (pure; return new flows)

/** Add a wire; an input accepts one wire, so an existing wire into `to` is replaced. */
export function connect(flow: SlateFlow, from: string, to: string): SlateFlow {
    return { ...flow, wires: [...flow.wires.filter(wire => wire.to !== to), { from, to }] };
}

export function disconnect(flow: SlateFlow, from: string, to: string): SlateFlow {
    return { ...flow, wires: flow.wires.filter(wire => wire.from !== from || wire.to !== to) };
}

export function removeInstances(flow: SlateFlow, ids: Iterable<string>): SlateFlow {
    const removed = new Set(ids);
    const touches = (endpoint: string) => {
        const instance = parseEndpoint(endpoint).instance;
        return instance !== null && removed.has(instance);
    };
    return {
        ...flow,
        instances: flow.instances.filter(instance => !removed.has(instance.id)),
        wires: flow.wires.filter(wire => !touches(wire.from) && !touches(wire.to)),
    };
}

/** Rename an input or output port of a flow and update its internal wires. */
export function renameFlowPort(flow: SlateFlow, direction: 'input' | 'output', oldName: string, newName: string): SlateFlow {
    if (!IDENTIFIER.test(newName)) throw new FlowFormatError('port name must be an identifier');
    if (oldName === newName) return flow;
    const listKey = direction === 'input' ? 'inputs' : 'outputs';
    if (flow[listKey].some(port => port.name === newName)) throw new FlowFormatError(`port ${newName} already exists`);
    const portIndex = flow[listKey].findIndex(port => port.name === oldName);
    if (portIndex < 0) throw new FlowFormatError(`port ${oldName} does not exist`);
    const updatedPorts = [...flow[listKey]];
    updatedPorts[portIndex] = { ...updatedPorts[portIndex], name: newName };

    const oldEndpoint = direction === 'input' ? `input:${oldName}` : `output:${oldName}`;
    const newEndpoint = direction === 'input' ? `input:${newName}` : `output:${newName}`;

    const wires = flow.wires.map(wire => {
        if (direction === 'input' && wire.from === oldEndpoint) return { ...wire, from: newEndpoint };
        if (direction === 'output' && wire.to === oldEndpoint) return { ...wire, to: newEndpoint };
        return wire;
    });

    return {
        ...flow,
        [listKey]: updatedPorts,
        wires,
    };
}

/** Delete an input or output port of a flow and unplug its internal wires. */
export function deleteFlowPort(flow: SlateFlow, direction: 'input' | 'output', name: string): SlateFlow {
    const listKey = direction === 'input' ? 'inputs' : 'outputs';
    const targetEndpoint = direction === 'input' ? `input:${name}` : `output:${name}`;
    return {
        ...flow,
        [listKey]: flow[listKey].filter(port => port.name !== name),
        wires: flow.wires.filter(wire => direction === 'input' ? wire.from !== targetEndpoint : wire.to !== targetEndpoint),
    };
}

/** Update caller wires when a referenced flow's input or output port is renamed. */
export function repairCallerWiresOnPortRename(
    callerFlow: SlateFlow,
    calleeFlowId: string,
    direction: 'input' | 'output',
    oldName: string,
    newName: string,
    calleeOutputsCount = 1,
): SlateFlow {
    const matchingInstanceIds = new Set(
        callerFlow.instances
            .filter(instance => instance.node === calleeFlowId || instance.node === `flow:${calleeFlowId}`)
            .map(instance => instance.id),
    );
    if (matchingInstanceIds.size === 0) return callerFlow;

    const wires = callerFlow.wires.map(wire => {
        const from = parseEndpoint(wire.from);
        const to = parseEndpoint(wire.to);
        if (direction === 'input') {
            if (to.instance && matchingInstanceIds.has(to.instance) && to.port === `in:${oldName}`) {
                return { ...wire, to: `${to.instance}.in:${newName}` };
            }
        } else {
            if (from.instance && matchingInstanceIds.has(from.instance)) {
                if (from.port === `out:${oldName}`) {
                    return { ...wire, from: `${from.instance}.out:${newName}` };
                }
                if (calleeOutputsCount === 1 && from.port === 'out') {
                    // Single output callers might use out:oldName
                    return wire;
                }
            }
        }
        return wire;
    });

    return { ...callerFlow, wires };
}

/** Update caller wires when a referenced flow's input or output port is deleted. */
export function repairCallerWiresOnPortDelete(
    callerFlow: SlateFlow,
    calleeFlowId: string,
    direction: 'input' | 'output',
    name: string,
    calleeOutputsCount = 1,
    survivingOutputName?: string,
): SlateFlow {
    const matchingInstanceIds = new Set(
        callerFlow.instances
            .filter(instance => instance.node === calleeFlowId || instance.node === `flow:${calleeFlowId}`)
            .map(instance => instance.id),
    );
    if (matchingInstanceIds.size === 0) return callerFlow;

    const wires: FlowWire[] = [];
    for (const wire of callerFlow.wires) {
        const from = parseEndpoint(wire.from);
        const to = parseEndpoint(wire.to);
        if (direction === 'input') {
            if (to.instance && matchingInstanceIds.has(to.instance) && to.port === `in:${name}`) {
                continue;
            }
            wires.push(wire);
        } else {
            if (from.instance && matchingInstanceIds.has(from.instance)) {
                if (from.port === `out:${name}`) {
                    continue;
                }
                if (calleeOutputsCount <= 0 && from.port === 'out') {
                    continue;
                }
                if (calleeOutputsCount === 1) {
                    if (survivingOutputName && from.port === `out:${survivingOutputName}`) {
                        wires.push({ ...wire, from: `${from.instance}.out` });
                        continue;
                    }
                    if (!survivingOutputName && from.port.startsWith('out:')) {
                        wires.push({ ...wire, from: `${from.instance}.out` });
                        continue;
                    }
                }
            }
            wires.push(wire);
        }
    }

    return { ...callerFlow, wires };
}

/** Remove all instances referencing a deleted node definition from a flow, unplugging their wires. */
export function removeNodeReferences(flow: SlateFlow, targetNodeId: string): SlateFlow {
    const matchingIds = flow.instances
        .filter(instance => instance.node === targetNodeId || instance.node === `flow:${targetNodeId}`)
        .map(instance => instance.id);
    return matchingIds.length > 0 ? removeInstances(flow, matchingIds) : flow;
}

/**
 * Move the selected instances into a new flow. Wires crossing the selection
 * become the new flow's inputs (one per distinct outside source) and outputs
 * (one per distinct inside source); the parent gets one instance of the new flow.
 */
export function extractFlow(
    parent: SlateFlow,
    ids: string[],
    child: { id: string; name: string; instanceId: string },
    portsOf: (instance: FlowInstance) => { inputs: Port[]; outputs: Port[] },
): { parent: SlateFlow; child: SlateFlow } {
    const selected = new Set(ids.filter(id => parent.instances.some(instance => instance.id === id)));
    const inside = (endpoint: string) => {
        const instance = parseEndpoint(endpoint).instance;
        return instance !== null && selected.has(instance);
    };
    const instanceOf = (endpoint: string) => parent.instances.find(instance => instance.id === parseEndpoint(endpoint).instance)!;
    const inner = parent.wires.filter(wire => inside(wire.from) && inside(wire.to));
    const incoming = parent.wires.filter(wire => !inside(wire.from) && inside(wire.to));
    const outgoing = parent.wires.filter(wire => inside(wire.from) && !inside(wire.to));

    const inputs: FlowPort[] = [];
    const childWires: FlowWire[] = [...inner];
    const parentWires: FlowWire[] = parent.wires.filter(wire => !inside(wire.from) && !inside(wire.to));
    const inputBySource = new Map<string, string>();
    for (const wire of incoming) {
        let name = inputBySource.get(wire.from);
        if (!name) {
            const port = parseEndpoint(wire.to).port;
            const target = portsOf(instanceOf(wire.to)).inputs.find(candidate => candidate.id === port);
            name = uniqueName(port.replace(/^in:/, ''), inputs.map(input => input.name));
            inputs.push({ name, annotation: target?.annotation ?? null });
            inputBySource.set(wire.from, name);
            parentWires.push({ from: wire.from, to: `${child.instanceId}.in:${name}` });
        }
        childWires.push({ from: `input:${name}`, to: wire.to });
    }

    const outputs: FlowPort[] = [];
    const outputBySource = new Map<string, string>();
    for (const wire of outgoing) {
        if (outputBySource.has(wire.from)) continue;
        const source = instanceOf(wire.from);
        const port = parseEndpoint(wire.from).port;
        const output = portsOf(source).outputs.find(candidate => candidate.id === port);
        const base = port === 'out' ? (source.node?.split(/[/:]/).pop() ?? source.id) : port.replace(/^out:/, '');
        const name = uniqueName(base, outputs.map(item => item.name));
        outputs.push({ name, annotation: output?.annotation ?? null });
        outputBySource.set(wire.from, name);
        childWires.push({ from: wire.from, to: `output:${name}` });
    }
    for (const wire of outgoing) {
        const name = outputBySource.get(wire.from)!;
        parentWires.push({ from: `${child.instanceId}.${outputs.length === 1 ? 'out' : `out:${name}`}`, to: wire.to });
    }

    return {
        parent: {
            ...parent,
            instances: [...parent.instances.filter(instance => !selected.has(instance.id)), { id: child.instanceId, node: child.id }],
            wires: parentWires,
        },
        child: {
            name: child.name,
            inputs,
            outputs,
            instances: parent.instances.filter(instance => selected.has(instance.id)),
            wires: childWires,
            extra: {},
        },
    };
}

export interface RootMigrationResult {
    main: SlateFlow | null;
    positions: Record<string, { x: number; y: number }>;
    changed: boolean;
}

/**
 * Migrate legacy `layout.refs` and implied/pruned root instances into `flows/main.json`
 * without breaking wires. Showing a definition on the root canvas does not make it run.
 */
export function migrateRootOccurrences(
    main: SlateFlow | null | undefined,
    refs: ReadonlyArray<CanvasRef> = [],
    positions: Readonly<Record<string, { x: number; y: number }>> = {},
    definitionIds: Iterable<string> = [],
    flowIds: Iterable<string> = [],
): RootMigrationResult {
    const defs = new Set(definitionIds);
    const flows = new Set([...flowIds].filter(id => id !== MAIN_FLOW));
    const nextPositions: Record<string, { x: number; y: number }> = { ...positions };
    if (!main && refs.length === 0) return { main: null, positions: nextPositions, changed: false };

    const base = main ?? emptyFlow(MAIN_FLOW);
    let changed = !main || refs.length > 0;
    const instances: FlowInstance[] = base.instances.map(item => ({ ...item }));
    let wires: FlowWire[] = base.wires.map(wire => ({ ...wire }));

    for (const ref of refs) {
        const existing = instances.find(item => item.id === ref.id);
        if (!existing) {
            instances.push({ id: ref.id, node: ref.target });
            changed = true;
        } else if (existing.kind !== 'value' && existing.node !== ref.target) {
            existing.node = ref.target;
            changed = true;
        }
    }

    for (const wire of wires) {
        for (const endpoint of [wire.from, wire.to]) {
            const { instance } = parseEndpoint(endpoint);
            if (instance === null || instances.some(item => item.id === instance)) continue;
            if (instance.startsWith('flow:')) {
                const target = instance.slice('flow:'.length);
                if (flows.size === 0 || flows.has(target)) {
                    instances.push({ id: instance, node: target });
                    changed = true;
                }
            } else if (defs.has(instance) || flows.has(instance) || instance.startsWith('lib:')) {
                instances.push({ id: instance, node: instance });
                changed = true;
            }
        }
    }

    const taken = new Set<string>([
        ...defs,
        ...[...flows].map(id => `flow:${id}`),
        ...instances.map(item => item.id),
    ]);
    for (const item of instances) {
        if (item.kind === 'value') continue;
        const isFlowCard = item.id.startsWith('flow:');
        const isDefCard = defs.has(item.id);
        if (!isFlowCard && !isDefCard) continue;
        const oldId = item.id;
        const target = item.node ?? (isFlowCard ? oldId.slice('flow:'.length) : oldId);
        const short = (target.startsWith('lib:') ? target.split(':').pop()! : target.split('/').pop()!) || 'call';
        const newId = uniqueName(`ref_${short}`, taken);
        taken.add(newId);
        item.id = newId;
        item.node = target;
        wires = wires.map(wire => {
            const from = parseEndpoint(wire.from);
            const to = parseEndpoint(wire.to);
            return {
                from: from.instance === oldId ? `${newId}.${from.port}` : wire.from,
                to: to.instance === oldId ? `${newId}.${to.port}` : wire.to,
            };
        });
        if (nextPositions[oldId] && !nextPositions[newId]) {
            nextPositions[newId] = { x: nextPositions[oldId].x + 320, y: nextPositions[oldId].y };
        }
        changed = true;
    }

    return {
        main: { ...base, instances, wires },
        positions: nextPositions,
        changed,
    };
}

export interface RegionPorts {
    inputs: Port[];
    outputs: Port[];
}

/**
 * Extract boundary ports for explicit control flow regions (branch, foreach, repeat).
 * Reuses child flows as bodies where their inputs/outputs define the region contract.
 */
/** Branches may declare their outputs in different orders. */
export function branchOutputsMatch(thenFlow: SlateFlow, elseFlow: SlateFlow): boolean {
    return thenFlow.outputs.length === elseFlow.outputs.length && thenFlow.outputs.every(output =>
        elseFlow.outputs.some(other => other.name === output.name &&
            (!output.annotation || !other.annotation || output.annotation === other.annotation)));
}

export function repeatStatePortNames(region: FlowRepeatRegion, body: SlateFlow): string[] {
    return region.statePorts?.length ? region.statePorts : body.outputs
        .filter(port => port.name !== region.conditionPort && body.inputs.some(input => input.name === port.name))
        .map(port => port.name);
}

export function regionPorts(
    region: FlowRegion,
    flowLookup: (flowId: string) => SlateFlow | undefined,
): RegionPorts {
    if (region.kind === 'branch') {
        const thenFlow = flowLookup(region.thenFlow);
        if (!thenFlow) throw new FlowFormatError(`referenced thenFlow '${region.thenFlow}' not found`);
        const elseFlow = region.elseFlow ? flowLookup(region.elseFlow) : undefined;
        if (region.elseFlow && !elseFlow) throw new FlowFormatError(`referenced elseFlow '${region.elseFlow}' not found`);

        const condName = region.conditionPort ?? 'condition';
        const inputs: Port[] = [{ id: `in:${condName}`, name: condName, annotation: 'bool', optional: false }];

        const seenInputs = new Set<string>([condName]);
        for (const port of thenFlow.inputs) {
            if (!seenInputs.has(port.name)) {
                inputs.push({ id: `in:${port.name}`, name: port.name, annotation: port.annotation, optional: false });
                seenInputs.add(port.name);
            }
        }
        if (elseFlow) {
            for (const port of elseFlow.inputs) {
                if (!seenInputs.has(port.name)) {
                    inputs.push({ id: `in:${port.name}`, name: port.name, annotation: port.annotation, optional: true });
                    seenInputs.add(port.name);
                }
            }
        }

        const outputs: Port[] = [];
        if (thenFlow.outputs.length === 1) {
            outputs.push({
                id: 'out',
                name: thenFlow.outputs[0].name,
                annotation: thenFlow.outputs[0].annotation,
            });
        } else {
            for (const port of thenFlow.outputs) {
                outputs.push({
                    id: `out:${port.name}`,
                    name: port.name,
                    annotation: port.annotation,
                });
            }
        }
        return { inputs, outputs };
    }

    if (region.kind === 'foreach') {
        const bodyFlow = flowLookup(region.bodyFlow);
        if (!bodyFlow) throw new FlowFormatError(`referenced bodyFlow '${region.bodyFlow}' not found`);

        const collName = region.collectionPort ?? 'items';
        const itemPort = region.itemPort ?? 'item';
        const indexPort = region.indexPort ?? 'index';

        const itemParam = bodyFlow.inputs.find(p => p.name === itemPort);
        const collAnnotation = itemParam?.annotation ? `List[${itemParam.annotation}]` : 'list';

        const inputs: Port[] = [{ id: `in:${collName}`, name: collName, annotation: collAnnotation, optional: false }];

        for (const port of bodyFlow.inputs) {
            if (port.name !== itemPort && port.name !== indexPort) {
                inputs.push({ id: `in:${port.name}`, name: port.name, annotation: port.annotation, optional: false });
            }
        }

        const outputs: Port[] = [];
        if (bodyFlow.outputs.length === 1) {
            const out = bodyFlow.outputs[0];
            const listAnn = out.annotation ? `List[${out.annotation}]` : 'list';
            outputs.push({ id: 'out', name: out.name, annotation: listAnn });
        } else {
            for (const port of bodyFlow.outputs) {
                const listAnn = port.annotation ? `List[${port.annotation}]` : 'list';
                outputs.push({ id: `out:${port.name}`, name: port.name, annotation: listAnn });
            }
        }
        return { inputs, outputs };
    }

    if (region.kind === 'repeat') {
        const bodyFlow = flowLookup(region.bodyFlow);
        if (!bodyFlow) throw new FlowFormatError(`referenced bodyFlow '${region.bodyFlow}' not found`);

        const stateNames = new Set(repeatStatePortNames(region, bodyFlow));

        const inputs: Port[] = [];
        // State inputs first
        for (const port of bodyFlow.inputs) {
            if (stateNames.has(port.name)) {
                inputs.push({ id: `in:${port.name}`, name: port.name, annotation: port.annotation, optional: false });
            }
        }
        // Broadcast / captured inputs next
        for (const port of bodyFlow.inputs) {
            if (!stateNames.has(port.name)) {
                inputs.push({ id: `in:${port.name}`, name: port.name, annotation: port.annotation, optional: false });
            }
        }

        const outputs: Port[] = [];
        const stateOutputs = bodyFlow.outputs.filter(p => stateNames.has(p.name));
        if (stateOutputs.length === 1) {
            outputs.push({ id: 'out', name: stateOutputs[0].name, annotation: stateOutputs[0].annotation });
        } else {
            for (const port of stateOutputs) {
                outputs.push({ id: `out:${port.name}`, name: port.name, annotation: port.annotation });
            }
        }
        return { inputs, outputs };
    }

    throw new FlowFormatError(`unknown region kind: ${(region as FlowRegion).kind}`);
}

/** Reconcile region settings and wires against the child's old and new boundaries. */
export function repairRegionCallerPorts(
    caller: SlateFlow,
    childId: string,
    before: SlateFlow,
    after: SlateFlow,
    lookup: (id: string) => SlateFlow | undefined,
    direction: 'input' | 'output',
    oldName: string,
    newName?: string,
): SlateFlow {
    let wires = caller.wires;
    let changed = false;
    const regions = caller.regions?.map(region => {
        const usesChild = region.kind === 'branch'
            ? region.thenFlow === childId || region.elseFlow === childId
            : region.bodyFlow === childId;
        if (!usesChild) return region;

        let next = region;
        if (region.kind === 'foreach' && direction === 'input') {
            next = { ...region };
            if ((region.itemPort ?? 'item') === oldName) next.itemPort = newName ?? oldName;
            if ((region.indexPort ?? 'index') === oldName) next.indexPort = newName ?? oldName;
        }
        if (region.kind === 'repeat') {
            next = { ...region };
            if (direction === 'output' && region.conditionPort === oldName) next.conditionPort = newName;
            if (region.statePorts?.includes(oldName)) {
                const surviving = region.statePorts.flatMap(name => name !== oldName ? [name] : newName ? [newName] : []);
                if (!surviving.length && after.inputs.some(input => after.outputs.some(output => output.name === input.name))) {
                    throw new FlowFormatError('Update the repeat state ports before deleting its last explicit state port.');
                }
                next.statePorts = surviving.length ? surviving : undefined;
            }
            if (newName && repeatStatePortNames(region, before).includes(oldName) &&
                (!after.inputs.some(port => port.name === newName) || !after.outputs.some(port => port.name === newName))) {
                throw new FlowFormatError('Rename a repeat state input and output together.');
            }
        }

        let previous: RegionPorts;
        let updated: RegionPorts;
        try {
            previous = regionPorts(region, id => id === childId ? before : lookup(id));
            updated = regionPorts(next, id => id === childId ? after : lookup(id));
        } catch {
            return region; // A missing sibling prevents boundary resolution.
        }
        const remap = (endpoint: string, ports: Port[], candidates: Port[], prefix: string) => {
            const { instance, port } = parseEndpoint(endpoint);
            if (instance !== region.id) return endpoint;
            const old = ports.find(item => item.id === port || port === prefix + item.name);
            if (!old) return endpoint;
            const target = candidates.find(item => item.name === old.name)
                ?? (old.name === oldName && newName ? candidates.find(item => item.name === newName) : undefined);
            return target ? region.id + '.' + target.id : null;
        };
        wires = wires.flatMap(wire => {
            const from = remap(wire.from, previous.outputs, updated.outputs, 'out:');
            const to = remap(wire.to, previous.inputs, updated.inputs, 'in:');
            if (from === wire.from && to === wire.to) return [wire];
            changed = true;
            return from !== null && to !== null ? [{ from, to }] : [];
        });
        if (JSON.stringify(next) !== JSON.stringify(region)) changed = true;
        return next;
    });
    return changed ? { ...caller, wires, regions } : caller;
}

export function addRegion(flow: SlateFlow, region: FlowRegion): SlateFlow {
    if (flow.instances.some(inst => inst.id === region.id)) {
        throw new FlowFormatError(`region id ${region.id} collides with an instance id`);
    }
    if (flow.regions?.some(r => r.id === region.id)) {
        throw new FlowFormatError(`region id ${region.id} already exists`);
    }
    return {
        ...flow,
        regions: [...(flow.regions ?? []), region],
    };
}

export function removeRegion(flow: SlateFlow, regionId: string): SlateFlow {
    const touches = (endpoint: string) => {
        const instance = parseEndpoint(endpoint).instance;
        return instance === regionId;
    };
    return {
        ...flow,
        regions: (flow.regions ?? []).filter(r => r.id !== regionId),
        wires: flow.wires.filter(wire => !touches(wire.from) && !touches(wire.to)),
    };
}

export type GroupRegionSpec =
    | { kind: 'branch'; conditionPort?: string; thenFlowId: string; elseFlowId?: string }
    | { kind: 'foreach'; collectionPort?: string; itemPort?: string; indexPort?: string; maxIterations?: number }
    | { kind: 'repeat'; maxIterations: number; statePorts?: string[]; conditionPort?: string };

export function groupIntoRegion(
    parent: SlateFlow,
    ids: string[],
    spec: {
        regionId: string;
        childId: string;
        childName: string;
        region: GroupRegionSpec;
    },
    portsOf: (instance: FlowInstance) => { inputs: Port[]; outputs: Port[] },
): { parent: SlateFlow; child: SlateFlow } {
    if (parent.instances.some(item => item.id === spec.regionId) || parent.regions?.some(item => item.id === spec.regionId)) {
        throw new FlowFormatError('A step with that region id already exists.');
    }
    if (spec.region.kind === 'branch' && spec.region.thenFlowId !== spec.childId) {
        throw new FlowFormatError('The then branch must reference the extracted flow.');
    }
    const extracted = extractFlow(parent, ids, { id: spec.childId, name: spec.childName, instanceId: spec.regionId }, portsOf);

    let region: FlowRegion;
    if (spec.region.kind === 'branch') {
        region = {
            id: spec.regionId,
            kind: 'branch',
            thenFlow: spec.region.thenFlowId,
            elseFlow: spec.region.elseFlowId,
            conditionPort: spec.region.conditionPort,
        };
    } else if (spec.region.kind === 'foreach') {
        region = {
            id: spec.regionId,
            kind: 'foreach',
            bodyFlow: spec.childId,
            collectionPort: spec.region.collectionPort,
            itemPort: spec.region.itemPort,
            indexPort: spec.region.indexPort,
            maxIterations: spec.region.maxIterations,
        };
    } else {
        region = {
            id: spec.regionId,
            kind: 'repeat',
            bodyFlow: spec.childId,
            maxIterations: spec.region.maxIterations,
            statePorts: spec.region.statePorts,
            conditionPort: spec.region.conditionPort,
        };
    }

    let child = extracted.child;
    let wires = extracted.parent.wires;
    if (region.kind === 'foreach') {
        const indexPort = region.indexPort ?? 'index';
        const inputs = child.inputs.filter(port => port.name !== indexPort);
        const itemPort = region.itemPort ?? inputs.find(port => port.name === 'item')?.name
            ?? (inputs.length === 1 ? inputs[0].name : undefined);
        if (inputs.length && !inputs.some(port => port.name === itemPort)) {
            throw new FlowFormatError('Choose a foreach item input from the extracted inputs before grouping.');
        }
        if (itemPort) region = { ...region, itemPort };
        const collectionPort = region.collectionPort ?? 'items';
        if (inputs.some(port => port.name === collectionPort && port.name !== itemPort)) {
            throw new FlowFormatError('The foreach collection port collides with a broadcast input.');
        }
        if (child.inputs.some(port => port.name === indexPort)) {
            throw new FlowFormatError('Disconnect the supplied index before grouping. Foreach supplies its own index.');
        }
        wires = wires.map(wire => wire.to === region.id + '.in:' + itemPort
            ? { ...wire, to: region.id + '.in:' + collectionPort } : wire);
    }
    if (region.kind === 'repeat') {
        const output = child.outputs[0]?.name;
        const input = child.inputs[0]?.name;
        if (!region.statePorts?.length && child.inputs.length === 1 && child.outputs.length === 1 &&
            output !== input && output !== region.conditionPort) {
            child = renameFlowPort(child, 'output', output, input);
        }
        const statePorts = repeatStatePortNames(region, child);
        if (child.outputs.some(port => !statePorts.includes(port.name))) {
            throw new FlowFormatError('Repeat grouping requires an input with the same name as each wired output.');
        }
    }
    const parentWithoutChildInstance: SlateFlow = {
        ...extracted.parent,
        wires,
        instances: extracted.parent.instances.filter(inst => inst.id !== spec.regionId),
        regions: [...(extracted.parent.regions ?? []), region],
    };

    return {
        parent: parentWithoutChildInstance,
        child,
    };
}
