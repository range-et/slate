/**
 * Canvas annotation-overlay UI state as one pure reducer, so every rule about which thread is open,
 * which note editor is open, and which pin is still saving lives in one place.
 *
 * Rules (each event below keeps all of them):
 * 1. An open thread always belongs to a card that currently has notes.
 * 2. The editor and a pending pin always belong to a card that is still on the canvas.
 * 3. Moving on (selecting a different set of cards, clicking empty canvas, changing the display mode or
 *    scope) closes another card's open thread and forgets a pin still saving on another card. Adding cards
 *    to the selection with Shift is not moving on.
 * 4. A pin opens its card's thread only once the saved note arrives; a failed pin opens nothing. A failure
 *    drops the pending pin only when it answers that pin's own request, not another note command.
 * 5. Cancelling the editor keeps a thread open: the editor card's if Escape came from the editor and that
 *    card has notes by then, otherwise the thread that was already open.
 * 6. Annotate mode is off whenever the editor is open.
 */

export type OverlayVisibility = 'expanded' | 'badges' | 'hidden';

/** Notes per annotatable card currently on the canvas (cards without notes map to 0). */
export type NoteCounts = ReadonlyMap<string, number>;

export interface OverlayUiState {
    overlayVisibility: OverlayVisibility;
    annotateMode: boolean;
    composerNodeId: string | null;
    openThreadNodeId: string | null;
    collapsedNodeIds: ReadonlySet<string>;
    pendingPin: { nodeId: string; count: number; requestId: string } | null;
    noteCounts: NoteCounts;
    selectedIds: readonly string[];
}

export type OverlayEvent =
    | { type: 'scopeChanged' }
    | { type: 'notesChanged'; counts: NoteCounts }
    | { type: 'selectionChanged'; selectedIds: readonly string[] }
    | { type: 'paneClicked' }
    | { type: 'cycleVisibility' }
    | { type: 'toggleAnnotateMode' }
    | { type: 'exitAnnotateMode' }
    | { type: 'openComposer'; nodeId: string }
    | { type: 'cancelComposer'; from: 'editor' | 'canvas' }
    | { type: 'pinSubmitted'; nodeId: string; requestId: string }
    | { type: 'pinFailed'; requestId: string }
    | { type: 'activateThread'; nodeId: string }
    | { type: 'toggleThread'; nodeId: string };

export const initialOverlayState: OverlayUiState = {
    overlayVisibility: 'expanded',
    annotateMode: false,
    composerNodeId: null,
    openThreadNodeId: null,
    collapsedNodeIds: new Set(),
    pendingPin: null,
    noteCounts: new Map(),
    selectedIds: [],
};

const NEXT_VISIBILITY: Record<OverlayVisibility, OverlayVisibility> = { expanded: 'badges', badges: 'hidden', hidden: 'expanded' };

export function nextOverlayVisibility(visibility: OverlayVisibility): OverlayVisibility {
    return NEXT_VISIBILITY[visibility];
}

function withoutId(ids: ReadonlySet<string>, id: string): ReadonlySet<string> {
    if (!ids.has(id)) return ids;
    const next = new Set(ids);
    next.delete(id);
    return next;
}

export function overlayReducer(state: OverlayUiState, event: OverlayEvent): OverlayUiState {
    const hasNotes = (id: string | null): id is string => id !== null && (state.noteCounts.get(id) ?? 0) > 0;
    switch (event.type) {
        case 'scopeChanged':
            // Reset the UI, keeping the display mode and the latest facts about the canvas.
            return { ...initialOverlayState, overlayVisibility: state.overlayVisibility, noteCounts: state.noteCounts, selectedIds: state.selectedIds };
        case 'notesChanged': {
            const counts = event.counts;
            const notesOn = (id: string) => counts.get(id) ?? 0;
            let { openThreadNodeId, pendingPin, collapsedNodeIds } = state;
            if (pendingPin && !counts.has(pendingPin.nodeId)) pendingPin = null;
            if (pendingPin && notesOn(pendingPin.nodeId) > pendingPin.count) {
                openThreadNodeId = pendingPin.nodeId;
                collapsedNodeIds = withoutId(collapsedNodeIds, pendingPin.nodeId);
                pendingPin = null;
            }
            if (openThreadNodeId !== null && notesOn(openThreadNodeId) === 0) openThreadNodeId = null;
            const composerNodeId = state.composerNodeId !== null && counts.has(state.composerNodeId) ? state.composerNodeId : null;
            return { ...state, noteCounts: counts, openThreadNodeId, pendingPin, collapsedNodeIds, composerNodeId };
        }
        case 'selectionChanged': {
            const next = event.selectedIds;
            const grew = state.selectedIds.length > 0 && state.selectedIds.every(id => next.includes(id));
            const keeps = (id: string) => grew || next.includes(id);
            return {
                ...state,
                selectedIds: next,
                openThreadNodeId: state.openThreadNodeId !== null && keeps(state.openThreadNodeId) ? state.openThreadNodeId : null,
                pendingPin: state.pendingPin && keeps(state.pendingPin.nodeId) ? state.pendingPin : null,
            };
        }
        case 'paneClicked':
            return { ...state, openThreadNodeId: null, pendingPin: null };
        case 'cycleVisibility':
            return { ...state, overlayVisibility: nextOverlayVisibility(state.overlayVisibility), openThreadNodeId: null, pendingPin: null, collapsedNodeIds: new Set() };
        case 'toggleAnnotateMode':
            return { ...state, annotateMode: !state.annotateMode, composerNodeId: null };
        case 'exitAnnotateMode':
            return { ...state, annotateMode: false };
        case 'openComposer':
            if (!state.noteCounts.has(event.nodeId)) return state;
            return { ...state, annotateMode: false, composerNodeId: event.nodeId, collapsedNodeIds: withoutId(state.collapsedNodeIds, event.nodeId) };
        case 'cancelComposer': {
            const editor = state.composerNodeId;
            const open = state.openThreadNodeId;
            const order = event.from === 'editor' ? [editor, open] : [open, editor];
            return { ...state, composerNodeId: null, annotateMode: false, openThreadNodeId: order.find(hasNotes) ?? null };
        }
        case 'pinSubmitted': {
            const count = state.noteCounts.get(event.nodeId);
            if (count === undefined) return state;
            const reveal = state.overlayVisibility === 'hidden';
            return {
                ...state,
                composerNodeId: null,
                pendingPin: { nodeId: event.nodeId, count, requestId: event.requestId },
                overlayVisibility: reveal ? 'expanded' : state.overlayVisibility,
                collapsedNodeIds: reveal ? new Set() : state.collapsedNodeIds,
            };
        }
        case 'pinFailed':
            return state.pendingPin?.requestId === event.requestId ? { ...state, pendingPin: null } : state;
        case 'activateThread':
            return hasNotes(event.nodeId) ? { ...state, openThreadNodeId: event.nodeId } : state;
        case 'toggleThread': {
            const id = event.nodeId;
            if (!hasNotes(id)) return state;
            if (state.overlayVisibility !== 'expanded') {
                return { ...state, openThreadNodeId: state.openThreadNodeId === id ? null : id };
            }
            if (state.collapsedNodeIds.has(id)) {
                return { ...state, collapsedNodeIds: withoutId(state.collapsedNodeIds, id), openThreadNodeId: id };
            }
            return {
                ...state,
                collapsedNodeIds: new Set([...state.collapsedNodeIds, id]),
                openThreadNodeId: state.openThreadNodeId === id ? null : state.openThreadNodeId,
            };
        }
    }
}
