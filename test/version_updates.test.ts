import * as fs from 'fs/promises';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import {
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

    it('keeps repo slate-version.json aligned with SLATE_TOOL_VERSION and mentions slate_check_updates in instructions', async () => {
        const raw = await fs.readFile(path.resolve(__dirname, '..', 'slate-version.json'), 'utf8');
        const manifest = JSON.parse(raw);
        expect(manifest.slateToolVersion).toBe(SLATE_TOOL_VERSION);
        expect(manifest.schemaVersion).toBe(3);
        expect(SLATE_MCP_INSTRUCTIONS).toContain('slate_check_updates');
    });

    it('reports up_to_date, update_available, project_mismatch, offline, and blocks non-HTTPS non-localhost URLs', async () => {
        const wsCurrent = await makeProject(SLATE_TOOL_VERSION);
        const wsOld = await makeProject('0.1.0');

        const urlSame = await startManifestServer({ slateToolVersion: SLATE_TOOL_VERSION, schemaVersion: 3 });
        const urlNewer = await startManifestServer({ slateToolVersion: '0.9.0', schemaVersion: 3 });

        const srvCurrent = new SlateMcpServer(wsCurrent);
        const srvOld = new SlateMcpServer(wsOld);
        try {
            // up_to_date
            const up = await srvCurrent.callTool('slate_check_updates', { manifestUrl: urlSame });
            expect(up.isError, up.content[0].text).toBe(false);
            const upJson = JSON.parse(up.content[0].text);
            expect(upJson.status).toBe('up_to_date');
            expect(upJson.askUserToUpdate).toBe(false);

            // update_available
            const newer = await srvCurrent.callTool('slate_check_updates', { manifestUrl: urlNewer });
            expect(newer.isError, newer.content[0].text).toBe(false);
            const newerJson = JSON.parse(newer.content[0].text);
            expect(newerJson.status).toBe('update_available');
            expect(newerJson.askUserToUpdate).toBe(true);
            expect(newerJson.remoteVersion).toBe('0.9.0');

            // project_mismatch
            const mismatch = await srvOld.callTool('slate_check_updates', { manifestUrl: urlSame });
            expect(mismatch.isError, mismatch.content[0].text).toBe(false);
            const mismatchJson = JSON.parse(mismatch.content[0].text);
            expect(mismatchJson.status).toBe('project_mismatch');
            expect(mismatchJson.askUserToUpdate).toBe(true);

            // offline (skipRemote)
            const offline = await srvCurrent.callTool('slate_check_updates', { skipRemote: true });
            expect(offline.isError, offline.content[0].text).toBe(false);
            const offlineJson = JSON.parse(offline.content[0].text);
            expect(offlineJson.status).toBe('offline');
            expect(offlineJson.askUserToUpdate).toBe(false);

            // SSRF guard: reject non-HTTPS non-localhost URL
            const ssrf = await srvCurrent.callTool('slate_check_updates', { manifestUrl: 'http://169.254.169.254/latest/meta-data' });
            expect(ssrf.isError).toBe(true);
            expect(ssrf.content[0].text).toMatch(/non-HTTPS/i);
        } finally {
            srvCurrent.close();
            srvOld.close();
        }
    });
});
