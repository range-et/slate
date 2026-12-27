export function redactPiiMatch(match: string, rule: string): string {
    const trimmed = match.trim();
    
    if (rule === 'private_key') {
        return '[REDACTED_PRIVATE_KEY]';
    }
    
    if (trimmed.length <= 6) {
        return '***';
    }
    
    if (rule === 'email' && trimmed.includes('@')) {
        const parts = trimmed.split('@');
        const local = parts[0];
        const domain = parts.slice(1).join('@');
        return local[0] + '***@' + domain.slice(0, 2) + '***';
    }
    
    return trimmed.slice(0, 3) + '***' + trimmed.slice(-2);
}
