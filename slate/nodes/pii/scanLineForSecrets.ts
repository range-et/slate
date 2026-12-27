export function scanLineForSecrets(line: string, lineNumber: number): PiiFinding[] {
    if (line.includes('slate-pii-ignore')) return [];

    const findings: PiiFinding[] = [];
    const patterns = [
        { rule: 'private_key', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g },
        { rule: 'secret_token', re: /\b(?:sk-(?:or-v1-|proj-|ant-|svcacct-|admin-)[A-Za-z0-9_-]{20,}|sk_live_[A-Za-z0-9]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g },
        { rule: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g }
    ];

    for (const { rule, re } of patterns) {
        for (const m of line.matchAll(re)) {
            if (m[0]) {
                findings.push({
                    rule,
                    match: m[0],
                    line: lineNumber,
                    column: (m.index ?? 0) + 1
                });
            }
        }
    }

    return findings;
}
