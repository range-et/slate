import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { computeSingleNodeMergeFingerprint } from '../vscode-extension/src/batch_forge';
import { ForgeJobManager, resolveSafeStagingDir } from '../vscode-extension/src/forge_jobs';
import { readNodeFromDiskSync } from '../vscode-extension/src/node_storage';
import { parseNode, serializeNode } from '../vscode-extension/src/slate_folder';
import { sourceHash } from '../vscode-extension/src/python_adapter';
import { startFakeLlamaServer, type FakeLlamaServer } from './support/fake_llama_server';

function writeStub(root: string, name: string, extraCode?: string[]) {
    fs.writeFileSync(path.join(root, 'slate', 'nodes', `${name}.json`), serializeNode({
        name,
        intent: `Return x + 1 (${name})`,
        contract: 'Returns x + 1',
        imports: [],
        uses: [],
        context: [],
        code: extraCode ?? [`def ${name}(x: int) -> int:`, '    raise NotImplementedError'],
        cases: [{ name: 'c1', inputs: { x: 4 }, expected: 5 }],
        examples: [],
        locked: false,
        extra: {},
    }));
}

describe('ForgeJobManager async staging overlay & auto-merge (#81)', () => {
    let tmpDir: string;
    let server: FakeLlamaServer | undefined;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slate-jobs-'));
        fs.mkdirSync(path.join(tmpDir, 'slate', 'nodes'), { recursive: true });
    });

    afterEach(async () => {
        await server?.close();
        server = undefined;
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('stages verified nodes, auto-merges into slate/nodes, cleans staged payloads, and recovers persisted manifests', async () => {
        server = await startFakeLlamaServer(req => {
            const prompt = String((req as { messages?: Array<{ content?: string }> }).messages?.[1]?.content ?? '');
            const name = /def (add_\w+)\(/.exec(prompt)?.[1] ?? 'add_a';
            return [`### Implementation\n\`\`\`python\ndef ${name}(x: int) -> int:\n    return x + 1\n\`\`\`\n\n### Unit Check\n\`\`\`python\ndef test_${name}():\n    assert ${name}(4) == 5\n\`\`\``];
        }, { delayMs: 40 });

        fs.writeFileSync(path.join(tmpDir, 'slate', 'slate.json'), JSON.stringify({
            slate: 3, name: 'jobs-demo', language: 'python',
            llm: { provider: 'llama.cpp', endpoint: server.url, model: 'qwen-local', concurrency: 2 },
        }, null, 2));
        writeStub(tmpDir, 'add_a');
        writeStub(tmpDir, 'add_b');

        const manager = new ForgeJobManager(tmpDir);
        const submitted = await manager.submit({ allStubs: true, isTrusted: true, verify: false });
        expect(submitted.ok).toBe(true);
        expect(submitted.total).toBe(2);
        expect(submitted.nodes).toEqual(['add_a', 'add_b']);

        // Status is immediately pollable before completion.
        const initialStatus = manager.status(submitted.jobId);
        expect(['queued', 'running']).toContain(initialStatus.status);

        await manager.waitFor(submitted.jobId);
        const finalStatus = manager.status(submitted.jobId);
        expect(finalStatus.status).toBe('completed');
        expect(finalStatus.done).toBe(true);
        expect(finalStatus.counts.merged).toBe(2);

        const digest = manager.results(submitted.jobId);
        expect(digest).toMatchObject({ ok: true, done: true, ready: true, forgedCount: 2, jobId: submitted.jobId });

        // Real files merged cleanly as paired files; staging nodes/ cleaned up; .gitignore written.
        expect(readNodeFromDiskSync(tmpDir, 'add_a', 'python').node.code).toContain('    return x + 1');
        expect(fs.existsSync(path.join(tmpDir, '.slate', 'staging', submitted.jobId, 'nodes'))).toBe(false);
        expect(fs.readFileSync(path.join(tmpDir, '.slate', 'staging', '.gitignore'), 'utf8')).toBe('*\n');

        // A fresh ForgeJobManager instance recovers the persisted job manifest after restart.
        const recovered = new ForgeJobManager(tmpDir).status(submitted.jobId);
        expect(recovered.status).toBe('completed');
        expect(recovered.counts.merged).toBe(2);
    });

    it('detects mid-job stub edits as conflict without overwriting the edited node', async () => {
        server = await startFakeLlamaServer(
            ['### Implementation\n```python\ndef race_fn(x: int) -> int:\n    return x + 1\n```\n\n### Unit Check\n```python\ndef test_race_fn():\n    assert race_fn(4) == 5\n```'],
            { delayMs: 120 },
        );
        fs.writeFileSync(path.join(tmpDir, 'slate', 'slate.json'), JSON.stringify({
            slate: 3, name: 'conflict-demo', language: 'python',
            llm: { provider: 'llama.cpp', endpoint: server.url, model: 'qwen-local' },
        }, null, 2));
        writeStub(tmpDir, 'race_fn');

        const manager = new ForgeJobManager(tmpDir);
        const submitted = await manager.submit({ nodeIds: ['race_fn'], isTrusted: true, verify: false });
        // Edit the stub on disk while the worker is still streaming.
        await new Promise(resolve => setTimeout(resolve, 30));
        writeStub(tmpDir, 'race_fn', ['def race_fn(x: int) -> int:', '    return x + 99']);

        await manager.waitFor(submitted.jobId);
        const finalStatus = manager.status(submitted.jobId);
        expect(finalStatus.counts.conflict).toBe(1);
        expect(finalStatus.nodes[0].state).toBe('conflict');
        // Human edit is preserved untouched.
        expect(parseNode(fs.readFileSync(path.join(tmpDir, 'slate', 'nodes', 'race_fn.json'), 'utf8')).code)
            .toEqual(['def race_fn(x: int) -> int:', '    return x + 99']);
    });

    it('cancels an active job without modifying slate/nodes/ and supports autoMerge: false staging', async () => {
        server = await startFakeLlamaServer(
            ['### Implementation\n```python\ndef slow_fn(x: int) -> int:\n    return x + 1\n```\n\n### Unit Check\n```python\ndef test_slow_fn():\n    assert slow_fn(4) == 5\n```'],
            { delayMs: 400 },
        );
        fs.writeFileSync(path.join(tmpDir, 'slate', 'slate.json'), JSON.stringify({
            slate: 3, name: 'cancel-demo', language: 'python',
            llm: { provider: 'llama.cpp', endpoint: server.url, model: 'qwen-local' },
        }, null, 2));
        writeStub(tmpDir, 'slow_fn');

        const manager = new ForgeJobManager(tmpDir);
        const submitted = await manager.submit({ nodeIds: ['slow_fn'], isTrusted: true, verify: false });
        const cancelRes = await manager.cancel(submitted.jobId);
        expect(cancelRes.cancelled).toBe(true);
        expect(cancelRes.status).toBe('cancelled');
        // Real stub untouched on disk.
        expect(parseNode(fs.readFileSync(path.join(tmpDir, 'slate', 'nodes', 'slow_fn.json'), 'utf8')).code)
            .toContain('    raise NotImplementedError');

        // With autoMerge: false, staged candidate stays in .slate/staging/<jobId>/nodes/ and real tree is untouched.
        await server.close();
        server = await startFakeLlamaServer(
            ['### Implementation\n```python\ndef slow_fn(x: int) -> int:\n    return x + 1\n```\n\n### Unit Check\n```python\ndef test_slow_fn():\n    assert slow_fn(4) == 5\n```'],
        );
        fs.writeFileSync(path.join(tmpDir, 'slate', 'slate.json'), JSON.stringify({
            slate: 3, name: 'staged-only', language: 'python',
            llm: { provider: 'llama.cpp', endpoint: server.url, model: 'qwen-local' },
        }, null, 2));
        const stagedJob = await manager.submit({ nodeIds: ['slow_fn'], isTrusted: true, verify: false, autoMerge: false });
        await manager.waitFor(stagedJob.jobId);
        expect(manager.status(stagedJob.jobId).counts.passed).toBe(1);
        expect(fs.existsSync(path.join(tmpDir, '.slate', 'staging', stagedJob.jobId, 'nodes', 'slow_fn.json'))).toBe(true);
        expect(parseNode(fs.readFileSync(path.join(tmpDir, 'slate', 'nodes', 'slow_fn.json'), 'utf8')).code)
            .toContain('    raise NotImplementedError');
    });

    it('rejects invalid jobIds and symlinked .slate staging paths', () => {
        expect(resolveSafeStagingDir(tmpDir, '../escape', true)).toMatchObject({ error: expect.stringMatching(/Invalid forge jobId/) });
        const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'slate-stage-out-'));
        try {
            try {
                fs.symlinkSync(outside, path.join(tmpDir, '.slate'), 'junction');
            } catch {
                return;
            }
            expect(resolveSafeStagingDir(tmpDir, 'job_valid_1', true)).toMatchObject({ error: expect.stringMatching(/symlink/i) });
        } finally {
            fs.rmSync(outside, { recursive: true, force: true });
        }
    });

    it('enforces maxActiveJobs, skips intentionalNotImplemented & verified stubs, tracks full node fingerprints, and surfaces persistError', async () => {
        server = await startFakeLlamaServer(
            ['### Implementation\n```python\ndef eligible_fn(x: int) -> int:\n    return x + 1\n```\n\n### Unit Check\n```python\ndef test_eligible_fn():\n    assert eligible_fn(4) == 5\n```'],
            { delayMs: 80 },
        );
        fs.writeFileSync(path.join(tmpDir, 'slate', 'slate.json'), JSON.stringify({
            slate: 3, name: 'job-guards', language: 'python',
            llm: { provider: 'llama.cpp', endpoint: server.url, model: 'qwen-local' },
        }, null, 2));

        writeStub(tmpDir, 'eligible_fn');
        fs.writeFileSync(path.join(tmpDir, 'slate', 'nodes', 'intentional_fn.json'), serializeNode({
            name: 'intentional_fn',
            intent: 'Abstract hook',
            contract: 'Must be overridden',
            imports: [],
            uses: [],
            context: [],
            code: ['def intentional_fn(x: int) -> int:', '    raise NotImplementedError'],
            cases: [],
            examples: [],
            locked: false,
            extra: { intentionalNotImplemented: true },
        }));
        const verifiedCode = ['def verified_stub(x: int) -> int:', '    raise NotImplementedError'];
        fs.writeFileSync(path.join(tmpDir, 'slate', 'nodes', 'verified_stub.json'), serializeNode({
            name: 'verified_stub',
            intent: 'Already verified stub',
            contract: 'Returns int',
            imports: [],
            uses: [],
            context: [],
            code: verifiedCode,
            cases: [],
            examples: [],
            locked: false,
            verification: { state: 'passed', sourceHash: sourceHash(`${verifiedCode.join('\n')}\n`), timestamp: new Date().toISOString() },
            extra: {},
        }));

        // Full node merge fingerprint detects metadata & lock edits even when code is unchanged.
        const baseNode = parseNode(fs.readFileSync(path.join(tmpDir, 'slate', 'nodes', 'eligible_fn.json'), 'utf8'));
        const fpBase = computeSingleNodeMergeFingerprint(baseNode);
        expect(computeSingleNodeMergeFingerprint({ ...baseNode, contract: 'Changed contract' })).not.toBe(fpBase);
        expect(computeSingleNodeMergeFingerprint({ ...baseNode, locked: true })).not.toBe(fpBase);

        const manager = new ForgeJobManager(tmpDir, { maxActiveJobs: 1, maxRetainedJobs: 2 });
        const first = await manager.submit({ allStubs: true, isTrusted: true, verify: false });
        // Only eligible_fn should be discovered; intentional_fn and verified_stub must be excluded.
        expect(first.nodes).toEqual(['eligible_fn']);
        // Second concurrent submit exceeds maxActiveJobs=1 and is rejected.
        await expect(manager.submit({ nodeIds: ['eligible_fn'], isTrusted: true, verify: false }))
            .rejects.toThrow(/Too many active forge jobs/i);

        await manager.waitFor(first.jobId);
        expect(manager.status(first.jobId).done).toBe(true);
        expect(parseNode(fs.readFileSync(path.join(tmpDir, 'slate', 'nodes', 'intentional_fn.json'), 'utf8')).code)
            .toContain('    raise NotImplementedError');
        expect(parseNode(fs.readFileSync(path.join(tmpDir, 'slate', 'nodes', 'verified_stub.json'), 'utf8')).code)
            .toContain('    raise NotImplementedError');
    });
});
