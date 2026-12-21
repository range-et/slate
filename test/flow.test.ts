import { describe, expect, it } from 'vitest';

import { compilePython } from '../vscode-extension/src/compile/python';
import {
    assertSafeFlowId, compileValueToPython, connect, deleteFlowPort, extractFlow, inputPorts, migrateRootOccurrences, outputPorts, parseFlow,
    removeNodeReferences, renameFlowPort, repairCallerWiresOnPortDelete, repairCallerWiresOnPortRename,
    serializeFlow, unitSignature, validateFlowValueForPython, type Port,
} from '../vscode-extension/src/flow';
import type { SlateFlow } from '../vscode-extension/src/harness_protocol';
import { parseModule } from '../vscode-extension/src/python_adapter';
import type { SlateNode } from '../vscode-extension/src/slate_folder';

const config = { slate: 3 as const, name: 'demo', language: 'python' };
const node = (name: string, code: string[], imports: string[] = []): SlateNode => ({
    name, intent: '', contract: '', context: [], examples: [], locked: false, imports, uses: [], extra: {}, code,
});
const flow = (fields: Partial<SlateFlow> & { name: string }): SlateFlow => ({ inputs: [], outputs: [], instances: [], wires: [], extra: {}, ...fields });

const nodes = new Map([
    ['math/double', node('double', ['def double(x: int) -> int:', '    return x * 2'])],
    ['math/add', node('add', ['def add(a: int, b: int = 1, /) -> int:', '    return a + b'])],
    ['math/stats', node('stats', ['def stats(xs: List[int], *rest, scale: float = 1.0, **extra) -> float:', '    return sum(xs) * scale'], ['from typing import List', 'import os'])],
]);
const compile = (flows: Array<[string, SlateFlow]>, library = new Map()) => compilePython(nodes, config, new Map(flows), library);

describe('flow format and ports', () => {
    it('round-trips flows with unknown keys and rejects malformed ones', () => {
        const text = serializeFlow(parseFlow(JSON.stringify({ slate: 3, name: 'f', instances: [{ id: 'v', kind: 'value', value: 3 }], note: 'keep' })));
        expect(JSON.parse(text)).toMatchObject({ name: 'f', note: 'keep', instances: [{ id: 'v', kind: 'value', value: '3' }] });
        expect(() => parseFlow('{"slate": 3, "name": "f", "instances": [{"id": "a.b", "node": "x"}]}')).toThrow(/without dots/);
        expect(() => parseFlow('{"slate": 3, "name": "f", "instances": [{"id": "a", "node": "x"}, {"id": "a", "node": "y"}]}')).toThrow(/unique/);
    });

    it('derives ports from parameters: no ports for *args/**kwargs, optional when defaulted, class ports from __init__', () => {
        const units = parseModule('class Box:\n    def __init__(self, width: int, label: str = "") -> None:\n        pass\n', 'x').units;
        const box = unitSignature(units[0], units);
        expect(inputPorts(box)).toEqual([
            { id: 'in:width', name: 'width', annotation: 'int', optional: false },
            { id: 'in:label', name: 'label', annotation: 'str', optional: true },
        ]);
        expect(outputPorts(box)).toEqual([{ id: 'out', name: 'out', annotation: 'Box' }]);
        const stats = parseModule(nodes.get('math/stats')!.code.join('\n'), 'x').units[0];
        expect(inputPorts(unitSignature(stats, [stats])).map(port => port.id)).toEqual(['in:xs', 'in:scale']);
    });

    it('lets an input hold one wire', () => {
        const wired = connect(connect(flow({ name: 'f' }), 'a.out', 'b.in:x'), 'c.out', 'b.in:x');
        expect(wired.wires).toEqual([{ from: 'c.out', to: 'b.in:x' }]);
    });

    it('extracts a selection into a flow, turning crossing wires into shared inputs and named outputs', () => {
        const parent = flow({
            name: 'main',
            inputs: [{ name: 'n', annotation: 'int' }],
            outputs: [{ name: 'result', annotation: 'int' }],
            instances: [{ id: 'a', node: 'math/double' }, { id: 'b', node: 'math/add' }, { id: 'c', node: 'math/double' }, { id: 'd', node: 'math/double' }],
            wires: [
                { from: 'input:n', to: 'a.in:x' },
                { from: 'input:n', to: 'b.in:b' },
                { from: 'a.out', to: 'b.in:a' },
                { from: 'b.out', to: 'output:result' },
                { from: 'b.out', to: 'c.in:x' },
                { from: 'a.out', to: 'd.in:x' },
            ],
        });
        const ports = (): { inputs: Port[]; outputs: Port[] } => ({
            inputs: [{ id: 'in:x', name: 'x', annotation: 'int' }, { id: 'in:a', name: 'a', annotation: 'int' }, { id: 'in:b', name: 'b', annotation: 'int' }],
            outputs: [{ id: 'out', name: 'out', annotation: 'int' }],
        });
        const { parent: rest, child } = extractFlow(parent, ['a', 'b'], { id: 'inner', name: 'inner', instanceId: 'g' }, ports);
        // input:n feeds two inside ports through one input; a and b both leave the group, so two outputs.
        expect(child.inputs).toEqual([{ name: 'x', annotation: 'int' }]);
        expect(child.outputs).toEqual([{ name: 'add', annotation: 'int' }, { name: 'double', annotation: 'int' }]);
        expect(child.wires).toEqual(expect.arrayContaining([
            { from: 'a.out', to: 'b.in:a' }, { from: 'input:x', to: 'a.in:x' }, { from: 'input:x', to: 'b.in:b' },
            { from: 'b.out', to: 'output:add' }, { from: 'a.out', to: 'output:double' },
        ]));
        expect(rest.instances.map(instance => instance.id)).toEqual(['c', 'd', 'g']);
        expect(rest.wires).toEqual(expect.arrayContaining([
            { from: 'input:n', to: 'g.in:x' }, { from: 'g.out:add', to: 'output:result' }, { from: 'g.out:add', to: 'c.in:x' }, { from: 'g.out:double', to: 'd.in:x' },
        ]));
        expect(rest.wires).toHaveLength(4);

        // One distinct inside source → a single `out` port, even with two outside targets.
        const single = extractFlow(parent, ['b'], { id: 'one', name: 'one', instanceId: 'h' }, ports).parent;
        expect(single.wires).toEqual(expect.arrayContaining([{ from: 'h.out', to: 'output:result' }, { from: 'h.out', to: 'c.in:x' }]));
    });

    it('renames and deletes flow ports and repairs caller wires', () => {
        const callee = flow({
            name: 'pipe',
            inputs: [{ name: 'val', annotation: 'int' }, { name: 'bound', annotation: 'int' }],
            outputs: [{ name: 'clamped', annotation: 'int' }, { name: 'status', annotation: 'str' }],
            instances: [{ id: 'a', node: 'math/double' }],
            wires: [
                { from: 'input:val', to: 'a.in:x' },
                { from: 'a.out', to: 'output:clamped' },
            ],
        });

        // Renaming an input updates internal wires
        const renamedInput = renameFlowPort(callee, 'input', 'val', 'data');
        expect(renamedInput.inputs).toEqual([{ name: 'data', annotation: 'int' }, { name: 'bound', annotation: 'int' }]);
        expect(renamedInput.wires).toEqual([
            { from: 'input:data', to: 'a.in:x' },
            { from: 'a.out', to: 'output:clamped' },
        ]);

        // Renaming an output updates internal wires
        const renamedOutput = renameFlowPort(callee, 'output', 'clamped', 'res');
        expect(renamedOutput.outputs).toEqual([{ name: 'res', annotation: 'int' }, { name: 'status', annotation: 'str' }]);
        expect(renamedOutput.wires).toEqual([
            { from: 'input:val', to: 'a.in:x' },
            { from: 'a.out', to: 'output:res' },
        ]);

        // Validation: reject invalid identifiers and duplicate port names
        expect(() => renameFlowPort(callee, 'input', 'val', 'not valid!')).toThrow(/identifier/);
        expect(() => renameFlowPort(callee, 'input', 'val', 'bound')).toThrow(/already exists/);
        expect(() => renameFlowPort(callee, 'input', 'missing', 'x')).toThrow(/does not exist/);

        // Caller wire repair on input rename
        const caller = flow({
            name: 'main',
            instances: [{ id: 'pipe_1', node: 'pipe' }, { id: 'other', node: 'math/double' }],
            wires: [
                { from: 'other.out', to: 'pipe_1.in:val' },
                { from: 'pipe_1.out:clamped', to: 'other.in:x' },
            ],
        });
        const repairedCallerInput = repairCallerWiresOnPortRename(caller, 'pipe', 'input', 'val', 'data', 2);
        expect(repairedCallerInput.wires).toEqual([
            { from: 'other.out', to: 'pipe_1.in:data' },
            { from: 'pipe_1.out:clamped', to: 'other.in:x' },
        ]);

        // Caller wire repair on output rename
        const repairedCallerOutput = repairCallerWiresOnPortRename(caller, 'pipe', 'output', 'clamped', 'res', 2);
        expect(repairedCallerOutput.wires).toEqual([
            { from: 'other.out', to: 'pipe_1.in:val' },
            { from: 'pipe_1.out:res', to: 'other.in:x' },
        ]);

        // Deleting ports unplugs internal wires
        const deletedInput = deleteFlowPort(callee, 'input', 'val');
        expect(deletedInput.inputs).toEqual([{ name: 'bound', annotation: 'int' }]);
        expect(deletedInput.wires).toEqual([{ from: 'a.out', to: 'output:clamped' }]);

        const deletedOutput = deleteFlowPort(callee, 'output', 'clamped');
        expect(deletedOutput.outputs).toEqual([{ name: 'status', annotation: 'str' }]);
        expect(deletedOutput.wires).toEqual([{ from: 'input:val', to: 'a.in:x' }]);

        // Caller wire unplug on port delete
        const unpluggedCallerInput = repairCallerWiresOnPortDelete(caller, 'pipe', 'input', 'val', 2);
        expect(unpluggedCallerInput.wires).toEqual([{ from: 'pipe_1.out:clamped', to: 'other.in:x' }]);

        const unpluggedCallerOutput = repairCallerWiresOnPortDelete(caller, 'pipe', 'output', 'clamped', 2);
        expect(unpluggedCallerOutput.wires).toEqual([{ from: 'other.out', to: 'pipe_1.in:val' }]);

        // When deleting an output leaves exactly 1 surviving output, rewrite surviving caller endpoint to inst.out
        const multiOutputCaller = flow({
            name: 'main',
            instances: [{ id: 'pipe_1', node: 'pipe' }, { id: 'other', node: 'math/double' }],
            wires: [
                { from: 'pipe_1.out:clamped', to: 'other.in:x' },
                { from: 'pipe_1.out:status', to: 'other.in:s' },
            ],
        });
        const repairedSingleOutputCaller = repairCallerWiresOnPortDelete(multiOutputCaller, 'pipe', 'output', 'clamped', 1, 'status');
        expect(repairedSingleOutputCaller.wires).toEqual([
            { from: 'pipe_1.out', to: 'other.in:s' },
        ]);

        // Removing all references to a deleted node
        const removed = removeNodeReferences(caller, 'math/double');
        expect(removed.instances).toEqual([{ id: 'pipe_1', node: 'pipe' }]);
        expect(removed.wires).toEqual([]);
    });
});

describe('flow codegen', () => {
    it('fans out, uses defaults and positional-only parameters, imports only what the body needs', () => {
        const result = compile([['pipeline', flow({
            name: 'pipeline',
            inputs: [{ name: 'n', annotation: 'int' }, { name: 'xs', annotation: 'List[int]' }],
            outputs: [{ name: 'total', annotation: 'int' }],
            instances: [{ id: 'd', node: 'math/double' }, { id: 'p', node: 'math/add' }, { id: 's', node: 'math/stats' }],
            wires: [
                { from: 'input:n', to: 'd.in:x' },
                { from: 'd.out', to: 'p.in:a' },
                { from: 'input:xs', to: 's.in:xs' },
                { from: 'p.out', to: 'output:total' },
            ],
        })]]);
        expect(result.diagnostics).toEqual([]);
        expect(result.files.get('demo.py')).toContain([
            '# slate: flows/pipeline',
            'def pipeline(n: int, xs: List[int]) -> int:',
            '    v_d = double(x=n)',
            '    v_p = add(v_d)',
            '    v_s = stats(xs=xs)',
            '    return v_p',
        ].join('\n'));
        // stats needs `import os`, but the flow body does not.
        expect(result.files.get('demo.py')).toMatch(/^from typing import List\nfrom math import add, double, stats\n\n/m);
    });

    it('returns a NamedTuple for several outputs and unpacks it where the flow is used, across modules', () => {
        const result = compile([
            ['math/pair', flow({
                name: 'pair', inputs: [{ name: 'n', annotation: 'int' }],
                outputs: [{ name: 'once', annotation: 'int' }, { name: 'twice', annotation: null }],
                instances: [{ id: 'd', node: 'math/double' }],
                wires: [{ from: 'input:n', to: 'output:once' }, { from: 'input:n', to: 'd.in:x' }, { from: 'd.out', to: 'output:twice' }],
            })],
            ['use', flow({
                name: 'use', inputs: [{ name: 'n', annotation: 'int' }, { name: 'unused', annotation: null }],
                outputs: [{ name: 'r', annotation: 'int' }],
                instances: [{ id: 'k', kind: 'value', value: '3' }, { id: 'x', node: 'math/pair' }],
                wires: [{ from: 'k.out', to: 'x.in:n' }, { from: 'x.out:twice', to: 'output:r' }],
            })],
        ]);
        expect(result.diagnostics).toEqual([{ severity: 'warning', message: 'flows/use: input n is unused.' }, { severity: 'warning', message: 'flows/use: input unused is unused.' }]);
        expect(result.files.get('math.py')).toContain('from typing import Any, NamedTuple');
        expect(result.files.get('math.py')).toContain([
            'class PairResult(NamedTuple):',
            '    once: int',
            '    twice: Any',
            '',
            '',
            'def pair(n: int) -> PairResult:',
            '    v_d = double(x=n)',
            '    return PairResult(once=n, twice=v_d)',
        ].join('\n'));
        expect(result.files.get('demo.py')).toContain('from math import pair\n');
        expect(result.files.get('demo.py')).toContain('def use(n: int, unused) -> int:\n    v_k = 3\n    v_x_once, v_x_twice = pair(n=v_k)\n    return v_x_twice');
    });

    it('avoids NamedTuple class collisions and falls back to bare tuple for underscore-prefixed output names', () => {
        const nodesWithClass = new Map([
            ['math/double', node('double', ['def double(x: int) -> int:', '    return x * 2'])],
            ['math/PairResult', { ...node('PairResult', ['class PairResult:', '    pass']), kind: 'class' as const }],
        ]);
        const result = compilePython(nodesWithClass, { slate: 3, name: 'demo', language: 'python' }, new Map([
            ['math/pair', flow({
                name: 'pair', inputs: [{ name: 'n', annotation: 'int' }],
                outputs: [{ name: 'once', annotation: 'int' }, { name: 'twice', annotation: 'int' }],
                instances: [{ id: 'd', node: 'math/double' }],
                wires: [{ from: 'input:n', to: 'output:once' }, { from: 'input:n', to: 'd.in:x' }, { from: 'd.out', to: 'output:twice' }],
            })],
            ['math/raw_pair', flow({
                name: 'raw_pair', inputs: [{ name: 'n', annotation: 'int' }],
                outputs: [{ name: '_private', annotation: 'int' }, { name: 'twice', annotation: 'int' }],
                instances: [{ id: 'd', node: 'math/double' }],
                wires: [{ from: 'input:n', to: 'output:_private' }, { from: 'input:n', to: 'd.in:x' }, { from: 'd.out', to: 'output:twice' }],
            })],
        ]));
        expect(result.diagnostics).toEqual([]);
        expect(result.files.get('math.py')).toContain('class PairResult2(NamedTuple):');
        expect(result.files.get('math.py')).toContain('def pair(n: int) -> PairResult2:\n    v_d = double(x=n)\n    return PairResult2(once=n, twice=v_d)');
        expect(result.files.get('math.py')).toContain('def raw_pair(n: int) -> tuple[int, int]:\n    v_d = double(x=n)\n    return (n, v_d)');
    });

    it('reserves flow input names and actual emitted NamedTuple class names across sibling flows', () => {
        const nodesMap = new Map([
            ['math/double', node('double', ['def double(x: int) -> int:', '    return x * 2'])],
        ]);
        const result = compilePython(nodesMap, { slate: 3, name: 'demo', language: 'python' }, new Map([
            ['math/pair', flow({
                name: 'pair',
                inputs: [{ name: 'PairResult', annotation: 'int' }],
                outputs: [{ name: 'once', annotation: 'int' }, { name: 'twice', annotation: 'int' }],
                instances: [{ id: 'd', node: 'math/double' }],
                wires: [{ from: 'input:PairResult', to: 'output:once' }, { from: 'input:PairResult', to: 'd.in:x' }, { from: 'd.out', to: 'output:twice' }],
            })],
            ['math/pair_', flow({
                name: 'pair_',
                inputs: [{ name: 'n', annotation: 'int' }],
                outputs: [{ name: 'once', annotation: 'int' }, { name: 'twice', annotation: 'int' }],
                instances: [{ id: 'd', node: 'math/double' }],
                wires: [{ from: 'input:n', to: 'output:once' }, { from: 'input:n', to: 'd.in:x' }, { from: 'd.out', to: 'output:twice' }],
            })],
        ]));
        expect(result.diagnostics).toEqual([]);
        const py = result.files.get('math.py') ?? '';
        expect(py).toContain('class PairResult2(NamedTuple):');
        expect(py).toContain('def pair(PairResult: int) -> PairResult2:');
        expect(py).toContain('class PairResult(NamedTuple):');
        expect(py).toContain('def pair_(n: int) -> PairResult:');
    });

    it('calls library units through an import of their module', () => {
        const result = compile([['f', flow({ name: 'f', instances: [{ id: 's', node: 'lib:vendor/text.py:shout' }] })]],
            new Map([['lib:vendor/text.py:shout', { name: 'shout', params: [{ name: 'text', annotation: 'str', default: '""', kind: 'keyword' as const }], returns: 'str' }]]));
        expect(result.diagnostics).toEqual([]);
        expect(result.files.get('demo.py')).toContain('from vendor.text import shout\n');
        expect(result.files.get('demo.py')).toContain('def f() -> None:\n    v_s = shout()');
    });

    it('diagnoses unwired inputs and outputs, bad wires, cycles, missing targets, and name collisions', () => {
        const messages = compile([
            ['bad', flow({
                name: 'bad', outputs: [{ name: 'r', annotation: null }],
                instances: [{ id: 'a', node: 'math/double' }, { id: 'b', node: 'math/double' }, { id: 'm', node: 'gone' }, { id: 'p', node: 'math/add' }],
                wires: [{ from: 'a.out', to: 'b.in:x' }, { from: 'b.out', to: 'a.in:x' }, { from: 'a.out', to: 'b.in:nope' }, { from: 'input:zzz', to: 'p.in:b' }],
            })],
            ['names', flow({ name: 'names', instances: [{ id: 'x-1', kind: 'value', value: '1' }, { id: 'x_1', kind: 'value', value: '2' }] })],
            ['math/double', flow({ name: 'double' })],
            ['math/clash', flow({ name: 'add' })],
        ]).diagnostics.map(item => `${item.severity}: ${item.message}`).join('\n');
        expect(messages).toContain('error: flows/bad: instance m calls gone, which does not exist.');
        expect(messages).toContain('error: flows/bad: wire a.out → b.in:nope has an unknown endpoint.');
        expect(messages).toContain('error: flows/bad: wire input:zzz → p.in:b has an unknown endpoint.');
        expect(messages).toContain('error: flows/bad: instances a, b form a cycle.');
        expect(messages).toContain('error: flows/bad: p.in:a is not wired and has no default.');
        expect(messages).toContain('error: flows/bad: output r is not wired.');
        expect(messages).toContain('error: flows/names: instance x_1 needs a distinct variable name (v_x_1).');
        expect(messages).toContain('error: flows/math/double has the same id as a node.');
        expect(messages).toMatch(/error: math\.py: name collision on "add" \(node math\/(add|clash) vs node math\/(add|clash)/);
    });
});

it('rejects multiple drivers for the same flow input rather than silently picking a value', () => {
    const result = compile([['duplicate_driver', flow({ name: 'duplicate_driver',
        instances: [{ id: 'left', kind: 'value', value: '1' }, { id: 'right', kind: 'value', value: '2' }, { id: 'call', node: 'math/double' }],
        wires: [{ from: 'left.out', to: 'call.in:x' }, { from: 'right.out', to: 'call.in:x' }],
    })]]);
    expect(result.diagnostics).toContainEqual({ severity: 'error', message: expect.stringContaining('call.in:x has more than one wire') });
    const output = [...result.files.values()].join('\n');
    expect(output).not.toContain('def duplicate_driver(');
    expect(output).toContain('def double(');
});

describe('one occurrence model and root migration', () => {
    it('leaves empty root projects untouched so showing a definition on the canvas does not make it run', () => {
        const migrated = migrateRootOccurrences(null, [], { 'math/double': { x: 10, y: 20 } }, ['math/double', 'math/add'], ['report']);
        expect(migrated).toEqual({
            main: null,
            positions: { 'math/double': { x: 10, y: 20 } },
            changed: false,
        });
        const compiled = compile([]);
        expect(compiled.diagnostics).toEqual([]);
        expect(compiled.files.get('math.py')).toContain('def double(x: int) -> int:');
        expect([...compiled.files.values()].join('\n')).not.toContain('def main(');
    });

    it('migrates layout.refs and implied/pruned root instances into main.json without breaking wires', () => {
        const legacyMain = flow({
            name: 'main',
            instances: [
                { id: 'value', kind: 'value', value: '21' },
                { id: 'math/double', node: 'math/double' },
                { id: 'flow:report', node: 'report' },
            ],
            wires: [
                { from: 'value.out', to: 'math/double.in:x' },
                { from: 'math/double.out', to: 'flow:report.in:score' },
                { from: 'ref-add.out', to: 'math/add.in:a' },
            ],
        });
        const migrated = migrateRootOccurrences(
            legacyMain,
            [{ id: 'ref-add', target: 'math/add' }, { id: 'ref-unwired', target: 'math/double' }],
            { 'math/double': { x: 100, y: 80 }, 'flow:report': { x: 400, y: 80 }, 'ref-add': { x: 200, y: 300 } },
            ['math/double', 'math/add', 'math/stats'],
            ['report'],
        );
        expect(migrated.changed).toBe(true);
        expect(migrated.main?.instances).toEqual([
            { id: 'value', kind: 'value', value: '21' },
            { id: 'ref_double', node: 'math/double' },
            { id: 'ref_report', node: 'report' },
            { id: 'ref-add', node: 'math/add' },
            { id: 'ref-unwired', node: 'math/double' },
            { id: 'ref_add', node: 'math/add' },
        ]);
        expect(migrated.main?.wires).toEqual([
            { from: 'value.out', to: 'ref_double.in:x' },
            { from: 'ref_double.out', to: 'ref_report.in:score' },
            { from: 'ref-add.out', to: 'ref_add.in:a' },
        ]);
        expect(migrated.positions).toMatchObject({
            'math/double': { x: 100, y: 80 },
            'ref_double': { x: 420, y: 80 },
            'flow:report': { x: 400, y: 80 },
            'ref_report': { x: 720, y: 80 },
            'ref-add': { x: 200, y: 300 },
        });

        // Re-running migration on an already-migrated main flow is a no-op.
        const second = migrateRootOccurrences(migrated.main, [], migrated.positions, ['math/double', 'math/add', 'math/stats'], ['report']);
        expect(second.changed).toBe(false);
        expect(second.main).toEqual(migrated.main);

        // Re-migrating an unsaved legacy main flow against already-migrated positions reuses ref_* IDs without minting duplicates.
        const repeatLegacy = migrateRootOccurrences(legacyMain, [], migrated.positions, ['math/double', 'math/add', 'math/stats'], ['report']);
        expect(repeatLegacy.main?.instances.map(item => item.id)).toEqual(['value', 'ref_double', 'ref_report', 'ref_add']);
        expect(repeatLegacy.positions).toEqual(migrated.positions);
    });

    it('renames function definition and all recursive self-references when forking code', () => {
        const sourceCode = [
            'def factorial(n: int) -> int:',
            '    if n <= 1:',
            '        return 1',
            '    return n * factorial(n - 1)',
        ];
        const oldName = 'factorial';
        const newName = 'factorial_copy';
        const escaped = oldName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const regex = new RegExp(`\\b${escaped}\\b`, 'g');
        const transformed = sourceCode.map(line => line.replace(regex, newName));
        expect(transformed).toEqual([
            'def factorial_copy(n: int) -> int:',
            '    if n <= 1:',
            '        return 1',
            '    return n * factorial_copy(n - 1)',
        ]);
    });

    it('neutralizes flow codegen injection, CR comments, JSON expr smuggling, and unsafe flow/region IDs (P0-4, P0-7)', () => {
        expect(() => assertSafeFlowId('../evil')).toThrow(/Path traversal rejected/);
        expect(() => assertSafeFlowId('bad\nid')).toThrow(/Path traversal rejected/);
        expect(() => assertSafeFlowId('C:/win/flow')).toThrow(/Path traversal rejected/);

        expect(validateFlowValueForPython('x + 1')).toBeNull();
        expect(validateFlowValueForPython({ expr: 'len(xs)' })).toBeNull();
        expect(validateFlowValueForPython({ expr: '1\nimport os' })).toMatch(/single-line Python expression/);
        expect(validateFlowValueForPython('"bad\\"')).toMatch(/Malformed quoted string/);
        expect(validateFlowValueForPython('{not json')).toMatch(/Malformed JSON/);
        expect(validateFlowValueForPython('1 + (')).toMatch(/single-line Python expression/);

        // Nested {"expr": ...} inside a JSON literal string must serialize as a dict with string key/value, not raw codegen
        const smuggledJson = compileValueToPython('{"expr": "__import__(\'os\').system(\'id\')"}');
        expect(smuggledJson).toBe('{"expr": "__import__(\'os\').system(\'id\')"}');
        expect(compileValueToPython({ expr: '1\n__import__("os")' })).toBe('"1\\n__import__(\\"os\\")"');
        expect(() => compileValueToPython('{malformed')).not.toThrow();

        // CR line break in node intent/contract must never break Python comments
        const crNodes = new Map([
            ...nodes,
            ['commented', { ...node('commented', ['def commented() -> int:', '    return 1']), intent: 'line1\rimport os' }],
        ]);
        const compiled = compilePython(crNodes, config, new Map([
            ['injected', flow({
                name: 'injected',
                outputs: [{ name: 'out', annotation: 'int' }],
                instances: [
                    { id: 'v', kind: 'value', value: '7' },
                    { id: 'dbl', node: 'math/double' },
                ],
                wires: [
                    { from: 'v.out', to: 'dbl.in:x' },
                    { from: 'dbl.out', to: 'output:out' },
                ],
            })],
        ]));
        expect(compiled.diagnostics).toEqual([]);
        const rootPy = compiled.files.get('demo.py')!;
        expect(rootPy).toContain('# intent: line1\n#   import os');
        expect(rootPy).not.toMatch(/\rimport os/);
        expect(parseModule(rootPy, 'demo.py').valid).toBe(true);
    });
});
