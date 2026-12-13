import React, { useEffect, useRef } from 'react';

import { formatTokenCount, formatUsd } from '../../vscode-extension/src/generated/usage_core';
import type { UsageBreakdownRow, UsageSummary, UsageTotals } from './types';

/**
 * Token usage counter (#84): a topbar chip with the session total and a panel with the
 * per-project ledger (`.slate/usage/ledger.jsonl`). Number formatting is Slate-forged
 * (slate/nodes/usage/formatTokenCount.json, formatUsd.json).
 */

export function UsageChip({ summary, onOpen }: { summary: UsageSummary | null; onOpen(): void }) {
    const session = summary?.session.totalTokens ?? 0;
    const label = `${formatTokenCount(session)} tok`;
    return <button
        type="button"
        className={`harness-usage-chip${summary?.error ? ' has-error' : ''}`}
        data-testid="usage-chip"
        aria-label={`${label} \u2014 Token usage this session: ${session} tokens. Open usage details`}
        title={summary ? `Session ${session} tokens \u00b7 today ${summary.today.totalTokens} \u00b7 all time ${summary.allTime.totalTokens}` : 'Token usage'}
        onClick={onOpen}
    >
        <span aria-hidden="true">{'\u25d4'}</span> {label}
    </button>;
}

function TotalsCard({ title, totals, testId }: { title: string; totals: UsageTotals; testId: string }) {
    return <section className="atomos-stat usage-panel__card" data-testid={testId} aria-label={`${title} usage`}>
        <h3 className="atomos-stat__eyebrow">{title}</h3>
        <strong className="atomos-stat__value">{formatTokenCount(totals.totalTokens)}</strong>
        <dl>
            <dt>Requests</dt><dd>{totals.requests}</dd>
            <dt>Prompt / completion</dt><dd>{formatTokenCount(totals.promptTokens)} / {formatTokenCount(totals.completionTokens)}</dd>
            <dt>Cost</dt><dd>{formatUsd(totals.cost)}</dd>
            <dt>Wasted on failures</dt><dd>{formatTokenCount(totals.wastedTokens)}</dd>
        </dl>
    </section>;
}

function Breakdown({ title, rows, testId }: { title: string; rows: UsageBreakdownRow[]; testId: string }) {
    if (!rows.length) return null;
    return <section className="usage-panel__breakdown" data-testid={testId}>
        <h3>{title}</h3>
        <table>
            <thead><tr><th scope="col">Name</th><th scope="col">Requests</th><th scope="col">Tokens</th><th scope="col">Cost</th></tr></thead>
            <tbody>{rows.map(row => <tr key={row.key}>
                <th scope="row" title={row.key}>{row.key}</th>
                <td>{row.requests}</td>
                <td>{formatTokenCount(row.totalTokens)}</td>
                <td>{formatUsd(row.cost)}</td>
            </tr>)}</tbody>
        </table>
    </section>;
}

export function UsagePanel({ summary, onRefresh, onClose }: { summary: UsageSummary | null; onRefresh(): void; onClose(): void }) {
    const dialogRef = useRef<HTMLDivElement | null>(null);
    const closeRef = useRef<HTMLButtonElement>(null);
    useEffect(() => {
        const previousActive = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        (closeRef.current ?? dialogRef.current)?.focus();
        return () => {
            const fallback = document.querySelector<HTMLElement>('[data-testid="usage-chip"]');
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
    const empty = !summary || summary.allTime.requests === 0 && summary.session.requests === 0;
    return <div className="llama-modal-backdrop" data-testid="usage-panel-backdrop" onClick={onClose}>
        <div ref={dialogRef} tabIndex={-1} className="llama-modal usage-panel" role="dialog" aria-modal="true" aria-labelledby="usage-panel-title" data-testid="usage-panel" onClick={event => event.stopPropagation()}>
            <h2 id="usage-panel-title">Token usage</h2>
            <p className="usage-panel__note">
                Tokens Slate sent to Tier-2 models (forge, generate, revisions, describe) for this project. Your frontier model&rsquo;s own usage is not visible to Slate.
            </p>
            {summary?.error && <p className="usage-panel__error" role="alert">{summary.error}</p>}
            {empty ? <p className="usage-panel__empty" data-testid="usage-empty">No LLM requests recorded yet. Forge or generate a node to start counting.</p> : <>
                <div className="monad-matrix usage-panel__cards">
                    <TotalsCard title="Session" totals={summary!.session} testId="usage-session" />
                    <TotalsCard title="Today" totals={summary!.today} testId="usage-today" />
                    <TotalsCard title="All time" totals={summary!.allTime} testId="usage-all-time" />
                </div>
                <Breakdown title="By model" rows={summary!.byModel} testId="usage-by-model" />
                <Breakdown title="By operation" rows={summary!.byOperation} testId="usage-by-operation" />
                <Breakdown title="Top nodes" rows={summary!.byNode} testId="usage-by-node" />
                {(summary!.allTime.estimatedRequests > 0 || summary!.skippedLines > 0) && <p className="usage-panel__note">
                    {summary!.allTime.estimatedRequests > 0 && `${summary!.allTime.estimatedRequests} request(s) estimated from characters because the server reported no usage. `}
                    {summary!.skippedLines > 0 && `${summary!.skippedLines} unreadable ledger line(s) skipped.`}
                </p>}
            </>}
            <div className="llama-modal__actions">
                <button type="button" className="secondary" onClick={onRefresh}>Refresh</button>
                <button type="button" ref={closeRef} onClick={onClose}>Close</button>
            </div>
        </div>
    </div>;
}
