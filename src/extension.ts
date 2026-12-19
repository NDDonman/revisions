import * as crypto from 'crypto';
import * as path from 'path';
import * as vscode from 'vscode';
import { getMaxRevisionsPerFile, onConfigChange } from './configuration';
import { getHistoryHtml } from './historyView';
import { LegacyFileRevisions, migrateLegacyRevisions } from './legacyMigration';
import { Revision, RevisionStore } from './revisionStore';

type WebViewMessage = {
    command: 'compare' | 'restore' | 'cleanup' | 'restoreInplace' | 'rename';
    revisionId?: string;
    name?: string;
};

const MAX_FILE_SIZE = 1024 * 1024; // 1MB this is the max limit for revision file updates will come in version 6.0 for bigger file size

// How long the status bar confirms a snapshot taken on save.
const STATUS_MESSAGE_MS = 3000;

// Where revisions were kept up to version 0.5.1, before they moved to files on disk.
const LEGACY_STATE_KEY = 'revisions';

function handleError(error: unknown, context: string): void {
    console.error(`Error in ${context}:`, error);
    if (error instanceof Error) {
        vscode.window.showErrorMessage(`Error in ${context}: ${error.message}`);
    } else {
        vscode.window.showErrorMessage(`An unknown error occurred in ${context}`);
    }
}

export async function activate(context: vscode.ExtensionContext) {
    const store = new RevisionStore(path.join(context.globalStorageUri.fsPath, 'history'));

    await migrateLegacyState(context, store);

    // Trim revisions on activation and configuration change
    const trimToMax = () => {
        store.trimAll(getMaxRevisionsPerFile()).catch((error: unknown) => handleError(error, 'trimming revisions'));
    };
    trimToMax();
    onConfigChange(context, trimToMax);

    const createSnapshot = vscode.commands.registerCommand('revisions.createSnapshot', async () => {
        const editor = vscode.window.activeTextEditor;
        if (editor) {
            const name = await vscode.window.showInputBox({
                prompt: 'Enter a name for this revision (optional)',
                placeHolder: 'e.g., "Before refactoring", "Working version"'
            });
            // name will be undefined if cancelled, empty string if submitted empty
            await createSnapshotForFile(editor.document, store, { name: name || undefined, manual: true });
        } else {
            vscode.window.showErrorMessage('No active text editor');
        }
    });

    const viewHistory = vscode.commands.registerCommand('revisions.viewHistory', async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            vscode.window.showErrorMessage('No active text editor');
            return;
        }
        try {
            const fileName = editor.document.fileName;
            const revisions = await store.list(fileName);
            if (revisions.length === 0) {
                vscode.window.showInformationMessage('No revisions found for this file');
                return;
            }
            const panel = vscode.window.createWebviewPanel(
                'revisionsHistory',
                'Revisions History',
                vscode.ViewColumn.Beside,
                {
                    enableScripts: true,
                    // The panel is self-contained: it loads nothing from disk or the network.
                    localResourceRoots: []
                }
            );
            panel.webview.html = renderHistory(fileName, revisions);
            panel.webview.onDidReceiveMessage(
                message => handleWebviewMessage(message, fileName, editor, panel, store),
                undefined,
                context.subscriptions
            );
        } catch (error: unknown) {
            handleError(error, 'viewing history');
        }
    });

    const cleanupRevisions = vscode.commands.registerCommand('revisions.cleanupRevisions', async () => {
        const daysString = await vscode.window.showInputBox({
            prompt: "Remove revisions older than how many days?",
            placeHolder: "Enter number of days",
            validateInput: (value: string) => {
                if (!/^\d+$/.test(value)) {
                    return "Please enter a valid number";
                }
                return null;
            }
        });
        if (!daysString) {
            return;
        }
        const days = parseInt(daysString, 10);
        const choice = await vscode.window.showWarningMessage(`Are you sure you want to remove revisions older than ${days} days?`, 'Yes', 'No');
        if (choice !== 'Yes') {
            return;
        }
        try {
            const cleanedUp = await store.cleanupOlderThan(Date.now() - (days * 24 * 60 * 60 * 1000));
            vscode.window.showInformationMessage(`Cleaned up ${cleanedUp} old revisions.`);
        } catch (error: unknown) {
            handleError(error, 'cleaning up revisions');
        }
    });

    // Set up automatic snapshot creation on file save
    const onSave = vscode.workspace.onDidSaveTextDocument(document => createSnapshotForFile(document, store));

    context.subscriptions.push(createSnapshot, viewHistory, cleanupRevisions, onSave);
}

/**
 * Moves revisions saved by version 0.5.1 and earlier out of global state and
 * into the store. The old copy is removed only once the move has succeeded.
 */
async function migrateLegacyState(context: vscode.ExtensionContext, store: RevisionStore): Promise<void> {
    const legacy = context.globalState.get<LegacyFileRevisions>(LEGACY_STATE_KEY);
    if (!legacy || Object.keys(legacy).length === 0) {
        return;
    }
    try {
        await migrateLegacyRevisions(legacy, store);
        await context.globalState.update(LEGACY_STATE_KEY, undefined);
    } catch (error: unknown) {
        handleError(error, 'migrating existing revisions');
    }
}

async function createSnapshotForFile(document: vscode.TextDocument, store: RevisionStore, options: { name?: string; manual?: boolean } = {}) {
    try {
        const fileName = document.fileName;
        const content = document.getText();

        if (content.length > MAX_FILE_SIZE) {
            console.warn(`File ${fileName} is too large to snapshot.`);
            return;
        }

        const { created } = await store.addSnapshot(fileName, content, {
            name: options.name,
            maxRevisions: getMaxRevisionsPerFile()
        });

        if (options.manual) {
            // An explicit request gets an explicit answer.
            vscode.window.showInformationMessage(created ? `Snapshot created for ${path.basename(fileName)}` : 'No changes since the last snapshot');
        } else if (created) {
            // Snapshots taken on save stay out of the way: a brief note in the status bar.
            vscode.window.setStatusBarMessage(`$(history) Snapshot saved: ${path.basename(fileName)}`, STATUS_MESSAGE_MS);
        }
    } catch (error: unknown) {
        handleError(error, 'creating snapshot');
    }
}

/** Builds the history panel with a fresh nonce for its content security policy. */
function renderHistory(fileName: string, revisions: Revision[]): string {
    return getHistoryHtml(fileName, revisions, crypto.randomBytes(16).toString('hex'));
}

function handleWebviewMessage(message: WebViewMessage, fileName: string, editor: vscode.TextEditor, panel: vscode.WebviewPanel, store: RevisionStore) {
    switch (message.command) {
        case 'compare':
            if (message.revisionId !== undefined) {
                compareRevisions(store, fileName, message.revisionId, editor);
            }
            break;
        case 'restore':
            if (message.revisionId !== undefined) {
                restoreRevision(store, fileName, message.revisionId, editor);
            }
            break;
        case 'restoreInplace':
            if (message.revisionId !== undefined) {
                restoreRevisionInplace(store, fileName, message.revisionId, editor);
            }
            break;
        case 'cleanup':
            vscode.commands.executeCommand('revisions.cleanupRevisions');
            break;
        case 'rename':
            if (message.revisionId !== undefined && message.name !== undefined) {
                renameRevision(store, fileName, message.revisionId, message.name, panel);
            }
            break;
    }
}

/** The name shown for a revision: its own name, or its position in the history. */
async function describeRevision(store: RevisionStore, fileName: string, revisionId: string): Promise<string> {
    const revisions = await store.list(fileName);
    const index = revisions.findIndex(revision => revision.id === revisionId);
    return revisions[index]?.name ?? `Revision ${index + 1}`;
}

async function compareRevisions(store: RevisionStore, fileName: string, revisionId: string, editor: vscode.TextEditor) {
    try {
        const oldContent = await store.getContent(fileName, revisionId);
        const label = await describeRevision(store, fileName, revisionId);

        // Create a temporary document for the old content
        const tempDoc = await vscode.workspace.openTextDocument({
            content: oldContent,
            language: editor.document.languageId
        });

        // Compare using the temp document and current document
        await vscode.commands.executeCommand('vscode.diff',
            tempDoc.uri,
            editor.document.uri,
            `${label} ↔ Current`
        );
    } catch (error: unknown) {
        handleError(error, 'comparing revisions');
    }
}

async function restoreRevision(store: RevisionStore, fileName: string, revisionId: string, editor: vscode.TextEditor) {
    try {
        const content = await store.getContent(fileName, revisionId);
        const label = await describeRevision(store, fileName, revisionId);

        // new tab
        const doc = await vscode.workspace.openTextDocument({
            content: content,
            language: editor.document.languageId
        });

        // Show  in  new tab
        await vscode.window.showTextDocument(doc, {
            viewColumn: vscode.ViewColumn.Beside,
            preview: false
        });

        vscode.window.showInformationMessage(`${label} opened in new tab`);
    } catch (error: unknown) {
        handleError(error, 'restoring revision');
    }
}

async function restoreRevisionInplace(store: RevisionStore, fileName: string, revisionId: string, editor: vscode.TextEditor) {
    try {
        const content = await store.getContent(fileName, revisionId);
        const label = await describeRevision(store, fileName, revisionId);
        await editor.edit(editBuilder => {
            const fullRange = new vscode.Range(
                editor.document.positionAt(0),
                editor.document.positionAt(editor.document.getText().length)
            );
            editBuilder.replace(fullRange, content);
        });
        vscode.window.showInformationMessage(`Restored to ${label} in current tab`);
    } catch (error: unknown) {
        handleError(error, 'restoring revision in-place');
    }
}

async function renameRevision(store: RevisionStore, fileName: string, revisionId: string, name: string, panel: vscode.WebviewPanel) {
    try {
        if (await store.rename(fileName, revisionId, name)) {
            // Refresh the WebView to show updated name
            panel.webview.html = renderHistory(fileName, await store.list(fileName));
            vscode.window.showInformationMessage(`Revision renamed successfully`);
        }
    } catch (error: unknown) {
        handleError(error, 'renaming revision');
    }
}

export function deactivate() {}
