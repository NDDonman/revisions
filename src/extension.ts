import * as path from 'path';
import * as vscode from 'vscode';
import { getMaxRevisionsPerFile, onConfigChange } from './configuration';
import { LegacyFileRevisions, migrateLegacyRevisions } from './legacyMigration';
import { Revision, RevisionStore } from './revisionStore';

type WebViewMessage = {
    command: 'compare' | 'restore' | 'cleanup' | 'restoreInplace' | 'rename';
    revisionId?: string;
    name?: string;
};

const MAX_FILE_SIZE = 1024 * 1024; // 1MB this is the max limit for revision file updates will come in version 6.0 for bigger file size

// Where revisions were kept up to version 0.5.1, before they moved to files on disk.
const LEGACY_STATE_KEY = 'revisions';

// Helper function to escape HTML entities and prevent XSS
function escapeHtml(unsafe: string): string {
    return unsafe
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;')
        .replace(/\\/g, '&#92;');
}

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
                    enableScripts: true
                }
            );
            panel.webview.html = getWebviewContent(fileName, revisions);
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

        if (created) {
            vscode.window.showInformationMessage(`Snapshot created for ${fileName}`);
        } else if (options.manual) {
            vscode.window.showInformationMessage('No changes since the last snapshot');
        }
    } catch (error: unknown) {
        handleError(error, 'creating snapshot');
    }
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
            panel.webview.html = getWebviewContent(fileName, await store.list(fileName));
            vscode.window.showInformationMessage(`Revision renamed successfully`);
        }
    } catch (error: unknown) {
        handleError(error, 'renaming revision');
    }
}

function getWebviewContent(fileName: string, revisions: Revision[]): string {
    return `
        <!DOCTYPE html>
        <html lang="en">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Revisions History</title>
            <script src="https://cdn.tailwindcss.com"></script>
            <style>
                @keyframes fadeIn {
                    from { opacity: 0; transform: translateY(-10px); }
                    to { opacity: 1; transform: translateY(0); }
                }
                .animate-fade-in {
                    animation: fadeIn 0.3s ease-out forwards;
                }
            </style>
        </head>
        <body class="bg-gray-50 dark:bg-gray-800 p-4 min-h-screen">
            <div class="max-w-4xl mx-auto">
                <div class="bg-white dark:bg-gray-700 rounded-lg shadow-lg p-6 mb-6">
                    <h1 class="text-2xl font-bold mb-4 text-gray-800 dark:text-white">
                        Revisions for ${fileName.split('/').pop()}
                    </h1>
                    <button 
                        onclick="sendMessage('cleanup')"
                        class="mb-6 bg-red-500 hover:bg-red-600 text-white font-semibold py-2 px-4 rounded-lg transition duration-200 ease-in-out focus:outline-none focus:ring-2 focus:ring-red-500 focus:ring-opacity-50"
                    >
                        Clean Up Old Revisions
                    </button>

                    <div class="space-y-4">
                        ${revisions.map((revision, index) => `
                            <div class="bg-gray-50 dark:bg-gray-600 rounded-lg p-4 animate-fade-in" style="animation-delay: ${index * 50}ms">
                                <div class="flex flex-col sm:flex-row items-start sm:items-center justify-between">
                                    <div class="flex flex-col mb-3 sm:mb-0">
                                        <div class="flex items-center gap-2" id="name-display-${index}">
                                            <span class="text-lg font-semibold text-gray-700 dark:text-gray-200">
                                                ${revision.name ? escapeHtml(revision.name) : `Revision ${index + 1}`}
                                            </span>
                                            ${revision.name ? `<span class="text-xs text-gray-400 dark:text-gray-400">(#${index + 1})</span>` : ''}
                                            <button
                                                onclick="startRename(${index}, '${escapeHtml(revision.name || '')}')"
                                                class="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 p-1 rounded transition duration-200"
                                                title="Rename revision"
                                            >
                                                <svg xmlns="http://www.w3.org/2000/svg" class="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                                    <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z" />
                                                </svg>
                                            </button>
                                        </div>
                                        <div class="hidden items-center gap-2" id="name-edit-${index}">
                                            <input
                                                type="text"
                                                id="name-input-${index}"
                                                data-revision-id="${revision.id}"
                                                class="px-2 py-1 text-sm border rounded dark:bg-gray-700 dark:border-gray-500 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                                                placeholder="Enter revision name"
                                                onkeydown="handleRenameKeydown(event, ${index})"
                                            />
                                            <button
                                                onclick="saveRename(${index})"
                                                class="bg-blue-500 hover:bg-blue-600 text-white px-2 py-1 rounded text-xs font-medium transition duration-200"
                                            >
                                                Save
                                            </button>
                                            <button
                                                onclick="cancelRename(${index})"
                                                class="bg-gray-300 hover:bg-gray-400 dark:bg-gray-500 dark:hover:bg-gray-400 text-gray-700 dark:text-white px-2 py-1 rounded text-xs font-medium transition duration-200"
                                            >
                                                Cancel
                                            </button>
                                        </div>
                                        <span class="text-sm text-gray-500 dark:text-gray-300">
                                            ${new Date(revision.timestamp).toLocaleString()}
                                        </span>
                                    </div>
                                    <div class="flex flex-wrap gap-2">
                                        <button
                                            onclick="sendMessage('compare', '${revision.id}')"
                                            class="bg-blue-500 hover:bg-blue-600 text-white px-3 py-1.5 rounded-md text-sm font-medium transition duration-200 ease-in-out"
                                        >
                                            Compare
                                        </button>
                                        <button
                                            onclick="sendMessage('restore', '${revision.id}')"
                                            class="bg-green-500 hover:bg-green-600 text-white px-3 py-1.5 rounded-md text-sm font-medium transition duration-200 ease-in-out"
                                        >
                                            Open New Tab
                                        </button>
                                        <button
                                            onclick="sendMessage('restoreInplace', '${revision.id}')"
                                            class="bg-purple-500 hover:bg-purple-600 text-white px-3 py-1.5 rounded-md text-sm font-medium transition duration-200 ease-in-out"
                                        >
                                            Restore Here
                                        </button>
                                    </div>
                                </div>
                            </div>
                        `).join('')}
                    </div>
                </div>
            </div>

            <script>
                const vscode = acquireVsCodeApi();
                function sendMessage(command, revisionId, name) {
                    vscode.postMessage({ command: command, revisionId: revisionId, name: name });
                }

                function startRename(index, currentName) {
                    document.getElementById('name-display-' + index).classList.add('hidden');
                    document.getElementById('name-edit-' + index).classList.remove('hidden');
                    document.getElementById('name-edit-' + index).classList.add('flex');
                    const input = document.getElementById('name-input-' + index);
                    input.value = currentName;
                    input.focus();
                    input.select();
                }

                function cancelRename(index) {
                    document.getElementById('name-display-' + index).classList.remove('hidden');
                    document.getElementById('name-edit-' + index).classList.add('hidden');
                    document.getElementById('name-edit-' + index).classList.remove('flex');
                }

                function saveRename(index) {
                    const input = document.getElementById('name-input-' + index);
                    const name = input.value.trim();
                    sendMessage('rename', input.dataset.revisionId, name);
                }

                function handleRenameKeydown(event, index) {
                    if (event.key === 'Enter') {
                        event.preventDefault();
                        saveRename(index);
                    } else if (event.key === 'Escape') {
                        event.preventDefault();
                        cancelRename(index);
                    }
                }

                // Support for dark mode
                const isDarkMode = document.body.classList.contains('vscode-dark');
                if (isDarkMode) {
                    document.body.classList.add('dark');
                }
            </script>
        </body>
        </html>
    `;
}

export function deactivate() {}
