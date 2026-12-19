import * as assert from 'assert';
import { diff_match_patch } from 'diff-match-patch';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { LegacyFileRevisions, migrateLegacyRevisions, reconstructLegacyHistory } from '../legacyMigration';
import { RevisionStore } from '../revisionStore';

const FILE = '/project/src/example.ts';

/** Builds a history the way version 0.5.1 stored it: a base plus a chain of patches. */
function legacyEntry(versions: string[], names: (string | undefined)[] = []): LegacyFileRevisions[string] {
    const dmp = new diff_match_patch();
    const revisions = versions.slice(1).map((content, index) => {
        const diff = dmp.diff_main(versions[index], content);
        dmp.diff_cleanupSemantic(diff);
        return {
            diff: dmp.patch_toText(dmp.patch_make(diff)),
            timestamp: 1000 + index,
            name: names[index]
        };
    });
    return { baseContent: versions[0], revisions };
}

suite('Legacy migration', () => {
    let root: string;
    let store: RevisionStore;

    setup(async () => {
        root = await fs.mkdtemp(path.join(os.tmpdir(), 'revisions-migration-'));
        store = new RevisionStore(root);
    });

    teardown(async () => {
        await fs.rm(root, { recursive: true, force: true });
    });

    test('rebuilds the full content of every legacy revision', () => {
        const versions = ['one\n', 'one\ntwo\n', 'one\n2\nthree\n'];

        const snapshots = reconstructLegacyHistory(legacyEntry(versions, [undefined, 'named']));

        assert.deepStrictEqual(snapshots.map(snapshot => snapshot.content), versions);
        assert.deepStrictEqual(snapshots.map(snapshot => snapshot.name), ['Base Version', undefined, 'named']);
        assert.deepStrictEqual(snapshots.map(snapshot => snapshot.timestamp), [1000, 1000, 1001]);
    });

    test('a file with only a base version becomes one snapshot', () => {
        const snapshots = reconstructLegacyHistory({ baseContent: 'only base', revisions: [] }, 42);

        assert.deepStrictEqual(snapshots, [{ content: 'only base', timestamp: 42, name: 'Base Version' }]);
    });

    test('stops at a patch that no longer applies', () => {
        const entry = legacyEntry([
            'the quick brown fox jumps over the lazy dog\nkeep\n',
            'keep\n',
            'keep\nmore\n'
        ]);
        entry.baseContent = '0123456789'.repeat(8);

        const snapshots = reconstructLegacyHistory(entry);

        assert.strictEqual(snapshots.length, 1);
    });

    test('stops at a patch that cannot be parsed', () => {
        const entry = legacyEntry(['one\n', 'one\ntwo\n']);
        entry.revisions[0].diff = 'this is not a patch';

        assert.strictEqual(reconstructLegacyHistory(entry).length, 1);
    });

    test('moves legacy revisions into the store', async () => {
        const versions = ['one\n', 'one\ntwo\n', 'one\ntwo\nthree\n'];

        const result = await migrateLegacyRevisions({ [FILE]: legacyEntry(versions, [undefined, 'named']) }, store);

        assert.deepStrictEqual(result, { files: 1, revisions: 3 });
        const revisions = await store.list(FILE);
        assert.deepStrictEqual(revisions.map(revision => revision.name), ['Base Version', undefined, 'named']);
        for (const [index, revision] of revisions.entries()) {
            assert.strictEqual(await store.getContent(FILE, revision.id), versions[index]);
        }
    });

    test('drops legacy revisions that changed nothing', async () => {
        const result = await migrateLegacyRevisions({ [FILE]: legacyEntry(['same\n', 'same\n', 'changed\n']) }, store);

        assert.deepStrictEqual(result, { files: 1, revisions: 2 });
    });

    test('running the migration twice does not duplicate history', async () => {
        const legacy = { [FILE]: legacyEntry(['one\n', 'one\ntwo\n']) };

        await migrateLegacyRevisions(legacy, store);
        const second = await migrateLegacyRevisions(legacy, store);

        assert.deepStrictEqual(second, { files: 0, revisions: 0 });
        assert.strictEqual((await store.list(FILE)).length, 2);
    });

    test('ignores malformed legacy entries', async () => {
        const legacy = { [FILE]: { revisions: [] } } as unknown as LegacyFileRevisions;

        assert.deepStrictEqual(await migrateLegacyRevisions(legacy, store), { files: 0, revisions: 0 });
    });
});
