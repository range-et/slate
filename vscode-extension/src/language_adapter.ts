import { CppLanguageAdapter } from './adapters/cpp_language_adapter';
import { CSharpLanguageAdapter } from './adapters/csharp_language_adapter';
import { ProseLanguageAdapter } from './adapters/prose_language_adapter';
import { PythonLanguageAdapter } from './adapters/python_language_adapter';
import { TypeScriptLanguageAdapter } from './adapters/ts_language_adapter';
import { compileArduino, compileCpp } from './compile/cpp';
import { compileCSharp } from './compile/csharp';
import { compileProse } from './compile/prose';
import { compilePython, type CompileResult } from './compile/python';
import { compileTypeScript } from './compile/ts';
import type { CallableSignature } from './flow';
import type { SlateFlow } from './harness_protocol';
import {
    BaseLanguageAdapter,
    formatGeneratedHeaderForLanguage,
    GENERATED_HASH_HEADER,
    GENERATED_HASH_PREFIX,
    GENERATED_MD_HEADER,
    GENERATED_SLASH_HEADER,
    GENERATED_SLASH_PREFIX,
    GENERATED_TEX_HEADER,
    inferLanguageFromPath,
    isSlateGeneratedContent,
    normalizeCompileOutputPath,
    normalizeLanguage,
    tryNormalizeLanguage,
    type AdapterCapabilities,
    type BuildStubNodeOptions,
    type BuildStubNodeResult,
    type CandidateHoistResult,
    type CanonicalLanguage,
    type CheckNodeCodeOptions,
    type ClassFrameOptions,
    type CreateStubOptions,
    type Jpl60CheckResult,
    type LanguageAdapter,
    type SemanticCheckInput,
    type SemanticCheckResult,
    type SemanticDiagnostic,
    type SemanticProvider,
    type StubValidationResult,
    type UnitMetrics,
} from './language_types';
import { portArduinoProject, portCppProject } from './port/cpp_importer';
import { portCSharpProject } from './port/csharp_importer';
import { portProseProject } from './port/prose_importer';
import { portPythonProject, type PortReport } from './port/python_importer';
import { portTsProject } from './port/ts_importer';
export { sourceHash } from './python_adapter';
import type { SlateConfig, SlateNode } from './slate_model';

export {
    BaseLanguageAdapter,
    formatGeneratedHeaderForLanguage,
    GENERATED_HASH_HEADER,
    GENERATED_HASH_PREFIX,
    GENERATED_MD_HEADER,
    GENERATED_SLASH_HEADER,
    GENERATED_SLASH_PREFIX,
    GENERATED_TEX_HEADER,
    inferLanguageFromPath,
    isSlateGeneratedContent,
    normalizeCompileOutputPath,
    normalizeLanguage,
    tryNormalizeLanguage,
    type AdapterCapabilities,
    type BuildStubNodeOptions,
    type BuildStubNodeResult,
    type CandidateHoistResult,
    type CanonicalLanguage,
    type CheckNodeCodeOptions,
    type ClassFrameOptions,
    type CreateStubOptions,
    type Jpl60CheckResult,
    type LanguageAdapter,
    type SemanticCheckInput,
    type SemanticCheckResult,
    type SemanticDiagnostic,
    type SemanticProvider,
    type StubValidationResult,
    type UnitMetrics,
};

const BUILTIN_ADAPTER_FACTORIES: Readonly<Record<CanonicalLanguage, () => LanguageAdapter>> = {
    python: () => new PythonLanguageAdapter(),
    typescript: () => new TypeScriptLanguageAdapter('typescript'),
    javascript: () => new TypeScriptLanguageAdapter('javascript'),
    csharp: () => new CSharpLanguageAdapter(),
    cpp: () => new CppLanguageAdapter('cpp'),
    arduino: () => new CppLanguageAdapter('arduino'),
    prose: () => new ProseLanguageAdapter(),
};

const customAdapters = new Map<string, LanguageAdapter>();

/** Register a custom `LanguageAdapter` for a language key (returns an unregister callback). */
export function registerLanguageAdapter(languageKey: string, adapter: LanguageAdapter): () => void {
    const key = languageKey.trim().toLowerCase();
    const prev = customAdapters.get(key);
    customAdapters.set(key, adapter);
    return () => {
        if (prev !== undefined) customAdapters.set(key, prev);
        else customAdapters.delete(key);
    };
}

/** Return canonical registered built-in and custom language keys. */
export function listRegisteredLanguages(): string[] {
    return Array.from(new Set([...Object.keys(BUILTIN_ADAPTER_FACTORIES), ...customAdapters.keys()]));
}

/**
 * Try resolving a `LanguageAdapter` for any registered custom or canonical built-in language or file path.
 * Returns null when unknown.
 */
export function tryGetLanguageAdapter(languageOrPath: string | undefined | null): LanguageAdapter | null {
    if (!languageOrPath || typeof languageOrPath !== 'string') return null;
    const clean = languageOrPath.trim().toLowerCase();
    const customDirect = customAdapters.get(clean);
    if (customDirect) return customDirect;
    const lang = inferLanguageFromPath(languageOrPath) ?? tryNormalizeLanguage(languageOrPath);
    if (!lang) return null;
    return customAdapters.get(lang) ?? BUILTIN_ADAPTER_FACTORIES[lang]();
}

/**
 * Resolve a `LanguageAdapter` instance for any supported Slate language or file path.
 */
export function getLanguageAdapter(languageOrPath: string): LanguageAdapter {
    const resolved = tryGetLanguageAdapter(languageOrPath);
    if (!resolved) {
        normalizeLanguage(languageOrPath);
        throw new Error(`Unsupported language "${languageOrPath}".`);
    }
    return resolved;
}

/**
 * Detect the dominant canonical language from a map/record of project source files.
 */
export function detectProjectLanguage(
    files: ReadonlyMap<string, string> | Record<string, string>,
    fallback: CanonicalLanguage = 'python',
): CanonicalLanguage {
    const keys = files instanceof Map ? [...files.keys()] : Object.keys(files);
    const counts = new Map<CanonicalLanguage, number>();
    for (const key of keys) {
        const lang = inferLanguageFromPath(key);
        if (lang) {
            counts.set(lang, (counts.get(lang) ?? 0) + 1);
        }
    }
    if (counts.has('arduino')) return 'arduino';
    let best: CanonicalLanguage = fallback;
    let bestCount = 0;
    for (const [lang, count] of counts) {
        if (count > bestCount) {
            best = lang;
            bestCount = count;
        }
    }
    return best;
}

/**
 * Unified multi-language project importer dispatching across Python, TypeScript/JavaScript,
 * C#, C++/Arduino, and Markdown/LaTeX Prose.
 */
export function portProjectForLanguage(
    files: ReadonlyMap<string, string> | Record<string, string>,
    language?: string,
): {
    language: CanonicalLanguage;
    nodes: Map<string, SlateNode>;
    report: PortReport;
    config?: SlateConfig;
    flows?: Map<string, SlateFlow>;
} {
    const canonical = language
        ? normalizeLanguage(language)
        : detectProjectLanguage(files);
    const mapFiles = files instanceof Map
        ? new Map(files)
        : new Map(Object.entries(files));

    switch (canonical) {
        case 'python': {
            const res = portPythonProject(mapFiles);
            return { language: 'python', nodes: res.nodes, report: res.report };
        }
        case 'typescript':
        case 'javascript': {
            const res = portTsProject(mapFiles, canonical);
            return { language: canonical, nodes: res.nodes, report: res.report };
        }
        case 'csharp': {
            const res = portCSharpProject(mapFiles);
            return { language: 'csharp', nodes: res.nodes, report: res.report };
        }
        case 'cpp': {
            const res = portCppProject(mapFiles, 'cpp');
            return { language: 'cpp', nodes: res.nodes, report: res.report, config: res.config };
        }
        case 'arduino': {
            const res = portArduinoProject(mapFiles);
            return { language: 'arduino', nodes: res.nodes, report: res.report, config: res.config };
        }
        case 'prose': {
            const res = portProseProject(mapFiles);
            return {
                language: 'prose',
                nodes: res.nodes,
                report: res.report,
                config: res.config,
                flows: res.flows,
            };
        }
    }
}

/**
 * Unified multi-language project compiler dispatching across Python, TypeScript/JavaScript,
 * C#, C++/Arduino, and Prose (`.md`/`.tex`).
 */
export function compileProjectForLanguage(
    nodes: ReadonlyMap<string, SlateNode>,
    config: SlateConfig,
    flows: ReadonlyMap<string, SlateFlow> = new Map(),
    library: ReadonlyMap<string, CallableSignature> = new Map(),
    existingFiles?: ReadonlyMap<string, string> | Record<string, string>,
): CompileResult {
    const canonical = tryNormalizeLanguage(config.language) ?? 'python';
    switch (canonical) {
        case 'python':
            return compilePython(nodes, config, flows, library, { existingFiles });
        case 'typescript':
        case 'javascript':
            return compileTypeScript(nodes, config, flows, library, existingFiles);
        case 'csharp':
            return compileCSharp(nodes, config, flows, library, { existingFiles });
        case 'cpp':
            return compileCpp(nodes, config, flows, library, { existingFiles });
        case 'arduino':
            return compileArduino(nodes, config, flows, library, { existingFiles });
        case 'prose':
            return compileProse(nodes, config, flows, undefined, { existingFiles });
    }
}
