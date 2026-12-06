import { describe, expect, it } from 'vitest';

import {
    compileTypeScript,
    flowToTsNode,
    tsFreeIdentifierNames,
    tsLibraryImport,
} from '../vscode-extension/src/compile/ts';
import type { CallableSignature } from '../vscode-extension/src/flow';
import type { SlateFlow } from '../vscode-extension/src/harness_protocol';
import { parseNode, type SlateConfig, type SlateNode } from '../vscode-extension/src/slate_folder';
import { parseTsModule } from '../vscode-extension/src/ts_adapter';

function makeNode(
    name: string,
    code: string[],
    overrides: Partial<SlateNode> = {},
): SlateNode {
    const { extra, ...rest } = overrides;
    return parseNode(JSON.stringify({
        slate: 3,
        name,
        language: overrides.language ?? 'typescript',
        intent: overrides.intent ?? `${name} intent`,
        contract: overrides.contract ?? `${name} contract`,
        code,
        ...rest,
        ...(extra ?? {}),
    }));
}

describe('tsFreeIdentifierNames (Issue #61 TS parity)', () => {
    it('excludes locals, params, destructuring targets, loops, catch, object keys, property accesses, JSX attrs, intrinsic tags, type params, named tuples, labels, and nested decls', () => {
        const source = [
            'import { importedFn } from "./local";',
            'export function step<SaveT, CfgT extends BaseConstraint<SaveT>>(',
            '    save: SaveCfg = defaultSave,',
            '    { renamed: localRead = defaultRead, [computedDestructKey]: destructOut }: PairCfg = defaultPair,',
            '): [save: number, result: OutType] {',
            '    const objLit = { save: 1, nested(save: number) { return save; } };',
            '    const propRead = objLit.save;',
            '    let blockVal = importedFn(save, localRead, destructOut, propRead);',
            '    for (let i = 0; i < 3; i++) {',
            '        blockVal += i;',
            '    }',
            '    for (const { save: itemLocal = defaultItem } of iterItems()) {',
            '        blockVal += itemLocal;',
            '    }',
            '    save: for (const k in sourceMap) {',
            '        if (k === "skip") continue save;',
            '        break save;',
            '    }',
            '    try {',
            '        risky();',
            '    } catch (err) {',
            '        handleErr(err);',
            '    }',
            '    if (flag) {',
            '        var hoistedVar = 10;',
            '        const blockOnly = 20;',
            '    }',
            '    const useHoisted = hoistedVar + blockOnly;',
            '    function nestedFn() { return lateConst; }',
            '    const saveArrow = () => 1;',
            '    const lateConst = 42;',
            '    return [useHoisted + nestedFn() + saveArrow(), makeOut()];',
            '}',
        ].join('\n');

        const free = tsFreeIdentifierNames(source, 'step.ts');
        expect([...free].sort()).toEqual([
            'BaseConstraint',
            'OutType',
            'PairCfg',
            'SaveCfg',
            'blockOnly',
            'computedDestructKey',
            'defaultItem',
            'defaultPair',
            'defaultRead',
            'defaultSave',
            'flag',
            'handleErr',
            'iterItems',
            'makeOut',
            'risky',
            'sourceMap',
        ]);

        for (const boundOrSkipped of [
            'step', 'importedFn', 'SaveT', 'CfgT', 'save', 'renamed', 'localRead',
            'destructOut', 'objLit', 'nested', 'propRead', 'blockVal', 'i', 'itemLocal',
            'k', 'err', 'hoistedVar', 'useHoisted', 'nestedFn', 'saveArrow', 'lateConst',
        ]) {
            expect(free.has(boundOrSkipped), `expected "${boundOrSkipped}" not to be free`).toBe(false);
        }
    });

    it('handles TSX intrinsic tags vs uppercase components and JSX attribute names', () => {
        const tsx = [
            'export function Panel(props: PanelProps): JSX.Element {',
            '    return (',
            '        <div save={1} data-tag={getTag()}>',
            '            <span className="ok">{props.label}</span>',
            '            <SaveBadge count={2} />',
            '            <UI.StatusDot active={true} />',
            '        </div>',
            '    );',
            '}',
        ].join('\n');

        const free = tsFreeIdentifierNames(tsx, 'Panel.tsx');
        expect([...free].sort()).toEqual(['JSX', 'PanelProps', 'SaveBadge', 'UI', 'getTag']);
        expect(free.has('div')).toBe(false);
        expect(free.has('span')).toBe(false);
        expect(free.has('save')).toBe(false);
        expect(free.has('className')).toBe(false);
        expect(free.has('StatusDot')).toBe(false);
    });

    it('handles shorthand properties, computed keys, typeof, qualified types, classes, infer/mapped types, and export default', () => {
        const source = [
            'export class Box<T> extends BaseBox<T> implements Serializable {',
            '    label: T;',
            '    [computedPropKey] = initProp;',
            '    compute(item: ItemCfg): number {',
            '        const shorthand = { save };',
            '        const computedObj = { [computedObjKey]: 1 };',
            '        type TSave = typeof saveRef;',
            '        type TQualified = typeof nsRef.memberFn;',
            '        type TUnpack<U> = U extends Array<infer Elem> ? Elem : never;',
            '        type TMap<M> = { [K in keyof M]: M[K] };',
            '        const fnExpr = function innerName(p: ParamType) { return innerName(p); };',
            '        return shorthand.save + computedObj[computedObjKey] + fnExpr(item);',
            '    }',
            '}',
            'export default defaultTarget;',
        ].join('\n');

        const free = tsFreeIdentifierNames(source, 'Box.ts');
        expect([...free].sort()).toEqual([
            'Array',
            'BaseBox',
            'ItemCfg',
            'ParamType',
            'Serializable',
            'computedObjKey',
            'computedPropKey',
            'defaultTarget',
            'initProp',
            'nsRef',
            'save',
            'saveRef',
        ]);
        expect(free.has('Box')).toBe(false);
        expect(free.has('T')).toBe(false);
        expect(free.has('Elem')).toBe(false);
        expect(free.has('K')).toBe(false);
        expect(free.has('innerName')).toBe(false);
        expect(free.has('memberFn')).toBe(false);
        expect(free.has('default')).toBe(false);
    });

    it('handles inline imports, import equals, re-exports, and switch CaseBlock scoping', () => {
        const source = [
            'import helper = require("./helper");',
            'export { ignoredReexport } from "./other";',
            'export function run(kind: number): number {',
            '    import { save } from "./ops";',
            '    switch (kind) {',
            '        case 1:',
            '            const localA = save();',
            '            return localA + helper(1);',
            '        default:',
            '            return 0;',
            '    }',
            '}',
        ].join('\n');

        const free = tsFreeIdentifierNames(source, 'run.ts');
        expect([...free]).toEqual([]);
    });

    it('distinguishes parameter type annotations from parameter scope and default initializers', () => {
        const source = [
            'export function f(save: SaveCfg = defaultSave): number {',
            '    return save ? 1 : 0;',
            '}',
        ].join('\n');
        const free = tsFreeIdentifierNames(source, 'f.ts');
        expect([...free].sort()).toEqual(['SaveCfg', 'defaultSave']);
        expect(free.has('save')).toBe(false);
    });

    it('separates type-level and value-level lexical namespaces (Greptile P1 #4)', () => {
        const source = [
            'import type { TypeOnly } from "./types";',
            'import { type ElemTypeOnly, bothValAndType } from "./mixed";',
            'function Foo(): number { return 1; }',
            'type save = number;',
            'interface IfaceVal { id: number; }',
            'type fn = (x: Foo) => typeof save;',
            'function id<T>(x: T): T { return x; }',
            'export function use(): number {',
            '    return TypeOnly() + ElemTypeOnly() + bothValAndType() + IfaceVal(1);',
            '}',
            'export type UseMixed = typeof bothValAndType | bothValAndType;',
            'export type IdCheck<X> = ReturnType<typeof id<X>>;',
        ].join('\n');
        const free = tsFreeIdentifierNames(source, 'ns.ts');
        expect([...free].sort()).toEqual([
            'ElemTypeOnly',
            'Foo',
            'IfaceVal',
            'ReturnType',
            'TypeOnly',
            'save',
        ]);
        expect(free.has('T')).toBe(false);
        expect(free.has('X')).toBe(false);
        expect(free.has('bothValAndType')).toBe(false);
    });
});

describe('compileTypeScript scope-aware auto-imports (Issue #61 TS parity)', () => {
    it('does not pull cross-module save imports or emit circular import warnings for shadowed/syntactic save occurrences', () => {
        const nodes = new Map<string, SlateNode>([
            [
                'ops/save',
                makeNode('save', [
                    'export function save(x: number): number {',
                    '    return step(x) + 1;',
                    '}',
                ]),
            ],
            [
                'app/step',
                makeNode('step', [
                    'export function step<save>(val: number, localArg = 1): number {',
                    '    const obj = { save: 1 };',
                    '    const readProp = obj.save;',
                    '    for (let save = 0; save < 1; save++) {',
                    '        void save;',
                    '    }',
                    '    for (const { save: mapped = 2 } of [{ save: 3 }]) {',
                    '        void mapped;',
                    '    }',
                    '    try {',
                    '        throw new Error("x");',
                    '    } catch (save) {',
                    '        void save;',
                    '    }',
                    '    function saveInner() {',
                    '        const save = () => 1;',
                    '        return save();',
                    '    }',
                    '    type TupleLabel = [save: number];',
                    '    const t: TupleLabel = [readProp + localArg + saveInner()];',
                    '    return val + t[0];',
                    '}',
                ]),
            ],
            [
                'app/panel',
                makeNode('panel', [
                    'export function panel(): JSX.Element {',
                    '    function save() { return 1; }',
                    '    return <div save={save()} />;',
                    '}',
                ], { extra: { extension: '.tsx' } }),
            ],
        ]);

        const result = compileTypeScript(nodes, { slate: 3, name: 'demo', language: 'typescript' });
        expect(result.diagnostics).toEqual([]);
        expect(result.files.get('app.tsx')).not.toContain('from "./ops"');
        expect(result.files.get('ops.ts')).toContain('import { step } from "./app";');
    });

    it('imports genuine free calls, shorthand properties, type references, typeof, computed keys, and uppercase JSX components (including default exports)', () => {
        const nodes = new Map<string, SlateNode>([
            [
                'shared/save',
                makeNode('save', ['export function save(x: number): number { return x + 1; }']),
            ],
            [
                'shared/SaveCfg',
                makeNode('SaveCfg', ['export interface SaveCfg { enabled: boolean; }']),
            ],
            [
                'shared/keyName',
                makeNode('keyName', ['export const keyName = "k";']),
            ],
            [
                'ui/SaveBadge',
                makeNode(
                    'SaveBadge',
                    ['export default function SaveBadge(props: { count: number }): JSX.Element { return <span>{props.count}</span>; }'],
                    { extra: { extension: '.tsx', defaultExport: true } },
                ),
            ],
            [
                'app/feature',
                makeNode(
                    'feature',
                    [
                        'export function feature(cfg: SaveCfg): JSX.Element {',
                        '    const val = save(1);',
                        '    const box = { save };',
                        '    const dyn = { [keyName]: val };',
                        '    type FnType = typeof save;',
                        '    const fnRef: FnType = box.save;',
                        '    return <SaveBadge count={cfg.enabled ? fnRef(1) : dyn[keyName]} />;',
                        '}',
                    ],
                    { extra: { extension: '.tsx' } },
                ),
            ],
        ]);

        const result = compileTypeScript(nodes, { slate: 3, name: 'demo', language: 'typescript' });
        expect(result.diagnostics).toEqual([]);
        const appTsx = result.files.get('app.tsx')!;
        expect(appTsx).toContain('import type { SaveCfg } from "./shared";');
        expect(appTsx).toContain('import { save, keyName } from "./shared";');
        expect(appTsx).toContain('import SaveBadge from "./ui";');
        expect(parseTsModule(appTsx, 'app.tsx').valid).toBe(true);

        // Verify shorthand property, typeof, and computed property key individually trigger cross-module imports
        for (const bodyLine of [
            'const box = { save }; return box.save;',
            'type S = typeof save; return null as unknown as S;',
            'const dyn = { [save]: 1 }; return dyn;',
        ]) {
            const single = compileTypeScript(
                new Map<string, SlateNode>([
                    ['shared/save', makeNode('save', ['export const save = "s";'])],
                    ['app/useIt', makeNode('useIt', [`export function useIt(): unknown { ${bodyLine} }`])],
                ]),
                { slate: 3, name: 'demo', language: 'typescript' },
            );
            expect(single.diagnostics).toEqual([]);
            expect(single.files.get('app.ts')).toContain('import { save } from "./shared";');
        }
    });

    it('does not hoist inline module imports or emit cycles when inline import resolves a cross-module reference', () => {
        const nodes = new Map<string, SlateNode>([
            [
                'mod_a/entry',
                makeNode('entry', [
                    'export function entry(x: number): number {',
                    '    import { helper } from "./mod_b";',
                    '    return helper(x);',
                    '}',
                ]),
            ],
            [
                'mod_b/helper',
                makeNode('helper', ['export function helper(x: number): number { return x + 1; }']),
            ],
            [
                'mod_b/callsEntry',
                makeNode('callsEntry', ['export function callsEntry(x: number): number { return entry(x); }']),
            ],
        ]);

        const result = compileTypeScript(nodes, { slate: 3, name: 'demo', language: 'typescript' });
        expect(result.diagnostics).toEqual([]);
        const modATs = result.files.get('mod_a.ts')!;
        expect(modATs).not.toContain('import { helper } from "./mod_b";\n\n// slate:');
        expect(result.files.get('mod_b.ts')).toContain('import { entry } from "./mod_a";');
    });

    it('imports runtime save when shadowed only at type level by type param, type alias, or interface (Greptile P1 #4)', () => {
        const cases: Array<{ label: string; code: string[] }> = [
            {
                label: 'type parameter shadowing',
                code: ['export function run<save>(): number {', '    return save(1);', '}'],
            },
            {
                label: 'type alias shadowing',
                code: [
                    'type save = number;',
                    'export function run(x: save): number {',
                    '    return save(x);',
                    '}',
                ],
            },
            {
                label: 'interface shadowing',
                code: [
                    'interface save { id: number; }',
                    'export function run(x: save): number {',
                    '    return save(x.id);',
                    '}',
                ],
            },
        ];

        for (const tc of cases) {
            const compiled = compileTypeScript(
                new Map<string, SlateNode>([
                    ['ops/save', makeNode('save', ['export function save(x: number): number { return x + 1; }'])],
                    ['app/run', makeNode('run', tc.code)],
                ]),
                { slate: 3, name: 'demo', language: 'typescript' },
            );
            expect(compiled.diagnostics, tc.label).toEqual([]);
            expect(compiled.files.get('app.ts'), tc.label).toContain('import { save } from "./ops";');
        }

        // Valid generic identity function must NOT import T even if ops/T exists.
        const genericOnly = compileTypeScript(
            new Map<string, SlateNode>([
                ['ops/T', makeNode('T', ['export function T(x: number): number { return x; }'])],
                ['app/id', makeNode('id', ['export function id<T>(x: T): T {', '    return x;', '}'])],
            ]),
            { slate: 3, name: 'demo', language: 'typescript' },
        );
        expect(genericOnly.diagnostics).toEqual([]);
        expect(genericOnly.files.get('app.ts')).not.toContain('from "./ops"');
    });
});

describe('tsLibraryImport and lib: uses resolution (Issue #61 TS parity)', () => {
    it('normalizes outDir prefixes and computes relative module specifiers', () => {
        expect(tsLibraryImport('lib:src/utils/math.ts:clamp', 'app/main.ts', 'src')).toBe(
            'import { clamp } from "../utils/math";',
        );
        expect(tsLibraryImport('lib:src/utils/math.ts:clamp', 'app/main.ts', './src/')).toBe(
            'import { clamp } from "../utils/math";',
        );
        expect(tsLibraryImport('lib:src\\utils\\math.ts:clamp', 'app/main.ts', 'src\\')).toBe(
            'import { clamp } from "../utils/math";',
        );
        expect(tsLibraryImport('lib:utils/math.ts:clamp', 'app/main.ts', '.')).toBe(
            'import { clamp } from "../utils/math";',
        );
        expect(tsLibraryImport('lib:utils/math.ts:clamp', 'app/main.ts', '')).toBe(
            'import { clamp } from "../utils/math";',
        );
        expect(tsLibraryImport('lib:other/utils/math.ts:clamp', 'app/main.ts', 'src')).toBe(
            'import { clamp } from "../other/utils/math";',
        );
        expect(tsLibraryImport('lib:src/utils/index.ts:clamp', 'app/main.ts', 'src')).toBe(
            'import { clamp } from "../utils";',
        );
        expect(tsLibraryImport('lib:src/utils/math.ts:clamp', 'utils/calc.ts', 'src')).toBe(
            'import { clamp } from "./math";',
        );
        expect(tsLibraryImport('lib:src/utils/math.mjs:clamp', 'app/main.ts', 'src')).toBe(
            'import { clamp } from "../utils/math.mjs";',
        );
        expect(tsLibraryImport('lib:src/utils/math.py:clamp', 'app/main.ts', 'src')).toBeNull();
        expect(tsLibraryImport('utils/math', 'app/main.ts', 'src')).toBeNull();
    });

    it('resolves lib: targets in compileTypeScript when in library and errors when missing', () => {
        const nodes = new Map<string, SlateNode>([
            [
                'app/run',
                makeNode(
                    'run',
                    ['export function run(x: number): number {', '    return clamp(x, 0, 10);', '}'],
                    { uses: ['lib:src/utils/math.ts:clamp'] },
                ),
            ],
        ]);
        const library = new Map<string, CallableSignature>([
            [
                'lib:src/utils/math.ts:clamp',
                {
                    name: 'clamp',
                    params: [
                        { name: 'val', annotation: 'number', default: null, kind: 'positional' },
                        { name: 'min', annotation: 'number', default: null, kind: 'positional' },
                        { name: 'max', annotation: 'number', default: null, kind: 'positional' },
                    ],
                    returns: 'number',
                },
            ],
        ]);
        const config: SlateConfig = {
            slate: 3,
            name: 'demo',
            language: 'typescript',
            compile: { outDir: 'src' },
        };

        const ok = compileTypeScript(nodes, config, new Map(), library);
        expect(ok.diagnostics).toEqual([]);
        expect(ok.files.get('app.ts')).toContain('import { clamp } from "./utils/math";');

        const missing = compileTypeScript(nodes, config, new Map(), new Map());
        expect(missing.diagnostics).toEqual([
            {
                severity: 'error',
                message: 'app/run uses lib:src/utils/math.ts:clamp, which is not in the library.',
            },
        ]);
    });
});

describe('flowToTsNode compatibility alongside scoped node imports', () => {
    it('compiles a SlateFlow alongside scoped nodes without spurious imports', () => {
        const nodes = new Map<string, SlateNode>([
            [
                'ops/save',
                makeNode('save', ['export function save(x: number): number { return x; }']),
            ],
            [
                'math/doubleIt',
                makeNode('doubleIt', [
                    'export function doubleIt(x: number): number {',
                    '    const save = x * 2;',
                    '    return save;',
                    '}',
                ]),
            ],
        ]);
        const mainFlow: SlateFlow = {
            name: 'runFlow',
            inputs: [{ name: 'inputVal', annotation: 'number' }],
            outputs: [{ name: 'result', annotation: 'number' }],
            instances: [{ id: 'step1', node: 'math/doubleIt' }],
            wires: [
                { from: 'input:inputVal', to: 'step1.in:x' },
                { from: 'step1.out', to: 'output:result' },
            ],
            extra: {},
        };
        const diags: Array<{ severity: 'error' | 'warning'; message: string }> = [];
        const flowNode = flowToTsNode(
            'main',
            mainFlow,
            target => {
                const n = nodes.get(target);
                return n
                    ? {
                          signature: {
                              name: n.name,
                              params: [{ name: 'x', annotation: 'number', default: null, kind: 'positional' }],
                              returns: 'number',
                          },
                          imports: n.imports,
                      }
                    : null;
            },
            diags,
        );
        expect(diags).toEqual([]);
        expect(flowNode).not.toBeNull();

        const compiled = compileTypeScript(
            nodes,
            { slate: 3, name: 'app', language: 'typescript' },
            new Map([['main', mainFlow]]),
        );
        expect(compiled.diagnostics).toEqual([]);
        expect(compiled.files.get('math.ts')).not.toContain('from "./ops"');
        expect(compiled.files.get('app.ts')).toContain('import { doubleIt } from "./math";');
        expect(compiled.files.get('app.ts')).toContain('export function runFlow(inputVal: number): number');
    });
});
