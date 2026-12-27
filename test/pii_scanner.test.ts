import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import { afterEach, describe, expect, it } from 'vitest';

import {
    isAllowlistedEmail,
    isAllowlistedLocalPath,
    isCardBrandPrefix,
    passesLuhnCheck,
    redactPiiMatch,
    scanLineForContactPii,
    scanLineForFinancialPii,
    scanLineForLocalPaths,
    scanLineForSecrets,
} from '../vscode-extension/src/generated/pii_core';
import {
    formatPiiReportText,
    isPathIgnoredByPiiRules,
    loadPiiIgnoreRules,
    PII_IGNORE_FILENAME,
    scanLineForAllPii,
    scanPngMetadataForPii,
    scanWorkspaceForPii,
} from '../vscode-extension/src/pii_scanner';
import { runSlateCheckPiiCli } from '../vscode-extension/src/cli/slate_check_pii';

const REPO_ROOT = path.resolve(__dirname, '..');
const tempDirs: string[] = [];

function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slate-pii-test-'));
    tempDirs.push(dir);
    return dir;
}

function makePngChunk(type: string, data: Buffer): Buffer {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4);
    return Buffer.concat([len, typeBuf, data, crc]);
}

function makeSyntheticPng(chunks: Buffer[]): Buffer {
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const ihdr = makePngChunk('IHDR', Buffer.alloc(13));
    const iend = makePngChunk('IEND', Buffer.alloc(0));
    return Buffer.concat([sig, ihdr, ...chunks, iend]);
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()!;
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

describe('Slate PII & Secret Scanner (pii_core + workspace CLI)', () => {
    it('validates Luhn checksums and rejects invalid, trivial, or non-digit card strings', () => {
        const validVisa = ['4111', '1111', '1111', '1111'].join('-');
        const invalidVisa = ['4111', '1111', '1111', '1112'].join('');
        expect(passesLuhnCheck(validVisa)).toBe(true);
        expect(passesLuhnCheck(invalidVisa)).toBe(false);
        expect(passesLuhnCheck('0'.repeat(16))).toBe(false);
        expect(passesLuhnCheck('411111111111')).toBe(false);
        expect(passesLuhnCheck('4111-1111-1111-111a')).toBe(false);
    });

    it('redacts sensitive matches deterministically without echoing raw values', () => {
        const privHeader = ['-----BEGIN', 'RSA', 'PRIVATE KEY-----'].join(' ');
        const sampleEmail = ['alice', 'acme-corp.org'].join('@');
        const sampleSsn = ['123', '45', '6789'].join('-');
        expect(redactPiiMatch(privHeader, 'private_key')).toBe('[REDACTED_PRIVATE_KEY]');
        expect(redactPiiMatch('123456', 'ssn')).toBe('***');
        expect(redactPiiMatch(sampleEmail, 'email')).toBe('a***@ac***');
        expect(redactPiiMatch(['a', 'b', 'acme.org'].join('@'), 'email')).toBe('a***@ac***');
        expect(redactPiiMatch(sampleSsn, 'ssn')).toBe('123***89');
        expect(redactPiiMatch(sampleEmail, 'email')).not.toContain('acme-corp');
    });

    it('allowlists RFC 2606 example/noreply emails and generic placeholder home paths', () => {
        expect(isAllowlistedEmail('name@example.com')).toBe(true);
        expect(isAllowlistedEmail('pass@api.example.com')).toBe(true);
        expect(isAllowlistedEmail('12345+bot@users.noreply.github.com')).toBe(true);
        expect(isAllowlistedEmail('amp@ampcode.com')).toBe(true);
        expect(isAllowlistedEmail(['alice', 'acme-corp.org'].join('@'))).toBe(false);

        expect(isAllowlistedLocalPath('C:\\Users\\dev\\my repo')).toBe(true);
        expect(isAllowlistedLocalPath('C:\\\\Users\\\\dev\\\\my repo')).toBe(true);
        expect(isAllowlistedLocalPath('/home/runner/work/slate')).toBe(true);
        expect(isAllowlistedLocalPath(['C:', 'Users', 'jdoe', 'Desktop'].join('\\'))).toBe(false);
        expect(isAllowlistedLocalPath(['C:', 'Users', 'jdoe', 'Desktop'].join('\\\\'))).toBe(false);
        expect(isAllowlistedLocalPath(['', 'home', 'jsmith', 'repo'].join('/'))).toBe(false);
    });

    it('detects emails, phones, SSNs, Luhn cards, local paths, and secrets while respecting boundaries and inline ignore', () => {
        const personalEmail = ['alice', 'acme-corp.org'].join('@');
        const realPhone = ['+1', '415', '890', '0123'].join('-');
        const fictionalPhone = ['+1', '415', '555', '0199'].join('-');
        const ssn = ['123', '45', '6789'].join('-');
        const visaCard = ['4111', '1111', '1111', '1111'].join('-');
        const amex34 = ['3400', '000000', '00009'].join('');
        const amex37 = ['3782', '822463', '10005'].join('');
        const disc65 = ['6500', '0000', '0000', '0002'].join('');
        const mc2720 = ['2720', '9999', '9999', '9996'].join('');
        const winPath = ['C:', 'Users', 'jdoe', 'repo'].join('\\');
        const unixPath = ['', 'Users', 'jdoe', 'repo'].join('/');
        const fileUriPath = 'file://' + ['', 'home', 'jsmith', 'app'].join('/');
        const lowerUnixPath = 'PATH=:' + ['', 'users', 'jdoe', 'bin'].join('/');
        const privKey = ['-----BEGIN', 'OPENSSH', 'PRIVATE KEY-----'].join(' ');
        const pgpKey = ['-----BEGIN', 'PGP', 'PRIVATE KEY BLOCK-----'].join(' ');
        const ghpToken = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2';
        const ghoToken = 'gho_' + 'a1B2c3D4e5F6g7H8i9J0k1L2';
        const stripeToken = 'sk_live_' + 'a1B2c3D4e5F6g7H8i9J0k1L2';
        const awsSts = 'ASIA' + 'IOSFODNN7EXAMPLE';
        const orToken = 'sk-or-v1-' + '9'.repeat(24);
        const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'].join('.');

        expect(scanLineForContactPii(`contact: ${personalEmail} ${realPhone}`, 2).map(f => f.rule))
            .toEqual(['email', 'phone']);
        expect(scanLineForContactPii(`example: name@example.com ${fictionalPhone}`, 3)).toEqual([]);
        expect(scanLineForContactPii(`contact: ${personalEmail} // slate-pii-ignore`, 4)).toEqual([]);

        // Linear-time ReDoS regression guard (AUD-003): catastrophic backtracking would hang past test timeout
        expect(scanLineForContactPii('a'.repeat(50_000) + ' ', 4)).toEqual([]);
        expect(scanLineForContactPii('a@' + 'a.'.repeat(20_000) + '!', 4)).toEqual([]);

        // Card brand prefixes + financial PII across Visa, Amex (34/37), Discover (65), Mastercard (2221-2720)
        const mc2221 = ['2221', '0000', '0000', '0009'].join('');
        const fwdWinPath = ['C:', 'Users', 'jdoe'].join('/');
        const fwdUnixPath = ['', 'Users', 'jdoe'].join('/');
        expect(isCardBrandPrefix(amex34)).toBe(true);
        expect(isCardBrandPrefix(amex37)).toBe(true);
        expect(isCardBrandPrefix(disc65)).toBe(true);
        expect(isCardBrandPrefix(mc2221)).toBe(true);
        expect(isCardBrandPrefix(mc2720)).toBe(true);
        expect(isCardBrandPrefix('2220999999999996')).toBe(false);
        expect(isCardBrandPrefix('2721000000000004')).toBe(false);
        expect(isCardBrandPrefix('9999999999999999')).toBe(false);
        expect(scanLineForFinancialPii(`ssn=${ssn} v=${visaCard} a1=${amex34} a2=${amex37} d=${disc65} m=${mc2720}`, 5).map(f => f.rule))
            .toEqual(['ssn', 'credit_card', 'credit_card', 'credit_card', 'credit_card', 'credit_card']);
        expect(scanLineForFinancialPii(`ref-${ssn} and ${ssn}-01 c=4111-1111-1111-1112 out=2220999999999992`, 6)).toEqual([]);

        expect(scanLineForLocalPaths(`win=${winPath} mac=${unixPath} uri=${fileUriPath} ${lowerUnixPath}`, 7).map(f => f.rule))
            .toEqual(['local_user_path', 'local_user_path', 'local_user_path', 'local_user_path']);
        // Forward-slash Windows paths report once (no duplicate Unix /Users finding); word: prefix stays Unix
        expect(scanLineForLocalPaths(`dir ${fwdWinPath}/repo`, 7)).toEqual([
            { rule: 'local_user_path', match: fwdWinPath, line: 7, column: 5 },
        ]);
        expect(scanLineForLocalPaths(`file:///${fwdWinPath}/repo`, 7)).toEqual([
            { rule: 'local_user_path', match: fwdWinPath, line: 7, column: 9 },
        ]);
        expect(scanLineForLocalPaths(`dir:${fwdUnixPath}/repo`, 7)).toEqual([
            { rule: 'local_user_path', match: fwdUnixPath, line: 7, column: 5 },
        ]);
        expect(scanLineForLocalPaths('ok=C:\\Users\\dev\\repo /home/runner/work https://github.com/users/range-et/projects/6', 8)).toEqual([]);
        expect(scanLineForLocalPaths(`${fwdWinPath}/repo // slate-pii-ignore`, 8)).toEqual([]);

        expect(scanLineForSecrets(`${privKey} ${pgpKey}`, 9).map(f => f.rule)).toEqual(['private_key', 'private_key']);
        expect(scanLineForSecrets(`t1=${ghpToken} t2=${orToken} t3=${ghoToken} t4=${stripeToken} t5=${awsSts}`, 10).map(f => f.rule))
            .toEqual(['secret_token', 'secret_token', 'secret_token', 'secret_token', 'secret_token']);
        expect(scanLineForSecrets(`auth=${jwt}`, 11).map(f => f.rule)).toEqual(['jwt']);
        expect(scanLineForSecrets('short placeholder ghp_short sk-or-v1-abc sk_live_short', 12)).toEqual([]);

        const combined = scanLineForAllPii(`${personalEmail} ${ssn} ${ghpToken}`, 13);
        expect(combined.map(f => f.rule)).toEqual(['email', 'ssn', 'secret_token']);
    });

    it('inspects PNG tEXt, iTXt, zTXt, and eXIf chunks and tolerates malformed PNGs', () => {
        const leakedPath = ['C:', 'Users', 'jdoe', 'shots'].join('\\');
        const leakedEmail = ['owner', 'private-corp.org'].join('@');

        const textChunk = makePngChunk('tEXt', Buffer.from(`Comment\0captured from ${leakedPath}`, 'utf8'));
        const ztxtPayload = Buffer.concat([Buffer.from('Author\0', 'utf8'), Buffer.from([0]), zlib.deflateSync(Buffer.from(leakedEmail, 'utf8'))]);
        const ztxtChunk = makePngChunk('zTXt', ztxtPayload);
        const itxtChunk = makePngChunk('iTXt', Buffer.from(`Source\0\0\0\0\0${['', 'home', 'jdoe', 'img'].join('/')}`, 'utf8'));
        const exifChunk = makePngChunk('eXIf', Buffer.from(`Exif\0\0Make: ${leakedEmail}`, 'latin1'));

        const png = makeSyntheticPng([textChunk, ztxtChunk, itxtChunk, exifChunk]);
        const hits = scanPngMetadataForPii(png, 'assets/shot.png');
        expect(hits.map(h => `${h.rule}@${h.context}`)).toEqual([
            'local_user_path@PNG tEXt chunk',
            'email@PNG zTXt chunk',
            'local_user_path@PNG iTXt chunk',
            'email@PNG eXIf chunk',
        ]);
        expect(hits.every(h => !h.redacted.includes('jdoe') && !h.redacted.includes('private-corp'))).toBe(true);

        // Truncated/invalid PNGs return no findings without throwing
        expect(scanPngMetadataForPii(Buffer.from('not-a-png'), 'bad.png')).toEqual([]);
        expect(scanPngMetadataForPii(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x09, 0x00]), 'trunc.png')).toEqual([]);
    });

    it('loads .slate-pii-ignore rules safely, scans temp workspaces, skips binaries/lockfiles, and runs CLI cleanly', () => {
        const dir = makeTempDir();
        const leakedEmail = ['jane.doe', 'private-org.com'].join('@');
        const leakedPath = ['C:', 'Users', 'jdoe', 'work'].join('\\');

        fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
        fs.mkdirSync(path.join(dir, 'ignored_dir'), { recursive: true });
        fs.mkdirSync(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
        fs.writeFileSync(path.join(dir, PII_IGNORE_FILENAME), [
            '# comment line',
            'ignored_dir/',
            '*.fixture.txt',
            '../escape.txt',
        ].join('\n'), 'utf8');
        fs.writeFileSync(path.join(dir, 'src', 'clean.ts'), 'export const answer = 42;\n', 'utf8');
        fs.writeFileSync(path.join(dir, 'ignored_dir', 'secret.txt'), `${leakedEmail}\n`, 'utf8');
        fs.writeFileSync(path.join(dir, 'sample.fixture.txt'), `${leakedEmail}\n`, 'utf8');
        fs.writeFileSync(path.join(dir, 'package-lock.json'), `{"author":"${leakedEmail}"}\n`, 'utf8');
        fs.writeFileSync(path.join(dir, 'node_modules', 'pkg', 'index.js'), `// ${leakedEmail}\n`, 'utf8');
        fs.mkdirSync(path.join(dir, 'nested_submodule'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'nested_submodule', '.git'), `gitdir: ${leakedPath}/.git/modules/sub\n`, 'utf8');
        fs.writeFileSync(path.join(dir, 'nested_submodule', 'sub.txt'), `${leakedEmail}\n`, 'utf8');
        fs.writeFileSync(path.join(dir, 'blob.bin'), Buffer.from([0x00, 0x01, 0x02, ...Buffer.from(leakedEmail)]));

        const rules = loadPiiIgnoreRules(dir);
        expect(rules).toEqual(['ignored_dir/', '*.fixture.txt']);
        expect(isPathIgnoredByPiiRules('ignored_dir/secret.txt', rules)).toBe(true);
        expect(isPathIgnoredByPiiRules('sample.fixture.txt', rules)).toBe(true);
        expect(isPathIgnoredByPiiRules('src/clean.ts', rules)).toBe(false);

        const cleanReport = scanWorkspaceForPii(dir, { useGitLsFiles: false });
        expect(cleanReport.ok).toBe(true);
        expect(cleanReport.findings).toEqual([]);
        expect(formatPiiReportText(cleanReport)).toContain('PASSED');

        // Introduce a real leak and verify CLI failure + redaction (never printing raw PII)
        fs.writeFileSync(path.join(dir, 'src', 'leaked.md'), `Email ${leakedEmail}\nPath ${leakedPath}\n`, 'utf8');
        const dirtyOut: string[] = [];
        const dirtyErr: string[] = [];
        const exitCode = runSlateCheckPiiCli(['--workspace', dir, '--no-git'], {
            stdout: s => dirtyOut.push(s),
            stderr: s => dirtyErr.push(s),
        });
        expect(exitCode).toBe(1);
        expect(dirtyErr.join('\n')).toContain('FAILED');
        expect(dirtyErr.join('\n')).toContain('src/leaked.md:1:');
        expect(dirtyErr.join('\n')).not.toContain(leakedEmail);
        expect(dirtyErr.join('\n')).not.toContain('jdoe');

        // JSON mode also emits only redacted strings
        const jsonOut: string[] = [];
        const jsonCode = runSlateCheckPiiCli(['--workspace', dir, '--no-git', '--json'], {
            stdout: s => jsonOut.push(s),
            stderr: () => {},
        });
        expect(jsonCode).toBe(1);
        const parsed = JSON.parse(jsonOut.join('\n'));
        expect(parsed.ok).toBe(false);
        expect(parsed.findings).toHaveLength(2);
        expect(jsonOut.join('\n')).not.toContain(leakedEmail);
        expect(jsonOut.join('\n')).not.toContain('jdoe');

        // --ignore suppresses the file cleanly; invalid flags return exit 2
        expect(runSlateCheckPiiCli(['--workspace', dir, '--no-git', '--ignore', 'src/leaked.md'], {
            stdout: () => {},
            stderr: () => {},
        })).toBe(0);
        expect(runSlateCheckPiiCli(['--help'], { stdout: () => {}, stderr: () => {} })).toBe(0);
        expect(runSlateCheckPiiCli(['--unknown-flag'], { stdout: () => {}, stderr: () => {} })).toBe(2);
        expect(runSlateCheckPiiCli(['--workspace'], { stdout: () => {}, stderr: () => {} })).toBe(2);
        // Fail-closed CLI on missing target, non-directory target, empty flag value, or flag-swallowing (AUD-006)
        expect(runSlateCheckPiiCli(['--workspace', path.join(dir, 'does-not-exist')], { stdout: () => {}, stderr: () => {} })).toBe(2);
        expect(runSlateCheckPiiCli(['--workspace', path.join(dir, 'src', 'clean.ts')], { stdout: () => {}, stderr: () => {} })).toBe(2);
        expect(runSlateCheckPiiCli(['--workspace', '--json'], { stdout: () => {}, stderr: () => {} })).toBe(2);
        expect(runSlateCheckPiiCli(['--workspace='], { stdout: () => {}, stderr: () => {} })).toBe(2);
        expect(runSlateCheckPiiCli(['--ignore', '--json'], { stdout: () => {}, stderr: () => {} })).toBe(2);
    });

    it('keeps GitHub workflow YAML headers, run_pii_check wiring, and env-safe pytest args valid (C-01 / AUD-005)', () => {
        const slateCiPath = path.join(REPO_ROOT, '.github', 'workflows', 'slate-ci.yml');
        const text = fs.readFileSync(slateCiPath, 'utf8');
        const lines = text.split(/\r?\n/);
        const nameIdx = lines.findIndex(l => l.startsWith('name:'));
        expect(nameIdx).toBeGreaterThan(0);
        // Every non-blank line before top-level `name:` must be a YAML comment
        for (const pre of lines.slice(0, nameIdx)) {
            expect(pre.trim() === '' || pre.trim().startsWith('#')).toBe(true);
        }
        // run_pii_check declared in both workflow_call and workflow_dispatch
        expect(text.match(/^\s{6}run_pii_check:/gm)?.length).toBe(2);
        // No direct ${{ inputs.pytest_args }} shell interpolation inside `run:`
        expect(text).not.toMatch(/run:\s*.*pytest\s+\$\{\{\s*inputs\.pytest_args/);
        expect(text).toContain('PYTEST_ARGS: ${{ inputs.pytest_args');
    });

    it('confirms the live Slate repository itself contains zero PII or secret findings', () => {
        const report = scanWorkspaceForPii(REPO_ROOT);
        expect(report.filesScanned).toBeGreaterThan(100);
        expect(report.findings, formatPiiReportText(report)).toEqual([]);
        expect(report.ok).toBe(true);
    }, 20_000);
});
