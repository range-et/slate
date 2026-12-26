export function selectNextWorker(workers: WorkerSlot[], nowMs: number, excludeIds: string[]): string | null {
    if (workers.length === 0) return null;

    const eligible = workers.filter(w => 
        !excludeIds.includes(w.id) &&
        w.concurrency >= 1 &&
        w.inFlight < w.concurrency &&
        w.cooldownUntilMs <= nowMs
    );

    if (eligible.length === 0) return null;

    const scored = eligible.map(w => ({
        id: w.id,
        score: w.inFlight / (w.concurrency * Math.max(1, w.weight)),
        inFlight: w.inFlight,
        weight: Math.max(1, w.weight)
    }));

    scored.sort((a, b) => {
        if (a.score !== b.score) return a.score - b.score;
        if (a.inFlight !== b.inFlight) return a.inFlight - b.inFlight;
        if (a.weight !== b.weight) return b.weight - a.weight;
        return a.id.localeCompare(b.id);
    });

    return scored[0].id;
}
