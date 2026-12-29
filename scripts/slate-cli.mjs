#!/usr/bin/env node
import * as fs from 'fs';
import { createRequire } from 'module';
import * as path from 'path';
import { fileURLToPath } from 'url';

const __filename = (() => {
    const p = fileURLToPath(import.meta.url);
    try {
        return fs.realpathSync(p);
    } catch {
        return p;
    }
})();
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_EXTENSION_OUT_DIR = path.join(REPO_ROOT, 'vscode-extension', 'out');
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
    'verify-node': 'slate_verify_node',
    scratchpad: 'slate_scratchpad',
    'audit-composition': 'slate_audit_composition',
    lift: 'slate_lift_to_flow',
    'check-updates': 'slate_check_updates',
    doctor: 'slate_check_updates',
    'migrate-nodes': 'slate_migrate_nodes',
    'sync-hashes': 'slate_sync_hashes',
    compile: 'slate_compile',
    layout: 'slate_auto_layout',
    usage: 'slate_usage',
    references: 'slate_references',
    'export-tests': 'slate_export_contract_tests',
    'forge-tests': 'slate_forge_tests',
});

const SLATE_CLI_HELP = [
    'Usage: slate <command> [args] [options]',
    '',
    'Unified Slate CLI for core atoms, composable flows, verification, and MCP.',
    '',
    'Commands:',
    '  instructions                        Print the canonical Slate Frontier Architect system prompt',
    '  status [--endpoint <url>]           Check LLM / Forge endpoint and trust status (slate_llm_status)',
    '  find [query] [--scope <s>]          Search nodes, flows, and notes (slate_find)',
    '  stub                                Define typed atomic stub(s) (slate_define_stub)',
    '  class                               Define class-as-frame stub (slate_define_class)',
    '  forge [nodeId...] [--all-stubs]     Batch-forge stubs or patch existing nodes (--mode patch --patch <text>) (slate_forge_batch)',
    '  wire                                Wire a composable flow (slate_wire_flow)',
    '  run-flow <flow> [--inputs <json>]   Execute a flow and observe outputs/traces (slate_run_flow)',
    '  verify-flow [flow]                  Run flow-level regression cases (slate_verify_flow)',
    '  verify-node <nodeId...> [--dry-run] Verify edited node(s) and seal codeHash on pass (slate_verify_node)',
    '  scratchpad                          Direct verified node edit or sandbox file (slate_scratchpad)',
    '  audit-composition [--min-uses <n>]  Rank glue-heavy atoms to lift into flows (slate_audit_composition)',
    '  lift <nodeId> [--dry-run]           Deterministically lift a straight-line atom into a flow (slate_lift_to_flow)',
    '  check-updates / doctor              Check Slate version against slate.json and GitHub Pages master manifest',
    '  migrate-nodes [--dry-run]           Migrate legacy inline nodes to 1:1 paired <id>.<ext> + <id>.json files',
    '  sync-hashes [nodeId...] [--dry-run] Re-seal codeHash handshakes after out-of-band source edits',
    '  compile [--check] [--dry-run] [...] Deterministically compile (or check staleness of) nodes and flows (slate_compile)',
    '  verify                              Run 4-pillar Slate CI verification (slate_verify_ci)',
    '  layout [--dry-run]                  Auto-arrange canvas layout deterministically (slate_auto_layout)',
    '  usage [--recent-limit <n>]          Inspect LLM forge usage ledger (slate_usage)',
    '  references <nodeId>                 Query AST references / callers (slate_references)',
    '  export-tests [--dry-run]            Export deterministic contract tests (slate_export_contract_tests)',
    '  forge-tests [--dry-run]             Forge blind stub-only tests (slate_forge_tests)',
    '  call <tool>                         Invoke any MCP tool by name',
    '  tools                               List all available MCP tools and JSON schemas',
    '  mcp                                 Start the stdio JSON-RPC 2.0 MCP server',
    '',
    'Common options (forwarded to MCP/CLI handlers):',
    '  --workspace <dir>                   Target Slate workspace directory (default: cwd)',
    '  --allow-workspace <dir>             Allow additional workspace root for MCP routing (repeatable)',
    '  --args <json>                       Inline JSON object of arguments for tool commands',
    '  --args-file <path>                  Path to JSON file of arguments (UTF-8 BOM safe)',
    '  --trust-workspace                   Trust target workspace for forge/check execution',
    '  --approve-llm-pairing <p>           Approve <endpoint>|<env:VAR|secret-storage> pairing',
    '  -h, --help                          Show this help message',
].join('\n');

const GLOBAL_VALUE_FLAGS = new Set([
    '--workspace',
    '--allow-workspace',
    '--approve-llm-pairing',
    '--args',
    '--args-file',
]);

const GLOBAL_BOOL_FLAGS = new Set([
    '--trust-workspace',
    '--verbose',
    '--help',
    '-h',
]);

function isOptionToken(token) {
    return typeof token === 'string' && (token.startsWith('--') || /^-[a-zA-Z]/.test(token));
}

/**
 * Per-command shorthand argument specs so PowerShell / shell callers do not need
 * inline JSON escaping (`--args '{...}'`) for everyday commands (F-013).
 */
const COMMAND_SHORTHAND_SPECS = Object.freeze({
    find: {
        positional: [{ key: 'query', type: 'string' }],
        flags: {
            '--scope': { key: 'scope', type: 'string' },
            '--signature': { key: 'signature', type: 'string' },
            '--limit': { key: 'limit', type: 'posInt' },
            '--compact': { key: 'compact', type: 'bool', value: true },
            '--open-notes-only': { key: 'openNotesOnly', type: 'bool', value: true },
        },
    },
    'verify-flow': {
        positional: [{ key: 'flow', type: 'string' }],
        flags: {
            '--flow': { key: 'flow', type: 'string' },
            '--timeout-ms': { key: 'timeoutMs', type: 'posInt' },
        },
    },
    'verify-node': {
        variadicPositionalKey: 'nodeIds',
        flags: {
            '--dry-run': { key: 'write', type: 'bool', value: false },
            '--no-write': { key: 'write', type: 'bool', value: false },
            '--no-lint': { key: 'lint', type: 'bool', value: false },
            '--timeout-ms': { key: 'timeoutMs', type: 'posInt' },
            '--validate-call': { key: 'validateCall', type: 'string' },
        },
    },
    'run-flow': {
        positional: [{ key: 'flow', type: 'string' }],
        flags: {
            '--flow': { key: 'flow', type: 'string' },
            '--inputs': { key: 'inputs', type: 'jsonObject' },
            '--timeout-ms': { key: 'timeoutMs', type: 'posInt' },
        },
    },
    lift: {
        positional: [{ key: 'nodeId', type: 'string' }],
        flags: {
            '--node-id': { key: 'nodeId', type: 'string' },
            '--flow-id': { key: 'flowId', type: 'string' },
            '--dry-run': { key: 'dryRun', type: 'bool', value: true },
            '--remove-node': { key: 'removeNode', type: 'bool', value: true },
            '--overwrite': { key: 'overwrite', type: 'bool', value: true },
        },
    },
    compile: {
        positional: [],
        flags: {
            '--check': { key: 'check', type: 'bool', value: true },
            '--dry-run': { key: 'dryRun', type: 'bool', value: true },
            '--out-dir': { key: 'outDir', type: 'string' },
            '--modules': { key: 'modules', type: 'csv' },
            '--node-ids': { key: 'nodeIds', type: 'csv' },
        },
    },
    'audit-composition': {
        positional: [],
        flags: {
            '--min-uses': { key: 'minUses', type: 'nonNegInt' },
        },
    },
    references: {
        positional: [{ key: 'nodeId', type: 'string' }],
        flags: {
            '--node-id': { key: 'nodeId', type: 'string' },
        },
    },
    forge: {
        variadicPositionalKey: 'nodeIds',
        flags: {
            '--all-stubs': { key: 'allStubs', type: 'bool', value: true },
            '--candidates': { key: 'candidates', type: 'posInt' },
            '--max-revisions': { key: 'maxRevisions', type: 'nonNegInt' },
            '--concurrency': { key: 'concurrency', type: 'posInt' },
            '--no-verify': { key: 'verify', type: 'bool', value: false },
            '--no-write': { key: 'write', type: 'bool', value: false },
            '--dry-run': { key: 'write', type: 'bool', value: false },
            '--overwrite': { key: 'overwrite', type: 'bool', value: true },
            '--mode': { key: 'mode', type: 'string' },
            '--patch': { key: 'patchInstructions', type: 'string' },
            '--signature': { key: 'signature', type: 'string' },
            '--input-budget-tokens': { key: 'inputBudgetTokens', type: 'posInt' },
            '--preserve-check': { key: 'preserveCheck', type: 'bool', value: true },
            '--regenerate-check': { key: 'preserveCheck', type: 'bool', value: false },
            '--verbose': { key: 'verbose', type: 'bool', value: true },
            '--provider': { key: 'provider', type: 'string' },
            '--endpoint': { key: 'endpoint', type: 'string' },
            '--model': { key: 'model', type: 'string' },
            '--api-key-env': { key: 'apiKeyEnv', type: 'string' },
        },
    },
    layout: {
        positional: [],
        flags: {
            '--dry-run': { key: 'dryRun', type: 'bool', value: true },
            '--no-preserve-pinned': { key: 'preservePinned', type: 'bool', value: false },
        },
    },
    'check-updates': {
        positional: [],
        flags: {
            '--skip-remote': { key: 'skipRemote', type: 'bool', value: true },
            '--timeout-ms': { key: 'timeoutMs', type: 'posInt' },
        },
    },
    doctor: {
        positional: [],
        flags: {
            '--skip-remote': { key: 'skipRemote', type: 'bool', value: true },
            '--timeout-ms': { key: 'timeoutMs', type: 'posInt' },
        },
    },
    'migrate-nodes': {
        positional: [],
        flags: {
            '--dry-run': { key: 'dryRun', type: 'bool', value: true },
        },
    },
    'sync-hashes': {
        variadicPositionalKey: 'nodeIds',
        flags: {
            '--dry-run': { key: 'dryRun', type: 'bool', value: true },
        },
    },
    status: {
        positional: [],
        flags: {
            '--endpoint': { key: 'endpoint', type: 'string' },
            '--timeout-ms': { key: 'timeoutMs', type: 'posInt' },
        },
    },
    usage: {
        positional: [],
        flags: {
            '--recent-limit': { key: 'recentLimit', type: 'posInt' },
            '--node-limit': { key: 'nodeLimit', type: 'posInt' },
        },
    },
    'export-tests': {
        positional: [],
        flags: {
            '--dry-run': { key: 'dryRun', type: 'bool', value: true },
            '--with-conftest': { key: 'withConftest', type: 'bool', value: true },
            '--out-dir': { key: 'outDir', type: 'string' },
            '--modules': { key: 'modules', type: 'csv' },
            '--node-ids': { key: 'nodeIds', type: 'csv' },
        },
    },
    'forge-tests': {
        positional: [],
        flags: {
            '--dry-run': { key: 'dryRun', type: 'bool', value: true },
            '--out-dir': { key: 'outDir', type: 'string' },
            '--modules': { key: 'modules', type: 'csv' },
            '--node-ids': { key: 'nodeIds', type: 'csv' },
            '--provider': { key: 'provider', type: 'string' },
            '--endpoint': { key: 'endpoint', type: 'string' },
            '--model': { key: 'model', type: 'string' },
            '--api-key-env': { key: 'apiKeyEnv', type: 'string' },
        },
    },
});

function parseTypedFlagValue(flagName, rawValue, type) {
    if (type === 'string') {
        return rawValue;
    }
    if (type === 'posInt') {
        const num = Number(rawValue);
        if (!Number.isInteger(num) || num <= 0) {
            throw new Error(`Flag "${flagName}" requires a positive integer (got "${rawValue}").`);
        }
        return num;
    }
    if (type === 'nonNegInt') {
        const num = Number(rawValue);
        if (!Number.isInteger(num) || num < 0) {
            throw new Error(`Flag "${flagName}" requires a non-negative integer (got "${rawValue}").`);
        }
        return num;
    }
    if (type === 'csv') {
        const items = rawValue.split(',').map(s => s.trim()).filter(Boolean);
        if (items.length === 0) {
            throw new Error(`Flag "${flagName}" requires at least one non-empty value.`);
        }
        return items;
    }
    if (type === 'jsonObject') {
        let parsed;
        try {
            parsed = JSON.parse(rawValue.replace(/^\uFEFF/, ''));
        } catch (err) {
            throw new Error(`Flag "${flagName}" requires a valid JSON object (${err instanceof Error ? err.message : String(err)}).`);
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error(`Flag "${flagName}" must be a JSON object.`);
        }
        return parsed;
    }
    throw new Error(`Unsupported CLI flag type "${type}".`);
}

export function translateCommandArgs(cmd, rest) {
    const spec = COMMAND_SHORTHAND_SPECS[cmd];
    if (!spec) {
        return { forwarded: [...rest], shorthandArgs: null };
    }

    const forwarded = [];
    const shorthandArgs = {};
    let hasShorthand = false;
    let hasExplicitRawArgs = false;
    let positionalIdx = 0;

    for (let i = 0; i < rest.length; i++) {
        const token = rest[i];
        const eqIdx = token.startsWith('--') ? token.indexOf('=') : -1;
        const flagName = eqIdx > 0 ? token.slice(0, eqIdx) : token;
        const inlineValue = eqIdx > 0 ? token.slice(eqIdx + 1) : undefined;

        const flagSpec = spec.flags?.[flagName];
        if (flagSpec) {
            hasShorthand = true;
            if (flagSpec.type === 'bool') {
                if (inlineValue !== undefined) {
                    throw new Error(`Flag "${flagName}" does not take a value.`);
                }
                shorthandArgs[flagSpec.key] = flagSpec.value;
            } else {
                const nextToken = inlineValue !== undefined ? inlineValue : rest[i + 1];
                if (nextToken === undefined) {
                    throw new Error(`Flag "${flagName}" requires a value.`);
                }
                if (inlineValue === undefined && isOptionToken(nextToken)) {
                    throw new Error(`Flag "${flagName}" requires a value (got option "${nextToken}"; use "${flagName}=..." if the value starts with "-").`);
                }
                if (inlineValue === undefined) {
                    i += 1;
                }
                const parsed = parseTypedFlagValue(flagName, nextToken, flagSpec.type);
                if (flagSpec.type === 'csv') {
                    const prev = Array.isArray(shorthandArgs[flagSpec.key]) ? shorthandArgs[flagSpec.key] : [];
                    shorthandArgs[flagSpec.key] = [...prev, ...parsed];
                } else {
                    shorthandArgs[flagSpec.key] = parsed;
                }
            }
            continue;
        }

        if (GLOBAL_BOOL_FLAGS.has(flagName)) {
            if (inlineValue !== undefined) {
                throw new Error(`Flag "${flagName}" does not take a value.`);
            }
            forwarded.push(flagName);
            continue;
        }
        if (GLOBAL_VALUE_FLAGS.has(flagName)) {
            const val = inlineValue !== undefined ? inlineValue : rest[i + 1];
            if (val === undefined) {
                throw new Error(`Option "${flagName}" requires a value.`);
            }
            if (inlineValue === undefined && isOptionToken(val)) {
                throw new Error(`Option "${flagName}" requires a value (got option "${val}"; use "${flagName}=..." if the value starts with "-").`);
            }
            if (inlineValue === undefined) {
                i += 1;
            }
            if (flagName === '--args' || flagName === '--args-file') {
                hasExplicitRawArgs = true;
            }
            forwarded.push(flagName, val);
            continue;
        }

        if (token.startsWith('-')) {
            throw new Error(`Unknown option "${token}" for "slate ${cmd}". Run "slate --help" for usage.`);
        }

        if (spec.variadicPositionalKey) {
            hasShorthand = true;
            const prev = Array.isArray(shorthandArgs[spec.variadicPositionalKey])
                ? shorthandArgs[spec.variadicPositionalKey]
                : [];
            shorthandArgs[spec.variadicPositionalKey] = [...prev, token];
            continue;
        }

        const posSpec = spec.positional?.[positionalIdx];
        if (!posSpec) {
            throw new Error(`Unexpected positional argument "${token}" for "slate ${cmd}". Run "slate --help" for usage.`);
        }
        positionalIdx += 1;
        hasShorthand = true;
        shorthandArgs[posSpec.key] = parseTypedFlagValue(posSpec.key, token, posSpec.type);
    }

    if (hasShorthand && hasExplicitRawArgs) {
        throw new Error(`Cannot combine shorthand flags/positional arguments with --args or --args-file on "slate ${cmd}".`);
    }

    return {
        forwarded,
        shorthandArgs: hasShorthand ? shorthandArgs : null,
    };
}

export function loadExtensionModule(relOutPath, outDir = DEFAULT_EXTENSION_OUT_DIR) {
    const absPath = path.join(outDir, relOutPath);
    if (!fs.existsSync(absPath)) {
        throw new Error(
            `Slate extension build output missing ("${relOutPath}" at "${absPath}"). Run "npm --prefix vscode-extension run compile" first.`,
        );
    }
    try {
        return require(absPath);
    } catch (error) {
        const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
            ? error.code
            : undefined;
        const detail = error instanceof Error ? error.message : String(error);
        const stackArr = error && typeof error === 'object' && 'requireStack' in error && Array.isArray(error.requireStack)
            ? error.requireStack
            : [];
        const stackNote = stackArr.length > 0 ? ` [requireStack: ${stackArr.join(' -> ')}]` : '';
        if (code === 'MODULE_NOT_FOUND') {
            throw new Error(
                `Failed to load Slate extension module "${relOutPath}" (${absPath}): nested dependency missing (${detail})${stackNote}. Run "npm --prefix vscode-extension run compile" to refresh the bundled output.`,
            );
        }
        throw new Error(
            `Failed to load Slate extension module "${relOutPath}" (${absPath})${code ? ` [${code}]` : ''}: ${detail}${stackNote}`,
        );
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
        let translated;
        try {
            translated = translateCommandArgs(cmd, rest);
        } catch (error) {
            io.stderr(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
            return 1;
        }
        const cliArgs = ['--call', mappedTool, ...translated.forwarded];
        if (translated.shorthandArgs !== null) {
            cliArgs.push('--args', JSON.stringify(translated.shorthandArgs));
        }
        return runSlateMcpCli(cliArgs, io);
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
