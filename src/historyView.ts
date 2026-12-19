import { Revision } from './revisionStore';

/** Escapes text for use in HTML content and in double- or single-quoted attribute values. */
export function escapeHtml(unsafe: string): string {
    return unsafe
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

/** The last segment of a path, whichever separator it uses. */
function baseName(fileName: string): string {
    return fileName.split(/[\\/]/).pop() || fileName;
}

function revisionRow(revision: Revision, index: number): string {
    const number = index + 1;
    const title = revision.name ? escapeHtml(revision.name) : `Revision ${number}`;
    return `
            <li class="revision" data-revision-id="${escapeHtml(revision.id)}">
                <div class="info">
                    <div class="name-display">
                        <span class="name">${title}</span>
                        ${revision.name ? `<span class="number">(#${number})</span>` : ''}
                        <button class="icon" data-action="start-rename" title="Rename revision" aria-label="Rename revision">&#9998;</button>
                    </div>
                    <div class="name-edit" hidden>
                        <input type="text" class="name-input" value="${escapeHtml(revision.name ?? '')}" placeholder="Enter revision name" aria-label="Revision name">
                        <button data-action="save-rename">Save</button>
                        <button class="secondary" data-action="cancel-rename">Cancel</button>
                    </div>
                    <span class="timestamp">${escapeHtml(new Date(revision.timestamp).toLocaleString())}</span>
                </div>
                <div class="actions">
                    <button data-action="compare" title="Compare this revision with the current file">Compare</button>
                    <button class="secondary" data-action="compareWith" title="Compare this revision with another revision">Compare With&hellip;</button>
                    <button class="secondary" data-action="restore" title="Open this revision in a new tab">Open New Tab</button>
                    <button class="secondary" data-action="restoreInplace" title="Replace the file's content with this revision">Restore Here</button>
                    <button class="secondary" data-action="delete" title="Delete this revision">Delete</button>
                </div>
            </li>`;
}

/**
 * Builds the HTML of the history panel.
 *
 * Nothing is loaded from the network, and the content security policy only
 * allows the one style block and the one script block that carry `nonce`.
 * Everything that comes from the user (file name, revision names) is escaped,
 * and no value is ever placed inside script code: the script reads revision
 * ids and names back from the DOM.
 *
 * This module does not depend on the VS Code API, so it can be unit tested.
 */
export function getHistoryHtml(fileName: string, revisions: Revision[], nonce: string): string {
    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Revisions History</title>
    <style nonce="${nonce}">
        [hidden] { display: none !important; }
        body {
            padding: 16px;
            color: var(--vscode-foreground);
            font-family: var(--vscode-font-family);
            font-size: var(--vscode-font-size);
        }
        main { max-width: 56rem; margin: 0 auto; }
        h1 { font-size: 1.4em; font-weight: 600; margin: 0 0 16px; overflow-wrap: anywhere; }
        button {
            font: inherit;
            color: var(--vscode-button-foreground);
            background: var(--vscode-button-background);
            border: 1px solid var(--vscode-button-border, transparent);
            border-radius: 2px;
            padding: 4px 11px;
            cursor: pointer;
        }
        button:hover { background: var(--vscode-button-hoverBackground); }
        button:focus-visible, input:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 2px; }
        button.secondary {
            color: var(--vscode-button-secondaryForeground);
            background: var(--vscode-button-secondaryBackground);
        }
        button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
        button.icon {
            color: var(--vscode-descriptionForeground);
            background: transparent;
            border-color: transparent;
            padding: 0 4px;
        }
        button.icon:hover { color: var(--vscode-foreground); background: var(--vscode-toolbar-hoverBackground); }
        input {
            font: inherit;
            color: var(--vscode-input-foreground);
            background: var(--vscode-input-background);
            border: 1px solid var(--vscode-input-border, transparent);
            border-radius: 2px;
            padding: 3px 6px;
        }
        .revisions { list-style: none; margin: 16px 0 0; padding: 0; }
        .revision {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            justify-content: space-between;
            gap: 12px;
            padding: 12px;
            margin-bottom: 8px;
            border: 1px solid var(--vscode-widget-border, var(--vscode-panel-border, transparent));
            border-radius: 4px;
            background: var(--vscode-editorWidget-background);
        }
        .info { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
        .name-display, .name-edit, .actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
        .name { font-size: 1.1em; font-weight: 600; overflow-wrap: anywhere; }
        .empty { color: var(--vscode-descriptionForeground); margin-top: 16px; }
        .number, .timestamp { color: var(--vscode-descriptionForeground); font-size: 0.9em; }
    </style>
</head>
<body>
    <main>
        <h1>Revisions for ${escapeHtml(baseName(fileName))}</h1>
        <button class="secondary" data-action="cleanup">Clean Up Old Revisions</button>
        ${revisions.length === 0 ? '<p class="empty">This file has no revisions.</p>' : ''}
        <ul class="revisions">${revisions.map(revisionRow).join('')}
        </ul>
    </main>

    <script nonce="${nonce}">
        const vscode = acquireVsCodeApi();

        function showRename(row, editing) {
            row.querySelector('.name-display').hidden = editing;
            row.querySelector('.name-edit').hidden = !editing;
        }

        function saveRename(row) {
            const name = row.querySelector('.name-input').value.trim();
            vscode.postMessage({ command: 'rename', revisionId: row.dataset.revisionId, name: name });
        }

        document.addEventListener('click', event => {
            const button = event.target.closest('button[data-action]');
            if (!button) {
                return;
            }
            const action = button.dataset.action;
            if (action === 'cleanup') {
                vscode.postMessage({ command: 'cleanup' });
                return;
            }
            const row = button.closest('.revision');
            if (!row) {
                return;
            }
            if (action === 'start-rename') {
                const input = row.querySelector('.name-input');
                input.value = input.defaultValue;
                showRename(row, true);
                input.focus();
                input.select();
            } else if (action === 'cancel-rename') {
                showRename(row, false);
            } else if (action === 'save-rename') {
                saveRename(row);
            } else {
                vscode.postMessage({ command: action, revisionId: row.dataset.revisionId });
            }
        });

        document.addEventListener('keydown', event => {
            if (!event.target.classList || !event.target.classList.contains('name-input')) {
                return;
            }
            const row = event.target.closest('.revision');
            if (event.key === 'Enter') {
                event.preventDefault();
                saveRename(row);
            } else if (event.key === 'Escape') {
                event.preventDefault();
                showRename(row, false);
            }
        });
    </script>
</body>
</html>`;
}
