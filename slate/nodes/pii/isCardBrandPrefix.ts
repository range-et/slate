export function isCardBrandPrefix(digits: string): boolean {
    const len = digits.length;
    if (len < 13 || len > 19) return false;

    const first2 = Number(digits.slice(0, 2));
    const first4 = Number(digits.slice(0, 4));

    // Visa: starts with 4
    if (digits.startsWith('4')) return true;

    // Amex: starts with 34 or 37
    if (first2 === 34 || first2 === 37) return true;

    // Discover: starts with 6011 or 65
    if (first4 === 6011 || first2 === 65) return true;

    // Mastercard: 2221-2720 (4-digit range)
    if (first4 >= 2221 && first4 <= 2720) return true;

    // Mastercard: 51-55 (2-digit range)
    if (first2 >= 51 && first2 <= 55) return true;

    return false;
}
