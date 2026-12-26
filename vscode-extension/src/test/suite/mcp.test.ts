import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import { SlateMcpServer } from '../../mcp/slate_mcp_server';
import type { HarnessSnapshot } from '../../harness_protocol';

type Message = {
    type: string;
    target?: string;
    region?: { x: number; y: number; width?: number; height?: number };
    zoom?: number;
    duration?: number;
    [key: string]: unknown;
};

async function waitForSnapshot(predicate: (snapshot: HarnessSnapshot) => boolean): Promise<HarnessSnapshot> {
    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
        const snapshot = await vscode.commands.executeCommand<HarnessSnapshot | undefined>('slate.test.getSnapshot');
        if (snapshot && predicate(snapshot)) return snapshot;
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('Timed out waiting for the Slate harness snapshot.');
}

suite('Slate Frontier Architect MCP Suite', () => {
    let folder: vscode.Uri;
    let mcpServer: SlateMcpServer;

    suiteSetup(async () => {
        const extension = vscode.extensions.getExtension('indrajeet-haldar.slate-code');
        assert.ok(extension, 'Slate extension is installed');
        await extension.activate();

        const root = vscode.workspace.workspaceFolders?.[0]?.uri;
        assert.ok(root, 'fixture workspace is open');
        const projectRoot = vscode.Uri.joinPath(root, 'folder_project');
        folder = vscode.Uri.joinPath(projectRoot, 'slate');

        await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.joinPath(folder, 'slate.json'), 'slate.editor');
        await waitForSnapshot(snapshot => snapshot.documents.some(d => d.units.some(u => u.name === 'clamp')));

        // Obtain MCP server bridged to the active panel
        mcpServer = await vscode.commands.executeCommand<SlateMcpServer>('slate.test.createMcpServer', projectRoot.fsPath);
        assert.ok(mcpServer, 'MCP server initialized');
    });

    test('slate_find searches nodes, flows, and layout notes', async () => {
        const result = await mcpServer.callTool('slate_find', { query: 'clamp' });
        assert.equal(result.isError, false);
        const data = JSON.parse(result.content[0].text);
        assert.equal(data.ok, true);
        assert.ok(data.nodes.some((n: any) => n.name === 'clamp'));
    });

    test('slate_focus dispatches smooth viewport camera sync to active webview', async () => {
        // Clear any prior test messages
        await vscode.commands.executeCommand('slate.test.takeMessages');

        const result = await mcpServer.callTool('slate_focus', {
            target: 'clamp',
            zoom: 1.25,
            duration: 350,
        });
        assert.equal(result.isError, false);
        const data = JSON.parse(result.content[0].text);
        assert.equal(data.ok, true);
        assert.equal(data.liveWebview, true);

        // Verify message received by webview
        const messages = await vscode.commands.executeCommand<Message[]>('slate.test.takeMessages') ?? [];
        const focusMsg = messages.find(m => m.type === 'focus');
        assert.ok(focusMsg, 'Webview received focus message');
        assert.equal(focusMsg.target, 'clamp');
        assert.equal(focusMsg.zoom, 1.25);
        assert.equal(focusMsg.duration, 350);
    });

    test('slate_focus centers on bounding region', async () => {
        await vscode.commands.executeCommand('slate.test.takeMessages');

        const result = await mcpServer.callTool('slate_focus', {
            region: { x: 100, y: 150, width: 600, height: 400 },
            duration: 200,
        });
        assert.equal(result.isError, false);
        const messages = await vscode.commands.executeCommand<Message[]>('slate.test.takeMessages') ?? [];
        const focusMsg = messages.find(m => m.type === 'focus');
        assert.ok(focusMsg, 'Webview received region focus message');
        assert.deepEqual(focusMsg.region, { x: 100, y: 150, width: 600, height: 400 });
        assert.equal(focusMsg.duration, 200);
    });

    test('slate_place_notes creates and updates spatial notes on canvas', async () => {
        const result = await mcpServer.callTool('slate_place_notes', {
            title: 'MCP Architect Note',
            body: 'Documenting architectural decision',
            attachedTo: 'clamp',
            position: { x: 500, y: 250 },
        });
        assert.equal(result.isError, false);
        const data = JSON.parse(result.content[0].text);
        assert.equal(data.ok, true);
        const noteId = data.notes[0].id;

        // Verify layout.json on disk
        const layoutUri = vscode.Uri.joinPath(folder, 'layout.json');
        const raw = await vscode.workspace.fs.readFile(layoutUri);
        const layout = JSON.parse(new TextDecoder().decode(raw));
        const found = layout.notes.find((n: any) => n.id === noteId);
        assert.ok(found, 'Note stored in layout.json');
        assert.equal(found.title, 'MCP Architect Note');
        assert.equal(found.attachedTo, 'clamp');

        // Cleanup note
        layout.notes = layout.notes.filter((n: any) => n.id !== noteId);
        delete layout.positions[noteId];
        await vscode.workspace.fs.writeFile(layoutUri, new TextEncoder().encode(JSON.stringify(layout, null, 2) + '\n'));
    });

    test('slate_define_stub creates typed atomic stubs and strictly refuses body code', async () => {
        const stubName = 'mcp_test_stub';
        const stubFileUri = vscode.Uri.joinPath(folder, 'nodes', `${stubName}.json`);

        try {
            // 1. Refuse arbitrary implementation code
            const refused = await mcpServer.callTool('slate_define_stub', {
                name: stubName,
                signature: `def ${stubName}(x: int) -> int`,
                intent: 'Test stub that tries to return a value',
                body: 'return x + 42',
            });
            assert.equal(refused.isError, true);
            assert.ok(refused.content[0].text.includes('Arbitrary function body implementations are strictly refused'));

            // 2. Accept valid atomic stub
            const accepted = await mcpServer.callTool('slate_define_stub', {
                name: stubName,
                signature: `def ${stubName}(x: int, y: int) -> int`,
                intent: 'Compute something via forged body later',
                contract: 'x > 0 and y > 0',
                context: ['clamp'],
                cases: [{ name: 'positive', input: { x: 1, y: 2 }, expected: 3 }],
                body: 'raise NotImplementedError',
                position: { x: 120, y: 450 },
            });
            assert.equal(accepted.isError, false);
            const data = JSON.parse(accepted.content[0].text);
            assert.equal(data.ok, true);
            assert.deepEqual(data.created, [stubName]);

            // Verify paired files written to disk
            const fileRaw = await vscode.workspace.fs.readFile(stubFileUri);
            const node = JSON.parse(new TextDecoder().decode(fileRaw));
            assert.equal(node.name, stubName);
            assert.equal(node.intent, 'Compute something via forged body later');
            assert.equal(node.contract, 'x > 0 and y > 0');
            assert.equal(node.cases.length, 1);
            assert.equal(node.codeFile, `${stubName}.py`);
            const stubPyUri = vscode.Uri.joinPath(folder, 'nodes', `${stubName}.py`);
            const pyRaw = new TextDecoder().decode(await vscode.workspace.fs.readFile(stubPyUri));
            assert.deepEqual(pyRaw.replace(/\r\n?/g, '\n').trimEnd().split('\n'), [
                `def ${stubName}(x: int, y: int) -> int:`,
                '    raise NotImplementedError',
            ]);
        } finally {
            try {
                await vscode.workspace.fs.delete(stubFileUri);
                await vscode.workspace.fs.delete(vscode.Uri.joinPath(folder, 'nodes', `${stubName}.py`)).then(undefined, () => {});
                const layoutUri = vscode.Uri.joinPath(folder, 'layout.json');
                const raw = await vscode.workspace.fs.readFile(layoutUri);
                const layout = JSON.parse(new TextDecoder().decode(raw));
                delete layout.positions[stubName];
                await vscode.workspace.fs.writeFile(layoutUri, new TextEncoder().encode(JSON.stringify(layout, null, 2) + '\n'));
            } catch {
                // Ignore if not created
            }
        }
    });

    test('slate_wire_flow connects and disconnects wires in flows', async () => {
        const mainFlowUri = vscode.Uri.joinPath(folder, 'flows', 'main.json');
        let beforeRaw: Uint8Array | null = null;
        try {
            beforeRaw = await vscode.workspace.fs.readFile(mainFlowUri);
        } catch {
            beforeRaw = null;
        }

        try {
            const result = await mcpServer.callTool('slate_wire_flow', {
                flow: 'main',
                instances: [
                    { id: 'mcp_src', node: 'clamp' },
                    { id: 'mcp_dst', node: 'normalize' },
                ],
                wires: [
                    { from: 'mcp_src.out', to: 'mcp_dst.in:score' },
                ],
            });
            assert.equal(result.isError, false);
            const data = JSON.parse(result.content[0].text);
            assert.equal(data.ok, true);
            assert.ok(data.wires.some((w: any) => w.from === 'mcp_src.out' && w.to === 'mcp_dst.in:score'));

            // Verify disk
            const afterRaw = await vscode.workspace.fs.readFile(mainFlowUri);
            const afterFlow = JSON.parse(new TextDecoder().decode(afterRaw));
            assert.ok(afterFlow.wires.some((w: any) => w.from === 'mcp_src.out' && w.to === 'mcp_dst.in:score'));
        } finally {
            if (beforeRaw) {
                await vscode.workspace.fs.writeFile(mainFlowUri, beforeRaw);
            } else {
                try {
                    await vscode.workspace.fs.delete(mainFlowUri);
                } catch {
                    // Ignore
                }
            }
        }
    });

    test('slate_define_stub refuses to overwrite existing implementation', async () => {
        const result = await mcpServer.callTool('slate_define_stub', {
            name: 'clamp',
            signature: 'def clamp(value: int, lower: int, upper: int) -> int',
            intent: 'Try to erase clamp implementation',
            body: 'pass',
        });
        assert.equal(result.isError, true);
        assert.ok(result.content[0].text.includes('already has an active implementation'));
    });

    test('slate_define_stub and slate_wire_flow reject path traversal', async () => {
        const stubEscape = await mcpServer.callTool('slate_define_stub', {
            name: '../../evil_stub',
            signature: 'def evil_stub() -> None',
            intent: 'Escape',
        });
        assert.equal(stubEscape.isError, true);
        assert.ok(stubEscape.content[0].text.includes('Path traversal rejected'));

        const flowEscape = await mcpServer.callTool('slate_wire_flow', {
            flow: '../../evil_flow',
            instances: [{ id: 'x', node: 'clamp' }],
        });
        assert.equal(flowEscape.isError, true);
        assert.ok(flowEscape.content[0].text.includes('Path traversal rejected'));
    });

    test('slate_wire_flow refuses wiring nonexistent instances', async () => {
        const result = await mcpServer.callTool('slate_wire_flow', {
            flow: 'main',
            instances: [{ id: 'valid_inst', node: 'clamp' }],
            wires: [{ from: 'valid_inst.out', to: 'missing_inst.in' }],
        });
        assert.equal(result.isError, true);
        assert.ok(result.content[0].text.includes('does not exist in flow'));
    });

    test('bundled standalone MCP server starts without node_modules and answers initialize', async () => {
        const extension = vscode.extensions.getExtension('indrajeet-haldar.slate-code');
        assert.ok(extension);
        const serverPath = path.join(extension.extensionPath, 'out', 'mcp', 'slate_mcp_server.js');
        const bundle = fs.readFileSync(serverPath, 'utf8');
        assert.ok(!bundle.includes('require("@lezer/python")'), 'server bundle must inline @lezer/python');

        const projectRoot = vscode.workspace.workspaceFolders![0].uri.fsPath;
        const child = cp.spawn(process.execPath, [serverPath, '--workspace', projectRoot], {
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
            stdio: ['pipe', 'pipe', 'pipe'],
        });
        try {
            const reply = await new Promise<string>((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('standalone server did not reply')), 10_000);
                let out = '';
                let err = '';
                child.stderr.on('data', d => { err += String(d); });
                child.stdout.on('data', d => {
                    out += String(d);
                    if (out.includes('\n')) { clearTimeout(timer); resolve(out.split('\n')[0]); }
                });
                child.on('exit', code => { clearTimeout(timer); reject(new Error('server exited ' + code + ': ' + err)); });
                child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
            });
            const parsed = JSON.parse(reply);
            assert.equal(parsed.id, 1);
            assert.ok(parsed.result?.capabilities?.tools);
        } finally {
            child.kill();
        }
    });

    test('overlay note persistence, reply/resolve loop, and authenticated /activity live bridge', async () => {
        const projectRoot = path.join(vscode.workspace.workspaceFolders![0].uri.fsPath, 'folder_project');
        const layoutPath = path.join(projectRoot, 'slate', 'layout.json');
        const originalLayout = fs.readFileSync(layoutPath, 'utf8');
        try {
            // Place human overlay note via MCP and verify _pendingAnnotations surfaces on subsequent call
            const createRes = await mcpServer.callTool('slate_place_notes', {
                id: 'host-ov-1',
                title: 'Check clamp',
                body: 'Ensure lower <= upper',
                attachedTo: 'clamp',
                mode: 'overlay',
                author: 'human',
                status: 'open',
                tag: 'fix',
            });
            assert.equal(createRes.isError, false);
            const created = JSON.parse(createRes.content[0].text);
            assert.equal(created.ok, true);
            assert.ok(Array.isArray(created._pendingAnnotations));
            assert.ok(created._pendingAnnotations.some((n: { id: string }) => n.id === 'host-ov-1'));

            // Reply and resolve cleanly via slate_place_notes
            const replyRes = await mcpServer.callTool('slate_place_notes', {
                replyTo: 'host-ov-1',
                body: 'Verified guard in clamp',
            });
            assert.equal(replyRes.isError, false);
            const replied = JSON.parse(replyRes.content[0].text);
            assert.equal(replied.notes[0].status, 'addressed');
            assert.equal(replied._pendingAnnotations, undefined);

            // Verify live bridge /activity enforces token auth when active
            const { readValidatedLiveBridgeRecord, LIVE_BRIDGE_TOKEN_HEADER } = await import('../../live_bridge');
            const http = await import('http');
            const record = await readValidatedLiveBridgeRecord(projectRoot);
            assert.ok(record, 'expected active live bridge record for folder_project');
            const postActivity = (tokenHeader: string | undefined, payload: unknown) =>
                new Promise<number>((resolve, reject) => {
                    const req = http.request({
                        hostname: '127.0.0.1',
                        port: record.port,
                        path: '/activity',
                        method: 'POST',
                        timeout: 5000,
                        headers: {
                            'Content-Type': 'application/json',
                            Host: `127.0.0.1:${record.port}`,
                            ...(tokenHeader ? { [LIVE_BRIDGE_TOKEN_HEADER]: tokenHeader } : {}),
                        },
                    }, res => {
                        res.resume();
                        resolve(res.statusCode ?? 0);
                    });
                    req.on('timeout', () => {
                        req.destroy(new Error('Activity request timed out'));
                    });
                    req.on('error', reject);
                    req.write(JSON.stringify(payload));
                    req.end();
                });
            assert.equal(await postActivity(undefined, { phase: 'forging', nodeIds: ['clamp'] }), 401);
            assert.equal(await postActivity(record.token, null), 400);
            assert.equal(await postActivity(record.token, ['forging']), 400);
            assert.equal(await postActivity(record.token, { phase: 'invalid_phase' }), 400);
            assert.equal(await postActivity(record.token, { phase: 'forging', nodeIds: 'clamp' }), 400);
            assert.equal(await postActivity(record.token, { phase: 'forging', nodeIds: [123] }), 400);
            assert.equal(await postActivity(record.token, { phase: 'forging', flowId: 42 }), 400);
            assert.equal(await postActivity(record.token, { phase: 'forging', label: 99 }), 400);
            assert.equal(await postActivity(record.token, { phase: 'forging', ttlMs: -1 }), 400);
            assert.equal(await postActivity(record.token, { phase: 'forging', ttlMs: 'soon' }), 400);
            // Non-number / non-finite timestamps are ignored gracefully (200 OK).
            assert.equal(await postActivity(record.token, { phase: 'forging', timestamp: 'not-a-number' }), 200);
            // Boundary caps: >64 nodeIds, >120-char label, >60000ms ttlMs are accepted and clamped cleanly
            const manyNodes = Array.from({ length: 70 }, (_, i) => `n_${i}`);
            assert.equal(await postActivity(record.token, {
                phase: 'forging',
                nodeIds: manyNodes,
                flowId: 'main',
                label: 'x'.repeat(150),
                ttlMs: 120000,
                timestamp: Date.now(),
            }), 200);
            assert.equal(await postActivity(record.token, { phase: 'idle' }), 200);
        } finally {
            fs.writeFileSync(layoutPath, originalLayout, 'utf8');
        }
    });
});
