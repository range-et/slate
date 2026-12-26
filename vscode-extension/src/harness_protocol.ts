export interface SourcePosition {
    line: number;
    character: number;
}

export interface SourceRange {
    start: SourcePosition;
    end: SourcePosition;
}

export type UnitKind =
    | 'class'
    | 'nested_class'
    | 'function'
    | 'method'
    | 'nested_function';

export interface ParsedUnit {
    id: string;
    identity: 'durable' | 'provisional';
    kind: UnitKind;
    name: string;
    qualifiedName: string;
    parentId: string | null;
    ranges: {
        name: SourceRange;
        declaration: SourceRange;
    };
    annotation: Record<string, unknown> | null;
    decorators: string[];
    async?: boolean;
    parameters?: string;
    /** Structured parameters (functions only); `positional` = positional-only. */
    params?: UnitParam[];
    returnAnnotation?: string | null;
    signature?: string;
}

export interface UnitParam {
    name: string;
    annotation: string | null;
    default: string | null;
    kind: 'positional' | 'keyword' | 'var' | 'kwvar';
}

export interface ParseModuleResult {
    path: string;
    sourceHash: `sha256:${string}`;
    valid: boolean;
    units: ParsedUnit[];
    diagnostics: Array<{
        code: string;
        message: string;
        range: SourceRange;
    }>;
}

export interface ClassFrameField {
    name: string;
    annotation: string | null;
    defaultValue: string | null;
    raw: string;
}

export interface ClassFrameMeta {
    decorators: string[];
    bases: string[];
    fields: ClassFrameField[];
    hasMethods?: boolean;
}

export interface UnitMetrics {
    loc: number;
    executableLines: number;
    cyclomatic?: number;
    maxNesting?: number;
    fieldAccesses?: string[];
    siblingCalls?: string[];
    externalTypes?: string[];
    isConstructor?: boolean;
}

export interface ClassCohesionMetrics {
    classId: string;
    methodCount: number;
    lcom4: number;
    cbo: number;
    components: string[][];
    advisory?: string;
}

export type VisibilityTier = 'core' | 'shared' | 'control' | 'periphery';

export type SemanticGraphEdgeKind = 'uses' | 'extends' | 'type' | 'flow' | 'ownership';

export interface UnitAnalytics {
    nodeId: string;
    fanIn: number;
    fanOut: number;
    blastRadius: number;
    visibility: VisibilityTier;
    inCycle: boolean;
    cycleIds: string[];
}

export interface HarnessDocument extends ParseModuleResult {
    id: string;
    version: number | null;
    stale: boolean;
    /** The node's code text (unit ranges are relative to it). */
    source?: string;
    /** Special node kind: `prelude`/`epilogue` module state, `class` frame container, or `type` TS interface/type declaration. */
    nodeKind?: 'prelude' | 'epilogue' | 'class' | 'type';
    /** Owning class frame node ID when this node represents an atomic class method. */
    classOwner?: string;
    /** Extracted class frame header, bases, decorators, and property fields when `nodeKind === 'class'`. */
    classMeta?: ClassFrameMeta;
    /** External import lines declared in the node JSON (`imports`). */
    imports?: string[];
    /** Explicit node dependencies declared in the node JSON (`uses`). */
    uses?: string[];
    /** Complexity, nesting, and member-access metrics computed by the language adapter (#72). */
    metrics?: UnitMetrics;
    /** Derived graph topology metrics and visibility tier (#71). */
    analytics?: UnitAnalytics;
    /** Class cohesion/coupling metrics (LCOM4 / CBO) when `nodeKind === 'class'` (#72). */
    classCohesion?: ClassCohesionMetrics;
    /** Per-node verification status badge (S-513). */
    verification?: NodeVerificationResult;
    /** Derived usage info across instances and dependencies (S-502). */
    usage?: NodeUsageInfo;
    /** Structured cases on this node (S-602). */
    cases?: TestCase[];
    /** Guardrails report covering node cases and all affected flow cases (S-602). */
    guardrails?: NodeGuardrailsReport;
}

export interface TestCase {
    id: string;
    description?: string;
    inputs: Record<string, unknown>;
    expected?: unknown;
    error?: string;
    status?: 'passed' | 'failed' | 'untested';
    actual?: unknown;
    failureReason?: string;
}

export interface FlowGuardrailSummary {
    flowId: string;
    flowName: string;
    totalCases: number;
    passedCases: number;
    failedCases: number;
    failures: Array<{
        caseId?: string;
        description?: string;
        error: string;
    }>;
}

export interface NodeGuardrailsReport {
    nodeId: string;
    passed: boolean;
    timestamp: number;
    nodeCases: {
        total: number;
        passed: number;
        failed: number;
        failures: string[];
    };
    affectedFlows: FlowGuardrailSummary[];
}

export interface NodeUsageSite {
    kind: 'flow_instance' | 'root_instance' | 'code_dependency';
    flowId?: string;
    instanceId?: string;
    nodeId?: string;
    label: string;
}

export interface NodeUsageInfo {
    nodeId: string;
    totalUses: number;
    instanceCount: number;
    dependencyCount: number;
    contextCount: number;
    callSites: NodeUsageSite[];
    contextUsers: string[];
}

export type VerificationState = 'untested' | 'running' | 'passed' | 'failed' | 'mutant_survived' | 'stale';

export interface NodeVerificationResult {
    nodeId: string;
    state: VerificationState;
    timestamp: number;
    sourceHash: string;
    pydanticValid?: boolean;
    testsPassed?: number;
    testsTotal?: number;
    survivingMutants?: number;
    totalMutants?: number;
    diagnostics?: string[];
    traceback?: string;
    mutantDiff?: string;
    retryCount?: number;
}

export type Point = { x: number; y: number };

export type RunStatus = 'idle' | 'running' | 'completed' | 'failed' | 'stopped' | 'timeout';

export interface ObservedValue {
    type: string;
    repr: string;
    json: unknown;
}

export interface InstanceRunObservation {
    path: string[];
    instanceId: string;
    status: 'executed' | 'failed' | 'not_executed';
    inputs: Record<string, ObservedValue>;
    outputs: Record<string, ObservedValue>;
    error?: string;
}

export interface FlowExecutionSnapshot {
    runId: string;
    flowId: string;
    status: RunStatus;
    durationMs?: number;
    exitCode?: number | null;
    error?: string;
    stdout?: string;
    stderr?: string;
    observations: InstanceRunObservation[];
    valuesByUse: Record<string, ObservedValue>;
    flowOutputs?: Record<string, ObservedValue>;
}

export interface LiveModeState {
    enabled: boolean;
    consented: boolean;
    flowId: string;
}

export interface HarnessSnapshot {
    revision: number;
    projectName: string;
    documents: HarnessDocument[];
    notes?: BoardNote[];
    contextEdges?: HarnessGraphEdge[];
    /** Root (Compose) canvas positions by canvas id. */
    layout?: Record<string, Point>;
    /** Map view positions by node id. */
    mapPositions?: Record<string, Point>;
    /** Flow canvas positions: flow id → instance id (or `__input`/`__output`) → point. */
    flowPositions?: Record<string, Record<string, Point>>;
    refs?: CanvasRef[];
    placeholders?: Placeholder[];
    flows?: HarnessFlow[];
    library?: LibraryDocument[];
    /** Per-node verification status map (S-513). */
    verifications?: Record<string, NodeVerificationResult>;
    /** Derived usage index for node definitions (S-502). */
    usages?: Record<string, NodeUsageInfo>;
    /** Class cohesion & coupling metrics keyed by class frame node ID (#72). */
    classCohesion?: Record<string, ClassCohesionMetrics>;
    /** Active or latest flow execution snapshot (S-600). */
    execution?: FlowExecutionSnapshot;
    /** Guardrails reports by node id (S-602). */
    guardrails?: Record<string, NodeGuardrailsReport>;
    /** Live mode status (S-603). */
    liveMode?: LiveModeState;
}

/** A canvas alias of a node, flow, or library unit (stored in layout.json). */
export interface CanvasRef {
    id: string;
    target: string;
}

/** A name-only stand-in for a node that may not exist yet (stored in layout.json). */
export interface Placeholder {
    id: string;
    name: string;
    signature?: string;
}

export interface FlowPort {
    name: string;
    annotation: string | null;
}

export type FlowRegionKind = 'branch' | 'foreach' | 'repeat';

export interface BaseFlowRegion {
    id: string;
    label?: string;
}

export interface FlowBranchRegion extends BaseFlowRegion {
    kind: 'branch';
    conditionPort?: string;
    thenFlow: string;
    elseFlow?: string;
}

export interface FlowForeachRegion extends BaseFlowRegion {
    kind: 'foreach';
    bodyFlow: string;
    collectionPort?: string;
    itemPort?: string;
    indexPort?: string;
    maxIterations?: number;
}

export interface FlowRepeatRegion extends BaseFlowRegion {
    kind: 'repeat';
    bodyFlow: string;
    maxIterations: number;
    statePorts?: string[];
    conditionPort?: string;
}

export type FlowRegion = FlowBranchRegion | FlowForeachRegion | FlowRepeatRegion;

/** An instance calls a node, flow, or library unit (`node`), is a literal value (`kind: 'value'`), or is a pinned viewer (`kind: 'viewer'`). */
export interface FlowInstance {
    id: string;
    node?: string;
    kind?: 'value' | 'viewer';
    value?: unknown;
    pinned?: boolean;
}

/** Endpoints: `<instance>.out`, `<instance>.out:<name>`, `<instance>.in:<param>`, `input:<name>`, `output:<name>`. */
export interface FlowWire {
    from: string;
    to: string;
}

export interface SlateFlow {
    name: string;
    inputs: FlowPort[];
    outputs: FlowPort[];
    instances: FlowInstance[];
    wires: FlowWire[];
    regions?: FlowRegion[];
    cases?: TestCase[];
    /** Emit as an async function (`async def` / `export async function`). */
    async?: boolean;
    /** Unknown keys, preserved on write. */
    extra: Record<string, unknown>;
}

export interface HarnessFlow {
    /** Path under slate/flows without `.json`; `main` is the root canvas. */
    id: string;
    flow: SlateFlow | null;
    problem?: string;
}

/** Read-only library code from slate.json `library`; top-level unit ids are `lib:<path>:<qualifiedName>`. */
export interface LibraryDocument {
    path: string;
    units: ParsedUnit[];
    problem?: string;
}

export type NoteMode = 'board' | 'overlay';
export type NoteAuthor = 'human' | 'agent';
export type NoteStatus = 'open' | 'addressed' | 'resolved';
export type NoteTag = 'fix' | 'change' | 'question' | 'keep' | 'split';

export interface NoteReply {
    id: string;
    author: NoteAuthor;
    body: string;
    createdAt: string;
}

export interface BoardNote {
    id: string;
    title: string;
    body: string;
    attachedTo: string | null;
    /** 'overlay' pins the annotation directly on top of the attached node; omitted/'board' renders as a board card. */
    mode?: NoteMode;
    author?: NoteAuthor;
    status?: NoteStatus;
    tag?: NoteTag;
    replies?: NoteReply[];
    createdAt?: string;
    updatedAt?: string;
}

export type AgentActivityPhase = 'stubbing' | 'forging' | 'wiring' | 'verifying' | 'compiling' | 'noting' | 'idle';

export interface AgentActivityEvent {
    nodeIds?: string[];
    flowId?: string;
    phase: AgentActivityPhase;
    label?: string;
    ttlMs?: number;
    timestamp?: number;
}

export interface McpToolUsageRow {
    tool: string;
    calls: number;
    requestTokensEst: number;
    responseTokensEst: number;
}

export interface McpUsageSnapshot {
    calls: number;
    requestTokensEst: number;
    responseTokensEst: number;
    totalTokensEst: number;
    schemaTokensEst: number;
    byTool: McpToolUsageRow[];
}

export interface HarnessGraphEdge {
    sourceId: string;
    targetId: string;
    kind: 'context' | 'inferred';
}

export interface SourceProposal {
    baseSourceHash: `sha256:${string}`;
    proposedSourceHash: `sha256:${string}`;
    edits: Array<{ range: SourceRange; newText: string }>;
    proposedSource: string;
    parsed: ParseModuleResult;
}

// Webview-facing messages and views (shared with src/harness via types.ts).

export interface HarnessSearchResult {
    unitId: string;
    path: string;
    qualifiedName: string;
    signature: string | null;
    snippet: string;
    reason: 'exact name' | 'name' | 'signature' | 'annotation' | 'source' | 'path';
    score: number;
}

export interface PacketPreview {
    items: Array<{
        id: string;
        path: string;
        qualifiedName: string;
        role: 'target' | 'required-context';
        sourceHash: string;
        characters: number;
    }>;
    estimatedInputTokens: number;
    inputBudgetTokens: number;
    outputBudgetTokens: number;
    omittedNeighbors?: string[];
    occurrence?: { flowId: string; instanceId: string };
    prompt?: string;
    neighbors?: Array<{
        id: string;
        qualifiedName: string;
        signature: string;
        intent?: string;
        contract?: string;
    }>;
    casesCount?: number;
}

export interface LlamaHealthStatus {
    ok: boolean;
    endpoint: string;
    model: string;
    statusText: string;
    models?: string[];
    provider?: string;
    apiKeyEnv?: string;
    concurrency?: number;
}

export interface BatchForgeStatus {
    running: boolean;
    concurrency?: number;
    forgedCount?: number;
    failedCount?: number;
    skippedCount?: number;
    total?: number;
    message?: string;
}

/** Which Slate operation spent the tokens (#84). */
export type UsageOperation = 'forge' | 'generate' | 'revision' | 'describe' | 'review';

/** How a single LLM request ended, as seen by the transport (#84). */
export type UsageOutcome = 'ok' | 'truncated' | 'error' | 'cancelled';

/** One LLM request recorded in the per-project ledger `.slate/usage/ledger.jsonl` (#84). */
export interface UsageRecord {
    /** ISO-8601 timestamp of request completion. */
    ts: string;
    operation: UsageOperation;
    provider: string;
    model: string;
    /** Endpoint host only (never a full URL, path, query or credential). */
    host: string;
    nodeId?: string;
    /** 1-based attempt number within a forge/revision loop. */
    attempt?: number;
    promptTokens: number;
    completionTokens: number;
    cachedTokens?: number;
    /** Provider-reported cost in USD (OpenRouter), when available. */
    cost?: number;
    /** Worker pool ID that handled the request, when dispatched via ForgeWorkerPool (#80). */
    workerId?: string;
    durationMs: number;
    outcome: UsageOutcome;
    /** True when token counts are a chars/4 estimate because the server reported no usage. */
    estimated: boolean;
}

export interface UsageTotals {
    requests: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    cost: number;
    /** Tokens spent on requests whose outcome was not `ok`. */
    wastedTokens: number;
    /** Requests whose counts were estimated rather than server-reported. */
    estimatedRequests: number;
}

export interface UsageBreakdownRow extends UsageTotals {
    key: string;
}

/** Aggregated per-project token usage shown in the harness Usage panel (#84). */
export interface UsageSummary {
    session: UsageTotals;
    today: UsageTotals;
    allTime: UsageTotals;
    byModel: UsageBreakdownRow[];
    byOperation: UsageBreakdownRow[];
    /** Top nodes by total tokens (bounded). */
    byNode: UsageBreakdownRow[];
    /** Most recent records, newest first (bounded). */
    recent: UsageRecord[];
    /** Malformed ledger lines skipped while reading. */
    skippedLines: number;
    /** Set when the ledger could not be read (e.g. unsafe symlinked `.slate`). */
    error?: string;
}

export interface HarnessProposal {
    id: string;
    unitId: string;
    path: string;
    candidate: string;
    implementation?: string;
    check?: string;
    checks: string[];
    staleMessage?: string;
    retryCount?: number;
    maxRevisions?: number;
    guardrailsReport?: NodeGuardrailsReport;
}

export type HostMessage =
    | { type: 'snapshot'; snapshot: HarnessSnapshot }
    | { type: 'selectUnit'; unitId: string | null }
    | { type: 'focus'; target?: string; region?: { x: number; y: number; width?: number; height?: number }; zoom?: number; duration?: number }
    | { type: 'commandResult'; ok: boolean; message: string; requestId?: string }
    | { type: 'searchResults'; query: string; results: HarnessSearchResult[]; stale: boolean }
    | { type: 'packetPreview'; unitId: string; packet?: PacketPreview; error?: string }
    | { type: 'generationStarted'; unitId: string; message: string }
    | { type: 'generationProgress'; unitId: string; receivedCharacters: number }
    | { type: 'generationFailed'; unitId: string; message: string }
    | { type: 'proposalReady'; proposal: HarnessProposal }
    | { type: 'proposalStale'; proposalId: string; message: string }
    | { type: 'proposalAccepted'; unitId: string }
    | { type: 'describeState'; running: boolean }
    | { type: 'verificationStatus'; result: NodeVerificationResult }
    | { type: 'verificationBatch'; results: Record<string, NodeVerificationResult> }
    | { type: 'executionStatus'; execution: FlowExecutionSnapshot }
    | { type: 'guardrailsStatus'; report: NodeGuardrailsReport }
    | { type: 'liveModeStatus'; liveMode: LiveModeState }
    | { type: 'llamaHealth'; status: LlamaHealthStatus }
    | { type: 'batchForgeState'; state: BatchForgeStatus }
    | { type: 'usageSummary'; summary: UsageSummary }
    | { type: 'agentActivity'; activity: AgentActivityEvent }
    | { type: 'candidateVerification'; proposalId: string; passed: boolean; details?: string; report?: NodeGuardrailsReport };
