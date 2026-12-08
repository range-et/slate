import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

import { validateNodeAst } from '../vscode-extension/src/ci_verifier';
import { parseForgeCandidate } from '../vscode-extension/src/generation';
import {
    BaseLanguageAdapter,
    getLanguageAdapter,
    listRegisteredLanguages,
    registerLanguageAdapter,
} from '../vscode-extension/src/language_adapter';
import { PythonSemanticProvider } from '../vscode-extension/src/adapters/python_language_adapter';
import { TypeScriptSemanticProvider } from '../vscode-extension/src/adapters/ts_language_adapter';
import {
    checkJpl60,
    checkNodeCode,
    indexNode,
    serializeNode,
    validateNodeStub,
} from '../vscode-extension/src/slate_folder';
import type { ParseModuleResult, SourceProposal, UnitParam } from '../vscode-extension/src/harness_protocol';
import type { CanonicalLanguage, CheckNodeCodeOptions, Jpl60CheckResult } from '../vscode-extension/src/language_types';
import type { SlateNode } from '../vscode-extension/src/slate_model';

describe('LanguageAdapter Conformance Suite (#70)', () => {
    const registered = listRegisteredLanguages();

    it('registers every canonical built-in language adapter', () => {
        expect(registered).toEqual(
            expect.arrayContaining(['python', 'typescript', 'javascript', 'csharp', 'cpp', 'arduino', 'prose']),
        );
    });

    describe.each(registered)('universal & capability contract for adapter "%s"', lang => {
        const adapter = getLanguageAdapter(lang);

        it('exposes consistent metadata, generated header detection, and basic metrics', () => {
            expect(adapter.language).toBe(lang);
            expect(adapter.displayName.length).toBeGreaterThan(0);
            expect(adapter.defaultExtension.startsWith('.')).toBe(true);
            expect(adapter.lineCommentPrefix.length).toBeGreaterThan(0);

            const header = adapter.formatGeneratedHeader(`sample${adapter.defaultExtension}`);
            expect(adapter.isGeneratedFile(header)).toBe(true);
            expect(adapter.isSupportedSourceFile(`sample${adapter.defaultExtension}`)).toBe(true);

            const stub = adapter.createStub(
                'compute',
                [{ name: 'x', annotation: lang === 'python' ? 'int' : lang === 'typescript' ? 'number' : lang === 'csharp' || lang === 'cpp' || lang === 'arduino' ? 'int' : 'passage', default: null, kind: 'keyword' }],
                lang === 'python' ? 'int' : lang === 'typescript' ? 'number' : lang === 'csharp' || lang === 'cpp' || lang === 'arduino' ? 'int' : 'passage',
            );
            expect(stub).toContain('compute');

            const synthetic: SlateNode = {
                name: 'compute',
                ...(lang !== 'python' ? { language: lang } : {}),
                intent: 'Compute output',
                contract: 'Deterministic result',
                context: [],
                examples: [],
                locked: false,
                imports: [],
                uses: [],
                code: stub.trimEnd().split(/\r?\n/),
                extra: {},
            };
            const parsed = adapter.parseNode(synthetic, `slate/nodes/compute.json`, 'compute', `${stub}\n`);
            expect(parsed.valid).toBe(true);

            const metrics = adapter.computeUnitMetrics(synthetic);
            expect(metrics.loc).toBeGreaterThan(0);
            expect(metrics.executableLines).toBeGreaterThan(0);
            adapter.dispose?.();
        });

        it('satisfies capabilities.classFrames when enabled', () => {
            if (!adapter.capabilities.classFrames) return;
            const header = lang === 'python' ? 'class WidgetBase' : 'export class WidgetBase';
            const field = lang === 'python' ? 'count: int = 0' : 'public count: number = 0;';
            const frame = adapter.createClassFrame(header, 'Widget base frame', [field], [], 'Invariant');
            expect(frame.kind).toBe('class');
            expect(frame.name).toBe('WidgetBase');

            const meta = adapter.extractClassFrameMetadata(frame.code);
            expect(meta.name).toBe('WidgetBase');
            expect(meta.hasMethods).toBe(false);
            expect(meta.fields.length).toBe(1);

            const badImport = lang === 'python' ? ['import os'] : ['import fs from "node:fs";'];
            expect(() => adapter.assertSafeClassFrameImports(badImport, 'WidgetBase')).toThrow(/Forbidden/i);

            const methodInsideFrame = lang === 'python'
                ? ['class WidgetBase:', '    def run(self) -> int:', '        return 1']
                : ['export class WidgetBase {', '    run(): number { return 1; }', '}'];
            const astCheck = validateNodeAst(
                { name: 'WidgetBase', language: lang, kind: 'class', contract: 'Invariant', code: methodInsideFrame },
                'WidgetBase.json',
                lang,
            );
            expect(astCheck.valid).toBe(false);
            expect(astCheck.errors.join('\n')).toContain('[CLASS_FRAME_METHOD]');
        });

        it('satisfies capabilities.stubs and capabilities.forge when enabled', () => {
            if (adapter.capabilities.stubs) {
                const sig = lang === 'python'
                    ? 'def double_val(x: int) -> int'
                    : lang === 'prose'
                        ? 'operator double_val(x: passage) -> passage'
                        : lang === 'typescript'
                            ? 'export function double_val(x: number): number'
                            : 'export function double_val(x)';
                const built = adapter.buildStubNode({
                    name: 'double_val',
                    signature: sig,
                    intent: 'Double input value',
                });
                expect(built.node.name).toBe('double_val');

                const internalImport = lang === 'python'
                    ? 'from slate.nodes import other'
                    : lang === 'prose'
                        ? 'import something'
                        : 'import { other } from "slate/nodes/other";';
                expect(() => adapter.normalizeStubImport(internalImport, 'double_val')).toThrow();
            }

            if (adapter.capabilities.forge) {
                expect(adapter.forgeSystemPrompt.length).toBeGreaterThan(10);
                const internalCandImport = lang === 'python'
                    ? 'from slate.nodes.x import y\ndef f() -> int:\n    return 1\n'
                    : 'import { y } from "slate/nodes/x";\nexport function f(): number { return 1; }\n';
                const hoisted = adapter.hoistCandidateImports(internalCandImport);
                expect(hoisted.forbiddenImports.length).toBeGreaterThan(0);

                const candidate = parseForgeCandidate(internalCandImport, lang);
                expect(candidate.implementation.length).toBeGreaterThan(0);
            }
        });
    });

    it('runs TypeScriptSemanticProvider in-memory diagnostics accurately', async () => {
        const provider = getLanguageAdapter('typescript').getSemanticProvider();
        expect(provider).not.toBeNull();

        const validFiles = new Map<string, string>([
            ['types.ts', 'export interface Vec2 { x: number; y: number; }\n'],
            ['math.ts', 'import type { Vec2 } from "./types";\nexport function normSq(v: Vec2): number { return v.x * v.x + v.y * v.y; }\n'],
        ]);
        const cleanResult = await provider!.checkFiles({ files: validFiles });
        expect(cleanResult.available).toBe(true);
        expect(cleanResult.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

        const invalidFiles = new Map<string, string>([
            ['broken.ts', 'export function add(a: number, b: number): number { return "wrong"; }\n'],
        ]);
        const brokenResult = await provider!.checkFiles({ files: invalidFiles });
        expect(brokenResult.available).toBe(true);
        const errors = brokenResult.diagnostics.filter(d => d.severity === 'error');
        expect(errors.length).toBeGreaterThan(0);
        expect(errors[0].file).toBe('broken.ts');
        expect(String(errors[0].code)).toBe('TS2322');
    }, 15_000);

    it('invokes PythonSemanticProvider cleanly whether basedpyright is installed or absent', async () => {
        const provider = getLanguageAdapter('python').getSemanticProvider();
        expect(provider).not.toBeNull();
        const res = await provider!.checkFiles({
            files: new Map([['sample.py', 'def add(a: int, b: int) -> int:\n    return a + b\n']]),
        });
        expect(res.provider.length).toBeGreaterThan(0);
        expect(Array.isArray(res.diagnostics)).toBe(true);
        if (!res.available) {
            expect(res.unavailableReason).toBeTruthy();
        }
    });

    it('allows Core Engine (indexNode, validateNodeAst, computeUnitMetrics) to run on a newly registered custom adapter without editing core', () => {
        class ToyLanguageAdapter extends BaseLanguageAdapter {
            readonly language = 'python' as const;
            readonly displayName = 'ToyLang';
            readonly defaultExtension = '.toy';
            readonly lineCommentPrefix = '--';

            parseModule(source: string, documentPath = '<memory>.toy', nodeId?: string): ParseModuleResult {
                const match = source.match(/fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)/);
                if (!match) {
                    return {
                        path: documentPath,
                        sourceHash: 'sha256:toy',
                        valid: false,
                        units: [],
                        diagnostics: [{ code: 'toy-syntax', message: 'Expected fn <name>(...)', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } } }],
                    };
                }
                const name = match[1];
                return {
                    path: documentPath,
                    sourceHash: 'sha256:toy',
                    valid: true,
                    units: [{
                        id: nodeId ?? name,
                        name,
                        qualifiedName: name,
                        kind: 'function',
                        identity: 'durable',
                        parentId: null,
                        signature: match[0],
                        parameters: match[2],
                        params: [],
                        returnAnnotation: 'Int',
                        decorators: [],
                        ranges: {
                            declaration: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } },
                            name: { start: { line: 0, character: 3 }, end: { line: 0, character: 3 + name.length } },
                            body: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } },
                        },
                    }],
                    diagnostics: [],
                };
            }

            replaceUnit(): SourceProposal {
                throw new Error('not needed');
            }

            createStub(name: string, params: ReadonlyArray<UnitParam | { name: string }>, returnType: string | null): string {
                return `fn ${name}(${params.map(p => p.name).join(', ')}) -> ${returnType ?? 'Unit'}\n`;
            }

            checkNodeCode(code: string | readonly string[], expectedName: string, _options?: CheckNodeCodeOptions): Jpl60CheckResult {
                const lines = Array.isArray(code) ? [...code] : code.split(/\r?\n/);
                const text = lines.join('\n');
                const valid = text.includes(`fn ${expectedName}(`);
                return {
                    valid,
                    lineCount: lines.length,
                    executableLines: lines.filter(l => l.trim() && !l.trim().startsWith('--')).length,
                    diagnostics: valid ? [] : [{ code: 'toy-missing', message: `Missing fn ${expectedName}` }],
                };
            }
        }

        const toyAdapter = new ToyLanguageAdapter();
        const unregister = registerLanguageAdapter('toy', toyAdapter);
        try {
            const resolved = getLanguageAdapter('toy');
            expect(resolved.displayName).toBe('ToyLang');

            const toyNode: SlateNode = {
                name: 'greet',
                language: 'toy',
                intent: 'Greet in ToyLang',
                contract: 'Returns Int',
                context: [],
                examples: [],
                locked: false,
                imports: [],
                uses: [],
                code: ['-- comment', 'fn greet() -> Int:', '    1'],
                extra: {},
            };
            const jsonText = serializeNode(toyNode);
            const indexed = indexNode('slate/nodes/greet.json', jsonText, 'python', 1, { checkJpl60: true });
            expect(indexed.document.valid).toBe(true);
            expect(indexed.document.diagnostics).toEqual([]);
            expect(indexed.document.units[0].name).toBe('greet');

            const astResult = validateNodeAst(toyNode, 'slate/nodes/greet.json', 'python');
            expect(astResult.valid).toBe(true);
            expect(resolved.computeUnitMetrics(toyNode)).toMatchObject({ loc: 3, executableLines: 2 });

            const codeResult = checkNodeCode(toyNode, 'greet', 'fn greet() -> Int:\n    1', { language: 'toy' });
            expect(codeResult.valid).toBe(true);
            expect(checkJpl60(toyNode).valid).toBe(true);
        } finally {
            unregister();
        }
    });

    it('fails closed on BaseLanguageAdapter stub/security hooks and unsupported or non-stub languages', () => {
        class MinimalCustomAdapter extends BaseLanguageAdapter {
            readonly language = 'minimal_custom' as CanonicalLanguage;
            readonly displayName = 'MinimalCustom';
            readonly defaultExtension = '.min';
            readonly lineCommentPrefix = '#';

            parseModule(): ParseModuleResult {
                return { path: '<mem>', sourceHash: 'sha256:0', valid: true, units: [], diagnostics: [] };
            }

            replaceUnit(): SourceProposal {
                throw new Error('unused');
            }

            createStub(name: string): string {
                return `fn ${name}()\n`;
            }

            checkNodeCode(): Jpl60CheckResult {
                return { valid: true, lineCount: 1, executableLines: 1, diagnostics: [] };
            }
        }

        const custom = new MinimalCustomAdapter();
        const stubCheck = custom.validateNodeStub({ name: 'x', code: ['x'], intent: '', contract: '', context: [], examples: [], locked: false, imports: [], uses: [], extra: {} });
        expect(stubCheck.valid).toBe(false);
        expect(stubCheck.reason).toContain('not implemented');

        const stubTextCheck = custom.validateStubText('fn x()');
        expect(stubTextCheck.valid).toBe(false);
        expect(stubTextCheck.reason).toContain('not implemented');

        expect(() => custom.assertSafeClassFrameImports(['os'], 'x')).toThrow(/not implemented/);
        expect(() => custom.normalizeStubImport('import os', 'x')).toThrow(/not implemented/);
        expect(() => custom.validateStubCaseCode('x()', 'x', true)).toThrow(/not implemented/);

        const cppNode: Pick<SlateNode, 'code' | 'language' | 'classOwner'> = {
            language: 'cpp',
            code: ['int add(int a, int b) {', '    return a + b;', '}'],
        };
        const cppStubRes = validateNodeStub(cppNode);
        expect(cppStubRes.valid).toBe(false);

        const unknownStubRes = validateNodeStub({ language: 'rust', code: ['fn main() {}'] });
        expect(unknownStubRes.valid).toBe(false);
        expect(unknownStubRes.reason).toContain('rust');
    });

    it('routes checkNodeCode and checkJpl60 to a custom registered adapter instead of falling back to Python', () => {
        class CustomCheckerAdapter extends BaseLanguageAdapter {
            readonly language = 'toy_custom_regression' as CanonicalLanguage;
            readonly displayName = 'ToyReg';
            readonly defaultExtension = '.toy';
            readonly lineCommentPrefix = '--';

            parseModule(source: string, documentPath = '<mem>.toy', nodeId?: string): ParseModuleResult {
                return {
                    path: documentPath,
                    sourceHash: 'sha256:reg',
                    valid: true,
                    units: [{
                        id: nodeId ?? 'calc',
                        name: 'calc',
                        qualifiedName: 'calc',
                        kind: 'function',
                        identity: 'durable',
                        parentId: null,
                        signature: source.split(/\r?\n/)[0] ?? 'fn calc()',
                        parameters: '',
                        params: [],
                        returnAnnotation: null,
                        decorators: [],
                        ranges: {
                            declaration: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } },
                            name: { start: { line: 0, character: 3 }, end: { line: 0, character: 7 } },
                            body: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } },
                        },
                    }],
                    diagnostics: [],
                };
            }

            replaceUnit(): SourceProposal {
                throw new Error('unused');
            }

            createStub(name: string): string {
                return `toy fn ${name}()`;
            }

            checkNodeCode(code: string | readonly string[], expectedName: string): Jpl60CheckResult {
                const text = Array.isArray(code) ? code.join('\n') : code;
                const ok = text.includes(`toy fn ${expectedName}()`);
                return {
                    valid: ok,
                    lineCount: 1,
                    executableLines: 1,
                    diagnostics: ok ? [] : [{ code: 'toy-err', message: 'Expected toy syntax' }],
                };
            }
        }

        const unregister = registerLanguageAdapter('toy_custom_regression', new CustomCheckerAdapter());
        try {
            const node: SlateNode = {
                name: 'calc',
                language: 'toy_custom_regression',
                intent: 'Custom calc',
                contract: 'Returns Int',
                context: [],
                examples: [],
                locked: false,
                imports: [],
                uses: [],
                code: ['toy fn calc()'],
                extra: {},
            };
            expect(checkNodeCode(node, 'calc', 'toy fn calc()').valid).toBe(true);
            expect(checkNodeCode(node, 'calc', 'def calc(): pass').valid).toBe(false);
            expect(checkJpl60(node).valid).toBe(true);
            expect(validateNodeAst(node, 'slate/nodes/calc.json').valid).toBe(true);
        } finally {
            unregister();
        }
    });

    it('fails closed in PythonSemanticProvider on subprocess error, signal, unexpected status, and empty status 1', async () => {
        const errorProvider = new PythonSemanticProvider((() => ({
            status: null,
            signal: null,
            stdout: '',
            stderr: '',
            error: Object.assign(new Error('spawn basedpyright ETIMEDOUT'), { code: 'ETIMEDOUT' }),
        })) as never);
        const errRes = await errorProvider.checkFiles({ files: new Map([['a.py', 'x = 1\n']]) });
        expect(errRes.available).toBe(false);
        expect(errRes.unavailableReason).toContain('ETIMEDOUT');

        const signalProvider = new PythonSemanticProvider((() => ({
            status: null,
            signal: 'SIGKILL',
            stdout: '',
            stderr: '',
        })) as never);
        const sigRes = await signalProvider.checkFiles({ files: new Map([['a.py', 'x = 1\n']]) });
        expect(sigRes.available).toBe(false);
        expect(sigRes.unavailableReason).toContain('SIGKILL');

        const badExitProvider = new PythonSemanticProvider((() => ({
            status: 2,
            signal: null,
            stdout: '',
            stderr: 'config error',
        })) as never);
        const badExitRes = await badExitProvider.checkFiles({ files: new Map([['a.py', 'x = 1\n']]) });
        expect(badExitRes.available).toBe(false);
        expect(badExitRes.unavailableReason).toContain('status 2');

        const emptyStatusOneProvider = new PythonSemanticProvider((() => ({
            status: 1,
            signal: null,
            stdout: '',
            stderr: '',
        })) as never);
        const emptyStatusOneRes = await emptyStatusOneProvider.checkFiles({ files: new Map([['a.py', 'x = 1\n']]) });
        expect(emptyStatusOneRes.available).toBe(false);
        expect(emptyStatusOneRes.unavailableReason).toContain('status 1');

        const cleanEmptyProvider = new PythonSemanticProvider((() => ({
            status: 0,
            signal: null,
            stdout: '',
            stderr: '',
        })) as never);
        const cleanEmptyRes = await cleanEmptyProvider.checkFiles({ files: new Map([['a.py', 'x = 1\n']]) });
        expect(cleanEmptyRes.available).toBe(true);
        expect(cleanEmptyRes.diagnostics).toEqual([]);
    });

    it('resolves ESM .js->.ts imports, paths aliases, and workspaceRoot node_modules cleanly without escaping workspaceRoot', async () => {
        const provider = new TypeScriptSemanticProvider();
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'slate-ts-sem-resolve-'));
        const outsideFile = path.join(os.tmpdir(), `slate-outside-${Date.now()}.ts`);
        fs.writeFileSync(outsideFile, 'export const secret = 1;\n', 'utf8');
        try {
            const pkgDir = path.join(tmpRoot, 'node_modules', 'mini-pkg');
            fs.mkdirSync(pkgDir, { recursive: true });
            fs.writeFileSync(
                path.join(pkgDir, 'package.json'),
                JSON.stringify({ name: 'mini-pkg', version: '1.0.0', types: 'index.d.ts' }),
                'utf8',
            );
            fs.writeFileSync(path.join(pkgDir, 'index.d.ts'), 'export declare function greet(name: string): string;\n', 'utf8');

            const okResult = await provider.checkFiles({
                workspaceRoot: tmpRoot,
                compilerOptions: {
                    paths: { '@app/*': ['src/*'] },
                },
                files: new Map([
                    ['src/types.ts', 'export interface User { id: number; }\n'],
                    ['src/util.ts', 'import type { User } from "./types.js";\nexport function makeUser(id: number): User { return { id }; }\n'],
                    ['src/main.ts', 'import { greet } from "mini-pkg";\nimport { makeUser } from "@app/util";\nexport const out: string = greet(String(makeUser(1).id));\n'],
                ]),
            });
            expect(okResult.available).toBe(true);
            expect(okResult.diagnostics).toEqual([]);

            const outsideRel = path.relative(tmpRoot, outsideFile).replace(/\\/g, '/').replace(/\.ts$/, '');
            const blockedResult = await provider.checkFiles({
                workspaceRoot: tmpRoot,
                files: new Map([
                    ['src/escape.ts', `import { secret } from "${outsideRel}";\nexport const x = secret;\n`],
                ]),
            });
            expect(blockedResult.available).toBe(true);
            expect(blockedResult.diagnostics.some(d => d.code === 'TS2307')).toBe(true);

            // Symlinks / junctions pointing outside workspaceRoot must also be blocked, while intra-workspace links work
            const outsidePkgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slate-ts-sem-outside-pkg-'));
            try {
                fs.writeFileSync(
                    path.join(outsidePkgDir, 'package.json'),
                    JSON.stringify({ name: 'escape-pkg', version: '1.0.0', types: 'index.d.ts' }),
                    'utf8',
                );
                fs.writeFileSync(path.join(outsidePkgDir, 'index.d.ts'), 'export declare const leaked: number;\n', 'utf8');
                const escapeLink = path.join(tmpRoot, 'node_modules', 'escape-pkg');
                fs.symlinkSync(outsidePkgDir, escapeLink, process.platform === 'win32' ? 'junction' : 'dir');

                const localPkgDir = path.join(tmpRoot, 'local-pkg');
                fs.mkdirSync(localPkgDir, { recursive: true });
                fs.writeFileSync(
                    path.join(localPkgDir, 'package.json'),
                    JSON.stringify({ name: 'local-pkg', version: '1.0.0', types: 'index.d.ts' }),
                    'utf8',
                );
                fs.writeFileSync(path.join(localPkgDir, 'index.d.ts'), 'export declare const safeVal: number;\n', 'utf8');
                const localLink = path.join(tmpRoot, 'node_modules', 'local-pkg');
                fs.symlinkSync(localPkgDir, localLink, process.platform === 'win32' ? 'junction' : 'dir');

                const symlinkEscapeResult = await provider.checkFiles({
                    workspaceRoot: tmpRoot,
                    files: new Map([
                        ['src/sym_escape.ts', 'import { leaked } from "escape-pkg";\nexport const v = leaked;\n'],
                    ]),
                });
                expect(symlinkEscapeResult.available).toBe(true);
                expect(symlinkEscapeResult.diagnostics.some(d => d.code === 'TS2307')).toBe(true);

                const symlinkLocalResult = await provider.checkFiles({
                    workspaceRoot: tmpRoot,
                    files: new Map([
                        ['src/sym_local.ts', 'import { safeVal } from "local-pkg";\nexport const v: number = safeVal;\n'],
                    ]),
                });
                expect(symlinkLocalResult.available).toBe(true);
                expect(symlinkLocalResult.diagnostics).toEqual([]);
            } finally {
                fs.rmSync(outsidePkgDir, { recursive: true, force: true });
            }
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
            fs.rmSync(outsideFile, { force: true });
        }
    }, 15_000);
});
