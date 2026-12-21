import * as assert from 'assert';
import * as http from 'http';
import * as path from 'path';

import * as vscode from 'vscode';

type Snapshot = {
    revision: number;
    notes?: Array<{ id: string; title: string; body: string; attachedTo: string | null }>;
    layout?: Record<string, { x: number; y: number }>;
    documents: Array<{
        path: string;
        sourceHash: string;
        imports?: string[];
        uses?: string[];
        diagnostics: Array<{ code: string }>;
        units: Array<{ id: string; name: string; annotation: Record<string, unknown> | null }>;
    }>;
};

async function waitForSnapshot(predicate: (snapshot: Snapshot) => boolean): Promise<Snapshot> {
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
        const snapshot = await vscode.commands.executeCommand<Snapshot | undefined>('slate.test.getSnapshot');
        if (snapshot && predicate(snapshot)) return snapshot;
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('Timed out waiting for the Slate harness snapshot.');
}

suite('Slate Extension Host', () => {
    test('indexes dirty node buffers, reveals node files, and undoes host edits natively', async () => {
        const extension = vscode.extensions.getExtension('indrajeet-haldar.slate-code');
        assert.ok(extension, 'Slate extension is installed in the test host');
        await extension.activate();

        const root = vscode.workspace.workspaceFolders?.[0]?.uri;
        assert.ok(root, 'fixture workspace is open');
        const folder = vscode.Uri.joinPath(root, 'folder_project', 'slate');
        const clampUri = vscode.Uri.joinPath(folder, 'nodes', 'clamp.json');
        const normalizeUri = vscode.Uri.joinPath(folder, 'nodes', 'normalize.json');
        const clampPyUri = vscode.Uri.joinPath(folder, 'nodes', 'clamp.py');
        const normalizePyUri = vscode.Uri.joinPath(folder, 'nodes', 'normalize.py');
        const clampBefore = await vscode.workspace.fs.readFile(clampUri);
        const normalizeBefore = await vscode.workspace.fs.readFile(normalizeUri);
        const clampPyBefore = await vscode.workspace.fs.readFile(clampPyUri).then(b => b, () => null);
        const normalizePyBefore = await vscode.workspace.fs.readFile(normalizePyUri).then(b => b, () => null);
        try {
            const clamp = await vscode.workspace.openTextDocument(clampUri);
            const editor = await vscode.window.showTextDocument(clamp);
            const intentAt = clamp.getText().indexOf('Clamp an integer');
            await editor.edit(builder => builder.replace(new vscode.Range(
                clamp.positionAt(intentAt), clamp.positionAt(intentAt + 'Clamp an integer'.length),
            ), 'Dirty intent'));
            assert.equal(clamp.isDirty, true);

            await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.joinPath(folder, 'slate.json'), 'slate.editor');
            await waitForSnapshot(value => value.documents.some(document =>
                document.units[0]?.annotation?.intent === 'Dirty intent to inclusive bounds'));

            await vscode.commands.executeCommand('slate.test.revealUnit', 'normalize');
            const active = vscode.window.activeTextEditor!;
            assert.equal(active?.document.uri.toString(), normalizeUri.toString());
            const revealLine = active.document.lineAt(active.selection.active.line).text;
            assert.ok(revealLine.includes('"code"') || revealLine.includes('"codeFile"'), 'reveal lands on the code');

            await vscode.commands.executeCommand('slate.test.postMessage', {
                type: 'action', action: { kind: 'setAnnotationField', target: 'normalize', field: 'intent', text: 'Undoable intent' },
            });
            assert.ok(active.document.getText().includes('Undoable intent'));
            await waitForSnapshot(value => value.documents.some(document => document.units[0]?.annotation?.intent === 'Undoable intent'));
            await vscode.window.showTextDocument(active.document, { preserveFocus: false });
            await vscode.commands.executeCommand('undo');
            const deadline = Date.now() + 5_000;
            while (active.document.getText().includes('Undoable intent') && Date.now() < deadline) {
                await new Promise(resolve => setTimeout(resolve, 50));
            }
            assert.ok(!active.document.getText().includes('Undoable intent'), 'native undo reverts the host edit');
        } finally {
            for (const document of vscode.workspace.textDocuments.filter(item => item.isDirty)) {
                await vscode.window.showTextDocument(document);
                await vscode.commands.executeCommand('workbench.action.files.revert');
            }
            await vscode.commands.executeCommand('workbench.action.closeAllEditors');
            await vscode.workspace.fs.writeFile(clampUri, clampBefore);
            await vscode.workspace.fs.writeFile(normalizeUri, normalizeBefore);
            if (clampPyBefore) await vscode.workspace.fs.writeFile(clampPyUri, clampPyBefore);
            if (normalizePyBefore) await vscode.workspace.fs.writeFile(normalizePyUri, normalizePyBefore);
        }
    });

    test('persists board notes in layout.json without changing node files', async () => {
        const root = vscode.workspace.workspaceFolders?.[0]?.uri;
        assert.ok(root, 'fixture workspace is open');
        const folder = vscode.Uri.joinPath(root, 'folder_project', 'slate');
        const layoutUri = vscode.Uri.joinPath(folder, 'layout.json');
        const clampUri = vscode.Uri.joinPath(folder, 'nodes', 'clamp.json');
        const read = async (uri: vscode.Uri) => new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
        const layoutBefore = await read(layoutUri);
        const post = (message: unknown) => vscode.commands.executeCommand('slate.test.postMessage', message);

        try {
            await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.joinPath(folder, 'slate.json'), 'slate.editor');
            const initial = await waitForSnapshot(snapshot => snapshot.documents.length === 2);
            const clampBefore = await read(clampUri);
            await post({ type: 'noteCreate', revision: initial.revision, x: 321, y: 123, attachedTo: 'clamp' });
            const created = await waitForSnapshot(snapshot => snapshot.notes?.length === 1);
            const note = created.notes![0];
            await post({
                type: 'noteUpdate', revision: created.revision, noteId: note.id,
                title: 'Review behavior', body: 'Keep this on the board.', attachedTo: 'clamp',
            });
            const updated = await waitForSnapshot(snapshot => snapshot.notes?.[0]?.title === 'Review behavior');

            const layout = JSON.parse(await read(layoutUri));
            assert.deepEqual(layout.notes, [{ id: note.id, title: 'Review behavior', body: 'Keep this on the board.', attachedTo: 'clamp' }]);
            assert.deepEqual(layout.positions[note.id], { x: 321, y: 123 });
            assert.equal(await read(clampUri), clampBefore);

            await post({ type: 'noteDelete', revision: updated.revision, noteId: note.id });
            await waitForSnapshot(snapshot => snapshot.notes?.length === 0);
            const afterDelete = JSON.parse(await read(layoutUri));
            assert.deepEqual(afterDelete.notes, []);
            assert.equal(afterDelete.positions[note.id], undefined);
        } finally {
            await vscode.commands.executeCommand('workbench.action.closeAllEditors');
            await vscode.workspace.fs.writeFile(layoutUri, new TextEncoder().encode(layoutBefore));
        }
    });

    test('answers usageRequest with the per-project ledger summary and survives malformed ledger lines (#84)', async () => {
        const root = vscode.workspace.workspaceFolders?.[0]?.uri;
        assert.ok(root, 'fixture workspace is open');
        const project = vscode.Uri.joinPath(root, 'folder_project');
        const folder = vscode.Uri.joinPath(project, 'slate');
        const slateDir = vscode.Uri.joinPath(project, '.slate');
        const ledgerUri = vscode.Uri.joinPath(slateDir, 'usage', 'ledger.jsonl');
        const post = (message: unknown) => vscode.commands.executeCommand('slate.test.postMessage', message);
        type UsageMessage = { type: string; summary?: { allTime: { requests: number; totalTokens: number }; session: { requests: number }; skippedLines: number; byNode: Array<{ key: string }> } };
        const latestSummary = async () => {
            const deadline = Date.now() + 5_000;
            while (Date.now() < deadline) {
                const messages = await vscode.commands.executeCommand<UsageMessage[]>('slate.test.takeMessages') ?? [];
                const found = messages.filter(message => message.type === 'usageSummary').at(-1);
                if (found?.summary) return found.summary;
                await new Promise(resolve => setTimeout(resolve, 100));
            }
            throw new Error('Timed out waiting for usageSummary.');
        };
        try {
            await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.joinPath(folder, 'slate.json'), 'slate.editor');
            await waitForSnapshot(snapshot => snapshot.documents.length === 2);
            await vscode.commands.executeCommand('slate.test.takeMessages');
            await post({ type: 'usageRequest' });
            const empty = await latestSummary();
            assert.equal(empty.allTime.requests, 0);
            assert.equal(empty.session.requests, 0);

            const line = JSON.stringify({
                ts: new Date().toISOString(), operation: 'forge', provider: 'openrouter', model: 'qwen/qwen3-coder-next', host: 'openrouter.ai',
                nodeId: 'clamp', attempt: 1, promptTokens: 400, completionTokens: 120, durationMs: 900, outcome: 'ok', estimated: false, cost: 0.0002,
            });
            await vscode.workspace.fs.writeFile(ledgerUri, new TextEncoder().encode(`${line}\n{not json\n`));
            await post({ type: 'usageRequest' });
            const populated = await latestSummary();
            assert.equal(populated.allTime.requests, 1);
            assert.equal(populated.allTime.totalTokens, 520);
            assert.equal(populated.skippedLines, 1);
            assert.deepEqual(populated.byNode.map(row => row.key), ['clamp']);
            assert.equal(populated.session.requests, 0, 'ledger lines from earlier sessions are not session usage');
        } finally {
            await vscode.commands.executeCommand('workbench.action.closeAllEditors');
            try { await vscode.workspace.fs.delete(vscode.Uri.joinPath(slateDir, 'usage'), { recursive: true }); } catch { /* not created */ }
        }
    });

    test('edits slate/ node JSON through the folder host without re-indexing on layout', async () => {
        const root = vscode.workspace.workspaceFolders?.[0]?.uri;
        assert.ok(root, 'fixture workspace is open');
        const folder = vscode.Uri.joinPath(root, 'folder_project', 'slate');
        const configUri = vscode.Uri.joinPath(folder, 'slate.json');
        const layoutUri = vscode.Uri.joinPath(folder, 'layout.json');
        const normalizeUri = vscode.Uri.joinPath(folder, 'nodes', 'normalize.json');
        const clampUri = vscode.Uri.joinPath(folder, 'nodes', 'clamp.json');
        const read = async (uri: vscode.Uri) => new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
        const layoutBefore = await read(layoutUri);
        const normalizeBefore = await read(normalizeUri);
        const clampBefore = await read(clampUri);
        const post = (message: unknown) => vscode.commands.executeCommand('slate.test.postMessage', message);

        try {
            await vscode.commands.executeCommand('vscode.openWith', configUri, 'slate.editor');
            await waitForSnapshot(snapshot => snapshot.documents.length === 2);
            // Opening refreshes more than once (open + webview ready); start from the settled snapshot.
            await new Promise(resolve => setTimeout(resolve, 800));
            const initial = (await vscode.commands.executeCommand<Snapshot>('slate.test.getSnapshot'))!;
            const normalize = initial.documents.find(document => document.path === 'slate/nodes/normalize.json');
            assert.ok(normalize, 'normalize node is indexed by its path');
            assert.deepEqual(normalize.diagnostics, []);
            assert.equal(normalize.units[0].id, 'normalize');
            assert.deepEqual(normalize.units[0].annotation?.dependencies, ['clamp']);

            // Layout is a plain write: the file changes, the revision does not.
            await post({ type: 'layout', revision: initial.revision, positions: { normalize: { x: 512, y: 256 } } });
            assert.deepEqual(JSON.parse(await read(layoutUri)).positions.normalize, { x: 512, y: 256 });
            await new Promise(resolve => setTimeout(resolve, 600));
            const afterLayout = await vscode.commands.executeCommand<Snapshot>('slate.test.getSnapshot');
            assert.equal(afterLayout?.revision, initial.revision);

            // Metadata edits touch only that field.
            await post({ type: 'action', action: { kind: 'setAnnotationField', target: 'normalize', field: 'intent', text: 'Scale a score to 0–100' } });
            const withIntent = JSON.parse(await read(normalizeUri));
            assert.equal(withIntent.intent, 'Scale a score to 0–100');
            assert.equal(withIntent.describedBy, 'human');
            assert.deepEqual(withIntent.code, JSON.parse(normalizeBefore).code);

            // Context added by a wire or the picker lands in the consumer's JSON and can be removed.
            await post({ type: 'action', action: { kind: 'setContext', consumer: 'clamp', dependency: 'normalize', enabled: true } });
            assert.deepEqual(JSON.parse(await read(clampUri)).context, ['normalize']);
            await post({ type: 'action', action: { kind: 'setContext', consumer: 'clamp', dependency: 'normalize', enabled: false } });
            assert.equal(JSON.parse(await read(clampUri)).context, undefined);

            // Code edits are rejected when stale or renamed, accepted otherwise.
            const current = await waitForSnapshot(snapshot => snapshot.documents.some(document =>
                document.units[0]?.annotation?.intent === 'Scale a score to 0–100'));
            const hash = current.documents.find(document => document.path === 'slate/nodes/normalize.json')!.sourceHash;
            const normalizePyUri = vscode.Uri.joinPath(folder, 'nodes', 'normalize.py');
            const normalizePyBefore = await read(normalizePyUri);
            const readCodeLines = async () => (await read(normalizePyUri)).replace(/\r\n?/g, '\n').trimEnd().split('\n');
            const codeBefore = await readCodeLines();
            const body = 'def normalize(score: int, maximum: int) -> int:\n    return score * 100 // maximum\n';
            await post({ type: 'action', action: { kind: 'setNodeCode', target: 'normalize', code: body, baseHash: 'sha256:stale' } });
            assert.deepEqual(await readCodeLines(), codeBefore);
            await post({ type: 'action', action: { kind: 'setNodeCode', target: 'normalize', code: body.replace('def normalize', 'def renamed'), baseHash: hash } });
            assert.deepEqual(await readCodeLines(), codeBefore);
            await post({ type: 'action', action: { kind: 'setNodeCode', target: 'normalize', code: body, baseHash: hash } });
            assert.deepEqual(await readCodeLines(), [
                'def normalize(score: int, maximum: int) -> int:',
                '    return score * 100 // maximum',
            ]);
            await vscode.workspace.fs.writeFile(normalizePyUri, new TextEncoder().encode(normalizePyBefore));
        } finally {
            await vscode.workspace.fs.writeFile(layoutUri, new TextEncoder().encode(layoutBefore));
            await vscode.workspace.fs.writeFile(normalizeUri, new TextEncoder().encode(normalizeBefore));
            await vscode.workspace.fs.writeFile(clampUri, new TextEncoder().encode(clampBefore));
        }
    });

    test('refs, placeholders, root and flow wires, extraction, and compile go through the folder host', async () => {
        const root = vscode.workspace.workspaceFolders?.[0]?.uri;
        assert.ok(root, 'fixture workspace is open');
        const project = vscode.Uri.joinPath(root, 'folder_project');
        const folder = vscode.Uri.joinPath(project, 'slate');
        const layoutUri = vscode.Uri.joinPath(folder, 'layout.json');
        const read = async (uri: vscode.Uri) => JSON.parse(new TextDecoder().decode(await vscode.workspace.fs.readFile(uri)));
        const layoutBefore = await vscode.workspace.fs.readFile(layoutUri);
        const act = (action: Record<string, unknown>) => vscode.commands.executeCommand('slate.test.postMessage', { type: 'action', action });
        try {
            await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.joinPath(folder, 'slate.json'), 'slate.editor');
            await waitForSnapshot(snapshot => snapshot.documents.length === 2);

            await act({ kind: 'createRef', target: 'clamp', x: 10, y: 20 });
            const mainUri = vscode.Uri.joinPath(folder, 'flows', 'main.json');
            const [ref] = (await read(mainUri)).instances;
            assert.equal(ref.node, 'clamp');
            assert.equal((await read(layoutUri)).refs, undefined);
            assert.deepEqual((await read(layoutUri)).positions[ref.id], { x: 10, y: 20 });

            // Wiring to a definition on the root canvas instantiates a root call instance in main.json; unwiring keeps both instances.
            await act({ kind: 'connectData', from: `${ref.id}.out`, to: 'normalize.in:score' });
            const main = await read(mainUri);
            assert.deepEqual(main.instances, [{ id: ref.id, node: 'clamp' }, { id: 'ref_normalize', node: 'normalize' }]);
            assert.deepEqual(main.wires, [{ from: `${ref.id}.out`, to: 'ref_normalize.in:score' }]);
            await act({ kind: 'disconnectData', from: `${ref.id}.out`, to: 'ref_normalize.in:score' });
            assert.deepEqual((await read(mainUri)).instances, [{ id: ref.id, node: 'clamp' }, { id: 'ref_normalize', node: 'normalize' }]);
            assert.deepEqual((await read(mainUri)).wires, []);

            await act({ kind: 'createPlaceholder', name: 'clamp', x: 1, y: 2 });
            const placeholder = (await read(layoutUri)).placeholders[0];
            await act({ kind: 'placeholderToRef', id: placeholder.id });
            const convertedLayout = await read(layoutUri);
            assert.equal(convertedLayout.placeholders, undefined);
            assert.equal(convertedLayout.refs, undefined);
            const afterConvert = await read(mainUri);
            assert.deepEqual(afterConvert.instances.map((item: { node: string }) => item.node), ['clamp', 'normalize', 'clamp']);
            await act({ kind: 'deleteItems', ids: afterConvert.instances.map((item: { id: string }) => item.id) });
            assert.deepEqual((await read(mainUri)).instances, []);

            // Legacy layout.refs and implied root instances migrate cleanly on refresh without breaking wires.
            await vscode.workspace.fs.writeFile(layoutUri, new TextEncoder().encode(JSON.stringify({
                positions: { 'ref-legacy': { x: 40, y: 50 }, normalize: { x: 100, y: 120 } },
                notes: [],
                refs: [{ id: 'ref-legacy', target: 'clamp' }],
            }, null, 2) + '\n'));
            await vscode.workspace.fs.writeFile(mainUri, new TextEncoder().encode(JSON.stringify({
                slate: 3, name: 'main', inputs: [], outputs: [],
                instances: [{ id: 'normalize', node: 'normalize' }],
                wires: [{ from: 'ref-legacy.out', to: 'normalize.in:score' }],
            }, null, 2) + '\n'));
            await act({ kind: 'refreshIndex' });
            const migratedLayout = await read(layoutUri);
            assert.equal(migratedLayout.refs, undefined);
            assert.deepEqual(migratedLayout.positions['ref-legacy'], { x: 40, y: 50 });
            assert.deepEqual(migratedLayout.positions.ref_normalize, { x: 420, y: 120 });
            const migratedMain = await read(mainUri);
            assert.deepEqual(migratedMain.instances, [
                { id: 'ref_normalize', node: 'normalize' },
                { id: 'ref-legacy', node: 'clamp' },
            ]);
            assert.deepEqual(migratedMain.wires, [{ from: 'ref-legacy.out', to: 'ref_normalize.in:score' }]);
            await act({ kind: 'deleteItems', ids: ['ref-legacy', 'ref_normalize'] });
            assert.deepEqual((await read(mainUri)).instances, []);

            // A flow built port by port: dropping on the group's empty slots creates typed inputs and outputs.
            await act({ kind: 'createFlow', name: 'pipe', x: 0, y: 0 });
            await act({ flow: 'pipe', kind: 'addInstance', target: 'clamp', x: 300, y: 100 });
            await act({ flow: 'pipe', kind: 'connectData', from: 'input:+', to: 'clamp.in:value' });
            await act({ flow: 'pipe', kind: 'connectData', from: 'input:+', to: 'clamp.in:lower' });
            await act({ flow: 'pipe', kind: 'connectData', from: 'input:+', to: 'clamp.in:upper' });
            await act({ flow: 'pipe', kind: 'connectData', from: 'clamp.out', to: 'output:+' });
            // Auto-wire on add uses the port the canvas picked, not the first one.
            await act({ flow: 'pipe', kind: 'addInstance', target: 'clamp', x: 600, y: 100, connectFrom: 'clamp.out', connectPort: 'in:upper' });
            assert.ok((await read(vscode.Uri.joinPath(folder, 'flows', 'pipe.json'))).wires.some((wire: { from: string; to: string }) =>
                wire.from === 'clamp.out' && wire.to === 'clamp_2.in:upper'));
            await act({ flow: 'pipe', kind: 'deleteItems', ids: ['clamp_2'] });
            const pipe = await read(vscode.Uri.joinPath(folder, 'flows', 'pipe.json'));
            assert.deepEqual(pipe.inputs, [{ name: 'value', annotation: 'int' }, { name: 'lower', annotation: 'int' }, { name: 'upper', annotation: 'int' }]);
            assert.deepEqual(pipe.outputs, [{ name: 'clamp', annotation: 'int' }]);

            await act({ flow: 'pipe', kind: 'extractFlow', ids: ['clamp'], name: 'inner' });
            const inner = await read(vscode.Uri.joinPath(folder, 'flows', 'inner.json'));
            assert.deepEqual(inner.instances, [{ id: 'clamp', node: 'clamp' }]);
            assert.deepEqual((await read(vscode.Uri.joinPath(folder, 'flows', 'pipe.json'))).instances, [{ id: 'inner', node: 'inner' }]);

            const result = await vscode.commands.executeCommand<{ files: string[] }>('slate.compile');
            assert.deepEqual(result?.files, ['folder_fixture.py']);
            const compiled = new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(project, 'src', 'folder_fixture.py')));
            assert.ok(compiled.includes('def pipe(value: int, lower: int, upper: int) -> int:\n    v_inner = inner(value=value, lower=lower, upper=upper)\n    return v_inner'), compiled);
        } finally {
            await vscode.commands.executeCommand('workbench.action.closeAllEditors');
            await vscode.workspace.fs.writeFile(layoutUri, layoutBefore);
            for (const path of [vscode.Uri.joinPath(folder, 'flows'), vscode.Uri.joinPath(project, 'src')]) {
                await vscode.workspace.fs.delete(path, { recursive: true, useTrash: false }).then(undefined, () => undefined);
            }
        }
    });

    test('ports a Python folder, describes nodes with llama.cpp, and compiles them back', async () => {
        const root = vscode.workspace.workspaceFolders?.[0]?.uri;
        assert.ok(root, 'fixture workspace is open');
        const source = vscode.Uri.joinPath(root, 'port_source');
        const slate = vscode.Uri.joinPath(root, 'slate');
        const out = vscode.Uri.joinPath(root, 'src');
        const read = async (uri: vscode.Uri) => new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
        const appBefore = await read(vscode.Uri.joinPath(source, 'app.py'));
        const replies: string[] = [];
        const server = http.createServer((request, response) => {
            if (request.method === 'GET') {
                response.writeHead(200, { 'content-type': 'application/json' });
                response.end(JSON.stringify({ data: [{ id: 'test-model' }] }));
                return;
            }
            let body = '';
            request.on('data', chunk => { body += chunk; });
            request.on('end', () => {
                if (!body) {
                    response.writeHead(200, { 'content-type': 'application/json' });
                    response.end('{}');
                    return;
                }
                const prompt = JSON.parse(body).messages[1].content as string;
                const name = prompt.match(/```python\ndef (\w+)/)?.[1] ?? '?';
                replies.push(name);
                response.writeHead(200, { 'content-type': 'text/event-stream' });
                response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `intent: Llama says ${name}\n` } }] })}\n\n`);
                response.end('data: [DONE]\n\n');
            });
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const llama = vscode.workspace.getConfiguration('slate.llama');
        await llama.update('endpoint', `http://127.0.0.1:${(server.address() as { port: number }).port}`, vscode.ConfigurationTarget.Global);
        try {
            const count = await vscode.commands.executeCommand<number>('slate.portProject', source);
            assert.equal(count, 4, 'ops: prelude + add; app: run + epilogue');
            const run = JSON.parse(await read(vscode.Uri.joinPath(slate, 'nodes', 'app', 'run.json')));
            assert.deepEqual(run.uses, ['ops/_prelude', 'ops/add']);
            assert.equal(run.imports, undefined);
            assert.equal(await read(vscode.Uri.joinPath(source, 'app.py')), appBefore, 'the source project is untouched');
            assert.equal(await vscode.commands.executeCommand<number>('slate.portProject', source), 0, 'refuses a non-empty slate/nodes');

            const snapshot = await waitForSnapshot(value => value.documents.length === 4);
            assert.ok(snapshot.documents.some(document => document.path === 'slate/nodes/ops/_prelude.json' && document.diagnostics.length === 0));
            const indexedRun = snapshot.documents.find(document => document.path === 'slate/nodes/app/run.json');
            assert.deepEqual(indexedRun?.uses, ['ops/_prelude', 'ops/add'], 'indexed HarnessDocument retains uses for health report analysis');

            // Leaves first: add before run; module state is never described.
            await vscode.commands.executeCommand('slate.test.postMessage', { type: 'action', action: { kind: 'describeNodes' } });
            assert.deepEqual(replies, ['add', 'run']);
            const described = JSON.parse(await read(vscode.Uri.joinPath(slate, 'nodes', 'app', 'run.json')));
            assert.equal(described.intent, 'Llama says run');
            assert.equal(described.describedBy, 'llama');
            await vscode.commands.executeCommand('slate.test.postMessage', { type: 'action', action: { kind: 'describeNodes' } });
            assert.deepEqual(replies, ['add', 'run'], 'a second run skips described nodes');

            await vscode.workspace.fs.createDirectory(out);
            await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(out, 'stale.py'), new TextEncoder().encode('# Generated by Slate from slate/nodes/old/\n'));
            await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(out, 'mine.py'), new TextEncoder().encode('x = 1\n'));
            const result = await vscode.commands.executeCommand<{ files: string[] }>('slate.compile');
            assert.deepEqual(result?.files, ['app.py', 'ops.py']);
            const app = await read(vscode.Uri.joinPath(out, 'app.py'));
            assert.ok(app.includes('from ops import OPS, add\n'), app);
            assert.ok(app.includes('# slate: nodes/app/run\n# intent: Llama says run\ndef run('), app);
            await assert.rejects(Promise.resolve(vscode.workspace.fs.stat(vscode.Uri.joinPath(out, 'stale.py'))), 'stale generated file removed');
            assert.equal(await read(vscode.Uri.joinPath(out, 'mine.py')), 'x = 1\n', 'hand-written files are kept');
        } finally {
            server.close();
            await llama.update('endpoint', undefined, vscode.ConfigurationTarget.Global);
            await vscode.commands.executeCommand('workbench.action.closeAllEditors');
            await vscode.workspace.fs.delete(slate, { recursive: true, useTrash: false }).then(undefined, () => undefined);
            await vscode.workspace.fs.delete(out, { recursive: true, useTrash: false }).then(undefined, () => undefined);
        }
    });
});
