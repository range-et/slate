#!/usr/bin/env node
// Slate builds Slate: runs a Slate MCP tool against this repository's own `slate/` project.
//
//   node scripts/slate-selfhost.mjs compile [--dry-run]
//   node scripts/slate-selfhost.mjs tool <name> '<json args>' [--approve-llm-pairing <endpoint|env:VAR>]
//
// The self-hosted atoms live in slate/nodes/**/*.json: the frontier writes typed stubs + cases with
// slate_define_stub, the Tier-2 model forges bodies with slate_forge_batch, and slate_compile emits
// vscode-extension/src/generated/*.ts. Requires `npm --prefix vscode-extension run compile` so
// out/mcp/slate_mcp_server.js is current. Credential pairings are only approved when passed explicitly.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { SlateMcpServer } = require(path.join(repoRoot, 'vscode-extension', 'out', 'mcp', 'slate_mcp_server.js'));

const argv = process.argv.slice(2);
const approved = [];
for (let i = argv.indexOf('--approve-llm-pairing'); i >= 0; i = argv.indexOf('--approve-llm-pairing')) {
    if (!argv[i + 1]) { console.error('--approve-llm-pairing needs a value'); process.exit(2); }
    approved.push(argv[i + 1]);
    argv.splice(i, 2);
}
const [command = 'compile', ...rest] = argv;
let tool;
let args;
if (command === 'compile') {
    tool = 'slate_compile';
    args = rest.includes('--dry-run') ? { dryRun: true } : {};
} else if (command === 'tool' && rest[0]) {
    tool = rest[0];
    // `@path/to/args.json` reads the arguments from a file (avoids shell quoting issues).
    const raw = rest[1]?.startsWith('@') ? readFileSync(rest[1].slice(1), 'utf8') : rest[1];
    args = raw ? JSON.parse(raw) : {};
} else {
    console.error('usage: slate-selfhost.mjs compile [--dry-run] | tool <name> [json] [--approve-llm-pairing <key>]');
    process.exit(2);
}

const server = new SlateMcpServer(repoRoot, undefined, { isTrusted: true, approvedCredentialPairings: approved });
const result = await server.callTool(tool, args);
const text = result?.content?.map(item => item.text ?? '').join('\n') ?? JSON.stringify(result);
console.log(text);
let ok = !result?.isError;
try { ok = ok && JSON.parse(text).ok !== false; } catch { /* non-JSON tool output */ }
process.exit(ok ? 0 : 1);
