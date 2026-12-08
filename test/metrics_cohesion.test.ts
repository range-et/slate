import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import { batchForgeWorkspace } from '../vscode-extension/src/batch_forge';
import { computeClassCohesion } from '../vscode-extension/src/graph_analytics';
import { getLanguageAdapter } from '../vscode-extension/src/language_adapter';
import { indexNode } from '../vscode-extension/src/slate_folder';
import type { SlateNode } from '../vscode-extension/src/slate_model';
import { startFakeLlamaServer } from './support/fake_llama_server';

describe('Adapter Complexity Metrics & Language-Agnostic LCOM4/CBO (#72)', () => {
    const tempDirs: string[] = [];
    let closeServer: (() => Promise<void>) | null = null;

    afterEach(async () => {
        if (closeServer) {
            await closeServer();
            closeServer = null;
        }
        for (const dir of tempDirs.splice(0)) {
            await fs.rm(dir, { recursive: true, force: true });
        }
    });

    it('computes AST cyclomatic complexity, maxNesting, fieldAccesses, siblingCalls, and externalTypes for Python & TypeScript', () => {
        const pyAdapter = getLanguageAdapter('python');
        const pyNode: SlateNode = {
            name: 'score',
            intent: 'Score items',
            contract: 'Returns int',
            classOwner: 'Scorer',
            context: [],
            examples: [],
            locked: false,
            imports: [],
            uses: [],
            code: [
                'def score(self, items: list[MetricCfg]) -> int:',
                '    total = self.bias',
                '    if items and self.enabled:',
                '        for item in items:',
                '            if item > 0:',
                '                total += self._weight(item)',
                '    elif total < 0:',
                '        return 0',
                '    return total',
            ],
            extra: {},
        };
        const pyMetrics = pyAdapter.computeUnitMetrics(pyNode);
        expect(pyMetrics.loc).toBe(9);
        expect(pyMetrics.executableLines).toBe(9);
        // base 1 + if + and + for + inner if + elif = 6
        expect(pyMetrics.cyclomatic).toBe(6);
        expect(pyMetrics.maxNesting).toBe(3);
        expect(pyMetrics.fieldAccesses).toEqual(['bias', 'enabled']);
        expect(pyMetrics.siblingCalls).toEqual(['_weight']);
        expect(pyMetrics.externalTypes).toEqual(['MetricCfg']);
        expect(pyMetrics.isConstructor).toBe(false);

        const tsAdapter = getLanguageAdapter('typescript');
        const tsNode: SlateNode = {
            name: 'score',
            language: 'typescript',
            intent: 'Score items',
            contract: 'Returns number',
            classOwner: 'Scorer',
            context: [],
            examples: [],
            locked: false,
            imports: [],
            uses: [],
            code: [
                'score(items: MetricCfg[]): number {',
                '    let total = this.bias;',
                '    if (items.length > 0 && this.enabled) {',
                '        for (const item of items) {',
                '            total += item.val > 0 ? this._weight(item.val) : 0;',
                '        }',
                '    } else if (total < 0) {',
                '        return 0;',
                '    }',
                '    return total;',
                '}',
            ],
            extra: {},
        };
        const tsMetrics = tsAdapter.computeUnitMetrics(tsNode);
        expect(tsMetrics.loc).toBe(11);
        // base 1 + if + && + for-of + ternary + else if = 6
        expect(tsMetrics.cyclomatic).toBe(6);
        expect(tsMetrics.maxNesting).toBe(3);
        expect(tsMetrics.fieldAccesses).toEqual(['bias', 'enabled']);
        expect(tsMetrics.siblingCalls).toEqual(['_weight']);
        expect(tsMetrics.externalTypes).toEqual(['MetricCfg']);
        expect(tsMetrics.isConstructor).toBe(false);

        const tsCtor = tsAdapter.computeUnitMetrics({
            ...tsNode,
            name: 'constructor',
            code: ['constructor(b: number) {', '    this.bias = b;', '}'],
        });
        expect(tsCtor.isConstructor).toBe(true);

        // Fallback base implementation works for C++ / C#
        const cppMetrics = getLanguageAdapter('cpp').computeUnitMetrics({ code: ['// comment', 'int add(int a, int b) {', '    return a + b;', '}'] });
        expect(cppMetrics).toMatchObject({ loc: 4, executableLines: 3, cyclomatic: 1, maxNesting: 0 });
    });

    it('computes identical LCOM4=1 cohesive vs LCOM4>=2 split advisories across Python & TypeScript classes', () => {
        const pyFrame = indexNode(
            'slate/nodes/MultiService.json',
            JSON.stringify({
                slate: 3,
                name: 'MultiService',
                kind: 'class',
                intent: 'Two unrelated services in one class',
                contract: 'Class frame',
                code: ['class MultiService(BaseService):', '    alpha: int = 1', '    beta: str = "x"'],
            }),
            'python',
            null,
        ).document;
        const pyInit = indexNode(
            'slate/nodes/MultiService/__init__.json',
            JSON.stringify({
                slate: 3,
                name: '__init__',
                classOwner: 'MultiService',
                intent: 'Init',
                contract: 'Init',
                code: ['def __init__(self) -> None:', '    self.alpha = 1', '    self.beta = "x"'],
            }),
            'python',
            null,
        ).document;
        const pyA1 = indexNode(
            'slate/nodes/MultiService/inc_alpha.json',
            JSON.stringify({
                slate: 3,
                name: 'inc_alpha',
                classOwner: 'MultiService',
                intent: 'Increment alpha',
                contract: 'Returns alpha',
                code: ['def inc_alpha(self) -> int:', '    return self.alpha + 1'],
            }),
            'python',
            null,
        ).document;
        const pyA2 = indexNode(
            'slate/nodes/MultiService/read_alpha.json',
            JSON.stringify({
                slate: 3,
                name: 'read_alpha',
                classOwner: 'MultiService',
                intent: 'Read alpha via sibling',
                contract: 'Returns alpha',
                code: ['def read_alpha(self) -> int:', '    return self.inc_alpha()'],
            }),
            'python',
            null,
        ).document;
        const pyB = indexNode(
            'slate/nodes/MultiService/get_beta.json',
            JSON.stringify({
                slate: 3,
                name: 'get_beta',
                classOwner: 'MultiService',
                uses: ['util/format'],
                intent: 'Read beta',
                contract: 'Returns beta',
                code: ['def get_beta(self) -> str:', '    return self.beta'],
            }),
            'python',
            null,
        ).document;

        const pyCohesion = computeClassCohesion([pyFrame, pyInit, pyA1, pyA2, pyB]);
        expect(pyCohesion.MultiService.lcom4).toBe(2);
        expect(pyCohesion.MultiService.methodCount).toBe(3); // excludes __init__
        expect(pyCohesion.MultiService.cbo).toBeGreaterThanOrEqual(2); // BaseService + util/format
        expect(pyCohesion.MultiService.advisory).toContain('LCOM4=2');

        const tsFrame = indexNode(
            'slate/nodes/TsBox.json',
            JSON.stringify({
                slate: 3,
                name: 'TsBox',
                kind: 'class',
                language: 'typescript',
                intent: 'Cohesive TS box',
                contract: 'Class frame',
                code: ['export class TsBox {', '    value: number;', '}'],
            }),
            'typescript',
            null,
        ).document;
        const tsM1 = indexNode(
            'slate/nodes/TsBox/getValue.json',
            JSON.stringify({
                slate: 3,
                name: 'getValue',
                kind: undefined,
                language: 'typescript',
                classOwner: 'TsBox',
                intent: 'Get value',
                contract: 'Returns number',
                code: ['getValue(): number {', '    return this.value;', '}'],
            }),
            'typescript',
            null,
        ).document;
        const tsM2 = indexNode(
            'slate/nodes/TsBox/doubleValue.json',
            JSON.stringify({
                slate: 3,
                name: 'doubleValue',
                language: 'typescript',
                classOwner: 'TsBox',
                intent: 'Double value',
                contract: 'Returns doubled value',
                code: ['doubleValue(): number {', '    return this.getValue() * 2;', '}'],
            }),
            'typescript',
            null,
        ).document;

        const tsCohesion = computeClassCohesion([tsFrame, tsM1, tsM2]);
        expect(tsCohesion.TsBox.lcom4).toBe(1);
        expect(tsCohesion.TsBox.advisory).toBeUndefined();
    });

    it('attaches non-blocking LCOM4 >= 2 decomposition advisories to batchForgeWorkspace results', async () => {
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slate-batch-advisory-'));
        tempDirs.push(tmpDir);
        await fs.mkdir(path.join(tmpDir, 'slate', 'nodes', 'Blob'), { recursive: true });
        await fs.writeFile(
            path.join(tmpDir, 'slate', 'slate.json'),
            JSON.stringify({ slate: 3, name: 'advisory_demo', language: 'python' }, null, 2),
            'utf8',
        );
        await fs.writeFile(
            path.join(tmpDir, 'slate', 'nodes', 'Blob.json'),
            JSON.stringify({
                slate: 3,
                name: 'Blob',
                kind: 'class',
                intent: 'Low cohesion class',
                contract: 'Frame',
                code: ['class Blob:', '    x: int = 0', '    y: int = 0'],
            }, null, 2),
            'utf8',
        );
        await fs.writeFile(
            path.join(tmpDir, 'slate', 'nodes', 'Blob', 'read_x.json'),
            JSON.stringify({
                slate: 3,
                name: 'read_x',
                classOwner: 'Blob',
                intent: 'Read x',
                contract: 'Returns x',
                code: ['def read_x(self) -> int:', '    return self.x'],
            }, null, 2),
            'utf8',
        );
        await fs.writeFile(
            path.join(tmpDir, 'slate', 'nodes', 'Blob', 'forge_y.json'),
            JSON.stringify({
                slate: 3,
                name: 'forge_y',
                classOwner: 'Blob',
                intent: 'Return self.y + 1',
                contract: 'Returns int',
                code: ['def forge_y(self) -> int:', '    raise NotImplementedError'],
            }, null, 2),
            'utf8',
        );

        const server = await startFakeLlamaServer([
            '### Implementation\n```python\ndef forge_y(self) -> int:\n    return self.y + 1\n```\n'
            + '### Unit Check\n```python\ndef test_forge_y():\n    assert Blob().forge_y() == 1\n```',
        ]);
        closeServer = server.close;

        const res = await batchForgeWorkspace({
            workspaceRoot: tmpDir,
            isTrusted: true,
            verify: false,
            llmOverride: { endpoint: server.url },
        });
        expect(res.ok).toBe(true);
        expect(res.forgedCount).toBe(1);
        expect(res.advisories?.some(a => a.includes('LCOM4=2'))).toBe(true);
    });

    it('deduplicates canonical CBO references and evaluates single-wave advisories against newly forged code', async () => {
        const frame = indexNode(
            'slate/nodes/models/Panel.json',
            JSON.stringify({
                slate: 3,
                name: 'Panel',
                kind: 'class',
                language: 'typescript',
                intent: 'Panel frame',
                contract: 'Frame',
                code: ['export class Panel extends Vec {', '    origin: models.Vec = new Vec();', '}'],
            }),
            'typescript',
            null,
        ).document;
        const vecFrame = indexNode(
            'slate/nodes/models/Vec.json',
            JSON.stringify({
                slate: 3,
                name: 'Vec',
                kind: 'class',
                language: 'typescript',
                intent: 'Vec frame',
                contract: 'Frame',
                code: ['export class Vec {', '    x: number = 0;', '}'],
            }),
            'typescript',
            null,
        ).document;
        const method = indexNode(
            'slate/nodes/models/Panel/draw.json',
            JSON.stringify({
                slate: 3,
                name: 'draw',
                language: 'typescript',
                classOwner: 'models/Panel',
                uses: ['models/Vec', 'Vec'],
                intent: 'Draw panel',
                contract: 'Returns Vec<number>',
                code: ['draw(v: Vec<number>): number {', '    return this.origin.x + v.x;', '}'],
            }),
            'typescript',
            null,
        ).document;

        const cohesion = computeClassCohesion([frame, vecFrame, method]);
        expect(cohesion['models/Panel'].cbo).toBe(1);
        expect(cohesion['models/Panel'].lcom4).toBe(1);

        // Single-wave forge turning an isolated stub into a sibling-calling cohesive method clears LCOM4 advisory
        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slate-batch-cohesive-'));
        tempDirs.push(tmpDir);
        await fs.mkdir(path.join(tmpDir, 'slate', 'nodes', 'Cohesive'), { recursive: true });
        await fs.writeFile(
            path.join(tmpDir, 'slate', 'slate.json'),
            JSON.stringify({ slate: 3, name: 'cohesive_demo', language: 'python' }, null, 2),
            'utf8',
        );
        await fs.writeFile(
            path.join(tmpDir, 'slate', 'nodes', 'Cohesive.json'),
            JSON.stringify({
                slate: 3,
                name: 'Cohesive',
                kind: 'class',
                intent: 'Cohesive class',
                contract: 'Frame',
                code: ['class Cohesive:', '    x: int = 1', '    y: int = 2'],
            }, null, 2),
            'utf8',
        );
        await fs.writeFile(
            path.join(tmpDir, 'slate', 'nodes', 'Cohesive', 'read_x.json'),
            JSON.stringify({
                slate: 3,
                name: 'read_x',
                classOwner: 'Cohesive',
                intent: 'Read x',
                contract: 'Returns x',
                code: ['def read_x(self) -> int:', '    return self.x'],
            }, null, 2),
            'utf8',
        );
        await fs.writeFile(
            path.join(tmpDir, 'slate', 'nodes', 'Cohesive', 'combine.json'),
            JSON.stringify({
                slate: 3,
                name: 'combine',
                classOwner: 'Cohesive',
                intent: 'Combine x and y via read_x',
                contract: 'Returns int',
                code: ['def combine(self) -> int:', '    raise NotImplementedError'],
            }, null, 2),
            'utf8',
        );

        const server = await startFakeLlamaServer([
            '### Implementation\n```python\ndef combine(self) -> int:\n    return self.read_x() + self.y\n```\n'
            + '### Unit Check\n```python\ndef test_combine():\n    assert Cohesive().combine() == 3\n```',
        ]);
        closeServer = server.close;

        const singleWaveRes = await batchForgeWorkspace({
            workspaceRoot: tmpDir,
            isTrusted: true,
            verify: false,
            llmOverride: { endpoint: server.url },
        });
        expect(singleWaveRes.ok).toBe(true);
        expect(singleWaveRes.forgedCount).toBe(1);
        expect(singleWaveRes.advisories ?? []).toEqual([]);
    });
});
