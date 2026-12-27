export function evaluateVersionStatus(localVersion: string, projectVersion: string, remoteVersion: string): 'up_to_date' | 'update_available' | 'project_mismatch' | 'offline' {
    if (remoteVersion === '') {
        if (projectVersion !== '' && compareSemver(localVersion, projectVersion) !== 0) {
            return 'project_mismatch';
        }
        return 'offline';
    }

    if (compareSemver(remoteVersion, localVersion) > 0) {
        return 'update_available';
    }

    if (projectVersion !== '' && compareSemver(localVersion, projectVersion) !== 0) {
        return 'project_mismatch';
    }

    return 'up_to_date';
}
