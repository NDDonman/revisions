import * as crypto from 'crypto';
import * as path from 'path';
import * as vscode from 'vscode';
import { getExcludePatterns, getMaxRevisionsPerFile, getRetentionDays, isAutoSnapshotEnabled, onConfigChange } from './configuration';
import { getHistoryHtml } from './historyView';
import { LegacyFileRevisions, migrateLegacyRevisions } from './legacyMigration';
import { Revision, RevisionStore } from './revisionStore';

type WebViewMessage = {
    command: 'compare' | 'compareWith' | 'restore' | 'restoreInplace' | 'rename' | 'delete' | 'cleanup';
    revisionId?: string;
    name?: string;
};

/** The file a history panel belongs to. */
interface Target {
    fileName: string;
    uri: vscode.Uri;
}

const MAX_FILE_SIZE = 1024 * 1024; // 1MB this is the max limit for revision file updates will come in version 6.0 for bigger file size

// How long the status bar shows a note about a save.
const STATUS_MESSAGE_MS = 3000;
const SKIPPED_MESSAGE_MS = 6000;

const DAY_MS = 24 * 60 * 60 * 1000;

// Where revisions were kept up to version 0.5.1, before they moved to files on disk.
const LEGACY_STATE_KEY = 'revisions';

// Read-only documents showing the content of a revision, used for diffs.
const SNAPSHOT_SCHEME = 'revisions-snapshot';

let store: RevisionStore;

// The open history panel of each file, so it can be refreshed when the file's history changes.
const panels = new Map<string, vscode.WebviewPanel>();

function handleError(error: unknown, context: string): void {
    console.error(`Error in ${context}:`, error);
    if (error instanceof Error) {
        vscode.window.showErrorMessage(`Error in ${context}: ${error.message}`);
    } else {
        vscode.window.showErrorMessage(`An unknown error occurred in ${context}`);
    }
}

/** What `activate` returns. It exists so the tests can look at stored revisions. */
export interface RevisionsApi {
    store: RevisionStore;
}

export async function activate(context: vscode.ExtensionContext): Promise<RevisionsApi> {
    store = new RevisionStore(path.join(context.globalStorageUri.fsPath, 'history'));

    await migrateLegacyState(context);

    // Apply the retention period and the per-file limit on activation and when settings change
    const applyLimits = () => {
        applyRetentionAndLimit().catch((error: unknown) => handleError(error, 'applying revision limits'));
    };
    applyLimits();
    onConfigChange(context, applyLimits);

    const snapshotProvider = vscode.workspace.registerTextDocumentContentProvider(SNAPSHOT_SCHEME, {
        provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
            const { file, id } = JSON.parse(uri.query) as { file: string; id: string };
            return store.getContent(file, id);
        }
    });

    const createSnapshot = vscode.commands.registerCommand('revisions.createSnapshot', async () => {
        const editor = vscode.window.activeTextEditor;
        if (editor) {
            const name = await vscode.window.showInputBox({
                prompt: 'Enter a name for this revision (optional)',
                placeHolder: 'e.g., "Before refactoring", "Working version"'
            });
            // name will be undefined if cancelled, empty string if submitted empty
            await createSnapshotForFile(editor.document, { name: name || undefined, manual: true });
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
            await showHistory({ fileName: editor.document.fileName, uri: editor.document.uri }, context);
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
            const cleanedUp = await store.cleanupOlderThan(Date.now() - (days * DAY_MS));
            await refreshAllPanels();
            vscode.window.showInformationMessage(`Cleaned up ${cleanedUp} old revisions.`);
        } catch (error: unknown) {
            handleError(error, 'cleaning up revisions');
        }
    });

    // Set up automatic snapshot creation on file save
    const onSave = vscode.workspace.onDidSaveTextDocument(document => {
        if (!isAutoSnapshotEnabled() || isExcluded(document)) {
            return;
        }
        return createSnapshotForFile(document);
    });

    context.subscriptions.push(snapshotProvider, createSnapshot, viewHistory, cleanupRevisions, onSave);

    return { store };
}

/**
 * Moves revisions saved by version 0.5.1 and earlier out of global state and
 * into the store. The old copy is removed only once the move has succeeded.
 */
async function migrateLegacyState(context: vscode.ExtensionContext): Promise<void> {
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

async function applyRetentionAndLimit(): Promise<void> {
    const retentionDays = getRetentionDays();
    if (retentionDays > 0) {
        await store.cleanupOlderThan(Date.now() - (retentionDays * DAY_MS));
    }
    await store.trimAll(getMaxRevisionsPerFile());
    await refreshAllPanels();
}

/** Whether the `revisions.exclude` setting keeps this document from being snapshotted on save. */
function isExcluded(document: vscode.TextDocument): boolean {
    return getExcludePatterns().some(pattern => {
        try {
            return vscode.languages.match({ pattern }, document) > 0;
        } catch {
            return false; // a pattern that cannot be parsed excludes nothing
        }
    });
}

async function createSnapshotForFile(document: vscode.TextDocument, options: { name?: string; manual?: boolean } = {}) {
    try {
        const fileName = document.fileName;
        const shortName = path.basename(fileName);
        const content = document.getText();

        if (content.length > MAX_FILE_SIZE) {
            if (options.manual) {
                vscode.window.showWarningMessage(`${shortName} is larger than 1 MB, so no snapshot was taken.`);
            } else {
                vscode.window.setStatusBarMessage(`$(warning) Revisions: ${shortName} is larger than 1 MB and was not snapshotted`, SKIPPED_MESSAGE_MS);
            }
            return;
        }

        const { created } = await store.addSnapshot(fileName, content, {
            name: options.name,
            maxRevisions: getMaxRevisionsPerFile()
        });

        if (created) {
            await refreshPanel(fileName);
        }
        if (options.manual) {
            // An explicit request gets an explicit answer.
            vscode.window.showInformationMessage(created ? `Snapshot created for ${shortName}` : 'No changes since the last snapshot');
        } else if (created) {
            // Snapshots taken on save stay out of the way: a brief note in the status bar.
            vscode.window.setStatusBarMessage(`$(history) Snapshot saved: ${shortName}`, STATUS_MESSAGE_MS);
        }
    } catch (error: unknown) {
        handleError(error, 'creating snapshot');
    }
}

/** Opens the history panel of a file, or brings it forward if it is already open. */
async function showHistory(target: Target, context: vscode.ExtensionContext): Promise<void> {
    const revisions = await store.list(target.fileName);
    if (revisions.length === 0) {
        vscode.window.showInformationMessage('No revisions found for this file');
        return;
    }

    const existing = panels.get(target.fileName);
    if (existing) {
        existing.webview.html = renderHistory(target.fileName, revisions);
        existing.reveal();
        return;
    }

    const panel = vscode.window.createWebviewPanel(
        'revisionsHistory',
        `Revisions: ${path.basename(target.fileName)}`,
        vscode.ViewColumn.Beside,
        {
            enableScripts: true,
            // The panel is self-contained: it loads nothing from disk or the network.
            localResourceRoots: []
        }
    );
    panels.set(target.fileName, panel);
    panel.onDidDispose(() => panels.delete(target.fileName), undefined, context.subscriptions);
    panel.webview.html = renderHistory(target.fileName, revisions);
    panel.webview.onDidReceiveMessage(
        message => handleWebviewMessage(message, target),
        undefined,
        context.subscriptions
    );
}

/** Builds the history panel with a fresh nonce for its content security policy. */
function renderHistory(fileName: string, revisions: Revision[]): string {
    return getHistoryHtml(fileName, revisions, crypto.randomBytes(16).toString('hex'));
}

async function refreshPanel(fileName: string): Promise<void> {
    const panel = panels.get(fileName);
    if (panel) {
        panel.webview.html = renderHistory(fileName, await store.list(fileName));
    }
}

async function refreshAllPanels(): Promise<void> {
    await Promise.all([...panels.keys()].map(refreshPanel));
}

async function handleWebviewMessage(message: WebViewMessage, target: Target): Promise<void> {
    if (message.command === 'cleanup') {
        await vscode.commands.executeCommand('revisions.cleanupRevisions');
        return;
    }
    const revisionId = message.revisionId;
    if (typeof revisionId !== 'string') {
        return;
    }
    try {
        switch (message.command) {
            case 'compare':
                await compareWithCurrent(target, revisionId);
                break;
            case 'compareWith':
                await compareWithOther(target, revisionId);
                break;
            case 'restore':
                await openInNewTab(target, revisionId);
                break;
            case 'restoreInplace':
                await restoreInPlace(target, revisionId);
                break;
            case 'delete':
                await deleteRevision(target, revisionId);
                break;
            case 'rename':
                if (typeof message.name === 'string') {
                    await renameRevision(target, revisionId, message.name);
                }
                break;
        }
    } catch (error: unknown) {
        handleError(error, 'handling a history action');
    }
}

/** The name shown for a revision: its own name, or its position in the history. */
function labelOf(revision: Revision, index: number): string {
    return revision.name ?? `Revision ${index + 1}`;
}

/** Looks a revision up in the current history, with its position and label. */
async function findRevision(target: Target, revisionId: string): Promise<{ revisions: Revision[]; index: number; label: string }> {
    const revisions = await store.list(target.fileName);
    const index = revisions.findIndex(revision => revision.id === revisionId);
    if (index < 0) {
        throw new Error('This revision no longer exists.');
    }
    return { revisions, index, label: labelOf(revisions[index], index) };
}

/** The address of a read-only document holding a revision's content. */
function snapshotUri(target: Target, revision: Revision): vscode.Uri {
    return vscode.Uri.from({
        scheme: SNAPSHOT_SCHEME,
        // The file name keeps syntax highlighting; the id keeps different revisions apart.
        path: `/${revision.id}/${path.basename(target.fileName)}`,
        query: JSON.stringify({ file: target.fileName, id: revision.id })
    });
}

async function compareWithCurrent(target: Target, revisionId: string): Promise<void> {
    const { revisions, index, label } = await findRevision(target, revisionId);
    await vscode.commands.executeCommand('vscode.diff',
        snapshotUri(target, revisions[index]),
        target.uri,
        `${label} ↔ Current`
    );
}

async function compareWithOther(target: Target, revisionId: string): Promise<void> {
    const { revisions, index, label } = await findRevision(target, revisionId);
    if (revisions.length < 2) {
        vscode.window.showInformationMessage('There is no other revision to compare with.');
        return;
    }

    // Newest first, without the revision that was clicked.
    const choices = revisions
        .map((revision, position) => ({
            label: labelOf(revision, position),
            description: new Date(revision.timestamp).toLocaleString(),
            position
        }))
        .filter(choice => choice.position !== index)
        .reverse();
    const picked = await vscode.window.showQuickPick(choices, { placeHolder: `Compare ${label} with…` });
    if (!picked) {
        return;
    }

    // Older on the left, newer on the right, whichever was clicked first.
    const [older, newer] = picked.position < index ? [picked.position, index] : [index, picked.position];
    await vscode.commands.executeCommand('vscode.diff',
        snapshotUri(target, revisions[older]),
        snapshotUri(target, revisions[newer]),
        `${labelOf(revisions[older], older)} ↔ ${labelOf(revisions[newer], newer)}`
    );
}

async function openInNewTab(target: Target, revisionId: string): Promise<void> {
    const { label } = await findRevision(target, revisionId);
    const content = await store.getContent(target.fileName, revisionId);

    let language: string | undefined;
    try {
        language = (await vscode.workspace.openTextDocument(target.uri)).languageId;
    } catch {
        // The file itself may be gone; its revisions can still be opened.
    }

    const doc = await vscode.workspace.openTextDocument({ content, language });
    await vscode.window.showTextDocument(doc, {
        viewColumn: vscode.ViewColumn.Beside,
        preview: false
    });
    vscode.window.showInformationMessage(`${label} opened in new tab`);
}

async function restoreInPlace(target: Target, revisionId: string): Promise<void> {
    const { label } = await findRevision(target, revisionId);
    const content = await store.getContent(target.fileName, revisionId);
    const shortName = path.basename(target.fileName);

    const choice = await vscode.window.showWarningMessage(
        `Replace the contents of ${shortName} with ${label}?`,
        { modal: true, detail: 'The file is not saved until you save it, and you can bring the current contents back with Undo.' },
        'Restore'
    );
    if (choice !== 'Restore') {
        return;
    }

    const document = await vscode.workspace.openTextDocument(target.uri);
    const edit = new vscode.WorkspaceEdit();
    edit.replace(target.uri, new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)), content);
    if (!(await vscode.workspace.applyEdit(edit))) {
        throw new Error(`${shortName} could not be changed.`);
    }

    // Bring the file forward if its editor was closed since the panel was opened.
    const isVisible = vscode.window.visibleTextEditors.some(editor => editor.document.uri.toString() === target.uri.toString());
    if (!isVisible) {
        await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.One, preview: false });
    }
    vscode.window.showInformationMessage(`Restored ${shortName} to ${label}`);
}

async function renameRevision(target: Target, revisionId: string, name: string): Promise<void> {
    if (await store.rename(target.fileName, revisionId, name)) {
        await refreshPanel(target.fileName);
        vscode.window.showInformationMessage(`Revision renamed successfully`);
    }
}

async function deleteRevision(target: Target, revisionId: string): Promise<void> {
    const { label } = await findRevision(target, revisionId);
    const choice = await vscode.window.showWarningMessage(
        `Delete ${label} of ${path.basename(target.fileName)}?`,
        { modal: true, detail: 'This cannot be undone.' },
        'Delete'
    );
    if (choice !== 'Delete') {
        return;
    }
    await store.delete(target.fileName, revisionId);
    await refreshPanel(target.fileName);
}

export function deactivate() {}
