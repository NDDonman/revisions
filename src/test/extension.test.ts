import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import type { RevisionsApi } from '../extension';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Waits until `condition` holds, failing with `message` if it never does. */
async function waitFor(condition: () => Promise<boolean>, message: string, timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!(await condition())) {
        if (Date.now() > deadline) {
            assert.fail(message);
        }
        await sleep(50);
    }
}

suite('Extension', () => {
    let api: RevisionsApi;
    let dir: string;

    const settings = () => vscode.workspace.getConfiguration('revisions');
    const setSetting = (name: string, value: unknown) => settings().update(name, value, vscode.ConfigurationTarget.Global);

    suiteSetup(async () => {
        const extension = vscode.extensions.getExtension<RevisionsApi>('Rewalnerski-kdbvr.revisions');
        assert.ok(extension, 'extension is not installed in the test host');
        api = await extension.activate();
        dir = await fs.mkdtemp(path.join(os.tmpdir(), 'revisions-extension-'));
    });

    suiteTeardown(async () => {
        await setSetting('exclude', undefined);
        await setSetting('autoSnapshotOnSave', undefined);
        await vscode.commands.executeCommand('workbench.action.closeAllEditors');
        await fs.rm(dir, { recursive: true, force: true });
    });

    /** Opens a new file in the editor and returns a function that edits and saves it. */
    async function openFile(name: string): Promise<{ fileName: string; editAndSave: (text: string) => Promise<void> }> {
        const filePath = path.join(dir, name);
        await fs.writeFile(filePath, '');
        const document = await vscode.workspace.openTextDocument(filePath);
        await vscode.window.showTextDocument(document, { preview: false });
        return {
            fileName: document.fileName,
            editAndSave: async (text: string) => {
                // Edit the document, not an editor: the editor may have been replaced by another file.
                const edit = new vscode.WorkspaceEdit();
                edit.insert(document.uri, new vscode.Position(0, 0), text);
                assert.strictEqual(await vscode.workspace.applyEdit(edit), true, 'the file could not be edited');
                assert.strictEqual(await document.save(), true, 'the file could not be saved');
            }
        };
    }

    const revisionCount = async (fileName: string) => (await api.store.list(fileName)).length;

    test('registers its commands', async () => {
        const commands = await vscode.commands.getCommands(true);
        for (const command of ['revisions.createSnapshot', 'revisions.viewHistory', 'revisions.cleanupRevisions']) {
            assert.ok(commands.includes(command), `${command} is not registered`);
        }
    });

    test('contributes its settings with their defaults', () => {
        assert.strictEqual(settings().get('maxRevisionsPerFile'), 50);
        assert.strictEqual(settings().get('autoSnapshotOnSave'), true);
        assert.deepStrictEqual(settings().get('exclude'), ['**/node_modules/**', '**/.git/**']);
        assert.strictEqual(settings().get('retentionDays'), 0);
    });

    test('saving a file takes a snapshot with its content', async function () {
        this.timeout(20000);
        const file = await openFile('saved.txt');

        await file.editAndSave('first ');
        await waitFor(async () => await revisionCount(file.fileName) === 1, 'no snapshot was taken on the first save');
        await file.editAndSave('second ');
        await waitFor(async () => await revisionCount(file.fileName) === 2, 'no snapshot was taken on the second save');

        const revisions = await api.store.list(file.fileName);
        assert.strictEqual(await api.store.getContent(file.fileName, revisions[0].id), 'first ');
        assert.strictEqual(await api.store.getContent(file.fileName, revisions[1].id), 'second first ');
    });

    test('files matching revisions.exclude are not snapshotted on save', async function () {
        this.timeout(20000);
        await setSetting('exclude', ['**/*.ignored']);
        const excluded = await openFile('notes.ignored');
        const included = await openFile('notes.txt');

        await excluded.editAndSave('skipped');
        await included.editAndSave('kept');

        // The included file was saved last, so once it has a snapshot the excluded save has been handled too.
        await waitFor(async () => await revisionCount(included.fileName) === 1, 'the included file was not snapshotted');
        assert.strictEqual(await revisionCount(excluded.fileName), 0);
    });

    test('nothing is snapshotted on save when autoSnapshotOnSave is off', async function () {
        this.timeout(20000);
        const file = await openFile('manual-only.txt');

        await setSetting('autoSnapshotOnSave', false);
        await file.editAndSave('not recorded ');
        await sleep(500);
        assert.strictEqual(await revisionCount(file.fileName), 0);

        await setSetting('autoSnapshotOnSave', true);
        await file.editAndSave('recorded ');
        await waitFor(async () => await revisionCount(file.fileName) === 1, 'no snapshot was taken after turning the setting back on');
    });
});
