import * as vscode from 'vscode';

import { HarnessPanel } from './harness_panel';
import { compileSlateFolder, portProjectFolder, portPythonFolder } from './port_compile_host';
import { PythonAdapter } from './python_adapter';
import { SlateMcpServer } from './mcp/slate_mcp_server';
import { CONFIG_PATH, emptyLayout, LAYOUT_PATH, NODES_DIR, serializeLayout } from './slate_folder';
import { SlateFolderHost } from './slate_folder_host';

let pythonAdapter: PythonAdapter | undefined;

export function activate(context: vscode.ExtensionContext): void {
    pythonAdapter = new PythonAdapter();
    const subscriptions: vscode.Disposable[] = [
        vscode.commands.registerCommand('slate.openHarness', () => {
            if (pythonAdapter) void HarnessPanel.createOrShow(context, pythonAdapter);
        }),
        vscode.commands.registerCommand('slate.newProject', () => createNewSlateProject()),
        vscode.commands.registerCommand('slate.portProject', (source?: vscode.Uri) => portProject(source)),
        vscode.commands.registerCommand('slate.portAnyProject', (source?: vscode.Uri, language?: string) => portAnyProject(source, language)),
        vscode.commands.registerCommand('slate.compile', () => compileProject()),
        vscode.window.registerWebviewViewProvider('slate.launcher', new SlateLauncherView()),
        vscode.window.registerCustomEditorProvider(
            'slate.editor',
            new HarnessEditorProvider(context, pythonAdapter),
            { webviewOptions: { retainContextWhenHidden: true }, supportsMultipleEditorsPerDocument: false },
        ),
    ];
    if (context.extensionMode === vscode.ExtensionMode.Test) {
        subscriptions.push(
            vscode.commands.registerCommand('slate.test.getSnapshot', () => HarnessPanel.current?.snapshotForTest()),
            vscode.commands.registerCommand('slate.test.revealUnit', (unitId: string) => HarnessPanel.current?.revealUnit(unitId, true)),
            vscode.commands.registerCommand('slate.test.postMessage', (message: unknown) => HarnessPanel.current?.postMessageForTest(message)),
            vscode.commands.registerCommand('slate.test.takeMessages', () => HarnessPanel.current?.takeMessagesForTest()),
            vscode.commands.registerCommand('slate.test.focusCamera', (options: unknown) =>
                HarnessPanel.current?.focusCamera(options as any)),
            vscode.commands.registerCommand('slate.test.createMcpServer', (rootPath?: string) => {
                const workspace = rootPath ?? HarnessPanel.current?.folderRoot.fsPath ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
                return new SlateMcpServer(workspace, {
                    focusCamera: async opts => (await HarnessPanel.current?.focusCamera(opts)) ?? false,
                    reportActivity: async activity => (await HarnessPanel.current?.reportActivity(activity)) ?? false,
                    onStubDefined: async () => { HarnessPanel.current?.scheduleRefresh(0); },
                    onFlowWired: async () => { HarnessPanel.current?.scheduleRefresh(0); },
                    onNotesPlaced: async () => { HarnessPanel.current?.scheduleRefresh(0); },
                    isWorkspaceTrusted: () => vscode.workspace.isTrusted,
                    getApprovedCredentialPairings: () => context.workspaceState?.get<string[]>('slate.llm.approvedCredentialPairings', []) ?? [],
                    getLlamaConfig: () => {
                        const config = vscode.workspace.getConfiguration('slate.llama');
                        const globalString = (key: string, def: string): string =>
                            typeof config.inspect === 'function'
                                ? (config.inspect<string>(key)?.globalValue ?? config.inspect<string>(key)?.defaultValue ?? def)
                                : config.get<string>(key, def);
                        const globalNumber = (key: string, def: number): number =>
                            typeof config.inspect === 'function'
                                ? (config.inspect<number>(key)?.globalValue ?? config.inspect<number>(key)?.defaultValue ?? def)
                                : config.get<number>(key, def);
                        const apiKeyEnv = globalString('apiKeyEnv', '').trim();
                        return {
                            endpoint: globalString('endpoint', 'http://127.0.0.1:8080'),
                            model: globalString('model', 'local'),
                            timeoutSeconds: globalNumber('timeoutSeconds', 120),
                            ...(apiKeyEnv ? { apiKeyEnv } : {}),
                        };
                    },
                    setLlamaConfig: async cfg => {
                        const config = vscode.workspace.getConfiguration('slate.llama');
                        if (cfg.endpoint) await config.update('endpoint', cfg.endpoint, vscode.ConfigurationTarget.Global);
                        if (cfg.model) await config.update('model', cfg.model, vscode.ConfigurationTarget.Global);
                        if (cfg.timeoutSeconds) await config.update('timeoutSeconds', cfg.timeoutSeconds, vscode.ConfigurationTarget.Global);
                        if (cfg.apiKeyEnv !== undefined) await config.update('apiKeyEnv', cfg.apiKeyEnv, vscode.ConfigurationTarget.Global);
                    },
                });
            }),
        );
    }
    context.subscriptions.push(...subscriptions);
}

export function deactivate(): void {
    HarnessPanel.current?.dispose();
    pythonAdapter?.dispose();
    pythonAdapter = undefined;
}

async function createNewSlateProject(): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
        vscode.window.showErrorMessage('Open a workspace folder first; Slate creates its slate/ folder there.');
        return;
    }
    const config = vscode.Uri.joinPath(folder.uri, ...CONFIG_PATH.split('/'));
    try {
        await vscode.workspace.fs.stat(config);
        vscode.window.showWarningMessage(`${CONFIG_PATH} already exists. Opening it.`);
    } catch {
        const name = await vscode.window.showInputBox({
            prompt: 'Slate project name',
            value: folder.name,
            validateInput: value => value && /^[A-Za-z0-9_-]+$/.test(value) ? null : 'Use letters, numbers, _ or -',
        });
        if (!name) return;
        const encoder = new TextEncoder();
        await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(folder.uri, ...NODES_DIR.split('/')));
        await vscode.workspace.fs.writeFile(config, encoder.encode(`${JSON.stringify({ slate: 3, name, language: 'python' }, null, 2)}\n`));
        await vscode.workspace.fs.writeFile(
            vscode.Uri.joinPath(folder.uri, ...LAYOUT_PATH.split('/')),
            encoder.encode(serializeLayout(emptyLayout())),
        );
    }
    await vscode.commands.executeCommand('vscode.openWith', config, 'slate.editor');
}

async function runPort(runner: (root: vscode.Uri) => Promise<number>): Promise<number> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
        vscode.window.showErrorMessage('Open a workspace folder first; Slate writes its slate/ folder there.');
        return 0;
    }
    const count = await runner(folder.uri);
    if (count > 0) await vscode.commands.executeCommand('vscode.openWith', vscode.Uri.joinPath(folder.uri, ...CONFIG_PATH.split('/')), 'slate.editor');
    return count;
}

async function portProject(source?: vscode.Uri): Promise<number> {
    return runPort((root) => portPythonFolder(root, source));
}

async function portAnyProject(source?: vscode.Uri, language?: string): Promise<number> {
    return runPort((root) => portProjectFolder(root, source, language));
}

async function compileProject(): Promise<Awaited<ReturnType<typeof compileSlateFolder>> | undefined> {
    const root = HarnessPanel.current?.folderRoot ?? vscode.workspace.workspaceFolders?.[0]?.uri;
    if (!root || !await SlateFolderHost.detect(root)) {
        vscode.window.showErrorMessage(`No ${CONFIG_PATH} found. Create or port a Slate project first.`);
        return undefined;
    }
    return compileSlateFolder(root);
}

class SlateLauncherView implements vscode.WebviewViewProvider {
    resolveWebviewView(view: vscode.WebviewView): void {
        view.webview.options = { enableScripts: true };
        const nonce = makeNonce();
        const csp = `default-src 'none'; style-src ${view.webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'`;
        view.webview.html = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><style>
body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);padding:16px;line-height:1.5}h3{margin:0 0 8px;font-size:13px;letter-spacing:.06em}p{font-size:12px;opacity:.75}button{width:100%;padding:7px 10px;margin-bottom:8px;font:inherit;cursor:pointer;background:var(--vscode-button-background);color:var(--vscode-button-foreground);border:0}button.secondary{background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground)}</style></head><body>
<h3>Slate</h3><p>Compose software as small typed nodes and deterministic flows in a slate/ folder.</p>
<button id="open">Open Slate Canvas</button><button class="secondary" id="new">New Slate Project…</button><button class="secondary" id="port">Port Project…</button><button class="secondary" id="compile">Compile Project</button>
<script nonce="${nonce}">const vscode=acquireVsCodeApi();for(const id of ['open','new','port','compile'])document.getElementById(id).addEventListener('click',()=>vscode.postMessage({type:id}));</script>
</body></html>`;
        view.webview.onDidReceiveMessage(message => {
            const command = { open: 'slate.openHarness', new: 'slate.newProject', port: 'slate.portAnyProject', compile: 'slate.compile' }[message?.type as string];
            if (command) void vscode.commands.executeCommand(command);
        });
    }
}

class HarnessEditorProvider implements vscode.CustomTextEditorProvider {
    constructor(private readonly context: vscode.ExtensionContext, private readonly adapter: PythonAdapter) {}

    // Registered only for slate/slate.json (see package.json customEditors).
    resolveCustomTextEditor(document: vscode.TextDocument, panel: vscode.WebviewPanel): void {
        HarnessPanel.attachToFolder(this.context, this.adapter, panel, document);
    }
}

function makeNonce(): string {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let value = '';
    for (let index = 0; index < 32; index++) value += chars.charAt(Math.floor(Math.random() * chars.length));
    return value;
}
