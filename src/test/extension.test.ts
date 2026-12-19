import * as assert from 'assert';
import * as vscode from 'vscode';

suite('Extension', () => {
    test('activates and registers its commands', async () => {
        const extension = vscode.extensions.getExtension('Rewalnerski-kdbvr.revisions');
        assert.ok(extension, 'extension is not installed in the test host');

        await extension.activate();

        const commands = await vscode.commands.getCommands(true);
        for (const command of ['revisions.createSnapshot', 'revisions.viewHistory', 'revisions.cleanupRevisions']) {
            assert.ok(commands.includes(command), `${command} is not registered`);
        }
    });
});
