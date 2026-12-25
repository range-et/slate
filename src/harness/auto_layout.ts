import type { Edge, Node } from '@xyflow/react';

import {
    bestGridColumns as forgedBestGridColumns,
    boxesOverlap,
    classFrameColumns,
    layoutGrid as forgedLayoutGrid,
    shelfPack as forgedShelfPack,
    type GridResult,
    type LayoutSize,
} from '../../vscode-extension/src/generated/layout_core';
import type { SlateNodeData } from './graph';
import type { Point } from './types';

// Pure geometry atoms are Slate nodes (slate/nodes/layout/*.json) forged by the Tier-2 model and
// compiled to vscode-extension/src/generated/layout_core.ts; this module keeps the canvas glue.
export { boxesOverlap, classFrameColumns };

/**
 * Space-efficient canvas placement (#85).
 *
 * Two entry points:
 * - {@link placeUnpositioned} runs synchronously while building the graph and only places nodes
 *   that have no saved position, so anything the user (or Auto arrange) already placed never moves.
 * - {@link computeAutoArrange} runs on demand from the Auto arrange command. It lays out every
 *   top-level node in the scope (or just the selection) with elkjs for wired groups and a
 *   viewport-shaped grid for unwired groups, and the caller persists the result as one layout edit.
 */

export type Size = LayoutSize;

export interface LayoutOptions {
    /** Target width/height ratio of the packed result (defaults to 16:9). */
    aspect?: number;
    /** Top-left corner of the packed result. */
    origin?: Point;
}

export const DEFAULT_ASPECT = 16 / 9;
export const NODE_GAP_X = 48;
export const NODE_GAP_Y = 40;
export const GROUP_GAP = 96;
export const PENDING_SHELF_GAP = 120;
const DEFAULT_ORIGIN: Point = { x: 80, y: 60 };
/** Map view folder headers sit this far above their first member. */
export const FOLDER_HEADER_OFFSET = 56;

const WIDTH_BY_KIND: Partial<Record<SlateNodeData['kind'], number>> = {
    note: 280, module: 220, ref: 220, instance: 220, placeholder: 200, value: 170, viewer: 260, folder: 260, group: 220, region: 300,
};
const MIN_HEIGHT_BY_KIND: Partial<Record<SlateNodeData['kind'], number>> = {
    note: 112, module: 56, ref: 64, instance: 64, placeholder: 64, value: 120, viewer: 120, folder: 28, group: 80, region: 150,
};

function finitePositive(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Rendered size if ReactFlow measured it, otherwise an estimate from the node's ports, intent and kind. */
export function estimateNodeSize(node: Pick<Node<SlateNodeData>, 'data' | 'style' | 'measured' | 'width' | 'height'>): Size {
    const measuredWidth = finitePositive(node.measured?.width) ?? finitePositive(node.width);
    const measuredHeight = finitePositive(node.measured?.height) ?? finitePositive(node.height);
    if (measuredWidth && measuredHeight) return { width: measuredWidth, height: measuredHeight };
    const styleWidth = finitePositive(node.style?.width);
    const styleHeight = finitePositive(node.style?.height);
    const data = node.data;
    const ports = Math.max(data.inputs?.length ?? 0, data.outputs?.length ?? 0);
    const intentLines = data.intent ? Math.min(3, Math.ceil(data.intent.length / 38)) : 0;
    const width = styleWidth ?? WIDTH_BY_KIND[data.kind] ?? 260;
    const openAnnotations = (data.annotations ?? []).filter(a => (a.status ?? 'open') !== 'resolved').length;
    const annotationHeight = openAnnotations > 0 ? Math.min(220, 48 + openAnnotations * 44) : 0;
    // A Compose function node with two ports and a two-line intent renders about 170px tall.
    const estimated = 80 + ports * 22 + intentLines * 18 + (data.contextPorts ? 10 : 0) + annotationHeight;
    const height = styleHeight ?? Math.max(MIN_HEIGHT_BY_KIND[data.kind] ?? 72, estimated);
    return { width, height };
}

type Grid = GridResult;

/** Row-major grid: each column is as wide as its widest box and each row as tall as its tallest. */
export function layoutGrid(sizes: readonly Size[], columns: number, gapX = NODE_GAP_X, gapY = NODE_GAP_Y): Grid {
    return forgedLayoutGrid([...sizes], columns, gapX, gapY);
}

/** Column count whose grid comes closest to the target aspect ratio (fewer columns win ties). */
export function bestGridColumns(sizes: readonly Size[], aspect = DEFAULT_ASPECT): number {
    return forgedBestGridColumns([...sizes], aspect, NODE_GAP_X, NODE_GAP_Y);
}

/** Places boxes left to right, wrapping to a new shelf when a row would exceed `maxRowWidth`. */
export function shelfPack(sizes: readonly Size[], maxRowWidth: number, gapX = GROUP_GAP, gapY = GROUP_GAP): Grid {
    return forgedShelfPack([...sizes], maxRowWidth, gapX, gapY);
}

export interface PackItem { id: string; size: Size; group: string }

/**
 * Packs items into a screen-shaped layout: each group becomes a grid near the target aspect,
 * then groups are shelf-packed left to right so the whole canvas is wide rather than tall.
 * Groups keep first-appearance order and items keep input order, so output is deterministic.
 */
export function packLayout(items: readonly PackItem[], options: LayoutOptions & { maxRowWidth?: number } = {}): Record<string, Point> {
    const aspect = options.aspect ?? DEFAULT_ASPECT;
    const origin = options.origin ?? DEFAULT_ORIGIN;
    const groups = new Map<string, PackItem[]>();
    for (const item of items) {
        const list = groups.get(item.group) ?? [];
        list.push(item);
        groups.set(item.group, list);
    }
    const packed = [...groups.values()].map(members => {
        const sizes = members.map(member => member.size);
        return { members, grid: layoutGrid(sizes, bestGridColumns(sizes, aspect)) };
    });
    const groupSizes = packed.map(({ grid }) => ({ width: grid.width, height: grid.height }));
    const totalArea = groupSizes.reduce((sum, size) => sum + (size.width + GROUP_GAP) * (size.height + GROUP_GAP), 0);
    const widest = groupSizes.reduce((max, size) => Math.max(max, size.width), 0);
    const maxRowWidth = Math.max(widest, options.maxRowWidth ?? Math.sqrt(totalArea * aspect));
    const shelves = shelfPack(groupSizes, maxRowWidth);
    const result: Record<string, Point> = {};
    packed.forEach(({ members, grid }, groupIndex) => {
        const base = shelves.positions[groupIndex];
        members.forEach((member, index) => {
            result[member.id] = { x: origin.x + base.x + grid.positions[index].x, y: origin.y + base.y + grid.positions[index].y };
        });
    });
    return result;
}

/** Group key that keeps code from one folder together and canvas-only items in their own clusters. */
export function layoutGroupOf(node: Pick<Node<SlateNodeData>, 'data'>): string {
    const data = node.data;
    switch (data.kind) {
        case 'note': return '~4:notes';
        case 'flow': return '~1:flows';
        case 'ref': case 'placeholder': return '~2:canvas';
        case 'value': case 'viewer': case 'region': case 'instance': return '~3:values';
        case 'group': return '~0:group';
        default: {
            const path = data.path ?? '';
            const slash = path.lastIndexOf('/');
            return `0:${slash >= 0 ? path.slice(0, slash) : ''}`;
        }
    }
}

function compareGroups(left: string, right: string): number {
    return left.localeCompare(right);
}

/** Stable ordering for packing: by group, then by the order nodes were built. */
function orderedForPacking<T extends Node<SlateNodeData>>(nodes: readonly T[]): T[] {
    const index = new Map(nodes.map((node, i) => [node.id, i]));
    return [...nodes].sort((a, b) => compareGroups(layoutGroupOf(a), layoutGroupOf(b)) || (index.get(a.id)! - index.get(b.id)!));
}

function boundsOf(nodes: readonly Node<SlateNodeData>[]): { minX: number; minY: number; maxX: number; maxY: number } | null {
    if (!nodes.length) return null;
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const node of nodes) {
        const size = estimateNodeSize(node);
        minX = Math.min(minX, node.position.x);
        minY = Math.min(minY, node.position.y);
        maxX = Math.max(maxX, node.position.x + size.width);
        maxY = Math.max(maxY, node.position.y + size.height);
    }
    return { minX, minY, maxX, maxY };
}

/** Longest-path layering, left to right, for a flow canvas: inputs first, outputs last. */
export function layeredLayout(
    nodes: readonly Node<SlateNodeData>[],
    edges: readonly Pick<Edge, 'source' | 'target'>[],
    options: { first?: string; last?: string; origin?: Point } = {},
): Record<string, Point> {
    const origin = options.origin ?? { x: 40, y: 40 };
    const ids = nodes.map(node => node.id);
    const known = new Set(ids);
    const preds = new Map<string, string[]>(ids.map(id => [id, []]));
    for (const edge of edges) {
        if (!known.has(edge.source) || !known.has(edge.target) || edge.source === edge.target) continue;
        if (edge.target === options.first || edge.source === options.last) continue;
        preds.get(edge.target)!.push(edge.source);
    }
    const rank = new Map<string, number>();
    const visiting = new Set<string>();
    const rankOf = (id: string): number => {
        if (rank.has(id)) return rank.get(id)!;
        if (id === options.first) { rank.set(id, 0); return 0; }
        if (visiting.has(id)) return 0; // break cycles deterministically
        visiting.add(id);
        const value = Math.max(options.first && known.has(options.first) ? 1 : 0, ...preds.get(id)!.map(pred => rankOf(pred) + 1));
        visiting.delete(id);
        rank.set(id, value);
        return value;
    };
    ids.forEach(rankOf);
    if (options.last && known.has(options.last)) {
        const maxOther = Math.max(0, ...ids.filter(id => id !== options.last).map(id => rank.get(id)!));
        rank.set(options.last, maxOther + 1);
    }
    const layers = new Map<number, Node<SlateNodeData>[]>();
    for (const node of nodes) {
        const layer = rank.get(node.id)!;
        layers.set(layer, [...(layers.get(layer) ?? []), node]);
    }
    const result: Record<string, Point> = {};
    let x = origin.x;
    for (const layer of [...layers.keys()].sort((a, b) => a - b)) {
        const members = layers.get(layer)!;
        let y = origin.y;
        let width = 0;
        for (const node of members) {
            const size = estimateNodeSize(node);
            result[node.id] = { x, y };
            y += size.height + NODE_GAP_Y;
            width = Math.max(width, size.width);
        }
        x += width + NODE_GAP_X * 2;
    }
    return result;
}

export interface PlaceOptions extends LayoutOptions {
    /** Flow canvases lay out left to right by wire depth when nothing is saved yet. */
    flow?: boolean;
    edges?: readonly Pick<Edge, 'source' | 'target'>[];
}

/**
 * Gives every top-level node without a saved position a non-overlapping fallback spot.
 * Saved positions are never touched, so the board's spatial memory is preserved:
 * - nothing saved yet (fresh port): the whole scope is packed into a wide, screen-shaped layout;
 * - some saved: new nodes are packed onto a shelf below everything already placed.
 */
export function placeUnpositioned(nodes: Node<SlateNodeData>[], saved: ReadonlySet<string>, options: PlaceOptions = {}): void {
    const topLevel = nodes.filter(node => !node.parentId && node.data.kind !== 'folder');
    const pending = topLevel.filter(node => !saved.has(node.id));
    if (pending.length) {
        const placed = topLevel.filter(node => saved.has(node.id));
        let positions: Record<string, Point>;
        if (!placed.length && options.flow) {
            positions = layeredLayout(pending, options.edges ?? [], { first: '__input', last: '__output', origin: options.origin });
        } else if (!placed.length) {
            positions = packLayout(orderedForPacking(pending).map(node => ({ id: node.id, size: estimateNodeSize(node), group: layoutGroupOf(node) })), options);
        } else {
            const bounds = boundsOf(placed)!;
            positions = packLayout(
                orderedForPacking(pending).map(node => ({ id: node.id, size: estimateNodeSize(node), group: layoutGroupOf(node) })),
                { ...options, origin: { x: bounds.minX, y: bounds.maxY + PENDING_SHELF_GAP }, maxRowWidth: Math.max(1600, bounds.maxX - bounds.minX) },
            );
        }
        for (const node of pending) node.position = positions[node.id];
    }
    alignFolderHeaders(nodes);
}

/** Map view folder headers follow the top-left of their folder's nodes instead of a fixed column. */
export function alignFolderHeaders(nodes: Node<SlateNodeData>[]): void {
    for (const header of nodes.filter(node => node.data.kind === 'folder')) {
        const folder = header.data.path ?? '';
        const members = nodes.filter(node => !node.parentId && node.data.kind !== 'folder' && layoutGroupOf(node) === `0:${folder}`);
        const bounds = boundsOf(members);
        if (bounds) header.position = { x: bounds.minX, y: bounds.minY - FOLDER_HEADER_OFFSET };
    }
}

/**
 * Current positions of top-level nodes that are still on a fallback spot. The canvas persists these
 * with the first drag so that, from then on, nothing moves until the user runs Auto arrange again.
 */
export function unsavedTopLevelPositions(nodes: readonly Node<SlateNodeData>[], saved: ReadonlySet<string>): Record<string, Point> {
    const result: Record<string, Point> = {};
    for (const node of nodes) {
        if (node.parentId || node.data.kind === 'folder' || saved.has(node.id)) continue;
        if (!Number.isFinite(node.position.x) || !Number.isFinite(node.position.y)) continue;
        result[node.id] = { x: Math.round(node.position.x), y: Math.round(node.position.y) };
    }
    return result;
}

// ---------------------------------------------------------------------------------------------
// Auto arrange (on demand, elkjs)
// ---------------------------------------------------------------------------------------------

interface ElkNode { id: string; width?: number; height?: number; x?: number; y?: number; layoutOptions?: Record<string, string>; children?: ElkNode[]; edges?: ElkEdge[] }
interface ElkEdge { id: string; sources: string[]; targets: string[] }
export interface ElkLike { layout(graph: ElkNode): Promise<ElkNode> }

let elkInstance: Promise<ElkLike> | null = null;

/** Lazily loads elkjs so the main harness bundle does not carry it. */
export function loadElk(): Promise<ElkLike> {
    elkInstance ??= import('elkjs/lib/elk.bundled.js').then(module => {
        const Elk = (module as unknown as { default: new () => ElkLike }).default;
        return new Elk();
    });
    return elkInstance;
}

const ELK_LAYERED: Record<string, string> = {
    'elk.algorithm': 'layered',
    'elk.direction': 'RIGHT',
    'elk.spacing.nodeNode': String(NODE_GAP_Y),
    'elk.layered.spacing.nodeNodeBetweenLayers': String(NODE_GAP_X * 2),
    'elk.spacing.componentComponent': String(NODE_GAP_X),
    'elk.separateConnectedComponents': 'true',
    'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
    'elk.layered.crossingMinimization.forceNodeModelOrder': 'false',
};

async function elkGroupLayout(
    elk: ElkLike,
    members: readonly Node<SlateNodeData>[],
    edges: readonly Pick<Edge, 'source' | 'target'>[],
    aspect: number,
    constraints: { first?: string; last?: string } = {},
): Promise<{ positions: Record<string, Point>; width: number; height: number }> {
    // Flows keep one component so group input/output layer constraints span disconnected instances.
    const separate = constraints.first || constraints.last ? 'false' : 'true';
    const graph: ElkNode = {
        id: 'root',
        layoutOptions: { ...ELK_LAYERED, 'elk.separateConnectedComponents': separate, 'elk.aspectRatio': String(aspect) },
        children: members.map(node => {
            const size = estimateNodeSize(node);
            const layer = node.id === constraints.first ? 'FIRST_SEPARATE' : node.id === constraints.last ? 'LAST_SEPARATE' : undefined;
            return { id: node.id, width: size.width, height: size.height, ...(layer ? { layoutOptions: { 'elk.layered.layering.layerConstraint': layer } } : {}) };
        }),
        edges: edges.map((edge, index) => ({ id: `e${index}`, sources: [edge.source], targets: [edge.target] })),
    };
    const result = await elk.layout(graph);
    const positions: Record<string, Point> = {};
    let width = 0;
    let height = 0;
    for (const child of result.children ?? []) {
        const x = Math.round(child.x ?? 0);
        const y = Math.round(child.y ?? 0);
        positions[child.id] = { x, y };
        width = Math.max(width, x + (child.width ?? 0));
        height = Math.max(height, y + (child.height ?? 0));
    }
    return { positions, width, height };
}

export interface AutoArrangeRequest {
    nodes: readonly Node<SlateNodeData>[];
    edges: readonly Pick<Edge, 'source' | 'target'>[];
    /** Restrict to these node ids (selection); the rest stay put. */
    onlyIds?: ReadonlySet<string>;
    flow?: boolean;
    aspect?: number;
    elk?: ElkLike;
}

/**
 * Computes new positions for the scope's top-level nodes (or just the selection).
 * Wired groups go through elkjs `layered` (left to right); unwired groups use a screen-shaped grid;
 * groups are shelf-packed. Selection arrangements stay anchored at the selection's top-left.
 */
export async function computeAutoArrange(request: AutoArrangeRequest): Promise<Record<string, Point>> {
    const aspect = request.aspect ?? DEFAULT_ASPECT;
    const candidates = request.nodes.filter(node => !node.parentId && node.data.kind !== 'folder' && node.draggable !== false
        && (!request.onlyIds || request.onlyIds.has(node.id)));
    if (!candidates.length) return {};
    const anchor = request.onlyIds ? (() => { const b = boundsOf(candidates)!; return { x: b.minX, y: b.minY }; })()
        : request.flow ? { x: 40, y: 40 } : DEFAULT_ORIGIN;
    const candidateIds = new Set(candidates.map(node => node.id));
    // Edges between two arranged nodes, with child endpoints (methods in frames) lifted to their frame.
    const parentOf = new Map(request.nodes.filter(node => node.parentId).map(node => [node.id, node.parentId!]));
    const lift = (id: string) => parentOf.get(id) ?? id;
    const internal = request.edges
        .map(edge => ({ source: lift(edge.source), target: lift(edge.target) }))
        .filter(edge => edge.source !== edge.target && candidateIds.has(edge.source) && candidateIds.has(edge.target));
    const elk = request.elk ?? await loadElk();

    if (request.flow) {
        const { positions } = await elkGroupLayout(elk, candidates, internal, aspect, { first: '__input', last: '__output' });
        return offset(positions, anchor);
    }

    const ordered = orderedForPacking(candidates);
    const groups = new Map<string, Node<SlateNodeData>[]>();
    for (const node of ordered) {
        const key = layoutGroupOf(node);
        groups.set(key, [...(groups.get(key) ?? []), node]);
    }
    const laidOut: { positions: Record<string, Point>; width: number; height: number }[] = [];
    for (const members of groups.values()) {
        const ids = new Set(members.map(node => node.id));
        const groupEdges = internal.filter(edge => ids.has(edge.source) && ids.has(edge.target));
        if (groupEdges.length) {
            laidOut.push(await elkGroupLayout(elk, members, groupEdges, aspect));
        } else {
            const sizes = members.map(estimateNodeSize);
            const grid = layoutGrid(sizes, bestGridColumns(sizes, aspect));
            laidOut.push({ positions: Object.fromEntries(members.map((node, i) => [node.id, grid.positions[i]])), width: grid.width, height: grid.height });
        }
    }
    const groupSizes = laidOut.map(group => ({ width: group.width, height: group.height }));
    const totalArea = groupSizes.reduce((sum, size) => sum + (size.width + GROUP_GAP) * (size.height + GROUP_GAP), 0);
    const widest = groupSizes.reduce((max, size) => Math.max(max, size.width), 0);
    const shelves = shelfPack(groupSizes, Math.max(widest, Math.sqrt(totalArea * aspect)));
    const result: Record<string, Point> = {};
    laidOut.forEach((group, index) => {
        for (const [id, point] of Object.entries(group.positions)) {
            result[id] = { x: anchor.x + shelves.positions[index].x + point.x, y: anchor.y + shelves.positions[index].y + point.y };
        }
    });
    return result;
}

function offset(positions: Record<string, Point>, by: Point): Record<string, Point> {
    return Object.fromEntries(Object.entries(positions).map(([id, point]) => [id, { x: by.x + point.x, y: by.y + point.y }]));
}
