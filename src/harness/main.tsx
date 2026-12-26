import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
    Background,
    BackgroundVariant,
    ControlButton,
    PanOnScrollMode,
    Controls,
    Edge,
    Handle,
    Node,
    NodeProps,
    Position,
    ReactFlow,
    ReactFlowInstance,
    useInternalNode,
    useNodesState,
    useReactFlow,
    ViewportPortal,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { basicSetup, EditorView } from 'codemirror';
import { python } from '@codemirror/lang-python';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags } from '@lezer/highlight';

import { demoSnapshot } from './demo';
import {
    annotationTargetForNode,
    buildGraph,
    callables,
    createActivityExpiryController,
    fitCanvasWithOverlays,
    revealSpans,
    formatOpenNotesPrompt,
    isAnnotatableNodeKind,
    isNodeActiveForActivity,
    isOpenHumanNote,
    mergeScopePositions,
    nodeIdOf,
    resolveFocusTarget,
    ROOT_SCOPE,
    savedPositionIds,
    typeColor,
    typesMismatch,
    type CanvasScope,
    type SlateEdgeData,
    type SlateNodeData,
} from './graph';
import { initialOverlayState, nextOverlayVisibility, overlayReducer, type OverlayVisibility } from './overlay_state';
import { computeAutoArrange, unsavedTopLevelPositions } from './auto_layout';
import { buildNodeHealthReport, diffNodeCode } from './health';
import {
    buildClassDiagramModel,
    buildNodeAiContextMarkdown,
    renderClassDiagramMermaid,
    renderClassDiagramSvg,
} from '../../vscode-extension/src/diagram_export';
import { compileValueToPython, inferValueType, inputPorts, outputPorts, parseValueLiteral, type Port } from '../../vscode-extension/src/flow';
import { buildOpenRouterConfig, clampForgeConcurrency, formatConcurrencyBadge } from '../../vscode-extension/src/forge_concurrency';
import { rankPalette, type Rankable } from './palette';
import type { AgentActivityEvent, BatchForgeStatus, BoardNote, HarnessDocument, HarnessProposal, HarnessSearchResult, HarnessSnapshot, HarnessUnit, HostMessage, LlamaHealthStatus, NodeGuardrailsReport, NodeVerificationResult, NoteStatus, NoteTag, PacketPreview, TestCase, UsageSummary } from './types';
import { UsageChip, UsagePanel } from './usage_panel';
import './styles.css';

interface VsCodeApi {
    postMessage(message: unknown): void;
}

declare global {
    interface Window {
        acquireVsCodeApi?: () => VsCodeApi;
    }
}

const vscode = typeof window.acquireVsCodeApi === 'function'
    ? window.acquireVsCodeApi()
    : null;

function InlineIntent({ unitId, intent }: { unitId: string; intent: string }) {
    const [editing, setEditing] = useState(false);
    const [draft, setDraft] = useState(intent);
    useEffect(() => { if (!editing) setDraft(intent); }, [intent, editing]);
    const save = () => {
        setEditing(false);
        if (draft.trim() !== intent.trim()) {
            vscode?.postMessage({ type: 'action', action: { kind: 'setAnnotationField', target: unitId, field: 'intent', text: draft } });
        }
    };
    if (editing) {
        return <textarea
            className="slate-node__intent-edit nodrag nopan nowheel"
            aria-label="Edit intent"
            autoFocus
            value={draft}
            onChange={event => setDraft(event.target.value)}
            onBlur={save}
            onDoubleClick={event => event.stopPropagation()}
            onKeyDown={event => {
                event.stopPropagation();
                if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); save(); }
                if (event.key === 'Escape') { setDraft(intent); setEditing(false); }
            }}
        />;
    }
    return <p
        className={`slate-node__intent nodrag ${intent ? '' : 'is-empty'}`}
        title="Click to edit intent"
        onClick={() => setEditing(true)}
        onDoubleClick={event => event.stopPropagation()}
    >{intent || 'add intent…'}</p>;
}

/** The flow the canvas shows (null = root), for node-local edits such as value literals. */
const ScopeContext = React.createContext<string | null>(null);

const OVERLAY_TAGS: readonly NoteTag[] = ['fix', 'change', 'question', 'keep', 'split'];

interface OverlayContextValue {
    scopeKey: string;
    annotateMode: boolean;
    overlayVisibility: OverlayVisibility;
    composerNodeId: string | null;
    openThreadNodeId: string | null;
    collapsedNodeIds: ReadonlySet<string>;
    activeActivity: AgentActivityEvent | null;
    openComposer(nodeId: string): void;
    cancelComposer(): void;
    activateThread(nodeId: string): void;
    toggleThread(nodeId: string): void;
    createOverlayNote(nodeId: string, targetId: string, body: string, tag?: NoteTag): void;
    replyToNote(noteId: string, body: string): void;
    setNoteStatus(noteId: string, status: NoteStatus): void;
    deleteNote(noteId: string): void;
}

const OverlayContext = React.createContext<OverlayContextValue | null>(null);

function NodeAnnotationOverlay({
    resetKey,
    nodeId,
    targetId,
    annotations,
    composerOpen,
    threadExpanded,
    isActiveThread,
    ownerSelected,
    placement,
    overlayVisibility,
    onOpenComposer,
    onCancelComposer,
    onActivateThread,
    onToggleThread,
    onCreate,
    onReply,
    onSetStatus,
    onDelete,
}: {
    resetKey: string;
    nodeId: string;
    targetId: string;
    annotations: readonly BoardNote[];
    composerOpen: boolean;
    threadExpanded: boolean;
    isActiveThread: boolean;
    ownerSelected: boolean;
    /** The owner card's absolute flow-space box; the thread renders just below it. */
    placement: { x: number; y: number; width: number; height: number };
    overlayVisibility: OverlayVisibility;
    onOpenComposer(): void;
    onCancelComposer(): void;
    onActivateThread(): void;
    onToggleThread(): void;
    onCreate(body: string, tag?: NoteTag): void;
    onReply(noteId: string, body: string): void;
    onSetStatus(noteId: string, status: NoteStatus): void;
    onDelete(noteId: string): void;
}) {
    const [draft, setDraft] = useState('');
    const [tag, setTag] = useState<NoteTag | undefined>(undefined);
    const [replyingId, setReplyingId] = useState<string | null>(null);
    const [replyDraft, setReplyDraft] = useState('');
    const badgeRef = useRef<HTMLButtonElement>(null);
    const addRef = useRef<HTMLButtonElement>(null);
    const pinBarRef = useRef<HTMLDivElement>(null);
    const threadRef = useRef<HTMLDivElement | null>(null);
    // The thread lives in the viewport portal, outside the card's tab order, so a keyboard-opened
    // thread takes focus itself; Escape hands focus back to the badge.
    const focusThreadOnOpen = useRef(false);
    const { getViewport, setViewport } = useReactFlow();
    /**
     * Focus an overlay control without browser scrolling (React Flow's wrapper undoes it anyway), scroll its
     * thread's own scroll area to show `shown` (the control itself by default; later elements win when they
     * do not all fit), then pan the canvas just enough to show them.
     */
    const focusAndReveal = useCallback((el: HTMLElement, shown: readonly HTMLElement[] = [el]) => {
        const pane = el.closest('.react-flow')!; // threads (via ViewportPortal) and badges render inside it
        el.focus({ preventScroll: true });
        // Looked up from the DOM: during a commit the thread's ref can still be detached when a child mounts.
        const thread = el.parentElement?.closest<HTMLElement>('.slate-node__overlay');
        if (thread) {
            const t = thread.getBoundingClientRect();
            const spans = shown.map(s => s.getBoundingClientRect()).map(r => [r.top, r.bottom] as const);
            // Screen pixels carry the canvas zoom; scrollTop is in the thread's own unzoomed pixels.
            thread.scrollTop += revealSpans(spans, t.top, t.bottom) * thread.offsetHeight / t.height;
        }
        const margin = 12;
        const rects = shown.map(s => s.getBoundingClientRect());
        const p = pane.getBoundingClientRect();
        const dx = revealSpans(rects.map(r => [r.left, r.right] as const), p.left + margin, p.right - margin);
        const dy = revealSpans(rects.map(r => [r.top, r.bottom] as const), p.top + margin, p.bottom - margin);
        if (dx === 0 && dy === 0) return;
        const viewport = getViewport();
        void setViewport({ ...viewport, x: viewport.x - dx, y: viewport.y - dy });
    }, [getViewport, setViewport]);
    // Inputs that open with the editor or a reply take focus once, revealing the whole editor (tag chips
    // included) as far as it fits and always their own row (textbox and button).
    const focusOnMount = useCallback((el: HTMLInputElement | null) => {
        if (!el) return;
        const row = el.closest<HTMLElement>('.slate-node__overlay-input-row')!;
        const composer = row.closest<HTMLElement>('.slate-node__overlay-composer');
        focusAndReveal(el, composer ? [composer, row] : [row]);
    }, [focusAndReveal]);
    // While focus is inside this card's badge bar or thread, a control that unmounts under it (pinning,
    // cancelling, closing a reply, the O cycle, a deleted note) hands focus to the thread if it is still open,
    // else the badge, else "+ Note" (focusable even while faded out on an unselected card), instead of dropping
    // it on the page body. All three stay overlay controls, so canvas shortcuts stay off.
    const focusInside = useRef(false);
    const trackFocus = {
        onFocus: () => { focusInside.current = true; },
        onBlur: (e: React.FocusEvent) => {
            const next = e.relatedTarget as HTMLElement | null;
            // Focus moved elsewhere, or the user clicked away from a control that is still in the page.
            if (next ? !(threadRef.current?.contains(next) || pinBarRef.current?.contains(next)) : e.target.isConnected) {
                focusInside.current = false;
            }
        },
    };
    useEffect(() => {
        if (!focusInside.current || (document.activeElement && document.activeElement !== document.body)) return;
        focusAndReveal(threadRef.current ?? badgeRef.current ?? addRef.current!);
    });

    useEffect(() => {
        setDraft('');
        setTag(undefined);
        setReplyingId(null);
        setReplyDraft('');
    }, [resetKey]);

    useEffect(() => {
        if (!composerOpen) {
            setDraft('');
            setTag(undefined);
        }
    }, [composerOpen]);

    const openCount = annotations.filter(a => (a.status ?? 'open') === 'open').length;
    const addressedCount = annotations.filter(a => a.status === 'addressed').length;
    const badgeVariant = openCount > 0 ? 'open' : addressedCount > 0 ? 'addressed' : 'resolved';
    const showBody = composerOpen || (overlayVisibility !== 'hidden' && annotations.length > 0 && threadExpanded);

    const submitNew = () => {
        const text = draft.trim();
        if (!text) return;
        onCreate(text, tag); // closes the editor
        setDraft('');
        setTag(undefined);
    };

    const cancelComposer = () => {
        setDraft('');
        setTag(undefined);
        onCancelComposer();
    };

    const submitReply = (noteId: string) => {
        const text = replyDraft.trim();
        if (!text) return;
        onReply(noteId, text);
        setReplyDraft('');
        setReplyingId(null);
    };

    return (
        <>
            <div
                ref={pinBarRef}
                className="slate-node__pin-bar nodrag nopan nokey"
                onClick={e => e.stopPropagation()}
                onDoubleClick={e => e.stopPropagation()}
                {...trackFocus}
            >
                {annotations.length > 0 && overlayVisibility !== 'hidden' && (
                    <button
                        type="button"
                        className={`slate-node__pin-btn slate-node__pin-btn--${badgeVariant}`}
                        data-testid={`node-annotation-badge-${nodeId}`}
                        title={`${annotations.length} overlay note(s) (${openCount} open) — click to toggle`}
                        aria-label={`${annotations.length} ${annotations.length === 1 ? 'note' : 'notes'} on ${targetId} (${openCount} open)`}
                        aria-expanded={showBody}
                        ref={badgeRef}
                        onClick={e => {
                            focusThreadOnOpen.current = e.detail === 0 && !showBody;
                            onToggleThread();
                        }}
                    >
                        ✎ {annotations.length}
                    </button>
                )}
                <button
                    type="button"
                    className="slate-node__pin-add"
                    data-testid={`node-annotate-btn-${nodeId}`}
                    title="Attach overlay note (C)"
                    aria-label={`Annotate ${targetId}`}
                    ref={addRef}
                    onClick={onOpenComposer}
                >
                    + Note
                </button>
            </div>
            {showBody && (
                // Threads render in React Flow's viewport portal layer, outside every `.react-flow__node`,
                // so they stack against cards by their own tier (passive 50 < selected card 1000 < active
                // thread 1100 < open editor 1200) without raising the owner card above its neighbours or
                // a class frame above its own child methods. `nokey` stops React Flow's node wrapper (still the
                // React parent) from treating Enter/Space/Escape inside the thread as select/unselect the card.
                <ViewportPortal>
                    <div
                        ref={el => {
                            threadRef.current = el;
                            if (el && focusThreadOnOpen.current) {
                                focusThreadOnOpen.current = false;
                                focusAndReveal(el);
                            }
                        }}
                        tabIndex={-1}
                        role="group"
                        aria-label={`Annotations on ${targetId}`}
                        className={`slate-node__overlay slate-node__overlay--${badgeVariant} ${composerOpen ? 'slate-node__overlay--composing' : isActiveThread || ownerSelected ? 'slate-node__overlay--active' : ''} nodrag nopan nowheel nokey`}
                        data-testid={`node-annotation-overlay-${nodeId}`}
                        style={{ transform: `translate(${placement.x - 1}px, ${placement.y + placement.height + 6}px)`, width: placement.width + 2 }}
                        onMouseDown={e => { e.stopPropagation(); onActivateThread(); }}
                        onClick={e => e.stopPropagation()}
                        onDoubleClick={e => e.stopPropagation()}
                        // Right-click in a thread keeps the browser's text menu instead of the card's menu.
                        onContextMenu={e => e.stopPropagation()}
                        {...trackFocus}
                        onKeyDown={e => {
                            if (e.key !== 'Escape') return;
                            if (composerOpen) {
                                e.preventDefault();
                                e.stopPropagation();
                                cancelComposer();
                                return;
                            }
                            // Hand focus back to the badge, and let Escape reach the canvas so it still closes
                            // another card's open editor or exits Annotate mode.
                            focusAndReveal(badgeRef.current!); // a thread without an editor always has its badge
                        }}
                    >
                        {annotations.map(note => {
                            const status: NoteStatus = note.status ?? 'open';
                            const isResolved = status === 'resolved';
                            return (
                                <div key={note.id} className={`slate-node__overlay-item ${isResolved ? 'is-resolved' : ''}`} data-testid={`overlay-note-${note.id}`}>
                                    <div className="slate-node__overlay-head">
                                        <span className="slate-node__overlay-meta">
                                            {note.tag && <span className="slate-node__overlay-tag">{note.tag}</span>}
                                            <span className={`slate-node__overlay-status slate-node__overlay-status--${status}`}>
                                                {status === 'open' ? 'OPEN' : status === 'addressed' ? 'REPLIED' : 'RESOLVED'}
                                            </span>
                                        </span>
                                        <span className="slate-node__overlay-actions">
                                            <button
                                                type="button"
                                                title="Reply"
                                                aria-label="Reply to annotation"
                                                onClick={() => { setReplyingId(cur => cur === note.id ? null : note.id); setReplyDraft(''); }}
                                            >
                                                ↩
                                            </button>
                                            <button
                                                type="button"
                                                title={isResolved ? 'Reopen annotation' : 'Mark resolved'}
                                                aria-label={isResolved ? 'Reopen annotation' : 'Resolve annotation'}
                                                onClick={() => onSetStatus(note.id, isResolved ? 'open' : 'resolved')}
                                            >
                                                {isResolved ? '↺' : '✓'}
                                            </button>
                                            <button
                                                type="button"
                                                title="Delete annotation"
                                                aria-label="Delete annotation"
                                                onClick={() => onDelete(note.id)}
                                            >
                                                ×
                                            </button>
                                        </span>
                                    </div>
                                    <p className="slate-node__overlay-body">{note.body || note.title}</p>
                                    {note.replies && note.replies.length > 0 && (
                                        <div className="slate-node__overlay-replies">
                                            {note.replies.map(reply => (
                                                <div key={reply.id} className={`slate-node__overlay-reply slate-node__overlay-reply--${reply.author}`}>
                                                    <strong>{reply.author === 'agent' ? 'Agent' : 'You'}</strong>
                                                    {reply.body}
                                                </div>
                                            ))}
                                        </div>
                                    )}
                                    {replyingId === note.id && (
                                        <div className="slate-node__overlay-input-row">
                                            <input
                                                type="text"
                                                className="slate-node__overlay-input"
                                                aria-label="Reply to annotation"
                                                placeholder="Reply to thread…"
                                                ref={focusOnMount}
                                                value={replyDraft}
                                                onChange={e => setReplyDraft(e.target.value)}
                                                onKeyDown={e => {
                                                    e.stopPropagation();
                                                    if (e.key === 'Enter') { e.preventDefault(); submitReply(note.id); }
                                                    if (e.key === 'Escape') { e.preventDefault(); setReplyingId(null); }
                                                }}
                                            />
                                            <button type="button" className="slate-node__overlay-submit" onClick={() => submitReply(note.id)}>Send</button>
                                        </div>
                                    )}
                                </div>
                            );
                        })}
                        {composerOpen && (
                            <div className="slate-node__overlay-composer" data-testid={`node-annotation-composer-${nodeId}`}>
                                <div className="slate-node__overlay-tags" role="group" aria-label="Annotation tag">
                                    {OVERLAY_TAGS.map(t => (
                                        <button
                                            key={t}
                                            type="button"
                                            className={`slate-node__overlay-tagchip ${tag === t ? 'is-active' : ''}`}
                                            aria-pressed={tag === t}
                                            onClick={() => setTag(cur => cur === t ? undefined : t)}
                                        >
                                            {t}
                                        </button>
                                    ))}
                                </div>
                                <div className="slate-node__overlay-input-row">
                                    <input
                                        type="text"
                                        className="slate-node__overlay-input"
                                        data-testid="node-annotation-input"
                                        aria-label={`Overlay note for ${targetId}`}
                                        placeholder="Leave a note for the agent… (Enter)"
                                        ref={focusOnMount}
                                        value={draft}
                                        onChange={e => setDraft(e.target.value)}
                                        onKeyDown={e => {
                                            e.stopPropagation();
                                            if (e.key === 'Enter') { e.preventDefault(); submitNew(); }
                                            if (e.key === 'Escape') { e.preventDefault(); cancelComposer(); }
                                        }}
                                    />
                                    <button type="button" className="slate-node__overlay-submit" data-testid="node-annotation-submit" onClick={submitNew}>Pin</button>
                                    <button type="button" className="slate-node__overlay-cancel" onClick={cancelComposer}>Esc</button>
                                </div>
                            </div>
                        )}
                    </div>
                </ViewportPortal>
            )}
        </>
    );
}

function PortRows({ inputs = [], outputs = [] }: { inputs?: Port[]; outputs?: Port[] }) {
    if (!inputs.length && !outputs.length) return null;
    const row = (port: Port, side: 'in' | 'out') => <div key={`${side}:${port.id}`} className={`slate-port slate-port--${side} ${port.name === '+' ? 'slate-port--add' : ''}`}>
        <Handle
            type={side === 'in' ? 'target' : 'source'}
            position={side === 'in' ? Position.Left : Position.Right}
            id={port.id}
            className="slate-port__handle"
            style={{ background: port.name === '+' ? 'transparent' : typeColor(port.annotation), borderColor: typeColor(port.annotation) }}
        />
        <span title={port.annotation ?? 'any'}>
            {port.name === '+' ? '+ new' : port.name}{port.optional && port.name !== '+' ? '?' : ''}
            {port.annotation && <small>{port.annotation}</small>}
        </span>
    </div>;
    return <div className="slate-ports">
        <div>{inputs.map(port => row(port, 'in'))}</div>
        <div>{outputs.map(port => row(port, 'out'))}</div>
    </div>;
}

function ValueEditor({ id, value }: { id: string; value: string }) {
    const flow = React.useContext(ScopeContext);
    const [draft, setDraft] = useState(value);
    useEffect(() => setDraft(value), [value]);

    const inferredType = inferValueType(draft);
    const parsed = parseValueLiteral(draft);

    const save = (newVal?: string) => {
        const valToSave = newVal !== undefined ? newVal : draft;
        if (valToSave !== value) {
            vscode?.postMessage({ type: 'action', action: { kind: 'setValue', flow, id, value: valToSave } });
        }
    };

    const toggleBool = (e: React.MouseEvent) => {
        e.stopPropagation();
        const currentBool = draft.trim().toLowerCase() === 'true';
        const nextVal = currentBool ? 'false' : 'true';
        setDraft(nextVal);
        save(nextVal);
    };

    const cycleType = (e: React.MouseEvent) => {
        e.stopPropagation();
        const types: Array<'number' | 'string' | 'boolean' | 'json'> = ['number', 'string', 'boolean', 'json'];
        const currentIdx = types.indexOf(inferredType as any);
        const nextType = types[(currentIdx + 1) % types.length];
        let nextVal = draft;
        if (nextType === 'boolean') nextVal = 'true';
        else if (nextType === 'number') nextVal = '0';
        else if (nextType === 'string') nextVal = draft.startsWith('"') ? draft : `"${draft}"`;
        else if (nextType === 'json') nextVal = '[]';
        setDraft(nextVal);
        save(nextVal);
    };

    return (
        <div className="slate-value-editor" data-testid="value-editor">
            <div className="slate-value-editor__bar">
                <span className={`slate-value-editor__type slate-value-editor__type--${inferredType}`} title={`Type: ${inferredType}`}>
                    {inferredType}
                </span>
                <button className="slate-value-editor__type-toggle" onClick={cycleType} title="Click to cycle type (number, string, boolean, json)">
                    ⚙
                </button>
            </div>
            {inferredType === 'boolean' ? (
                <button
                    className={`slate-value-editor__bool-btn ${draft.trim().toLowerCase() === 'true' ? 'slate-value-editor__bool-btn--true' : 'slate-value-editor__bool-btn--false'}`}
                    onClick={toggleBool}
                    aria-label={`Boolean value of ${id}`}
                >
                    {draft.trim().toLowerCase() === 'true' ? 'True' : 'False'}
                </button>
            ) : (
                <input
                    className="slate-node__value nodrag nopan"
                    aria-label={`Value of ${id}`}
                    value={draft}
                    spellCheck={false}
                    onChange={event => setDraft(event.target.value)}
                    onBlur={() => save()}
                    onDoubleClick={event => event.stopPropagation()}
                    onKeyDown={event => {
                        event.stopPropagation();
                        if (event.key === 'Enter') { event.preventDefault(); (event.target as HTMLInputElement).blur(); }
                        if (event.key === 'Escape') setDraft(value);
                    }}
                />
            )}
            {parsed.error && (
                <div className="slate-value-editor__error" title={parsed.error}>
                    ⚠ syntax error
                </div>
            )}
        </div>
    );
}

function ViewerNodeView({ id, data }: { id: string; data: SlateNodeData }) {
    const flow = React.useContext(ScopeContext);
    const observedVal = data.observedInputs?.['in'] ?? (data.observedInputs ? Object.values(data.observedInputs)[0] : undefined);
    const status = data.execution?.status;
    const [copied, setCopied] = useState(false);

    const onCopy = (e: React.MouseEvent) => {
        e.stopPropagation();
        if (observedVal?.repr) {
            navigator.clipboard?.writeText(observedVal.repr);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
        }
    };

    const onUnpin = (e: React.MouseEvent) => {
        e.stopPropagation();
        vscode?.postMessage({ type: 'action', action: { kind: 'deleteItems', flow, ids: [id] } });
    };

    const onCaptureCase = (e: React.MouseEvent) => {
        e.stopPropagation();
        if (observedVal) {
            vscode?.postMessage({
                type: 'action',
                action: {
                    kind: 'captureCase',
                    flow,
                    output: observedVal.repr,
                },
            });
        }
    };

    return (
        <div className="slate-viewer" data-testid="viewer-node">
            <div className="slate-viewer__header">
                <span className="slate-viewer__type-badge">{observedVal?.type ?? 'any'}</span>
                {status && (
                    <span className={`slate-viewer__status slate-viewer__status--${status}`}>
                        {status === 'executed' ? 'Live' : status === 'failed' ? 'Error' : 'Skipped'}
                    </span>
                )}
            </div>
            <div className="slate-viewer__content nodrag nopan">
                {observedVal ? (
                    <pre className="slate-viewer__repr" title={`${observedVal.type}: ${observedVal.repr}`}>{observedVal.repr}</pre>
                ) : status === 'not_executed' ? (
                    <div className="slate-viewer__placeholder muted">Not executed</div>
                ) : status === 'failed' && data.execution?.error ? (
                    <div className="slate-viewer__error" title={data.execution.error}>Error: {data.execution.error}</div>
                ) : (
                    <div className="slate-viewer__placeholder">No value yet</div>
                )}
            </div>
            <div className="slate-viewer__footer">
                {observedVal && (
                    <button className="slate-viewer__btn" onClick={onCopy} title="Copy value to clipboard">
                        {copied ? 'Copied!' : 'Copy'}
                    </button>
                )}
                {observedVal && (
                    <button className="slate-viewer__btn" onClick={onCaptureCase} title="Capture observed value as a flow case">
                        Case
                    </button>
                )}
                <button className="slate-viewer__btn danger" onClick={onUnpin} title="Unpin this viewer">
                    Unpin
                </button>
            </div>
        </div>
    );
}

function verificationBadgeLabel(state: string): string {
    switch (state) {
        case 'running': return 'VERIFYING…';
        case 'passed': return 'PASSED ✓';
        case 'failed': return 'FAILED ✗';
        case 'mutant_survived': return 'MUTANT ⚠';
        case 'stale': return 'STALE ⟳';
        case 'untested':
        default: return 'UNTESTED';
    }
}

function verificationTooltip(v: NodeVerificationResult): string {
    switch (v.state) {
        case 'running': return 'Verification running in .slate/build/…';
        case 'passed': return `Verification passed: ${v.testsPassed ?? 0}/${v.testsTotal ?? 0} tests passed, 0 surviving mutants`;
        case 'failed': return `Verification failed: ${v.diagnostics?.[0] ?? v.traceback?.slice(0, 100) ?? 'failure'}`;
        case 'mutant_survived': return `Mutation warning: ${v.survivingMutants} surviving mutant(s) detected`;
        case 'stale': return 'Code or contract changed since last verification run; re-verify';
        case 'untested':
        default: return 'Untested node';
    }
}

function SlateNode({ id, data, selected, positionAbsoluteX, positionAbsoluteY }: NodeProps<Node<SlateNodeData>>) {
    const flowScope = React.useContext(ScopeContext);
    const overlayCtx = React.useContext(OverlayContext);
    const colorStyle = { '--slate-group': data.groupColor } as React.CSSProperties;
    const plainHandles = data.kind === 'note';
    const kindLabel = data.kind === 'ref' ? 'reference' : data.kind === 'instance' ? (data.flowId ? 'flow' : 'node') : data.kind === 'region' ? (data.regionBadge ?? data.region?.kind.toUpperCase() ?? 'REGION') : data.kind.replace('_', ' ');
    const annotatable = isAnnotatableNodeKind(data.kind);
    const targetId = annotationTargetForNode(id, data, flowScope);
    const activity = overlayCtx?.activeActivity;
    const isAgentActive = isNodeActiveForActivity(id, data, flowScope, targetId, activity);
    const annotations = data.annotations ?? [];
    // Before React Flow measures the card (first paint) its size is unknown; the thread then lands at its corner.
    const measured = useInternalNode(id)?.measured;
    const placement = { x: positionAbsoluteX, y: positionAbsoluteY, width: measured?.width ?? 0, height: measured?.height ?? 0 };
    return (
        <div
            className={`slate-node slate-node--${data.kind} ${data.container ? 'slate-node--container' : ''} ${selected ? 'is-selected' : ''} ${data.invalid || data.broken ? 'is-invalid' : ''} ${data.stale ? 'is-stale' : ''} ${data.highlighted ? 'is-highlighted' : ''} ${isAgentActive ? 'slate-node--agent-active' : ''}`}
            style={colorStyle}
        >
            {isAgentActive && activity && (
                <div className="slate-node__activity-bar" data-testid={`agent-activity-node-${id}`}>
                    <span>AGENT · {activity.phase}</span>
                    {activity.label && <span>{activity.label}</span>}
                </div>
            )}
            {data.contextPorts && !data.container && <Handle type="target" position={Position.Top} id="ctx-in" className="slate-node__ctx" title="Context in" />}
            {!data.contextPorts && !data.container && !plainHandles && data.kind !== 'folder' && (data.inputs?.length ?? 0) === 0 && (data.outputs?.length ?? 0) === 0 && (
                <>
                    <Handle type="target" position={Position.Left} id="sem-in" className="slate-node__semhandle" />
                    <Handle type="source" position={Position.Right} id="sem-out" className="slate-node__semhandle" />
                </>
            )}
            {plainHandles && <Handle type="source" position={Position.Right} className="slate-node__handle" />}
            {data.kind !== 'folder' && <div className="slate-node__kind">
                <span data-testid={data.kind === 'region' && data.region ? `region-badge-${data.region.kind}` : undefined}>
                    {data.kind === 'class' && data.container ? 'class frame' : kindLabel}
                </span>
                <span>
                    {data.problem && <span className="slate-node__problem" data-testid="node-problem-badge" title={data.problem}>!&nbsp;</span>}
                    {data.broken && <span className="slate-node__problem" title="The target no longer exists">BROKEN&nbsp;</span>}
                    {data.unit?.annotation?.locked === true && data.kind !== 'ref' && data.kind !== 'instance' && <span title="Generation is locked">LOCKED&nbsp;</span>}
                    {data.identity === 'provisional' && <span title="Nested unit">◇</span>}
                    {data.analytics && (data.analytics.visibility === 'core' || data.analytics.visibility === 'shared') && data.kind !== 'ref' && data.kind !== 'instance' && (
                        <span
                            className={`slate-node__hubbadge slate-node__hubbadge--${data.analytics.visibility}`}
                            data-testid="node-hub-badge"
                            title={`Visibility: ${data.analytics.visibility} (fanIn=${data.analytics.fanIn}, fanOut=${data.analytics.fanOut}, blastRadius=${data.analytics.blastRadius})`}
                        >
                            {data.analytics.visibility.toUpperCase()}
                        </span>
                    )}
                    {data.analytics?.inCycle && data.kind !== 'ref' && data.kind !== 'instance' && (
                        <span
                            className="slate-node__cyclebadge"
                            data-testid="node-cycle-badge"
                            title={`Participates in dependency cycle(s): ${data.analytics.cycleIds.join(', ')}`}
                        >
                            CYCLE
                        </span>
                    )}
                    {data.usage && data.usage.totalUses > 0 && data.kind !== 'ref' && data.kind !== 'instance' && (
                        <span
                            className="slate-node__ubadge"
                            data-testid="node-usage-badge"
                            title={`Used by ${data.usage.totalUses} instance(s)/caller(s) (${data.usage.instanceCount} instances, ${data.usage.dependencyCount} code dependencies)`}
                        >
                            {data.usage.totalUses} {data.usage.totalUses === 1 ? 'use' : 'uses'}
                        </span>
                    )}
                    {data.verification && (
                        <span
                            className={`slate-node__vbadge slate-node__vbadge--${data.verification.state}`}
                            data-testid={`verification-badge-${data.verification.state}`}
                            title={verificationTooltip(data.verification)}
                        >
                            {verificationBadgeLabel(data.verification.state)}
                        </span>
                    )}
                    {data.execution && (
                        <span
                            className={`slate-node__ebadge slate-node__ebadge--${data.execution.status}`}
                            data-testid={`execution-badge-${data.execution.status}`}
                            title={data.execution.error ? `Execution error: ${data.execution.error}` : `Execution: ${data.execution.status}`}
                        >
                            {data.execution.status === 'executed' ? '● run' : data.execution.status === 'failed' ? '✖ err' : '○ skip'}
                        </span>
                    )}
                    {data.guardrails && (
                        <span
                            className={`slate-node__gbadge slate-node__gbadge--${data.guardrails.passed ? 'passed' : 'failed'}`}
                            data-testid={`guardrail-badge-${data.guardrails.passed ? 'passed' : 'failed'}`}
                            title={data.guardrails.passed
                                ? `Guardrails passed: ${data.guardrails.nodeCases.passed} node check(s), ${data.guardrails.affectedFlows.reduce((sum, f) => sum + f.passedCases, 0)} flow case(s)`
                                : `Guardrail failure in ${data.guardrails.affectedFlows.find(f => f.failedCases > 0)?.flowName ?? data.label}`}
                        >
                            {data.guardrails.passed ? 'GUARDRAILS ✓' : 'GUARDRAIL ✗'}
                        </span>
                    )}
                </span>
            </div>}
            <strong className="slate-node__title">
                {data.label}
                {data.kind === 'class' && data.container && data.classBases && data.classBases.length > 0 && (
                    <span className="slate-class-frame__bases" title={`Inherits from ${data.classBases.join(', ')}`}>
                        ({data.classBases.join(', ')})
                    </span>
                )}
                {data.kind === 'class' && data.container && typeof data.methodCount === 'number' && (
                    <span className="slate-class-frame__count" data-testid="class-frame-method-count">
                        {data.methodCount} {data.methodCount === 1 ? 'method' : 'methods'}
                    </span>
                )}
            </strong>
            {data.kind === 'class' && data.container && data.classDecorators && data.classDecorators.length > 0 && (
                <div className="slate-class-frame__decorators">
                    {data.classDecorators.map(dec => <span key={dec} className="slate-class-frame__decorator">{dec}</span>)}
                </div>
            )}
            {data.kind === 'class' && data.container && data.classFields && data.classFields.length > 0 && (
                <div className="slate-class-frame__fields" data-testid="class-frame-fields">
                    {data.classFields.slice(0, 4).map(field => (
                        <div key={field.name} className="slate-class-frame__field" title={field.raw}>
                            <span className="slate-class-frame__field-name">{field.name}</span>
                            {field.annotation && <span className="slate-class-frame__field-type">: {field.annotation}</span>}
                            {field.defaultValue && <span className="slate-class-frame__field-default"> = {field.defaultValue}</span>}
                        </div>
                    ))}
                    {data.classFields.length > 4 && (
                        <div className="slate-class-frame__field-more">+{data.classFields.length - 4} more…</div>
                    )}
                </div>
            )}
            {!data.container && data.kind !== 'value' && data.kind !== 'viewer' && data.detail && <code>{data.detail}</code>}
            {data.kind === 'region' && data.childFlows && data.childFlows.length > 0 && (
                <div className="slate-node__region-flows" data-testid="region-child-flows">
                    {data.childFlows.map(cf => (
                        <span key={cf} className="slate-node__region-flow-tag">→ {cf}</span>
                    ))}
                </div>
            )}
            {data.kind === 'value' && <ValueEditor id={id} value={data.value ?? ''} />}
            {data.kind === 'viewer' && <ViewerNodeView id={id} data={data} />}
            {data.editableIntent && data.unit && (!data.container || data.classFields !== undefined)
                ? <InlineIntent unitId={data.unit.id} intent={data.intent ?? ''} />
                : data.intent && (!data.container || data.classFields !== undefined) && <p className="slate-node__intent">{data.intent}</p>}
            {!data.container && <PortRows inputs={data.inputs} outputs={data.outputs} />}
            {data.observedOutputs && Object.keys(data.observedOutputs).length > 0 && !data.container && (
                <div className="slate-node__observed-values" data-testid="node-observed-values">
                    {Object.entries(data.observedOutputs).map(([port, val]) => (
                        <span key={port} className="slate-node__observed-value" title={`${port}: ${val.type} = ${val.repr}`}>
                            {val.repr}
                        </span>
                    ))}
                </div>
            )}
            {data.execution?.status === 'failed' && data.execution.error && !data.container && (
                <div className="slate-node__execution-error" data-testid="node-execution-error" title={data.execution.error}>
                    {data.execution.error}
                </div>
            )}
            {annotatable && overlayCtx && (
                <NodeAnnotationOverlay
                    resetKey={`${overlayCtx.scopeKey}:${id}:${(data.kind === 'ref' || data.kind === 'instance') ? (data.target ?? '') : (data.unit?.id ?? '')}`}
                    nodeId={id}
                    targetId={targetId}
                    annotations={annotations}
                    composerOpen={overlayCtx.composerNodeId === id}
                    threadExpanded={overlayCtx.overlayVisibility === 'expanded'
                        ? !overlayCtx.collapsedNodeIds.has(id)
                        : overlayCtx.openThreadNodeId === id}
                    isActiveThread={overlayCtx.openThreadNodeId === id}
                    ownerSelected={selected}
                    placement={placement}
                    overlayVisibility={overlayCtx.overlayVisibility}
                    onOpenComposer={() => overlayCtx.openComposer(id)}
                    onCancelComposer={() => overlayCtx.cancelComposer()}
                    onActivateThread={() => overlayCtx.activateThread(id)}
                    onToggleThread={() => overlayCtx.toggleThread(id)}
                    onCreate={(body, tag) => overlayCtx.createOverlayNote(id, targetId, body, tag)}
                    onReply={(noteId, body) => overlayCtx.replyToNote(noteId, body)}
                    onSetStatus={(noteId, status) => overlayCtx.setNoteStatus(noteId, status)}
                    onDelete={noteId => overlayCtx.deleteNote(noteId)}
                />
            )}
            {data.contextPorts && !data.container && <Handle type="source" position={Position.Bottom} id="ctx-out" className="slate-node__ctx" title="Context out: drag to a node's top to give it context" />}
        </div>
    );
}

const nodeTypes = { slate: SlateNode };

const editorTheme = EditorView.theme({
    '&': { fontSize: '11px', backgroundColor: 'var(--strata-bg, #101214)', color: 'var(--strata-text-primary, #f3f4f6)' },
    '.cm-gutters': { backgroundColor: 'var(--strata-layer-01, #191d21)', color: 'var(--strata-text-secondary, #9da5ad)', border: 'none' },
    '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'rgba(98, 217, 255, 0.06)' },
    '&.cm-focused': { outline: '1px solid var(--strata-info, #62d9ff)' },
    '.cm-content': { caretColor: 'var(--strata-info, #62d9ff)' },
}, { dark: true });

const editorHighlight = syntaxHighlighting(HighlightStyle.define([
    { tag: [tags.keyword, tags.controlKeyword, tags.definitionKeyword], color: '#c792ea' },
    { tag: [tags.function(tags.variableName), tags.function(tags.definition(tags.variableName))], color: '#62d9ff' },
    { tag: [tags.definition(tags.variableName), tags.variableName], color: '#e6edf3' },
    { tag: [tags.typeName, tags.className], color: '#f6c453' },
    { tag: [tags.string], color: '#a5e075' },
    { tag: [tags.number, tags.bool, tags.null], color: '#f78c6c' },
    { tag: [tags.comment], color: '#7f8a96', fontStyle: 'italic' },
    { tag: [tags.operator, tags.punctuation], color: '#9da5ad' },
]));

function CodeEditor({ initial, onChange }: { initial: string; onChange(value: string): void }) {
    const host = useRef<HTMLDivElement | null>(null);
    const change = useRef(onChange);
    change.current = onChange;
    useEffect(() => {
        const view = new EditorView({
            doc: initial,
            parent: host.current!,
            extensions: [
                basicSetup, python(), editorTheme, editorHighlight,
                EditorView.updateListener.of(update => { if (update.docChanged) change.current(update.state.doc.toString()); }),
            ],
        });
        return () => view.destroy();
    }, [initial]);
    return <div className="node-code-editor" ref={host} aria-label="Node code" />;
}

const MIN_INSPECTOR_WIDTH = 280;
const MAX_INSPECTOR_WIDTH = 640;
const MIN_CANVAS_WIDTH = 260;
const LIBRARY_WIDTH = 240;
const maxInspectorWidthForViewport = (viewportWidth: number, libraryOpen: boolean) =>
    Math.max(MIN_INSPECTOR_WIDTH, Math.min(MAX_INSPECTOR_WIDTH, viewportWidth - (libraryOpen ? LIBRARY_WIDTH : 0) - MIN_CANVAS_WIDTH));
const clampInspectorWidth = (value: number, viewportWidth = window.innerWidth, libraryOpen = false) =>
    Math.max(MIN_INSPECTOR_WIDTH, Math.min(maxInspectorWidthForViewport(viewportWidth, libraryOpen), Math.round(value)));

function Inspector({
    node, document, snapshot, packet, packetError, generation, proposal, accepted, onEnterFlow, onGoTo, onNavigateToInstance, visible, width, maxWidth, onResize,
    candidateVerification, onDiscardProposal, flowId,
}: {
    visible: boolean;
    flowId: string | null;
    width: number;
    maxWidth: number;
    onResize(width: number): void;
    onEnterFlow(flowId: string): void;
    onGoTo(target: string): void;
    onNavigateToInstance?(flowId: string | null | undefined, instanceId: string): void;
    node: Node<SlateNodeData>;
    document?: HarnessDocument;
    snapshot: HarnessSnapshot;
    packet?: PacketPreview;
    packetError?: string;
    generation: string | null;
    proposal: HarnessProposal | null;
    accepted: boolean;
    candidateVerification?: { proposalId: string; passed: boolean; details?: string } | null;
    onDiscardProposal?(): void;
}) {
    const unit = node.data.unit;
    const note = node.data.note;
    const intent = typeof unit?.annotation?.intent === 'string' ? unit.annotation.intent : '';
    const contract = typeof unit?.annotation?.contract === 'string' ? unit.annotation.contract : '';
    const dependencies = Array.isArray(unit?.annotation?.dependencies)
        ? unit.annotation.dependencies.filter(value => typeof value === 'string')
        : [];
    const [intentDraft, setIntentDraft] = useState(intent);
    const [contractDraft, setContractDraft] = useState(contract);
    const [noteTitle, setNoteTitle] = useState(note?.title ?? '');
    const [noteBody, setNoteBody] = useState(note?.body ?? '');
    const [noteAttachment, setNoteAttachment] = useState(note?.attachedTo ?? '');
    const nodeCode = unit?.parentId === null || node.data.kind === 'module' ? document?.source ?? '' : null;
    const [codeDraft, setCodeDraft] = useState(nodeCode ?? '');
    const [candidateCode, setCandidateCode] = useState(proposal?.candidate ?? '');
    const [revisionFeedback, setRevisionFeedback] = useState('');
    const [iteration, setIteration] = useState('');
    const iterations = new Map<string, NonNullable<HarnessSnapshot['execution']>['observations']>();
    if (node.data.region && snapshot.execution?.flowId === (flowId ?? 'main')) {
        for (const observation of snapshot.execution.observations) {
            const [region, step] = observation.path;
            if (region !== node.id || !step?.startsWith('iter:')) continue;
            const list = iterations.get(step) ?? [];
            list.push(observation);
            iterations.set(step, list);
        }
    }
    const iterationKey = iterations.has(iteration) ? iteration : iterations.keys().next().value ?? '';
    const [copiedAiContext, setCopiedAiContext] = useState<{ markdown: string; copied: boolean; message: string } | null>(null);
    useEffect(() => setCopiedAiContext(null), [node.id]);
    useEffect(() => setIteration(''), [snapshot.execution?.runId]);
    const usage = node.data.usage ?? document?.usage ?? (node.data.path ? snapshot.usages?.[node.data.path] : undefined);
    const metrics = node.data.metrics ?? document?.metrics;
    const analytics = node.data.analytics ?? document?.analytics;
    const classCohesion = node.data.classCohesion ?? document?.classCohesion ?? (node.data.path ? snapshot.classCohesion?.[node.data.path] : undefined);
    useEffect(() => { setCodeDraft(nodeCode ?? ''); }, [unit?.id, document?.sourceHash]);
    useEffect(() => { setCandidateCode(proposal?.candidate ?? ''); }, [proposal?.id, proposal?.candidate]);
    useEffect(() => { setIntentDraft(intent); setContractDraft(contract); }, [unit?.id, intent, contract]);
    useEffect(() => {
        setNoteTitle(note?.title ?? '');
        setNoteBody(note?.body ?? '');
        setNoteAttachment(note?.attachedTo ?? '');
    }, [note?.id, note?.title, note?.body, note?.attachedTo]);
    const availableContext = snapshot.documents.flatMap(item => item.units)
        .filter(candidate => candidate.identity === 'durable' && candidate.id !== unit?.id && !dependencies.includes(candidate.id)
            && candidate.parentId === null);
    const namedDependency = (id: string) => snapshot.documents.flatMap(item => item.units).find(candidate => candidate.id === id);
    const action = (value: unknown) => vscode?.postMessage({ type: 'action', action: value, revision: snapshot.revision });
    return (
        <aside className="harness-inspector harness-inspector--wide harness-inspector--docked" aria-label="Selected node details" hidden={!visible} style={{ display: visible ? undefined : 'none' }}>
            <div
                className="harness-inspector__resizer"
                role="separator"
                tabIndex={0}
                aria-label="Resize inspector"
                aria-orientation="vertical"
                aria-valuemin={MIN_INSPECTOR_WIDTH}
                aria-valuemax={maxWidth}
                aria-valuenow={width}
                onMouseDown={event => {
                    event.preventDefault();
                    const startX = event.clientX;
                    const startWidth = width;
                    const onMove = (moveEvent: MouseEvent) => {
                        onResize(startWidth + (startX - moveEvent.clientX));
                    };
                    const onUp = () => {
                        window.removeEventListener('mousemove', onMove);
                        window.removeEventListener('mouseup', onUp);
                    };
                    window.addEventListener('mousemove', onMove);
                    window.addEventListener('mouseup', onUp);
                }}
                onKeyDown={event => {
                    if (event.key === 'ArrowLeft') { event.preventDefault(); onResize(width + 24); }
                    if (event.key === 'ArrowRight') { event.preventDefault(); onResize(width - 24); }
                }}
            />
            <div className="harness-inspector__eyebrow">{node.data.kind.replace('_', ' ')}</div>
            <h2>{node.data.label}</h2>
            {node.data.path && <code className="harness-inspector__path">{node.data.path}</code>}
            {node.data.path && (
                <div className="harness-inspector__ai-context-row">
                    <button
                        type="button"
                        className="secondary small"
                        data-testid="copy-ai-context-btn"
                        onClick={async () => {
                            const md = buildNodeAiContextMarkdown(snapshot, node.data.path);
                            if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
                                setCopiedAiContext({ markdown: md, copied: false, message: 'Clipboard unavailable — copy manually from preview' });
                                return;
                            }
                            try {
                                await navigator.clipboard.writeText(md);
                                setCopiedAiContext({ markdown: md, copied: true, message: 'Copied AI context' });
                            } catch {
                                setCopiedAiContext({ markdown: md, copied: false, message: 'Clipboard write denied — copy manually from preview' });
                            }
                        }}
                    >
                        Copy AI Context
                    </button>
                    {copiedAiContext && (
                        <span
                            className={`harness-inspector__copy-status ${copiedAiContext.copied ? '' : 'status-warning'}`}
                            data-testid="copy-ai-context-status"
                            data-copy-error={copiedAiContext.copied ? undefined : 'true'}
                            data-context-markdown={copiedAiContext.markdown}
                        >
                            {copiedAiContext.message}
                        </span>
                    )}
                </div>
            )}
            {!['function', 'class', 'method', 'nested_function', 'nested_class', 'note', 'module', 'document'].includes(node.data.kind) && <section className="canvas-item">
                <p>{node.data.kind === 'ref' ? `Reference to ${node.data.target}. Edits below change the definition.`
                    : node.data.kind === 'instance' ? `Calls ${node.data.target}.`
                    : node.data.kind === 'flow' ? `Flow slate/flows/${node.data.flowId}.json — compiles to def ${node.data.label}(…).`
                    : node.data.kind === 'placeholder' ? (node.data.resolvesTo ? `Resolves to ${node.data.resolvesTo}; right-click → Convert to reference.` : 'Not defined yet; right-click → Create node….')
                    : node.data.kind === 'value' ? 'A literal value; edit it on the node or below.'
                    : node.data.kind === 'viewer' ? `Live value viewer connected to ${node.data.viewerTarget ?? 'wire'}.`
                    : node.data.detail}</p>
                {Boolean(node.data.inputs?.length || node.data.outputs?.length) && <dl>
                    {node.data.inputs?.filter(port => port.name !== '+').map(port => <React.Fragment key={port.id}><dt>in</dt><dd><code>{port.name}{port.annotation ? `: ${port.annotation}` : ''}{port.optional ? ' (optional)' : ''}</code></dd></React.Fragment>)}
                    {node.data.outputs?.filter(port => port.name !== '+').map(port => <React.Fragment key={port.id}><dt>out</dt><dd><code>{port.name}{port.annotation ? `: ${port.annotation}` : ''}</code></dd></React.Fragment>)}
                </dl>}
                <div className="harness-inspector__actions">
                    {node.data.flowId && <button onClick={() => onEnterFlow(node.data.flowId!)}>Open flow</button>}
                    {node.data.target && !node.data.broken && (node.data.kind === 'ref' || node.data.kind === 'instance') && <button className="secondary" onClick={() => onGoTo(node.data.target!)}>Go to definition</button>}
                    {node.data.target && !node.data.broken && !node.data.flowId && !node.data.target.startsWith('lib:') && (node.data.kind === 'ref' || node.data.kind === 'instance') && <button className="secondary" onClick={() => action({ kind: 'makeUnique', id: node.id })}>Make unique</button>}
                </div>
            </section>}
            {node.data.kind === 'value' && (
                <section className="harness-inspector__value" data-testid="inspector-value-section">
                    <h4>Input Value</h4>
                    <dl>
                        <dt>Inferred Type</dt>
                        <dd><code>{inferValueType(node.data.value ?? '')}</code></dd>
                        <dt>Python Codegen</dt>
                        <dd><code>{compileValueToPython(node.data.value ?? '')}</code></dd>
                    </dl>
                    {node.data.observedOutputs?.out && (
                        <div className="harness-inspector__value-live">
                            <strong>Live Observed Output:</strong>
                            <pre className="slate-viewer__repr">{node.data.observedOutputs.out.repr}</pre>
                        </div>
                    )}
                </section>
            )}
            {node.data.kind === 'viewer' && (
                <section className="harness-inspector__viewer" data-testid="inspector-viewer-section">
                    <h4>Viewer</h4>
                    <dl>
                        <dt>Source</dt>
                        <dd><code>{node.data.viewerTarget ?? 'input wire'}</code></dd>
                        <dt>Observed Type</dt>
                        <dd><code>{node.data.observedInputs?.in?.type ?? (node.data.observedInputs ? Object.values(node.data.observedInputs)[0]?.type : 'none')}</code></dd>
                    </dl>
                    {(node.data.observedInputs?.in || node.data.observedInputs) && (
                        <div className="harness-inspector__viewer-live">
                            <strong>Observed Value:</strong>
                            <pre className="slate-viewer__repr">{(node.data.observedInputs.in ?? Object.values(node.data.observedInputs)[0])?.repr}</pre>
                        </div>
                    )}
                    <div className="harness-inspector__actions">
                        {(node.data.observedInputs?.in || node.data.observedInputs) && (
                            <button onClick={() => {
                                const val = (node.data.observedInputs!.in ?? Object.values(node.data.observedInputs!)[0])?.repr;
                                if (val) navigator.clipboard?.writeText(val);
                            }}>Copy value</button>
                        )}
                        <button className="danger" onClick={() => action({ kind: 'deleteItems', ids: [node.id] })}>Unpin viewer</button>
                    </div>
                </section>
            )}
            {node.data.kind === 'region' && node.data.region && (
                <section className="harness-inspector__region" data-testid="inspector-region-section">
                    <h4>Control Flow Region ({node.data.regionBadge ?? node.data.region.kind.toUpperCase()})</h4>
                    <dl>
                        <dt>Region ID</dt>
                        <dd><code>{node.data.region.id}</code></dd>
                        <dt>Kind</dt>
                        <dd><code>{node.data.region.kind}</code></dd>
                        {node.data.region.kind === 'branch' && (
                            <>
                                <dt>Condition Port</dt>
                                <dd><code>{node.data.region.conditionPort ?? 'condition'}</code></dd>
                                <dt>Then Flow</dt>
                                <dd><code>{node.data.region.thenFlow}</code></dd>
                                <dt>Else Flow</dt>
                                <dd><code>{node.data.region.elseFlow ?? 'None'}</code></dd>
                            </>
                        )}
                        {node.data.region.kind === 'foreach' && (
                            <>
                                <dt>Body Flow</dt>
                                <dd><code>{node.data.region.bodyFlow}</code></dd>
                                <dt>Collection Port</dt>
                                <dd><code>{node.data.region.collectionPort ?? 'items'}</code></dd>
                                <dt>Item Port</dt>
                                <dd><code>{node.data.region.itemPort ?? 'item'}</code></dd>
                                <dt>Index Port</dt>
                                <dd><code>{node.data.region.indexPort ?? 'index'}</code></dd>
                                {node.data.region.maxIterations !== undefined && (
                                    <>
                                        <dt>Max Iterations</dt>
                                        <dd><code>{node.data.region.maxIterations}</code></dd>
                                    </>
                                )}
                            </>
                        )}
                        {node.data.region.kind === 'repeat' && (
                            <>
                                <dt>Body Flow</dt>
                                <dd><code>{node.data.region.bodyFlow}</code></dd>
                                <dt>Max Iterations</dt>
                                <dd><code>{node.data.region.maxIterations}</code></dd>
                                <dt>State Ports</dt>
                                <dd><code>{node.data.region.statePorts?.join(', ') || 'inferred'}</code></dd>
                                {node.data.region.conditionPort && (
                                    <>
                                        <dt>Condition Port</dt>
                                        <dd><code>{node.data.region.conditionPort}</code></dd>
                                    </>
                                )}
                            </>
                        )}
                    </dl>
                    {iterations.size > 0 && <div data-testid="region-iteration-inspector">
                        <label>Iteration <select value={iterationKey} onChange={event => setIteration(event.target.value)}>
                            {[...iterations.keys()].map(key => <option key={key} value={key}>{Number(key.slice(5)) + 1}</option>)}
                        </select></label>
                        <ul>{iterations.get(iterationKey)?.map(observation => <li key={JSON.stringify([observation.path, observation.instanceId])}>
                            <strong>{observation.path.slice(2).join(' / ') || observation.instanceId}</strong> {observation.status}
                            {observation.error && <div>{observation.error}</div>}
                            {Object.entries({ Input: observation.inputs, Output: observation.outputs }).map(([label, ports]) =>
                                Object.entries(ports).map(([port, value]) => <div key={label + port}>{label} {port}: <code>{value.repr}</code></div>))}
                        </li>)}</ul>
                    </div>}
                    <div className="harness-inspector__actions">
                        {(node.data.childFlows ?? []).map(cf => (
                            <button key={cf} className="secondary" onClick={() => onEnterFlow(cf)}>Open {cf}</button>
                        ))}
                        <button className="danger" onClick={() => action({ kind: 'removeRegion', regionId: node.id, flow: flowId })}>Remove region</button>
                    </div>
                </section>
            )}
            {note && <>
                <p className="board-note-explainer">Board notes stay in Slate project metadata and never modify Python source.</p>
                <label className="board-note-field">Title
                    <input aria-label="Note title" value={noteTitle} onChange={event => setNoteTitle(event.target.value)} />
                </label>
                <label className="board-note-field">Note
                    <textarea aria-label="Note body" value={noteBody} onChange={event => setNoteBody(event.target.value)} />
                </label>
                <label className="board-note-field">Attached function
                    <select aria-label="Attach note to function" value={noteAttachment} onChange={event => setNoteAttachment(event.target.value)}>
                        <option value="">Unattached board note</option>
                        {snapshot.documents.flatMap(item => item.units).map(candidate => (
                            <option key={candidate.id} value={candidate.id}>{candidate.qualifiedName} · {candidate.signature ?? candidate.kind}</option>
                        ))}
                    </select>
                </label>
                <button onClick={() => vscode?.postMessage({
                    type: 'noteUpdate', revision: snapshot.revision, noteId: note.id,
                    title: noteTitle, body: noteBody, attachedTo: noteAttachment || null,
                })}>Save board note</button>
                <button className="danger" onClick={() => vscode?.postMessage({
                    type: 'noteDelete', revision: snapshot.revision, noteId: note.id,
                })}>Delete board note</button>
            </>}
            {node.data.kind === 'module' && nodeCode !== null && <section className="node-code">
                <p>{document?.nodeKind === 'prelude'
                    ? 'Module-level statements that compile right after the imports, before the nodes.'
                    : 'Module-level statements that compile after the nodes, such as the main guard.'}</p>
                <CodeEditor key={`${node.id}:${document?.sourceHash}`} initial={nodeCode} onChange={setCodeDraft} />
                <div className="harness-inspector__actions">
                    <button disabled={codeDraft === nodeCode} onClick={() => action({
                        kind: 'setNodeCode', target: node.id, code: codeDraft, baseHash: document?.sourceHash,
                    })}>Save code</button>
                </div>
            </section>}
            {unit && (
                <>
                    <dl>
                        <dt>Identity</dt><dd>{unit.identity}</dd>
                        <dt>Qualified name</dt><dd>{unit.qualifiedName}</dd>
                        <dt>Source</dt><dd>line {unit.ranges.name.start.line + 1}</dd>
                        <dt>Signature</dt><dd><code>{unit.signature ?? 'class container'}</code></dd>
                        <dt>Intent</dt><dd><textarea value={intentDraft} onChange={event => setIntentDraft(event.target.value)} aria-label="Function intent" /></dd>
                        <dt>Contract</dt><dd><textarea value={contractDraft} onChange={event => setContractDraft(event.target.value)} aria-label="Function contract" /></dd>
                    </dl>
                    <div className="harness-inspector__actions">
                        <button className="secondary" onClick={() => action({ kind: 'setAnnotationField', target: unit.id, field: 'intent', text: intentDraft })}>Save intent</button>
                        <button className="secondary" onClick={() => action({ kind: 'setAnnotationField', target: unit.id, field: 'contract', text: contractDraft })}>Save contract</button>
                    </div>
                    {document && document.diagnostics.length > 0 && <div className="harness-inspector__diagnostic">
                        {document.diagnostics.map(item => <p key={`${item.code}:${item.message}`}>{item.message}</p>)}
                    </div>}
                    {document && document.diagnostics.some(item => item.code === 'jpl60-line-count') && (
                        <div className="harness-inspector__split-prompt" data-testid="jpl60-split-prompt">
                            <p><strong>JPL-60 Notice:</strong> Function exceeds 60 lines. Atomic library nodes must be &le;60 lines. Decompose into stubs and a flow composition.</p>
                        </div>
                    )}
                    {(metrics || analytics || classCohesion) && (
                        <section className="harness-inspector__metrics" data-testid="inspector-metrics-section">
                            <h3>Metrics &amp; Architecture</h3>
                            <dl>
                                {metrics && (
                                    <>
                                        <dt>Lines / Exec</dt>
                                        <dd><code>{metrics.loc} LOC / {metrics.executableLines} exec</code></dd>
                                        <dt>Complexity / Nesting</dt>
                                        <dd><code>cyclomatic={metrics.cyclomatic ?? 1}, maxNesting={metrics.maxNesting ?? 0}</code></dd>
                                    </>
                                )}
                                {analytics && (
                                    <>
                                        <dt>Graph Topology</dt>
                                        <dd><code>{analytics.visibility} · blastRadius={analytics.blastRadius} · in={analytics.fanIn}/out={analytics.fanOut}{analytics.inCycle ? ' · CYCLE' : ''}</code></dd>
                                    </>
                                )}
                                {classCohesion && (
                                    <>
                                        <dt>Class Cohesion</dt>
                                        <dd><code>LCOM4={classCohesion.lcom4}, CBO={classCohesion.cbo} ({classCohesion.methodCount} methods)</code></dd>
                                    </>
                                )}
                            </dl>
                            {classCohesion?.advisory && (
                                <div className="harness-inspector__lcom-advisory" data-testid="lcom4-advisory-banner">
                                    {classCohesion.advisory}
                                </div>
                            )}
                        </section>
                    )}
                    {usage && usage.totalUses > 1 && (
                        <div className="harness-inspector__shared-banner" data-testid="shared-edit-banner">
                            <div className="shared-banner__text">
                                <strong>Shared definition:</strong> Editing affects {usage.totalUses} uses across the project.
                            </div>
                            <div className="shared-banner__actions">
                                {node.data.kind === 'instance' || node.data.kind === 'ref' ? (
                                    <button
                                        className="secondary small"
                                        onClick={() => action({ kind: 'makeUnique', id: node.id })}
                                        title="Fork this specific instance into an independent node file"
                                    >
                                        Fork this use
                                    </button>
                                ) : (
                                    <button
                                        className="secondary small"
                                        onClick={() => action({ kind: 'forkDefinition', target: node.data.path || unit.id })}
                                        title="Clone this definition into a new node file"
                                    >
                                        Fork definition
                                    </button>
                                )}
                            </div>
                        </div>
                    )}
                    {nodeCode !== null && <section className="node-code">
                        <h3>Code</h3>
                        <CodeEditor key={`${unit.id}:${document?.sourceHash}`} initial={nodeCode} onChange={setCodeDraft} />
                        <div className="harness-inspector__actions">
                            <button disabled={codeDraft === nodeCode} onClick={() => action({
                                kind: 'setNodeCode', target: unit.id, code: codeDraft, baseHash: document?.sourceHash,
                            })}>Save code</button>
                            <button className="secondary" onClick={() => action({
                                kind: 'setLock', target: unit.id, locked: unit.annotation?.locked !== true,
                            })}>{unit.annotation?.locked === true ? 'Unlock' : 'Lock'}</button>
                        </div>
                    </section>}
                    {usage && usage.totalUses > 0 && (
                        <section className="harness-inspector__usages" data-testid="node-usages-section">
                            <h3>Usages ({usage.totalUses})</h3>
                            <ul className="usage-site-list">
                                {usage.callSites.map((site, i) => (
                                    <li key={`${site.kind}:${site.flowId}:${site.instanceId}:${site.nodeId}:${i}`}>
                                        <span className={`usage-site-kind usage-site-kind--${site.kind}`}>{site.kind.replace('_', ' ')}</span>
                                        <button
                                            className="link-button"
                                            onClick={() => {
                                                if (site.kind === 'flow_instance' && site.flowId && onNavigateToInstance) {
                                                    onNavigateToInstance(site.flowId, site.instanceId!);
                                                } else if (site.kind === 'root_instance' && onNavigateToInstance) {
                                                    onNavigateToInstance('main', site.instanceId!);
                                                } else if (site.nodeId) {
                                                    onGoTo(site.nodeId);
                                                }
                                            }}
                                        >
                                            {site.label}
                                        </button>
                                    </li>
                                ))}
                            </ul>
                            {usage.contextCount > 0 && (
                                <p className="context-only-explainer">
                                    Prompt context only ({usage.contextCount}): {usage.contextUsers.join(', ')}
                                </p>
                            )}
                        </section>
                    )}
                    <section className="context-workbench">
                        <h3>Required context</h3>
                        <p>Reference material only; this does not imply an import or call dependency.</p>
                        <div className="context-chips">
                            {dependencies.map(id => {
                                const dependency = namedDependency(id);
                                return <button key={id} title={`Remove ${dependency?.qualifiedName ?? id}`} onClick={() => action({ kind: 'setContext', consumer: unit.id, dependency: id, enabled: false })}>{dependency?.qualifiedName ?? id} ×</button>;
                            })}
                            {dependencies.length === 0 && <span>None</span>}
                        </div>
                        <ContextPicker
                            candidates={availableContext}
                            onPick={id => action({ kind: 'setContext', consumer: unit.id, dependency: id, enabled: true })}
                        />
                    </section>
                    <section className="packet-preview" data-testid="inspector-exact-packet">
                        <h3>Exact packet</h3>
                        {packetError && <p className="error">{packetError}</p>}
                        {packet && <>
                            {packet.occurrence && (
                                <div className="packet-occurrence" data-testid="packet-occurrence-badge">
                                    <span className="packet-occurrence__label">Occurrence:</span>{' '}
                                    <code>{packet.occurrence.instanceId}</code> in flow <code>{packet.occurrence.flowId}</code>
                                </div>
                            )}
                            <p className="packet-tokens">
                                <strong>{packet.estimatedInputTokens}</strong> / {packet.inputBudgetTokens} estimated input tokens · {packet.outputBudgetTokens} reserved output
                                {typeof packet.casesCount === 'number' && packet.casesCount > 0 && (
                                    <span> · {packet.casesCount} case{packet.casesCount === 1 ? '' : 's'}</span>
                                )}
                            </p>
                            <ul>
                                {packet.items.map(item => (
                                    <li key={`${item.role}:${item.id}`}>
                                        <strong>{item.role === 'target' ? 'TARGET' : 'CONTEXT'}</strong> {item.qualifiedName}{' '}
                                        <small>{item.path} · {item.characters} chars</small>
                                    </li>
                                ))}
                            </ul>
                            {packet.neighbors && packet.neighbors.length > 0 && (
                                <div className="packet-neighbors" data-testid="packet-neighbors">
                                    <h4>Bounded Neighbors ({packet.neighbors.length})</h4>
                                    <ul className="packet-neighbors-list">
                                        {packet.neighbors.map(n => (
                                            <li key={n.id} className="packet-neighbor-item">
                                                <code>{n.signature}</code>
                                                {n.intent && <span className="packet-neighbor-intent"> — {n.intent}</span>}
                                            </li>
                                        ))}
                                    </ul>
                                </div>
                            )}
                            {packet.omittedNeighbors && packet.omittedNeighbors.length > 0 && (
                                <p className="omissions">Omitted context (budget): {packet.omittedNeighbors.join(', ')}</p>
                            )}
                            {packet.prompt && (
                                <details className="packet-prompt-details" data-testid="packet-prompt-details">
                                    <summary>Exact Forge Prompt ({packet.estimatedInputTokens} tokens)</summary>
                                    <pre className="exact-prompt-preview" data-testid="exact-prompt-preview">{packet.prompt}</pre>
                                </details>
                            )}
                        </>}
                    </section>
                    {generation && <div className="generation-activity"><span className="spinner" />{generation}<button className="secondary" onClick={() => vscode?.postMessage({ type: 'cancelGeneration', unitId: unit.id })}>Cancel</button></div>}
                    {proposal?.unitId === unit.id && <section className="proposal-review">
                        <h3>Confined proposal</h3>
                        {(proposal.retryCount !== undefined || proposal.maxRevisions !== undefined) && (
                            <div className="proposal-attempt-banner" data-testid="proposal-attempt-banner">
                                Attempt {proposal.retryCount ?? 1} of {proposal.maxRevisions ?? 3}
                            </div>
                        )}
                        {proposal.staleMessage && <p className="error">{proposal.staleMessage}</p>}
                        <textarea
                            className="slate-proposal-candidate-editor"
                            data-testid="proposal-candidate-editor"
                            value={candidateCode}
                            onChange={e => setCandidateCode(e.target.value)}
                            spellCheck={false}
                            rows={Math.min(18, Math.max(6, candidateCode.split('\n').length + 1))}
                        />
                        {candidateVerification && candidateVerification.proposalId === proposal.id && (
                            <div
                                className={`candidate-verification-status candidate-verification-status--${candidateVerification.passed ? 'passed' : 'failed'}`}
                                data-testid="candidate-verification-badge"
                            >
                                <span>{candidateVerification.passed ? '✓ Scratch verification passed' : '✗ Scratch verification failed'}</span>
                                {candidateVerification.details && <p className="candidate-verification-details">{candidateVerification.details}</p>}
                            </div>
                        )}
                        <ul className="proposal-checks">{proposal.checks.map(check => <li key={check}>✓ {check}</li>)}</ul>
                        <div className="proposal-actions">
                            <button
                                type="button"
                                className="primary"
                                data-testid="accept-candidate-button"
                                disabled={Boolean(proposal.staleMessage)}
                                onClick={() => vscode?.postMessage({
                                    type: 'acceptProposal',
                                    proposalId: proposal.id,
                                    ...(candidateCode !== proposal.candidate ? { editedCandidate: candidateCode } : {}),
                                })}
                            >
                                Accept WorkspaceEdit
                            </button>
                            <button
                                type="button"
                                className="secondary"
                                data-testid="verify-candidate-button"
                                onClick={() => vscode?.postMessage({
                                    type: 'verifyCandidate',
                                    proposalId: proposal.id,
                                    candidate: candidateCode,
                                })}
                            >
                                Verify Draft (Scratch)
                            </button>
                            {onDiscardProposal && (
                                <button
                                    type="button"
                                    className="secondary danger"
                                    data-testid="discard-candidate-button"
                                    onClick={onDiscardProposal}
                                >
                                    Discard
                                </button>
                            )}
                        </div>
                        <div className="proposal-revision-section">
                            <h4>Regenerate with feedback</h4>
                            <textarea
                                className="proposal-feedback-input"
                                data-testid="proposal-feedback-input"
                                placeholder="Revision guidance or notes (e.g. handle negative numbers, keep <=60 lines)..."
                                value={revisionFeedback}
                                onChange={e => setRevisionFeedback(e.target.value)}
                                rows={2}
                            />
                            <div className="proposal-revision-buttons">
                                <button
                                    type="button"
                                    className="secondary"
                                    data-testid="regenerate-feedback-button"
                                    disabled={!packet}
                                    onClick={() => vscode?.postMessage({
                                        type: 'generate',
                                        unitId: unit.id,
                                        forge: true,
                                        boundInputs: true,
                                        retryFeedback: revisionFeedback,
                                        occurrence: packet?.occurrence,
                                    })}
                                >
                                    Regenerate with feedback
                                </button>
                                <button
                                    type="button"
                                    className="secondary"
                                    data-testid="try-revisions-button"
                                    onClick={() => vscode?.postMessage({
                                        type: 'tryRevisions',
                                        nodeId: unit.id,
                                        maxRevisions: 3,
                                    })}
                                >
                                    Try up to 3 revisions
                                </button>
                            </div>
                        </div>
                    </section>}
                    {!generation && (!proposal || proposal.unitId !== unit.id) && (
                        <div className="generation-launch-actions" style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', margin: '8px 0' }}>
                            <button disabled={!packet} onClick={() => vscode?.postMessage({ type: 'generate', unitId: unit.id, occurrence: packet?.occurrence })}>
                                Generate with llama.cpp
                            </button>
                            <button className="secondary" data-testid="try-revisions-initial-button" onClick={() => vscode?.postMessage({ type: 'tryRevisions', nodeId: unit.id, maxRevisions: 3 })}>
                                Try up to 3 revisions
                            </button>
                        </div>
                    )}
                    {accepted && <button className="secondary" onClick={() => vscode?.postMessage({ type: 'undoAccepted' })}>Undo accepted edit</button>}
                    <button className="secondary" onClick={() => vscode?.postMessage({ type: 'reveal', unitId: unit.id, focus: true })}>
                        Open node file
                    </button>
                    <section className="harness-inspector__verification">
                        <h3>Verification & JPL-60 Quality</h3>
                        {node.data.verification ? (
                            <div className={`verification-summary verification-summary--${node.data.verification.state}`}>
                                <div className="verification-summary__header">
                                    <span className={`verification-badge verification-badge--${node.data.verification.state}`} data-testid="inspector-verification-badge">
                                        {verificationBadgeLabel(node.data.verification.state)}
                                    </span>
                                    {node.data.verification.testsTotal !== undefined && (
                                        <span className="verification-summary__tests">
                                            {node.data.verification.testsPassed ?? 0}/{node.data.verification.testsTotal} pytest checks passed
                                        </span>
                                    )}
                                </div>
                                {node.data.verification.survivingMutants !== undefined && (
                                    <div className="verification-summary__mutation">
                                        Mutmut mutation: {node.data.verification.survivingMutants} surviving / {node.data.verification.totalMutants ?? node.data.verification.survivingMutants} mutants
                                    </div>
                                )}
                                {node.data.verification.diagnostics && node.data.verification.diagnostics.length > 0 && (
                                    <ul className="verification-summary__diagnostics">
                                        {node.data.verification.diagnostics.map((d, i) => <li key={i}>{d}</li>)}
                                    </ul>
                                )}
                                {node.data.verification.mutantDiff && (
                                    <details className="verification-summary__diff">
                                        <summary>Surviving Mutant Diff</summary>
                                        <pre><code>{node.data.verification.mutantDiff}</code></pre>
                                    </details>
                                )}
                                {node.data.verification.traceback && (
                                    <details className="verification-summary__traceback">
                                        <summary>Failure Traceback</summary>
                                        <pre><code>{node.data.verification.traceback}</code></pre>
                                    </details>
                                )}
                            </div>
                        ) : (
                            <p style={{ color: 'var(--strata-text-secondary)', fontSize: '11px', margin: '4px 0 8px' }}>Node has not been verified yet.</p>
                        )}
                        <div className="harness-inspector__actions">
                            <button
                                className="secondary"
                                data-testid="btn-verify-node"
                                onClick={() => vscode?.postMessage({ type: 'verifyNode', unitId: unit.id })}
                            >
                                Verify Node
                            </button>
                            <button
                                className="secondary"
                                data-testid="btn-try-revisions"
                                onClick={() => vscode?.postMessage({ type: 'tryRevisions', unitId: unit.id, maxRevisions: 3 })}
                            >
                                Try up to 3 revisions
                            </button>
                        </div>
                    </section>
                    <section className="harness-inspector__guardrails" data-testid="inspector-guardrails-section">
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
                            <h3 style={{ margin: 0 }}>Guardrails & Cases</h3>
                            <button
                                className="secondary"
                                data-testid="btn-run-guardrails"
                                onClick={() => vscode?.postMessage({ type: 'action', action: { kind: 'runGuardrails', targetNodeId: unit.id } })}
                                style={{ padding: '2px 8px', fontSize: '11px' }}
                            >
                                ▶ Run Guardrails
                            </button>
                        </div>
                        {node.data.guardrails && (
                            <div className={`guardrails-banner guardrails-banner--${node.data.guardrails.passed ? 'passed' : 'failed'}`} data-testid="guardrails-banner">
                                <strong>{node.data.guardrails.passed ? 'All Guardrails Pass ✓' : 'Guardrails Failed ✗'}</strong>
                                <span style={{ fontSize: '11px', display: 'block', marginTop: '2px' }}>
                                    {node.data.guardrails.nodeCases.passed}/{node.data.guardrails.nodeCases.total} node checks passed,
                                    {' '}{node.data.guardrails.affectedFlows.reduce((a, f) => a + f.passedCases, 0)}/{node.data.guardrails.affectedFlows.reduce((a, f) => a + f.totalCases, 0)} flow cases passed
                                </span>
                                {!node.data.guardrails.passed && (
                                    <ul className="guardrails-failures">
                                        {node.data.guardrails.nodeCases.failures.map((f, i) => <li key={`n_${i}`}>{f}</li>)}
                                        {node.data.guardrails.affectedFlows.flatMap(f => f.failures.map((fail, i) => <li key={`f_${f.flowId}_${i}`}>{f.flowName}: {fail.error}</li>))}
                                    </ul>
                                )}
                            </div>
                        )}
                        <div className="guardrails-cases">
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', margin: '8px 0 4px' }}>
                                <strong style={{ fontSize: '11px' }}>Node Cases ({node.data.cases?.length ?? 0})</strong>
                                <button
                                    className="secondary"
                                    data-testid="btn-add-node-case"
                                    onClick={() => {
                                        const caseId = `case_${Date.now().toString(36)}`;
                                        vscode?.postMessage({
                                            type: 'action',
                                            action: {
                                                kind: 'saveCase',
                                                targetNodeId: unit.id,
                                                case: { id: caseId, inputs: {}, expected: null, description: 'New test case' },
                                            },
                                        });
                                    }}
                                    style={{ padding: '1px 6px', fontSize: '10px' }}
                                >
                                    + Add Case
                                </button>
                            </div>
                            {(!node.data.cases || node.data.cases.length === 0) ? (
                                <p style={{ color: 'var(--strata-text-secondary)', fontSize: '11px', margin: '2px 0 6px' }}>No cases saved on this node.</p>
                            ) : (
                                <ul className="guardrails-case-list" data-testid="node-case-list">
                                    {node.data.cases.map((c, i) => {
                                        const caseObj = typeof c === 'object' && c !== null ? c as TestCase : { id: `case_${i + 1}`, inputs: {}, expected: c };
                                        return (
                                            <li key={caseObj.id ?? i} className="guardrails-case-item">
                                                <div className="guardrails-case-item__header">
                                                    <span className="case-title">{caseObj.description || caseObj.id || `Case ${i + 1}`}</span>
                                                    <button
                                                        className="secondary"
                                                        data-testid={`btn-delete-case-${caseObj.id}`}
                                                        onClick={() => vscode?.postMessage({ type: 'action', action: { kind: 'deleteCase', targetNodeId: unit.id, caseId: caseObj.id } })}
                                                        style={{ padding: '0 4px', fontSize: '10px' }}
                                                    >
                                                        ✕
                                                    </button>
                                                </div>
                                                <div className="case-detail">
                                                    <code>inputs: {JSON.stringify(caseObj.inputs)}</code>
                                                    {caseObj.expected !== undefined && <code>expected: {JSON.stringify(caseObj.expected)}</code>}
                                                    {caseObj.error && <code className="case-error">error: {caseObj.error}</code>}
                                                </div>
                                            </li>
                                        );
                                    })}
                                </ul>
                            )}
                        </div>
                        {node.data.usage?.callSites?.some(s => s.flowId) && (
                            <div className="guardrails-affected-flows" data-testid="guardrails-affected-flows">
                                <strong style={{ fontSize: '11px', display: 'block', margin: '8px 0 4px' }}>
                                    Affected Flows ({[...new Set(node.data.usage.callSites.filter(s => s.flowId).map(s => s.flowId))].length})
                                </strong>
                                <ul className="affected-flow-list">
                                    {[...new Set(node.data.usage.callSites.filter(s => s.flowId).map(s => s.flowId))].map(fId => {
                                        const flowDoc = snapshot.flows?.find(f => f.id === fId);
                                        const flowCaseCount = flowDoc?.flow?.cases?.length ?? (Array.isArray((flowDoc?.flow?.extra as any)?.cases) ? (flowDoc?.flow?.extra as any).cases.length : 0);
                                        const flowSummary = node.data.guardrails?.affectedFlows.find(f => f.flowId === fId);
                                        return (
                                            <li key={fId} className="affected-flow-item" onClick={() => onEnterFlow(fId!)}>
                                                <span className="flow-name">{flowDoc?.flow?.name || fId}</span>
                                                <span className="flow-case-count">{flowCaseCount} case(s)</span>
                                                {flowSummary && (
                                                    <span className={`flow-status flow-status--${flowSummary.failedCases === 0 ? 'passed' : 'failed'}`}>
                                                        {flowSummary.failedCases === 0 ? '✓' : `✗ (${flowSummary.failedCases} failed)`}
                                                    </span>
                                                )}
                                            </li>
                                        );
                                    })}
                                </ul>
                            </div>
                        )}
                    </section>
                </>
            )}
            {!unit && document && document.diagnostics.length > 0 && (
                <div className="harness-inspector__diagnostic">
                    {document.diagnostics.map(item => <p key={`${item.code}:${item.message}`}>{item.message}</p>)}
                </div>
            )}
            {node.data.execution && (
                <section className="harness-inspector__execution" data-testid="inspector-execution-section">
                    <h3>Execution & Values</h3>
                    <div className={`execution-summary execution-summary--${node.data.execution.status}`}>
                        <div className="execution-summary__header">
                            <span className={`execution-badge execution-badge--${node.data.execution.status}`} data-testid="inspector-execution-badge">
                                {node.data.execution.status}
                            </span>
                            {node.data.execution.path && node.data.execution.path.length > 0 && (
                                <span className="execution-summary__path">
                                    Path: [{node.data.execution.path.join(' → ')}]
                                </span>
                            )}
                        </div>
                        {node.data.execution.error && (
                            <div className="execution-summary__error" data-testid="inspector-execution-error">
                                <strong>Error:</strong> {node.data.execution.error}
                            </div>
                        )}
                        {node.data.execution.inputs && Object.keys(node.data.execution.inputs).length > 0 && (
                            <div className="execution-summary__ports">
                                <strong>Inputs:</strong>
                                <ul className="execution-summary__port-list">
                                    {Object.entries(node.data.execution.inputs).map(([port, val]) => (
                                        <li key={port}>
                                            <code>{port}</code>: <span className="val-type">{val.type}</span> = <code className="val-repr">{val.repr}</code>
                                        </li>
                                    ))}
                                </ul>
                            </div>
                        )}
                        {node.data.execution.outputs && Object.keys(node.data.execution.outputs).length > 0 && (
                            <div className="execution-summary__ports">
                                <strong>Outputs:</strong>
                                <ul className="execution-summary__port-list">
                                    {Object.entries(node.data.execution.outputs).map(([port, val]) => (
                                        <li key={port}>
                                            <code>{port}</code>: <span className="val-type">{val.type}</span> = <code className="val-repr">{val.repr}</code>
                                        </li>
                                    ))}
                                </ul>
                            </div>
                        )}
                    </div>
                </section>
            )}
        </aside>
    );
}

function ContextPicker({ candidates, onPick }: { candidates: HarnessUnit[]; onPick(id: string): void }) {
    const [query, setQuery] = useState('');
    const [open, setOpen] = useState(false);
    const [index, setIndex] = useState(0);
    const ranked = useMemo(() => rankPalette(candidates.map(candidate => ({
        id: candidate.id,
        label: candidate.qualifiedName,
        detail: candidate.signature,
        keywords: typeof candidate.annotation?.intent === 'string' ? candidate.annotation.intent : undefined,
        group: 'node' as const,
    })), query).slice(0, 8), [candidates, query]);
    useEffect(() => setIndex(0), [query]);
    const pick = (id: string | undefined) => {
        if (!id) return;
        onPick(id);
        setQuery('');
        setOpen(false);
    };
    return <div className="context-picker">
        <input
            aria-label="Add context"
            placeholder="Add context… (type to search nodes)"
            value={query}
            onFocus={() => setOpen(true)}
            onBlur={() => window.setTimeout(() => setOpen(false), 120)}
            onChange={event => { setQuery(event.target.value); setOpen(true); }}
            onKeyDown={event => {
                if (event.key === 'ArrowDown') { event.preventDefault(); setIndex(current => Math.min(ranked.length - 1, current + 1)); }
                if (event.key === 'ArrowUp') { event.preventDefault(); setIndex(current => Math.max(0, current - 1)); }
                if (event.key === 'Enter') { event.preventDefault(); pick(ranked[index]?.id); }
                if (event.key === 'Escape') setOpen(false);
            }}
            autoComplete="off"
            spellCheck={false}
        />
        {open && <ul role="listbox" aria-label="Context candidates">
            {ranked.map((entry, position) => <li
                key={entry.id}
                role="option"
                aria-selected={position === index}
                onMouseDown={event => { event.preventDefault(); pick(entry.id); }}
            >
                <span>{entry.label}</span>
                {entry.keywords && <small>{entry.keywords}</small>}
            </li>)}
            {ranked.length === 0 && <li className="palette__empty">No matching nodes.</li>}
        </ul>}
    </div>;
}

type BoardMenuState = {
    screenX: number;
    screenY: number;
    flowX: number;
    flowY: number;
    node: Node<SlateNodeData> | null;
    /** A right-clicked context edge: dependency → consumer. */
    edge?: { dependency: string; consumer: string };
    /** A right-clicked data wire (flow endpoints). */
    wire?: { from: string; to: string; warning?: string };
};

function BoardContextMenu({ menu, snapshot, scope, onClose, onFit, onArrange, onSelect, onEnterFlow, onGoTo, onFindRefs, onAdd, onPinOverlay }: {
    menu: BoardMenuState;
    snapshot: HarnessSnapshot;
    scope: CanvasScope;
    onClose(): void;
    onFit(): void;
    onArrange(): void;
    onSelect(id: string): void;
    onEnterFlow(flowId: string): void;
    onGoTo(target: string): void;
    onFindRefs(target: string): void;
    onAdd(x: number, y: number): void;
    onPinOverlay(targetId: string): void;
}) {
    const node = menu.node;
    const data = node?.data;
    const unit = data?.kind !== 'ref' && data?.kind !== 'instance' ? data?.unit : undefined;
    const note = data?.note;
    const act = (action: Record<string, unknown>) => {
        vscode?.postMessage({ type: 'action', revision: snapshot.revision, action: { ...(scope.flow ? { flow: scope.flow } : {}), ...action } });
        onClose();
    };
    const createNote = (attachedTo: string | null) => {
        vscode?.postMessage({
            type: 'noteCreate', revision: snapshot.revision,
            x: menu.flowX, y: menu.flowY, attachedTo,
        });
        onClose();
    };
    const label = menu.edge ? 'Context edge actions' : menu.wire ? 'Wire actions' : node ? `${data!.kind} actions` : 'Board actions';
    return <div
        className="board-context-menu"
        role="menu"
        aria-label={label}
        style={{ left: Math.min(menu.screenX, window.innerWidth - 240), top: Math.min(menu.screenY, window.innerHeight - 260) }}
    >
        {menu.edge && <>
            <div className="board-context-menu__label">{menu.edge.dependency} → {menu.edge.consumer}</div>
            <button role="menuitem" className="danger" onClick={() => act({
                kind: 'setContext', consumer: menu.edge!.consumer, dependency: menu.edge!.dependency, enabled: false,
            })}>Remove context</button>
        </>}
        {menu.wire && <>
            <div className="board-context-menu__label">{menu.wire.from} → {menu.wire.to}</div>
            {menu.wire.warning && <div className="board-context-menu__warning" role="note">⚠ Type mismatch: {menu.wire.warning}</div>}
            <button role="menuitem" onClick={() => act({ kind: 'addViewer', from: menu.wire!.from, x: menu.flowX + 40, y: menu.flowY + 20 })}>Pin viewer to this wire</button>
            <button role="menuitem" className="danger" onClick={() => act({ kind: 'disconnectData', from: menu.wire!.from, to: menu.wire!.to })}>Remove wire</button>
        </>}
        {!node && !menu.edge && !menu.wire && <>
            <button role="menuitem" onClick={() => { onAdd(menu.flowX, menu.flowY); onClose(); }}>Add node…</button>
            <button role="menuitem" onClick={() => act({ kind: 'addInstance', value: '0', x: menu.flowX, y: menu.flowY })}>Add value</button>
            <button role="menuitem" onClick={() => act({ kind: 'addViewer', x: menu.flowX, y: menu.flowY })}>Add viewer</button>
            {!scope.flow && <>
                <button role="menuitem" onClick={() => act({ kind: 'createNode', x: menu.flowX, y: menu.flowY })}>New node file…</button>
                <button role="menuitem" onClick={() => act({ kind: 'createPlaceholder', x: menu.flowX, y: menu.flowY })}>New placeholder…</button>
                <button role="menuitem" onClick={() => act({ kind: 'createFlow', x: menu.flowX, y: menu.flowY })}>New flow…</button>
                <button role="menuitem" onClick={() => createNote(null)}>New board note</button>
            </>}
            <button role="menuitem" onClick={() => { onFit(); onClose(); }}>Fit to view</button>
            <button role="menuitem" onClick={() => { onArrange(); onClose(); }}>Auto arrange</button>
            {!scope.flow && <button role="menuitem" onClick={() => act({ kind: 'refreshIndex' })}>Refresh source index</button>}
        </>}
        {unit && <>
            <div className="board-context-menu__label">{unit.qualifiedName}</div>
            <button role="menuitem" onClick={() => { onPinOverlay(node!.id); onClose(); }}>Pin overlay note (C)</button>
            <button role="menuitem" onClick={() => createNote(unit.id)}>Add note attached here</button>
            <button role="menuitem" onClick={() => { onFindRefs(unit.id); onClose(); }}>Find references</button>
            <button role="menuitem" onClick={() => {
                vscode?.postMessage({ type: 'reveal', unitId: unit.id, focus: true });
                onClose();
            }}>Open node file</button>
            {['function', 'method'].includes(unit.kind) && <button role="menuitem" onClick={() => {
                vscode?.postMessage({ type: 'generate', unitId: unit.id });
                onClose();
            }}>Generate implementation</button>}
            <button role="menuitem" className="danger" onClick={() => act({ kind: 'deleteItems', ids: [data?.path ?? unit.id], mode: 'deleteDefinition', prompt: true })}>Delete node file…</button>
        </>}
        {(data?.kind === 'ref' || data?.kind === 'instance') && <>
            <div className="board-context-menu__label">{data.target}</div>
            <button role="menuitem" onClick={() => { onPinOverlay(node!.id); onClose(); }}>Pin overlay note (C)</button>
            {data.flowId && <button role="menuitem" onClick={() => { onEnterFlow(data.flowId!); onClose(); }}>Open flow</button>}
            {!data.broken && <button role="menuitem" onClick={() => { onGoTo(data.target!); onClose(); }}>Go to definition</button>}
            {!data.broken && <button role="menuitem" onClick={() => { onFindRefs(data.target!); onClose(); }}>Find references</button>}
            {data.target && !data.broken && !data.flowId && !data.target.startsWith('lib:') && <button role="menuitem" onClick={() => act({ kind: 'makeUnique', id: node!.id })}>Make unique</button>}
            {data.unit && ['function', 'method'].includes(data.unit.kind) && data.path && <button role="menuitem" onClick={() => {
                vscode?.postMessage({ type: 'generate', unitId: data.target });
                onClose();
            }}>Generate body</button>}
            <button role="menuitem" className="danger" onClick={() => act({ kind: 'deleteItems', ids: [node!.id] })}>
                {data.kind === 'ref' ? 'Delete reference' : 'Remove from flow'}
            </button>
            {data.target && !data.broken && !data.flowId && !data.target.startsWith('lib:') && <button role="menuitem" className="danger" onClick={() => act({ kind: 'deleteItems', ids: [node!.id], mode: 'deleteDefinition', prompt: true })}>
                Delete node file…
            </button>}
        </>}
        {data?.kind === 'group' && <>
            <div className="board-context-menu__label">{data.label}</div>
            {(data.outputs ?? []).filter(p => p.name !== '+').map(port => (
                <React.Fragment key={port.id}>
                    <button role="menuitem" onClick={() => act({ kind: 'renameFlowPort', flow: scope.flow, direction: 'input', oldName: port.name })}>Rename input “{port.name}”…</button>
                    <button role="menuitem" className="danger" onClick={() => act({ kind: 'deleteFlowPort', flow: scope.flow, direction: 'input', name: port.name })}>Delete input “{port.name}”</button>
                </React.Fragment>
            ))}
            {(data.inputs ?? []).filter(p => p.name !== '+').map(port => (
                <React.Fragment key={port.id}>
                    <button role="menuitem" onClick={() => act({ kind: 'renameFlowPort', flow: scope.flow, direction: 'output', oldName: port.name })}>Rename output “{port.name}”…</button>
                    <button role="menuitem" className="danger" onClick={() => act({ kind: 'deleteFlowPort', flow: scope.flow, direction: 'output', name: port.name })}>Delete output “{port.name}”</button>
                </React.Fragment>
            ))}
        </>}
        {data?.kind === 'placeholder' && <>
            <div className="board-context-menu__label">{data.label}</div>
            {data.resolvesTo && <button role="menuitem" onClick={() => act({ kind: 'placeholderToRef', id: node!.id })}>Convert to reference</button>}
            <button role="menuitem" onClick={() => act({ kind: 'placeholderToNode', id: node!.id })}>Create node…</button>
            <button role="menuitem" className="danger" onClick={() => act({ kind: 'deleteItems', ids: [node!.id] })}>Delete placeholder</button>
        </>}
        {data?.kind === 'flow' && <>
            <div className="board-context-menu__label">flows/{data.flowId}</div>
            <button role="menuitem" onClick={() => { onPinOverlay(node!.id); onClose(); }}>Pin overlay note (C)</button>
            <button role="menuitem" onClick={() => { onEnterFlow(data.flowId!); onClose(); }}>Open flow</button>
            <button role="menuitem" onClick={() => { onFindRefs(data.flowId!); onClose(); }}>Find references</button>
            <button role="menuitem" className="danger" onClick={() => act({ kind: 'deleteFlow', id: data.flowId })}>Delete flow…</button>
        </>}
        {data?.kind === 'value' && <button role="menuitem" className="danger" onClick={() => act({ kind: 'deleteItems', ids: [node!.id] })}>Delete value</button>}
        {data?.kind === 'viewer' && <button role="menuitem" className="danger" onClick={() => act({ kind: 'deleteItems', ids: [node!.id] })}>Unpin viewer</button>}
        {data?.kind === 'region' && <>
            <div className="board-context-menu__label">{data.regionBadge ?? 'REGION'} · {data.label}</div>
            {(data.childFlows ?? []).map(cf => (
                <button key={cf} role="menuitem" onClick={() => { onEnterFlow(cf); onClose(); }}>Open flow {cf}</button>
            ))}
            <button role="menuitem" className="danger" onClick={() => act({ kind: 'removeRegion', regionId: node!.id })}>Remove region</button>
        </>}
        {note && <>
            <div className="board-context-menu__label">{note.title}</div>
            <button role="menuitem" onClick={() => { onSelect(note.id); onClose(); }}>Edit board note</button>
            <button role="menuitem" className="danger" onClick={() => {
                vscode?.postMessage({ type: 'noteDelete', revision: snapshot.revision, noteId: note.id });
                onClose();
            }}>Delete board note</button>
        </>}
    </div>;
}

type PaletteEntry = Rankable & { id: string; run(): void };

const GROUP_LABELS: Record<PaletteEntry['group'], string> = {
    selection: 'Selected', canvas: 'Canvas', node: 'Go to', search: 'Search',
};

function CommandPalette({ items, query, setQuery, onClose, label = 'Command palette', placeholder }: {
    items: PaletteEntry[];
    query: string;
    setQuery(value: string): void;
    onClose(): void;
    label?: string;
    placeholder?: string;
}) {
    const [index, setIndex] = useState(0);
    const ranked = useMemo(() => rankPalette(items, query).slice(0, 60), [items, query]);
    const list = useRef<HTMLUListElement | null>(null);
    useEffect(() => setIndex(0), [query]);
    useEffect(() => {
        list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
    }, [index]);
    const run = (entry: PaletteEntry | undefined) => {
        if (!entry) return;
        onClose();
        entry.run();
    };
    return <div className="palette-backdrop" onMouseDown={onClose}>
        <div className="palette" role="dialog" aria-label={label} onMouseDown={event => event.stopPropagation()}>
            <input
                autoFocus
                aria-label={`${label} input`}
                placeholder={placeholder ?? 'Type a command, a node name, or text to search code…'}
                value={query}
                onChange={event => setQuery(event.target.value)}
                onKeyDown={event => {
                    if (event.key === 'ArrowDown') { event.preventDefault(); setIndex(current => Math.min(ranked.length - 1, current + 1)); }
                    if (event.key === 'ArrowUp') { event.preventDefault(); setIndex(current => Math.max(0, current - 1)); }
                    if (event.key === 'Enter') { event.preventDefault(); run(ranked[index]); }
                    if (event.key === 'Escape') { event.preventDefault(); onClose(); }
                }}
                autoComplete="off"
                spellCheck={false}
            />
            <ul role="listbox" aria-label="Commands" ref={list}>
                {ranked.map((entry, position) => <li
                    key={entry.id}
                    role="option"
                    aria-selected={position === index}
                    onMouseEnter={() => setIndex(position)}
                    onClick={() => run(entry)}
                >
                    <span>{entry.label}</span>
                    <small>{entry.detail ?? GROUP_LABELS[entry.group]}</small>
                </li>)}
                {ranked.length === 0 && <li className="palette__empty">Nothing matches.</li>}
            </ul>
        </div>
    </div>;
}

/** Left panel: nodes by folder, flows, and read-only library units. Click to find, drag onto the canvas to place. */
function LibrarySidebar({ snapshot, onPick, onAddLibrary }: { snapshot: HarnessSnapshot; onPick(target: string): void; onAddLibrary(): void }) {
    const [query, setQuery] = useState('');
    const entries = useMemo(() => [...callables(snapshot)].map(([id, item]) => ({
        id,
        label: item.group === 'library' ? item.signature.name : id,
        detail: item.detail,
        keywords: typeof item.unit?.annotation?.intent === 'string' ? item.unit.annotation.intent : undefined,
        group: 'node' as const,
        kind: item.group,
    })), [snapshot]);
    const shown = query.trim() ? rankPalette(entries, query) : entries;
    const section = (kind: 'node' | 'flow' | 'library', title: string) => {
        const items = shown.filter(entry => entry.kind === kind);
        if (!items.length) return null;
        let folder: string | null = null;
        return <section key={kind}>
            <h2>{title}</h2>
            <ul>{items.flatMap(entry => {
                const entryFolder = kind === 'node' && entry.id.includes('/') ? entry.id.slice(0, entry.id.lastIndexOf('/')) : kind === 'library' ? entry.detail.split(' · ')[0] : '';
                const header = entryFolder !== folder && entryFolder && !query.trim()
                    ? [<li key={`h:${entryFolder}`} className="library__folder">{kind === 'node' ? `${entryFolder}/` : entryFolder}</li>] : [];
                folder = entryFolder;
                return [...header, <li
                    key={entry.id}
                    draggable
                    title={entry.keywords ?? entry.detail}
                    onDragStart={event => { event.dataTransfer.setData('application/slate-target', entry.id); event.dataTransfer.effectAllowed = 'copy'; }}
                    onClick={() => onPick(entry.id)}
                >
                    <span>{entry.label.split('/').pop()}</span>
                    <small>{entry.keywords ?? entry.detail}</small>
                </li>];
            })}</ul>
        </section>;
    };
    return <aside className="library" aria-label="Library">
        <input aria-label="Filter library" placeholder="Filter nodes, flows, library…" value={query} onChange={event => setQuery(event.target.value)} spellCheck={false} />
        {section('node', 'Nodes')}
        {section('flow', 'Flows')}
        {section('library', 'Library (read-only)')}
        {shown.length === 0 && <p className="library__empty">Nothing matches.</p>}
        <button className="secondary" onClick={onAddLibrary}>Add library file…</button>
    </aside>;
}

function NodeHealthReport({ snapshot, onNavigate, onClose }: {
    snapshot: HarnessSnapshot;
    onNavigate(target: string): void;
    onClose(): void;
}) {
    const report = useMemo(() => buildNodeHealthReport(snapshot), [snapshot]);
    const [diffPair, setDiffPair] = useState<{ leftId: string; rightId: string } | null>(null);
    const dialogRef = useRef<HTMLElement | null>(null);
    useEffect(() => {
        const previousActive = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const firstButton = dialogRef.current?.querySelector<HTMLElement>('button');
        (firstButton ?? dialogRef.current)?.focus();
        return () => {
            const fallback = document.querySelector<HTMLElement>('.harness-health-toggle');
            const target = previousActive && previousActive.isConnected && previousActive !== document.body
                ? previousActive
                : fallback;
            target?.focus();
        };
    }, []);
    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                onClose();
                return;
            }
            if (event.key === 'Tab') {
                const focusable = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled), [tabindex]:not([tabindex="-1"])') ?? []);
                event.preventDefault();
                event.stopPropagation();
                if (focusable.length === 0) {
                    dialogRef.current?.focus();
                    return;
                }
                const active = document.activeElement as HTMLElement | null;
                const index = active ? focusable.indexOf(active) : -1;
                const nextIndex = event.shiftKey
                    ? (index <= 0 ? focusable.length - 1 : index - 1)
                    : (index === -1 || index === focusable.length - 1 ? 0 : index + 1);
                focusable[nextIndex].focus();
            }
        };
        window.addEventListener('keydown', onKey, true);
        return () => window.removeEventListener('keydown', onKey, true);
    }, [onClose]);
    const sourceOf = (id: string) => snapshot.documents.find(doc => nodeIdOf(doc.path) === id)?.source ?? '';
    const diffLines = useMemo(() => diffPair ? diffNodeCode(sourceOf(diffPair.leftId), sourceOf(diffPair.rightId)) : [], [diffPair, snapshot]);
    return (
        <div className="health-backdrop" onMouseDown={onClose}>
            <section ref={dialogRef} tabIndex={-1} className="health-report" role="dialog" aria-modal="true" aria-label="Node health report" onMouseDown={event => event.stopPropagation()}>
                <header className="health-report__header">
                    <div>
                        <h2>Node health report</h2>
                        <span className="health-report__badge">Read-only</span>
                    </div>
                    <button aria-label="Close health report" onClick={onClose}>×</button>
                </header>
                <div className="health-report__body">
                    <div className="health-report__caveats" role="note" aria-label="Analysis coverage caveats">
                        <strong>Coverage gaps — “no known references” is never safe to delete automatically</strong>
                        <ul>
                            {report.caveats.map(caveat => <li key={caveat}>{caveat}</li>)}
                        </ul>
                    </div>
                    <section className="health-report__section" aria-label="Unreferenced candidates">
                        <h3>No known references ({report.unreferenced.length})</h3>
                        <p>Definitions with no static flow instance, canvas reference, or indexed call. Review manually; do not assume safe to delete.</p>
                        {report.unreferenced.length === 0 && <p className="health-report__empty">Every indexed definition has at least one static reference.</p>}
                        {report.unreferenced.length > 0 && <ul className="health-report__list">
                            {report.unreferenced.map(item => (
                                <li key={item.nodeId} className="health-report__item">
                                    <div>
                                        <strong>{item.nodeId}</strong>
                                        <code>{item.signature ?? item.name}</code>
                                        {item.intent && <small>{item.intent}</small>}
                                        {item.contextOnlyBy.length > 0 && (
                                            <small className="health-report__context-note">Prompt context only for: {item.contextOnlyBy.join(', ')}</small>
                                        )}
                                    </div>
                                    <button className="secondary" onClick={() => { onNavigate(item.nodeId); onClose(); }}>Go to {item.nodeId}</button>
                                </li>
                            ))}
                        </ul>}
                    </section>
                    <section className="health-report__section" aria-label="Exact duplicates">
                        <h3>Exact duplicates ({report.exactDuplicates.length})</h3>
                        <p>Definitions with identical normalized Python body (ignoring comments, docstrings, whitespace, and function/parameter names).</p>
                        {report.exactDuplicates.length === 0 && <p className="health-report__empty">No exact duplicates detected.</p>}
                        {report.exactDuplicates.length > 0 && <ul className="health-report__list">
                            {report.exactDuplicates.map(group => (
                                <li key={group.nodeIds.join('::')} className="health-report__item">
                                    <div>
                                        <strong>{group.nodeIds.join(' = ')}</strong>
                                        <code>{group.normalizedCode.split('\n')[0]}</code>
                                    </div>
                                    <div className="health-report__item-actions">
                                        {group.nodeIds.map(id => (
                                            <button key={id} className="secondary" onClick={() => { onNavigate(id); onClose(); }}>Go to {id}</button>
                                        ))}
                                        <button onClick={() => setDiffPair({ leftId: group.nodeIds[0], rightId: group.nodeIds[1] })}>
                                            Compare {group.nodeIds[0]} vs {group.nodeIds[1]}
                                        </button>
                                    </div>
                                </li>
                            ))}
                        </ul>}
                    </section>
                    <section className="health-report__section" aria-label="Architecture hubs and cycles" data-testid="health-architecture-section">
                        <h3>Architecture Hubs &amp; Cycles</h3>
                        <p>
                            Core/Shared hubs: <strong>{report.hubs.length}</strong> · Unit cycles: <strong>{report.unitCycles.length}</strong> · Module cycles: <strong>{report.moduleCycles.length}</strong> · Critical hub share: <strong>{Math.round(report.criticalHubShare * 100)}%</strong>
                        </p>
                        {report.hubs.length > 0 && (
                            <ul className="health-report__list">
                                {report.hubs.slice(0, 10).map(hub => (
                                    <li key={hub.nodeId} className="health-report__item">
                                        <div>
                                            <strong>{hub.nodeId}</strong>
                                            <code>{hub.visibility.toUpperCase()} · blastRadius={hub.blastRadius} · fanIn={hub.fanIn}</code>
                                        </div>
                                        <button className="secondary" onClick={() => { onNavigate(hub.nodeId); onClose(); }}>Go to {hub.nodeId}</button>
                                    </li>
                                ))}
                            </ul>
                        )}
                        {(report.unitCycles.length > 0 || report.moduleCycles.length > 0) && (
                            <ul className="health-report__list">
                                {[...report.unitCycles, ...report.moduleCycles].map(c => (
                                    <li key={c.id} className="health-report__item">
                                        <div>
                                            <strong>{c.scope} cycle</strong>
                                            <code>{c.members.join(' ↔ ')}</code>
                                        </div>
                                    </li>
                                ))}
                            </ul>
                        )}
                    </section>
                    <section className="health-report__section" aria-label="Near duplicates">
                        <h3>Near duplicates ({report.nearDuplicates.length})</h3>
                        <p>Heuristic structural similarity across multi-line definitions.</p>
                        {report.nearDuplicates.length === 0 && <p className="health-report__empty">No near duplicates detected.</p>}
                        {report.nearDuplicates.length > 0 && <ul className="health-report__list">
                            {report.nearDuplicates.map(pair => (
                                <li key={`${pair.leftId}::${pair.rightId}`} className="health-report__item">
                                    <div>
                                        <strong>{pair.leftId} ↔ {pair.rightId}</strong>
                                        <span className="health-report__similarity">{Math.round(pair.similarity * 100)}% similar</span>
                                    </div>
                                    <div className="health-report__item-actions">
                                        <button className="secondary" onClick={() => { onNavigate(pair.leftId); onClose(); }}>Go to {pair.leftId}</button>
                                        <button className="secondary" onClick={() => { onNavigate(pair.rightId); onClose(); }}>Go to {pair.rightId}</button>
                                        <button onClick={() => setDiffPair({ leftId: pair.leftId, rightId: pair.rightId })}>
                                            Compare {pair.leftId} vs {pair.rightId}
                                        </button>
                                    </div>
                                </li>
                            ))}
                        </ul>}
                    </section>
                    {diffPair && (
                        <section className="health-report__diff" aria-label={`Diff ${diffPair.leftId} vs ${diffPair.rightId}`}>
                            <header>
                                <strong>Diff: {diffPair.leftId} vs {diffPair.rightId} (read-only)</strong>
                                <div className="health-report__item-actions">
                                    <button className="secondary" onClick={() => { onNavigate(diffPair.leftId); onClose(); }}>Go to {diffPair.leftId}</button>
                                    <button className="secondary" onClick={() => { onNavigate(diffPair.rightId); onClose(); }}>Go to {diffPair.rightId}</button>
                                    <button className="secondary" aria-label="Close diff" onClick={() => setDiffPair(null)}>Close diff</button>
                                </div>
                            </header>
                            <pre className="health-report__diff-code">{diffLines.map((line, idx) => (
                                <div key={idx} className={`diff-line diff-line--${line.kind}`}>
                                    <span className="diff-line__num">{line.leftLine ?? ''}</span>
                                    <span className="diff-line__num">{line.rightLine ?? ''}</span>
                                    <span className="diff-line__sign">{line.kind === 'remove' ? '-' : line.kind === 'add' ? '+' : ' '}</span>
                                    <span className="diff-line__text">{line.text}</span>
                                </div>
                            ))}</pre>
                        </section>
                    )}
                </div>
            </section>
        </div>
    );
}

type AddRequest = { x: number; y: number; connectFrom?: string; connectTo?: string; annotation?: string | null };

function HarnessApp() {
    const search = new URLSearchParams(window.location.search);
    const showDemo = import.meta.env.DEV && search.has('demo');
    const [snapshot, setSnapshot] = useState<HarnessSnapshot>(showDemo
        ? demoSnapshot
        : { revision: 0, projectName: 'Slate', documents: [] });
    const [paletteQuery, setPaletteQuery] = useState('');
    const [paletteOpen, setPaletteOpen] = useState(false);
    const [commandResult, setCommandResult] = useState('Ready — press ⌘K for commands');
    const [describing, setDescribing] = useState(false);
    const [searchQuery, setSearchQuery] = useState('');
    const [searchResults, setSearchResults] = useState<HarnessSearchResult[]>([]);
    const latestSearch = useRef<string | null>(null);
    const [packets, setPackets] = useState<Record<string, { packet?: PacketPreview; error?: string }>>({});
    const [generationsByUnit, setGenerationsByUnit] = useState<Record<string, string>>({});
    const [proposalsByUnit, setProposalsByUnit] = useState<Record<string, HarnessProposal>>({});
    const [batchForge, setBatchForge] = useState<BatchForgeStatus>({ running: false });
    const [acceptedUnitId, setAcceptedUnitId] = useState<string | null>(null);
    const [llamaHealth, setLlamaHealth] = useState<LlamaHealthStatus | null>(null);
    const [llamaModalOpen, setLlamaModalOpen] = useState(false);
    const [usage, setUsage] = useState<UsageSummary | null>(null);
    const [usageOpen, setUsageOpen] = useState(false);
    const [llamaEndpointDraft, setLlamaEndpointDraft] = useState('');
    const [llamaModelDraft, setLlamaModelDraft] = useState('');
    const [llamaApiKeyEnvDraft, setLlamaApiKeyEnvDraft] = useState('');
    const [llamaConcurrencyDraft, setLlamaConcurrencyDraft] = useState('3');
    const [candidateVerification, setCandidateVerification] = useState<{ proposalId: string; passed: boolean; details?: string } | null>(null);
    const [boardMenu, setBoardMenu] = useState<BoardMenuState | null>(null);
    const [clipboard, setClipboard] = useState<Array<{ id: string; kind: string; node?: string; value?: string; x?: number; y?: number }> | null>(null);
    const [view, setView] = useState<'compose' | 'map'>('compose');
    const [strataTheme, setStrataTheme] = useState<'dark' | 'light'>(() => {
        try {
            const saved = window.localStorage.getItem('mn-strata');
            if (saved === 'light' || saved === 'dark') return saved;
        } catch {
            // Ignore restricted storage in webview sandboxes
        }
        return document.documentElement.dataset.strata === 'light' ? 'light' : 'dark';
    });
    useEffect(() => {
        document.documentElement.dataset.strata = strataTheme;
        try {
            window.localStorage.setItem('mn-strata', strataTheme);
        } catch {
            // Ignore restricted storage
        }
    }, [strataTheme]);
    const [flowStack, setFlowStack] = useState<string[]>([]);
    const [libraryOpen, setLibraryOpen] = useState(true);
    const [healthOpen, setHealthOpen] = useState(false);
    const [diagramExport, setDiagramExport] = useState<{ format: 'mermaid' | 'svg'; content: string } | null>(null);
    const [liveConsentOpen, setLiveConsentOpen] = useState(false);
    const [showAllContext, setShowAllContext] = useState(false);
    const [activeContextNodes, setActiveContextNodes] = useState<string[]>([]);
    // All overlay UI state (display mode, annotate mode, editor, open thread, pending pin) goes through one
    // reducer; see overlay_state.ts for the rules it keeps.
    const [overlay, dispatchOverlay] = useReducer(overlayReducer, initialOverlayState);
    const pinRequests = useRef(0);
    const { annotateMode, overlayVisibility, composerNodeId, openThreadNodeId, collapsedNodeIds } = overlay;
    const latestOverlayState = useRef(overlay);
    latestOverlayState.current = overlay;
    const [activeActivity, setActiveActivity] = useState<AgentActivityEvent | null>(null);
    const [inspectorWidth, setInspectorWidth] = useState(360);
    const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
    const [inspectorNodeId, setInspectorNodeId] = useState<string | null>(null);
    const inspectorTimer = useRef<number | null>(null);
    const [adding, setAdding] = useState<AddRequest | null>(null);
    const [highlight, setHighlight] = useState<string | null>(null);
    const [pendingCenter, setPendingCenter] = useState<string | null>(null);
    const pointer = useRef<{ x: number; y: number } | null>(null);
    const scope = useMemo<CanvasScope>(() => ({ view: flowStack.length ? 'compose' : view, flow: flowStack.at(-1) ?? null }), [view, flowStack]);
    const scopeKey = scope.flow ? `flow:${scope.flow}` : scope.view;
    const flow = useRef<ReactFlowInstance<Node<SlateNodeData>, Edge> | null>(null);
    const [arrangeUndo, setArrangeUndo] = useState<{ scopeKey: string; positions: Record<string, { x: number; y: number }> } | null>(null);
    const [arranging, setArranging] = useState(false);
    const graph = useMemo(() => {
        const built = buildGraph(snapshot, scope);
        if (!highlight) return built;
        return { ...built, nodes: built.nodes.map(node => node.id === highlight || node.data.target === highlight
            ? { ...node, data: { ...node.data, highlighted: true } } : node) };
    }, [snapshot, scope, highlight]);
    const [nodes, setNodes, onNodesChange] = useNodesState<Node<SlateNodeData>>(graph.nodes);
    const latestNodes = useRef(nodes);
    latestNodes.current = nodes;
    const latestScope = useRef(scope);
    latestScope.current = scope;
    const selectedNodes = nodes.filter(node => node.selected);
    const selected = selectedNodes[0] ?? null;
    useEffect(() => {
        const onResize = () => setViewportWidth(window.innerWidth);
        window.addEventListener('resize', onResize);
        return () => window.removeEventListener('resize', onResize);
    }, []);
    useEffect(() => {
        if (inspectorTimer.current) window.clearTimeout(inspectorTimer.current);
        setInspectorNodeId(null);
        if (!selected || selected.data.kind === 'group' || selected.data.kind === 'folder') return;
        const id = selected.id;
        inspectorTimer.current = window.setTimeout(() => setInspectorNodeId(id), 400);
        return () => { if (inspectorTimer.current) window.clearTimeout(inspectorTimer.current); };
    }, [selected?.id, selected?.data.kind, scope.flow, scope.view]);
    useEffect(() => {
        setActiveContextNodes([]);
    }, [selected?.id, scope.flow, scope.view]);
    const inspectorVisible = Boolean(selected && inspectorNodeId === selected.id && selected.data.kind !== 'group' && selected.data.kind !== 'folder');
    const maxInspectorWidth = maxInspectorWidthForViewport(viewportWidth, libraryOpen);
    const effectiveInspectorWidth = clampInspectorWidth(inspectorWidth, viewportWidth, libraryOpen);
    const inspectorDocked = inspectorVisible && viewportWidth >= (libraryOpen ? LIBRARY_WIDTH : 0) + MIN_INSPECTOR_WIDTH + MIN_CANVAS_WIDTH;
    const selectedDocument = selected
        ? snapshot.documents.find(document => nodeIdOf(document.path) === selected.data.path)
        : undefined;
    const visibleEdges = useMemo(() => {
        if (showAllContext) return graph.edges;
        const focusIds = new Set<string>(activeContextNodes);
        for (const node of selectedNodes) {
            focusIds.add(node.id);
            if (node.data.target) focusIds.add(node.data.target);
        }
        return graph.edges.filter(edge => !edge.id.startsWith('context:') || focusIds.has(edge.source) || focusIds.has(edge.target));
    }, [graph.edges, showAllContext, selectedNodes, activeContextNodes]);
    const invalidCount = snapshot.documents.filter(document => !document.valid).length;
    const staleCount = snapshot.documents.filter(document => document.stale).length;
    const totalContextCount = graph.edges.filter(edge => edge.id.startsWith('context:')).length;
    const visibleContextCount = visibleEdges.filter(edge => edge.id.startsWith('context:')).length;
    const mismatchEdges = useMemo(() => graph.edges.filter(edge => (edge.data as SlateEdgeData | undefined)?.mismatch), [graph.edges]);
    const noteCount = snapshot.notes?.length ?? 0;

    useEffect(() => {
        const activityController = createActivityExpiryController(() => setActiveActivity(null));
        const onMessage = (event: MessageEvent<HostMessage>) => {
            const data = event.data;
            if (!data || typeof data !== 'object') return;
            if (data.type === 'snapshot') setSnapshot(data.snapshot);
            if (data.type === 'selectUnit') {
                setNodes(current => current.map(node => ({
                    ...node,
                    selected: node.id === data.unitId,
                })));
            }
            if (data.type === 'focus') {
                if (data.target) {
                    const target = data.target;
                    // Use the latest rendered nodes (this listener is registered once, so a
                    // closed-over `nodes` would be the first render's stale list).
                    const allNodes = flow.current?.getNodes() ?? latestNodes.current;
                    const targetNode = resolveFocusTarget(allNodes, target, latestScope.current);
                    setNodes(current => current.map(node => ({
                        ...node,
                        selected: targetNode ? node.id === targetNode.id : false,
                    })));
                    if (targetNode) {
                        flow.current?.fitView({
                            nodes: [{ id: targetNode.id }],
                            duration: data.duration ?? 300,
                            maxZoom: data.zoom ?? 1.2,
                            padding: 0.8,
                        });
                    }
                } else if (data.region) {
                    const r = data.region;
                    if (typeof r.width === 'number' && typeof r.height === 'number' && r.width > 0 && r.height > 0) {
                        flow.current?.fitBounds({ x: r.x, y: r.y, width: r.width, height: r.height }, {
                            duration: data.duration ?? 300,
                            padding: 0.2,
                        });
                    } else {
                        flow.current?.setCenter(r.x, r.y, {
                            zoom: data.zoom ?? 1.0,
                            duration: data.duration ?? 300,
                        });
                    }
                } else {
                    fitCanvasWithOverlays(flow.current, latestOverlayState.current, { duration: data.duration ?? 300, padding: 0.2 });
                }
            }
            if (data.type === 'commandResult') {
                setCommandResult(data.message);
                if (!data.ok && data.requestId) dispatchOverlay({ type: 'pinFailed', requestId: data.requestId });
            }
            if (data.type === 'searchResults') {
                if (latestSearch.current !== null && data.query !== latestSearch.current) return;
                setSearchQuery(data.query);
                setSearchResults(data.results);
                setCommandResult(data.stale
                    ? 'Search: the graph changed; search again'
                    : `Search: ${data.results.length} result${data.results.length === 1 ? '' : 's'} for “${data.query}”`);
            }
            if (data.type === 'packetPreview') {
                const key = data.packet?.occurrence
                    ? `${data.unitId}:${data.packet.occurrence.flowId}:${data.packet.occurrence.instanceId}`
                    : data.unitId;
                setPackets(current => ({
                    ...current,
                    [key]: { packet: data.packet, error: data.error },
                    [data.unitId]: { packet: data.packet, error: data.error },
                }));
            }
            if (data.type === 'generationStarted') {
                setGenerationsByUnit(current => ({ ...current, [data.unitId]: data.message }));
                setProposalsByUnit(current => {
                    if (!(data.unitId in current)) return current;
                    const next = { ...current };
                    delete next[data.unitId];
                    return next;
                });
                setAcceptedUnitId(current => (current === data.unitId ? null : current));
            }
            if (data.type === 'generationProgress') {
                setGenerationsByUnit(current => {
                    if (!(data.unitId in current)) return current;
                    return {
                        ...current,
                        [data.unitId]: `Receiving candidate from llama.cpp… ${data.receivedCharacters} characters`,
                    };
                });
            }
            if (data.type === 'generationFailed') {
                setGenerationsByUnit(current => {
                    if (!data.unitId) return Object.keys(current).length ? {} : current;
                    if (!(data.unitId in current)) return current;
                    const next = { ...current };
                    delete next[data.unitId];
                    return next;
                });
                setCommandResult(`Generate: ${data.message}`);
            }
            if (data.type === 'proposalReady') {
                const unitId = data.proposal.unitId;
                setGenerationsByUnit(current => {
                    if (!(unitId in current)) return current;
                    const next = { ...current };
                    delete next[unitId];
                    return next;
                });
                setProposalsByUnit(current => ({ ...current, [unitId]: data.proposal }));
            }
            if (data.type === 'proposalStale') {
                setProposalsByUnit(current => {
                    let changed = false;
                    const next: Record<string, HarnessProposal> = {};
                    for (const [uid, prop] of Object.entries(current)) {
                        if (prop.id === data.proposalId) {
                            next[uid] = { ...prop, staleMessage: data.message };
                            changed = true;
                        } else {
                            next[uid] = prop;
                        }
                    }
                    return changed ? next : current;
                });
            }
            if (data.type === 'proposalAccepted') {
                setProposalsByUnit(current => {
                    if (!(data.unitId in current)) return current;
                    const next = { ...current };
                    delete next[data.unitId];
                    return next;
                });
                setAcceptedUnitId(data.unitId);
            }
            if (data.type === 'describeState') setDescribing(data.running);
            if (data.type === 'batchForgeState') setBatchForge(data.state);
            if (data.type === 'verificationStatus') {
                const res = data.result;
                setSnapshot(current => {
                    if (!current) return current;
                    return {
                        ...current,
                        verifications: { ...current.verifications, [res.nodeId]: res },
                    };
                });
            }
            if (data.type === 'verificationBatch') {
                const batch = data.results;
                setSnapshot(current => {
                    if (!current) return current;
                    return {
                        ...current,
                        verifications: { ...current.verifications, ...batch },
                    };
                });
            }
            if (data.type === 'executionStatus') {
                const exec = data.execution;
                setSnapshot(current => {
                    if (!current) return current;
                    return {
                        ...current,
                        execution: exec,
                    };
                });
            }
            if (data.type === 'guardrailsStatus') {
                const report = data.report;
                setSnapshot(current => {
                    if (!current) return current;
                    return {
                        ...current,
                        guardrails: { ...current.guardrails, [report.nodeId]: report },
                    };
                });
            }
            if (data.type === 'liveModeStatus') {
                const live = data.liveMode;
                setSnapshot(current => {
                    if (!current) return current;
                    return {
                        ...current,
                        liveMode: live,
                    };
                });
            }
            if (data.type === 'llamaHealth') {
                setLlamaHealth(data.status);
                setLlamaEndpointDraft(data.status.endpoint);
                setLlamaModelDraft(data.status.model);
                setLlamaApiKeyEnvDraft(data.status.apiKeyEnv ?? '');
                setLlamaConcurrencyDraft(String(data.status.concurrency ?? 3));
            }
            if (data.type === 'candidateVerification') {
                setCandidateVerification(data);
            }
            if (data.type === 'usageSummary') {
                setUsage(data.summary);
            }
            if (data.type === 'agentActivity') {
                setActiveActivity(activityController.apply(data.activity));
            }
        };
        window.addEventListener('message', onMessage);
        vscode?.postMessage({ type: 'ready' });
        vscode?.postMessage({ type: 'usageRequest' });
        return () => {
            window.removeEventListener('message', onMessage);
            activityController.dispose();
        };
    }, []);

    useEffect(() => {
        setNodes(current => {
            const byId = new Map(current.map(node => [node.id, node]));
            return graph.nodes.map(node => {
                const existing = byId.get(node.id);
                return {
                    ...node,
                    ...(existing?.measured ? { measured: existing.measured } : {}),
                    selected: Boolean(existing?.selected),
                };
            });
        });
    }, [graph.nodes, setNodes]);

    useEffect(() => {
        const unitId = selected?.data.unit?.id;
        if (unitId) {
            const occurrence = scope.flow
                ? { flowId: scope.flow, instanceId: selected.id }
                : (selected?.data.kind === 'instance' || snapshot.flows?.find(f => f.id === 'main')?.flow?.instances.some(i => i.id === selected.id))
                    ? { flowId: 'main', instanceId: selected.id }
                    : undefined;
            vscode?.postMessage({ type: 'packetPreview', unitId, occurrence });
        }
    }, [selected?.data.unit?.id, selected?.id, scope.flow, snapshot.revision]);

    useEffect(() => {
        const openPalette = (event: KeyboardEvent) => {
            if (healthOpen || usageOpen) return;
            if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
                event.preventDefault();
                event.stopPropagation();
                setPaletteQuery('');
                setPaletteOpen(open => !open);
                return;
            }
            const target = event.target as HTMLElement | null;
            if (target?.matches('input, textarea, [contenteditable="true"]') || target?.closest('.cm-editor')) return;
            if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return;
            event.preventDefault();
            event.stopPropagation();
            setPaletteQuery('');
            setPaletteOpen(true);
        };
        window.addEventListener('keydown', openPalette, true);
        return () => window.removeEventListener('keydown', openPalette, true);
    }, [healthOpen, usageOpen]);

    useEffect(() => {
        const focusSelectedUnit = (event: KeyboardEvent) => {
            if (healthOpen || usageOpen) return;
            const target = event.target as HTMLElement | null;
            if (event.key !== 'Enter' || target?.matches('input, textarea, button, [contenteditable="true"]') || target?.closest('.cm-editor')) return;
            if (!selected?.data.unit) return;
            event.preventDefault();
            vscode?.postMessage({ type: 'reveal', unitId: selected.data.unit.id, focus: true });
        };
        window.addEventListener('keydown', focusSelectedUnit);
        return () => window.removeEventListener('keydown', focusSelectedUnit);
    }, [selected?.data.unit, healthOpen, usageOpen]);

    const postRunFlow = (flowId?: string) => {
        vscode?.postMessage({ type: 'runFlow', flowId: flowId ?? (scope.flow || 'main') });
    };
    const postStopFlow = () => {
        vscode?.postMessage({ type: 'stopFlow' });
    };

    const liveMode = snapshot?.liveMode;
    const isLiveActive = Boolean(liveMode?.enabled);
    const isLiveConsented = Boolean(liveMode?.consented);

    const toggleLiveMode = (flowId?: string) => {
        const targetFlow = flowId ?? (scope.flow || 'main');
        if (isLiveActive) {
            vscode?.postMessage({ type: 'setLiveMode', enabled: false });
        } else {
            if (!isLiveConsented) {
                setLiveConsentOpen(true);
            } else {
                vscode?.postMessage({ type: 'setLiveMode', enabled: true, consented: true, flowId: targetFlow });
            }
        }
    };

    const confirmLiveConsent = () => {
        setLiveConsentOpen(false);
        const targetFlow = scope.flow || 'main';
        vscode?.postMessage({ type: 'setLiveMode', enabled: true, consented: true, flowId: targetFlow });
    };

    const cancelLiveConsent = () => {
        setLiveConsentOpen(false);
    };

    useEffect(() => {
        const handleRunShortcut = (event: KeyboardEvent) => {
            if (healthOpen || usageOpen) return;
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                const target = event.target as HTMLElement | null;
                if (target?.matches('input, textarea, [contenteditable="true"]') || target?.closest('.cm-editor')) return;
                event.preventDefault();
                postRunFlow(scope.flow ?? 'main');
            }
        };
        window.addEventListener('keydown', handleRunShortcut);
        return () => window.removeEventListener('keydown', handleRunShortcut);
    }, [scope.flow, healthOpen, usageOpen]);

    useEffect(() => {
        if (!boardMenu) return;
        const close = () => setBoardMenu(null);
        const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') close(); };
        window.addEventListener('click', close);
        window.addEventListener('keydown', escape);
        return () => { window.removeEventListener('click', close); window.removeEventListener('keydown', escape); };
    }, [boardMenu]);

    const selectNode = (id: string) => setNodes(current => current.map(node => ({ ...node, selected: node.id === id })));

    const openBoardMenu = (event: React.MouseEvent | MouseEvent, node: Node<SlateNodeData> | null) => {
        event.preventDefault();
        event.stopPropagation();
        const point = flow.current?.screenToFlowPosition({ x: event.clientX, y: event.clientY })
            ?? { x: event.clientX, y: event.clientY };
        if (node) selectNode(node.id);
        setBoardMenu({ screenX: event.clientX, screenY: event.clientY, flowX: point.x, flowY: point.y, node });
    };

    useEffect(() => {
        // Leave a flow that was deleted or renamed underneath us.
        if (scope.flow && !snapshot.flows?.some(item => item.id === scope.flow)) setFlowStack(stack => stack.slice(0, -1));
    }, [snapshot, scope.flow]);

    useEffect(() => {
        const timer = window.setTimeout(() => fitCanvasWithOverlays(flow.current, latestOverlayState.current, { padding: 0.2, duration: 200 }), 30);
        return () => window.clearTimeout(timer);
    }, [scope.view, scope.flow]);

    useEffect(() => {
        if (!pendingCenter || !graph.nodes.some(node => node.id === pendingCenter)) return;
        const id = pendingCenter;
        setPendingCenter(null);
        window.setTimeout(() => centerOn(id), 60);
    }, [graph.nodes, pendingCenter]);

    const enterFlow = (flowId: string) => {
        setBoardMenu(null);
        setHighlight(null);
        setFlowStack(stack => [...stack, flowId]);
    };
    const openAdd = (request?: Partial<AddRequest>) => {
        if (scope.view === 'map') { setCommandResult('Switch to Compose to add nodes.'); return; }
        const point = request?.x !== undefined ? { x: request.x, y: request.y! } : pointer.current ?? viewCenter();
        setPaletteQuery('');
        setAdding({ ...request, ...point });
    };
    const groupSelection = () => {
        const ids = nodes.filter(node => node.selected && ['ref', 'instance', 'value', 'flow', 'function', 'class'].includes(node.data.kind)).map(node => node.id);
        if (!ids.length) { setCommandResult('Select nodes, references, flows, or values to group.'); return; }
        post({ kind: 'extractFlow', ids });
    };
    const goTo = (target: string) => {
        const id = snapshot.flows?.some(item => item.id === target) ? `flow:${target}` : target;
        if (target.startsWith('lib:')) { setCommandResult(`${target} is read-only library code.`); return; }
        setFlowStack([]);
        setView('compose');
        setPendingCenter(id);
    };
    const goToInstance = (flowId: string | null | undefined, instanceId: string) => {
        if (!flowId || flowId === 'main') {
            setFlowStack([]);
            setView('compose');
            setPendingCenter(instanceId);
        } else {
            setFlowStack([flowId]);
            setView('compose');
            setPendingCenter(instanceId);
        }
    };
    const findReferences = (target: string) => {
        setHighlight(target);
        const rootRefs = new Map<string, string>();
        const main = snapshot.flows?.find(item => item.id === 'main')?.flow;
        for (const instance of main?.instances ?? []) {
            if (instance.kind !== 'value' && instance.node) rootRefs.set(instance.id, instance.node);
        }
        for (const ref of snapshot.refs ?? []) rootRefs.set(ref.id, ref.target);
        const refs = [...rootRefs.values()].filter(node => node === target).length;
        const flows = (snapshot.flows ?? []).filter(item => item.id !== 'main' && item.flow?.instances.some(instance => instance.node === target)).map(item => item.id);
        setCommandResult(`${target}: ${refs} reference${refs === 1 ? '' : 's'} on the canvas${flows.length ? `; used in flows ${flows.join(', ')}` : ''}.`);
    };
    const endpointOf = (nodeId: string, handle: string | null | undefined) =>
        nodeId === '__input' || nodeId === '__output' ? handle ?? '' : `${nodeId}.${handle ?? 'out'}`;

    const openOverlayComposer = (nodeId: string) => dispatchOverlay({ type: 'openComposer', nodeId });
    // Feed the overlay reducer the facts it reacts to: scope, notes per card, and the selection.
    useEffect(() => dispatchOverlay({ type: 'scopeChanged' }), [scopeKey]);
    const noteCounts = useMemo(
        () => new Map(graph.nodes.filter(node => isAnnotatableNodeKind(node.data.kind)).map(node => [node.id, node.data.annotations?.length ?? 0])),
        [graph],
    );
    useEffect(() => dispatchOverlay({ type: 'notesChanged', counts: noteCounts }), [noteCounts]);
    const selectionKey = selectedNodes.map(node => node.id).join('\n');
    useEffect(() => dispatchOverlay({ type: 'selectionChanged', selectedIds: selectionKey ? selectionKey.split('\n') : [] }), [selectionKey]);

    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            const target = event.target as HTMLElement | null;
            const inOverlayControls = Boolean(target?.closest('.slate-node__overlay, .slate-node__pin-bar'));
            if (
                target?.matches('input, textarea, select, [contenteditable="true"]')
                || target?.closest('.cm-editor, .slate-node__overlay-composer')
                // Inside a thread or badge bar, keys act on the focused control or the selected text: Cmd/Ctrl
                // shortcuts copy text instead of cards, and Tab, Delete, and Shift+A never reach the canvas.
                || (inOverlayControls && (event.metaKey || event.ctrlKey || event.key === 'Tab' || event.key === 'Delete' || event.key === 'Backspace' || (event.key === 'A' && event.shiftKey)))
                || paletteOpen
                || adding
                || healthOpen
                || usageOpen
                || liveConsentOpen
                || Boolean(boardMenu)
                || llamaModalOpen
                || Boolean(diagramExport)
            ) return;
            if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'g') {
                event.preventDefault();
                groupSelection();
            } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'c') {
                const copiable = selectedNodes.filter(node => {
                    const kind = node.data?.kind;
                    const type = node.type;
                    if (type === 'note' || kind === 'note') return false;
                    if (kind === 'placeholder' || kind === 'group') return false;
                    if (node.id === '__input' || node.id === '__output') return false;
                    return true;
                });
                if (copiable.length > 0) {
                    event.preventDefault();
                    const items = copiable.map(node => ({
                        id: node.id,
                        kind: node.data.kind,
                        node: node.data.target ?? node.data.path ?? node.id,
                        value: node.data.value,
                        x: node.position.x,
                        y: node.position.y,
                    }));
                    setClipboard(items);
                    try {
                        window.navigator.clipboard?.writeText(JSON.stringify({ slateClipboard: true, items }));
                    } catch { /* headless or permissions */ }
                    setCommandResult(`Copied ${items.length} item(s).`);
                }
            } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'v') {
                event.preventDefault();
                const isDuplicate = event.shiftKey;
                const point = pointer.current ?? viewCenter();
                if (clipboard && clipboard.length > 0) {
                    post({ kind: 'pasteItems', mode: isDuplicate ? 'duplicate' : 'linked', items: clipboard, x: point.x, y: point.y });
                }
            } else if (event.key === 'Delete' || event.key === 'Backspace') {
                const noteNode = selectedNodes.find(n => n.data?.note || n.data?.kind === 'note' || n.type === 'note');
                if (noteNode?.data?.note) {
                    event.preventDefault();
                    vscode?.postMessage({ type: 'noteDelete', revision: snapshot.revision, noteId: noteNode.data.note.id });
                } else if (selected?.data?.note) {
                    event.preventDefault();
                    vscode?.postMessage({ type: 'noteDelete', revision: snapshot.revision, noteId: selected.data.note.id });
                } else if (selectedNodes.length > 0) {
                    event.preventDefault();
                    post({ kind: 'deleteItems', ids: selectedNodes.map(n => n.id), prompt: true });
                }
            } else if (event.key === 'Escape' && (composerNodeId || annotateMode)) {
                event.preventDefault();
                dispatchOverlay(composerNodeId ? { type: 'cancelComposer', from: 'canvas' } : { type: 'exitAnnotateMode' });
                setCommandResult(annotateMode ? 'Exited annotate mode.' : 'Closed note editor.');
            } else if (event.key.toLowerCase() === 'c' && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
                event.preventDefault();
                if (selected && isAnnotatableNodeKind(selected.data.kind)) {
                    const targetId = annotationTargetForNode(selected.id, selected.data, scope.flow);
                    openOverlayComposer(selected.id);
                    setCommandResult(`Annotating ${targetId} — Enter to pin, Esc to cancel.`);
                } else {
                    dispatchOverlay({ type: 'toggleAnnotateMode' });
                    setCommandResult(!annotateMode ? 'Annotate mode ON — click any node to pin a note (Esc to exit).' : 'Annotate mode OFF.');
                }
            } else if (event.key.toLowerCase() === 'o' && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
                event.preventDefault();
                dispatchOverlay({ type: 'cycleVisibility' });
                setCommandResult(`Annotation overlays: ${nextOverlayVisibility(overlayVisibility)}.`);
            } else if (event.key === 'Tab' && !event.metaKey && !event.ctrlKey && !event.altKey) {
                event.preventDefault();
                if (selected?.data.flowId) enterFlow(selected.data.flowId);
                else openAdd();
            } else if (event.key === 'A' && event.shiftKey && !event.metaKey && !event.ctrlKey) {
                event.preventDefault();
                openAdd();
            }
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    });

    const isContextEndpoint = (id: string | null) => {
        const unit = id ? snapshot.documents.flatMap(document => document.units).find(candidate => candidate.id === id) : undefined;
        return Boolean(unit && unit.identity === 'durable' && unit.parentId === null);
    };
    const post = (action: Record<string, unknown>) => vscode?.postMessage({ type: 'action', action: { ...(scope.flow ? { flow: scope.flow } : {}), ...action }, revision: snapshot.revision });
    const centerOn = (id: string) => {
        selectNode(id);
        flow.current?.fitView({ nodes: [{ id }], duration: 300, maxZoom: 1.2, padding: 0.8 });
    };
    const viewCenter = () => {
        const pane = document.querySelector('.react-flow__pane')?.getBoundingClientRect();
        return pane && flow.current
            ? flow.current.screenToFlowPosition({ x: pane.x + pane.width / 2, y: pane.y + pane.height / 2 })
            : { x: 0, y: 0 };
    };
    const runSearch = (text: string) => {
        if (!vscode) { setCommandResult('Search needs the VS Code extension.'); return; }
        latestSearch.current = text;
        vscode.postMessage({ type: 'search', query: text, revision: snapshot.revision });
        setCommandResult(`Search: scanning for “${text}”…`);
    };

    /** Persist positions as one layout write and mirror them locally so a rebuild never snaps nodes back. */
    const persistPositions = (positions: Record<string, { x: number; y: number }>) => {
        if (!Object.keys(positions).length) return;
        setSnapshot(current => mergeScopePositions(current, scope, positions));
        vscode?.postMessage({
            type: 'layout',
            revision: snapshot.revision,
            scope: scope.flow ?? (scope.view === 'map' ? 'map' : undefined),
            positions,
        });
    };
    const autoArrange = async (selectionOnly: boolean) => {
        if (arranging) return;
        const current = flow.current?.getNodes() ?? latestNodes.current;
        const onlyIds = selectionOnly ? new Set(current.filter(item => item.selected).map(item => item.id)) : undefined;
        if (onlyIds && onlyIds.size < 2) { setCommandResult('Select at least two nodes to arrange.'); return; }
        setArranging(true);
        try {
            const next = await computeAutoArrange({ nodes: current, edges: flow.current?.getEdges() ?? graph.edges, onlyIds, flow: Boolean(scope.flow) });
            const ids = Object.keys(next);
            if (!ids.length) { setCommandResult('Nothing to arrange on this canvas.'); return; }
            const previous = Object.fromEntries(current.filter(item => next[item.id]).map(item => [item.id, { ...item.position }]));
            setNodes(nodesNow => nodesNow.map(item => next[item.id] ? { ...item, position: next[item.id] } : item));
            persistPositions(next);
            setArrangeUndo({ scopeKey, positions: previous });
            setCommandResult(`Arranged ${ids.length} node${ids.length === 1 ? '' : 's'}. Positions stay put until you arrange again — undo from ⌘K.`);
            window.requestAnimationFrame(() => fitCanvasWithOverlays(flow.current, latestOverlayState.current, { padding: 0.15, duration: 300 }));
        } catch (error) {
            setCommandResult(`Auto arrange failed: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
            setArranging(false);
        }
    };
    const undoArrange = () => {
        if (!arrangeUndo || arrangeUndo.scopeKey !== scopeKey) return;
        const { positions } = arrangeUndo;
        setNodes(nodesNow => nodesNow.map(item => positions[item.id] ? { ...item, position: positions[item.id] } : item));
        persistPositions(positions);
        setArrangeUndo(null);
        setCommandResult(`Restored ${Object.keys(positions).length} node position${Object.keys(positions).length === 1 ? '' : 's'}.`);
    };

    const paletteItems = useMemo<PaletteEntry[]>(() => {
        const items: PaletteEntry[] = [];
        const units = snapshot.documents.flatMap(document => document.units);
        const unit = selected?.data.unit;
        if (selected && unit) {
            const locked = unit.annotation?.locked === true;
            const dependencies = Array.isArray(unit.annotation?.dependencies)
                ? unit.annotation.dependencies.filter((value): value is string => typeof value === 'string')
                : [];
            items.push({ id: 'open', group: 'selection', label: `Open ${unit.name} in editor`,
                run: () => vscode?.postMessage({ type: 'reveal', unitId: unit.id, focus: true }) });
            if (['function', 'method'].includes(unit.kind)) {
                items.push({ id: 'generate', group: 'selection', label: `Generate ${unit.name} with llama.cpp`,
                    run: () => vscode?.postMessage({ type: 'generate', unitId: unit.id }) });
            }
            items.push({ id: 'lock', group: 'selection', label: `${locked ? 'Unlock' : 'Lock'} ${unit.name}`,
                run: () => post({ kind: 'setLock', target: unit.id, locked: !locked }) });
            items.push({ id: 'overlay-note-here', group: 'selection', label: `Pin overlay note on ${unit.name} (C)`,
                run: () => openOverlayComposer(selected.id) });
            items.push({ id: 'note-here', group: 'selection', label: `Add note attached to ${unit.name}`,
                run: () => {
                    const point = viewCenter();
                    vscode?.postMessage({ type: 'noteCreate', revision: snapshot.revision, x: point.x, y: point.y, attachedTo: unit.id });
                } });
            for (const candidate of units) {
                if (candidate.id === unit.id || candidate.identity !== 'durable' || candidate.parentId !== null) continue;
                const intent = typeof candidate.annotation?.intent === 'string' ? candidate.annotation.intent : undefined;
                if (dependencies.includes(candidate.id)) {
                    items.push({ id: `uncontext:${candidate.id}`, group: 'selection', label: `Remove context: ${candidate.qualifiedName}`, keywords: intent,
                        run: () => post({ kind: 'setContext', consumer: unit.id, dependency: candidate.id, enabled: false }) });
                } else {
                    items.push({ id: `context:${candidate.id}`, group: 'selection', label: `Add context: ${candidate.qualifiedName}`, keywords: intent,
                        run: () => post({ kind: 'setContext', consumer: unit.id, dependency: candidate.id, enabled: true }) });
                }
            }
        }
        const selectedIds = selectedNodes.map(node => node.id);
        const removable = selectedNodes.filter(node => ['ref', 'instance', 'value', 'placeholder', 'function', 'class', 'module', 'document'].includes(node.data.kind)).map(node => node.id);
        const removableCount = selectedNodes.filter(node => ['ref', 'instance', 'value', 'placeholder'].includes(node.data.kind)).length || selectedNodes.length;
        items.push({ id: 'add-node', group: 'canvas', label: 'Add node…', detail: 'Tab · Shift+A · double-click', run: () => openAdd() });
        const copiableNodes = selectedNodes.filter(node => {
            const kind = node.data?.kind;
            const type = node.type;
            if (type === 'note' || kind === 'note') return false;
            if (kind === 'placeholder' || kind === 'group') return false;
            if (node.id === '__input' || node.id === '__output') return false;
            return true;
        });
        if (copiableNodes.length) {
            items.push({ id: 'copy', group: 'selection', label: `Copy selected (${copiableNodes.length})`, detail: '⌘C',
                run: () => {
                    const clipboardItems = copiableNodes.map(node => ({
                        id: node.id,
                        kind: node.data.kind,
                        node: node.data.target ?? node.data.path ?? node.id,
                        value: node.data.value,
                        x: node.position.x,
                        y: node.position.y,
                    }));
                    setClipboard(clipboardItems);
                    try {
                        window.navigator.clipboard?.writeText(JSON.stringify({ slateClipboard: true, items: clipboardItems }));
                    } catch { /* ignore */ }
                    setCommandResult(`Copied ${clipboardItems.length} item(s).`);
                }
            });
            items.push({ id: 'group', group: 'canvas', label: 'Group selection into flow', detail: '⌘G', run: groupSelection });
            items.push({ id: 'group-foreach', group: 'canvas', label: 'Group selection into foreach region',
                run: () => post({ kind: 'groupIntoRegion', regionKind: 'foreach', ids: copiableNodes.map(n => n.id) }) });
            items.push({ id: 'group-branch', group: 'canvas', label: 'Group selection into branch region',
                run: () => post({ kind: 'groupIntoRegion', regionKind: 'branch', ids: copiableNodes.map(n => n.id) }) });
            items.push({ id: 'group-repeat', group: 'canvas', label: 'Group selection into repeat region',
                run: () => post({ kind: 'groupIntoRegion', regionKind: 'repeat', ids: copiableNodes.map(n => n.id) }) });
        }
        if (selected?.data.kind === 'region') {
            items.push({ id: 'remove-region', group: 'selection', label: `Remove region ${selected.id}`,
                run: () => post({ kind: 'removeRegion', regionId: selected.id }) });
        }
        items.push({ id: 'add-region-foreach', group: 'canvas', label: 'Add foreach region', detail: 'Bounded collection iteration',
            run: () => { const point = viewCenter(); post({ kind: 'addRegion', regionKind: 'foreach', x: point.x, y: point.y }); } });
        items.push({ id: 'add-region-branch', group: 'canvas', label: 'Add branch region', detail: 'Conditional if/else flow execution',
            run: () => { const point = viewCenter(); post({ kind: 'addRegion', regionKind: 'branch', x: point.x, y: point.y }); } });
        items.push({ id: 'add-region-repeat', group: 'canvas', label: 'Add repeat region', detail: 'Bounded state-carrying loop',
            run: () => { const point = viewCenter(); post({ kind: 'addRegion', regionKind: 'repeat', x: point.x, y: point.y }); } });
        if (clipboard && clipboard.length > 0) {
            items.push({ id: 'paste-linked', group: 'canvas', label: `Paste linked (${clipboard.length})`, detail: '⌘V',
                run: () => {
                    const point = pointer.current ?? viewCenter();
                    post({ kind: 'pasteItems', mode: 'linked', items: clipboard, x: point.x, y: point.y });
                }
            });
            items.push({ id: 'paste-duplicate', group: 'canvas', label: `Paste duplicate (${clipboard.length})`, detail: '⇧⌘V',
                run: () => {
                    const point = pointer.current ?? viewCenter();
                    post({ kind: 'pasteItems', mode: 'duplicate', items: clipboard, x: point.x, y: point.y });
                }
            });
        }
        if (selected && (selected.data.kind === 'ref' || selected.data.kind === 'instance') && selected.data.target && !selected.data.broken && !selected.data.flowId && !selected.data.target.startsWith('lib:')) {
            items.push({ id: 'make-unique', group: 'selection', label: `Make unique (${selected.data.target})`,
                detail: 'Fork this occurrence into an independent definition file',
                run: () => post({ kind: 'makeUnique', id: selected.id }) });
        }
        if (removable.length) items.push({ id: 'delete', group: 'canvas', label: `Delete selected (${removableCount})`, detail: 'Delete / ⌫', run: () => post({ kind: 'deleteItems', ids: removable }) });
        if (selected?.data.flowId) items.push({ id: 'enter', group: 'selection', label: `Open flow ${selected.data.flowId}`, detail: 'Tab', run: () => enterFlow(selected.data.flowId!) });
        if (selected?.data.target || selected?.data.unit) {
            const target = selected.data.target ?? selected.data.unit!.id;
            items.push({ id: 'refs', group: 'selection', label: `Find references of ${target}`, run: () => findReferences(target) });
        }
        if (scope.flow) {
            items.push({ id: 'up', group: 'canvas', label: 'Back to parent canvas', run: () => setFlowStack(stack => stack.slice(0, -1)) });
            const currentFlowObj = snapshot.flows?.find(item => item.id === scope.flow)?.flow;
            if (currentFlowObj) {
                for (const input of currentFlowObj.inputs) {
                    items.push({ id: `rename-in-${input.name}`, group: 'canvas', label: `Rename flow input “${input.name}”…`,
                        run: () => post({ kind: 'renameFlowPort', flow: scope.flow, direction: 'input', oldName: input.name }) });
                    items.push({ id: `delete-in-${input.name}`, group: 'canvas', label: `Delete flow input “${input.name}”`,
                        run: () => post({ kind: 'deleteFlowPort', flow: scope.flow, direction: 'input', name: input.name }) });
                }
                for (const output of currentFlowObj.outputs) {
                    items.push({ id: `rename-out-${output.name}`, group: 'canvas', label: `Rename flow output “${output.name}”…`,
                        run: () => post({ kind: 'renameFlowPort', flow: scope.flow, direction: 'output', oldName: output.name }) });
                    items.push({ id: `delete-out-${output.name}`, group: 'canvas', label: `Delete flow output “${output.name}”`,
                        run: () => post({ kind: 'deleteFlowPort', flow: scope.flow, direction: 'output', name: output.name }) });
                }
            }
        }
        if (!scope.flow) {
            items.push({ id: 'view', group: 'canvas', label: view === 'map' ? 'Switch to Compose' : 'Switch to Map', detail: 'Map groups nodes by folder', run: () => setView(view === 'map' ? 'compose' : 'map') });
            items.push({ id: 'new-node', group: 'canvas', label: 'New node file…', detail: 'Typed signature + intent',
                run: () => { const point = viewCenter(); post({ kind: 'createNode', x: point.x, y: point.y }); } });
            items.push({ id: 'new-placeholder', group: 'canvas', label: 'New placeholder…', run: () => { const point = viewCenter(); post({ kind: 'createPlaceholder', x: point.x, y: point.y }); } });
            items.push({ id: 'new-flow', group: 'canvas', label: 'New flow…', run: () => { const point = viewCenter(); post({ kind: 'createFlow', x: point.x, y: point.y }); } });
        }
        items.push({ id: 'library', group: 'canvas', label: libraryOpen ? 'Hide library' : 'Show library', run: () => setLibraryOpen(open => !open) });
        items.push({ id: 'add-value', group: 'canvas', label: 'Add value', detail: 'Literal value or structured input', run: () => { const point = viewCenter(); post({ kind: 'addInstance', value: '0', x: point.x, y: point.y }); } });
        items.push({ id: 'add-viewer', group: 'canvas', label: 'Add viewer', detail: 'Live value viewer', run: () => { const point = viewCenter(); post({ kind: 'addViewer', x: point.x, y: point.y }); } });
        if (selected?.data.kind === 'viewer') {
            items.push({ id: 'unpin-viewer', group: 'selection', label: 'Unpin viewer', run: () => post({ kind: 'deleteItems', ids: [selected.id] }) });
        }
        items.push({ id: 'health', group: 'canvas', label: 'Node health report', detail: 'Unreferenced candidates & duplicate code (read-only)', run: () => setHealthOpen(true) });
        items.push({ id: 'context-links', group: 'canvas', label: showAllContext ? 'Show context links on demand' : 'Show all context links', detail: 'Keep ordinary wires focused on dataflow', run: () => setShowAllContext(current => !current) });
        items.push({ id: 'add-library', group: 'canvas', label: 'Add library file…', run: () => post({ kind: 'addLibrary' }) });
        items.push(describing
            ? { id: 'describe-stop', group: 'canvas', label: 'Stop describing', run: () => post({ kind: 'cancelDescribe' }) }
            : { id: 'describe', group: 'canvas', label: 'Describe nodes with llama.cpp', detail: 'Fills missing intents, leaves first',
                run: () => post({ kind: 'describeNodes' }) });
        items.push(batchForge.running
            ? { id: 'batch-forge-stop', group: 'canvas', label: 'Stop batch forge', run: () => vscode?.postMessage({ type: 'cancelBatchForge' }) }
            : { id: 'batch-forge', group: 'canvas', label: 'Forge all stubs', detail: 'Parallel dependency-wave forge across unlocked stubs',
                run: () => vscode?.postMessage({ type: 'batchForge' }) });
        items.push({ id: 'compile', group: 'canvas', label: 'Compile project', detail: 'slate/ → Python modules',
            run: () => post({ kind: 'compile' }) });
        items.push({
            id: 'run-flow', group: 'canvas', label: `Run ${scope.flow ? scope.flow : 'main'} flow`,
            detail: 'Compile + run with live trace (Ctrl/Cmd+Enter)',
            run: () => postRunFlow(scope.flow ?? 'main'),
        });
        if (snapshot.execution?.status === 'running') {
            items.push({
                id: 'stop-flow', group: 'canvas', label: 'Stop running flow',
                detail: 'Kill running flow process tree',
                run: () => postStopFlow(),
            });
        }
        items.push({
            id: 'toggle-live', group: 'canvas',
            label: isLiveActive ? 'Disable Live mode' : `Enable Live mode (${scope.flow ? scope.flow : 'main'})`,
            detail: isLiveActive ? 'Stop automatic continuous rerun on edits' : 'Rerun chosen flow on committed edits (requires side-effect consent)',
            run: () => toggleLiveMode(),
        });
        items.push(
            { id: 'new-note', group: 'canvas', label: 'New board note',
                run: () => { const point = viewCenter(); vscode?.postMessage({ type: 'noteCreate', revision: snapshot.revision, x: point.x, y: point.y, attachedTo: null }); } },
            { id: 'fit', group: 'canvas', label: 'Fit view', run: () => fitCanvasWithOverlays(flow.current, latestOverlayState.current, { padding: 0.2, duration: 300 }) },
            { id: 'auto-arrange', group: 'canvas', label: 'Auto arrange canvas',
                detail: 'Pack nodes into a wide, screen-shaped layout; positions stay until you arrange again',
                keywords: 'layout tidy organize', run: () => void autoArrange(false) },
            ...(selectedNodes.length >= 2 ? [{ id: 'auto-arrange-selection', group: 'canvas' as const, label: `Auto arrange ${selectedNodes.length} selected nodes`,
                detail: 'Arrange only the selection, anchored where it is', run: () => void autoArrange(true) }] : []),
            ...(arrangeUndo?.scopeKey === scopeKey ? [{ id: 'undo-arrange', group: 'canvas' as const, label: 'Undo auto arrange',
                detail: `Restore ${Object.keys(arrangeUndo.positions).length} previous positions`, run: undoArrange }] : []),
            { id: 'refresh', group: 'canvas', label: 'Refresh index', run: () => post({ kind: 'refreshIndex' }) },
            { id: 'save', group: 'canvas', label: 'Save all files', run: () => post({ kind: 'saveWorkspace' }) },
            { id: 'clear', group: 'canvas', label: 'Clear selection', run: () => {
                setActiveContextNodes([]);
                setNodes(current => current.map(node => ({ ...node, selected: false })));
            } },
        );
        for (const candidate of units) {
            items.push({
                id: `goto:${candidate.id}`, group: 'node', label: candidate.qualifiedName,
                detail: candidate.signature ?? candidate.kind.replace('_', ' '),
                keywords: typeof candidate.annotation?.intent === 'string' ? candidate.annotation.intent : undefined,
                run: () => centerOn(candidate.id),
            });
        }
        for (const note of snapshot.notes ?? []) {
            items.push({ id: `goto:${note.id}`, group: 'node', label: `Note: ${note.title}`, detail: note.body, run: () => centerOn(note.id) });
        }
        for (const item of snapshot.flows ?? []) {
            if (item.id !== 'main') items.push({ id: `goto-flow:${item.id}`, group: 'node', label: `Flow: ${item.id}`, run: () => enterFlow(item.id) });
        }
        const text = paletteQuery.trim();
        if (text) items.push({ id: 'search', group: 'search', always: true, label: `Search code for “${text}”`, run: () => runSearch(text) });
        return items;
    }, [snapshot, selected?.data.unit, selected?.data.flowId, selected?.data.target, selectedNodes.length, paletteQuery, describing, batchForge.running, scope, view, libraryOpen, showAllContext, clipboard, arrangeUndo, arranging]);

    // Add-node search: every callable (minus the open flow), a literal value, and at the root a placeholder.
    const addItems = useMemo<PaletteEntry[]>(() => {
        if (!adding) return [];
        const wantInput = Boolean(adding.connectFrom);
        const matches = (ports: Port[]) => !adding.annotation || ports.some(port => !port.annotation || port.annotation === adding.annotation);
        const place = (extra: Record<string, unknown>, ports: Port[]) => {
            const port = ports.find(item => adding.annotation && item.annotation === adding.annotation) ?? ports[0];
            post({ kind: 'addInstance', x: adding.x, y: adding.y, connectFrom: adding.connectFrom, connectTo: adding.connectTo, connectPort: port?.id, ...extra });
        };
        const items: PaletteEntry[] = [];
        for (const [id, item] of callables(snapshot)) {
            if (id === scope.flow) continue;
            const ports = wantInput ? inputPorts(item.signature) : outputPorts(item.signature);
            if ((adding.connectFrom || adding.connectTo) && !matches(ports)) continue;
            items.push({
                id: `add:${id}`, group: 'node', label: item.group === 'library' ? item.signature.name : id, detail: item.detail,
                keywords: typeof item.unit?.annotation?.intent === 'string' ? item.unit.annotation.intent : undefined,
                run: () => place({ target: id }, ports),
            });
        }
        if (!wantInput) items.push({ id: 'add:value', group: 'node', label: 'Value', detail: 'A Python literal', run: () => place({ value: '0' }, [{ id: 'out', name: 'value', annotation: null }]) });
        const text = paletteQuery.trim();
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(text)) {
            const isWireDrop = Boolean(adding.connectFrom || adding.connectTo);
            const canCreateStub = isWireDrop || !scope.flow;
            if (canCreateStub) {
                const exists = snapshot.documents.some(doc => {
                    const u = doc.units[0];
                    return u?.name === text || doc.id === `node:${text}`;
                });
                if (!exists) {
                    let defaultSig = `def ${text}() -> None:`;
                    let detail = 'Create typed atomic stub';
                    if (wantInput && adding.annotation) {
                        defaultSig = `def ${text}(data: ${adding.annotation}) -> object:`;
                        detail = `Typed stub taking ${adding.annotation}`;
                    } else if (adding.connectTo && adding.annotation) {
                        defaultSig = `def ${text}() -> ${adding.annotation}:`;
                        detail = `Typed stub returning ${adding.annotation}`;
                    } else if (wantInput) {
                        defaultSig = `def ${text}(data: object) -> object:`;
                        detail = 'Typed stub with input';
                    }
                    items.push({
                        id: 'add:stub',
                        group: 'search',
                        always: true,
                        label: `New typed stub “${text}”`,
                        detail,
                        run: () => post({
                            kind: 'createStub',
                            name: text,
                            signature: defaultSig,
                            annotation: adding.annotation,
                            x: adding.x,
                            y: adding.y,
                            connectFrom: adding.connectFrom,
                            connectTo: adding.connectTo,
                        }),
                    });
                }
            }
            if (!scope.flow) {
                items.push({
                    id: 'add:placeholder',
                    group: 'search',
                    always: true,
                    label: `New placeholder “${text}”`,
                    run: () => post({ kind: 'createPlaceholder', name: text, x: adding.x, y: adding.y }),
                });
            }
        }
        return items;
    }, [adding, snapshot, scope, paletteQuery]);

    const openHumanNotesCount = useMemo(
        () => (snapshot.notes ?? []).filter(isOpenHumanNote).length,
        [snapshot.notes],
    );

    const overlayContextValue = useMemo<OverlayContextValue>(() => ({
        scopeKey,
        annotateMode,
        overlayVisibility,
        composerNodeId,
        openThreadNodeId,
        collapsedNodeIds,
        activeActivity,
        openComposer: openOverlayComposer,
        cancelComposer: () => dispatchOverlay({ type: 'cancelComposer', from: 'editor' }),
        activateThread: (nodeId: string) => dispatchOverlay({ type: 'activateThread', nodeId }),
        toggleThread: (nodeId: string) => dispatchOverlay({ type: 'toggleThread', nodeId }),
        createOverlayNote: (nodeId: string, targetId: string, body: string, tag?: NoteTag) => {
            const requestId = `pin-${++pinRequests.current}`;
            dispatchOverlay({ type: 'pinSubmitted', nodeId, requestId });
            const title = body.slice(0, 48);
            if (vscode) {
                vscode.postMessage({
                    type: 'noteCreate',
                    requestId,
                    revision: snapshot.revision,
                    mode: 'overlay',
                    attachedTo: targetId,
                    title,
                    body,
                    ...(tag ? { tag } : {}),
                });
            } else {
                const nowIso = new Date().toISOString();
                const localNote: BoardNote = {
                    id: `overlay-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
                    title,
                    body,
                    attachedTo: targetId,
                    mode: 'overlay',
                    author: 'human',
                    status: 'open',
                    ...(tag ? { tag } : {}),
                    createdAt: nowIso,
                    updatedAt: nowIso,
                };
                setSnapshot(cur => ({ ...cur, notes: [...(cur.notes ?? []), localNote] }));
            }
            setCommandResult(`Pinned overlay note on ${targetId}.`);
        },
        replyToNote: (noteId: string, body: string) => {
            if (vscode) {
                vscode.postMessage({ type: 'noteReply', revision: snapshot.revision, noteId, body });
            } else {
                const nowIso = new Date().toISOString();
                setSnapshot(cur => ({
                    ...cur,
                    notes: (cur.notes ?? []).map(n => n.id === noteId ? {
                        ...n,
                        status: 'open',
                        replies: [...(n.replies ?? []), { id: `reply-${Date.now().toString(36)}`, author: 'human', body, createdAt: nowIso }],
                        updatedAt: nowIso,
                    } : n),
                }));
            }
        },
        setNoteStatus: (noteId: string, status: NoteStatus) => {
            if (vscode) {
                vscode.postMessage({ type: 'noteStatus', revision: snapshot.revision, noteId, status });
            } else {
                const nowIso = new Date().toISOString();
                setSnapshot(cur => ({
                    ...cur,
                    notes: (cur.notes ?? []).map(n => n.id === noteId ? { ...n, status, updatedAt: nowIso } : n),
                }));
            }
        },
        deleteNote: (noteId: string) => {
            if (vscode) {
                vscode.postMessage({ type: 'noteDelete', revision: snapshot.revision, noteId });
            } else {
                setSnapshot(cur => ({ ...cur, notes: (cur.notes ?? []).filter(n => n.id !== noteId) }));
            }
        },
    }), [scopeKey, overlay, activeActivity, snapshot.revision]);

    return (
        <main className="harness-shell" style={{ '--inspector-width': `${effectiveInspectorWidth}px` } as React.CSSProperties}>
            <header className="harness-topbar">
                <nav className="harness-crumbs" aria-label="Canvas path">
                    <h1 className="harness-brand"><strong>SLATE</strong></h1>
                    <button className={scope.flow ? '' : 'is-current'} onClick={() => setFlowStack([])}>{snapshot.projectName}</button>
                    {flowStack.map((id, index) => <React.Fragment key={`${id}:${index}`}>
                        <span>▸</span>
                        <button className={index === flowStack.length - 1 ? 'is-current' : ''} onClick={() => setFlowStack(stack => stack.slice(0, index + 1))}>{id}</button>
                    </React.Fragment>)}
                    {!scope.flow && <span className="harness-toggle" role="group" aria-label="View">
                        <button aria-pressed={view === 'compose'} onClick={() => setView('compose')}>Compose</button>
                        <button aria-pressed={view === 'map'} onClick={() => setView('map')}>Map</button>
                    </span>}
                    {!scope.flow && view === 'map' && (
                        <span className="harness-toggle" role="group" aria-label="Export diagram">
                            <button
                                type="button"
                                className="secondary"
                                data-testid="export-mermaid-btn"
                                onClick={() => {
                                    const model = buildClassDiagramModel(snapshot);
                                    setDiagramExport({ format: 'mermaid', content: renderClassDiagramMermaid(model) });
                                }}
                            >
                                Export Mermaid
                            </button>
                            <button
                                type="button"
                                className="secondary"
                                data-testid="export-svg-btn"
                                onClick={() => {
                                    const model = buildClassDiagramModel(snapshot);
                                    setDiagramExport({ format: 'svg', content: renderClassDiagramSvg(model) });
                                }}
                            >
                                Export SVG
                            </button>
                        </span>
                    )}
                    <button className="harness-library-toggle" aria-pressed={libraryOpen} onClick={() => setLibraryOpen(open => !open)}>Library</button>
                    <button className="harness-health-toggle" aria-pressed={healthOpen} onClick={() => setHealthOpen(open => !open)}>Health</button>
                    <button
                        type="button"
                        className="harness-annotate-toggle"
                        data-testid="annotate-mode-toggle"
                        aria-pressed={annotateMode}
                        title="Quick-annotate nodes (press C): click any node to pin an overlay comment for the agent"
                        onClick={() => {
                            if (selected && isAnnotatableNodeKind(selected.data.kind) && !annotateMode) {
                                openOverlayComposer(selected.id);
                            } else {
                                dispatchOverlay({ type: 'toggleAnnotateMode' });
                            }
                        }}
                    >
                        ✎ Annotate [C]
                    </button>
                    <button
                        type="button"
                        className="harness-overlay-toggle"
                        data-testid="overlay-visibility-toggle"
                        title="Cycle annotation overlay display: expanded → badges → hidden (O)"
                        onClick={() => dispatchOverlay({ type: 'cycleVisibility' })}
                    >
                        Overlays: {overlayVisibility}
                    </button>
                    {openHumanNotesCount > 0 && (
                        <button
                            type="button"
                            className="harness-copy-notes-btn"
                            data-testid="copy-open-notes-btn"
                            title="Copy all open human annotations as a compact prompt for your frontier LLM"
                            onClick={() => {
                                const digest = formatOpenNotesPrompt(snapshot.notes ?? []);
                                const clipboardApi = window.navigator?.clipboard;
                                if (!clipboardApi?.writeText) {
                                    setCommandResult('Clipboard unavailable — unable to copy open annotations.');
                                    return;
                                }
                                void Promise.resolve()
                                    .then(() => clipboardApi.writeText(digest))
                                    .then(
                                        () => setCommandResult(`Copied ${openHumanNotesCount} open annotation(s) for agent prompt.`),
                                        () => setCommandResult('Clipboard write failed — unable to copy open annotations.'),
                                    );
                            }}
                        >
                            Copy Notes ({openHumanNotesCount})
                        </button>
                    )}
                    <div className="harness-flow-controls">
                        <button
                            type="button"
                            className="harness-run-button"
                            data-testid="flow-run-button"
                            disabled={snapshot.execution?.status === 'running'}
                            title={`Run ${scope.flow ? scope.flow : 'main'} flow (Ctrl/Cmd+Enter)`}
                            onClick={() => postRunFlow(scope.flow ?? 'main')}
                        >
                            ▶ Run
                        </button>
                        {snapshot.execution?.status === 'running' && (
                            <button
                                type="button"
                                className="harness-stop-button"
                                data-testid="flow-stop-button"
                                title="Stop running flow"
                                onClick={() => postStopFlow()}
                            >
                                ⏹ Stop
                            </button>
                        )}
                        <button
                            type="button"
                            className={`harness-live-toggle ${isLiveActive ? 'harness-live-toggle--active' : ''}`}
                            data-testid="flow-live-toggle"
                            aria-pressed={isLiveActive}
                            title={isLiveActive
                                ? `Live mode ON for "${liveMode?.flowId || 'main'}". Click to disable.`
                                : `Live mode OFF. Click to enable continuous rerun on edits (requires side-effect consent).`}
                            onClick={() => toggleLiveMode()}
                        >
                            ⚡ Live
                        </button>
                        {batchForge.running ? (
                            <button
                                type="button"
                                className="harness-stop-button"
                                data-testid="batch-forge-stop-button"
                                title="Cancel running batch forge"
                                onClick={() => vscode?.postMessage({ type: 'cancelBatchForge' })}
                            >
                                ⏹ Stop Forge
                            </button>
                        ) : (
                            <button
                                type="button"
                                className="harness-forge-button"
                                data-testid="batch-forge-button"
                                title="Forge all unlocked stubs in parallel dependency waves"
                                onClick={() => vscode?.postMessage({ type: 'batchForge' })}
                            >
                                ⚒ Forge Stubs
                            </button>
                        )}
                    </div>
                </nav>
                <div className="harness-status">
                    <span>{snapshot.documents.length} nodes</span>
                    {noteCount > 0 && <span>{noteCount} note{noteCount === 1 ? '' : 's'}</span>}
                    {activeActivity && activeActivity.phase !== 'idle' && (
                        <span className="status-agent-activity" data-testid="status-agent-activity">
                            AGENT · {activeActivity.phase}{activeActivity.label ? ` · ${activeActivity.label}` : ''}
                        </span>
                    )}
                    {selectedNodes.length > 0 && <span>{selectedNodes.length} selected</span>}
                    {(() => {
                        const badge = formatConcurrencyBadge(
                            Object.keys(generationsByUnit).length,
                            llamaHealth?.concurrency ?? 3,
                        );
                        return badge ? (
                            <span className="status-forging" data-testid="active-generations-badge">
                                {badge}
                            </span>
                        ) : null;
                    })()}
                    {isLiveActive && (
                        <span
                            className="status-live status-live--active"
                            data-testid="status-live-badge"
                            title={`Live mode active: rerunning flow "${liveMode?.flowId || 'main'}" after committed edits`}
                        >
                            ⚡ Live: {liveMode?.flowId || 'main'}
                        </span>
                    )}
                    {snapshot.execution && (
                        <span
                            className={`status-execution status-execution--${snapshot.execution.status}`}
                            data-testid="status-execution-badge"
                            title={snapshot.execution.error ? `Error: ${snapshot.execution.error}` : `Flow: ${snapshot.execution.flowId}`}
                        >
                            {snapshot.execution.status === 'running' ? '● Running…'
                                : snapshot.execution.status === 'completed' ? `✓ Run ${snapshot.execution.durationMs !== undefined ? `${(snapshot.execution.durationMs / 1000).toFixed(2)}s` : 'done'}`
                                : snapshot.execution.status === 'stopped' ? '⏹ Stopped'
                                : snapshot.execution.status === 'timeout' ? '⏱ Timeout'
                                : '✖ Failed'}
                        </span>
                    )}
                    {totalContextCount > 0 && <button
                        type="button"
                        className="status-context status-toggle"
                        aria-label={`${visibleContextCount}/${totalContextCount} context — Toggle context links`}
                        aria-pressed={showAllContext}
                        title={showAllContext ? 'Showing all context links (click for on-demand)' : 'Context links shown on demand for selected node (click to show all)'}
                        onClick={() => setShowAllContext(current => !current)}
                    >{visibleContextCount}/{totalContextCount} context</button>}
                    {mismatchEdges.length > 0 && <span className="status-warning">{mismatchEdges.length} type mismatch{mismatchEdges.length === 1 ? '' : 'es'}</span>}
                    {staleCount > 0 && <span className="status-warning">{staleCount} stale</span>}
                    {invalidCount > 0 && <span className="status-error">{invalidCount} invalid</span>}
                    <button
                        type="button"
                        className="harness-theme-toggle"
                        data-testid="harness-theme-toggle"
                        aria-label="Toggle theme"
                        title={`Switch to ${strataTheme === 'dark' ? 'light' : 'dark'} Monad theme`}
                        onClick={() => setStrataTheme(cur => (cur === 'dark' ? 'light' : 'dark'))}
                    >
                        ◑
                    </button>
                    <div className="harness-llama-health" title={`Local LLM: ${llamaHealth?.statusText || 'Connecting…'}`}>
                        <button
                            type="button"
                            className={`harness-llama-health__dot ${llamaHealth?.ok ? 'is-ok' : llamaHealth === null ? 'is-checking' : 'is-error'}`}
                            onClick={() => setLlamaModalOpen(true)}
                            data-testid="llama-health-dot"
                            aria-label={`LLM: ${llamaHealth?.ok ? (llamaHealth.model || 'local') : 'offline'} — Local LLM status and settings`}
                        >
                            <span className="harness-llama-health__circle" />
                            <span className="harness-llama-health__label">LLM: {llamaHealth?.ok ? (llamaHealth.model || 'local') : 'offline'}</span>
                        </button>
                    </div>
                    <UsageChip summary={usage} onOpen={() => { setUsageOpen(true); vscode?.postMessage({ type: 'usageRequest' }); }} />
                </div>
            </header>
            {libraryOpen && <LibrarySidebar
                snapshot={snapshot}
                onAddLibrary={() => post({ kind: 'addLibrary' })}
                onPick={target => {
                    const id = scope.flow ? nodes.find(node => node.data.target === target)?.id
                        : nodes.find(node => node.id === target || node.id === `flow:${target}` || node.data.target === target)?.id;
                    if (id) centerOn(id);
                    else setCommandResult(`${target} is not on this canvas; drag it in to place it.`);
                }}
            />}
            <ScopeContext.Provider value={scope.flow}>
            <OverlayContext.Provider value={overlayContextValue}>
            <section
                className={`harness-canvas ${libraryOpen ? 'harness-canvas--library' : ''} ${inspectorDocked ? 'harness-canvas--inspector' : ''} ${annotateMode ? 'harness-canvas--annotate-mode' : ''}`}
                aria-label="Python project graph"
                onMouseMove={event => { pointer.current = flow.current?.screenToFlowPosition({ x: event.clientX, y: event.clientY }) ?? null; }}
                onDragOver={event => { if (event.dataTransfer.types.includes('application/slate-target')) { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; } }}
                onDrop={event => {
                    const target = event.dataTransfer.getData('application/slate-target');
                    if (!target || scope.view === 'map') return;
                    event.preventDefault();
                    const point = flow.current?.screenToFlowPosition({ x: event.clientX, y: event.clientY }) ?? { x: 0, y: 0 };
                    post({ kind: 'addInstance', target, x: point.x, y: point.y });
                }}
                onDoubleClick={event => {
                    if (!(event.target as HTMLElement).classList.contains('react-flow__pane')) return;
                    const point = flow.current?.screenToFlowPosition({ x: event.clientX, y: event.clientY });
                    if (point) openAdd(point);
                }}
            >
                {annotateMode && (
                    <div className="harness-annotate-banner" data-testid="annotate-mode-banner" role="status">
                        <span>ANNOTATE MODE · Click any node to pin a note for the agent</span>
                        <button type="button" onClick={() => dispatchOverlay({ type: 'exitAnnotateMode' })}>Exit [Esc]</button>
                    </div>
                )}
                {graph.nodes.length === 0 && <div className="harness-empty">{scope.flow
                    ? 'Empty flow: press Tab or double-click to add a node, then wire it to the group input and output.'
                    : 'Right-click the canvas → New node file… to start, or drag from the library.'}</div>}
                <ReactFlow
                    nodes={nodes}
                    edges={visibleEdges}
                    nodeTypes={nodeTypes}
                    onNodesChange={onNodesChange}
                    onInit={instance => { flow.current = instance; fitCanvasWithOverlays(instance, latestOverlayState.current, { padding: 0.2 }); }}
                    onNodeClick={(_, node) => {
                        if (annotateMode && isAnnotatableNodeKind(node.data.kind)) {
                            openOverlayComposer(node.id);
                            return;
                        }
                        // A later single click can reopen details after a source double-click.
                        if (selected?.id === node.id && inspectorNodeId !== node.id && node.data.kind !== 'group' && node.data.kind !== 'folder') {
                            if (inspectorTimer.current) window.clearTimeout(inspectorTimer.current);
                            inspectorTimer.current = window.setTimeout(() => setInspectorNodeId(node.id), 400);
                        }
                    }}
                    onNodeDoubleClick={(_, node) => {
                        if (inspectorTimer.current) window.clearTimeout(inspectorTimer.current);
                        setInspectorNodeId(null);
                        if (node.data.flowId) enterFlow(node.data.flowId);
                        else if (node.data.unit && (node.data.path || !node.data.target)) vscode?.postMessage({ type: 'reveal', unitId: node.data.unit.id, focus: true });
                    }}
                    zoomOnDoubleClick={false}
                    onNodeContextMenu={(event, node) => openBoardMenu(event, node)}
                    onPaneContextMenu={event => openBoardMenu(event, null)}
                    onPaneClick={() => { setBoardMenu(null); setHighlight(null); setActiveContextNodes([]); dispatchOverlay({ type: 'paneClicked' }); }}
                    onNodeDragStop={(_, node, dragged) => {
                        const moved = Object.fromEntries((dragged.length ? dragged : [node]).map(item => [item.id, item.position]));
                        // The first drag pins every node still on a fallback spot, so the board keeps its
                        // spatial memory until the user explicitly runs Auto arrange again (#85).
                        persistPositions({ ...unsavedTopLevelPositions(latestNodes.current, savedPositionIds(snapshot, scope)), ...moved });
                    }}
                    fitView
                    minZoom={0.1}
                    maxZoom={2.5}
                    panOnScroll
                    panOnScrollMode={PanOnScrollMode.Free}
                    zoomOnScroll={false}
                    zoomOnPinch
                    panOnDrag={[0, 1]}
                    nodesDraggable
                    nodesConnectable={scope.view !== 'map'}
                    connectionLineStyle={{ stroke: 'var(--strata-info, #62d9ff)', strokeDasharray: '4 4' }}
                    isValidConnection={connection => {
                        const from = connection.sourceHandle ?? '';
                        const to = connection.targetHandle ?? '';
                        if (connection.source === connection.target) return false;
                        if (from === 'ctx-out' || to === 'ctx-in') {
                            return from === 'ctx-out' && to === 'ctx-in' && isContextEndpoint(connection.source) && isContextEndpoint(connection.target);
                        }
                        return (from === 'out' || from.startsWith('out:') || from.startsWith('input:'))
                            && (to.startsWith('in:') || to.startsWith('output:')) && !(from === 'input:+' && to === 'output:+');
                    }}
                    onConnectStart={(_, params) => {
                        if (params.nodeId && (params.handleId === 'ctx-out' || params.handleId === 'ctx-in')) {
                            setActiveContextNodes(current => current.includes(params.nodeId!) ? current : [...current, params.nodeId!]);
                        }
                    }}
                    onConnect={connection => {
                        if (!connection.source || !connection.target) return;
                        if (connection.sourceHandle === 'ctx-out') {
                            setActiveContextNodes([connection.source, connection.target]);
                            post({ kind: 'setContext', consumer: connection.target, dependency: connection.source, enabled: true });
                            setCommandResult(`Context: ${connection.source} → ${connection.target}`);
                            return;
                        }
                        const from = endpointOf(connection.source, connection.sourceHandle);
                        const to = endpointOf(connection.target, connection.targetHandle);
                        const sourceNode = nodes.find(node => node.id === connection.source)?.data;
                        const targetNode = nodes.find(node => node.id === connection.target)?.data;
                        const sourcePort = [...(sourceNode?.outputs ?? []), ...(sourceNode?.inputs ?? [])].find(port => port.id === connection.sourceHandle);
                        const targetPort = [...(targetNode?.inputs ?? []), ...(targetNode?.outputs ?? [])].find(port => port.id === connection.targetHandle);
                        const mismatch = typesMismatch(sourcePort?.annotation, targetPort?.annotation);
                        post({ kind: 'connectData', from, to });
                        setCommandResult(mismatch
                            ? `Wire: ${from} → ${to} (⚠ type mismatch: ${sourcePort?.annotation?.trim()} → ${targetPort?.annotation?.trim()})`
                            : `Wire: ${from} → ${to}`);
                    }}
                    onConnectEnd={(event, state) => {
                        // Dropping a data wire on empty canvas opens add-node search filtered by the port's type.
                        const handle = state.fromHandle;
                        if (state.isValid || state.toNode || !handle?.id || handle.id.startsWith('ctx') || handle.id.endsWith(':+')) return;
                        const point = 'clientX' in event ? event : event.changedTouches[0];
                        const position = flow.current?.screenToFlowPosition({ x: point.clientX, y: point.clientY });
                        const source = nodes.find(node => node.id === handle.nodeId)?.data;
                        const port = [...(source?.inputs ?? []), ...(source?.outputs ?? [])].find(item => item.id === handle.id);
                        if (!position) return;
                        const endpoint = endpointOf(handle.nodeId, handle.id);
                        openAdd({ ...position, annotation: port?.annotation ?? null, ...(handle.type === 'source' ? { connectFrom: endpoint } : { connectTo: endpoint }) });
                    }}
                    onEdgeContextMenu={(event, edge) => {
                        event.preventDefault();
                        if (edge.id.startsWith('context:')) {
                            setBoardMenu({ screenX: event.clientX, screenY: event.clientY, flowX: 0, flowY: 0, node: null,
                                edge: { dependency: edge.source, consumer: edge.target } });
                        } else if (edge.id.startsWith('data:')) {
                            const wire = edge.data as { from: string; to: string; warning?: string };
                            setBoardMenu({ screenX: event.clientX, screenY: event.clientY, flowX: 0, flowY: 0, node: null, wire });
                        }
                    }}
                    deleteKeyCode={null}
                    multiSelectionKeyCode={['Shift', 'Meta', 'Control']}
                    elementsSelectable
                >
                    <Background variant={BackgroundVariant.Dots} gap={24} size={1} color="var(--strata-border)" />
                    <Controls showInteractive={false} showFitView={false}>
                        <ControlButton
                            className="react-flow__controls-fitview"
                            title="fit view"
                            aria-label="fit view"
                            onClick={() => fitCanvasWithOverlays(flow.current, latestOverlayState.current, { padding: 0.2 })}
                        >
                            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 30" aria-hidden="true">
                                <path d="M3.692 4.63c0-.53.4-.938.939-.938h5.215V0H4.708C2.13 0 0 2.054 0 4.63v5.216h3.692V4.631zM27.354 0h-5.2v3.692h5.17c.53 0 .984.4.984.939v5.215H32V4.631A4.624 4.624 0 0027.354 0zm.954 24.83c0 .532-.4.94-.939.94h-5.215v3.768h5.215c2.577 0 4.631-2.13 4.631-4.707v-5.139h-3.692v5.139zm-23.677.94c-.531 0-.939-.4-.939-.94v-5.138H0v5.139c0 2.577 2.13 4.707 4.708 4.707h5.138V25.77H4.631z" />
                            </svg>
                        </ControlButton>
                    </Controls>
                </ReactFlow>
            </section>
            </OverlayContext.Provider>
            </ScopeContext.Provider>
            {searchQuery && (
                <section className="harness-search-results" aria-label={`Search results for ${searchQuery}`}>
                    <header>
                        <strong>Results for “{searchQuery}”</strong>
                        <button aria-label="Close search results" onClick={() => { latestSearch.current = ''; setSearchQuery(''); setSearchResults([]); }}>×</button>
                    </header>
                    {searchResults.length === 0 && <p className="harness-search-results__empty">No indexed code matched.</p>}
                    <div className="harness-search-results__list">
                        {searchResults.map(result => (
                            <button
                                key={`${result.path}:${result.unitId}`}
                                className="harness-search-result"
                                onClick={() => {
                                    setNodes(current => current.map(node => ({ ...node, selected: node.id === result.unitId })));
                                    const node = nodes.find(candidate => candidate.id === result.unitId);
                                    if (node) flow.current?.setCenter(node.position.x + 130, node.position.y + 36, { zoom: 1.2, duration: 300 });
                                    vscode?.postMessage({ type: 'reveal', unitId: result.unitId, focus: false });
                                }}
                                onDoubleClick={() => vscode?.postMessage({ type: 'reveal', unitId: result.unitId, focus: true })}
                            >
                                <span><strong>{result.qualifiedName}</strong><small>{result.reason} match</small></span>
                                <code>{result.path} · {result.signature ?? 'class'}</code>
                                <em>{result.snippet}</em>
                            </button>
                        ))}
                    </div>
                </section>
            )}
            {selected && selected.data.kind !== 'group' && selected.data.kind !== 'folder' && (() => {
                const selectedOccurrence = scope.flow
                    ? { flowId: scope.flow, instanceId: selected.id }
                    : (selected.data.kind === 'instance' || snapshot.flows?.find(f => f.id === 'main')?.flow?.instances.some(i => i.id === selected.id))
                        ? { flowId: 'main', instanceId: selected.id }
                        : undefined;
                const occKey = selected.data.unit && selectedOccurrence
                    ? `${selected.data.unit.id}:${selectedOccurrence.flowId}:${selectedOccurrence.instanceId}`
                    : undefined;
                return (
                    <Inspector
                        key={selected.id}
                        visible={inspectorVisible}
                        flowId={scope.flow}
                        width={effectiveInspectorWidth}
                        maxWidth={maxInspectorWidth}
                        onResize={next => setInspectorWidth(clampInspectorWidth(next, viewportWidth, libraryOpen))}
                        onEnterFlow={enterFlow}
                        onGoTo={goTo}
                        onNavigateToInstance={goToInstance}
                        node={selected}
                        document={selectedDocument}
                        snapshot={snapshot}
                        packet={selected.data.unit ? ((occKey ? packets[occKey]?.packet : undefined) ?? packets[selected.data.unit.id]?.packet) : undefined}
                        packetError={selected.data.unit ? ((occKey ? packets[occKey]?.error : undefined) ?? packets[selected.data.unit.id]?.error) : undefined}
                        generation={selected.data.unit ? (generationsByUnit[selected.data.unit.id] ?? null) : null}
                        proposal={selected.data.unit ? (proposalsByUnit[selected.data.unit.id] ?? null) : null}
                        accepted={acceptedUnitId === selected.data.unit?.id}
                        candidateVerification={candidateVerification}
                        onDiscardProposal={() => {
                            const unitId = selected.data.unit?.id;
                            if (unitId) {
                                setProposalsByUnit(current => {
                                    if (!(unitId in current)) return current;
                                    const next = { ...current };
                                    delete next[unitId];
                                    return next;
                                });
                            }
                            setCandidateVerification(null);
                        }}
                    />
                );
            })()}
            {boardMenu && <BoardContextMenu
                menu={boardMenu}
                snapshot={snapshot}
                scope={scope}
                onEnterFlow={enterFlow}
                onGoTo={goTo}
                onFindRefs={findReferences}
                onAdd={(x, y) => openAdd({ x, y })}
                onPinOverlay={openOverlayComposer}
                onClose={() => setBoardMenu(null)}
                onFit={() => fitCanvasWithOverlays(flow.current, latestOverlayState.current, { padding: 0.2, duration: 300 })}
                onArrange={() => void autoArrange(false)}
                onSelect={selectNode}
            />}
            <footer className="harness-statusbar">
                <span className="harness-statusbar__result" role="status">{commandResult}</span>
                <button onClick={() => { setPaletteQuery(''); setPaletteOpen(true); }}>⌘K Commands</button>
            </footer>
            {paletteOpen && <CommandPalette
                items={paletteItems}
                query={paletteQuery}
                setQuery={setPaletteQuery}
                onClose={() => setPaletteOpen(false)}
            />}
            {adding && <CommandPalette
                items={addItems}
                query={paletteQuery}
                setQuery={setPaletteQuery}
                onClose={() => setAdding(null)}
                label="Add node"
                placeholder={adding.annotation ? `Add a node that takes or gives ${adding.annotation}…` : 'Add a node, flow, library function, or value…'}
            />}
            {healthOpen && <NodeHealthReport
                snapshot={snapshot}
                onNavigate={goTo}
                onClose={() => setHealthOpen(false)}
            />}
            {diagramExport && (
                <div className="health-backdrop" onMouseDown={() => setDiagramExport(null)}>
                    <section
                        className="diagram-export-modal"
                        data-testid="diagram-export-dialog"
                        role="dialog"
                        aria-modal="true"
                        aria-label={`Export ${diagramExport.format.toUpperCase()} class diagram`}
                        onMouseDown={e => e.stopPropagation()}
                    >
                        <header className="health-report__header">
                            <div>
                                <h2>Class Diagram Export ({diagramExport.format.toUpperCase()})</h2>
                            </div>
                            <div className="health-report__item-actions">
                                <button
                                    type="button"
                                    className="secondary"
                                    data-testid="diagram-export-copy-btn"
                                    onClick={async () => {
                                        if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
                                            setCommandResult('Clipboard unavailable — select diagram text to copy manually');
                                            return;
                                        }
                                        try {
                                            await navigator.clipboard.writeText(diagramExport.content);
                                            setCommandResult(`Copied ${diagramExport.format.toUpperCase()} class diagram`);
                                        } catch {
                                            setCommandResult('Clipboard write denied — select diagram text to copy manually');
                                        }
                                    }}
                                >
                                    Copy
                                </button>
                                <button type="button" aria-label="Close export preview" onClick={() => setDiagramExport(null)}>×</button>
                            </div>
                        </header>
                        <pre className="diagram-export-modal__output" data-testid="diagram-export-output">{diagramExport.content}</pre>
                    </section>
                </div>
            )}
            {liveConsentOpen && (
                <div className="live-consent-modal-backdrop" data-testid="live-consent-modal-backdrop" onClick={cancelLiveConsent}>
                    <div className="live-consent-modal" data-testid="live-consent-modal" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true">
                        <div className="live-consent-modal__header">
                            <span className="live-consent-modal__icon">⚠️</span>
                            <h3>Enable Live Execution Mode</h3>
                        </div>
                        <div className="live-consent-modal__body">
                            <p className="live-consent-modal__lead">
                                Live mode automatically re-executes the chosen flow (<strong>{scope.flow || 'main'}</strong>) on your system's Python interpreter whenever you commit an edit.
                            </p>
                            <div className="live-consent-modal__callout">
                                <strong>Execution & Side-Effect Notice:</strong>
                                <ul>
                                    <li><strong>Un-sandboxed Execution:</strong> Flow code executes as a normal Python process with your environment permissions.</li>
                                    <li><strong>No Purity Caching:</strong> Intermediate nodes and side effects (file modifications, network requests, database writes, OS calls) are not cached and will re-run freshly on every edit.</li>
                                    <li><strong>Continuous Trigger:</strong> Changing values, wires, instances, or code immediately triggers a fresh execution.</li>
                                </ul>
                            </div>
                            <p className="live-consent-modal__subtext">
                                Do you authorize Slate to automatically execute Python code and its side effects on your machine upon committed edits?
                            </p>
                        </div>
                        <div className="live-consent-modal__actions">
                            <button
                                type="button"
                                className="live-consent-modal__btn-cancel"
                                data-testid="live-consent-cancel-button"
                                onClick={cancelLiveConsent}
                            >
                                Cancel
                            </button>
                            <button
                                type="button"
                                className="live-consent-modal__btn-confirm"
                                data-testid="live-consent-confirm-button"
                                onClick={confirmLiveConsent}
                            >
                                Authorize & Enable Live Mode
                            </button>
                        </div>
                    </div>
                </div>
            )}
            {usageOpen && <UsagePanel
                summary={usage}
                onRefresh={() => vscode?.postMessage({ type: 'usageRequest' })}
                onClose={() => setUsageOpen(false)}
            />}
            {llamaModalOpen && (
                <div className="llama-modal-backdrop" data-testid="llama-modal-backdrop" onClick={() => setLlamaModalOpen(false)}>
                    <div className="llama-modal" data-testid="llama-modal" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true">
                        <h3>LLM Configuration</h3>
                        <p className="muted" style={{ fontSize: '11px', margin: '0 0 10px' }}>
                            Connect to a local OpenAI-compatible server (llama-server, Ollama, LM Studio, vLLM) or OpenRouter. Keys are read only from environment variables or SecretStorage.
                        </p>
                        <div className="llama-modal__presets">
                            <button
                                type="button"
                                className="secondary"
                                data-testid="llama-preset-openrouter-btn"
                                onClick={() => {
                                    const preset = buildOpenRouterConfig();
                                    setLlamaEndpointDraft(preset.endpoint);
                                    setLlamaModelDraft(preset.model);
                                    setLlamaApiKeyEnvDraft(preset.apiKeyEnv);
                                    setLlamaConcurrencyDraft(String(preset.concurrency));
                                }}
                            >
                                Use OpenRouter (Qwen3-Coder-Next)
                            </button>
                        </div>
                        <label htmlFor="llama-endpoint-input">Endpoint URL</label>
                        <input
                            id="llama-endpoint-input"
                            data-testid="llama-endpoint-input"
                            value={llamaEndpointDraft}
                            onChange={e => setLlamaEndpointDraft(e.target.value)}
                            placeholder="http://127.0.0.1:8080"
                        />
                        <label htmlFor="llama-model-input">Model Name</label>
                        <input
                            id="llama-model-input"
                            data-testid="llama-model-input"
                            value={llamaModelDraft}
                            onChange={e => setLlamaModelDraft(e.target.value)}
                            placeholder="local"
                        />
                        <label htmlFor="llama-apikey-env-input">API Key Env Var (optional)</label>
                        <input
                            id="llama-apikey-env-input"
                            data-testid="llama-apikey-env-input"
                            value={llamaApiKeyEnvDraft}
                            onChange={e => setLlamaApiKeyEnvDraft(e.target.value)}
                            placeholder="OPENROUTER_API_KEY"
                        />
                        <label htmlFor="llama-concurrency-input">Max Concurrent Requests (1–16)</label>
                        <input
                            id="llama-concurrency-input"
                            data-testid="llama-concurrency-input"
                            type="number"
                            min={1}
                            max={16}
                            value={llamaConcurrencyDraft}
                            onChange={e => setLlamaConcurrencyDraft(e.target.value)}
                        />
                        <div className="llama-modal__status" data-testid="llama-modal-status">
                            Status: {llamaHealth?.statusText || 'Unknown'}
                            {llamaHealth?.models && llamaHealth.models.length > 0 && (
                                <div>Available: {llamaHealth.models.join(', ')}</div>
                            )}
                        </div>
                        <div className="llama-modal__actions">
                            <button
                                type="button"
                                className="secondary"
                                data-testid="llama-test-btn"
                                onClick={() => vscode?.postMessage({
                                    type: 'checkLlamaHealth',
                                    endpoint: llamaEndpointDraft,
                                    model: llamaModelDraft,
                                })}
                            >
                                Test Connection
                            </button>
                            <button
                                type="button"
                                className="primary"
                                data-testid="llama-save-btn"
                                onClick={() => {
                                    const trimmedEnv = llamaApiKeyEnvDraft.trim();
                                    vscode?.postMessage({
                                        type: 'setLlamaConfig',
                                        endpoint: llamaEndpointDraft,
                                        model: llamaModelDraft,
                                        ...(trimmedEnv ? { apiKeyEnv: trimmedEnv } : { apiKeyEnv: '' }),
                                        concurrency: clampForgeConcurrency(Number(llamaConcurrencyDraft), 3),
                                    });
                                    setLlamaModalOpen(false);
                                }}
                            >
                                Save
                            </button>
                            <button
                                type="button"
                                className="secondary"
                                onClick={() => setLlamaModalOpen(false)}
                            >
                                Close
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </main>
    );
}

createRoot(document.getElementById('harness-root')!).render(<HarnessApp />);
