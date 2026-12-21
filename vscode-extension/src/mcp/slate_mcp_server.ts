import * as fs from 'fs/promises';
import * as http from 'http';
import * as path from 'path';
import * as readline from 'readline';
import { randomUUID } from 'crypto';
import { z } from 'zod';

import { withFileLock, writeFileAtomic } from '../atomic_fs';
import { batchForgeWorkspace, compactBatchForgeResult } from '../batch_forge';
import { formatCompiledFiles } from '../compile_formatter';
import { exportContractTests, forgeBlindTests } from '../contract_tests';
import {
    migrateWorkspaceNodesToPaired,
    pairedCodeRelPath,
    readNodeFromDisk,
    syncWorkspaceCodeHashes,
    writePairedNodeToDisk,
} from '../node_storage';
import { ForgeJobManager } from '../forge_jobs';
import { UsageLedger } from '../usage_ledger';
import { verifyProjectCi, validateNodeAst } from '../ci_verifier';
import {
    addRegion, assertSafeFlowId, connect, disconnect, emptyFlow, FLOWS_DIR, flowIdForPath, flowSignature, MAIN_FLOW,
    parseEndpoint, pathForFlowId, removeInstances, removeRegion, serializeFlow, parseFlow, unitSignature
} from '../flow';
import { liftStraightLineNodeToFlow, type LiftCallTarget } from '../flow_lifter';
import { runFlow } from '../flow_runner';
import { runFlowGuardrails } from '../guardrails_runner';
import { runNodeVerification } from '../verification_runner';
import { buildOverrideProvenance, isScratchpadOverride, sanitizeSandboxName } from '../generated/scratchpad_core';
import { classifyGlueSeverity, scoreGlueCandidate } from '../generated/composition_audit_core';
import { compareSemver, evaluateVersionStatus } from '../generated/version_core';
import {
    assertSafeNodeId, classFrameFromHeader, CONFIG_PATH, DEFAULT_NODE_LANGUAGE, emptyLayout, extractClassFrameMetadata, indexNode, LAYOUT_PATH, NODES_DIR,
    nodeIdForPath, parseConfig, parseLayout, parseNode,
    pathForNodeId, serializeConfig, serializeLayout, serializeNode,
    validateNodeStub, validateStubBody,
    type SlateConfig, type SlateLayout, type SlateLlmConfig, type SlateLlmProvider,
    type SlateNode, type StubValidationResult
} from '../slate_folder';
import type { BoardNote, FlowInstance, FlowPort, FlowRegion, FlowWire, HarnessDocument, HarnessFlow, SlateFlow, TestCase } from '../harness_protocol';
import { compileProjectForLanguage, getLanguageAdapter, listRegisteredLanguages, tryGetLanguageAdapter } from '../language_adapter';
import { isSlateGeneratedContent, normalizeCompileOutputPath, RESERVED_OUTPUT_ROOTS } from '../language_types';
import { checkLlamaHealth, credentialPairingKey, DEFAULT_OPENROUTER_MODEL, evaluateProjectCredentialAccess, inferProviderFromEndpoint, resolveLlmConfig, validateLlmEndpointUrl, type LlmConfigInput } from '../llama_transport';
import { LIVE_BRIDGE_TOKEN_HEADER, readValidatedLiveBridgeRecord } from '../live_bridge';
import { assertPathInsideRealDir, assertSafeCompileOutDir, caseCollisionKey } from '../path_safety';
import { buildUsageIndex } from '../usage_index';
import {
    analyzeProjectGraph,
    computeClassCohesion,
    queryBlastRadius,
    rankHotspots,
} from '../graph_analytics';
import {
    bestGridColumns,
    classFrameColumns,
    layoutGrid,
    shelfPack,
    type LayoutSize,
} from '../generated/layout_core';
import {
    buildCiBaselineSnapshot,
    diffCiBaseline,
    parseCiBaselineSnapshot,
    renderCiDeltaMarkdown,
} from '../ci_baseline';
import type { UnitMetrics } from '../harness_protocol';

import {
    SLATE_INSTRUCTIONS_PROMPT_NAME,
    SLATE_INSTRUCTIONS_URI,
    SLATE_MCP_INSTRUCTIONS,
} from './slate_instructions';

export const SLATE_TOOL_VERSION = '0.2.0';
export const SLATE_MASTER_VERSION_URL = 'https://range-et.github.io/slate/version.json';

export {
    SLATE_INSTRUCTIONS_PROMPT_NAME,
    SLATE_INSTRUCTIONS_URI,
    SLATE_MCP_INSTRUCTIONS,
    validateStubBody,
    type StubValidationResult,
};

export interface SlateMcpServerOptions {
    isTrusted?: boolean;
    approvedCredentialPairings?: ReadonlySet<string> | readonly string[];
    allowedWorkspaces?: readonly string[];
    versionManifestUrl?: string;
    bridgeDir?: string;
}

export interface SlateMcpBridge {
    focusCamera?(options: {
        target?: string;
        region?: { x: number; y: number; width?: number; height?: number };
        zoom?: number;
        duration?: number;
    }): Promise<boolean>;
    onStubDefined?(nodeId: string): Promise<void>;
    onFlowWired?(flowId: string): Promise<void>;
    onNotesPlaced?(): Promise<void>;
    isWorkspaceTrusted?(): boolean;
    getApprovedCredentialPairings?(): ReadonlySet<string> | readonly string[];
    getLlamaConfig?(): LlmConfigInput & { endpoint: string; model: string; timeoutSeconds?: number };
    setLlamaConfig?(config: LlmConfigInput): Promise<void>;
}

export interface JsonRpcRequest {
    jsonrpc: '2.0';
    id?: number | string | null;
    method: string;
    params?: Record<string, unknown>;
}

export interface JsonRpcSuccessResponse {
    jsonrpc: '2.0';
    id: number | string | null;
    result: unknown;
}

export interface JsonRpcErrorResponse {
    jsonrpc: '2.0';
    id: number | string | null;
    error: {
        code: number;
        message: string;
        data?: unknown;
    };
}

export interface McpToolCallResult {
    content: Array<{
        type: 'text';
        text: string;
    }>;
    isError?: boolean;
}

const WORKSPACE_ARG_SCHEMA = {
    type: 'string',
    description: 'Optional absolute path to a target Slate workspace directory. Overrides the server default workspace for this call.',
};

const RAW_MCP_TOOLS = [
    {
        name: 'slate_find',
        description: 'Search nodes, flows, and spatial notes by query, signature, or folder scope in the active Slate project.',
        inputSchema: {
            type: 'object',
            properties: {
                query: {
                    type: 'string',
                    description: 'Search query to match against node names, signatures, intents, contracts, notes, and flow instances.',
                },
                scope: {
                    type: 'string',
                    description: 'Optional filter: "all" (default), "nodes", "flows", "notes", or a folder path prefix.',
                },
                signature: {
                    type: 'string',
                    description: 'Optional filter matching parameter or return type annotations.',
                },
            },
        },
    },
    {
        name: 'slate_focus',
        description: 'Pan and zoom the live Slate XYFlow canvas camera to center on a target node, note, flow, or bounding region in real time.',
        inputSchema: {
            type: 'object',
            properties: {
                target: {
                    type: 'string',
                    description: 'ID or name of the target node, note, or flow instance to focus on.',
                },
                region: {
                    type: 'object',
                    description: 'Optional bounding box region to center: { x, y, width, height } or center point { x, y }.',
                    properties: {
                        x: { type: 'number' },
                        y: { type: 'number' },
                        width: { type: 'number' },
                        height: { type: 'number' },
                    },
                    required: ['x', 'y'],
                },
                zoom: {
                    type: 'number',
                    description: 'Target zoom level (e.g. 1.0 or 1.2).',
                },
                duration: {
                    type: 'number',
                    description: 'Smooth transition animation duration in milliseconds (default 300).',
                },
            },
        },
    },
    {
        name: 'slate_place_notes',
        description: 'Create or update spatial design notes on the Slate canvas (saved to layout.json).',
        inputSchema: {
            type: 'object',
            properties: {
                id: {
                    type: 'string',
                    description: 'Optional note ID. If provided and note exists, updates it; otherwise creates a new note.',
                },
                title: {
                    type: 'string',
                    description: 'Note title.',
                },
                body: {
                    type: 'string',
                    description: 'Note markdown or text body.',
                },
                attachedTo: {
                    type: 'string',
                    description: 'Optional node or unit ID to attach this note to.',
                },
                position: {
                    type: 'object',
                    properties: {
                        x: { type: 'number' },
                        y: { type: 'number' },
                    },
                    required: ['x', 'y'],
                    description: 'Canvas position for the note.',
                },
                notes: {
                    type: 'array',
                    description: 'Batch of notes to create/update.',
                    items: {
                        type: 'object',
                        properties: {
                            id: { type: 'string' },
                            title: { type: 'string' },
                            body: { type: 'string' },
                            attachedTo: { type: 'string' },
                            position: {
                                type: 'object',
                                properties: { x: { type: 'number' }, y: { type: 'number' } },
                                required: ['x', 'y'],
                            },
                        },
                        required: ['title', 'body'],
                    },
                },
            },
        },
    },
    {
        name: 'slate_define_stub',
        description: 'Define typed atomic stubs (name, signature, intent, contract, cases) in slate/nodes/**/*.json for Python or TypeScript/JavaScript/Prose. Strictly refuses arbitrary body implementations and supports splitting oversized (>60-line) nodes into smaller atomic stubs.',
        inputSchema: {
            type: 'object',
            properties: {
                name: {
                    type: 'string',
                    description: 'Node name / identifier (e.g. "clamp" or "math/clamp"). If "module" is also provided and "name" contains no "/", the node ID is normalized to "<module>/<name>".',
                },
                module: {
                    type: 'string',
                    description: 'Optional module folder prefix (e.g. "math" or "physics/mesh"). Combined with "name" as "<module>/<name>" when "name" has no "/".',
                },
                signature: {
                    type: 'string',
                    description: 'Typed signature (e.g. "def clamp(value: int, lower: int, upper: int) -> int" or "export function clamp(value: number, lower: number, upper: number): number").',
                },
                intent: {
                    type: 'string',
                    description: 'High-level intent describing what the atomic node must do.',
                },
                language: {
                    type: 'string',
                    enum: listRegisteredLanguages().filter(k => getLanguageAdapter(k).capabilities.stubs),
                    description: 'Optional target language (defaults to slate.json project language).',
                },
                kind: {
                    type: 'string',
                    enum: ['type'],
                    description: 'Optional node kind ("type" for TypeScript interface or type alias declarations).',
                },
                exported: {
                    type: 'boolean',
                    description: 'Optional export flag for TypeScript/JavaScript declarations.',
                },
                defaultExport: {
                    type: 'boolean',
                    description: 'Optional default export flag for TypeScript/JavaScript declarations.',
                },
                extension: {
                    type: 'string',
                    description: 'Optional TypeScript/JavaScript source extension (e.g. ".ts", ".tsx", ".js", ".jsx").',
                },
                modulePath: {
                    type: 'string',
                    description: 'Optional source module path hint used when compiling multi-file TypeScript/JavaScript modules.',
                },
                contract: {
                    type: 'string',
                    description: 'Optional contract (preconditions, postconditions, invariants).',
                },
                context: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Optional list of node dependency IDs.',
                },
                imports: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Optional external import statements required by this node (e.g. ["import math"]). Internal slate.* imports are rejected.',
                },
                cases: {
                    type: 'array',
                    description: 'Optional structured test cases. Prefer structured objects ({ inputs, expected, error, approx }) over raw code strings. Python string/code cases must follow the safe-case grammar: literals, simple assignments, simple list comprehensions, calls to the target/owning class or built-ins (range, int, set, len, list, tuple, sorted, abs, pytest.approx), and "with pytest.raises(<BuiltinError>):" without match= or arbitrary method calls.',
                    items: {
                        oneOf: [
                            { type: 'string' },
                            {
                                type: 'object',
                                properties: {
                                    id: { type: 'string' },
                                    name: { type: 'string' },
                                    description: { type: 'string' },
                                    input: { type: ['object', 'array'] },
                                    inputs: { type: ['object', 'array'] },
                                    expected: {},
                                    error: { type: 'string', description: 'Expected exception class name (e.g. "ValueError").' },
                                    expectedError: { type: 'string', description: 'Alias for "error".' },
                                    approx: { type: ['boolean', 'number'], description: 'Use approximate float matching (boolean or numeric abs tolerance).' },
                                    code: { type: 'string', description: 'Explicit assertion expression/line.' },
                                },
                            },
                        ],
                    },
                },
                body: {
                    type: 'string',
                    description: 'Optional stub body (Python: "pass", "...", or "raise NotImplementedError(...)"; TS/JS: empty or "throw new Error(...)"). Non-stub implementation code is strictly rejected.',
                },
                classOwner: {
                    type: 'string',
                    description: 'Optional owning class frame node ID (from slate_define_class) when defining an owned method node.',
                },
                owner: {
                    type: 'string',
                    description: 'Alias for classOwner.',
                },
                position: {
                    type: 'object',
                    properties: { x: { type: 'number' }, y: { type: 'number' } },
                    required: ['x', 'y'],
                    description: 'Canvas position.',
                },
                splitFrom: {
                    type: 'string',
                    description: 'Optional ID of an existing node being split/decomposed into this stub.',
                },
                stubs: {
                    type: 'array',
                    description: 'Batch of stubs when decomposing an oversized node into multiple smaller stubs.',
                    items: {
                        type: 'object',
                        properties: {
                            name: { type: 'string' },
                            module: { type: 'string' },
                            signature: { type: 'string' },
                            intent: { type: 'string' },
                            language: { type: 'string', enum: listRegisteredLanguages().filter(k => getLanguageAdapter(k).capabilities.stubs) },
                            kind: { type: 'string', enum: ['type'] },
                            exported: { type: 'boolean' },
                            defaultExport: { type: 'boolean' },
                            extension: { type: 'string' },
                            modulePath: { type: 'string' },
                            contract: { type: 'string' },
                            context: { type: 'array', items: { type: 'string' } },
                            imports: { type: 'array', items: { type: 'string' } },
                            classOwner: { type: 'string' },
                            owner: { type: 'string' },
                            cases: {
                                type: 'array',
                                items: {
                                    oneOf: [
                                        { type: 'string' },
                                        {
                                            type: 'object',
                                            properties: {
                                                id: { type: 'string' },
                                                name: { type: 'string' },
                                                description: { type: 'string' },
                                                input: { type: ['object', 'array'] },
                                                inputs: { type: ['object', 'array'] },
                                                expected: {},
                                                error: { type: 'string' },
                                                expectedError: { type: 'string' },
                                                approx: { type: ['boolean', 'number'] },
                                                code: { type: 'string' },
                                            },
                                        },
                                    ],
                                },
                            },
                            body: { type: 'string' },
                            position: {
                                type: 'object',
                                properties: { x: { type: 'number' }, y: { type: 'number' } },
                            },
                        },
                        required: ['name', 'signature', 'intent'],
                    },
                },
            },
        },
    },
    {
        name: 'slate_define_class',
        description: 'Define a class frame container node (kind: "class") holding the class header, decorators, bases, and typed fields/properties in slate/nodes/**/*.json (no methods allowed inside the frame; methods live in owned method nodes via slate_define_stub with owner).',
        inputSchema: {
            type: 'object',
            properties: {
                name: {
                    type: 'string',
                    description: 'Class node ID (e.g. "ConvBlock" or "models/ConvBlock").',
                },
                signature: {
                    type: 'string',
                    description: 'Class header (e.g. "class ConvBlock(nn.Module)" or "export class Graph").',
                },
                intent: {
                    type: 'string',
                    description: 'High-level intent describing the class responsibility.',
                },
                language: {
                    type: 'string',
                    enum: listRegisteredLanguages().filter(k => getLanguageAdapter(k).capabilities.classFrames),
                    description: 'Optional class language (defaults to slate.json project language).',
                },
                modulePath: {
                    type: 'string',
                    description: 'Optional TypeScript/JavaScript module output path (e.g. "graph.ts").',
                },
                extension: {
                    type: 'string',
                    description: 'Optional TypeScript/JavaScript source extension (e.g. ".ts", ".tsx", ".js", ".jsx").',
                },
                exported: {
                    type: 'boolean',
                    description: 'Optional export flag for TypeScript/JavaScript class frames.',
                },
                defaultExport: {
                    type: 'boolean',
                    description: 'Optional default export flag for TypeScript/JavaScript class frames.',
                },
                contract: {
                    type: 'string',
                    description: 'Optional class invariants and behavioral contract.',
                },
                decorators: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Optional class decorators (e.g. ["@dataclass"]).',
                },
                fields: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Optional class/struct property declarations (e.g. ["dim: int", "scale: float = 1.0"]).',
                },
                imports: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Optional external imports needed by the class header or field annotations.',
                },
                context: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Optional context dependency node IDs.',
                },
                position: {
                    type: 'object',
                    properties: { x: { type: 'number' }, y: { type: 'number' } },
                    required: ['x', 'y'],
                    description: 'Canvas position for the class frame.',
                },
            },
            required: ['name', 'signature', 'intent'],
        },
    },
    {
        name: 'slate_wire_flow',
        description: 'Connect typed dataflow wires and declare flow input/output ports deterministically via flow.ts and layout.json.',
        inputSchema: {
            type: 'object',
            properties: {
                flow: {
                    type: 'string',
                    description: 'Flow ID to wire (defaults to "main").',
                },
                inputs: {
                    type: 'array',
                    description: 'Optional flow input ports (replaces existing inputs when provided; preserved when omitted).',
                    items: {
                        type: 'object',
                        properties: {
                            name: { type: 'string', description: 'Valid identifier port name.' },
                            annotation: { type: ['string', 'null'], description: 'Optional type annotation.' },
                        },
                        required: ['name'],
                        additionalProperties: false,
                    },
                },
                outputs: {
                    type: 'array',
                    description: 'Optional flow output ports (replaces existing outputs when provided; preserved when omitted).',
                    items: {
                        type: 'object',
                        properties: {
                            name: { type: 'string', description: 'Valid identifier port name.' },
                            annotation: { type: ['string', 'null'], description: 'Optional type annotation.' },
                        },
                        required: ['name'],
                        additionalProperties: false,
                    },
                },
                instances: {
                    type: 'array',
                    description: 'Optional instances to add/ensure in the flow.',
                    items: {
                        type: 'object',
                        properties: {
                            id: { type: 'string' },
                            node: { type: 'string' },
                            kind: { type: 'string', enum: ['value'] },
                            value: { type: 'string' },
                            position: {
                                type: 'object',
                                properties: { x: { type: 'number' }, y: { type: 'number' } },
                            },
                        },
                        required: ['id'],
                    },
                },
                wires: {
                    type: 'array',
                    description: 'Wires to add to the flow.',
                    items: {
                        type: 'object',
                        properties: {
                            from: { type: 'string' },
                            to: { type: 'string' },
                        },
                        required: ['from', 'to'],
                    },
                },
                disconnect: {
                    type: 'array',
                    description: 'Wires to disconnect.',
                    items: {
                        type: 'object',
                        properties: {
                            from: { type: 'string' },
                            to: { type: 'string' },
                        },
                        required: ['from', 'to'],
                    },
                },
                removeInstances: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Instance IDs to remove from the flow.',
                },
                regions: {
                    type: 'array',
                    description: 'Optional control-flow regions (branch, foreach, repeat) to add or update in the flow.',
                    items: {
                        type: 'object',
                        properties: {
                            id: { type: 'string' },
                            kind: { type: 'string', enum: ['branch', 'foreach', 'repeat'] },
                            label: { type: 'string' },
                            conditionPort: { type: 'string' },
                            thenFlow: { type: 'string' },
                            elseFlow: { type: 'string' },
                            bodyFlow: { type: 'string' },
                            collectionPort: { type: 'string' },
                            itemPort: { type: 'string' },
                            indexPort: { type: 'string' },
                            maxIterations: { type: 'integer', minimum: 1 },
                            statePorts: { type: 'array', items: { type: 'string' } },
                            position: {
                                type: 'object',
                                properties: { x: { type: 'number' }, y: { type: 'number' } },
                            },
                        },
                        required: ['id', 'kind'],
                    },
                },
                removeRegions: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Region IDs to remove from the flow (and prune connected wires).',
                },
                cases: {
                    type: 'array',
                    description: 'Optional structured regression test cases for this flow (replaces existing cases when provided; preserved when omitted).',
                    items: {
                        type: 'object',
                        properties: {
                            id: { type: 'string' },
                            description: { type: 'string' },
                            inputs: { type: 'object' },
                            expected: {},
                            error: { type: 'string' },
                        },
                        required: ['inputs'],
                    },
                },
                async: {
                    type: 'boolean',
                    description: 'When true, emits the compiled flow as an async function.',
                },
            },
        },
    },
    {
        name: 'slate_run_flow',
        description: 'Execute a composed Slate flow deterministically through the trusted flow runner and return flow outputs and per-wire trace values.',
        inputSchema: {
            type: 'object',
            properties: {
                flow: {
                    type: 'string',
                    description: 'Flow ID to execute (defaults to "main").',
                },
                inputs: {
                    type: 'object',
                    description: 'Input values keyed by flow input port name.',
                },
                timeoutMs: {
                    type: 'number',
                    description: 'Optional execution timeout in milliseconds (default 10000).',
                },
            },
        },
    },
    {
        name: 'slate_verify_flow',
        description: 'Run structured flow test cases (guardrails) for a specific flow or all flows in the workspace that declare cases.',
        inputSchema: {
            type: 'object',
            properties: {
                flow: {
                    type: 'string',
                    description: 'Optional Flow ID to verify. When omitted, verifies all flows in slate/flows/ that declare cases.',
                },
                timeoutMs: {
                    type: 'number',
                    description: 'Optional per-case execution timeout in milliseconds (default 10000).',
                },
            },
        },
    },
    {
        name: 'slate_usage',
        description: 'Summarize the per-project token usage ledger (.slate/usage/ledger.jsonl): session, today and all-time prompt/completion tokens, provider cost, tokens wasted on failed attempts, and breakdowns by model, operation and node. Counts reflect Tier-2 forge/describe/generate requests made through Slate, not the calling frontier model\'s own usage.',
        inputSchema: {
            type: 'object',
            properties: {
                recentLimit: { type: 'number', description: 'Most recent records to include (0-200, default 20).' },
                nodeLimit: { type: 'number', description: 'Top nodes by tokens to include (0-100, default 10).' },
            },
        },
    },
    {
        name: 'slate_llm_status',
        description: 'Inspect reachability, provider, endpoint, model, API-key presence (non-secret), and available models for the configured LLM server (llama.cpp, Ollama, OpenRouter, LM Studio, vLLM).',
        inputSchema: {
            type: 'object',
            properties: {
                endpoint: {
                    type: 'string',
                    description: 'Optional override endpoint URL to test reachability against.',
                },
                timeoutMs: {
                    type: 'number',
                    description: 'Optional timeout in milliseconds (default 3000).',
                },
            },
        },
    },
    {
        name: 'slate_configure_llm',
        description: 'Configure the LLM provider, endpoint, model, and non-secret env-var auth settings for Slate component forge (llama.cpp, Ollama, OpenRouter, or OpenAI-compatible). Never accepts raw API keys.',
        inputSchema: {
            type: 'object',
            properties: {
                provider: {
                    type: 'string',
                    enum: ['llama.cpp', 'ollama', 'openrouter', 'openai-compatible'],
                    description: 'Optional LLM provider kind.',
                },
                endpoint: {
                    type: 'string',
                    description: 'The HTTP/HTTPS URL of the OpenAI-compatible LLM server (e.g. "http://127.0.0.1:8080", "http://127.0.0.1:11434/v1", or "https://openrouter.ai/api/v1").',
                },
                model: {
                    type: 'string',
                    description: 'Optional model identifier (e.g. "qwen/qwen3-coder-next", "qwen/qwen3-coder-30b-a3b-instruct", "qwen2.5-coder:7b", or "local").',
                },
                apiKeyEnv: {
                    type: 'string',
                    description: 'Environment variable name holding the Bearer API key (e.g. "OPENROUTER_API_KEY"). Raw secrets are rejected.',
                },
                concurrency: {
                    type: 'number',
                    description: 'Optional batch forge concurrency (1-16, default 3).',
                },
                outputTokens: {
                    type: 'number',
                    description: 'Optional max completion output tokens (>= 64, default 1536).',
                },
                contextWindow: {
                    type: 'number',
                    description: 'Optional context window tokens (>= 1024, default 4096).',
                },
                timeoutSeconds: {
                    type: 'number',
                    description: 'Optional request timeout in seconds (>= 5, default 120).',
                },
                writeToProject: {
                    type: 'boolean',
                    description: 'When true, persist non-secret llm settings into slate/slate.json.',
                },
            },
        },
    },
    {
        name: 'slate_forge_batch',
        description: 'Statelessly batch-forge atomic stub nodes in topological dependency waves using bounded <=600-token micro-packets, JPL-60 validation, language-appropriate verification (Pydantic+pytest or strict tsc+node), bounded revision retries, optional Best-of-N deterministic selection (forge.policy: mutation -> complexity -> loc -> tokens), and optional Jev-style typed decision review.',
        inputSchema: {
            type: 'object',
            properties: {
                nodeIds: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Optional list of node IDs to forge. If omitted, forges all unlocked unimplemented atomic stubs (Python, TypeScript, JavaScript).',
                },
                allStubs: {
                    type: 'boolean',
                    description: 'When true (or when nodeIds is omitted), select all unlocked unimplemented atomic stubs (Python, TypeScript, JavaScript).',
                },
                concurrency: {
                    type: 'number',
                    description: 'Optional parallel worker count (1-16, default from config or 3).',
                },
                candidates: {
                    type: 'number',
                    description: 'Optional Best-of-N candidate count per stub (1-8, overrides slate.json forge.policy.candidates; passing candidates are ranked deterministically by forge.policy.metric).',
                },
                maxRevisions: {
                    type: 'number',
                    description: 'Optional max forge/verify attempts per node (1-5, default 3).',
                },
                verify: {
                    type: 'boolean',
                    description: 'Run verification (Pydantic+pytest for Python, strict tsc+node for TS/JS) on forged candidates before writing (default true).',
                },
                write: {
                    type: 'boolean',
                    description: 'Write verified candidates back to slate/nodes/*.json (default true).',
                },
                overwrite: {
                    type: 'boolean',
                    description: 'Allow regenerating nodes that already have non-stub implementations (default false).',
                },
                verbose: {
                    type: 'boolean',
                    description: 'Return full raw verification tracebacks and payloads instead of compact Frontier digests (default false).',
                },
                provider: {
                    type: 'string',
                    enum: ['llama.cpp', 'ollama', 'openrouter', 'openai-compatible'],
                    description: 'Optional per-batch provider override.',
                },
                endpoint: {
                    type: 'string',
                    description: 'Optional per-batch endpoint override.',
                },
                model: {
                    type: 'string',
                    description: 'Optional per-batch model override.',
                },
                apiKeyEnv: {
                    type: 'string',
                    description: 'Optional env var name override for Bearer auth (never a raw key).',
                },
            },
        },
    },
    {
        name: 'slate_forge_submit',
        description: 'Submit a non-blocking asynchronous forge job (#81) backed by a per-job staging overlay (.slate/staging/<jobId>/), worker pool (#80), optional Best-of-N deterministic selection (forge.policy: mutation -> complexity -> loc -> tokens, #82), and optional Jev-style decision reviewer (#83, flagging weak stub cases via casesFlagged). Returns immediately with jobId so the frontier can keep stubbing while workers forge and auto-merge verified nodes with fingerprint conflict checks.',
        inputSchema: {
            type: 'object',
            properties: {
                nodeIds: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Optional list of node IDs to forge. If omitted, selects all unlocked unimplemented atomic stubs.',
                },
                allStubs: {
                    type: 'boolean',
                    description: 'When true (or when nodeIds is omitted), select all unlocked unimplemented atomic stubs.',
                },
                concurrency: {
                    type: 'number',
                    description: 'Optional parallel worker count override (1-16).',
                },
                candidates: {
                    type: 'number',
                    description: 'Optional Best-of-N candidate count override per stub (1-8, overrides slate.json forge.policy.candidates).',
                },
                maxRevisions: {
                    type: 'number',
                    description: 'Optional max forge/verify attempts per node (1-5, default 3).',
                },
                verify: {
                    type: 'boolean',
                    description: 'Run verification before staging/merging (default true).',
                },
                autoMerge: {
                    type: 'boolean',
                    description: 'Automatically merge verified staged nodes into slate/nodes/ after fingerprint check (default true).',
                },
                overwrite: {
                    type: 'boolean',
                    description: 'Allow regenerating nodes that already have non-stub implementations (default false).',
                },
                provider: {
                    type: 'string',
                    enum: ['llama.cpp', 'ollama', 'openrouter', 'openai-compatible'],
                    description: 'Optional per-job provider override.',
                },
                endpoint: {
                    type: 'string',
                    description: 'Optional per-job endpoint override.',
                },
                model: {
                    type: 'string',
                    description: 'Optional per-job model override.',
                },
                apiKeyEnv: {
                    type: 'string',
                    description: 'Optional env var name override for Bearer auth (never a raw key).',
                },
            },
        },
    },
    {
        name: 'slate_forge_status',
        description: 'Poll per-node status (queued, forging, verifying, passed, failed, merged, conflict, cancelled, skipped) for an async forge job submitted via slate_forge_submit.',
        inputSchema: {
            type: 'object',
            properties: {
                jobId: {
                    type: 'string',
                    description: 'The jobId returned by slate_forge_submit.',
                },
            },
            required: ['jobId'],
        },
    },
    {
        name: 'slate_forge_results',
        description: 'Retrieve compact (or verbose) results digest for an async forge job submitted via slate_forge_submit.',
        inputSchema: {
            type: 'object',
            properties: {
                jobId: {
                    type: 'string',
                    description: 'The jobId returned by slate_forge_submit.',
                },
                verbose: {
                    type: 'boolean',
                    description: 'Return full raw verification payloads instead of compact digests (default false).',
                },
            },
            required: ['jobId'],
        },
    },
    {
        name: 'slate_forge_cancel',
        description: 'Cancel an active async forge job and clean up its staged node files without modifying slate/nodes/.',
        inputSchema: {
            type: 'object',
            properties: {
                jobId: {
                    type: 'string',
                    description: 'The jobId returned by slate_forge_submit.',
                },
            },
            required: ['jobId'],
        },
    },
    {
        name: 'slate_references',
        description: 'Inspect deterministic AST uses, dependencies, callers, and flow call-sites across Slate nodes using indexNode and buildUsageIndex.',
        inputSchema: {
            type: 'object',
            properties: {
                nodeId: {
                    type: 'string',
                    description: 'Target node ID to inspect (e.g. "scoreMatch" or "palette/scoreMatch"). Omit for a project-wide usage summary.',
                },
            },
        },
    },
    {
        name: 'slate_compile',
        description: 'Deterministically compile slate/ nodes and flows into target source files without overwriting non-Slate user files.',
        inputSchema: {
            type: 'object',
            properties: {
                outDir: {
                    type: 'string',
                    description: 'Relative output directory inside the workspace (defaults to slate.json compile.outDir or "out").',
                },
                dryRun: {
                    type: 'boolean',
                    description: 'If true, compile in memory and return planned files and diagnostics without writing disk files.',
                },
                check: {
                    type: 'boolean',
                    description: 'If true, verify compiled output matches files on disk without writing; returns ok: false with staleFiles if any compiled file is missing or out of date.',
                },
                modules: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Optional module/file filters (e.g. ["mesh", "physics/solver"]) for incremental compile; only matching output files are written and unrelated files in outDir are not pruned.',
                },
                nodeIds: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Optional node IDs (e.g. ["mesh/build_grid"]) for incremental compile; only output files containing those nodes are written and unrelated files in outDir are not pruned.',
                },
            },
        },
    },
    {
        name: 'slate_verify_ci',
        description: 'Run Slate 4-pillar CI verification (Schema, Stub JPL-60/typing, Code parity/drift scoped to srcRoots, and Test coverage across testRoots + node.cases/node.check).',
        inputSchema: {
            type: 'object',
            properties: {
                srcRoots: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Optional relative source root directories to scan for code parity (defaults to slate.json ci.srcRoots or [compile.outDir ?? "src"]).',
                },
                testRoots: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Optional relative test root directories to scan for test coverage (defaults to slate.json ci.testRoots or ["tests", "test"]).',
                },
                requireTests: {
                    type: 'boolean',
                    description: 'Fail if any atomic function node lacks node.cases, node.check, or mapped executable test coverage (defaults to slate.json ci.requireTests or false).',
                },
                allowLibraryInOutDir: {
                    type: 'boolean',
                    description: 'Soft burn-down flag: skip declared slate.json library files inside compile.outDir during compile drift checks (defaults to slate.json ci.allowLibraryInOutDir or false).',
                },
                writeBaseline: {
                    type: 'string',
                    description: 'Optional workspace-relative path to write a fingerprinted CI baseline snapshot JSON.',
                },
                baselinePath: {
                    type: 'string',
                    description: 'Optional workspace-relative path to an existing CI baseline snapshot JSON for delta comparison.',
                },
                runFlows: {
                    type: 'boolean',
                    description: 'When true, also executes structured cases on all flows via slate_verify_flow and fails CI if any flow case fails.',
                },
            },
        },
    },
    {
        name: 'slate_blast_radius',
        description: 'Inspect incoming/outgoing dependencies, transitive blast radius, visibility tier (core/shared/control/periphery), and cycle membership for a Slate node, class frame, or module.',
        inputSchema: {
            type: 'object',
            properties: {
                target: {
                    type: 'string',
                    description: 'Node ID, Class-as-Frame ID, or module prefix to inspect (e.g. "Graph", "Graph/addNode", or "models").',
                },
            },
            required: ['target'],
        },
    },
    {
        name: 'slate_hotspots',
        description: 'Rank architectural hotspots (core/shared hubs, SCC dependency cycles, high fan-out, cyclomatic complexity/nesting, and low-cohesion LCOM4>=2 classes).',
        inputSchema: {
            type: 'object',
            properties: {
                limit: {
                    type: 'number',
                    description: 'Maximum number of ranked hotspot entries to return (default: 20).',
                },
                includeMetrics: {
                    type: 'boolean',
                    description: 'Include adapter complexity and LCOM4/CBO cohesion metrics in hotspot ranking (default: true).',
                },
            },
        },
    },
    {
        name: 'slate_auto_layout',
        description: 'Run deterministic horizontal auto-arrange headlessly across slate/nodes/**/*.json using layout_core (bestGridColumns + layoutGrid + shelfPack + classFrameColumns) and persist coordinates to slate/layout.json.',
        inputSchema: {
            type: 'object',
            properties: {
                aspect: {
                    type: 'number',
                    description: 'Target width/height aspect ratio per module group (default: 16/9).',
                },
                gapX: {
                    type: 'number',
                    description: 'Horizontal gap between nodes in pixels (default: 48).',
                },
                gapY: {
                    type: 'number',
                    description: 'Vertical gap between nodes in pixels (default: 40).',
                },
                groupGapX: {
                    type: 'number',
                    description: 'Horizontal gap between module groups in pixels (default: 120).',
                },
                groupGapY: {
                    type: 'number',
                    description: 'Vertical gap between shelves of module groups in pixels (default: 96).',
                },
                maxRowWidth: {
                    type: 'number',
                    description: 'Maximum horizontal row width before wrapping module groups onto a new shelf (default: 2400).',
                },
                preservePinned: {
                    type: 'boolean',
                    description: 'When true, keep existing coordinates in slate/layout.json and only place nodes that have no saved position (default: false).',
                },
                dryRun: {
                    type: 'boolean',
                    description: 'When true, compute layout and return summary without writing slate/layout.json.',
                },
            },
        },
    },
    {
        name: 'slate_export_contract_tests',
        description: 'Deterministically export stub cases from slate/nodes/**/*.json into runnable pytest files (test_<module>_contract.py) with Slate generated headers and zero LLM calls.',
        inputSchema: {
            type: 'object',
            properties: {
                outDir: {
                    type: 'string',
                    description: 'Relative test output directory inside the workspace (default: "tests").',
                },
                modules: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Optional module filters (e.g. ["mesh", "physics/solver"]).',
                },
                nodeIds: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Optional node IDs to export contract tests for.',
                },
                dryRun: {
                    type: 'boolean',
                    description: 'When true, plan test files without writing to disk.',
                },
                withConftest: {
                    type: 'boolean',
                    description: 'When true, also generate a Slate-managed conftest.py pytest hook that auto-compiles dirty slate/ nodes before tests run.',
                },
            },
        },
    },
    {
        name: 'slate_forge_tests',
        description: 'Isolated blind test-forge pass: generate edge-case pytest suites (test_<module>_blind.py) from ONLY stub signatures, intent, contract, and seed cases — never exposing forged implementation bodies.',
        inputSchema: {
            type: 'object',
            properties: {
                outDir: {
                    type: 'string',
                    description: 'Relative test output directory inside the workspace (default: "tests").',
                },
                modules: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Optional module filters.',
                },
                nodeIds: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Optional node IDs to blind-forge tests for.',
                },
                dryRun: {
                    type: 'boolean',
                    description: 'When true, generate and validate blind tests without writing to disk.',
                },
                provider: {
                    type: 'string',
                    enum: ['llama.cpp', 'ollama', 'openrouter', 'openai-compatible'],
                    description: 'Optional LLM provider override (may differ from code-forge provider).',
                },
                endpoint: {
                    type: 'string',
                    description: 'Optional HTTP/HTTPS LLM endpoint override.',
                },
                model: {
                    type: 'string',
                    description: 'Optional distinct model identifier for blind test generation.',
                },
                apiKeyEnv: {
                    type: 'string',
                    description: 'Optional environment variable name holding the Bearer API key.',
                },
                timeoutSeconds: {
                    type: 'number',
                    description: 'Optional request timeout in seconds.',
                },
                outputTokens: {
                    type: 'number',
                    description: 'Optional max completion tokens.',
                },
            },
        },
    },
    {
        name: 'slate_scratchpad',
        description: 'Governed direct code escape hatch: either patch an existing node body with explicit provenance and immediate verification ("override"), or write an isolated prototype file under .slate/scratchpad/ ("sandbox").',
        inputSchema: {
            type: 'object',
            properties: {
                mode: {
                    type: 'string',
                    enum: ['override', 'sandbox'],
                    description: 'Scratchpad mode: "override" (direct node patch) or "sandbox" (prototype file under .slate/scratchpad/).',
                },
                nodeId: {
                    type: 'string',
                    description: 'Target node ID under slate/nodes/ (required for mode="override").',
                },
                sandboxName: {
                    type: 'string',
                    description: 'Sandbox file slug (used for mode="sandbox", default "draft").',
                },
                code: {
                    oneOf: [
                        { type: 'string' },
                        { type: 'array', items: { type: 'string' } },
                    ],
                    description: 'Replacement code (string or array of lines).',
                },
                reason: {
                    type: 'string',
                    description: 'Short explanation recorded in provenance metadata for mode="override".',
                },
                cases: {
                    type: 'array',
                    description: 'Optional updated structured test cases for mode="override".',
                    items: { type: 'object' },
                },
                verify: {
                    type: 'boolean',
                    description: 'Run isolated node verification before persisting override (default true when workspace is trusted).',
                },
                language: {
                    type: 'string',
                    description: 'Optional language hint for sandbox file extension (defaults to slate.json language).',
                },
            },
        },
    },
    {
        name: 'slate_audit_composition',
        description: 'Scan atomic nodes under slate/nodes/ and rank high-fanout glue atoms that are strong candidates to lift into reusable Flows.',
        inputSchema: {
            type: 'object',
            properties: {
                minUses: {
                    type: 'integer',
                    minimum: 1,
                    description: 'Minimum number of project-internal uses to include in candidates (default 2).',
                },
            },
        },
    },
    {
        name: 'slate_lift_to_flow',
        description: 'Deterministically lift a straight-line atomic node into an equivalent reusable SlateFlow under slate/flows/, migrating structured cases and preserving its parameter/return signature.',
        inputSchema: {
            type: 'object',
            properties: {
                nodeId: {
                    type: 'string',
                    description: 'Source atomic node ID under slate/nodes/ to lift.',
                },
                flowId: {
                    type: 'string',
                    description: 'Optional destination flow ID under slate/flows/ (defaults to node leaf name).',
                },
                removeNode: {
                    type: 'boolean',
                    description: 'When true, deletes the source node JSON after writing the verified flow (default false; refused if locked or still referenced by callers).',
                },
                overwrite: {
                    type: 'boolean',
                    description: 'When true, allows replacing an existing destination flow file (default false).',
                },
                dryRun: {
                    type: 'boolean',
                    description: 'When true, validates and computes the lifted flow without writing or removing files (default false).',
                },
            },
            required: ['nodeId'],
        },
    },
    {
        name: 'slate_check_updates',
        description: 'Check local Slate version against the project slate.json slateToolVersion and the official GitHub Pages master version manifest; flags when the agent should ask the user to update.',
        inputSchema: {
            type: 'object',
            properties: {
                skipRemote: {
                    type: 'boolean',
                    description: 'When true, skips the remote HTTP fetch and only compares local vs project slate.json version.',
                },
                timeoutMs: {
                    type: 'number',
                    description: 'Optional HTTP fetch timeout in milliseconds (default 4000).',
                },
            },
        },
    },
    {
        name: 'slate_migrate_nodes',
        description: 'Migrate any legacy inline-code node JSON files in slate/nodes/ to canonical 1:1 paired <id>.<ext> + <id>.json files with sealed codeHash handshakes.',
        inputSchema: {
            type: 'object',
            properties: {
                dryRun: {
                    type: 'boolean',
                    description: 'When true, report which nodes would be migrated without writing to disk.',
                },
            },
        },
    },
    {
        name: 'slate_sync_hashes',
        description: 'Re-seal codeHash contract handshakes in slate/nodes/**/*.json after intentional out-of-band edits to paired source files (marks verification stale until re-verified).',
        inputSchema: {
            type: 'object',
            properties: {
                nodeIds: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Optional subset of node IDs to re-seal (defaults to all paired nodes).',
                },
                dryRun: {
                    type: 'boolean',
                    description: 'When true, report which nodes have hash mismatches without writing.',
                },
            },
        },
    },
];

export const MCP_TOOLS = RAW_MCP_TOOLS.map(tool => ({
    ...tool,
    inputSchema: {
        ...tool.inputSchema,
        properties: {
            ...tool.inputSchema.properties,
            workspace: WORKSPACE_ARG_SCHEMA,
        },
    },
}));

export class SlateMcpServer {
    private rl?: readline.Interface;
    private bridge?: SlateMcpBridge;
    private readonly options?: SlateMcpServerOptions;
    private readonly delegatedServers = new Map<string, SlateMcpServer>();
    private mutationQueue: Promise<unknown> = Promise.resolve();
    private streamQueue: Promise<void> = Promise.resolve();

    private async defaultProjectLanguage(): Promise<string> {
        const configText = await this.readTextIfExists(CONFIG_PATH);
        if (!configText) return DEFAULT_NODE_LANGUAGE;
        try {
            return parseConfig(configText).language;
        } catch {
            return DEFAULT_NODE_LANGUAGE;
        }
    }

    /** Forced boot/load migration: convert any legacy inline nodes in a trusted writable workspace to paired files. */
    private async ensurePairedMigration(): Promise<void> {
        if (!this.isWorkspaceTrusted()) return;
        const configText = await this.readTextIfExists(CONFIG_PATH);
        if (!configText) return;
        await migrateWorkspaceNodesToPaired(this.workspaceRoot).catch(() => {});
    }

    constructor(
        public readonly workspaceRoot: string,
        bridge?: SlateMcpBridge,
        options?: SlateMcpServerOptions,
    ) {
        this.bridge = bridge;
        this.options = options;
    }

    private isWorkspaceTrusted(): boolean {
        if (this.bridge?.isWorkspaceTrusted) {
            return this.bridge.isWorkspaceTrusted() === true;
        }
        return this.options?.isTrusted === true;
    }

    private getApprovedCredentialPairings(): ReadonlySet<string> {
        const merged = new Set<string>();
        if (this.options?.approvedCredentialPairings) {
            for (const entry of this.options.approvedCredentialPairings) {
                merged.add(entry);
            }
        }
        const bridgePairings = this.bridge?.getApprovedCredentialPairings?.();
        if (bridgePairings) {
            for (const entry of bridgePairings) {
                merged.add(entry);
            }
        }
        return merged;
    }

    private runSerialized<T>(operation: () => Promise<T>): Promise<T> {
        const next = this.mutationQueue.then(operation, operation);
        this.mutationQueue = next.then(() => {}, () => {});
        return next;
    }

    setBridge(bridge: SlateMcpBridge | undefined): void {
        this.bridge = bridge;
    }

    private absPath(rel: string): string {
        const resolved = path.resolve(this.workspaceRoot, rel);
        const relFromRoot = path.relative(this.workspaceRoot, resolved);
        if (relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
            throw new Error(`Path traversal rejected: "${rel}" escapes workspace root.`);
        }
        return resolved;
    }

    private assertSafePath(targetRelOrAbs: string, allowedParentDir: string): string {
        const resolvedAllowed = path.resolve(this.workspaceRoot, allowedParentDir);
        const resolved = path.resolve(this.workspaceRoot, targetRelOrAbs);
        const rel = path.relative(resolvedAllowed, resolved);
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
            throw new Error(`Path traversal rejected: "${targetRelOrAbs}" escapes allowed directory "${allowedParentDir}".`);
        }
        return resolved;
    }

    /** Read a file's text; returns null only when the file is missing, throws on any other failure. */
    private async readTextIfExists(rel: string): Promise<string | null> {
        try {
            return await fs.readFile(this.absPath(rel), 'utf8');
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
            throw new Error(`Cannot read "${rel}": ${(error as Error).message}`);
        }
    }

    /** Read + parse + hydrate an existing node (paired or legacy inline); null if missing. */
    private async readExistingNode(rel: string): Promise<SlateNode | null> {
        const raw = await this.readTextIfExists(rel);
        if (raw === null) return null;
        try {
            const nodeId = nodeIdForPath(rel);
            if (nodeId) {
                const defaultLang = await this.defaultProjectLanguage();
                return (await readNodeFromDisk(this.workspaceRoot, nodeId, defaultLang)).node;
            }
            return parseNode(raw);
        } catch (error) {
            throw new Error(`Existing node file "${rel}" is invalid and was not modified: ${(error as Error).message}`);
        }
    }

    private async writeJsonFile(rel: string, content: string): Promise<void> {
        const full = this.absPath(rel);
        await writeFileAtomic(full, content);
    }

    private async writeNodePaired(nodeId: string, node: SlateNode): Promise<void> {
        const defaultLang = await this.defaultProjectLanguage();
        await writePairedNodeToDisk(this.workspaceRoot, nodeId, node, defaultLang);
    }

    private async readLayout(): Promise<SlateLayout> {
        const text = await this.readTextIfExists(LAYOUT_PATH);
        if (text === null) return emptyLayout();
        try {
            return parseLayout(text);
        } catch (error) {
            throw new Error(`Existing "${LAYOUT_PATH}" is invalid and was not modified: ${(error as Error).message}`);
        }
    }

    private async writeLayout(layout: SlateLayout, baseLayout?: SlateLayout): Promise<void> {
        const lockPath = this.absPath('.slate/.layout.lock');
        await withFileLock(lockPath, async () => {
            if (!baseLayout) {
                await this.writeJsonFile(LAYOUT_PATH, serializeLayout(layout));
                return;
            }
            const latest = await this.readLayout();
            const applyPointDelta = (
                latestMap: Record<string, { x: number; y: number }>,
                baseMap: Record<string, { x: number; y: number }>,
                nextMap: Record<string, { x: number; y: number }>,
            ): Record<string, { x: number; y: number }> => {
                const merged: Record<string, { x: number; y: number }> = { ...latestMap };
                for (const key of Object.keys(baseMap)) {
                    if (!(key in nextMap)) delete merged[key];
                }
                for (const [key, pt] of Object.entries(nextMap)) {
                    const prev = baseMap[key];
                    if (!prev || prev.x !== pt.x || prev.y !== pt.y) {
                        merged[key] = pt;
                    }
                }
                return merged;
            };
            const mergedFlowPositions: SlateLayout['flowPositions'] = { ...latest.flowPositions };
            for (const flowKey of Object.keys(baseLayout.flowPositions)) {
                if (!(flowKey in layout.flowPositions)) delete mergedFlowPositions[flowKey];
            }
            for (const [flowKey, nextEntries] of Object.entries(layout.flowPositions)) {
                mergedFlowPositions[flowKey] = applyPointDelta(
                    latest.flowPositions[flowKey] ?? {},
                    baseLayout.flowPositions[flowKey] ?? {},
                    nextEntries,
                );
            }
            const merged: SlateLayout = {
                ...latest,
                notes: layout.notes,
                refs: layout.refs,
                placeholders: layout.placeholders,
                positions: applyPointDelta(latest.positions, baseLayout.positions, layout.positions),
                mapPositions: applyPointDelta(latest.mapPositions, baseLayout.mapPositions, layout.mapPositions),
                flowPositions: mergedFlowPositions,
            };
            await this.writeJsonFile(LAYOUT_PATH, serializeLayout(merged));
        });
    }

    private async updateLayout(mutator: (layout: SlateLayout) => void): Promise<SlateLayout> {
        const lockPath = this.absPath('.slate/.layout.lock');
        return withFileLock(lockPath, async () => {
            const latest = await this.readLayout();
            mutator(latest);
            await this.writeJsonFile(LAYOUT_PATH, serializeLayout(latest));
            return latest;
        });
    }

    /** Find all node files under slate/nodes/ recursively */
    private async findNodeFiles(): Promise<string[]> {
        const nodesDir = this.absPath(NODES_DIR);
        const results: string[] = [];
        const scan = async (dir: string) => {
            let entries: string[];
            try {
                entries = await fs.readdir(dir);
            } catch {
                return;
            }
            for (const entry of entries) {
                const full = path.join(dir, entry);
                try {
                    const stat = await fs.stat(full);
                    if (stat.isDirectory()) {
                        await scan(full);
                    } else if (stat.isFile() && entry.endsWith('.json')) {
                        const rel = path.relative(this.workspaceRoot, full).replace(/\\/g, '/');
                        results.push(rel);
                    }
                } catch {
                    // Ignore stat errors
                }
            }
        };
        await scan(nodesDir);
        return results.sort();
    }

    /** Find all flow files under slate/flows/ recursively */
    private async findFlowFiles(): Promise<string[]> {
        const flowsDir = this.absPath('slate/flows');
        const results: string[] = [];
        const scan = async (dir: string) => {
            let entries: string[];
            try {
                entries = await fs.readdir(dir);
            } catch {
                return;
            }
            for (const entry of entries) {
                const full = path.join(dir, entry);
                try {
                    const stat = await fs.stat(full);
                    if (stat.isDirectory()) {
                        await scan(full);
                    } else if (stat.isFile() && entry.endsWith('.json')) {
                        const rel = path.relative(this.workspaceRoot, full).replace(/\\/g, '/');
                        results.push(rel);
                    }
                } catch {
                    // Ignore stat errors
                }
            }
        };
        await scan(flowsDir);
        return results.sort();
    }

    /** Tool: slate_find */
    async toolFind(args: { query?: string; scope?: string; signature?: string }): Promise<Record<string, unknown>> {
        const q = (args.query ?? '').toLowerCase().trim();
        const scope = (args.scope ?? 'all').toLowerCase().trim();
        const sigFilter = (args.signature ?? '').toLowerCase().trim();

        const matchNodes = scope === 'all' || scope === 'nodes' || (!['flows', 'notes'].includes(scope) && scope.length > 0);
        const matchFlows = scope === 'all' || scope === 'flows';
        const matchNotes = scope === 'all' || scope === 'notes';

        const nodes: Array<Record<string, unknown>> = [];
        if (matchNodes) {
            const configText = await this.readTextIfExists(CONFIG_PATH);
            const defaultLanguage = configText ? parseConfig(configText).language : 'python';
            const files = await this.findNodeFiles();
            for (const file of files) {
                const id = nodeIdForPath(file);
                if (!id) continue;
                if (scope !== 'all' && scope !== 'nodes' && !id.startsWith(scope)) continue;
                try {
                    const text = await fs.readFile(this.absPath(file), 'utf8');
                    let pairedCodeText: string | undefined;
                    try {
                        const rawObj = JSON.parse(text) as { codeFile?: unknown };
                        if (typeof rawObj.codeFile === 'string' && rawObj.codeFile) {
                            const codeRel = pairedCodeRelPath(id, rawObj.codeFile);
                            pairedCodeText = await this.readTextIfExists(codeRel) ?? undefined;
                        }
                    } catch {
                        // Invalid JSON handled by indexNode
                    }
                    const indexed = indexNode(file, text, defaultLanguage, null, { pairedCodeText });
                    const node = indexed.node ?? parseNode(text);
                    const code = node.code.join('\n');
                    const parsedUnit = indexed.document.units.find(u => u.id === id) ?? indexed.document.units[0];
                    const fallbackSig = node.code.find(line => {
                        const trimmed = line.trim();
                        return trimmed.length > 0 && !trimmed.startsWith('#') && !trimmed.startsWith('//');
                    }) ?? node.code[0] ?? '';
                    const sig = (parsedUnit?.signature || fallbackSig).trim().replace(/:\s*$/, '');

                    let matched = !q;
                    if (q) {
                        matched = id.toLowerCase().includes(q)
                            || node.name.toLowerCase().includes(q)
                            || node.intent.toLowerCase().includes(q)
                            || node.contract.toLowerCase().includes(q)
                            || code.toLowerCase().includes(q)
                            || (node.uses ?? []).some(u => u.toLowerCase().includes(q))
                            || (node.imports ?? []).some(i => i.toLowerCase().includes(q));
                    }
                    if (matched && sigFilter) {
                        matched = sig.toLowerCase().includes(sigFilter);
                    }
                    if (matched) {
                        nodes.push({
                            id,
                            name: node.name,
                            path: file,
                            signature: sig,
                            intent: node.intent,
                            contract: node.contract,
                            locked: node.locked,
                        });
                    }
                } catch {
                    // skip unreadable
                }
            }
        }

        const flows: Array<Record<string, unknown>> = [];
        if (matchFlows) {
            const flowFiles = await this.findFlowFiles();
            for (const file of flowFiles) {
                const id = flowIdForPath(file);
                if (!id) continue;
                try {
                    const text = await fs.readFile(this.absPath(file), 'utf8');
                    const flow = parseFlow(text);
                    let matched = !q;
                    if (q) {
                        matched = id.toLowerCase().includes(q)
                            || flow.name.toLowerCase().includes(q)
                            || flow.instances.some(inst => inst.id.toLowerCase().includes(q) || (inst.node && inst.node.toLowerCase().includes(q)))
                            || flow.wires.some(w => w.from.toLowerCase().includes(q) || w.to.toLowerCase().includes(q));
                    }
                    if (matched) {
                        flows.push({
                            id,
                            name: flow.name,
                            path: file,
                            inputs: flow.inputs.map(i => i.name),
                            outputs: flow.outputs.map(o => o.name),
                            instanceCount: flow.instances.length,
                            wireCount: flow.wires.length,
                        });
                    }
                } catch {
                    // skip unreadable
                }
            }
        }

        const notes: Array<Record<string, unknown>> = [];
        if (matchNotes) {
            const layout = await this.readLayout();
            for (const note of layout.notes) {
                let matched = !q;
                if (q) {
                    matched = note.id.toLowerCase().includes(q)
                        || note.title.toLowerCase().includes(q)
                        || note.body.toLowerCase().includes(q)
                        || (Boolean(note.attachedTo) && note.attachedTo!.toLowerCase().includes(q));
                }
                if (matched) {
                    notes.push({
                        id: note.id,
                        title: note.title,
                        body: note.body,
                        attachedTo: note.attachedTo,
                        position: layout.positions[note.id] ?? null,
                    });
                }
            }
        }

        return {
            ok: true,
            nodes,
            flows,
            notes,
        };
    }

    /** Tool: slate_focus */
    async toolFocus(args: {
        target?: string;
        region?: { x: number; y: number; width?: number; height?: number };
        zoom?: number;
        duration?: number;
    }): Promise<Record<string, unknown>> {
        const { target, region, zoom, duration } = args;

        // 1. Direct in-process bridge
        if (this.bridge?.focusCamera) {
            const sent = await this.bridge.focusCamera({ target, region, zoom, duration });
            return {
                ok: true,
                focused: target ?? (region ? 'region' : 'canvas'),
                liveWebview: sent,
            };
        }

        // 2. Check for live bridge file in user-private runtime directory
        try {
            const record = await readValidatedLiveBridgeRecord(this.workspaceRoot, this.options?.bridgeDir);
            if (record) {
                const posted = await new Promise<boolean>(resolve => {
                    const req = http.request({
                        hostname: '127.0.0.1',
                        port: record.port,
                        path: '/focus',
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            Host: `127.0.0.1:${record.port}`,
                            [LIVE_BRIDGE_TOKEN_HEADER]: record.token,
                        },
                        timeout: 1000,
                    }, res => {
                        res.resume();
                        resolve(res.statusCode === 200);
                    });
                    req.on('error', () => resolve(false));
                    req.on('timeout', () => { req.destroy(); resolve(false); });
                    req.write(JSON.stringify({ target, region, zoom, duration }));
                    req.end();
                });
                if (posted) {
                    return {
                        ok: true,
                        focused: target ?? (region ? 'region' : 'canvas'),
                        liveWebview: true,
                    };
                }
            }
        } catch {
            // Live bridge not active
        }

        // 3. Headless fallback
        return {
            ok: true,
            focused: target ?? (region ? 'region' : 'canvas'),
            liveWebview: false,
            message: 'Camera focus intent recorded (headless mode; no live webview connected).',
        };
    }

    /** Tool: slate_place_notes */
    async toolPlaceNotes(args: {
        id?: string;
        title?: string;
        body?: string;
        attachedTo?: string | null;
        position?: { x: number; y: number };
        notes?: Array<{
            id?: string;
            title: string;
            body: string;
            attachedTo?: string | null;
            position?: { x: number; y: number };
        }>;
    }): Promise<Record<string, unknown>> {
        const layout = await this.readLayout();
        const baseLayout: SlateLayout = structuredClone(layout);
        const incoming = args.notes && args.notes.length > 0
            ? args.notes
            : (args.title ? [{
                id: args.id,
                title: args.title,
                body: args.body ?? '',
                attachedTo: args.attachedTo ?? null,
                position: args.position,
            }] : []);

        if (incoming.length === 0) {
            throw new Error('Must provide at least one note with title and body.');
        }

        const updatedNotes: BoardNote[] = [];
        for (const item of incoming) {
            const title = (item.title ?? '').trim();
            if (!title) throw new Error('Note title cannot be empty.');
            const noteBody = item.body ?? '';
            const attachedTo = item.attachedTo ?? null;

            let existingIndex = item.id ? layout.notes.findIndex(n => n.id === item.id) : -1;
            let noteId = item.id;
            if (existingIndex >= 0 && noteId) {
                layout.notes[existingIndex] = { id: noteId, title, body: noteBody, attachedTo };
                updatedNotes.push(layout.notes[existingIndex]);
            } else {
                noteId = noteId || `note-${randomUUID().slice(0, 8)}`;
                const newNote: BoardNote = { id: noteId, title, body: noteBody, attachedTo };
                layout.notes.push(newNote);
                updatedNotes.push(newNote);
            }

            if (item.position && Number.isFinite(item.position.x) && Number.isFinite(item.position.y)) {
                layout.positions[noteId] = { x: item.position.x, y: item.position.y };
            }
        }

        await this.writeLayout(layout, baseLayout);
        if (this.bridge?.onNotesPlaced) await this.bridge.onNotesPlaced();

        return {
            ok: true,
            notes: updatedNotes,
        };
    }

    private normalizeStubImports(rawImports: unknown, language: string, nodeId: string): string[] {
        if (!Array.isArray(rawImports)) {
            throw new Error(`Stub "${nodeId}" imports must be an array of strings.`);
        }
        const adapter = getLanguageAdapter(language);
        const result: string[] = [];
        const pushUnique = (line: string) => {
            if (!result.includes(line)) result.push(line);
        };
        for (const entry of rawImports) {
            if (typeof entry !== 'string') {
                throw new Error(`Stub "${nodeId}" imports entries must be strings.`);
            }
            const trimmed = entry.trim();
            if (!trimmed) continue;
            for (const line of adapter.normalizeStubImport(trimmed, nodeId)) {
                pushUnique(line);
            }
        }
        return result;
    }

    private normalizeStubCases(rawCases: unknown, language: string, nodeId: string, allowedCallables: readonly string[] = []): unknown[] {
        if (!Array.isArray(rawCases)) {
            throw new Error(`Stub "${nodeId}" cases must be an array.`);
        }
        const adapter = getLanguageAdapter(language);
        const identRe = adapter.identifierPattern;
        const metaKeys = new Set(['name', 'id', 'description', 'error', 'expectedError', 'expected', 'return', 'output', 'approx', 'inputs', 'input', 'args', 'params', 'init']);

        for (let idx = 0; idx < rawCases.length; idx++) {
            const entry = rawCases[idx];
            const caseLabel = (typeof entry === 'object' && entry !== null && !Array.isArray(entry))
                ? (() => {
                    const rec = entry as Record<string, unknown>;
                    const tag = typeof rec.id === 'string' && rec.id.trim()
                        ? `id="${rec.id.trim()}"`
                        : (typeof rec.name === 'string' && rec.name.trim() ? `name="${rec.name.trim()}"` : '');
                    return tag ? `Case #${idx} (${tag})` : `Case #${idx}`;
                })()
                : `Case #${idx}`;
            if (typeof entry === 'string') {
                try {
                    adapter.validateStubCaseCode(entry, nodeId, true, allowedCallables);
                } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    throw new Error(`${caseLabel}: ${msg}`);
                }
                continue;
            }
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
                throw new Error(`${caseLabel} in stub "${nodeId}" must be a case object or assertion string.`);
            }
            const obj = entry as Record<string, unknown>;
            if (obj.code !== undefined) {
                if (typeof obj.code !== 'string') {
                    throw new Error(`${caseLabel} "code" in stub "${nodeId}" must be a string.`);
                }
                try {
                    adapter.validateStubCaseCode(obj.code, nodeId, false, allowedCallables);
                } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    throw new Error(`${caseLabel}: ${msg}`);
                }
                continue;
            }
            if (obj.approx !== undefined) {
                if (typeof obj.approx !== 'boolean' && (typeof obj.approx !== 'number' || !Number.isFinite(obj.approx) || obj.approx < 0)) {
                    throw new Error(`Case "approx" in stub "${nodeId}" must be a boolean or non-negative finite number.`);
                }
            }
            for (const errKey of ['error', 'expectedError'] as const) {
                if (obj[errKey] !== undefined) {
                    if (typeof obj[errKey] !== 'string' || /[\r\n]/.test(obj[errKey] as string)) {
                        throw new Error(`Case "${errKey}" in stub "${nodeId}" must be a single-line string.`);
                    }
                }
            }
            const inputs = obj.inputs ?? obj.input ?? obj.args ?? obj.params;
            if (inputs && typeof inputs === 'object' && !Array.isArray(inputs)) {
                for (const key of Object.keys(inputs as Record<string, unknown>)) {
                    if (!identRe.test(key)) {
                        throw new Error(`Invalid parameter name "${key}" in stub "${nodeId}" case inputs.`);
                    }
                }
            } else if (inputs === undefined) {
                for (const key of Object.keys(obj)) {
                    if (!metaKeys.has(key) && !identRe.test(key)) {
                        throw new Error(`Invalid parameter name "${key}" in stub "${nodeId}" case.`);
                    }
                }
            }
        }
        return rawCases;
    }

    private normalizeFlowPortsArg(rawPorts: unknown, label: 'inputs' | 'outputs'): FlowPort[] {
        if (!Array.isArray(rawPorts)) {
            throw new Error(`Flow "${label}" must be an array of { name, annotation? } objects.`);
        }
        const identRe = /^[A-Za-z_][A-Za-z0-9_]*$/;
        const seen = new Set<string>();
        const ports: FlowPort[] = [];
        for (const entry of rawPorts) {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
                throw new Error(`Each entry in flow "${label}" must be an object with a "name" identifier.`);
            }
            const rec = entry as Record<string, unknown>;
            const name = typeof rec.name === 'string' ? rec.name.trim() : '';
            if (!identRe.test(name)) {
                throw new Error(`Invalid port name "${String(rec.name ?? '')}" in flow "${label}": must match identifier pattern.`);
            }
            if (seen.has(name)) {
                throw new Error(`Duplicate port name "${name}" in flow "${label}".`);
            }
            seen.add(name);
            if (rec.annotation !== undefined && rec.annotation !== null && typeof rec.annotation !== 'string') {
                throw new Error(`Annotation for port "${name}" in flow "${label}" must be a string or null.`);
            }
            const ann = typeof rec.annotation === 'string' ? (rec.annotation.trim() || null) : null;
            ports.push({ name, annotation: ann });
        }
        return ports;
    }

    /** Tool: slate_define_stub */
    async toolDefineStub(args: {
        name?: string;
        module?: string;
        signature?: string;
        intent?: string;
        language?: string;
        kind?: string;
        exported?: boolean;
        defaultExport?: boolean;
        extension?: string;
        modulePath?: string;
        contract?: string;
        context?: string[];
        imports?: string[];
        cases?: unknown[];
        body?: string;
        classOwner?: string;
        owner?: string;
        position?: { x: number; y: number };
        splitFrom?: string;
        stubs?: Array<{
            name: string;
            module?: string;
            signature: string;
            intent: string;
            language?: string;
            kind?: string;
            exported?: boolean;
            defaultExport?: boolean;
            extension?: string;
            modulePath?: string;
            contract?: string;
            context?: string[];
            imports?: string[];
            cases?: unknown[];
            body?: string;
            classOwner?: string;
            owner?: string;
            position?: { x: number; y: number };
        }>;
    }): Promise<Record<string, unknown>> {
        const ALLOWED_STUB_ITEM_KEYS = new Set([
            'name', 'module', 'signature', 'intent', 'language', 'kind', 'exported', 'defaultExport',
            'extension', 'modulePath', 'contract', 'context', 'imports', 'cases', 'body',
            'classOwner', 'owner', 'position',
        ]);
        const ALLOWED_TOP_KEYS = new Set([...ALLOWED_STUB_ITEM_KEYS, 'splitFrom', 'stubs']);
        const unknownTopKeys = Object.keys(args as Record<string, unknown>).filter(k => !ALLOWED_TOP_KEYS.has(k));
        if (unknownTopKeys.length > 0) {
            throw new Error(`Unknown key(s) [${unknownTopKeys.join(', ')}] in slate_define_stub arguments.`);
        }
        if (args.stubs !== undefined) {
            if (!Array.isArray(args.stubs)) {
                throw new Error('slate_define_stub "stubs" must be an array.');
            }
            for (let i = 0; i < args.stubs.length; i++) {
                const item = args.stubs[i] as unknown;
                if (!item || typeof item !== 'object' || Array.isArray(item)) {
                    throw new Error(`slate_define_stub stubs[${i}] must be an object.`);
                }
                const unknownKeys = Object.keys(item as Record<string, unknown>).filter(k => !ALLOWED_STUB_ITEM_KEYS.has(k));
                if (unknownKeys.length > 0) {
                    throw new Error(`Unknown key(s) [${unknownKeys.join(', ')}] in slate_define_stub stubs[${i}].`);
                }
            }
        }

        const stubList = args.stubs && args.stubs.length > 0
            ? args.stubs
            : (args.name && args.signature && args.intent ? [{
                name: args.name,
                module: args.module,
                signature: args.signature,
                intent: args.intent,
                language: args.language,
                kind: args.kind,
                exported: args.exported,
                defaultExport: args.defaultExport,
                extension: args.extension,
                modulePath: args.modulePath,
                contract: args.contract,
                context: args.context,
                imports: args.imports,
                cases: args.cases,
                body: args.body,
                classOwner: args.classOwner ?? args.owner,
                position: args.position,
            }] : []);

        if (stubList.length === 0) {
            throw new Error('Must provide name, signature, and intent for the stub, or a list of stubs.');
        }

        const layout = await this.readLayout();
        const baseLayout: SlateLayout = structuredClone(layout);
        const configText = await this.readTextIfExists(CONFIG_PATH);
        const rawProjectLang = configText ? parseConfig(configText).language : DEFAULT_NODE_LANGUAGE;
        const projectAdapter = (rawProjectLang ? tryGetLanguageAdapter(rawProjectLang) : null) ?? getLanguageAdapter(DEFAULT_NODE_LANGUAGE);
        const projectLanguage = projectAdapter.language;
        const createdIds: string[] = [];

        for (const item of stubList) {
            const rawModule = item.module ?? (args.stubs?.length ? undefined : args.module);
            let combinedName = item.name;
            if (rawModule !== undefined) {
                if (typeof rawModule !== 'string' || !rawModule.trim()) {
                    throw new Error(`Invalid "module" value for stub "${item.name}": must be a non-empty string.`);
                }
                const cleanMod = rawModule.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
                if (!combinedName.includes('/')) {
                    combinedName = `${cleanMod}/${combinedName}`;
                }
            }
            const name = assertSafeNodeId(combinedName);
            const nodeId = name;
            const nodeRelPath = pathForNodeId(nodeId);
            this.assertSafePath(nodeRelPath, NODES_DIR);

            // Check if node already exists before resolving language/metadata fallbacks
            const existingNode = await this.readExistingNode(nodeRelPath);
            const itemOwner = item.classOwner ?? item.owner;
            const argOwner = args.classOwner ?? args.owner;
            const rawOwner = itemOwner !== undefined ? itemOwner : (args.stubs?.length ? existingNode?.classOwner : (argOwner ?? existingNode?.classOwner));
            let ownerId: string | undefined;
            let ownerNode: SlateNode | null = null;
            if (rawOwner !== undefined) {
                ownerId = assertSafeNodeId(rawOwner);
                const ownerRelPath = pathForNodeId(ownerId);
                this.assertSafePath(ownerRelPath, NODES_DIR);
                ownerNode = await this.readExistingNode(ownerRelPath);
                if (!ownerNode || ownerNode.kind !== 'class') {
                    throw new Error(`Owner "${ownerId}" for stub "${nodeId}" does not exist or is not a class frame (define it first with slate_define_class).`);
                }
            }
            const rawItemLang = item.language ?? args.language ?? existingNode?.language ?? ownerNode?.language;
            const stubAdapter = rawItemLang ? tryGetLanguageAdapter(rawItemLang) : projectAdapter;
            const itemLanguage = stubAdapter?.language ?? null;
            if (!itemLanguage || !stubAdapter?.capabilities.stubs) {
                throw new Error(`Unsupported stub language "${rawItemLang}".`);
            }

            const signature = item.signature.trim();
            const requestedKind = item.kind ?? args.kind;
            if (requestedKind !== undefined && requestedKind !== 'type') {
                throw new Error(`Unsupported stub kind "${requestedKind}"; only "type" (interface/type alias) is permitted in slate_define_stub.`);
            }
            const isTypeDecl = stubAdapter.isTypeDeclarationSignature(signature, requestedKind);
            if (isTypeDecl && ownerId !== undefined) {
                throw new Error(`Type/interface node "${nodeId}" cannot specify classOwner.`);
            }

            if (existingNode) {
                if (existingNode.locked) {
                    throw new Error(`Node "${nodeId}" is locked and cannot be modified.`);
                }
                const existingLang = existingNode.language ?? itemLanguage;
                if (!(existingNode.kind === 'type' && isTypeDecl)) {
                    const existingValidation = validateNodeStub(existingNode, existingLang);
                    if (!existingValidation.valid) {
                        throw new Error(
                            `Node "${nodeId}" already has an active implementation and cannot be overwritten with a stub. ` +
                            `Frontier Architect only authors stubs for unimplemented nodes. Existing implementation: ${existingValidation.reason}`
                        );
                    }
                }
            }

            const intent = item.intent.trim();
            const contract = item.contract !== undefined ? item.contract.trim() : (existingNode?.contract ?? '');
            const context = item.context !== undefined ? item.context : (existingNode?.context ?? []);
            const rawImports = item.imports !== undefined ? item.imports : (args.stubs?.length ? undefined : args.imports);
            const imports = rawImports !== undefined
                ? this.normalizeStubImports(rawImports, itemLanguage, nodeId)
                : (existingNode?.imports ?? []);
            const allowedCaseCallables = ownerNode ? [ownerNode.name] : [];
            const cases = item.cases !== undefined
                ? this.normalizeStubCases(item.cases, itemLanguage, nodeId, allowedCaseCallables)
                : (existingNode?.cases ?? []);

            const builtStub = stubAdapter.buildStubNode({
                name,
                signature,
                intent,
                body: item.body,
                ownerId,
                existingNode,
                ownerNode,
                modulePath: item.modulePath ?? args.modulePath,
                extension: item.extension ?? args.extension,
                exported: item.exported ?? args.exported,
                defaultExport: item.defaultExport ?? args.defaultExport,
                isTypeDecl,
            });
            const initialNode = builtStub.node;
            const code = builtStub.code;
            const nodeKindOut = builtStub.kind;
            const extra = builtStub.extra;

            const inputsChanged = Boolean(existingNode) && (
                JSON.stringify(existingNode!.code) !== JSON.stringify(code)
                || existingNode!.contract !== contract
                || JSON.stringify(existingNode!.context) !== JSON.stringify(context)
                || JSON.stringify(existingNode!.cases ?? []) !== JSON.stringify(cases)
                || JSON.stringify(existingNode!.imports) !== JSON.stringify(imports)
            );
            const verification = existingNode?.verification
                ? (inputsChanged && existingNode.verification.state !== 'untested'
                    ? { ...existingNode.verification, state: 'stale' as const }
                    : existingNode.verification)
                : undefined;

            const node: SlateNode = {
                name: initialNode.name,
                ...(itemLanguage !== DEFAULT_NODE_LANGUAGE ? { language: itemLanguage } : {}),
                ...(nodeKindOut !== undefined ? { kind: nodeKindOut } : {}),
                ...(ownerId !== undefined ? { classOwner: ownerId } : {}),
                intent,
                contract,
                context,
                cases,
                ...(existingNode?.check !== undefined ? { check: existingNode.check } : {}),
                ...(verification !== undefined ? { verification } : {}),
                examples: existingNode?.examples ?? [],
                describedBy: existingNode?.describedBy ?? 'human',
                locked: false,
                ...(existingNode?.order !== undefined ? { order: existingNode.order } : {}),
                imports,
                uses: existingNode?.uses ?? [],
                code,
                extra,
            };

            await this.writeNodePaired(nodeId, node);

            if (item.position && Number.isFinite(item.position.x) && Number.isFinite(item.position.y)) {
                layout.positions[nodeId] = { x: item.position.x, y: item.position.y };
            }

            createdIds.push(nodeId);
            if (this.bridge?.onStubDefined) await this.bridge.onStubDefined(nodeId);
        }

        // If this was a split operation, update the original node's context or note if it exists
        if (args.splitFrom) {
            const safeSplitFrom = assertSafeNodeId(args.splitFrom);
            const originalPath = pathForNodeId(safeSplitFrom);
            this.assertSafePath(originalPath, NODES_DIR);
            try {
                const origNode = await this.readExistingNode(originalPath);
                if (origNode) {
                    origNode.context = [...new Set([...origNode.context, ...createdIds])];
                    await this.writeNodePaired(safeSplitFrom, origNode);
                }
            } catch {
                // Ignore if original file not found
            }
        }

        await this.writeLayout(layout, baseLayout);

        return {
            ok: true,
            created: createdIds,
            splitFrom: args.splitFrom ?? null,
        };
    }

    /** Tool: slate_define_class */
    async toolDefineClass(args: {
        name?: string;
        signature?: string;
        intent?: string;
        language?: string;
        modulePath?: string;
        extension?: string;
        exported?: boolean;
        defaultExport?: boolean;
        contract?: string;
        decorators?: unknown;
        fields?: unknown;
        imports?: unknown;
        context?: unknown;
        position?: { x: number; y: number };
    }): Promise<Record<string, unknown>> {
        if (!args.name || !args.signature || !args.intent) {
            throw new Error('Must provide name, signature, and intent to define a class frame.');
        }
        const nodeId = assertSafeNodeId(args.name);
        const nodeRelPath = pathForNodeId(nodeId);
        this.assertSafePath(nodeRelPath, NODES_DIR);
        const existingNode = await this.readExistingNode(nodeRelPath);
        if (existingNode?.locked) {
            throw new Error(`Node "${nodeId}" is locked and cannot be modified.`);
        }
        if (existingNode && existingNode.kind !== 'class') {
            throw new Error(`Node "${nodeId}" already exists and is not a class frame.`);
        }
        const configText = await this.readTextIfExists(CONFIG_PATH);
        const rawProjectLang = configText ? parseConfig(configText).language : DEFAULT_NODE_LANGUAGE;
        const projectAdapter = (rawProjectLang ? tryGetLanguageAdapter(rawProjectLang) : null) ?? getLanguageAdapter(DEFAULT_NODE_LANGUAGE);
        const projectLanguage = projectAdapter.language;
        const rawLang = args.language ?? existingNode?.language;
        const classAdapter = rawLang ? tryGetLanguageAdapter(rawLang) : projectAdapter;
        const itemLanguage = classAdapter?.language ?? null;
        if (!itemLanguage || !classAdapter?.capabilities.classFrames) {
            throw new Error(`Unsupported class language "${rawLang}".`);
        }
        const decorators = args.decorators !== undefined
            ? (Array.isArray(args.decorators) && args.decorators.every(d => typeof d === 'string')
                ? args.decorators
                : (() => { throw new Error(`Class "${nodeId}" decorators must be an array of strings.`); })())
            : [];
        const fields = args.fields !== undefined
            ? (Array.isArray(args.fields) && args.fields.every(f => typeof f === 'string')
                ? args.fields
                : (() => { throw new Error(`Class "${nodeId}" fields must be an array of strings.`); })())
            : [];
        const frame = classFrameFromHeader(
            args.signature,
            args.intent,
            fields,
            decorators,
            args.contract ?? existingNode?.contract ?? '',
            {
                language: itemLanguage,
                exported: args.exported,
                defaultExport: args.defaultExport,
                extension: args.extension ?? (typeof existingNode?.extra?.extension === 'string' ? existingNode.extra.extension : undefined),
                modulePath: args.modulePath ?? (typeof existingNode?.extra?.modulePath === 'string' ? existingNode.extra.modulePath : undefined),
            },
        );
        const leafName = nodeId.split('/').pop() ?? nodeId;
        if (frame.name !== leafName) {
            throw new Error(`Class signature name "${frame.name}" does not match provided node name "${nodeId}".`);
        }
        const imports = args.imports !== undefined
            ? this.normalizeStubImports(args.imports, itemLanguage, nodeId)
            : (existingNode?.imports ?? []);
        classAdapter.assertSafeClassFrameImports(imports, nodeId);
        const context = args.context !== undefined
            ? (Array.isArray(args.context) && args.context.every(c => typeof c === 'string')
                ? args.context
                : (() => { throw new Error(`Class "${nodeId}" context must be an array of node IDs.`); })())
            : (existingNode?.context ?? []);

        const node: SlateNode = {
            ...frame,
            ...(itemLanguage !== DEFAULT_NODE_LANGUAGE ? { language: itemLanguage } : {}),
            context,
            examples: existingNode?.examples ?? [],
            describedBy: existingNode?.describedBy ?? 'human',
            locked: false,
            ...(existingNode?.order !== undefined ? { order: existingNode.order } : {}),
            imports,
            uses: existingNode?.uses ?? [],
            extra: { ...(existingNode?.extra ?? {}), ...(frame.extra ?? {}) },
        };

        await this.writeNodePaired(nodeId, node);

        if (args.position && Number.isFinite(args.position.x) && Number.isFinite(args.position.y)) {
            const pos = { x: args.position.x, y: args.position.y };
            await this.updateLayout(layout => {
                layout.positions[nodeId] = pos;
            });
        }
        if (this.bridge?.onStubDefined) await this.bridge.onStubDefined(nodeId);

        const meta = extractClassFrameMetadata(node.code, itemLanguage);
        return {
            ok: true,
            nodeId,
            language: itemLanguage,
            kind: 'class',
            bases: meta.bases,
            decorators: meta.decorators,
            fields: meta.fields,
        };
    }

    /** Tool: slate_wire_flow */
    async toolWireFlow(args: {
        flow?: string;
        inputs?: Array<{ name: string; annotation?: string | null }>;
        outputs?: Array<{ name: string; annotation?: string | null }>;
        instances?: Array<{ id: string; node?: string; kind?: 'value'; value?: string; position?: { x: number; y: number } }>;
        regions?: Array<FlowRegion & { position?: { x: number; y: number } }>;
        wires?: Array<{ from: string; to: string }>;
        disconnect?: Array<{ from: string; to: string }>;
        removeInstances?: string[];
        removeRegions?: string[];
        cases?: TestCase[];
        async?: boolean;
    }): Promise<Record<string, unknown>> {
        const flowId = assertSafeFlowId(args.flow || MAIN_FLOW);
        const flowRelPath = pathForFlowId(flowId);
        this.assertSafePath(flowRelPath, 'slate/flows');
        let flow: SlateFlow;

        const rawFlow = await this.readTextIfExists(flowRelPath);
        if (rawFlow === null) {
            const flowName = flowId.includes('/') ? flowId.slice(flowId.lastIndexOf('/') + 1) : flowId;
            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(flowName)) {
                throw new Error(`Invalid flow identifier "${flowName}" derived from flow ID "${flowId}".`);
            }
            flow = emptyFlow(flowName);
        } else {
            try {
                flow = parseFlow(rawFlow);
            } catch (error) {
                throw new Error(`Existing flow file "${flowRelPath}" is invalid and was not modified: ${(error as Error).message}`);
            }
        }

        if (args.inputs !== undefined) {
            const nextInputs = this.normalizeFlowPortsArg(args.inputs, 'inputs');
            const validInputNames = new Set(nextInputs.map(p => p.name));
            flow = {
                ...flow,
                inputs: nextInputs,
                wires: flow.wires.filter(w => {
                    const fromEp = parseEndpoint(w.from);
                    if (fromEp.instance !== null || !fromEp.port.startsWith('input:')) return true;
                    return validInputNames.has(fromEp.port.slice('input:'.length));
                }),
            };
        }
        if (args.outputs !== undefined) {
            const nextOutputs = this.normalizeFlowPortsArg(args.outputs, 'outputs');
            const validOutputNames = new Set(nextOutputs.map(p => p.name));
            flow = {
                ...flow,
                outputs: nextOutputs,
                wires: flow.wires.filter(w => {
                    const toEp = parseEndpoint(w.to);
                    if (toEp.instance !== null || !toEp.port.startsWith('output:')) return true;
                    return validOutputNames.has(toEp.port.slice('output:'.length));
                }),
            };
        }

        const layout = await this.readLayout();
        const baseLayout: SlateLayout = structuredClone(layout);
        let layoutChanged = false;

        // 1. Remove instances if requested
        if (args.removeInstances && args.removeInstances.length > 0) {
            flow = removeInstances(flow, args.removeInstances);
            for (const id of args.removeInstances) {
                if (flowId === MAIN_FLOW) delete layout.positions[id];
                else if (layout.flowPositions[flowId]) delete layout.flowPositions[flowId][id];
            }
            layoutChanged = true;
        }

        // 2. Add or update instances
        if (args.instances && args.instances.length > 0) {
            for (const inst of args.instances) {
                const existingIdx = flow.instances.findIndex((i: FlowInstance) => i.id === inst.id);
                const existing = existingIdx >= 0 ? flow.instances[existingIdx] : undefined;
                let nextInst: FlowInstance;
                if (existing) {
                    // Preserve the existing instance unless the caller explicitly changes it.
                    nextInst = { ...existing } as FlowInstance;
                    if (inst.kind === 'value') {
                        nextInst = { id: inst.id, kind: 'value', value: inst.value ?? ('value' in existing ? (existing as { value?: string }).value ?? '0' : '0') } as FlowInstance;
                    } else if (inst.node) {
                        nextInst = { id: inst.id, node: inst.node } as FlowInstance;
                    } else if ('kind' in existing && (existing as { kind?: string }).kind === 'value' && inst.value !== undefined) {
                        (nextInst as { value?: string }).value = inst.value;
                    }
                } else if (inst.kind === 'value') {
                    nextInst = { id: inst.id, kind: 'value', value: inst.value ?? '0' };
                } else {
                    nextInst = { id: inst.id, node: inst.node || inst.id };
                }

                if (existingIdx >= 0) {
                    flow.instances[existingIdx] = nextInst;
                } else {
                    flow.instances.push(nextInst);
                }

                if (inst.position && Number.isFinite(inst.position.x) && Number.isFinite(inst.position.y)) {
                    if (flowId === MAIN_FLOW) {
                        layout.positions[inst.id] = { x: inst.position.x, y: inst.position.y };
                    } else {
                        (layout.flowPositions[flowId] ??= {})[inst.id] = { x: inst.position.x, y: inst.position.y };
                    }
                    layoutChanged = true;
                }
            }
        }

        // 1b. Remove regions if requested
        if (args.removeRegions && args.removeRegions.length > 0) {
            for (const regionId of args.removeRegions) {
                flow = removeRegion(flow, regionId);
                if (flowId === MAIN_FLOW) delete layout.positions[regionId];
                else if (layout.flowPositions[flowId]) delete layout.flowPositions[flowId][regionId];
            }
            layoutChanged = true;
        }

        // 2b. Add or update control-flow regions
        if (args.regions && args.regions.length > 0) {
            for (const rawRegion of args.regions) {
                if (!rawRegion || typeof rawRegion !== 'object') {
                    throw new Error('Each region entry must be an object.');
                }
                const { position, ...regionData } = rawRegion;
                const region = regionData as FlowRegion;
                if (flow.instances.some(i => i.id === region.id)) {
                    throw new Error(`Region "${region.id}" collides with an existing instance ID in flow "${flowId}".`);
                }
                const existingRegions = flow.regions ?? [];
                const existingIdx = existingRegions.findIndex(r => r.id === region.id);
                if (existingIdx >= 0) {
                    const updated = [...existingRegions];
                    updated[existingIdx] = region;
                    flow = { ...flow, regions: updated };
                } else {
                    flow = addRegion(flow, region);
                }
                if (position && Number.isFinite(position.x) && Number.isFinite(position.y)) {
                    if (flowId === MAIN_FLOW) {
                        layout.positions[region.id] = { x: position.x, y: position.y };
                    } else {
                        (layout.flowPositions[flowId] ??= {})[region.id] = { x: position.x, y: position.y };
                    }
                    layoutChanged = true;
                }
            }
        }

        // 2c. Replace flow test cases if provided
        if (args.cases !== undefined) {
            if (!Array.isArray(args.cases)) {
                throw new Error('Flow "cases" must be an array of test case objects.');
            }
            const normalizedCases: TestCase[] = args.cases.map((tc, idx) => {
                if (!tc || typeof tc !== 'object' || !tc.inputs || typeof tc.inputs !== 'object' || Array.isArray(tc.inputs)) {
                    throw new Error(`Flow case #${idx + 1} must be an object with an "inputs" object.`);
                }
                const out: TestCase = {
                    id: tc.id !== undefined ? String(tc.id) : `case_${idx + 1}`,
                    inputs: tc.inputs,
                };
                if (tc.description !== undefined) out.description = String(tc.description);
                if (tc.expected !== undefined) out.expected = tc.expected;
                if (tc.error !== undefined) out.error = String(tc.error);
                return out;
            });
            flow = { ...flow, cases: normalizedCases };
        }

        if (args.async !== undefined) {
            if (typeof args.async !== 'boolean') {
                throw new Error('Flow "async" must be a boolean.');
            }
            flow = { ...flow, async: args.async ? true : undefined };
        }

        // 3. Disconnect wires
        if (args.disconnect && args.disconnect.length > 0) {
            for (const w of args.disconnect) {
                flow = disconnect(flow, w.from, w.to);
            }
        }

        // 4. Connect wires
        const hasEndpointOwner = (id: string): boolean =>
            flow.instances.some(i => i.id === id) || (flow.regions ?? []).some(r => r.id === id);

        if (args.wires && args.wires.length > 0) {
            for (const wire of args.wires) {
                const { from, to } = wire;
                if (!from || !to) throw new Error('Wire must specify both "from" and "to" endpoints.');
                const fromEp = parseEndpoint(from);
                const toEp = parseEndpoint(to);
                if (fromEp.instance !== null && fromEp.instance === toEp.instance) {
                    throw new Error(`Self-loop rejected: node instance "${fromEp.instance}" cannot wire into itself.`);
                }
                if (fromEp.instance === null) {
                    if (!fromEp.port.startsWith('input:')) {
                        throw new Error(`Wire source "${from}" must originate from an instance port or "input:<port>".`);
                    }
                    const portName = fromEp.port.slice('input:'.length);
                    if (!flow.inputs.some(p => p.name === portName)) {
                        throw new Error(`Flow input port "${portName}" does not exist in flow "${flowId}". Declare it in "inputs" before wiring.`);
                    }
                } else if (!hasEndpointOwner(fromEp.instance)) {
                    throw new Error(`Instance or region "${fromEp.instance}" does not exist in flow "${flowId}". Define or add it before connecting wires.`);
                }
                if (toEp.instance === null) {
                    if (!toEp.port.startsWith('output:')) {
                        throw new Error(`Wire destination "${to}" must target an instance port or "output:<port>".`);
                    }
                    const portName = toEp.port.slice('output:'.length);
                    if (!flow.outputs.some(p => p.name === portName)) {
                        throw new Error(`Flow output port "${portName}" does not exist in flow "${flowId}". Declare it in "outputs" before wiring.`);
                    }
                } else if (!hasEndpointOwner(toEp.instance)) {
                    throw new Error(`Instance or region "${toEp.instance}" does not exist in flow "${flowId}". Define or add it before connecting wires.`);
                }
                flow = connect(flow, from, to);
            }
        }

        const serializedFlow = serializeFlow(flow);
        const validatedFlow = parseFlow(serializedFlow);
        await this.assertNoFlowCycle(flowId, validatedFlow);
        await this.writeJsonFile(flowRelPath, serializedFlow);
        if (layoutChanged) {
            await this.writeLayout(layout, baseLayout);
        }

        if (this.bridge?.onFlowWired) await this.bridge.onFlowWired(flowId);

        return {
            ok: true,
            flow: validatedFlow.name,
            inputs: validatedFlow.inputs,
            outputs: validatedFlow.outputs,
            instances: validatedFlow.instances,
            ...(validatedFlow.regions && validatedFlow.regions.length > 0 ? { regions: validatedFlow.regions } : {}),
            ...(validatedFlow.cases && validatedFlow.cases.length > 0 ? { cases: validatedFlow.cases } : {}),
            wires: validatedFlow.wires,
        };
    }

    private async assertNoFlowCycle(candidateFlowId: string, candidateFlow: SlateFlow): Promise<void> {
        const allFlows = new Map<string, SlateFlow>();
        for (const rel of await this.findFlowFiles()) {
            const id = flowIdForPath(rel);
            if (!id) continue;
            const raw = await this.readTextIfExists(rel);
            if (raw === null) continue;
            try {
                allFlows.set(id, parseFlow(raw));
            } catch {
                // Ignore unrelated malformed flows
            }
        }
        allFlows.set(candidateFlowId, candidateFlow);

        const normalizeFlowRef = (raw: string): string => {
            if (raw.startsWith('flows/')) return raw.slice('flows/'.length);
            if (raw.startsWith('flow:')) return raw.slice('flow:'.length);
            return raw;
        };

        const referencedFlows = (f: SlateFlow): string[] => {
            const refs: string[] = [];
            for (const inst of f.instances) {
                if ('node' in inst && typeof inst.node === 'string') {
                    const targetId = normalizeFlowRef(inst.node);
                    if (allFlows.has(targetId)) refs.push(targetId);
                }
            }
            for (const region of f.regions ?? []) {
                if (region.kind === 'branch') {
                    const thenId = normalizeFlowRef(region.thenFlow);
                    if (allFlows.has(thenId)) refs.push(thenId);
                    if (region.elseFlow) {
                        const elseId = normalizeFlowRef(region.elseFlow);
                        if (allFlows.has(elseId)) refs.push(elseId);
                    }
                } else {
                    const bodyId = normalizeFlowRef(region.bodyFlow);
                    if (allFlows.has(bodyId)) refs.push(bodyId);
                }
            }
            return refs;
        };

        const visiting = new Set<string>();
        const visited = new Set<string>();
        const dfs = (current: string, trail: string[]): void => {
            if (visiting.has(current)) {
                throw new Error(`Cyclic flow reference rejected: ${[...trail, current].join(' -> ')}.`);
            }
            if (visited.has(current)) return;
            visiting.add(current);
            const f = allFlows.get(current);
            if (f) {
                for (const next of referencedFlows(f)) {
                    dfs(next, [...trail, current]);
                }
            }
            visiting.delete(current);
            visited.add(current);
        };
        dfs(candidateFlowId, []);
    }

    private async loadFlowExecutionContext(): Promise<{
        config: SlateConfig;
        documents: Map<string, SlateNode>;
        flows: Map<string, SlateFlow>;
    }> {
        const rawConfig = await this.readTextIfExists(CONFIG_PATH);
        if (rawConfig === null) {
            throw new Error(`Missing "${CONFIG_PATH}"; initialize or configure a Slate project first.`);
        }
        const config = parseConfig(rawConfig);
        const documents = new Map<string, SlateNode>();
        for (const rel of await this.findNodeFiles()) {
            const id = nodeIdForPath(rel);
            if (!id) continue;
            const node = await this.readExistingNode(rel);
            if (node) documents.set(id, node);
        }
        const flows = new Map<string, SlateFlow>();
        for (const rel of await this.findFlowFiles()) {
            const id = flowIdForPath(rel);
            if (!id) continue;
            const raw = await this.readTextIfExists(rel);
            if (raw === null) continue;
            flows.set(id, parseFlow(raw));
        }
        return { config, documents, flows };
    }

    /** Tool: slate_run_flow */
    async toolRunFlow(args: {
        flow?: string;
        inputs?: Record<string, unknown>;
        timeoutMs?: number;
    }): Promise<Record<string, unknown>> {
        const flowId = assertSafeFlowId(args.flow || MAIN_FLOW);
        const { config, documents, flows } = await this.loadFlowExecutionContext();
        if (!flows.has(flowId)) {
            throw new Error(`Flow "${flowId}" does not exist under "${FLOWS_DIR}".`);
        }
        const snapshot = await runFlow({
            workspaceRoot: this.workspaceRoot,
            flowId,
            documents,
            flows,
            config,
            pythonPath: config.pythonPath,
            inputs: args.inputs && typeof args.inputs === 'object' && !Array.isArray(args.inputs) ? args.inputs : undefined,
            timeoutMs: typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs) && args.timeoutMs > 0 ? args.timeoutMs : undefined,
            isTrusted: this.isWorkspaceTrusted(),
        });
        return {
            ok: snapshot.status === 'completed',
            flowId,
            status: snapshot.status,
            flowOutputs: snapshot.flowOutputs ?? {},
            valuesByUse: snapshot.valuesByUse,
            observations: snapshot.observations,
            ...(snapshot.error ? { error: snapshot.error } : {}),
            durationMs: snapshot.durationMs,
        };
    }

    /** Tool: slate_verify_flow */
    async toolVerifyFlow(args: {
        flow?: string;
        timeoutMs?: number;
    }): Promise<Record<string, unknown>> {
        const { config, documents, flows } = await this.loadFlowExecutionContext();
        const targetIds: string[] = [];
        if (args.flow) {
            const flowId = assertSafeFlowId(args.flow);
            if (!flows.has(flowId)) {
                throw new Error(`Flow "${flowId}" does not exist under "${FLOWS_DIR}".`);
            }
            targetIds.push(flowId);
        } else {
            for (const [id, f] of [...flows.entries()].sort(([a], [b]) => a.localeCompare(b))) {
                const cases = f.cases ?? (Array.isArray((f.extra as Record<string, unknown>)?.cases) ? (f.extra as Record<string, unknown>).cases as TestCase[] : []);
                if (cases.length > 0) targetIds.push(id);
            }
        }

        const timeoutMs = typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs) && args.timeoutMs > 0
            ? args.timeoutMs
            : undefined;
        const summaries = [];
        let totalCases = 0;
        let passedCases = 0;
        let failedCases = 0;

        for (const id of targetIds) {
            const flowObj = flows.get(id)!;
            const summary = await runFlowGuardrails(id, flowObj, {
                workspaceRoot: this.workspaceRoot,
                documents,
                flows,
                config,
                pythonPath: config.pythonPath,
                timeoutMs,
                isTrusted: this.isWorkspaceTrusted(),
            });
            summaries.push(summary);
            totalCases += summary.totalCases;
            passedCases += summary.passedCases;
            failedCases += summary.failedCases;
        }

        return {
            ok: failedCases === 0,
            totalFlows: flows.size,
            verifiedFlows: summaries.length,
            totalCases,
            passedCases,
            failedCases,
            summaries,
        };
    }

    private assertNoSecretArgs(args: Record<string, unknown>, toolName: string): void {
        const forbidden = new Set(['apikey', 'api_key', 'token', 'secret', 'authorization']);
        for (const key of Object.keys(args)) {
            if (forbidden.has(key.toLowerCase())) {
                throw new Error(`Raw API keys are rejected in ${toolName}; pass "apiKeyEnv" with an environment variable name instead.`);
            }
        }
    }

    private parseEnvVarArg(raw: unknown): string | undefined {
        if (raw === undefined) return undefined;
        if (typeof raw !== 'string') {
            throw new Error('apiKeyEnv must be an environment variable name string.');
        }
        const trimmed = raw.trim();
        if (!trimmed) return undefined;
        if (/^(?:sk-|bearer\s+)/i.test(trimmed) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) {
            throw new Error('apiKeyEnv must be an environment variable name (e.g. "OPENROUTER_API_KEY"), not a raw API key.');
        }
        return trimmed;
    }

    private parseProviderArg(raw: unknown): SlateLlmProvider | undefined {
        if (raw === undefined) return undefined;
        const allowed = new Set<SlateLlmProvider>(['llama.cpp', 'ollama', 'openrouter', 'openai-compatible']);
        if (typeof raw !== 'string' || !allowed.has(raw as SlateLlmProvider)) {
            throw new Error('provider must be one of "llama.cpp", "ollama", "openrouter", or "openai-compatible".');
        }
        return raw as SlateLlmProvider;
    }

    private async readProjectLlm(): Promise<SlateLlmConfig | undefined> {
        const raw = await this.readTextIfExists(CONFIG_PATH);
        if (raw === null) return undefined;
        try {
            return parseConfig(raw).llm;
        } catch {
            return undefined;
        }
    }

    /** Tool: slate_llm_status */
    async toolLlmStatus(args: { endpoint?: string; timeoutMs?: number }): Promise<Record<string, unknown>> {
        const projectLlm = await this.readProjectLlm();
        const bridgeConfig = this.bridge?.getLlamaConfig ? this.bridge.getLlamaConfig() : undefined;
        const override = typeof args.endpoint === 'string' && args.endpoint.trim()
            ? { endpoint: args.endpoint.trim() }
            : undefined;
        const resolved = resolveLlmConfig(projectLlm, bridgeConfig, process.env, override);
        validateLlmEndpointUrl(resolved.endpoint);
        const access = evaluateProjectCredentialAccess({
            projectLlm,
            override,
            fallback: bridgeConfig,
            resolved,
            isTrusted: this.isWorkspaceTrusted(),
            approvedPairings: this.getApprovedCredentialPairings(),
        });
        if (!access.allowRequest) {
            throw new Error(access.reason ?? 'Workspace is not trusted; refusing request to configured LLM endpoint.');
        }
        if (access.requiresApproval && !access.allowCredential) {
            throw new Error(access.reason ?? 'Explicit approval required before sending credentials to configured LLM endpoint.');
        }
        const timeoutMs = typeof args.timeoutMs === 'number' && args.timeoutMs > 0 ? args.timeoutMs : 3000;
        const health = await checkLlamaHealth(
            resolved.endpoint,
            resolved.model,
            timeoutMs,
            resolved.apiKey ? { apiKey: resolved.apiKey } : undefined,
        );
        return {
            ok: health.ok,
            provider: resolved.provider,
            endpoint: resolved.endpoint,
            model: resolved.model,
            ...(resolved.apiKeyEnv ? { apiKeyEnv: resolved.apiKeyEnv } : {}),
            hasApiKey: resolved.hasApiKey,
            statusText: health.statusText,
            models: health.models ?? [],
        };
    }

    /** Tool: slate_configure_llm */
    async toolConfigureLlm(args: Record<string, unknown> & {
        provider?: string;
        endpoint?: string;
        model?: string;
        apiKeyEnv?: string;
        concurrency?: number;
        outputTokens?: number;
        contextWindow?: number;
        timeoutSeconds?: number;
        writeToProject?: boolean;
    }): Promise<Record<string, unknown>> {
        this.assertNoSecretArgs(args, 'slate_configure_llm');
        const provider = this.parseProviderArg(args.provider);
        const apiKeyEnv = this.parseEnvVarArg(args.apiKeyEnv);

        let endpoint: string;
        if (typeof args.endpoint === 'string' && args.endpoint.trim()) {
            const trimmed = args.endpoint.trim();
            validateLlmEndpointUrl(trimmed);
            endpoint = trimmed;
        } else if (provider) {
            endpoint = resolveLlmConfig({ provider }).endpoint;
            validateLlmEndpointUrl(endpoint);
        } else {
            throw new Error('A valid HTTP/HTTPS endpoint URL is required (e.g. "http://127.0.0.1:8080").');
        }

        const effectiveProvider = provider ?? inferProviderFromEndpoint(endpoint);
        const model = typeof args.model === 'string' && args.model.trim()
            ? args.model.trim()
            : (effectiveProvider === 'openrouter' ? DEFAULT_OPENROUTER_MODEL : 'local');
        const timeoutSeconds = typeof args.timeoutSeconds === 'number' ? args.timeoutSeconds : 120;
        const concurrency = typeof args.concurrency === 'number' ? args.concurrency : undefined;
        const outputTokens = typeof args.outputTokens === 'number' ? args.outputTokens : undefined;
        const contextWindow = typeof args.contextWindow === 'number' ? args.contextWindow : undefined;

        const existingProjectLlm = await this.readProjectLlm();
        const bridgeConfig = this.bridge?.getLlamaConfig ? this.bridge.getLlamaConfig() : undefined;
        const callOverride: LlmConfigInput = {
            ...(provider ? { provider } : {}),
            endpoint,
            model,
            ...(typeof args.timeoutSeconds === 'number' ? { timeoutSeconds } : {}),
            ...(apiKeyEnv !== undefined ? { apiKeyEnv } : {}),
            ...(concurrency !== undefined ? { concurrency } : {}),
            ...(outputTokens !== undefined ? { outputTokens } : {}),
            ...(contextWindow !== undefined ? { contextWindow } : {}),
        };
        const candidateProjectLlm: SlateLlmConfig | undefined = args.writeToProject === true
            ? {
                ...(existingProjectLlm ?? {}),
                ...(provider ? { provider } : {}),
                endpoint,
                model,
                ...(apiKeyEnv !== undefined ? { apiKeyEnv } : {}),
                ...(concurrency !== undefined ? { concurrency } : {}),
                ...(outputTokens !== undefined ? { outputTokens } : {}),
                ...(contextWindow !== undefined ? { contextWindow } : {}),
                ...(typeof args.timeoutSeconds === 'number' ? { timeoutSeconds } : {}),
            }
            : existingProjectLlm;

        const precheckResolved = resolveLlmConfig(candidateProjectLlm, bridgeConfig, process.env, callOverride);
        validateLlmEndpointUrl(precheckResolved.endpoint);
        const access = evaluateProjectCredentialAccess({
            projectLlm: candidateProjectLlm,
            override: callOverride,
            fallback: bridgeConfig,
            resolved: precheckResolved,
            isTrusted: this.isWorkspaceTrusted(),
            approvedPairings: this.getApprovedCredentialPairings(),
        });
        if (!access.allowRequest) {
            throw new Error(access.reason ?? 'Workspace is not trusted; refusing request to configured LLM endpoint.');
        }
        if (access.requiresApproval && !access.allowCredential) {
            throw new Error(access.reason ?? 'Explicit approval required before sending credentials to configured LLM endpoint.');
        }

        let wroteToProject = false;
        let projectLlm = existingProjectLlm;
        if (args.writeToProject === true) {
            const rawConfig = await this.readTextIfExists(CONFIG_PATH);
            if (rawConfig === null) {
                throw new Error(`Cannot persist llm configuration: "${CONFIG_PATH}" does not exist.`);
            }
            const config = parseConfig(rawConfig);
            const nextLlm: SlateLlmConfig = {
                ...(config.llm ?? {}),
                ...(provider ? { provider } : {}),
                endpoint,
                model,
                ...(apiKeyEnv !== undefined ? { apiKeyEnv } : {}),
                ...(concurrency !== undefined ? { concurrency } : {}),
                ...(outputTokens !== undefined ? { outputTokens } : {}),
                ...(contextWindow !== undefined ? { contextWindow } : {}),
                ...(typeof args.timeoutSeconds === 'number' ? { timeoutSeconds } : {}),
            };
            config.llm = nextLlm;
            const serialized = serializeConfig(config);
            parseConfig(serialized);
            await this.writeJsonFile(CONFIG_PATH, serialized);
            projectLlm = nextLlm;
            wroteToProject = true;
        }

        if (this.bridge?.setLlamaConfig) {
            await this.bridge.setLlamaConfig({
                ...(provider ? { provider } : {}),
                endpoint,
                model,
                timeoutSeconds,
                ...(apiKeyEnv !== undefined ? { apiKeyEnv } : {}),
                ...(concurrency !== undefined ? { concurrency } : {}),
                ...(outputTokens !== undefined ? { outputTokens } : {}),
                ...(contextWindow !== undefined ? { contextWindow } : {}),
            });
        }

        const resolved = resolveLlmConfig(
            projectLlm,
            this.bridge?.getLlamaConfig ? this.bridge.getLlamaConfig() : undefined,
            process.env,
            callOverride,
        );
        const health = await checkLlamaHealth(
            resolved.endpoint,
            resolved.model,
            3000,
            resolved.apiKey ? { apiKey: resolved.apiKey } : undefined,
        );
        return {
            updated: true,
            ...(wroteToProject ? { writeToProject: true } : {}),
            provider: resolved.provider,
            endpoint: resolved.endpoint,
            model: resolved.model,
            ...(resolved.apiKeyEnv ? { apiKeyEnv: resolved.apiKeyEnv } : {}),
            hasApiKey: resolved.hasApiKey,
            reachable: health.ok,
            statusText: health.statusText,
            models: health.models ?? [],
        };
    }

    /** Tool: slate_forge_batch */
    async toolForgeBatch(args: Record<string, unknown> & {
        nodeIds?: string[];
        allStubs?: boolean;
        concurrency?: number;
        maxRevisions?: number;
        verify?: boolean;
        write?: boolean;
        overwrite?: boolean;
        provider?: string;
        endpoint?: string;
        model?: string;
        apiKeyEnv?: string;
        timeoutSeconds?: number;
        outputTokens?: number;
        verbose?: boolean;
    }): Promise<Record<string, unknown>> {
        this.assertNoSecretArgs(args, 'slate_forge_batch');
        const provider = this.parseProviderArg(args.provider);
        const apiKeyEnv = this.parseEnvVarArg(args.apiKeyEnv);

        let endpoint: string | undefined;
        if (typeof args.endpoint === 'string' && args.endpoint.trim()) {
            const trimmed = args.endpoint.trim();
            validateLlmEndpointUrl(trimmed);
            endpoint = trimmed;
        }

        const hasLlmOverride = Boolean(
            provider || endpoint || args.model || apiKeyEnv
            || typeof args.timeoutSeconds === 'number' || typeof args.outputTokens === 'number',
        );
        const llmOverride: LlmConfigInput | undefined = hasLlmOverride
            ? {
                ...(provider ? { provider } : {}),
                ...(endpoint ? { endpoint } : {}),
                ...(typeof args.model === 'string' && args.model.trim() ? { model: args.model.trim() } : {}),
                ...(apiKeyEnv ? { apiKeyEnv } : {}),
                ...(typeof args.timeoutSeconds === 'number' ? { timeoutSeconds: args.timeoutSeconds } : {}),
                ...(typeof args.outputTokens === 'number' ? { outputTokens: args.outputTokens } : {}),
            }
            : undefined;

        const result = await batchForgeWorkspace({
            workspaceRoot: this.workspaceRoot,
            nodeIds: Array.isArray(args.nodeIds) ? args.nodeIds.filter((x): x is string => typeof x === 'string') : undefined,
            allStubs: typeof args.allStubs === 'boolean' ? args.allStubs : undefined,
            concurrency: typeof args.concurrency === 'number' ? args.concurrency : undefined,
            candidates: typeof args.candidates === 'number' ? args.candidates : undefined,
            maxRevisions: typeof args.maxRevisions === 'number' ? args.maxRevisions : undefined,
            verify: typeof args.verify === 'boolean' ? args.verify : undefined,
            write: typeof args.write === 'boolean' ? args.write : undefined,
            overwrite: typeof args.overwrite === 'boolean' ? args.overwrite : undefined,
            isTrusted: this.isWorkspaceTrusted(),
            approvedCredentialPairings: this.getApprovedCredentialPairings(),
            fallbackLlm: this.bridge?.getLlamaConfig ? this.bridge.getLlamaConfig() : undefined,
            llmOverride,
            usageSink: this.usageLedger(),
            onNodeForged: this.bridge?.onStubDefined
                ? async nodeId => { await this.bridge!.onStubDefined!(nodeId); }
                : undefined,
        });

        if (args.verbose === true) {
            return result as unknown as Record<string, unknown>;
        }
        return compactBatchForgeResult(result);
    }

    private forgeJobsInstance: ForgeJobManager | undefined;

    /** Shared per-workspace async forge job manager (#81). */
    private forgeJobs(): ForgeJobManager {
        this.forgeJobsInstance ??= new ForgeJobManager(this.workspaceRoot);
        return this.forgeJobsInstance;
    }

    /** Tool: slate_forge_submit */
    async toolForgeSubmit(args: Record<string, unknown>): Promise<Record<string, unknown>> {
        this.assertNoSecretArgs(args, 'slate_forge_submit');
        const provider = this.parseProviderArg(args.provider);
        const apiKeyEnv = this.parseEnvVarArg(args.apiKeyEnv);

        let endpoint: string | undefined;
        if (typeof args.endpoint === 'string' && args.endpoint.trim()) {
            const trimmed = args.endpoint.trim();
            validateLlmEndpointUrl(trimmed);
            endpoint = trimmed;
        }

        const hasLlmOverride = Boolean(
            provider || endpoint || args.model || apiKeyEnv
            || typeof args.timeoutSeconds === 'number' || typeof args.outputTokens === 'number',
        );
        const llmOverride: LlmConfigInput | undefined = hasLlmOverride
            ? {
                ...(provider ? { provider } : {}),
                ...(endpoint ? { endpoint } : {}),
                ...(typeof args.model === 'string' && args.model.trim() ? { model: args.model.trim() } : {}),
                ...(apiKeyEnv ? { apiKeyEnv } : {}),
                ...(typeof args.timeoutSeconds === 'number' ? { timeoutSeconds: args.timeoutSeconds } : {}),
                ...(typeof args.outputTokens === 'number' ? { outputTokens: args.outputTokens } : {}),
            }
            : undefined;

        const submitted = await this.forgeJobs().submit({
            nodeIds: Array.isArray(args.nodeIds) ? args.nodeIds.filter((x): x is string => typeof x === 'string') : undefined,
            allStubs: typeof args.allStubs === 'boolean' ? args.allStubs : undefined,
            concurrency: typeof args.concurrency === 'number' ? args.concurrency : undefined,
            candidates: typeof args.candidates === 'number' ? args.candidates : undefined,
            maxRevisions: typeof args.maxRevisions === 'number' ? args.maxRevisions : undefined,
            verify: typeof args.verify === 'boolean' ? args.verify : undefined,
            autoMerge: typeof args.autoMerge === 'boolean' ? args.autoMerge : undefined,
            overwrite: typeof args.overwrite === 'boolean' ? args.overwrite : undefined,
            isTrusted: this.isWorkspaceTrusted(),
            approvedCredentialPairings: this.getApprovedCredentialPairings(),
            fallbackLlm: this.bridge?.getLlamaConfig ? this.bridge.getLlamaConfig() : undefined,
            llmOverride,
            usageSink: this.usageLedger(),
            onNodeForged: this.bridge?.onStubDefined
                ? async nodeId => { await this.bridge!.onStubDefined!(nodeId); }
                : undefined,
        });
        return submitted as unknown as Record<string, unknown>;
    }

    /** Tool: slate_forge_status */
    async toolForgeStatus(args: Record<string, unknown>): Promise<Record<string, unknown>> {
        if (typeof args.jobId !== 'string' || !args.jobId.trim()) {
            throw new Error('slate_forge_status requires a non-empty string "jobId".');
        }
        return this.forgeJobs().status(args.jobId.trim()) as unknown as Record<string, unknown>;
    }

    /** Tool: slate_forge_results */
    async toolForgeResults(args: Record<string, unknown>): Promise<Record<string, unknown>> {
        if (typeof args.jobId !== 'string' || !args.jobId.trim()) {
            throw new Error('slate_forge_results requires a non-empty string "jobId".');
        }
        return this.forgeJobs().results(args.jobId.trim(), { verbose: args.verbose === true });
    }

    /** Tool: slate_forge_cancel */
    async toolForgeCancel(args: Record<string, unknown>): Promise<Record<string, unknown>> {
        if (typeof args.jobId !== 'string' || !args.jobId.trim()) {
            throw new Error('slate_forge_cancel requires a non-empty string "jobId".');
        }
        return this.forgeJobs().cancel(args.jobId.trim()) as unknown as Record<string, unknown>;
    }

    private usageLedgerInstance: UsageLedger | undefined;

    /** Per-workspace token ledger shared by slate_forge_batch and slate_usage (#84). */
    private usageLedger(): UsageLedger {
        this.usageLedgerInstance ??= new UsageLedger(this.workspaceRoot);
        return this.usageLedgerInstance;
    }

    private async toolUsage(args: Record<string, unknown>): Promise<Record<string, unknown>> {
        const summary = await this.usageLedger().summarize({
            ...(typeof args.recentLimit === 'number' ? { recentLimit: args.recentLimit } : {}),
            ...(typeof args.nodeLimit === 'number' ? { nodeLimit: args.nodeLimit } : {}),
        });
        return { ok: !summary.error, ...summary };
    }

    /** Shared workspace graph/index loader for slate_references, slate_blast_radius, and slate_hotspots. */
    private async loadIndexedWorkspaceGraph() {
        const configText = await this.readTextIfExists(CONFIG_PATH);
        const defaultLanguage = configText ? parseConfig(configText).language : 'python';
        const layout = await this.readLayout();

        const nodeFiles = await this.findNodeFiles();
        const documents: HarnessDocument[] = [];
        const docById = new Map<string, HarnessDocument>();
        const nodesById = new Map<string, SlateNode>();

        for (const file of nodeFiles) {
            const id = nodeIdForPath(file);
            if (!id) continue;
            try {
                const text = await fs.readFile(this.absPath(file), 'utf8');
                let pairedCodeText: string | undefined;
                try {
                    const rawObj = JSON.parse(text) as { codeFile?: unknown };
                    if (typeof rawObj.codeFile === 'string' && rawObj.codeFile) {
                        pairedCodeText = await this.readTextIfExists(pairedCodeRelPath(id, rawObj.codeFile)) ?? undefined;
                    }
                } catch {
                    // Handled by indexNode
                }
                const indexed = indexNode(file, text, defaultLanguage, null, { pairedCodeText });
                documents.push(indexed.document);
                docById.set(id, indexed.document);
                if (indexed.node) {
                    nodesById.set(id, indexed.node);
                }
            } catch {
                // Skip unreadable nodes while building the reference graph
            }
        }

        const flowFiles = await this.findFlowFiles();
        const flows: HarnessFlow[] = [];
        for (const file of flowFiles) {
            const id = flowIdForPath(file);
            if (!id) continue;
            try {
                const text = await fs.readFile(this.absPath(file), 'utf8');
                flows.push({ id, flow: parseFlow(text) });
            } catch {
                // Skip unreadable flow files
            }
        }

        const shortNameToIds = new Map<string, string[]>();
        for (const [id, node] of nodesById.entries()) {
            const keys = new Set<string>([node.name, id.split('/').pop() ?? id]);
            for (const key of keys) {
                const list = shortNameToIds.get(key) ?? [];
                if (!list.includes(id)) list.push(id);
                shortNameToIds.set(key, list);
            }
        }

        const effectiveUsesById = new Map<string, string[]>();
        for (const [id, doc] of docById.entries()) {
            const node = nodesById.get(id);
            const resolvedUses = new Set<string>(doc.uses ?? node?.uses ?? []);
            const refAdapter = (node?.language ?? defaultLanguage)
                ? (tryGetLanguageAdapter(node?.language ?? defaultLanguage) ?? getLanguageAdapter(DEFAULT_NODE_LANGUAGE))
                : getLanguageAdapter(DEFAULT_NODE_LANGUAGE);
            const names = refAdapter.extractIdentifiers(`${doc.source}\n`);
            const contextSet = new Set<string>(node?.context ?? []);
            for (const ident of names) {
                const candidates = shortNameToIds.get(ident);
                if (!candidates || candidates.length === 0) continue;
                const nonSelf = candidates.filter(c => c !== id);
                if (nonSelf.length === 1) {
                    resolvedUses.add(nonSelf[0]);
                } else if (nonSelf.length > 1) {
                    for (const c of nonSelf) {
                        if (contextSet.has(c)) resolvedUses.add(c);
                    }
                }
            }
            const sortedUses = Array.from(resolvedUses).sort();
            doc.uses = sortedUses;
            effectiveUsesById.set(id, sortedUses);
        }

        return { defaultLanguage, layout, documents, docById, nodesById, flows, effectiveUsesById };
    }

    /** Tool: slate_references */
    async toolReferences(args: { nodeId?: string }): Promise<Record<string, unknown>> {
        const {
            defaultLanguage,
            layout,
            documents,
            docById,
            nodesById,
            flows,
            effectiveUsesById,
        } = await this.loadIndexedWorkspaceGraph();

        const usageIndex = buildUsageIndex(documents, flows, layout.refs);

        if (args.nodeId !== undefined) {
            const targetId = args.nodeId.trim();
            if (!targetId) {
                throw new Error('nodeId must be a non-empty string when provided.');
            }
            const node = nodesById.get(targetId);
            const doc = docById.get(targetId);
            const usage = usageIndex[targetId];
            if (!node && !doc && !usage) {
                throw new Error(`Node "${targetId}" was not found in "${NODES_DIR}".`);
            }
            const directUses = effectiveUsesById.get(targetId) ?? doc?.uses ?? node?.uses ?? [];
            const dependsOn = Array.from(new Set([
                ...directUses,
                ...(node?.uses ?? []),
                ...(node?.context ?? []),
            ]));
            return {
                nodeId: targetId,
                language: node?.language ?? defaultLanguage,
                uses: directUses,
                dependsOn,
                usedBy: usage?.callSites ?? [],
                contextUsers: usage?.contextUsers ?? [],
                totalUses: usage?.totalUses ?? 0,
                instanceCount: usage?.instanceCount ?? 0,
                dependencyCount: usage?.dependencyCount ?? 0,
                contextCount: usage?.contextCount ?? 0,
                usage: usage ?? null,
            };
        }

        const nodes = Object.values(usageIndex)
            .sort((a, b) => a.nodeId.localeCompare(b.nodeId))
            .map(entry => ({
                nodeId: entry.nodeId,
                language: nodesById.get(entry.nodeId)?.language ?? defaultLanguage,
                uses: docById.get(entry.nodeId)?.uses ?? nodesById.get(entry.nodeId)?.uses ?? [],
                totalUses: entry.totalUses,
                instanceCount: entry.instanceCount,
                dependencyCount: entry.dependencyCount,
                contextCount: entry.contextCount,
            }));

        return {
            totalNodes: nodes.length,
            nodes,
        };
    }

    /** Tool: slate_blast_radius */
    async toolBlastRadius(args: { target?: string }): Promise<Record<string, unknown>> {
        if (typeof args.target !== 'string' || !args.target.trim()) {
            throw new Error('target must be a non-empty node ID, class frame ID, or module path.');
        }
        const rawTarget = args.target.trim();
        const cleanTarget = rawTarget === '(root)' ? '(root)' : assertSafeNodeId(rawTarget.replace(/\/+$/, ''));
        const { documents, flows } = await this.loadIndexedWorkspaceGraph();
        const report = analyzeProjectGraph({ documents, flows });
        const result = queryBlastRadius(report, cleanTarget);
        if (!result) {
            throw new Error(`Target "${cleanTarget}" was not found in the Slate project graph.`);
        }
        return result as unknown as Record<string, unknown>;
    }

    /** Tool: slate_hotspots */
    async toolHotspots(args: { limit?: number; includeMetrics?: boolean }): Promise<Record<string, unknown>> {
        if (args.limit !== undefined && (typeof args.limit !== 'number' || !Number.isFinite(args.limit) || args.limit < 1)) {
            throw new Error('limit must be a positive number when provided.');
        }
        if (args.includeMetrics !== undefined && typeof args.includeMetrics !== 'boolean') {
            throw new Error('includeMetrics must be a boolean when provided.');
        }
        const includeMetrics = args.includeMetrics !== false;
        const limit = args.limit !== undefined ? Math.min(500, Math.floor(args.limit)) : 20;
        const { documents, flows } = await this.loadIndexedWorkspaceGraph();
        const report = analyzeProjectGraph({ documents, flows });
        const metricsByNode: Record<string, UnitMetrics> = {};
        if (includeMetrics) {
            for (const doc of documents) {
                const id = nodeIdForPath(doc.path) ?? doc.id;
                if (doc.metrics) metricsByNode[id] = doc.metrics;
            }
        }
        const cohesionByClass = includeMetrics ? computeClassCohesion(documents, metricsByNode) : {};
        const hotspots = rankHotspots(report, {
            limit,
            ...(includeMetrics ? { metricsByNode, cohesionByClass } : {}),
        });
        return {
            totalUnits: report.nodeCount,
            edgeCount: report.edgeCount,
            criticalHubShare: report.criticalHubShare,
            unitCycles: report.unitCycles,
            moduleCycles: report.moduleCycles,
            classCohesion: Object.values(cohesionByClass),
            hotspots,
        };
    }

    /** Recursively read existing files inside a directory into a map keyed by forward-slash relative path. */
    private async readExistingDirectoryFiles(dir: string): Promise<Map<string, string>> {
        const files = new Map<string, string>();
        const scan = async (current: string) => {
            let entries: string[];
            try {
                entries = await fs.readdir(current);
            } catch {
                return;
            }
            for (const entry of entries) {
                const full = path.join(current, entry);
                try {
                    const stat = await fs.lstat(full);
                    if (stat.isSymbolicLink()) continue;
                    if (stat.isDirectory()) {
                        await scan(full);
                    } else if (stat.isFile()) {
                        const rel = path.relative(dir, full).replace(/\\/g, '/');
                        files.set(rel, await fs.readFile(full, 'utf8'));
                    }
                } catch {
                    // Ignore unreadable entries
                }
            }
        };
        await scan(dir);
        return files;
    }

    /** Tool: slate_compile */
    async toolCompile(args: { outDir?: string; dryRun?: boolean; check?: boolean; modules?: string[]; nodeIds?: string[] }): Promise<Record<string, unknown>> {
        const configText = await this.readTextIfExists(CONFIG_PATH);
        if (!configText) {
            throw new Error(`Missing "${CONFIG_PATH}"; initialize or configure a Slate project first.`);
        }
        const config: SlateConfig = parseConfig(configText);

        const targetRelRaw = (args.outDir ?? config.compile?.outDir ?? 'out').trim() || 'out';
        const { normalizedOutDir, resolvedOut, realOut } = await assertSafeCompileOutDir(this.workspaceRoot, targetRelRaw);

        const diagnostics: Array<{ severity: 'error' | 'warning'; message: string }> = [];
        const nodes = new Map<string, SlateNode>();
        for (const file of await this.findNodeFiles()) {
            const id = nodeIdForPath(file);
            if (!id) continue;
            try {
                const hydrated = await readNodeFromDisk(this.workspaceRoot, id, config.language);
                if (!hydrated.handshakeValid && hydrated.handshakeError) {
                    diagnostics.push({
                        severity: 'error',
                        message: `[CODE_HASH_MISMATCH] ${file}: ${hydrated.handshakeError}`,
                    });
                }
                nodes.set(id, hydrated.node);
            } catch (error) {
                diagnostics.push({
                    severity: 'error',
                    message: `Invalid node "${file}": ${error instanceof Error ? error.message : String(error)}`,
                });
            }
        }

        const flows = new Map<string, SlateFlow>();
        for (const file of await this.findFlowFiles()) {
            const id = flowIdForPath(file);
            if (!id) continue;
            try {
                const text = await fs.readFile(this.absPath(file), 'utf8');
                flows.set(id, parseFlow(text));
            } catch (error) {
                diagnostics.push({
                    severity: 'error',
                    message: `Invalid flow "${file}": ${error instanceof Error ? error.message : String(error)}`,
                });
            }
        }

        const existingFiles = await this.readExistingDirectoryFiles(resolvedOut);
        const rawCompiled = compileProjectForLanguage(nodes, config, flows, new Map(), existingFiles);
        const formatted = formatCompiledFiles(rawCompiled.files, config.compile?.formatter, this.workspaceRoot, {
            isTrusted: this.isWorkspaceTrusted(),
        });
        const compiled = {
            files: formatted.files,
            diagnostics: [...rawCompiled.diagnostics, ...formatted.diagnostics],
        };
        diagnostics.push(...compiled.diagnostics);

        const normalizedFiles = new Map<string, string>();
        const seenCaseKeys = new Map<string, string>();
        for (const [relFile, content] of compiled.files.entries()) {
            const normRel = normalizeCompileOutputPath(relFile);
            if (!normRel) {
                diagnostics.push({
                    severity: 'error',
                    message: `Refusing unsafe output path "${relFile}" outside "${normalizedOutDir}".`,
                });
                continue;
            }
            if (normalizedFiles.has(normRel)) {
                diagnostics.push({
                    severity: 'error',
                    message: `Refusing duplicate output destination "${normRel}" from "${relFile}".`,
                });
                continue;
            }
            const caseKey = caseCollisionKey(normRel);
            const priorCase = seenCaseKeys.get(caseKey);
            if (priorCase) {
                diagnostics.push({
                    severity: 'error',
                    message: `Refusing case-colliding output destination "${normRel}" (conflicts with "${priorCase}").`,
                });
                continue;
            }
            seenCaseKeys.set(caseKey, normRel);
            const absOut = path.resolve(resolvedOut, normRel);
            const relCheck = path.relative(resolvedOut, absOut);
            if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
                diagnostics.push({
                    severity: 'error',
                    message: `Refusing to write output path "${relFile}" outside "${normalizedOutDir}".`,
                });
                continue;
            }
            try {
                await assertPathInsideRealDir(realOut, absOut, false);
            } catch {
                diagnostics.push({
                    severity: 'error',
                    message: `Refusing output path "${relFile}" escaping "${normalizedOutDir}" via symlink.`,
                });
                continue;
            }
            let existingContent = existingFiles.get(normRel);
            if (existingContent === undefined) {
                try {
                    existingContent = await fs.readFile(absOut, 'utf8');
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                        diagnostics.push({
                            severity: 'error',
                            message: `Cannot inspect existing destination "${normRel}": ${(error as Error).message}`,
                        });
                        continue;
                    }
                }
            }
            if (existingContent !== undefined && !isSlateGeneratedContent(existingContent)) {
                const alreadyFlagged = diagnostics.some(d => d.severity === 'error' && (d.message.includes(normRel) || d.message.includes(relFile)));
                if (!alreadyFlagged) {
                    diagnostics.push({
                        severity: 'error',
                        message: `Refusing to overwrite existing non-generated file "${normRel}" (missing Slate generated header).`,
                    });
                }
            }
            normalizedFiles.set(normRel, content);
        }

        const checkMode = args.check === true;
        const dryRun = args.dryRun === true || checkMode;
        let hasErrors = diagnostics.some(d => d.severity === 'error');
        const allGeneratedPaths = Array.from(normalizedFiles.keys()).sort();

        const moduleFilters = Array.isArray(args.modules)
            ? args.modules.filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
                .map(m => m.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, ''))
            : [];
        const nodeIdFilters = Array.isArray(args.nodeIds)
            ? args.nodeIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
                .map(id => assertSafeNodeId(id))
            : [];
        const isScoped = moduleFilters.length > 0 || nodeIdFilters.length > 0;

        const stripExt = (p: string) => p.replace(/\.(?:py|tsx?|jsx?|mjs|cjs)$/i, '');
        const scopePrefixes = new Set<string>();
        const stampedNodeIds = new Set<string>();
        for (const mod of moduleFilters) {
            scopePrefixes.add(mod);
            scopePrefixes.add(stripExt(mod));
        }
        for (const nid of nodeIdFilters) {
            const nodeObj = nodes.get(nid);
            const ownerId = nodeObj?.classOwner && nodes.has(nodeObj.classOwner) ? nodeObj.classOwner : undefined;
            const effectiveId = ownerId ?? nid;
            stampedNodeIds.add(nid);
            if (ownerId) stampedNodeIds.add(ownerId);
            const effectiveNode = ownerId ? nodes.get(ownerId) : nodeObj;
            const modPathHint = typeof effectiveNode?.extra?.modulePath === 'string'
                ? effectiveNode.extra.modulePath.trim().replace(/\\/g, '/').replace(/^\.\//, '')
                : '';
            if (modPathHint) {
                scopePrefixes.add(modPathHint);
                scopePrefixes.add(stripExt(modPathHint));
            }
            if (effectiveId.includes('/')) {
                scopePrefixes.add(effectiveId.slice(0, effectiveId.lastIndexOf('/')));
            } else {
                scopePrefixes.add(effectiveId);
                scopePrefixes.add('main');
                scopePrefixes.add('index');
            }
        }

        const extractStampedNodeIds = (content: string): Set<string> => {
            const found = new Set<string>();
            for (const match of content.matchAll(/^[ \t]*(?:#|\/\/)[ \t]*slate:[ \t]*nodes\/([^\r\n]+?)[ \t]*$/gm)) {
                found.add(match[1]);
            }
            return found;
        };

        const matchesScope = (relFile: string): boolean => {
            if (!isScoped) return true;
            if (stampedNodeIds.size > 0) {
                const fileStamps = extractStampedNodeIds(normalizedFiles.get(relFile) ?? '');
                for (const targetId of stampedNodeIds) {
                    if (fileStamps.has(targetId)) return true;
                }
            }
            const stem = stripExt(relFile);
            for (const prefix of scopePrefixes) {
                if (relFile === prefix || stem === prefix || relFile.startsWith(`${prefix}/`) || stem.startsWith(`${prefix}/`)) {
                    return true;
                }
            }
            return false;
        };

        const generatedPaths = isScoped ? allGeneratedPaths.filter(matchesScope) : allGeneratedPaths;
        const writtenFiles: string[] = [];
        const skippedUnchangedFiles: string[] = [];
        const removedFiles: string[] = [];
        const staleFiles: string[] = [];
        const upToDateFiles: string[] = [];

        if (checkMode) {
            for (const relFile of generatedPaths) {
                const nextContent = normalizedFiles.get(relFile)!.replace(/\r\n/g, '\n');
                const prevContent = existingFiles.get(relFile)?.replace(/\r\n/g, '\n');
                if (prevContent === undefined || prevContent !== nextContent) {
                    staleFiles.push(relFile);
                    diagnostics.push({
                        severity: 'error',
                        message: `[COMPILE_STALE] ${normalizedOutDir}/${relFile} is ${prevContent === undefined ? 'missing' : 'out of date'}; run "slate compile".`,
                    });
                } else {
                    upToDateFiles.push(relFile);
                }
            }
            if (!isScoped) {
                for (const [prevRel, prevContent] of existingFiles.entries()) {
                    if (!seenCaseKeys.has(caseCollisionKey(prevRel)) && isSlateGeneratedContent(prevContent)) {
                        staleFiles.push(prevRel);
                        diagnostics.push({
                            severity: 'error',
                            message: `[COMPILE_STALE] ${normalizedOutDir}/${prevRel} is a stale generated file; run "slate compile".`,
                        });
                    }
                }
            }
            if (staleFiles.length > 0) hasErrors = true;
        } else if (!dryRun && !hasErrors) {
            await fs.mkdir(resolvedOut, { recursive: true });
            const resolvedRealOut = await fs.realpath(resolvedOut);
            if (!isScoped) {
                for (const [prevRel, prevContent] of existingFiles.entries()) {
                    if (!seenCaseKeys.has(caseCollisionKey(prevRel)) && isSlateGeneratedContent(prevContent)) {
                        const prevAbs = path.resolve(resolvedOut, prevRel);
                        const prevRelCheck = path.relative(resolvedOut, prevAbs);
                        if (prevRelCheck && !prevRelCheck.startsWith('..') && !path.isAbsolute(prevRelCheck)) {
                            await assertPathInsideRealDir(resolvedRealOut, prevAbs, false);
                            await fs.unlink(prevAbs);
                            removedFiles.push(prevRel);
                        }
                    }
                }
            }
            for (const relFile of generatedPaths) {
                const nextContent = normalizedFiles.get(relFile)!;
                const prevContent = existingFiles.get(relFile);
                if (prevContent !== undefined && prevContent === nextContent) {
                    skippedUnchangedFiles.push(relFile);
                    continue;
                }
                const absOut = path.resolve(resolvedOut, relFile);
                await assertPathInsideRealDir(resolvedRealOut, absOut, false);
                await fs.mkdir(path.dirname(absOut), { recursive: true });
                await fs.writeFile(absOut, nextContent, 'utf8');
                writtenFiles.push(relFile);
            }
        }

        return {
            ok: !hasErrors,
            language: config.language,
            outDir: normalizedOutDir,
            dryRun,
            ...(checkMode ? { check: true, upToDate: staleFiles.length === 0 && !hasErrors, staleFiles: staleFiles.sort(), upToDateFiles: upToDateFiles.sort() } : {}),
            ...(isScoped ? { scoped: true } : {}),
            fileCount: generatedPaths.length,
            files: generatedPaths,
            writtenFiles,
            skippedUnchangedFiles,
            removedFiles: removedFiles.sort(),
            diagnostics,
        };
    }

    /** Tool: slate_verify_ci */
    async toolVerifyCi(args: Record<string, unknown> & {
        srcRoots?: unknown;
        testRoots?: unknown;
        requireTests?: unknown;
        allowLibraryInOutDir?: unknown;
        writeBaseline?: unknown;
        baselinePath?: unknown;
        runFlows?: unknown;
    }): Promise<Record<string, unknown>> {
        const parseRootsArg = (raw: unknown, label: string): string[] | undefined => {
            if (raw === undefined) return undefined;
            if (!Array.isArray(raw) || !raw.every((item): item is string => typeof item === 'string')) {
                throw new Error(`${label} must be an array of relative path strings.`);
            }
            return raw;
        };
        const srcRoots = parseRootsArg(args.srcRoots, 'srcRoots');
        const testRoots = parseRootsArg(args.testRoots, 'testRoots');
        let requireTests: boolean | undefined;
        if (args.requireTests !== undefined) {
            if (typeof args.requireTests !== 'boolean') {
                throw new Error('requireTests must be a boolean.');
            }
            requireTests = args.requireTests;
        }
        let allowLibraryInOutDir: boolean | undefined;
        if (args.allowLibraryInOutDir !== undefined) {
            if (typeof args.allowLibraryInOutDir !== 'boolean') {
                throw new Error('allowLibraryInOutDir must be a boolean.');
            }
            allowLibraryInOutDir = args.allowLibraryInOutDir;
        }
        const resolveWorkspaceSafePath = async (raw: unknown, label: string, enforceNonReserved = false): Promise<string | undefined> => {
            if (raw === undefined) return undefined;
            if (typeof raw !== 'string' || !raw.trim()) {
                throw new Error(`${label} must be a non-empty workspace-relative path string.`);
            }
            const candidate = raw.trim();
            if (path.isAbsolute(candidate)) {
                throw new Error(`Path traversal rejected: ${label} "${candidate}" must be workspace-relative.`);
            }
            const absRoot = path.resolve(this.workspaceRoot);
            const realRoot = await fs.realpath(absRoot).catch(() => absRoot);
            const absTarget = path.resolve(absRoot, candidate);
            const verified = await assertPathInsideRealDir(realRoot, absTarget, false);
            if (enforceNonReserved) {
                const relFromReal = path.relative(realRoot, verified);
                const firstSeg = relFromReal.split(/[\\/]/)[0]?.toLowerCase() ?? '';
                const baseName = path.basename(verified).toLowerCase();
                const extraReservedDirs = new Set(['.github', 'node_modules']);
                const blockedManifests = new Set(['package.json', 'package-lock.json', 'tsconfig.json', 'jsconfig.json']);
                if (RESERVED_OUTPUT_ROOTS.has(firstSeg) || extraReservedDirs.has(firstSeg)) {
                    throw new Error(`Refusing ${label} inside reserved workspace directory "${firstSeg}/".`);
                }
                if (!baseName.endsWith('.json') || blockedManifests.has(baseName)) {
                    throw new Error(`Refusing ${label} to non-baseline target "${candidate}": expected a dedicated .json baseline file.`);
                }
                const existingStat = await fs.lstat(verified).catch(() => null);
                if (existingStat) {
                    if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
                        throw new Error(`Refusing ${label} overwrite of non-file target "${candidate}".`);
                    }
                    const existingRaw = await fs.readFile(verified, 'utf8');
                    try {
                        parseCiBaselineSnapshot(existingRaw);
                    } catch {
                        throw new Error(`Refusing ${label} overwrite of existing non-baseline file "${candidate}".`);
                    }
                }
            }
            return verified;
        };
        const writeBaselineDest = await resolveWorkspaceSafePath(args.writeBaseline, 'writeBaseline', true);
        const baselineSrc = await resolveWorkspaceSafePath(args.baselinePath, 'baselinePath', false);

        const report = verifyProjectCi(this.workspaceRoot, {
            isTrusted: this.isWorkspaceTrusted(),
            ...(srcRoots ? { srcRoots } : {}),
            ...(testRoots ? { testRoots } : {}),
            ...(requireTests !== undefined ? { requireTests } : {}),
            ...(allowLibraryInOutDir !== undefined ? { allowLibraryInOutDir } : {}),
        });
        let baselineDiff;
        let markdownSummary: string | undefined;
        if (writeBaselineDest || baselineSrc) {
            const baselineRaw = baselineSrc ? await fs.readFile(baselineSrc, 'utf8') : null;
            const baselineSnapshot = baselineRaw !== null ? parseCiBaselineSnapshot(baselineRaw) : null;
            const currentSnapshot = buildCiBaselineSnapshot(this.workspaceRoot, report);
            if (writeBaselineDest) {
                await fs.mkdir(path.dirname(writeBaselineDest), { recursive: true });
                await fs.writeFile(writeBaselineDest, `${JSON.stringify(currentSnapshot, null, 2)}\n`, 'utf8');
            }
            if (baselineSnapshot) {
                baselineDiff = diffCiBaseline(baselineSnapshot, currentSnapshot);
                markdownSummary = renderCiDeltaMarkdown(report, baselineDiff);
            }
        }
        let flowVerification: Record<string, unknown> | undefined;
        let flowErrors: string[] = [];
        if (args.runFlows === true) {
            flowVerification = await this.toolVerifyFlow({});
            if (flowVerification.ok !== true) {
                const summaries = Array.isArray(flowVerification.summaries)
                    ? (flowVerification.summaries as Array<{ flowId: string; failures: Array<{ caseId: string; error: string }> }>)
                    : [];
                flowErrors = summaries.flatMap(s =>
                    s.failures.map(f => `[FLOW_CASE_FAILED] Flow "${s.flowId}" case "${f.caseId}": ${f.error}`),
                );
            }
        }
        const mergedErrors = [...report.errors, ...flowErrors];
        return {
            ...(report as unknown as Record<string, unknown>),
            valid: report.valid && flowErrors.length === 0,
            errors: mergedErrors,
            ...(flowVerification ? { flowVerification } : {}),
            ...(baselineDiff ? { baselineDiff } : {}),
            ...(markdownSummary !== undefined ? { markdownSummary } : {}),
        };
    }

    /** Tool: slate_auto_layout */
    async toolAutoLayout(args: {
        aspect?: number;
        gapX?: number;
        gapY?: number;
        groupGapX?: number;
        groupGapY?: number;
        maxRowWidth?: number;
        preservePinned?: boolean;
        dryRun?: boolean;
    }): Promise<Record<string, unknown>> {
        const aspect = typeof args.aspect === 'number' && Number.isFinite(args.aspect) && args.aspect > 0 ? args.aspect : 16 / 9;
        const gapX = typeof args.gapX === 'number' && Number.isFinite(args.gapX) && args.gapX >= 0 ? args.gapX : 48;
        const gapY = typeof args.gapY === 'number' && Number.isFinite(args.gapY) && args.gapY >= 0 ? args.gapY : 40;
        const groupGapX = typeof args.groupGapX === 'number' && Number.isFinite(args.groupGapX) && args.groupGapX >= 0 ? args.groupGapX : 120;
        const groupGapY = typeof args.groupGapY === 'number' && Number.isFinite(args.groupGapY) && args.groupGapY >= 0 ? args.groupGapY : 96;
        const maxRowWidth = typeof args.maxRowWidth === 'number' && Number.isFinite(args.maxRowWidth) && args.maxRowWidth > 0 ? args.maxRowWidth : 2400;
        const preservePinned = args.preservePinned === true;
        const dryRun = args.dryRun === true;

        const nodes = new Map<string, SlateNode>();
        const defaultLang = await this.defaultProjectLanguage();
        for (const file of await this.findNodeFiles()) {
            const id = nodeIdForPath(file);
            if (!id) continue;
            try {
                nodes.set(id, (await readNodeFromDisk(this.workspaceRoot, id, defaultLang)).node);
            } catch {
                // Skip unreadable nodes
            }
        }

        const ownedMethodsByClass = new Map<string, Array<[string, SlateNode]>>();
        const topLevelByFolder = new Map<string, Array<[string, SlateNode]>>();

        for (const [id, node] of nodes.entries()) {
            if (node.classOwner && nodes.has(node.classOwner)) {
                const list = ownedMethodsByClass.get(node.classOwner) ?? [];
                list.push([id, node]);
                ownedMethodsByClass.set(node.classOwner, list);
                continue;
            }
            const folder = id.includes('/') ? id.slice(0, id.lastIndexOf('/')) : '<root>';
            const list = topLevelByFolder.get(folder) ?? [];
            list.push([id, node]);
            topLevelByFolder.set(folder, list);
        }

        const sortEntries = (list: Array<[string, SlateNode]>) => list.sort(([idA, a], [idB, b]) => {
            const ordA = a.order ?? Number.MAX_SAFE_INTEGER;
            const ordB = b.order ?? Number.MAX_SAFE_INTEGER;
            if (ordA !== ordB) return ordA - ordB;
            return idA.localeCompare(idB);
        });

        const configTextForLayout = await this.readTextIfExists(CONFIG_PATH);
        const projectLangForLayout = configTextForLayout ? parseConfig(configTextForLayout).language : DEFAULT_NODE_LANGUAGE;

        const METHOD_W = 260;
        const METHOD_H = 128;
        const METHOD_GAP_X = 24;
        const METHOD_GAP_Y = 20;
        const FRAME_PAD_X = 24;
        const FRAME_PAD_BOTTOM = 18;

        interface GroupPlan {
            folder: string;
            items: Array<{
                id: string;
                size: LayoutSize;
                methods: Array<{ id: string; relX: number; relY: number }>;
            }>;
            grid: ReturnType<typeof layoutGrid>;
        }

        const groupPlans: GroupPlan[] = [];
        for (const folder of Array.from(topLevelByFolder.keys()).sort()) {
            const entries = sortEntries(topLevelByFolder.get(folder)!);
            const items: GroupPlan['items'] = [];
            for (const [id, node] of entries) {
                if (node.kind === 'class') {
                    const classMeta = extractClassFrameMetadata(node.code, node.language ?? projectLangForLayout);
                    const frameHeaderH = 84
                        + (classMeta.decorators.length ? 22 : 0)
                        + (classMeta.fields.length ? Math.min(classMeta.fields.length, 4) * 20 + 22 : 0)
                        + (node.intent.trim() ? 26 : 0);
                    const methods = sortEntries(ownedMethodsByClass.get(id) ?? []);
                    const mCols = classFrameColumns(methods.length);
                    const mSizes: LayoutSize[] = methods.map(() => ({ width: METHOD_W, height: METHOD_H }));
                    const inner = layoutGrid(mSizes, mCols, METHOD_GAP_X, METHOD_GAP_Y);
                    const frameW = Math.max(336, inner.width + FRAME_PAD_X * 2);
                    const frameH = Math.max(frameHeaderH + 36, frameHeaderH + inner.height + FRAME_PAD_BOTTOM);
                    items.push({
                        id,
                        size: { width: frameW, height: frameH },
                        methods: methods.map(([mid], idx) => ({
                            id: mid,
                            relX: FRAME_PAD_X + inner.positions[idx].x,
                            relY: frameHeaderH + inner.positions[idx].y,
                        })),
                    });
                } else {
                    const h = Math.max(120, Math.min(260, 88 + (node.code?.length ?? 0) * 14));
                    items.push({
                        id,
                        size: { width: 280, height: h },
                        methods: [],
                    });
                }
            }
            const sizes = items.map(it => it.size);
            const cols = bestGridColumns(sizes, aspect, gapX, gapY);
            const grid = layoutGrid(sizes, cols, gapX, gapY);
            groupPlans.push({ folder, items, grid });
        }

        const packed = shelfPack(
            groupPlans.map(g => ({ width: g.grid.width, height: g.grid.height })),
            maxRowWidth,
            groupGapX,
            groupGapY,
        );

        const layout = await this.readLayout();
        const baseLayout: SlateLayout = structuredClone(layout);
        let positionedCount = 0;
        let preservedCount = 0;
        const groupsSummary: Array<{ folder: string; nodeCount: number; x: number; y: number; width: number; height: number }> = [];

        for (let gIdx = 0; gIdx < groupPlans.length; gIdx++) {
            const plan = groupPlans[gIdx];
            const origin = packed.positions[gIdx];
            let groupNodes = 0;
            for (let i = 0; i < plan.items.length; i++) {
                const item = plan.items[i];
                const pos = {
                    x: Math.round(origin.x + plan.grid.positions[i].x),
                    y: Math.round(origin.y + plan.grid.positions[i].y),
                };
                if (preservePinned && layout.positions[item.id]) {
                    preservedCount++;
                } else {
                    layout.positions[item.id] = pos;
                    positionedCount++;
                }
                groupNodes++;
                for (const m of item.methods) {
                    const mPos = { x: Math.round(m.relX), y: Math.round(m.relY) };
                    if (preservePinned && layout.positions[m.id]) {
                        preservedCount++;
                    } else {
                        layout.positions[m.id] = mPos;
                        positionedCount++;
                    }
                    groupNodes++;
                }
            }
            groupsSummary.push({
                folder: plan.folder,
                nodeCount: groupNodes,
                x: Math.round(origin.x),
                y: Math.round(origin.y),
                width: Math.round(plan.grid.width),
                height: Math.round(plan.grid.height),
            });
        }

        if (!dryRun) {
            await this.writeLayout(layout, baseLayout);
        }

        return {
            ok: true,
            dryRun,
            layoutPath: LAYOUT_PATH,
            positionedCount,
            preservedCount,
            groupCount: groupPlans.length,
            width: Math.round(packed.width),
            height: Math.round(packed.height),
            groups: groupsSummary,
        };
    }

    /** Tool: slate_export_contract_tests */
    async toolExportContractTests(args: {
        outDir?: string;
        modules?: string[];
        nodeIds?: string[];
        dryRun?: boolean;
        withConftest?: boolean;
    }): Promise<Record<string, unknown>> {
        const result = await exportContractTests({
            workspaceRoot: this.workspaceRoot,
            outDir: typeof args.outDir === 'string' ? args.outDir : undefined,
            modules: Array.isArray(args.modules) ? args.modules.filter((m): m is string => typeof m === 'string') : undefined,
            nodeIds: Array.isArray(args.nodeIds) ? args.nodeIds.filter((id): id is string => typeof id === 'string') : undefined,
            dryRun: args.dryRun === true,
            withConftest: args.withConftest === true,
        });
        return result as unknown as Record<string, unknown>;
    }

    /** Tool: slate_forge_tests */
    async toolForgeTests(args: Record<string, unknown>): Promise<Record<string, unknown>> {
        this.assertNoSecretArgs(args, 'slate_forge_tests');
        const provider = this.parseProviderArg(args.provider);
        const apiKeyEnv = this.parseEnvVarArg(args.apiKeyEnv);

        let endpoint: string | undefined;
        if (typeof args.endpoint === 'string' && args.endpoint.trim()) {
            const trimmed = args.endpoint.trim();
            validateLlmEndpointUrl(trimmed);
            endpoint = trimmed;
        }

        const hasLlmOverride = Boolean(
            provider || endpoint || args.model || apiKeyEnv
            || typeof args.timeoutSeconds === 'number' || typeof args.outputTokens === 'number',
        );
        const llmOverride: LlmConfigInput | undefined = hasLlmOverride
            ? {
                ...(provider ? { provider } : {}),
                ...(endpoint ? { endpoint } : {}),
                ...(typeof args.model === 'string' && args.model.trim() ? { model: args.model.trim() } : {}),
                ...(apiKeyEnv ? { apiKeyEnv } : {}),
                ...(typeof args.timeoutSeconds === 'number' ? { timeoutSeconds: args.timeoutSeconds } : {}),
                ...(typeof args.outputTokens === 'number' ? { outputTokens: args.outputTokens } : {}),
            }
            : undefined;

        const result = await forgeBlindTests({
            workspaceRoot: this.workspaceRoot,
            outDir: typeof args.outDir === 'string' ? args.outDir : undefined,
            modules: Array.isArray(args.modules) ? args.modules.filter((m): m is string => typeof m === 'string') : undefined,
            nodeIds: Array.isArray(args.nodeIds) ? args.nodeIds.filter((id): id is string => typeof id === 'string') : undefined,
            dryRun: args.dryRun === true,
            isTrusted: this.isWorkspaceTrusted(),
            approvedCredentialPairings: this.getApprovedCredentialPairings(),
            fallbackLlm: this.bridge?.getLlamaConfig ? this.bridge.getLlamaConfig() : undefined,
            llmOverride,
            usageSink: this.usageLedger(),
        });
        return result as unknown as Record<string, unknown>;
    }

    private async resolveTargetServer(
        rawArgs: Record<string, unknown>,
    ): Promise<{ server: SlateMcpServer; args: Record<string, unknown> }> {
        if (!Object.prototype.hasOwnProperty.call(rawArgs, 'workspace') || rawArgs.workspace === undefined) {
            return { server: this, args: rawArgs };
        }
        const { workspace, ...forwardArgs } = rawArgs;
        if (typeof workspace !== 'string' || !workspace.trim() || workspace.includes('\0')) {
            throw new Error('Invalid "workspace": must be a non-empty absolute directory path.');
        }
        const trimmed = workspace.trim();
        if (!path.isAbsolute(trimmed)) {
            throw new Error(`Invalid "workspace": "${trimmed}" must be an absolute directory path.`);
        }
        let stat;
        try {
            stat = await fs.stat(trimmed);
        } catch {
            throw new Error(`Workspace directory not found: "${trimmed}".`);
        }
        if (!stat.isDirectory()) {
            throw new Error(`Workspace path is not a directory: "${trimmed}".`);
        }
        const realTarget = await fs.realpath(trimmed);
        const realDefault = await fs.realpath(this.workspaceRoot).catch(() => path.resolve(this.workspaceRoot));
        if (realTarget === realDefault) {
            return { server: this, args: forwardArgs };
        }
        const allowedList = this.options?.allowedWorkspaces ?? [];
        const allowedReal = new Set<string>();
        for (const entry of allowedList) {
            try {
                allowedReal.add(await fs.realpath(path.resolve(entry)));
            } catch {
                // Ignore non-existent allowlist entries
            }
        }
        if (!allowedReal.has(realTarget)) {
            throw new Error(
                `Workspace "${trimmed}" is not in the operator-configured allowedWorkspaces allowlist (--allow-workspace / SLATE_ALLOWED_WORKSPACES).`,
            );
        }
        let delegated = this.delegatedServers.get(realTarget);
        if (!delegated) {
            delegated = new SlateMcpServer(realTarget, undefined, {
                isTrusted: false,
                approvedCredentialPairings: [],
                allowedWorkspaces: this.options?.allowedWorkspaces,
                bridgeDir: this.options?.bridgeDir,
            });
            this.delegatedServers.set(realTarget, delegated);
        }
        return { server: delegated, args: forwardArgs };
    }

    /** Tool: slate_scratchpad (Slice 3 / #97) */
    async toolScratchpad(args: {
        mode?: 'override' | 'sandbox';
        nodeId?: string;
        sandboxName?: string;
        code?: string | string[];
        reason?: string;
        cases?: unknown[];
        verify?: boolean;
        language?: string;
    }): Promise<Record<string, unknown>> {
        const mode = args.mode ?? (args.nodeId ? 'override' : 'sandbox');
        const rawCode = args.code;
        if (rawCode === undefined || (typeof rawCode !== 'string' && !Array.isArray(rawCode))) {
            throw new Error('slate_scratchpad requires "code" as a string or array of lines.');
        }
        const codeLines = Array.isArray(rawCode)
            ? rawCode.map(l => String(l))
            : rawCode.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');

        if (mode === 'sandbox') {
            const safeName = sanitizeSandboxName(args.sandboxName ?? 'draft');
            const rawConfig = await this.readTextIfExists(CONFIG_PATH);
            const configLang = rawConfig ? parseConfig(rawConfig).language : DEFAULT_NODE_LANGUAGE;
            const lang = (args.language ?? configLang ?? DEFAULT_NODE_LANGUAGE).toLowerCase();
            const ext = lang.includes('ts') || lang.includes('typescript') ? '.ts'
                : lang.includes('js') || lang.includes('javascript') ? '.js'
                : '.py';
            const relPath = `.slate/scratchpad/${safeName}${ext}`;
            const fullPath = this.assertSafePath(relPath, '.slate/scratchpad');
            const realRoot = await fs.realpath(this.workspaceRoot);
            // Reject symlinked .slate, .slate/scratchpad, or destination file escaping workspaceRoot
            const dotSlateDir = path.join(this.workspaceRoot, '.slate');
            const scratchDir = path.join(dotSlateDir, 'scratchpad');
            for (const candidatePath of [dotSlateDir, scratchDir, fullPath]) {
                const lstat = await fs.lstat(candidatePath).catch(() => null);
                if (lstat && lstat.isSymbolicLink()) {
                    throw new Error(`Refusing sandbox write through symlink "${path.relative(this.workspaceRoot, candidatePath)}".`);
                }
            }
            await fs.mkdir(scratchDir, { recursive: true });
            const verifiedPath = await assertPathInsideRealDir(realRoot, fullPath, true);
            const content = `${codeLines.join('\n')}\n`;
            await fs.writeFile(verifiedPath, content, 'utf8');
            return {
                ok: true,
                mode: 'sandbox',
                sandboxName: safeName,
                path: relPath,
                bytesWritten: Buffer.byteLength(content, 'utf8'),
            };
        }

        if (!args.nodeId || typeof args.nodeId !== 'string') {
            throw new Error('slate_scratchpad mode="override" requires "nodeId".');
        }
        const nodeId = assertSafeNodeId(args.nodeId);
        const nodeRelPath = pathForNodeId(nodeId);
        this.assertSafePath(nodeRelPath, NODES_DIR);
        const existing = await this.readExistingNode(nodeRelPath);
        if (!existing) {
            throw new Error(`Node "${nodeId}" does not exist under "${NODES_DIR}".`);
        }
        if (existing.locked) {
            throw new Error(`Node "${nodeId}" is locked; unlock it before applying a scratchpad override.`);
        }

        const rawConfig = await this.readTextIfExists(CONFIG_PATH);
        const config = rawConfig ? parseConfig(rawConfig) : undefined;
        const provenance = buildOverrideProvenance(args.reason ?? '', Date.now());
        const nextNode: SlateNode = {
            ...existing,
            code: codeLines,
            verification: undefined,
            ...(args.cases !== undefined ? { cases: args.cases } : {}),
            extra: {
                ...existing.extra,
                provenance,
            },
        };

        const astRes = validateNodeAst(nextNode, nodeRelPath, config?.language);
        if (!astRes.valid) {
            throw new Error(`Scratchpad override rejected by AST/JPL-60 validation: ${astRes.errors.join('; ')}`);
        }

        let verified = false;
        if (args.verify !== false && this.isWorkspaceTrusted()) {
            const dependencies = new Map<string, SlateNode>();
            for (const rel of await this.findNodeFiles()) {
                const depId = nodeIdForPath(rel);
                if (!depId || depId === nodeId) continue;
                const depNode = await this.readExistingNode(rel);
                if (depNode) dependencies.set(depId, depNode);
            }
            const verRes = await runNodeVerification({
                workspaceRoot: this.workspaceRoot,
                node: nextNode,
                nodeId,
                dependencies,
                isTrusted: true,
                pythonPath: config?.pythonPath,
                language: nextNode.language ?? config?.language,
                configOutDir: config?.compile?.outDir,
            });
            if (verRes.state !== 'passed') {
                throw new Error(
                    `Scratchpad override failed verification (${verRes.state}): ${verRes.diagnostics?.join(' | ') || 'check failed'}`,
                );
            }
            verified = true;
            nextNode.verification = verRes;
        }

        await this.writeNodePaired(nodeId, nextNode);

        return {
            ok: true,
            mode: 'override',
            nodeId,
            provenance,
            isOverride: isScratchpadOverride(provenance.author),
            verified,
            lineCount: codeLines.length,
        };
    }

    /** Tool: slate_audit_composition (Slice 4 / #98) */
    async toolAuditComposition(args: { minUses?: number }): Promise<Record<string, unknown>> {
        const minUses = typeof args.minUses === 'number' && Number.isFinite(args.minUses) && args.minUses >= 1
            ? Math.floor(args.minUses)
            : 2;
        const nodeFiles = await this.findNodeFiles();
        const flowFiles = await this.findFlowFiles();
        const candidates: Array<{
            nodeId: string;
            name: string;
            usesCount: number;
            uses: string[];
            codeLines: number;
            score: number;
            severity: 'none' | 'consider' | 'strong';
        }> = [];
        let totalAtoms = 0;

        for (const rel of nodeFiles) {
            const nodeId = nodeIdForPath(rel);
            if (!nodeId) continue;
            const node = await this.readExistingNode(rel);
            if (!node) continue;
            if (node.kind === 'prelude' || node.kind === 'epilogue' || node.kind === 'class' || node.kind === 'type') continue;
            totalAtoms++;
            const uses = Array.isArray(node.uses) ? node.uses : [];
            if (uses.length < minUses) continue;
            const bodyLines = Math.max(1, node.code.filter(l => l.trim() && !l.trim().startsWith('#') && !l.trim().startsWith('//')).length - 1);
            const isOrchestrator = uses.length >= 3 || /^(?:run|execute|solve|build|pipeline|orchestrate|process|handle)_?/i.test(node.name);
            const score = scoreGlueCandidate(uses.length, bodyLines, isOrchestrator);
            const severity = classifyGlueSeverity(score, uses.length);
            if (severity !== 'none') {
                candidates.push({
                    nodeId,
                    name: node.name,
                    usesCount: uses.length,
                    uses,
                    codeLines: node.code.length,
                    score,
                    severity,
                });
            }
        }

        candidates.sort((a, b) => b.score - a.score || b.usesCount - a.usesCount || a.nodeId.localeCompare(b.nodeId));
        return {
            ok: true,
            totalAtoms,
            totalFlows: flowFiles.length,
            candidateCount: candidates.length,
            candidates,
        };
    }

    /** Tool: slate_lift_to_flow (Slice 4 / #98 / #18) */
    async toolLiftToFlow(args: {
        nodeId: string;
        flowId?: string;
        removeNode?: boolean;
        overwrite?: boolean;
        dryRun?: boolean;
    }): Promise<Record<string, unknown>> {
        if (!args.nodeId || typeof args.nodeId !== 'string') {
            throw new Error('slate_lift_to_flow requires "nodeId".');
        }
        const nodeId = assertSafeNodeId(args.nodeId);
        const nodeRelPath = pathForNodeId(nodeId);
        this.assertSafePath(nodeRelPath, NODES_DIR);
        const node = await this.readExistingNode(nodeRelPath);
        if (!node) {
            throw new Error(`Node "${nodeId}" does not exist under "${NODES_DIR}".`);
        }
        if (args.removeNode === true && node.locked) {
            throw new Error(`Cannot remove locked node "${nodeId}" during slate_lift_to_flow.`);
        }

        const flowId = assertSafeFlowId(args.flowId ?? node.name);
        const flowRelPath = pathForFlowId(flowId);
        this.assertSafePath(flowRelPath, FLOWS_DIR);
        const existingDest = await this.readTextIfExists(flowRelPath);
        if (existingDest !== null && args.overwrite !== true) {
            throw new Error(
                `Destination flow "${flowId}" (${flowRelPath}) already exists. Pass "overwrite": true to replace it or choose a different "flowId".`,
            );
        }

        const rawConfig = await this.readTextIfExists(CONFIG_PATH);
        const defaultLang = rawConfig ? parseConfig(rawConfig).language : DEFAULT_NODE_LANGUAGE;
        const rawTargetText = await this.readTextIfExists(nodeRelPath);
        if (rawTargetText === null) {
            throw new Error(`Node "${nodeId}" does not exist under "${NODES_DIR}".`);
        }
        let targetPairedCode: string | undefined;
        try {
            const rawObj = JSON.parse(rawTargetText) as { codeFile?: unknown };
            if (typeof rawObj.codeFile === 'string' && rawObj.codeFile) {
                targetPairedCode = await this.readTextIfExists(pairedCodeRelPath(nodeId, rawObj.codeFile)) ?? undefined;
            }
        } catch {
            // Handled by indexNode
        }
        const indexedTarget = indexNode(nodeRelPath, rawTargetText, defaultLang, null, { pairedCodeText: targetPairedCode });
        const targetUnits = indexedTarget.document.units;
        const targetUnit = targetUnits.find(u => u.name === node.name) ?? targetUnits[0];
        if (!targetUnit) {
            throw new Error(`Could not parse callable signature for node "${nodeId}".`);
        }
        const nodeSig = unitSignature(targetUnit, targetUnits);

        // Check callers before allowing removeNode: true
        const remainingCallers: string[] = [];
        const allCandidatesByName = new Map<string, LiftCallTarget[]>();
        const addCandidate = (target: LiftCallTarget) => {
            const list = allCandidatesByName.get(target.name) ?? [];
            list.push(target);
            allCandidatesByName.set(target.name, list);
        };

        for (const rel of await this.findNodeFiles()) {
            const id = nodeIdForPath(rel);
            if (!id || id === nodeId) continue;
            const rawDep = await this.readTextIfExists(rel);
            if (rawDep === null) continue;
            const n = await this.readExistingNode(rel);
            if (!n) continue;
            if (Array.isArray(n.uses) && n.uses.includes(nodeId)) {
                remainingCallers.push(`node:${id}`);
            }
            if (n.kind === 'prelude' || n.kind === 'epilogue' || n.kind === 'type') continue;
            let depPairedCode: string | undefined;
            try {
                const rawObj = JSON.parse(rawDep) as { codeFile?: unknown };
                if (typeof rawObj.codeFile === 'string' && rawObj.codeFile) {
                    depPairedCode = await this.readTextIfExists(pairedCodeRelPath(id, rawObj.codeFile)) ?? undefined;
                }
            } catch {
                // Handled by indexNode
            }
            const idx = indexNode(rel, rawDep, defaultLang, null, { pairedCodeText: depPairedCode });
            const depUnits = idx.document.units;
            const u = depUnits.find(item => item.name === n.name) ?? depUnits[0];
            if (u) {
                addCandidate({ id, name: n.name, signature: unitSignature(u, depUnits) });
            }
        }
        for (const rel of await this.findFlowFiles()) {
            const id = flowIdForPath(rel);
            if (!id) continue;
            const raw = await this.readTextIfExists(rel);
            if (!raw) continue;
            try {
                const f = parseFlow(raw);
                if (f.instances.some(inst => 'node' in inst && inst.node === nodeId)) {
                    remainingCallers.push(`flow:${id}`);
                }
                addCandidate({ id, name: f.name, signature: flowSignature(f) });
            } catch {
                // ignore malformed unrelated flow
            }
        }

        if (args.removeNode === true && remainingCallers.length > 0) {
            throw new Error(
                `Cannot remove source node "${nodeId}" because it is still referenced by: ${remainingCallers.join(', ')}. Update callers first or pass removeNode: false.`,
            );
        }

        // Resolve callees deterministically: explicit node.uses > same folder > unique workspace match; reject ambiguity
        const explicitUses = new Set(Array.isArray(node.uses) ? node.uses : []);
        const sourceFolder = nodeId.includes('/') ? nodeId.slice(0, nodeId.lastIndexOf('/')) : '';
        const targetsByName = new Map<string, LiftCallTarget>();
        const ambiguousNames = new Map<string, string[]>();
        for (const [calleeName, list] of allCandidatesByName.entries()) {
            const byUses = list.filter(t => explicitUses.has(t.id));
            if (byUses.length === 1) {
                targetsByName.set(calleeName, byUses[0]);
                continue;
            }
            if (byUses.length > 1) {
                ambiguousNames.set(calleeName, byUses.map(t => t.id));
                continue;
            }
            const byFolder = list.filter(t => {
                const f = t.id.includes('/') ? t.id.slice(0, t.id.lastIndexOf('/')) : '';
                return f === sourceFolder;
            });
            if (byFolder.length === 1) {
                targetsByName.set(calleeName, byFolder[0]);
                continue;
            }
            if (list.length === 1) {
                targetsByName.set(calleeName, list[0]);
            } else {
                ambiguousNames.set(calleeName, list.map(t => t.id));
            }
        }

        const flowName = flowId.includes('/') ? flowId.slice(flowId.lastIndexOf('/') + 1) : flowId;
        const lifted = liftStraightLineNodeToFlow({
            flowName,
            node,
            nodeSignature: nodeSig,
            targetsByName,
            ambiguousNames,
        });

        await this.assertNoFlowCycle(flowId, lifted.flow);
        const dryRun = args.dryRun === true;
        if (!dryRun) {
            await this.writeJsonFile(flowRelPath, lifted.serialized);

            if (args.removeNode === true) {
                const rawRemoved = await this.readTextIfExists(nodeRelPath);
                await fs.unlink(this.absPath(nodeRelPath));
                if (rawRemoved) {
                    try {
                        const rawObj = JSON.parse(rawRemoved) as { codeFile?: unknown };
                        if (typeof rawObj.codeFile === 'string' && rawObj.codeFile) {
                            const codeRel = pairedCodeRelPath(nodeId, rawObj.codeFile);
                            await fs.unlink(this.absPath(codeRel)).catch(() => {});
                        }
                    } catch {
                        // Ignore malformed JSON during cleanup
                    }
                }
            }

            if (this.bridge?.onFlowWired) await this.bridge.onFlowWired(flowId);
        }

        return {
            ok: true,
            dryRun,
            sourceNodeId: nodeId,
            flowId,
            flowPath: flowRelPath,
            removedSourceNode: !dryRun && args.removeNode === true,
            instanceCount: lifted.instanceCount,
            wireCount: lifted.wireCount,
            migratedCases: lifted.migratedCases,
            flow: lifted.flow,
        };
    }

    /** Tool: slate_check_updates */
    async toolCheckUpdates(args: {
        skipRemote?: boolean;
        timeoutMs?: number;
    }): Promise<Record<string, unknown>> {
        const rawConfig = await this.readTextIfExists(CONFIG_PATH);
        const config = rawConfig ? parseConfig(rawConfig) : undefined;
        const projectVersion = config?.slateToolVersion ?? '';

        // Only the hardcoded official URL or an operator-supplied server option is permitted (never caller-chosen URLs).
        const manifestUrl = this.options?.versionManifestUrl?.trim() || SLATE_MASTER_VERSION_URL;
        let parsedUrl: URL;
        try {
            parsedUrl = new URL(manifestUrl);
        } catch {
            throw new Error(`Invalid configured versionManifestUrl: "${manifestUrl}".`);
        }
        const isLocalHttp = parsedUrl.protocol === 'http:'
            && (parsedUrl.hostname === '127.0.0.1' || parsedUrl.hostname === 'localhost');
        if (parsedUrl.protocol !== 'https:' && !isLocalHttp) {
            throw new Error(`Refusing non-HTTPS versionManifestUrl "${manifestUrl}".`);
        }

        let remoteVersion = '';
        let remoteSchemaVersion: number | null = null;
        let releaseUrl: string | null = 'https://github.com/range-et/slate/releases';
        let fetchError: string | undefined;

        const MAX_MANIFEST_BYTES = 65_536;
        // Read-only GET to the hardcoded official GitHub Pages manifest sends no workspace data or credentials,
        // so it is safe without workspace trust (F-012). Custom operator-configured URLs still require trust.
        const isOfficialManifestUrl = manifestUrl === SLATE_MASTER_VERSION_URL;
        if (args.skipRemote !== true) {
            if (!this.isWorkspaceTrusted() && !isOfficialManifestUrl) {
                fetchError = 'remote check skipped in untrusted workspace for custom manifest URL (pass --trust-workspace or set SLATE_TRUST_WORKSPACE=1 to allow)';
            } else {
                const timeoutMs = typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs) && args.timeoutMs > 0
                    ? Math.min(15_000, Math.floor(args.timeoutMs))
                    : 4000;
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), timeoutMs);
                try {
                    const resp = await fetch(manifestUrl, {
                        method: 'GET',
                        headers: { Accept: 'application/json' },
                        redirect: 'error',
                        signal: controller.signal,
                    });
                    if (!resp.ok) {
                        fetchError = `HTTP ${resp.status}`;
                    } else {
                        const contentLen = Number(resp.headers.get('content-length') ?? '0');
                        if (Number.isFinite(contentLen) && contentLen > MAX_MANIFEST_BYTES) {
                            fetchError = `manifest exceeds ${MAX_MANIFEST_BYTES} byte cap`;
                        } else {
                            const reader = resp.body?.getReader();
                            let text = '';
                            if (reader) {
                                const decoder = new TextDecoder();
                                let totalBytes = 0;
                                for (;;) {
                                    const { done, value } = await reader.read();
                                    if (done) break;
                                    totalBytes += value.byteLength;
                                    if (totalBytes > MAX_MANIFEST_BYTES) {
                                        await reader.cancel().catch(() => {});
                                        throw new Error(`manifest exceeds ${MAX_MANIFEST_BYTES} byte cap`);
                                    }
                                    text += decoder.decode(value, { stream: true });
                                }
                                text += decoder.decode();
                            } else {
                                text = await resp.text();
                                if (Buffer.byteLength(text, 'utf8') > MAX_MANIFEST_BYTES) {
                                    throw new Error(`manifest exceeds ${MAX_MANIFEST_BYTES} byte cap`);
                                }
                            }
                            const rawJson = JSON.parse(text) as unknown;
                            const SEMVER_2_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;
                            const manifestSchema = z.object({
                                slateToolVersion: z.string().trim().regex(SEMVER_2_RE, 'slateToolVersion must be a valid SemVer 2.0.0 string'),
                                schemaVersion: z.unknown().optional(),
                                releaseUrl: z.unknown().optional(),
                            });
                            const parsedManifest = manifestSchema.safeParse(rawJson);
                            if (parsedManifest.success) {
                                remoteVersion = parsedManifest.data.slateToolVersion;
                                const parsedSchemaVer = z.number().int().positive().safeParse(parsedManifest.data.schemaVersion);
                                if (parsedSchemaVer.success) {
                                    remoteSchemaVersion = parsedSchemaVer.data;
                                }
                                const parsedReleaseUrl = z.string().url().refine(u => u.startsWith('https://')).safeParse(parsedManifest.data.releaseUrl);
                                if (parsedReleaseUrl.success) {
                                    releaseUrl = parsedReleaseUrl.data;
                                }
                            } else {
                                fetchError = `invalid manifest: ${parsedManifest.error.issues[0]?.message ?? 'schema validation failed'}`;
                            }
                        }
                    }
                } catch (err) {
                    fetchError = err instanceof Error ? err.message : String(err);
                } finally {
                    clearTimeout(timer);
                }
            }
        }

        const status = evaluateVersionStatus(SLATE_TOOL_VERSION, projectVersion, remoteVersion);
        const askUserToUpdate = status === 'update_available' || status === 'project_mismatch';
        const message = status === 'update_available'
            ? `A newer Slate version (${remoteVersion}) is available on GitHub Pages (local: ${SLATE_TOOL_VERSION}). Ask the user before updating.`
            : status === 'project_mismatch'
                ? `Project slate.json pins slateToolVersion "${projectVersion}", which differs from local Slate "${SLATE_TOOL_VERSION}" (cmp=${compareSemver(SLATE_TOOL_VERSION, projectVersion)}). Ask the user whether to update Slate or bump slate.json before compiling.`
                : status === 'offline'
                    ? `Could not fetch remote manifest (${fetchError ?? 'skipped'}); local Slate is ${SLATE_TOOL_VERSION}${projectVersion ? ` (matches project ${projectVersion})` : ''}.`
                    : `Slate is up to date (${SLATE_TOOL_VERSION}).`;

        return {
            ok: status === 'up_to_date',
            status,
            localVersion: SLATE_TOOL_VERSION,
            projectVersion: projectVersion || null,
            remoteVersion: remoteVersion || null,
            remoteSchemaVersion,
            manifestUrl,
            releaseUrl,
            askUserToUpdate,
            message,
            ...(fetchError ? { fetchError } : {}),
        };
    }

    /** Call a tool directly by name and arguments */
    async callTool(name: string, rawArgs: Record<string, unknown>): Promise<McpToolCallResult> {
        try {
            const { server, args } = await this.resolveTargetServer(rawArgs);
            if (server !== this) {
                return await server.callTool(name, args);
            }
            const isReadOnlyOrExplicitMigration =
                name === 'slate_check_updates'
                || name === 'slate_llm_status'
                || name === 'slate_migrate_nodes'
                || (name === 'slate_compile' && ((args as { dryRun?: unknown; check?: unknown }).dryRun === true || (args as { check?: unknown }).check === true));
            if (!isReadOnlyOrExplicitMigration) {
                await this.ensurePairedMigration();
            }
            let result: Record<string, unknown>;
            switch (name) {
                case 'slate_find':
                    result = await this.toolFind(args);
                    break;
                case 'slate_focus':
                    result = await this.toolFocus(args);
                    break;
                case 'slate_place_notes':
                    result = await this.runSerialized(() => this.toolPlaceNotes(args));
                    break;
                case 'slate_define_stub':
                    result = await this.runSerialized(() => this.toolDefineStub(args));
                    break;
                case 'slate_define_class':
                    result = await this.runSerialized(() => this.toolDefineClass(args as any));
                    break;
                case 'slate_wire_flow':
                    result = await this.runSerialized(() => this.toolWireFlow(args as any));
                    break;
                case 'slate_run_flow':
                    result = await this.toolRunFlow(args as any);
                    break;
                case 'slate_verify_flow':
                    result = await this.toolVerifyFlow(args as any);
                    break;
                case 'slate_llm_status':
                    result = await this.toolLlmStatus(args);
                    break;
                case 'slate_usage':
                    result = await this.toolUsage(args);
                    break;
                case 'slate_configure_llm':
                    result = await this.runSerialized(() => this.toolConfigureLlm(args as any));
                    break;
                case 'slate_forge_batch':
                    result = await this.runSerialized(() => this.toolForgeBatch(args as any));
                    break;
                case 'slate_forge_submit':
                    result = await this.runSerialized(() => this.toolForgeSubmit(args as any));
                    break;
                case 'slate_forge_status':
                    result = await this.toolForgeStatus(args as any);
                    break;
                case 'slate_forge_results':
                    result = await this.toolForgeResults(args as any);
                    break;
                case 'slate_forge_cancel':
                    result = await this.toolForgeCancel(args as any);
                    break;
                case 'slate_references':
                    result = await this.toolReferences(args as any);
                    break;
                case 'slate_compile':
                    result = await this.runSerialized(() => this.toolCompile(args as any));
                    break;
                case 'slate_verify_ci':
                    result = await this.toolVerifyCi(args);
                    break;
                case 'slate_blast_radius':
                    result = await this.toolBlastRadius(args as any);
                    break;
                case 'slate_hotspots':
                    result = await this.toolHotspots(args as any);
                    break;
                case 'slate_auto_layout':
                    result = await this.runSerialized(() => this.toolAutoLayout(args as any));
                    break;
                case 'slate_export_contract_tests':
                    result = await this.runSerialized(() => this.toolExportContractTests(args as any));
                    break;
                case 'slate_forge_tests':
                    result = await this.runSerialized(() => this.toolForgeTests(args as any));
                    break;
                case 'slate_scratchpad':
                    result = await this.runSerialized(() => this.toolScratchpad(args as any));
                    break;
                case 'slate_audit_composition':
                    result = await this.toolAuditComposition(args as any);
                    break;
                case 'slate_lift_to_flow':
                    result = await this.runSerialized(() => this.toolLiftToFlow(args as any));
                    break;
                case 'slate_check_updates':
                    result = await this.toolCheckUpdates(args as any);
                    break;
                case 'slate_migrate_nodes':
                    result = await this.runSerialized(() => migrateWorkspaceNodesToPaired(this.workspaceRoot, {
                        dryRun: (args as { dryRun?: unknown }).dryRun === true,
                    }) as unknown as Promise<Record<string, unknown>>);
                    break;
                case 'slate_sync_hashes':
                    result = await this.runSerialized(() => syncWorkspaceCodeHashes(this.workspaceRoot, {
                        nodeIds: Array.isArray((args as { nodeIds?: unknown }).nodeIds)
                            ? ((args as { nodeIds: unknown[] }).nodeIds).filter((x): x is string => typeof x === 'string')
                            : undefined,
                        dryRun: (args as { dryRun?: unknown }).dryRun === true,
                    }) as unknown as Promise<Record<string, unknown>>);
                    break;
                default:
                    return {
                        content: [{ type: 'text', text: `Unknown tool: "${name}"` }],
                        isError: true,
                    };
            }
            return {
                content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
                isError: false,
            };
        } catch (error) {
            return {
                content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
                isError: true,
            };
        }
    }

    /** Handle a JSON-RPC request object */
    async handleRequest(request: JsonRpcRequest): Promise<JsonRpcSuccessResponse | JsonRpcErrorResponse | null> {
        if (!request || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
            return {
                jsonrpc: '2.0',
                id: (request && (typeof request.id === 'string' || typeof request.id === 'number')) ? request.id : null,
                error: {
                    code: -32600,
                    message: 'Invalid Request: missing or invalid "jsonrpc" or "method" field.',
                },
            };
        }

        const id = request.id !== undefined ? request.id : null;

        if (request.method === 'initialize') {
            return {
                jsonrpc: '2.0',
                id,
                result: {
                    protocolVersion: '2024-11-05',
                    capabilities: {
                        tools: {},
                        resources: {},
                        prompts: {},
                    },
                    serverInfo: {
                        name: 'slate-frontier-architect',
                        version: '0.1.0',
                    },
                    instructions: SLATE_MCP_INSTRUCTIONS,
                },
            };
        }

        if (request.method === 'resources/list') {
            return {
                jsonrpc: '2.0',
                id,
                result: {
                    resources: [
                        {
                            uri: SLATE_INSTRUCTIONS_URI,
                            name: 'Slate Frontier Architect Instructions',
                            description: 'Canonical Grasshopper architecture rules and workflows for Frontier Architects using Slate.',
                            mimeType: 'text/markdown',
                        },
                    ],
                },
            };
        }

        if (request.method === 'resources/read') {
            const uri = String(request.params?.uri ?? '');
            if (uri !== SLATE_INSTRUCTIONS_URI) {
                return {
                    jsonrpc: '2.0',
                    id,
                    error: {
                        code: -32602,
                        message: `Unknown resource URI: "${uri}"`,
                    },
                };
            }
            return {
                jsonrpc: '2.0',
                id,
                result: {
                    contents: [
                        {
                            uri: SLATE_INSTRUCTIONS_URI,
                            mimeType: 'text/markdown',
                            text: SLATE_MCP_INSTRUCTIONS,
                        },
                    ],
                },
            };
        }

        if (request.method === 'prompts/list') {
            return {
                jsonrpc: '2.0',
                id,
                result: {
                    prompts: [
                        {
                            name: SLATE_INSTRUCTIONS_PROMPT_NAME,
                            description: 'Canonical Frontier Architect rules and workflow for Slate (Core Atoms -> Reusable Flows -> Verify -> Compile).',
                        },
                    ],
                },
            };
        }

        if (request.method === 'prompts/get') {
            const promptName = String(request.params?.name ?? '');
            if (promptName !== SLATE_INSTRUCTIONS_PROMPT_NAME) {
                return {
                    jsonrpc: '2.0',
                    id,
                    error: {
                        code: -32602,
                        message: `Unknown prompt: "${promptName}"`,
                    },
                };
            }
            return {
                jsonrpc: '2.0',
                id,
                result: {
                    description: 'Canonical Frontier Architect rules and workflow for Slate.',
                    messages: [
                        {
                            role: 'user',
                            content: {
                                type: 'text',
                                text: SLATE_MCP_INSTRUCTIONS,
                            },
                        },
                    ],
                },
            };
        }

        if (request.method === 'notifications/initialized') {
            return null; // Notifications have no response
        }

        if (request.method === 'ping') {
            return {
                jsonrpc: '2.0',
                id,
                result: {},
            };
        }

        if (request.method === 'tools/list') {
            return {
                jsonrpc: '2.0',
                id,
                result: {
                    tools: MCP_TOOLS,
                },
            };
        }

        if (request.method === 'tools/call') {
            const params = request.params ?? {};
            const toolName = String(params.name ?? '');
            const toolArgs = (params.arguments && typeof params.arguments === 'object'
                ? params.arguments
                : {}) as Record<string, unknown>;

            const toolResult = await this.callTool(toolName, toolArgs);
            return {
                jsonrpc: '2.0',
                id,
                result: toolResult,
            };
        }

        // Method not found
        return {
            jsonrpc: '2.0',
            id,
            error: {
                code: -32601,
                message: `Method not found: "${request.method}"`,
            },
        };
    }

    /** Handle raw incoming line of JSON */
    async handleMessage(line: string): Promise<string | null> {
        const trimmed = line.trim();
        if (!trimmed) return null;

        let request: JsonRpcRequest;
        try {
            request = JSON.parse(trimmed) as JsonRpcRequest;
        } catch (error) {
            const errResp: JsonRpcErrorResponse = {
                jsonrpc: '2.0',
                id: null,
                error: {
                    code: -32700,
                    message: `Parse error: ${(error as Error).message}`,
                },
            };
            return JSON.stringify(errResp);
        }

        if (!request || typeof request !== 'object' || Array.isArray(request)) {
            const errResp: JsonRpcErrorResponse = {
                jsonrpc: '2.0',
                id: null,
                error: {
                    code: -32600,
                    message: 'Invalid Request: payload must be a non-null JSON-RPC object.',
                },
            };
            return JSON.stringify(errResp);
        }

        const response = await this.handleRequest(request);
        return response ? JSON.stringify(response) : null;
    }

    /** Attach stdio or readable/writable streams to this MCP server */
    connectStreams(input: NodeJS.ReadableStream, output: NodeJS.WritableStream): void {
        const rl = readline.createInterface({ input, terminal: false });
        this.rl = rl;
        rl.on('line', line => {
            this.streamQueue = this.streamQueue.then(async () => {
                const reply = await this.handleMessage(line);
                if (reply) {
                    output.write(`${reply}\n`);
                }
            }).catch(() => {});
        });
    }

    /** Start server on process.stdin / process.stdout */
    startStdio(): void {
        this.connectStreams(process.stdin, process.stdout);
    }

    close(): void {
        this.rl?.close();
        this.rl = undefined;
        for (const delegated of this.delegatedServers.values()) {
            delegated.close();
        }
        this.delegatedServers.clear();
    }
}

export interface SlateMcpCliIo {
    stdout: (text: string) => void;
    stderr: (text: string) => void;
    cwd?: string;
}

const SLATE_MCP_CLI_HELP = [
    'Usage: slate_mcp_server [--workspace <dir>] [--trust-workspace] [--approve-llm-pairing <endpoint|env:VAR>] [--list-tools | --call <tool> [--args <json> | --args-file <path>]]',
    '',
    'Options:',
    '  --workspace <dir>                   Workspace root directory (defaults to current working directory)',
    '  --trust-workspace                   Mark the target workspace trusted for executing forged checks and configured endpoints (or set SLATE_TRUST_WORKSPACE=1)',
    '  --approve-llm-pairing <pairing>     Approve a specific <normalized-endpoint>|<env:VAR|secret-storage> pairing (repeatable)',
    '  --list-tools                        Print available MCP tools as JSON and exit',
    '  --call <tool>                       Invoke a single MCP tool one-shot and print JSON result',
    '  --args <json>                       Inline JSON object of arguments for --call',
    '  --args-file <path>                  Path to JSON file containing arguments for --call',
    '  -h, --help                          Show this help message and exit',
    '',
    'With no action flag, starts the stdio JSON-RPC 2.0 MCP server.',
].join('\n');

/** Executes the standalone CLI or stdio MCP server entrypoint and returns a process exit code. */
export async function runSlateMcpCli(
    argv: readonly string[],
    io: SlateMcpCliIo = {
        stdout: text => { process.stdout.write(text); },
        stderr: text => { process.stderr.write(text); },
        cwd: process.cwd(),
    },
): Promise<number> {
    const baseCwd = io.cwd ?? process.cwd();
    let workspaceDir = path.resolve(baseCwd);
    let showHelp = false;
    let listTools = false;
    let trustWorkspace = process.env.SLATE_TRUST_WORKSPACE === '1';
    const approvedPairings: string[] = [];
    const allowedWorkspaces: string[] = (process.env.SLATE_ALLOWED_WORKSPACES ?? '')
        .split(path.delimiter)
        .map(s => s.trim())
        .filter(Boolean)
        .map(s => path.resolve(baseCwd, s));
    let callToolName: string | undefined;
    let inlineArgsJson: string | undefined;
    let argsFilePath: string | undefined;

    for (let i = 0; i < argv.length; i++) {
        const flag = argv[i];
        if (flag === '--help' || flag === '-h') {
            showHelp = true;
        } else if (flag === '--list-tools') {
            listTools = true;
        } else if (flag === '--verbose') {
            // Accepted for compatibility (--list-tools always includes inputSchema).
        } else if (flag === '--trust-workspace') {
            trustWorkspace = true;
        } else if (flag === '--approve-llm-pairing') {
            if (!argv[i + 1]) {
                io.stderr('Error: --approve-llm-pairing requires an endpoint|credential pairing value.\n');
                return 1;
            }
            const rawPairing = argv[++i];
            const sepIdx = rawPairing.lastIndexOf('|');
            if (sepIdx <= 0) {
                io.stderr('Error: --approve-llm-pairing must be formatted as <endpoint>|<env:VAR|secret-storage>.\n');
                return 1;
            }
            const ep = rawPairing.slice(0, sepIdx);
            const cred = rawPairing.slice(sepIdx + 1);
            const envName = cred.startsWith('env:') ? cred.slice(4) : undefined;
            approvedPairings.push(credentialPairingKey(ep, envName));
        } else if (flag === '--workspace') {
            if (!argv[i + 1]) {
                io.stderr('Error: --workspace requires a directory path.\n');
                return 1;
            }
            workspaceDir = path.resolve(baseCwd, argv[++i]);
        } else if (flag === '--allow-workspace') {
            if (!argv[i + 1]) {
                io.stderr('Error: --allow-workspace requires a directory path.\n');
                return 1;
            }
            allowedWorkspaces.push(path.resolve(baseCwd, argv[++i]));
        } else if (flag === '--call') {
            if (!argv[i + 1]) {
                io.stderr('Error: --call requires a tool name.\n');
                return 1;
            }
            callToolName = argv[++i];
        } else if (flag === '--args') {
            if (argv[i + 1] === undefined) {
                io.stderr('Error: --args requires a JSON string.\n');
                return 1;
            }
            inlineArgsJson = argv[++i];
        } else if (flag === '--args-file') {
            if (!argv[i + 1]) {
                io.stderr('Error: --args-file requires a file path.\n');
                return 1;
            }
            argsFilePath = argv[++i];
        } else {
            io.stderr(`Unknown argument: "${flag}". Run with --help for usage.\n`);
            return 1;
        }
    }

    if (showHelp) {
        io.stdout(`${SLATE_MCP_CLI_HELP}\n`);
        return 0;
    }

    if (listTools) {
        io.stdout(`${JSON.stringify(MCP_TOOLS.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })), null, 2)}\n`);
        return 0;
    }

    if (callToolName !== undefined) {
        if (inlineArgsJson !== undefined && argsFilePath !== undefined) {
            io.stderr('Error: pass either --args or --args-file, not both.\n');
            return 1;
        }
        let rawJson: string | undefined = inlineArgsJson;
        if (argsFilePath) {
            try {
                rawJson = await fs.readFile(path.resolve(baseCwd, argsFilePath), 'utf8');
            } catch (err) {
                io.stderr(`Error reading --args-file "${argsFilePath}": ${(err as Error).message}\n`);
                return 1;
            }
        }
        let parsedArgs: Record<string, unknown> = {};
        if (rawJson !== undefined) {
            try {
                const strippedJson = rawJson.replace(/^\uFEFF/, '');
                const candidate = JSON.parse(strippedJson);
                if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
                    io.stderr('Error: tool arguments JSON must be an object.\n');
                    return 1;
                }
                parsedArgs = candidate as Record<string, unknown>;
            } catch (err) {
                io.stderr(`Error parsing tool arguments JSON: ${(err as Error).message}\n`);
                return 1;
            }
        }

        const server = new SlateMcpServer(workspaceDir, undefined, {
            isTrusted: trustWorkspace,
            approvedCredentialPairings: approvedPairings,
            allowedWorkspaces,
        });
        try {
            const response = await server.handleRequest({
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/call',
                params: { name: callToolName, arguments: parsedArgs },
            });
            if (!response) {
                io.stderr('Error: empty response from MCP server.\n');
                return 1;
            }
            if ('error' in response) {
                io.stderr(`${JSON.stringify(response.error, null, 2)}\n`);
                return 1;
            }
            const toolResult = response.result as McpToolCallResult;
            const text = toolResult?.content?.[0]?.text ?? JSON.stringify(toolResult);
            if (toolResult?.isError) {
                io.stderr(`${text}\n`);
                return 1;
            }
            io.stdout(`${text}\n`);
            if (callToolName === 'slate_compile' && parsedArgs.check === true) {
                try {
                    const parsed = JSON.parse(text) as { ok?: unknown };
                    if (parsed.ok === false) return 1;
                } catch {
                    // ignore non-JSON output
                }
            }
            return 0;
        } finally {
            server.close();
        }
    }

    const server = new SlateMcpServer(workspaceDir, undefined, {
        isTrusted: trustWorkspace,
        approvedCredentialPairings: approvedPairings,
    });
    server.startStdio();
    return 0;
}

// Standalone CLI execution
if (require.main === module) {
    runSlateMcpCli(process.argv.slice(2)).then(code => {
        if (code !== 0) process.exitCode = code;
    }).catch(err => {
        process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
        process.exitCode = 1;
    });
}
