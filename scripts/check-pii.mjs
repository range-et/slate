#!/usr/bin/env node
/**
 * Slate PII & Secret Scan CLI wrapper.
 *
 * Delegates to compiled `vscode-extension/out/cli/slate_check_pii.js` so local
 * checks, `verify:baseline`, and GitHub Actions (`test.yml` & `slate-ci.yml`)
 * share one self-hosted source of truth (`slate/nodes/pii/` -> `pii_core.ts`).
 */

import { execSync } from 'child_process';
import fs from 'fs';
import { createRequire } from 'module';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

const ROOT = path.resolve(__dirname, '..');
const CLI_ENTRY = path.join(ROOT, 'vscode-extension', 'out', 'cli', 'slate_check_pii.js');

if (!fs.existsSync(CLI_ENTRY)) {
    execSync('npm --prefix vscode-extension run compile', {
        cwd: ROOT,
        stdio: 'inherit',
    });
}

const { runSlateCheckPiiCli } = require(CLI_ENTRY);
process.exit(runSlateCheckPiiCli(process.argv.slice(2)));
