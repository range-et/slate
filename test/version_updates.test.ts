import * as fs from 'fs/promises';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    SLATE_MASTER_VERSION_URL,
    SLATE_MCP_INSTRUCTIONS,
    SLATE_TOOL_VERSION,
    SlateMcpServer,
} from '../vscode-extension/src/mcp/slate_mcp_server';
import { parseConfig, serializeConfig } from '../vscode-extension/src/slate_model';

const tempDirs: string[] = [];
const servers: http.Server[] = [];

async function makeProject(slateToolVersion?: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'slate-ver-'));
    tempDirs.push(dir);
    await fs.mkdir(path.join(dir, 'slate'), { recursive: true });
    await fs.writeFile(
        path.join(dir, 'slate', 'slate.json'),
        JSON.stringify({
            slate: 3,
            name: 'ver_test',
            language: 'python',
            ...(slateToolVersion ? { slateToolVersion } : {}),
        }, null, 2),
        'utf8',
    );
    return dir;
}

async function startManifestServer(payload: Record<string, unknown>): Promise<string> {
    return new Promise((resolve, reject) => {
        const srv = http.createServer((_req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(payload));
        });
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            servers.push(srv);
            const addr = srv.address();
            const port = typeof addr === 'object' && addr ? addr.port : 0;
            resolve(`http://127.0.0.1:${port}/version.json`);
        });
    });
}

afterEach(async () => {
    while (servers.length > 0) {
        const srv = servers.pop()!;
        await new Promise<void>(r => srv.close(() => r()));
    }
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()!;
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
});

describe('Slate Master Version Manifest & slate_check_updates', () => {
    it('round-trips slateToolVersion in slate.json and rejects invalid values', () => {
        const cfg = parseConfig(JSON.stringify({
            slate: 3,
            name: 'demo',
            language: 'python',
            slateToolVersion: '0.2.0',
        }));
        expect(cfg.slateToolVersion).toBe('0.2.0');
        expect(JSON.parse(serializeConfig(cfg)).slateToolVersion).toBe('0.2.0');

        expect(() => parseConfig(JSON.stringify({
            slate: 3,
            name: 'demo',
            language: 'python',
            slateToolVersion: '   ',
        }))).toThrow(/slateToolVersion/i);
    });

    it('keeps repo version manifests, extension metadata, and MCP serverInfo aligned with SLATE_TOOL_VERSION', async () => {
        const repoRoot = path.resolve(__dirname, '..');
        const [manifestRaw, selfhostRaw, extPkgRaw, extLockRaw] = await Promise.all([
            fs.readFile(path.join(repoRoot, 'slate-version.json'), 'utf8'),
            fs.readFile(path.join(repoRoot, 'slate', 'slate.json'), 'utf8'),
            fs.readFile(path.join(repoRoot, 'vscode-extension', 'package.json'), 'utf8'),
            fs.readFile(path.join(repoRoot, 'vscode-extension', 'package-lock.json'), 'utf8'),
        ]);
        const manifest = JSON.parse(manifestRaw);
        const selfhost = JSON.parse(selfhostRaw);
        const extPkg = JSON.parse(extPkgRaw);
        const extLock = JSON.parse(extLockRaw);

        expect(manifest.slateToolVersion).toBe(SLATE_TOOL_VERSION);
        expect(manifest.schemaVersion).toBe(3);
        expect(selfhost.slateToolVersion).toBe(SLATE_TOOL_VERSION);
        expect(extPkg.version).toBe(SLATE_TOOL_VERSION);
        expect(extLock.version).toBe(SLATE_TOOL_VERSION);
        expect(extLock.packages?.['']?.version).toBe(SLATE_TOOL_VERSION);
        expect(SLATE_MCP_INSTRUCTIONS).toContain('slate_check_updates');

        const wsCurrent = await makeProject(SLATE_TOOL_VERSION);
        const srv = new SlateMcpServer(wsCurrent, undefined, { isTrusted: false });
        try {
            const init = await srv.handleRequest({
                jsonrpc: '2.0',
                id: 1,
                method: 'initialize',
                params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'ver-check', version: '1.0' } },
            });
            expect(init).toMatchObject({
                result: { serverInfo: { name: 'slate-frontier-architect', version: SLATE_TOOL_VERSION } },
            });
        } finally {
            srv.close();
        }
    });

    it('reports up_to_date, update_available, project_mismatch, offline, untrusted skip, and enforces 64KB byte cap', async () => {
        const wsCurrent = await makeProject(SLATE_TOOL_VERSION);
        const wsOld = await makeProject('0.1.0');

        const urlSame = await startManifestServer({ slateToolVersion: SLATE_TOOL_VERSION, schemaVersion: 3 });
        const urlNewer = await startManifestServer({ slateToolVersion: '0.9.0', schemaVersion: 3 });
        const urlHuge = await startManifestServer({ slateToolVersion: '0.9.0', padding: 'x'.repeat(80_000) });

        const srvSame = new SlateMcpServer(wsCurrent, undefined, { isTrusted: true, versionManifestUrl: urlSame });
        const srvNewer = new SlateMcpServer(wsCurrent, undefined, { isTrusted: true, versionManifestUrl: urlNewer });
        const srvOld = new SlateMcpServer(wsOld, undefined, { isTrusted: true, versionManifestUrl: urlSame });
        const srvUntrusted = new SlateMcpServer(wsCurrent, undefined, { isTrusted: false, versionManifestUrl: urlNewer });
        const srvHuge = new SlateMcpServer(wsCurrent, undefined, { isTrusted: true, versionManifestUrl: urlHuge });
        try {
            // up_to_date
            const up = await srvSame.callTool('slate_check_updates', {});
            expect(up.isError, up.content[0].text).toBe(false);
            const upJson = JSON.parse(up.content[0].text);
            expect(upJson.status).toBe('up_to_date');
            expect(upJson.askUserToUpdate).toBe(false);

            // update_available
            const newer = await srvNewer.callTool('slate_check_updates', {});
            expect(newer.isError, newer.content[0].text).toBe(false);
            const newerJson = JSON.parse(newer.content[0].text);
            expect(newerJson.status).toBe('update_available');
            expect(newerJson.askUserToUpdate).toBe(true);
            expect(newerJson.remoteVersion).toBe('0.9.0');

            // project_mismatch
            const mismatch = await srvOld.callTool('slate_check_updates', {});
            expect(mismatch.isError, mismatch.content[0].text).toBe(false);
            const mismatchJson = JSON.parse(mismatch.content[0].text);
            expect(mismatchJson.status).toBe('project_mismatch');
            expect(mismatchJson.askUserToUpdate).toBe(true);

            // offline (skipRemote)
            const offline = await srvSame.callTool('slate_check_updates', { skipRemote: true });
            expect(offline.isError, offline.content[0].text).toBe(false);
            const offlineJson = JSON.parse(offline.content[0].text);
            expect(offlineJson.status).toBe('offline');
            expect(offlineJson.askUserToUpdate).toBe(false);

            // untrusted workspace still skips custom versionManifestUrl and surfaces actionable hint (F-012)
            const untrusted = await srvUntrusted.callTool('slate_check_updates', {});
            expect(untrusted.isError, untrusted.content[0].text).toBe(false);
            const untrustedJson = JSON.parse(untrusted.content[0].text);
            expect(untrustedJson.status).toBe('offline');
            expect(untrustedJson.fetchError).toMatch(/untrusted/i);
            expect(untrustedJson.fetchError).toMatch(/--trust-workspace/i);

            // oversized manifest body (>64KB) rejected cleanly (Greptile P2 Security)
            const huge = await srvHuge.callTool('slate_check_updates', {});
            expect(huge.isError, huge.content[0].text).toBe(false);
            const hugeJson = JSON.parse(huge.content[0].text);
            expect(hugeJson.status).toBe('offline');
            expect(hugeJson.fetchError).toMatch(/byte cap/i);
        } finally {
            srvSame.close();
            srvNewer.close();
            srvOld.close();
            srvUntrusted.close();
            srvHuge.close();
        }
    });

    it('rejects invalid SemVer manifests and handles HTTP 500, timeout, and failed fetch with project mismatch', async () => {
        const wsCurrent = await makeProject(SLATE_TOOL_VERSION);
        const wsOld = await makeProject('0.1.0');

        const urlInvalid = await startManifestServer({ slateToolVersion: 'latest', schemaVersion: 3 });
        const url500 = await new Promise<string>((resolve, reject) => {
            const srv = http.createServer((_req, res) => {
                res.writeHead(500, { 'Content-Type': 'text/plain' });
                res.end('Internal Server Error');
            });
            srv.on('error', reject);
            srv.listen(0, '127.0.0.1', () => {
                servers.push(srv);
                const addr = srv.address();
                resolve(`http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/version.json`);
            });
        });
        const urlSlow = await new Promise<string>((resolve, reject) => {
            const srv = http.createServer((_req, res) => {
                const t = setTimeout(() => {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ slateToolVersion: SLATE_TOOL_VERSION }));
                }, 400);
                t.unref();
            });
            srv.on('error', reject);
            srv.listen(0, '127.0.0.1', () => {
                servers.push(srv);
                const addr = srv.address();
                resolve(`http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/version.json`);
            });
        });

        const srvInvalid = new SlateMcpServer(wsCurrent, undefined, { isTrusted: true, versionManifestUrl: urlInvalid });
        const srv500 = new SlateMcpServer(wsCurrent, undefined, { isTrusted: true, versionManifestUrl: url500 });
        const srv500Old = new SlateMcpServer(wsOld, undefined, { isTrusted: true, versionManifestUrl: url500 });
        const srvSlow = new SlateMcpServer(wsCurrent, undefined, { isTrusted: true, versionManifestUrl: urlSlow });
        try {
            // Invalid SemVer ("latest") must NOT look up_to_date
            const inv = JSON.parse((await srvInvalid.callTool('slate_check_updates', {})).content[0].text);
            expect(inv.status).toBe('offline');
            expect(inv.fetchError).toMatch(/SemVer/i);

            // HTTP 500 falls back to offline
            const err500 = JSON.parse((await srv500.callTool('slate_check_updates', {})).content[0].text);
            expect(err500.status).toBe('offline');
            expect(err500.fetchError).toBe('HTTP 500');

            // HTTP 500 with mismatched project pin still flags project_mismatch
            const err500Old = JSON.parse((await srv500Old.callTool('slate_check_updates', {})).content[0].text);
            expect(err500Old.status).toBe('project_mismatch');
            expect(err500Old.askUserToUpdate).toBe(true);
            expect(err500Old.fetchError).toBe('HTTP 500');

            // Request timeout falls back to offline cleanly
            const slow = JSON.parse((await srvSlow.callTool('slate_check_updates', { timeoutMs: 50 })).content[0].text);
            expect(slow.status).toBe('offline');
            expect(slow.fetchError).toBeTruthy();
        } finally {
            srvInvalid.close();
            srv500.close();
            srv500Old.close();
            srvSlow.close();
        }
    });

    it('validates SemVer 2.0.0 boundaries (+build, leading zeros, empty prerelease) and fractional schemaVersion via Zod', async () => {
        const wsCurrent = await makeProject(SLATE_TOOL_VERSION);

        const urlBuildMeta = await startManifestServer({
            slateToolVersion: '0.9.0+build.1',
            schemaVersion: 3,
            releaseUrl: 'https://github.com/range-et/slate/releases/tag/v0.9.0',
        });
        const urlFractionalSchema = await startManifestServer({
            slateToolVersion: SLATE_TOOL_VERSION,
            schemaVersion: 3.5,
            releaseUrl: 'http://insecure.example.com/releases',
        });
        const urlLeadingZero = await startManifestServer({ slateToolVersion: '00.2.0', schemaVersion: 3 });
        const urlBadPre = await startManifestServer({ slateToolVersion: '0.2.0-..', schemaVersion: 3 });
        const urlMalformedRel = await startManifestServer({
            slateToolVersion: SLATE_TOOL_VERSION,
            schemaVersion: 3,
            releaseUrl: 'not-a-url',
        });

        const srvBuildMeta = new SlateMcpServer(wsCurrent, undefined, { isTrusted: true, versionManifestUrl: urlBuildMeta });
        const srvFrac = new SlateMcpServer(wsCurrent, undefined, { isTrusted: true, versionManifestUrl: urlFractionalSchema });
        const srvLeadingZero = new SlateMcpServer(wsCurrent, undefined, { isTrusted: true, versionManifestUrl: urlLeadingZero });
        const srvBadPre = new SlateMcpServer(wsCurrent, undefined, { isTrusted: true, versionManifestUrl: urlBadPre });
        const srvMalformedRel = new SlateMcpServer(wsCurrent, undefined, { isTrusted: true, versionManifestUrl: urlMalformedRel });
        try {
            // Valid SemVer 2.0.0 with +build.1 metadata -> update_available, integer schemaVersion & HTTPS releaseUrl preserved
            const bm = JSON.parse((await srvBuildMeta.callTool('slate_check_updates', {})).content[0].text);
            expect(bm.status).toBe('update_available');
            expect(bm.remoteVersion).toBe('0.9.0+build.1');
            expect(bm.remoteSchemaVersion).toBe(3);
            expect(bm.releaseUrl).toBe('https://github.com/range-et/slate/releases/tag/v0.9.0');

            // Fractional schemaVersion -> null; non-HTTPS releaseUrl -> keeps default releaseUrl
            const frac = JSON.parse((await srvFrac.callTool('slate_check_updates', {})).content[0].text);
            expect(frac.status).toBe('up_to_date');
            expect(frac.remoteSchemaVersion).toBeNull();
            expect(frac.releaseUrl).toBe('https://github.com/range-et/slate/releases');

            // Malformed releaseUrl -> keeps default releaseUrl
            const malRel = JSON.parse((await srvMalformedRel.callTool('slate_check_updates', {})).content[0].text);
            expect(malRel.status).toBe('up_to_date');
            expect(malRel.releaseUrl).toBe('https://github.com/range-et/slate/releases');

            // Invalid SemVer boundaries (leading zero & empty prerelease) -> rejected as offline
            const lz = JSON.parse((await srvLeadingZero.callTool('slate_check_updates', {})).content[0].text);
            expect(lz.status).toBe('offline');
            expect(lz.fetchError).toMatch(/SemVer/i);

            const bp = JSON.parse((await srvBadPre.callTool('slate_check_updates', {})).content[0].text);
            expect(bp.status).toBe('offline');
            expect(bp.fetchError).toMatch(/SemVer/i);
        } finally {
            srvBuildMeta.close();
            srvFrac.close();
            srvLeadingZero.close();
            srvBadPre.close();
            srvMalformedRel.close();
        }
    });

    it('allows read-only fetch of the hardcoded official GitHub Pages manifest in untrusted workspaces (F-012)', async () => {
        const wsCurrent = await makeProject(SLATE_TOOL_VERSION);
        const srvUntrustedOfficial = new SlateMcpServer(wsCurrent, undefined, { isTrusted: false });
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
            new Response(
                JSON.stringify({
                    slateToolVersion: SLATE_TOOL_VERSION,
                    schemaVersion: 3,
                    releaseUrl: 'https://github.com/range-et/slate/releases',
                }),
                { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        );
        try {
            const res = await srvUntrustedOfficial.callTool('slate_check_updates', {});
            expect(res.isError, res.content[0].text).toBe(false);
            const parsed = JSON.parse(res.content[0].text);
            expect(parsed.status).toBe('up_to_date');
            expect(parsed.remoteVersion).toBe(SLATE_TOOL_VERSION);
            expect(fetchSpy).toHaveBeenCalledTimes(1);
            const [calledUrl, calledInit] = fetchSpy.mock.calls[0];
            expect(calledUrl).toBe(SLATE_MASTER_VERSION_URL);
            expect(calledInit?.method).toBe('GET');
            expect(calledInit?.redirect).toBe('error');
            expect(calledInit?.headers).toEqual({ Accept: 'application/json' });
        } finally {
            fetchSpy.mockRestore();
            srvUntrustedOfficial.close();
        }
    });
});
