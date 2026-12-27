export function redactPiiMatch(match: string, rule: string): string {
    const trimmed = match.trim();
    
    if (rule === 'private_key') {
        return '[REDACTED_PRIVATE_KEY]';
    }
    
    if (trimmed.length <= 6) {
        return '***';
    }
    
    if (rule === 'email' && trimmed.includes('@')) {
        const atIndex = trimmed.lastIndexOf('@');
        const local = trimmed.slice(0, atIndex);
        const domain = trimmed.slice(atIndex + 1);
        return local[0] + '***@' + domain.slice(0, 2) + '***';
    }
    
    return trimmed.slice(0, 3) + '***' + trimmed.slice(-2);
}
