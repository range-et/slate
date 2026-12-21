import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import { withFileLock, writeFileAtomic } from '../vscode-extension/src/atomic_fs';
import { verifyProjectCi } from '../vscode-extension/src/ci_verifier';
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

        // Boot SlateMcpServer and run a normal tool call -> forces migration automatically
        const server = new SlateMcpServer(dir);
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
});
