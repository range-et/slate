import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { compileTypeScript } from '../vscode-extension/src/compile/ts';
import { SlateMcpServer } from '../vscode-extension/src/mcp/slate_mcp_server';
import { readNodeFromDisk } from '../vscode-extension/src/node_storage';
import { portTsProject } from '../vscode-extension/src/port/ts_importer';
import {
    emptyLayout,
    nodeIdForPath,
    parseConfig,
    serializeLayout,
    serializeNode,
    type SlateNode,
} from '../vscode-extension/src/slate_folder';

const REPO_ROOT = path.resolve(__dirname, '..');

function normalizeEol(text: string): string {
    return text.replace(/\r\n/g, '\n');
}

/**
 * Type-check an emitted TS/TSX file by overlaying it onto its real repo path using the
 * project's actual `tsconfig.json` compiler options and real dependencies.
 */
function typeCheckOverlaidRepoFile(
    tsconfigRelPath: string,
    overlaidRepoRelPath: string,
    emittedContent: string,
): string[] {
    const tsconfigAbs = path.join(REPO_ROOT, tsconfigRelPath);
    const configDir = path.dirname(tsconfigAbs);
    const readRes = ts.readConfigFile(tsconfigAbs, ts.sys.readFile);
    if (readRes.error) {
        return [ts.flattenDiagnosticMessageText(readRes.error.messageText, '\n')];
    }
    const parsed = ts.parseJsonConfigFileContent(readRes.config, ts.sys, configDir);
    const targetAbs = path.resolve(REPO_ROOT, overlaidRepoRelPath);
    const targetNorm = targetAbs.replace(/\\/g, '/').toLowerCase();

    const baseHost = ts.createCompilerHost(parsed.options, true);
    const host: ts.CompilerHost = {
        ...baseHost,
        fileExists: fileName => fileName.replace(/\\/g, '/').toLowerCase() === targetNorm || baseHost.fileExists(fileName),
        readFile: fileName => (fileName.replace(/\\/g, '/').toLowerCase() === targetNorm ? emittedContent : baseHost.readFile(fileName)),
        getSourceFile: (fileName, languageVersion, onError, shouldCreateNewSourceFile) => {
            if (fileName.replace(/\\/g, '/').toLowerCase() === targetNorm) {
                const scriptKind = targetAbs.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
                return ts.createSourceFile(fileName, emittedContent, languageVersion, true, scriptKind);
            }
            return baseHost.getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
        },
    };
    const program = ts.createProgram([targetAbs], {
        ...parsed.options,
        noEmit: true,
        typeRoots: [
            path.join(configDir, 'node_modules', '@types'),
            path.join(REPO_ROOT, 'node_modules', '@types'),
        ],
    }, host);
    const sf = program.getSourceFile(targetAbs);
    const diags = [
        ...program.getSyntacticDiagnostics(sf),
        ...program.getSemanticDiagnostics(sf),
    ];
    return diags.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
}

async function loadAllRepoSlateNodes(defaultLanguage: string): Promise<Map<string, SlateNode>> {
    const nodesRoot = path.join(REPO_ROOT, 'slate', 'nodes');
    const nodes = new Map<string, SlateNode>();
    const walk = async (dir: string): Promise<void> => {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                await walk(full);
            } else if (entry.isFile() && entry.name.endsWith('.json')) {
                const rel = path.relative(REPO_ROOT, full).replace(/\\/g, '/');
                const id = nodeIdForPath(rel);
                if (!id) continue;
                nodes.set(id, (await readNodeFromDisk(REPO_ROOT, id, defaultLanguage)).node);
            }
        }
    };
    await walk(nodesRoot);
    return nodes;
}

describe('S-901 staged self-hosting gate (#16)', () => {
    let tmpDir: string;
    let server: SlateMcpServer;

    beforeEach(async () => {
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slate-s901-gate-'));
        await fs.mkdir(path.join(tmpDir, 'slate', 'nodes'), { recursive: true });
        await fs.mkdir(path.join(tmpDir, 'slate', 'flows'), { recursive: true });
        server = new SlateMcpServer(tmpDir, undefined, { isTrusted: true });
    });

    afterEach(async () => {
        await fs.rm(tmpDir, { recursive: true, force: true });
    });

    it('Stage 1: real repo slate/ project compiles deterministically with exact zero-drift match against vscode-extension/src/generated/', async () => {
        const repoConfig = parseConfig(await fs.readFile(path.join(REPO_ROOT, 'slate', 'slate.json'), 'utf8'));
        const nodes = await loadAllRepoSlateNodes(repoConfig.language);
        const compiled = compileTypeScript(nodes, repoConfig, new Map());
        expect(compiled.diagnostics.filter(d => d.severity === 'error')).toEqual([]);

        const emittedFiles = Array.from(compiled.files.keys()).sort();
        const generatedDir = path.join(REPO_ROOT, 'vscode-extension', 'src', 'generated');
        const diskEntries = (await fs.readdir(generatedDir)).filter(f => f.endsWith('.ts')).sort();

        expect(emittedFiles).toEqual(diskEntries);
        expect(emittedFiles).toEqual(expect.arrayContaining([
            'layout_core.ts',
            'pii_core.ts',
            'usage_core.ts',
            'forge_pool_core.ts',
            'forge_policy_core.ts',
        ]));
        for (const rel of emittedFiles) {
            const emittedText = normalizeEol(compiled.files.get(rel)!);
            const diskText = normalizeEol(await fs.readFile(path.join(generatedDir, rel), 'utf8'));
            expect(emittedText, `Drift detected in vscode-extension/src/generated/${rel}`).toBe(diskText);
        }
    });

    it('Stage 2: extension class (ForgeWorkerPool) ports with methods as owned node files and compiles back to type-checked TS', async () => {
        const relPath = 'vscode-extension/src/forge_worker_pool.ts';
        const src = await fs.readFile(path.join(REPO_ROOT, relPath), 'utf8');
        const ported = portTsProject(new Map([[relPath, src]]), 'typescript', { splitClasses: true });

        const classFrames = Array.from(ported.nodes.entries()).filter(([, n]) => n.kind === 'class');
        const ownedMethods = Array.from(ported.nodes.entries()).filter(([, n]) => Boolean(n.classOwner));
        expect(classFrames.some(([, n]) => n.name === 'ForgeWorkerPool')).toBe(true);
        expect(ownedMethods.length).toBeGreaterThanOrEqual(4);
        expect(ownedMethods.some(([, n]) => n.name === 'execute')).toBe(true);

        await fs.writeFile(
            path.join(tmpDir, 'slate', 'slate.json'),
            JSON.stringify({ slate: 3, name: 's901_stage2', language: 'typescript', compile: { outDir: 'out-stage2' } }, null, 2),
            'utf8',
        );
        await fs.writeFile(path.join(tmpDir, 'slate', 'layout.json'), serializeLayout(emptyLayout()), 'utf8');
        for (const [nodeId, node] of ported.nodes.entries()) {
            const full = path.join(tmpDir, 'slate', 'nodes', `${nodeId}.json`);
            await fs.mkdir(path.dirname(full), { recursive: true });
            await fs.writeFile(full, serializeNode(node), 'utf8');
        }

        const compileRes = await server.callTool('slate_compile', { dryRun: false });
        expect(compileRes.isError).toBe(false);
        const compiled = JSON.parse(compileRes.content[0].text) as {
            ok: boolean;
            files: string[];
            diagnostics: Array<{ severity: string; message: string }>;
        };
        expect(compiled.ok).toBe(true);
        expect(compiled.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
        const outRel = compiled.files.find(f => f.includes('forge_worker_pool'));
        expect(outRel).toBeDefined();
        const outText = await fs.readFile(path.join(tmpDir, 'out-stage2', outRel!), 'utf8');
        expect(outText).toContain('// Generated by Slate');
        expect(outText).toContain('class ForgeWorkerPool');
        expect(outText).toContain('execute<T>');
        expect(typeCheckOverlaidRepoFile('vscode-extension/tsconfig.json', relPath, outText)).toEqual([]);
    }, 20000);

    it('Stage 3: TSX component (UsagePanel) keeps React closures inside its component node and compiles back to type-checked TSX', async () => {
        const relPath = 'src/harness/usage_panel.tsx';
        const src = await fs.readFile(path.join(REPO_ROOT, relPath), 'utf8');
        const ported = portTsProject(new Map([[relPath, src]]), 'typescript', { splitClasses: true });

        const componentEntry = Array.from(ported.nodes.entries()).find(([, n]) => n.name === 'UsagePanel');
        expect(componentEntry).toBeDefined();
        const componentCode = componentEntry![1].code.join('\n');
        // React hooks/closures stay inside the component node rather than being extracted as top-level nodes.
        expect(componentCode).toContain('useEffect');
        expect(componentCode).toContain('const onKey =');
        expect(Array.from(ported.nodes.values()).every(n => n.name !== 'onKey')).toBe(true);

        await fs.writeFile(
            path.join(tmpDir, 'slate', 'slate.json'),
            JSON.stringify({ slate: 3, name: 's901_stage3', language: 'typescript', compile: { outDir: 'out-stage3' } }, null, 2),
            'utf8',
        );
        await fs.writeFile(path.join(tmpDir, 'slate', 'layout.json'), serializeLayout(emptyLayout()), 'utf8');
        for (const [nodeId, node] of ported.nodes.entries()) {
            const full = path.join(tmpDir, 'slate', 'nodes', `${nodeId}.json`);
            await fs.mkdir(path.dirname(full), { recursive: true });
            await fs.writeFile(full, serializeNode(node), 'utf8');
        }

        const compileRes = await server.callTool('slate_compile', { dryRun: false });
        expect(compileRes.isError).toBe(false);
        const compiled = JSON.parse(compileRes.content[0].text) as {
            ok: boolean;
            files: string[];
            diagnostics: Array<{ severity: string; message: string }>;
        };
        expect(compiled.ok).toBe(true);
        expect(compiled.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
        const outRel = compiled.files.find(f => f.endsWith('.tsx'));
        expect(outRel).toBeDefined();
        const outText = await fs.readFile(path.join(tmpDir, 'out-stage3', outRel!), 'utf8');
        expect(outText).toContain('// Generated by Slate');
        expect(outText).toContain('export function UsagePanel');
        expect(typeCheckOverlaidRepoFile('tsconfig.json', relPath, outText)).toEqual([]);
    }, 20000);

    it('Stage 4: compile refuses to overwrite hand-written non-Slate-generated files in outDir', async () => {
        await fs.writeFile(
            path.join(tmpDir, 'slate', 'slate.json'),
            JSON.stringify({ slate: 3, name: 's901_stage4', language: 'typescript', compile: { outDir: 'out-stage4' } }, null, 2),
            'utf8',
        );
        await fs.writeFile(path.join(tmpDir, 'slate', 'layout.json'), serializeLayout(emptyLayout()), 'utf8');
        await fs.writeFile(
            path.join(tmpDir, 'slate', 'nodes', 'greet.json'),
            serializeNode({
                name: 'greet',
                language: 'typescript',
                intent: 'Greet user',
                contract: 'Returns hello string',
                imports: [],
                uses: [],
                context: [],
                code: ['export function greet(name: string): string {', '    return `Hello, ${name}!`;', '}'],
                cases: [],
                examples: [],
                locked: false,
                extra: { modulePath: 'handwritten.ts', extension: '.ts', exported: true },
            }),
            'utf8',
        );

        const handWrittenPath = path.join(tmpDir, 'out-stage4', 'handwritten.ts');
        await fs.mkdir(path.dirname(handWrittenPath), { recursive: true });
        const sentinel = '// Hand-written production code — must NEVER be overwritten by Slate!\nexport const KEEP = 42;\n';
        await fs.writeFile(handWrittenPath, sentinel, 'utf8');

        const compileRes = await server.callTool('slate_compile', { dryRun: false });
        if (compileRes.isError) {
            expect(compileRes.content[0].text).toMatch(/non-generated|not generated|overwrite/i);
        } else {
            const payload = JSON.parse(compileRes.content[0].text) as {
                ok: boolean;
                writtenFiles: string[];
                diagnostics: Array<{ severity: string; message: string }>;
            };
            expect(payload.ok).toBe(false);
            expect(payload.writtenFiles).not.toContain('handwritten.ts');
            expect(payload.diagnostics.some(d => d.severity === 'error' && /non-generated|not generated|overwrite/i.test(d.message))).toBe(true);
        }
        expect(await fs.readFile(handWrittenPath, 'utf8')).toBe(sentinel);
    });
});
