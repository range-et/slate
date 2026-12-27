export function scanLineForFinancialPii(line: string, lineNumber: number): PiiFinding[] {
    if (line.includes('slate-pii-ignore')) return [];

    const findings: PiiFinding[] = [];

    // SSN pattern
    const ssnRegex = /(?<![A-Za-z0-9-])(?!000|666|9\d{2})\d{3}-(?!00)\d{2}-(?!0000)\d{4}(?![A-Za-z0-9-])/g;
    for (const m of line.matchAll(ssnRegex)) {
        if (m[0]) {
            findings.push({
                rule: 'ssn',
                match: m[0],
                line: lineNumber,
                column: (m.index ?? 0) + 1
            });
        }
    }

    // Credit card pattern
    const cardRegex = /(?<![\d-])(?:\d[- ]?){12,18}\d(?![\d-])/g;
    for (const m of line.matchAll(cardRegex)) {
        const raw = m[0].replace(/[- ]/g, '');
        if (raw.length < 13 || raw.length > 19) continue;

        const firstDigits = raw.slice(0, 4);
        const validStart =
            raw[0] === '4' ||
            (raw[0] === '5' && firstDigits[1] >= '1' && firstDigits[1] <= '5') ||
            (raw[0] === '2' && firstDigits.slice(1, 3) >= '2' && firstDigits.slice(1, 3) <= '7') ||
            raw === '34' || raw === '37' ||
            firstDigits === '6011' ||
            firstDigits === '65';

        if (validStart && passesLuhnCheck(raw)) {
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
