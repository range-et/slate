import * as fs from 'fs';
import * as path from 'path';
import { spawn, type ChildProcess } from 'child_process';
import { MAIN_FLOW, type CallableSignature } from './flow';
import type { SlateConfig, SlateNode } from './slate_folder';
import type { FlowExecutionSnapshot, InstanceRunObservation, ObservedValue, RunStatus, SlateFlow } from './harness_protocol';
import { normalizeCompileOutputPath } from './language_types';
import { isPathInsideBase } from './path_safety';
import { compilePython, flowTarget } from './compile/python';
import { SLATE_RUN_PY } from './compile/slate_trace';
import { resolvePythonPath } from './verification_runner';

export interface FlowRunRequest {
    workspaceRoot: string;
    flowId: string;
    documents: Map<string, SlateNode>;
    flows: Map<string, SlateFlow>;
    config: SlateConfig;
    library?: Map<string, CallableSignature>;
    pythonPath?: string;
    timeoutMs?: number;
    maxOutputBytes?: number;
    inputs?: Record<string, unknown>;
    isTrusted: boolean;
    signal?: AbortSignal;
}

export function makeValueKey(invocationPath: string[], instanceId: string, portId: string): string {
    return `${invocationPath.join('/')}::${instanceId}::${portId}`;
}

export function parseValueKey(key: string): { invocationPath: string[]; instanceId: string; portId: string } {
    const parts = key.split('::');
    return {
        invocationPath: parts[0] ? parts[0].split('/') : [],
        instanceId: parts[1] || '',
        portId: parts[2] || '',
    };
}

export async function killProcessTree(pid: number): Promise<void> {
    if (process.platform === 'win32') {
        try {
            await new Promise<void>((resolve) => {
                const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F']);
                killer.on('close', () => resolve());
                killer.on('error', () => resolve());
            });
        } catch {
            // Ignore kill errors
        }
    } else {
        try {
            process.kill(-pid, 'SIGKILL');
        } catch {
            try {
                process.kill(pid, 'SIGKILL');
            } catch {
                // Ignore kill errors
            }
        }
    }
}

interface RawTraceEvent {
    kind: 'input' | 'output' | 'error' | 'flow_output' | 'completed' | 'flow_error';
    path?: string[];
    instance?: string;
    port?: string;
    val?: ObservedValue;
    error?: string;
    time?: number;
}

export function parseTraceLog(
    traceContent: string,
    targetFlow: SlateFlow | undefined,
    flows?: ReadonlyMap<string, SlateFlow>,
): { observations: InstanceRunObservation[]; valuesByUse: Record<string, ObservedValue>; flowOutputs: Record<string, ObservedValue>; runError?: string } {
    const lines = traceContent.split('\n').filter(line => line.trim().length > 0);
    const obsMap = new Map<string, InstanceRunObservation>();
    const valuesByUse: Record<string, ObservedValue> = {};
    const flowOutputs: Record<string, ObservedValue> = {};
    let runError: string | undefined;

    const getOrCreateObs = (pathList: string[], instanceId: string): InstanceRunObservation => {
        const key = `${pathList.join('/')}::${instanceId}`;
        let obs = obsMap.get(key);
        if (!obs) {
            obs = {
                path: [...pathList],
                instanceId,
                status: 'not_executed',
                inputs: {},
                outputs: {},
            };
            obsMap.set(key, obs);
        }
        return obs;
    };

    for (const line of lines) {
        try {
            const event = JSON.parse(line) as RawTraceEvent;
            const eventPath = event.path ?? [];
            if (event.kind === 'input' && event.instance && event.port && event.val) {
                const obs = getOrCreateObs(eventPath, event.instance);
                obs.inputs[event.port] = event.val;
                if (obs.status !== 'failed') obs.status = 'executed';
                valuesByUse[makeValueKey(eventPath, event.instance, event.port)] = event.val;
            } else if (event.kind === 'output' && event.instance && event.port && event.val) {
                const obs = getOrCreateObs(eventPath, event.instance);
                obs.outputs[event.port] = event.val;
                obs.status = 'executed';
                valuesByUse[makeValueKey(eventPath, event.instance, event.port)] = event.val;
            } else if (event.kind === 'error' && event.instance) {
                const obs = getOrCreateObs(eventPath, event.instance);
                obs.status = 'failed';
                obs.error = event.error;
            } else if (event.kind === 'flow_output' && (event as any).name && (event as any).val) {
                flowOutputs[(event as any).name] = (event as any).val;
            } else if (event.kind === 'flow_error') {
                runError = event.error;
            }
        } catch {
            // Ignore malformed trace line
        }
    }

    // Ensure all instances and regions of the target flow are represented; if not observed, mark not_executed
    if (targetFlow) {
        for (const instance of targetFlow.instances) {
            const rootKey = `::${instance.id}`;
            if (!obsMap.has(rootKey)) {
                obsMap.set(rootKey, {
                    path: [],
                    instanceId: instance.id,
                    status: 'not_executed',
                    inputs: {},
                    outputs: {},
                });
            }
        }
        for (const region of targetFlow.regions ?? []) {
            const rootKey = `::${region.id}`;
            if (!obsMap.has(rootKey)) {
                obsMap.set(rootKey, {
                    path: [],
                    instanceId: region.id,
                    status: 'not_executed',
                    inputs: {},
                    outputs: {},
                });
            }
            if (region.kind === 'branch' && flows) {
                const cleanThen = region.thenFlow.startsWith('flow:') ? region.thenFlow.slice(5) : region.thenFlow;
                const thenFlow = flows.get(cleanThen) ?? flows.get(region.thenFlow);
                for (const inst of thenFlow?.instances ?? []) {
                    const key = `${region.id}/then::${inst.id}`;
                    if (!obsMap.has(key)) {
                        obsMap.set(key, {
                            path: [region.id, 'then'],
                            instanceId: inst.id,
                            status: 'not_executed',
                            inputs: {},
                            outputs: {},
                        });
                    }
                }
                if (region.elseFlow) {
                    const cleanElse = region.elseFlow.startsWith('flow:') ? region.elseFlow.slice(5) : region.elseFlow;
                    const elseFlow = flows.get(cleanElse) ?? flows.get(region.elseFlow);
                    for (const inst of elseFlow?.instances ?? []) {
                        const key = `${region.id}/else::${inst.id}`;
                        if (!obsMap.has(key)) {
                            obsMap.set(key, {
                                path: [region.id, 'else'],
                                instanceId: inst.id,
                                status: 'not_executed',
                                inputs: {},
                                outputs: {},
                            });
                        }
                    }
                }
            }
        }
    }

    return {
        observations: Array.from(obsMap.values()),
        valuesByUse,
        flowOutputs,
        runError,
    };
}

export async function runFlow(request: FlowRunRequest): Promise<FlowExecutionSnapshot> {
    const startTime = Date.now();
    const flowId = request.flowId;

    if (request.isTrusted !== true) {
        return {
            runId: '',
            flowId,
            status: 'failed',
            durationMs: 0,
            exitCode: null,
            error: 'Workspace is not trusted; code execution is disabled in untrusted workspaces.',
            observations: [],
            valuesByUse: {},
        };
    }

    const targetFlow = flowId === MAIN_FLOW || flowId === 'main'
        ? request.flows.get(MAIN_FLOW) || request.flows.get('main')
        : request.flows.get(flowId) || request.flows.get(flowId.startsWith('flows/') ? flowId.slice('flows/'.length) : flowId);

    if (!targetFlow) {
        return {
            runId: '',
            flowId,
            status: 'failed',
            durationMs: 0,
            exitCode: null,
            error: `Flow "${flowId}" not found in project.`,
            observations: [],
            valuesByUse: {},
        };
    }

    if (targetFlow.instances.length === 0 && (!targetFlow.regions || targetFlow.regions.length === 0)) {
        return {
            runId: '',
            flowId,
            status: 'completed',
            durationMs: 0,
            exitCode: 0,
            stdout: '',
            stderr: '',
            observations: [],
            valuesByUse: {},
        };
    }

    // 1. Compile graph with trace mode enabled
    const compileRes = compilePython(request.documents, request.config, request.flows, request.library ?? new Map(), { trace: true });
    const compileErrors = compileRes.diagnostics.filter(d => d.severity === 'error');
    if (compileErrors.length > 0) {
        return {
            runId: '',
            flowId,
            status: 'failed',
            durationMs: Date.now() - startTime,
            exitCode: null,
            error: `Refusing execution: graph has compile errors:\n${compileErrors.map(e => e.message).join('\n')}`,
            observations: [],
            valuesByUse: {},
        };
    }

    // 2. Prepare immutable build directory under .slate/build/<runId>/
    const runId = `run-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const buildDir = path.join(request.workspaceRoot, '.slate', 'build', runId);
    try {
        fs.mkdirSync(buildDir, { recursive: true });
    } catch (err) {
        return {
            runId,
            flowId,
            status: 'failed',
            durationMs: Date.now() - startTime,
            exitCode: null,
            error: `Failed to create build directory: ${err instanceof Error ? err.message : String(err)}`,
            observations: [],
            valuesByUse: {},
        };
    }

    // Write compiled Python files
    const resolvedBuildDir = path.resolve(buildDir);
    for (const [relPath, content] of compileRes.files) {
        const normRel = normalizeCompileOutputPath(relPath);
        const fullPath = normRel ? path.resolve(resolvedBuildDir, normRel) : '';
        if (!normRel || !isPathInsideBase(resolvedBuildDir, fullPath, false)) {
            return {
                runId,
                flowId,
                status: 'failed',
                durationMs: Date.now() - startTime,
                exitCode: null,
                error: `Refusing unsafe compiled output path "${relPath}" outside build directory.`,
                observations: [],
                valuesByUse: {},
            };
        }
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fs.writeFileSync(fullPath, content, 'utf-8');
    }

    // Write _slate_run.py entrypoint
    fs.writeFileSync(path.join(buildDir, '_slate_run.py'), SLATE_RUN_PY, 'utf-8');

    // Write inputs file if provided
    let inputsFilePath: string | undefined;
    if (request.inputs && Object.keys(request.inputs).length > 0) {
        inputsFilePath = path.join(buildDir, '_slate_inputs.json');
        fs.writeFileSync(inputsFilePath, JSON.stringify(request.inputs), 'utf-8');
    }

    const traceFilePath = path.join(buildDir, 'trace.jsonl');
    const target = flowTarget(flowId, request.config.name);
    const pythonBin = resolvePythonPath(
        request.pythonPath ?? (request.isTrusted ? request.config.pythonPath : undefined),
        request.workspaceRoot,
    );
    const timeoutMs = request.timeoutMs ?? 15000;
    const maxOutputBytes = request.maxOutputBytes ?? 1024 * 1024;

    const pythonPaths: string[] = [];
    const configuredOutDir = request.config.compile?.outDir?.trim();
    if (configuredOutDir) {
        const outDirAbs = path.resolve(request.workspaceRoot, configuredOutDir);
        if (isPathInsideBase(request.workspaceRoot, outDirAbs, false) && fs.existsSync(outDirAbs)) {
            pythonPaths.push(outDirAbs);
        }
    }
    const resolvedWorkspaceRoot = path.resolve(request.workspaceRoot);
    if (!pythonPaths.includes(resolvedWorkspaceRoot)) {
        pythonPaths.push(resolvedWorkspaceRoot);
    }
    if (process.env.PYTHONPATH) {
        pythonPaths.push(process.env.PYTHONPATH);
    }

    const env: NodeJS.ProcessEnv = {
        ...process.env,
        PYTHONPATH: pythonPaths.join(path.delimiter),
        SLATE_TARGET_MODULE: target.module,
        SLATE_TARGET_FUNCTION: target.functionName,
        SLATE_TRACE_FILE: traceFilePath,
        PYTHONUNBUFFERED: '1',
        PYTHONDONTWRITEBYTECODE: '1',
    };
    if (inputsFilePath) {
        env.SLATE_INPUTS_FILE = inputsFilePath;
    }

    let child: ChildProcess | undefined;
    let timedOut = false;
    let stopped = false;
    let timeoutTimer: NodeJS.Timeout | undefined;

    const runPromise = new Promise<{ exitCode: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        try {
            child = spawn(pythonBin, ['_slate_run.py'], {
                cwd: buildDir,
                env,
                stdio: ['ignore', 'pipe', 'pipe'],
            });
        } catch (err) {
            return reject(err);
        }

        let stdoutBuf = '';
        let stderrBuf = '';

        child.stdout?.on('data', (chunk: Buffer) => {
            if (stdoutBuf.length < maxOutputBytes) {
                stdoutBuf += chunk.toString('utf-8');
                if (stdoutBuf.length >= maxOutputBytes) {
                    stdoutBuf += '\n[Output truncated at limit]';
                }
            }
        });

        child.stderr?.on('data', (chunk: Buffer) => {
            if (stderrBuf.length < maxOutputBytes) {
                stderrBuf += chunk.toString('utf-8');
                if (stderrBuf.length >= maxOutputBytes) {
                    stderrBuf += '\n[Output truncated at limit]';
                }
            }
        });

        child.on('error', (err) => {
            reject(err);
        });

        child.on('close', (code) => {
            resolve({ exitCode: code, stdout: stdoutBuf, stderr: stderrBuf });
        });

        if (timeoutMs > 0) {
            timeoutTimer = setTimeout(() => {
                timedOut = true;
                if (child && child.pid) {
                    void killProcessTree(child.pid);
                }
            }, timeoutMs);
        }

        if (request.signal) {
            if (request.signal.aborted) {
                stopped = true;
                if (child && child.pid) {
                    void killProcessTree(child.pid);
                }
            } else {
                request.signal.addEventListener('abort', () => {
                    stopped = true;
                    if (child && child.pid) {
                        void killProcessTree(child.pid);
                    }
                }, { once: true });
            }
        }
    });

    try {
        const { exitCode, stdout, stderr } = await runPromise;
        if (timeoutTimer) clearTimeout(timeoutTimer);

        let traceContent = '';
        if (fs.existsSync(traceFilePath)) {
            traceContent = fs.readFileSync(traceFilePath, 'utf-8');
        }

        const { observations, valuesByUse, flowOutputs, runError } = parseTraceLog(traceContent, targetFlow, request.flows);
        const durationMs = Date.now() - startTime;

        let status: RunStatus = 'completed';
        let errorMsg: string | undefined;

        if (stopped) {
            status = 'stopped';
            errorMsg = 'Execution was stopped.';
        } else if (timedOut) {
            status = 'timeout';
            errorMsg = `Execution timed out after ${timeoutMs}ms.`;
        } else if (exitCode !== 0 || runError) {
            status = 'failed';
            errorMsg = runError || (stderr.trim().length > 0 ? stderr.trim() : `Process exited with code ${exitCode}.`);
        }

        return {
            runId,
            flowId,
            status,
            durationMs,
            exitCode,
            stdout,
            stderr,
            error: errorMsg,
            observations,
            valuesByUse,
            flowOutputs,
        };
    } catch (err) {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        const durationMs = Date.now() - startTime;
        return {
            runId,
            flowId,
            status: 'failed',
            durationMs,
            exitCode: null,
            error: `Failed to execute flow: ${err instanceof Error ? err.message : String(err)}`,
            observations: [],
            valuesByUse: {},
        };
    }
}
