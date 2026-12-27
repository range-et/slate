export function scanLineForFinancialPii(line: string, lineNumber: number): PiiFinding[] {
    if (line.includes('slate-pii-ignore')) return [];

    const findings: PiiFinding[] = [];
    const ssnRegex = /(?<![A-Za-z0-9-])(?!000|666|9\d{2})\d{3}-(?!00)\d{2}-(?!0000)\d{4}(?![A-Za-z0-9-])/g;
    const cardRegex = /(?<![\d-])(?:\d[- ]?){12,18}\d(?![\d-])/g;

    for (const m of line.matchAll(ssnRegex)) {
        findings.push({
            rule: 'ssn',
            match: m[0],
            line: lineNumber,
            column: (m.index ?? 0) + 1
        });
    }

    for (const m of line.matchAll(cardRegex)) {
        const raw = m[0].replace(/[- ]/g, '');
        if (isCardBrandPrefix(raw) && passesLuhnCheck(raw)) {
            findings.push({
                rule: 'credit_card',
                match: m[0],
                line: lineNumber,
                column: (m.index ?? 0) + 1
            });
        }
    }

    return findings;
}
