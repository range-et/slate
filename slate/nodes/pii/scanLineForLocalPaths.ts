export function scanLineForLocalPaths(line: string, lineNumber: number): PiiFinding[] {
    if (line.includes('slate-pii-ignore')) return [];

    const winRanges: [number, number][] = [];
    const findings: PiiFinding[] = [];
    const winRegex = /(?<![A-Za-z0-9_])[A-Za-z]:[\\/]+Users[\\/]+[^/\\\s"'<>|`]+/gi;
    const unixRegex = /(?:^|file:\/\/|[\s"'=(`:[,;])(\/(?:Users|home)\/[A-Za-z0-9._-]+)(?=[/\s"')`,;:\]}]|$)/gi;

    for (const m of line.matchAll(winRegex)) {
        if (isAllowlistedLocalPath(m[0])) continue;
        winRanges.push([m.index!, m.index! + m[0].length]);
        findings.push({
            rule: 'local_user_path',
            match: m[0],
            line: lineNumber,
            column: m.index! + 1
        });
    }

    for (const m of line.matchAll(unixRegex)) {
        const p = m[1];
        const pIdx = m.index! + m[0].length - p.length;
        if (winRanges.some(([start, end]) => pIdx >= start && pIdx < end)) continue;
        if (isAllowlistedLocalPath(p)) continue;
        findings.push({
            rule: 'local_user_path',
            match: p,
            line: lineNumber,
            column: pIdx + 1
        });
    }

    return findings;
}
