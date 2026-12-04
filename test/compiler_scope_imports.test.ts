import { describe, expect, it } from 'vitest';
import {
    compilePython,
    freeIdentifierNames,
    isHeaderOnlyClassFrame,
    libraryImport,
    nodeSignature,
} from '../vscode-extension/src/compile/python';
import { parseModule } from '../vscode-extension/src/python_adapter';
import { parseNode, type SlateConfig, type SlateNode } from '../vscode-extension/src/slate_folder';

function makeNode(
    name: string,
    code: string[],
    overrides: Partial<SlateNode> = {},
): SlateNode {
    return parseNode(JSON.stringify({
        slate: 3,
        name,
        intent: overrides.intent ?? `${name} intent`,
        contract: overrides.contract ?? `${name} contract`,
        code,
        ...overrides,
    }));
}

describe('freeIdentifierNames (Issue #61)', () => {
    it('excludes parameters, locals, loop/with/except/comprehension/nested bindings, attributes, and kwargs', () => {
        const source = `
def step(grid: GridType, /, read=DefaultRead, *args: ArgsType, save: bool = False, **kwargs: KwType) -> SaveModel:
    context: ContextType = build_context(grid)
    a, (b, *frozen) = unpack_pair()
    context.save = read
    arr[idx_var] = a
    for item_k, item_v in iter_items():
        pass
    with open_capture() as capture:
        pass
    try:
        risky()
    except DomainError as exc:
        handle(exc)
    comp_list = [c_x + c_y for c_x in outer_xs for c_y in make_ys(c_x) if keep_y(c_y)]
    comp_dict = {d_k: d_v for d_k, d_v in pairs}
    comp_set = {s_x for s_x in outer_set}
    comp_gen = (g_x for g_x in outer_gen)
    fn = lambda lam_p=default_lam: lam_p + free_in_lambda(lam_kw=1)
    def nested_helper():
        return late_local
    late_local = 1
    if (walrus_val := compute_walrus()):
        use_walrus(walrus_val)
    return invoke(grid=context, read=b, capture=capture, save=save, frozen=frozen, val=item_k + item_v)
`.trim();

        const free = freeIdentifierNames(source);
        expect([...free].sort()).toEqual([
            'ArgsType',
            'ContextType',
            'DefaultRead',
            'DomainError',
            'GridType',
            'KwType',
            'SaveModel',
            'arr',
            'bool',
            'build_context',
            'compute_walrus',
            'default_lam',
            'free_in_lambda',
            'handle',
            'idx_var',
            'invoke',
            'iter_items',
            'keep_y',
            'make_ys',
            'open_capture',
            'outer_gen',
            'outer_set',
            'outer_xs',
            'pairs',
            'risky',
            'unpack_pair',
            'use_walrus',
        ]);
        for (const local of [
            'step', 'grid', 'read', 'args', 'save', 'kwargs', 'context', 'a', 'b', 'frozen',
            'item_k', 'item_v', 'capture', 'exc', 'comp_list', 'c_x', 'c_y', 'comp_dict',
            'd_k', 'd_v', 'comp_set', 's_x', 'comp_gen', 'g_x', 'fn', 'lam_p', 'lam_kw',
            'nested_helper', 'late_local', 'walrus_val',
        ]) {
            expect(free.has(local), `expected "${local}" not to be free`).toBe(false);
        }
    });

    it('evaluates first comprehension iterable in enclosing scope and handles self-shadowing', () => {
        const free = freeIdentifierNames('def f():\n    return [x for x in x]');
        expect([...free]).toEqual(['x']);
    });

    it('skips function-local ImportStatement tokens and binds imported names locally', () => {
        const source = `
def run(payload):
    from mod_b import Helper as H
    import hawa.roughness as _r
    return H(payload, _r.compute())
`.trim();
        const free = freeIdentifierNames(source);
        expect([...free]).toEqual([]);
    });

    it('isolates class body attributes from methods inside the class', () => {
        const source = `
class Box:
    size = 10
    doubled = size * 2
    def area(self) -> Box:
        return size()
`.trim();
        const free = freeIdentifierNames(source);
        expect([...free]).toEqual(['size']);
    });

    it('evaluates class body field RHS and method decorators sequentially before binding class attributes (Greptile P1 #5)', () => {
        const fieldSource = `
class Box:
    scale: int = scale(2)
    doubled: int = scale * 2
`.trim();
        expect([...freeIdentifierNames(fieldSource)].sort()).toEqual(['int', 'scale']);

        const decoSource = `
class Box:
    @deco
    def deco(self) -> None:
        pass
`.trim();
        expect([...freeIdentifierNames(decoSource)]).toEqual(['deco']);

        const boundOrderSource = `
class Box:
    x: int = 1
    y: int = x
`.trim();
        expect([...freeIdentifierNames(boundOrderSource)]).toEqual(['int']);
    });
});

describe('compilePython scope-aware auto-imports and lazy imports (Issue #61)', () => {
    it('does not auto-import or warn on cycles for shadowed locals/params/kwargs while importing genuine annotations and calls', () => {
        const nodes = new Map<string, SlateNode>([
            ['ops/grid', makeNode('grid', ['def grid():', '    return 1'])],
            ['ops/read', makeNode('read', ['def read():', '    return 2'])],
            ['ops/capture', makeNode('capture', ['def capture():', '    return 3'])],
            ['ops/context', makeNode('context', ['def context():', '    return 4'])],
            ['ops/save', makeNode('save', ['def save():', '    return 5'])],
            ['ops/frozen', makeNode('frozen', ['def frozen():', '    return 6'])],
            ['models/SaveModel', makeNode('SaveModel', ['class SaveModel:', '    pass'], { kind: 'class' })],
            ['models/helper', makeNode('helper', ['def helper(**kw):', '    return kw'])],
            ['app/step', makeNode('step', [
                'def step(grid: int, save: bool = False) -> SaveModel:',
                '    context = grid + 1',
                '    for frozen in [context]:',
                '        read = frozen',
                '    with helper(grid=read, save=save) as capture:',
                '        vals = [x for x in [capture]]',
                '        def local_fn():',
                '            return vals',
                '        return local_fn()',
            ])],
        ]);

        // Also make ops/grid call app/step? No, even without it, verify app.py has NO imports from ops!
        const result = compilePython(nodes, { slate: 3, name: 'demo', language: 'python' });
        expect(result.diagnostics).toEqual([]);
        const appPy = result.files.get('app.py')!;
        expect(appPy).toContain('from models import SaveModel, helper');
        expect(appPy).not.toContain('from ops import');
        for (const [filePath, content] of result.files) {
            expect(parseModule(content, filePath).valid, filePath).toBe(true);
        }
    });

    it('avoids false circular imports when ops uses app/step and app/step only shadows ops names locally', () => {
        const nodes = new Map<string, SlateNode>([
            ['ops/grid', makeNode('grid', ['def grid(flag: bool):', '    if flag:', '        return step(1)', '    return 0'])],
            ['app/step', makeNode('step', [
                'def step(grid: int, read: int = 0) -> int:',
                '    save = grid + read',
                '    return dict(grid=save, context=1, capture=2, frozen=3)["grid"]',
            ])],
        ]);
        const result = compilePython(nodes, { slate: 3, name: 'demo', language: 'python' });
        expect(result.diagnostics).toEqual([]);
        expect(result.files.get('app.py')).not.toContain('from ops import');
        expect(result.files.get('ops.py')).toContain('from app import step');
    });

    it('does not hoist function-local lazy imports or emit an import cycle between mod_a and mod_b', () => {
        const nodes = new Map<string, SlateNode>([
            ['mod_a/entry', makeNode('entry', [
                'def entry(x: int) -> int:',
                '    from mod_b import Helper',
                '    return Helper(x)',
            ])],
            ['mod_b/Helper', makeNode('Helper', [
                'def Helper(x: int) -> int:',
                '    return x + 1',
            ])],
            ['mod_b/uses_a', makeNode('uses_a', [
                'def uses_a(x: int) -> int:',
                '    return entry(x)',
            ])],
        ]);

        const result = compilePython(nodes, { slate: 3, name: 'demo', language: 'python' });
        expect(result.diagnostics).toEqual([]);
        const modAPy = result.files.get('mod_a.py')!;
        expect(modAPy).not.toContain('from mod_b import Helper\n\n\n');
        expect(modAPy.indexOf('def entry(x: int) -> int:')).toBeLessThan(modAPy.indexOf('from mod_b import Helper'));
        expect(result.files.get('mod_b.py')).toContain('from mod_a import entry');
    });

    it('imports RHS class-field and decorator references before sequential class binding while keeping subsequent field refs local (Greptile P1 #5)', () => {
        const nodes = new Map<string, SlateNode>([
            ['ops/scale', makeNode('scale', ['def scale(n: int) -> int:', '    return n * 10'])],
            ['ops/deco', makeNode('deco', ['def deco(fn):', '    return fn'])],
            ['ops/x', makeNode('x', ['def x() -> int:', '    return 99'])],
            ['models/Box', makeNode('Box', [
                'class Box:',
                '    scale: int = scale(2)',
                '    doubled: int = scale * 2',
                '    @deco',
                '    def deco(self) -> None:',
                '        pass',
            ], { kind: 'class' })],
            ['models/LocalField', makeNode('LocalField', [
                'class LocalField:',
                '    x: int = 1',
                '    y: int = x',
            ], { kind: 'class' })],
        ]);

        const result = compilePython(nodes, { slate: 3, name: 'demo', language: 'python' });
        expect(result.diagnostics).toEqual([]);
        const modelsPy = result.files.get('models.py')!;
        expect(modelsPy).toContain('from ops import scale, deco');
        expect(modelsPy).not.toMatch(/from ops import.*\bx\b/);
    });
});

describe('libraryImport with outDir (Issue #61 / F-09)', () => {
    it('strips normalized outDir prefix when provided while preserving 1-arg behavior', () => {
        expect(libraryImport('lib:pkg/util.py:run')).toBe('from pkg.util import run');
        expect(libraryImport('lib:src/hawa/step.py:coordinator')).toBe('from src.hawa.step import coordinator');
        expect(libraryImport('lib:src/hawa/step.py:coordinator', 'src')).toBe('from hawa.step import coordinator');
        expect(libraryImport('lib:src/hawa/step.py:coordinator', './src/')).toBe('from hawa.step import coordinator');
        expect(libraryImport('lib:src\\hawa\\step.py:coordinator', 'src\\')).toBe('from hawa.step import coordinator');
        expect(libraryImport('lib:src/hawa/__init__.py:coordinator', 'src')).toBe('from hawa import coordinator');
        expect(libraryImport('lib:other/hawa/step.py:coordinator', 'src')).toBe('from other.hawa.step import coordinator');
        expect(libraryImport('lib:hawa/step.py:coordinator', '.')).toBe('from hawa.step import coordinator');
        expect(libraryImport('lib:hawa/step.py:coordinator', '')).toBe('from hawa.step import coordinator');
    });

    it('passes config.compile?.outDir into libraryImport during compilePython', () => {
        const nodes = new Map<string, SlateNode>([
            ['app/run', makeNode('run', [
                'def run(x: int) -> int:',
                '    return coordinator(x)',
            ], { uses: ['lib:src/hawa/step.py:coordinator'] })],
        ]);
        const library = new Map([
            ['lib:src/hawa/step.py:coordinator', {
                name: 'coordinator',
                params: [{ name: 'x', annotation: 'int', default: null, kind: 'positional' as const }],
                returns: 'int',
            }],
        ]);
        const config: SlateConfig = {
            slate: 3,
            name: 'demo',
            language: 'python',
            compile: { outDir: 'src' },
        };
        const result = compilePython(nodes, config, new Map(), library);
        expect(result.diagnostics).toEqual([]);
        expect(result.files.get('app.py')).toContain('from hawa.step import coordinator');
        expect(result.files.get('app.py')).not.toContain('from src.hawa.step');
    });
});

describe('minimal class frame nodes (Issue #64 / F-55)', () => {
    it('identifies header-only class frames accurately', () => {
        expect(isHeaderOnlyClassFrame(makeNode('Foo', ['class Foo:'], { kind: 'class' }))).toBe(true);
        expect(isHeaderOnlyClassFrame(makeNode('Foo', ['@dataclass', 'class Foo(Base):  # header'], { kind: 'class' }))).toBe(true);
        expect(isHeaderOnlyClassFrame(makeNode('Foo', ['class Foo:', '    pass'], { kind: 'class' }))).toBe(false);
        expect(isHeaderOnlyClassFrame(makeNode('Foo', ['class Foo:', '    x: int = 1'], { kind: 'class' }))).toBe(false);
        expect(isHeaderOnlyClassFrame(makeNode('Foo', ['class Foo'], { kind: 'class' }))).toBe(false);
        expect(isHeaderOnlyClassFrame(makeNode('Foo', ['class Foo:']))).toBe(false);
    });

    it('derives nodeSignature for a header-only class frame', () => {
        const cls = makeNode('Foo', ['class Foo:'], { kind: 'class' });
        expect(nodeSignature(cls)).toEqual({
            name: 'Foo',
            params: [],
            returns: 'Foo',
        });
    });

    it('compiles a standalone minimal class Foo: frame by emitting pass', () => {
        const nodes = new Map<string, SlateNode>([
            ['models/Base', makeNode('Base', ['class Base:', '    pass'], { kind: 'class' })],
            ['app/Foo', makeNode('Foo', ['class Foo(Base):'], { kind: 'class' })],
        ]);
        const result = compilePython(
            nodes,
            { slate: 3, name: 'demo', language: 'python' },
            new Map(),
            new Map(),
            { checkJpl60: true },
        );
        expect(result.diagnostics).toEqual([]);
        const appPy = result.files.get('app.py')!;
        expect(appPy).toContain('from models import Base');
        expect(appPy).toContain('class Foo(Base):\n    pass');
        expect(parseModule(appPy, 'app.py').valid).toBe(true);
    });

    it('compiles a minimal class Foo: frame with owned methods without emitting an extra pass', () => {
        const nodes = new Map<string, SlateNode>([
            ['app/Foo', makeNode('Foo', ['class Foo:'], { kind: 'class' })],
            ['app/Foo_init', makeNode('__init__', [
                'def __init__(self, value: int) -> None:',
                '    self.value = value',
            ], { classOwner: 'app/Foo' })],
        ]);
        const result = compilePython(
            nodes,
            { slate: 3, name: 'demo', language: 'python' },
            new Map(),
            new Map(),
            { checkJpl60: true },
        );
        expect(result.diagnostics).toEqual([]);
        const appPy = result.files.get('app.py')!;
        expect(appPy).toContain('class Foo:\n\n    # slate: nodes/app/Foo_init');
        expect(appPy).not.toContain('class Foo:\n    pass');
        expect(parseModule(appPy, 'app.py').valid).toBe(true);
    });
});
