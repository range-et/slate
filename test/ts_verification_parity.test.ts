import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
    collectExpandedDependencies,
    runNodeVerification,
} from '../vscode-extension/src/verification_runner';
import type { SlateNode } from '../vscode-extension/src/slate_folder';

function makeTsNode(overrides?: Partial<SlateNode>): SlateNode {
    return {
        name: 'sample',
        language: 'typescript',
        intent: 'Sample TypeScript node',
        contract: 'Returns expected output',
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

describe('TypeScript/JavaScript #63 Parity: imports forwarding, _prelude auto-injection, and workspace relative imports', () => {
    const tempDirs: string[] = [];

    afterEach(() => {
        for (const dir of tempDirs.splice(0)) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    function makeTempWorkspace(prefix: string): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
        tempDirs.push(dir);
        return dir;
    }

    function installCryptoAndTestTypes(workspaceRoot: string): void {
        const nodeTypesDir = path.join(workspaceRoot, 'node_modules', '@types', 'node');
        fs.mkdirSync(nodeTypesDir, { recursive: true });
        fs.writeFileSync(
            path.join(nodeTypesDir, 'package.json'),
            JSON.stringify({ name: '@types/node', types: 'index.d.ts' }),
            'utf8',
        );
        fs.writeFileSync(
            path.join(nodeTypesDir, 'index.d.ts'),
            [
                "declare module 'crypto' {",
                '    export interface Hash {',
                '        update(data: string): Hash;',
                "        digest(encoding: 'hex'): string;",
                '    }',
                '    export function createHash(algorithm: string): Hash;',
                '}',
            ].join('\n'),
            'utf8',
        );

        const extTypesDir = path.join(workspaceRoot, 'node_modules', 'ext_types');
        fs.mkdirSync(extTypesDir, { recursive: true });
        fs.writeFileSync(
            path.join(extTypesDir, 'package.json'),
            JSON.stringify({ name: 'ext_types', main: 'index.js', types: 'index.d.ts' }),
            'utf8',
        );
        fs.writeFileSync(path.join(extTypesDir, 'index.js'), 'exports.unusedFn = () => 1;\n', 'utf8');
        fs.writeFileSync(
            path.join(extTypesDir, 'index.d.ts'),
            [
                'export type DigestInput = string;',
                'export declare function unusedFn(): number;',
            ].join('\n'),
            'utf8',
        );
    }

    describe('F-04: node.imports forwarding to testSource', () => {
        it('forwards referenced non-relative node.imports (named, namespace, type-only) into node.check and cases without duplicating check imports or test-runner imports', async () => {
            const workspaceRoot = makeTempWorkspace('slate-ts-f04-');
            installCryptoAndTestTypes(workspaceRoot);

            const target = makeTsNode({
                name: 'sha256Hex',
                imports: [
                    "import { createHash } from 'crypto';",
                    "import * as crypto from 'crypto';",
                    "import type { DigestInput } from 'ext_types';",
                    "import { unusedFn } from 'ext_types';",
                    "import { test, expect } from 'vitest';",
                ],
                code: [
                    'export function sha256Hex(input: string): string {',
                    '    void unusedFn;',
                    "    return createHash('sha256').update(input).digest('hex');",
                    '}',
                ],
                check: [
                    "import { createHash } from 'crypto';",
                    "test('forwarded namespace and type-only imports without duplicating createHash', () => {",
                    "    const payload: DigestInput = 'slate';",
                    "    const viaNamed = createHash('sha256').update(payload).digest('hex');",
                    "    const viaNs = crypto.createHash('sha256').update(payload).digest('hex');",
                    '    expect(sha256Hex(payload)).toBe(viaNamed);',
                    '    expect(sha256Hex(payload)).toBe(viaNs);',
                    '});',
                ],
                cases: [
                    {
                        name: 'case_uses_forwarded_crypto',
                        code: "expect(sha256Hex('abc')).toBe(crypto.createHash('sha256').update('abc').digest('hex'));",
                    },
                ],
            });

            const res = await runNodeVerification({
                workspaceRoot,
                node: target,
                nodeId: 'security/sha256Hex',
                isTrusted: true,
                language: 'typescript',
                timeoutMs: 20_000,
            });
            expect(res.state, res.traceback).toBe('passed');
            expect(res.pydanticValid).toBe(true);
            expect(res.testsPassed).toBe(2);
            expect(res.testsTotal).toBe(2);
        }, 25_000);

        it('does not forward type-only node.imports when test only references a value-exported dependency of the same name', async () => {
            const workspaceRoot = makeTempWorkspace('slate-ts-f04-type-vs-val-');
            installCryptoAndTestTypes(workspaceRoot);

            const valDep = makeTsNode({
                name: 'DigestInput',
                kind: 'prelude',
                code: ['export const DigestInput = "runtime-tag";'],
            });
            const target = makeTsNode({
                name: 'tagValue',
                context: ['pkg/DigestInput'],
                imports: ["import type { DigestInput } from 'ext_types';"],
                code: [
                    'export function tagValue(v: DigestInput): string {',
                    '    return `val:${v}`;',
                    '}',
                ],
                check: [
                    "test('uses dep value DigestInput without colliding with type-only node.import', () => {",
                    "    expect(tagValue('ok')).toBe('val:ok');",
                    "    expect(DigestInput).toBe('runtime-tag');",
                    '});',
                ],
            });

            const res = await runNodeVerification({
                workspaceRoot,
                node: target,
                nodeId: 'pkg/tagValue',
                dependencies: new Map([['pkg/DigestInput', valDep]]),
                isTrusted: true,
                language: 'typescript',
                timeoutMs: 20_000,
            });
            expect(res.state, res.traceback).toBe('passed');
            expect(res.pydanticValid).toBe(true);
        }, 25_000);
    });

    describe('F-35, F-17, F-37: same-folder TS _prelude auto-injection', () => {
        it('auto-injects same-folder _prelude when omitted from uses/context and exposes exported values and types to impl and node.check', async () => {
            const workspaceRoot = makeTempWorkspace('slate-ts-prelude-');
            const rootPrelude = makeTsNode({
                name: '_prelude',
                kind: 'prelude',
                code: ['export const ROOT_BIAS = 100;'],
            });
            const pkgPrelude = makeTsNode({
                name: '_prelude',
                kind: 'prelude',
                code: [
                    'export interface ScaleCfg { readonly factor: number; }',
                    'export const PKG_BIAS = 7;',
                ],
            });
            const otherPrelude = makeTsNode({
                name: '_prelude',
                kind: 'prelude',
                code: ['export const OTHER_BIAS = 999;'],
            });
            const target = makeTsNode({
                name: 'scaleWithBias',
                uses: [],
                context: [],
                code: [
                    'export function scaleWithBias(x: number, cfg: ScaleCfg): number {',
                    '    return x * cfg.factor + PKG_BIAS;',
                    '}',
                ],
                check: [
                    "test('uses same-folder _prelude interface and constant in check', () => {",
                    '    const cfg: ScaleCfg = { factor: 3 };',
                    '    expect(scaleWithBias(4, cfg)).toBe(12 + PKG_BIAS);',
                    '});',
                ],
            });

            const allNodes = new Map<string, SlateNode>([
                ['_prelude', rootPrelude],
                ['math/_prelude', pkgPrelude],
                ['other/_prelude', otherPrelude],
                ['math/scaleWithBias', target],
            ]);

            const { dependencies } = collectExpandedDependencies('math/scaleWithBias', target, allNodes);
            expect(dependencies.has('math/_prelude')).toBe(true);
            expect(dependencies.has('_prelude')).toBe(false);
            expect(dependencies.has('other/_prelude')).toBe(false);

            const res = await runNodeVerification({
                workspaceRoot,
                node: target,
                nodeId: 'math/scaleWithBias',
                dependencies,
                isTrusted: true,
                language: 'typescript',
                timeoutMs: 20_000,
            });
            expect(res.state, res.traceback).toBe('passed');
            expect(res.pydanticValid).toBe(true);
            expect(res.testsPassed).toBe(1);
        }, 25_000);
    });

    describe('F-36, F-52: relative workspace import resolution', () => {
        it('resolves relative workspace imports in src/<pkg>/ and chained nested helpers under strict tsc and Node execution', async () => {
            const workspaceRoot = makeTempWorkspace('slate-ts-rel-src-');
            const srcPkgDir = path.join(workspaceRoot, 'src', 'pkg', 'math');
            const srcSubDir = path.join(srcPkgDir, 'sub');
            fs.mkdirSync(srcSubDir, { recursive: true });

            fs.writeFileSync(
                path.join(workspaceRoot, 'src', 'pkg', 'shared.ts'),
                'export const SHARED_OFFSET = 5;\n',
                'utf8',
            );
            fs.writeFileSync(
                path.join(srcSubDir, 'base.ts'),
                [
                    "import { SHARED_OFFSET } from '../../shared';",
                    'export interface Pair { left: number; right: number; }',
                    'export function baseSum(p: Pair): number {',
                    '    return p.left + p.right + SHARED_OFFSET;',
                    '}',
                ].join('\n'),
                'utf8',
            );
            fs.writeFileSync(
                path.join(srcPkgDir, 'helper.ts'),
                [
                    "import { baseSum, type Pair } from './sub/base';",
                    'export function doubleVal(x: number): number {',
                    '    const pair: Pair = { left: x, right: x };',
                    '    return baseSum(pair);',
                    '}',
                ].join('\n'),
                'utf8',
            );

            const passingNode = makeTsNode({
                name: 'computeDoubled',
                imports: ["import { doubleVal } from './helper';"],
                code: [
                    'export function computeDoubled(n: number): number {',
                    '    return doubleVal(n) + 1;',
                    '}',
                ],
                cases: [{ name: 'basic', input: { n: 4 }, expected: 14 }],
                check: [
                    "import { doubleVal } from './helper';",
                    "test('check can also resolve relative workspace helper', () => {",
                    '    expect(computeDoubled(3)).toBe(12);',
                    '    expect(doubleVal(3)).toBe(11);',
                    '});',
                ],
            });

            const passRes = await runNodeVerification({
                workspaceRoot,
                node: passingNode,
                nodeId: 'pkg/math/computeDoubled',
                isTrusted: true,
                language: 'typescript',
                timeoutMs: 20_000,
            });
            expect(passRes.state, passRes.traceback).toBe('passed');
            expect(passRes.pydanticValid).toBe(true);
            expect(passRes.testsPassed).toBe(2);

            // Strict tsc catches type errors against resolved workspace helper types
            const badTypeNode = makeTsNode({
                name: 'badCall',
                imports: ["import { doubleVal } from './helper';"],
                code: [
                    'export function badCall(s: string): number {',
                    '    return doubleVal(s);',
                    '}',
                ],
                check: ["test('bad', () => { expect(badCall('x')).toBe(0); });"],
            });
            const badTypeRes = await runNodeVerification({
                workspaceRoot,
                node: badTypeNode,
                nodeId: 'pkg/math/badCall',
                isTrusted: true,
                language: 'typescript',
                timeoutMs: 20_000,
            });
            expect(badTypeRes.state).toBe('failed');
            expect(badTypeRes.pydanticValid).toBe(false);
            expect(badTypeRes.traceback).toContain('TS2345');
        }, 30_000);

        it('prioritizes compile.outDir from slate/slate.json over src/ and handles cyclic/index/js workspace helpers', async () => {
            const workspaceRoot = makeTempWorkspace('slate-ts-rel-outdir-');
            fs.mkdirSync(path.join(workspaceRoot, 'slate'), { recursive: true });
            fs.writeFileSync(
                path.join(workspaceRoot, 'slate', 'slate.json'),
                JSON.stringify({
                    slate: 3,
                    name: 'ts_rel_demo',
                    language: 'typescript',
                    compile: { outDir: 'custom_out' },
                }),
                'utf8',
            );

            // Put distinct implementations in src/app/ and custom_out/app/ to verify outDir priority
            const srcAppDir = path.join(workspaceRoot, 'src', 'app');
            const outAppDir = path.join(workspaceRoot, 'custom_out', 'app');
            const outBarrelDir = path.join(outAppDir, 'barrel');
            fs.mkdirSync(srcAppDir, { recursive: true });
            fs.mkdirSync(outBarrelDir, { recursive: true });

            fs.writeFileSync(
                path.join(srcAppDir, 'helper.ts'),
                'export function doubleVal(x: number): number { return x * 100; }\n',
                'utf8',
            );
            fs.writeFileSync(
                path.join(outAppDir, 'helper.ts'),
                [
                    "import { leafScale } from './barrel';",
                    "import { ping } from './cycleA';",
                    'export function doubleVal(x: number): number {',
                    '    return leafScale(x) + ping(0);',
                    '}',
                ].join('\n'),
                'utf8',
            );
            fs.writeFileSync(
                path.join(outBarrelDir, 'index.ts'),
                'export function leafScale(x: number): number { return x * 2; }\n',
                'utf8',
            );
            // Cyclic helpers cycleA <-> cycleB must not infinite-loop
            fs.writeFileSync(
                path.join(outAppDir, 'cycleA.ts'),
                [
                    "import { pong } from './cycleB';",
                    'export function ping(n: number): number {',
                    '    return n <= 0 ? 0 : pong(n - 1);',
                    '}',
                ].join('\n'),
                'utf8',
            );
            fs.writeFileSync(
                path.join(outAppDir, 'cycleB.ts'),
                [
                    "import { ping } from './cycleA';",
                    'export function pong(n: number): number {',
                    '    return n <= 0 ? 1 : ping(n - 1);',
                    '}',
                ].join('\n'),
                'utf8',
            );

            const target = makeTsNode({
                name: 'runCustom',
                imports: ["import { doubleVal } from './helper';"],
                code: [
                    'export function runCustom(x: number): number {',
                    '    return doubleVal(x);',
                    '}',
                ],
                cases: [{ name: 'out_dir_wins', input: { x: 6 }, expected: 12 }],
            });

            const res = await runNodeVerification({
                workspaceRoot,
                node: target,
                nodeId: 'app/runCustom',
                isTrusted: true,
                language: 'typescript',
                timeoutMs: 20_000,
            });
            expect(res.state, res.traceback).toBe('passed');
            expect(res.testsPassed).toBe(1);

            // Also verify JavaScript node resolving a .js workspace helper
            fs.writeFileSync(
                path.join(outAppDir, 'js_util.js'),
                'export function addTen(v) { return v + 10; }\n',
                'utf8',
            );
            const jsNode = makeTsNode({
                name: 'runJsRel',
                language: 'javascript',
                imports: ["import { addTen } from './js_util';"],
                code: [
                    'export function runJsRel(v) {',
                    '    return addTen(v);',
                    '}',
                ],
                cases: [{ name: 'js_ok', input: { v: 5 }, expected: 15 }],
            });
            const jsRes = await runNodeVerification({
                workspaceRoot,
                node: jsNode,
                nodeId: 'app/runJsRel',
                isTrusted: true,
                language: 'javascript',
                timeoutMs: 20_000,
            });
            expect(jsRes.state, jsRes.traceback).toBe('passed');
        }, 30_000);

        it('rejects ../../../outside relative import traversals escaping workspaceRoot cleanly', async () => {
            const outerRoot = makeTempWorkspace('slate-ts-traversal-outer-');
            const workspaceRoot = path.join(outerRoot, 'ws');
            const srcPkgDir = path.join(workspaceRoot, 'src', 'pkg');
            fs.mkdirSync(srcPkgDir, { recursive: true });
            fs.writeFileSync(
                path.join(outerRoot, 'outside.ts'),
                'export const SECRET = 42;\n',
                'utf8',
            );

            const escapingWithTarget = makeTsNode({
                name: 'escapeExisting',
                imports: ["import { SECRET } from '../../../outside';"],
                code: ['export function escapeExisting(): number {', '    return SECRET;', '}'],
                check: ["test('escape', () => { expect(escapeExisting()).toBe(42); });"],
            });
            const resExisting = await runNodeVerification({
                workspaceRoot,
                node: escapingWithTarget,
                nodeId: 'pkg/escapeExisting',
                isTrusted: true,
                language: 'typescript',
                timeoutMs: 20_000,
            });
            expect(resExisting.state).toBe('failed');
            expect(resExisting.diagnostics?.join('\n')).toContain('Path traversal rejected');

            const escapingMissingTarget = makeTsNode({
                name: 'escapeMissing',
                imports: ["import { NOPE } from '../../../../nonexistent_outside';"],
                code: ['export function escapeMissing(): number {', '    return NOPE;', '}'],
                check: ["test('escape2', () => { expect(escapeMissing()).toBe(0); });"],
            });
            const resMissing = await runNodeVerification({
                workspaceRoot,
                node: escapingMissingTarget,
                nodeId: 'pkg/escapeMissing',
                isTrusted: true,
                language: 'typescript',
                timeoutMs: 20_000,
            });
            expect(resMissing.state).toBe('failed');
            expect(resMissing.diagnostics?.join('\n')).toContain('Path traversal rejected');
        }, 25_000);

        it('resolves relative workspace imports for each TS dependency from its own node folder rather than the target folder (P1 #6)', async () => {
            const workspaceRoot = makeTempWorkspace('slate-ts-dep-folder-rel-');
            const srcAppDir = path.join(workspaceRoot, 'src', 'app');
            const srcLibDir = path.join(workspaceRoot, 'src', 'lib');
            fs.mkdirSync(srcAppDir, { recursive: true });
            fs.mkdirSync(srcLibDir, { recursive: true });

            fs.writeFileSync(
                path.join(srcAppDir, 'util.ts'),
                'export function scaleVal(n: number): number { return -1; }\n',
                'utf8',
            );
            fs.writeFileSync(
                path.join(srcLibDir, 'util.ts'),
                'export function scaleVal(n: number): number { return n * 10; }\n',
                'utf8',
            );

            const libHelper = makeTsNode({
                name: 'helper',
                imports: ["import { scaleVal } from './util';"],
                code: [
                    'export function helper(n: number): number {',
                    '    return scaleVal(n);',
                    '}',
                ],
            });
            const appRun = makeTsNode({
                name: 'run',
                uses: ['lib/helper'],
                code: [
                    'export function run(n: number): number {',
                    '    return helper(n);',
                    '}',
                ],
                cases: [
                    { name: 'uses_lib_util', input: { n: 3 }, expected: 30 },
                ],
                check: [
                    "test('resolves lib/helper ./util to src/lib/util.ts', () => {",
                    '    expect(run(3)).toBe(30);',
                    '});',
                ],
            });

            const allNodes = new Map<string, SlateNode>([
                ['app/run', appRun],
                ['lib/helper', libHelper],
            ]);
            const { dependencies } = collectExpandedDependencies('app/run', appRun, allNodes);
            const res = await runNodeVerification({
                workspaceRoot,
                node: appRun,
                nodeId: 'app/run',
                dependencies,
                isTrusted: true,
                language: 'typescript',
                timeoutMs: 20_000,
            });
            expect(res.state, res.traceback).toBe('passed');
            expect(res.pydanticValid).toBe(true);
            expect(res.testsPassed).toBe(2);
        }, 25_000);
    });
});
