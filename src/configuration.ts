import * as vscode from 'vscode';

function config(): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration('revisions');
}

export function getMaxRevisionsPerFile(): number {
    return config().get<number>('maxRevisionsPerFile', 50);
}

/** Whether saving a file takes a snapshot of it. */
export function isAutoSnapshotEnabled(): boolean {
    return config().get<boolean>('autoSnapshotOnSave', true);
}

/** Glob patterns of files that are not snapshotted on save. */
export function getExcludePatterns(): string[] {
    const patterns = config().get<unknown>('exclude', []);
    return Array.isArray(patterns) ? patterns.filter((pattern): pattern is string => typeof pattern === 'string' && pattern.length > 0) : [];
}

/** Revisions older than this many days are removed automatically. 0 turns this off. */
export function getRetentionDays(): number {
    const days = config().get<number>('retentionDays', 0);
    return Number.isFinite(days) && days > 0 ? days : 0;
}

export function onConfigChange(context: vscode.ExtensionContext, callback: () => void): void {
    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration('revisions')) {
            callback();
        }
    }));
}
