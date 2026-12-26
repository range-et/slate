import * as assert from 'assert';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import * as vscode from 'vscode';
import { HarnessPanel } from '../../harness_panel';
import type { HarnessSnapshot } from '../../harness_protocol';
import { LIVE_BRIDGE_TOKEN_HEADER, readValidatedLiveBridgeRecord } from '../../live_bridge';
import { computeCodeHash } from '../../node_storage';
import { compileSlateFolder } from '../../port_compile_host';
import { PythonAdapter } from '../../python_adapter';
import { SlateFolderHost } from '../../slate_folder_host';

const candidate = 'def normalize(score: int, maximum: int) -> int:\n    return score * 100 // maximum';
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value, null, 2) + '\n');
const post = (message: unknown) => vscode.commands.executeCommand('slate.test.postMessage', message);
const act = (action: Record<string, unknown>) => post({ type: 'action', action });
type Message = { type: string; message?: string; ok?: boolean; proposal?: { id: string; candidate: string }; proposalId?: string; unitId?: string; requestId?: string };
const messages = async () => await vscode.commands.executeCommand<Message[]>('slate.test.takeMessages') ?? [];

async function eventually(check: () => Promise<boolean>, label: string, timeoutMs = 8000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!await check()) {
        if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
        await new Promise(resolve => setTimeout(resolve, 30));
    }
}

suite('Slate native persistence and proposal QA', () => {
    let root: vscode.Uri;
    let server: http.Server;
    let oldEndpoint: string | undefined;
    let requests: string[];
    let restores: Array<() => void>;
    let serverResponseContent: string | undefined;
    let serverResponseDelayMs = 0;
    const uri = (...parts: string[]) => vscode.Uri.joinPath(root, ...parts);
    const read = async (...parts: string[]) => {
        const obj = JSON.parse(new TextDecoder().decode(await vscode.workspace.fs.readFile(uri(...parts))));
        if (parts[0] === 'slate' && parts[1] === 'nodes' && typeof obj?.codeFile === 'string') {
            const dirParts = parts.slice(0, -1);
            try {
                const rawCode = new TextDecoder().decode(await vscode.workspace.fs.readFile(uri(...dirParts, obj.codeFile)));
                const lines = rawCode.replace(/\r\n?/g, '\n').split('\n');
                while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
                obj.code = lines;
            } catch {
                // Missing paired code file
            }
        }
        return obj;
    };
    const nodePath = (name: string) => ['slate', 'nodes', `${name}.json`];
    const snapshot = async () => (await vscode.commands.executeCommand<HarnessSnapshot>('slate.test.getSnapshot'))!;

    function replaceMethod(object: object, key: string, replacement: unknown): void {
        const descriptor = Object.getOwnPropertyDescriptor(object, key)
            ?? Object.getOwnPropertyDescriptor(Object.getPrototypeOf(object), key)!;
        if (descriptor.get || descriptor.set) {
            Object.defineProperty(object, key, {
                configurable: true,
                enumerable: descriptor.enumerable,
                get: typeof replacement === 'function' ? (replacement as () => unknown) : () => replacement,
            });
            restores.push(() => Object.defineProperty(object, key, descriptor));
        } else {
            Object.defineProperty(object, key, { ...descriptor, value: replacement });
            restores.push(() => Object.defineProperty(object, key, descriptor));
        }
    }
    async function open(): Promise<void> {
        await vscode.commands.executeCommand('vscode.openWith', uri('slate', 'slate.json'), 'slate.editor');
        await eventually(async () => (await snapshot())?.projectName === root.path.split('/').pop(), 'fixture indexed');
        await act({ kind: 'refreshIndex' });
        await messages();
    }
    async function propose(): Promise<string> {
        await messages();
        await post({ type: 'generate', unitId: 'normalize' });
        const output = await messages();
        const ready = output.find(message => message.type === 'proposalReady');
        assert.ok(ready?.proposal, JSON.stringify(output));
        assert.equal(ready.proposal.candidate, candidate);
        return ready.proposal.id;
    }
    async function editBuffer(name: string, transform: (node: any) => void): Promise<vscode.TextDocument> {
        const document = await vscode.workspace.openTextDocument(uri(...nodePath(name)));
        const value = JSON.parse(document.getText());
        const isPaired = typeof value.codeFile === 'string';
        let codeDoc: vscode.TextDocument | undefined;
        let beforeCode: string[] = Array.isArray(value.code) ? [...value.code] : [];
        if (isPaired) {
            const parts = nodePath(name);
            const codeUri = uri(...parts.slice(0, -1), value.codeFile);
            codeDoc = await vscode.workspace.openTextDocument(codeUri);
            const lines = codeDoc.getText().replace(/\r\n?/g, '\n').split('\n');
            while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
            beforeCode = lines;
            value.code = [...lines];
        }
        transform(value);
        const edit = new vscode.WorkspaceEdit();
        if (isPaired && codeDoc) {
            const nextCodeLines: string[] = Array.isArray(value.code) ? value.code : beforeCode;
            const nextCodeText = `${nextCodeLines.join('\n')}\n`;
            if (nextCodeText !== codeDoc.getText()) {
                edit.replace(codeDoc.uri, new vscode.Range(codeDoc.positionAt(0), codeDoc.positionAt(codeDoc.getText().length)), nextCodeText);
            }
            value.codeHash = computeCodeHash(nextCodeLines);
            delete value.code;
        }
        edit.replace(document.uri, new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)), new TextDecoder().decode(encode(value)));
        assert.ok(await vscode.workspace.applyEdit(edit));
        return document;
    }

    setup(async () => {
        restores = [];
        requests = [];
        serverResponseContent = undefined;
        serverResponseDelayMs = 0;
        const workspace = vscode.workspace.workspaceFolders![0].uri;
        root = vscode.Uri.joinPath(workspace, `qa-persistence-${Date.now()}`);
        await vscode.workspace.fs.createDirectory(uri('slate', 'nodes'));
        await vscode.workspace.fs.writeFile(uri('slate', 'slate.json'), encode({ slate: 3, name: root.path.split('/').pop(), language: 'python' }));
        await vscode.workspace.fs.writeFile(uri('slate', 'layout.json'), encode({ positions: {}, notes: [] }));
        for (const name of ['clamp', 'normalize']) {
            const bytes = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(workspace, 'folder_project', ...nodePath(name)));
            await vscode.workspace.fs.writeFile(uri(...nodePath(name)), bytes);
            try {
                const pyBytes = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(workspace, 'folder_project', 'slate', 'nodes', `${name}.py`));
                await vscode.workspace.fs.writeFile(uri('slate', 'nodes', `${name}.py`), pyBytes);
            } catch {
                // Legacy inline fixture (not yet migrated)
            }
        }
        server = http.createServer((request, response) => {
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
                requests.push(JSON.parse(body).messages[1].content);
                const send = () => {
                    response.writeHead(200, { 'content-type': 'text/event-stream' });
                    response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: serverResponseContent ?? candidate } }] })}\n\n`);
                    response.end('data: [DONE]\n\n');
                };
                if (serverResponseDelayMs > 0) {
                    setTimeout(send, serverResponseDelayMs);
                } else {
                    send();
                }
            });
        });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const config = vscode.workspace.getConfiguration('slate.llama');
        oldEndpoint = config.inspect<string>('endpoint')?.globalValue;
        await config.update('endpoint', `http://127.0.0.1:${(server.address() as { port: number }).port}`, vscode.ConfigurationTarget.Global);
        await open();
    });

    teardown(async () => {
        for (const restore of restores.reverse()) restore();
        for (const document of vscode.workspace.textDocuments.filter(item => item.isDirty && item.uri.fsPath.startsWith(root.fsPath))) {
            await vscode.window.showTextDocument(document);
            await vscode.commands.executeCommand('workbench.action.files.revert');
        }
        await vscode.commands.executeCommand('workbench.action.closeAllEditors');
        await vscode.workspace.getConfiguration('slate.llama').update('endpoint', oldEndpoint, vscode.ConfigurationTarget.Global);
        await new Promise<void>(resolve => server.close(() => resolve()));
        try {
            await vscode.workspace.fs.delete(root, { recursive: true, useTrash: false });
        } catch {
            await new Promise(resolve => setTimeout(resolve, 250));
            try {
                await vscode.workspace.fs.delete(root, { recursive: true, useTrash: false });
            } catch { /* best effort cleanup on Windows */ }
        }
    });

    test('accepts the real streamed proposal, persists it, reloads it, and natively undoes then saves the original', async () => {
        const before = await read(...nodePath('normalize'));
        const dependency = await read(...nodePath('clamp'));
        const proposalId = await propose();
        assert.equal(requests.length, 1);
        assert.ok(requests[0].includes('def clamp(value: int, lower: int, upper: int) -> int:'));
        assert.deepEqual(await read(...nodePath('normalize')), before, 'generation alone cannot write');
        await post({ type: 'acceptProposal', proposalId });
        assert.ok((await messages()).some(message => message.type === 'proposalAccepted' && message.unitId === 'normalize'));
        assert.deepEqual(await read(...nodePath('normalize')), { ...before, code: candidate.split('\n'), codeHash: computeCodeHash(candidate) });
        assert.deepEqual(await read(...nodePath('clamp')), dependency, 'required context remains unchanged');
        await act({ kind: 'refreshIndex' });
        assert.equal((await snapshot()).documents.find(item => item.units[0]?.id === 'normalize')!.source, candidate + '\n');

        // The Slate button must invoke real VS Code Undo in the target editor.
        await post({ type: 'undoAccepted' });
        const document = await vscode.workspace.openTextDocument(uri(...nodePath('normalize')));
        const codeDocument = await vscode.workspace.openTextDocument(uri('slate', 'nodes', 'normalize.py'));
        await eventually(async () => codeDocument.getText().includes(before.code[1]), 'native undo restored code');
        assert.equal(JSON.parse(document.getText()).codeHash, before.codeHash);
        assert.ok(document.isDirty || codeDocument.isDirty, 'native Undo restores the buffer; Save persists it');
        await act({ kind: 'saveWorkspace' });
        assert.deepEqual(await read(...nodePath('normalize')), before);
        await act({ kind: 'refreshIndex' });
        assert.equal((await snapshot()).documents.find(item => item.units[0]?.id === 'normalize')!.source, before.code.join('\n') + '\n');
        await messages();
        await post({ type: 'undoAccepted' });
        assert.ok((await messages()).some(message => message.ok === false && message.message?.includes('no accepted')));
        await vscode.commands.executeCommand('workbench.action.closeAllEditors');
        await open();
        assert.deepEqual(await read(...nodePath('normalize')), before, 'reopening retains the undone file');
    });

    for (const name of ['normalize', 'clamp']) for (const dirty of [false, true]) {
        test(`rejects proposal when ${name} changed in ${dirty ? 'dirty buffer' : 'saved file'}, preserving both files`, async () => {
            const proposalId = await propose();
            const changed = await editBuffer(name, node => { node.code.push('    # changed after generation'); });
            if (!dirty) assert.ok(await changed.save());
            const diskBefore = await read(...nodePath('normalize'));
            const bufferBefore = changed.getText();
            await post({ type: 'acceptProposal', proposalId });
            assert.ok((await messages()).some(message => message.type === 'proposalStale' && message.proposalId === proposalId
                && message.message?.includes('changed after generation')));
            assert.deepEqual(await read(...nodePath('normalize')), diskBefore);
            assert.equal(changed.getText(), bufferBefore);
            assert.equal(changed.isDirty, dirty);
        });
    }

    test('preserves metadata changed after generation and rejects reused or unknown proposal IDs', async () => {
        const proposalId = await propose();
        await act({ kind: 'setAnnotationField', target: 'normalize', field: 'intent', text: 'Human reviewed intent' });
        await post({ type: 'acceptProposal', proposalId: 'not-the-proposal' });
        assert.ok((await messages()).some(message => message.ok === false && message.message?.includes('no longer active')));
        await post({ type: 'acceptProposal', proposalId });
        const accepted = await read(...nodePath('normalize'));
        assert.equal(accepted.intent, 'Human reviewed intent');
        assert.equal(accepted.describedBy, 'human');
        assert.deepEqual(accepted.code, candidate.split('\n'));
        await messages();
        await post({ type: 'acceptProposal', proposalId });
        assert.ok((await messages()).some(message => message.ok === false && message.message?.includes('no longer active')));
        assert.deepEqual(await read(...nodePath('normalize')), accepted);
    });

    test('rejects a proposal after its target is deleted without recreating it', async () => {
        const proposalId = await propose();
        await vscode.workspace.fs.delete(uri(...nodePath('normalize')));
        await post({ type: 'acceptProposal', proposalId });
        assert.ok((await messages()).some(message => message.type === 'proposalStale'));
        await assert.rejects(Promise.resolve(vscode.workspace.fs.stat(uri(...nodePath('normalize')))));
    });

    test('does not undo a subsequent human edit when Undo accepted edit is requested', async () => {
        await post({ type: 'acceptProposal', proposalId: await propose() });
        const document = await editBuffer('normalize', node => { node.intent = 'Keep this subsequent human edit'; });
        const text = document.getText();
        await messages();
        await post({ type: 'undoAccepted' });
        assert.equal(document.getText(), text, 'Undo accepted must not undo a different edit');
        assert.ok((await messages()).some(message => message.ok === false && message.message?.includes('changed since')));
    });

    test('does not accept a proposal after the target is locked', async () => {
        const proposalId = await propose();
        await act({ kind: 'setLock', target: 'normalize', locked: true });
        const before = await read(...nodePath('normalize'));
        await post({ type: 'acceptProposal', proposalId });
        assert.deepEqual(await read(...nodePath('normalize')), before);
        assert.ok((await messages()).some(message => message.type === 'proposalStale' && message.message?.includes('locked')));
    });

    test('S-512: generates both implementation and unit check, persisting both to node file', async () => {
        const dualReply = [
            '### Implementation',
            '```python',
            'def normalize(score: int, maximum: int) -> int:',
            '    return score * 100 // maximum',
            '```',
            '',
            '### Unit Check',
            '```python',
            'def test_normalize():',
            '    assert normalize(50, 100) == 50',
            '```',
        ].join('\n');
        serverResponseContent = dualReply;

        await messages();
        await post({ type: 'generate', unitId: 'normalize' });
        const msgs = await messages();
        const ready = msgs.find(m => m.type === 'proposalReady');
        assert.ok(ready?.proposal, JSON.stringify(msgs));
        assert.ok(ready.proposal.candidate.includes('def normalize'));
        assert.ok(ready.proposal.candidate.includes('def test_normalize'));
        assert.ok((ready.proposal as any).checks.some((c: string) => c.includes('JPL-60 compliant')));
        assert.ok((ready.proposal as any).checks.some((c: string) => c.includes('Pytest unit check generated')));

        await post({ type: 'acceptProposal', proposalId: ready.proposal.id });
        assert.ok((await messages()).some(m => m.type === 'proposalAccepted' && m.unitId === 'normalize'));

        const updated = await read(...nodePath('normalize'));
        assert.deepEqual(updated.code, [
            'def normalize(score: int, maximum: int) -> int:',
            '    return score * 100 // maximum',
        ]);
        assert.deepEqual(updated.check, [
            'def test_normalize():',
            '    assert normalize(50, 100) == 50',
        ]);
    });

    test('S-512: rejects candidate exceeding JPL-60 limit of 60 lines with generationFailed', async () => {
        const lines65 = ['def normalize(score: int, maximum: int) -> int:'];
        for (let i = 0; i < 64; i++) lines65.push(`    val_${i} = ${i}`);
        lines65.push('    return score');
        serverResponseContent = lines65.join('\n');

        await messages();
        await post({ type: 'generate', unitId: 'normalize' });
        const msgs = await messages();
        const failed = msgs.find(m => m.type === 'generationFailed');
        assert.ok(failed, JSON.stringify(msgs));
        assert.ok(failed.message?.includes('exceeds JPL-60 limit of 60 lines'), failed.message);
    });

    test('S-512: rejects candidate with signature mismatch with generationFailed', async () => {
        serverResponseContent = 'def normalize(val: str) -> str:\n    return val';

        await messages();
        await post({ type: 'generate', unitId: 'normalize' });
        const msgs = await messages();
        const failed = msgs.find(m => m.type === 'generationFailed');
        assert.ok(failed, JSON.stringify(msgs));
        assert.ok(failed.message?.includes('does not match target') || failed.message?.includes('parameter'), failed.message);
    });

    test('S-512: cancels in-flight llama.cpp generation on cancelGeneration', async () => {
        serverResponseDelayMs = 1500;

        await messages();
        const genPromise = post({ type: 'generate', unitId: 'normalize' });
        await new Promise(resolve => setTimeout(resolve, 50));
        await post({ type: 'cancelGeneration' });
        await genPromise;

        const msgs = await messages();
        const failed = msgs.find(m => m.type === 'generationFailed');
        assert.ok(failed, JSON.stringify(msgs));
        assert.ok(failed.message?.includes('cancelled'), failed.message);
    });

    test('S-512: proposal with boundInputs rejects when intent, contract, or cases change after generation', async () => {
        await messages();
        await post({ type: 'generate', unitId: 'normalize', boundInputs: true });
        const msgs = await messages();
        const ready = msgs.find(m => m.type === 'proposalReady');
        assert.ok(ready?.proposal);

        await editBuffer('normalize', node => {
            node.intent = 'Changed intent after generation';
        });

        await post({ type: 'acceptProposal', proposalId: ready.proposal.id });
        const afterMsgs = await messages();
        const stale = afterMsgs.find(m => m.type === 'proposalStale');
        assert.ok(stale, JSON.stringify(afterMsgs));
        assert.ok(stale.message?.includes('intent changed after generation'), stale.message);
    });

    test('adds library files through the chooser boundary and preserves them across reopen without duplicates', async () => {
        await vscode.workspace.fs.createDirectory(uri('vendor'));
        await vscode.workspace.fs.writeFile(uri('vendor', 'tools.py'), new TextEncoder().encode('def double(x: int) -> int:\n    return x * 2\n'));
        replaceMethod(vscode.window, 'showOpenDialog', async (options: vscode.OpenDialogOptions) => {
            assert.equal(options.openLabel, 'Add to library');
            assert.ok(options.canSelectFiles && options.canSelectFolders && options.canSelectMany);
            return [uri('vendor', 'tools.py')];
        });
        await act({ kind: 'addLibrary' });
        await act({ kind: 'addLibrary' });
        assert.deepEqual((await read('slate', 'slate.json')).library, ['vendor/tools.py']);
        await vscode.commands.executeCommand('workbench.action.closeAllEditors');
        await open();
        assert.equal((await snapshot()).library?.[0].units[0].id, 'lib:vendor/tools.py:double');
        await act({ kind: 'addInstance', target: 'lib:vendor/tools.py:double', x: 25, y: 35, connectTo: 'normalize.in:score' });
        const libMain = await read('slate', 'flows', 'main.json');
        const libRef = libMain.instances[0];
        assert.equal(libRef?.node, 'lib:vendor/tools.py:double');
        assert.deepEqual(libMain.wires, [
            { from: `${libRef!.id}.out`, to: 'ref_normalize.in:score' },
        ]);
        replaceMethod(vscode.window, 'showOpenDialog', async () => undefined);
        const before = await read('slate', 'slate.json');
        await act({ kind: 'addLibrary' });
        assert.deepEqual(await read('slate', 'slate.json'), before);
    });

    test('persists root and flow values and layout scopes independently across reopen', async () => {
        await act({ kind: 'createFlow', name: 'pipe', x: 10, y: 20 });
        await act({ kind: 'addInstance', value: '1', x: 30, y: 40 });
        await act({ kind: 'addInstance', flow: 'pipe', value: '2', x: 50, y: 60 });
        await act({ kind: 'setValue', id: 'value', value: '123' });
        await act({ kind: 'setValue', flow: 'pipe', id: 'value', value: '456' });
        for (const [scope, id, point] of [[undefined, 'value', { x: 1, y: 2 }], ['map', 'normalize', { x: 3, y: 4 }], ['pipe', 'value', { x: 5, y: 6 }]] as const) {
            await post({ type: 'layout', scope, positions: { [id]: point, missing: { x: 9, y: 9 } } });
        }
        await vscode.commands.executeCommand('workbench.action.closeAllEditors');
        await open();
        assert.equal((await read('slate', 'flows', 'main.json')).instances[0].value, '123');
        assert.equal((await read('slate', 'flows', 'pipe.json')).instances[0].value, '456');
        const layout = await read('slate', 'layout.json');
        assert.deepEqual(layout.positions.value, { x: 1, y: 2 });
        assert.deepEqual(layout.mapPositions, { normalize: { x: 3, y: 4 } });
        assert.deepEqual(layout.flowPositions, { pipe: { value: { x: 5, y: 6 } } });
        assert.equal(layout.positions.missing, undefined);
        const current = await snapshot();
        assert.equal(current.flows?.find(item => item.id === 'pipe')?.flow?.instances[0].value, '456');
    });

    test('region grouping saves the parent, child and layout, then repairs child ports and supports native Undo', async () => {
        const flows = ['slate', 'flows'];
        const path = (...parts: string[]) => uri(...flows, ...parts);
        await vscode.workspace.fs.createDirectory(path());
        await vscode.workspace.fs.writeFile(path('pipe.json'), encode({
            slate: 3, name: 'pipe', inputs: [{ name: 'scores', annotation: 'list[int]' }, { name: 'cap', annotation: 'int' }],
            outputs: [{ name: 'result', annotation: 'list[int]' }],
            instances: [{ id: 'normalize', node: 'normalize' }],
            wires: [{ from: 'input:scores', to: 'normalize.in:score' }, { from: 'input:cap', to: 'normalize.in:maximum' },
                { from: 'normalize.out', to: 'output:result' }],
        }));
        await act({ kind: 'refreshIndex' });
        replaceMethod(vscode.window, 'showQuickPick', async (items: { label: string }[]) => {
            assert.deepEqual(items.map(item => item.label), ['score', 'maximum']);
            return undefined;
        });
        await act({ kind: 'groupIntoRegion', flow: 'pipe', regionKind: 'foreach', ids: ['normalize'] });
        await assert.rejects(Promise.resolve(vscode.workspace.fs.stat(path('foreach_body.json'))));

        replaceMethod(vscode.window, 'showQuickPick', async (items: { label: string }[]) => items[0]);
        await act({ kind: 'groupIntoRegion', flow: 'pipe', regionKind: 'foreach', ids: ['normalize'] });
        let parent = await read(...flows, 'pipe.json');
        assert.equal(parent.regions[0].bodyFlow, 'foreach_body');
        assert.deepEqual(parent.wires, [
            { from: 'input:scores', to: 'foreach.in:items' }, { from: 'input:cap', to: 'foreach.in:maximum' },
            { from: 'foreach.out', to: 'output:result' },
        ]);
        assert.equal((await read(...flows, 'foreach_body.json')).instances[0].id, 'normalize');

        await act({ kind: 'renameFlowPort', flow: 'foreach_body', direction: 'input', oldName: 'score', newName: 'sample' });
        await act({ kind: 'renameFlowPort', flow: 'foreach_body', direction: 'input', oldName: 'maximum', newName: 'cap' });
        parent = await read(...flows, 'pipe.json');
        assert.equal(parent.regions[0].itemPort, 'sample');
        assert.ok(parent.wires.some((wire: { to: string }) => wire.to === 'foreach.in:cap'));
        replaceMethod(vscode.window, 'showWarningMessage', async () => undefined);
        await act({ kind: 'deleteFlowPort', flow: 'foreach_body', direction: 'input', name: 'cap' });
        assert.deepEqual(await read(...flows, 'pipe.json'), parent);

        await act({ kind: 'addRegion', regionKind: 'repeat', flow: 'pipe', x: 20, y: 30 });
        const withRepeat = await read(...flows, 'pipe.json');
        assert.equal(withRepeat.regions[1].kind, 'repeat');
        assert.deepEqual((await read('slate', 'layout.json')).flowPositions.pipe.repeat, { x: 20, y: 30 });
        await act({ kind: 'removeRegion', flow: 'pipe', regionId: 'repeat' });
        assert.deepEqual(await read(...flows, 'pipe.json'), parent);
        const editor = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(path('pipe.json')));
        await vscode.commands.executeCommand('undo');
        await eventually(async () => JSON.parse(editor.document.getText()).regions.length === 2, 'region restored by Undo');
        await act({ kind: 'saveWorkspace' });
        assert.deepEqual(await read(...flows, 'pipe.json'), withRepeat);
        await vscode.commands.executeCommand('workbench.action.closeAllEditors');
        await open();
        assert.deepEqual((await snapshot()).flows?.find(item => item.id === 'pipe')?.flow?.regions, withRepeat.regions);
    });

    test('flow deletion respects confirmation and removes saved layout only after confirmation', async () => {
        await act({ kind: 'createFlow', name: 'pipe', x: 10, y: 20 });
        const before = await read('slate', 'layout.json');
        replaceMethod(vscode.window, 'showWarningMessage', async (message: string, options: { modal: boolean }, choice: string) => {
            assert.ok(message.includes('slate/flows/pipe.json'));
            assert.equal(options.modal, true);
            assert.equal(choice, 'Delete');
            return undefined;
        });
        await act({ kind: 'deleteFlow', id: 'pipe' });
        assert.equal((await read('slate', 'flows', 'pipe.json')).name, 'pipe');
        assert.deepEqual(await read('slate', 'layout.json'), before);
        replaceMethod(vscode.window, 'showWarningMessage', async () => 'Delete');
        await act({ kind: 'deleteFlow', id: 'pipe' });
        await assert.rejects(Promise.resolve(vscode.workspace.fs.stat(uri('slate', 'flows', 'pipe.json'))));
        assert.equal((await read('slate', 'layout.json')).positions['flow:pipe'], undefined);
        assert.ok(!(await snapshot()).flows?.some(item => item.id === 'pipe'));
    });

    for (const kind of ['createNode', 'createPlaceholder', 'createFlow']) {
        test(`cancelled ${kind} validates its prompt and writes nothing`, async () => {
            const before = await read('slate', 'layout.json');
            let asked = false;
            replaceMethod(vscode.window, 'showInputBox', async (options: vscode.InputBoxOptions) => {
                asked = true;
                assert.ok(await options.validateInput?.('not valid !!'), 'invalid input rejected');
                assert.equal(await options.validateInput?.(kind === 'createNode' ? 'def sample(x: int) -> int' : 'sample'), null);
                return undefined;
            });
            await act({ kind, x: 100, y: 200 });
            assert.ok(asked);
            assert.deepEqual(await read('slate', 'layout.json'), before);
            assert.deepEqual((await vscode.workspace.fs.readDirectory(uri('slate', 'nodes'))).map(([name]) => name).filter(name => name.endsWith('.json')).sort(), ['clamp.json', 'normalize.json']);
            await assert.rejects(Promise.resolve(vscode.workspace.fs.stat(uri('slate', 'flows', 'sample.json'))));
        });
    }

    test('cancelling the second new-node prompt does not create a node', async () => {
        let prompt = 0;
        replaceMethod(vscode.window, 'showInputBox', async () => ++prompt === 1 ? 'def sample(x: int) -> int' : undefined);
        await act({ kind: 'createNode', x: 100, y: 200 });
        assert.equal(prompt, 2);
        await assert.rejects(Promise.resolve(vscode.workspace.fs.stat(uri(...nodePath('sample')))));
        assert.deepEqual((await read('slate', 'layout.json')).positions, {});
    });

    test('rejects a failed WorkspaceEdit without accepting the proposal or changing disk', async () => {
        const before = await read(...nodePath('normalize'));
        const proposalId = await propose();
        replaceMethod(vscode.workspace, 'applyEdit', async () => false);
        await post({ type: 'acceptProposal', proposalId });
        const output = await messages();
        assert.ok(output.some(message => message.type === 'proposalStale' && message.message?.includes('rejected')));
        assert.ok(!output.some(message => message.type === 'proposalAccepted'));
        assert.deepEqual(await read(...nodePath('normalize')), before);
    });

    test('Undo preserves edits made while proposal Save is pending', async () => {
        const proposalId = await propose();
        const document = await vscode.workspace.openTextDocument(uri(...nodePath('normalize')));
        const originalOpen = vscode.workspace.openTextDocument;
        let enteredSave = false;
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        replaceMethod(vscode.workspace, 'openTextDocument', async (requested: vscode.Uri) => {
            const opened = await originalOpen(requested);
            if (opened.uri.toString() !== document.uri.toString()) return opened;
            return Object.create(opened, { save: { value: async () => {
                enteredSave = true;
                await held;
                return opened.save();
            } } });
        });
        const accepting = post({ type: 'acceptProposal', proposalId });
        try {
            await eventually(async () => enteredSave, 'proposal reached Save');
            const codeDoc = await vscode.workspace.openTextDocument(uri('slate', 'nodes', 'normalize.py'));
            assert.deepEqual(codeDoc.getText().replace(/\r\n?/g, '\n').trimEnd().split('\n'), candidate.split('\n'));
            await editBuffer('normalize', value => { value.code.push('# later user edit'); });
        } finally {
            release();
            await accepting;
        }
        assert.ok((await messages()).some(message => message.type === 'proposalAccepted'));
        const text = document.getText();
        const version = document.version;
        const disk = await read(...nodePath('normalize'));
        await post({ type: 'undoAccepted' });
        assert.ok((await messages()).some(message => message.ok === false && message.message?.includes('changed since')));
        assert.equal(document.getText(), text, 'Undo must preserve subsequent typing');
        assert.equal(document.version, version, 'Undo must not alter the buffer');
        assert.deepEqual(await read(...nodePath('normalize')), disk);
    });

    test('does not report acceptance when VS Code cannot save the edited node', async () => {
        const before = await read(...nodePath('normalize'));
        const proposalId = await propose();
        const document = await vscode.workspace.openTextDocument(uri(...nodePath('normalize')));
        const originalOpen = vscode.workspace.openTextDocument;
        replaceMethod(vscode.workspace, 'openTextDocument', async (requested: vscode.Uri) => {
            const opened = await originalOpen(requested);
            if (opened.uri.toString() !== document.uri.toString()) return opened;
            // VS Code freezes TextDocument methods. Simulate a refused save at the
            // API boundary while all reads and WorkspaceEdits use the real document.
            return Object.create(opened, { save: { value: async () => false } });
        });
        await post({ type: 'acceptProposal', proposalId });
        const output = await messages();
        assert.ok(!output.some(message => message.type === 'proposalAccepted'));
        assert.ok(output.some(message => message.type === 'proposalStale' && message.message?.includes('save')));
        assert.deepEqual(await read(...nodePath('normalize')), before, 'failed save leaves disk untouched');
        assert.ok(document.isDirty, 'unsaved buffer remains available for recovery');
    });

    test('closing the canvas cancels queued refresh replies without rejecting pending host commands', async () => {
        const before = await read(...nodePath('normalize'));
        const original = vscode.workspace.findFiles;
        let release!: () => void;
        const waiting = new Promise<void>(resolve => { release = resolve; });
        let intercepted = false;
        replaceMethod(vscode.workspace, 'findFiles', async (...args: Parameters<typeof original>) => {
            if (!intercepted) {
                intercepted = true;
                await waiting;
            }
            return original(...args);
        });
        const first = act({ kind: 'refreshIndex' });
        const second = act({ kind: 'refreshIndex' });
        // Attach handlers immediately so the regression cannot leak an unhandled rejection.
        const results = Promise.allSettled([first, second]);
        try {
            await eventually(async () => intercepted, 'refresh paused at filesystem boundary');
            await vscode.commands.executeCommand('workbench.action.closeAllEditors');
        } finally {
            release();
        }
        const settled = await results;
        assert.deepEqual(settled.map(result => result.status), ['fulfilled', 'fulfilled'],
            settled.map(result => result.status === 'rejected' ? String(result.reason) : result.status).join('; '));
        assert.deepEqual(await read(...nodePath('normalize')), before, 'cancelled refresh cannot change node data');
        assert.equal(await vscode.commands.executeCommand('slate.test.getSnapshot'), undefined);
    });


    test('background refresh waits for an in-progress canvas edit before reloading layout', async () => {
        let release!: () => void;
        const waiting = new Promise<void>(resolve => { release = resolve; });
        let prompted = false;
        let released = false;
        const indexedAfterRelease: boolean[] = [];
        const original = vscode.workspace.findFiles;
        replaceMethod(vscode.workspace, 'findFiles', async (...args: Parameters<typeof original>) => {
            // Ignore indexing that legitimately completed before the edit began,
            // and searches belonging to other extensions or fixture roots.
            if (prompted && typeof args[0] !== 'string' && args[0].baseUri.toString() === root.toString()) {
                indexedAfterRelease.push(released);
            }
            return original(...args);
        });
        replaceMethod(vscode.window, 'showInputBox', async () => {
            prompted = true;
            await waiting;
            return 'queued_placeholder';
        });
        const pending = act({ kind: 'createPlaceholder', x: 123, y: 456 });
        try {
            await eventually(async () => prompted, 'edit paused at native prompt');
            // A ready message schedules an immediate background refresh outside the edit queue.
            await post({ type: 'ready' });
            await new Promise(resolve => setTimeout(resolve, 100));
            assert.deepEqual((await read('slate', 'layout.json')).placeholders ?? [], []);
        } finally {
            released = true;
            release();
            await pending;
        }
        await act({ kind: 'refreshIndex' });
        assert.ok(indexedAfterRelease.length > 0, 'refreshes actually indexed the folder');
        assert.ok(indexedAfterRelease.every(Boolean), 'background indexing must not reload layout while an edit owns the queue');
        const layout = await read('slate', 'layout.json');
        assert.equal(layout.placeholders.length, 1);
        assert.equal(layout.placeholders[0].name, 'queued_placeholder');
        assert.deepEqual(layout.positions[layout.placeholders[0].id], { x: 123, y: 456 });
    });


    test('background refresh and subsequent layout edits recover after a filesystem write failure', async () => {
        const before = await read('slate', 'layout.json');
        const layout = uri('slate', 'layout.json');
        const backup = uri('slate', 'layout.backup.json');
        await vscode.workspace.fs.rename(layout, backup);
        try {
            await vscode.workspace.fs.createDirectory(layout);
            await assert.rejects(Promise.resolve(post({ type: 'layout', positions: { normalize: { x: 7, y: 8 } } })));
        } finally {
            await vscode.workspace.fs.delete(layout, { recursive: true, useTrash: false });
            await vscode.workspace.fs.rename(backup, layout);
        }
        const revision = (await snapshot()).revision;
        await post({ type: 'ready' });
        await eventually(async () => (await snapshot()).revision > revision, 'background refresh recovered after rejection');
        assert.deepEqual(await read('slate', 'layout.json'), before);
        await post({ type: 'layout', positions: { normalize: { x: 9, y: 10 } } });
        assert.deepEqual((await read('slate', 'layout.json')).positions.normalize, { x: 9, y: 10 });
    });

    test('root migration preserves refs on main.json write failure, defers disk writes for dirty buffers, and compiles dirty or missing layout', async () => {
        const layoutUri = uri('slate', 'layout.json');
        const mainUri = uri('slate', 'flows', 'main.json');
        // Create blocking main.json directory BEFORE writing legacy refs so an async webview `ready` refresh cannot migrate first.
        await vscode.workspace.fs.createDirectory(mainUri);
        await vscode.workspace.fs.writeFile(layoutUri, encode({
            positions: { 'ref-legacy': { x: 40, y: 50 }, normalize: { x: 100, y: 120 } },
            notes: [],
            refs: [{ id: 'ref-legacy', target: 'clamp' }],
        }));
        // If writing main.json fails during migration, layout.json keeps its legacy refs so they are not lost.
        await act({ kind: 'refreshIndex' });
        assert.deepEqual((await read('slate', 'layout.json')).refs, [{ id: 'ref-legacy', target: 'clamp' }]);
        await vscode.workspace.fs.writeFile(layoutUri, encode({ positions: {}, notes: [] }));
        await vscode.workspace.fs.delete(mainUri, { recursive: true, useTrash: false });

        // While main.json has unsaved changes, refresh migrates in-memory without overwriting disk or minting duplicate ref_* IDs.
        await vscode.workspace.fs.writeFile(mainUri, encode({
            slate: 3, name: 'main', inputs: [], outputs: [], instances: [], wires: [],
        }));
        const mainDoc = await vscode.workspace.openTextDocument(mainUri);
        const dirtyMainEdit = new vscode.WorkspaceEdit();
        dirtyMainEdit.replace(
            mainDoc.uri,
            new vscode.Range(mainDoc.positionAt(0), mainDoc.positionAt(mainDoc.getText().length)),
            new TextDecoder().decode(encode({
                slate: 3, name: 'main', inputs: [], outputs: [],
                instances: [{ id: 'normalize', node: 'normalize' }],
                wires: [{ from: 'ref-legacy.out', to: 'normalize.in:score' }],
            })),
        );
        assert.ok(await vscode.workspace.applyEdit(dirtyMainEdit));
        assert.equal(mainDoc.isDirty, true);
        await vscode.workspace.fs.writeFile(layoutUri, encode({
            positions: { 'ref-legacy': { x: 40, y: 50 }, normalize: { x: 100, y: 120 } },
            notes: [],
            refs: [{ id: 'ref-legacy', target: 'clamp' }],
        }));
        await act({ kind: 'refreshIndex' });
        await act({ kind: 'refreshIndex' });
        assert.equal(mainDoc.isDirty, true);
        assert.deepEqual((await read('slate', 'layout.json')).refs, [{ id: 'ref-legacy', target: 'clamp' }]);
        assert.deepEqual((await read('slate', 'flows', 'main.json')).instances, []);
        // Moving a card on the canvas while main.json is dirty preserves the deferred legacy refs in layout.json.
        await post({ type: 'layout', positions: { normalize: { x: 110, y: 130 } } });
        assert.deepEqual((await read('slate', 'layout.json')).refs, [{ id: 'ref-legacy', target: 'clamp' }]);
        assert.deepEqual((await read('slate', 'layout.json')).positions.normalize, { x: 110, y: 130 });
        assert.deepEqual((await snapshot()).flows?.find(item => item.id === 'main')?.flow?.instances, [
            { id: 'ref_normalize', node: 'normalize' },
            { id: 'ref-legacy', node: 'clamp' },
        ]);
        // Creating a reference while main.json is dirty updates and saves the open document so the new reference is retained on refresh.
        await act({ kind: 'createRef', target: 'clamp', x: 50, y: 60 });
        assert.equal(mainDoc.isDirty, false);
        assert.equal((await read('slate', 'layout.json')).refs, undefined);
        const snapInstancesAfterDirtyCreate = (await snapshot()).flows?.find(item => item.id === 'main')?.flow?.instances ?? [];
        assert.equal(snapInstancesAfterDirtyCreate.length, 3);
        assert.ok(snapInstancesAfterDirtyCreate.some(item => item.id === 'ref_normalize' && item.node === 'normalize'));
        assert.ok(snapInstancesAfterDirtyCreate.some(item => item.id === 'ref-legacy' && item.node === 'clamp'));
        assert.deepEqual((await read('slate', 'flows', 'main.json')).instances, snapInstancesAfterDirtyCreate);

        // Moving a card on the canvas while layout.json has unsaved editor changes merges and preserves the unsaved edits.
        const layoutEditorDoc = await vscode.workspace.openTextDocument(layoutUri);
        const unsavedLayoutEdit = new vscode.WorkspaceEdit();
        unsavedLayoutEdit.replace(
            layoutEditorDoc.uri,
            new vscode.Range(layoutEditorDoc.positionAt(0), layoutEditorDoc.positionAt(layoutEditorDoc.getText().length)),
            new TextDecoder().decode(encode({
                positions: { clamp: { x: 77, y: 88 }, normalize: { x: 110, y: 130 } },
                notes: [{ id: 'note-dirty', title: 'Unsaved note', body: 'Kept across drag', attachedTo: null }],
            })),
        );
        assert.ok(await vscode.workspace.applyEdit(unsavedLayoutEdit));
        assert.equal(layoutEditorDoc.isDirty, true);
        await post({ type: 'layout', positions: { normalize: { x: 140, y: 160 } } });
        assert.equal(layoutEditorDoc.isDirty, false);
        const mergedLayout = await read('slate', 'layout.json');
        assert.deepEqual(mergedLayout.positions.clamp, { x: 77, y: 88 });
        assert.deepEqual(mergedLayout.positions.normalize, { x: 140, y: 160 });
        assert.deepEqual(mergedLayout.notes, [{ id: 'note-dirty', title: 'Unsaved note', body: 'Kept across drag', attachedTo: null }]);

        // Grouping a legacy reference while layout.json has unsaved edits moves it to the child flow without restoring it to root.
        const dirtyLegacyGroupEdit = new vscode.WorkspaceEdit();
        dirtyLegacyGroupEdit.replace(
            layoutEditorDoc.uri,
            new vscode.Range(layoutEditorDoc.positionAt(0), layoutEditorDoc.positionAt(layoutEditorDoc.getText().length)),
            new TextDecoder().decode(encode({
                positions: { 'ref-grouped': { x: 30, y: 40 }, normalize: { x: 140, y: 160 } },
                notes: [{ id: 'note-dirty', title: 'Unsaved note', body: 'Kept across group', attachedTo: null }],
                refs: [{ id: 'ref-grouped', target: 'clamp' }],
            })),
        );
        assert.ok(await vscode.workspace.applyEdit(dirtyLegacyGroupEdit));
        assert.equal(layoutEditorDoc.isDirty, true);
        await act({ kind: 'refreshIndex' });
        await act({ kind: 'extractFlow', name: 'grouped_legacy', ids: ['ref-grouped'] });
        assert.equal(layoutEditorDoc.isDirty, false);
        assert.equal((await read('slate', 'layout.json')).refs, undefined);
        assert.deepEqual((await read('slate', 'layout.json')).notes, [
            { id: 'note-dirty', title: 'Unsaved note', body: 'Kept across group', attachedTo: null },
        ]);
        assert.ok(!(await read('slate', 'flows', 'main.json')).instances.some((item: any) => item.id === 'ref-grouped'));
        assert.deepEqual((await read('slate', 'flows', 'grouped_legacy.json')).instances, [
            { id: 'ref-grouped', node: 'clamp' },
        ]);
        await vscode.workspace.fs.delete(uri('slate', 'flows', 'grouped_legacy.json'));

        // Editing legacy refs in dirty layout.json, dragging a card (saving layout), and then running createRef migrates the edited ref into main.json.
        const dirtyRefThenDragEdit = new vscode.WorkspaceEdit();
        dirtyRefThenDragEdit.replace(
            layoutEditorDoc.uri,
            new vscode.Range(layoutEditorDoc.positionAt(0), layoutEditorDoc.positionAt(layoutEditorDoc.getText().length)),
            new TextDecoder().decode(encode({
                positions: { 'ref-after-drag': { x: 20, y: 30 }, normalize: { x: 140, y: 160 } },
                notes: [],
                refs: [{ id: 'ref-after-drag', target: 'clamp' }],
            })),
        );
        assert.ok(await vscode.workspace.applyEdit(dirtyRefThenDragEdit));
        assert.equal(layoutEditorDoc.isDirty, true);
        await post({ type: 'layout', positions: { normalize: { x: 150, y: 170 } } });
        assert.equal(layoutEditorDoc.isDirty, false);
        await act({ kind: 'createRef', target: 'normalize', x: 60, y: 70 });
        assert.equal((await read('slate', 'layout.json')).refs, undefined);
        assert.ok((await read('slate', 'flows', 'main.json')).instances.some((item: any) => item.id === 'ref-after-drag' && item.node === 'clamp'));

        // Writing layout onto an open clean editor buffer updates through the editor model without mtime desync on subsequent edits.
        await post({ type: 'layout', positions: { normalize: { x: 145, y: 165 } } });
        assert.equal(layoutEditorDoc.isDirty, false);
        assert.deepEqual(JSON.parse(layoutEditorDoc.getText()).positions.normalize, { x: 145, y: 165 });
        const postCleanWriteEdit = new vscode.WorkspaceEdit();
        postCleanWriteEdit.replace(
            layoutEditorDoc.uri,
            new vscode.Range(layoutEditorDoc.positionAt(0), layoutEditorDoc.positionAt(layoutEditorDoc.getText().length)),
            new TextDecoder().decode(encode({
                ...JSON.parse(layoutEditorDoc.getText()),
                notes: [{ id: 'note-after-clean-write', title: 'After clean write', body: 'No mtime desync', attachedTo: null }],
            })),
        );
        assert.ok(await vscode.workspace.applyEdit(postCleanWriteEdit));
        assert.equal(layoutEditorDoc.isDirty, true);
        await post({ type: 'layout', positions: { normalize: { x: 155, y: 175 } } });
        assert.equal(layoutEditorDoc.isDirty, false);
        assert.deepEqual((await read('slate', 'layout.json')).positions.normalize, { x: 155, y: 175 });
        assert.deepEqual((await read('slate', 'layout.json')).notes, [
            { id: 'note-after-clean-write', title: 'After clean write', body: 'No mtime desync', attachedTo: null },
        ]);

        // Compile respects unsaved layout.json ref targets and repairs missing root instances even when layout.json is absent.
        await vscode.commands.executeCommand('workbench.action.closeAllEditors');
        await vscode.workspace.fs.writeFile(layoutUri, encode({
            positions: {}, notes: [], refs: [{ id: 'ref_dirty', target: 'missing_target' }],
        }));
        await vscode.workspace.fs.writeFile(mainUri, encode({
            slate: 3, name: 'main',
            inputs: [{ name: 'x', annotation: 'int' }, { name: 'lo', annotation: 'int' }, { name: 'hi', annotation: 'int' }],
            outputs: [{ name: 'out', annotation: 'int' }],
            instances: [],
            wires: [
                { from: 'input:x', to: 'ref_dirty.in:value' },
                { from: 'input:lo', to: 'ref_dirty.in:lower' },
                { from: 'input:hi', to: 'ref_dirty.in:upper' },
                { from: 'ref_dirty.out', to: 'output:out' },
            ],
        }));
        const layoutDoc = await vscode.workspace.openTextDocument(layoutUri);
        await vscode.window.showTextDocument(layoutDoc);
        await vscode.commands.executeCommand('workbench.action.files.revert');
        await eventually(async () => !layoutDoc.isDirty && layoutDoc.getText().includes('missing_target'), 'layoutDoc reloaded from disk');
        const dirtyLayoutEdit = new vscode.WorkspaceEdit();
        dirtyLayoutEdit.replace(
            layoutDoc.uri,
            new vscode.Range(layoutDoc.positionAt(0), layoutDoc.positionAt(layoutDoc.getText().length)),
            new TextDecoder().decode(encode({ positions: {}, notes: [], refs: [{ id: 'ref_dirty', target: 'clamp' }] })),
        );
        assert.ok(await vscode.workspace.applyEdit(dirtyLayoutEdit));
        assert.equal(layoutDoc.isDirty, true);
        const outPy = `${root.path.split('/').pop()!.replace(/-/g, '_')}.py`;
        const dirtyCompiled = await compileSlateFolder(root);
        assert.deepEqual(dirtyCompiled.files, [outPy]);
        assert.ok(new TextDecoder().decode(await vscode.workspace.fs.readFile(uri('src', outPy)))
            .includes('v_ref_dirty = clamp(value=x, lower=lo, upper=hi)'));
        await vscode.window.showTextDocument(layoutDoc);
        await vscode.commands.executeCommand('workbench.action.files.revert');
        await eventually(async () => !layoutDoc.isDirty, 'layoutDoc reverted');
        await vscode.commands.executeCommand('workbench.action.closeAllEditors');

        await vscode.workspace.fs.delete(layoutUri);
        await vscode.workspace.fs.writeFile(mainUri, encode({
            slate: 3, name: 'main',
            inputs: [{ name: 'x', annotation: 'int' }, { name: 'lo', annotation: 'int' }, { name: 'hi', annotation: 'int' }],
            outputs: [{ name: 'out', annotation: 'int' }],
            instances: [],
            wires: [
                { from: 'input:x', to: 'clamp.in:value' },
                { from: 'input:lo', to: 'clamp.in:lower' },
                { from: 'input:hi', to: 'clamp.in:upper' },
                { from: 'clamp.out', to: 'output:out' },
            ],
        }));
        const noLayoutCompiled = await compileSlateFolder(root);
        assert.deepEqual(noLayoutCompiled.files, [outPy]);
        assert.ok(new TextDecoder().decode(await vscode.workspace.fs.readFile(uri('src', outPy)))
            .includes('v_ref_clamp = clamp(value=x, lower=lo, upper=hi)'));
    });

    test('writeText skips redundant disk writes for clean matching buffers and falls back on disk drift or unreadable target', async () => {
        const layoutUri = uri('slate', 'layout.json');
        await vscode.workspace.fs.writeFile(layoutUri, encode({ positions: { normalize: { x: 201, y: 202 } }, notes: [] }));
        await act({ kind: 'refreshIndex' });
        const layoutDoc = await vscode.workspace.openTextDocument(layoutUri);
        await vscode.window.showTextDocument(layoutDoc);
        await vscode.commands.executeCommand('workbench.action.files.revert');
        await eventually(
            async () => !layoutDoc.isDirty && JSON.parse(layoutDoc.getText()).positions?.normalize?.x === 201,
            'layoutDoc loaded matching content',
        );
        const expectedText = layoutDoc.getText();
        const origFs = vscode.workspace.fs;
        const wrapFs = (overrides: Partial<vscode.FileSystem>): vscode.FileSystem => new Proxy({} as vscode.FileSystem, {
            get(_target, prop) {
                if (Object.prototype.hasOwnProperty.call(overrides, prop)) {
                    return (overrides as Record<PropertyKey, unknown>)[prop];
                }
                const value = Reflect.get(origFs, prop, origFs);
                return typeof value === 'function' ? value.bind(origFs) : value;
            },
        });

        // 1. Equal-text no-op: when clean open buffer and disk match target text, writeFile is skipped and mtime stays untouched.
        const past = new Date(Date.now() - 60_000);
        fs.utimesSync(layoutUri.fsPath, past, past);
        const mtimeBefore = fs.statSync(layoutUri.fsPath).mtimeMs;
        let writeCount = 0;
        replaceMethod(vscode.workspace, 'fs', wrapFs({
            writeFile: async (targetUri, content) => {
                if (targetUri.toString() === layoutUri.toString()) writeCount += 1;
                return origFs.writeFile(targetUri, content);
            },
        }));
        try {
            await post({ type: 'layout', positions: { normalize: { x: 201, y: 202 } } });
        } finally {
            restores.pop()!();
        }
        assert.equal(writeCount, 0);
        assert.equal(fs.statSync(layoutUri.fsPath).mtimeMs, mtimeBefore);
        assert.equal(layoutDoc.isDirty, false);

        // 2. Drifted-disk fallback: when disk differs from the clean matching open buffer, writeFile rewrites disk cleanly.
        let readInjected = false;
        let driftWrites = 0;
        replaceMethod(vscode.workspace, 'fs', wrapFs({
            readFile: async targetUri => {
                if (driftWrites === 0 && targetUri.toString() === layoutUri.toString()) {
                    readInjected = true;
                    return encode({ positions: { normalize: { x: 999, y: 999 } }, notes: [] });
                }
                return origFs.readFile(targetUri);
            },
            writeFile: async (targetUri, content) => {
                if (targetUri.toString() === layoutUri.toString()) driftWrites += 1;
                return origFs.writeFile(targetUri, content);
            },
        }));
        try {
            await post({ type: 'layout', positions: { normalize: { x: 201, y: 202 } } });
        } finally {
            restores.pop()!();
        }
        assert.equal(readInjected, true);
        assert.equal(driftWrites, 1);
        assert.equal(layoutDoc.isDirty, false);
        assert.equal(layoutDoc.getText(), expectedText);
        assert.equal(fs.readFileSync(layoutUri.fsPath, 'utf8'), expectedText);

        // 3a. Missing/unreadable disk file fallback restores disk from clean open buffer without dirtying it.
        fs.unlinkSync(layoutUri.fsPath);
        assert.equal(layoutDoc.isClosed, false);
        assert.equal(layoutDoc.isDirty, false);
        await post({ type: 'layout', positions: { normalize: { x: 201, y: 202 } } });
        assert.equal(fs.existsSync(layoutUri.fsPath), true);
        assert.equal(fs.readFileSync(layoutUri.fsPath, 'utf8'), expectedText);
        assert.equal(layoutDoc.isDirty, false);

        // 3b. Unwritable target (directory replacing layout.json) surfaces write failure instead of swallowing it.
        const backupUri = uri('slate', 'layout.backup.json');
        fs.renameSync(layoutUri.fsPath, backupUri.fsPath);
        fs.mkdirSync(layoutUri.fsPath);
        try {
            assert.equal(layoutDoc.isClosed, false);
            assert.equal(layoutDoc.isDirty, false);
            await assert.rejects(Promise.resolve(post({ type: 'layout', positions: { normalize: { x: 201, y: 202 } } })));
        } finally {
            fs.rmSync(layoutUri.fsPath, { recursive: true, force: true });
            fs.renameSync(backupUri.fsPath, layoutUri.fsPath);
        }
        assert.equal(layoutDoc.isDirty, false);
        assert.equal(fs.readFileSync(layoutUri.fsPath, 'utf8'), expectedText);
    });

    test('protocol search, packetPreview, reveal, createNode, placeholder conversions, root addInstance/extractFlow, and validation guards', async () => {
        await messages();
        const rev = (await snapshot()).revision;
        await post({ type: 'search', query: 'normalize', revision: rev });
        await post({ type: 'search', query: 'normalize', revision: -1 });
        await post({ type: 'packetPreview', unitId: 'normalize' });
        await post({ type: 'packetPreview', unitId: 'missing_unit' });
        await post({ type: 'reveal', unitId: 'normalize', focus: true });
        await assert.rejects(Promise.resolve(vscode.commands.executeCommand('slate.test.revealUnit', 'missing_unit')));

        const searchAndPreview = await messages();
        assert.ok(searchAndPreview.some((m: any) => m.type === 'searchResults' && m.stale === false && m.results.length > 0));
        assert.ok(searchAndPreview.some((m: any) => m.type === 'searchResults' && m.stale === true));
        assert.ok(searchAndPreview.some((m: any) => m.type === 'packetPreview' && m.unitId === 'normalize' && m.packet));
        assert.ok(searchAndPreview.some((m: any) => m.type === 'packetPreview' && m.unitId === 'missing_unit' && m.error));

        // createNode success, duplicate error, and WorkspaceEdit rejection.
        let step = 0;
        replaceMethod(vscode.window, 'showInputBox', async () => ++step % 2 === 1 ? 'def extra(x: int) -> int' : 'Extra intent');
        await act({ kind: 'createNode', x: 10, y: 20 });
        assert.equal((await read(...nodePath('extra'))).intent, 'Extra intent');
        await act({ kind: 'createNode', x: 10, y: 20 });
        assert.ok((await messages()).some(m => m.ok === false && m.message?.includes('already exists')));

        step = 0;
        replaceMethod(vscode.window, 'showInputBox', async () => ++step === 1 ? 'def rejected_node(x: int) -> int' : 'Intent');
        replaceMethod(vscode.workspace, 'applyEdit', async () => false);
        await act({ kind: 'createNode', x: 10, y: 20 });
        assert.ok((await messages()).some(m => m.ok === false && m.message?.includes('rejected the new node')));
        restores.pop()!();

        // Unchanged writeNode returns existing version without editing.
        const currentExtra = await read(...nodePath('extra'));
        await act({ kind: 'setLock', target: 'extra', locked: Boolean(currentExtra.locked) });

        // Placeholders: placeholderToRef (missing, unmatched, matched) and placeholderToNode (cancelled, confirmed).
        await act({ kind: 'placeholderToRef', id: 'missing-ph' });
        await act({ kind: 'createPlaceholder', name: 'unmatched_ph', x: 5, y: 5 });
        const unmatchedId = (await snapshot()).placeholders![0].id;
        await act({ kind: 'placeholderToRef', id: unmatchedId });
        assert.ok((await messages()).some(m => m.ok === false && m.message?.includes('No single node is named unmatched_ph')));

        replaceMethod(vscode.window, 'showInputBox', async (options: vscode.InputBoxOptions) => {
            assert.ok(await options.validateInput?.('not valid'));
            assert.equal(await options.validateInput?.('def unmatched_ph(x: int) -> int'), null);
            return undefined;
        });
        await act({ kind: 'placeholderToNode', id: unmatchedId });
        replaceMethod(vscode.window, 'showInputBox', async () => 'def unmatched_ph(x: int) -> int');
        await act({ kind: 'placeholderToNode', id: unmatchedId });
        assert.equal((await read(...nodePath('unmatched_ph'))).name, 'unmatched_ph');

        await act({ kind: 'createPlaceholder', name: 'clamp', x: 15, y: 25 });
        const clampPhId = (await snapshot()).placeholders![0].id;
        await act({ kind: 'placeholderToRef', id: clampPhId });
        const mainInstances = () => read('slate', 'flows', 'main.json').then(flow => flow.instances as Array<{ id: string; node: string }>);
        assert.equal((await mainInstances()).length, 1);

        // Root addInstance with connectFrom and connectTo, plus deleteItems on root.
        await act({ kind: 'addInstance', target: 'clamp', x: 40, y: 50, connectTo: 'normalize.in:score' });
        const connectToRef = (await mainInstances()).filter(item => item.id.startsWith('ref-'))[1];
        assert.equal(connectToRef.node, 'clamp');
        assert.deepEqual((await read('slate', 'layout.json')).positions[connectToRef.id], { x: 40, y: 50 });
        assert.deepEqual((await read('slate', 'flows', 'main.json')).wires, [
            { from: `${connectToRef.id}.out`, to: 'ref_normalize.in:score' },
        ]);
        await act({ kind: 'addInstance', target: 'normalize', x: 60, y: 70, connectFrom: 'clamp.out' });
        const connectFromRef = (await mainInstances()).filter(item => item.id.startsWith('ref-'))[2];
        assert.equal(connectFromRef.node, 'normalize');
        assert.deepEqual((await read('slate', 'layout.json')).positions[connectFromRef.id], { x: 60, y: 70 });
        assert.deepEqual((await read('slate', 'flows', 'main.json')).wires, [
            { from: `${connectToRef.id}.out`, to: 'ref_normalize.in:score' },
            { from: 'ref_clamp.out', to: `${connectFromRef.id}.in:score` },
        ]);
        await act({ kind: 'deleteItems', ids: [connectToRef.id] });
        const layoutAfterDelete = await read('slate', 'layout.json');
        assert.ok(!(await mainInstances()).some(r => r.id === connectToRef.id));
        assert.equal(layoutAfterDelete.positions[connectToRef.id], undefined);
        assert.deepEqual((await read('slate', 'flows', 'main.json')).wires, [
            { from: 'ref_clamp.out', to: `${connectFromRef.id}.in:score` },
        ]);

        // Note validation errors, valid note creation, and root extractFlow ignoring notes.
        await post({ type: 'noteCreate', x: 'bad', y: 0 });
        await post({ type: 'noteUpdate', noteId: 'missing', title: 't', body: 'b' });
        await post({ type: 'noteCreate', x: 10, y: 20, attachedTo: 'clamp' });
        const noteId = (await snapshot()).notes![0].id;
        await act({ kind: 'createPlaceholder', name: 'temp_ph', x: 12, y: 22 });
        await post({ type: 'layout', positions: { normalize: { x: 11, y: 21 } } });

        await act({ kind: 'extractFlow', name: 'bad name', ids: ['clamp'] });
        await act({ kind: 'extractFlow', name: 'empty_extract', ids: [noteId] });
        await act({ kind: 'extractFlow', name: 'root_flow', ids: ['clamp', noteId] });
        assert.ok((await snapshot()).flows?.some(f => f.id === 'root_flow'));

        // Flow-scoped error guards, self-wiring, self-context, and unknown action.
        await act({ kind: 'addInstance', flow: 'root_flow', target: 'root_flow', x: 0, y: 0 });
        await act({ kind: 'addInstance', flow: 'root_flow', target: 'missing_target', x: 0, y: 0 });
        await act({ kind: 'createRef', target: 'missing_target', x: 0, y: 0 });
        await act({ kind: 'connectData', from: 'clamp.out', to: 'clamp.in:value' });
        await act({ kind: 'connectData', from: 'missing_canvas_node.out', to: 'clamp.in:value' });
        await act({ kind: 'setContext', target: 'normalize', dependency: 'normalize', enabled: true });
        await act({ kind: 'setContext', target: 'normalize', dependency: 'clamp', enabled: false });
        await act({ kind: 'setContext', target: 'normalize', dependency: 'clamp', enabled: true });
        await act({ kind: 'setAnnotationField', target: 'missing_node', field: 'intent', text: 'x' });
        await act({ kind: 'unknownFolderAction', target: 'normalize' });

        const errs = (await messages()).filter(m => m.ok === false).map(m => m.message);
        assert.ok(errs.some(m => m?.includes('cannot contain itself')));
        assert.ok(errs.some(m => m?.includes('cannot feed itself')));
        assert.ok(errs.some(m => m?.includes('cannot be its own context')));
        assert.ok(errs.some(m => m?.includes('not available for slate/ node folders')));
    });

    test('canvas ergonomics: deletion with confirmation, copy/paste linked and duplicate, make unique, and flow port renaming/deletion', async () => {
        // Create a new flow for ergo testing
        await act({ kind: 'createFlow', name: 'ergo_flow', x: 10, y: 10 });
        await act({ flow: 'ergo_flow', kind: 'addInstance', target: 'clamp', x: 100, y: 100 });
        await act({ flow: 'ergo_flow', kind: 'addInstance', target: 'normalize', x: 400, y: 100 });
        await act({ flow: 'ergo_flow', kind: 'connectData', from: 'input:+', to: 'clamp.in:value' });
        await act({ flow: 'ergo_flow', kind: 'connectData', from: 'clamp.out', to: 'normalize.in:score' });
        await act({ flow: 'ergo_flow', kind: 'connectData', from: 'normalize.out', to: 'output:+' });

        // Wire an instance of ergo_flow in main.json to test caller wire repairs
        await act({ kind: 'addInstance', target: 'ergo_flow', x: 200, y: 200 });
        const ergoMainInst = (await read('slate', 'flows', 'main.json')).instances.find((i: any) => i.node === 'ergo_flow')!;
        await act({ kind: 'connectData', from: 'clamp.out', to: `${ergoMainInst.id}.in:value` });

        let flowBefore = await read('slate', 'flows', 'ergo_flow.json');
        assert.equal(flowBefore.inputs[0].name, 'value');
        assert.equal(flowBefore.outputs[0].name, 'normalize');

        // 1. Rename flow input: updates internal wires and repairs caller wire in main.json
        await act({ flow: 'ergo_flow', kind: 'renameFlowPort', direction: 'input', oldName: 'value', newName: 'num_input' });
        let flowAfterInRename = await read('slate', 'flows', 'ergo_flow.json');
        assert.equal(flowAfterInRename.inputs[0].name, 'num_input');
        assert.ok(flowAfterInRename.wires.some((w: any) => w.from === 'input:num_input' && w.to === 'clamp.in:value'));

        let mainAfterInRename = await read('slate', 'flows', 'main.json');
        assert.ok(mainAfterInRename.wires.some((w: any) => w.from === 'ref_clamp.out' && w.to === `${ergoMainInst.id}.in:num_input`));

        // 2. Rename flow output: updates internal wires
        await act({ flow: 'ergo_flow', kind: 'renameFlowPort', direction: 'output', oldName: 'normalize', newName: 'final_score' });
        let flowAfterOutRename = await read('slate', 'flows', 'ergo_flow.json');
        assert.equal(flowAfterOutRename.outputs[0].name, 'final_score');
        assert.ok(flowAfterOutRename.wires.some((w: any) => w.to === 'output:final_score'));

        // 3. Delete flow input: unplugs internal wire and caller wire
        await act({ flow: 'ergo_flow', kind: 'deleteFlowPort', direction: 'input', name: 'num_input', prompt: false });
        let flowAfterInDelete = await read('slate', 'flows', 'ergo_flow.json');
        assert.equal(flowAfterInDelete.inputs.length, 0);
        assert.ok(!flowAfterInDelete.wires.some((w: any) => w.from === 'input:num_input'));
        let mainAfterInDelete = await read('slate', 'flows', 'main.json');
        assert.ok(!mainAfterInDelete.wires.some((w: any) => w.to === `${ergoMainInst.id}.in:num_input`));

        // 4. Paste linked: creates new instance referencing existing clamp without creating node file
        await act({ flow: 'ergo_flow', kind: 'pasteItems', mode: 'linked', items: [{ id: 'clamp', node: 'clamp', x: 50, y: 50 }] });
        let flowAfterPasteLinked = await read('slate', 'flows', 'ergo_flow.json');
        const linkedInst = flowAfterPasteLinked.instances.find((i: any) => i.id !== 'clamp' && i.node === 'clamp')!;
        assert.ok(linkedInst);
        await assert.rejects(Promise.resolve(vscode.workspace.fs.stat(uri('slate', 'nodes', `${linkedInst.id}.json`))));

        // 5. Paste duplicate: forks node into a fresh node file on disk, handling batch uniqueness
        await act({ flow: 'ergo_flow', kind: 'pasteItems', mode: 'duplicate', items: [
            { id: 'clamp', node: 'clamp', x: 80, y: 80 },
            { id: 'clamp', node: 'clamp', x: 120, y: 120 },
        ] });
        let flowAfterPasteDuplicate = await read('slate', 'flows', 'ergo_flow.json');
        const dupInstances = flowAfterPasteDuplicate.instances.filter((i: any) => i.node.includes('clamp_copy'));
        assert.equal(dupInstances.length, 2);
        assert.notEqual(dupInstances[0].node, dupInstances[1].node);
        const dup0 = await read('slate', 'nodes', `${dupInstances[0].node}.json`);
        const dup1 = await read('slate', 'nodes', `${dupInstances[1].node}.json`);
        assert.equal(dup0.name, dupInstances[0].node);
        assert.equal(dup1.name, dupInstances[1].node);

        // 6. Make unique: forks the linked instance into its own independent node file
        await act({ flow: 'ergo_flow', kind: 'makeUnique', id: linkedInst.id });
        let flowAfterUnique = await read('slate', 'flows', 'ergo_flow.json');
        const uniqueInst = flowAfterUnique.instances.find((i: any) => i.id === linkedInst.id)!;
        assert.notEqual(uniqueInst.node, 'clamp');
        const uniqueNodeDisk = await read('slate', 'nodes', `${uniqueInst.node}.json`);
        assert.equal(uniqueNodeDisk.name, uniqueInst.node);
        assert.ok(uniqueNodeDisk.code.some((l: string) => l.includes(`def ${uniqueInst.node}`)));

        // 6b. Make unique on library reference shows warning and leaves flow unchanged
        await act({ flow: 'ergo_flow', kind: 'pasteItems', mode: 'linked', items: [{ id: 'lib_call', node: 'lib:math.sin', x: 20, y: 20 }] });
        const beforeLibFlow = await read('slate', 'flows', 'ergo_flow.json');
        const libInst = beforeLibFlow.instances.find((i: any) => i.node === 'lib:math.sin')!;
        let warnedLib = false;
        replaceMethod(vscode.window, 'showWarningMessage', async (msg: string) => {
            if (msg.includes('Cannot fork library')) warnedLib = true;
            return undefined;
        });
        await act({ flow: 'ergo_flow', kind: 'makeUnique', id: libInst.id });
        assert.ok(warnedLib);
        restores.pop()!();

        // 7. Deletion: prompt cancelled writes nothing
        replaceMethod(vscode.window, 'showWarningMessage', async () => undefined);
        await act({ flow: 'ergo_flow', kind: 'deleteItems', ids: [uniqueInst.id], prompt: true });
        let flowAfterCancel = await read('slate', 'flows', 'ergo_flow.json');
        assert.ok(flowAfterCancel.instances.some((i: any) => i.id === uniqueInst.id));
        restores.pop()!();

        // 8. Deletion: "Remove call instance" removes from flow but leaves node file on disk
        replaceMethod(vscode.window, 'showWarningMessage', async () => 'Remove call instance');
        await act({ flow: 'ergo_flow', kind: 'deleteItems', ids: [uniqueInst.id], prompt: true });
        let flowAfterRemove = await read('slate', 'flows', 'ergo_flow.json');
        assert.ok(!flowAfterRemove.instances.some((i: any) => i.id === uniqueInst.id));
        assert.ok(await vscode.workspace.fs.stat(uri('slate', 'nodes', `${uniqueInst.node}.json`)));
        restores.pop()!();

        // 9. Deletion: "Delete node file" deletes node file from disk and unplugs all instances/wires
        replaceMethod(vscode.window, 'showWarningMessage', async () => 'Delete node file');
        await act({ flow: 'ergo_flow', kind: 'deleteItems', ids: [dupInstances[0].id], prompt: true });
        let flowAfterDefDelete = await read('slate', 'flows', 'ergo_flow.json');
        assert.ok(!flowAfterDefDelete.instances.some((i: any) => i.node === dupInstances[0].node));
        await assert.rejects(Promise.resolve(vscode.workspace.fs.stat(uri('slate', 'nodes', `${dupInstances[0].node}.json`))));
        restores.pop()!();

        // Clean up created files
        try { await vscode.workspace.fs.delete(uri('slate', 'nodes', `${uniqueInst.node}.json`)); } catch {}
        try { await vscode.workspace.fs.delete(uri('slate', 'nodes', `${dupInstances[0].node}.json`)); } catch {}
        try { await vscode.workspace.fs.delete(uri('slate', 'nodes', `${dupInstances[1].node}.json`)); } catch {}
        try { await vscode.workspace.fs.delete(uri('slate', 'flows', 'ergo_flow.json')); } catch {}
    });

    test('concurrent generation/describe guards, cancellation, compile action, stale lastGood graph, and layout error reporting', async () => {
        // Hold server response to test concurrent generate guard + cancelGeneration.
        let releaseServer!: () => void;
        let serverEntered = false;
        const listeners = server.listeners('request') as Array<(...args: any[]) => void>;
        server.removeAllListeners('request');
        server.on('request', (req, res) => {
            serverEntered = true;
            const held = new Promise<void>(resolve => { releaseServer = resolve; });
            req.on('data', () => {});
            req.on('end', () => {
                void held.then(() => {
                    res.writeHead(200, { 'content-type': 'text/event-stream' });
                    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'intent: Auto intent\ncontract: Auto contract' } }] })}\n\n`);
                    res.end('data: [DONE]\n\n');
                });
            });
        });

        await messages();
        const gen1 = post({ type: 'generate', unitId: 'normalize' });
        await eventually(async () => serverEntered, 'generation request reached server');
        await post({ type: 'generate', unitId: 'normalize' });
        await post({ type: 'cancelGeneration' });
        releaseServer();
        await gen1;
        const genMsgs = await messages();
        assert.ok(genMsgs.some(m => m.ok === false && m.message?.includes('already running')));
        assert.ok(genMsgs.some(m => m.type === 'generationFailed'));

        // Undescribed node + oversized undescribed node: test describeNodes concurrent guard, skip report, and completion.
        await editBuffer('normalize', node => { node.intent = ''; node.contract = ''; });
        await (await vscode.workspace.openTextDocument(uri(...nodePath('normalize')))).save();
        const clampOriginal = await read(...nodePath('clamp'));
        await editBuffer('clamp', node => { node.intent = ''; node.code = ['def clamp(value: int, lower: int, upper: int) -> int:', ...Array.from({ length: 1200 }, () => '    value = value + 0'), '    return value']; });
        await (await vscode.workspace.openTextDocument(uri(...nodePath('clamp')))).save();

        serverEntered = false;
        const desc1 = act({ kind: 'describeNodes' });
        await eventually(async () => serverEntered, 'describe request reached server');
        await act({ kind: 'describeNodes' });
        releaseServer();
        await desc1;
        const descMsgs = await messages();
        assert.ok(descMsgs.some(m => m.ok === false && m.message?.includes('Describing is already running')));
        assert.equal((await read(...nodePath('normalize'))).intent, 'Auto intent');
        assert.equal((await read(...nodePath('normalize'))).describedBy, 'llama');
        await vscode.workspace.fs.writeFile(uri(...nodePath('clamp')), encode(clampOriginal));

        // Test cancelDescribe while describing is in flight, and describe catch block when writeNode rejects.
        await editBuffer('normalize', node => { node.intent = ''; });
        await (await vscode.workspace.openTextDocument(uri(...nodePath('normalize')))).save();
        serverEntered = false;
        const descCancel = act({ kind: 'describeNodes' });
        await eventually(async () => serverEntered, 'describe request reached server for cancel');
        await act({ kind: 'cancelDescribe' });
        releaseServer();
        await descCancel;

        replaceMethod(vscode.workspace, 'applyEdit', async () => false);
        serverEntered = false;
        const descFail = act({ kind: 'describeNodes' });
        await eventually(async () => serverEntered, 'describe request reached server for write failure');
        releaseServer();
        await descFail;
        assert.ok((await messages()).some(m => m.ok === false && m.message?.startsWith('Describe:')));
        restores.pop()!();

        // Restore original server handler.
        server.removeAllListeners('request');
        for (const listener of listeners) server.on('request', listener);

        // Compile action from panel: success and error.
        await messages();
        await act({ kind: 'compile' });
        assert.ok((await messages()).some(m => m.ok === true && m.message?.includes('Compiled')));

        // Break normalize.json code in buffer -> lastGood keeps units with stale: true and refreshIndex reports problem.
        const brokenDoc = await editBuffer('normalize', node => { node.code = ['def broken(:']; });
        await act({ kind: 'refreshIndex' });
        const brokenSnap = await snapshot();
        const brokenNorm = brokenSnap.documents.find(d => d.path === 'slate/nodes/normalize.json')!;
        assert.equal(brokenNorm.valid, false);
        assert.equal(brokenNorm.stale, true);
        assert.equal(brokenNorm.units.length, 1);
        assert.ok((await messages()).some(m => m.ok === false && m.message?.includes('have problems')));
        await vscode.window.showTextDocument(brokenDoc);
        await vscode.commands.executeCommand('workbench.action.files.revert');

        // JPL-60 guardrail: >60 lines in buffer produces jpl60-line-count diagnostic in snapshot.
        const longLines = ['def normalize(score: int, maximum: int) -> int:', ...Array.from({ length: 60 }, (_, i) => `    x${i} = ${i}`), '    return 1'];
        const longDoc = await editBuffer('normalize', node => { node.code = longLines; });
        await act({ kind: 'refreshIndex' });
        const longSnap = await snapshot();
        const longNorm = longSnap.documents.find(d => d.path === 'slate/nodes/normalize.json')!;
        assert.ok(longNorm.diagnostics.some(d => d.code === 'jpl60-line-count'));
        await vscode.window.showTextDocument(longDoc);
        await vscode.commands.executeCommand('workbench.action.files.revert');

        // Corrupt layout.json -> refreshNow reports commandResult(false, 'Slate folder: slate/layout.json: ...').
        await vscode.workspace.fs.writeFile(uri('slate', 'layout.json'), new TextEncoder().encode('{bad json'));
        await messages();
        await act({ kind: 'refreshIndex' });
        assert.ok((await messages()).some(m => m.ok === false && m.message?.includes('Slate folder: slate/layout.json:')));
        await vscode.workspace.fs.writeFile(uri('slate', 'layout.json'), encode({ positions: {}, notes: [] }));
    });

    test('per-node Pydantic + pytest + mutmut verification runner, badges, staleness, cancellation, and bounded retry loop', async () => {
        // 1. Untested when node has no check and no cases
        await post({ type: 'verifyNode', nodeId: 'normalize' });
        await eventually(async () => {
            const snap = await snapshot();
            return snap.verifications?.normalize?.state === 'untested';
        }, 'verify untested status');
        let snap = await snapshot();
        assert.equal(snap.verifications?.normalize?.state, 'untested');

        // 2. Untrusted workspace rejection
        replaceMethod(vscode.workspace, 'isTrusted', false);
        await post({ type: 'verifyNode', nodeId: 'normalize' });
        await eventually(async () => {
            const snap = await snapshot();
            return snap.verifications?.normalize?.state === 'failed';
        }, 'untrusted workspace rejection');
        snap = await snapshot();
        assert.ok(snap.verifications?.normalize?.diagnostics?.some(d => d.includes('not trusted')));
        const untrustedAt = snap.verifications!.normalize!.timestamp;
        restores.pop()!();

        // 3. Passing verification with Pydantic runtime contract validation & pytest cases
        await editBuffer('normalize', node => {
            node.code = [
                'def normalize(score: int, maximum: int) -> int:',
                '    return (score * 100) // maximum',
            ];
            node.cases = [
                { score: 50, maximum: 100, expected: 50 },
                { score: 100, maximum: 100, expected: 100 },
            ];
        });
        await (await vscode.workspace.openTextDocument(uri(...nodePath('normalize')))).save();

        await post({ type: 'verifyNode', nodeId: 'normalize' });
        await eventually(async () => {
            const snap = await snapshot();
            const verif = snap.verifications?.normalize;
            // Step 2's untrusted rejection stays in the snapshot until this run reports.
            if (!verif || verif.timestamp <= untrustedAt) return false;
            if (verif.state === 'failed') {
                throw new Error(`Verification failed unexpectedly: ${JSON.stringify(verif.diagnostics)} \nTraceback: ${verif.traceback}`);
            }
            return verif.state === 'passed' || verif.state === 'mutant_survived';
        }, 'verification completed', 25000);
        snap = await snapshot();
        const normVerif = snap.verifications?.normalize;
        assert.ok(normVerif?.state === 'passed' || normVerif?.state === 'mutant_survived');
        assert.equal(normVerif?.pydanticValid, true);
        assert.ok((normVerif?.testsPassed ?? 0) >= 1);

        // Verification is persisted in the node file on disk
        const savedNode = await read(...nodePath('normalize'));
        assert.ok(savedNode.verification);
        assert.equal(savedNode.verification.pydanticValid, true);

        // Build artifacts exist in .slate/build/verify/normalize
        const buildFiles = await vscode.workspace.fs.readDirectory(uri('.slate', 'build', 'verify', 'normalize'));
        assert.ok(buildFiles.some(([name]) => name === 'normalize_impl.py'));
        assert.ok(buildFiles.some(([name]) => name === 'test_normalize.py'));

        // 4. Code modification transitions state to stale
        await editBuffer('normalize', node => {
            node.code = [
                'def normalize(score: int, maximum: int) -> int:',
                '    return 42',
            ];
        });
        await act({ kind: 'refreshIndex' });
        snap = await snapshot();
        assert.equal(snap.verifications?.normalize?.state, 'stale');
        const normDoc = snap.documents.find(d => d.path === 'slate/nodes/normalize.json')!;
        assert.equal(normDoc.verification?.state, 'stale');

        // 5. Contract failure (violating return type annotation) produces failed state
        await editBuffer('normalize', node => {
            node.code = [
                'def normalize(score: int, maximum: int) -> int:',
                '    return "not an integer"  # violates return type int',
            ];
            node.cases = [
                { score: 50, maximum: 100, expected: 50 },
            ];
        });
        await (await vscode.workspace.openTextDocument(uri(...nodePath('normalize')))).save();

        await post({ type: 'verifyNode', nodeId: 'normalize' });
        await eventually(async () => {
            const state = (await snapshot()).verifications?.normalize?.state;
            return state === 'failed';
        }, 'contract failure verification');
        snap = await snapshot();
        assert.equal(snap.verifications?.normalize?.state, 'failed');
        assert.equal(snap.verifications?.normalize?.pydanticValid, false);
        assert.ok((snap.verifications?.normalize?.traceback?.length ?? 0) > 0);

        // 6. cancelVerification executes cleanly
        await post({ type: 'cancelVerification', nodeId: 'normalize' });
        const cancelMsgs = await messages();
        assert.ok(cancelMsgs !== undefined);

        // 7. tryRevisions runs bounded retry loop with forge feedback and never auto-accepts
        await messages();
        serverResponseContent = '```python\ndef normalize(score: int, maximum: int) -> int:\n    return (score * 100) // maximum\n```\n\n```python\ndef test_normalize():\n    assert normalize(50, 100) == 50\n```';
        await post({ type: 'tryRevisions', nodeId: 'normalize', maxRevisions: 3 });
        let loopMsgs: any[] = [];
        await eventually(async () => {
            loopMsgs.push(...await messages());
            return loopMsgs.some(m => m.type === 'proposalReady');
        }, 'tryRevisions generated proposal');

        // Target file on disk must NOT be auto-accepted
        const diskAfterLoop = await read(...nodePath('normalize'));
        assert.ok(diskAfterLoop.code.join('\n').includes('not an integer'));

        // Generated proposal contains verification checks
        const readyProposal = loopMsgs.find(m => m.type === 'proposalReady')?.proposal;
        assert.ok(readyProposal);
        assert.ok(readyProposal.checks.some((c: string) => c.includes('Revision') || c.includes('Verified')));
    });

    test('derived usage index across instances and dependencies, and forkDefinition action (S-502)', async () => {
        await open();

        // 1. Initial snapshot has usages index for all definition nodes
        let snap = await snapshot();
        assert.ok(snap.usages, 'snapshot has usages index');
        assert.ok(snap.usages.normalize, 'usages has entry for normalize');
        assert.ok(snap.usages.clamp, 'usages has entry for clamp');
        assert.equal(snap.usages.normalize.totalUses, 0);
        // Clamp has prompt context from normalize without inflating totalUses
        assert.equal(snap.usages.clamp.contextCount, 1);
        assert.ok(snap.usages.clamp.contextUsers.includes('normalize'));
        assert.equal(snap.usages.clamp.totalUses, 0);

        // 2. Add an instance of normalize to root canvas
        await act({ kind: 'addInstance', target: 'normalize' });
        snap = await snapshot();
        const normUsage = snap.usages?.normalize;
        assert.ok(normUsage);
        assert.equal(normUsage.instanceCount, 1);
        assert.equal(normUsage.totalUses, 1);
        assert.ok(normUsage.callSites.some(site => site.kind === 'root_instance' && site.instanceId?.startsWith('ref-')));

        // Document also carries derived usage
        const normDoc = snap.documents.find(d => d.path === 'slate/nodes/normalize.json')!;
        assert.ok(normDoc.usage);
        assert.equal(normDoc.usage.instanceCount, 1);

        // 3. forkDefinition clones definition into a fresh node file on disk and layout position
        await messages();
        await act({ kind: 'forkDefinition', target: 'normalize' });
        const msgs = await messages();
        assert.ok(msgs.some(m => m.ok === true && m.message?.includes('Forked definition normalize')));

        // Check new node exists on disk
        const copyNode = await read(...nodePath('normalize_copy'));
        assert.equal(copyNode.name, 'normalize_copy');
        assert.ok(copyNode.code.some((line: string) => line.includes('def normalize_copy(')));

        // Check new node has layout position and usage entry
        const updatedSnap = await snapshot();
        assert.ok(updatedSnap.layout?.normalize_copy, 'normalize_copy has layout position');
        assert.ok(updatedSnap.usages?.normalize_copy, 'normalize_copy has usage entry');
    });

    test('trusted runner compiles and executes flow, producing immutable build trace and per-use values (S-600)', async () => {
        await open();

        // 1. Create a test flow with clamp and values
        const flowUri = uri('slate', 'flows', 'exec_flow.json');
        await vscode.workspace.fs.writeFile(flowUri, encode({
            slate: 3,
            name: 'exec_flow',
            inputs: [],
            outputs: [{ id: 'out:val', name: 'val', annotation: 'int' }],
            instances: [
                { id: 'v_val', kind: 'value', value: '42' },
                { id: 'v_lo', kind: 'value', value: '0' },
                { id: 'v_hi', kind: 'value', value: '100' },
                { id: 'inst_clamp', node: 'clamp' },
            ],
            wires: [
                { from: 'v_val.out', to: 'inst_clamp.in:value' },
                { from: 'v_lo.out', to: 'inst_clamp.in:lower' },
                { from: 'v_hi.out', to: 'inst_clamp.in:upper' },
                { from: 'inst_clamp.out', to: 'output:val' },
            ],
            extra: {},
        }));

        await post({ type: 'ready' });
        await messages();

        // 2. Run the flow
        await post({ type: 'runFlow', flowId: 'exec_flow' });

        // 3. Poll for completion
        let execSnap = (await snapshot()).execution;
        const deadline = Date.now() + 15000;
        while ((!execSnap || execSnap.status === 'running' || execSnap.status === 'idle') && Date.now() < deadline) {
            await new Promise(r => setTimeout(r, 200));
            execSnap = (await snapshot()).execution;
        }

        assert.ok(execSnap, 'execution snapshot exists');
        assert.equal(execSnap.status, 'completed');
        assert.equal(execSnap.exitCode, 0);

        // 4. Assert observations and valuesByUse
        const clampObs = execSnap.observations.find(o => o.instanceId === 'inst_clamp');
        assert.ok(clampObs, 'inst_clamp has observation');
        assert.equal(clampObs.status, 'executed');
        assert.equal(clampObs.outputs.out?.json, 42);

        assert.equal(execSnap.valuesByUse['::inst_clamp::out']?.json, 42);
        assert.equal(execSnap.valuesByUse['::v_val::out']?.json, 42);

        // 5. Verify immutable build directory created on disk
        const buildDirUri = vscode.Uri.joinPath(root, '.slate', 'build', execSnap.runId);
        const buildStat = await vscode.workspace.fs.stat(buildDirUri);
        assert.equal(buildStat.type, vscode.FileType.Directory);

        // 6. Test stopFlow when idle reports clean message
        await messages();
        await post({ type: 'stopFlow' });
        const stopMsgs = await messages();
        assert.ok(stopMsgs.some(m => m.ok === false || m.ok === true));
    });

    test('structured values, editable inputs, pinning viewers, and capturing cases (S-601)', async () => {
        await open();

        // 1. Create a flow with structured values and clamp
        const flowUri = uri('slate', 'flows', 'viewer_flow.json');
        await vscode.workspace.fs.writeFile(flowUri, encode({
            slate: 3,
            name: 'viewer_flow',
            inputs: [],
            outputs: [{ id: 'out:val', name: 'val', annotation: 'int' }],
            instances: [
                { id: 'v_in', kind: 'value', value: '50' },
                { id: 'v_min', kind: 'value', value: '10' },
                { id: 'v_max', kind: 'value', value: '90' },
                { id: 'inst_clamp', node: 'clamp' },
            ],
            wires: [
                { from: 'v_in.out', to: 'inst_clamp.in:value' },
                { from: 'v_min.out', to: 'inst_clamp.in:lower' },
                { from: 'v_max.out', to: 'inst_clamp.in:upper' },
                { from: 'inst_clamp.out', to: 'output:val' },
            ],
            extra: {},
        }));

        await act({ kind: 'refreshIndex' });
        await eventually(async () => (await snapshot())?.flows?.some(f => f.id === 'viewer_flow') ?? false, 'viewer_flow indexed');
        await messages();

        // 2. Set structured value via action
        await act({ kind: 'setValue', flow: 'viewer_flow', id: 'v_in', value: '75' });
        const setValMsgs = await messages();
        assert.ok(setValMsgs.some(m => m.ok === true && (m.message ?? '').includes('Saved value')));

        // 3. Pin a viewer to inst_clamp.out
        await act({ kind: 'addViewer', flow: 'viewer_flow', from: 'inst_clamp.out', x: 400, y: 250 });
        const addViewerMsgs = await messages();
        assert.ok(addViewerMsgs.some(m => m.ok === true && (m.message ?? '').includes('Pinned viewer')));

        // Verify flow file on disk has viewer instance and connected wire
        const flowContent = JSON.parse(new TextDecoder().decode(await vscode.workspace.fs.readFile(flowUri)));
        const viewerInst = flowContent.instances.find((i: any) => i.kind === 'viewer');
        assert.ok(viewerInst, 'viewer instance was created in flow');
        assert.ok(flowContent.wires.some((w: any) => w.from === 'inst_clamp.out' && w.to === `${viewerInst.id}.in`), 'wire to viewer exists');

        // 4. Run the flow and assert viewer captures observed input
        await post({ type: 'runFlow', flowId: 'viewer_flow' });

        let execSnap = (await snapshot()).execution;
        const deadline = Date.now() + 15000;
        while ((!execSnap || execSnap.status === 'running' || execSnap.status === 'idle') && Date.now() < deadline) {
            await new Promise(r => setTimeout(r, 200));
            execSnap = (await snapshot()).execution;
        }

        assert.ok(execSnap, 'execution snapshot exists');
        assert.equal(execSnap.status, 'completed');

        const viewerObs = execSnap.observations.find(o => o.instanceId === viewerInst.id);
        assert.ok(viewerObs, 'viewer has observation');
        assert.equal(viewerObs.status, 'executed');
        assert.equal(viewerObs.inputs.in?.repr, '75');

        // 5. Capture case from observed viewer
        await act({ kind: 'captureCase', flow: 'viewer_flow', output: 75 });
        const captureMsgs = await messages();
        assert.ok(captureMsgs.some(m => m.ok === true && (m.message ?? '').includes('Captured case')));

        const updatedFlow = JSON.parse(new TextDecoder().decode(await vscode.workspace.fs.readFile(flowUri)));
        assert.ok(Array.isArray(updatedFlow.cases) || Array.isArray(updatedFlow.extra?.cases), 'captured cases array exists in flow');

        // 6. Unpin viewer
        await act({ kind: 'deleteItems', flow: 'viewer_flow', ids: [viewerInst.id] });
        const deleteMsgs = await messages();
        assert.ok(deleteMsgs.some(m => m.ok === true));

        const cleanedFlow = JSON.parse(new TextDecoder().decode(await vscode.workspace.fs.readFile(flowUri)));
        assert.ok(!cleanedFlow.instances.some((i: any) => i.id === viewerInst.id), 'viewer instance removed');
        assert.ok(!cleanedFlow.wires.some((w: any) => w.to === `${viewerInst.id}.in`), 'viewer wire removed');
    });

    test('cases as guardrails: running guardrails for shared nodes and rejecting breaking edits (S-602)', async () => {
        await open();

        // 1. Create a flow with clamp and a test case
        const guardrailFlowUri = uri('slate', 'flows', 'clamp_guardrail_flow.json');
        await vscode.workspace.fs.writeFile(guardrailFlowUri, encode({
            slate: 3,
            name: 'clamp_guardrail_flow',
            inputs: [],
            outputs: [{ id: 'out:val', name: 'val', annotation: 'int' }],
            instances: [
                { id: 'v_val', kind: 'value', value: '50' },
                { id: 'v_lo', kind: 'value', value: '10' },
                { id: 'v_hi', kind: 'value', value: '90' },
                { id: 'inst_clamp', node: 'clamp' },
            ],
            wires: [
                { from: 'v_val.out', to: 'inst_clamp.in:value' },
                { from: 'v_lo.out', to: 'inst_clamp.in:lower' },
                { from: 'v_hi.out', to: 'inst_clamp.in:upper' },
                { from: 'inst_clamp.out', to: 'output:val' },
            ],
            cases: [
                { id: 'c_clamp_pos', description: 'clamps 50 between 10 and 90 to 50', inputs: {}, expected: 50 },
            ],
            extra: {},
        }));

        // 2. Add a structured test case to clamp node file
        const clampUri = uri('slate', 'nodes', 'clamp.json');
        const clampData = JSON.parse(new TextDecoder().decode(await vscode.workspace.fs.readFile(clampUri)));
        clampData.cases = [
            { id: 'c_unit', description: 'clamp above max', inputs: { value: 120, lower: 0, upper: 100 }, expected: 100 },
        ];
        await vscode.workspace.fs.writeFile(clampUri, encode(clampData));

        await act({ kind: 'refreshIndex' });
        await eventually(async () => Boolean((await snapshot())?.flows?.some(f => f.id === 'clamp_guardrail_flow')), 'flow indexed');
        await messages();

        // 3. Run guardrails for clamp
        await act({ kind: 'runGuardrails', targetNodeId: 'clamp' });
        const guardrailMsgs = await messages();
        assert.ok(guardrailMsgs.some(m => m.ok === true && (m.message ?? '').includes('Guardrails passed')));

        const snap = await snapshot();
        assert.ok(snap.guardrails?.clamp, 'guardrails report present in snapshot');
        assert.equal(snap.guardrails?.clamp?.passed, true);
        assert.ok(snap.guardrails?.clamp?.affectedFlows.some(f => f.flowId === 'clamp_guardrail_flow'));

        // 4. Attempt a breaking edit: returning -999 breaks the flow case (which expects 50)
        const clampDoc = snap.documents.find(d => d.path === 'slate/nodes/clamp.json')!;
        const baseHash = clampDoc.sourceHash;
        const badCode = 'def clamp(value: int, lower: int, upper: int) -> int:\n    return -999\n';

        await act({ kind: 'setNodeCode', target: 'clamp', code: badCode, baseHash });
        const badEditMsgs = await messages();
        assert.ok(badEditMsgs.some(m => m.ok === false && (m.message ?? '').includes('Guardrail failure')), 'bad edit was rejected by guardrails');

        // 5. Verify clamp on disk still has the original valid code
        const diskClamp = await read(...nodePath('clamp'));
        assert.ok(!diskClamp.code.join('\n').includes('-999'), 'clamp code was not replaced on disk');
    });

    test('live mode: requires side-effect consent, reruns on semantic edits, ignores layout, and stops on disable (S-603)', async () => {
        // 1. Create a flow with value nodes and clamp node
        const liveFlowUri = uri('slate', 'flows', 'live_demo_flow.json');
        await vscode.workspace.fs.writeFile(liveFlowUri, encode({
            slate: 3,
            name: 'live_demo_flow',
            inputs: [],
            outputs: [{ id: 'out:res', name: 'res', annotation: 'int' }],
            instances: [
                { id: 'v_val', kind: 'value', value: '40' },
                { id: 'v_lo', kind: 'value', value: '0' },
                { id: 'v_hi', kind: 'value', value: '100' },
                { id: 'inst_clamp', node: 'clamp' },
            ],
            wires: [
                { from: 'v_val.out', to: 'inst_clamp.in:value' },
                { from: 'v_lo.out', to: 'inst_clamp.in:lower' },
                { from: 'v_hi.out', to: 'inst_clamp.in:upper' },
                { from: 'inst_clamp.out', to: 'output:res' },
            ],
            extra: {},
        }));

        await act({ kind: 'refreshIndex' });
        await eventually(async () => Boolean((await snapshot())?.flows?.some(f => f.id === 'live_demo_flow')), 'flow indexed');
        await messages();

        // 2. Attempt enabling Live mode without consent -> rejected
        await post({ type: 'setLiveMode', enabled: true, consented: false, flowId: 'live_demo_flow' });
        const rejectMsgs = await messages();
        assert.ok(rejectMsgs.some(m => m.ok === false && (m.message ?? '').includes('explicit side-effect consent')));
        let snap = await snapshot();
        assert.equal(snap.liveMode?.enabled, false);

        // 3. Enable Live mode with explicit consent -> succeeds and starts initial run
        await post({ type: 'setLiveMode', enabled: true, consented: true, flowId: 'live_demo_flow' });
        const enableMsgs = await messages();
        assert.ok(enableMsgs.some(m => m.ok === true && (m.message ?? '').includes('Live mode enabled')));
        snap = await snapshot();
        assert.equal(snap.liveMode?.enabled, true);
        assert.equal(snap.liveMode?.consented, true);
        assert.equal(snap.liveMode?.flowId, 'live_demo_flow');

        // Wait for the initial run to complete
        await eventually(async () => {
            const current = await snapshot();
            return current.execution?.status === 'completed' && current.execution.valuesByUse['::inst_clamp::out']?.repr === '40';
        }, 'initial live run completed with 40');

        // 4. Moving a node (layout) does NOT trigger a rerun
        await post({ type: 'layout', scope: 'live_demo_flow', positions: { v_val: { x: 99, y: 88 } } });
        // Small delay to ensure no rerun was triggered
        await new Promise(r => setTimeout(r, 400));
        snap = await snapshot();
        assert.equal(snap.execution?.status, 'completed');
        assert.equal(snap.execution?.valuesByUse['::inst_clamp::out']?.repr, '40');

        // 5. Changing value (semantic edit) DOES trigger a live rerun
        await act({ kind: 'setValue', flow: 'live_demo_flow', id: 'v_val', value: '80' });
        await eventually(async () => {
            const current = await snapshot();
            return current.execution?.status === 'completed' && current.execution.valuesByUse['::inst_clamp::out']?.repr === '80';
        }, 'live rerun executed after value edit and observed 80');

        // 6. Disable Live mode
        await post({ type: 'setLiveMode', enabled: false });
        const disableMsgs = await messages();
        assert.ok(disableMsgs.some(m => m.ok === true && (m.message ?? '').includes('Live mode disabled')));
        snap = await snapshot();
        assert.equal(snap.liveMode?.enabled, false);
        assert.equal(snap.liveMode?.consented, true); // Consent is remembered
    });

    test('occurrence-aware micro packets: isolates flow neighbors and previews prompt (S-700)', async () => {
        // 1. Create two flows sharing the 'clamp' node definition
        // Flow 1: 'flow_one' has clamp instance wired to normalize instance
        const flowOneUri = uri('slate', 'flows', 'flow_one.json');
        await vscode.workspace.fs.writeFile(flowOneUri, encode({
            slate: 3,
            name: 'flow_one',
            inputs: [{ name: 'v', annotation: 'int' }],
            outputs: [{ name: 'res', annotation: 'int' }],
            instances: [
                { id: 'inst_c1', node: 'clamp' },
                { id: 'inst_n1', node: 'normalize' },
            ],
            wires: [
                { from: 'input:v', to: 'inst_c1.in:value' },
                { from: 'inst_c1.out', to: 'inst_n1.in:score' },
                { from: 'inst_n1.out', to: 'output:res' },
            ],
            extra: {},
        }));

        // Flow 2: 'flow_two' has clamp instance wired to a second node without normalize
        const flowTwoUri = uri('slate', 'flows', 'flow_two.json');
        await vscode.workspace.fs.writeFile(flowTwoUri, encode({
            slate: 3,
            name: 'flow_two',
            inputs: [{ name: 'v2', annotation: 'int' }],
            outputs: [{ name: 'res2', annotation: 'int' }],
            instances: [
                { id: 'inst_c2', node: 'clamp' },
            ],
            wires: [
                { from: 'input:v2', to: 'inst_c2.in:value' },
                { from: 'inst_c2.out', to: 'output:res2' },
            ],
            extra: {},
        }));

        await act({ kind: 'refreshIndex' });
        await eventually(async () => {
            const snap = await snapshot();
            return Boolean(snap?.flows?.some(f => f.id === 'flow_one') && snap?.flows?.some(f => f.id === 'flow_two'));
        }, 'flows indexed');
        await messages();

        // 2. Request packetPreview for clamp with occurrence in flow_one
        await post({
            type: 'packetPreview',
            unitId: 'clamp',
            occurrence: { flowId: 'flow_one', instanceId: 'inst_c1' },
        });

        let msgs = await messages();
        let previewMsg = msgs.find(m => m.type === 'packetPreview' && m.unitId === 'clamp') as any;
        assert.ok(previewMsg?.packet, 'received packet preview for flow_one occurrence');
        assert.deepEqual(previewMsg.packet.occurrence, { flowId: 'flow_one', instanceId: 'inst_c1' });
        assert.ok(Array.isArray(previewMsg.packet.neighbors), 'neighbors array populated');
        assert.ok(previewMsg.packet.neighbors.some((n: any) => n.id === 'normalize'), 'includes normalize neighbor');
        assert.ok(typeof previewMsg.packet.prompt === 'string', 'prompt is provided in preview');
        assert.ok(previewMsg.packet.prompt.includes('Dependency: normalize'), 'prompt contains normalize signature');

        // 3. Request packetPreview for clamp with occurrence in flow_two
        await post({
            type: 'packetPreview',
            unitId: 'clamp',
            occurrence: { flowId: 'flow_two', instanceId: 'inst_c2' },
        });

        msgs = await messages();
        previewMsg = msgs.find(m => m.type === 'packetPreview' && m.unitId === 'clamp') as any;
        assert.ok(previewMsg?.packet, 'received packet preview for flow_two occurrence');
        assert.deepEqual(previewMsg.packet.occurrence, { flowId: 'flow_two', instanceId: 'inst_c2' });
        assert.equal(previewMsg.packet.neighbors?.length ?? 0, 0, 'flow_two has no neighbor node instances for clamp');
        assert.ok(!previewMsg.packet.prompt.includes('Dependency: normalize'), 'flow_two prompt does not leak normalize from flow_one');

        try { await vscode.workspace.fs.delete(flowOneUri); } catch {}
        try { await vscode.workspace.fs.delete(flowTwoUri); } catch {}
    });

    test('S-701: createStub action, local LLM health check/config, scratch candidate verification, and accept edited candidate', async () => {
        // 1. Local LLM health check and config
        await post({ type: 'checkLlamaHealth' });
        let msgs = await messages();
        let healthMsg = msgs.find(m => m.type === 'llamaHealth') as any;
        assert.ok(healthMsg?.status, 'broadcasted llamaHealth status');
        assert.equal(healthMsg.status.ok, true, 'local server is healthy');
        assert.ok(healthMsg.status.models?.includes('test-model'), 'lists test-model');

        // Configure LLM
        const port = (server.address() as { port: number }).port;
        await post({ type: 'setLlamaConfig', endpoint: `http://127.0.0.1:${port}`, model: 'test-model-v2' });
        msgs = await messages();
        healthMsg = msgs.filter(m => m.type === 'llamaHealth').pop() as any;
        assert.ok(healthMsg?.status, 'broadcasted llamaHealth after setLlamaConfig');
        assert.equal(healthMsg.status.model, 'test-model-v2');

        // 2. createStub action on root canvas with wiring
        await act({
            kind: 'createStub',
            name: 'calc_stub',
            signature: 'def calc_stub(x: int) -> int',
            intent: 'Calculate atomic stub',
            x: 45,
            y: 55,
            connectTo: 'normalize.in:score',
        });

        // Verify node file created
        const stubNode = await read(...nodePath('calc_stub'));
        assert.equal(stubNode.name, 'calc_stub');
        assert.equal(stubNode.intent, 'Calculate atomic stub');
        assert.deepEqual(stubNode.code, ['def calc_stub(x: int) -> int:', '    raise NotImplementedError']);

        // Verify instance placed in main.json and wired
        const mainFlow = await read('slate', 'flows', 'main.json');
        const stubInstance = mainFlow.instances.find((i: any) => i.node === 'calc_stub');
        assert.ok(stubInstance, 'stub instance added to main.json');
        const layout = await read('slate', 'layout.json');
        assert.deepEqual(layout.positions[stubInstance.id], { x: 45, y: 55 });
        assert.ok(mainFlow.wires.some((w: any) => w.from === `${stubInstance.id}.out` && w.to === 'ref_normalize.in:score'), 'wire connected to normalize');

        // 3. Generate proposal on clamp
        serverResponseContent = 'def clamp(value: int, lower: int, upper: int) -> int:\n    return min(max(value, lower), upper)';
        await messages();
        await post({ type: 'generate', unitId: 'clamp' });
        msgs = await messages();
        const ready = msgs.find(m => m.type === 'proposalReady');
        assert.ok(ready?.proposal, 'proposal ready for clamp');
        const propId = ready.proposal.id;

        // 4. verifyCandidate with scratch overlay
        await post({
            type: 'verifyCandidate',
            proposalId: propId,
            candidate: serverResponseContent,
        });
        msgs = await messages();
        const verifMsg = msgs.find(m => m.type === 'candidateVerification') as any;
        assert.ok(verifMsg, 'received candidateVerification message');
        assert.equal(verifMsg.proposalId, propId);
        assert.equal(verifMsg.passed, true);

        // 5. acceptProposal with edited candidate
        const edited = 'def clamp(value: int, lower: int, upper: int) -> int:\n    if lower > upper: raise ValueError("lower > upper")\n    return min(max(value, lower), upper)';
        await post({
            type: 'acceptProposal',
            proposalId: propId,
            editedCandidate: edited,
        });
        msgs = await messages();
        assert.ok(msgs.some(m => m.type === 'proposalAccepted'), 'proposalAccepted message received');

        // Verify edited candidate was written to disk
        const savedClamp = await read(...nodePath('clamp'));
        assert.ok(savedClamp.code.some((l: string) => l.includes('raise ValueError')), 'edited candidate saved to disk');

        // Undo accepted edit
        await post({ type: 'undoAccepted' });
        const codeDocument = await vscode.workspace.openTextDocument(uri('slate', 'nodes', 'clamp.py'));
        await eventually(async () => !codeDocument.getText().includes('raise ValueError'), 'undo restored clamp');
        await act({ kind: 'saveWorkspace' });
        const revertedClamp = await read(...nodePath('clamp'));
        assert.ok(!revertedClamp.code.some((l: string) => l.includes('raise ValueError')), 'undo successfully reverted edited candidate');
    });

    test('guards project LLM credentials against passive ready disclosure (#1) and forges/verifies/accepts TS nodes via Canvas Forge (#10)', async () => {
        // #1: Start local capture server checking Authorization headers received
        const capturedAuth: Array<string | undefined> = [];
        const guardServer = http.createServer((req, res) => {
            capturedAuth.push(req.headers.authorization);
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ data: [{ id: 'guard-model' }] }));
        });
        await new Promise<void>(resolve => guardServer.listen(0, '127.0.0.1', resolve));
        const guardPort = (guardServer.address() as { port: number }).port;
        const guardUrl = `http://127.0.0.1:${guardPort}`;
        const prevGuardEnv = process.env.SLATE_TEST_GUARD_KEY;
        process.env.SLATE_TEST_GUARD_KEY = 'guard-secret-token';

        try {
            const origConfig = await read('slate', 'slate.json');
            await vscode.workspace.fs.writeFile(
                uri('slate', 'slate.json'),
                encode({
                    ...origConfig,
                    llm: { endpoint: guardUrl, model: 'guard-model', apiKeyEnv: 'SLATE_TEST_GUARD_KEY' },
                }),
            );
            await act({ kind: 'refreshIndex' });
            await messages();

            // Passive `ready` check must NOT contact guardServer or send credentials without explicit consent
            const seenHealth: any[] = [];
            await post({ type: 'ready' });
            await eventually(async () => {
                for (const m of await messages()) {
                    if (m.type === 'llamaHealth') seenHealth.push((m as any).status);
                }
                return seenHealth.length > 0;
            }, 'passive ready llamaHealth broadcast');
            assert.equal(seenHealth.at(-1).ok, false);
            assert.match(seenHealth.at(-1).statusText, /approval/i);
            assert.equal(capturedAuth.length, 0, 'passive ready check must never send credentials to project endpoint');

            // Interactive checkLlamaHealth declined -> still blocks credentials
            replaceMethod(vscode.window, 'showWarningMessage', async () => undefined);
            await messages();
            await post({ type: 'checkLlamaHealth' });
            const declinedHealthMsgs = (await messages()).filter(m => m.type === 'llamaHealth') as any[];
            const declinedMsg = declinedHealthMsgs.at(-1);
            assert.equal(declinedMsg?.status?.ok, false, JSON.stringify(declinedHealthMsgs));
            assert.equal(capturedAuth.length, 0, 'declining modal must not send credentials');

            // Interactive checkLlamaHealth allowed -> sends Bearer header once approved
            let modalShown = false;
            replaceMethod(vscode.window, 'showWarningMessage', async (_msg: string, opts: { modal?: boolean }, btn: string) => {
                modalShown = opts?.modal === true && btn === 'Allow';
                return 'Allow';
            });
            await messages();
            await post({ type: 'checkLlamaHealth' });
            const allowedHealthMsgs = (await messages()).filter(m => m.type === 'llamaHealth') as any[];
            const allowedMsg = allowedHealthMsgs.at(-1);
            assert.ok(modalShown, 'explicit modal confirmation dialog was shown');
            assert.equal(allowedMsg?.status?.ok, true, JSON.stringify(allowedHealthMsgs));
            assert.equal(capturedAuth[0], 'Bearer guard-secret-token');

            // Restore python-project slate.json without project llm so remaining assertions use suite server
            await vscode.workspace.fs.writeFile(uri('slate', 'slate.json'), encode(origConfig));
            await act({ kind: 'refreshIndex' });

            // #10: Canvas Forge TS generation, strict tsc + Node verification, and acceptProposal on TS node
            const tsStubNode = {
                slate: 3,
                name: 'scale_ts',
                language: 'typescript',
                intent: 'Double input number',
                contract: 'Returns x * 2',
                context: [],
                locked: false,
                describedBy: 'human',
                cases: [{ id: 'c1', inputs: { x: 3 }, expected: 6 }],
                code: ['export function scale_ts(x: number): number {', '    throw new Error("Not implemented");', '}'],
            };
            await vscode.workspace.fs.writeFile(uri(...nodePath('scale_ts')), encode(tsStubNode));
            await act({ kind: 'refreshIndex' });
            await messages();
            requests.length = 0;

            const tsReply = [
                '### Implementation',
                '```ts',
                'export function scale_ts(x: number): number {',
                '    return x * 2;',
                '}',
                '```',
                '',
                '### Unit Check',
                '```ts',
                "test('scale_ts', () => {",
                '    expect(scale_ts(3)).toBe(6);',
                '});',
                '```',
            ].join('\n');
            serverResponseContent = tsReply;

            await post({ type: 'generate', unitId: 'scale_ts' });
            const genMsgs = await messages();
            const tsReady = genMsgs.find(m => m.type === 'proposalReady');
            assert.ok(tsReady?.proposal, JSON.stringify(genMsgs));
            assert.ok(requests.some(r => r.includes('TypeScript')), 'TS forge prompt mentions TypeScript');

            const propId = tsReady!.proposal!.id;
            await post({ type: 'verifyCandidate', proposalId: propId, candidate: tsReady!.proposal!.candidate });
            const verifyMsgs = await messages();
            const verif = verifyMsgs.find(m => m.type === 'candidateVerification') as any;
            assert.equal(verif?.passed, true, JSON.stringify(verifyMsgs));

            await post({ type: 'acceptProposal', proposalId: propId });
            const acceptMsgs = await messages();
            assert.ok(acceptMsgs.some(m => m.type === 'proposalAccepted' && m.unitId === 'scale_ts'), JSON.stringify(acceptMsgs));

            const savedTs = await read(...nodePath('scale_ts'));
            assert.ok(savedTs.code.some((l: string) => l.includes('return x * 2;')));
            assert.ok(Array.isArray(savedTs.check) && savedTs.check.some((l: string) => l.includes("test('scale_ts'")));
        } finally {
            if (prevGuardEnv === undefined) delete process.env.SLATE_TEST_GUARD_KEY;
            else process.env.SLATE_TEST_GUARD_KEY = prevGuardEnv;
            await new Promise<void>(resolve => guardServer.close(() => resolve()));
        }
    });

    test('authenticates live bridge /focus requests from user-private storage and rejects deleteFlow traversal before confirmation (P0-2, P0-7)', async () => {
        // Bridge record must never live inside <workspace>/.slate/live_bridge.json
        assert.equal(fs.existsSync(path.join(root.fsPath, '.slate', 'live_bridge.json')), false);

        await eventually(
            async () => (await readValidatedLiveBridgeRecord(root.fsPath)) !== null,
            'validated live bridge record available',
        );
        const activeBridge = await readValidatedLiveBridgeRecord(root.fsPath);
        if (!activeBridge) throw new Error('Expected validated live bridge record');
        assert.equal(fs.existsSync(path.join(root.fsPath, '.slate', 'live_bridge.json')), false);

        const sendFocus = (headers: Record<string, string>, payload: unknown) => new Promise<{ status: number; body: string }>((resolve, reject) => {
            const rawBody = JSON.stringify(payload);
            const req = http.request({
                hostname: '127.0.0.1',
                port: activeBridge.port,
                path: '/focus',
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    'content-length': Buffer.byteLength(rawBody).toString(),
                    ...headers,
                },
            }, res => {
                let text = '';
                res.on('data', chunk => { text += chunk; });
                res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
            });
            req.on('error', reject);
            req.write(rawBody);
            req.end();
        });

        // Disallowed Origin header -> 403
        const originResp = await sendFocus({
            host: `127.0.0.1:${activeBridge.port}`,
            origin: 'http://evil.example',
            [LIVE_BRIDGE_TOKEN_HEADER]: activeBridge.token,
        }, { query: 'clamp' });
        assert.equal(originResp.status, 403);

        // Missing or wrong token -> 401
        const missingTokResp = await sendFocus({
            host: `127.0.0.1:${activeBridge.port}`,
        }, { query: 'clamp' });
        assert.equal(missingTokResp.status, 401);

        const badTokResp = await sendFocus({
            host: `127.0.0.1:${activeBridge.port}`,
            [LIVE_BRIDGE_TOKEN_HEADER]: '0'.repeat(64),
        }, { query: 'clamp' });
        assert.equal(badTokResp.status, 401);

        // Valid Host + valid token + JSON payload -> 200
        const okResp = await sendFocus({
            host: `127.0.0.1:${activeBridge.port}`,
            [LIVE_BRIDGE_TOKEN_HEADER]: activeBridge.token,
        }, { nodeId: 'clamp', zoom: 1.25 });
        assert.equal(okResp.status, 200);
        assert.equal(JSON.parse(okResp.body).ok, true);

        // deleteFlow with traversal ID must fail before showing confirmation dialog (P0-7)
        let warnDialogCalls = 0;
        replaceMethod(vscode.window, 'showWarningMessage', async () => {
            warnDialogCalls += 1;
            return undefined;
        });
        await messages();
        await act({ kind: 'deleteFlow', id: '../evil_flow' });
        const delMsgs = await messages();
        assert.equal(warnDialogCalls, 0, 'deleteFlow must reject traversal before confirmation dialog');
        assert.ok(delMsgs.some(m => m.type === 'commandResult' && m.ok === false && /Path traversal rejected/i.test(m.message ?? '')), JSON.stringify(delMsgs));
    });

    test('guards verifyNode concurrent edits/cancellation, serializes describe writes, and syncs external layout without live rerun (P0-10)', async () => {
        const slowNode = {
            slate: 3,
            name: 'slow_verif',
            intent: 'Slow check for race test',
            contract: 'Returns x + 1',
            context: [],
            examples: [],
            locked: false,
            describedBy: 'human',
            imports: [],
            uses: [],
            code: ['def slow_verif(x: int) -> int:', '    return x + 1'],
            check: [
                'import time',
                'def test_slow_verif():',
                '    time.sleep(0.4)',
                '    assert slow_verif(2) == 3',
            ],
        };
        await vscode.workspace.fs.writeFile(uri(...nodePath('slow_verif')), encode(slowNode));
        await act({ kind: 'refreshIndex' });
        await eventually(async () => (await snapshot()).documents.some(d => d.units[0]?.id === 'slow_verif'), 'slow_verif indexed');
        await messages();

        // 1. Concurrent edit during verifyNode: verification must mark stale and never clobber newer edit
        const verifInFlight = post({ type: 'verifyNode', nodeId: 'slow_verif' });
        await eventually(async () => {
            const msgs = await messages();
            return msgs.some(m => m.type === 'verificationStatus' && (m as any).result?.nodeId === 'slow_verif' && (m as any).result?.state === 'running');
        }, 'slow_verif verification entered running state');

        const doc = await editBuffer('slow_verif', item => {
            item.intent = 'Concurrent user edit';
            item.code = ['def slow_verif(x: int) -> int:', '    return x + 10'];
        });
        assert.ok(await doc.save(), 'saved concurrent slow_verif edit');
        await verifInFlight;

        const diskAfterDrift = await read(...nodePath('slow_verif'));
        assert.equal(diskAfterDrift.intent, 'Concurrent user edit');
        assert.deepEqual(diskAfterDrift.code, ['def slow_verif(x: int) -> int:', '    return x + 10']);
        assert.equal(diskAfterDrift.verification?.state, 'stale', 'drifted verifyNode result must be marked stale');

        // Changing a check or dependency with identical target code invalidates the result.
        const dependency = { ...slowNode, name: 'drift_dep', code: ['def drift_dep() -> int:', '    return 1'] };
        await vscode.workspace.fs.writeFile(uri(...nodePath('drift_dep')), encode(dependency));
        const withDependency = await editBuffer('slow_verif', item => { item.context = ['drift_dep']; });
        await withDependency.save();
        for (const editedId of ['slow_verif', 'drift_dep']) {
            await messages();
            const run = post({ type: 'verifyNode', nodeId: 'slow_verif' });
            await eventually(async () => (await messages()).some(m => m.type === 'verificationStatus'
                && (m as any).result?.state === 'running'), 'verification captured its inputs');
            const edited = await editBuffer(editedId, item => {
                if (editedId === 'slow_verif') item.cases = [{ inputs: [2], expected: 12 }];
                else item.code = ['def drift_dep() -> int:', '    return 2'];
            });
            assert.ok(await edited.save());
            await run;
            assert.equal((await read(...nodePath('slow_verif'))).verification?.state, 'stale', editedId);
        }

        // 2. Cancelling in-flight verifyNode restores prior state cleanly without clobbering source
        await messages();
        const cancelRun = post({ type: 'verifyNode', nodeId: 'slow_verif' });
        await eventually(async () => {
            const msgs = await messages();
            return msgs.some(m => m.type === 'verificationStatus' && (m as any).result?.nodeId === 'slow_verif' && (m as any).result?.state === 'running');
        }, 'second slow_verif verification started');
        await post({ type: 'cancelVerification', nodeId: 'slow_verif' });
        await cancelRun;

        const diskAfterCancel = await read(...nodePath('slow_verif'));
        assert.equal(diskAfterCancel.intent, 'Concurrent user edit');
        assert.equal(diskAfterCancel.verification?.state, 'stale');

        // 3. describeNodes queues LLM summary write cleanly without losing fields
        const undesc = {
            slate: 3,
            name: 'undesc_node',
            intent: '',
            contract: '',
            context: [],
            examples: [],
            locked: false,
            imports: [],
            uses: [],
            code: ['def undesc_node(x: int) -> int:', '    return x'],
        };
        await vscode.workspace.fs.writeFile(uri(...nodePath('undesc_node')), encode(undesc));
        await act({ kind: 'refreshIndex' });
        await eventually(async () => (await snapshot()).documents.some(d => d.units[0]?.id === 'undesc_node'), 'undesc_node indexed');

        serverResponseDelayMs = 150;
        serverResponseContent = 'intent: Return x unchanged\ncontract: Returns integer x unchanged';
        await messages();
        await act({ kind: 'describeNodes' });
        await eventually(async () => {
            const disk = await read(...nodePath('undesc_node'));
            return disk.intent === 'Return x unchanged' && disk.describedBy === 'llama';
        }, 'describeNodes persisted intent via queued write');
        serverResponseDelayMs = 0;

        // 4. External layout.json update refreshes snapshot notes without triggering live rerun and preserves notes across canvas moves
        await vscode.workspace.fs.writeFile(uri('slate', 'flows', 'main.json'), encode({
            slate: 3,
            name: 'main',
            inputs: [],
            outputs: [],
            instances: [],
            wires: [],
        }));
        await act({ kind: 'refreshIndex' });
        // Let the file watcher for main.json settle before enabling live mode
        await new Promise(resolve => setTimeout(resolve, 400));
        await post({ type: 'setLiveMode', enabled: true, consented: true, flowId: 'main' });
        await eventually(async () => Boolean((await snapshot()).liveMode?.enabled), 'liveMode enabled');
        // Wait until the initial live run finishes (not just status: 'running') before draining messages
        await eventually(async () => {
            const msgs = await messages();
            return msgs.some(m => m.type === 'executionStatus' && (m as any).execution?.status !== 'running');
        }, 'initial live execution settled');
        await new Promise(resolve => setTimeout(resolve, 150));
        await messages();

        await vscode.workspace.fs.writeFile(uri('slate', 'layout.json'), encode({
            positions: { clamp: { x: 25, y: 35 } },
            notes: [{ id: 'ext-note', title: 'External', body: 'Written from disk', attachedTo: null }],
        }));
        await eventually(async () => ((await snapshot()).notes ?? []).some(n => n.id === 'ext-note'), 'external layout note reflected in snapshot');
        await new Promise(resolve => setTimeout(resolve, 450));
        const idleMsgs = await messages();
        assert.equal(idleMsgs.some(m => m.type === 'executionStatus'), false, 'external layout change must not trigger live rerun');

        // Atomic rename replacement (as performed by MCP/CLI writeFileAtomic) must also sync without triggering live rerun
        const atomicLayoutTmp = path.join(root.fsPath, 'slate', `.layout.json.${process.pid}.tmp`);
        const atomicLayoutDst = path.join(root.fsPath, 'slate', 'layout.json');
        await fs.promises.writeFile(atomicLayoutTmp, encode({
            positions: { clamp: { x: 25, y: 35 } },
            notes: [
                { id: 'ext-note', title: 'External', body: 'Written from disk', attachedTo: null },
                { id: 'ext-note-atomic', title: 'Atomic', body: 'Replaced via rename', attachedTo: null },
            ],
        }));
        await fs.promises.rename(atomicLayoutTmp, atomicLayoutDst);
        await eventually(async () => ((await snapshot()).notes ?? []).some(n => n.id === 'ext-note-atomic'), 'atomic rename layout note reflected in snapshot');
        await new Promise(resolve => setTimeout(resolve, 450));
        const atomicIdleMsgs = await messages();
        assert.equal(atomicIdleMsgs.some(m => m.type === 'executionStatus'), false, 'atomic layout rename must not trigger live rerun');

        await post({ type: 'layout', positions: { clamp: { x: 420, y: 210 } } });
        await eventually(async () => {
            const diskLayout = await read('slate', 'layout.json');
            return diskLayout.positions?.clamp?.x === 420
                && diskLayout.notes?.some((n: any) => n.id === 'ext-note')
                && diskLayout.notes?.some((n: any) => n.id === 'ext-note-atomic');
        }, 'canvas layout write preserved external note alongside new position');

        await post({ type: 'setLiveMode', enabled: false });
    });

    test('concurrent multi-unit generate requests and panel batchForge persist independent proposals and stubs', async () => {
        await open();
        const cfg = vscode.workspace.getConfiguration('slate.llama');
        const prevConcurrency = cfg.inspect<number>('concurrency')?.globalValue;
        const listeners = server.listeners('request') as Array<(...args: any[]) => void>;
        const stubNode = {
            slate: 3,
            name: 'batch_stub',
            intent: 'Add one to input',
            contract: 'Returns x + 1',
            context: [],
            cases: [{ name: 'c1', input: { x: 4 }, expected: 5 }],
            examples: [],
            describedBy: 'human',
            locked: false,
            imports: [],
            uses: [],
            code: ['def batch_stub(x: int) -> int:', '    raise NotImplementedError'],
        };

        try {
            await cfg.update('concurrency', 2, vscode.ConfigurationTarget.Global);

            let inFlight = 0;
            let maxInFlight = 0;
            let releasePair!: () => void;
            let pairArrived = false;
            const heldPair = new Promise<void>(resolve => { releasePair = resolve; });

            server.removeAllListeners('request');
            server.on('request', (req, res) => {
                if (req.method === 'GET') {
                    res.writeHead(200, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({ data: [{ id: 'test-model' }] }));
                    return;
                }
                let raw = '';
                req.on('data', chunk => { raw += String(chunk); });
                req.on('end', () => {
                    const parsed = JSON.parse(raw);
                    const userPrompt = String(parsed.messages?.[1]?.content ?? '');

                    if (userPrompt.includes('batch_stub')) {
                        const reply = [
                            '### Implementation',
                            '```python',
                            'def batch_stub(x: int) -> int:',
                            '    return x + 1',
                            '```',
                            '',
                            '### Unit Check',
                            '```python',
                            'def test_batch_stub():',
                            '    assert batch_stub(4) == 5',
                            '```',
                        ].join('\n');
                        res.writeHead(200, { 'content-type': 'text/event-stream' });
                        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n`);
                        res.end('data: [DONE]\n\n');
                        return;
                    }

                    inFlight += 1;
                    maxInFlight = Math.max(maxInFlight, inFlight);
                    if (inFlight === 2) {
                        pairArrived = true;
                    }
                    void heldPair.then(() => {
                        inFlight -= 1;
                        const reply = userPrompt.includes('### Target stub: clamp')
                            ? 'def clamp(value: int, lower: int, upper: int) -> int:\n    return max(lower, min(upper, value))'
                            : candidate;
                        res.writeHead(200, { 'content-type': 'text/event-stream' });
                        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n`);
                        res.end('data: [DONE]\n\n');
                    });
                });
            });

            await messages();
            const req1 = post({ type: 'generate', unitId: 'normalize' });
            const req2 = post({ type: 'generate', unitId: 'clamp' });
            await eventually(async () => pairArrived, 'two distinct generation requests arrived concurrently');

            // Third request while at concurrency limit 2 is refused cleanly
            await post({ type: 'generate', unitId: 'clamp' });
            releasePair();
            await Promise.all([req1, req2]);

            const genMsgs = await messages();
            assert.equal(maxInFlight, 2);
            assert.ok(genMsgs.some(m => m.ok === false && m.message?.includes('already running')), JSON.stringify(genMsgs));
            assert.ok(genMsgs.some(m => m.type === 'proposalReady' && (m.proposal as any)?.unitId === 'normalize'), JSON.stringify(genMsgs));
            assert.ok(genMsgs.some(m => m.type === 'proposalReady' && (m.proposal as any)?.unitId === 'clamp'), JSON.stringify(genMsgs));

            // Also verify panel batchForge persists a forged stub to disk
            await vscode.workspace.fs.writeFile(uri(...nodePath('batch_stub')), encode(stubNode));
            await act({ kind: 'refreshIndex' });
            await messages();
            await post({ type: 'batchForge', nodeIds: ['batch_stub'] });
            const batchMsgs = await messages();
            assert.ok(batchMsgs.some(m => m.type === 'batchForgeState' && (m as any).state?.running === true));
            assert.ok(batchMsgs.some(m => m.type === 'batchForgeState' && (m as any).state?.running === false && (m as any).state?.forgedCount === 1));
            const forgedDisk = await read(...nodePath('batch_stub'));
            assert.ok(forgedDisk.code.join('\n').includes('return x + 1'));

            // Verify owned method on decorated/subclassed frame accepts with boundInputs: true and empty context
            const frameNode = {
                slate: 3,
                name: 'ChildBox',
                kind: 'class',
                intent: 'Box class',
                contract: 'Holds value',
                context: [],
                examples: [],
                describedBy: 'human',
                locked: false,
                imports: ['from dataclasses import dataclass'],
                uses: [],
                code: ['@dataclass', 'class ChildBox(object):', '    pass'],
            };
            const initNode = {
                slate: 3,
                name: '__init__',
                classOwner: 'ChildBox',
                intent: 'Init box',
                contract: 'Stores v',
                context: [],
                examples: [],
                describedBy: 'human',
                locked: false,
                imports: [],
                uses: [],
                code: ['def __init__(self, v: int) -> None:', '    self.v = v'],
            };
            const methodNode = {
                slate: 3,
                name: 'double_v',
                classOwner: 'ChildBox',
                intent: 'Return self.v * 2',
                contract: 'Returns int',
                context: [],
                cases: [{ name: 'd1', init: { v: 3 }, inputs: {}, expected: 6 }],
                examples: [],
                describedBy: 'human',
                locked: false,
                imports: [],
                uses: [],
                code: ['def double_v(self) -> int:', '    raise NotImplementedError'],
            };
            await vscode.workspace.fs.createDirectory(uri('slate', 'nodes', 'ChildBox'));
            await vscode.workspace.fs.writeFile(uri(...nodePath('ChildBox')), encode(frameNode));
            await vscode.workspace.fs.writeFile(uri(...nodePath('ChildBox/__init__')), encode(initNode));
            await vscode.workspace.fs.writeFile(uri(...nodePath('ChildBox/double_v')), encode(methodNode));
            await act({ kind: 'refreshIndex' });
            await messages();

            server.removeAllListeners('request');
            server.on('request', (req, res) => {
                if (req.method === 'GET') {
                    res.writeHead(200, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({ data: [{ id: 'test-model' }] }));
                    return;
                }
                req.on('data', () => {});
                req.on('end', () => {
                    const reply = [
                        '### Implementation',
                        '```python',
                        'def double_v(self) -> int:',
                        '    return self.v * 2',
                        '```',
                        '',
                        '### Unit Check',
                        '```python',
                        'def test_double_v():',
                        '    assert ChildBox(3).double_v() == 6',
                        '```',
                    ].join('\n');
                    res.writeHead(200, { 'content-type': 'text/event-stream' });
                    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n`);
                    res.end('data: [DONE]\n\n');
                });
            });

            await post({ type: 'generate', unitId: 'ChildBox/double_v', boundInputs: true });
            const methodGenMsgs = await messages();
            const methodProposal = methodGenMsgs.find(m => m.type === 'proposalReady') as any;
            assert.ok(methodProposal?.proposal?.id, JSON.stringify(methodGenMsgs));

            await post({ type: 'acceptProposal', proposalId: methodProposal.proposal.id });
            const methodAcceptMsgs = await messages();
            assert.ok(
                methodAcceptMsgs.some(m => m.type === 'proposalAccepted' && m.unitId === 'ChildBox/double_v'),
                JSON.stringify(methodAcceptMsgs),
            );
        } finally {
            server.removeAllListeners('request');
            for (const listener of listeners) server.on('request', listener);
            await cfg.update('concurrency', prevConcurrency, vscode.ConfigurationTarget.Global);
            try { await vscode.workspace.fs.delete(uri(...nodePath('batch_stub'))); } catch {}
            try { await vscode.workspace.fs.delete(uri('slate', 'nodes', 'ChildBox'), { recursive: true }); } catch {}
            try { await vscode.workspace.fs.delete(uri(...nodePath('ChildBox'))); } catch {}
        }
    });

    test('batchForge detects mid-job dirty-buffer edits as conflict without overwriting them', async function () {
        this.timeout(15000);
        await open();

        const stubNode = {
            slate: 3,
            name: 'conflict_stub',
            intent: 'Add one to input',
            contract: 'Returns x + 1',
            context: [],
            cases: [{ name: 'c1', input: { x: 4 }, expected: 5 }],
            examples: [],
            describedBy: 'human',
            locked: false,
            imports: [],
            uses: [],
            code: ['def conflict_stub(x: int) -> int:', '    raise NotImplementedError'],
        };
        const listeners = server.listeners('request') as Array<(...args: any[]) => void>;
        try {
            await vscode.workspace.fs.writeFile(uri(...nodePath('conflict_stub')), encode(stubNode));
            await act({ kind: 'refreshIndex' });
            await messages();

            let releaseReply!: () => void;
            let requestArrived = false;
            const heldReply = new Promise<void>(resolve => { releaseReply = resolve; });

            server.removeAllListeners('request');
            server.on('request', (req, res) => {
                if (req.method === 'GET') {
                    res.writeHead(200, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({ data: [{ id: 'test-model' }] }));
                    return;
                }
                req.on('data', () => {});
                req.on('end', () => {
                    requestArrived = true;
                    void heldReply.then(() => {
                        const reply = [
                            '### Implementation',
                            '```python',
                            'def conflict_stub(x: int) -> int:',
                            '    return x + 1',
                            '```',
                            '',
                            '### Unit Check',
                            '```python',
                            'def test_conflict_stub():',
                            '    assert conflict_stub(4) == 5',
                            '```',
                        ].join('\n');
                        res.writeHead(200, { 'content-type': 'text/event-stream' });
                        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n`);
                        res.end('data: [DONE]\n\n');
                    });
                });
            });

            const batchReq = post({ type: 'batchForge', nodeIds: ['conflict_stub'] });
            await eventually(async () => requestArrived, 'conflict_stub forge request reached server');

            // Edit the open buffer while forge is in flight
            const dirtyDoc = await editBuffer('conflict_stub', node => {
                node.code = ['def conflict_stub(x: int) -> int:', '    return x + 99'];
            });
            assert.equal(dirtyDoc.isDirty, true);

            releaseReply();
            await batchReq;

            const outMsgs = await messages();
            const stateMsg = outMsgs.find(m => m.type === 'batchForgeState' && (m as any).state?.running === false) as any;
            assert.ok(stateMsg?.state, JSON.stringify(outMsgs));
            assert.equal(stateMsg.state.forgedCount, 0);
            assert.equal(stateMsg.state.failedCount, 1);
            assert.ok(outMsgs.some(m => m.type === 'commandResult' && m.ok === false), JSON.stringify(outMsgs));
            const dirtyCodeDoc = await vscode.workspace.openTextDocument(uri('slate', 'nodes', 'conflict_stub.py'));
            assert.ok(dirtyCodeDoc.getText().includes('return x + 99'), 'dirty buffer must not be overwritten on merge conflict');
            const diskNode = await read(...nodePath('conflict_stub'));
            assert.ok(diskNode.code.join('\n').includes('raise NotImplementedError'), 'disk file must not be overwritten on dirty-buffer conflict');
        } finally {
            server.removeAllListeners('request');
            for (const listener of listeners) server.on('request', listener);
            await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
            try { await vscode.workspace.fs.delete(uri(...nodePath('conflict_stub'))); } catch {}
        }
    });

    test('overlay noteCreate, noteReply, noteStatus, and noteDelete validate targets and persist to layout.json', async () => {
        const originalConfig = await read('slate', 'slate.json');
        await vscode.workspace.fs.createDirectory(uri('vendor'));
        await vscode.workspace.fs.writeFile(
            uri('vendor', 'ann_lib.py'),
            new TextEncoder().encode('def helper(x: int) -> int:\n    return x + 1\n'),
        );
        await vscode.workspace.fs.writeFile(
            uri('slate', 'slate.json'),
            encode({ ...originalConfig, library: ['vendor/ann_lib.py'] }),
        );
        await vscode.workspace.fs.createDirectory(uri('slate', 'flows'));
        await vscode.workspace.fs.writeFile(uri('slate', 'flows', 'main.json'), encode({
            slate: 3,
            name: 'main',
            inputs: [],
            outputs: [],
            instances: [{ id: 'main_call', node: 'main_inst_target' }],
            wires: [],
        }));
        await vscode.workspace.fs.writeFile(uri('slate', 'flows', 'sub_body.json'), encode({
            slate: 3,
            name: 'sub_body',
            inputs: [{ name: 'x', annotation: 'int' }],
            outputs: [{ name: 'y', annotation: 'int' }],
            instances: [{ id: 'dup_step', kind: 'value', value: '1' }],
            wires: [],
        }));
        await vscode.workspace.fs.writeFile(uri('slate', 'flows', 'pipe.json'), encode({
            slate: 3,
            name: 'pipe',
            inputs: [{ name: 'scores', annotation: 'list[int]' }],
            outputs: [{ name: 'result', annotation: 'list[int]' }],
            instances: [
                { id: 'norm_step', node: 'normalize' },
                { id: 'dup_step', kind: 'value', value: '2' },
            ],
            wires: [],
            regions: [{ id: 'repeat_1', kind: 'repeat', bodyFlow: 'sub_body', maxIterations: 3 }],
        }));
        await act({ kind: 'refreshIndex' });

        const createdIds: string[] = [];
        try {
            // 1. Valid overlay annotations on unit, flow, flow-scoped instance, and flow-scoped region.
            await messages();
            await post({
                type: 'noteCreate',
                mode: 'overlay',
                attachedTo: 'normalize',
                body: 'Guard division by zero',
                tag: 'fix',
                requestId: 'pin-1',
            });
            let out = await messages();
            // The result echoes the webview's request id so it can tell its own pin's result from other commands'.
            assert.ok(out.some(m => m.type === 'commandResult' && m.ok === true && m.requestId === 'pin-1'), JSON.stringify(out));

            await post({
                type: 'noteCreate',
                mode: 'overlay',
                attachedTo: 'flow:pipe',
                body: 'Document pipe contract',
                tag: 'change',
            });
            out = await messages();
            assert.ok(out.some(m => m.type === 'commandResult' && m.ok === true), JSON.stringify(out));

            await post({
                type: 'noteCreate',
                mode: 'overlay',
                attachedTo: 'flow:pipe:norm_step',
                body: 'Verify instance wiring',
                tag: 'question',
            });
            out = await messages();
            assert.ok(out.some(m => m.type === 'commandResult' && m.ok === true), JSON.stringify(out));

            await post({
                type: 'noteCreate',
                mode: 'overlay',
                attachedTo: 'flow:pipe:repeat_1',
                body: 'Check loop iteration bound',
                tag: 'split',
            });
            out = await messages();
            assert.ok(out.some(m => m.type === 'commandResult' && m.ok === true), JSON.stringify(out));

            const afterCreates = await read('slate', 'layout.json');
            assert.equal(afterCreates.notes.length, 4);
            const unitNote = afterCreates.notes.find((n: any) => n.attachedTo === 'normalize');
            const flowNote = afterCreates.notes.find((n: any) => n.attachedTo === 'flow:pipe');
            const instNote = afterCreates.notes.find((n: any) => n.attachedTo === 'flow:pipe:norm_step');
            const regionNote = afterCreates.notes.find((n: any) => n.attachedTo === 'flow:pipe:repeat_1');
            assert.ok(unitNote && flowNote && instNote && regionNote);
            for (const [note, expectedTag] of [
                [unitNote, 'fix'],
                [flowNote, 'change'],
                [instNote, 'question'],
                [regionNote, 'split'],
            ] as const) {
                assert.equal(note.mode, 'overlay');
                assert.equal(note.author, 'human');
                assert.equal(note.status, 'open');
                assert.equal(note.tag, expectedTag);
                createdIds.push(note.id);
            }

            // 2. Cover remaining validAnnotationTarget branches: flow-item:, plain flow ID,
            // unambiguous subflow item, document path, placeholder, ref, and malformed encoding.
            const extraLayout = await read('slate', 'layout.json');
            extraLayout.placeholders = [{ id: 'ph-valid', name: 'future_fn' }];
            extraLayout.refs = [{ id: 'ref-valid', target: 'normalize' }];
            await vscode.workspace.fs.writeFile(uri('slate', 'layout.json'), encode(extraLayout));
            await act({ kind: 'refreshIndex' });
            await messages();
            for (const extraTarget of [
                'flow-item:pipe:norm_step',
                'flow-item:pipe:repeat_1',
                'flow-card:pipe',
                'placeholder:ph-valid',
                'lib:vendor/ann_lib.py:helper',
                'main_inst_target',
                'pipe',
                'norm_step',
                'slate/nodes/normalize.json',
                'ph-valid',
                'ref-valid',
            ]) {
                await post({ type: 'noteCreate', mode: 'overlay', attachedTo: extraTarget, body: `Extra ${extraTarget}` });
                out = await messages();
                assert.ok(out.some(m => m.type === 'commandResult' && m.ok === true), `expected noteCreate success for ${extraTarget}: ${JSON.stringify(out)}`);
                const foundExtra = (await read('slate', 'layout.json')).notes.find((n: any) => n.attachedTo === extraTarget && n.body === `Extra ${extraTarget}`);
                assert.ok(foundExtra, `persisted overlay note for ${extraTarget}`);
                createdIds.push(foundExtra.id);
            }
            const countBeforeInvalid = (await read('slate', 'layout.json')).notes.length;

            // Reject invalid attachedTo, malformed flow-item percent-encoding, and whitespace-only body.
            await messages();
            for (const badTarget of ['nonexistent_target', 'dup_step', 'flow-item:%ZZ:bad', 'flow-item:pipe:missing', 'flow-card:', 'flow-card:missing', 'placeholder:', 'placeholder:missing']) {
                await post({
                    type: 'noteCreate',
                    mode: 'overlay',
                    attachedTo: badTarget,
                    body: 'Should not persist',
                });
                out = await messages();
                assert.ok(
                    out.some(m => m.type === 'commandResult' && m.ok === false && m.message?.includes('invalid overlay annotation target')),
                    `expected rejection for ${badTarget}: ${JSON.stringify(out)}`,
                );
                assert.equal((await read('slate', 'layout.json')).notes.length, countBeforeInvalid);
            }
            const cleanedPlaceholders = await read('slate', 'layout.json');
            delete cleanedPlaceholders.placeholders;
            delete cleanedPlaceholders.refs;
            await vscode.workspace.fs.writeFile(uri('slate', 'layout.json'), encode(cleanedPlaceholders));
            await act({ kind: 'refreshIndex' });
            await messages();

            await post({
                type: 'noteCreate',
                mode: 'overlay',
                attachedTo: 'normalize',
                body: '   ',
                requestId: 'pin-2',
            });
            out = await messages();
            assert.ok(
                out.some(m => m.type === 'commandResult' && m.ok === false && m.message?.includes('empty') && m.requestId === 'pin-2'),
                JSON.stringify(out),
            );
            assert.equal((await read('slate', 'layout.json')).notes.length, countBeforeInvalid);

            // 3. noteStatus: resolved -> invalid rejected -> open -> resolved, then noteReply reopens to open.
            await post({ type: 'noteStatus', noteId: unitNote.id, status: 'resolved' });
            out = await messages();
            assert.ok(out.some(m => m.type === 'commandResult' && m.ok === true), JSON.stringify(out));
            assert.equal(
                (await read('slate', 'layout.json')).notes.find((n: any) => n.id === unitNote.id)?.status,
                'resolved',
            );

            await post({ type: 'noteStatus', noteId: unitNote.id, status: 'invalid_status' });
            out = await messages();
            assert.ok(
                out.some(m => m.type === 'commandResult' && m.ok === false && m.message?.includes('invalid note status')),
                JSON.stringify(out),
            );
            assert.equal(
                (await read('slate', 'layout.json')).notes.find((n: any) => n.id === unitNote.id)?.status,
                'resolved',
            );

            await post({ type: 'noteStatus', noteId: unitNote.id, status: 'open' });
            out = await messages();
            assert.ok(out.some(m => m.type === 'commandResult' && m.ok === true), JSON.stringify(out));
            assert.equal(
                (await read('slate', 'layout.json')).notes.find((n: any) => n.id === unitNote.id)?.status,
                'open',
            );

            await post({ type: 'noteStatus', noteId: unitNote.id, status: 'resolved' });
            await messages();
            await post({ type: 'noteReply', noteId: unitNote.id, body: 'Also guard negative scores' });
            out = await messages();
            assert.ok(out.some(m => m.type === 'commandResult' && m.ok === true), JSON.stringify(out));
            const repliedNote = (await read('slate', 'layout.json')).notes.find((n: any) => n.id === unitNote.id);
            assert.equal(repliedNote?.status, 'open');
            assert.equal(repliedNote?.replies?.length, 1);
            assert.equal(repliedNote?.replies?.[0]?.author, 'human');
            assert.equal(repliedNote?.replies?.[0]?.body, 'Also guard negative scores');

            // Invalid noteReply inputs (blank body / unknown noteId) are rejected without mutating layout.json.
            await post({ type: 'noteReply', noteId: unitNote.id, body: '   ' });
            out = await messages();
            assert.ok(out.some(m => m.type === 'commandResult' && m.ok === false && m.message?.includes('invalid note reply')), JSON.stringify(out));
            await post({ type: 'noteReply', noteId: 'missing-note-id', body: 'Hello' });
            out = await messages();
            assert.ok(out.some(m => m.type === 'commandResult' && m.ok === false && m.message?.includes('invalid note reply')), JSON.stringify(out));

            // noteUpdate updates tag/status, clears tag on null, and preserves unchanged attachedTo.
            await post({
                type: 'noteUpdate',
                noteId: unitNote.id,
                title: 'Updated title',
                body: 'Updated overlay body',
                attachedTo: unitNote.attachedTo,
                tag: 'change',
                status: 'addressed',
            });
            out = await messages();
            assert.ok(out.some(m => m.type === 'commandResult' && m.ok === true), JSON.stringify(out));
            let updatedNote = (await read('slate', 'layout.json')).notes.find((n: any) => n.id === unitNote.id);
            assert.equal(updatedNote?.title, 'Updated title');
            assert.equal(updatedNote?.tag, 'change');
            assert.equal(updatedNote?.status, 'addressed');
            assert.equal(updatedNote?.attachedTo, unitNote.attachedTo);

            await post({
                type: 'noteUpdate',
                noteId: unitNote.id,
                title: 'Cleared tag title',
                body: 'Cleared tag body',
                attachedTo: unitNote.attachedTo,
                tag: null,
            });
            out = await messages();
            assert.ok(out.some(m => m.type === 'commandResult' && m.ok === true), JSON.stringify(out));
            updatedNote = (await read('slate', 'layout.json')).notes.find((n: any) => n.id === unitNote.id);
            assert.equal(updatedNote?.tag, undefined);
            assert.equal(updatedNote?.attachedTo, unitNote.attachedTo);

            // noteUpdate attachment changes: omitted keeps, a different valid target re-attaches,
            // and null, unknown, or non-string targets detach. Each write stamps updatedAt on overlays.
            const attachedAfter = async (attachedTo: unknown, omit = false) => {
                const startedAt = Date.now();
                await post({
                    type: 'noteUpdate',
                    noteId: unitNote.id,
                    title: 'Attachment title',
                    body: 'Attachment body',
                    ...(omit ? {} : { attachedTo }),
                });
                const result = await messages();
                assert.ok(result.some(m => m.type === 'commandResult' && m.ok === true), JSON.stringify(result));
                assert.ok(!result.some(m => m.type === 'selectUnit'), 'overlay edits never move the canvas selection');
                const note = (await read('slate', 'layout.json')).notes.find((n: any) => n.id === unitNote.id);
                // A fresh stamp from this edit, not the creation/earlier-edit stamp carried over by `...prev`.
                assert.ok(Date.parse(note?.updatedAt) >= startedAt, `stale updatedAt ${note?.updatedAt} < ${new Date(startedAt).toISOString()}`);
                return note?.attachedTo;
            };
            assert.equal(await attachedAfter(undefined, true), 'normalize');
            assert.equal(await attachedAfter('flow:pipe'), 'flow:pipe');
            assert.equal(await attachedAfter(undefined, true), 'flow:pipe');
            assert.equal(await attachedAfter('nonexistent_target'), null);
            assert.equal(await attachedAfter('normalize'), 'normalize');
            assert.equal(await attachedAfter(123), null);
            assert.equal(await attachedAfter('normalize'), 'normalize');
            assert.equal(await attachedAfter(null), null);

            // A second reply appends to the existing thread instead of replacing it.
            await post({ type: 'noteReply', noteId: unitNote.id, body: 'Second human reply' });
            out = await messages();
            assert.ok(out.some(m => m.type === 'commandResult' && m.ok === true), JSON.stringify(out));
            assert.deepEqual(
                (await read('slate', 'layout.json')).notes.find((n: any) => n.id === unitNote.id)?.replies?.map((r: any) => r.body),
                ['Also guard negative scores', 'Second human reply'],
            );

            // Updating a plain board note (no overlay mode, no updatedAt) re-attaches it, keeps it free of
            // overlay timestamps, and selects it on the canvas.
            await post({ type: 'noteCreate', x: 40, y: 50, title: 'Board note', body: 'Plain board note' });
            out = await messages();
            assert.ok(out.some(m => m.type === 'commandResult' && m.ok === true), JSON.stringify(out));
            const boardNote = (await read('slate', 'layout.json')).notes.find((n: any) => n.title === 'Board note');
            assert.ok(boardNote && boardNote.mode === undefined && boardNote.updatedAt === undefined, JSON.stringify(boardNote));
            createdIds.push(boardNote.id);
            await post({ type: 'noteUpdate', noteId: boardNote.id, title: 'Board note v2', body: 'Edited', attachedTo: 'normalize' });
            out = await messages();
            assert.ok(out.some(m => m.type === 'commandResult' && m.ok === true), JSON.stringify(out));
            assert.ok(out.some(m => m.type === 'selectUnit' && m.unitId === boardNote.id), JSON.stringify(out.map(m => [m.type, m.unitId])));
            const editedBoard = (await read('slate', 'layout.json')).notes.find((n: any) => n.id === boardNote.id);
            assert.equal(editedBoard?.title, 'Board note v2');
            assert.equal(editedBoard?.attachedTo, 'normalize');
            assert.equal(editedBoard?.updatedAt, undefined);

            // 4. noteDelete cleans up all created overlay notes cleanly.
            for (const noteId of createdIds) {
                await post({ type: 'noteDelete', noteId });
                out = await messages();
                assert.ok(out.some(m => m.type === 'commandResult' && m.ok === true), JSON.stringify(out));
            }
            assert.deepEqual((await read('slate', 'layout.json')).notes, []);

            // 5. writeLayout three-way merges concurrent disk layout edits (notes, positions,
            // mapPositions, flowPositions) and falls back cleanly on malformed disk JSON.
            const folder = new SlateFolderHost(root);
            await folder.index();
            // Host starts from synced baseline, then modifies normalize's root/map/flow positions
            // and adds a host overlay note while disk concurrently gets an external MCP note,
            // position, mapPosition, and flowPosition.
            const externalDisk = {
                positions: { clamp: { x: 410, y: 420 } },
                mapPositions: { clamp: { x: 510, y: 520 } },
                flowPositions: { pipe: { ext_step: { x: 610, y: 620 } } },
                notes: [
                    {
                        id: 'ext-mcp-note',
                        title: 'External MCP note',
                        body: 'Written concurrently on disk',
                        attachedTo: 'clamp',
                        mode: 'overlay',
                        author: 'agent',
                        status: 'open',
                    },
                ],
            };
            await vscode.workspace.fs.writeFile(uri('slate', 'layout.json'), encode(externalDisk));
            folder.layout.positions.normalize = { x: 111, y: 222 };
            folder.layout.mapPositions.normalize = { x: 133, y: 244 };
            folder.layout.flowPositions.pipe = { norm_step: { x: 155, y: 266 } };
            folder.layout.notes.push({
                id: 'host-concurrent-note',
                title: 'Host concurrent note',
                body: 'Added on canvas',
                attachedTo: 'normalize',
                mode: 'overlay',
                author: 'human',
                status: 'open',
            });
            await folder.writeLayout();
            const mergedDisk = await read('slate', 'layout.json');
            assert.deepEqual(mergedDisk.positions.clamp, { x: 410, y: 420 });
            assert.deepEqual(mergedDisk.positions.normalize, { x: 111, y: 222 });
            assert.deepEqual(mergedDisk.mapPositions.clamp, { x: 510, y: 520 });
            assert.deepEqual(mergedDisk.mapPositions.normalize, { x: 133, y: 244 });
            assert.deepEqual(mergedDisk.flowPositions.pipe.ext_step, { x: 610, y: 620 });
            assert.deepEqual(mergedDisk.flowPositions.pipe.norm_step, { x: 155, y: 266 });
            assert.ok(mergedDisk.notes.some((n: any) => n.id === 'ext-mcp-note'), 'preserves external MCP note');
            assert.ok(mergedDisk.notes.some((n: any) => n.id === 'host-concurrent-note'), 'preserves host note');

            // Deleting a flowPosition scope on host removes only the host's deleted scope while
            // malformed disk JSON falls back cleanly to writing host's valid layout.
            delete folder.layout.flowPositions.pipe;
            await vscode.workspace.fs.writeFile(uri('slate', 'layout.json'), new TextEncoder().encode('{ malformed json'));
            await folder.writeLayout();
            const recoveredDisk = await read('slate', 'layout.json');
            assert.equal(recoveredDisk.flowPositions, undefined);
            assert.deepEqual(recoveredDisk.positions.normalize, { x: 111, y: 222 });

            // Clean up synthetic test notes so layout.json returns to clean state.
            folder.layout.notes = [];
            await folder.writeLayout();

            // 6. Non-`file` scheme SlateFolderHost takes lockless write path and restores
            // `lastLayoutText` cleanly if `writeFile` rejects.
            const virtualRoot = vscode.Uri.from({ scheme: 'memfs', path: '/virtual-slate' });
            const virtualFolder = new SlateFolderHost(virtualRoot);
            const writtenVirtual: string[] = [];
            let failVirtualWrite = false;
            const origFs = vscode.workspace.fs;
            replaceMethod(vscode.workspace, 'fs', new Proxy({} as vscode.FileSystem, {
                get(_target, prop) {
                    if (prop === 'createDirectory') {
                        return async (targetUri: vscode.Uri) => {
                            if (targetUri.scheme === 'memfs') return;
                            return origFs.createDirectory(targetUri);
                        };
                    }
                    if (prop === 'writeFile') {
                        return async (targetUri: vscode.Uri, content: Uint8Array) => {
                            if (targetUri.scheme === 'memfs') {
                                if (failVirtualWrite) throw new Error('Simulated virtual write failure');
                                writtenVirtual.push(new TextDecoder().decode(content));
                                return;
                            }
                            return origFs.writeFile(targetUri, content);
                        };
                    }
                    const value = Reflect.get(origFs, prop, origFs);
                    return typeof value === 'function' ? value.bind(origFs) : value;
                },
            }));
            try {
                virtualFolder.layout.positions.clamp = { x: 10, y: 20 };
                await virtualFolder.writeLayout();
                assert.equal(writtenVirtual.length, 1);
                const firstSavedText = (virtualFolder as unknown as { lastLayoutText?: string }).lastLayoutText;
                assert.ok(firstSavedText && firstSavedText.includes('"clamp"'));

                failVirtualWrite = true;
                virtualFolder.layout.positions.clamp = { x: 99, y: 88 };
                await assert.rejects(() => virtualFolder.writeLayout(), /Simulated virtual write failure/);
                assert.equal(
                    (virtualFolder as unknown as { lastLayoutText?: string }).lastLayoutText,
                    firstSavedText,
                    'lastLayoutText restored on failed non-file write',
                );
            } finally {
                restores.pop()!();
            }

            // 7. HarnessPanel.reportActivity returns true while active and false after panel disposal.
            const panelContext = {
                extensionUri: vscode.Uri.file(path.resolve(__dirname, '../../..')),
                extensionMode: vscode.ExtensionMode.Test,
            } as unknown as vscode.ExtensionContext;
            const webviewPanel = vscode.window.createWebviewPanel(
                'slate.harness.activityTest',
                'Slate Activity Test',
                vscode.ViewColumn.One,
                { enableScripts: true },
            );
            const configDoc = { uri: uri('slate', 'slate.json') } as unknown as vscode.TextDocument;
            const createdPanel = HarnessPanel.attachToFolder(panelContext, new PythonAdapter(), webviewPanel, configDoc);
            try {
                assert.equal(await createdPanel.reportActivity({ phase: 'forging', nodeIds: ['normalize'] }), true);
            } finally {
                createdPanel.dispose();
            }
            assert.equal(await createdPanel.reportActivity({ phase: 'forging', nodeIds: ['normalize'] }), false);
        } finally {
            try { await vscode.workspace.fs.writeFile(uri('slate', 'slate.json'), encode(originalConfig)); } catch {}
            try { await vscode.workspace.fs.delete(uri('vendor', 'ann_lib.py')); } catch {}
            try { await vscode.workspace.fs.delete(uri('slate', 'flows', 'main.json')); } catch {}
            try { await vscode.workspace.fs.delete(uri('slate', 'flows', 'pipe.json')); } catch {}
            try { await vscode.workspace.fs.delete(uri('slate', 'flows', 'sub_body.json')); } catch {}
        }
    });
});
