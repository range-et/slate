import { beforeEach, describe, expect, it } from 'vitest';
import * as fc from 'fast-check';

import {
    initialOverlayState,
    nextOverlayVisibility,
    overlayReducer,
    type NoteCounts,
    type OverlayEvent,
    type OverlayUiState,
} from '../src/harness/overlay_state';

const counts = (entries: Record<string, number>): NoteCounts => new Map(Object.entries(entries));
const run = (events: OverlayEvent[], from: OverlayUiState = initialOverlayState) => events.reduce(overlayReducer, from);
/** a and b have notes, c has none, all three are on the canvas, nothing selected. */
let base: OverlayUiState;

describe('overlayReducer', () => {
    beforeEach(() => {
        base = run([{ type: 'notesChanged', counts: counts({ a: 1, b: 2, c: 0 }) }]);
    });

    it('cycles display modes, closing open threads and expanding collapsed ones', () => {
        expect([nextOverlayVisibility('expanded'), nextOverlayVisibility('badges'), nextOverlayVisibility('hidden')])
            .toEqual(['badges', 'hidden', 'expanded']);
        const s = run([{ type: 'toggleThread', nodeId: 'a' }, { type: 'activateThread', nodeId: 'b' }, { type: 'cycleVisibility' }], base);
        expect(s.overlayVisibility).toBe('badges');
        expect(s.openThreadNodeId).toBeNull();
        expect([...s.collapsedNodeIds]).toEqual([]);
    });

    it('only opens threads on cards that have notes', () => {
        expect(run([{ type: 'activateThread', nodeId: 'c' }], base).openThreadNodeId).toBeNull();
        expect(run([{ type: 'activateThread', nodeId: 'missing' }], base).openThreadNodeId).toBeNull();
        expect(run([{ type: 'activateThread', nodeId: 'a' }], base).openThreadNodeId).toBe('a');
        // Deleting the open thread's last note closes it (Greptile: "Escape hides the edited thread").
        const deleted = run([{ type: 'activateThread', nodeId: 'b' }, { type: 'notesChanged', counts: counts({ a: 1, b: 0, c: 0 }) }], base);
        expect(deleted.openThreadNodeId).toBeNull();
        const afterEscape = run([{ type: 'openComposer', nodeId: 'a' }, { type: 'cancelComposer', from: 'canvas' }], deleted);
        expect(afterEscape.openThreadNodeId).toBe('a');
    });

    it('toggles threads per display mode', () => {
        const badges = run([{ type: 'cycleVisibility' }], base);
        expect(run([{ type: 'toggleThread', nodeId: 'a' }], badges).openThreadNodeId).toBe('a');
        expect(run([{ type: 'toggleThread', nodeId: 'a' }, { type: 'toggleThread', nodeId: 'a' }], badges).openThreadNodeId).toBeNull();
        expect(run([{ type: 'toggleThread', nodeId: 'c' }], badges)).toBe(badges);
        // Expanded: the badge collapses the thread; again re-expands and makes it the open one. Collapsing
        // another card leaves the open thread alone.
        const collapsed = run([{ type: 'toggleThread', nodeId: 'a' }], base);
        expect([...collapsed.collapsedNodeIds]).toEqual(['a']);
        const reopened = run([{ type: 'toggleThread', nodeId: 'a' }], collapsed);
        expect([...reopened.collapsedNodeIds]).toEqual([]);
        expect(reopened.openThreadNodeId).toBe('a');
        expect(run([{ type: 'toggleThread', nodeId: 'b' }], reopened).openThreadNodeId).toBe('a');
        expect(run([{ type: 'toggleThread', nodeId: 'a' }], reopened).openThreadNodeId).toBeNull();
    });

    it('keeps threads and pins through Shift-adds but drops them when the selection moves on', () => {
        const pinnedA = run([{ type: 'selectionChanged', selectedIds: ['a'] }, { type: 'activateThread', nodeId: 'a' }, { type: 'pinSubmitted', nodeId: 'a', requestId: 'r-a' }], base);
        // Shift-click an earlier card: a stays selected but is no longer first (Greptile: "New pin doesn't open").
        const added = run([{ type: 'selectionChanged', selectedIds: ['b', 'a'] }], pinnedA);
        expect(added.openThreadNodeId).toBe('a');
        expect(added.pendingPin).toEqual({ nodeId: 'a', count: 1, requestId: 'r-a' });
        expect(run([{ type: 'notesChanged', counts: counts({ a: 2, b: 2, c: 0 }) }], added).openThreadNodeId).toBe('a');
        // Replacing the selection is moving on, even from an unselected start.
        const moved = run([{ type: 'selectionChanged', selectedIds: ['b'] }], pinnedA);
        expect(moved.openThreadNodeId).toBeNull();
        expect(moved.pendingPin).toBeNull();
        expect(run([{ type: 'notesChanged', counts: counts({ a: 2, b: 2, c: 0 }) }], moved).openThreadNodeId).toBeNull();
        const fromNothing = run([{ type: 'activateThread', nodeId: 'a' }, { type: 'selectionChanged', selectedIds: ['b'] }], base);
        expect(fromNothing.openThreadNodeId).toBeNull();
        // Shift-adding keeps a thread on a card outside the selection too; a partial overlap is moving on.
        const four = run([{ type: 'notesChanged', counts: counts({ a: 1, b: 2, c: 0, d: 1 }) }]);
        const offSelection = run([{ type: 'selectionChanged', selectedIds: ['b', 'c'] }, { type: 'activateThread', nodeId: 'd' }], four);
        expect(run([{ type: 'selectionChanged', selectedIds: ['b', 'c', 'a'] }], offSelection).openThreadNodeId).toBe('d');
        expect(run([{ type: 'selectionChanged', selectedIds: ['c', 'a'] }], offSelection).openThreadNodeId).toBeNull();
        // Selecting the thread's own card keeps it.
        expect(run([{ type: 'activateThread', nodeId: 'a' }, { type: 'selectionChanged', selectedIds: ['a'] }], base).openThreadNodeId).toBe('a');
    });

    it('opens a pinned card thread only when its saved note arrives', () => {
        const pinned = run([{ type: 'openComposer', nodeId: 'c' }, { type: 'pinSubmitted', nodeId: 'c', requestId: 'r-c' }], base);
        expect(pinned.composerNodeId).toBeNull();
        expect(pinned.pendingPin).toEqual({ nodeId: 'c', count: 0, requestId: 'r-c' });
        const unrelated = run([{ type: 'notesChanged', counts: counts({ a: 3, b: 2, c: 0 }) }], pinned);
        expect(unrelated.openThreadNodeId).toBeNull();
        expect(unrelated.pendingPin).toEqual({ nodeId: 'c', count: 0, requestId: 'r-c' });
        // A failure answering another note command (say, resolving a note the agent just deleted) keeps it.
        expect(run([{ type: 'pinFailed', requestId: 'r-other' }], unrelated)).toBe(unrelated);
        expect(run([{ type: 'notesChanged', counts: counts({ a: 3, b: 2, c: 1 }) }], unrelated).openThreadNodeId).toBe('c');
        // Its own failure, an empty-canvas click, a display-mode change, or the card leaving the canvas forgets it.
        for (const drop of [{ type: 'pinFailed', requestId: 'r-c' }, { type: 'paneClicked' }, { type: 'cycleVisibility' }, { type: 'notesChanged', counts: counts({ a: 1, b: 2 }) }] as OverlayEvent[]) {
            const s = run([drop, { type: 'notesChanged', counts: counts({ a: 1, b: 2, c: 1 }) }], pinned);
            expect(s.pendingPin).toBeNull();
            expect(s.openThreadNodeId).toBeNull();
        }
        // Pinning while overlays are hidden shows them again.
        const hidden = run([{ type: 'cycleVisibility' }, { type: 'cycleVisibility' }, { type: 'toggleThread', nodeId: 'a' }], base);
        expect(run([{ type: 'pinSubmitted', nodeId: 'a', requestId: 'r-a' }], hidden).overlayVisibility).toBe('expanded');
        expect(run([{ type: 'pinSubmitted', nodeId: 'missing', requestId: 'r-missing' }], hidden)).toBe(hidden);
        // A saved pin re-expands a collapsed thread.
        const collapsedPin = run([{ type: 'toggleThread', nodeId: 'a' }, { type: 'pinSubmitted', nodeId: 'a', requestId: 'r-a' }, { type: 'notesChanged', counts: counts({ a: 2, b: 2, c: 0 }) }], base);
        expect(collapsedPin.openThreadNodeId).toBe('a');
        expect([...collapsedPin.collapsedNodeIds]).toEqual([]);
    });

    it('cancelling the editor keeps the right thread open', () => {
        // From the editor: its card wins when it has notes (even ones that arrived while drafting).
        const drafting = run([{ type: 'activateThread', nodeId: 'b' }, { type: 'openComposer', nodeId: 'c' }, { type: 'notesChanged', counts: counts({ a: 1, b: 2, c: 1 }) }], base);
        expect(run([{ type: 'cancelComposer', from: 'editor' }], drafting).openThreadNodeId).toBe('c');
        // From elsewhere (Escape inside b's thread): the open thread wins (Greptile: "Escape switches active threads").
        expect(run([{ type: 'cancelComposer', from: 'canvas' }], drafting).openThreadNodeId).toBe('b');
        // A card without notes keeps whatever was open, or nothing.
        const emptyEditor = run([{ type: 'activateThread', nodeId: 'b' }, { type: 'openComposer', nodeId: 'c' }], base);
        expect(run([{ type: 'cancelComposer', from: 'editor' }], emptyEditor).openThreadNodeId).toBe('b');
        expect(run([{ type: 'openComposer', nodeId: 'c' }, { type: 'cancelComposer', from: 'editor' }], base).openThreadNodeId).toBeNull();
        expect(run([{ type: 'cancelComposer', from: 'editor' }], base).openThreadNodeId).toBeNull();
    });

    it('keeps annotate mode and the editor exclusive, and resets on scope change', () => {
        const annotating = run([{ type: 'toggleAnnotateMode' }], base);
        expect(annotating.annotateMode).toBe(true);
        const editing = run([{ type: 'openComposer', nodeId: 'a' }], annotating);
        expect([editing.annotateMode, editing.composerNodeId]).toEqual([false, 'a']);
        expect(run([{ type: 'toggleAnnotateMode' }], editing).composerNodeId).toBeNull();
        expect(run([{ type: 'exitAnnotateMode' }], annotating).annotateMode).toBe(false);
        expect(run([{ type: 'cancelComposer', from: 'canvas' }], annotating).annotateMode).toBe(false);
        // Opening the editor on a card that is not collapsed leaves the collapsed set untouched.
        const collapsedB = run([{ type: 'toggleThread', nodeId: 'b' }], base);
        expect(run([{ type: 'openComposer', nodeId: 'a' }], collapsedB).collapsedNodeIds).toBe(collapsedB.collapsedNodeIds);
        expect(run([{ type: 'openComposer', nodeId: 'missing' }], base)).toBe(base);
        // The editor's card leaving the canvas closes the editor.
        expect(run([{ type: 'notesChanged', counts: counts({ b: 2 }) }], editing).composerNodeId).toBeNull();
        const busy = run([{ type: 'cycleVisibility' }, { type: 'selectionChanged', selectedIds: ['a'] }, { type: 'toggleThread', nodeId: 'a' }, { type: 'pinSubmitted', nodeId: 'b', requestId: 'r-b' }, { type: 'toggleAnnotateMode' }], base);
        expect(run([{ type: 'scopeChanged' }], busy)).toEqual({
            ...initialOverlayState, overlayVisibility: 'badges', noteCounts: busy.noteCounts, selectedIds: ['a'],
        });
    });

    it('keeps every rule over random event sequences (seeded fast-check)', () => {
        const ids = ['a', 'b', 'c', 'd'] as const;
        const id = fc.constantFrom(...ids);
        const requestIdArb = fc.constantFrom('r1', 'r2');
        const countsArb = fc.dictionary(id, fc.integer({ min: 0, max: 3 })).map(d => counts(d));
        const event: fc.Arbitrary<OverlayEvent> = fc.oneof(
            fc.constant({ type: 'scopeChanged' } as const),
            countsArb.map(c => ({ type: 'notesChanged', counts: c }) as const),
            fc.uniqueArray(id, { maxLength: 4 }).map(s => ({ type: 'selectionChanged', selectedIds: s }) as const),
            fc.constant({ type: 'paneClicked' } as const),
            fc.constant({ type: 'cycleVisibility' } as const),
            fc.constant({ type: 'toggleAnnotateMode' } as const),
            fc.constant({ type: 'exitAnnotateMode' } as const),
            id.map(n => ({ type: 'openComposer', nodeId: n }) as const),
            fc.constantFrom('editor', 'canvas').map(from => ({ type: 'cancelComposer', from }) as const),
            fc.tuple(id, requestIdArb).map(([n, requestId]) => ({ type: 'pinSubmitted', nodeId: n, requestId }) as const),
            requestIdArb.map(requestId => ({ type: 'pinFailed', requestId }) as const),
            id.map(n => ({ type: 'activateThread', nodeId: n }) as const),
            id.map(n => ({ type: 'toggleThread', nodeId: n }) as const),
        );
        fc.assert(
            fc.property(fc.array(event, { maxLength: 30 }), events => {
                let s = initialOverlayState;
                for (const e of events) {
                    const prev = s;
                    s = overlayReducer(prev, e);
                    const notes = (n: string) => s.noteCounts.get(n) ?? 0;
                    // Rules 1, 2, 6 hold after every event.
                    if (s.openThreadNodeId !== null) expect(notes(s.openThreadNodeId)).toBeGreaterThan(0);
                    if (s.composerNodeId !== null) expect(s.noteCounts.has(s.composerNodeId)).toBe(true);
                    if (s.pendingPin) expect(s.noteCounts.has(s.pendingPin.nodeId)).toBe(true);
                    if (s.composerNodeId !== null) expect(s.annotateMode).toBe(false);
                    // Rule 3: moving on.
                    if (e.type === 'paneClicked' || e.type === 'cycleVisibility' || e.type === 'scopeChanged') expect(s.openThreadNodeId).toBeNull();
                    if (e.type === 'paneClicked' || e.type === 'cycleVisibility' || e.type === 'scopeChanged') expect(s.pendingPin).toBeNull();
                    // Clicking empty canvas closes threads but keeps the display mode and collapsed threads.
                    if (e.type === 'paneClicked') expect([s.overlayVisibility, s.collapsedNodeIds]).toEqual([prev.overlayVisibility, prev.collapsedNodeIds]);
                    if (e.type === 'selectionChanged') {
                        const grew = prev.selectedIds.length > 0 && prev.selectedIds.every(n => e.selectedIds.includes(n));
                        if (!grew && s.openThreadNodeId !== null) expect(e.selectedIds).toContain(s.openThreadNodeId);
                        if (!grew && s.pendingPin) expect(e.selectedIds).toContain(s.pendingPin.nodeId);
                        if (grew) expect([s.openThreadNodeId, s.pendingPin]).toEqual([prev.openThreadNodeId, prev.pendingPin]);
                    }
                    // Rule 4: a pending pin opens its thread exactly when the saved note arrives.
                    if (e.type === 'notesChanged' && prev.pendingPin && (e.counts.get(prev.pendingPin.nodeId) ?? 0) > prev.pendingPin.count) {
                        expect(s.openThreadNodeId).toBe(prev.pendingPin.nodeId);
                        expect(s.pendingPin).toBeNull();
                    }
                    if (e.type === 'notesChanged' && !prev.pendingPin && s.openThreadNodeId !== null) {
                        expect(s.openThreadNodeId).toBe(prev.openThreadNodeId);
                    }
                    if (e.type === 'pinFailed') expect(s.pendingPin).toBe(prev.pendingPin?.requestId === e.requestId ? null : prev.pendingPin);
                    // Rule 5: cancelling picks the editor card (from the editor) or the open thread (from elsewhere).
                    if (e.type === 'cancelComposer') {
                        const prevNotes = (n: string | null) => n !== null && (prev.noteCounts.get(n) ?? 0) > 0;
                        const [first, second] = e.from === 'editor'
                            ? [prev.composerNodeId, prev.openThreadNodeId]
                            : [prev.openThreadNodeId, prev.composerNodeId];
                        expect(s.openThreadNodeId).toBe(prevNotes(first) ? first : prevNotes(second) ? second : null);
                        expect(s.composerNodeId).toBeNull();
                    }
                }
            }),
            { seed: 20261225, numRuns: 400 },
        );
    });
});
