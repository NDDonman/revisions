import { diff_match_patch } from 'diff-match-patch';
import { RevisionStore } from './revisionStore';

/**
 * The format used up to version 0.5.1: revisions kept in the extension's
 * global state as a chain of patches on top of a base version.
 */
export interface LegacyRevision {
    diff: string;
    timestamp: number;
    name?: string;
}

export interface LegacyFileRevisions {
    [fileName: string]: {
        baseContent: string;
        revisions: LegacyRevision[];
    };
}

export interface LegacySnapshot {
    content: string;
    timestamp: number;
    name?: string;
}

export interface MigrationResult {
    files: number;
    revisions: number;
}

/**
 * Rebuilds the full content of every revision in a legacy patch chain.
 *
 * Stops at the first patch that does not apply: everything after it would be
 * built on wrong content, so it cannot be recovered.
 */
export function reconstructLegacyHistory(entry: LegacyFileRevisions[string], now = Date.now()): LegacySnapshot[] {
    const dmp = new diff_match_patch();
    const revisions = Array.isArray(entry.revisions) ? entry.revisions : [];

    // The base version had no timestamp of its own; it cannot be newer than the first revision.
    const snapshots: LegacySnapshot[] = [{
        content: entry.baseContent,
        timestamp: revisions[0]?.timestamp ?? now,
        name: 'Base Version'
    }];

    let content = entry.baseContent;
    for (const revision of revisions) {
        let applied: boolean[];
        try {
            [content, applied] = dmp.patch_apply(dmp.patch_fromText(revision.diff), content);
        } catch {
            break;
        }
        if (applied.includes(false)) {
            break;
        }
        const snapshot: LegacySnapshot = { content, timestamp: revision.timestamp };
        if (revision.name) {
            snapshot.name = revision.name;
        }
        snapshots.push(snapshot);
    }
    return snapshots;
}

/**
 * Copies legacy revisions into the store. Files that already have history in
 * the store are left alone, so running the migration twice is harmless.
 */
export async function migrateLegacyRevisions(legacy: LegacyFileRevisions, store: RevisionStore): Promise<MigrationResult> {
    const result: MigrationResult = { files: 0, revisions: 0 };

    for (const [fileName, entry] of Object.entries(legacy)) {
        if (!entry || typeof entry.baseContent !== 'string') {
            continue;
        }
        if ((await store.list(fileName)).length > 0) {
            continue;
        }
        for (const snapshot of reconstructLegacyHistory(entry)) {
            const { created } = await store.addSnapshot(fileName, snapshot.content, {
                name: snapshot.name,
                timestamp: snapshot.timestamp
            });
            if (created) {
                result.revisions++;
            }
        }
        result.files++;
    }
    return result;
}
