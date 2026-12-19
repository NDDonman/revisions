import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import { promisify } from 'util';
import * as zlib from 'zlib';

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

const INDEX_FILE = 'index.json';
const BLOB_DIR = 'blobs';
const BLOB_EXTENSION = '.gz';

export interface Revision {
    id: string;
    timestamp: number;
    /** SHA-256 of the snapshot content; also the name of the blob that holds it. */
    hash: string;
    name?: string;
}

interface FileIndex {
    version: 1;
    filePath: string;
    revisions: Revision[];
}

export interface AddSnapshotOptions {
    name?: string;
    timestamp?: number;
    /** Keep only the newest N revisions of this file after adding. */
    maxRevisions?: number;
}

export interface AddSnapshotResult {
    /** False when the content matched the latest revision and nothing was stored. */
    created: boolean;
    revision: Revision;
}

function sha256(value: string): string {
    return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function isNotFound(error: unknown): boolean {
    return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

/**
 * Stores the revision history of files on disk.
 *
 * Every revision is a full snapshot of the file, so no revision depends on
 * another: removing old revisions can never change the content of the ones
 * that are kept. Snapshots are compressed and stored once per distinct
 * content (keyed by hash), and the hash is checked again on every read.
 *
 * Layout, per tracked file:
 *   <root>/<sha256 of file path>/index.json        revision metadata
 *   <root>/<sha256 of file path>/blobs/<hash>.gz   snapshot contents
 *
 * This module does not depend on the VS Code API, so it can be unit tested.
 */
export class RevisionStore {
    private queue: Promise<unknown> = Promise.resolve();

    constructor(private readonly rootDir: string) {}

    /** Revisions of a file, oldest first. */
    async list(filePath: string): Promise<Revision[]> {
        return (await this.readIndex(this.dirFor(filePath), filePath)).revisions;
    }

    /**
     * Records the content of a file as a new revision.
     *
     * Content identical to the latest revision is skipped, unless a name is
     * given: a named snapshot is an explicit checkpoint and is always kept.
     */
    addSnapshot(filePath: string, content: string, options: AddSnapshotOptions = {}): Promise<AddSnapshotResult> {
        return this.enqueue(async () => {
            const dir = this.dirFor(filePath);
            const index = await this.readIndex(dir, filePath);
            const hash = sha256(content);

            const latest = index.revisions[index.revisions.length - 1];
            if (latest && latest.hash === hash && !options.name) {
                return { created: false, revision: latest };
            }

            const revision: Revision = {
                id: crypto.randomUUID(),
                timestamp: options.timestamp ?? Date.now(),
                hash
            };
            if (options.name) {
                revision.name = options.name;
            }

            // Write the content before the index so the index never points at a missing blob.
            await this.writeBlob(dir, hash, content);
            index.revisions.push(revision);
            if (options.maxRevisions !== undefined && index.revisions.length > options.maxRevisions) {
                index.revisions = index.revisions.slice(-Math.max(options.maxRevisions, 1));
            }
            await this.writeIndex(dir, index);
            await this.removeUnusedBlobs(dir, index);

            return { created: true, revision };
        });
    }

    /** Returns the exact content of a revision, or throws if it is missing or damaged. */
    async getContent(filePath: string, revisionId: string): Promise<string> {
        const dir = this.dirFor(filePath);
        const index = await this.readIndex(dir, filePath);
        const revision = index.revisions.find(candidate => candidate.id === revisionId);
        if (!revision) {
            throw new Error('This revision no longer exists.');
        }

        let content: string;
        try {
            const compressed = await fs.readFile(this.blobPath(dir, revision.hash));
            content = (await gunzip(compressed)).toString('utf8');
        } catch (error: unknown) {
            throw new Error(`The stored content of this revision could not be read: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (sha256(content) !== revision.hash) {
            throw new Error('The stored content of this revision is damaged and cannot be restored.');
        }
        return content;
    }

    /** Sets or clears (empty name) the name of a revision. Returns false if the revision does not exist. */
    rename(filePath: string, revisionId: string, name: string): Promise<boolean> {
        return this.enqueue(async () => {
            const dir = this.dirFor(filePath);
            const index = await this.readIndex(dir, filePath);
            const revision = index.revisions.find(candidate => candidate.id === revisionId);
            if (!revision) {
                return false;
            }
            if (name) {
                revision.name = name;
            } else {
                delete revision.name;
            }
            await this.writeIndex(dir, index);
            return true;
        });
    }

    /** Removes one revision. Returns false if it does not exist. */
    delete(filePath: string, revisionId: string): Promise<boolean> {
        return this.enqueue(async () => {
            const dir = this.dirFor(filePath);
            const index = await this.readIndex(dir, filePath);
            const kept = index.revisions.filter(candidate => candidate.id !== revisionId);
            if (kept.length === index.revisions.length) {
                return false;
            }
            if (kept.length === 0) {
                await fs.rm(dir, { recursive: true, force: true });
                return true;
            }
            index.revisions = kept;
            await this.writeIndex(dir, index);
            await this.removeUnusedBlobs(dir, index);
            return true;
        });
    }

    /** Keeps only the newest `maxRevisions` revisions of every file. Returns how many were removed. */
    trimAll(maxRevisions: number): Promise<number> {
        const keep = Math.max(maxRevisions, 1);
        return this.pruneAll(revisions => revisions.slice(-keep));
    }

    /** Removes every revision taken at or before `cutoffTime`. Returns how many were removed. */
    cleanupOlderThan(cutoffTime: number): Promise<number> {
        return this.pruneAll(revisions => revisions.filter(revision => revision.timestamp > cutoffTime));
    }

    private pruneAll(select: (revisions: Revision[]) => Revision[]): Promise<number> {
        return this.enqueue(async () => {
            let removed = 0;
            for (const dir of await this.trackedDirs()) {
                const index = await this.readIndex(dir);
                const kept = select(index.revisions);
                if (kept.length === index.revisions.length) {
                    continue;
                }
                removed += index.revisions.length - kept.length;
                if (kept.length === 0) {
                    await fs.rm(dir, { recursive: true, force: true });
                    continue;
                }
                index.revisions = kept;
                await this.writeIndex(dir, index);
                await this.removeUnusedBlobs(dir, index);
            }
            return removed;
        });
    }

    /** Runs tasks that modify the store one at a time, so overlapping saves cannot lose updates. */
    private enqueue<T>(task: () => Promise<T>): Promise<T> {
        const run = this.queue.then(task, task);
        this.queue = run.catch(() => undefined);
        return run;
    }

    private dirFor(filePath: string): string {
        return path.join(this.rootDir, sha256(filePath));
    }

    private blobPath(dir: string, hash: string): string {
        return path.join(dir, BLOB_DIR, hash + BLOB_EXTENSION);
    }

    private async trackedDirs(): Promise<string[]> {
        try {
            const entries = await fs.readdir(this.rootDir, { withFileTypes: true });
            return entries.filter(entry => entry.isDirectory()).map(entry => path.join(this.rootDir, entry.name));
        } catch (error: unknown) {
            if (isNotFound(error)) {
                return [];
            }
            throw error;
        }
    }

    private async readIndex(dir: string, filePath = ''): Promise<FileIndex> {
        let raw: string;
        try {
            raw = await fs.readFile(path.join(dir, INDEX_FILE), 'utf8');
        } catch (error: unknown) {
            if (isNotFound(error)) {
                return { version: 1, filePath, revisions: [] };
            }
            throw error;
        }
        const index = JSON.parse(raw) as FileIndex;
        if (!Array.isArray(index.revisions)) {
            throw new Error(`The revision index in ${dir} is not valid.`);
        }
        return index;
    }

    private async writeIndex(dir: string, index: FileIndex): Promise<void> {
        await fs.mkdir(dir, { recursive: true });
        await this.writeAtomically(path.join(dir, INDEX_FILE), JSON.stringify(index));
    }

    private async writeBlob(dir: string, hash: string, content: string): Promise<void> {
        const target = this.blobPath(dir, hash);
        try {
            await fs.access(target);
            return; // identical content is already stored
        } catch {
            // not stored yet
        }
        await fs.mkdir(path.dirname(target), { recursive: true });
        await this.writeAtomically(target, await gzip(Buffer.from(content, 'utf8')));
    }

    /** Writes to a temporary file and renames it, so a crash cannot leave a half-written file behind. */
    private async writeAtomically(target: string, data: string | Buffer): Promise<void> {
        const temporary = `${target}.${crypto.randomUUID()}.tmp`;
        await fs.writeFile(temporary, data);
        await fs.rename(temporary, target);
    }

    private async removeUnusedBlobs(dir: string, index: FileIndex): Promise<void> {
        const inUse = new Set(index.revisions.map(revision => revision.hash + BLOB_EXTENSION));
        let stored: string[];
        try {
            stored = await fs.readdir(path.join(dir, BLOB_DIR));
        } catch (error: unknown) {
            if (isNotFound(error)) {
                return;
            }
            throw error;
        }
        await Promise.all(stored
            .filter(fileName => !inUse.has(fileName))
            .map(fileName => fs.rm(path.join(dir, BLOB_DIR, fileName), { force: true })));
    }
}
