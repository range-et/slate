import * as fs from 'fs/promises';
import { createServer, type Server } from 'node:http';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readNodeFromDisk } from '../vscode-extension/src/node_storage';
import { batchForgeWorkspace } from '../vscode-extension/src/batch_forge';
import {
    buildForgePacket,
    FORGE_INPUT_BUDGET_TOKENS,
    JPL60_MAX_LINES,
    UNIT_CHECK_MAX_LINES,
    validateForgeCandidate,
} from '../vscode-extension/src/generation';
import { indexNode, parseNode, serializeNode, type SlateNode } from '../vscode-extension/src/slate_folder';
import {
    findForbiddenSlateTsImports,
    findNestedTsDefinitions,
    hoistLeadingTsImports,
    isForbiddenSlateTsModule,
} from '../vscode-extension/src/ts_adapter';

async function startMockForgeServer(
    handler: (body: { model?: string; messages?: Array<{ role: string; content: string }> }) => string | Promise<string>,
): Promise<{ url: string; close(): Promise<void> }> {
    const server: Server = createServer((req, res) => {
        if (req.method === 'GET' && req.url === '/v1/models') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ data: [{ id: 'qwen/qwen3-coder-30b-a3b-instruct' }] }));
            return;
        }
        if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
            res.writeHead(404).end();
            return;
        }
        let raw = '';
        req.setEncoding('utf8');
        req.on('data', chunk => { raw += chunk; });
        req.on('end', async () => {
            try {
                const parsed = JSON.parse(raw);
                const text = await handler(parsed);
                res.writeHead(200, {
                    'content-type': 'text/event-stream',
                    'cache-control': 'no-cache',
                    connection: 'keep-alive',
                });
                res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
                res.end('data: [DONE]\n\n');
            } catch (error) {
                res.writeHead(500, { 'content-type': 'text/plain' });
                res.end(error instanceof Error ? error.message : String(error));
            }
        });
    });
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Server failed to bind');
    return {
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((resolve, reject) => {
            server.close(err => (err ? reject(err) : resolve()));
            server.closeAllConnections();
        }),
    };
}

describe('TypeScript/JavaScript #65/#66 forge parity', () => {
    it('isForbiddenSlateTsModule rejects slate, slate/*, slate.*, and relative slate paths while allowing workspace imports', () => {
        expect(isForbiddenSlateTsModule('slate')).toBe(true);
        expect(isForbiddenSlateTsModule('slate/nodes/foo')).toBe(true);
        expect(isForbiddenSlateTsModule('slate.nodes.foo')).toBe(true);
        expect(isForbiddenSlateTsModule('./slate')).toBe(true);
        expect(isForbiddenSlateTsModule('../slate/bar')).toBe(true);
        expect(isForbiddenSlateTsModule('..\\slate\\bar')).toBe(true);

        expect(isForbiddenSlateTsModule('./helper')).toBe(false);
        expect(isForbiddenSlateTsModule('../utils/math')).toBe(false);
        expect(isForbiddenSlateTsModule('./slate_helper')).toBe(false);
        expect(isForbiddenSlateTsModule('node:crypto')).toBe(false);
    });

    it('hoistLeadingTsImports extracts valid leading imports, preserves non-leading code, and flags forbidden slate imports', () => {
        const source = [
            "import React, { useState, useMemo as memo } from 'react';",
            "import * as path from 'node:path';",
            "import type { BadgeProps } from './types';",
            "import './side-effect';",
            '',
            'export function Widget(props: BadgeProps): JSX.Element {',
            "    const mod = require('./runtime-only');",
            '    const [count] = useState(0);',
            '    return <span>{path.basename(props.label)}:{count}:{String(mod)}{String(memo)}</span>;',
            '}',
            '',
        ].join('\n');

        const hoisted = hoistLeadingTsImports(source, 'Widget.tsx');
        expect(hoisted.forbiddenImports).toEqual([]);
        expect(hoisted.imports).toEqual([
            'import React from "react";',
            'import { useState } from "react";',
            'import { useMemo as memo } from "react";',
            'import * as path from "node:path";',
            'import type { BadgeProps } from "./types";',
            'import "./side-effect";',
        ]);
        expect(hoisted.implementation).toBe([
            'export function Widget(props: BadgeProps): JSX.Element {',
            "    const mod = require('./runtime-only');",
            '    const [count] = useState(0);',
            '    return <span>{path.basename(props.label)}:{count}:{String(mod)}{String(memo)}</span>;',
            '}',
        ].join('\n'));

        const nonLeadingSource = [
            "const helper = require('./helper');",
            "import { late } from './late';",
            'export function run(x: number): number {',
            '    return helper(x) + late(x);',
            '}',
        ].join('\n');
        const nonLeading = hoistLeadingTsImports(nonLeadingSource, 'run.ts');
        expect(nonLeading.imports).toEqual([]);
        expect(nonLeading.implementation).toContain("const helper = require('./helper');");
        expect(nonLeading.implementation).toContain("import { late } from './late';");

        const forbiddenSrc = [
            "import { a } from 'slate';",
            "import { foo } from 'slate/nodes/foo';",
            "import bar from '../slate/bar';",
            'export function run(): number {',
            "    const dyn = require('slate/nodes/dyn');",
            "    const imp = import('slate.runtime');",
            '    return foo() + bar() + Number(Boolean(a && dyn && imp));',
            '}',
        ].join('\n');
        const badList = findForbiddenSlateTsImports(forbiddenSrc, 'run.ts');
        expect(badList).toEqual([
            'import { a } from "slate";',
            'import { foo } from "slate/nodes/foo";',
            'import bar from "../slate/bar";',
            "require('slate/nodes/dyn')",
            "import('slate.runtime')",
        ]);
        const hoistedForbidden = hoistLeadingTsImports(forbiddenSrc, 'run.ts');
        expect(hoistedForbidden.forbiddenImports).toEqual(badList);
    });

    it('findNestedTsDefinitions flags nested functions, arrow bindings, and classes while sparing local class methods (F-05 parity)', () => {
        const fnSrc = [
            'export function outer(items: number[]): number {',
            '    function shadowFn(x: number): number { return x + 1; }',
            '    const shadowArrow = ((x: number): number => x * 2) as (x: number) => number;',
            '    const shadowFnExpr = function (x: number): number { return x - 1; };',
            '    class ShadowClass {',
            '        helperMethod(x: number): number { return x; }',
            '    }',
            '    const mapped = items.map(n => n + 1);',
            '    return shadowFn(mapped[0]) + shadowArrow(1) + shadowFnExpr(2) + new ShadowClass().helperMethod(0);',
            '}',
        ].join('\n');
        expect(findNestedTsDefinitions(fnSrc, 'outer.ts')).toEqual([
            'shadowFn',
            'shadowArrow',
            'shadowFnExpr',
            'ShadowClass',
        ]);

        const arrowTopLevelSrc = [
            'export const topArrow = (x: number): number => {',
            '    const innerDep = (v: number): number => v * 3;',
            '    return innerDep(x);',
            '};',
        ].join('\n');
        expect(findNestedTsDefinitions(arrowTopLevelSrc, 'topArrow.ts')).toEqual(['innerDep']);
    });

    it('validateForgeCandidate hoists leading TS/JS imports, blocks slate.* and shadowing, parses TSX checks, and enforces line limits', () => {
        const target = indexNode(
            'slate/nodes/formatBadge.json',
            JSON.stringify({
                slate: 3,
                name: 'formatBadge',
                language: 'typescript',
                extension: '.tsx',
                intent: 'Format badge label',
                contract: 'Returns JSX.Element',
                context: [],
                uses: ['depHelper', 'pkg/subHelper'],
                code: ['export function formatBadge(label: string): JSX.Element {', '    throw new Error("Not implemented");', '}'],
            }),
            'typescript',
            1,
        );
        const unit = target.document.units[0];

        // 1. Hoists valid leading imports & parses TSX unit check containing <Badge />
        const validWithImports = validateForgeCandidate(unit, {
            implementation: [
                "import { clsx } from 'clsx';",
                '',
                'export function formatBadge(label: string): JSX.Element {',
                '    return <span className={clsx("badge")}>{depHelper(label)}</span>;',
                '}',
            ].join('\n'),
            check: [
                "test('formatBadge', () => {",
                '    const el = <Badge label={formatBadge("ok")} />;',
                '    expect(el).toBeDefined();',
                '});',
            ].join('\n'),
        }, 'typescript');
        expect(validWithImports.valid, JSON.stringify(validWithImports.diagnostics)).toBe(true);
        expect(validWithImports.hoistedImports).toEqual(['import { clsx } from "clsx";']);
        expect(validWithImports.normalizedImplementation).toBe([
            'export function formatBadge(label: string): JSX.Element {',
            '    return <span className={clsx("badge")}>{depHelper(label)}</span>;',
            '}',
        ].join('\n'));

        // 2. Rejects forbidden slate.* imports in implementation or check
        const forbiddenInImpl = validateForgeCandidate(unit, {
            implementation: [
                "import { depHelper } from 'slate/nodes/depHelper';",
                'export function formatBadge(label: string): JSX.Element {',
                '    return <span>{depHelper(label)}</span>;',
                '}',
            ].join('\n'),
        }, 'typescript');
        expect(forbiddenInImpl.valid).toBe(false);
        expect(forbiddenInImpl.diagnostics.some(d => d.includes('internal Slate modules'))).toBe(true);

        const forbiddenInCheck = validateForgeCandidate(unit, {
            implementation: 'export function formatBadge(label: string): JSX.Element {\n    return <span>{label}</span>;\n}',
            check: "import { formatBadge } from '../slate/nodes/formatBadge';\ntest('formatBadge', () => { expect(formatBadge('a')).toBeDefined(); });",
        }, 'typescript');
        expect(forbiddenInCheck.valid).toBe(false);
        expect(forbiddenInCheck.diagnostics.some(d => d.includes('internal Slate modules'))).toBe(true);

        // 3. Rejects nested shadowing of `uses` deps even when `context: []`
        const shadowedUses = validateForgeCandidate(unit, {
            implementation: [
                'export function formatBadge(label: string): JSX.Element {',
                '    const depHelper = (s: string): string => s.trim();',
                '    function subHelper(s: string): string { return s; }',
                '    return <span>{subHelper(depHelper(label))}</span>;',
                '}',
            ].join('\n'),
        }, 'typescript');
        expect(shadowedUses.valid).toBe(false);
        expect(shadowedUses.diagnostics.some(d => d.includes('depHelper') && d.includes('subHelper') && d.includes('redefining them locally'))).toBe(true);

        // 4. JavaScript parity: hoisting, shadowing, JSX check
        const jsTarget = indexNode(
            'slate/nodes/jsWidget.json',
            JSON.stringify({
                slate: 3,
                name: 'jsWidget',
                language: 'javascript',
                extension: '.jsx',
                intent: 'Render JS widget',
                uses: ['fmt'],
                code: ['export function jsWidget(label) {', '    throw new Error("Not implemented");', '}'],
            }),
            'javascript',
            1,
        );
        const jsUnit = jsTarget.document.units[0];
        const jsRes = validateForgeCandidate(jsUnit, {
            implementation: "import clsx from 'clsx';\n\nexport function jsWidget(label) {\n    return <div className={clsx('w')}>{fmt(label)}</div>;\n}",
            check: "test('jsWidget', () => {\n    expect(<Badge node={jsWidget('hi')} />).toBeDefined();\n});",
        }, 'javascript');
        expect(jsRes.valid, JSON.stringify(jsRes.diagnostics)).toBe(true);
        expect(jsRes.hoistedImports).toEqual(['import clsx from "clsx";']);
        expect(jsRes.normalizedImplementation).not.toContain('import clsx');

        const jsShadow = validateForgeCandidate(jsUnit, {
            implementation: 'export function jsWidget(label) {\n    const fmt = x => x;\n    return <div>{fmt(label)}</div>;\n}',
        }, 'javascript');
        expect(jsShadow.valid).toBe(false);
        expect(jsShadow.diagnostics.some(d => d.includes('fmt') && d.includes('redefining them locally'))).toBe(true);

        // 5. Enforces JPL-60 (60 lines) on impl vs UNIT_CHECK_MAX_LINES (180 lines) on check
        const numTarget = indexNode(
            'slate/nodes/calc.json',
            JSON.stringify({
                slate: 3,
                name: 'calc',
                language: 'typescript',
                intent: 'Compute value',
                code: ['export function calc(x: number): number {', '    throw new Error("Not implemented");', '}'],
            }),
            'typescript',
            1,
        );
        const numUnit = numTarget.document.units[0];
        const buildImplWithLines = (n: number) => [
            'export function calc(x: number): number {',
            ...Array.from({ length: n - 3 }, (_, i) => `    const v${i} = x + ${i};`),
            '    return x + v0;',
            '}',
        ].join('\n');
        const buildCheckWithLines = (n: number) => [
            "test('calc', () => {",
            ...Array.from({ length: n - 2 }, (_, i) => `    expect(calc(${i})).toBe(${i});`),
            '});',
        ].join('\n');

        const atLimit = validateForgeCandidate(numUnit, {
            implementation: buildImplWithLines(JPL60_MAX_LINES),
            check: buildCheckWithLines(UNIT_CHECK_MAX_LINES),
        }, 'typescript');
        expect(atLimit.valid, JSON.stringify(atLimit.diagnostics)).toBe(true);
        expect(atLimit.lineCount).toBe(JPL60_MAX_LINES);
        expect(atLimit.checkLineCount).toBe(UNIT_CHECK_MAX_LINES);

        const overLimit = validateForgeCandidate(numUnit, {
            implementation: buildImplWithLines(JPL60_MAX_LINES + 1),
            check: buildCheckWithLines(UNIT_CHECK_MAX_LINES + 1),
        }, 'typescript');
        expect(overLimit.valid).toBe(false);
        expect(overLimit.diagnostics.some(d => d.includes('JPL-60 limit of 60 lines'))).toBe(true);
        expect(overLimit.diagnostics.some(d => d.includes(`exceeds ${UNIT_CHECK_MAX_LINES} lines`))).toBe(true);
    });

    it('buildForgePacket emits Pre-declared imports, _prelude bindings, context-over-uses prioritization, and clean stubifyTarget', () => {
        const prelude = indexNode(
            'slate/nodes/_prelude.json',
            JSON.stringify({
                slate: 3,
                name: '_prelude',
                kind: 'prelude',
                language: 'typescript',
                code: ['export const TAX_RATE = 0.08;', 'export interface LineItem { price: number; }'],
            }),
            'typescript',
            1,
        );
        const ctxDep = indexNode(
            'slate/nodes/roundCents.json',
            JSON.stringify({
                slate: 3,
                name: 'roundCents',
                language: 'typescript',
                intent: 'Round to nearest cent',
                contract: 'Returns integer cents',
                code: ['export function roundCents(v: number): number {', '    return Math.round(v * 100) / 100;', '}'],
            }),
            'typescript',
            1,
        );
        const usesOnlyDep = indexNode(
            'slate/nodes/bigLegacyHelper.json',
            JSON.stringify({
                slate: 3,
                name: 'bigLegacyHelper',
                language: 'typescript',
                intent: 'Long helper intent '.repeat(80),
                contract: 'Long contract '.repeat(30),
                code: ['export function bigLegacyHelper(a: number, b: number): number {', '    return a + b;', '}'],
            }),
            'typescript',
            1,
        );
        const fnTarget = indexNode(
            'slate/nodes/computeTotal.json',
            JSON.stringify({
                slate: 3,
                name: 'computeTotal',
                language: 'typescript',
                intent: 'Compute taxed total using TAX_RATE and roundCents',
                contract: 'Non-negative output',
                imports: ['import { sumBy } from "lodash-es";'],
                context: ['_prelude', 'roundCents'],
                uses: ['_prelude', 'roundCents', 'bigLegacyHelper'],
                code: [
                    'export function computeTotal(items: LineItem[]): number {',
                    '    const legacy = items.reduce((acc, item) => acc + item.price, 0);',
                    '    return legacy * (1 + TAX_RATE);',
                    '}',
                ],
            }),
            'typescript',
            1,
        );
        const arrowTarget = indexNode(
            'slate/nodes/arrowTotal.json',
            JSON.stringify({
                slate: 3,
                name: 'arrowTotal',
                language: 'typescript',
                intent: 'Compute arrow total',
                imports: ['import { clamp } from "./clamp";'],
                context: ['roundCents'],
                code: [
                    'export const arrowTotal = (x: number): number => {',
                    '    const old = x + 1;',
                    '    return old;',
                    '};',
                ],
            }),
            'typescript',
            1,
        );

        const snapshot = {
            revision: 1,
            projectName: 'ts-parity',
            documents: [prelude.document, ctxDep.document, usesOnlyDep.document, fnTarget.document, arrowTarget.document],
        };
        const sources = new Map<string, string>([
            [prelude.document.path, prelude.code],
            [ctxDep.document.path, ctxDep.code],
            [usesOnlyDep.document.path, usesOnlyDep.code],
            [fnTarget.document.path, fnTarget.code],
            [arrowTarget.document.path, arrowTarget.code],
        ]);

        const packet = buildForgePacket(snapshot, sources, 'computeTotal', {
            language: 'typescript',
            stubifyTarget: true,
        });
        expect(packet.estimatedInputTokens).toBeLessThanOrEqual(FORGE_INPUT_BUDGET_TOKENS);
        expect(packet.prompt).toContain('Pre-declared imports (already at module top): import { sumBy } from "lodash-es";');
        expect(packet.prompt).toContain('NEVER import from slate.*');
        expect(packet.prompt).toContain('TAX_RATE = 0.08');
        expect(packet.prompt).toContain('export function computeTotal(items: LineItem[]): number {\n    throw new Error(\'Not implemented\');\n}');
        expect(packet.prompt).not.toContain('const legacy =');
        // Context deps stay in full neighbors while oversized uses-only dep is demoted/omitted first
        expect(packet.neighbors?.some(n => n.id === 'roundCents')).toBe(true);
        expect(packet.neighbors?.some(n => n.id === '_prelude')).toBe(true);
        expect(packet.omittedNeighbors).toContain('bigLegacyHelper');

        const arrowPacket = buildForgePacket(snapshot, sources, 'arrowTotal', {
            language: 'typescript',
            stubifyTarget: true,
        });
        expect(arrowPacket.prompt).toContain('Pre-declared imports (already at module top): import { clamp } from "./clamp";');
        expect(arrowPacket.prompt).toContain('export const arrowTotal = (x: number): number => {\n    throw new Error(\'Not implemented\');\n};');
        expect(arrowPacket.prompt).not.toContain('const old =');
    });
});

describe('End-to-end TypeScript batchForgeWorkspace #65/#66 parity', () => {
    let tmpDir: string;
    let activeServer: { url: string; close(): Promise<void> } | undefined;

    beforeEach(async () => {
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slate-ts-forge-parity-'));
    });

    afterEach(async () => {
        await activeServer?.close();
        activeServer = undefined;
        await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    it('preserves pre-authored node.check, hoists leading imports into node.imports, skips intentionalNotImplemented, and passes strict tsc + Node', async () => {
        // Provide a real local module in tmpDir/node_modules so strict tsc + Node verification resolve the hoisted import
        const pkgDir = path.join(tmpDir, 'node_modules', 'local-math');
        await fs.mkdir(pkgDir, { recursive: true });
        await fs.writeFile(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'local-math', main: 'index.js', types: 'index.d.ts' }), 'utf8');
        await fs.writeFile(path.join(pkgDir, 'index.js'), 'exports.tripleNum = function tripleNum(n) { return n * 3; };\n', 'utf8');
        await fs.writeFile(path.join(pkgDir, 'index.d.ts'), 'export declare function tripleNum(n: number): number;\n', 'utf8');

        const nodesDir = path.join(tmpDir, 'slate', 'nodes');
        await fs.mkdir(nodesDir, { recursive: true });
        await fs.writeFile(
            path.join(tmpDir, 'slate', 'slate.json'),
            JSON.stringify({
                slate: 3,
                name: 'ts_parity_demo',
                language: 'typescript',
                llm: { provider: 'llama.cpp', model: 'qwen/qwen3-coder-30b-a3b-instruct', concurrency: 2 },
            }, null, 2),
            'utf8',
        );

        const targetNode: SlateNode = {
            name: 'computeScore',
            language: 'typescript',
            intent: 'Return tripleNum(x) + 1 using local-math',
            contract: 'Returns exact integer',
            context: [],
            cases: [{ name: 'c1', input: { x: 4 }, expected: 13 }],
            examples: [],
            describedBy: 'human',
            locked: false,
            imports: [],
            uses: [],
            code: [
                'export function computeScore(x: number): number {',
                "    throw new Error('Not implemented');",
                '}',
            ],
            check: [
                "test('preAuthoredCheck', () => {",
                '    expect(computeScore(5)).toBe(16);',
                '});',
            ],
            extra: {},
        };

        const intentionalStub: SlateNode = {
            name: 'futureHook',
            language: 'typescript',
            intent: 'Placeholder intentionally left unimplemented',
            contract: 'Throws by design',
            context: [],
            examples: [],
            describedBy: 'human',
            locked: false,
            imports: [],
            uses: [],
            code: [
                'export function futureHook(x: number): number {',
                "    throw new Error('Not implemented');",
                '}',
            ],
            extra: { intentionalNotImplemented: true },
        };

        await fs.writeFile(path.join(nodesDir, 'computeScore.json'), serializeNode(targetNode), 'utf8');
        await fs.writeFile(path.join(nodesDir, 'futureHook.json'), serializeNode(intentionalStub), 'utf8');

        const forgedPrompts: string[] = [];
        activeServer = await startMockForgeServer(body => {
            const prompt = String(body.messages?.[1]?.content ?? '');
            forgedPrompts.push(prompt);
            return [
                '### Implementation',
                '```ts',
                'import { tripleNum } from "local-math";',
                '',
                'export function computeScore(x: number): number {',
                '    return tripleNum(x) + 1;',
                '}',
                '```',
                '### Unit Check',
                '```ts',
                "test('modelOverwriteAttempt', () => {",
                '    expect(computeScore(1)).toBe(4);',
                '});',
                '```',
            ].join('\n');
        });

        const result = await batchForgeWorkspace({
            workspaceRoot: tmpDir,
            isTrusted: true,
            verify: true,
            write: true,
            llmOverride: { endpoint: activeServer.url },
        });

        expect(result.ok, JSON.stringify(result)).toBe(true);
        expect(result.forgedCount).toBe(1);
        expect(result.failedCount).toBe(0);
        expect(forgedPrompts).toHaveLength(1);
        expect(forgedPrompts[0]).toContain('### Target stub: computeScore');
        expect(forgedPrompts[0]).not.toContain('futureHook');

        const computeDisk = (await readNodeFromDisk(tmpDir, 'computeScore', 'typescript')).node;
        expect(computeDisk.imports).toEqual(['import { tripleNum } from "local-math";']);
        expect(computeDisk.code).toEqual([
            'export function computeScore(x: number): number {',
            '    return tripleNum(x) + 1;',
            '}',
        ]);
        // Pre-authored check must be preserved instead of overwritten by model's Unit Check
        expect(computeDisk.check).toEqual([
            "test('preAuthoredCheck', () => {",
            '    expect(computeScore(5)).toBe(16);',
            '});',
        ]);
        expect(computeDisk.verification?.state).toBe('passed');

        const futureDisk = parseNode(await fs.readFile(path.join(nodesDir, 'futureHook.json'), 'utf8'));
        expect(futureDisk.code).toEqual([
            'export function futureHook(x: number): number {',
            "    throw new Error('Not implemented');",
            '}',
        ]);
    }, 30_000);
});
