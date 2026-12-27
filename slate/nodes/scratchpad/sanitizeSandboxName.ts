export function sanitizeSandboxName(rawName: string): string {
    // Normalize to lowercase
    let name = rawName.toLowerCase();
    
    // Replace runs of non [a-z0-9_-] with '-'
    name = name.replace(/[^a-z0-9_-]+/g, '-');
    
    // Strip leading/trailing '-' or '_'
    name = name.replace(/^[-_]+|[-_]+$/g, '');
    
    // Truncate to 48 chars
    name = name.slice(0, 48);
    
    // Return 'draft' if empty
    return name === '' ? 'draft' : name;
}
