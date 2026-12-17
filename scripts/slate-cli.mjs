#!/usr/bin/env node
import * as fs from 'fs';
import { createRequire } from 'module';
import * as path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

export const SLATE_CLI_TOOL_MAP = Object.freeze({
    status: 'slate_llm_status',
    find: 'slate_find',
    stub: 'slate_define_stub',
    class: 'slate_define_class',
    forge: 'slate_forge_batch',
    wire: 'slate_wire_flow',
    'run-flow': 'slate_run_flow',
    'verify-flow': 'slate_verify_flow',
    scratchpad: 'slate_scratchpad',
    'audit-composition': 'slate_audit_composition',
    lift: 'slate_lift_to_flow',
    'check-updates': 'slate_check_updates',
    doctor: 'slate_check_updates',
    compile: 'slate_compile',
    layout: 'slate_auto_layout',
    usage: 'slate_usage',
    references: 'slate_references',
    'export-tests': 'slate_export_contract_tests',
    'forge-tests': 'slate_forge_tests',
});

const SLATE_CLI_HELP = [
    'Usage: slate <command> [options]',
    '',
    'Unified Slate CLI for core atoms, composable flows, verification, and MCP.',
    '',
    'Commands:',
    '  instructions              Print the canonical Slate Frontier Architect system prompt',
    '  status                    Check LLM / Forge endpoint and trust status (slate_llm_status)',
    '  find                      Search nodes, flows, and notes (slate_find)',
    '  stub                      Define typed atomic stub(s) (slate_define_stub)',
    '  class                     Define class-as-frame stub (slate_define_class)',
    '  forge                     Batch-forge stub nodes with Tier-2 LLM (slate_forge_batch)',
    '  wire                      Wire a composable flow (slate_wire_flow)',
    '  run-flow                  Execute a flow and observe outputs/traces (slate_run_flow)',
    '  verify-flow               Run flow-level regression cases (slate_verify_flow)',
    '  scratchpad                Governed direct node override or sandbox file (slate_scratchpad)',
    '  audit-composition         Rank glue-heavy atoms to lift into flows (slate_audit_composition)',
    '  lift                      Deterministically lift a straight-line atom into a flow (slate_lift_to_flow)',
    '  check-updates / doctor    Check Slate version against slate.json and GitHub Pages master manifest',
    '  compile                   Deterministically compile nodes and flows (slate_compile)',
    '  verify                    Run 4-pillar Slate CI verification (slate_verify_ci)',
    '  layout                    Auto-arrange canvas layout deterministically (slate_auto_layout)',
    '  usage                     Inspect LLM forge usage ledger (slate_usage)',
    '  references                Query AST references / callers (slate_references)',
    '  export-tests              Export deterministic contract tests (slate_export_contract_tests)',
    '  forge-tests               Forge blind stub-only tests (slate_forge_tests)',
    '  call <tool>               Invoke any MCP tool by name',
    '  tools                     List all available MCP tools and JSON schemas',
    '  mcp                       Start the stdio JSON-RPC 2.0 MCP server',
    '',
    'Common options (forwarded to MCP/CLI handlers):',
    '  --workspace <dir>         Target Slate workspace directory (default: cwd)',
    '  --args <json>             Inline JSON object of arguments for tool commands',
    '  --args-file <path>        Path to JSON file of arguments (UTF-8 BOM safe)',
    '  --trust-workspace         Trust target workspace for forge/check execution',
    '  --approve-llm-pairing <p> Approve <endpoint>|<env:VAR|secret-storage> pairing',
    '  -h, --help                Show this help message',
].join('\n');

function loadExtensionModule(relOutPath) {
    const absPath = path.join(REPO_ROOT, 'vscode-extension', 'out', relOutPath);
    try {
        return require(absPath);
    } catch (error) {
        const err = new Error(
            `Slate extension build output missing ("${relOutPath}"). Run "npm --prefix vscode-extension run compile" first. (${error instanceof Error ? error.message : String(error)})`,
        );
        throw err;
    }
}

export async function runSlateCli(
    argv,
    io = {
        stdout: text => { process.stdout.write(text); },
        stderr: text => { process.stderr.write(text); },
        cwd: process.cwd(),
    },
) {
    const [cmd, ...rest] = argv;

    if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
        io.stdout(`${SLATE_CLI_HELP}\n`);
        return 0;
    }

    if (cmd === 'instructions') {
        if (rest.includes('--help') || rest.includes('-h')) {
            io.stdout('Usage: slate instructions\n\nPrints the canonical Slate Frontier Architect system prompt.\n');
            return 0;
        }
        try {
            const { SLATE_MCP_INSTRUCTIONS } = loadExtensionModule('mcp/slate_instructions.js');
            io.stdout(`${SLATE_MCP_INSTRUCTIONS}\n`);
            return 0;
        } catch (error) {
            io.stderr(`${error instanceof Error ? error.message : String(error)}\n`);
            return 1;
        }
    }

    if (cmd === 'verify') {
        try {
            const { runSlateVerifyCiCli } = loadExtensionModule('cli/slate_verify_ci.js');
            const verifyIo = {
                stdout: text => io.stdout(text.endsWith('\n') ? text : `${text}\n`),
                stderr: text => io.stderr(text.endsWith('\n') ? text : `${text}\n`),
            };
            return runSlateVerifyCiCli(rest, verifyIo);
        } catch (error) {
            io.stderr(`${error instanceof Error ? error.message : String(error)}\n`);
            return 1;
        }
    }

    let runSlateMcpCli;
    try {
        ({ runSlateMcpCli } = loadExtensionModule('mcp/slate_mcp_server.js'));
    } catch (error) {
        io.stderr(`${error instanceof Error ? error.message : String(error)}\n`);
        return 1;
    }

    if (cmd === 'tools') {
        return runSlateMcpCli(['--list-tools', ...rest], io);
    }

    if (cmd === 'mcp') {
        return runSlateMcpCli(rest, io);
    }

    if (cmd === 'call') {
        const [toolName, ...toolRest] = rest;
        if (!toolName || toolName.startsWith('-')) {
            io.stderr('Error: "slate call" requires a tool name (e.g., "slate call slate_compile --workspace .").\n');
            return 1;
        }
        return runSlateMcpCli(['--call', toolName, ...toolRest], io);
    }

    const mappedTool = SLATE_CLI_TOOL_MAP[cmd];
    if (mappedTool) {
        return runSlateMcpCli(['--call', mappedTool, ...rest], io);
    }

    io.stderr(`Unknown Slate command: "${cmd}". Run "slate --help" for available commands.\n`);
    return 1;
}

function isDirectInvocation() {
    if (!process.argv[1]) return false;
    try {
        return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
    } catch {
        return path.resolve(process.argv[1]) === __filename;
    }
}

if (isDirectInvocation()) {
    runSlateCli(process.argv.slice(2)).then(code => {
        if (code !== 0) process.exitCode = code;
    }).catch(error => {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
    });
}
