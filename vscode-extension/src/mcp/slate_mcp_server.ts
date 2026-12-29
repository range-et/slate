import * as fs from 'fs/promises';
import * as http from 'http';
import * as path from 'path';
import * as readline from 'readline';
import { randomUUID } from 'crypto';
import { z } from 'zod';

import { readFileWithRetry, withFileLock, writeFileAtomic } from '../atomic_fs';
import { batchForgeWorkspace, compactBatchForgeResult } from '../batch_forge';
import { formatCompiledFiles } from '../compile_formatter';
import { runForgeLinter, type ForgeLinterExec } from '../forge_linter';
import { exportContractTests, forgeBlindTests } from '../contract_tests';
import {
    computeCodeHash,
    extractTopLevelImportsFromCode,
    migrateWorkspaceNodesToPaired,
    pairedCodeRelPath,
    readNodeFromDisk,
    syncWorkspaceCodeHashes,
    writePairedNodeToDisk,
    type SerializedPairedNode,
} from '../node_storage';
import { ForgeJobManager } from '../forge_jobs';
import { UsageLedger } from '../usage_ledger';
import { readProjectLibrary, verifyProjectCi, validateNodeAst } from '../ci_verifier';
import {
    addRegion, assertSafeFlowId, connect, disconnect, emptyFlow, FLOWS_DIR, flowIdForPath, flowSignature, MAIN_FLOW,
    parseEndpoint, pathForFlowId, removeInstances, removeRegion, serializeFlow, parseFlow, unitSignature,
    type CallableSignature,
} from '../flow';
import { liftStraightLineNodeToFlow, type LiftCallTarget } from '../flow_lifter';
import { runFlow } from '../flow_runner';
import { runFlowGuardrails } from '../guardrails_runner';
import { collectExpandedDependencies, runNodeVerification } from '../verification_runner';
import { buildOverrideProvenance, isScratchpadOverride, sanitizeSandboxName } from '../generated/scratchpad_core';
import { classifyGlueSeverity, scoreGlueCandidate } from '../generated/composition_audit_core';
import { compareSemver, evaluateVersionStatus } from '../generated/version_core';
import {
    assertSafeNodeId, classFrameFromHeader, codeText, CONFIG_PATH, DEFAULT_NODE_LANGUAGE, emptyLayout, extractClassFrameMetadata, indexNode, LAYOUT_PATH, mergeLayouts, NODES_DIR,
    nodeIdForPath, parseConfig, parseLayout, parseNode,
    pathForNodeId, serializeConfig, serializeLayout, serializeNode,
    validateNodeStub, validateStubBody,
    type SlateConfig, type SlateLayout, type SlateLlmConfig, type SlateLlmProvider,
    type SlateNode, type StubValidationResult, type ValidateCallMode,
} from '../slate_folder';
import type {
    AgentActivityEvent,
    AgentActivityPhase,
    BoardNote,
    FlowInstance,
    FlowPort,
    FlowRegion,
    FlowWire,
    HarnessDocument,
    HarnessFlow,
    McpUsageSnapshot,
    NoteAuthor,
    NoteMode,
    NoteReply,
    NoteStatus,
    NoteTag,
    SlateFlow,
    TestCase,
} from '../harness_protocol';
import { compileProjectForLanguage, getLanguageAdapter, listRegisteredLanguages, sourceHash, tryGetLanguageAdapter } from '../language_adapter';
import { isSlateGeneratedContent, normalizeCompileOutputPath, RESERVED_OUTPUT_ROOTS, tryNormalizeLanguage } from '../language_types';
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

export const SLATE_TOOL_VERSION = '0.3.3';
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
    activityHeartbeatMs?: number;
    linterExec?: ForgeLinterExec;
}

export interface SlateMcpBridge {
    focusCamera?(options: {
        target?: string;
        region?: { x: number; y: number; width?: number; height?: number };
        zoom?: number;
        duration?: number;
    }): Promise<boolean>;
    reportActivity?(event: AgentActivityEvent): Promise<boolean>;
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

const WORKSPACE_ARG_SCHEMA = { type: 'string', description: 'Target workspace path.' };
const POINT_SCHEMA = { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } }, required: ['x', 'y'] };
const LLM_PROVIDER_ENUM = ['llama.cpp', 'ollama', 'openrouter', 'openai-compatible'] as const;
const NOTE_STATUS_ENUM = ['open', 'addressed', 'resolved'] as const;
const NOTE_TAG_ENUM = ['fix', 'change', 'question', 'keep', 'split'] as const;
const NOTE_AUTHOR_ENUM = ['human', 'agent'] as const;
const NOTE_MODE_ENUM = ['board', 'overlay'] as const;
const NOTE_STATUS_SET = new Set<string>(NOTE_STATUS_ENUM);
const NOTE_TAG_SET = new Set<string>(NOTE_TAG_ENUM);
const NOTE_AUTHOR_SET = new Set<string>(NOTE_AUTHOR_ENUM);
const NOTE_MODE_SET = new Set<string>(NOTE_MODE_ENUM);

function validateOptionalNoteEnum<T extends string>(
    value: unknown,
    allowed: ReadonlySet<string>,
    fieldName: string,
): T | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || !allowed.has(value)) {
        throw new Error(`Invalid note "${fieldName}": expected one of ${[...allowed].map(v => `"${v}"`).join(', ')}.`);
    }
    return value as T;
}
const LLM_OVERRIDE_PROPS = {
    provider: { type: 'string', enum: [...LLM_PROVIDER_ENUM] },
    endpoint: { type: 'string' },
    model: { type: 'string' },
    apiKeyEnv: { type: 'string', description: 'Env var name for Bearer key (no raw keys).' },
};
const CASE_ARRAY_SCHEMA = {
    type: 'array',
    description: 'Structured cases ({inputs,expected,error,approx}) or safe-case grammar assertion strings.',
    items: { oneOf: [{ type: 'string' }, { type: 'object' }] },
};
const PORT_ARRAY_SCHEMA = {
    type: 'array',
    items: {
        type: 'object',
        properties: { name: { type: 'string' }, annotation: { type: ['string', 'null'] } },
        required: ['name'],
        additionalProperties: false,
    },
};
const STUB_CORE_PROPS = {
    name: { type: 'string', description: 'Node ID (e.g. "clamp" or "math/clamp").' },
    module: { type: 'string' },
    signature: { type: 'string', description: 'Typed signature.' },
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
    cases: CASE_ARRAY_SCHEMA,
    body: { type: 'string', description: 'Stub body only (pass/.../NotImplementedError); implementations rejected.' },
    classOwner: { type: 'string' },
    owner: { type: 'string' },
    position: POINT_SCHEMA,
};

const RAW_MCP_TOOLS = [
    {
        name: 'slate_find',
        description: 'Search nodes, flows, and notes by query, scope, or type signature.',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string' },
                scope: { type: 'string', description: '"all"|"nodes"|"flows"|"notes"|folder prefix.' },
                signature: { type: 'string' },
                limit: { type: 'integer', minimum: 1, description: 'Max items per category.' },
                compact: { type: 'boolean', description: 'Omit empty/default fields to save tokens.' },
                openNotesOnly: { type: 'boolean', description: 'Return only open notes.' },
            },
        },
    },
    {
        name: 'slate_focus',
        description: 'Pan/zoom the live Slate canvas camera to a target node, note, flow, or region.',
        inputSchema: {
            type: 'object',
            properties: {
                target: { type: 'string' },
                region: {
                    type: 'object',
                    properties: { x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number' }, height: { type: 'number' } },
                    required: ['x', 'y'],
                },
                zoom: { type: 'number' },
                duration: { type: 'number' },
            },
        },
    },
    {
        name: 'slate_place_notes',
        description: 'Create/update board or on-node overlay annotations, reply to threads, or resolve human notes in layout.json.',
        inputSchema: {
            type: 'object',
            properties: {
                id: { type: 'string' },
                title: { type: 'string' },
                body: { type: 'string' },
                attachedTo: { type: ['string', 'null'] },
                mode: { type: 'string', enum: [...NOTE_MODE_ENUM] },
                author: { type: 'string', enum: [...NOTE_AUTHOR_ENUM] },
                status: { type: 'string', enum: [...NOTE_STATUS_ENUM] },
                tag: { type: 'string', enum: [...NOTE_TAG_ENUM] },
                position: POINT_SCHEMA,
                replyTo: { type: 'string', description: 'Note ID to append a reply to (sets status="addressed" unless status given).' },
                resolveIds: { type: 'array', items: { type: 'string' }, description: 'Note IDs to mark resolved/addressed.' },
                notes: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: {
                            id: { type: 'string' },
                            title: { type: 'string' },
                            body: { type: 'string' },
                            attachedTo: { type: ['string', 'null'] },
                            mode: { type: 'string', enum: [...NOTE_MODE_ENUM] },
                            author: { type: 'string', enum: [...NOTE_AUTHOR_ENUM] },
                            status: { type: 'string', enum: [...NOTE_STATUS_ENUM] },
                            tag: { type: 'string', enum: [...NOTE_TAG_ENUM] },
                            position: POINT_SCHEMA,
                        },
                        required: ['title', 'body'],
                    },
                },
            },
        },
    },
    {
        name: 'slate_define_stub',
        description: 'Define one or a batch of typed atomic stubs (no implementation bodies) in slate/nodes/.',
        inputSchema: {
            type: 'object',
            properties: {
                ...STUB_CORE_PROPS,
                splitFrom: { type: 'string' },
                stubs: {
                    type: 'array',
                    description: 'Batch of stub specs (same fields as top-level).',
                    items: { type: 'object', properties: STUB_CORE_PROPS, required: ['name', 'signature', 'intent'] },
                },
            },
        },
    },
    {
        name: 'slate_define_class',
        description: 'Define a class frame node (header, decorators, bases, fields; methods go in owned stub nodes).',
        inputSchema: {
            type: 'object',
            properties: {
                name: { type: 'string' },
                signature: { type: 'string' },
                intent: { type: 'string' },
                language: { type: 'string', enum: listRegisteredLanguages().filter(k => getLanguageAdapter(k).capabilities.classFrames) },
                modulePath: { type: 'string' },
                extension: { type: 'string' },
                exported: { type: 'boolean' },
                defaultExport: { type: 'boolean' },
                contract: { type: 'string' },
                decorators: { type: 'array', items: { type: 'string' } },
                fields: { type: 'array', items: { type: 'string' } },
                imports: { type: 'array', items: { type: 'string' } },
                context: { type: 'array', items: { type: 'string' } },
                position: POINT_SCHEMA,
            },
            required: ['name', 'signature', 'intent'],
        },
    },
    {
        name: 'slate_wire_flow',
        description: 'Wire dataflow ports, instances, regions, and cases in a Slate flow.',
        inputSchema: {
            type: 'object',
            properties: {
                flow: { type: 'string', description: 'Flow ID (default "main").' },
                inputs: PORT_ARRAY_SCHEMA,
                outputs: PORT_ARRAY_SCHEMA,
                instances: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: { id: { type: 'string' }, node: { type: 'string' }, kind: { type: 'string', enum: ['value'] }, value: { type: 'string' }, position: POINT_SCHEMA },
                        required: ['id'],
                    },
                },
                wires: { type: 'array', items: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } }, required: ['from', 'to'] } },
                disconnect: { type: 'array', items: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } }, required: ['from', 'to'] } },
                removeInstances: { type: 'array', items: { type: 'string' } },
                regions: {
                    type: 'array',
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
                            position: POINT_SCHEMA,
                        },
                        required: ['id', 'kind'],
                    },
                },
                removeRegions: { type: 'array', items: { type: 'string' } },
                cases: {
                    type: 'array',
                    items: {
                        type: 'object',
                        properties: { id: { type: 'string' }, description: { type: 'string' }, inputs: { type: 'object' }, expected: {}, error: { type: 'string' } },
                        required: ['inputs'],
                    },
                },
                async: { type: 'boolean' },
            },
        },
    },
    {
        name: 'slate_run_flow',
        description: 'Execute a composed Slate flow and return outputs and wire trace.',
        inputSchema: {
            type: 'object',
            properties: {
                flow: { type: 'string' },
                inputs: { type: 'object' },
                timeoutMs: { type: 'number' },
            },
        },
    },
    {
        name: 'slate_verify_flow',
        description: 'Run structured flow test cases (guardrails) for one or all flows.',
        inputSchema: {
            type: 'object',
            properties: {
                flow: { type: 'string' },
                timeoutMs: { type: 'number' },
            },
        },
    },
    {
        name: 'slate_usage',
        description: 'Summarize per-project Tier-2 token ledger (.slate/usage/ledger.jsonl) and session MCP payload tokens.',
        inputSchema: {
            type: 'object',
            properties: {
                recentLimit: { type: 'number' },
                nodeLimit: { type: 'number' },
            },
        },
    },
    {
        name: 'slate_llm_status',
        description: 'Inspect Tier-2 LLM reachability, provider, endpoint, model, and key presence.',
        inputSchema: {
            type: 'object',
            properties: {
                endpoint: { type: 'string' },
                timeoutMs: { type: 'number' },
            },
        },
    },
    {
        name: 'slate_configure_llm',
        description: 'Configure Tier-2 LLM provider, endpoint, model, and env-var auth (no raw keys).',
        inputSchema: {
            type: 'object',
            properties: {
                ...LLM_OVERRIDE_PROPS,
                concurrency: { type: 'number' },
                outputTokens: { type: 'number' },
                contextWindow: { type: 'number' },
                timeoutSeconds: { type: 'number' },
                writeToProject: { type: 'boolean' },
            },
        },
    },
    {
        name: 'slate_forge_batch',
        description: 'Batch-forge atomic stubs in topological waves with <=600-token micro-packets and verification.',
        inputSchema: {
            type: 'object',
            properties: {
                nodeIds: { type: 'array', items: { type: 'string' } },
                allStubs: { type: 'boolean' },
                concurrency: { type: 'number' },
                candidates: { type: 'number' },
                maxRevisions: { type: 'number' },
                verify: { type: 'boolean' },
                write: { type: 'boolean' },
                overwrite: { type: 'boolean' },
                mode: { type: 'string', enum: ['forge', 'patch'] },
                patchInstructions: { type: 'string' },
                signature: { type: 'string' },
                preserveCheck: { type: 'boolean' },
                inputBudgetTokens: { type: 'number' },
                verbose: { type: 'boolean' },
                ...LLM_OVERRIDE_PROPS,
            },
        },
    },
    {
        name: 'slate_forge_submit',
        description: 'Submit a non-blocking async staged forge job; returns jobId immediately.',
        inputSchema: {
            type: 'object',
            properties: {
                nodeIds: { type: 'array', items: { type: 'string' } },
                allStubs: { type: 'boolean' },
                concurrency: { type: 'number' },
                candidates: { type: 'number' },
                maxRevisions: { type: 'number' },
                verify: { type: 'boolean' },
                autoMerge: { type: 'boolean' },
                overwrite: { type: 'boolean' },
                mode: { type: 'string', enum: ['forge', 'patch'] },
                patchInstructions: { type: 'string' },
                signature: { type: 'string' },
                preserveCheck: { type: 'boolean' },
                inputBudgetTokens: { type: 'number' },
                ...LLM_OVERRIDE_PROPS,
            },
        },
    },
    {
        name: 'slate_forge_status',
        description: 'Poll per-node status for an async forge job.',
        inputSchema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'] },
    },
    {
        name: 'slate_forge_results',
        description: 'Get compact or verbose results for an async forge job.',
        inputSchema: { type: 'object', properties: { jobId: { type: 'string' }, verbose: { type: 'boolean' } }, required: ['jobId'] },
    },
    {
        name: 'slate_forge_cancel',
        description: 'Cancel an active async forge job and clean staged files.',
        inputSchema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'] },
    },
    {
        name: 'slate_references',
        description: 'Inspect AST dependencies, callers, and flow call-sites.',
        inputSchema: { type: 'object', properties: { nodeId: { type: 'string' } } },
    },
    {
        name: 'slate_compile',
        description: 'Deterministically compile slate/ nodes and flows into target source files.',
        inputSchema: {
            type: 'object',
            properties: {
                outDir: { type: 'string' },
                dryRun: { type: 'boolean' },
                check: { type: 'boolean' },
                modules: { type: 'array', items: { type: 'string' } },
                nodeIds: { type: 'array', items: { type: 'string' } },
            },
        },
    },
    {
        name: 'slate_verify_ci',
        description: 'Run 4-pillar CI verification (schema, JPL-60, code parity/drift, test coverage).',
        inputSchema: {
            type: 'object',
            properties: {
                srcRoots: { type: 'array', items: { type: 'string' } },
                testRoots: { type: 'array', items: { type: 'string' } },
                requireTests: { type: 'boolean' },
                allowLibraryInOutDir: { type: 'boolean' },
                strictNoOverrides: { type: 'boolean' },
                writeBaseline: { type: 'string' },
                baselinePath: { type: 'string' },
                runFlows: { type: 'boolean' },
            },
        },
    },
    {
        name: 'slate_blast_radius',
        description: 'Inspect dependencies, transitive blast radius, visibility tier, and cycles for a target.',
        inputSchema: { type: 'object', properties: { target: { type: 'string' } }, required: ['target'] },
    },
    {
        name: 'slate_hotspots',
        description: 'Rank architectural hotspots (hubs, cycles, fan-out, complexity, low-cohesion classes).',
        inputSchema: { type: 'object', properties: { limit: { type: 'number' }, includeMetrics: { type: 'boolean' } } },
    },
    {
        name: 'slate_auto_layout',
        description: 'Run deterministic horizontal auto-layout and persist positions to layout.json.',
        inputSchema: {
            type: 'object',
            properties: {
                aspect: { type: 'number' },
                gapX: { type: 'number' },
                gapY: { type: 'number' },
                groupGapX: { type: 'number' },
                groupGapY: { type: 'number' },
                maxRowWidth: { type: 'number' },
                preservePinned: { type: 'boolean' },
                dryRun: { type: 'boolean' },
            },
        },
    },
    {
        name: 'slate_export_contract_tests',
        description: 'Export stub cases into runnable pytest contract test files.',
        inputSchema: {
            type: 'object',
            properties: {
                outDir: { type: 'string' },
                modules: { type: 'array', items: { type: 'string' } },
                nodeIds: { type: 'array', items: { type: 'string' } },
                dryRun: { type: 'boolean' },
                withConftest: { type: 'boolean' },
            },
        },
    },
    {
        name: 'slate_forge_tests',
        description: 'Blind-forge edge-case pytest suites from signatures, contracts, and seed cases only.',
        inputSchema: {
            type: 'object',
            properties: {
                outDir: { type: 'string' },
                modules: { type: 'array', items: { type: 'string' } },
                nodeIds: { type: 'array', items: { type: 'string' } },
                dryRun: { type: 'boolean' },
                ...LLM_OVERRIDE_PROPS,
                timeoutSeconds: { type: 'number' },
                outputTokens: { type: 'number' },
            },
        },
    },
    {
        name: 'slate_scratchpad',
        description: 'Direct verified node edit with provenance, or ".slate/scratchpad/" sandbox.',
        inputSchema: {
            type: 'object',
            properties: {
                mode: { type: 'string', enum: ['override', 'sandbox'] },
                nodeId: { type: 'string' },
                sandboxName: { type: 'string' },
                code: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
                imports: { type: 'array', items: { type: 'string' } },
                check: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
                reason: { type: 'string' },
                cases: { type: 'array', items: { type: 'object' } },
                verify: { type: 'boolean' },
                language: { type: 'string' },
            },
        },
    },
    {
        name: 'slate_verify_node',
        description: 'Verify edited node(s) (AST/JPL-60/linter/tests) and seal codeHash on pass.',
        inputSchema: {
            type: 'object',
            properties: {
                nodeId: { type: 'string' },
                nodeIds: { type: 'array', items: { type: 'string' } },
                write: { type: 'boolean' },
                lint: { type: 'boolean' },
                timeoutMs: { type: 'number' },
                validateCall: { type: 'string', enum: ['strict', 'lax', 'off'] },
            },
        },
    },
    {
        name: 'slate_audit_composition',
        description: 'Rank high-fanout glue atoms that should be lifted into reusable Flows.',
        inputSchema: { type: 'object', properties: { minUses: { type: 'integer', minimum: 1 } } },
    },
    {
        name: 'slate_lift_to_flow',
        description: 'Deterministically lift a straight-line atomic node into a reusable SlateFlow.',
        inputSchema: {
            type: 'object',
            properties: {
                nodeId: { type: 'string' },
                flowId: { type: 'string' },
                removeNode: { type: 'boolean' },
                overwrite: { type: 'boolean' },
                dryRun: { type: 'boolean' },
            },
            required: ['nodeId'],
        },
    },
    {
        name: 'slate_check_updates',
        description: 'Compare local Slate version against slate.json and GitHub Pages master manifest.',
        inputSchema: { type: 'object', properties: { skipRemote: { type: 'boolean' }, timeoutMs: { type: 'number' } } },
    },
    {
        name: 'slate_migrate_nodes',
        description: 'Migrate legacy inline-code nodes to 1:1 paired source + JSON files with codeHash.',
        inputSchema: { type: 'object', properties: { dryRun: { type: 'boolean' } } },
    },
    {
        name: 'slate_sync_hashes',
        description: 'Re-seal codeHash handshakes after out-of-band paired source edits.',
        inputSchema: {
            type: 'object',
            properties: {
                nodeIds: { type: 'array', items: { type: 'string' } },
                dryRun: { type: 'boolean' },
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

export const MCP_SCHEMA_TOKENS_EST = Math.ceil(Buffer.byteLength(JSON.stringify(MCP_TOOLS), 'utf8') / 4);

const MAX_PENDING_ANNOTATIONS_PIGGYBACK = 12;
const MAX_PENDING_ANNOTATION_CHARS = 240;

export class SlateMcpServer {
    private rl?: readline.Interface;
    private bridge?: SlateMcpBridge;
    private readonly options?: SlateMcpServerOptions;
    private readonly delegatedServers = new Map<string, SlateMcpServer>();
    private mutationQueue: Promise<unknown> = Promise.resolve();
    private streamQueue: Promise<void> = Promise.resolve();
    private readonly mcpToolUsage = new Map<string, { calls: number; requestTokensEst: number; responseTokensEst: number }>();
    private readonly activeForgeJobs = new Map<string, { nodeIds: string[]; label: string }>();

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
            return await readFileWithRetry(this.absPath(rel));
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
            throw new Error(`Cannot read "${rel}": ${(error as Error).message}`);
        }
    }

    /** Capture current disk contents of a node's JSON + paired code file for TOCTOU write-conflict detection. */
    private async snapshotNodeDiskState(nodeId: string): Promise<{
        jsonText: string | null;
        codeRel: string | null;
        codeText: string | null;
    }> {
        const nodeRelPath = pathForNodeId(nodeId);
        const jsonText = await this.readTextIfExists(nodeRelPath);
        let codeRel: string | null = null;
        let codeText: string | null = null;
        if (jsonText !== null) {
            try {
                const raw = JSON.parse(jsonText) as { codeFile?: unknown };
                if (typeof raw.codeFile === 'string' && raw.codeFile) {
                    codeRel = pairedCodeRelPath(nodeId, raw.codeFile);
                    codeText = await this.readTextIfExists(codeRel);
                }
            } catch {
                // Invalid JSON will surface when parsing or via raw jsonText comparison
            }
        }
        return { jsonText, codeRel, codeText };
    }

    /** Return true if a node's JSON or paired code file changed on disk since `before` (including lock toggles or deletion). */
    private async hasNodeDiskStateChanged(
        nodeId: string,
        before: { jsonText: string | null; codeRel: string | null; codeText: string | null },
    ): Promise<boolean> {
        const current = await this.snapshotNodeDiskState(nodeId);
        return current.jsonText !== before.jsonText
            || current.codeRel !== before.codeRel
            || current.codeText !== before.codeText;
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

    private async assertSafeWorkspaceFileTarget(rel: string): Promise<string> {
        const full = this.absPath(rel);
        const realRoot = await fs.realpath(path.resolve(this.workspaceRoot)).catch(() => path.resolve(this.workspaceRoot));
        await assertPathInsideRealDir(realRoot, full, false);
        try {
            const stat = await fs.lstat(full);
            if (stat.isSymbolicLink()) {
                throw new Error(`Refusing to operate on symlinked workspace file "${rel}".`);
            }
        } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
        }
        return full;
    }

    private async writeJsonFile(rel: string, content: string): Promise<void> {
        const full = await this.assertSafeWorkspaceFileTarget(rel);
        await writeFileAtomic(full, content);
    }

    private async writeNodePaired(nodeId: string, node: SlateNode): Promise<SerializedPairedNode> {
        const defaultLang = await this.defaultProjectLanguage();
        return writePairedNodeToDisk(this.workspaceRoot, nodeId, node, defaultLang);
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
            const merged = mergeLayouts(latest, baseLayout, layout);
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
                    const stat = await fs.lstat(full);
                    if (stat.isSymbolicLink()) continue;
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
                    const stat = await fs.lstat(full);
                    if (stat.isSymbolicLink()) continue;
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
    async toolFind(args: {
        query?: string;
        scope?: string;
        signature?: string;
        limit?: number;
        compact?: boolean;
        openNotesOnly?: boolean;
    }): Promise<Record<string, unknown>> {
        const q = (args.query ?? '').toLowerCase().trim();
        const scope = (args.scope ?? 'all').toLowerCase().trim();
        const sigFilter = (args.signature ?? '').toLowerCase().trim();
        let limit: number | undefined;
        if (args.limit !== undefined) {
            if (typeof args.limit !== 'number' || !Number.isInteger(args.limit) || args.limit < 1) {
                throw new Error('slate_find "limit" must be a positive integer.');
            }
            limit = args.limit;
        }
        const compact = args.compact === true;
        const openNotesOnly = args.openNotesOnly === true;

        const matchNodes = scope === 'all' || scope === 'nodes' || (!['flows', 'notes'].includes(scope) && scope.length > 0);
        const matchFlows = scope === 'all' || scope === 'flows';
        const matchNotes = scope === 'all' || scope === 'notes';

        const nodes: Array<Record<string, unknown>> = [];
        let totalNodes = 0;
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
                        totalNodes++;
                        if (!limit || nodes.length < limit) {
                            nodes.push(compact
                                ? {
                                    id,
                                    signature: sig,
                                    ...(node.intent ? { intent: node.intent } : {}),
                                    ...(node.contract ? { contract: node.contract } : {}),
                                    ...(node.locked ? { locked: true } : {}),
                                }
                                : {
                                    id,
                                    name: node.name,
                                    path: file,
                                    signature: sig,
                                    intent: node.intent,
                                    contract: node.contract,
                                    locked: node.locked,
                                });
                        }
                    }
                } catch {
                    // skip unreadable
                }
            }
        }

        const flows: Array<Record<string, unknown>> = [];
        let totalFlows = 0;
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
                        totalFlows++;
                        if (!limit || flows.length < limit) {
                            flows.push(compact
                                ? {
                                    id,
                                    ...(flow.inputs.length ? { inputs: flow.inputs.map(i => i.name) } : {}),
                                    ...(flow.outputs.length ? { outputs: flow.outputs.map(o => o.name) } : {}),
                                    instanceCount: flow.instances.length,
                                    wireCount: flow.wires.length,
                                }
                                : {
                                    id,
                                    name: flow.name,
                                    path: file,
                                    inputs: flow.inputs.map(i => i.name),
                                    outputs: flow.outputs.map(o => o.name),
                                    instanceCount: flow.instances.length,
                                    wireCount: flow.wires.length,
                                });
                        }
                    }
                } catch {
                    // skip unreadable
                }
            }
        }

        const notes: Array<Record<string, unknown>> = [];
        let totalNotes = 0;
        if (matchNotes) {
            const layout = await this.readLayout();
            for (const note of layout.notes) {
                if (openNotesOnly && (note.status ?? 'open') !== 'open') continue;
                let matched = !q;
                if (q) {
                    matched = note.id.toLowerCase().includes(q)
                        || note.title.toLowerCase().includes(q)
                        || note.body.toLowerCase().includes(q)
                        || (Boolean(note.attachedTo) && note.attachedTo!.toLowerCase().includes(q))
                        || (Boolean(note.tag) && note.tag!.toLowerCase().includes(q));
                }
                if (matched) {
                    totalNotes++;
                    if (!limit || notes.length < limit) {
                        const pos = layout.positions[note.id] ?? null;
                        notes.push({
                            id: note.id,
                            title: note.title,
                            body: note.body,
                            attachedTo: note.attachedTo,
                            ...(!compact ? { position: pos } : (pos ? { position: pos } : {})),
                            ...(note.mode ? { mode: note.mode } : {}),
                            ...(note.author ? { author: note.author } : {}),
                            ...(note.status ? { status: note.status } : {}),
                            ...(note.tag ? { tag: note.tag } : {}),
                            ...(note.replies?.length ? { replies: note.replies } : {}),
                        });
                    }
                }
            }
        }

        const truncated = Boolean(limit && (totalNodes > nodes.length || totalFlows > flows.length || totalNotes > notes.length));
        return {
            ok: true,
            nodes,
            flows,
            notes,
            ...(truncated ? { truncated: true, totals: { nodes: totalNodes, flows: totalFlows, notes: totalNotes } } : {}),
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

    /** Emit a best-effort live activity pulse to the active Slate webview (never throws). */
    private async emitActivity(event: AgentActivityEvent): Promise<void> {
        const payload: AgentActivityEvent = { ...event, timestamp: event.timestamp ?? Date.now() };
        try {
            if (this.bridge?.reportActivity) {
                await this.bridge.reportActivity(payload);
                return;
            }
            const record = await readValidatedLiveBridgeRecord(this.workspaceRoot, this.options?.bridgeDir);
            if (!record) return;
            await new Promise<void>(resolve => {
                const req = http.request({
                    hostname: '127.0.0.1',
                    port: record.port,
                    path: '/activity',
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        Host: `127.0.0.1:${record.port}`,
                        [LIVE_BRIDGE_TOKEN_HEADER]: record.token,
                    },
                    timeout: 400,
                }, res => {
                    res.resume();
                    resolve();
                });
                req.on('error', () => resolve());
                req.on('timeout', () => { req.destroy(); resolve(); });
                req.write(JSON.stringify(payload));
                req.end();
            });
        } catch {
            // Live activity is best-effort only.
        }
    }

    /** Collect compact open human annotations so the frontier agent sees canvas feedback without extra turns. */
    private async collectPendingHumanAnnotations(touchedNodeIds: ReadonlySet<string>): Promise<{
        items: Array<Record<string, unknown>>;
        overflow: number;
    }> {
        try {
            const layout = await this.readLayout();
            const openHuman = layout.notes.filter(note => {
                if ((note.status ?? 'open') !== 'open') return false;
                const replies = note.replies ?? [];
                const lastReply = replies.length > 0 ? replies[replies.length - 1] : undefined;
                return note.author === 'human' || lastReply?.author === 'human';
            });
            if (openHuman.length === 0) return { items: [], overflow: 0 };
            const placeholderIds = new Set((layout.placeholders ?? []).map(p => p.id).filter(Boolean));
            const touchedFlowIds = new Set<string>();
            const touchedPlaceholderIds = new Set<string>();
            for (const touched of touchedNodeIds) {
                if (touched.startsWith('placeholder:')) {
                    const phId = touched.slice('placeholder:'.length);
                    if (phId) touchedPlaceholderIds.add(phId);
                } else if (touched.startsWith('flow-card:')) {
                    const flowId = touched.slice('flow-card:'.length);
                    if (flowId) touchedFlowIds.add(flowId);
                } else if (touched.startsWith('flow:')) {
                    if (placeholderIds.has(touched)) {
                        touchedPlaceholderIds.add(touched);
                    } else {
                        const flowId = touched.slice('flow:'.length);
                        if (flowId) touchedFlowIds.add(flowId);
                    }
                } else if (placeholderIds.has(touched)) {
                    touchedPlaceholderIds.add(touched);
                }
            }
            let collidingCallableIds: Set<string> | null = null;
            if (touchedFlowIds.size > 0 && openHuman.some(n => Boolean(n.attachedTo && touchedFlowIds.has(n.attachedTo)))) {
                collidingCallableIds = new Set<string>();
                for (const file of await this.findNodeFiles()) {
                    const id = nodeIdForPath(file);
                    if (id) collidingCallableIds.add(id);
                }
                for (const placeholder of layout.placeholders ?? []) {
                    if (placeholder.id) collidingCallableIds.add(placeholder.id);
                }
            }
            const touchedRank = (attachedTo: string | null | undefined): number => {
                if (!attachedTo) return 0;
                if (attachedTo.startsWith('placeholder:')) {
                    const phId = attachedTo.slice('placeholder:'.length);
                    return phId && (touchedNodeIds.has(attachedTo) || touchedPlaceholderIds.has(phId)) ? 2 : 0;
                }
                if (attachedTo.startsWith('flow-card:')) {
                    const flowId = attachedTo.slice('flow-card:'.length);
                    return flowId && touchedFlowIds.has(flowId) ? 2 : 0;
                }
                if (attachedTo.startsWith('flow-item:')) {
                    if (touchedNodeIds.has(attachedTo)) return 2;
                    const rest = attachedTo.slice('flow-item:'.length);
                    const sep = rest.indexOf(':');
                    if (sep > 0 && sep < rest.length - 1) {
                        try {
                            const flowId = decodeURIComponent(rest.slice(0, sep));
                            // Match only when the flow itself (`flow:<flowId>` or `flow-card:<flowId>`)
                            // was touched, not a same-named callable node.
                            if (flowId && touchedFlowIds.has(flowId)) {
                                return 1;
                            }
                        } catch {
                            return 0;
                        }
                    }
                    return 0;
                }
                if (attachedTo.startsWith('flow:')) {
                    if (placeholderIds.has(attachedTo)) {
                        return touchedPlaceholderIds.has(attachedTo) ? 2 : 0;
                    }
                    if (touchedNodeIds.has(attachedTo)) return 2;
                    const rest = attachedTo.slice('flow:'.length);
                    if (rest && touchedFlowIds.has(rest)) return 2;
                    for (const flowId of touchedFlowIds) {
                        if (rest.startsWith(`${flowId}:`)) return 1;
                    }
                    return 0;
                }
                if (touchedNodeIds.has(attachedTo)) return 2;
                if (touchedPlaceholderIds.has(attachedTo)) return 2;
                if (touchedFlowIds.has(attachedTo) && !(collidingCallableIds?.has(attachedTo) ?? false)) {
                    return 2;
                }
                return 0;
            };
            const prioritized = [...openHuman].sort((a, b) => touchedRank(b.attachedTo) - touchedRank(a.attachedTo));
            const capped = prioritized.slice(0, MAX_PENDING_ANNOTATIONS_PIGGYBACK);
            const truncate = (raw: string): string => (
                raw.length > MAX_PENDING_ANNOTATION_CHARS
                    ? `${raw.slice(0, MAX_PENDING_ANNOTATION_CHARS - 1)}…`
                    : raw
            );
            const items = capped.map(note => {
                const rawBody = (note.body || note.title).trim();
                const text = truncate(rawBody);
                const replies = note.replies ?? [];
                let latestHumanReply: string | undefined;
                for (let i = replies.length - 1; i >= 0; i--) {
                    if (replies[i].author === 'human' && replies[i].body.trim()) {
                        latestHumanReply = truncate(replies[i].body.trim());
                        break;
                    }
                }
                return {
                    id: note.id,
                    ...(note.attachedTo ? { target: note.attachedTo } : {}),
                    ...(note.tag ? { tag: note.tag } : {}),
                    text,
                    ...(latestHumanReply ? { latestHumanReply } : {}),
                    ...(replies.length > 0 ? { replyCount: replies.length } : {}),
                };
            });
            return { items, overflow: Math.max(0, openHuman.length - capped.length) };
        } catch {
            return { items: [], overflow: 0 };
        }
    }

    private extractTouchedNodeIds(toolName: string, args: Record<string, unknown>, result: Record<string, unknown>): Set<string> {
        const ids = new Set<string>();
        const pushStr = (v: unknown) => { if (typeof v === 'string' && v.trim()) ids.add(v.trim()); };
        const pushArr = (v: unknown) => { if (Array.isArray(v)) for (const item of v) pushStr(item); };
        const pushCombinedStub = (rawName: unknown, rawModule: unknown) => {
            if (typeof rawName !== 'string' || !rawName.trim()) return;
            const name = rawName.trim().replace(/\\/g, '/');
            const mod = typeof rawModule === 'string'
                ? rawModule.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
                : '';
            ids.add(mod && !name.includes('/') ? `${mod}/${name}` : name);
        };
        if (toolName === 'slate_define_stub') {
            pushCombinedStub(args.name, args.module);
        } else {
            pushStr(args.name);
        }
        pushStr(args.nodeId);
        pushStr(args.target);
        pushStr(args.attachedTo);
        pushArr(args.nodeIds);
        if (Array.isArray(args.stubs)) {
            for (const stub of args.stubs) {
                if (stub && typeof stub === 'object') {
                    const s = stub as Record<string, unknown>;
                    pushCombinedStub(s.name, s.module);
                }
            }
        }
        if (toolName === 'slate_define_stub') {
            if (Array.isArray(result.created)) {
                for (const item of result.created) {
                    if (typeof item === 'string') pushStr(item);
                    else if (item && typeof item === 'object') pushStr((item as Record<string, unknown>).id);
                }
            }
            if (Array.isArray(result.stubs)) {
                for (const stub of result.stubs) {
                    if (typeof stub === 'string') pushStr(stub);
                    else if (stub && typeof stub === 'object') pushStr((stub as Record<string, unknown>).id);
                }
            }
        }
        if (toolName === 'slate_wire_flow') {
            const flowId = (typeof args.flow === 'string' && args.flow.trim()) ? args.flow.trim() : MAIN_FLOW;
            ids.add(`flow-card:${flowId}`);
            if (Array.isArray(args.instances)) {
                for (const inst of args.instances) {
                    if (inst && typeof inst === 'object') {
                        pushStr((inst as Record<string, unknown>).node);
                    }
                }
            }
        }
        if (toolName === 'slate_run_flow') {
            const flowId = (typeof args.flow === 'string' && args.flow.trim())
                ? args.flow.trim()
                : (typeof result.flowId === 'string' && result.flowId.trim() ? result.flowId.trim() : MAIN_FLOW);
            ids.add(`flow-card:${flowId}`);
        }
        if (toolName === 'slate_lift_to_flow') {
            const resFlowId = typeof result.flowId === 'string' && result.flowId.trim() ? result.flowId.trim() : undefined;
            const argFlowId = typeof args.flowId === 'string' && args.flowId.trim() ? args.flowId.trim() : undefined;
            const flowId = resFlowId ?? argFlowId;
            if (flowId) {
                ids.add(`flow-card:${flowId}`);
            }
        }
        if (toolName === 'slate_verify_flow') {
            const argFlow = typeof args.flow === 'string' && args.flow.trim() ? args.flow.trim() : undefined;
            const resFlow = typeof result.flow === 'string' && result.flow.trim()
                ? result.flow.trim()
                : (typeof result.flowId === 'string' && result.flowId.trim() ? result.flowId.trim() : undefined);
            const flowId = argFlow ?? resFlow;
            if (flowId) {
                ids.add(`flow-card:${flowId}`);
            }
            if (Array.isArray(result.summaries)) {
                for (const summary of result.summaries) {
                    if (summary && typeof summary === 'object') {
                        const sFlow = (summary as Record<string, unknown>).flowId;
                        if (typeof sFlow === 'string' && sFlow.trim()) {
                            ids.add(`flow-card:${sFlow.trim()}`);
                        }
                    }
                }
            }
        }
        if (toolName === 'slate_place_notes') {
            if (Array.isArray(args.notes)) {
                for (const note of args.notes) {
                    if (note && typeof note === 'object') {
                        pushStr((note as Record<string, unknown>).attachedTo);
                    }
                }
            }
            if (Array.isArray(result.notes)) {
                for (const note of result.notes) {
                    if (note && typeof note === 'object') {
                        pushStr((note as Record<string, unknown>).attachedTo);
                    }
                }
            }
        }
        if (toolName === 'slate_forge_batch' && Array.isArray(result.results)) {
            for (const item of result.results) {
                if (item && typeof item === 'object') pushStr((item as Record<string, unknown>).nodeId);
            }
        }
        if (toolName === 'slate_forge_submit' && Array.isArray(result.nodes)) {
            for (const item of result.nodes) {
                if (typeof item === 'string') pushStr(item);
                else if (item && typeof item === 'object') pushStr((item as Record<string, unknown>).nodeId);
            }
        }
        if ((toolName === 'slate_forge_status' || toolName === 'slate_forge_results') && Array.isArray(result.nodes)) {
            for (const item of result.nodes) {
                if (typeof item === 'string') pushStr(item);
                else if (item && typeof item === 'object') pushStr((item as Record<string, unknown>).nodeId);
            }
        }
        return ids;
    }

    private async resolveNoteActivityTargets(args: Record<string, unknown>, existingIds: readonly string[]): Promise<string[]> {
        const ids = new Set(existingIds);
        const lookupNoteIds = new Set<string>();
        if (typeof args.replyTo === 'string' && args.replyTo.trim()) {
            lookupNoteIds.add(args.replyTo.trim());
        }
        if (Array.isArray(args.resolveIds)) {
            for (const entry of args.resolveIds) {
                if (typeof entry === 'string' && entry.trim()) lookupNoteIds.add(entry.trim());
            }
        }
        if (typeof args.id === 'string' && args.id.trim() && args.attachedTo === undefined) {
            lookupNoteIds.add(args.id.trim());
        }
        if (lookupNoteIds.size === 0) return [...ids];
        try {
            const layout = await this.readLayout();
            for (const note of layout.notes) {
                if (lookupNoteIds.has(note.id) && typeof note.attachedTo === 'string' && note.attachedTo.trim()) {
                    ids.add(note.attachedTo.trim());
                }
            }
        } catch {
            // Best-effort only
        }
        return [...ids];
    }

    private activityForToolStart(toolName: string, args: Record<string, unknown>): AgentActivityEvent | null {
        const ids = [...this.extractTouchedNodeIds(toolName, args, {})];
        const rawFlow = typeof args.flow === 'string' && args.flow.trim() ? args.flow.trim() : undefined;
        const rawFlowId = typeof args.flowId === 'string' && args.flowId.trim() ? args.flowId.trim() : undefined;
        let flowId: string | undefined;
        if (toolName === 'slate_wire_flow' || toolName === 'slate_run_flow') {
            flowId = rawFlow ?? MAIN_FLOW;
        } else if (toolName === 'slate_lift_to_flow') {
            flowId = rawFlowId;
        } else {
            flowId = rawFlow ?? rawFlowId;
        }
        switch (toolName) {
            case 'slate_define_stub':
            case 'slate_define_class':
                return { nodeIds: ids, phase: 'stubbing', label: ids.length === 1 ? `Stubbing ${ids[0]}` : `Stubbing ${ids.length || ''} node(s)`.trim(), ttlMs: 20000 };
            case 'slate_forge_batch':
            case 'slate_forge_submit':
                return { nodeIds: ids, phase: 'forging', label: ids.length ? `Forging ${ids.length} node(s)` : 'Forging stubs', ttlMs: 30000 };
            case 'slate_wire_flow':
            case 'slate_lift_to_flow':
            case 'slate_scratchpad':
                return { nodeIds: ids, flowId, phase: 'wiring', label: flowId ? `Wiring ${flowId}` : 'Updating graph', ttlMs: 20000 };
            case 'slate_run_flow':
            case 'slate_verify_flow':
            case 'slate_verify_node':
            case 'slate_verify_ci':
                return {
                    nodeIds: ids,
                    flowId,
                    phase: 'verifying',
                    label: flowId
                        ? `Verifying ${flowId}`
                        : (toolName === 'slate_verify_node' && ids.length === 1 ? `Verifying ${ids[0]}` : 'Verifying workspace'),
                    ttlMs: 20000,
                };
            case 'slate_compile':
                return { nodeIds: ids, phase: 'compiling', label: 'Compiling project', ttlMs: 20000 };
            case 'slate_place_notes':
                return { nodeIds: ids, phase: 'noting', label: 'Updating annotations', ttlMs: 20000 };
            default:
                return null;
        }
    }

    private recordMcpUsage(tool: string, reqBytes: number, respBytes: number): void {
        const reqTok = Math.ceil(reqBytes / 4);
        const respTok = Math.ceil(respBytes / 4);
        const prev = this.mcpToolUsage.get(tool) ?? { calls: 0, requestTokensEst: 0, responseTokensEst: 0 };
        prev.calls += 1;
        prev.requestTokensEst += reqTok;
        prev.responseTokensEst += respTok;
        this.mcpToolUsage.set(tool, prev);
    }

    getMcpUsageSnapshot(): McpUsageSnapshot {
        let calls = 0;
        let requestTokensEst = 0;
        let responseTokensEst = 0;
        const byTool = [...this.mcpToolUsage.entries()]
            .map(([tool, row]) => {
                calls += row.calls;
                requestTokensEst += row.requestTokensEst;
                responseTokensEst += row.responseTokensEst;
                return { tool, ...row };
            })
            .sort((a, b) => (b.requestTokensEst + b.responseTokensEst) - (a.requestTokensEst + a.responseTokensEst));
        return {
            calls,
            requestTokensEst,
            responseTokensEst,
            totalTokensEst: requestTokensEst + responseTokensEst,
            schemaTokensEst: MCP_SCHEMA_TOKENS_EST,
            byTool,
        };
    }

    /** Tool: slate_place_notes */
    async toolPlaceNotes(args: {
        id?: string;
        title?: string;
        body?: string;
        attachedTo?: string | null;
        mode?: NoteMode;
        author?: NoteAuthor;
        status?: NoteStatus;
        tag?: NoteTag;
        position?: { x: number; y: number };
        replyTo?: string;
        resolveIds?: string[];
        notes?: Array<{
            id?: string;
            title: string;
            body?: string;
            attachedTo?: string | null;
            mode?: NoteMode;
            author?: NoteAuthor;
            status?: NoteStatus;
            tag?: NoteTag;
            position?: { x: number; y: number };
        }>;
    }): Promise<Record<string, unknown>> {
        // Strict upfront validation of top-level scalar fields and enums
        const topMode = validateOptionalNoteEnum<NoteMode>(args.mode, NOTE_MODE_SET, 'mode');
        const topAuthor = validateOptionalNoteEnum<NoteAuthor>(args.author, NOTE_AUTHOR_SET, 'author');
        const topStatus = validateOptionalNoteEnum<NoteStatus>(args.status, NOTE_STATUS_SET, 'status');
        const topTag = validateOptionalNoteEnum<NoteTag>(args.tag, NOTE_TAG_SET, 'tag');
        if (args.id !== undefined && typeof args.id !== 'string') {
            throw new Error('Note "id" must be a string.');
        }
        if (args.title !== undefined && typeof args.title !== 'string') {
            throw new Error('Note "title" must be a non-empty string.');
        }
        if (args.body !== undefined && typeof args.body !== 'string') {
            throw new Error('Note "body" must be a string.');
        }
        if (args.attachedTo !== undefined && args.attachedTo !== null && typeof args.attachedTo !== 'string') {
            throw new Error('Note "attachedTo" must be a string or null.');
        }
        if (args.notes !== undefined && !Array.isArray(args.notes)) {
            throw new Error('slate_place_notes "notes" must be an array.');
        }
        if (args.replyTo !== undefined) {
            if (typeof args.replyTo !== 'string' || !args.replyTo.trim()) {
                throw new Error('slate_place_notes "replyTo" must be a non-empty string.');
            }
        }
        if (args.resolveIds !== undefined) {
            if (!Array.isArray(args.resolveIds)) {
                throw new Error('slate_place_notes "resolveIds" must be an array of strings.');
            }
            for (const entry of args.resolveIds) {
                if (typeof entry !== 'string' || !entry.trim()) {
                    throw new Error('slate_place_notes "resolveIds" entries must be non-empty strings.');
                }
            }
        }

        const nowIso = new Date().toISOString();
        const incoming: Array<Record<string, unknown>> = args.notes && args.notes.length > 0
            ? (args.notes as Array<Record<string, unknown>>)
            : (args.title !== undefined && args.replyTo === undefined ? [{
                id: args.id,
                title: args.title,
                body: args.body,
                attachedTo: args.attachedTo,
                mode: topMode,
                author: topAuthor,
                status: topStatus,
                tag: topTag,
                position: args.position,
            }] : []);

        // Pre-validate incoming note objects before acquiring the layout lock.
        const parsedIncoming: Array<{
            rawId?: string;
            title: string;
            noteBody: string;
            attachedTo: string | null | undefined;
            itemMode?: NoteMode;
            itemAuthor?: NoteAuthor;
            itemStatus?: NoteStatus;
            itemTag?: NoteTag;
            position?: { x: number; y: number };
        }> = [];
        for (const rawItem of incoming) {
            if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
                throw new Error('Each note entry must be an object.');
            }
            if (rawItem.id !== undefined && typeof rawItem.id !== 'string') {
                throw new Error('Note "id" must be a string.');
            }
            if (typeof rawItem.title !== 'string' || !rawItem.title.trim()) {
                throw new Error('Note "title" must be a non-empty string.');
            }
            if (rawItem.body !== undefined && typeof rawItem.body !== 'string') {
                throw new Error('Note "body" must be a string.');
            }
            if (rawItem.attachedTo !== undefined && rawItem.attachedTo !== null && typeof rawItem.attachedTo !== 'string') {
                throw new Error('Note "attachedTo" must be a string or null.');
            }
            const itemMode = validateOptionalNoteEnum<NoteMode>(rawItem.mode, NOTE_MODE_SET, 'mode');
            const itemAuthor = validateOptionalNoteEnum<NoteAuthor>(rawItem.author, NOTE_AUTHOR_SET, 'author');
            const itemStatus = validateOptionalNoteEnum<NoteStatus>(rawItem.status, NOTE_STATUS_SET, 'status');
            const itemTag = validateOptionalNoteEnum<NoteTag>(rawItem.tag, NOTE_TAG_SET, 'tag');
            const pos = rawItem.position as { x?: unknown; y?: unknown } | undefined;
            const validPos = pos && typeof pos === 'object' && typeof pos.x === 'number' && typeof pos.y === 'number' && Number.isFinite(pos.x) && Number.isFinite(pos.y)
                ? { x: pos.x, y: pos.y }
                : undefined;
            parsedIncoming.push({
                rawId: typeof rawItem.id === 'string' && rawItem.id.trim() ? rawItem.id.trim() : undefined,
                title: rawItem.title.trim(),
                noteBody: rawItem.body !== undefined ? rawItem.body : '',
                attachedTo: rawItem.attachedTo as string | null | undefined,
                itemMode,
                itemAuthor,
                itemStatus,
                itemTag,
                position: validPos,
            });
        }

        const hasReplyOp = args.replyTo !== undefined;
        if (hasReplyOp && (typeof args.body !== 'string' || !args.body.trim())) {
            throw new Error('Reply body must be a non-empty string.');
        }
        const hasResolveOp = Array.isArray(args.resolveIds) && args.resolveIds.length > 0;
        if (parsedIncoming.length === 0 && !hasReplyOp && !hasResolveOp) {
            throw new Error('Must provide at least one note with title and body, or replyTo/resolveIds.');
        }

        const updatedById = new Map<string, BoardNote>();
        const notFound: string[] = [];

        // Capture pre-lock note state so an explicit-ID upsert cannot recreate a note deleted
        // concurrently while waiting for the lock, and an agent reply cannot hide a human
        // follow-up that arrived while waiting for the lock.
        let preLockNotesById = new Map<string, BoardNote>();
        try {
            const preLock = await this.readLayout();
            preLockNotesById = new Map(preLock.notes.map(n => [n.id, n]));
        } catch {
            // Missing layout will be handled cleanly inside updateLayout.
        }

        // Perform read + mutate + write atomically under `.slate/.layout.lock` so a concurrent
        // canvas deletion can never be silently dropped while reporting ok:true.
        await this.updateLayout(layout => {
            updatedById.clear();
            notFound.length = 0;

            for (const item of parsedIncoming) {
                const existingIndex = item.rawId ? layout.notes.findIndex(n => n.id === item.rawId) : -1;
                if (existingIndex < 0 && item.rawId && preLockNotesById.has(item.rawId)) {
                    throw new Error(`Note "${item.rawId}" was deleted concurrently.`);
                }
                const prev = existingIndex >= 0 ? layout.notes[existingIndex] : undefined;
                const attachedTo: string | null = item.attachedTo !== undefined
                    ? item.attachedTo
                    : (prev ? prev.attachedTo : null);
                const mode = item.itemMode ?? prev?.mode;
                const author = item.itemAuthor ?? prev?.author;
                const status = item.itemStatus ?? prev?.status;
                const tag = item.itemTag ?? prev?.tag;

                const built: BoardNote = {
                    id: prev ? prev.id : (item.rawId || `note-${randomUUID().slice(0, 8)}`),
                    title: item.title,
                    body: item.noteBody,
                    attachedTo,
                    ...(mode ? { mode } : {}),
                    ...(author ? { author } : {}),
                    ...(status ? { status } : {}),
                    ...(tag ? { tag } : {}),
                    ...(prev?.replies?.length ? { replies: prev.replies } : {}),
                    ...(prev?.createdAt ? { createdAt: prev.createdAt } : (mode === 'overlay' || author ? { createdAt: nowIso } : {})),
                    ...(mode === 'overlay' || author || status || prev?.updatedAt ? { updatedAt: nowIso } : {}),
                };
                const noteId = built.id;

                if (existingIndex >= 0) {
                    layout.notes[existingIndex] = built;
                } else {
                    layout.notes.push(built);
                }
                updatedById.set(noteId, built);

                if (item.position) {
                    layout.positions[noteId] = item.position;
                }
            }

            // 2. Append an inline reply to an existing note thread (applied BEFORE resolveIds so explicit resolution wins)
            if (hasReplyOp) {
                const replyTargetId = args.replyTo!.trim();
                const idx = layout.notes.findIndex(n => n.id === replyTargetId);
                if (idx < 0) throw new Error(`Note "${replyTargetId}" not found.`);
                const replyBody = (args.body as string).trim();
                const replyAuthor: NoteAuthor = topAuthor ?? 'agent';
                const reply: NoteReply = {
                    id: `reply-${randomUUID().slice(0, 8)}`,
                    author: replyAuthor,
                    body: replyBody,
                    createdAt: nowIso,
                };
                const existing = layout.notes[idx];
                const preLockNote = preLockNotesById.get(existing.id);
                const preLockReplyIds = new Set((preLockNote?.replies ?? []).map(r => r.id));
                const hasConcurrentHumanFollowUp = (existing.status ?? 'open') === 'open'
                    && (existing.replies ?? []).some(
                        r => r.author === 'human' && !preLockReplyIds.has(r.id),
                    );
                const nextStatus: NoteStatus = topStatus
                    ?? (replyAuthor === 'agent'
                        ? (existing.status === 'resolved'
                            ? 'resolved'
                            : (hasConcurrentHumanFollowUp ? 'open' : 'addressed'))
                        : 'open');
                layout.notes[idx] = {
                    ...existing,
                    status: nextStatus,
                    replies: [...(existing.replies ?? []), reply],
                    updatedAt: nowIso,
                };
                updatedById.set(existing.id, layout.notes[idx]);
            }

            // 3. Batch resolve / status update by IDs
            if (hasResolveOp) {
                const nextStatus: NoteStatus = topStatus ?? 'resolved';
                for (const rawTargetId of args.resolveIds!) {
                    const targetId = rawTargetId.trim();
                    const idx = layout.notes.findIndex(n => n.id === targetId);
                    if (idx < 0) {
                        if (!notFound.includes(targetId)) notFound.push(targetId);
                        continue;
                    }
                    layout.notes[idx] = { ...layout.notes[idx], status: nextStatus, updatedAt: nowIso };
                    updatedById.set(targetId, layout.notes[idx]);
                }
            }

            if (hasResolveOp && parsedIncoming.length === 0 && !hasReplyOp && updatedById.size === 0) {
                throw new Error(`Notes not found: ${notFound.join(', ')}`);
            }
        });

        const updatedNotes = [...updatedById.values()];
        if (this.bridge?.onNotesPlaced) await this.bridge.onNotesPlaced();

        return {
            ok: true,
            notes: updatedNotes,
            ...(notFound.length > 0 ? { notFound } : {}),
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
                            `To fix or update an existing implementation, edit its paired source file directly and run slate_verify_node, ` +
                            `call slate_scratchpad, or run slate_forge_batch with mode="patch". Existing implementation: ${existingValidation.reason}`
                        );
                    }
                }
            }

            const intent = item.intent.trim();
            const rawContract = item.contract !== undefined ? item.contract.trim() : (existingNode?.contract ?? '');
            const contract = rawContract || (isTypeDecl ? intent : '');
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
        library: Map<string, CallableSignature>;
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
        const library = this.loadProjectLibrarySignatures(config);
        return { config, documents, flows, library };
    }

    private loadProjectLibrarySignatures(config: SlateConfig): Map<string, CallableSignature> {
        const library = new Map<string, CallableSignature>();
        if (!config.library || config.library.length === 0) return library;
        const { documents } = readProjectLibrary(this.workspaceRoot, config);
        for (const doc of documents) {
            for (const unit of doc.units.filter(item => item.parentId === null)) {
                const sig = unitSignature(unit, doc.units);
                if (sig) library.set(`lib:${doc.path}:${unit.name}`, sig);
            }
        }
        return library;
    }

    /** Tool: slate_run_flow */
    async toolRunFlow(args: {
        flow?: string;
        inputs?: Record<string, unknown>;
        timeoutMs?: number;
    }): Promise<Record<string, unknown>> {
        const flowId = assertSafeFlowId(args.flow || MAIN_FLOW);
        const { config, documents, flows, library } = await this.loadFlowExecutionContext();
        if (!flows.has(flowId)) {
            throw new Error(`Flow "${flowId}" does not exist under "${FLOWS_DIR}".`);
        }
        const snapshot = await runFlow({
            workspaceRoot: this.workspaceRoot,
            flowId,
            documents,
            flows,
            config,
            library,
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
        const { config, documents, flows, library } = await this.loadFlowExecutionContext();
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
                library,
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
        mode?: 'forge' | 'patch';
        patchInstructions?: string;
        signature?: string;
        preserveCheck?: boolean;
        inputBudgetTokens?: number;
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
            mode: args.mode !== undefined ? (args.mode as 'forge' | 'patch') : undefined,
            patchInstructions: args.patchInstructions !== undefined ? (args.patchInstructions as string) : undefined,
            signature: args.signature !== undefined ? (args.signature as string) : undefined,
            preserveCheck: typeof args.preserveCheck === 'boolean' ? args.preserveCheck : undefined,
            inputBudgetTokens: args.inputBudgetTokens !== undefined ? (args.inputBudgetTokens as number) : undefined,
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
            mode: args.mode !== undefined ? (args.mode as 'forge' | 'patch') : undefined,
            patchInstructions: args.patchInstructions !== undefined ? (args.patchInstructions as string) : undefined,
            signature: args.signature !== undefined ? (args.signature as string) : undefined,
            preserveCheck: typeof args.preserveCheck === 'boolean' ? args.preserveCheck : undefined,
            inputBudgetTokens: args.inputBudgetTokens !== undefined ? (args.inputBudgetTokens as number) : undefined,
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
        return { ok: !summary.error, ...summary, mcp: this.getMcpUsageSnapshot() };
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
                const text = await readFileWithRetry(this.absPath(file));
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
                const text = await readFileWithRetry(this.absPath(file));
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
        const library = this.loadProjectLibrarySignatures(config);
        const rawCompiled = compileProjectForLanguage(nodes, config, flows, library, existingFiles);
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
        let strictNoOverrides: boolean | undefined;
        if (args.strictNoOverrides !== undefined) {
            if (typeof args.strictNoOverrides !== 'boolean') {
                throw new Error('strictNoOverrides must be a boolean.');
            }
            strictNoOverrides = args.strictNoOverrides;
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
            ...(strictNoOverrides !== undefined ? { strictNoOverrides } : {}),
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

    private validateDirectNodeCandidate(
        node: SlateNode,
        nodeId: string,
        nodeRelPath: string,
        defaultLanguage: string,
    ): { valid: boolean; errors: string[]; warnings: string[]; lang: string; adapter: ReturnType<typeof getLanguageAdapter> } {
        const lang = tryNormalizeLanguage(node.language ?? defaultLanguage) ?? DEFAULT_NODE_LANGUAGE;
        const adapter = getLanguageAdapter(lang);
        const errors: string[] = [];
        const warnings: string[] = [];
        if (adapter.verifyStaticRubric(node, nodeId) !== null) {
            return { valid: true, errors, warnings, lang, adapter };
        }

        const rawCode = codeText(node);

        const astRes = validateNodeAst(node, nodeRelPath, defaultLanguage);
        if (!astRes.valid) errors.push(...astRes.errors);
        warnings.push(...astRes.warnings);

        try {
            adapter.validateEditedNodeCode(node, nodeId, rawCode, {
                enforceJpl60: node.kind !== 'prelude' && node.kind !== 'epilogue' && node.kind !== 'class' && node.kind !== 'type',
            });
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (!errors.some(e => e.includes(msg))) errors.push(msg);
        }

        if (adapter.capabilities.stubs) {
            for (const entry of node.imports) {
                try {
                    adapter.normalizeStubImport(entry, nodeId);
                } catch (err) {
                    errors.push(err instanceof Error ? err.message : String(err));
                }
            }
        }

        const combinedImportCheck = [...node.imports, rawCode].filter(Boolean).join('\n');
        const checkStr = node.check?.length ? node.check.join('\n') : undefined;
        const hoisted = adapter.hoistCandidateImports(combinedImportCheck, checkStr);
        if (hoisted.forbiddenImports.length > 0) {
            errors.push(`Forbidden internal Slate import(s): ${hoisted.forbiddenImports.join(', ')}.`);
        }

        if (node.kind === 'class' && node.imports.length > 0) {
            try {
                adapter.assertSafeClassFrameImports(node.imports, nodeId);
            } catch (err) {
                errors.push(err instanceof Error ? err.message : String(err));
            }
        }

        const decoratorErrors = adapter.validateNodeDecorators(rawCode, {
            isMethod: Boolean(node.classOwner),
            extension: typeof node.extra?.extension === 'string' ? node.extra.extension : undefined,
        });
        if (decoratorErrors.length > 0) errors.push(...decoratorErrors);

        return { valid: errors.length === 0, errors, warnings, lang, adapter };
    }

    private async loadAllNodesMap(defaultLanguage: string): Promise<Map<string, SlateNode>> {
        const allNodes = new Map<string, SlateNode>();
        for (const rel of await this.findNodeFiles()) {
            const id = nodeIdForPath(rel);
            if (!id) continue;
            try {
                const hydrated = await readNodeFromDisk(this.workspaceRoot, id, defaultLanguage);
                if (!hydrated.handshakeError?.startsWith('Missing paired source file')) {
                    allNodes.set(id, hydrated.node);
                }
            } catch {
                // Skip unreadable sibling nodes; target node errors are reported directly
            }
        }
        return allNodes;
    }

    /** Tool: slate_verify_node — validate, run tests/rubric, and seal codeHash on edited node(s). */
    async toolVerifyNode(args: {
        nodeId?: string;
        nodeIds?: string[];
        write?: boolean;
        lint?: boolean;
        timeoutMs?: number;
        validateCall?: ValidateCallMode;
    }): Promise<Record<string, unknown>> {
        const rawIds: string[] = [];
        if (args.nodeId !== undefined) {
            if (typeof args.nodeId !== 'string' || !args.nodeId.trim()) {
                throw new Error('slate_verify_node "nodeId" must be a non-empty string.');
            }
            rawIds.push(args.nodeId.trim());
        }
        if (args.nodeIds !== undefined) {
            if (!Array.isArray(args.nodeIds)) {
                throw new Error('slate_verify_node "nodeIds" must be an array of strings.');
            }
            for (const entry of args.nodeIds) {
                if (typeof entry !== 'string' || !entry.trim()) {
                    throw new Error('slate_verify_node "nodeIds" entries must be non-empty strings.');
                }
                rawIds.push(entry.trim());
            }
        }
        const uniqueIds = Array.from(new Set(rawIds)).map(id => assertSafeNodeId(id));
        if (uniqueIds.length === 0) {
            throw new Error('slate_verify_node requires "nodeId" or a non-empty "nodeIds" array.');
        }

        if (args.write !== undefined && typeof args.write !== 'boolean') {
            throw new Error('slate_verify_node "write" must be a boolean.');
        }
        if (args.lint !== undefined && typeof args.lint !== 'boolean') {
            throw new Error('slate_verify_node "lint" must be a boolean.');
        }
        if (args.timeoutMs !== undefined && (typeof args.timeoutMs !== 'number' || !Number.isInteger(args.timeoutMs) || args.timeoutMs < 1)) {
            throw new Error('slate_verify_node "timeoutMs" must be a positive integer.');
        }
        if (args.validateCall !== undefined && args.validateCall !== 'strict' && args.validateCall !== 'lax' && args.validateCall !== 'off') {
            throw new Error('slate_verify_node "validateCall" must be "strict", "lax", or "off".');
        }

        const shouldWrite = args.write !== false;
        const timeoutMs = args.timeoutMs !== undefined ? Math.min(300_000, Math.max(1_000, args.timeoutMs)) : 30_000;
        const rawConfig = await this.readTextIfExists(CONFIG_PATH);
        const config = rawConfig ? parseConfig(rawConfig) : undefined;
        const defaultLanguage = config?.language ?? DEFAULT_NODE_LANGUAGE;
        const allNodes = await this.loadAllNodesMap(defaultLanguage);

        const results: Array<Record<string, unknown>> = [];
        for (const nodeId of uniqueIds) {
            const nodeRelPath = pathForNodeId(nodeId);
            this.assertSafePath(nodeRelPath, NODES_DIR);
            let diskSnapshot: Awaited<ReturnType<SlateMcpServer['snapshotNodeDiskState']>> | null = null;
            let hydrated;
            try {
                diskSnapshot = shouldWrite ? await this.snapshotNodeDiskState(nodeId) : null;
                hydrated = await readNodeFromDisk(this.workspaceRoot, nodeId, defaultLanguage);
            } catch (err) {
                const code = (err as NodeJS.ErrnoException)?.code;
                results.push({
                    nodeId,
                    ok: false,
                    state: 'failed',
                    diagnostics: [code === 'ENOENT' ? `Node "${nodeId}" does not exist under "${NODES_DIR}".` : (err instanceof Error ? err.message : String(err))],
                    written: false,
                });
                continue;
            }
            if (hydrated.handshakeError?.startsWith('Missing paired source file')) {
                results.push({
                    nodeId,
                    ok: false,
                    state: 'failed',
                    diagnostics: [hydrated.handshakeError],
                    written: false,
                });
                continue;
            }

            const node = hydrated.node;
            if (node.locked && shouldWrite) {
                results.push({
                    nodeId,
                    ok: false,
                    state: 'failed',
                    diagnostics: [`Node "${nodeId}" is locked; unlock it or pass write=false for read-only verification.`],
                    written: false,
                });
                continue;
            }

            const staticCheck = this.validateDirectNodeCandidate(node, nodeId, nodeRelPath, defaultLanguage);
            if (!staticCheck.valid) {
                results.push({
                    nodeId,
                    ok: false,
                    state: 'failed',
                    diagnostics: staticCheck.errors,
                    written: false,
                });
                continue;
            }

            const lang = staticCheck.lang;
            const nodeAdapter = staticCheck.adapter;

            const rubricRes = nodeAdapter.verifyStaticRubric(node, nodeId);
            if (rubricRes !== null) {
                if (!rubricRes.valid) {
                    results.push({
                        nodeId,
                        ok: false,
                        state: 'failed',
                        diagnostics: rubricRes.errors,
                        written: false,
                    });
                    continue;
                }
                const sealedNode: SlateNode = {
                    ...node,
                    verification: {
                        nodeId,
                        state: 'passed',
                        timestamp: Date.now(),
                        sourceHash: sourceHash(codeText(node)),
                        diagnostics: rubricRes.diagnostics,
                    },
                };
                let codeHash = computeCodeHash(codeText(sealedNode));
                if (shouldWrite) {
                    if (diskSnapshot && await this.hasNodeDiskStateChanged(nodeId, diskSnapshot)) {
                        results.push({
                            nodeId,
                            ok: false,
                            state: 'conflict',
                            diagnostics: [`Node "${nodeId}" changed on disk while verification was running; aborted write to avoid overwriting newer edits. Re-run slate_verify_node.`],
                            written: false,
                        });
                        continue;
                    }
                    const pair = await this.writeNodePaired(nodeId, sealedNode);
                    codeHash = pair.codeHash;
                    allNodes.set(nodeId, sealedNode);
                    await this.bridge?.onStubDefined?.(nodeId);
                }
                results.push({
                    nodeId,
                    ok: true,
                    state: 'passed',
                    codeHash,
                    written: shouldWrite,
                });
                continue;
            }

            const isStructural = node.kind === 'class' || node.kind === 'prelude' || node.kind === 'epilogue' || node.kind === 'type';
            const isRuntimeLanguage = nodeAdapter.capabilities.forge;
            const shouldLint = Boolean(config?.verification?.linter && args.lint !== false);
            if (isStructural || !isRuntimeLanguage) {
                if (shouldLint) {
                    allNodes.set(nodeId, node);
                    const { dependencies } = collectExpandedDependencies(nodeId, node, allNodes);
                    const lintRes = await runForgeLinter({
                        workspaceRoot: this.workspaceRoot,
                        linter: config?.verification?.linter,
                        node,
                        nodeId,
                        language: lang,
                        dependencies,
                        compileOutDir: config?.compile?.outDir,
                        projectName: config?.name,
                        allNodeIds: [...allNodes.entries()].filter(([, n]) => !n.classOwner).map(([id]) => id),
                        pythonPath: config?.pythonPath,
                        isTrusted: this.isWorkspaceTrusted(),
                        timeoutMs,
                        exec: this.options?.linterExec,
                    });
                    if (!lintRes.ok) {
                        results.push({
                            nodeId,
                            ok: false,
                            state: 'failed',
                            diagnostics: [
                                ...lintRes.errors,
                                ...lintRes.diagnostics.map(d => `[${d.code ? `${d.tool} ${d.code}` : d.tool}] ${d.line === 0 ? 'import' : `line ${d.line}`}: ${d.message}`),
                            ],
                            ...(lintRes.diagnostics.length > 0 ? { lintDiagnostics: lintRes.diagnostics } : {}),
                            written: false,
                        });
                        continue;
                    }
                }
                const sealedNode: SlateNode = {
                    ...node,
                    verification: undefined,
                };
                let codeHash = computeCodeHash(codeText(sealedNode));
                if (shouldWrite) {
                    if (diskSnapshot && await this.hasNodeDiskStateChanged(nodeId, diskSnapshot)) {
                        results.push({
                            nodeId,
                            ok: false,
                            state: 'conflict',
                            diagnostics: [`Node "${nodeId}" changed on disk while verification was running; aborted write to avoid overwriting newer edits. Re-run slate_verify_node.`],
                            written: false,
                        });
                        continue;
                    }
                    const pair = await this.writeNodePaired(nodeId, sealedNode);
                    codeHash = pair.codeHash;
                    allNodes.set(nodeId, sealedNode);
                    await this.bridge?.onStubDefined?.(nodeId);
                }
                results.push({
                    nodeId,
                    ok: true,
                    state: isStructural ? 'structural_sealed' : 'ast_only',
                    codeHash,
                    written: shouldWrite,
                });
                continue;
            }

            if (!this.isWorkspaceTrusted()) {
                results.push({
                    nodeId,
                    ok: false,
                    state: 'failed',
                    diagnostics: [`Verifying executable node "${nodeId}" requires a trusted workspace (pass --trust-workspace or trust the VS Code workspace).`],
                    written: false,
                });
                continue;
            }

            allNodes.set(nodeId, node);
            const { dependencies } = collectExpandedDependencies(nodeId, node, allNodes);

            if (shouldLint) {
                const lintRes = await runForgeLinter({
                    workspaceRoot: this.workspaceRoot,
                    linter: config?.verification?.linter,
                    node,
                    nodeId,
                    language: lang,
                    dependencies,
                    compileOutDir: config?.compile?.outDir,
                    projectName: config?.name,
                    allNodeIds: [...allNodes.entries()].filter(([, n]) => !n.classOwner).map(([id]) => id),
                    pythonPath: config?.pythonPath,
                    isTrusted: true,
                    timeoutMs,
                    exec: this.options?.linterExec,
                });
                if (!lintRes.ok) {
                    results.push({
                        nodeId,
                        ok: false,
                        state: 'failed',
                        diagnostics: [
                            ...lintRes.errors,
                            ...lintRes.diagnostics.map(d => `[${d.code ? `${d.tool} ${d.code}` : d.tool}] ${d.line === 0 ? 'import' : `line ${d.line}`}: ${d.message}`),
                        ],
                        ...(lintRes.diagnostics.length > 0 ? { lintDiagnostics: lintRes.diagnostics } : {}),
                        written: false,
                    });
                    continue;
                }
            }

            const verRes = await runNodeVerification({
                workspaceRoot: this.workspaceRoot,
                node,
                nodeId,
                dependencies,
                isTrusted: true,
                timeoutMs,
                pythonPath: config?.pythonPath,
                language: lang,
                configOutDir: config?.compile?.outDir,
                ...(args.validateCall ? { validateCall: args.validateCall } : {}),
            });

            if (verRes.state === 'untested') {
                results.push({
                    nodeId,
                    ok: false,
                    state: 'untested',
                    diagnostics: [`Node "${nodeId}" has neither structured cases nor a unit check (state="untested"); add cases/check before sealing or run slate_sync_hashes explicitly.`],
                    written: false,
                });
                continue;
            }

            if (verRes.state !== 'passed') {
                results.push({
                    nodeId,
                    ok: false,
                    state: verRes.state,
                    diagnostics: verRes.diagnostics ?? [],
                    ...(verRes.traceback ? { traceback: verRes.traceback } : {}),
                    ...(verRes.mutantDiff ? { mutantDiff: verRes.mutantDiff } : {}),
                    ...(verRes.testsPassed !== undefined ? { testsPassed: verRes.testsPassed } : {}),
                    ...(verRes.testsTotal !== undefined ? { testsTotal: verRes.testsTotal } : {}),
                    written: false,
                });
                continue;
            }

            const sealedNode: SlateNode = {
                ...node,
                verification: {
                    ...verRes,
                    sourceHash: sourceHash(codeText(node)),
                },
            };
            let codeHash = computeCodeHash(codeText(sealedNode));
            if (shouldWrite) {
                if (diskSnapshot && await this.hasNodeDiskStateChanged(nodeId, diskSnapshot)) {
                    results.push({
                        nodeId,
                        ok: false,
                        state: 'conflict',
                        diagnostics: [`Node "${nodeId}" changed on disk while verification was running; aborted write to avoid overwriting newer edits. Re-run slate_verify_node.`],
                        written: false,
                    });
                    continue;
                }
                const pair = await this.writeNodePaired(nodeId, sealedNode);
                codeHash = pair.codeHash;
                allNodes.set(nodeId, sealedNode);
                await this.bridge?.onStubDefined?.(nodeId);
            }
            results.push({
                nodeId,
                ok: true,
                state: 'passed',
                codeHash,
                ...(verRes.testsPassed !== undefined ? { testsPassed: verRes.testsPassed } : {}),
                ...(verRes.testsTotal !== undefined ? { testsTotal: verRes.testsTotal } : {}),
                written: shouldWrite,
            });
        }

        const verified = results.filter(r => r.ok === true).length;
        const failed = results.length - verified;
        return {
            ok: failed === 0,
            verified,
            failed,
            write: shouldWrite,
            results,
        };
    }

    /** Tool: slate_scratchpad (Slice 3 / #97) */
    async toolScratchpad(args: {
        mode?: 'override' | 'sandbox';
        nodeId?: string;
        sandboxName?: string;
        code?: string | string[];
        imports?: string[];
        check?: string | string[];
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
        const rawCodeLines = Array.isArray(rawCode)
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
            const content = `${rawCodeLines.join('\n')}\n`;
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
        if (args.imports !== undefined && (!Array.isArray(args.imports) || args.imports.some(i => typeof i !== 'string'))) {
            throw new Error('slate_scratchpad "imports" must be an array of strings.');
        }
        if (args.check !== undefined && typeof args.check !== 'string' && !Array.isArray(args.check)) {
            throw new Error('slate_scratchpad "check" must be a string or array of lines.');
        }

        const nodeId = assertSafeNodeId(args.nodeId);
        const nodeRelPath = pathForNodeId(nodeId);
        this.assertSafePath(nodeRelPath, NODES_DIR);
        const diskSnapshot = await this.snapshotNodeDiskState(nodeId);
        const existing = await this.readExistingNode(nodeRelPath);
        if (!existing) {
            throw new Error(`Node "${nodeId}" does not exist under "${NODES_DIR}".`);
        }
        if (existing.locked) {
            throw new Error(`Node "${nodeId}" is locked; unlock it before applying a scratchpad override.`);
        }

        const rawConfig = await this.readTextIfExists(CONFIG_PATH);
        const config = rawConfig ? parseConfig(rawConfig) : undefined;
        const defaultLanguage = config?.language ?? DEFAULT_NODE_LANGUAGE;
        const canonicalLang = tryNormalizeLanguage(existing.language ?? defaultLanguage) ?? DEFAULT_NODE_LANGUAGE;
        const { imports: extractedImports, bodyLines } = extractTopLevelImportsFromCode(
            rawCodeLines.join('\n'),
            canonicalLang,
            existing.kind,
        );
        const explicitImports = (args.imports ?? []).map(i => i.trim()).filter(Boolean);
        const adapter = getLanguageAdapter(canonicalLang);
        const rawMergedImports = Array.from(new Set([...existing.imports, ...extractedImports, ...explicitImports]));
        const mergedImports: string[] = [];
        if (adapter.capabilities.stubs) {
            for (const entry of rawMergedImports) {
                for (const norm of adapter.normalizeStubImport(entry, nodeId)) {
                    if (!mergedImports.includes(norm)) mergedImports.push(norm);
                }
            }
        } else {
            mergedImports.push(...rawMergedImports);
        }
        const nextCheck = args.check !== undefined
            ? (Array.isArray(args.check)
                ? args.check.map(l => String(l))
                : args.check.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n'))
            : existing.check;

        const provenance = buildOverrideProvenance(args.reason ?? '', Date.now());
        const nextNode: SlateNode = {
            ...existing,
            imports: mergedImports,
            code: bodyLines,
            ...(nextCheck !== undefined ? { check: nextCheck } : {}),
            verification: undefined,
            ...(args.cases !== undefined ? { cases: args.cases } : {}),
            extra: {
                ...existing.extra,
                provenance,
            },
        };

        const staticCheck = this.validateDirectNodeCandidate(nextNode, nodeId, nodeRelPath, defaultLanguage);
        if (!staticCheck.valid) {
            throw new Error(`Scratchpad override rejected by AST/JPL-60 validation: ${staticCheck.errors.join('; ')}`);
        }

        let verified = false;
        if (args.verify !== false) {
            const isStructural = nextNode.kind === 'class' || nextNode.kind === 'prelude' || nextNode.kind === 'epilogue' || nextNode.kind === 'type';
            const isRuntimeLanguage = adapter.capabilities.forge;
            const rubricRes = adapter.verifyStaticRubric(nextNode, nodeId);
            if (rubricRes !== null) {
                if (!rubricRes.valid) {
                    throw new Error(`Scratchpad override failed rubric verification: ${rubricRes.errors.join(' | ')}`);
                }
                verified = true;
                nextNode.verification = {
                    nodeId,
                    state: 'passed',
                    timestamp: Date.now(),
                    sourceHash: sourceHash(codeText(nextNode)),
                    diagnostics: rubricRes.diagnostics,
                };
            } else if (isStructural && config?.verification?.linter) {
                const allNodes = await this.loadAllNodesMap(defaultLanguage);
                allNodes.set(nodeId, nextNode);
                const { dependencies } = collectExpandedDependencies(nodeId, nextNode, allNodes);
                const lintRes = await runForgeLinter({
                    workspaceRoot: this.workspaceRoot,
                    linter: config.verification.linter,
                    node: nextNode,
                    nodeId,
                    language: canonicalLang,
                    dependencies,
                    compileOutDir: config.compile?.outDir,
                    projectName: config.name,
                    allNodeIds: [...allNodes.entries()].filter(([, n]) => !n.classOwner).map(([id]) => id),
                    pythonPath: config.pythonPath,
                    isTrusted: this.isWorkspaceTrusted(),
                    exec: this.options?.linterExec,
                });
                if (!lintRes.ok) {
                    throw new Error(`Scratchpad override failed linter (${config.verification.linter}): ${lintRes.summary ?? lintRes.errors.join(' | ')}`);
                }
            } else if (!isStructural && isRuntimeLanguage) {
                if (!this.isWorkspaceTrusted()) {
                    throw new Error('Scratchpad verification requires a trusted workspace (pass --trust-workspace or explicitly pass verify=false).');
                }
                const allNodes = await this.loadAllNodesMap(defaultLanguage);
                allNodes.set(nodeId, nextNode);
                const { dependencies } = collectExpandedDependencies(nodeId, nextNode, allNodes);
                if (config?.verification?.linter) {
                    const lintRes = await runForgeLinter({
                        workspaceRoot: this.workspaceRoot,
                        linter: config.verification.linter,
                        node: nextNode,
                        nodeId,
                        language: canonicalLang,
                        dependencies,
                        compileOutDir: config.compile?.outDir,
                        projectName: config.name,
                        allNodeIds: [...allNodes.entries()].filter(([, n]) => !n.classOwner).map(([id]) => id),
                        pythonPath: config.pythonPath,
                        isTrusted: true,
                        exec: this.options?.linterExec,
                    });
                    if (!lintRes.ok) {
                        throw new Error(`Scratchpad override failed linter (${config.verification.linter}): ${lintRes.summary ?? lintRes.errors.join(' | ')}`);
                    }
                }
                const verRes = await runNodeVerification({
                    workspaceRoot: this.workspaceRoot,
                    node: nextNode,
                    nodeId,
                    dependencies,
                    isTrusted: true,
                    pythonPath: config?.pythonPath,
                    language: canonicalLang,
                    configOutDir: config?.compile?.outDir,
                });
                if (verRes.state !== 'passed') {
                    throw new Error(
                        `Scratchpad override failed verification (${verRes.state}): ${verRes.diagnostics?.join(' | ') || 'check failed'}`,
                    );
                }
                verified = true;
                nextNode.verification = {
                    ...verRes,
                    sourceHash: sourceHash(codeText(nextNode)),
                };
            }
        }

        if (await this.hasNodeDiskStateChanged(nodeId, diskSnapshot)) {
            throw new Error(
                `Conflict: node "${nodeId}" changed on disk while scratchpad verification was running; aborted write to avoid overwriting newer edits. Re-run slate_scratchpad.`,
            );
        }
        await this.writeNodePaired(nodeId, nextNode);
        await this.bridge?.onStubDefined?.(nodeId);

        return {
            ok: true,
            mode: 'override',
            nodeId,
            provenance,
            isOverride: isScratchpadOverride(provenance.author),
            verified,
            lineCount: bodyLines.length,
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
                const safeNodePath = await this.assertSafeWorkspaceFileTarget(nodeRelPath);
                await fs.unlink(safeNodePath);
                if (rawRemoved) {
                    try {
                        const rawObj = JSON.parse(rawRemoved) as { codeFile?: unknown };
                        if (typeof rawObj.codeFile === 'string' && rawObj.codeFile) {
                            const codeRel = pairedCodeRelPath(nodeId, rawObj.codeFile);
                            const safeCodePath = await this.assertSafeWorkspaceFileTarget(codeRel);
                            await fs.unlink(safeCodePath).catch(() => {});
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

    private isTerminalForgeStatus(res: Record<string, unknown>): boolean {
        const s = typeof res.status === 'string' ? res.status.toLowerCase() : '';
        return res.done === true
            || res.active === false
            || s === 'completed'
            || s === 'partial'
            || s === 'failed'
            || s === 'cancelled'
            || s === 'done';
    }

    private emitIdleOrActiveJob(): void {
        if (this.forgeJobsInstance && this.activeForgeJobs.size > 0) {
            for (const trackedId of [...this.activeForgeJobs.keys()]) {
                try {
                    const live = this.forgeJobsInstance.status(trackedId) as unknown as Record<string, unknown>;
                    if (this.isTerminalForgeStatus(live)) {
                        this.activeForgeJobs.delete(trackedId);
                    }
                } catch {
                    this.activeForgeJobs.delete(trackedId);
                }
            }
        }
        if (this.activeForgeJobs.size > 0) {
            // Round-robin interleave nodeIds across active jobs (newest first) up to the
            // 64-node bridge cap so a large earlier job never starves later jobs' halos.
            const entries = [...this.activeForgeJobs.values()].reverse();
            const combinedNodes: string[] = [];
            const seenNodes = new Set<string>();
            const maxLen = entries.reduce((m, e) => Math.max(m, e.nodeIds.length), 0);
            for (let i = 0; i < maxLen && combinedNodes.length < 64; i++) {
                for (const info of entries) {
                    if (i < info.nodeIds.length) {
                        const nid = info.nodeIds[i];
                        if (!seenNodes.has(nid)) {
                            seenNodes.add(nid);
                            combinedNodes.push(nid);
                            if (combinedNodes.length >= 64) break;
                        }
                    }
                }
            }
            const labels = entries.map(e => e.label);
            void this.emitActivity({
                phase: 'forging',
                nodeIds: combinedNodes,
                label: labels.length === 1 ? labels[0] : `${labels.length} forge jobs running`,
                ttlMs: 30000,
            });
        } else {
            void this.emitActivity({ phase: 'idle' });
        }
    }

    /** Call a tool directly by name and arguments */
    async callTool(name: string, rawArgs: Record<string, unknown>): Promise<McpToolCallResult> {
        let reqBytes = 0;
        let startActivity: AgentActivityEvent | null = null;
        let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
        try {
            reqBytes = Buffer.byteLength(JSON.stringify(rawArgs ?? {}), 'utf8');
            const { server, args } = await this.resolveTargetServer(rawArgs);
            if (server !== this) {
                return await server.callTool(name, args);
            }
            const typedArgs = args as { dryRun?: unknown; check?: unknown; write?: unknown };
            const isReadOnlyOrExplicitMigration =
                name === 'slate_check_updates'
                || name === 'slate_llm_status'
                || name === 'slate_migrate_nodes'
                || typedArgs.dryRun === true
                || typedArgs.check === true
                || typedArgs.write === false;
            if (!isReadOnlyOrExplicitMigration) {
                await this.runSerialized(() => this.ensurePairedMigration());
            }
            reqBytes = Buffer.byteLength(JSON.stringify(args ?? {}), 'utf8');
            startActivity = this.activityForToolStart(name, args);
            if (startActivity && name === 'slate_place_notes') {
                const resolvedTargets = await this.resolveNoteActivityTargets(args, startActivity.nodeIds ?? []);
                if (resolvedTargets.length > 0) {
                    startActivity = { ...startActivity, nodeIds: resolvedTargets };
                }
            }
            if (startActivity) {
                void this.emitActivity(startActivity);
                const heartbeatPayload: AgentActivityEvent = { ...startActivity, ttlMs: 20000 };
                const heartbeatMs = this.options?.activityHeartbeatMs ?? 10_000;
                heartbeatTimer = setInterval(() => {
                    void this.emitActivity(heartbeatPayload);
                }, heartbeatMs);
                heartbeatTimer.unref?.();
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
                case 'slate_verify_node':
                    result = (args as { write?: unknown }).write === false
                        ? await this.toolVerifyNode(args as any)
                        : await this.runSerialized(() => this.toolVerifyNode(args as any));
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
                default: {
                    const unknownMsg = `Unknown tool: "${name}"`;
                    this.recordMcpUsage(name, reqBytes, Buffer.byteLength(unknownMsg, 'utf8'));
                    return {
                        content: [{ type: 'text', text: unknownMsg }],
                        isError: true,
                    };
                }
            }
            if (heartbeatTimer) {
                clearInterval(heartbeatTimer);
                heartbeatTimer = undefined;
            }
            const touchedIds = this.extractTouchedNodeIds(name, args, result);
            if (name === 'slate_forge_submit') {
                if (result.ok === true) {
                    const jobId = typeof result.jobId === 'string' && result.jobId.trim() ? result.jobId.trim() : `job-${Date.now()}`;
                    this.activeForgeJobs.delete(jobId);
                    this.activeForgeJobs.set(jobId, {
                        nodeIds: [...touchedIds],
                        label: `Job ${jobId} running`,
                    });
                    this.emitIdleOrActiveJob();
                } else {
                    this.emitIdleOrActiveJob();
                }
            } else if (name === 'slate_forge_status' || name === 'slate_forge_results') {
                const status = typeof result.status === 'string' ? result.status.toLowerCase() : '';
                const jobId = typeof result.jobId === 'string' && result.jobId.trim()
                    ? result.jobId.trim()
                    : (typeof args.jobId === 'string' && args.jobId.trim() ? args.jobId.trim() : undefined);
                const isTerminal = this.isTerminalForgeStatus(result);
                const isActive = !isTerminal && (status === 'running' || status === 'queued' || status === 'forging');
                if (isTerminal) {
                    if (jobId) this.activeForgeJobs.delete(jobId);
                    this.emitIdleOrActiveJob();
                } else if (isActive) {
                    if (jobId) {
                        const prevJob = this.activeForgeJobs.get(jobId);
                        const nextNodes = touchedIds.size > 0 ? [...touchedIds] : (prevJob?.nodeIds ?? []);
                        this.activeForgeJobs.delete(jobId);
                        this.activeForgeJobs.set(jobId, {
                            nodeIds: nextNodes,
                            label: `Job ${jobId} ${status}`,
                        });
                    }
                    this.emitIdleOrActiveJob();
                }
            } else if (name === 'slate_forge_cancel') {
                const jobId = typeof result.jobId === 'string' && result.jobId.trim()
                    ? result.jobId.trim()
                    : (typeof args.jobId === 'string' && args.jobId.trim() ? args.jobId.trim() : undefined);
                if (jobId) this.activeForgeJobs.delete(jobId);
                this.emitIdleOrActiveJob();
            } else if (startActivity) {
                this.emitIdleOrActiveJob();
            }
            if (name !== 'slate_check_updates') {
                const pending = await this.collectPendingHumanAnnotations(touchedIds);
                if (pending.items.length > 0) {
                    result = {
                        ...result,
                        _pendingAnnotations: pending.items,
                        ...(pending.overflow > 0 ? { _pendingAnnotationsOverflow: pending.overflow } : {}),
                    };
                }
            }
            const compactJson = JSON.stringify(result);
            this.recordMcpUsage(name, reqBytes, Buffer.byteLength(compactJson, 'utf8'));
            return {
                content: [{ type: 'text', text: compactJson }],
                isError: false,
            };
        } catch (error) {
            if (startActivity) {
                this.emitIdleOrActiveJob();
            }
            const errMsg = error instanceof Error ? error.message : String(error);
            this.recordMcpUsage(name, reqBytes, Buffer.byteLength(errMsg, 'utf8'));
            return {
                content: [{ type: 'text', text: errMsg }],
                isError: true,
            };
        } finally {
            if (heartbeatTimer) {
                clearInterval(heartbeatTimer);
            }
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
                        version: SLATE_TOOL_VERSION,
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
            if ((callToolName === 'slate_compile' && parsedArgs.check === true) || callToolName === 'slate_verify_node') {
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
        allowedWorkspaces,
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
