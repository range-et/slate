export function scanLineForSecrets(line: string, lineNumber: number): PiiFinding[] {
    if (line.includes('slate-pii-ignore')) {
        return [];
    }

    const findings: PiiFinding[] = [];
    const patterns: { rule: string; regex: RegExp }[] = [
        { rule: 'private_key', regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g },
        { rule: 'secret_token', regex: /\b(?:sk-(?:or-v1-|proj-|ant-)[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g },
        { rule: 'jwt', regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g }
    ];

    for (const { rule, regex } of patterns) {
        for (const m of line.matchAll(regex)) {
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
