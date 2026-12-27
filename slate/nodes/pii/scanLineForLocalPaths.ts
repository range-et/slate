export function scanLineForLocalPaths(line: string, lineNumber: number): PiiFinding[] {
    if (line.includes('slate-pii-ignore')) return [];

    const findings: PiiFinding[] = [];
    const winRegex = /[A-Za-z]:[\\/]+Users[\\/]+[^/\\\s"'<>|`]+/gi;
    const unixRegex = /(?:^|file:\/\/|[\s"'=(`:[,;])(\/(?:Users|home)\/[A-Za-z0-9._-]+)(?=[/\s"')`,;:\]}]|$)/gi;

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
        if (path && !isAllowlistedLocalPath(path)) {
            const col = m.index! + (m[0].indexOf(path) ?? 0) + 1;
            findings.push({
                rule: 'local_user_path',
                match: path,
                line: lineNumber,
                column: col
            });
        }
    }

    return findings;
}
