export function estimateTokensFromChars(text: string): number {
    return Math.ceil(text.length / 4);
}
