import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { RevisionStore } from '../revisionStore';

const FILE = '/project/src/example.ts';
const OTHER_FILE = '/project/src/other.ts';

/** Every blob file under the store, across all tracked files. */
async function blobFiles(root: string): Promise<string[]> {
    const found: string[] = [];
    for (const dir of await fs.readdir(root)) {
        const blobDir = path.join(root, dir, 'blobs');
        for (const name of await fs.readdir(blobDir)) {
            found.push(path.join(blobDir, name));
        }
    }
    return found;
}

suite('RevisionStore', () => {
    let root: string;
    let store: RevisionStore;

    setup(async () => {
        root = await fs.mkdtemp(path.join(os.tmpdir(), 'revisions-store-'));
        store = new RevisionStore(root);
    });

    teardown(async () => {
        await fs.rm(root, { recursive: true, force: true });
    });

    test('a file with no history has no revisions', async () => {
        assert.deepStrictEqual(await store.list(FILE), []);
    });

    test('returns the exact content of every revision', async () => {
        const contents = ['', 'one\n', 'one\ntwo\n', 'héllo ✓ 🚀\r\n\ttabs and "quotes"\n'];
        for (const [index, content] of contents.entries()) {
            await store.addSnapshot(FILE, content, { timestamp: index + 1 });
        }

        const revisions = await store.list(FILE);
        assert.strictEqual(revisions.length, contents.length);
        for (const [index, revision] of revisions.entries()) {
            assert.strictEqual(await store.getContent(FILE, revision.id), contents[index]);
        }
    });

    test('keeps the history of different files apart', async () => {
        await store.addSnapshot(FILE, 'first file');
        await store.addSnapshot(OTHER_FILE, 'second file');

        const [revision] = await store.list(FILE);
        const [otherRevision] = await store.list(OTHER_FILE);
        assert.strictEqual(await store.getContent(FILE, revision.id), 'first file');
        assert.strictEqual(await store.getContent(OTHER_FILE, otherRevision.id), 'second file');
    });

    test('skips a snapshot when nothing changed', async () => {
        const first = await store.addSnapshot(FILE, 'same');
        const second = await store.addSnapshot(FILE, 'same');

        assert.strictEqual(first.created, true);
        assert.strictEqual(second.created, false);
        assert.strictEqual(second.revision.id, first.revision.id);
        assert.strictEqual((await store.list(FILE)).length, 1);
    });

    test('keeps a named snapshot even when nothing changed', async () => {
        await store.addSnapshot(FILE, 'same');
        const named = await store.addSnapshot(FILE, 'same', { name: 'Before refactoring' });

        assert.strictEqual(named.created, true);
        const revisions = await store.list(FILE);
        assert.strictEqual(revisions.length, 2);
        assert.strictEqual(revisions[1].name, 'Before refactoring');
    });

    test('records content again after it changed and changed back', async () => {
        await store.addSnapshot(FILE, 'A');
        await store.addSnapshot(FILE, 'B');
        await store.addSnapshot(FILE, 'A');

        assert.strictEqual((await store.list(FILE)).length, 3);
        // Identical content is stored once.
        assert.strictEqual((await blobFiles(root)).length, 2);
    });

    test('trimming on add keeps the newest revisions with their exact content', async () => {
        const contents = ['line one\n', 'line one\nline two\n', 'line one\nline two\nline three\n', 'line one\nline two\nline three\nline four\n'];
        for (const content of contents) {
            await store.addSnapshot(FILE, content, { maxRevisions: 2 });
        }

        const revisions = await store.list(FILE);
        assert.strictEqual(revisions.length, 2);
        assert.strictEqual(await store.getContent(FILE, revisions[0].id), contents[2]);
        assert.strictEqual(await store.getContent(FILE, revisions[1].id), contents[3]);
        assert.strictEqual((await blobFiles(root)).length, 2);
    });

    test('trimAll keeps the newest revisions of every file with their exact content', async () => {
        for (const content of ['a1', 'a2', 'a3']) {
            await store.addSnapshot(FILE, content);
        }
        for (const content of ['b1', 'b2']) {
            await store.addSnapshot(OTHER_FILE, content);
        }

        const removed = await store.trimAll(1);

        assert.strictEqual(removed, 3);
        const [kept] = await store.list(FILE);
        const [otherKept] = await store.list(OTHER_FILE);
        assert.strictEqual(await store.getContent(FILE, kept.id), 'a3');
        assert.strictEqual(await store.getContent(OTHER_FILE, otherKept.id), 'b2');
    });

    test('trimming keeps content that a remaining revision still uses', async () => {
        await store.addSnapshot(FILE, 'A');
        await store.addSnapshot(FILE, 'B');
        await store.addSnapshot(FILE, 'A');

        await store.trimAll(1);

        const [kept] = await store.list(FILE);
        assert.strictEqual(await store.getContent(FILE, kept.id), 'A');
        assert.strictEqual((await blobFiles(root)).length, 1);
    });

    test('cleanup removes old revisions and leaves newer ones intact', async () => {
        await store.addSnapshot(FILE, 'old', { timestamp: 100 });
        await store.addSnapshot(FILE, 'older but equal to cutoff', { timestamp: 200 });
        await store.addSnapshot(FILE, 'new', { timestamp: 300 });

        const removed = await store.cleanupOlderThan(200);

        assert.strictEqual(removed, 2);
        const revisions = await store.list(FILE);
        assert.strictEqual(revisions.length, 1);
        assert.strictEqual(await store.getContent(FILE, revisions[0].id), 'new');
    });

    test('cleanup counts and removes files whose revisions are all old', async () => {
        await store.addSnapshot(FILE, 'old', { timestamp: 100 });
        await store.addSnapshot(OTHER_FILE, 'new', { timestamp: 300 });

        const removed = await store.cleanupOlderThan(200);

        assert.strictEqual(removed, 1);
        assert.deepStrictEqual(await store.list(FILE), []);
        assert.strictEqual((await store.list(OTHER_FILE)).length, 1);
        assert.strictEqual((await fs.readdir(root)).length, 1);
    });

    test('cleanup keeps a file that only has one recent revision', async () => {
        await store.addSnapshot(FILE, 'just saved', { timestamp: 300 });

        const removed = await store.cleanupOlderThan(200);

        assert.strictEqual(removed, 0);
        assert.strictEqual((await store.list(FILE)).length, 1);
    });

    test('cleanup and trim do nothing on an empty store', async () => {
        assert.strictEqual(await store.cleanupOlderThan(Date.now()), 0);
        assert.strictEqual(await store.trimAll(1), 0);
    });

    test('renames and clears the name of a revision', async () => {
        const { revision } = await store.addSnapshot(FILE, 'content');

        assert.strictEqual(await store.rename(FILE, revision.id, "Bob's fix"), true);
        assert.strictEqual((await store.list(FILE))[0].name, "Bob's fix");

        assert.strictEqual(await store.rename(FILE, revision.id, ''), true);
        assert.strictEqual((await store.list(FILE))[0].name, undefined);

        assert.strictEqual(await store.rename(FILE, 'no-such-revision', 'name'), false);
    });

    test('deletes one revision and leaves the others intact', async () => {
        const first = await store.addSnapshot(FILE, 'first');
        const second = await store.addSnapshot(FILE, 'second');
        const third = await store.addSnapshot(FILE, 'third');

        assert.strictEqual(await store.delete(FILE, second.revision.id), true);

        const revisions = await store.list(FILE);
        assert.deepStrictEqual(revisions.map(revision => revision.id), [first.revision.id, third.revision.id]);
        assert.strictEqual(await store.getContent(FILE, first.revision.id), 'first');
        assert.strictEqual(await store.getContent(FILE, third.revision.id), 'third');
        assert.strictEqual((await blobFiles(root)).length, 2);
        await assert.rejects(store.getContent(FILE, second.revision.id), /no longer exists/);
    });

    test('deleting a revision keeps content another revision still uses', async () => {
        const first = await store.addSnapshot(FILE, 'A');
        await store.addSnapshot(FILE, 'B');
        const third = await store.addSnapshot(FILE, 'A');

        await store.delete(FILE, first.revision.id);

        assert.strictEqual(await store.getContent(FILE, third.revision.id), 'A');
    });

    test('deleting the last revision removes the file from the store', async () => {
        const { revision } = await store.addSnapshot(FILE, 'only');

        assert.strictEqual(await store.delete(FILE, revision.id), true);

        assert.deepStrictEqual(await store.list(FILE), []);
        assert.deepStrictEqual(await fs.readdir(root), []);
    });

    test('deleting a revision that does not exist changes nothing', async () => {
        await store.addSnapshot(FILE, 'content');

        assert.strictEqual(await store.delete(FILE, 'no-such-revision'), false);
        assert.strictEqual(await store.delete(OTHER_FILE, 'no-such-revision'), false);
        assert.strictEqual((await store.list(FILE)).length, 1);
    });

    test('history survives a restart', async () => {
        const { revision } = await store.addSnapshot(FILE, 'persisted', { name: 'checkpoint' });

        const reopened = new RevisionStore(root);
        const revisions = await reopened.list(FILE);

        assert.strictEqual(revisions.length, 1);
        assert.strictEqual(revisions[0].name, 'checkpoint');
        assert.strictEqual(await reopened.getContent(FILE, revision.id), 'persisted');
    });

    test('overlapping snapshots are all recorded in order', async () => {
        const contents = Array.from({ length: 20 }, (_, index) => `version ${index}`);

        await Promise.all(contents.map(content => store.addSnapshot(FILE, content)));

        const revisions = await store.list(FILE);
        assert.strictEqual(revisions.length, contents.length);
        for (const [index, revision] of revisions.entries()) {
            assert.strictEqual(await store.getContent(FILE, revision.id), contents[index]);
        }
    });

    test('refuses to return a revision that does not exist', async () => {
        await store.addSnapshot(FILE, 'content');
        await assert.rejects(store.getContent(FILE, 'no-such-revision'), /no longer exists/);
    });

    test('refuses to return damaged content instead of returning wrong text', async () => {
        const { revision } = await store.addSnapshot(FILE, 'original');
        const { revision: other } = await store.addSnapshot(FILE, 'something else');

        // Swap the stored content of one revision for another's: readable, but not what was saved.
        const blobs = await blobFiles(root);
        const blobOf = (hash: string) => blobs.find(file => path.basename(file).startsWith(hash))!;
        await fs.copyFile(blobOf(other.hash), blobOf(revision.hash));

        await assert.rejects(store.getContent(FILE, revision.id), /damaged/);
    });

    test('reports unreadable content', async () => {
        const { revision } = await store.addSnapshot(FILE, 'original');
        const [blob] = await blobFiles(root);
        await fs.writeFile(blob, 'not gzip data');

        await assert.rejects(store.getContent(FILE, revision.id), /could not be read/);
    });
});
