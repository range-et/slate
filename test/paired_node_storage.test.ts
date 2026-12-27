import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import { withFileLock, writeFileAtomic } from '../vscode-extension/src/atomic_fs';
import { readProjectLibrary, verifyProjectCi } from '../vscode-extension/src/ci_verifier';
import { formatCompiledFiles } from '../vscode-extension/src/compile_formatter';
import { createActivityExpiryController } from '../src/harness/graph';
import { SlateMcpServer } from '../vscode-extension/src/mcp/slate_mcp_server';
import {
    assertSafeCodeFileName,
    computeCodeHash,
    extensionForLanguage,
    extractTopLevelImportsFromCode,
    findOrphanNodeSourceFilesSync,
    hydratePairedNode,
    migrateWorkspaceNodesToPaired,
    readNodeFromDisk,
    readNodeFromDiskSync,
    serializePairedNode,
    syncWorkspaceCodeHashes,
    writePairedNodeToDisk,
} from '../vscode-extension/src/node_storage';
import { indexNode } from '../vscode-extension/src/slate_folder';
import { parseNode, serializeConfig, serializeNode, type SlateNode } from '../vscode-extension/src/slate_model';

const tmpDirs: string[] = [];

function makeTempDir(prefix = 'slate-paired-'): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
}

function sampleNode(overrides: Partial<SlateNode> = {}): SlateNode {
    return {
        name: 'add',
        intent: 'Add two integers',
        contract: 'Returns a + b',
        context: [],
        cases: [{ input: { a: 2, b: 3 }, expected: 5 }],
        examples: [],
        locked: false,
        imports: [],
        uses: [],
        code: ['def add(a: int, b: int) -> int:', '    return a + b'],
        extra: {},
        ...overrides,
    };
}

afterEach(() => {
    while (tmpDirs.length > 0) {
        fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
    }
});

describe('Paired Atom Storage, codeHash Handshake & All-Language Support', () => {
    it('maps all 7 canonical languages to native extensions and rejects unsafe codeFile names', () => {
        expect(extensionForLanguage('python')).toBe('.py');
        expect(extensionForLanguage('typescript')).toBe('.ts');
        expect(extensionForLanguage('javascript')).toBe('.js');
        expect(extensionForLanguage('csharp')).toBe('.cs');
        expect(extensionForLanguage('cpp')).toBe('.cpp');
        expect(extensionForLanguage('arduino')).toBe('.ino');
        expect(extensionForLanguage('prose')).toBe('.md');

        expect(() => assertSafeCodeFileName('../escape.py')).toThrow(/Unsafe paired codeFile/);
        expect(() => assertSafeCodeFileName('sub/add.py')).toThrow(/Unsafe paired codeFile/);
        expect(() => assertSafeCodeFileName('noext')).toThrow(/Unsafe paired codeFile/);
    });

    it('extracts leading top-level imports for py/ts/js/cs/cpp/ino while leaving prose (.md) and prelude untouched', () => {
        const py = extractTopLevelImportsFromCode('import math\nfrom typing import Any\n\ndef f(x: Any) -> float:\n    return math.sqrt(x)\n', 'python');
        expect(py.imports).toEqual(['import math', 'from typing import Any']);
        expect(py.bodyLines[0]).toBe('def f(x: Any) -> float:');

        const ts = extractTopLevelImportsFromCode("import type { Foo } from './foo';\n\nexport function bar(x: Foo): Foo { return x; }\n", 'typescript');
        expect(ts.imports).toEqual(["import type { Foo } from './foo';"]);
        expect(ts.bodyLines[0]).toContain('export function bar');

        const cs = extractTopLevelImportsFromCode('using System;\n\npublic static int Inc(int x) => x + 1;\n', 'csharp');
        expect(cs.imports).toEqual(['using System;']);

        const cpp = extractTopLevelImportsFromCode('#include <cmath>\n\ndouble sq(double x) { return x * x; }\n', 'cpp');
        expect(cpp.imports).toEqual(['#include <cmath>']);

        const md = extractTopLevelImportsFromCode('import is just prose text here.\n\n# Heading\n', 'prose');
        expect(md.imports).toEqual([]);
        expect(md.bodyLines[0]).toBe('import is just prose text here.');

        const prelude = extractTopLevelImportsFromCode('import os\nCONST = 1\n', 'python', 'prelude');
        expect(prelude.imports).toEqual([]);
        expect(prelude.bodyLines[0]).toBe('import os');
    });

    it('enforces cryptographic codeHash handshake and marks verification stale on out-of-band edits', async () => {
        const dir = makeTempDir();
        fs.mkdirSync(path.join(dir, 'slate', 'nodes', 'math'), { recursive: true });
        fs.writeFileSync(
            path.join(dir, 'slate', 'slate.json'),
            serializeConfig({ slate: 3, name: 'demo', language: 'python', compile: { outDir: 'src' } }),
            'utf8',
        );

        const node = sampleNode({
            verification: { state: 'passed', timestamp: 1700000000000, sourceHash: 'abc' },
        });
        const written = await writePairedNodeToDisk(dir, 'math/add', node, 'python');
        expect(written.codeFile).toBe('add.py');
        expect(written.codeHash).toMatch(/^sha256:[0-9a-f]{64}$/);

        // JSON on disk must NOT contain inline "code"
        const jsonDisk = JSON.parse(fs.readFileSync(path.join(dir, written.jsonRelPath), 'utf8'));
        expect(jsonDisk.code).toBeUndefined();
        expect(jsonDisk.codeFile).toBe('add.py');
        expect(jsonDisk.codeHash).toBe(written.codeHash);

        // Compile & verify pass when handshake is sealed
        const server = new SlateMcpServer(dir);
        try {
            const comp = await server.toolCompile({});
            expect(comp.ok).toBe(true);
        } finally {
            server.close();
        }
        expect(verifyProjectCi(dir).valid).toBe(true);

        // Edit add.py out-of-band (even adding an import!) without updating add.json
        const absPy = path.join(dir, written.codeRelPath);
        fs.writeFileSync(absPy, 'import math\n\ndef add(a: int, b: int) -> int:\n    return int(math.fabs(a + b))\n', 'utf8');

        const hydrated = await readNodeFromDisk(dir, 'math/add', 'python');
        expect(hydrated.handshakeValid).toBe(false);
        expect(hydrated.handshakeError).toContain('handshake mismatch');
        expect(hydrated.node.verification?.state).toBe('stale');
        expect(hydrated.node.imports).toContain('import math');

        // indexNode surfaces code-hash-mismatch diagnostic
        const indexed = indexNode(written.jsonRelPath, fs.readFileSync(path.join(dir, written.jsonRelPath), 'utf8'), 'python', null, {
            pairedCodeText: fs.readFileSync(absPy, 'utf8'),
        });
        expect(indexed.document.diagnostics.some(d => d.code === 'code-hash-mismatch')).toBe(true);

        // CI verifier rejects handshake mismatch
        const ciBad = verifyProjectCi(dir);
        expect(ciBad.valid).toBe(false);
        expect(ciBad.errors.some(e => e.includes('[CODE_HASH_MISMATCH]'))).toBe(true);

        // syncWorkspaceCodeHashes re-seals codeHash while keeping verification.state = 'stale'
        const syncRes = await syncWorkspaceCodeHashes(dir);
        expect(syncRes.ok).toBe(true);
        expect(syncRes.synced).toEqual(['math/add']);
        const afterSync = await readNodeFromDisk(dir, 'math/add', 'python');
        expect(afterSync.handshakeValid).toBe(true);
        expect(afterSync.node.verification?.state).toBe('stale');
    });

    it('detects orphan source files under slate/nodes/ in CI verification', async () => {
        const dir = makeTempDir();
        fs.mkdirSync(path.join(dir, 'slate', 'nodes', 'math'), { recursive: true });
        fs.writeFileSync(
            path.join(dir, 'slate', 'slate.json'),
            serializeConfig({ slate: 3, name: 'demo', language: 'python', compile: { outDir: 'src' } }),
            'utf8',
        );
        await writePairedNodeToDisk(dir, 'math/add', sampleNode(), 'python');
        fs.writeFileSync(path.join(dir, 'slate', 'nodes', 'math', 'rogue.py'), 'def rogue():\n    return 1\n', 'utf8');

        expect(findOrphanNodeSourceFilesSync(dir)).toEqual(['slate/nodes/math/rogue.py']);
        const report = verifyProjectCi(dir);
        expect(report.valid).toBe(false);
        expect(report.errors.some(e => e.includes('[ORPHAN_NODE_SOURCE]') && e.includes('rogue.py'))).toBe(true);
    });

    it('forces automatic migration of legacy inline-code nodes on MCP boot across languages (py, ts, md)', async () => {
        const dir = makeTempDir();
        fs.mkdirSync(path.join(dir, 'slate', 'nodes', 'core'), { recursive: true });
        fs.writeFileSync(
            path.join(dir, 'slate', 'slate.json'),
            serializeConfig({ slate: 3, name: 'multi', language: 'python' }),
            'utf8',
        );
        // Write 3 legacy inline nodes: python, typescript, prose
        fs.writeFileSync(
            path.join(dir, 'slate', 'nodes', 'core', 'add.json'),
            serializeNode(sampleNode()),
            'utf8',
        );
        fs.writeFileSync(
            path.join(dir, 'slate', 'nodes', 'core', 'fmt.json'),
            serializeNode(sampleNode({
                name: 'fmt',
                language: 'typescript',
                code: ['export function fmt(x: number): string {', '    return String(x);', '}'],
            })),
            'utf8',
        );
        fs.writeFileSync(
            path.join(dir, 'slate', 'nodes', 'core', 'intro.json'),
            serializeNode(sampleNode({
                name: 'intro',
                language: 'prose',
                code: ['# Introduction', 'This is prose content.'],
            })),
            'utf8',
        );

        // Boot SlateMcpServer in trusted workspace -> forces migration automatically
        const server = new SlateMcpServer(dir, undefined, { isTrusted: true });
        try {
            const res = await server.callTool('slate_find', {});
            expect(res.isError).toBe(false);
        } finally {
            server.close();
        }

        expect(fs.existsSync(path.join(dir, 'slate', 'nodes', 'core', 'add.py'))).toBe(true);
        expect(fs.existsSync(path.join(dir, 'slate', 'nodes', 'core', 'fmt.ts'))).toBe(true);
        expect(fs.existsSync(path.join(dir, 'slate', 'nodes', 'core', 'intro.md'))).toBe(true);

        const addJson = JSON.parse(fs.readFileSync(path.join(dir, 'slate', 'nodes', 'core', 'add.json'), 'utf8'));
        expect(addJson.code).toBeUndefined();
        expect(addJson.codeFile).toBe('add.py');
        expect(addJson.codeHash).toBe(computeCodeHash(fs.readFileSync(path.join(dir, 'slate', 'nodes', 'core', 'add.py'), 'utf8')));

        // Second migration pass is a clean no-op
        const second = await migrateWorkspaceNodesToPaired(dir);
        expect(second.migrated).toEqual([]);
        expect(second.alreadyPaired).toEqual(['core/add', 'core/fmt', 'core/intro']);
    });

    it('serializes concurrent swarm writes to layout.json without losing disjoint positions', async () => {
        const dir = makeTempDir('slate-swarm-');
        fs.mkdirSync(path.join(dir, 'slate', 'nodes'), { recursive: true });
        fs.writeFileSync(
            path.join(dir, 'slate', 'slate.json'),
            serializeConfig({ slate: 3, name: 'swarm_demo', language: 'python' }),
            'utf8',
        );

        const lockPath = path.join(dir, '.slate', '.test.lock');
        const counterPath = path.join(dir, '.slate', 'counter.txt');
        await writeFileAtomic(counterPath, '0');
        await Promise.all(
            Array.from({ length: 6 }, () => withFileLock(lockPath, async () => {
                const cur = Number(fs.readFileSync(counterPath, 'utf8'));
                await new Promise(r => setTimeout(r, 10));
                await writeFileAtomic(counterPath, String(cur + 1));
            })),
        );
        expect(fs.readFileSync(counterPath, 'utf8')).toBe('6');

        // Parallel independent SlateMcpServer instances (simulating parallel Helium sub-architects)
        const s1 = new SlateMcpServer(dir);
        const s2 = new SlateMcpServer(dir);
        try {
            const [r1, r2] = await Promise.all([
                s1.callTool('slate_define_stub', {
                    stubs: [{
                        module: 'mod_a',
                        name: 'alpha',
                        signature: 'def alpha(x: int) -> int:',
                        intent: 'Alpha stub',
                        contract: 'Returns x + 1',
                        position: { x: 100, y: 100 },
                    }],
                }),
                s2.callTool('slate_define_stub', {
                    stubs: [{
                        module: 'mod_b',
                        name: 'beta',
                        signature: 'def beta(x: int) -> int:',
                        intent: 'Beta stub',
                        contract: 'Returns x * 2',
                        position: { x: 400, y: 200 },
                    }],
                }),
            ]);
            expect(r1.isError).toBe(false);
            expect(r2.isError).toBe(false);
        } finally {
            s1.close();
            s2.close();
        }

        const layout = JSON.parse(fs.readFileSync(path.join(dir, 'slate', 'layout.json'), 'utf8'));
        expect(layout.positions['mod_a/alpha']).toEqual({ x: 100, y: 100 });
        expect(layout.positions['mod_b/beta']).toEqual({ x: 400, y: 200 });
        expect(fs.existsSync(path.join(dir, 'slate', 'nodes', 'mod_a', 'alpha.py'))).toBe(true);
        expect(fs.existsSync(path.join(dir, 'slate', 'nodes', 'mod_b', 'beta.py'))).toBe(true);
    });

    it('preserves multiline imports, repairs missing codeHash without erasing source, and rejects untrusted ruff', async () => {
        // Multiline parenthesized Python import is left untouched rather than split mid-statement
        const multi = extractTopLevelImportsFromCode(
            'from typing import (\n    Any,\n    List,\n)\n\ndef f(x: List[Any]) -> int:\n    return len(x)\n',
            'python',
        );
        expect(multi.imports).toEqual([]);
        expect(multi.bodyLines[0]).toBe('from typing import (');

        // Paired node missing codeHash repairs metadata from existing paired source without erasing it
        const dir = makeTempDir('slate-repair-');
        fs.mkdirSync(path.join(dir, 'slate', 'nodes', 'math'), { recursive: true });
        fs.writeFileSync(
            path.join(dir, 'slate', 'slate.json'),
            serializeConfig({ slate: 3, name: 'repair', language: 'python' }),
            'utf8',
        );
        const pyText = 'def add(a: int, b: int) -> int:\n    return a + b\n';
        fs.writeFileSync(path.join(dir, 'slate', 'nodes', 'math', 'add.py'), pyText, 'utf8');
        fs.writeFileSync(
            path.join(dir, 'slate', 'nodes', 'math', 'add.json'),
            JSON.stringify({
                slate: 3,
                name: 'add',
                intent: 'Add ints',
                contract: 'Returns a + b',
                locked: false,
                codeFile: 'add.py',
            }, null, 2),
            'utf8',
        );
        const mig = await migrateWorkspaceNodesToPaired(dir);
        expect(mig.ok).toBe(true);
        expect(mig.migrated).toEqual(['math/add']);
        expect(fs.readFileSync(path.join(dir, 'slate', 'nodes', 'math', 'add.py'), 'utf8')).toBe(pyText);
        const repairedJson = JSON.parse(fs.readFileSync(path.join(dir, 'slate', 'nodes', 'math', 'add.json'), 'utf8'));
        expect(repairedJson.codeHash).toBe(computeCodeHash(pyText));

        // Untrusted MCP workspace does NOT auto-migrate on read-only slate_find
        const untrustedDir = makeTempDir('slate-untrusted-');
        fs.mkdirSync(path.join(untrustedDir, 'slate', 'nodes'), { recursive: true });
        fs.writeFileSync(
            path.join(untrustedDir, 'slate', 'slate.json'),
            serializeConfig({ slate: 3, name: 'u', language: 'python', compile: { outDir: 'src', formatter: 'ruff' } }),
            'utf8',
        );
        fs.writeFileSync(path.join(untrustedDir, 'slate', 'nodes', 'add.json'), serializeNode(sampleNode()), 'utf8');
        const untrustedServer = new SlateMcpServer(untrustedDir, undefined, { isTrusted: false });
        try {
            await untrustedServer.callTool('slate_find', {});
            expect(fs.existsSync(path.join(untrustedDir, 'slate', 'nodes', 'add.py'))).toBe(false);
            const comp = await untrustedServer.toolCompile({ dryRun: true });
            expect(comp.ok).toBe(false);
            expect((comp.diagnostics as Array<{ message: string }>).some(d => d.message.includes('requires a trusted workspace'))).toBe(true);
        } finally {
            untrustedServer.close();
        }
    });

    it('adversarial audit regressions: dry-run no-migration, flow_demo library compile, fail-closed formatter, library traversal guard, strictNoOverrides MCP, activity ordering, and self-host schema pass', async () => {
        // 1. formatCompiledFiles 3-arg default fails closed (AUD-010)
        const fmtRes = formatCompiledFiles(new Map([['a.py', 'x=1\n']]), 'ruff', process.cwd());
        expect(fmtRes.diagnostics.some(d => /trusted workspace/i.test(d.message))).toBe(true);

        // 2. readProjectLibrary blocks ../ path traversal (AUD-014)
        const travDir = makeTempDir('slate-lib-trav-');
        const outsidePy = path.join(path.dirname(travDir), `outside_${Date.now()}.py`);
        fs.writeFileSync(outsidePy, 'def secret_fn() -> int:\n    return 1\n', 'utf8');
        try {
            const libRes = readProjectLibrary(travDir, {
                slate: 3,
                name: 'trav',
                language: 'python',
                library: [`../${path.basename(outsidePy)}`],
            });
            expect(libRes.documents).toEqual([]);
            expect(libRes.libraryUnits.size).toBe(0);
        } finally {
            fs.rmSync(outsidePy, { force: true });
        }

        // 3. Trusted MCP dry-run calls do NOT mutate legacy inline node files on disk (H-02)
        const dryDir = makeTempDir('slate-dryrun-nomig-');
        fs.mkdirSync(path.join(dryDir, 'slate', 'nodes'), { recursive: true });
        fs.writeFileSync(
            path.join(dryDir, 'slate', 'slate.json'),
            serializeConfig({ slate: 3, name: 'dry', language: 'python' }),
            'utf8',
        );
        fs.writeFileSync(path.join(dryDir, 'slate', 'nodes', 'add.json'), serializeNode(sampleNode()), 'utf8');
        const drySrv = new SlateMcpServer(dryDir, undefined, { isTrusted: true });
        try {
            const syncDry = await drySrv.callTool('slate_sync_hashes', { dryRun: true });
            expect(syncDry.isError).toBe(false);
            expect(fs.existsSync(path.join(dryDir, 'slate', 'nodes', 'add.py'))).toBe(false);

            const layoutDry = await drySrv.callTool('slate_auto_layout', { dryRun: true });
            expect(layoutDry.isError).toBe(false);
            expect(fs.existsSync(path.join(dryDir, 'slate', 'nodes', 'add.py'))).toBe(false);

            // strictNoOverrides accepted and forwarded on slate_verify_ci (M-02)
            const ciRes = await drySrv.callTool('slate_verify_ci', { strictNoOverrides: true });
            expect(ciRes.isError).toBe(false);
        } finally {
            drySrv.close();
        }

        // 4. slate_compile --check loads slate.json library on examples/flow_demo (H-01)
        const flowDemoRoot = path.resolve(__dirname, '..', 'examples', 'flow_demo');
        const flowDemoSrv = new SlateMcpServer(flowDemoRoot, undefined, { isTrusted: false });
        try {
            const checkRes = await flowDemoSrv.callTool('slate_compile', { check: true });
            expect(checkRes.isError).toBe(false);
            const parsed = JSON.parse(checkRes.content[0].text) as { ok: boolean; upToDate: boolean };
            expect(parsed.ok).toBe(true);
            expect(parsed.upToDate).toBe(true);
        } finally {
            flowDemoSrv.close();
        }

        // 5. Self-hosted repo slate/ passes all 4 CI pillars (C-02)
        const repoRoot = path.resolve(__dirname, '..');
        const repoCi = verifyProjectCi(repoRoot, { isTrusted: false });
        expect(repoCi.pillars.schema.valid, repoCi.pillars.schema.errors.join('\n')).toBe(true);
        expect(repoCi.valid, repoCi.errors.join('\n')).toBe(true);

        // 6. createActivityExpiryController ignores stale out-of-order timestamps (AUD-013)
        let expired = 0;
        const ctrl = createActivityExpiryController(() => { expired += 1; });
        try {
            const newer = ctrl.apply({ phase: 'idle', timestamp: 2000 });
            expect(newer).toBeNull();
            const stale = ctrl.apply({ phase: 'forging', nodeIds: ['a'], timestamp: 1000, ttlMs: 5000 });
            expect(stale).toBeNull();
            expect(expired).toBe(0);
        } finally {
            ctrl.dispose();
        }
    });

    it('rejects escaping/symlinked node reads, skips symlinked dirs in walkFilesSync, and handles missing paired source in readNodeFromDiskSync', async () => {
        const wsDir = makeTempDir('slate-symlink-ws-');
        const outsideDir = makeTempDir('slate-symlink-outside-');
        fs.mkdirSync(path.join(wsDir, 'slate', 'nodes', 'ok'), { recursive: true });
        fs.writeFileSync(
            path.join(wsDir, 'slate', 'slate.json'),
            serializeConfig({ slate: 3, name: 'sym', language: 'python' }),
            'utf8',
        );

        // Normal paired node + sync read happy path
        await writePairedNodeToDisk(wsDir, 'ok/add', sampleNode(), 'python');
        const syncOk = readNodeFromDiskSync(wsDir, 'ok/add', 'python');
        expect(syncOk.handshakeValid).toBe(true);
        expect(syncOk.node.name).toBe('add');

        // Missing paired source file returns ENOENT-safe missing handshake error in both sync & async reads
        fs.rmSync(path.join(wsDir, 'slate', 'nodes', 'ok', 'add.py'));
        const syncMissing = readNodeFromDiskSync(wsDir, 'ok/add', 'python');
        expect(syncMissing.handshakeValid).toBe(false);
        expect(syncMissing.handshakeError).toMatch(/Missing paired source file/i);
        const asyncMissing = await readNodeFromDisk(wsDir, 'ok/add', 'python');
        expect(asyncMissing.handshakeValid).toBe(false);

        // Restore valid file for syncWorkspaceCodeHashes check
        await writePairedNodeToDisk(wsDir, 'ok/add', sampleNode(), 'python');

        // Outside directory linked via directory junction/symlink inside slate/nodes/
        const outsideNodeText = serializeNode(sampleNode({ name: 'escaped' }));
        fs.writeFileSync(path.join(outsideDir, 'escaped.json'), outsideNodeText, 'utf8');
        fs.writeFileSync(path.join(outsideDir, 'orphan.py'), 'def orphan() -> int:\n    return 1\n', 'utf8');
        const escapeLink = path.join(wsDir, 'slate', 'nodes', 'escape_dir');
        fs.symlinkSync(outsideDir, escapeLink, process.platform === 'win32' ? 'junction' : 'dir');

        await expect(readNodeFromDisk(wsDir, 'escape_dir/escaped', 'python')).rejects.toThrow(/escapes workspace root/i);
        expect(() => readNodeFromDiskSync(wsDir, 'escape_dir/escaped', 'python')).toThrow(/escapes workspace root/i);
        expect(findOrphanNodeSourceFilesSync(wsDir)).toEqual([]);
        const syncRes = await syncWorkspaceCodeHashes(wsDir);
        expect(syncRes.ok).toBe(true);
        expect(syncRes.upToDate).toEqual(['ok/add']);

        // File-level symlinks (executed whenever OS permissions allow file symlinks, including Linux CI)
        const outsideFile = path.join(outsideDir, 'secret.json');
        fs.writeFileSync(outsideFile, outsideNodeText, 'utf8');
        const symJson = path.join(wsDir, 'slate', 'nodes', 'ok', 'sym_node.json');
        let fileSymlinkSupported = false;
        try {
            fs.symlinkSync(outsideFile, symJson, 'file');
            fileSymlinkSupported = true;
        } catch {
            // Non-admin Windows without Developer Mode cannot create file symlinks.
        }
        if (fileSymlinkSupported) {
            await expect(readNodeFromDisk(wsDir, 'ok/sym_node', 'python')).rejects.toThrow(/symlinked node file/i);
            expect(() => readNodeFromDiskSync(wsDir, 'ok/sym_node', 'python')).toThrow(/symlinked node file/i);

            // Symlinked paired source file (live & dangling) is also refused on read
            const symCode = path.join(wsDir, 'slate', 'nodes', 'ok', 'sym_code.py');
            const symCodeMeta = path.join(wsDir, 'slate', 'nodes', 'ok', 'sym_code.json');
            fs.symlinkSync(path.join(outsideDir, 'orphan.py'), symCode, 'file');
            fs.writeFileSync(symCodeMeta, JSON.stringify({
                slate: 3,
                name: 'sym_code',
                intent: 'Symlinked code test',
                contract: 'none',
                locked: false,
                codeFile: 'sym_code.py',
                codeHash: computeCodeHash('def orphan() -> int:\n    return 1\n'),
            }, null, 2), 'utf8');
            await expect(readNodeFromDisk(wsDir, 'ok/sym_code', 'python')).rejects.toThrow(/symlinked node file/i);
            expect(() => readNodeFromDiskSync(wsDir, 'ok/sym_code', 'python')).toThrow(/symlinked node file/i);
            const syncWithBadCode = await syncWorkspaceCodeHashes(wsDir, { nodeIds: ['ok/sym_code'] });
            expect(syncWithBadCode.ok).toBe(false);
            expect(syncWithBadCode.errors.some(e => /symlinked node file/i.test(e))).toBe(true);

            // Dangling paired source symlink is still caught via lstat (never silently treated as ENOENT)
            fs.rmSync(path.join(outsideDir, 'orphan.py'));
            await expect(readNodeFromDisk(wsDir, 'ok/sym_code', 'python')).rejects.toThrow(/symlinked node file/i);
            expect(() => readNodeFromDiskSync(wsDir, 'ok/sym_code', 'python')).toThrow(/symlinked node file/i);
        }
    });
});
