import { describe, expect, it } from 'vitest';

import { compilePython } from '../vscode-extension/src/compile/python';
import { portPythonProject } from '../vscode-extension/src/port/python_importer';
import { indexNode, parseNode, pathForNodeId, serializeNode, type SlateNode } from '../vscode-extension/src/slate_folder';

const config = { slate: 3 as const, name: 'demo', language: 'python' };

const project = new Map([
    ['shapes/geometry.py', [
        'import math, os',
        'from typing import Dict, List as L',
        'from shapes.util import clamp, LIMIT, helper as h',
        '',
        '# Cache of computed areas.',
        'CACHE: Dict[str, float] = {}',
        '',
        'def area(r: float) -> float:',
        '    global CACHE',
        '    return clamp(math.pi * r * r, 0, LIMIT)',
        '',
        '@decorate',
        'def areas(rs: L[float]) -> L[float]:',
        '    return [area(r) for r in rs]',
        '',
        'TABLE = {"area": area}',
        'if __name__ == "__main__":',
        '    print(areas([1.0]))',
        '',
    ].join('\n')],
    ['shapes/util.py', [
        'from os.path import *',
        'LIMIT = 100',
        'def clamp(value, lower, upper):',
        '    return max(lower, min(value, upper))',
        'def helper():',
        '    return 1',
        'if True:',
        '    def hidden():',
        '        pass',
        'def clamp(value, lower, upper):',
        '    return min(upper, max(value, lower))',
        '',
    ].join('\n')],
    ['broken.py', 'def nope(:\n'],
    ['README.md', '# not python'],
]);

function node(fields: Partial<SlateNode> & { code: string[] }): SlateNode {
    return { name: 'x', intent: '', contract: '', context: [], examples: [], locked: false, imports: [], uses: [], extra: {}, ...fields };
}

describe('Python importer', () => {
    const { nodes, report } = portPythonProject(project);

    it('splits definitions into nodes and module statements into a prelude and an epilogue', () => {
        expect([...nodes.keys()].sort()).toEqual([
            'shapes/geometry/_epilogue', 'shapes/geometry/_prelude', 'shapes/geometry/area', 'shapes/geometry/areas',
            'shapes/util/_prelude', 'shapes/util/clamp', 'shapes/util/helper',
        ]);
        expect(nodes.get('shapes/geometry/_prelude')!.code).toEqual(['# Cache of computed areas.', 'CACHE: Dict[str, float] = {}']);
        // The first statement that needs a definition starts the epilogue, and everything after stays with it.
        expect(nodes.get('shapes/geometry/_epilogue')!.code).toEqual(['TABLE = {"area": area}', 'if __name__ == "__main__":', '    print(areas([1.0]))']);
        expect(nodes.get('shapes/geometry/areas')!.code[0]).toBe('@decorate');
        expect(nodes.get('shapes/util/clamp')!.code[1]).toContain('min(upper');
        expect(report).toMatchObject({ modules: ['shapes/geometry.py', 'shapes/util.py'], nodes: 4, preludes: 2, epilogues: 1 });
    });

    it('gives each node only the imports it uses and turns ported names into uses', () => {
        const area = nodes.get('shapes/geometry/area')!;
        expect(area.imports).toEqual(['import math']);
        expect(area.uses).toEqual(['shapes/geometry/_prelude', 'shapes/util/_prelude', 'shapes/util/clamp']);
        const areas = nodes.get('shapes/geometry/areas')!;
        expect(areas.imports).toEqual(['from typing import List as L']);
        expect(areas.uses).toEqual(['shapes/geometry/area']);
        expect(nodes.get('shapes/geometry/_prelude')!.imports).toEqual(['from typing import Dict']);
        expect(nodes.get('shapes/geometry/_epilogue')!.uses).toEqual(['shapes/geometry/area', 'shapes/geometry/areas']);
        expect(nodes.get('shapes/util/helper')!.imports).toEqual(['from os.path import *']);
    });

    it('reports what it could not split cleanly', () => {
        const text = report.warnings.join('\n');
        expect(text).toContain('broken.py: could not be parsed');
        expect(text).toContain('aliased import "from shapes.util import helper as h"');
        expect(text).toContain('shapes/geometry/area uses global CACHE');
        expect(text).toContain('conditional definition hidden stays in the prelude');
        expect(text).toContain('clamp is defined more than once');
        expect(text).toContain('star import copied to every node');
    });

    it('writes node files that load as clean nodes', () => {
        for (const [nodeId, value] of nodes) {
            const { document } = indexNode(pathForNodeId(nodeId), serializeNode(value), 'python', null);
            expect(document.diagnostics, nodeId).toEqual([]);
            expect(document.nodeKind).toBe(value.kind);
        }
    });
});

describe('Python compile', () => {
    it('compiles a ported project back to modules with merged imports and node stamps', () => {
        const { nodes } = portPythonProject(new Map([
            ['ops.py', 'from typing import Dict\nOPS: Dict[str, object] = {}\ndef add(a, b):\n    return a + b\n'],
            ['app.py', [
                'from typing import Dict, List',
                'from ops import OPS, add',
                'from ops import add',
                'def run(xs: List[int]) -> int:',
                '    OPS["+"] = add',
                '    return add(*xs)',
                'def table() -> Dict[str, int]:',
                '    return {"run": run([1, 2])}',
                'if __name__ == "__main__":',
                '    print(table())',
            ].join('\n')],
        ]));
        const run = nodes.get('app/run')!;
        run.intent = 'Add numbers';
        run.contract = 'Registers +\nfirst';
        const result = compilePython(new Map([...nodes].map(([id, value]) => [id, parseNode(serializeNode(value))])), config);
        expect(result.diagnostics).toEqual([]);
        expect([...result.files.keys()]).toEqual(['app.py', 'ops.py']);
        expect(result.files.get('app.py')).toBe([
            '# Generated by Slate from slate/nodes/app/; edit the node files, not this file.',
            '',
            'from typing import List, Dict',
            'from ops import OPS, add',
            '',
            '',
            '# slate: nodes/app/run',
            '# intent: Add numbers',
            '# contract: Registers +',
            '#   first',
            'def run(xs: List[int]) -> int:',
            '    OPS["+"] = add',
            '    return add(*xs)',
            '',
            '',
            '# slate: nodes/app/table',
            'def table() -> Dict[str, int]:',
            '    return {"run": run([1, 2])}',
            '',
            '',
            '# slate: nodes/app/_epilogue',
            'if __name__ == "__main__":',
            '    print(table())',
            '',
        ].join('\n'));
        expect(result.files.get('ops.py')).toContain('from typing import Dict\n\n\n# slate: nodes/ops/_prelude\nOPS: Dict[str, object] = {}\n\n\n# slate: nodes/ops/add\n');
    });

    it('lays out packages, root nodes, and resolves bare names to a unique node elsewhere', () => {
        const result = compilePython(new Map([
            ['clamp', node({ name: 'clamp', code: ['def clamp(v):', '    return v'] })],
            ['pkg/base', node({ name: 'base', code: ['def base():', '    return clamp(1)'] })],
            ['pkg/deep/leaf', node({ name: 'leaf', imports: ['import os.path', 'import os'], code: ['def leaf():', '    return base(), os.sep'] })],
        ]), config);
        expect(result.diagnostics).toEqual([]);
        expect([...result.files.keys()]).toEqual(['demo.py', 'pkg/__init__.py', 'pkg/deep.py']);
        expect(result.files.get('pkg/__init__.py')).toContain('from demo import clamp\n');
        expect(result.files.get('pkg/deep.py')).toContain('import os.path\nimport os\nfrom pkg import base\n');
    });

    it('diagnoses name collisions, ambiguous names, missing uses, and import cycles', () => {
        const result = compilePython(new Map([
            ['a/floor', node({ name: 'floor', code: ['def floor(x):', '    return x'] })],
            ['a/user', node({ name: 'user', imports: ['from math import floor'], uses: ['b/ping'], code: ['def user():', '    return floor(1.5) + ping()'] })],
            ['b/ping', node({ name: 'ping', code: ['def ping():', '    return user()'] })],
            ['c/ping', node({ name: 'ping', code: ['def ping():', '    return 0'] })],
            ['c/caller', node({ name: 'caller', uses: ['gone/node', 'b/ping'], code: ['def caller():', '    return ping()'] })],
            ['e/amb', node({ name: 'amb', code: ['def amb():', '    return ping()'] })],
            ['d/bad', node({ name: 'bad', code: ['def bad(:'] })],
        ]), config);
        const messages = result.diagnostics.map(item => `${item.severity}: ${item.message}`).join('\n');
        expect(messages).toContain('error: a.py: name collision on "floor" (node a/floor vs "from math import floor"');
        expect(messages).toContain('error: e/amb: "ping" matches b/ping, c/ping');
        expect(messages).toContain('error: c/caller uses gone/node, which does not exist');
        expect(messages).toContain('error: d/bad: code is not valid Python');
        expect(messages).toContain('warning: Import cycle: a.py → b.py → a.py');
        // c/caller names c/ping locally, so `uses: b/ping` must not import a second ping.
        expect(messages).toContain('c.py: name collision on "ping" (node c/ping vs "from b import ping"');
    });
});

it('preserves unresolved exports and star imports from a ported module with explicit warnings', () => {
    const result = portPythonProject(new Map([
        ['util.py', 'def useful():\n    return 1\n'],
        ['consumer.py', 'from util import *\nfrom util import missing\ndef consume():\n    return useful() + missing\n'],
    ]));
    expect(result.nodes.get('consumer/consume')?.imports).toEqual(['from util import *', 'from util import missing']);
    expect(result.report.warnings).toEqual(expect.arrayContaining([
        'consumer.py: star import from ported module util kept as is.',
        'consumer.py: "from util import missing" names something in util.py that is not a node; kept as is.',
        'consumer.py: star import copied to every node in the module.',
    ]));
});

it('ports decorated classes, blank-separated preludes, trailing comments, multi-dot relative imports, and shadowed prelude bindings', () => {
    const ported = portPythonProject(new Map([
        ['pkg/ops.py', 'def add(a, b):\n    return a + b\n'],
        ['pkg/sub/mod.py', [
            'from ..ops import add',
            'A = 1',
            '',
            'B = 2',
            'Box = None',
            '@dec',
            'class Box:',
            '    def calc(self):',
            '        return add(A, B)',
            '# trailing module comment',
            '',
        ].join('\n')],
    ]));
    expect(ported.nodes.get('pkg/sub/mod/_prelude')?.code).toEqual(['A = 1', '', 'B = 2', 'Box = None', '# trailing module comment']);
    expect(ported.nodes.get('pkg/sub/mod/Box')).toMatchObject({ kind: 'class', uses: [], code: ['@dec', 'class Box:', '    pass'] });
    expect(ported.nodes.get('pkg/sub/mod/Box/calc')).toMatchObject({ classOwner: 'pkg/sub/mod/Box', uses: ['pkg/ops/add', 'pkg/sub/mod/_prelude'] });
    expect(ported.report.warnings).toContain('pkg/sub/mod/Box: the prelude also binds Box.');

    const legacyPorted = portPythonProject(new Map([
        ['pkg/ops.py', 'def add(a, b):\n    return a + b\n'],
        ['pkg/sub/mod.py', 'from ..ops import add\n@dec\nclass Box:\n    def calc(self):\n        return add(1, 2)\n'],
    ]), { splitClasses: false });
    expect(legacyPorted.nodes.get('pkg/sub/mod/Box')?.kind).toBeUndefined();
    expect(legacyPorted.nodes.get('pkg/sub/mod/Box')?.uses).toEqual(['pkg/ops/add']);
});

it('covers flow edge cases, root module folder collisions, invalid/star imports, and uncompiled/library uses', () => {
    const collision = compilePython(new Map([
        ['root_fn', node({ name: 'root_fn', code: ['def root_fn() -> int:', '    return 1'] })],
        ['demo/sub', node({ name: 'sub', code: ['def sub() -> int:', '    return 2'] })],
    ]), config);
    expect(collision.diagnostics.map(item => item.message)).toContain('Folder demo/ collides with the module for root-level nodes (demo.py).');

    const result = compilePython(
        new Map([
            ['root_fn', node({ name: 'root_fn', imports: ['import os', 'from typing import Any', 'from math import *', 'not an import'], uses: ['lib:vendor/mod.py:unused_fn', 'd/bad', 'b/_epilogue', 'b/unused'], code: ['def root_fn(x: Any) -> int:', '    return 1'] })],
            ['root_fn2', node({ name: 'root_fn2', imports: ['import os', 'from typing import Any'], code: ['def root_fn2(x: Any) -> int:', '    return root_fn(x)'] })],
            ['pkg/sub', node({ name: 'sub', code: ['def sub(a: int = 1, b: int = 2, /) -> int:', '    return a + b'] })],
            ['b/_epilogue', node({ name: '_epilogue', kind: 'epilogue', code: ['DONE = True'] })],
            ['b/unused', node({ name: 'unused', code: ['def unused() -> int:', '    return 0'] })],
            ['d/bad', node({ name: 'bad', code: ['def bad(:'] })],
        ]),
        config,
        new Map([
            ['main', { name: 'main', inputs: [], outputs: [], instances: [], wires: [], extra: {} }],
            ['side_effect', {
                name: 'side_effect',
                inputs: [],
                outputs: [],
                instances: [{ id: 'v', kind: 'value', node: 'missing_target' }],
                wires: [],
                extra: {},
            }],
            ['caller_flow', {
                name: 'caller_flow',
                inputs: [],
                outputs: [{ name: 'out', annotation: null }],
                instances: [
                    { id: 'se', node: 'side_effect' },
                    { id: 'v', kind: 'value' },
                ],
                wires: [{ from: 'v.out', to: 'output:out' }],
                extra: {},
            }],
            ['pair_flow', {
                name: 'pair_flow',
                inputs: [],
                outputs: [{ name: 'first', annotation: 'int' }, { name: 'second', annotation: 'str' }],
                instances: [
                    { id: 'v1', kind: 'value', value: '1' },
                    { id: 'v2', kind: 'value', value: '"ok"' },
                ],
                wires: [
                    { from: 'v1.out', to: 'output:first' },
                    { from: 'v2.out', to: 'output:second' },
                ],
                extra: {},
            }],
            ['bad_flow', {
                name: 'bad_flow',
                inputs: [],
                outputs: [],
                instances: [
                    { id: 'v', kind: 'value', value: '1' },
                    { id: 's', node: 'pkg/sub' },
                ],
                wires: [
                    { from: 'v.out', to: 'v.in:x' },
                    { from: 'v.out', to: 's.in:b' },
                ],
                extra: {},
            }],
        ]),
    );
    const messages = result.diagnostics.map(item => `${item.severity}: ${item.message}`).join('\n');
    expect(messages).toContain('root_fn: "not an import" is not an import.');
    expect(messages).toContain('root_fn uses lib:vendor/mod.py:unused_fn, which is not in the library.');
    expect(messages).toContain('root_fn uses d/bad, which did not compile.');
    expect(messages).toContain('flows/bad_flow: wire v.out → v.in:x has an unknown endpoint.');
    expect(messages).toContain('flows/bad_flow: s.in:b is positional-only after an unwired one.');
    expect(result.files.get('demo.py')).toContain('def caller_flow():\n    side_effect()\n    v_v = None\n    return v_v');
    expect(result.files.get('demo.py')).toContain('class PairFlowResult(NamedTuple):\n    first: int\n    second: str\n\n\ndef pair_flow() -> PairFlowResult:\n    v_v1 = 1\n    v_v2 = "ok"\n    return PairFlowResult(first=v_v1, second=v_v2)');
});

it('ports and deterministically compiles class frames + owned methods without method-name collisions', () => {
    const ported = portPythonProject(new Map([
        ['math_ops.py', 'def scale(x: int, k: int) -> int:\n    return x * k\n'],
        ['layers.py', [
            'import math',
            'from math_ops import scale',
            '',
            'class Encoder:',
            '    width: int = 4',
            '',
            '    def __init__(self, gain: int) -> None:',
            '        self.gain = gain',
            '',
            '    def forward(self, x: int) -> int:',
            '        return int(math.floor(scale(x, self.gain)))',
            '',
            'class Decoder:',
            '    def forward(self, x: int) -> int:',
            '        return x + 1',
            '',
            'class PropBox:',
            '    @property',
            '    def size(self) -> int:',
            '        return 1',
            '    @size.setter',
            '    def size(self, v: int) -> None:',
            '        pass',
        ].join('\n')],
    ]));

    expect(ported.nodes.get('layers/Encoder')?.kind).toBe('class');
    expect(ported.nodes.get('layers/Encoder/__init__')?.classOwner).toBe('layers/Encoder');
    expect(ported.nodes.get('layers/Encoder/forward')).toMatchObject({
        classOwner: 'layers/Encoder',
        imports: ['import math'],
        uses: ['math_ops/scale'],
    });
    expect(ported.nodes.get('layers/Decoder/forward')?.classOwner).toBe('layers/Decoder');
    // PropBox has duplicate method name `size` (getter + setter) so importer falls back to monolithic losslessly
    expect(ported.nodes.get('layers/PropBox')?.kind).toBeUndefined();
    expect(ported.report.warnings.some(w => w.includes('PropBox kept monolithic'))).toBe(true);

    const compiled = compilePython(
        new Map([...ported.nodes].map(([id, n]) => [id, parseNode(serializeNode(n))])),
        config,
        new Map([
            ['make_enc', {
                name: 'make_enc',
                inputs: [{ name: 'gain', annotation: 'int' }],
                outputs: [{ name: 'out', annotation: 'Encoder' }],
                instances: [{ id: 'enc', node: 'layers/Encoder' }],
                wires: [
                    { from: 'input:gain', to: 'enc.in:gain' },
                    { from: 'enc.out', to: 'output:out' },
                ],
                extra: {},
            }],
        ]),
    );
    expect(compiled.diagnostics).toEqual([]);
    expect([...compiled.files.keys()]).toEqual(['demo.py', 'layers.py', 'math_ops.py']);
    const layersOut = compiled.files.get('layers.py')!;
    expect(layersOut).toContain('import math\nfrom math_ops import scale');
    expect(layersOut).toContain('# slate: nodes/layers/Encoder\nclass Encoder:\n    width: int = 4');
    expect(layersOut).toContain('    # slate: nodes/layers/Encoder/__init__\n    def __init__(self, gain: int) -> None:');
    expect(layersOut).toContain('    # slate: nodes/layers/Encoder/forward\n    def forward(self, x: int) -> int:');
    expect(layersOut).toContain('# slate: nodes/layers/Decoder\nclass Decoder:\n\n    # slate: nodes/layers/Decoder/forward\n    def forward(self, x: int) -> int:');
    // Encoder had pass stripped cleanly when methods exist; Decoder had placeholder pass stripped cleanly
    expect(layersOut).not.toContain('class Decoder:\n    pass');
    // Constructor flow resolved parameters from owned __init__
    expect(compiled.files.get('demo.py')).toContain('from layers import Encoder');
    expect(compiled.files.get('demo.py')).toContain('Encoder(gain=gain)');
});

it('diagnoses orphan classOwner and duplicate owned method names in compilePython', () => {
    const diagResult = compilePython(new Map([
        ['pkg/Frame', node({ name: 'Frame', kind: 'class', code: ['class Frame:', '    pass'] })],
        ['pkg/Frame/m1', node({ name: 'run', classOwner: 'pkg/Frame', code: ['def run(self) -> int:', '    return 1'] })],
        ['pkg/Frame/m2', node({ name: 'run', classOwner: 'pkg/Frame', code: ['def run(self) -> int:', '    return 2'] })],
        ['pkg/Orphan', node({ name: 'orphan', classOwner: 'pkg/MissingFrame', code: ['def orphan(self) -> None:', '    pass'] })],
    ]), config);
    const msgText = diagResult.diagnostics.map(d => d.message).join('\n');
    expect(msgText).toContain('duplicate method "run" on class Frame');
    expect(msgText).toContain('pkg/Orphan: classOwner "pkg/MissingFrame" does not exist or is not a class frame');
});

it('keeps classes with post-method statements monolithic so alias = method preserves statement order', () => {
    const ported = portPythonProject(new Map([
        ['runner.py', [
            'class Runner:',
            '    def run(self) -> int:',
            '        return 7',
            '    alias = run',
        ].join('\n')],
    ]), { splitClasses: true });

    const runnerNode = ported.nodes.get('runner/Runner');
    expect(runnerNode).toBeDefined();
    expect(runnerNode?.kind).toBeUndefined();
    expect(ported.nodes.has('runner/Runner/run')).toBe(false);
    expect(ported.report.warnings.some(w => w.includes('Runner kept monolithic') && w.includes('after a method definition'))).toBe(true);

    const compiled = compilePython(
        new Map([...ported.nodes].map(([id, n]) => [id, parseNode(serializeNode(n))])),
        config,
    );
    expect(compiled.diagnostics).toEqual([]);
    const runnerOut = compiled.files.get('runner.py')!;
    expect(runnerOut.indexOf('def run(self)')).toBeLessThan(runnerOut.indexOf('alias = run'));
});
