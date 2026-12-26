export interface WorkerSlot { id: string; concurrency: number; weight: number; inFlight: number; cooldownUntilMs: number }
