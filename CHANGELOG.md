# Change Log

All notable changes to the "revisions" extension will be documented in this file.

## [Unreleased]

### Added

- Compare any two revisions of a file with the new "Compare With…" action.
- Delete a single revision from the history panel.
- `revisions.autoSnapshotOnSave` setting to turn snapshots on save off.
- `revisions.exclude` setting: glob patterns of files that are not snapshotted on save. `node_modules` and `.git` are excluded by default.
- `revisions.retentionDays` setting to remove old revisions automatically.

### Changed

- "Restore Here" asks for confirmation before replacing the file's content, and works even if the file's editor was closed after the history panel was opened.
- Comparing shows the revision as a read-only document instead of an untitled, editable one.
- The history panel updates when a snapshot is taken, renamed, deleted or cleaned up. Opening the history of a file whose panel is already open brings that panel forward.
- A note in the status bar says when a file was not snapshotted because it is larger than 1 MB.

## [0.6.0] - 2026-12-19

### Fixed

- Revisions could come back with wrong content after old revisions were trimmed or cleaned up. Every revision is now a full, independent snapshot whose content is verified when it is read.
- Cleaning up old revisions no longer removes files that only had a recent first snapshot.
- Automatic snapshots on save now start as soon as VS Code has loaded. Previously they only started after a Revisions command had been run.
- A file name or revision name containing HTML could run script in the history panel, and a revision name containing an apostrophe broke its rename button.

### Changed

- Revisions are stored as compressed files in the extension's storage folder instead of in VS Code's global state. Existing revisions are migrated automatically the first time the extension starts.
- Saving a file without changing it no longer creates a revision.
- The history panel follows the VS Code theme, works offline, and no longer loads anything from the network.
- A snapshot taken on save is confirmed briefly in the status bar instead of with a notification.
- The first snapshot of a file is now a regular revision, so it can be named and has a timestamp. The separate "Base Version" entry is gone.

## Initial release - 2024-09-25
