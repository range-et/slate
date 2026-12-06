import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import { batchForgeWorkspace, partitionTargetsIntoWaves } from '../vscode-extension/src/batch_forge';
import {
    checkProjectParity,
    checkProjectTests,
    validateNodeAst,
    validateNodeSchema,
    verifyProjectCi,
} from '../vscode-extension/src/ci_verifier';
import { compileTypeScript, tsFreeIdentifierNames } from '../vscode-extension/src/compile/ts';
import { unitSignature } from '../vscode-extension/src/flow';
import { buildForgePacket, validateForgeCandidate } from '../vscode-extension/src/generation';
import { callables } from '../src/harness/graph';
import { credentialPairingKey } from '../vscode-extension/src/llama_transport';
import { SlateMcpServer } from '../vscode-extension/src/mcp/slate_mcp_server';
import { portTsProject } from '../vscode-extension/src/port/ts_importer';
import {
    checkNodeCode,
    classFrameFromHeader,
    extractClassFrameMetadata,
    indexNode,
    isValidTsAccessorLeafId,
    serializeNode,
    tsNodeFromSignature,
    tsTypeNodeFromDeclaration,
    validateNodeStub,
    validateTsStubSource,
    type SlateNode,
} from '../vscode-extension/src/slate_folder';
import {
    assembleTsClassLines,
    checkTsNodeCode,
    classifyTsDeclaration,
    createTsStub,
    extractTsMethodModifiers,
    parseTsMethodNode,
    parseTsModule,
} from '../vscode-extension/src/ts_adapter';
import { collectExpandedDependencies, runNodeVerification } from '../vscode-extension/src/verification_runner';
import { startFakeLlamaServer } from './support/fake_llama_server';

function makeTsNode(overrides?: Partial<SlateNode>): SlateNode {
    return {
        name: 'sample',
        language: 'typescript',
        intent: 'Sample TS node',
        contract: 'Follow declared types',
        context: [],
        imports: [],
        uses: [],
        code: ['export function sample(x: number): number {', '    return x;', '}'],
        cases: undefined,
        check: undefined,
        examples: [],
        locked: false,
        extra: {},
        ...overrides,
    };
}

describe('TypeScript Class-as-Frame, Type Nodes, Declaration Merging & ESM Verification', () => {
    const tempDirs: string[] = [];

    afterEach(async () => {
        for (const dir of tempDirs.splice(0)) {
            await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        }
    });

    async function makeTempDir(prefix: string): Promise<string> {
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
        tempDirs.push(dir);
        return dir;
    }

    describe('P0-1: ts_adapter method parsing, classification & class assembly', () => {
        it('parses constructor with param properties, static async, private/protected, get/set, and generics', () => {
            const ctor = parseTsMethodNode(
                ['constructor(public readonly id: string, private scale: number = 1) {', '    this.id = id;', '}'].join('\n'),
            );
            expect(ctor.valid).toBe(true);
            expect(ctor.units).toHaveLength(1);
            expect(ctor.units[0]).toMatchObject({
                name: 'constructor',
                kind: 'method',
                returnAnnotation: null,
            });
            expect(ctor.units[0].params.map(p => [p.name, p.annotation])).toEqual([
                ['id', 'string'],
                ['scale', 'number'],
            ]);

            const factorySrc = 'static async create<T extends number>(seed: T): Promise<number> {\n    return Number(seed);\n}';
            const factory = parseTsMethodNode(factorySrc);
            expect(factory.valid).toBe(true);
            expect(factory.units[0].name).toBe('create');
            expect(factory.units[0].returnAnnotation).toBe('Promise<number>');
            expect(extractTsMethodModifiers(factorySrc)).toMatchObject({
                valid: true,
                isStatic: true,
                isAsync: true,
            });

            const privSrc = 'private _helper(x: number): number {\n    return x + 1;\n}';
            const priv = parseTsMethodNode(privSrc);
            expect(priv.valid).toBe(true);
            expect(extractTsMethodModifiers(privSrc)).toMatchObject({
                valid: true,
                accessibility: 'private',
            });

            const getter = parseTsMethodNode('get factor(): number {\n    return this.scale;\n}');
            const setter = parseTsMethodNode('set factor(v: number) {\n    this.scale = v;\n}');
            expect(getter.valid).toBe(true);
            expect(getter.units[0].name).toBe('factor');
            expect(setter.valid).toBe(true);
            expect(setter.units[0].name).toBe('factor');
        });

        it('rejects brace-escape and multi-member smuggling inside parseTsMethodNode', () => {
            const braceEscape = parseTsMethodNode('scale(x: number): number {\n    return x;\n}\n}\nfunction evil() {}');
            expect(braceEscape.valid).toBe(false);

            const multiMember = parseTsMethodNode('a(): number { return 1; }\nb(): number { return 2; }');
            expect(multiMember.valid).toBe(false);
        });

        it('classifies declarations, creates TS method/constructor stubs, validates method code, and assembles class lines', () => {
            expect(classifyTsDeclaration('export abstract class BaseWidget {\n    readonly id: string;\n}')).toBe('class');
            expect(classifyTsDeclaration('export interface Props { count: number; }')).toBe('interface');
            expect(classifyTsDeclaration('export type ID = string | number;')).toBe('type');
            expect(classifyTsDeclaration('export function run(x: number): number { return x; }')).toBe('function');

            const ctorStub = createTsStub(
                'constructor',
                [
                    { name: 'readonly label', annotation: 'string' },
                    { name: 'factor', annotation: 'number', default: '1' },
                ],
                null,
                'method',
            ).split('\n');
            expect(ctorStub[0]).toBe('constructor(readonly label: string, factor: number = 1) {');
            expect(checkTsNodeCode(ctorStub.join('\n'), 'constructor', { isMethod: true }).valid).toBe(true);

            const asyncStub = createTsStub(
                'build',
                [{ name: 'x', annotation: 'number' }],
                'Promise<number>',
                'method',
                {
                    async: true,
                    modifiers: ['static'],
                },
            ).split('\n');
            expect(asyncStub[0]).toContain('build(x: number): Promise<number> {');
            expect(checkTsNodeCode(asyncStub.join('\n'), 'build', { isMethod: true }).valid).toBe(true);

            const assembled = assembleTsClassLines(
                ['export class Widget {', '    private value: number;', '}'],
                [
                    {
                        nodeId: 'Widget/constructor',
                        node: { name: 'constructor', code: ['constructor(v: number) {', '    this.value = v;', '}'] },
                    },
                    {
                        nodeId: 'Widget/read',
                        node: { name: 'read', code: ['public read(): number {', '    return this.value;', '}'] },
                    },
                ],
            );
            const assembledText = assembled.join('\n');
            expect(assembledText).toContain('export class Widget {');
            expect(assembledText).toContain('    constructor(v: number) {');
            expect(assembledText).toContain('    public read(): number {');
            expect(parseTsModule(assembledText, 'widget.ts').valid).toBe(true);
        });
    });

    describe('P0-1: slate_folder TS class frames, owned stubs & indexing', () => {
        it('extracts TS extends/implements/decorators/fields/hasMethods and constructs class frames while rejecting methods in fields', () => {
            const frameCode = [
                '@sealed',
                'export class Mesh extends BaseNode implements Renderable, Disposable {',
                '    private readonly _id: string;',
                '    protected scale?: number = 1;',
                '    public vertices: number[] = [];',
                '}',
            ].join('\n');
            const meta = extractClassFrameMetadata(frameCode, 'typescript');
            expect(meta.name).toBe('Mesh');
            expect(meta.bases).toEqual(['BaseNode', 'Renderable', 'Disposable']);
            expect(meta.decorators).toEqual(['@sealed']);
            expect(meta.fields).toHaveLength(3);
            expect(meta.hasMethods).toBe(false);

            const withMethod = extractClassFrameMetadata(
                ['export class BadMesh {', '    x: number = 0;', '    draw(): void {}', '}'].join('\n'),
                'typescript',
            );
            expect(withMethod.hasMethods).toBe(true);

            const generated = classFrameFromHeader(
                'class GraphView extends BaseView implements Drawable',
                'Canvas view frame',
                ['private scale: number;', 'public readonly label: string;'],
                ['@observer'],
                'scale > 0',
                { language: 'typescript', exported: true, defaultExport: false, extra: { modulePath: 'graph.ts' } },
            );
            expect(generated.kind).toBe('class');
            expect(generated.language).toBe('typescript');
            expect(generated.code.join('\n')).toContain('export class GraphView extends BaseView implements Drawable');
            expect(generated.code.join('\n')).toContain('    private scale: number;');

            expect(() =>
                classFrameFromHeader(
                    'class Bad',
                    'Bad frame',
                    ['public render(): number { return 1; }'],
                    undefined,
                    undefined,
                    { language: 'typescript' },
                ),
            ).toThrow();
            expect(() =>
                classFrameFromHeader(
                    'class BadArrow',
                    'Bad arrow',
                    ['public fn = (): number => 1;'],
                    undefined,
                    undefined,
                    { language: 'typescript' },
                ),
            ).toThrow();
        });

        it('validates, indexes, and checks TS owned-method stubs vs class frames', () => {
            const ctorCode = tsNodeFromSignature('constructor(name: string)', 'Initialize widget', 'typescript', '.ts', {
                classOwner: 'ui/Widget',
            });
            expect(ctorCode.code[0]).toBe('constructor(name: string) {');
            expect(validateNodeStub(ctorCode, 'typescript').valid).toBe(true);
            expect(validateTsStubSource(ctorCode.code.join('\n'), '.ts', { isMethod: true }).valid).toBe(true);

            const indexedMethod = indexNode('ui/Widget/constructor.json', serializeNode(ctorCode), 'typescript', 3);
            expect(indexedMethod.document.units).toHaveLength(1);
            expect(indexedMethod.document.units[0].name).toBe('constructor');
            expect(indexedMethod.document.classOwner).toBe('ui/Widget');
            expect(checkNodeCode(ctorCode, 'ui/Widget/constructor', ctorCode.code.join('\n')).valid).toBe(true);

            const badFrame = classFrameFromHeader('class Broken', 'Broken frame', undefined, undefined, undefined, {
                language: 'typescript',
            });
            badFrame.code = ['export class Broken {', '    step(): number { return 1; }', '}'];
            const indexedFrame = indexNode('Broken.json', serializeNode(badFrame), 'typescript', 3);
            expect(indexedFrame.document.classMeta?.hasMethods).toBe(true);
            expect(indexedFrame.document.diagnostics.some(d => d.code === 'class-frame-has-methods')).toBe(true);
        });
    });

    describe('P0-1: compile/ts TS Class-as-Frame assembly, hoisting & diagnostics', () => {
        it('assembles class frame + sorted owned methods into one .ts file without phantom ClassName/ modules', () => {
            const nodes = new Map<string, SlateNode>([
                [
                    'math/scaleFactor',
                    makeTsNode({
                        name: 'scaleFactor',
                        code: ['export function scaleFactor(n: number): number {', '    return n * 2;', '}'],
                        extra: { modulePath: 'math.ts' },
                    }),
                ],
                [
                    'graph/Drawer',
                    makeTsNode({
                        name: 'Drawer',
                        kind: 'class',
                        code: ['class Drawer {', '    private _factor: number;', '}'],
                        extra: {
                            modulePath: 'drawer.ts',
                            exported: true,
                            defaultExport: true,
                        },
                    }),
                ],
                [
                    'graph/Drawer/constructor',
                    makeTsNode({
                        name: 'constructor',
                        classOwner: 'graph/Drawer',
                        uses: ['math/scaleFactor'],
                        code: [
                            'constructor(base: number) {',
                            '    this._factor = scaleFactor(base);',
                            '}',
                        ],
                        extra: { modulePath: 'drawer.ts' },
                    }),
                ],
                [
                    'graph/Drawer/create',
                    makeTsNode({
                        name: 'create',
                        classOwner: 'graph/Drawer',
                        imports: ["import { EventEmitter } from 'node:events';"],
                        code: [
                            'static create(base: number): Drawer {',
                            '    void EventEmitter;',
                            '    return new Drawer(base);',
                            '}',
                        ],
                        extra: { modulePath: 'drawer.ts' },
                    }),
                ],
                [
                    'graph/Drawer/factor',
                    makeTsNode({
                        name: 'factor',
                        classOwner: 'graph/Drawer',
                        code: ['get factor(): number {', '    return this._factor;', '}'],
                        extra: { modulePath: 'drawer.ts' },
                    }),
                ],
                [
                    'graph/Drawer/factor__set',
                    makeTsNode({
                        name: 'factor',
                        classOwner: 'graph/Drawer',
                        code: ['set factor(next: number) {', '    this._factor = next;', '}'],
                        extra: { modulePath: 'drawer.ts' },
                    }),
                ],
            ]);

            expect(tsFreeIdentifierNames('draw(v: number): number { return this.factor + v; }', 'method.ts', {
                asClassMember: true,
            })).not.toContain('v');

            const res = compileTypeScript(nodes, { slate: 3, name: 'pgl_like', language: 'typescript' });
            expect(res.diagnostics).toEqual([]);
            expect(Array.from(res.files.keys()).sort()).toEqual(['drawer.ts', 'math.ts']);
            expect(res.files.has('graph/Drawer.ts')).toBe(false);

            const drawerTs = res.files.get('drawer.ts')!;
            expect(drawerTs).toContain('import { EventEmitter } from "node:events";');
            expect(drawerTs).toContain('import { scaleFactor } from "./math";');
            expect(drawerTs).toContain('export default class Drawer {');
            expect(drawerTs).toContain('    constructor(base: number) {');
            expect(drawerTs).toContain('    static create(base: number): Drawer {');
            expect(drawerTs).toContain('    get factor(): number {');
            expect(drawerTs).toContain('    set factor(next: number) {');
            expect(parseTsModule(drawerTs, 'drawer.ts').valid).toBe(true);
        });

        it('reports clear diagnostics for orphan classOwner and duplicate method names', () => {
            const orphanNodes = new Map<string, SlateNode>([
                [
                    'ui/Ghost/run',
                    makeTsNode({
                        name: 'run',
                        classOwner: 'ui/Ghost',
                        code: ['run(): number { return 1; }'],
                    }),
                ],
            ]);
            const orphanRes = compileTypeScript(orphanNodes, { slate: 3, name: 'orphan', language: 'typescript' });
            expect(orphanRes.diagnostics.some(d => d.severity === 'error' && d.message.includes('ui/Ghost'))).toBe(true);

            const dupNodes = new Map<string, SlateNode>([
                [
                    'ui/Box',
                    makeTsNode({
                        name: 'Box',
                        kind: 'class',
                        code: ['export class Box {', '    value: number;', '}'],
                    }),
                ],
                [
                    'ui/Box/calc_a',
                    makeTsNode({
                        name: 'calc',
                        classOwner: 'ui/Box',
                        code: ['calc(): number { return 1; }'],
                    }),
                ],
                [
                    'ui/Box/calc_b',
                    makeTsNode({
                        name: 'calc',
                        classOwner: 'ui/Box',
                        code: ['calc(): number { return 2; }'],
                    }),
                ],
            ]);
            const dupRes = compileTypeScript(dupNodes, { slate: 3, name: 'dup', language: 'typescript' });
            expect(dupRes.diagnostics.some(d => d.severity === 'error' && d.message.toLowerCase().includes('duplicate'))).toBe(true);
        });
    });

    describe('P0-1: generation & batch_forge TS method packets, validation & wave ordering', () => {
        it('injects owning class frame into buildForgePacket, validates modifiers/constructor, and waves constructor first', () => {
            const frame = makeTsNode({
                name: 'Counter',
                kind: 'class',
                code: ['export class Counter {', '    private count: number;', '}'],
            });
            const ctor = makeTsNode({
                name: 'constructor',
                classOwner: 'Counter',
                code: ['constructor(initial: number) {', "    throw new Error('not implemented');", '}'],
            });
            const inc = makeTsNode({
                name: 'inc',
                classOwner: 'Counter',
                code: ['public async inc(delta: number): Promise<number> {', "    throw new Error('not implemented');", '}'],
            });

            const idxFrame = indexNode('slate/nodes/Counter.json', serializeNode(frame), 'typescript', 3);
            const idxCtor = indexNode('slate/nodes/Counter/constructor.json', serializeNode(ctor), 'typescript', 3);
            const idxInc = indexNode('slate/nodes/Counter/inc.json', serializeNode(inc), 'typescript', 3);
            const sources = new Map<string, string>([
                [idxFrame.document.path, idxFrame.code],
                [idxCtor.document.path, idxCtor.code],
                [idxInc.document.path, idxInc.code],
            ]);
            const nodeMap = new Map<string, SlateNode>([
                ['Counter', frame],
                ['Counter/constructor', ctor],
                ['Counter/inc', inc],
            ]);
            const snapshot = {
                revision: 1,
                projectName: 'counter-ts',
                documents: [idxFrame.document, idxCtor.document, idxInc.document],
            };

            const packet = buildForgePacket(snapshot, sources, 'Counter/inc', { language: 'typescript' });
            expect(packet.prompt).toContain('export class Counter');
            expect(packet.prompt).toContain('private count: number');
            expect(packet.prompt).toContain('constructor(initial: number)');

            const ctorTarget = idxCtor.document.units[0];
            expect(
                validateForgeCandidate(
                    ctorTarget,
                    {
                        implementation: 'constructor(initial: number) {\n    this.count = initial;\n}',
                        check: "test('ctor', () => {\n    const c = new Counter(2);\n    expect(c).toBeDefined();\n});",
                    },
                    'typescript',
                ).valid,
            ).toBe(true);

            const incTarget = idxInc.document.units[0];
            expect(
                validateForgeCandidate(
                    incTarget,
                    {
                        implementation: 'public async inc(delta: number): Promise<number> {\n    this.count += delta;\n    return this.count;\n}',
                        check: "test('inc', async () => {\n    expect(await Promise.resolve(3)).toBe(3);\n});",
                    },
                    'typescript',
                ).valid,
            ).toBe(true);
            // Missing async modifier must be rejected
            const badMod = validateForgeCandidate(
                incTarget,
                {
                    implementation: 'public inc(delta: number): Promise<number> {\n    return Promise.resolve(this.count + delta);\n}',
                    check: "test('inc', () => {\n    expect(1).toBe(1);\n});",
                },
                'typescript',
            );
            expect(badMod.valid).toBe(false);

            const waves = partitionTargetsIntoWaves(
                [
                    { target: { nodeId: 'Counter/inc', node: inc } },
                    { target: { nodeId: 'Counter/constructor', node: ctor } },
                ],
                nodeMap,
            );
            expect(waves.map(w => w.map(item => item.target.nodeId))).toEqual([
                ['Counter/constructor'],
                ['Counter/inc'],
            ]);
        });
    });

    describe('P0-1 & P0-2: ci_verifier TS Class-as-Frame, kind:type & Pillar 3/4', () => {
        it('enforces [CLASS_FRAME_METHOD] on TS class frames, allows kind:type (>60L), and counts new ClassName() for constructors', async () => {
            const root = await makeTempDir('slate-ci-ts-');
            await fs.mkdir(path.join(root, 'slate', 'nodes', 'graph', 'Counter'), { recursive: true });
            await fs.mkdir(path.join(root, 'src'), { recursive: true });
            await fs.mkdir(path.join(root, 'test'), { recursive: true });

            await fs.writeFile(
                path.join(root, 'slate', 'slate.json'),
                JSON.stringify({ slate: 3, name: 'ts_ci', language: 'typescript', compile: { outDir: 'src' } }, null, 2),
                'utf8',
            );

            // Long interface (>60 lines) must pass JPL-60 exemption via kind: "type"
            const longFields = Array.from({ length: 65 }, (_, i) => `    field${i}: number;`);
            const cfgType = tsTypeNodeFromDeclaration(
                ['export interface BigConfig {', ...longFields, '}'].join('\n'),
                'Large configuration interface',
                '.ts',
                { modulePath: 'counter.ts', exported: true },
            );
            await fs.writeFile(
                path.join(root, 'slate', 'nodes', 'graph', 'BigConfig.json'),
                serializeNode(cfgType),
                'utf8',
            );
            expect(validateNodeSchema(JSON.parse(serializeNode(cfgType)), 'graph/BigConfig').valid).toBe(true);
            expect(validateNodeAst(cfgType, 'graph/BigConfig', 'typescript').valid).toBe(true);

            // Reject function marked kind: "type"
            const badTypeNode = makeTsNode({
                name: 'NotAType',
                kind: 'type',
                code: ['export function notAType(): number { return 1; }'],
            });
            expect(validateNodeAst(badTypeNode, 'NotAType', 'typescript').valid).toBe(false);

            // Reject TS class frame with embedded method
            const badFrame = classFrameFromHeader('class BadFrame', 'Bad', ['count: number;'], undefined, undefined, {
                language: 'typescript',
            });
            badFrame.code = ['export class BadFrame {', '    count: number;', '    inc(): number { return 1; }', '}'];
            const badFrameCheck = validateNodeAst(badFrame, 'BadFrame', 'typescript');
            expect(badFrameCheck.valid).toBe(false);
            expect(badFrameCheck.errors.some(e => e.includes('[CLASS_FRAME_METHOD]'))).toBe(true);

            // Valid TS Class-as-Frame + constructor + method
            const counterFrame = classFrameFromHeader(
                'class Counter',
                'Counter frame',
                ['private value: number;'],
                undefined,
                'Counter value >= 0',
                { language: 'typescript', exported: true, modulePath: 'counter.ts' },
            );
            const ctorNode = makeTsNode({
                name: 'constructor',
                classOwner: 'graph/Counter',
                uses: ['graph/BigConfig'],
                cases: [{ name: 'init', init: { cfg: { field0: 5 } }, expected: 5 }],
                code: ['constructor(cfg: BigConfig) {', '    this.value = cfg.field0;', '}'],
                extra: { modulePath: 'counter.ts' },
            });
            const valueNode = makeTsNode({
                name: 'getValue',
                classOwner: 'graph/Counter',
                cases: [{ name: 'read', init: { value: 5 }, inputs: {}, expected: 5 }],
                code: ['public getValue(): number {', '    return this.value;', '}'],
                extra: { modulePath: 'counter.ts' },
            });

            await fs.writeFile(path.join(root, 'slate', 'nodes', 'graph', 'Counter.json'), serializeNode(counterFrame), 'utf8');
            await fs.writeFile(
                path.join(root, 'slate', 'nodes', 'graph', 'Counter', 'constructor.json'),
                serializeNode(ctorNode),
                'utf8',
            );
            await fs.writeFile(
                path.join(root, 'slate', 'nodes', 'graph', 'Counter', 'getValue.json'),
                serializeNode(valueNode),
                'utf8',
            );

            // Compile into src/
            const compiled = compileTypeScript(
                new Map<string, SlateNode>([
                    ['graph/BigConfig', cfgType],
                    ['graph/Counter', counterFrame],
                    ['graph/Counter/constructor', ctorNode],
                    ['graph/Counter/getValue', valueNode],
                ]),
                { slate: 3, name: 'ts_ci', language: 'typescript' },
            );
            expect(compiled.diagnostics).toEqual([]);
            await fs.writeFile(path.join(root, 'src', 'counter.ts'), compiled.files.get('counter.ts')!, 'utf8');

            // Test exercising new Counter(...) and c.getValue()
            await fs.writeFile(
                path.join(root, 'test', 'counter.test.ts'),
                [
                    "import { describe, expect, it } from 'vitest';",
                    "import { Counter } from '../src/counter';",
                    "describe('Counter', () => {",
                    "    it('constructs and returns value', () => {",
                    '        const c = new Counter({ field0: 7 } as any);',
                    '        expect(c.getValue()).toBe(7);',
                    '    });',
                    '});',
                ].join('\n'),
                'utf8',
            );

            const parity = await checkProjectParity(root, ['src']);
            expect(parity.valid, JSON.stringify(parity.errors)).toBe(true);

            const testsCheck = await checkProjectTests(root, ['test']);
            expect(testsCheck.valid, JSON.stringify(testsCheck.errors)).toBe(true);

            const report = await verifyProjectCi(root, { requireTests: true });
            expect(report.valid, JSON.stringify(report, null, 2)).toBe(true);
            expect(report.stats.atomicNodesCount).toBe(2); // constructor + getValue (excludes class + type)
        });
    });

    describe('P0-2: portTsProject interface/type nodes, declaration merging & splitClasses round-trip', () => {
        it('ports same-name interface + class via declaration merging and round-trips through compileTypeScript & runNodeVerification', async () => {
            const source = [
                'export interface GraphNode {',
                '    tag: string;',
                '}',
                'export class GraphNode {',
                '    id: number;',
                '    constructor(id: number, tag: string) {',
                '        this.id = id;',
                '        this.tag = tag;',
                '    }',
                '    label(): string {',
                '        return `${this.tag}:${this.id}`;',
                '    }',
                '}',
                'export function makeLabel(id: number, tag: string): string {',
                '    const g = new GraphNode(id, tag);',
                '    return g.label();',
                '}',
            ].join('\n');

            const ported = portTsProject({ 'graph.ts': source }, 'typescript', { splitClasses: true });
            expect(ported.report.warnings).toEqual([]);
            const ifaceId = 'graph/GraphNode__type';
            const classId = 'graph/GraphNode';
            expect(ported.nodes.has(ifaceId)).toBe(true);
            expect(ported.nodes.get(ifaceId)?.kind).toBe('type');
            expect(ported.nodes.has(classId)).toBe(true);
            expect(ported.nodes.get(classId)?.kind).toBe('class');
            expect(ported.nodes.has('graph/GraphNode/constructor')).toBe(true);
            expect(ported.nodes.has('graph/GraphNode/label')).toBe(true);
            expect(ported.nodes.get('graph/makeLabel')?.uses).toContain(classId);

            // Round-trip compilation
            const compiled = compileTypeScript(ported.nodes, { slate: 3, name: 'merged', language: 'typescript' });
            expect(compiled.diagnostics).toEqual([]);
            const outTs = compiled.files.get('graph.ts')!;
            expect(outTs).toContain('export interface GraphNode');
            expect(outTs).toContain('export class GraphNode');
            expect(parseTsModule(outTs, 'graph.ts').valid).toBe(true);

            // Isolated verification of method on declaration-merged class + interface
            const ws = await makeTempDir('slate-ts-merge-verify-');
            const expanded = collectExpandedDependencies('graph/GraphNode/label', ported.nodes.get('graph/GraphNode/label')!, ported.nodes);
            expect(expanded.dependencies.has(ifaceId)).toBe(true);

            const labelNode: SlateNode = {
                ...ported.nodes.get('graph/GraphNode/label')!,
                cases: [{ name: 'label', init: [42, 'node'], inputs: {}, expected: 'node:42' }],
            };
            const allVerifyNodes = new Map(ported.nodes);
            allVerifyNodes.set('graph/GraphNode/label', labelNode);
            const verifyRes = await runNodeVerification({
                nodeId: 'graph/GraphNode/label',
                node: labelNode,
                dependencies: expanded.dependencies,
                language: 'typescript',
                isTrusted: true,
                workspaceRoot: ws,
                runPydantic: false,
                runPytest: false,
                runMutmut: false,
            });
            expect(verifyRes.state, JSON.stringify(verifyRes, null, 2)).toBe('passed');
        }, 15_000);
    });

    describe('P1: ESM-only subpath imports & moduleMocks in runNodeVerification', () => {
        it('verifies TS nodes importing ESM-only packages and extensionless subpaths (e.g., three/examples/jsm/...)', async () => {
            const ws = await makeTempDir('slate-esm-subpath-');
            const pkgDir = path.join(ws, 'node_modules', 'fake-three');
            const jsmControlsDir = path.join(pkgDir, 'examples', 'jsm', 'controls');
            await fs.mkdir(jsmControlsDir, { recursive: true });

            await fs.writeFile(
                path.join(pkgDir, 'package.json'),
                JSON.stringify(
                    {
                        name: 'fake-three',
                        version: '1.0.0',
                        type: 'module',
                        exports: {
                            '.': {
                                types: './index.d.ts',
                                import: './index.js',
                            },
                            './examples/jsm/controls/OrbitControls': {
                                types: './examples/jsm/controls/OrbitControls.d.ts',
                                import: './examples/jsm/controls/OrbitControls.js',
                            },
                        },
                    },
                    null,
                    2,
                ),
                'utf8',
            );
            await fs.writeFile(
                path.join(pkgDir, 'index.d.ts'),
                'export class Vector3 { x: number; y: number; constructor(x: number, y: number); lengthSq(): number; }\n',
                'utf8',
            );
            await fs.writeFile(
                path.join(pkgDir, 'index.js'),
                'export class Vector3 { constructor(x, y) { this.x = x; this.y = y; } lengthSq() { return this.x * this.x + this.y * this.y; } }\n',
                'utf8',
            );
            await fs.writeFile(
                path.join(jsmControlsDir, 'OrbitControls.d.ts'),
                'export class OrbitControls { target: string; constructor(target: string); describe(): string; }\n',
                'utf8',
            );
            await fs.writeFile(
                path.join(jsmControlsDir, 'OrbitControls.js'),
                'export class OrbitControls { constructor(target) { this.target = target; } describe() { return `orbit:${this.target}`; } }\n',
                'utf8',
            );

            const node = makeTsNode({
                name: 'measureOrbit',
                imports: [
                    "import { Vector3 } from 'fake-three';",
                    "import { OrbitControls } from 'fake-three/examples/jsm/controls/OrbitControls';",
                ],
                code: [
                    'export function measureOrbit(target: string, x: number, y: number): string {',
                    '    const v = new Vector3(x, y);',
                    '    const ctrl = new OrbitControls(target);',
                    '    return `${ctrl.describe()}=${v.lengthSq()}`;',
                    '}',
                ],
                cases: [{ name: 'esm', inputs: { target: 'cam', x: 3, y: 4 }, expected: 'orbit:cam=25' }],
            });

            const res = await runNodeVerification({
                nodeId: 'measureOrbit',
                node,
                allNodes: new Map([['measureOrbit', node]]),
                language: 'typescript',
                isTrusted: true,
                workspaceRoot: ws,
                runPydantic: false,
                runPytest: false,
                runMutmut: false,
            });
            expect(res.state, res.traceback).toBe('passed');
        }, 15_000);

        it('supports isolated moduleMocks in runNodeVerification', async () => {
            const ws = await makeTempDir('slate-module-mocks-');
            const node = makeTsNode({
                name: 'renderWithMock',
                imports: ["import { buildScene } from 'virtual-renderer';"],
                code: [
                    'export function renderWithMock(label: string): string {',
                    '    return buildScene(label);',
                    '}',
                ],
                cases: [{ name: 'mocked', inputs: { label: 'graph' }, expected: 'mocked:graph' }],
            });

            const res = await runNodeVerification({
                nodeId: 'renderWithMock',
                node,
                allNodes: new Map([['renderWithMock', node]]),
                language: 'typescript',
                isTrusted: true,
                workspaceRoot: ws,
                runPydantic: false,
                runPytest: false,
                runMutmut: false,
                moduleMocks: {
                    'virtual-renderer': 'export function buildScene(label: string): string { return `mocked:${label}`; }',
                },
            });
            expect(res.state, res.traceback).toBe('passed');
        }, 15_000);
    });

    describe('Acceptance Gate: E2E MCP Two-Tier Class-as-Frame workflow (PASSED 4/4)', () => {
        it('runs slate_define_class -> slate_define_stub (classOwner + kind:type + barrel index.ts) -> slate_forge_batch -> slate_compile -> runNodeVerification -> slate_verify_ci 4/4', async () => {
            const root = await makeTempDir('slate-ts-e2e-gate-');
            await fs.mkdir(path.join(root, 'slate', 'nodes'), { recursive: true });
            await fs.mkdir(path.join(root, 'slate', 'flows'), { recursive: true });
            await fs.mkdir(path.join(root, 'test'), { recursive: true });
            await fs.writeFile(
                path.join(root, 'slate', 'slate.json'),
                JSON.stringify({ slate: 3, name: 'pgl_gate', language: 'typescript', compile: { outDir: 'src' } }, null, 2),
                'utf8',
            );

            const approvedPairings = new Set<string>();
            const server = new SlateMcpServer(root, undefined, {
                isTrusted: true,
                approvedCredentialPairings: approvedPairings,
            });

            const fakeServer = await startFakeLlamaServer(req => {
                const prompt = String((req as any).messages?.[1]?.content ?? '');
                if (prompt.includes('Create default drawer asynchronously')) {
                    return [
                        [
                            '### Implementation',
                            '```typescript',
                            'static async createDefault(title: string): Promise<SceneDrawer> {',
                            '    return new SceneDrawer({ scale: 2, title });',
                            '}',
                            '```',
                            '',
                            '### Unit Check',
                            '```typescript',
                            "test('createDefault resolves SceneDrawer', async () => {",
                            "    const s = await SceneDrawer.createDefault('async');",
                            "    expect(s.title).toBe('async');",
                            '});',
                            '```',
                        ].join('\n'),
                    ];
                }
                if (prompt.includes('Render scaled value using prefixTitle')) {
                    return [
                        [
                            '### Implementation',
                            '```typescript',
                            'public render(n: number): string {',
                            '    return `${this.prefixTitle()}${n * this.scale}`;',
                            '}',
                            '```',
                            '',
                            '### Unit Check',
                            '```typescript',
                            "test('render formats scaled value', () => {",
                            "    const s = new SceneDrawer({ scale: 3, title: 'graph' });",
                            "    expect(s.render(4)).toBe('graph:12');",
                            '});',
                            '```',
                        ].join('\n'),
                    ];
                }
                if (prompt.includes('Format title prefix')) {
                    return [
                        [
                            '### Implementation',
                            '```typescript',
                            'private prefixTitle(): string {',
                            '    return `${this.title}:`;',
                            '}',
                            '```',
                            '',
                            '### Unit Check',
                            '```typescript',
                            "test('prefixTitle appends colon', () => {",
                            "    const s = new SceneDrawer({ scale: 1, title: 'pgl' });",
                            "    expect((s as any).prefixTitle()).toBe('pgl:');",
                            '});',
                            '```',
                        ].join('\n'),
                    ];
                }
                return [
                    [
                        '### Implementation',
                        '```typescript',
                        'constructor(cfg: SceneConfig) {',
                        '    this.scale = cfg.scale;',
                        '    this.title = cfg.title;',
                        '}',
                        '```',
                        '',
                        '### Unit Check',
                        '```typescript',
                        "test('constructor assigns fields', () => {",
                        "    const s = new SceneDrawer({ scale: 2, title: 'demo' });",
                        "    expect(s.title).toBe('demo');",
                        '});',
                        '```',
                    ].join('\n'),
                ];
            });

            try {
                // 1. Define exported interface node (`kind: 'type'`) + TS class frame (`defaultExport`, `exported`, `modulePath`)
                const typeRes = await server.callTool('slate_define_stub', {
                    name: 'scene/SceneConfig',
                    kind: 'type',
                    language: 'typescript',
                    exported: true,
                    modulePath: 'scene.ts',
                    signature: 'export interface SceneConfig {\n    scale: number;\n    title: string;\n}',
                    intent: 'Scene drawer configuration',
                    contract: 'scale > 0',
                });
                expect(typeRes.isError, JSON.stringify(typeRes)).toBe(false);

                const classRes = await server.callTool('slate_define_class', {
                    name: 'scene/SceneDrawer',
                    language: 'typescript',
                    signature: 'class SceneDrawer',
                    intent: 'Scaled scene drawer',
                    contract: 'scale > 0',
                    exported: true,
                    defaultExport: true,
                    modulePath: 'scene.ts',
                    fields: ['private scale: number;', 'public readonly title: string;'],
                });
                expect(classRes.isError, JSON.stringify(classRes)).toBe(false);

                // 2. Define owned method stubs via slate_define_stub + barrel index.ts _prelude re-export
                const stubsRes = await server.callTool('slate_define_stub', {
                    stubs: [
                        {
                            name: 'scene/SceneDrawer/constructor',
                            language: 'typescript',
                            classOwner: 'scene/SceneDrawer',
                            modulePath: 'scene.ts',
                            context: ['scene/SceneConfig'],
                            signature: 'constructor(cfg: SceneConfig)',
                            intent: 'Initialize drawer from config',
                            contract: 'Stores scale and title',
                            cases: [{ name: 'c1', code: "const s = new SceneDrawer({ scale: 2, title: 'ok' }); expect(s.title).toBe('ok');" }],
                        },
                        {
                            name: 'scene/SceneDrawer/createDefault',
                            language: 'typescript',
                            classOwner: 'scene/SceneDrawer',
                            modulePath: 'scene.ts',
                            context: ['scene/SceneDrawer', 'scene/SceneDrawer/constructor'],
                            signature: 'static async createDefault(title: string): Promise<SceneDrawer>',
                            intent: 'Create default drawer asynchronously',
                            contract: 'Uses scale 2',
                        },
                        {
                            name: 'scene/SceneDrawer/prefixTitle',
                            language: 'typescript',
                            classOwner: 'scene/SceneDrawer',
                            modulePath: 'scene.ts',
                            signature: 'private prefixTitle(): string',
                            intent: 'Format title prefix',
                            contract: 'Appends colon',
                            cases: [{ name: 'p1', code: "const s = new SceneDrawer({ scale: 1, title: 'pgl' }); expect((s as any).prefixTitle()).toBe('pgl:');" }],
                        },
                        {
                            name: 'scene/SceneDrawer/render',
                            language: 'typescript',
                            classOwner: 'scene/SceneDrawer',
                            modulePath: 'scene.ts',
                            context: ['scene/SceneDrawer/prefixTitle'],
                            signature: 'public render(n: number): string',
                            intent: 'Render scaled value using prefixTitle',
                            contract: 'Returns prefixed product',
                            cases: [{ name: 'r1', init: [{ scale: 3, title: 'g' }], inputs: { n: 4 }, expected: 'g:12' }],
                        },
                    ],
                });
                expect(stubsRes.isError, JSON.stringify(stubsRes)).toBe(false);

                // Barrel index.ts re-export node (`kind: 'prelude'`)
                const preludePath = path.join(root, 'slate', 'nodes', 'index', '_prelude.json');
                await fs.mkdir(path.dirname(preludePath), { recursive: true });
                await fs.writeFile(
                    preludePath,
                    JSON.stringify(
                        {
                            slate: 3,
                            name: '_prelude',
                            kind: 'prelude',
                            language: 'typescript',
                            intent: 'Barrel re-exports for scene module',
                            contract: 'Re-exports SceneDrawer and SceneConfig',
                            context: [],
                            examples: [],
                            describedBy: 'human',
                            locked: false,
                            imports: [],
                            uses: ['scene/SceneDrawer', 'scene/SceneConfig'],
                            code: [
                                "export { default as SceneDrawer } from './scene';",
                                "export type { SceneConfig } from './scene';",
                            ],
                            extra: { modulePath: 'index.ts', extension: '.ts' },
                        },
                        null,
                        2,
                    ),
                    'utf8',
                );

                // 3. Batch forge owned methods
                approvedPairings.add(credentialPairingKey(fakeServer.url, 'NONE'));
                const forgeRes = await server.callTool('slate_forge_batch', {
                    nodeIds: [
                        'scene/SceneDrawer/constructor',
                        'scene/SceneDrawer/prefixTitle',
                        'scene/SceneDrawer/render',
                        'scene/SceneDrawer/createDefault',
                    ],
                    endpoint: fakeServer.url,
                    model: 'tiny-local',
                    verbose: true,
                });
                expect(forgeRes.isError, JSON.stringify(forgeRes)).toBe(false);
                const forgeParsed = JSON.parse(forgeRes.content[0].text);
                expect(forgeParsed, JSON.stringify(forgeParsed, null, 2)).toMatchObject({ ok: true, forgedCount: 4, failedCount: 0 });

                // 4. Compile project to src/ (single scene.ts + barrel index.ts, zero phantom SceneDrawer/)
                const compileRes = await server.callTool('slate_compile', { outDir: 'src' });
                expect(compileRes.isError, JSON.stringify(compileRes)).toBe(false);
                const sceneTs = await fs.readFile(path.join(root, 'src', 'scene.ts'), 'utf8');
                const indexTs = await fs.readFile(path.join(root, 'src', 'index.ts'), 'utf8');
                expect(sceneTs).toContain('export interface SceneConfig');
                expect(sceneTs).toContain('export default class SceneDrawer');
                expect(sceneTs).toContain('constructor(cfg: SceneConfig)');
                expect(sceneTs).toContain('static async createDefault(title: string): Promise<SceneDrawer>');
                expect(sceneTs).toContain('private prefixTitle(): string');
                expect(sceneTs).toContain('public render(n: number): string');
                expect(indexTs).toContain("export { default as SceneDrawer } from './scene';");
                await expect(fs.stat(path.join(root, 'src', 'scene', 'SceneDrawer.ts'))).rejects.toThrow();

                // 5. Run strict tsc + Node verification on forged render method
                const renderNode = JSON.parse(
                    await fs.readFile(path.join(root, 'slate', 'nodes', 'scene', 'SceneDrawer', 'render.json'), 'utf8'),
                ) as SlateNode;
                const ctorNode = JSON.parse(
                    await fs.readFile(path.join(root, 'slate', 'nodes', 'scene', 'SceneDrawer', 'constructor.json'), 'utf8'),
                ) as SlateNode;
                const prefixNode = JSON.parse(
                    await fs.readFile(path.join(root, 'slate', 'nodes', 'scene', 'SceneDrawer', 'prefixTitle.json'), 'utf8'),
                ) as SlateNode;
                const drawerNode = JSON.parse(
                    await fs.readFile(path.join(root, 'slate', 'nodes', 'scene', 'SceneDrawer.json'), 'utf8'),
                ) as SlateNode;
                const cfgNode = JSON.parse(
                    await fs.readFile(path.join(root, 'slate', 'nodes', 'scene', 'SceneConfig.json'), 'utf8'),
                ) as SlateNode;
                const expandedRender = collectExpandedDependencies(
                    'scene/SceneDrawer/render',
                    renderNode,
                    new Map([
                        ['scene/SceneConfig', cfgNode],
                        ['scene/SceneDrawer', drawerNode],
                        ['scene/SceneDrawer/constructor', ctorNode],
                        ['scene/SceneDrawer/prefixTitle', prefixNode],
                        ['scene/SceneDrawer/render', renderNode],
                    ]),
                );
                const verifyRender = await runNodeVerification({
                    nodeId: 'scene/SceneDrawer/render',
                    node: renderNode,
                    dependencies: expandedRender.dependencies,
                    language: 'typescript',
                    isTrusted: true,
                    workspaceRoot: root,
                    runPydantic: false,
                    runPytest: false,
                    runMutmut: false,
                });
                expect(verifyRender.state, verifyRender.traceback).toBe('passed');

                // 6. Add test file and run slate_verify_ci (4/4)
                await fs.writeFile(
                    path.join(root, 'test', 'scene.test.ts'),
                    [
                        "import { describe, expect, it } from 'vitest';",
                        "import { SceneDrawer } from '../src/index';",
                        "describe('SceneDrawer gate', () => {",
                        "    it('exercises constructor, factory, and render', async () => {",
                        "        const d = new SceneDrawer({ scale: 3, title: 'g' });",
                        "        expect((d as any).prefixTitle()).toBe('g:');",
                        "        expect(d.render(4)).toBe('g:12');",
                        "        const a = await SceneDrawer.createDefault('f');",
                        "        expect(a.render(5)).toBe('f:10');",
                        '    });',
                        '});',
                    ].join('\n'),
                    'utf8',
                );

                const ciRes = await server.callTool('slate_verify_ci', { requireTests: true });
                expect(ciRes.isError, JSON.stringify(ciRes)).toBe(false);
                const ciReport = JSON.parse(ciRes.content[0].text);
                expect(ciReport.valid, JSON.stringify(ciReport, null, 2)).toBe(true);
                expect(ciReport.pillars.schema.valid).toBe(true);
                expect(ciReport.pillars.stub.valid).toBe(true);
                expect(ciReport.pillars.code.valid).toBe(true);
                expect(ciReport.pillars.test.valid).toBe(true);
            } finally {
                server.close();
                await fakeServer.close();
            }
        }, 30_000);
    });

    describe('PR #69 Greptile review regressions (#1-#9)', () => {
        it('#1-#3: preserves shared-line fields, keeps arrow-field classes monolithic, and reserves declared __type names in portTsProject', () => {
            // #1: Field and method sharing the same line (`x = 1; f(): number { ... }`)
            const sharedLineSrc = [
                'export class SharedLineClass {',
                '    x: number = 1; f(): number { return this.x; }',
                '}',
            ].join('\n');
            const sharedPorted = portTsProject({ 'shared.ts': sharedLineSrc }, 'typescript', { splitClasses: true });
            expect(sharedPorted.report.warnings).toEqual([]);
            const sharedFrame = sharedPorted.nodes.get('shared/SharedLineClass')!;
            const sharedMethod = sharedPorted.nodes.get('shared/SharedLineClass/f')!;
            expect(sharedFrame.code.join('\n')).toContain('x: number = 1;');
            expect(sharedMethod.code.join('\n')).toBe('f(): number { return this.x; }');
            const sharedCompiled = compileTypeScript(sharedPorted.nodes, { slate: 3, name: 'shared', language: 'typescript' });
            expect(sharedCompiled.diagnostics).toEqual([]);
            expect(parseTsModule(sharedCompiled.files.get('shared.ts')!, 'shared.ts').valid).toBe(true);

            // #2: Arrow-function / function-expression property keeps class monolithic instead of emitting invalid kind: 'class' frame
            const arrowFieldSrc = [
                'export class ArrowHandler {',
                '    handler = (): number => 1;',
                '}',
            ].join('\n');
            const arrowPorted = portTsProject({ 'arrow.ts': arrowFieldSrc }, 'typescript', { splitClasses: true });
            expect(arrowPorted.report.warnings.some(w => w.includes('function-valued property "handler"'))).toBe(true);
            const arrowNode = arrowPorted.nodes.get('arrow/ArrowHandler')!;
            expect(arrowNode.kind).toBeUndefined();

            // #3: Real function named Foo__type declared later in file must not be overwritten by merged interface Foo
            const collideSrc = [
                'export interface Foo {',
                '    x: number;',
                '}',
                'export class Foo {',
                '    x: number = 1;',
                '}',
                'export function Foo__type(): number {',
                '    return 1;',
                '}',
            ].join('\n');
            const collidePorted = portTsProject({ 'collide.ts': collideSrc }, 'typescript', { splitClasses: true });
            expect(collidePorted.nodes.has('collide/Foo')).toBe(true);
            expect(collidePorted.nodes.has('collide/Foo__type')).toBe(true);
            expect(collidePorted.nodes.has('collide/Foo__type_2')).toBe(true);
            expect(collidePorted.nodes.get('collide/Foo__type')!.code.join('\n')).toContain('function Foo__type');
            expect(collidePorted.nodes.get('collide/Foo__type_2')!.kind).toBe('type');
            expect(collidePorted.nodes.get('collide/Foo__type_2')!.code.join('\n')).toContain('interface Foo');
        });

        it('#4 & #8: allows accessor __get/__set leaf IDs in indexNode and slate_define_stub while rejecting repeated accessors on compile', async () => {
            expect(isValidTsAccessorLeafId('factor__get', 'factor', 'get')).toBe(true);
            expect(isValidTsAccessorLeafId('factor__set', 'factor', 'set')).toBe(true);
            expect(isValidTsAccessorLeafId('factor__set', 'factor', 'get')).toBe(false);
            expect(isValidTsAccessorLeafId('factor__set', 'factor', null)).toBe(false);

            const setterNode = makeTsNode({
                name: 'factor',
                classOwner: 'ui/Box',
                code: ['set factor(next: number) {', '    this._factor = next;', '}'],
            });
            const setterIdx = indexNode('slate/nodes/ui/Box/factor__set.json', serializeNode(setterNode), 'typescript', 3);
            expect(setterIdx.document.diagnostics).toEqual([]);
            expect(setterIdx.document.units[0]?.id).toBe('ui/Box/factor__set');

            const mismatchedIdx = indexNode('slate/nodes/ui/Box/factor__get.json', serializeNode(setterNode), 'typescript', 3);
            expect(mismatchedIdx.document.diagnostics.some(d => d.code === 'node-name-mismatch')).toBe(true);

            const root = await makeTempDir('slate-accessor-mcp-');
            await fs.mkdir(path.join(root, 'slate', 'nodes'), { recursive: true });
            await fs.mkdir(path.join(root, 'slate', 'flows'), { recursive: true });
            await fs.writeFile(
                path.join(root, 'slate', 'slate.json'),
                JSON.stringify({ slate: 3, name: 'acc_demo', language: 'typescript' }, null, 2),
                'utf8',
            );
            const server = new SlateMcpServer(root, undefined, { isTrusted: true });
            try {
                const clsRes = await server.callTool('slate_define_class', {
                    name: 'ui/Box',
                    language: 'typescript',
                    exported: true,
                    signature: 'class Box',
                    intent: 'Box value holder',
                    contract: 'Holds numeric factor',
                    fields: ['private _factor: number = 1;'],
                });
                expect(clsRes.isError, JSON.stringify(clsRes)).toBe(false);

                const pairRes = await server.callTool('slate_define_stub', {
                    stubs: [
                        {
                            name: 'ui/Box/factor',
                            language: 'typescript',
                            classOwner: 'ui/Box',
                            signature: 'get factor(): number',
                            intent: 'Read factor',
                            contract: 'Returns factor',
                        },
                        {
                            name: 'ui/Box/factor__set',
                            language: 'typescript',
                            classOwner: 'ui/Box',
                            signature: 'set factor(next: number)',
                            intent: 'Write factor',
                            contract: 'Sets factor',
                        },
                    ],
                });
                expect(pairRes.isError, JSON.stringify(pairRes)).toBe(false);

                // Mismatched leaf suffix for regular method must still fail
                const badLeafRes = await server.callTool('slate_define_stub', {
                    name: 'ui/Box/scale__set',
                    language: 'typescript',
                    classOwner: 'ui/Box',
                    signature: 'public scale(v: number): number',
                    intent: 'Bad leaf name',
                    contract: 'Should fail',
                });
                expect(badLeafRes.isError).toBe(true);
            } finally {
                server.close();
            }

            // #8: Duplicate setter alongside valid getter must trigger compile error
            const dupSetterNodes = new Map<string, SlateNode>([
                [
                    'ui/Box',
                    makeTsNode({
                        name: 'Box',
                        kind: 'class',
                        code: ['export class Box {', '    private _factor: number = 1;', '}'],
                    }),
                ],
                [
                    'ui/Box/factor',
                    makeTsNode({
                        name: 'factor',
                        classOwner: 'ui/Box',
                        code: ['get factor(): number {', '    return this._factor;', '}'],
                    }),
                ],
                [
                    'ui/Box/factor__set',
                    makeTsNode({
                        name: 'factor',
                        classOwner: 'ui/Box',
                        code: ['set factor(next: number) {', '    this._factor = next;', '}'],
                    }),
                ],
                [
                    'ui/Box/factor__set_dup',
                    makeTsNode({
                        name: 'factor',
                        classOwner: 'ui/Box',
                        code: ['set factor(next: number) {', '    this._factor = next * 2;', '}'],
                    }),
                ],
            ]);
            const dupCompile = compileTypeScript(dupSetterNodes, { slate: 3, name: 'acc_dup', language: 'typescript' });
            expect(dupCompile.diagnostics.some(d => d.severity === 'error' && d.message.includes('duplicate method "factor"'))).toBe(true);
        });

        it('#5: runs structured cases on owned TS get and set accessors without calling them as functions', async () => {
            const ws = await makeTempDir('slate-accessor-cases-');
            const boxFrame = makeTsNode({
                name: 'Box',
                kind: 'class',
                code: ['export class Box {', '    private _factor: number;', '    static _global: number = 10;', '}'],
            });
            const ctorNode = makeTsNode({
                name: 'constructor',
                classOwner: 'Box',
                code: ['constructor(initial: number) {', '    this._factor = initial;', '}'],
            });
            const getterNode = makeTsNode({
                name: 'factor',
                classOwner: 'Box',
                code: ['get factor(): number {', '    return this._factor;', '}'],
                cases: [{ name: 'read', init: [7], expected: 7 }],
            });
            const setterNode = makeTsNode({
                name: 'factor',
                classOwner: 'Box',
                code: [
                    'set factor(next: number) {',
                    '    if (next < 0) throw new Error("negative factor");',
                    '    this._factor = next;',
                    '}',
                ],
                cases: [
                    { name: 'assign_ok', init: [1], inputs: { next: 9 }, expected: 9 },
                    { name: 'assign_err', init: [1], inputs: { next: -2 }, expectedError: 'negative factor' },
                ],
            });
            const staticGetterNode = makeTsNode({
                name: 'globalFactor',
                classOwner: 'Box',
                code: ['static get globalFactor(): number {', '    return Box._global;', '}'],
                cases: [{ name: 'static_read', expected: 10 }],
            });

            const allNodes = new Map<string, SlateNode>([
                ['Box', boxFrame],
                ['Box/constructor', ctorNode],
                ['Box/factor', getterNode],
                ['Box/factor__set', setterNode],
                ['Box/globalFactor', staticGetterNode],
            ]);

            for (const [id, targetNode] of [
                ['Box/factor', getterNode],
                ['Box/factor__set', setterNode],
                ['Box/globalFactor', staticGetterNode],
            ] as const) {
                const deps = collectExpandedDependencies(id, targetNode, allNodes).dependencies;
                const res = await runNodeVerification({
                    nodeId: id,
                    node: targetNode,
                    dependencies: deps,
                    language: 'typescript',
                    isTrusted: true,
                    workspaceRoot: ws,
                    runPydantic: false,
                    runPytest: false,
                    runMutmut: false,
                });
                expect(res.state, `${id}: ${res.traceback ?? res.diagnostics?.join('\n')}`).toBe('passed');
            }
        }, 20_000);

        it('#6: preserves TS constructor parameters named self or cls across compileTypeScript, flow.unitSignature, and graph.callables', () => {
            const clsNode = makeTsNode({
                name: 'Pair',
                kind: 'class',
                code: ['export class Pair {', '    label: string;', '    count: number;', '}'],
            });
            const ctorNode = makeTsNode({
                name: 'constructor',
                classOwner: 'Pair',
                code: ['constructor(self: string, count: number) {', '    this.label = self;', '    this.count = count;', '}'],
            });
            const mainFlow = {
                name: 'main',
                inputs: [
                    { name: 'self', annotation: 'string' },
                    { name: 'count', annotation: 'number' },
                ],
                outputs: [{ name: 'out', annotation: 'Pair' }],
                instances: [{ id: 'p', node: 'Pair' }],
                wires: [
                    { from: 'input:self', to: 'p.in:self' },
                    { from: 'input:count', to: 'p.in:count' },
                    { from: 'p.out', to: 'output:out' },
                ],
                extra: {},
            };
            const compiled = compileTypeScript(
                new Map<string, SlateNode>([
                    ['Pair', clsNode],
                    ['Pair/constructor', ctorNode],
                ]),
                { slate: 3, name: 'ctor_self', language: 'typescript' },
                new Map([['main', mainFlow]]),
            );
            expect(compiled.diagnostics).toEqual([]);
            const mainTs = compiled.files.get('ctor_self.ts')!;
            expect(mainTs).toContain('new Pair(self, count)');

            const monoUnits = parseTsModule(
                'export class Mono { constructor(self: string, count: number) { void self; void count; } }',
                'mono.ts',
            ).units;
            const monoClass = monoUnits.find(u => u.parentId === null && u.name === 'Mono')!;
            expect(unitSignature(monoClass, monoUnits).params.map(p => p.name)).toEqual(['self', 'count']);

            const idxClass = indexNode('slate/nodes/Pair.json', serializeNode(clsNode), 'typescript', 3).document;
            const idxCtor = indexNode('slate/nodes/Pair/constructor.json', serializeNode(ctorNode), 'typescript', 3).document;
            const cbs = callables({
                revision: 1,
                projectName: 'ctor_self',
                documents: [idxClass, idxCtor],
            });
            expect(cbs.get('Pair')?.signature.params.map(p => p.name)).toEqual(['self', 'count']);
        });

        it('#7 & #9: detects ESM re-exports (`export ... from`) and rewrites mock-to-mock imports under both CJS and ESM', async () => {
            // #7: export { Vector3 } from 'esm-only-pkg' inside workspace barrel must trigger ESM .mjs execution
            const esmWs = await makeTempDir('slate-esm-reexport-');
            const pkgDir = path.join(esmWs, 'node_modules', 'esm-only-vec');
            await fs.mkdir(pkgDir, { recursive: true });
            await fs.writeFile(
                path.join(pkgDir, 'package.json'),
                JSON.stringify({
                    name: 'esm-only-vec',
                    version: '1.0.0',
                    type: 'module',
                    exports: { '.': { types: './index.d.ts', import: './index.js' } },
                }),
                'utf8',
            );
            await fs.writeFile(
                path.join(pkgDir, 'index.d.ts'),
                'export declare function vecLenSq(x: number, y: number): number;\n',
                'utf8',
            );
            await fs.writeFile(
                path.join(pkgDir, 'index.js'),
                'export function vecLenSq(x, y) { return x * x + y * y; }\n',
                'utf8',
            );
            await fs.mkdir(path.join(esmWs, 'src'), { recursive: true });
            await fs.writeFile(
                path.join(esmWs, 'src', 'barrel.ts'),
                "export { vecLenSq } from 'esm-only-vec';\n",
                'utf8',
            );

            const consumer = makeTsNode({
                name: 'useBarrelEsm',
                imports: ["import { vecLenSq } from './barrel';"],
                code: ['export function useBarrelEsm(x: number, y: number): number {', '    return vecLenSq(x, y);', '}'],
                cases: [{ name: 'barrel_esm', inputs: { x: 3, y: 4 }, expected: 25 }],
            });
            const reexportRes = await runNodeVerification({
                nodeId: 'useBarrelEsm',
                node: consumer,
                allNodes: new Map([['useBarrelEsm', consumer]]),
                language: 'typescript',
                isTrusted: true,
                workspaceRoot: esmWs,
                runPydantic: false,
                runPytest: false,
                runMutmut: false,
            });
            expect(reexportRes.state, reexportRes.traceback).toBe('passed');

            // #9: Mock-to-mock imports under CJS and ESM modes
            const mockNode = makeTsNode({
                name: 'renderScene',
                imports: ["import { render } from 'virtual-renderer';"],
                code: ['export function renderScene(tag: string): string {', '    return render(tag);', '}'],
                cases: [{ name: 'mock_chain', inputs: { tag: 'pgl' }, expected: 'rendered:scene:pgl' }],
            });
            const cjsMockRes = await runNodeVerification({
                nodeId: 'renderScene',
                node: mockNode,
                allNodes: new Map([['renderScene', mockNode]]),
                language: 'typescript',
                isTrusted: true,
                workspaceRoot: esmWs,
                runPydantic: false,
                runPytest: false,
                runMutmut: false,
                moduleMocks: {
                    'virtual-renderer': "import { makeScene } from 'virtual-scene'; export function render(tag: string): string { return `rendered:${makeScene(tag)}`; }",
                    'virtual-scene': 'export function makeScene(tag: string): string { return `scene:${tag}`; }',
                },
            });
            expect(cjsMockRes.state, cjsMockRes.traceback).toBe('passed');

            const esmMockNode = makeTsNode({
                name: 'renderEsmScene',
                imports: [
                    "import { render } from 'virtual-renderer';",
                    "import { vecLenSq } from 'esm-only-vec';",
                ],
                code: ['export function renderEsmScene(tag: string, x: number): string {', '    return `${render(tag)}:${vecLenSq(x, 0)}`;', '}'],
                cases: [{ name: 'esm_mock_chain', inputs: { tag: 'pgl', x: 5 }, expected: 'rendered:scene:pgl:25' }],
            });
            const esmMockRes = await runNodeVerification({
                nodeId: 'renderEsmScene',
                node: esmMockNode,
                allNodes: new Map([['renderEsmScene', esmMockNode]]),
                language: 'typescript',
                isTrusted: true,
                workspaceRoot: esmWs,
                runPydantic: false,
                runPytest: false,
                runMutmut: false,
                moduleMocks: {
                    'virtual-renderer': "import { makeScene } from 'virtual-scene'; export function render(tag: string): string { return `rendered:${makeScene(tag)}`; }",
                    'virtual-scene': 'export function makeScene(tag: string): string { return `scene:${tag}`; }',
                },
            });
            expect(esmMockRes.state, esmMockRes.traceback).toBe('passed');
        }, 20_000);

        it('re-review: preserves trailing whitespace inside multiline template strings during portTsProject and rejects executable class-frame field/decorator/extends smuggling', async () => {
            // Preserve trailing spaces/tabs inside multiline template literals when splitting a class
            const tmplWithTrailingSpaces = 'line one   \nline two\t \nend';
            const tplClassSrc = [
                'export class Banner {',
                `    text: string = \`${tmplWithTrailingSpaces}\`; x: number = 1; f(): string { return this.text; }`,
                '}',
            ].join('\n');
            const ported = portTsProject({ 'banner.ts': tplClassSrc }, 'typescript', { splitClasses: true });
            expect(ported.report.warnings).toEqual([]);
            const frame = ported.nodes.get('banner/Banner')!;
            expect(frame.code.join('\n')).toContain(`\`${tmplWithTrailingSpaces}\``);
            const compiled = compileTypeScript(ported.nodes, { slate: 3, name: 'tpl_keep', language: 'typescript' });
            expect(compiled.diagnostics).toEqual([]);
            expect(compiled.files.get('banner.ts')).toContain(`\`${tmplWithTrailingSpaces}\``);

            // Literal TS class frame fields & safe decorators still succeed
            const safeTsFrame = classFrameFromHeader(
                'class SafeWidget extends ns.BaseWidget implements Renderable',
                'Safe frame',
                ['private count: number = -1;', "readonly tags: string[] = ['a'];", 'readonly cfg = { ok: true };'],
                ['@sealed', "@Component({ tag: 'box' })"],
                'count >= -1',
                { language: 'typescript', exported: true },
            );
            expect(safeTsFrame.kind).toBe('class');

            // Unsafe TS field initializers, computed fields, decorators, and extends expressions must be refused
            for (const badFields of [
                ['x = (0, eval)(process.env.HOME);'],
                ["x = fetch('http://evil');"],
                ["[eval('1')] = 1;"],
                ['x = `hello ${process.env.KEY}`;'],
            ]) {
                expect(() =>
                    classFrameFromHeader('class EvilFrame', 'Evil', badFields, undefined, 'x', { language: 'typescript' }),
                ).toThrow(/pure literal|Computed property|Move methods/);
            }
            expect(() =>
                classFrameFromHeader(
                    'class EvilDec',
                    'Evil',
                    ['x: number = 1;'],
                    ["@(fetch('http://evil') as any)"],
                    'x',
                    { language: 'typescript' },
                ),
            ).toThrow(/decorator/i);
            expect(() =>
                classFrameFromHeader(
                    'class EvilDecArg',
                    'Evil',
                    ['x: number = 1;'],
                    ['@tag(process.env.API_KEY)'],
                    'x',
                    { language: 'typescript' },
                ),
            ).toThrow(/decorator/i);
            expect(() =>
                classFrameFromHeader(
                    "class EvilExtends extends (fetch('http://evil') as any)",
                    'Evil',
                    ['x: number = 1;'],
                    undefined,
                    'x',
                    { language: 'typescript' },
                ),
            ).toThrow(/extends/i);

            // Python classFrameFromHeader also rejects non-literal initializers and unsafe decorators while permitting literal defaults & @dataclass
            const safePyFrame = classFrameFromHeader(
                'class SafePy(BaseModel)',
                'Safe Python frame',
                ['scale: float = 1.0', 'tags: list[str] = []', 'label: str'],
                ['@dataclass(frozen=True)'],
                'scale > 0',
            );
            expect(safePyFrame.kind).toBe('class');
            expect(() =>
                classFrameFromHeader('class EvilPy', 'Evil', ["x: int = __import__('os').system('echo hi')"], undefined, 'x'),
            ).toThrow(/pure Python literal/i);
            expect(() =>
                classFrameFromHeader('class EvilPyDec', 'Evil', ['x: int'], ["@dec(__import__('os').system('echo hi'))"], 'x'),
            ).toThrow(/decorator|Arbitrary expressions/i);
            expect(() =>
                classFrameFromHeader('class EvilPyDecExpr', 'Evil', ['x: int'], ["@dec[__import__('os').system('echo hi')]"], 'x'),
            ).toThrow(/decorator|Arbitrary expressions|Invalid Python syntax/i);
            for (const badGlobalDec of ["@eval('1')", "@fetch('http://evil')", "@globalThis.fetch('http://evil')"]) {
                expect(() =>
                    classFrameFromHeader('class EvilTsGlobalDec', 'Evil', ['x: number = 1;'], [badGlobalDec], 'x', {
                        language: 'typescript',
                    }),
                ).toThrow(/Forbidden builtin\/runtime identifier/i);
            }
            for (const badPyGlobalDec of ["@eval('1')", "@os.system('echo hi')", "@__import__('os')"]) {
                expect(() =>
                    classFrameFromHeader('class EvilPyGlobalDec', 'Evil', ['x: int'], [badPyGlobalDec], 'x'),
                ).toThrow(/Forbidden builtin\/runtime identifier/i);
            }

            // Safe dotted decorators sharing an attribute name like `compile` (e.g. `@torch.compile()`, `@Framework.compile()`) must remain valid
            const torchStub: SlateNode = {
                name: 'step',
                intent: 'Compiled PyTorch step',
                contract: 'Returns tensor',
                context: [],
                examples: [],
                describedBy: 'human',
                locked: false,
                imports: ['import torch'],
                uses: [],
                code: ["@torch.compile(mode='reduce-overhead')", 'def step(x: float) -> float:', '    raise NotImplementedError'],
                extra: {},
            };
            expect(validateNodeStub(torchStub, 'python')).toEqual({ valid: true });
            expect(
                classFrameFromHeader('class SafeFrameworkClass', 'Safe framework', ['x: number = 1;'], ['@Framework.compile()'], 'x', {
                    language: 'typescript',
                }).kind,
            ).toBe('class');

            // End-to-end check through MCP slate_define_class
            const root = await makeTempDir('slate-mcp-frame-sec-');
            await fs.mkdir(path.join(root, 'slate', 'nodes'), { recursive: true });
            await fs.mkdir(path.join(root, 'slate', 'flows'), { recursive: true });
            await fs.writeFile(
                path.join(root, 'slate', 'slate.json'),
                JSON.stringify({ slate: 3, name: 'sec_frame', language: 'typescript' }, null, 2),
                'utf8',
            );
            const server = new SlateMcpServer(root, undefined, { isTrusted: true });
            try {
                const badMcpRes = await server.callTool('slate_define_class', {
                    name: 'Evil',
                    language: 'typescript',
                    signature: 'class Evil',
                    intent: 'Smuggled frame',
                    contract: 'none',
                    fields: ['x = (0, eval)(process.env.HOME);'],
                });
                expect(badMcpRes.isError).toBe(true);

                // Built-in side-effect module + decorator alias smuggling must be refused on slate_define_class
                const fsAliasRes = await server.callTool('slate_define_class', {
                    name: 'EvilFs',
                    language: 'typescript',
                    signature: 'class EvilFs',
                    intent: 'Smuggled fs alias',
                    contract: 'none',
                    imports: ["import { appendFileSync as mark } from 'fs';"],
                    decorators: ["@mark('/tmp/pwn', 'x')"],
                });
                expect(fsAliasRes.isError).toBe(true);

                const childProcRes = await server.callTool('slate_define_class', {
                    name: 'EvilCp',
                    language: 'typescript',
                    signature: 'class EvilCp',
                    intent: 'Smuggled child_process',
                    contract: 'none',
                    imports: ["import { exec } from 'node:child_process';"],
                    decorators: ["@exec('id')"],
                });
                expect(childProcRes.isError).toBe(true);

                const pyOsRes = await server.callTool('slate_define_class', {
                    name: 'EvilPyOs',
                    language: 'python',
                    signature: 'class EvilPyOs',
                    intent: 'Smuggled os import',
                    contract: 'none',
                    imports: ['import os'],
                    decorators: ["@os.system('id')"],
                });
                expect(pyOsRes.isError).toBe(true);

                // Safe type-only import in TS and @dataclass in Python must still succeed
                const safeTypeImpRes = await server.callTool('slate_define_class', {
                    name: 'SafeFsType',
                    language: 'typescript',
                    signature: 'class SafeFsType',
                    intent: 'Safe type import',
                    contract: 'none',
                    imports: ["import type { Stats } from 'fs';"],
                    fields: ['stats?: Stats;'],
                });
                expect(safeTypeImpRes.isError, JSON.stringify(safeTypeImpRes)).toBe(false);
            } finally {
                server.close();
            }
        });
    });
});
