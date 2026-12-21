import { spawnSync } from 'child_process';

export type CompileFormatter = 'ruff';

export interface FormatDiagnostic {
    severity: 'error' | 'warning';
    message: string;
}

export interface FormatCompiledResult {
    files: Map<string, string>;
    diagnostics: FormatDiagnostic[];
}

export type FormatterRunner = (relPath: string, content: string, cwd: string) => {
    ok: boolean;
    output?: string;
    error?: string;
};

function defaultRuffRunner(relPath: string, content: string, cwd: string): {
    ok: boolean;
    output?: string;
    error?: string;
} {
    const res = spawnSync('ruff', ['format', '--stdin-filename', relPath, '-'], {
        input: content,
        encoding: 'utf8',
        cwd,
        timeout: 15_000,
        windowsHide: true,
    });
    if (res.error) {
        const code = (res.error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
            return {
                ok: false,
                error: 'ruff executable not found on PATH (install ruff or remove compile.formatter from slate.json).',
            };
        }
        return { ok: false, error: res.error.message };
    }
    if (res.status !== 0) {
        const detail = (res.stderr || res.stdout || `exit code ${res.status}`).trim();
        return { ok: false, error: detail };
    }
    return { ok: true, output: (res.stdout ?? '').replace(/\r\n/g, '\n') };
}

export interface FormatCompiledOptions {
    isTrusted?: boolean;
    runner?: FormatterRunner;
}

/**
 * Optionally format compiled output files deterministically (e.g. `compile.formatter: "ruff"`).
 * Used identically by `slate_compile`, `compileSlateFolder`, and `slate_verify_ci` so running
 * `ruff format src/` produces zero drift. External formatter execution is trust-gated.
 */
export function formatCompiledFiles(
    files: ReadonlyMap<string, string>,
    formatter: CompileFormatter | undefined,
    cwd: string,
    runnerOrOptions: FormatterRunner | FormatCompiledOptions = defaultRuffRunner,
): FormatCompiledResult {
    const runner = typeof runnerOrOptions === 'function'
        ? runnerOrOptions
        : (runnerOrOptions.runner ?? defaultRuffRunner);
    const isTrusted = typeof runnerOrOptions === 'function'
        ? true
        : (runnerOrOptions.isTrusted ?? false);
    const out = new Map<string, string>();
    const diagnostics: FormatDiagnostic[] = [];
    if (!formatter) {
        for (const [k, v] of files) out.set(k, v);
        return { files: out, diagnostics };
    }
    if (!isTrusted) {
        for (const [k, v] of files) out.set(k, v);
        diagnostics.push({
            severity: 'error',
            message: `compile.formatter="${formatter}" requires a trusted workspace (pass --trust-workspace or trust the VS Code workspace).`,
        });
        return { files: out, diagnostics };
    }
    for (const [relPath, content] of files) {
        if (formatter === 'ruff' && relPath.endsWith('.py')) {
            const formatted = runner(relPath, content, cwd);
            if (!formatted.ok || typeof formatted.output !== 'string') {
                diagnostics.push({
                    severity: 'error',
                    message: `compile.formatter="ruff" failed on "${relPath}": ${formatted.error ?? 'unknown error'}`,
                });
                out.set(relPath, content);
            } else {
                out.set(relPath, formatted.output);
            }
        } else {
            out.set(relPath, content);
        }
    }
    return { files: out, diagnostics };
}
