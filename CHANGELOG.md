# Change Log

All notable changes to the "revisions" extension will be documented in this file.

## [Unreleased]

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

## [Released]

- Initial release : 9/25/2024
