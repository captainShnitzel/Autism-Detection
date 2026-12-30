# Clinician review backup and recovery · 0.3.9

## What the reviewer sees

Wait for **טיוטה נשמרה** or **הבדיקה הושלמה** after submitting a change. A red warning means the server has not confirmed the full save. The edit may already be in the database. Do not enter it a second time.

- Keep the tab open. The editor blocks further edits and retries a temporary failure after 2, 4, 8, 16 and then 30 seconds, or on reconnect. The same request ID prevents duplicate changes.
- On a reload or a MERCURY restart, sign back in using the same account, browser profile and site address. Open the same review and recording. Choose **ניסיון נוסף** to check or submit the pending edit. Editing someone else's review requires renewed confirmation.
- Another reviewer's change can produce a conflict. The editor shows the pending operation and does not overwrite the newer revision. Record the details privately before discarding the local copy and comparing against the saved version. Discarding never undoes a server commit.
- The browser encrypts submitted, unconfirmed operations with AES-GCM. It removes the pending entry on confirmation, explicit discard or rejection as invalid. Entries expire after seven days and are cleared on a later visit. Recovery needs the host's original pending.key and the same reviewer, role, clip and source snapshot. Local preview shares one local identity. Use a private workstation.
- The retry store excludes footage and authentication tokens. It does not save unfinished forms. A browser that blocks storage can retry only while the tab stays open. Closing a private window, clearing site data or losing the browser device can destroy unsent work.

## Upgrade MERCURY

Stop the dedicated Funnel first and close both applications once reviewers have no outstanding changes. Preserve a private offline copy of the entire existing clinician folder with the apps closed. Follow the [worktree upgrade](README.md#upgrade-from-a-previous-local-clinician-installation). Start the new clinician service from this branch, refresh old tabs and check the queue locally before allowing remote access. Avoid running mixed versions against the same folder.

Use **Start-Clinician.cmd** option **1** to rehearse with generated data. After the video loads, set the browser network to offline, submit one change, wait for the warning and reconnect. Verify a single saved event after a reload. This rehearsal uses its own temporary folder.

## Where saved annotations live

The default folder is `%LOCALAPPDATA%\Gaze Review\clinician`. With a custom data root use its clinician subfolder. The database is review.sqlite3. The server keeps edits, audit entries and reviewer roles in one transaction with SQLite synchronous EXTRA. The backup runs under a fresh writer lock, after commit. Other writes may be included. A successful save requires backup and JSON publication. An interruption after commit can leave a durable change without an acknowledgement. A retry or service startup rebuilds the exports. Only combine the four generated JSON files when their snapshotId values match.

The review-backups directory stores private SQLite generations including drafts, completed reviews, queue membership, playback paths, reviewer IDs and history. Each new backup uses the SQLite backup API, a temporary file, integrity and JSON checks, a SHA-256 checksum in the filename and an atomic rename. Unchanged data normally reuses the newest verified copy. The retention policy keeps the last 32 generations and the newest copy from each of the last 14 represented UTC dates. Older managed copies may be deleted. Keep separate archives for permanent research baselines. An interrupted backup can leave a .part file, which the recovery tool ignores.

## Protection against drive failure

Local generations share the failure domain of the system drive. To add a mirror, create a dedicated empty folder on a different approved encrypted local drive. Place its absolute path on one line in a UTF-8 file named backup-drive.txt in the private clinician folder. Example contents follow.

    E:\GazeReviewPrivate\MercuryBackups

Use a dedicated destination per database. The same retention policy applies to matching backup filenames there. The app does not encrypt SQLite files. Restrict access to both folders and keep separately protected offline backups of the full host data including pending.key, account pins, private Google settings and media. The database snapshots do not include those files or videos. A mirror is not protection against every shared failure.

Restart locally and verify the mirror. A missing configured path, full disk or failed verification blocks a successful acknowledgement and can prevent startup. Reconnect the drive or fix permissions and retry. To deliberately resume with local backups only, stop both applications and move backup-drive.txt out of the clinician folder. If the original database is intact, retry the save or restart first. Do not roll back a healthy database for an export or mirror error.

## Offline recovery on Windows

1. Stop the Funnel and both applications. Keep the damaged folder intact, including any SQLite journal, WAL and SHM files. Never put a backup over an open database.
2. Run **Restore-Clinician.cmd**. For a mirror, run `.\Restore-Clinician.cmd --from-dir "E:\GazeReviewPrivate\MercuryBackups"`. Use `--data-dir` to specify a custom parent root. The command checks each backup, skips damaged copies and lists the newest first in UTC. Select a verified generation.
3. The tool writes a new Recovered-YYYYMMDD-HHMMSS folder inside the data root, rebuilds JSON and prints the path. Inspect that copy with `.\Start-Clinician.cmd local --data-dir "FULL_PATH_TO_RECOVERED_FOLDER"`. Do not start the Funnel. Check active assignments, withdrawn recordings, latest revisions, playback and independent reviews. The preview edits this separate copy. A restored generation can predate withdrawals or later corrections.
4. Once verified, close the preview. With all services still stopped, move the original clinician folder intact to a private quarantine location. Move the recovered clinician subfolder into its place. Preserve the original protected playback directory at its expected path. Restore trusted Google settings, reviewer account pins, pending.key and any mirror configuration separately. Keep the original backup generations in quarantine. Never mix the old database or journal files with the replacement.
5. Restart locally. Verify a new backup and matching JSON snapshot IDs, recheck access and clip assignments, then resume remote review. Check any pending submissions against the restored state before retrying them. If verification fails, keep the site offline and retain both copies.

The application does not automatically roll back, publish recovered videos, or reconnect the Funnel. A process interruption test cannot guarantee that storage hardware honors every power-loss flush.
