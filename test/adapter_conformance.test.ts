import { describe, expect, it } from 'vitest';

import { validateNodeAst } from '../vscode-extension/src/ci_verifier';
import { parseForgeCandidate } from '../vscode-extension/src/generation';
import {
    BaseLanguageAdapter,
    getLanguageAdapter,
    listRegisteredLanguages,
    registerLanguageAdapter,
} from '../vscode-extension/src/language_adapter';
import { indexNode, serializeNode } from '../vscode-extension/src/slate_folder';
import type { ParseModuleResult, SourceProposal, UnitParam } from '../vscode-extension/src/harness_protocol';
import type { CheckNodeCodeOptions, Jpl60CheckResult } from '../vscode-extension/src/language_types';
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
    });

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
            expect(resolved.computeUnitMetrics(toyNode)).toEqual({ loc: 3, executableLines: 2 });
        } finally {
            unregister();
        }
    });
});
