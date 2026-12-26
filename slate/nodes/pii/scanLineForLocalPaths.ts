export function scanLineForLocalPaths(line: string, lineNumber: number): PiiFinding[] {
    if (line.includes('slate-pii-ignore')) return [];

    const findings: PiiFinding[] = [];
    const winRegex = /[A-Za-z]:[\\/]+Users[\\/]+[^/\\\s"'<>|`]+/gi;
    const unixRegex = /(?:^|[\s"'=(`])(\/(?:Users|home)\/[A-Za-z0-9._-]+)(?=[/\s"')`]|$)/g;

    for (const m of line.matchAll(winRegex)) {
        const path = m[0];
        if (!isAllowlistedLocalPath(path)) {
            findings.push({
                rule: 'local_user_path',
                match: path,
                line: lineNumber,
                column: m.index! + 1
            });
        }
    }

    for (const m of line.matchAll(unixRegex)) {
        const path = m[1];
        if (!isAllowlistedLocalPath(path)) {
            findings.push({
                rule: 'local_user_path',
                match: path,
                line: lineNumber,
                column: m.index! + 1 + (m[0].indexOf(path))
            });
        }
    }

    return findings;
}
