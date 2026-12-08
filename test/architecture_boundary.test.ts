import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '..');

const CORE_ENGINE_FILES = [
    'vscode-extension/src/slate_model.ts',
    'vscode-extension/src/slate_folder.ts',
    'vscode-extension/src/ci_verifier.ts',
    'vscode-extension/src/generation.ts',
    'vscode-extension/src/batch_forge.ts',
    'vscode-extension/src/mcp/slate_mcp_server.ts',
    'vscode-extension/src/usage_index.ts',
    'vscode-extension/src/graph_analytics.ts',
    'vscode-extension/src/ci_baseline.ts',
    'vscode-extension/src/diagram_export.ts',
    'vscode-extension/src/incremental_cache.ts',
] as const;

const BROWSER_CONTRACT_FILES = [
    'vscode-extension/src/harness_protocol.ts',
    'vscode-extension/src/language_types.ts',
    'vscode-extension/src/slate_model.ts',
    'vscode-extension/src/graph_analytics.ts',
    'vscode-extension/src/diagram_export.ts',
] as const;

const FORBIDDEN_CORE_ADAPTER_IMPORTS = [
    /from\s+['"][^'"]*(?:python_adapter|ts_adapter|cpp_adapter|csharp_adapter|prose_adapter)['"]/,
    /from\s+['"]\.\.?\/(?:adapters|compile|port)\/[^'"]+['"]/,
    /from\s+['"]typescript['"]/,
    /from\s+['"]@lezer\/(?:python|common)['"]/,
];

const FORBIDDEN_LANGUAGE_BRANCHES = [
    /\b(?:isTsLikeLanguage|tsLang|tsMode|forgeLanguageKind|batchForgeLanguage)\b/,
    /[!=]==?\s*['"](?:python|typescript|javascript|csharp|cpp|arduino|prose)['"]/,
    /['"](?:python|typescript|javascript|csharp|cpp|arduino|prose)['"]\s*[!=]==?/,
];

const FORBIDDEN_NODE_BUILTINS = /from\s+['"](?:node:)?(?:fs|fs\/promises|path|crypto|os|child_process|module|http|https)['"]/;

describe('Core Engine <-> LanguageAdapter architecture boundaries (#70)', () => {
    it.each(CORE_ENGINE_FILES)('%s imports no concrete language adapters or parsers directly', relPath => {
        const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
        const violations: string[] = [];
        for (const [idx, line] of content.split(/\r?\n/).entries()) {
            if (FORBIDDEN_CORE_ADAPTER_IMPORTS.some(pattern => pattern.test(line))) {
                violations.push(`line ${idx + 1}: ${line.trim()}`);
            }
        }
        expect(violations).toEqual([]);
    });

    it.each([...CORE_ENGINE_FILES, 'vscode-extension/src/flow.ts'])('%s contains no canonical language branching', relPath => {
        const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
        const violations: string[] = [];
        for (const [idx, line] of content.split(/\r?\n/).entries()) {
            const trimmed = line.trim();
            if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
            if (FORBIDDEN_LANGUAGE_BRANCHES.some(pattern => pattern.test(line))) {
                violations.push(`line ${idx + 1}: ${trimmed}`);
            }
        }
        expect(violations).toEqual([]);
    });

    it('flow.ts imports no concrete language adapters, compilers, or TypeScript parser', () => {
        const content = fs.readFileSync(path.join(REPO_ROOT, 'vscode-extension/src/flow.ts'), 'utf8');
        const violations: string[] = [];
        for (const [idx, line] of content.split(/\r?\n/).entries()) {
            if (
                /from\s+['"][^'"]*(?:python_adapter|ts_adapter|cpp_adapter|csharp_adapter|prose_adapter)['"]/.test(line)
                || /from\s+['"]\.\.?\/(?:adapters|compile|port)\/[^'"]+['"]/.test(line)
                || /from\s+['"]typescript['"]/.test(line)
            ) {
                violations.push(`line ${idx + 1}: ${line.trim()}`);
            }
        }
        expect(violations).toEqual([]);
    });

    it.each(BROWSER_CONTRACT_FILES)('%s stays browser-safe with zero Node built-in imports', relPath => {
        const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
        const violations: string[] = [];
        for (const [idx, line] of content.split(/\r?\n/).entries()) {
            if (FORBIDDEN_NODE_BUILTINS.test(line)) {
                violations.push(`line ${idx + 1}: ${line.trim()}`);
            }
        }
        expect(violations).toEqual([]);
    });
});
