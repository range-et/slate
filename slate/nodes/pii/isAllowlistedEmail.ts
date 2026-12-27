export function isAllowlistedEmail(email: string): boolean {
    const trimmed = email.trim().toLowerCase();
    const atIndex = trimmed.lastIndexOf('@');
    if (atIndex === -1) return false;
    
    const domain = trimmed.slice(atIndex + 1);
    const allowlistedEmails = ['amp@ampcode.com', 'noreply@anthropic.com', 'noreply@github.com'];
    
    if (allowlistedEmails.includes(trimmed)) return true;
    
    const safeDomains = [
        '.example.com', '.example.org', '.example.net', '.example',
        '.invalid', '.test', '.localhost'
    ];
    
    if (safeDomains.some(d => domain === d.slice(1) || domain.endsWith(d))) return true;
    
    if (domain === 'localhost' || domain === 'example.com' || 
        domain === 'example.org' || domain === 'example.net' ||
        domain === 'users.noreply.github.com') return true;
    
    if (domain.endsWith('.users.noreply.github.com')) return true;
    
    return false;
}
