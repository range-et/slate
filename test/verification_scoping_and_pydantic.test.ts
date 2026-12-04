import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
    collectExpandedDependencies,
    generateVerificationFiles,
    runNodeVerification,
} from '../vscode-extension/src/verification_runner';
import type { SlateNode } from '../vscode-extension/src/slate_folder';

function makeNode(overrides?: Partial<SlateNode>): SlateNode {
    return {
        name: 'sample',
        intent: 'Sample node',
        contract: 'Returns expected output',
        context: [],
        imports: [],
        uses: [],
        code: ['def sample(x: int) -> int:', '    return x'],
        cases: undefined,
        check: undefined,
        examples: [],
        locked: false,
        extra: {},
        ...overrides,
    };
}

describe('Issues #62 & #63: Verification Scoping and Pydantic Validation Semantics', () => {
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

    describe('Issue #62: S-513 validate_call semantics & configurability', () => {
        it('preserves in-place dict, list, and set mutations under strict validate_call while still rejecting bool for int (F-15, F-44)', async () => {
            const workspaceRoot = makeTempWorkspace('slate-inplace-mut-');
            const node = makeNode({
                name: 'mutate_containers',
                code: [
                    'def mutate_containers(mapping: dict[str, int], items: list[int], tags: set[str], value: int) -> None:',
                    '    mapping["added"] = value',
                    '    items.append(value)',
                    '    tags.add(f"v{value}")',
                ],
                check: [
                    'from pydantic import ValidationError',
                    'def test_in_place_mutation_and_strict_types():',
                    '    d = {"base": 1}',
                    '    lst = [10]',
                    '    s = {"init"}',
                    '    mutate_containers(d, lst, s, 42)',
                    '    assert d == {"base": 1, "added": 42}',
                    '    assert lst == [10, 42]',
                    '    assert s == {"init", "v42"}',
                    '    with pytest.raises(ValidationError):',
                    '        mutate_containers(d, lst, s, True)',
                ],
            });

            const res = await runNodeVerification({
                workspaceRoot,
                node,
                nodeId: 'mutate_containers',
                isTrusted: true,
                timeoutMs: 20000,
            });
            expect(res.state, res.traceback).toBe('passed');
            expect(res.pydanticValid).toBe(true);
            expect(res.testsPassed).toBe(1);
        }, 25_000);

        it('preserves in-place mutations on owned class methods as well', async () => {
            const workspaceRoot = makeTempWorkspace('slate-method-inplace-');
            const frame = makeNode({
                name: 'Accumulator',
                kind: 'class',
                code: ['class Accumulator:', '    pass'],
            });
            const initMethod = makeNode({
                name: '__init__',
                classOwner: 'Accumulator',
                code: ['def __init__(self, scale: int) -> None:', '    self.scale = scale'],
            });
            const appendMethod = makeNode({
                name: 'append_scaled',
                classOwner: 'Accumulator',
                code: [
                    'def append_scaled(self, out: list[int], val: int) -> int:',
                    '    scaled = val * self.scale',
                    '    out.append(scaled)',
                    '    return scaled',
                ],
                check: [
                    'from pydantic import ValidationError',
                    'def test_method_inplace():',
                    '    acc = Accumulator(3)',
                    '    buf = [1]',
                    '    assert acc.append_scaled(buf, 4) == 12',
                    '    assert buf == [1, 12]',
                    '    with pytest.raises(ValidationError):',
                    '        acc.append_scaled(buf, True)',
                ],
            });
            const deps = new Map([
                ['Accumulator', frame],
                ['Accumulator/__init__', initMethod],
            ]);
            const res = await runNodeVerification({
                workspaceRoot,
                node: appendMethod,
                nodeId: 'Accumulator/append_scaled',
                dependencies: deps,
                isTrusted: true,
                timeoutMs: 20000,
            });
            expect(res.state, res.traceback).toBe('passed');
            expect(res.pydanticValid).toBe(true);
        }, 25_000);

        it('supports aliased BaseModel with Field(alias="schema"), extra="forbid", and revalidate_instances="always" under strict mode (F-27, F-46)', async () => {
            const workspaceRoot = makeTempWorkspace('slate-alias-model-');
            const prelude = makeNode({
                name: '_prelude',
                kind: 'prelude',
                imports: ['from pydantic import BaseModel, ConfigDict, Field'],
                code: [
                    'class SchemaRecord(BaseModel):',
                    '    model_config = ConfigDict(extra="forbid", revalidate_instances="always")',
                    '    schema_: str = Field(alias="schema")',
                    'class UnrelatedModel(BaseModel):',
                    '    name: str',
                ],
            });
            const fnNode = makeNode({
                name: 'read_schema',
                context: ['_prelude'],
                uses: ['_prelude'],
                code: [
                    'def read_schema(record: SchemaRecord, extra: list[SchemaRecord]) -> SchemaRecord:',
                    '    return extra[0] if extra else record',
                ],
                check: [
                    'from pydantic import ValidationError',
                    'def test_aliased_model_strict():',
                    '    rec = SchemaRecord(schema="v1")',
                    '    out = read_schema(rec, [rec])',
                    '    assert out is rec',
                    '    assert out.schema_ == "v1"',
                    '    with pytest.raises(ValidationError):',
                    '        read_schema(UnrelatedModel(name="bad"), [rec])',
                ],
            });
            const res = await runNodeVerification({
                workspaceRoot,
                node: fnNode,
                nodeId: 'read_schema',
                dependencies: new Map([['_prelude', prelude]]),
                isTrusted: true,
                timeoutMs: 20000,
            });
            expect(res.state, res.traceback).toBe('passed');
            expect(res.pydanticValid).toBe(true);
        }, 25_000);

        it('supports validateCall modes "off", "lax", and default "strict" via options and node.extra.validateCall (F-11, F-46)', async () => {
            const workspaceRoot = makeTempWorkspace('slate-validate-modes-');
            const rawBoolCheckNode = makeNode({
                name: 'checked_inc',
                code: [
                    'def checked_inc(n: int) -> int:',
                    '    if isinstance(n, bool):',
                    '        raise ValueError("bool is forbidden by domain contract")',
                    '    return n + 1',
                ],
                cases: [
                    { name: 'normal', input: { n: 4 }, expected: 5 },
                    { name: 'bool_domain_err', input: { n: true }, error: 'ValueError' },
                ],
                check: [
                    'def test_domain_value_error():',
                    '    with pytest.raises(ValueError, match="domain contract"):',
                    '        checked_inc(True)',
                ],
            });

            // 1. Default strict mode intercepts bool with Pydantic ValidationError (not body ValueError)
            const strictRes = await runNodeVerification({
                workspaceRoot,
                node: rawBoolCheckNode,
                nodeId: 'checked_inc_strict',
                isTrusted: true,
                timeoutMs: 20000,
            });
            expect(strictRes.state).toBe('failed');
            expect(strictRes.traceback).toContain('Input should be a valid integer');

            // Direct bool-for-int call under default strict mode surfaces pydanticValid: false
            const directStrictNode = makeNode({
                name: 'checked_inc',
                code: rawBoolCheckNode.code,
                check: ['def test_direct_bool():', '    checked_inc(True)'],
            });
            const directStrictRes = await runNodeVerification({
                workspaceRoot,
                node: directStrictNode,
                nodeId: 'checked_inc_direct_strict',
                isTrusted: true,
                timeoutMs: 20000,
            });
            expect(directStrictRes.state).toBe('failed');
            expect(directStrictRes.pydanticValid).toBe(false);

            // 2. validateCall: 'off' omits wrapper completely and runs body ValueError check
            const offGenerated = generateVerificationFiles(rawBoolCheckNode, undefined, 'checked_inc', { validateCall: 'off' });
            expect(offGenerated.moduleContent).not.toContain('Pydantic contract validation');
            expect(offGenerated.moduleContent).not.toContain('validate_call');

            const offRes = await runNodeVerification({
                workspaceRoot,
                node: rawBoolCheckNode,
                nodeId: 'checked_inc_off',
                validateCall: 'off',
                isTrusted: true,
                timeoutMs: 20000,
            });
            expect(offRes.state, offRes.traceback).toBe('passed');

            // 3. node.extra.validateCall = 'off' works when options.validateCall is omitted, and options.validateCall overrides extra
            const extraOffNode = makeNode({
                ...rawBoolCheckNode,
                extra: { validateCall: 'off' },
            });
            const extraOffRes = await runNodeVerification({
                workspaceRoot,
                node: extraOffNode,
                nodeId: 'checked_inc_extra_off',
                isTrusted: true,
                timeoutMs: 20000,
            });
            expect(extraOffRes.state, extraOffRes.traceback).toBe('passed');

            const overrideStrictGen = generateVerificationFiles(extraOffNode, undefined, 'checked_inc', { validateCall: 'strict' });
            expect(overrideStrictGen.moduleContent).toContain("ConfigDict(strict=True, arbitrary_types_allowed=True, revalidate_instances='never')");

            // 4. validateCall: 'lax' sets strict=False, accepts bool/numeric-str inputs while preserving original objects
            const laxNode = makeNode({
                name: 'double_lax',
                extra: { validateCall: 'lax' },
                code: [
                    'def double_lax(n: int, out: list[int]) -> int:',
                    '    val = int(n) * 2',
                    '    out.append(val)',
                    '    return val',
                ],
                check: [
                    'def test_lax_coercion():',
                    '    buf: list[int] = []',
                    '    assert double_lax("7", buf) == 14',
                    '    assert double_lax(True, buf) == 2',
                    '    assert buf == [14, 2]',
                ],
            });
            const laxGen = generateVerificationFiles(laxNode);
            expect(laxGen.moduleContent).toContain("ConfigDict(strict=False, arbitrary_types_allowed=True, revalidate_instances='never')");
            const laxRes = await runNodeVerification({
                workspaceRoot,
                node: laxNode,
                nodeId: 'double_lax',
                isTrusted: true,
                timeoutMs: 20000,
            });
            expect(laxRes.state, laxRes.traceback).toBe('passed');
        }, 35_000);

        it('resolves PEP 563 forward-referenced module globals and normalizes numpy-style Integral scalars in Tuple[int, ...] while rejecting bool (F-43)', async () => {
            const workspaceRoot = makeTempWorkspace('slate-pep563-np-');
            const prelude = makeNode({
                name: '_prelude',
                kind: 'prelude',
                imports: ['import numbers', 'from typing import Tuple'],
                code: [
                    'class FakeNpInt64(numbers.Integral):',
                    '    __module__ = "numpy"',
                    '    def __init__(self, v): self._v = int(v)',
                    '    def __int__(self): return self._v',
                    '    def __eq__(self, o): return int(self) == o',
                    '    def __abs__(self): return abs(self._v)',
                    '    def __add__(self, o): return self._v + o',
                    '    def __and__(self, o): return self._v & o',
                    '    def __ceil__(self): return self._v',
                    '    def __floor__(self): return self._v',
                    '    def __floordiv__(self, o): return self._v // o',
                    '    def __invert__(self): return ~self._v',
                    '    def __le__(self, o): return self._v <= o',
                    '    def __lshift__(self, o): return self._v << o',
                    '    def __lt__(self, o): return self._v < o',
                    '    def __mod__(self, o): return self._v % o',
                    '    def __mul__(self, o): return self._v * o',
                    '    def __neg__(self): return -self._v',
                    '    def __or__(self, o): return self._v | o',
                    '    def __pos__(self): return +self._v',
                    '    def __pow__(self, o, m=None): return pow(self._v, o, m)',
                    '    def __radd__(self, o): return o + self._v',
                    '    def __rand__(self, o): return o & self._v',
                    '    def __rfloordiv__(self, o): return o // self._v',
                    '    def __rlshift__(self, o): return o << self._v',
                    '    def __rmod__(self, o): return o % self._v',
                    '    def __rmul__(self, o): return o * self._v',
                    '    def __ror__(self, o): return o | self._v',
                    '    def __round__(self, n=None): return round(self._v, n)',
                    '    def __rpow__(self, o): return pow(o, self._v)',
                    '    def __rrshift__(self, o): return o >> self._v',
                    '    def __rshift__(self, o): return self._v >> o',
                    '    def __rtruediv__(self, o): return o / self._v',
                    '    def __rxor__(self, o): return o ^ self._v',
                    '    def __truediv__(self, o): return self._v / o',
                    '    def __trunc__(self): return self._v',
                    '    def __xor__(self, o): return self._v ^ o',
                ],
            });
            const laterTypeDef = makeNode({
                name: 'LaterBox',
                kind: 'class',
                code: ['class LaterBox:', '    def __init__(self, n: int) -> None:', '        self.n = n'],
            });
            const fnNode = makeNode({
                name: 'pair_from_box',
                imports: ['from typing import Tuple'],
                context: ['_prelude', 'LaterBox'],
                uses: ['_prelude', 'LaterBox'],
                code: [
                    'def pair_from_box(box: LaterBox, as_bool: bool = False) -> Tuple[int, ...]:',
                    '    if as_bool:',
                    '        return (True, 1)',
                    '    return (FakeNpInt64(box.n), FakeNpInt64(box.n + 1))',
                ],
                check: [
                    'from pydantic import ValidationError',
                    'def test_pep563_and_np_integral():',
                    '    res = pair_from_box(LaterBox(5))',
                    '    assert res == (5, 6)',
                    '    with pytest.raises(ValidationError):',
                    '        pair_from_box(LaterBox(5), as_bool=True)',
                ],
            });
            const res = await runNodeVerification({
                workspaceRoot,
                node: fnNode,
                nodeId: 'pair_from_box',
                dependencies: new Map([
                    ['_prelude', prelude],
                    ['LaterBox', laterTypeDef],
                ]),
                isTrusted: true,
                timeoutMs: 20000,
            });
            expect(res.state, res.traceback).toBe('passed');
            expect(res.pydanticValid).toBe(true);
        }, 25_000);

        it('validates -> None return types under validate_call so non-None return fails and None return passes (P1 #2)', async () => {
            const workspaceRoot = makeTempWorkspace('slate-none-return-');
            const badSaveNode = makeNode({
                name: 'save',
                code: [
                    'def save() -> None:',
                    '    return 123',
                ],
                check: [
                    'def test_save():',
                    '    save()',
                ],
            });
            const badRes = await runNodeVerification({
                workspaceRoot,
                node: badSaveNode,
                nodeId: 'save_bad',
                isTrusted: true,
                timeoutMs: 20000,
            });
            expect(badRes.state).toBe('failed');
            expect(badRes.pydanticValid).toBe(false);

            const goodSaveNode = makeNode({
                name: 'save',
                code: [
                    'def save() -> None:',
                    '    return None',
                ],
                check: [
                    'def test_save():',
                    '    assert save() is None',
                ],
            });
            const goodRes = await runNodeVerification({
                workspaceRoot,
                node: goodSaveNode,
                nodeId: 'save_good',
                isTrusted: true,
                timeoutMs: 20000,
            });
            expect(goodRes.state, goodRes.traceback).toBe('passed');
            expect(goodRes.pydanticValid).toBe(true);
        }, 25_000);

        it('resolves verification.validateCall from slate/slate.json with options > node.extra > slate.json precedence (P1 #3)', async () => {
            const workspaceRoot = makeTempWorkspace('slate-cfg-validate-');
            fs.mkdirSync(path.join(workspaceRoot, 'slate'), { recursive: true });
            const writeCfg = (validateCall: 'strict' | 'lax' | 'off') => {
                fs.writeFileSync(
                    path.join(workspaceRoot, 'slate', 'slate.json'),
                    JSON.stringify({ slate: 3, name: 'cfg_demo', language: 'python', verification: { validateCall } }),
                    'utf8',
                );
            };

            const boolDomainNode = makeNode({
                name: 'checked_inc',
                code: [
                    'def checked_inc(n: int) -> int:',
                    '    if isinstance(n, bool):',
                    '        raise ValueError("bool forbidden")',
                    '    return n + 1',
                ],
                check: [
                    'def test_bool_raises_value_error():',
                    '    with pytest.raises(ValueError, match="bool forbidden"):',
                    '        checked_inc(True)',
                ],
            });

            // 1. slate.json verification.validateCall = 'off' disables wrapper when options and node.extra omit it
            writeCfg('off');
            const cfgOffRes = await runNodeVerification({
                workspaceRoot,
                node: boolDomainNode,
                nodeId: 'checked_inc_cfg_off',
                isTrusted: true,
                timeoutMs: 20000,
            });
            expect(cfgOffRes.state, cfgOffRes.traceback).toBe('passed');

            // 2. options.validateCall = 'strict' overrides slate.json 'off'
            const optStrictRes = await runNodeVerification({
                workspaceRoot,
                node: boolDomainNode,
                nodeId: 'checked_inc_opt_strict',
                validateCall: 'strict',
                isTrusted: true,
                timeoutMs: 20000,
            });
            expect(optStrictRes.state).toBe('failed');
            expect(optStrictRes.traceback).toContain('Input should be a valid integer');

            // 3. node.extra.validateCall = 'strict' overrides slate.json 'off'
            const extraStrictNode = makeNode({
                ...boolDomainNode,
                extra: { validateCall: 'strict' },
            });
            const extraStrictRes = await runNodeVerification({
                workspaceRoot,
                node: extraStrictNode,
                nodeId: 'checked_inc_extra_strict',
                isTrusted: true,
                timeoutMs: 20000,
            });
            expect(extraStrictRes.state).toBe('failed');
            expect(extraStrictRes.traceback).toContain('Input should be a valid integer');

            // 4. slate.json verification.validateCall = 'lax' enables lax coercion
            writeCfg('lax');
            const laxCfgNode = makeNode({
                name: 'double_lax_cfg',
                code: [
                    'def double_lax_cfg(n: int) -> int:',
                    '    return int(n) * 2',
                ],
                check: [
                    'def test_lax_cfg():',
                    '    assert double_lax_cfg("6") == 12',
                ],
            });
            const laxCfgRes = await runNodeVerification({
                workspaceRoot,
                node: laxCfgNode,
                nodeId: 'double_lax_cfg',
                isTrusted: true,
                timeoutMs: 20000,
            });
            expect(laxCfgRes.state, laxCfgRes.traceback).toBe('passed');
        }, 35_000);
    });

    describe('Issue #63: Isolated verification scoping & relative imports', () => {
        it('auto-injects same-folder _prelude nodes without explicit uses/context (F-35)', () => {
            const rootPrelude = makeNode({ name: '_prelude', kind: 'prelude', code: ['ROOT_K = 1'] });
            const pkgPrelude = makeNode({ name: '_prelude', kind: 'prelude', code: ['PKG_K = 2'] });
            const otherPrelude = makeNode({ name: '_prelude', kind: 'prelude', code: ['OTHER_K = 3'] });
            const helperInOther = makeNode({
                name: 'helper',
                code: ['def helper() -> int:', '    return OTHER_K'],
            });
            const target = makeNode({
                name: 'compute',
                uses: ['other/helper'],
                code: ['def compute() -> int:', '    return PKG_K + helper()'],
            });
            const boxFrame = makeNode({ name: 'Box', kind: 'class', code: ['class Box:', '    pass'] });
            const boxMethod = makeNode({
                name: 'calc',
                classOwner: 'pkg/Box',
                code: ['def calc(self) -> int:', '    return PKG_K'],
            });

            const allNodes = new Map<string, SlateNode>([
                ['_prelude', rootPrelude],
                ['pkg/_prelude', pkgPrelude],
                ['other/_prelude', otherPrelude],
                ['other/helper', helperInOther],
                ['pkg/compute', target],
                ['pkg/Box', boxFrame],
                ['pkg/Box/calc', boxMethod],
            ]);

            const computeDeps = collectExpandedDependencies('pkg/compute', target, allNodes).dependencies;
            expect(computeDeps.has('pkg/_prelude')).toBe(true);
            expect(computeDeps.has('other/_prelude')).toBe(true);
            expect(computeDeps.has('_prelude')).toBe(false);

            const methodDeps = collectExpandedDependencies('pkg/Box/calc', boxMethod, allNodes).dependencies;
            expect(methodDeps.has('pkg/_prelude')).toBe(true);
            expect(methodDeps.has('other/_prelude')).toBe(false);
        });

        it('exposes referenced _prelude bindings and node.imports to test_<name>.py while excluding unreferenced or shadowed symbols (F-04, F-17, F-37, F-56)', async () => {
            const workspaceRoot = makeTempWorkspace('slate-test-exports-');
            const prelude = makeNode({
                name: '_prelude',
                kind: 'prelude',
                code: [
                    'REFERENCED_CONST = 7',
                    'CASE_CONST = 3',
                    'UNUSED_CONST = 999',
                    'SHADOWED_CONST = 100',
                    'def test_helper_pred(v: int) -> bool:',
                    '    return v > 0',
                ],
            });
            const target = makeNode({
                name: 'combine',
                imports: [
                    'from __future__ import annotations',
                    'from typing import Optional, Dict',
                    'import math',
                    'import json',
                    'from .local_mod import local_val',
                ],
                code: [
                    'def combine(x: int) -> int:',
                    '    return x + REFERENCED_CONST',
                ],
                check: [
                    'SHADOWED_CONST = 5',
                    'def test_combine_exports():',
                    '    val: Optional[int] = combine(1)',
                    '    assert val == 1 + REFERENCED_CONST',
                    '    assert SHADOWED_CONST == 5',
                    '    assert math.isfinite(float(val))',
                    '    assert test_helper_pred(val) is True',
                ],
                cases: [
                    'combine(CASE_CONST) == 10',
                ],
            });

            const { testContent } = generateVerificationFiles(
                target,
                new Map([['pkg/_prelude', prelude]]),
                'pkg/combine',
            );

            // Referenced prelude exports (including pytest-colliding test_helper_pred) and referenced node.imports are exposed
            expect(testContent).toContain('from pkg.combine_impl import CASE_CONST, REFERENCED_CONST');
            expect(testContent).toContain('from pkg.combine_impl import test_helper_pred');
            expect(testContent).toContain('from typing import Optional');
            expect(testContent).toContain('import math');

            // Unreferenced, shadowed, __future__, and relative node.imports are NOT emitted
            expect(testContent).not.toContain('UNUSED_CONST');
            expect(testContent).not.toContain('from pkg.combine_impl import CASE_CONST, REFERENCED_CONST, SHADOWED_CONST');
            expect(testContent).not.toContain('from typing import Dict');
            expect(testContent).not.toContain('import json');
            expect(testContent).not.toContain('local_mod');

            // Execute in real pytest (without the relative import line since local_mod isn't on disk here)
            const runnableTarget = makeNode({
                ...target,
                imports: target.imports.filter(imp => !imp.includes('.local_mod')),
            });
            const flatGen = generateVerificationFiles(
                runnableTarget,
                new Map([['pkg/_prelude', prelude]]),
                'pkg/combine',
            );
            expect(flatGen.testContent).toContain('from combine_impl import CASE_CONST, REFERENCED_CONST');
            expect(flatGen.testContent).toContain('from combine_impl import test_helper_pred');
            const res = await runNodeVerification({
                workspaceRoot,
                node: runnableTarget,
                nodeId: 'pkg/combine',
                dependencies: new Map([['pkg/_prelude', prelude]]),
                isTrusted: true,
                timeoutMs: 20000,
            });
            expect(res.state, res.traceback).toBe('passed');
            expect(res.testsPassed).toBe(2);
            expect(res.testsTotal).toBe(2);
        }, 25_000);

        it('hoists from __future__ imports in node.check to the top of test_<name>.py and runs cleanly in pytest (F-23)', async () => {
            const workspaceRoot = makeTempWorkspace('slate-future-hoist-');
            const node = makeNode({
                name: 'echo_num',
                code: [
                    'def echo_num(x: int) -> int:',
                    '    return x',
                ],
                check: [
                    'from __future__ import annotations',
                    'from typing import Optional',
                    'def test_future_annotations():',
                    '    def inner(v: LocalAlias) -> Optional[int]:',
                    '        return echo_num(v)',
                    '    LocalAlias = int',
                    '    assert inner(9) == 9',
                ],
            });

            const { testContent } = generateVerificationFiles(node, undefined, 'echo_num');
            const lines = testContent.split('\n');
            const futureIdx = lines.indexOf('from __future__ import annotations');
            const pytestIdx = lines.indexOf('import pytest');
            expect(futureIdx).toBeGreaterThan(0);
            expect(futureIdx).toBeLessThan(pytestIdx);
            expect(testContent.match(/^from __future__ import annotations$/gm)).toHaveLength(1);

            const res = await runNodeVerification({
                workspaceRoot,
                node,
                nodeId: 'echo_num',
                isTrusted: true,
                timeoutMs: 20000,
            });
            expect(res.state, res.traceback).toBe('passed');
        }, 25_000);

        it('supports relative imports in mirrored package build layout for functions and owned class methods while keeping non-relative runs flat (F-36, F-52)', async () => {
            const workspaceRoot = makeTempWorkspace('slate-rel-imports-');

            // 1. Flat layout check when there are NO relative imports
            const flatNode = makeNode({
                name: 'plain_fn',
                code: ['def plain_fn(x: int) -> int:', '    return x + 1'],
                check: ['def test_plain():', '    assert plain_fn(1) == 2'],
            });
            const flatGen = generateVerificationFiles(flatNode, undefined, 'pkg/sub/plain_fn');
            expect(flatGen.testContent).toContain('from plain_fn_impl import plain_fn');
            expect(flatGen.testContent).not.toContain('from pkg.sub.plain_fn_impl');
            const flatRes = await runNodeVerification({
                workspaceRoot,
                node: flatNode,
                nodeId: 'pkg/sub/plain_fn',
                isTrusted: true,
                timeoutMs: 20000,
            });
            expect(flatRes.state, flatRes.traceback).toBe('passed');
            expect(fs.existsSync(path.join(workspaceRoot, '.slate', 'build', 'verify', 'pkg', 'sub', 'plain_fn', 'plain_fn_impl.py'))).toBe(true);

            // 2. Relative imports against workspaceRoot/src/pkg/sub/helper.py and workspaceRoot/src/pkg/shared.py
            const srcPkgSub = path.join(workspaceRoot, 'src', 'pkg', 'sub');
            fs.mkdirSync(srcPkgSub, { recursive: true });
            fs.writeFileSync(path.join(workspaceRoot, 'src', 'pkg', '__init__.py'), '', 'utf8');
            fs.writeFileSync(path.join(workspaceRoot, 'src', 'pkg', 'shared.py'), 'SHARED_BIAS = 10\n', 'utf8');
            fs.writeFileSync(path.join(srcPkgSub, '__init__.py'), '', 'utf8');
            fs.writeFileSync(path.join(srcPkgSub, 'helper.py'), 'def add_bias(v: int) -> int:\n    return v + 5\n', 'utf8');

            const relNode = makeNode({
                name: 'compute_rel',
                imports: [
                    'from .helper import add_bias',
                    'from ..shared import SHARED_BIAS',
                ],
                code: [
                    'def compute_rel(x: int) -> int:',
                    '    return add_bias(x) + SHARED_BIAS',
                ],
                cases: [
                    { name: 'basic', input: { x: 4 }, expected: 19 },
                ],
                check: [
                    'def test_rel():',
                    '    assert compute_rel(2) == 17',
                ],
            });
            const relGen = generateVerificationFiles(relNode, undefined, 'pkg/sub/compute_rel');
            expect(relGen.testContent).toContain('from pkg.sub.compute_rel_impl import compute_rel');

            const relRes = await runNodeVerification({
                workspaceRoot,
                node: relNode,
                nodeId: 'pkg/sub/compute_rel',
                isTrusted: true,
                timeoutMs: 20000,
            });
            expect(relRes.state, relRes.traceback).toBe('passed');
            expect(relRes.testsPassed).toBe(2);
            expect(fs.existsSync(path.join(workspaceRoot, '.slate', 'build', 'verify', 'pkg', 'sub', 'compute_rel', 'pkg', 'sub', 'compute_rel_impl.py'))).toBe(true);

            // 3. Owned class method with relative import using compile.outDir from slate/slate.json
            fs.mkdirSync(path.join(workspaceRoot, 'slate'), { recursive: true });
            fs.writeFileSync(path.join(workspaceRoot, 'slate', 'slate.json'), JSON.stringify({
                slate: 3,
                name: 'rel_demo',
                language: 'python',
                compile: { outDir: 'out_pkg' },
            }), 'utf8');
            const outPkgSub = path.join(workspaceRoot, 'out_pkg', 'app', 'core');
            fs.mkdirSync(outPkgSub, { recursive: true });
            fs.writeFileSync(path.join(outPkgSub, 'util.py'), 'def mul2(v: int) -> int:\n    return v * 2\n', 'utf8');

            const workerFrame = makeNode({
                name: 'Worker',
                kind: 'class',
                code: ['class Worker:', '    pass'],
            });
            const workerRun = makeNode({
                name: 'run',
                classOwner: 'app/core/Worker',
                imports: ['from .util import mul2'],
                code: [
                    'def run(self, x: int) -> int:',
                    '    return mul2(x)',
                ],
                check: [
                    'def test_worker_rel():',
                    '    assert Worker().run(6) == 12',
                ],
            });
            const methodRes = await runNodeVerification({
                workspaceRoot,
                node: workerRun,
                nodeId: 'app/core/Worker/run',
                dependencies: new Map([['app/core/Worker', workerFrame]]),
                isTrusted: true,
                timeoutMs: 20000,
            });
            expect(methodRes.state, methodRes.traceback).toBe('passed');
        }, 35_000);

        it('preserves real __init__.py exports in mirrored Python packages while keeping buildDir submodules first (P1 #7)', async () => {
            const workspaceRoot = makeTempWorkspace('slate-init-exports-');
            const srcMyPkg = path.join(workspaceRoot, 'src', 'mypkg');
            fs.mkdirSync(srcMyPkg, { recursive: true });
            fs.writeFileSync(
                path.join(srcMyPkg, '__init__.py'),
                'DEFAULT_SCALE = 7\nINIT_FILE_DIR = __file__\n',
                'utf8',
            );

            const calcNode = makeNode({
                name: 'calc',
                imports: ['from . import DEFAULT_SCALE'],
                code: [
                    'def calc(x: int) -> int:',
                    '    return x * DEFAULT_SCALE',
                ],
                check: [
                    'import mypkg',
                    'def test_pkg_init_exports():',
                    '    assert calc(3) == 21',
                    '    assert mypkg.DEFAULT_SCALE == 7',
                    '    assert mypkg.INIT_FILE_DIR.endswith("__init__.py")',
                ],
            });

            const res = await runNodeVerification({
                workspaceRoot,
                node: calcNode,
                nodeId: 'mypkg/calc',
                isTrusted: true,
                timeoutMs: 20000,
            });
            expect(res.state, res.traceback).toBe('passed');
            expect(res.pydanticValid).toBe(true);
        }, 25_000);

        it('isolates cross-folder _prelude constants in separate module scopes while sharing non-prelude helpers (P1 #8)', async () => {
            const workspaceRoot = makeTempWorkspace('slate-cross-prelude-');
            const appPrelude = makeNode({
                name: '_prelude',
                kind: 'prelude',
                code: ['SCALE = 2'],
            });
            const libPrelude = makeNode({
                name: '_prelude',
                kind: 'prelude',
                code: ['SCALE = 3'],
            });
            const libHelper = makeNode({
                name: 'helper',
                code: [
                    'def helper(x: int) -> int:',
                    '    return x * SCALE',
                ],
            });
            const appCompute = makeNode({
                name: 'compute',
                uses: ['lib/helper'],
                code: [
                    'def compute(x: int) -> int:',
                    '    return helper(x) + SCALE',
                ],
                cases: [
                    { name: 'ten', input: { x: 10 }, expected: 32 },
                ],
                check: [
                    'def test_cross_folder_prelude_isolation():',
                    '    assert compute(10) == 32',
                    '    assert SCALE == 2',
                    '    assert helper(10) == 30',
                ],
            });

            const allNodes = new Map<string, SlateNode>([
                ['app/_prelude', appPrelude],
                ['app/compute', appCompute],
                ['lib/_prelude', libPrelude],
                ['lib/helper', libHelper],
            ]);
            const { dependencies } = collectExpandedDependencies('app/compute', appCompute, allNodes);
            const res = await runNodeVerification({
                workspaceRoot,
                node: appCompute,
                nodeId: 'app/compute',
                dependencies,
                isTrusted: true,
                timeoutMs: 20000,
            });
            expect(res.state, res.traceback).toBe('passed');
            expect(res.pydanticValid).toBe(true);
            expect(res.testsPassed).toBe(2);
        }, 25_000);

        it('passes explicitly referenced cross-folder prelude bindings to isolated foreign helpers', async () => {
            const workspaceRoot = makeTempWorkspace('slate-shared-prelude-dep-');
            const appPrelude = makeNode({
                name: '_prelude',
                kind: 'prelude',
                code: ['OFFSET = 1'],
            });
            const sharedPrelude = makeNode({
                name: '_prelude',
                kind: 'prelude',
                code: ['OFFSET = 10'],
            });
            const libHelper = makeNode({
                name: 'helper',
                uses: ['shared/_prelude'],
                code: [
                    'def helper(x: int) -> int:',
                    '    return x + OFFSET',
                ],
            });
            const appRun = makeNode({
                name: 'run',
                uses: ['lib/helper'],
                code: [
                    'def run(x: int) -> int:',
                    '    return helper(x) + OFFSET',
                ],
                cases: [
                    { name: 'five', input: { x: 5 }, expected: 16 },
                ],
                check: [
                    'def test_explicit_shared_prelude_in_helper():',
                    '    assert run(5) == 16',
                    '    assert OFFSET == 1',
                    '    assert helper(5) == 15',
                ],
            });

            const allNodes = new Map<string, SlateNode>([
                ['app/_prelude', appPrelude],
                ['app/run', appRun],
                ['lib/helper', libHelper],
                ['shared/_prelude', sharedPrelude],
            ]);
            const { dependencies } = collectExpandedDependencies('app/run', appRun, allNodes);
            const res = await runNodeVerification({
                workspaceRoot,
                node: appRun,
                nodeId: 'app/run',
                dependencies,
                isTrusted: true,
                timeoutMs: 20000,
            });
            expect(res.state, res.traceback).toBe('passed');
            expect(res.pydanticValid).toBe(true);
            expect(res.testsPassed).toBe(2);
        }, 25_000);

        it('sets package context and mirrored search paths for isolated foreign helpers using relative imports', async () => {
            const workspaceRoot = makeTempWorkspace('slate-foreign-rel-import-');
            const pkgDir = path.join(workspaceRoot, 'src', 'pkg');
            fs.mkdirSync(pkgDir, { recursive: true });
            fs.writeFileSync(path.join(pkgDir, '__init__.py'), '', 'utf8');
            fs.writeFileSync(path.join(pkgDir, 'shared.py'), 'OFFSET = 40\n', 'utf8');

            const libPrelude = makeNode({
                name: '_prelude',
                kind: 'prelude',
                code: ['SCALE = 3'],
            });
            const appPrelude = makeNode({
                name: '_prelude',
                kind: 'prelude',
                code: ['SCALE = 2'],
            });
            const libHelper = makeNode({
                name: 'helper',
                code: [
                    'def helper(x: int) -> int:',
                    '    from ..shared import OFFSET',
                    '    return x * SCALE + OFFSET',
                ],
            });
            const appRun = makeNode({
                name: 'run',
                uses: ['pkg/lib/helper'],
                code: [
                    'def run(x: int) -> int:',
                    '    return helper(x) + SCALE',
                ],
                cases: [
                    { name: 'five', input: { x: 5 }, expected: 57 },
                ],
                check: [
                    'def test_foreign_helper_relative_import():',
                    '    assert run(5) == 57',
                    '    assert SCALE == 2',
                    '    assert helper(5) == 55',
                ],
            });

            const allNodes = new Map<string, SlateNode>([
                ['pkg/app/_prelude', appPrelude],
                ['pkg/app/run', appRun],
                ['pkg/lib/_prelude', libPrelude],
                ['pkg/lib/helper', libHelper],
            ]);
            const { dependencies } = collectExpandedDependencies('pkg/app/run', appRun, allNodes);
            const res = await runNodeVerification({
                workspaceRoot,
                node: appRun,
                nodeId: 'pkg/app/run',
                dependencies,
                isTrusted: true,
                timeoutMs: 20000,
            });
            expect(res.state, res.traceback).toBe('passed');
            expect(res.pydanticValid).toBe(true);
            expect(res.testsPassed).toBe(2);
        }, 25_000);

        it('isolates aliased imports in foreign helpers so they do not overwrite target imports', async () => {
            const workspaceRoot = makeTempWorkspace('slate-foreign-import-alias-');
            const libPrelude = makeNode({
                name: '_prelude',
                kind: 'prelude',
                code: ['FACTOR = "1.5"'],
            });
            const libHelper = makeNode({
                name: 'helper',
                imports: ['import decimal as numeric'],
                code: [
                    'def helper(x: int) -> float:',
                    '    return float(numeric.Decimal(str(x)) * numeric.Decimal(FACTOR))',
                ],
            });
            const appRun = makeNode({
                name: 'run',
                imports: ['import math as numeric'],
                uses: ['lib/helper'],
                code: [
                    'def run(x: int) -> float:',
                    '    return numeric.sqrt(helper(x))',
                ],
                cases: [
                    { name: 'six', input: { x: 6 }, expected: 3.0, approx: true },
                ],
                check: [
                    'def test_isolated_alias_imports():',
                    '    assert run(6) == pytest.approx(3.0)',
                    '    assert helper(6) == pytest.approx(9.0)',
                ],
            });

            const allNodes = new Map<string, SlateNode>([
                ['lib/_prelude', libPrelude],
                ['lib/helper', libHelper],
                ['app/run', appRun],
            ]);
            const { dependencies } = collectExpandedDependencies('app/run', appRun, allNodes);
            const res = await runNodeVerification({
                workspaceRoot,
                node: appRun,
                nodeId: 'app/run',
                dependencies,
                isTrusted: true,
                timeoutMs: 20000,
            });
            expect(res.state, res.traceback).toBe('passed');
            expect(res.pydanticValid).toBe(true);
            expect(res.testsPassed).toBe(2);
        }, 25_000);
    });
});
