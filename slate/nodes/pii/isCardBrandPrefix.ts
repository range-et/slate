export function isCardBrandPrefix(digits: string): boolean {
    if (digits.length < 13 || digits.length > 19) return false;
    
    const first2 = Number(digits.slice(0, 2));
    const first4 = Number(digits.slice(0, 4));
    
    // Visa: starts with 4
    if (digits[0] === '4') return true;
    
    // Amex: starts with 34 or 37
    if (first2 === 34 || first2 === 37) return true;
    
    // Mastercard: starts with 22-27 or 51-55
    if ((first2 >= 51 && first2 <= 55) || (first2 >= 22 && first2 <= 27)) return true;
    
    // Discover: starts with 6011 or 65
    if (first4 === 6011 || first2 === 65) return true;
    
    return false;
}
