# Revisions - VS Code Extension

Revisions keeps a history of your files as you work, so you can name a checkpoint, compare any earlier version with what you have now, and get it back.

## Features

- **Automatic snapshots**: a snapshot is taken every time you save a file that has changed.
- **Named snapshots**: take a snapshot yourself at any time and give it a name, such as "Before refactoring".
- **View history**: see every revision of a file, with its name and time.
- **Compare**: open a diff between any revision and the current file, or between any two revisions.
- **Restore**: open a revision in a new tab, or put it back into the current editor.
- **Rename**: name or rename any revision from the history panel.
- **Delete**: remove a single revision you no longer need.
- **Clean up**: remove revisions older than a number of days, by hand or automatically.

## Installation

1. Open VS Code
2. Go to the Extensions view (Ctrl+Shift+X or Cmd+Shift+X on macOS)
3. Search for "Revisions"
4. Click Install

Alternatively, install from a `.vsix` file:

1. Download the `.vsix` file from the [releases page](https://github.com/NDDonman/revisions/releases)
2. In VS Code, go to the Extensions view
3. Click on the "..." at the top of the Extensions view and select "Install from VSIX..."
4. Select the downloaded `.vsix` file

## Usage

All commands are in the command palette (Ctrl+Shift+P or Cmd+Shift+P on macOS).

### Creating a snapshot

- Snapshots are taken automatically when you save. A short message in the status bar confirms each one. Saving a file without changing it does not create a revision.
- To take one yourself, run **Revisions: Create Snapshot**. You can give it a name, or leave the name empty. A named snapshot is always kept, even if the file has not changed since the last one.

### Viewing history

1. Open the file.
2. Run **Revisions: View History**.
3. A panel opens beside the editor listing the file's revisions, oldest first. It updates as new snapshots are taken.

Each revision in the panel has these actions:

| Action | What it does |
|---|---|
| **Compare** | Opens a diff between that revision and the current file |
| **Compare With…** | Lets you pick another revision and opens a diff between the two |
| **Open New Tab** | Opens the revision's content in a new, unsaved tab |
| **Restore Here** | Replaces the content of the file with the revision, after asking you to confirm. The file is not saved until you save it, and the change can be undone |
| **Delete** | Removes that revision, after asking you to confirm. This cannot be undone |
| Pencil icon | Names or renames the revision. Save an empty name to remove it |

### Cleaning up old revisions

1. Run **Revisions: Clean Up Old Revisions**, or use the button in the history panel.
2. Enter a number of days and confirm. Revisions older than that are removed, for all files.

## Configuration

| Setting | Default | Description |
|---|---|---|
| `revisions.maxRevisionsPerFile` | `50` | Maximum number of revisions kept per file (1 to 1000). When the limit is reached, the oldest revisions are removed |
| `revisions.autoSnapshotOnSave` | `true` | Take a snapshot every time a file is saved. When off, snapshots are only taken with **Revisions: Create Snapshot** |
| `revisions.exclude` | `["**/node_modules/**", "**/.git/**"]` | Glob patterns of files that are not snapshotted on save. You can still snapshot them with **Revisions: Create Snapshot** |
| `revisions.retentionDays` | `0` | Automatically remove revisions older than this many days, when VS Code starts and when settings change. `0` keeps revisions until the per-file limit is reached |

## Good to know

- Files larger than 1 MB are not snapshotted. A note in the status bar tells you when a save was skipped for this reason.
- Revisions are stored on your machine, in the extension's storage folder inside your VS Code user data. Nothing is sent anywhere.
- History is kept per file path. A file that is renamed or moved starts a new history.
- Each revision is a complete, compressed copy of the file whose integrity is checked whenever it is read.

## Contributing

Contributions are welcome! Please feel free to submit a Pull Request.

```
npm install
npm run compile   # build
npm run lint
npm test          # runs the tests inside VS Code
```

## License

This project is licensed under the MIT License.

## Support

If you encounter any problems or have any suggestions, please open an issue on the [GitHub repository](https://github.com/NDDonman/revisions/issues).
