import * as fs from 'fs/promises';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fc from 'fast-check';

import { estimateNodeSize } from '../src/harness/auto_layout';
import {
    annotationTargetForNode,
    buildGraph,
    computeCanvasBoundsWithOverlays,
    createActivityExpiryController,
    fitCanvasWithOverlays,
    formatFlowItemTarget,
    formatFlowTarget,
    formatOpenNotesPrompt,
    isAnnotatableNodeKind,
    isNodeActiveForActivity,
    isOpenHumanNote,
    OVERLAY_MAX_EXTENT_Y,
    prefersReducedMotion,
    revealOffset,
    revealSpans,
    resolveFocusTarget,
    ROOT_SCOPE,
    visibleOverlayNodeIds,
} from '../src/harness/graph';
import type { AgentActivityEvent, BoardNote, HarnessSnapshot } from '../vscode-extension/src/harness_protocol';
import {
    generateBridgeToken,
    LIVE_BRIDGE_TOKEN_HEADER,
    verifyBridgeToken,
    writeLiveBridgeRecord,
} from '../vscode-extension/src/live_bridge';
import { MCP_SCHEMA_TOKENS_EST, MCP_TOOLS, SlateMcpServer } from '../vscode-extension/src/mcp/slate_mcp_server';
import { applyPointDelta, mergeBoardNotes, mergeFlowPositions, mergeLayouts, parseLayout, serializeLayout, type SlateLayout } from '../vscode-extension/src/slate_model';

/** Independent reference decoder: the canonical `flow-item:<enc flow>:<enc item>` form of a target, or null when malformed. */
function decodeTargetOrNull(target: string): string | null {
    const match = /^flow-item:([^:]+):(.+)$/.exec(target);
    if (!match) return null;
    try {
        const flow = decodeURIComponent(match[1]);
        const item = decodeURIComponent(match[2]);
        return flow && item ? `flow-item:${encodeURIComponent(flow)}:${encodeURIComponent(item)}` : null;
    } catch {
        return null;
    }
}

describe('Interactive Node Annotation Overlays & MCP Token Efficiency', () => {
    let tmpDir: string;
    let server: SlateMcpServer;

    beforeEach(async () => {
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slate-overlay-'));
        await fs.mkdir(path.join(tmpDir, 'slate', 'nodes'), { recursive: true });
        await fs.mkdir(path.join(tmpDir, 'slate', 'flows'), { recursive: true });
        await fs.writeFile(
            path.join(tmpDir, 'slate', 'slate.json'),
            JSON.stringify({ slate: 3, name: 'overlay_demo', language: 'python', compile: { outDir: 'src' } }, null, 2),
        );
        await fs.writeFile(
            path.join(tmpDir, 'slate', 'layout.json'),
            JSON.stringify({ positions: { clamp: { x: 100, y: 120 } }, notes: [] }, null, 2),
        );
        await fs.writeFile(
            path.join(tmpDir, 'slate', 'nodes', 'clamp.json'),
            JSON.stringify({
                slate: 3,
                name: 'clamp',
                intent: 'Clamp value to bounds',
                contract: 'lower <= upper',
                locked: false,
                code: ['def clamp(value: int, lower: int, upper: int) -> int:', '    return max(lower, min(upper, value))'],
            }, null, 2),
        );
        await fs.writeFile(
            path.join(tmpDir, 'slate', 'nodes', 'scale.json'),
            JSON.stringify({
                slate: 3,
                name: 'scale',
                intent: 'Scale integer',
                contract: '',
                locked: false,
                code: ['def scale(x: int, factor: int) -> int:', '    return x * factor'],
            }, null, 2),
        );
        await fs.writeFile(
            path.join(tmpDir, 'slate', 'nodes', 'double.json'),
            JSON.stringify({
                slate: 3,
                name: 'double',
                intent: 'Double value',
                contract: '',
                locked: false,
                code: ['def double(x: int) -> int:', '    return x * 2'],
            }, null, 2),
        );
        server = new SlateMcpServer(tmpDir, undefined, { isTrusted: true });
    });

    afterEach(async () => {
        server.close();
        await fs.rm(tmpDir, { recursive: true, force: true });
    });

    describe('Layout persistence & concurrent three-way note merge', () => {
        it('round-trips overlay note metadata while keeping legacy board notes unchanged', () => {
            const legacy: BoardNote = { id: 'b1', title: 'Legacy', body: 'Board card', attachedTo: 'clamp' };
            const overlay: BoardNote = {
                id: 'o1',
                title: 'Handle NaN',
                body: 'Handle NaN inputs cleanly',
                attachedTo: 'clamp',
                mode: 'overlay',
                author: 'human',
                status: 'open',
                tag: 'fix',
                replies: [{ id: 'r1', author: 'agent', body: 'Added guard', createdAt: '2026-12-24T00:00:00.000Z' }],
                createdAt: '2026-12-24T00:00:00.000Z',
                updatedAt: '2026-12-24T00:01:00.000Z',
            };
            const text = serializeLayout({
                positions: {},
                notes: [legacy, overlay],
                refs: [],
                placeholders: [],
                mapPositions: {},
                flowPositions: {},
            });
            const parsed = parseLayout(text);
            expect(parsed.notes).toEqual([legacy, overlay]);
            expect(Object.keys(parsed.notes[0])).toEqual(['id', 'title', 'body', 'attachedTo']);
        });

        it('mergeBoardNotes preserves concurrently added human notes while applying updates and deletes', () => {
            const base: BoardNote[] = [
                { id: 'n1', title: 'Keep', body: 'a', attachedTo: 'clamp' },
                { id: 'n2', title: 'Delete me', body: 'b', attachedTo: 'scale' },
            ];
            const latest: BoardNote[] = [
                ...base,
                { id: 'human-mid-run', title: 'Watch edge case', body: 'Handle 0', attachedTo: 'clamp', mode: 'overlay', author: 'human', status: 'open' },
            ];
            const next: BoardNote[] = [
                { id: 'n1', title: 'Updated', body: 'a2', attachedTo: 'clamp' },
                { id: 'agent-new', title: 'Agent note', body: 'done', attachedTo: 'double', author: 'agent' },
            ];
            const merged = mergeBoardNotes(latest, base, next);
            expect(merged.map(n => n.id)).toEqual(['n1', 'human-mid-run', 'agent-new']);
            expect(merged[0].title).toBe('Updated');
            expect(merged[1].body).toBe('Handle 0');
        });

        it('mergeBoardNotes does not resurrect notes deleted concurrently by a human', () => {
            const base: BoardNote[] = [
                { id: 'n1', title: 'Keep', body: 'a', attachedTo: 'clamp' },
                { id: 'n2', title: 'Human will delete', body: 'old', attachedTo: 'scale', mode: 'overlay', author: 'human', status: 'open' },
            ];
            // Human deleted n2 while agent was working
            const latest: BoardNote[] = [
                { id: 'n1', title: 'Keep', body: 'a', attachedTo: 'clamp' },
            ];
            // Agent did not modify n2 (still identical to base) and added n3
            const next: BoardNote[] = [
                { id: 'n1', title: 'Keep updated', body: 'a2', attachedTo: 'clamp' },
                { id: 'n2', title: 'Human will delete', body: 'old', attachedTo: 'scale', mode: 'overlay', author: 'human', status: 'open' },
                { id: 'n3', title: 'Agent added', body: 'new', attachedTo: 'double', author: 'agent' },
            ];
            const merged = mergeBoardNotes(latest, base, next);
            expect(merged.map(n => n.id)).toEqual(['n1', 'n3']);
            expect(merged.some(n => n.id === 'n2')).toBe(false);
        });

        it('mergeBoardNotes unions concurrent human and agent replies on the same note', () => {
            const seedReply = { id: 'r0', author: 'human' as const, body: 'Initial question', createdAt: '2026-12-24T00:00:00.000Z' };
            const humanReply = { id: 'r-human', author: 'human' as const, body: 'Also check negative inputs', createdAt: '2026-12-24T00:01:00.000Z' };
            const agentReply = { id: 'r-agent', author: 'agent' as const, body: 'Added lower > upper guard', createdAt: '2026-12-24T00:01:05.000Z' };
            const base: BoardNote[] = [
                { id: 'n1', title: 'Thread', body: 'Check bounds', attachedTo: 'clamp', mode: 'overlay', author: 'human', status: 'open', replies: [seedReply] },
            ];
            const latest: BoardNote[] = [
                { id: 'n1', title: 'Thread', body: 'Check bounds', attachedTo: 'clamp', mode: 'overlay', author: 'human', status: 'open', replies: [seedReply, humanReply] },
            ];
            const next: BoardNote[] = [
                { id: 'n1', title: 'Thread', body: 'Check bounds', attachedTo: 'clamp', mode: 'overlay', author: 'human', status: 'addressed', replies: [seedReply, agentReply] },
            ];
            const merged = mergeBoardNotes(latest, base, next);
            expect(merged).toHaveLength(1);
            const replyIds = (merged[0].replies ?? []).map(r => r.id);
            expect(replyIds).toContain('r0');
            expect(replyIds).toContain('r-human');
            expect(replyIds).toContain('r-agent');
            expect(replyIds).toHaveLength(3);
        });

        it('mergeBoardNotes lets delete win even when next edited and replied to the deleted note', () => {
            const base: BoardNote[] = [
                { id: 'n1', title: 'Keep', body: 'a', attachedTo: 'clamp' },
                { id: 'n2', title: 'Deleted on canvas', body: 'orig', attachedTo: 'scale', mode: 'overlay', author: 'human', status: 'open' },
            ];
            const latest: BoardNote[] = [
                { id: 'n1', title: 'Keep', body: 'a', attachedTo: 'clamp' },
            ];
            const next: BoardNote[] = [
                { id: 'n1', title: 'Keep', body: 'a', attachedTo: 'clamp' },
                {
                    id: 'n2',
                    title: 'Deleted on canvas (edited)',
                    body: 'MCP edited body',
                    attachedTo: 'scale',
                    mode: 'overlay',
                    author: 'human',
                    status: 'addressed',
                    replies: [{ id: 'r1', author: 'agent', body: 'Handled', createdAt: '2026-12-24T00:05:00.000Z' }],
                    updatedAt: '2026-12-24T00:05:00.000Z',
                },
            ];
            const merged = mergeBoardNotes(latest, base, next);
            expect(merged.map(n => n.id)).toEqual(['n1']);
        });

        it('mergeBoardNotes performs per-field 3-way merge of simultaneous MCP body edit and canvas status resolution', () => {
            const base: BoardNote[] = [
                {
                    id: 'n1',
                    title: 'Bounds',
                    body: 'Check lower',
                    attachedTo: 'clamp',
                    mode: 'overlay',
                    author: 'human',
                    status: 'open',
                    tag: 'fix',
                    updatedAt: '2026-12-24T00:00:00.000Z',
                },
            ];
            // Canvas resolved status while MCP edited body and tag concurrently
            const latest: BoardNote[] = [
                {
                    ...base[0],
                    status: 'resolved',
                    updatedAt: '2026-12-24T00:02:00.000Z',
                },
            ];
            const next: BoardNote[] = [
                {
                    ...base[0],
                    body: 'Check lower <= upper',
                    tag: 'change',
                    updatedAt: '2026-12-24T00:01:00.000Z',
                },
            ];
            const merged = mergeBoardNotes(latest, base, next);
            expect(merged).toHaveLength(1);
            expect(merged[0].body).toBe('Check lower <= upper');
            expect(merged[0].tag).toBe('change');
            expect(merged[0].status).toBe('resolved');
        });

        it('mergeBoardNotes preserves human follow-up reopen status over concurrent agent reply', () => {
            const seed = { id: 'r0', author: 'human' as const, body: 'Initial', createdAt: '2026-12-24T00:00:00.000Z' };
            const base: BoardNote[] = [
                {
                    id: 'n1',
                    title: 'Thread',
                    body: 'Check bounds',
                    attachedTo: 'clamp',
                    mode: 'overlay',
                    author: 'human',
                    status: 'addressed',
                    replies: [seed],
                    updatedAt: '2026-12-24T00:01:00.000Z',
                },
            ];
            // Human reopened with a follow-up reply on canvas
            const latest: BoardNote[] = [
                {
                    ...base[0],
                    status: 'open',
                    replies: [seed, { id: 'r-human-2', author: 'human', body: 'Still fails on NaN', createdAt: '2026-12-24T00:02:00.000Z' }],
                    updatedAt: '2026-12-24T00:02:00.000Z',
                },
            ];
            // Concurrent agent reply with a later timestamp attempting to set status='addressed'
            const next: BoardNote[] = [
                {
                    ...base[0],
                    status: 'addressed',
                    replies: [seed, { id: 'r-agent-2', author: 'agent', body: 'Added check', createdAt: '2026-12-24T00:03:00.000Z' }],
                    updatedAt: '2026-12-24T00:03:00.000Z',
                },
            ];
            const merged = mergeBoardNotes(latest, base, next);
            expect(merged).toHaveLength(1);
            expect(merged[0].status).toBe('open');
            expect((merged[0].replies ?? []).map(r => r.id)).toEqual(['r0', 'r-human-2', 'r-agent-2']);
        });

        it('validates all parseBoardNote metadata, reply filtering, defaults, and rejection branches', () => {
            const rawLayout = JSON.stringify({
                positions: {},
                notes: [
                    // Rejected invalid note entries
                    null,
                    'not-an-object',
                    { id: 123, title: 'Bad id', body: 'x', attachedTo: null },
                    { id: 'bad-title', title: 99, body: 'x', attachedTo: null },
                    { id: 'bad-body', title: 'T', body: false, attachedTo: null },
                    { id: 'bad-target', title: 'T', body: 'B', attachedTo: 42 },
                    { id: 'undef-target', title: 'T', body: 'B' },
                    // Valid note with invalid optional metadata, blank timestamps, and empty replies
                    {
                        id: 'invalid-meta',
                        title: 'Meta',
                        body: 'Body',
                        attachedTo: null,
                        mode: 'floating',
                        author: 'bot',
                        status: 'archived',
                        tag: 'urgent',
                        replies: [],
                        createdAt: '',
                        updatedAt: '',
                    },
                    // Valid note whose replies contain only invalid entries (suppressed to undefined) and non-string timestamps
                    {
                        id: 'only-bad-replies',
                        title: 'Bad replies',
                        body: 'Body',
                        attachedTo: 'clamp',
                        mode: 'board',
                        author: 'agent',
                        status: 'resolved',
                        tag: 'keep',
                        replies: [null, 'str', { id: 1, body: 'no' }, { id: 'r-no-body' }],
                        createdAt: 123,
                        updatedAt: null,
                    },
                    // Valid note with mixed replies testing filtering and defaults (author='human', createdAt='')
                    {
                        id: 'mixed-replies',
                        title: 'Mixed',
                        body: 'Body',
                        attachedTo: 'clamp',
                        mode: 'overlay',
                        replies: [
                            null,
                            { body: 'missing id' },
                            { id: 'r-valid', author: 'agent', body: 'Fixed', createdAt: '2026-12-25T00:00:00.000Z' },
                            { id: 'r-default-author', author: 'unknown', body: 'Fallback author', createdAt: '2026-12-25T00:01:00.000Z' },
                            { id: 'r-missing-fields', body: 'Missing author & ts', createdAt: 999 },
                        ],
                    },
                    // Valid note with non-array replies
                    {
                        id: 'non-array-replies',
                        title: 'Non-array',
                        body: 'Body',
                        attachedTo: 'clamp',
                        replies: 'oops',
                    },
                ],
            });
            const parsed = parseLayout(rawLayout);
            expect(parsed.notes.map(n => n.id)).toEqual([
                'invalid-meta',
                'only-bad-replies',
                'mixed-replies',
                'non-array-replies',
            ]);

            const invalidMeta = parsed.notes[0];
            expect(invalidMeta.attachedTo).toBeNull();
            expect(invalidMeta.mode).toBeUndefined();
            expect(invalidMeta.author).toBeUndefined();
            expect(invalidMeta.status).toBeUndefined();
            expect(invalidMeta.tag).toBeUndefined();
            expect(invalidMeta.replies).toBeUndefined();
            expect(invalidMeta.createdAt).toBeUndefined();
            expect(invalidMeta.updatedAt).toBeUndefined();

            const onlyBadReplies = parsed.notes[1];
            expect(onlyBadReplies.mode).toBe('board');
            expect(onlyBadReplies.author).toBe('agent');
            expect(onlyBadReplies.status).toBe('resolved');
            expect(onlyBadReplies.tag).toBe('keep');
            expect(onlyBadReplies.replies).toBeUndefined();
            expect(onlyBadReplies.createdAt).toBeUndefined();
            expect(onlyBadReplies.updatedAt).toBeUndefined();

            const mixed = parsed.notes[2];
            expect(mixed.replies).toEqual([
                { id: 'r-valid', author: 'agent', body: 'Fixed', createdAt: '2026-12-25T00:00:00.000Z' },
                { id: 'r-default-author', author: 'human', body: 'Fallback author', createdAt: '2026-12-25T00:01:00.000Z' },
                { id: 'r-missing-fields', author: 'human', body: 'Missing author & ts', createdAt: '' },
            ]);

            expect(parsed.notes[3].replies).toBeUndefined();
        });

        it('satisfies algebraic 3-way merge invariants for mergeBoardNotes (seeded fast-check)', () => {
            const isoArb = fc.integer({ min: 0, max: 50 }).map(n => `2026-12-25T00:00:${String(n).padStart(2, '0')}.000Z`);
            const replyArb = fc.record({
                id: fc.constantFrom('r1', 'r2', 'r3', 'r4', 'r5'),
                author: fc.constantFrom<'human' | 'agent'>('human', 'agent'),
                body: fc.string({ minLength: 1, maxLength: 16 }),
                createdAt: isoArb,
            });
            const noteArb = (idArb: fc.Arbitrary<string>): fc.Arbitrary<BoardNote> => fc.record({
                id: idArb,
                title: fc.string({ minLength: 1, maxLength: 12 }),
                body: fc.string({ minLength: 0, maxLength: 20 }),
                attachedTo: fc.option(fc.constantFrom('clamp', 'scale', 'flow-card:pipe'), { nil: null }),
                mode: fc.option(fc.constantFrom<'board' | 'overlay'>('board', 'overlay'), { nil: undefined }),
                author: fc.option(fc.constantFrom<'human' | 'agent'>('human', 'agent'), { nil: undefined }),
                status: fc.option(fc.constantFrom<'open' | 'addressed' | 'resolved'>('open', 'addressed', 'resolved'), { nil: undefined }),
                tag: fc.option(fc.constantFrom<'fix' | 'change' | 'question' | 'keep' | 'split'>('fix', 'change', 'question', 'keep', 'split'), { nil: undefined }),
                replies: fc.option(fc.uniqueArray(replyArb, { selector: r => r.id, maxLength: 4 }), { nil: undefined }),
                updatedAt: fc.option(isoArb, { nil: undefined }),
            }).map(n => {
                const clean: BoardNote = { id: n.id, title: n.title, body: n.body, attachedTo: n.attachedTo };
                if (n.mode !== undefined) clean.mode = n.mode;
                if (n.author !== undefined) clean.author = n.author;
                if (n.status !== undefined) clean.status = n.status;
                if (n.tag !== undefined) clean.tag = n.tag;
                if (n.replies && n.replies.length > 0) clean.replies = n.replies;
                if (n.updatedAt !== undefined) clean.updatedAt = n.updatedAt;
                return clean;
            });
            const noteListArb = fc.uniqueArray(noteArb(fc.constantFrom('n1', 'n2', 'n3', 'n4', 'n5')), {
                selector: n => n.id,
                maxLength: 5,
            });

            fc.assert(
                fc.property(noteListArb, noteListArb, noteListArb, (latest, base, next) => {
                    const merged = mergeBoardNotes(latest, base, next);
                    const mergedIds = merged.map(n => n.id);
                    // 1. No duplicate note IDs.
                    expect(new Set(mergedIds).size).toBe(mergedIds.length);

                    const baseIds = new Set(base.map(n => n.id));
                    const latestById = new Map(latest.map(n => [n.id, n]));
                    const nextById = new Map(next.map(n => [n.id, n]));
                    const mergedById = new Map(merged.map(n => [n.id, n]));

                    // 2. Delete wins over concurrent edit.
                    for (const id of baseIds) {
                        if (!latestById.has(id) || !nextById.has(id)) {
                            expect(mergedById.has(id)).toBe(false);
                        }
                    }

                    // 3. Concurrent additions absent from base are always preserved.
                    for (const id of [...latestById.keys(), ...nextById.keys()]) {
                        if (!baseIds.has(id)) {
                            expect(mergedById.has(id)).toBe(true);
                        }
                    }

                    // 4. Surviving diverged notes preserve union of reply IDs in monotonic timestamp order.
                    for (const [id, note] of mergedById) {
                        const l = latestById.get(id);
                        const r = nextById.get(id);
                        const b = base.find(item => item.id === id);
                        const bothDiverged = Boolean(l && r && (!b || (JSON.stringify(l) !== JSON.stringify(b) && JSON.stringify(r) !== JSON.stringify(b))));
                        if (bothDiverged && l && r) {
                            const expectedReplyIds = new Set([
                                ...(l.replies ?? []).map(x => x.id),
                                ...(r.replies ?? []).map(x => x.id),
                            ]);
                            const actualReplies = note.replies ?? [];
                            expect(new Set(actualReplies.map(x => x.id))).toEqual(expectedReplyIds);
                            for (let i = 1; i < actualReplies.length; i++) {
                                expect(actualReplies[i - 1].createdAt <= actualReplies[i].createdAt).toBe(true);
                            }
                        }
                    }

                    // 5. Identity when neither side diverged from base.
                    expect(mergeBoardNotes(base, base, base)).toEqual(base);
                }),
                { seed: 20261225, numRuns: 100 },
            );
        });

        it('satisfies algebraic 3-way merge invariants for applyPointDelta, mergeFlowPositions, and mergeLayouts (seeded fast-check)', () => {
            const keyArb = fc.constantFrom('a', 'b', 'c', 'd');
            const flowKeyArb = fc.constantFrom('f1', 'f2', 'f3');
            const pointArb = fc.record({
                x: fc.integer({ min: -500, max: 500 }),
                y: fc.integer({ min: -500, max: 500 }),
            });
            const pointMapArb = fc.dictionary(keyArb, pointArb);
            const flowPositionsArb = fc.dictionary(flowKeyArb, fc.dictionary(keyArb, pointArb, { minKeys: 1 }));

            fc.assert(
                fc.property(pointMapArb, pointMapArb, pointMapArb, (latest, base, next) => {
                    const merged = applyPointDelta(latest, base, next);
                    // 1. Delete-wins over concurrent edit (either side deleting a base key keeps it deleted).
                    for (const key of Object.keys(base)) {
                        if (!(key in latest) || !(key in next)) {
                            expect(key in merged).toBe(false);
                        }
                    }
                    // 2. Concurrent additions absent from base are always preserved (union of concurrent additions).
                    for (const key of Object.keys(latest)) {
                        if (!(key in base)) expect(key in merged).toBe(true);
                    }
                    for (const key of Object.keys(next)) {
                        if (!(key in base)) expect(merged[key]).toEqual(next[key]);
                    }
                    // 3. Idempotence / identity when neither side diverged.
                    expect(applyPointDelta(base, base, base)).toEqual(base);
                }),
                { seed: 20261225, numRuns: 100 },
            );

            fc.assert(
                fc.property(flowPositionsArb, flowPositionsArb, flowPositionsArb, (latest, base, next) => {
                    const merged = mergeFlowPositions(latest, base, next);
                    const allFlowKeys = new Set([...Object.keys(latest), ...Object.keys(base), ...Object.keys(next)]);
                    for (const flowKey of allFlowKeys) {
                        const baseEntries = base[flowKey] ?? {};
                        const latestEntries = latest[flowKey] ?? {};
                        const nextEntries = next[flowKey] ?? {};
                        // 1. Per-key delete-wins over concurrent edits.
                        for (const innerKey of Object.keys(baseEntries)) {
                            if (!(innerKey in latestEntries) || !(innerKey in nextEntries)) {
                                expect(merged[flowKey]?.[innerKey]).toBeUndefined();
                            }
                        }
                        // 2. Concurrent additions of new keys are preserved even when the other side emptied the scope.
                        for (const innerKey of Object.keys(latestEntries)) {
                            if (!(innerKey in baseEntries)) expect(merged[flowKey]?.[innerKey]).toBeDefined();
                        }
                        for (const innerKey of Object.keys(nextEntries)) {
                            if (!(innerKey in baseEntries)) expect(merged[flowKey]?.[innerKey]).toEqual(nextEntries[innerKey]);
                        }
                    }
                    // 3. No empty flow scope entries are emitted.
                    for (const entries of Object.values(merged)) {
                        expect(Object.keys(entries).length).toBeGreaterThan(0);
                    }
                    // 4. Idempotence / identity when neither side diverged.
                    expect(mergeFlowPositions(base, base, base)).toEqual(base);
                }),
                { seed: 20261225, numRuns: 100 },
            );

            // Explicit regression: removing the last saved position `a` from `pipe` on disk
            // (dropping `pipe` from `latest`) still preserves a concurrently added `b` in `next`.
            expect(mergeFlowPositions(
                {},
                { pipe: { a: { x: 1, y: 1 } } },
                { pipe: { a: { x: 1, y: 1 }, b: { x: 2, y: 3 } } },
            )).toEqual({ pipe: { b: { x: 2, y: 3 } } });

            const layoutArb = fc.record({
                positions: pointMapArb,
                mapPositions: pointMapArb,
                flowPositions: flowPositionsArb,
                notes: fc.uniqueArray(
                    fc.record({
                        id: fc.constantFrom('n1', 'n2', 'n3'),
                        title: fc.constantFrom('T1', 'T2'),
                        body: fc.constantFrom('B1', 'B2'),
                        attachedTo: fc.constantFrom<string | null>('clamp', null),
                    }),
                    { selector: n => n.id, maxLength: 3 },
                ),
            }).map((r): SlateLayout => ({
                positions: r.positions,
                mapPositions: r.mapPositions,
                flowPositions: r.flowPositions,
                notes: r.notes,
                refs: [],
                placeholders: [],
            }));

            fc.assert(
                fc.property(layoutArb, layoutArb, layoutArb, (latest, base, next) => {
                    const merged = mergeLayouts(latest, base, next);
                    const noteIds = merged.notes.map(n => n.id);
                    expect(new Set(noteIds).size).toBe(noteIds.length);
                    expect(mergeLayouts(base, base, base)).toEqual(base);
                    for (const key of Object.keys(base.positions)) {
                        if (!(key in latest.positions) || !(key in next.positions)) {
                            expect(key in merged.positions).toBe(false);
                        }
                    }
                    for (const key of Object.keys(base.mapPositions)) {
                        if (!(key in latest.mapPositions) || !(key in next.mapPositions)) {
                            expect(key in merged.mapPositions).toBe(false);
                        }
                    }
                }),
                { seed: 20261225, numRuns: 100 },
            );
        });
    });

    describe('buildGraph overlay attachment', () => {
        it('pins overlay notes onto target nodes without spawning standalone note cards or dotted edges', () => {
            const snapshot: HarnessSnapshot = {
                projectName: 'demo',
                revision: 1,
                documents: [
                    {
                        id: 'node:clamp',
                        path: 'slate/nodes/clamp.json',
                        sourceHash: 'sha256:abc',
                        valid: true,
                        stale: false,
                        diagnostics: [],
                        units: [{
                            id: 'clamp',
                            identity: 'durable',
                            kind: 'function',
                            name: 'clamp',
                            qualifiedName: 'clamp',
                            parentId: null,
                            ranges: { name: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }, declaration: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } } },
                            annotation: { intent: 'Clamp value' },
                            decorators: [],
                            signature: 'def clamp(x: int) -> int',
                        }],
                    },
                ],
                notes: [
                    { id: 'board-1', title: 'Board Card', body: 'Stays separate', attachedTo: 'clamp' },
                    { id: 'ov-1', title: 'Pin', body: 'Check lower > upper', attachedTo: 'clamp', mode: 'overlay', author: 'human', status: 'open', tag: 'fix' },
                ],
                layout: {},
            };
            const built = buildGraph(snapshot);
            const clampNode = built.nodes.find(n => n.id === 'clamp');
            expect(clampNode?.data.annotations).toHaveLength(1);
            expect(clampNode?.data.annotations?.[0].id).toBe('ov-1');
            // Standalone board card still exists, overlay does not become a separate node
            expect(built.nodes.some(n => n.id === 'board-1')).toBe(true);
            expect(built.nodes.some(n => n.id === 'ov-1')).toBe(false);
            // Only the legacy board note draws a dotted note edge
            expect(built.edges.some(e => e.id === 'note:board-1:clamp')).toBe(true);
            expect(built.edges.some(e => e.id === 'note:ov-1:clamp')).toBe(false);

            // Overlays render as floating popovers (position: absolute), so estimateNodeSize and
            // card layout never shift when annotations are added, resolved, or hidden.
            const baseSize = estimateNodeSize({ data: { ...clampNode!.data, annotations: [] } });
            expect(estimateNodeSize({ data: clampNode!.data }).height).toBe(baseSize.height);
            const resolvedOnlySize = estimateNodeSize({
                data: {
                    ...clampNode!.data,
                    annotations: [{ ...clampNode!.data.annotations![0], status: 'resolved' }],
                },
            });
            expect(resolvedOnlySize.height).toBe(baseSize.height);

            const subSnap: HarnessSnapshot = {
                ...snapshot,
                flows: [{
                    id: 'sub',
                    flow: {
                        name: 'sub',
                        inputs: [],
                        outputs: [],
                        instances: [
                            { id: 'v1', kind: 'value', value: '1' },
                            { id: 'v2', kind: 'value', value: '2' },
                        ],
                        wires: [],
                    },
                }],
                notes: [
                    { id: 'sub-ov', title: 'Sub', body: 'Check v1', attachedTo: 'flow-item:sub:v1', mode: 'overlay', author: 'human', status: 'resolved' },
                ],
            };
            const subBase = buildGraph({ ...subSnap, notes: [] }, { view: 'compose', flow: 'sub' });
            const subAnnotated = buildGraph(subSnap, { view: 'compose', flow: 'sub' });
            expect(subAnnotated.nodes.find(n => n.id === 'v2')?.position).toEqual(subBase.nodes.find(n => n.id === 'v2')?.position);
        });

        it('manages agent activity auto-expiry default TTL, overlapping replacement, ttlMs=0, idle cancel, and unmount dispose cleanly', () => {
            vi.useFakeTimers();
            try {
                let expired = 0;
                const ctrl = createActivityExpiryController(() => { expired += 1; });

                // Default TTL (5000ms)
                expect(ctrl.apply({ phase: 'forging', nodeIds: ['clamp'] })?.phase).toBe('forging');
                vi.advanceTimersByTime(4999);
                expect(expired).toBe(0);
                vi.advanceTimersByTime(1);
                expect(expired).toBe(1);

                // Overlapping active event cancels the first timer so crossing the first deadline
                // does NOT expire the newer halo early; expiry happens at the second deadline.
                expect(ctrl.apply({ phase: 'forging', nodeIds: ['clamp'], ttlMs: 5000 })?.phase).toBe('forging');
                vi.advanceTimersByTime(3000);
                expect(ctrl.apply({ phase: 'wiring', nodeIds: ['scale'], ttlMs: 5000 })?.phase).toBe('wiring');
                vi.advanceTimersByTime(2500);
                expect(expired).toBe(1);
                vi.advanceTimersByTime(2500);
                expect(expired).toBe(2);

                // ttlMs = 0 disables auto-expiry
                expect(ctrl.apply({ phase: 'wiring', nodeIds: ['clamp'], ttlMs: 0 })?.phase).toBe('wiring');
                vi.advanceTimersByTime(60_000);
                expect(expired).toBe(2);

                // idle cancels pending timer immediately
                expect(ctrl.apply({ phase: 'forging', nodeIds: ['clamp'], ttlMs: 5000 })?.phase).toBe('forging');
                expect(ctrl.apply({ phase: 'idle' })).toBeNull();
                vi.advanceTimersByTime(10_000);
                expect(expired).toBe(2);

                // dispose() (React unmount cleanup) cancels pending expiry timer so callback never fires
                expect(ctrl.apply({ phase: 'forging', nodeIds: ['clamp'], ttlMs: 5000 })?.phase).toBe('forging');
                ctrl.dispose();
                vi.advanceTimersByTime(10_000);
                expect(expired).toBe(2);
            } finally {
                vi.useRealTimers();
            }
        });
    });

    describe('MCP token efficiency', () => {
        it('keeps slimmed MCP tool schema compact across all 30 tools and returns compact single-line JSON', async () => {
            expect(MCP_TOOLS).toHaveLength(30);
            expect(MCP_SCHEMA_TOKENS_EST).toBeLessThan(5500);
            const res = await server.callTool('slate_find', { scope: 'nodes', compact: true });
            expect(res.isError).toBe(false);
            const raw = res.content[0].text;
            expect(raw).not.toContain('\n  ');
            const parsed = JSON.parse(raw);
            expect(parsed.ok).toBe(true);
            expect(parsed.nodes).toHaveLength(3);
            expect(parsed.nodes[0].path).toBeUndefined();
            expect(parsed.nodes[0].locked).toBeUndefined();
        });

        it('validates recursively that every MCP_TOOLS object schema with required defines every required key in properties', () => {
            const violations: string[] = [];
            const visit = (schema: unknown, pathLabel: string): void => {
                if (!schema || typeof schema !== 'object') return;
                if (Array.isArray(schema)) {
                    schema.forEach((item, idx) => visit(item, `${pathLabel}[${idx}]`));
                    return;
                }
                const obj = schema as Record<string, unknown>;
                if (Array.isArray(obj.required)) {
                    const props = (obj.properties && typeof obj.properties === 'object' && !Array.isArray(obj.properties))
                        ? (obj.properties as Record<string, unknown>)
                        : undefined;
                    if (!props) {
                        violations.push(`${pathLabel}: declares required [${obj.required.join(', ')}] without properties`);
                    } else {
                        for (const reqKey of obj.required) {
                            if (typeof reqKey !== 'string' || !(reqKey in props)) {
                                violations.push(`${pathLabel}: required key "${String(reqKey)}" missing from properties`);
                            }
                        }
                    }
                }
                if (obj.properties && typeof obj.properties === 'object' && !Array.isArray(obj.properties)) {
                    for (const [k, v] of Object.entries(obj.properties as Record<string, unknown>)) {
                        visit(v, `${pathLabel}.properties.${k}`);
                    }
                }
                if (obj.items !== undefined) visit(obj.items, `${pathLabel}.items`);
                for (const key of ['oneOf', 'anyOf', 'allOf'] as const) {
                    if (Array.isArray(obj[key])) visit(obj[key], `${pathLabel}.${key}`);
                }
            };

            for (const tool of MCP_TOOLS) {
                visit(tool.inputSchema, tool.name);
            }
            expect(violations).toEqual([]);
            expect(MCP_SCHEMA_TOKENS_EST).toBeLessThan(5500);

            // Verify slate_place_notes attachedTo allows both string and null (top-level and notes.items)
            const placeNotes = MCP_TOOLS.find(t => t.name === 'slate_place_notes')!;
            const topProps = placeNotes.inputSchema.properties as Record<string, any>;
            expect(topProps.attachedTo.type).toEqual(['string', 'null']);
            expect(topProps.notes.items.properties.attachedTo.type).toEqual(['string', 'null']);

            // Verify slate_define_stub.stubs.items defines properties including name, signature, intent
            const defineStub = MCP_TOOLS.find(t => t.name === 'slate_define_stub')!;
            const stubItems = (defineStub.inputSchema.properties as Record<string, any>).stubs.items;
            expect(stubItems.properties).toBeDefined();
            expect(Object.keys(stubItems.properties)).toEqual(expect.arrayContaining(['name', 'signature', 'intent', 'module', 'cases']));
        });

        it('rejects invalid limit values in slate_find (0, -1, 1.5, NaN)', async () => {
            for (const badLimit of [0, -1, 1.5, Number.NaN]) {
                const res = await server.callTool('slate_find', { scope: 'nodes', limit: badLimit });
                expect(res.isError).toBe(true);
                expect(res.content[0].text).toContain('slate_find "limit" must be a positive integer.');
            }
        });

        it('supports limit and openNotesOnly in slate_find with truncation totals', async () => {
            await server.callTool('slate_place_notes', {
                notes: [
                    { id: 'n-open', title: 'Open', body: 'Fix me', attachedTo: 'clamp', mode: 'overlay', author: 'human', status: 'open' },
                    { id: 'n-done', title: 'Done', body: 'Already done', attachedTo: 'scale', mode: 'overlay', author: 'human', status: 'resolved' },
                ],
            });
            const limited = await server.callTool('slate_find', { scope: 'nodes', limit: 2, compact: true });
            const limParsed = JSON.parse(limited.content[0].text);
            expect(limParsed.nodes).toHaveLength(2);
            expect(limParsed.truncated).toBe(true);
            expect(limParsed.totals.nodes).toBe(3);

            const openOnly = await server.callTool('slate_find', { scope: 'notes', openNotesOnly: true });
            const openParsed = JSON.parse(openOnly.content[0].text);
            expect(openParsed.notes.map((n: any) => n.id)).toEqual(['n-open']);
        });

        it('covers compact and non-compact slate_find flow and note serialization branches', async () => {
            const wireWith = await server.callTool('slate_wire_flow', {
                flow: 'with_ports',
                inputs: [{ name: 'x', annotation: 'int' }],
                outputs: [{ name: 'y', annotation: 'int' }],
                instances: [
                    { id: 'd1', node: 'double' },
                    { id: 'd2', node: 'double' },
                ],
                wires: [{ from: 'd1.out', to: 'd2.in:x' }],
            });
            expect(wireWith.isError).toBe(false);
            const wireNo = await server.callTool('slate_wire_flow', {
                flow: 'no_ports',
                instances: [{ id: 'v1', kind: 'value', value: '1' }],
            });
            expect(wireNo.isError).toBe(false);

            const compactFlows = JSON.parse((await server.callTool('slate_find', { scope: 'flows', compact: true })).content[0].text);
            const cWith = compactFlows.flows.find((f: any) => f.id === 'with_ports');
            const cEmpty = compactFlows.flows.find((f: any) => f.id === 'no_ports');
            expect(cWith).toEqual({ id: 'with_ports', inputs: ['x'], outputs: ['y'], instanceCount: 2, wireCount: 1 });
            expect('name' in cWith).toBe(false);
            expect('path' in cWith).toBe(false);
            expect(cEmpty).toEqual({ id: 'no_ports', instanceCount: 1, wireCount: 0 });
            expect('inputs' in cEmpty).toBe(false);
            expect('outputs' in cEmpty).toBe(false);

            const fullFlows = JSON.parse((await server.callTool('slate_find', { scope: 'flows', compact: false })).content[0].text);
            const fEmpty = fullFlows.flows.find((f: any) => f.id === 'no_ports');
            expect(fEmpty.name).toBe('no_ports');
            expect(fEmpty.path).toBe('slate/flows/no_ports.json');
            expect(fEmpty.inputs).toEqual([]);
            expect(fEmpty.outputs).toEqual([]);

            await server.callTool('slate_place_notes', {
                notes: [
                    { id: 'n-pos', title: 'Positioned', body: 'Has coords', attachedTo: 'clamp', mode: 'overlay', author: 'human', status: 'open', tag: 'fix', position: { x: 120, y: 240 } },
                    { id: 'n-nopos', title: 'Unpositioned', body: 'No coords', attachedTo: null },
                ],
            });
            await server.callTool('slate_place_notes', { replyTo: 'n-pos', body: 'Agent reply' });
            // Ensure n-pos has coordinates and n-nopos has none so both pos-present and pos-null branches are exercised.
            const layoutPath = path.join(tmpDir, 'slate', 'layout.json');
            const rawLayout = JSON.parse(await fs.readFile(layoutPath, 'utf8'));
            rawLayout.positions['n-pos'] = { x: 120, y: 240 };
            delete rawLayout.positions['n-nopos'];
            await fs.writeFile(layoutPath, JSON.stringify(rawLayout, null, 2));

            const compactNotes = JSON.parse((await server.callTool('slate_find', { scope: 'notes', compact: true })).content[0].text);
            const cnPos = compactNotes.notes.find((n: any) => n.id === 'n-pos');
            const cnNoPos = compactNotes.notes.find((n: any) => n.id === 'n-nopos');
            expect(cnPos.position).toEqual({ x: 120, y: 240 });
            expect(cnPos.mode).toBe('overlay');
            expect(cnPos.author).toBe('human');
            expect(cnPos.status).toBe('addressed');
            expect(cnPos.tag).toBe('fix');
            expect(cnPos.replies).toHaveLength(1);
            expect('position' in cnNoPos).toBe(false);

            const fullNotes = JSON.parse((await server.callTool('slate_find', { scope: 'notes', compact: false })).content[0].text);
            const fnPos = fullNotes.notes.find((n: any) => n.id === 'n-pos');
            const fnNoPos = fullNotes.notes.find((n: any) => n.id === 'n-nopos');
            expect(fnPos.position).toEqual({ x: 120, y: 240 });
            expect('position' in fnNoPos).toBe(true);
            expect(fnNoPos.position).toBeNull();
        });

        it('reports MCP payload token estimates in slate_usage including failed and unknown tool calls', async () => {
            await server.callTool('slate_find', { scope: 'nodes', compact: true });
            const failed = await server.callTool('slate_find', { scope: 'nodes', limit: 0 });
            expect(failed.isError).toBe(true);
            const unknown = await server.callTool('slate_nonexistent_tool', { foo: 'bar' });
            expect(unknown.isError).toBe(true);

            const usageRes = await server.callTool('slate_usage', {});
            const usage = JSON.parse(usageRes.content[0].text);
            expect(usage.ok).toBe(true);
            expect(usage.byOperation).toEqual([]);
            expect(usage.mcp).toBeDefined();
            expect(usage.mcp.calls).toBeGreaterThanOrEqual(3);
            expect(usage.mcp.schemaTokensEst).toBe(MCP_SCHEMA_TOKENS_EST);
            expect(usage.mcp.responseTokensEst).toBeGreaterThan(0);

            const findRow = usage.mcp.byTool.find((r: any) => r.tool === 'slate_find');
            expect(findRow?.calls).toBe(2);
            const unknownRow = usage.mcp.byTool.find((r: any) => r.tool === 'slate_nonexistent_tool');
            expect(unknownRow?.calls).toBe(1);
            expect(unknownRow?.responseTokensEst).toBeGreaterThan(0);
        });
    });

    describe('slate_place_notes strict validation, attachedTo preservation, resolveIds & dedup', () => {
        it('rejects invalid enums and non-string title/body/attachedTo', async () => {
            const badCases: Array<Record<string, unknown>> = [
                { title: 'T', body: 'B', mode: 'bogus' },
                { title: 'T', body: 'B', author: 'bot' },
                { title: 'T', body: 'B', status: 'closed' },
                { title: 'T', body: 'B', tag: 'urgent' },
                { title: 123, body: 'B' },
                { title: '   ', body: 'B' },
                { title: 'T', body: 456 },
                { title: 'T', body: 'B', attachedTo: 789 },
                { notes: [{ title: 'T', body: 'B', mode: 'invalid' }] },
                { notes: [{ title: 'T', body: 'B', author: 'invalid' }] },
                { notes: [{ title: 'T', body: 'B', status: 'invalid' }] },
                { notes: [{ title: 'T', body: 'B', tag: 'invalid' }] },
                { notes: [{ title: 42, body: 'B' }] },
                { notes: [{ title: 'T', body: 42 }] },
                { notes: [{ title: 'T', body: 'B', attachedTo: {} }] },
                { resolveIds: [123] },
                { resolveIds: ['   '] },
            ];
            for (const payload of badCases) {
                const res = await server.callTool('slate_place_notes', payload);
                expect(res.isError, `Expected error for ${JSON.stringify(payload)}`).toBe(true);
            }

            // Seed a note and verify replyTo validation
            await server.callTool('slate_place_notes', {
                id: 'n-val',
                title: 'Validate',
                body: 'Original',
                attachedTo: 'clamp',
                mode: 'overlay',
                author: 'human',
                status: 'open',
            });
            for (const badReply of [
                { replyTo: 'n-val', body: 123 },
                { replyTo: 'n-val', body: '   ' },
                { replyTo: 'n-val', body: 'ok', status: 'bogus' },
                { replyTo: 'n-val', body: 'ok', author: 'bogus' },
            ]) {
                const res = await server.callTool('slate_place_notes', badReply);
                expect(res.isError, `Expected error for ${JSON.stringify(badReply)}`).toBe(true);
            }
        });

        it('preserves prev.attachedTo on update when omitted and clears only when attachedTo is null', async () => {
            await server.callTool('slate_place_notes', {
                id: 'pin-1',
                title: 'Initial',
                body: 'Body 1',
                attachedTo: 'clamp',
                mode: 'overlay',
                author: 'human',
                status: 'open',
            });

            // Update via top-level args without attachedTo -> must preserve 'clamp'
            const upd1 = await server.callTool('slate_place_notes', {
                id: 'pin-1',
                title: 'Updated top',
                body: 'Body 2',
            });
            expect(upd1.isError).toBe(false);
            expect(JSON.parse(upd1.content[0].text).notes[0].attachedTo).toBe('clamp');

            // Update via batch notes[] without attachedTo -> must preserve 'clamp'
            const upd2 = await server.callTool('slate_place_notes', {
                notes: [{ id: 'pin-1', title: 'Updated batch', body: 'Body 3' }],
            });
            expect(upd2.isError).toBe(false);
            expect(JSON.parse(upd2.content[0].text).notes[0].attachedTo).toBe('clamp');

            // Explicit attachedTo: null detaches it
            const detached = await server.callTool('slate_place_notes', {
                id: 'pin-1',
                title: 'Detached',
                body: 'Body 4',
                attachedTo: null,
            });
            expect(detached.isError).toBe(false);
            expect(JSON.parse(detached.content[0].text).notes[0].attachedTo).toBeNull();
        });

        it('trims resolveIds, reports notFound on partial/total misses, and deduplicates replyTo + resolveIds with final status resolved', async () => {
            await server.callTool('slate_place_notes', {
                notes: [
                    { id: 'n-one', title: 'One', body: 'Fix one', attachedTo: 'clamp', mode: 'overlay', author: 'human', status: 'open' },
                    { id: 'n-two', title: 'Two', body: 'Fix two', attachedTo: 'scale', mode: 'overlay', author: 'human', status: 'open' },
                ],
            });

            // All-missing resolveIds with no other ops throws clear error
            const allMissing = await server.callTool('slate_place_notes', { resolveIds: [' ghost-a ', 'ghost-b'] });
            expect(allMissing.isError).toBe(true);
            expect(allMissing.content[0].text).toContain('Notes not found: ghost-a, ghost-b');

            // Partial match with padded IDs resolves match and reports notFound
            const partial = await server.callTool('slate_place_notes', { resolveIds: [' n-two ', 'ghost-c'] });
            expect(partial.isError).toBe(false);
            const partialParsed = JSON.parse(partial.content[0].text);
            expect(partialParsed.notes.map((n: any) => n.id)).toEqual(['n-two']);
            expect(partialParsed.notes[0].status).toBe('resolved');
            expect(partialParsed.notFound).toEqual(['ghost-c']);

            // Combined replyTo + resolveIds on the same note: reply applied first, then resolved, deduplicated
            const combined = await server.callTool('slate_place_notes', {
                replyTo: 'n-one',
                body: 'Implemented fix and verified.',
                resolveIds: [' n-one '],
            });
            expect(combined.isError).toBe(false);
            const combinedParsed = JSON.parse(combined.content[0].text);
            expect(combinedParsed.notes).toHaveLength(1);
            expect(combinedParsed.notes[0].id).toBe('n-one');
            expect(combinedParsed.notes[0].status).toBe('resolved');
            expect(combinedParsed.notes[0].replies).toHaveLength(1);
            expect(combinedParsed.notes[0].replies[0].body).toBe('Implemented fix and verified.');
        });
    });

    describe('Two-way human annotation loop & live /activity bridge', () => {
        it('piggybacks open human annotations onto MCP responses (prioritizing touched nodes) and clears after reply/resolve', async () => {
            // Seed 2 open human annotations on layout.json
            await server.callTool('slate_place_notes', {
                notes: [
                    { id: 'h-clamp', title: 'Clamp bug', body: 'Reject lower > upper', attachedTo: 'clamp', mode: 'overlay', author: 'human', status: 'open', tag: 'fix' },
                    { id: 'h-scale', title: 'Scale hint', body: 'Support negative factors', attachedTo: 'scale', mode: 'overlay', author: 'human', status: 'open', tag: 'change' },
                ],
            });

            // Defining a stub on scale should surface _pendingAnnotations with h-scale prioritized
            const findRes = await server.callTool('slate_find', { query: 'scale', scope: 'nodes' });
            const findParsed = JSON.parse(findRes.content[0].text);
            expect(findParsed._pendingAnnotations).toHaveLength(2);
            expect(findParsed._pendingAnnotations.map((a: any) => a.id)).toContain('h-clamp');
            expect(findParsed._pendingAnnotations.map((a: any) => a.id)).toContain('h-scale');

            // Agent replies to h-clamp -> marks it addressed
            const replyRes = await server.callTool('slate_place_notes', {
                replyTo: 'h-clamp',
                body: 'Added ValueError check for lower > upper.',
            });
            const replyParsed = JSON.parse(replyRes.content[0].text);
            expect(replyParsed.ok).toBe(true);
            expect(replyParsed.notes[0].status).toBe('addressed');
            expect(replyParsed.notes[0].replies).toHaveLength(1);
            expect(replyParsed.notes[0].replies[0].author).toBe('agent');
            // Only h-scale remains open in _pendingAnnotations
            expect(replyParsed._pendingAnnotations.map((a: any) => a.id)).toEqual(['h-scale']);

            // Batch resolve remaining note -> _pendingAnnotations disappears completely
            const resolveRes = await server.callTool('slate_place_notes', { resolveIds: ['h-scale'] });
            const resolveParsed = JSON.parse(resolveRes.content[0].text);
            expect(resolveParsed.ok).toBe(true);
            expect(resolveParsed.notes[0].status).toBe('resolved');
            expect(resolveParsed._pendingAnnotations).toBeUndefined();

            // Agent replying to an already-resolved thread preserves 'resolved' and does not reopen it.
            await server.callTool('slate_place_notes', {
                id: 'already-resolved',
                title: 'Closed thread',
                body: 'Original',
                attachedTo: 'clamp',
                mode: 'overlay',
                author: 'human',
                status: 'resolved',
            });
            const closedReply = JSON.parse((await server.callTool('slate_place_notes', {
                replyTo: 'already-resolved',
                body: 'Closing note from agent',
            })).content[0].text);
            expect(closedReply.ok).toBe(true);
            expect(closedReply.notes[0].status).toBe('resolved');
            expect(closedReply._pendingAnnotations).toBeUndefined();
        });

        it('prioritizes touched module/name stubs and flow/instance nodes when _pendingAnnotations overflows >12 notes', async () => {
            const manyNotes: Array<Record<string, unknown>> = [];
            for (let i = 0; i < 14; i++) {
                manyNotes.push({
                    id: `filler-${i}`,
                    title: `Filler ${i}`,
                    body: `Unrelated note ${i}`,
                    attachedTo: `other_${i}`,
                    mode: 'overlay',
                    author: 'human',
                    status: 'open',
                });
            }
            manyNotes.push({
                id: 'target-mod-stub',
                title: 'Module stub note',
                body: 'Keep norm pure',
                attachedTo: 'math/norm',
                mode: 'overlay',
                author: 'human',
                status: 'open',
                tag: 'fix',
            });
            manyNotes.push({
                id: 'target-flow-note',
                title: 'Flow note',
                body: 'Wire clamp before scale',
                attachedTo: 'flow:pipeline',
                mode: 'overlay',
                author: 'human',
                status: 'open',
                tag: 'change',
            });
            manyNotes.push({
                id: 'target-inst-note',
                title: 'Instance note',
                body: 'Clamp bounds check',
                attachedTo: 'clamp',
                mode: 'overlay',
                author: 'human',
                status: 'open',
                tag: 'fix',
            });
            const seed = await server.callTool('slate_place_notes', { notes: manyNotes });
            expect(seed.isError).toBe(false);

            // 1. slate_define_stub({ name, module }) prioritizes 'math/norm' note first among 12 items
            const stubRes = await server.callTool('slate_define_stub', {
                name: 'norm',
                module: 'math',
                signature: 'def norm(x: float) -> float',
                intent: 'Normalize scalar',
            });
            expect(stubRes.isError).toBe(false);
            const stubParsed = JSON.parse(stubRes.content[0].text);
            expect(stubParsed._pendingAnnotations).toHaveLength(12);
            expect(stubParsed._pendingAnnotationsOverflow).toBe(5);
            expect(stubParsed._pendingAnnotations[0].id).toBe('target-mod-stub');

            // 2. slate_wire_flow({ flow, instances }) prioritizes flow & instance notes first among 12 items
            const wireRes = await server.callTool('slate_wire_flow', {
                flow: 'pipeline',
                inputs: [{ name: 'x', annotation: 'int' }],
                outputs: [{ name: 'out', annotation: 'int' }],
                instances: [{ id: 'c1', node: 'clamp' }],
                wires: [
                    { from: 'input:x', to: 'c1.value' },
                    { from: 'c1.return', to: 'output:out' },
                ],
            });
            expect(wireRes.isError).toBe(false);
            const wireParsed = JSON.parse(wireRes.content[0].text);
            expect(wireParsed._pendingAnnotations).toHaveLength(12);
            expect(wireParsed._pendingAnnotationsOverflow).toBe(5);
            const topTwoIds = wireParsed._pendingAnnotations.slice(0, 2).map((a: any) => a.id);
            expect(topTwoIds).toContain('target-flow-note');
            expect(topTwoIds).toContain('target-inst-note');
        });

        it('surfaces agent-authored threads reopened by a human reply with latestHumanReply, replyCount, and flow-scoped target priority', async () => {
            // Seed 13 unrelated open human filler notes + 1 agent-authored note + 1 flow-scoped instance note
            const fillerNotes: Array<Record<string, unknown>> = [];
            for (let i = 0; i < 13; i++) {
                fillerNotes.push({
                    id: `filler-f-${i}`,
                    title: `Filler ${i}`,
                    body: `Unrelated ${i}`,
                    attachedTo: `other_${i}`,
                    mode: 'overlay',
                    author: 'human',
                    status: 'open',
                });
            }
            fillerNotes.push({
                id: 'agent-thread',
                title: 'Agent design note',
                body: 'Original agent explanation',
                attachedTo: 'clamp',
                mode: 'overlay',
                author: 'agent',
                status: 'open',
            });
            fillerNotes.push({
                id: 'flow-item-note',
                title: 'Instance pin',
                body: 'Check input ordering on c1',
                attachedTo: 'flow:pipeline:c1',
                mode: 'overlay',
                author: 'human',
                status: 'open',
                tag: 'change',
            });
            await server.callTool('slate_place_notes', { notes: fillerNotes });

            // Before human replies, the agent-authored note is NOT surfaced even when clamp is touched
            const beforeRes = await server.callTool('slate_references', { nodeId: 'clamp' });
            expect(beforeRes.isError).toBe(false);
            const beforeParsed = JSON.parse(beforeRes.content[0].text);
            expect(beforeParsed._pendingAnnotations.some((a: any) => a.id === 'agent-thread')).toBe(false);

            // Human replies with a long follow-up (>240 chars) reopening the agent-authored thread
            const longFollowUp = `Please also handle negative infinity edge cases: ${'x'.repeat(260)}`;
            const humanReplyRes = await server.callTool('slate_place_notes', {
                replyTo: 'agent-thread',
                author: 'human',
                body: longFollowUp,
            });
            expect(humanReplyRes.isError).toBe(false);

            // Now touching clamp prioritizes agent-thread with truncated latestHumanReply and replyCount
            const afterRes = await server.callTool('slate_references', { nodeId: 'clamp' });
            expect(afterRes.isError).toBe(false);
            const afterParsed = JSON.parse(afterRes.content[0].text);
            expect(afterParsed._pendingAnnotations[0].id).toBe('agent-thread');
            expect(afterParsed._pendingAnnotations[0].replyCount).toBe(1);
            expect(afterParsed._pendingAnnotations[0].latestHumanReply).toMatch(/^Please also handle negative infinity edge cases: x+…$/);
            expect(afterParsed._pendingAnnotations[0].latestHumanReply.length).toBe(240);

            // Wiring flow 'pipeline' prioritizes flow-scoped 'flow:pipeline:c1' into top slot despite >12 notes
            const wireRes = await server.callTool('slate_wire_flow', {
                flow: 'pipeline',
                inputs: [{ name: 'x', annotation: 'int' }],
                outputs: [{ name: 'y', annotation: 'int' }],
                instances: [{ id: 'c1', node: 'double' }],
                wires: [
                    { from: 'input:x', to: 'c1.x' },
                    { from: 'c1.return', to: 'output:y' },
                ],
            });
            expect(wireRes.isError).toBe(false);
            const wireParsed = JSON.parse(wireRes.content[0].text);
            expect(wireParsed._pendingAnnotations[0].id).toBe('flow-item-note');
            expect(wireParsed._pendingAnnotations[0].target).toBe('flow:pipeline:c1');
        });

        it('emits live activity for module/name stubs, flow wiring, batch/reply notes, and clears to idle on errors', async () => {
            const received: AgentActivityEvent[] = [];
            const bridgeServer = new SlateMcpServer(tmpDir, {
                reportActivity: async event => {
                    received.push(event);
                    return true;
                },
            }, { isTrusted: true });

            try {
                // 1. slate_define_stub with separate module + name emits combined 'math/norm'
                await bridgeServer.callTool('slate_define_stub', {
                    name: 'norm',
                    module: 'math',
                    signature: 'def norm(x: float) -> float',
                    intent: 'Normalize scalar',
                });
                expect(received.some(e => e.phase === 'stubbing' && e.nodeIds?.includes('math/norm'))).toBe(true);

                // 2. slate_wire_flow emits flowId + flow:<id> + instance node IDs
                received.length = 0;
                await bridgeServer.callTool('slate_wire_flow', {
                    flow: 'pipe',
                    inputs: [{ name: 'x', annotation: 'int' }],
                    outputs: [{ name: 'y', annotation: 'int' }],
                    instances: [{ id: 'c1', node: 'clamp' }],
                });
                expect(received.some(e =>
                    e.phase === 'wiring'
                    && e.flowId === 'pipe'
                    && e.nodeIds?.includes('flow-card:pipe')
                    && !e.nodeIds?.includes('pipe')
                    && e.nodeIds?.includes('clamp')
                )).toBe(true);

                // 3. slate_place_notes batch & reply emit target attachedTo node IDs
                received.length = 0;
                await bridgeServer.callTool('slate_place_notes', {
                    notes: [{ id: 'ov-act', title: 'Pin', body: 'Check', attachedTo: 'scale', mode: 'overlay', author: 'human', status: 'open' }],
                });
                expect(received.some(e => e.phase === 'noting' && e.nodeIds?.includes('scale'))).toBe(true);

                received.length = 0;
                await bridgeServer.callTool('slate_place_notes', {
                    replyTo: 'ov-act',
                    body: 'Checked!',
                });
                expect(received.some(e => e.phase === 'noting' && e.nodeIds?.includes('scale'))).toBe(true);

                // 4. Tool error after startActivity emits { phase: 'idle' } so halos never get stuck
                received.length = 0;
                const errRes = await bridgeServer.callTool('slate_place_notes', {
                    replyTo: 'does-not-exist',
                    body: 'Fail',
                });
                expect(errRes.isError).toBe(true);
                expect(received[0]?.phase).toBe('noting');
                expect(received[received.length - 1]?.phase).toBe('idle');

                // 5. Synchronous tool completion emits { phase: 'idle' } on BOTH ok:true and ok:false (no lingering 3.5s active halo)
                received.length = 0;
                const okStub = await bridgeServer.callTool('slate_define_stub', {
                    name: 'quick',
                    signature: 'def quick(x: int) -> int',
                    intent: 'Quick stub',
                });
                expect(okStub.isError).toBe(false);
                expect(received[0]?.phase).toBe('stubbing');
                expect(received[received.length - 1]?.phase).toBe('idle');
                expect(received.some(e => e.ttlMs === 3500)).toBe(false);

                // Wire a main flow with a failing case to test slate_run_flow({}) -> 'main' and slate_verify_flow ok:false -> idle
                await bridgeServer.callTool('slate_wire_flow', {
                    flow: 'main',
                    inputs: [{ name: 'x', annotation: 'int' }],
                    outputs: [{ name: 'y', annotation: 'int' }],
                    instances: [{ id: 'd1', node: 'double' }],
                    wires: [
                        { from: 'input:x', to: 'd1.x' },
                        { from: 'd1.return', to: 'output:y' },
                    ],
                    cases: [{ id: 'bad-case', inputs: { x: 2 }, expected: 999 }],
                });

                received.length = 0;
                const runMainRes = await bridgeServer.callTool('slate_run_flow', {});
                expect(runMainRes.isError).toBe(false);
                expect(received[0]?.phase).toBe('verifying');
                expect(received[0]?.flowId).toBe('main');
                expect(received[0]?.nodeIds).toEqual(expect.arrayContaining(['flow-card:main']));
                expect(received[received.length - 1]?.phase).toBe('idle');

                received.length = 0;
                const verifyFailRes = await bridgeServer.callTool('slate_verify_flow', { flow: 'main' });
                expect(verifyFailRes.isError).toBe(false);
                expect(JSON.parse(verifyFailRes.content[0].text).ok).toBe(false);
                expect(received[0]?.phase).toBe('verifying');
                expect(received[0]?.flowId).toBe('main');
                expect(received[0]?.nodeIds).toEqual(expect.arrayContaining(['flow-card:main']));
                expect(received[received.length - 1]?.phase).toBe('idle');

                // 6. slate_lift_to_flow targets args.flowId (and flow:<flowId>) and finishes idle
                await fs.writeFile(
                    path.join(tmpDir, 'slate', 'nodes', 'combo.json'),
                    JSON.stringify({
                        slate: 3,
                        name: 'combo',
                        intent: 'Double then scale',
                        contract: '',
                        locked: false,
                        uses: ['double', 'scale'],
                        code: [
                            'def combo(x: int, factor: int) -> int:',
                            '    doubled = double(x)',
                            '    return scale(doubled, factor)',
                        ],
                    }, null, 2),
                );
                received.length = 0;
                const liftRes = await bridgeServer.callTool('slate_lift_to_flow', {
                    nodeId: 'combo',
                    flowId: 'lifted_combo',
                    dryRun: true,
                });
                expect(liftRes.isError).toBe(false);
                expect(received[0]?.phase).toBe('wiring');
                expect(received[0]?.flowId).toBe('lifted_combo');
                expect(received[0]?.nodeIds).toEqual(expect.arrayContaining(['combo', 'flow-card:lifted_combo']));
                expect(received[received.length - 1]?.phase).toBe('idle');

                // 7. Async forge job lifecycle: slate_forge_submit stays forging, slate_forge_status refreshes/clears, slate_forge_cancel clears to idle
                const openSockets = new Set<import('net').Socket>();
                const hangingLlm = http.createServer((_req, _res) => {
                    // Intentionally hold request open until cancelled so the job stays running
                });
                hangingLlm.on('connection', sock => {
                    openSockets.add(sock);
                    sock.on('close', () => openSockets.delete(sock));
                });
                await new Promise<void>(resolve => hangingLlm.listen(0, '127.0.0.1', resolve));
                const llmPort = (hangingLlm.address() as { port: number }).port;
                try {
                    received.length = 0;
                    const submitRes = await bridgeServer.callTool('slate_forge_submit', {
                        nodeIds: ['quick'],
                        endpoint: `http://127.0.0.1:${llmPort}`,
                        model: 'local',
                        verify: false,
                    });
                    expect(submitRes.isError).toBe(false);
                    const submitted = JSON.parse(submitRes.content[0].text);
                    expect(submitted.ok).toBe(true);
                    const jobId = submitted.jobId as string;
                    expect(received[received.length - 1]?.phase).toBe('forging');
                    expect(received[received.length - 1]?.label).toBe(`Job ${jobId} running`);
                    expect(received[received.length - 1]?.ttlMs).toBe(30000);
                    expect(received[received.length - 1]?.nodeIds).toContain('quick');

                    received.length = 0;
                    const activeStatusRes = await bridgeServer.callTool('slate_forge_status', { jobId });
                    expect(activeStatusRes.isError).toBe(false);
                    expect(received[received.length - 1]?.phase).toBe('forging');
                    expect(received[received.length - 1]?.ttlMs).toBe(30000);
                    expect(received[received.length - 1]?.nodeIds).toContain('quick');

                    received.length = 0;
                    const cancelRes = await bridgeServer.callTool('slate_forge_cancel', { jobId });
                    expect(cancelRes.isError).toBe(false);
                    expect(received[received.length - 1]?.phase).toBe('idle');

                    received.length = 0;
                    const terminalStatusRes = await bridgeServer.callTool('slate_forge_status', { jobId });
                    expect(terminalStatusRes.isError).toBe(false);
                    expect(received[received.length - 1]?.phase).toBe('idle');
                } finally {
                    for (const sock of openSockets) sock.destroy();
                    await new Promise<void>(resolve => hangingLlm.close(() => resolve()));
                }
            } finally {
                bridgeServer.close();
            }
        });

        it('emits live activity events via bridge callback and authenticated HTTP /activity endpoint', async () => {
            const received: AgentActivityEvent[] = [];
            const bridgeServer = new SlateMcpServer(tmpDir, {
                reportActivity: async event => {
                    received.push(event);
                    return true;
                },
            }, { isTrusted: true });

            await bridgeServer.callTool('slate_define_stub', {
                name: 'norm',
                signature: 'def norm(x: float) -> float',
                intent: 'Normalize scalar',
            });
            expect(received.some(e => e.phase === 'stubbing' && e.nodeIds?.includes('norm'))).toBe(true);
            expect(received[received.length - 1]?.phase).toBe('idle');
            bridgeServer.close();

            // Now verify authenticated HTTP POST /activity over live_bridge (event-driven, zero fixed sleeps)
            const bridgeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'slate-bridge-'));
            const token = generateBridgeToken();
            const httpEvents: AgentActivityEvent[] = [];
            const eventWaiters = new Set<(evt: AgentActivityEvent) => void>();
            const waitForHttpEvent = (
                predicate: (evt: AgentActivityEvent) => boolean,
                timeoutMs = 5000,
            ): Promise<AgentActivityEvent> => {
                const already = httpEvents.find(predicate);
                if (already) return Promise.resolve(already);
                return new Promise((resolve, reject) => {
                    const timer = setTimeout(() => {
                        eventWaiters.delete(onEvent);
                        reject(new Error(`Timed out after ${timeoutMs}ms waiting for /activity event`));
                    }, timeoutMs);
                    const onEvent = (evt: AgentActivityEvent) => {
                        if (predicate(evt)) {
                            clearTimeout(timer);
                            eventWaiters.delete(onEvent);
                            resolve(evt);
                        }
                    };
                    eventWaiters.add(onEvent);
                });
            };
            const httpServer = http.createServer((req, res) => {
                if (req.method === 'POST' && req.url === '/activity' && verifyBridgeToken(req.headers[LIVE_BRIDGE_TOKEN_HEADER], token)) {
                    let body = '';
                    req.on('data', chunk => { body += chunk; });
                    req.on('end', () => {
                        const parsed = JSON.parse(body) as AgentActivityEvent;
                        httpEvents.push(parsed);
                        for (const notify of [...eventWaiters]) notify(parsed);
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end('{"ok":true}');
                    });
                    return;
                }
                res.writeHead(401);
                res.end();
            });
            await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve));
            const addr = httpServer.address() as { port: number };
            await writeLiveBridgeRecord(tmpDir, addr.port, token, bridgeDir);

            const httpClientServer = new SlateMcpServer(tmpDir, undefined, { isTrusted: true, bridgeDir });
            try {
                const stubbingPromise = waitForHttpEvent(e => e.phase === 'stubbing' && Boolean(e.nodeIds?.includes('clip')));
                const idlePromise = waitForHttpEvent(e => e.phase === 'idle');
                await httpClientServer.callTool('slate_define_stub', {
                    name: 'clip',
                    signature: 'def clip(x: int) -> int',
                    intent: 'Clip value',
                });
                const [stubEvt, idleEvt] = await Promise.all([stubbingPromise, idlePromise]);
                expect(stubEvt.phase).toBe('stubbing');
                expect(stubEvt.nodeIds).toContain('clip');
                expect(idleEvt.phase).toBe('idle');
            } finally {
                httpClientServer.close();
                await new Promise<void>(resolve => httpServer.close(() => resolve()));
                await fs.rm(bridgeDir, { recursive: true, force: true });
            }
        });

        it('attaches main-flow scoped pins on root, unambiguous subflow pins, and colon-containing flow IDs', () => {
            const snapshot: HarnessSnapshot = {
                projectName: 'demo',
                revision: 1,
                documents: [],
                flows: [
                    {
                        id: 'main',
                        flow: {
                            name: 'main',
                            inputs: [],
                            outputs: [],
                            instances: [{ id: 'threshold', kind: 'value', value: '10' }],
                            wires: [],
                        },
                    },
                    {
                        id: 'jobs:daily',
                        flow: {
                            name: 'jobs:daily',
                            inputs: [],
                            outputs: [],
                            instances: [{ id: 'sub_val', kind: 'value', value: '1' }],
                            wires: [],
                        },
                    },
                ],
                notes: [
                    { id: 'main-scoped', title: 'Main pin', body: 'Check main threshold', attachedTo: 'flow:main:threshold', mode: 'overlay', author: 'human', status: 'open' },
                    { id: 'colon-sub', title: 'Colon flow pin', body: 'Check daily job', attachedTo: 'flow:jobs:daily:sub_val', mode: 'overlay', author: 'human', status: 'open' },
                    { id: 'plain-sub', title: 'Plain sub pin', body: 'Plain subflow ref', attachedTo: 'sub_val', mode: 'overlay', author: 'human', status: 'open' },
                ],
                layout: {},
            };
            const rootGraph = buildGraph(snapshot);
            const mainThreshold = rootGraph.nodes.find(n => n.id === 'threshold');
            expect(mainThreshold?.data.annotations?.map(a => a.id)).toEqual(['main-scoped']);
            // Neither subflow pin leaks onto root canvas as an unattached board card.
            expect(rootGraph.nodes.some(n => n.id === 'colon-sub')).toBe(false);
            expect(rootGraph.nodes.some(n => n.id === 'plain-sub')).toBe(false);

            const subGraph = buildGraph(snapshot, { view: 'compose', flow: 'jobs:daily' });
            const subValNode = subGraph.nodes.find(n => n.id === 'sub_val');
            expect(subValNode?.data.annotations?.map(a => a.id).sort()).toEqual(['colon-sub', 'plain-sub']);

            // Subflow pin `flow:main:daily:threshold` (for `threshold` in `main:daily`) must NOT
            // alias onto an unrelated `daily:threshold` item in `main`.
            const collisionSnap: HarnessSnapshot = {
                projectName: 'demo',
                revision: 1,
                documents: [],
                flows: [
                    {
                        id: 'main',
                        flow: {
                            name: 'main',
                            inputs: [],
                            outputs: [],
                            instances: [{ id: 'daily:threshold', kind: 'value', value: '99' }],
                            wires: [],
                        },
                    },
                    {
                        id: 'main:daily',
                        flow: {
                            name: 'main:daily',
                            inputs: [],
                            outputs: [],
                            instances: [{ id: 'threshold', kind: 'value', value: '1' }],
                            wires: [],
                        },
                    },
                ],
                notes: [
                    { id: 'sub-pin', title: 'Subflow pin', body: 'Only in main:daily', attachedTo: 'flow:main:daily:threshold', mode: 'overlay', author: 'human', status: 'open' },
                ],
                layout: {},
            };
            const collisionRoot = buildGraph(collisionSnap);
            expect(collisionRoot.nodes.find(n => n.id === 'daily:threshold')?.data.annotations).toBeUndefined();
            const collisionSub = buildGraph(collisionSnap, { view: 'compose', flow: 'main:daily' });
            expect(collisionSub.nodes.find(n => n.id === 'threshold')?.data.annotations?.map(a => a.id)).toEqual(['sub-pin']);

            // A flow card named `jobs:daily` keeps its pin `flow:jobs:daily` even if a separate
            // `jobs` flow contains an item named `daily`.
            const flowCardSnap: HarnessSnapshot = {
                projectName: 'demo',
                revision: 1,
                documents: [],
                flows: [
                    {
                        id: 'jobs',
                        flow: {
                            name: 'jobs',
                            inputs: [],
                            outputs: [],
                            instances: [{ id: 'daily', kind: 'value', value: '1' }],
                            wires: [],
                        },
                    },
                    {
                        id: 'jobs:daily',
                        flow: {
                            name: 'jobs:daily',
                            inputs: [],
                            outputs: [],
                            instances: [],
                            wires: [],
                        },
                    },
                ],
                notes: [
                    { id: 'card-pin', title: 'Flow card pin', body: 'Pin on jobs:daily card', attachedTo: 'flow:jobs:daily', mode: 'overlay', author: 'human', status: 'open' },
                    { id: 'item-pin', title: 'Item pin', body: 'Pin on daily inside jobs', attachedTo: 'flow-item:jobs:daily', mode: 'overlay', author: 'human', status: 'open' },
                ],
                layout: {},
            };
            const flowCardRoot = buildGraph(flowCardSnap);
            // Flow card `jobs:daily` shows ONLY `card-pin`, never `item-pin` from item `daily` inside `jobs`.
            expect(flowCardRoot.nodes.find(n => n.id === 'flow:jobs:daily')?.data.annotations?.map(a => a.id)).toEqual(['card-pin']);
            expect(flowCardRoot.nodes.some(n => n.id === 'card-pin')).toBe(false);
            expect(flowCardRoot.nodes.some(n => n.id === 'item-pin')).toBe(false);
            // Inside flow `jobs`, item `daily` shows ONLY `item-pin`, never `card-pin` from flow card `jobs:daily`.
            const jobsSub = buildGraph(flowCardSnap, { view: 'compose', flow: 'jobs' });
            expect(jobsSub.nodes.find(n => n.id === 'daily')?.data.annotations?.map(a => a.id)).toEqual(['item-pin']);

            // Lowercase hex percent-encoding (`%3a`), malformed encoding (`%ZZ`), and orphaned
            // scoped addresses (`flow-item:jobs:daily` after `daily` is removed from `jobs`) never
            // move onto an unrelated main-flow value literally named `flow-item:jobs:daily`.
            const encSnap: HarnessSnapshot = {
                projectName: 'demo',
                revision: 1,
                documents: [],
                flows: [
                    {
                        id: 'main',
                        flow: {
                            name: 'main',
                            inputs: [],
                            outputs: [],
                            instances: [{ id: 'flow-item:jobs:daily', kind: 'value', value: '7' }],
                            wires: [],
                        },
                    },
                    {
                        id: 'jobs:daily',
                        flow: {
                            name: 'jobs:daily',
                            inputs: [],
                            outputs: [],
                            instances: [{ id: 'threshold', kind: 'value', value: '5' }],
                            wires: [],
                        },
                    },
                ],
                notes: [
                    { id: 'lower-hex', title: 'Lower hex', body: 'Encoded with %3a', attachedTo: 'flow-item:jobs%3adaily:threshold', mode: 'overlay', author: 'human', status: 'open' },
                    { id: 'bad-hex', title: 'Bad hex', body: 'Malformed percent', attachedTo: 'flow-item:%ZZ:threshold', mode: 'overlay', author: 'human', status: 'open' },
                    { id: 'root-tricky', title: 'Root tricky', body: 'Main item named flow-item', attachedTo: 'flow-item:main:flow-item%3Ajobs%3Adaily', mode: 'overlay', author: 'human', status: 'open' },
                    { id: 'orphaned-scoped', title: 'Orphaned scoped', body: 'Deleted daily in jobs', attachedTo: 'flow-item:jobs:daily', mode: 'overlay', author: 'human', status: 'open' },
                ],
                layout: {},
            };
            const encRoot = buildGraph(encSnap);
            // Only the canonical `flow-item:main:...` pin attaches to the literal main-flow value;
            // the orphaned `flow-item:jobs:daily` stays detached rather than hijacking it.
            expect(encRoot.nodes.find(n => n.id === 'flow-item:jobs:daily')?.data.annotations?.map(a => a.id)).toEqual(['root-tricky']);
            expect(encRoot.nodes.some(n => n.id === 'orphaned-scoped')).toBe(true);
            expect(encRoot.nodes.some(n => n.id === 'lower-hex')).toBe(false);
            // Malformed flow-item encoding falls back visibly to an unattached board card instead of vanishing.
            expect(encRoot.nodes.some(n => n.id === 'bad-hex')).toBe(true);
            const encSub = buildGraph(encSnap, { view: 'compose', flow: 'jobs:daily' });
            expect(encSub.nodes.find(n => n.id === 'threshold')?.data.annotations?.map(a => a.id)).toEqual(['lower-hex']);

            // Flow card canonical targets (`flow-card:<flowId>`) keep flow cards, regions,
            // placeholders (including `flow:review`), literal `sub%2Fdaily` vs `sub/daily`,
            // `report` vs `flow:report`, and deleted colon-named cards completely isolated.
            const flowCardIsolationSnap: HarnessSnapshot = {
                projectName: 'demo',
                revision: 1,
                documents: [],
                placeholders: [
                    { id: 'flow:review', name: 'Review placeholder' },
                    { id: 'flow-card:review', name: 'Flow-card placeholder' },
                ],
                flows: [
                    {
                        id: 'main',
                        flow: {
                            name: 'main',
                            inputs: [],
                            outputs: [],
                            instances: [],
                            regions: [{ id: 'loop_worker', kind: 'repeat', bodyFlow: 'worker', maxIterations: 3 }],
                            wires: [],
                        },
                    },
                    {
                        id: 'worker',
                        flow: { name: 'worker', inputs: [], outputs: [], instances: [], wires: [] },
                    },
                    {
                        id: 'review',
                        flow: { name: 'review', inputs: [], outputs: [], instances: [], wires: [] },
                    },
                    {
                        id: 'report',
                        flow: { name: 'report', inputs: [], outputs: [], instances: [], wires: [] },
                    },
                    {
                        id: 'flow:report',
                        flow: { name: 'flow:report', inputs: [], outputs: [], instances: [], wires: [] },
                    },
                    {
                        id: 'flow-item:jobs:daily',
                        flow: { name: 'flow-item:jobs:daily', inputs: [], outputs: [], instances: [], wires: [] },
                    },
                    {
                        id: 'sub/daily',
                        flow: { name: 'sub/daily', inputs: [], outputs: [], instances: [], wires: [] },
                    },
                    {
                        id: 'sub%2Fdaily',
                        flow: { name: 'sub%2Fdaily', inputs: [], outputs: [], instances: [], wires: [] },
                    },
                    {
                        id: 'jobs',
                        flow: {
                            name: 'jobs',
                            inputs: [],
                            outputs: [],
                            instances: [{ id: 'daily', kind: 'value', value: '1' }],
                            wires: [],
                        },
                    },
                ],
                notes: [
                    { id: 'pin-worker', title: 'Worker', body: 'On worker card', attachedTo: 'flow-card:worker', mode: 'overlay', author: 'human', status: 'open' },
                    { id: 'pin-placeholder', title: 'Placeholder', body: 'On flow:review placeholder', attachedTo: 'flow:review', mode: 'overlay', author: 'human', status: 'open' },
                    { id: 'pin-placeholder-card', title: 'Placeholder card', body: 'On flow-card:review placeholder', attachedTo: 'placeholder:flow-card:review', mode: 'overlay', author: 'human', status: 'open' },
                    { id: 'pin-empty-placeholder', title: 'Empty placeholder', body: 'Empty placeholder prefix', attachedTo: 'placeholder:', mode: 'overlay', author: 'human', status: 'open' },
                    { id: 'pin-review-card', title: 'Review card', body: 'On review flow card', attachedTo: 'flow-card:review', mode: 'overlay', author: 'human', status: 'open' },
                    { id: 'pin-report', title: 'Report', body: 'On report', attachedTo: 'flow-card:report', mode: 'overlay', author: 'human', status: 'open' },
                    { id: 'pin-flow-report', title: 'Flow:Report', body: 'On flow:report', attachedTo: 'flow-card:flow:report', mode: 'overlay', author: 'human', status: 'open' },
                    { id: 'pin-flow-item-card', title: 'Flow-item card', body: 'On flow-item:jobs:daily card', attachedTo: 'flow-card:flow-item:jobs:daily', mode: 'overlay', author: 'human', status: 'open' },
                    { id: 'pin-sub-slash', title: 'Sub slash', body: 'On sub/daily', attachedTo: 'flow-card:sub/daily', mode: 'overlay', author: 'human', status: 'open' },
                    { id: 'pin-sub-pct', title: 'Sub pct', body: 'On sub%2Fdaily', attachedTo: 'flow:sub%2Fdaily', mode: 'overlay', author: 'human', status: 'open' },
                    { id: 'pin-deleted-jobs-daily', title: 'Deleted card', body: 'Deleted jobs:daily', attachedTo: 'flow-card:jobs:daily', mode: 'overlay', author: 'human', status: 'open' },
                    { id: 'pin-empty-card', title: 'Empty card', body: 'Empty prefix', attachedTo: 'flow-card:', mode: 'overlay', author: 'human', status: 'open' },
                ],
                layout: {},
            };
            const isoRoot = buildGraph(flowCardIsolationSnap);
            // Worker card gets its pin; repeat region referencing `worker` does NOT.
            expect(isoRoot.nodes.find(n => n.id === 'flow:worker')?.data.annotations?.map(a => a.id)).toEqual(['pin-worker']);
            expect(isoRoot.nodes.find(n => n.id === 'loop_worker')?.data.annotations).toBeUndefined();
            // Placeholder `flow:review` keeps `flow:review` while flow card `review` gets `flow-card:review`.
            const placeholderNode = isoRoot.nodes.find(n => n.data.kind === 'placeholder' && n.id === 'flow:review');
            const cardPlaceholderNode = isoRoot.nodes.find(n => n.data.kind === 'placeholder' && n.id === 'flow-card:review');
            const reviewCardNode = isoRoot.nodes.find(n => n.data.kind === 'flow' && n.data.flowId === 'review');
            expect(placeholderNode?.data.annotations?.map(a => a.id)).toEqual(['pin-placeholder']);
            expect(cardPlaceholderNode?.data.annotations?.map(a => a.id)).toEqual(['pin-placeholder-card']);
            expect(reviewCardNode?.data.annotations?.map(a => a.id)).toEqual(['pin-review-card']);
            expect(isoRoot.nodes.some(n => n.id === 'pin-empty-placeholder')).toBe(true);
            // `report` vs `flow:report` vs `flow-item:jobs:daily` stay completely separate.
            expect(isoRoot.nodes.find(n => n.id === 'flow:report')?.data.annotations?.map(a => a.id)).toEqual(['pin-report']);
            expect(isoRoot.nodes.find(n => n.id === 'flow:flow:report')?.data.annotations?.map(a => a.id)).toEqual(['pin-flow-report']);
            expect(isoRoot.nodes.find(n => n.id === 'flow:flow-item:jobs:daily')?.data.annotations?.map(a => a.id)).toEqual(['pin-flow-item-card']);
            // Literal `sub%2Fdaily` and `sub/daily` never cross-match.
            expect(isoRoot.nodes.find(n => n.id === 'flow:sub/daily')?.data.annotations?.map(a => a.id)).toEqual(['pin-sub-slash']);
            expect(isoRoot.nodes.find(n => n.id === 'flow:sub%2Fdaily')?.data.annotations?.map(a => a.id)).toEqual(['pin-sub-pct']);
            // Deleted `flow-card:jobs:daily` and empty `flow-card:` remain detached without leaking onto `daily` in `jobs`.
            expect(isoRoot.nodes.some(n => n.id === 'pin-deleted-jobs-daily')).toBe(true);
            expect(isoRoot.nodes.some(n => n.id === 'pin-empty-card')).toBe(true);
            const isoJobs = buildGraph(flowCardIsolationSnap, { view: 'compose', flow: 'jobs' });
            expect(isoJobs.nodes.find(n => n.id === 'daily')?.data.annotations).toBeUndefined();
        });

        it('covers all isNodeActiveForActivity and resolveFocusTarget branches (typed targets, malformed encodings, Map view, literal fallbacks)', () => {
            const snap: HarnessSnapshot = {
                projectName: 'demo',
                revision: 1,
                documents: [{
                    id: 'node:threshold',
                    path: 'slate/nodes/threshold.json',
                    sourceHash: 'sha256:t',
                    valid: true,
                    stale: false,
                    diagnostics: [],
                    units: [{
                        id: 'threshold',
                        identity: 'durable',
                        kind: 'function',
                        name: 'threshold',
                        qualifiedName: 'threshold',
                        parentId: null,
                        ranges: { name: { start: { line: 0, character: 0 }, end: { line: 0, character: 9 } }, declaration: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } } },
                        annotation: { intent: 'Threshold fn' },
                        decorators: [],
                        signature: 'def threshold(x: int) -> int',
                    }],
                }],
                placeholders: [
                    { id: 'ph-valid', name: 'Valid PH' },
                    { id: 'flow:review', name: 'Flow-named PH' },
                ],
                refs: [{ id: 'ref-missing', target: 'missing_fn' }],
                flows: [
                    {
                        id: 'main',
                        flow: {
                            name: 'main',
                            inputs: [],
                            outputs: [],
                            instances: [
                                { id: 'threshold_val', kind: 'value', value: '5' },
                                { id: 'flow-card:orphan', kind: 'value', value: '9' },
                                { id: 'flow-item:main:missing', kind: 'value', value: '4' },
                                { id: 'flow-item:review:step', kind: 'value', value: '3' },
                                { id: 'call_report', node: 'report' },
                                { id: 'call_prefixed', node: 'flow-item:review' },
                            ],
                            regions: [{ id: 'loop_report', kind: 'repeat', bodyFlow: 'report', maxIterations: 2 }],
                            wires: [],
                        },
                    },
                    {
                        id: 'report',
                        flow: {
                            name: 'report',
                            inputs: [],
                            outputs: [],
                            instances: [{ id: 'call_sub', node: 'sub_flow' }],
                            wires: [],
                        },
                    },
                    {
                        id: 'sub_flow',
                        flow: { name: 'sub_flow', inputs: [], outputs: [], instances: [], wires: [] },
                    },
                ],
                notes: [
                    { id: 'flow-item:main:review', title: 'Literal note', body: 'Board note with flow-item ID', attachedTo: null },
                    { id: 'flow-item:review:step', title: 'Out-of-scope literal note', body: 'Should not match from root', attachedTo: null },
                ],
                layout: {},
            };
            const composeRoot = buildGraph(snap, ROOT_SCOPE);
            const mapRoot = buildGraph(snap, { view: 'map', flow: null });
            const reportSub = buildGraph(snap, { view: 'compose', flow: 'report' });

            const flowCard = composeRoot.nodes.find(n => n.id === 'flow:report')!;
            const flowCall = composeRoot.nodes.find(n => n.id === 'call_report')!;
            const regionNode = composeRoot.nodes.find(n => n.id === 'loop_report')!;
            const valNode = composeRoot.nodes.find(n => n.id === 'threshold_val')!;
            const literalCardVal = composeRoot.nodes.find(n => n.id === 'flow-card:orphan')!;
            const phNode = composeRoot.nodes.find(n => n.id === 'ph-valid')!;
            const flowNamedPh = composeRoot.nodes.find(n => n.id === 'flow:review')!;
            const brokenRef = composeRoot.nodes.find(n => n.id === 'ref-missing')!;
            const unitNode = composeRoot.nodes.find(n => n.id === 'threshold')!;

            // 1. isNodeActiveForActivity branches
            expect(isNodeActiveForActivity(unitNode.id, unitNode.data, null, 'threshold', null)).toBe(false);
            expect(isNodeActiveForActivity(unitNode.id, unitNode.data, null, 'threshold', { phase: 'idle', nodeIds: ['threshold'] })).toBe(false);

            // flow-card: matches flow card & healthy flow ref, NOT region, NOT literal value, NOT empty prefix
            expect(isNodeActiveForActivity(flowCard.id, flowCard.data, null, 'flow-card:report', { phase: 'noting', nodeIds: ['flow-card:report'] })).toBe(true);
            expect(isNodeActiveForActivity(flowCall.id, flowCall.data, null, 'flow-card:report', { phase: 'noting', nodeIds: ['flow-card:report'] })).toBe(true);
            expect(isNodeActiveForActivity(regionNode.id, regionNode.data, null, 'flow-item:main:loop_report', { phase: 'noting', nodeIds: ['flow-card:report'] })).toBe(false);
            expect(isNodeActiveForActivity(literalCardVal.id, literalCardVal.data, null, 'flow-item:main:flow-card%3Aorphan', { phase: 'noting', nodeIds: ['flow-card:orphan'] })).toBe(false);
            expect(isNodeActiveForActivity(flowCard.id, flowCard.data, null, 'flow-card:report', { phase: 'noting', nodeIds: ['flow-card:'] })).toBe(false);

            // placeholder: matches matching placeholder only, NOT empty or other kinds
            expect(isNodeActiveForActivity(phNode.id, phNode.data, null, 'placeholder:ph-valid', { phase: 'noting', nodeIds: ['placeholder:ph-valid'] })).toBe(true);
            expect(isNodeActiveForActivity(phNode.id, phNode.data, null, 'placeholder:ph-valid', { phase: 'noting', nodeIds: ['placeholder:'] })).toBe(false);
            expect(isNodeActiveForActivity(unitNode.id, unitNode.data, null, 'threshold', { phase: 'noting', nodeIds: ['placeholder:threshold'] })).toBe(false);

            // flow-item: matches flow-local items (exact + lowercase %3a), rejects non-flow-local, malformed separator, and malformed percent
            expect(isNodeActiveForActivity(valNode.id, valNode.data, null, 'flow-item:main:threshold_val', { phase: 'noting', nodeIds: ['flow-item:main:threshold_val'] })).toBe(true);
            expect(isNodeActiveForActivity(literalCardVal.id, literalCardVal.data, null, 'flow-item:main:flow-card%3Aorphan', { phase: 'noting', nodeIds: ['flow-item:main:flow-card%3aorphan'] })).toBe(true);
            expect(isNodeActiveForActivity(unitNode.id, unitNode.data, null, 'threshold', { phase: 'noting', nodeIds: ['flow-item:main:threshold'] })).toBe(false);
            expect(isNodeActiveForActivity(valNode.id, valNode.data, null, 'flow-item:main:threshold_val', { phase: 'noting', nodeIds: ['flow-item:nosep'] })).toBe(false);
            expect(isNodeActiveForActivity(valNode.id, valNode.data, null, 'flow-item:main:threshold_val', { phase: 'noting', nodeIds: ['flow-item:%ZZ:threshold_val'] })).toBe(false);

            // flow: matches flow card, legacy flow:main:item, and legacy placeholder flow:review; rejects unrelated
            expect(isNodeActiveForActivity(flowCard.id, flowCard.data, null, 'flow-card:report', { phase: 'wiring', nodeIds: ['flow:report'] })).toBe(true);
            expect(isNodeActiveForActivity(valNode.id, valNode.data, null, 'flow-item:main:threshold_val', { phase: 'noting', nodeIds: ['flow:main:threshold_val'] })).toBe(true);
            expect(isNodeActiveForActivity(flowNamedPh.id, flowNamedPh.data, null, 'placeholder:flow:review', { phase: 'noting', nodeIds: ['flow:review'] })).toBe(true);
            expect(isNodeActiveForActivity(unitNode.id, unitNode.data, null, 'threshold', { phase: 'wiring', nodeIds: ['flow:report'] })).toBe(false);

            // bare ID: matches unit, broken ref target, flow card, healthy flow call; NOT region
            expect(isNodeActiveForActivity(brokenRef.id, brokenRef.data, null, 'flow-item:main:ref-missing', { phase: 'stubbing', nodeIds: ['missing_fn'] })).toBe(true);
            expect(isNodeActiveForActivity(flowCard.id, flowCard.data, null, 'flow-card:report', { phase: 'noting', nodeIds: ['report'] })).toBe(true);
            expect(isNodeActiveForActivity(flowCall.id, flowCall.data, null, 'flow-card:report', { phase: 'wiring', nodeIds: ['report'] })).toBe(true);
            expect(isNodeActiveForActivity(regionNode.id, regionNode.data, null, 'flow-item:main:loop_report', { phase: 'wiring', nodeIds: ['report'] })).toBe(false);

            // activity.flowId: highlights flow card and healthy flow call, NOT region
            expect(isNodeActiveForActivity(flowCard.id, flowCard.data, null, 'flow-card:report', { phase: 'wiring', flowId: 'report' })).toBe(true);
            expect(isNodeActiveForActivity(flowCall.id, flowCall.data, null, 'flow-card:report', { phase: 'wiring', flowId: 'report' })).toBe(true);
            expect(isNodeActiveForActivity(regionNode.id, regionNode.data, null, 'flow-item:main:loop_report', { phase: 'wiring', flowId: 'report' })).toBe(false);

            // 2. resolveFocusTarget branches
            // flow-card: prefers flow card on root, falls back to visible flow call inside subflow, falls back to literal value ID when flow absent
            expect(resolveFocusTarget(composeRoot.nodes, 'flow-card:report', ROOT_SCOPE)?.id).toBe('flow:report');
            expect(resolveFocusTarget(reportSub.nodes, 'flow-card:sub_flow', { view: 'compose', flow: 'report' })?.id).toBe('call_sub');
            expect(resolveFocusTarget(composeRoot.nodes, 'flow-card:orphan', ROOT_SCOPE)?.id).toBe('flow-card:orphan');
            expect(resolveFocusTarget(composeRoot.nodes, 'flow-card:', ROOT_SCOPE)).toBeUndefined();

            // placeholder: resolves placeholder node and falls back cleanly on missing/empty
            expect(resolveFocusTarget(composeRoot.nodes, 'placeholder:ph-valid', ROOT_SCOPE)?.id).toBe('ph-valid');
            expect(resolveFocusTarget(composeRoot.nodes, 'placeholder:missing', ROOT_SCOPE)).toBeUndefined();

            // flow-item: resolves flow-local item in Compose, never hijacks a literal value named
            // `flow-item:main:missing` on stale `flow-item:main:missing` (canonical address resolves it),
            // STILL focuses a literal board note named `flow-item:main:review`, does NOT select
            // same-named callable in Map view, does NOT fall back when out of scope, and falls through
            // to normal lookup when there is no second separator (`flow-item:review`).
            expect(resolveFocusTarget(composeRoot.nodes, 'flow-item:main:threshold_val', ROOT_SCOPE)?.id).toBe('threshold_val');
            expect(resolveFocusTarget(composeRoot.nodes, 'flow-item:main:missing', ROOT_SCOPE)).toBeUndefined();
            expect(resolveFocusTarget(composeRoot.nodes, 'flow-item:main:flow-item%3Amain%3Amissing', ROOT_SCOPE)?.id).toBe('flow-item:main:missing');
            expect(resolveFocusTarget(composeRoot.nodes, 'flow-item:main:review', ROOT_SCOPE)?.id).toBe('flow-item:main:review');
            expect(resolveFocusTarget(mapRoot.nodes, 'flow-item:main:threshold', { view: 'map', flow: null })).toBeUndefined();
            expect(resolveFocusTarget(composeRoot.nodes, 'flow-item:review:step', ROOT_SCOPE)).toBeUndefined();
            expect(resolveFocusTarget(composeRoot.nodes, 'flow-item:review', ROOT_SCOPE)?.id).toBe('call_prefixed');
            expect(resolveFocusTarget(composeRoot.nodes, 'flow-item:%ZZ:bad', ROOT_SCOPE)).toBeUndefined();

            // untyped target: exact ID and unit/target fallback
            expect(resolveFocusTarget(composeRoot.nodes, 'threshold', ROOT_SCOPE)?.id).toBe('threshold');
            expect(resolveFocusTarget(composeRoot.nodes, 'missing_fn', ROOT_SCOPE)?.id).toBe('ref-missing');
        });

        it('covers remaining mergeBoardNotes conflict, tie-break, and reply-order branches', () => {
            // 1. !baseNote (same new ID present in both latest and next, absent from base)
            const latestNew: BoardNote = { id: 'both-new', title: 'Latest', body: 'L', attachedTo: 'clamp', updatedAt: '2026-12-24T01:00:00.000Z' };
            const nextNew: BoardNote = { id: 'both-new', title: 'Next', body: 'N', attachedTo: 'clamp', updatedAt: '2026-12-24T02:00:00.000Z' };
            const mergedBothNew = mergeBoardNotes([latestNew], [], [nextNew]);
            expect(mergedBothNew).toHaveLength(1);
            expect(mergedBothNew[0].title).toBe('Next');

            // 2. Same-field conflicts with latestIsNewer = true vs latestIsNewer = false, equal status,
            // nextAddedHumanReopen, and equal reply timestamps.
            const base: BoardNote = {
                id: 'c1',
                title: 'Base',
                body: 'Base body',
                attachedTo: 'clamp',
                status: 'addressed',
                tag: 'fix',
                replies: [{ id: 'r0', author: 'agent', body: 'Initial', createdAt: '2026-12-24T00:00:00.000Z' }],
                updatedAt: '2026-12-24T00:00:00.000Z',
            };
            const latestNewer: BoardNote = {
                ...base,
                title: 'Latest Title',
                body: 'Latest Body',
                status: 'resolved',
                tag: 'keep',
                replies: [
                    ...base.replies!,
                    { id: 'r1', author: 'agent', body: 'Same ts A', createdAt: '2026-12-24T03:00:00.000Z' },
                ],
                updatedAt: '2026-12-24T05:00:00.000Z',
            };
            const nextOlder: BoardNote = {
                ...base,
                title: 'Next Title',
                body: 'Next Body',
                status: 'open',
                tag: 'split',
                replies: [
                    ...base.replies!,
                    { id: 'r2', author: 'human', body: 'Next human reopen', createdAt: '2026-12-24T03:00:00.000Z' },
                ],
                updatedAt: '2026-12-24T04:00:00.000Z',
            };
            // latestIsNewer wins on title/body/tag, while nextAddedHumanReopen reopens status to 'open',
            // and equal-timestamp replies preserve deterministic order.
            const m1 = mergeBoardNotes([latestNewer], [base], [nextOlder]);
            expect(m1[0].title).toBe('Latest Title');
            expect(m1[0].body).toBe('Latest Body');
            expect(m1[0].tag).toBe('keep');
            expect(m1[0].status).toBe('open');
            expect(m1[0].replies?.map(r => r.id)).toEqual(['r0', 'r1', 'r2']);

            // latestIsNewer = false: next wins on same-field scalar conflict, equal status preserved.
            const nextEvenNewer: BoardNote = {
                ...base,
                title: 'Newest Title',
                status: 'resolved',
                updatedAt: '2026-12-24T06:00:00.000Z',
            };
            const m2 = mergeBoardNotes([latestNewer], [base], [nextEvenNewer]);
            expect(m2[0].title).toBe('Newest Title');
            expect(m2[0].status).toBe('resolved');
        });

        it('covers remaining slate_place_notes error paths and callable-vs-flow _pendingAnnotations ranking', async () => {
            // Invalid scalar/container input error paths
            expect((await server.callTool('slate_place_notes', { id: 123 as any, title: 'T', body: 'B' })).isError).toBe(true);
            expect((await server.callTool('slate_place_notes', { notes: 'not-array' as any })).isError).toBe(true);
            expect((await server.callTool('slate_place_notes', { replyTo: '   ', body: 'hi' })).isError).toBe(true);
            expect((await server.callTool('slate_place_notes', { replyTo: 99 as any, body: 'hi' })).isError).toBe(true);
            expect((await server.callTool('slate_place_notes', { notes: ['not-an-object' as any] })).isError).toBe(true);
            expect((await server.callTool('slate_place_notes', { notes: [{ body: 'missing title' } as any] })).isError).toBe(true);
            expect((await server.callTool('slate_place_notes', { notes: [], resolveIds: [] })).isError).toBe(true);

            // Invalid/malformed/non-finite position coordinates in slate_place_notes are ignored cleanly.
            const invalidPosNotes = [
                { id: 'pos-str', title: 'Str pos', body: 'x', position: 'bad' as any },
                { id: 'pos-null', title: 'Null pos', body: 'x', position: null as any },
                { id: 'pos-nonnum', title: 'Non-num pos', body: 'x', position: { x: '10', y: 20 } as any },
                { id: 'pos-nan', title: 'NaN pos', body: 'x', position: { x: Number.NaN, y: 0 } },
                { id: 'pos-inf', title: 'Inf pos', body: 'x', position: { x: 10, y: Number.POSITIVE_INFINITY } },
                { id: 'pos-valid', title: 'Valid pos', body: 'x', position: { x: 45, y: 65 } },
            ];
            const posRes = await server.callTool('slate_place_notes', { notes: invalidPosNotes });
            expect(posRes.isError).toBe(false);
            const savedPosLayout = JSON.parse(await fs.readFile(path.join(tmpDir, 'slate', 'layout.json'), 'utf8'));
            expect(savedPosLayout.positions['pos-valid']).toEqual({ x: 45, y: 65 });
            for (const badId of ['pos-str', 'pos-null', 'pos-nonnum', 'pos-nan', 'pos-inf']) {
                expect(savedPosLayout.positions[badId]).toBeUndefined();
            }

            // Concurrent deletion error: note exists at pre-lock read, deleted before updateLayout mutator runs
            await server.callTool('slate_place_notes', { id: 'race-del', title: 'Will vanish', body: 'x', attachedTo: 'clamp' });
            const origUpdateLayout = (server as unknown as { updateLayout: (fn: (l: any) => void) => Promise<any> }).updateLayout.bind(server);
            let interceptOnce = true;
            (server as unknown as { updateLayout: (fn: (l: any) => void) => Promise<any> }).updateLayout = async fn => {
                return origUpdateLayout(layout => {
                    if (interceptOnce) {
                        interceptOnce = false;
                        layout.notes = layout.notes.filter((n: BoardNote) => n.id !== 'race-del');
                    }
                    fn(layout);
                });
            };
            const raceRes = await server.callTool('slate_place_notes', { id: 'race-del', title: 'Updated', body: 'y' });
            expect(raceRes.isError).toBe(true);
            expect(raceRes.content[0].text).toContain('was deleted concurrently');
            (server as unknown as { updateLayout: (fn: (l: any) => void) => Promise<any> }).updateLayout = origUpdateLayout;

            // Callable `jobs` note outranks 12 unrelated `flow-item:jobs:*` notes when defining/finding callable `jobs`.
            const manyNotes = [
                ...Array.from({ length: 12 }, (_, i) => ({
                    id: `flow-jobs-${i}`,
                    title: `Flow item ${i}`,
                    body: `Subflow pin ${i}`,
                    attachedTo: `flow-item:jobs:step_${i}`,
                    mode: 'overlay' as const,
                    author: 'human' as const,
                    status: 'open' as const,
                })),
                {
                    id: 'callable-jobs',
                    title: 'Callable jobs',
                    body: 'Direct note on jobs callable',
                    attachedTo: 'jobs',
                    mode: 'overlay' as const,
                    author: 'human' as const,
                    status: 'open' as const,
                },
            ];
            await server.callTool('slate_place_notes', { notes: manyNotes });
            const stubRes = JSON.parse((await server.callTool('slate_define_stub', {
                name: 'jobs',
                signature: 'def jobs() -> list[str]',
                intent: 'List jobs',
            })).content[0].text);
            expect(stubRes._pendingAnnotations[0].id).toBe('callable-jobs');

            // Conversely, wiring/running flow `jobs` prioritizes `flow-item:jobs:*` ahead of 12 callable `jobs` notes!
            await server.callTool('slate_place_notes', {
                notes: Array.from({ length: 12 }, (_, i) => ({
                    id: `callable-jobs-extra-${i}`,
                    title: `Callable note ${i}`,
                    body: `Extra callable note ${i}`,
                    attachedTo: 'jobs',
                    mode: 'overlay' as const,
                    author: 'human' as const,
                    status: 'open' as const,
                })),
            });
            const flowRunRes = JSON.parse((await server.callTool('slate_wire_flow', {
                flow: 'jobs',
                instances: [{ id: 'step_0', kind: 'value', value: '1' }],
            })).content[0].text);
            expect(flowRunRes._pendingAnnotations[0].id).toMatch(/^flow-jobs-/);

            // When NO callable shares a flow's name (`reports`), a bare `attachedTo: "reports"`
            // note is unambiguous and IS prioritized ahead of 12+ earlier unrelated notes.
            await server.callTool('slate_place_notes', {
                notes: [{
                    id: 'bare-flow-reports',
                    title: 'Reports flow note',
                    body: 'Check reports output format',
                    attachedTo: 'reports',
                    mode: 'overlay',
                    author: 'human',
                    status: 'open',
                }],
            });
            const reportsFlowRes = JSON.parse((await server.callTool('slate_wire_flow', {
                flow: 'reports',
                instances: [{ id: 'val_0', kind: 'value', value: '42' }],
            })).content[0].text);
            expect(reportsFlowRes._pendingAnnotations[0].id).toBe('bare-flow-reports');

            // Canonical `flow-card:sub/daily` ranks ahead of 12+ unrelated notes, stays searchable
            // by literal `sub/daily` in `slate_find`, and never collides with `sub%2Fdaily`.
            await server.callTool('slate_place_notes', {
                notes: [
                    {
                        id: 'card-nested-flow',
                        title: 'Nested flow note',
                        body: 'Check nested flow',
                        attachedTo: 'flow-card:sub/daily',
                        mode: 'overlay',
                        author: 'human',
                        status: 'open',
                    },
                    {
                        id: 'card-pct-flow',
                        title: 'Literal percent flow note',
                        body: 'Check literal percent flow',
                        attachedTo: 'flow-card:sub%2Fdaily',
                        mode: 'overlay',
                        author: 'human',
                        status: 'open',
                    },
                ],
            });
            const nestedFlowRes = JSON.parse((await server.callTool('slate_wire_flow', {
                flow: 'sub/daily',
                instances: [{ id: 'step_a', kind: 'value', value: '9' }],
            })).content[0].text);
            expect(nestedFlowRes._pendingAnnotations[0].id).toBe('card-nested-flow');
            const findNested = JSON.parse((await server.callTool('slate_find', {
                scope: 'notes',
                query: 'sub/daily',
            })).content[0].text);
            expect(findNested.notes.map((n: { id: string }) => n.id)).toContain('card-nested-flow');
            expect(findNested.notes.map((n: { id: string }) => n.id)).not.toContain('card-pct-flow');

            // Replying to a `flow-card:pipe` note prioritizes related `flow:pipe` and
            // `flow-item:pipe:step` notes ahead of 12+ unrelated notes in `_pendingAnnotations`.
            await server.callTool('slate_place_notes', {
                notes: [
                    {
                        id: 'pipe-card-note',
                        title: 'Pipe card',
                        body: 'Top-level pipe note',
                        attachedTo: 'flow-card:pipe',
                        mode: 'overlay',
                        author: 'human',
                        status: 'open',
                    },
                    {
                        id: 'pipe-legacy-note',
                        title: 'Pipe legacy',
                        body: 'Legacy flow:pipe note',
                        attachedTo: 'flow:pipe',
                        mode: 'overlay',
                        author: 'human',
                        status: 'open',
                    },
                    {
                        id: 'pipe-step-note',
                        title: 'Pipe step',
                        body: 'Step inside pipe',
                        attachedTo: 'flow-item:pipe:step',
                        mode: 'overlay',
                        author: 'human',
                        status: 'open',
                    },
                ],
            });
            const replyPipeRes = JSON.parse((await server.callTool('slate_place_notes', {
                replyTo: 'pipe-card-note',
                body: 'Addressed top-level pipe note',
            })).content[0].text);
            expect(replyPipeRes._pendingAnnotations[0].id).toBe('pipe-legacy-note');
            expect(replyPipeRes._pendingAnnotations[1].id).toBe('pipe-step-note');

            // Placeholders with colliding IDs (`flow-card:review`, `flow:review`, `ph-valid`):
            // 1. Replying to `flow-card:review` does NOT promote `placeholder:flow-card:review`
            //    or legacy placeholder note `flow:review` ahead of `flow-item:review:step`.
            // 2. Replying to `placeholder:ph-valid` DOES promote an older bare `ph-valid` note.
            const layoutFile = path.join(tmpDir, 'slate', 'layout.json');
            const curLayout = JSON.parse(await fs.readFile(layoutFile, 'utf8'));
            curLayout.placeholders = [
                { id: 'flow-card:review', name: 'Card PH' },
                { id: 'flow:review', name: 'Legacy Flow PH' },
                { id: 'ph-valid', name: 'Valid PH' },
            ];
            await fs.writeFile(layoutFile, JSON.stringify(curLayout, null, 2));
            await server.callTool('slate_place_notes', {
                notes: [
                    { id: 'ph-card-collision', title: 'PH card', body: 'Placeholder collision', attachedTo: 'placeholder:flow-card:review', mode: 'overlay', author: 'human', status: 'open' },
                    { id: 'ph-flow-legacy', title: 'PH legacy', body: 'Placeholder legacy flow:review', attachedTo: 'flow:review', mode: 'overlay', author: 'human', status: 'open' },
                    { id: 'review-card-note', title: 'Review card', body: 'On review flow', attachedTo: 'flow-card:review', mode: 'overlay', author: 'human', status: 'open' },
                    { id: 'review-step-note', title: 'Review step', body: 'Step in review', attachedTo: 'flow-item:review:step', mode: 'overlay', author: 'human', status: 'open' },
                    { id: 'ph-old-bare', title: 'Old PH', body: 'Legacy bare ph-valid', attachedTo: 'ph-valid', mode: 'overlay', author: 'human', status: 'open' },
                    { id: 'ph-new-canon', title: 'New PH', body: 'Canonical placeholder:ph-valid', attachedTo: 'placeholder:ph-valid', mode: 'overlay', author: 'human', status: 'open' },
                ],
            });
            const replyReviewRes = JSON.parse((await server.callTool('slate_place_notes', {
                replyTo: 'review-card-note',
                body: 'Addressed review card',
            })).content[0].text);
            expect(replyReviewRes._pendingAnnotations[0].id).toBe('review-step-note');
            const replyPhRes = JSON.parse((await server.callTool('slate_place_notes', {
                replyTo: 'ph-new-canon',
                body: 'Addressed canonical placeholder note',
            })).content[0].text);
            expect(replyPhRes._pendingAnnotations[0].id).toBe('ph-old-bare');

            // 3. Running/wiring flow `review` when placeholder `flow:review` exists STILL prioritizes
            //    `flow-card:review` / `flow-item:review:step` ahead of placeholder `flow:review`.
            const wireReviewRes = JSON.parse((await server.callTool('slate_wire_flow', {
                flow: 'review',
                instances: [{ id: 'step', kind: 'value', value: '1' }],
            })).content[0].text);
            expect(wireReviewRes._pendingAnnotations[0].id).toBe('review-step-note');
            expect(wireReviewRes._pendingAnnotations.slice(0, 2).map((n: { id: string }) => n.id)).not.toContain('ph-flow-legacy');

            // 4. Replying to one of two open notes on legacy `flow:review:step` prioritizes the
            //    remaining `flow:review:step` note ahead of 12+ earlier unrelated notes.
            await server.callTool('slate_place_notes', {
                notes: [
                    { id: 'legacy-sub-1', title: 'Legacy 1', body: 'First on flow:review:step', attachedTo: 'flow:review:step', mode: 'overlay', author: 'human', status: 'open' },
                    { id: 'legacy-sub-2', title: 'Legacy 2', body: 'Second on flow:review:step', attachedTo: 'flow:review:step', mode: 'overlay', author: 'human', status: 'open' },
                ],
            });
            const replyLegacySubRes = JSON.parse((await server.callTool('slate_place_notes', {
                replyTo: 'legacy-sub-1',
                body: 'Addressed first legacy sub note',
            })).content[0].text);
            expect(replyLegacySubRes._pendingAnnotations[0].id).toBe('legacy-sub-2');
        });

        it('preserves remaining running forge job halo when another job cancels or a sync tool finishes', async () => {
            const events: AgentActivityEvent[] = [];
            const pendingResponses: http.ServerResponse[] = [];
            const fakeLlm = http.createServer((_req, res) => {
                // Hold responses open so both forge jobs stay actively running until cancelled.
                pendingResponses.push(res);
            });
            await new Promise<void>(resolve => fakeLlm.listen(0, '127.0.0.1', resolve));
            const llmPort = (fakeLlm.address() as { port: number }).port;
            const endpoint = `http://127.0.0.1:${llmPort}/v1`;

            const jobServer = new SlateMcpServer(tmpDir, {
                reportActivity: async evt => {
                    events.push(evt);
                    return true;
                },
            }, { isTrusted: true });
            try {
                await jobServer.callTool('slate_define_stub', { name: 'job_a', signature: 'def job_a(x: int) -> int', intent: 'A' });
                await jobServer.callTool('slate_define_stub', { name: 'job_b', signature: 'def job_b(x: int) -> int', intent: 'B' });

                const subA = JSON.parse((await jobServer.callTool('slate_forge_submit', {
                    nodeIds: ['job_a'],
                    endpoint,
                    model: 'fake',
                })).content[0].text);
                const subB = JSON.parse((await jobServer.callTool('slate_forge_submit', {
                    nodeIds: ['job_b'],
                    endpoint,
                    model: 'fake',
                })).content[0].text);
                expect(subA.ok).toBe(true);
                expect(subB.ok).toBe(true);

                events.length = 0;
                // A synchronous tool finishing while jobs are running must restore the active forging halo instead of idle.
                await jobServer.callTool('slate_place_notes', {
                    id: 'sync-note',
                    title: 'Note',
                    body: 'Hi',
                    attachedTo: 'clamp',
                });
                const lastAfterSync = events[events.length - 1];
                expect(lastAfterSync?.phase).toBe('forging');
                expect(lastAfterSync?.nodeIds).toContain('job_a');
                expect(lastAfterSync?.nodeIds).toContain('job_b');

                // Polling slate_forge_results while jobs are still running preserves nodeIds on halos.
                events.length = 0;
                await jobServer.callTool('slate_forge_results', { jobId: subA.jobId });
                const afterResultsPoll = events[events.length - 1];
                expect(afterResultsPoll?.phase).toBe('forging');
                expect(afterResultsPoll?.nodeIds).toContain('job_a');
                expect(afterResultsPoll?.nodeIds).toContain('job_b');

                // Cancelling job-A must keep job-B's forging halo active (not emit idle).
                events.length = 0;
                const cancelA = JSON.parse((await jobServer.callTool('slate_forge_cancel', { jobId: subA.jobId })).content[0].text);
                expect(cancelA.ok).toBe(true);
                const lastAfterCancelA = events[events.length - 1];
                expect(lastAfterCancelA?.phase).toBe('forging');
                expect(lastAfterCancelA?.nodeIds).toEqual(['job_b']);

                // Cancelling the final job-B emits idle.
                events.length = 0;
                const cancelB = JSON.parse((await jobServer.callTool('slate_forge_cancel', { jobId: subB.jobId })).content[0].text);
                expect(cancelB.ok).toBe(true);
                expect(events[events.length - 1]?.phase).toBe('idle');

                // Fair round-robin interleaving: even if an older job holds 70 nodeIds, a newer
                // job's nodeIds are included within the 64-node cap instead of being starved.
                const internalJobs = (jobServer as unknown as { activeForgeJobs: Map<string, { nodeIds: string[]; label: string }> }).activeForgeJobs;
                internalJobs.set('big-job', {
                    nodeIds: Array.from({ length: 70 }, (_, i) => `big_${i}`),
                    label: 'Job big-job running',
                });
                internalJobs.set('small-job', {
                    nodeIds: ['small_target'],
                    label: 'Job small-job running',
                });
                // Stub status so pruning treats synthetic jobs as active
                const fj = (jobServer as unknown as { forgeJobsInstance?: { status: (id: string) => unknown } }).forgeJobsInstance;
                const origStatus = fj?.status.bind(fj);
                if (fj) {
                    fj.status = (id: string) => (id === 'big-job' || id === 'small-job'
                        ? { ok: true, jobId: id, status: 'running', active: true, done: false }
                        : origStatus!(id));
                }
                events.length = 0;
                await jobServer.callTool('slate_place_notes', { id: 'sync-note', title: 'Note', body: 'Updated' });
                const interleaved = events[events.length - 1];
                expect(interleaved?.phase).toBe('forging');
                expect(interleaved?.nodeIds?.length).toBeLessThanOrEqual(64);
                expect(interleaved?.nodeIds).toContain('small_target');
                expect(interleaved?.nodeIds).toContain('big_0');

                // Error path (catch block) while an active forge job is running invokes emitIdleOrActiveJob
                // and restores the active job's forging halo instead of emitting idle.
                events.length = 0;
                const errCall = await jobServer.callTool('slate_define_stub', {
                    name: 'bad_stub',
                    signature: 'def bad_stub(x: int) -> int',
                    intent: 'Invalid body',
                    body: 'return x + 1',
                });
                expect(errCall.isError).toBe(true);
                const afterErr = events[events.length - 1];
                expect(afterErr?.phase).toBe('forging');
                expect(afterErr?.nodeIds).toContain('small_target');

                // Once a job finishes on its own (status becomes completed), subsequent tool calls
                // prune it so finished jobs never regain their halo.
                if (fj) {
                    fj.status = (id: string) => ({ ok: true, jobId: id, status: 'completed', active: false, done: true });
                }
                events.length = 0;
                await jobServer.callTool('slate_place_notes', { id: 'sync-note', title: 'Note', body: 'Done' });
                expect(events[events.length - 1]?.phase).toBe('idle');
            } finally {
                for (const res of pendingResponses) {
                    try { res.destroy(); } catch { /* ignore */ }
                }
                jobServer.close();
                await new Promise<void>(resolve => fakeLlm.close(() => resolve()));
            }
        });

        it('emits periodic activity heartbeats deterministically under fake timers and stops on completion', async () => {
            vi.useFakeTimers();
            const hbEvents: AgentActivityEvent[] = [];
            const hbServer = new SlateMcpServer(tmpDir, {
                reportActivity: async evt => {
                    hbEvents.push(evt);
                    return true;
                },
            }, { isTrusted: true, activityHeartbeatMs: 10_000 });
            try {
                let markToolEntered!: () => void;
                const toolEntered = new Promise<void>(resolve => { markToolEntered = resolve; });
                let releaseTool!: () => void;
                const toolGate = new Promise<void>(resolve => { releaseTool = resolve; });
                const origPlace = hbServer.toolPlaceNotes.bind(hbServer);
                hbServer.toolPlaceNotes = async a => {
                    markToolEntered();
                    await toolGate;
                    return origPlace(a);
                };

                const callPromise = hbServer.callTool('slate_place_notes', {
                    id: 'hb-note',
                    title: 'HB',
                    body: 'Slow',
                    attachedTo: 'clamp',
                });
                // Wait until callTool has registered the heartbeat interval and entered toolPlaceNotes.
                await toolEntered;
                const beforeTicks = hbEvents.length;
                // Advance frozen clock past two 10s heartbeat intervals while the tool is in flight.
                await vi.advanceTimersByTimeAsync(20_000);
                const heartbeatsDuring = hbEvents.slice(beforeTicks).filter(e => e.phase === 'noting' && e.ttlMs === 20000);
                expect(heartbeatsDuring).toHaveLength(2);

                // Release tool and confirm completion emits idle and cancels the heartbeat interval.
                releaseTool();
                await callPromise;
                expect(hbEvents[hbEvents.length - 1]?.phase).toBe('idle');
                const countAfterFinish = hbEvents.length;
                await vi.advanceTimersByTimeAsync(30_000);
                expect(hbEvents).toHaveLength(countAfterFinish);
            } finally {
                hbServer.close();
                vi.useRealTimers();
            }
        });
    });

    describe('Canvas annotation prompt formatting, target helpers & overlay-aware Fit View bounds', () => {
        it('classifies annotatable node kinds and formats canonical annotation targets across every node kind', () => {
            expect(isAnnotatableNodeKind('note')).toBe(false);
            expect(isAnnotatableNodeKind('folder')).toBe(false);
            expect(isAnnotatableNodeKind('group')).toBe(false);
            expect(isAnnotatableNodeKind('function')).toBe(true);
            expect(isAnnotatableNodeKind('class')).toBe(true);
            expect(isAnnotatableNodeKind('flow')).toBe(true);
            expect(isAnnotatableNodeKind('ref')).toBe(true);
            expect(isAnnotatableNodeKind('instance')).toBe(true);
            expect(isAnnotatableNodeKind('value')).toBe(true);
            expect(isAnnotatableNodeKind('viewer')).toBe(true);
            expect(isAnnotatableNodeKind('region')).toBe(true);
            expect(isAnnotatableNodeKind('placeholder')).toBe(true);

            expect(formatFlowTarget('sub/daily')).toBe('flow-card:sub/daily');
            expect(formatFlowItemTarget('sub/daily', 'a:b')).toBe('flow-item:sub%2Fdaily:a%3Ab');

            expect(annotationTargetForNode('v1', { kind: 'value', label: 'v1' }, null)).toBe('flow-item:main:v1');
            expect(annotationTargetForNode('v1', { kind: 'viewer', label: 'v1' }, 'sub/pipe')).toBe('flow-item:sub%2Fpipe:v1');
            expect(annotationTargetForNode('r1', { kind: 'region', label: 'r1' }, 'pipe')).toBe('flow-item:pipe:r1');
            expect(annotationTargetForNode('broken-ref', { kind: 'ref', label: 'missing', broken: true, target: 'missing' }, null)).toBe('flow-item:main:broken-ref');
            expect(annotationTargetForNode('broken-inst', { kind: 'instance', label: 'missing', broken: true, target: 'missing' }, 'pipe')).toBe('flow-item:pipe:broken-inst');
            expect(annotationTargetForNode('ph-node', { kind: 'placeholder', label: 'ph', placeholder: { id: 'flow-card:review', name: 'Review' } }, null)).toBe('placeholder:flow-card:review');
            expect(annotationTargetForNode('ph-fallback', { kind: 'placeholder', label: 'ph' }, null)).toBe('placeholder:ph-fallback');
            expect(annotationTargetForNode('clamp', { kind: 'function', label: 'clamp', unit: { id: 'pkg/clamp' } as never }, null)).toBe('pkg/clamp');
            expect(annotationTargetForNode('flow:report', { kind: 'flow', label: 'report', flowId: 'report' }, null)).toBe('flow-card:report');
            expect(annotationTargetForNode('ref-clamp', { kind: 'ref', label: 'clamp', target: 'clamp' }, null)).toBe('clamp');
            expect(annotationTargetForNode('custom-id', { kind: 'function', label: 'custom' }, null)).toBe('custom-id');
            expect(annotationTargetForNode('custom-id', { kind: 'function', label: 'custom' }, 'pipe')).toBe('flow-item:pipe:custom-id');
        });

        it('filters open human notes and formats compact prompt digests across all edge cases', () => {
            const humanOpenDefaultStatus: BoardNote = { id: 'n1', title: 'T1', body: 'Fix   bounds\nnow', attachedTo: 'clamp', author: 'human', tag: 'fix' };
            const agentOpenWithHumanReply: BoardNote = {
                id: 'n2',
                title: 'Fallback Title',
                body: '',
                attachedTo: null,
                author: 'agent',
                status: 'open',
                replies: [
                    { id: 'r1', author: 'agent', body: 'Initial', createdAt: '2026-12-25T00:00:00.000Z' },
                    { id: 'r2', author: 'human', body: 'Also   handle NaN', createdAt: '2026-12-25T00:01:00.000Z' },
                ],
            };
            const humanBlankFollowUp: BoardNote = {
                id: 'n3',
                title: 'Blank reply',
                body: 'Check zero',
                attachedTo: 'scale',
                author: 'human',
                status: 'open',
                replies: [{ id: 'r3', author: 'human', body: '   ', createdAt: '2026-12-25T00:02:00.000Z' }],
            };
            const humanAgentLastReply: BoardNote = {
                id: 'n4',
                title: 'Agent replied',
                body: 'Still open',
                attachedTo: 'double',
                author: 'human',
                status: 'open',
                replies: [{ id: 'r4', author: 'agent', body: 'Done', createdAt: '2026-12-25T00:03:00.000Z' }],
            };
            const agentOnlyOpen: BoardNote = { id: 'n5', title: 'Agent', body: 'Info', attachedTo: 'clamp', author: 'agent', status: 'open' };
            const agentLastReplyOpen: BoardNote = {
                id: 'n6',
                title: 'Agent thread',
                body: 'Info',
                attachedTo: 'clamp',
                author: 'agent',
                status: 'open',
                replies: [{ id: 'r5', author: 'agent', body: 'Update', createdAt: '2026-12-25T00:04:00.000Z' }],
            };
            const humanResolved: BoardNote = { id: 'n7', title: 'Done', body: 'Done', attachedTo: 'clamp', author: 'human', status: 'resolved' };
            const humanAddressed: BoardNote = { id: 'n8', title: 'Replied', body: 'Replied', attachedTo: 'clamp', author: 'human', status: 'addressed' };

            expect(isOpenHumanNote(humanOpenDefaultStatus)).toBe(true);
            expect(isOpenHumanNote(agentOpenWithHumanReply)).toBe(true);
            expect(isOpenHumanNote(humanBlankFollowUp)).toBe(true);
            expect(isOpenHumanNote(humanAgentLastReply)).toBe(true);
            expect(isOpenHumanNote(agentOnlyOpen)).toBe(false);
            expect(isOpenHumanNote(agentLastReplyOpen)).toBe(false);
            expect(isOpenHumanNote(humanResolved)).toBe(false);
            expect(isOpenHumanNote(humanAddressed)).toBe(false);

            // Empty and all-non-open inputs return empty string.
            expect(formatOpenNotesPrompt([])).toBe('');
            expect(formatOpenNotesPrompt([agentOnlyOpen, agentLastReplyOpen, humanResolved, humanAddressed])).toBe('');

            const digest = formatOpenNotesPrompt([
                humanOpenDefaultStatus,
                agentOpenWithHumanReply,
                humanBlankFollowUp,
                humanAgentLastReply,
                agentOnlyOpen,
                humanResolved,
            ]);
            expect(digest).toBe([
                'Canvas annotations:',
                '- @clamp [fix]: Fix bounds now',
                '- @canvas: Fallback Title (follow-up: Also handle NaN)',
                '- @scale: Check zero',
                '- @double: Still open',
            ].join('\n'));
        });

        it('computes visible overlays, flow-space bounds with parent offsets, and routes Fit View cleanly', () => {
            const sampleNote: BoardNote = { id: 'ov1', title: 'Note', body: 'Body', attachedTo: 'b', mode: 'overlay', author: 'human', status: 'open' };
            const nodes = [
                { id: 'frame', position: { x: 20, y: 10 }, measured: { width: 300, height: 220 }, data: {} },
                { id: 'child', parentId: 'frame', position: { x: 10, y: 40 }, width: 260, height: 80, data: { annotations: [sampleNote] } },
                { id: 'orphan', parentId: 'missing-parent', position: { x: 400, y: 30 }, measured: { width: 200, height: 90 } },
                { id: 'cycA', parentId: 'cycB', position: { x: 0, y: 0 }, measured: { width: 100, height: 50 }, data: { annotations: [] } },
                { id: 'cycB', parentId: 'cycA', position: { x: 10, y: 10 }, measured: { width: 100, height: 50 } },
                { id: 'bottom', position: { x: 50, y: 300 }, measured: { width: 260, height: 100 }, data: { annotations: [sampleNote] } },
                { id: 'unmeasured', position: { x: 900, y: 900 } },
            ];

            // visibleOverlayNodeIds across hidden, badges, expanded (with collapsed & composer).
            expect([...visibleOverlayNodeIds(nodes, {
                overlayVisibility: 'hidden',
                composerNodeId: null,
                openThreadNodeId: 'bottom',
                collapsedNodeIds: new Set(),
            })]).toEqual([]);
            expect([...visibleOverlayNodeIds(nodes, {
                overlayVisibility: 'hidden',
                composerNodeId: 'orphan',
                openThreadNodeId: 'bottom',
                collapsedNodeIds: new Set(),
            })]).toEqual(['orphan']);
            expect([...visibleOverlayNodeIds(nodes, {
                overlayVisibility: 'badges',
                composerNodeId: null,
                openThreadNodeId: 'bottom',
                collapsedNodeIds: new Set(),
            })]).toEqual(['bottom']);
            expect([...visibleOverlayNodeIds(nodes, {
                overlayVisibility: 'expanded',
                composerNodeId: 'frame',
                openThreadNodeId: null,
                collapsedNodeIds: new Set(['child']),
            })]).toEqual(['frame', 'bottom']);

            // computeCanvasBoundsWithOverlays: empty overlays or unmeasured nodes return null.
            expect(computeCanvasBoundsWithOverlays(nodes, new Set())).toBeNull();
            expect(computeCanvasBoundsWithOverlays([{ id: 'x', position: { x: 0, y: 0 } }], new Set(['x']))).toBeNull();

            // Extending bottom card adds OVERLAY_MAX_EXTENT_Y below its bottom (300 + 100 + 208 = 608).
            const boundsWithBottom = computeCanvasBoundsWithOverlays(nodes, new Set(['bottom']));
            expect(boundsWithBottom).toEqual({
                x: 10,
                y: 10,
                width: 590, // orphan: 400 + 200 = 600; minX = cycA(0+10) = 10 -> 600 - 10 = 590
                height: 300 + 100 + OVERLAY_MAX_EXTENT_Y - 10,
            });

            // Custom extraHeight on child inside frame (absY = 10 + 40 = 50, h = 80, + 100 = 230 <= bottom 400).
            const boundsWithChild = computeCanvasBoundsWithOverlays(nodes, new Set(['child']), 100);
            expect(boundsWithChild).toEqual({
                x: 10,
                y: 10,
                width: 590,
                height: 390,
            });

            // fitCanvasWithOverlays: null/undefined is a safe no-op.
            expect(() => fitCanvasWithOverlays(null, {
                overlayVisibility: 'expanded',
                composerNodeId: null,
                openThreadNodeId: null,
                collapsedNodeIds: new Set(),
            }, { padding: 0.2 })).not.toThrow();

            const fitBounds = vi.fn();
            const fitView = vi.fn();
            const fakeInstance = {
                getNodes: () => nodes,
                fitBounds,
                fitView,
            };

            // Hidden with no composer -> falls back to fitView.
            fitCanvasWithOverlays(fakeInstance, {
                overlayVisibility: 'hidden',
                composerNodeId: null,
                openThreadNodeId: null,
                collapsedNodeIds: new Set(),
            }, { padding: 0.2, duration: 300 });
            expect(fitView).toHaveBeenCalledTimes(1);
            expect(fitView).toHaveBeenCalledWith({ padding: 0.2, duration: 300 });
            expect(fitBounds).not.toHaveBeenCalled();

            // Expanded with visible bottom overlay -> calls fitBounds with extended rect.
            fitCanvasWithOverlays(fakeInstance, {
                overlayVisibility: 'expanded',
                composerNodeId: null,
                openThreadNodeId: null,
                collapsedNodeIds: new Set(['child']),
            }, { padding: 0.2, duration: 300 });
            expect(fitBounds).toHaveBeenCalledTimes(1);
            expect(fitBounds).toHaveBeenCalledWith(boundsWithBottom, { padding: 0.2, duration: 300 });
            expect(fitView).toHaveBeenCalledTimes(1);
        });

        it('flow-item targets attach, focus, and match activity on exactly their own node for arbitrary ids (seeded fast-check)', () => {
            // Ids drawn from the characters that broke earlier encodings: separators, percent signs, slashes, unicode.
            const idArb = fc.string({ unit: fc.constantFrom('a', 'b', '2', 'F', ':', '%', '/', ' ', 'é'), minLength: 1, maxLength: 8 });
            fc.assert(
                fc.property(idArb, idArb, fc.uniqueArray(idArb, { minLength: 2, maxLength: 4 }), (flowId, otherFlow, itemIds) => {
                    fc.pre(flowId !== otherFlow && flowId !== 'main' && otherFlow !== 'main');
                    const [target] = itemIds;
                    const pin = formatFlowItemTarget(flowId, target);
                    const values = (ids: string[]) => ids.map(id => ({ id, kind: 'value' as const, value: '1' }));
                    const snapshot: HarnessSnapshot = {
                        projectName: 'p',
                        revision: 1,
                        documents: [],
                        layout: {},
                        flows: [
                            { id: flowId, flow: { name: flowId, inputs: [], outputs: [], instances: values(itemIds), wires: [] } },
                            // The same local id in another flow must never pick up the pin.
                            { id: otherFlow, flow: { name: otherFlow, inputs: [], outputs: [], instances: values([target]), wires: [] } },
                        ],
                        notes: [{ id: 'pin', title: 't', body: 'b', attachedTo: pin, mode: 'overlay', author: 'human', status: 'open' }],
                    };
                    const scope = { view: 'compose' as const, flow: flowId };
                    const otherScope = { view: 'compose' as const, flow: otherFlow };
                    const graph = buildGraph(snapshot, scope);
                    const other = buildGraph(snapshot, otherScope);
                    const items = graph.nodes.filter(n => itemIds.includes(n.id));
                    expect(items.map(n => n.id).sort()).toEqual([...itemIds].sort());
                    for (const node of items) {
                        expect(node.data.annotations?.map(a => a.id) ?? []).toEqual(node.id === target ? ['pin'] : []);
                        expect(annotationTargetForNode(node.id, node.data, flowId)).toBe(formatFlowItemTarget(flowId, node.id));
                        const activity: AgentActivityEvent = { phase: 'stubbing', nodeIds: [pin] };
                        expect(isNodeActiveForActivity(node.id, node.data, flowId, annotationTargetForNode(node.id, node.data, flowId), activity))
                            .toBe(node.id === target);
                    }
                    const otherTarget = other.nodes.find(n => n.id === target)!;
                    expect(otherTarget.data.annotations ?? []).toEqual([]);
                    expect(isNodeActiveForActivity(target, otherTarget.data, otherFlow, annotationTargetForNode(target, otherTarget.data, otherFlow), { phase: 'stubbing', nodeIds: [pin] })).toBe(false);
                    expect(resolveFocusTarget(graph.nodes, pin, scope)?.id).toBe(target);
                    expect(resolveFocusTarget(other.nodes, pin, otherScope)).toBeUndefined();
                }),
                { seed: 20261225, numRuns: 100 },
            );
        });

        it('malformed flow-item targets never throw and never resolve to the wrong node (seeded fast-check)', () => {
            const nodes = buildGraph({
                projectName: 'p',
                revision: 1,
                documents: [],
                layout: {},
                flows: [{ id: 'f', flow: { name: 'f', inputs: [], outputs: [], instances: [{ id: 'x', kind: 'value', value: '1' }, { id: '%', kind: 'value', value: '2' }], wires: [] } }],
            }, { view: 'compose', flow: 'f' }).nodes;
            const valueNode = nodes.find(n => n.id === 'x')!;
            fc.assert(
                fc.property(fc.string({ unit: fc.constantFrom('f', 'x', ':', '%', 'E', '0', 'A', '2', '5'), maxLength: 10 }), suffix => {
                    const target = `flow-item:${suffix}`;
                    const found = resolveFocusTarget(nodes, target, { view: 'compose', flow: 'f' });
                    // Anything it resolves must be the node whose canonical target this string is.
                    if (found) expect(formatFlowItemTarget('f', found.id)).toBe(decodeTargetOrNull(target) ?? 'unreachable');
                    const active = isNodeActiveForActivity('x', valueNode.data, 'f', 'flow-item:f:x', { phase: 'stubbing', nodeIds: [target] });
                    expect(active).toBe(decodeTargetOrNull(target) === 'flow-item:f:x');
                }),
                { seed: 20261225, numRuns: 300 },
            );
        });

        it('revealOffset moves a span just inside the window and keeps the start of an oversized span visible', () => {
            // Window [10, 110] (100 long). Hand-derived expectations.
            expect(revealOffset(20, 60, 10, 110)).toBe(0); // fits
            expect(revealOffset(10, 110, 10, 110)).toBe(0); // exactly fills it
            expect(revealOffset(80, 130, 10, 110)).toBe(20); // spills 20 past max
            expect(revealOffset(-5, 30, 10, 110)).toBe(-15); // spills 15 before min
            expect(revealOffset(50, 200, 10, 110)).toBe(40); // too long: align start, not end (which would be 90)
            expect(revealOffset(-40, 200, 10, 110)).toBe(-50); // too long and before min: align start
            fc.assert(
                fc.property(
                    fc.integer({ min: -500, max: 500 }), fc.integer({ min: 0, max: 400 }),
                    fc.integer({ min: -500, max: 500 }), fc.integer({ min: 1, max: 400 }),
                    (start, length, min, windowLength) => {
                        const end = start + length;
                        const max = min + windowLength;
                        const shift = revealOffset(start, end, min, max);
                        const [s, e] = [start - shift, end - shift];
                        if (length <= windowLength) {
                            // Lands fully inside, and moves no further than needed.
                            expect(s).toBeGreaterThanOrEqual(min);
                            expect(e).toBeLessThanOrEqual(max);
                            if (start >= min && end <= max) expect(shift).toBe(0);
                            else expect(s === min || e === max).toBe(true);
                        } else {
                            expect(s).toBe(min);
                        }
                    },
                ),
                { seed: 20261225, numRuns: 300 },
            );
        });

        it('revealSpans reveals spans in turn so the last one stays visible when they do not all fit', () => {
            // Window [10, 110] (100 long). Hand-derived expectations.
            expect(revealSpans([], 10, 110)).toBe(0);
            expect(revealSpans([[20, 60]], 10, 110)).toBe(revealOffset(20, 60, 10, 110));
            // Editor [80, 130] fits once moved 20; its row [110, 130] is then inside too.
            expect(revealSpans([[80, 130], [110, 130]], 10, 110)).toBe(20);
            // Editor [50, 250] is taller than the window: aligning its start (40) leaves the row [200, 250] at
            // [160, 210], so the row moves another 100 to end at 110. Total 140, not 40.
            expect(revealSpans([[50, 250], [200, 250]], 10, 110)).toBe(140);
            // Above the window: editor [-300, -100] aligns its start (-310); the row [-150, -100] then sits at
            // [160, 210] and moves 100 more. Total -210.
            expect(revealSpans([[-300, -100], [-150, -100]], 10, 110)).toBe(-210);
            fc.assert(
                fc.property(
                    fc.array(fc.tuple(fc.integer({ min: -500, max: 500 }), fc.integer({ min: 0, max: 400 })), { minLength: 1, maxLength: 4 }),
                    fc.integer({ min: -500, max: 500 }), fc.integer({ min: 1, max: 400 }),
                    (raw, min, windowLength) => {
                        const spans = raw.map(([start, length]) => [start, start + length] as const);
                        const max = min + windowLength;
                        const shift = revealSpans(spans, min, max);
                        const [start, end] = spans[spans.length - 1]!;
                        // The last span ends up exactly where revealing it alone from the prior shift puts it.
                        const prior = revealSpans(spans.slice(0, -1), min, max);
                        expect(shift).toBe(prior + revealOffset(start - prior, end - prior, min, max));
                        if (end - start <= windowLength) {
                            expect(start - shift).toBeGreaterThanOrEqual(min);
                            expect(end - shift).toBeLessThanOrEqual(max);
                        } else {
                            expect(start - shift).toBe(min);
                        }
                    },
                ),
                { seed: 20261226, numRuns: 300 },
            );
        });

        it('prefersReducedMotion reads the media query and fitCanvasWithOverlays zeroes animated fits under it', () => {
            const state = { overlayVisibility: 'hidden' as const, composerNodeId: null, openThreadNodeId: null, collapsedNodeIds: new Set<string>() };
            const nodes = [{ id: 'a', position: { x: 0, y: 0 }, measured: { width: 100, height: 50 } }];
            const queries: string[] = [];
            const stubMotion = (reduce: boolean) => vi.stubGlobal('matchMedia', (query: string) => {
                queries.push(query);
                return { matches: reduce };
            });
            try {
                // No matchMedia (Node, old webviews) -> motion allowed, durations untouched.
                vi.stubGlobal('matchMedia', undefined);
                expect(prefersReducedMotion()).toBe(false);
                stubMotion(false);
                expect(prefersReducedMotion()).toBe(false);
                stubMotion(true);
                expect(prefersReducedMotion()).toBe(true);
                expect(queries).toEqual(['(prefers-reduced-motion: reduce)', '(prefers-reduced-motion: reduce)']);

                const fitView = vi.fn();
                const fitBounds = vi.fn();
                const instance = { getNodes: () => nodes, fitBounds, fitView };
                // Reduced motion: a 300ms fit becomes instant; other options are preserved.
                fitCanvasWithOverlays(instance, state, { padding: 0.2, duration: 300 });
                expect(fitView).toHaveBeenLastCalledWith({ padding: 0.2, duration: 0 });
                // An instant fit never consults the media query.
                queries.length = 0;
                fitCanvasWithOverlays(instance, state, { padding: 0.15 });
                expect(fitView).toHaveBeenLastCalledWith({ padding: 0.15 });
                fitCanvasWithOverlays(instance, state, { padding: 0.15, duration: 0 });
                expect(fitView).toHaveBeenLastCalledWith({ padding: 0.15, duration: 0 });
                expect(queries).toEqual([]);
                // Motion allowed: the animation duration is kept.
                stubMotion(false);
                fitCanvasWithOverlays(instance, state, { padding: 0.2, duration: 300 });
                expect(fitView).toHaveBeenLastCalledWith({ padding: 0.2, duration: 300 });
                expect(fitBounds).not.toHaveBeenCalled();
            } finally {
                vi.unstubAllGlobals();
            }
        });
    });
});
