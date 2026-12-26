export function isAllowlistedLocalPath(pathText: string): boolean {
    const normalized = pathText.replace(/[\\/]+/g, '/');
    const match = normalized.match(/(?:^|\/)(?:users|home)\/([^/\s]+)/i);
    if (!match) return false;
    const username = match[1].toLowerCase();
    const allowlisted = [
        'dev', 'user', 'username', 'you', 'yourname', 'alice', 'bob',
        'runner', 'vscode', 'codespace', 'circleci', 'travis', 'app',
        'node', 'root', 'admin', 'test', 'example', '<user>', '<username>', '...'
    ];
    return allowlisted.includes(username);
}
