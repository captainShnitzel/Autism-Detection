"""Offline recovery and verified generations of the private annotation database."""
import hashlib
import os
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
import re
import shutil
import sqlite3
import tempfile

DB = "review.sqlite3"
FOLDER = "review-backups"
PATTERN = re.compile(r"review-(\d{8})T\d{12}Z-([0-9a-f]{64})\.sqlite3")
RECENT, DAYS = 32, 14


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def sync_dir(folder):
    if os.name != "nt":
        fd = os.open(folder, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def publish(source, dest):
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes
        move = ctypes.WinDLL("kernel32", use_last_error=True).MoveFileExW
        move.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD]
        move.restype = wintypes.BOOL
        if not move(str(source), str(dest), 0x1 | 0x8):  # REPLACE_EXISTING, WRITE_THROUGH
            raise ctypes.WinError(ctypes.get_last_error())
    else:
        os.replace(source, dest)
        sync_dir(dest.parent)


def readonly(path):
    return closing(sqlite3.connect(path.resolve().as_uri()+"?mode=ro", uri=True, timeout=12))


def check_db(db):
    if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
        raise sqlite3.DatabaseError("Review database integrity check failed.")
    for table, field in (("clips", "body"), ("history", "payload"), ("review_sets", "progress")):
        if db.execute(f"SELECT 1 FROM {table} WHERE NOT json_valid({field}) LIMIT 1").fetchone():
            raise sqlite3.DatabaseError("Invalid saved review data.")
    db.execute("SELECT actor_role,review_role FROM review_history LIMIT 0")
    return db.execute("SELECT count(*) FROM clips").fetchone()[0]


def verify(path):
    match = PATTERN.fullmatch(path.name)
    if not match or path.is_symlink() or digest(path) != match[2]:
        raise OSError("Invalid backup name or checksum.")
    with readonly(path) as db:
        return check_db(db)


def generations(folder):
    return sorted((p for p in folder.iterdir() if PATTERN.fullmatch(p.name)
                   and not p.is_symlink() and p.is_file()), reverse=True)


def prune(folder):
    files = generations(folder)
    days = set()
    for i, path in enumerate(files):
        day = PATTERN.fullmatch(path.name)[1]
        if day not in days and len(days) < DAYS:
            days.add(day)
        elif i >= RECENT:
            try:
                path.unlink()
            except OSError:
                pass  # A viewer may hold a Windows file open. Try next time.


def temp_path(folder):
    with tempfile.NamedTemporaryFile(dir=folder, prefix=".review-", suffix=".part", delete=False) as f:
        return Path(f.name)


def flush(path):
    with path.open("r+b") as stream:
        os.fsync(stream.fileno())


def snapshot(root):
    """Called under the exporter's BEGIN IMMEDIATE, after the edit committed.

    A second, read-only connection sees a stable committed state. Never copy
    a running database with file operations or back up only its JSON exports.
    """
    folder = root/FOLDER
    folder.mkdir(mode=0o700, exist_ok=True)
    temp = temp_path(folder)
    try:
        with readonly(root/DB) as source, closing(sqlite3.connect(temp)) as target:
            source.backup(target)
            count = check_db(target)
        if not count:
            if generations(folder):
                raise OSError("Empty review store with existing backups. Inspect offline.")
            return
        flush(temp)
        checksum = digest(temp)
        files = generations(folder)
        if files and PATTERN.fullmatch(files[0].name)[2] == checksum and digest(files[0]) == checksum:
            final = files[0]
        else:
            stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
            final = folder/f"review-{stamp}-{checksum}.sqlite3"
            publish(temp, final)
            verify(final)
        prune(folder)
        # Explicit local administrator opt-in only. Never create a missing drive.
        config = root/"backup-drive.txt"
        if config.is_file():
            mirror = Path(config.read_text(encoding="utf-8-sig").strip())
            if (not mirror.is_absolute() or not mirror.is_dir() or
                    mirror.resolve() in (folder.resolve(), root.resolve())):
                raise OSError("Configured annotation backup directory is unavailable.")
            dest = mirror/final.name
            if not dest.exists() or digest(dest) != checksum:
                copy = temp_path(mirror)
                try:
                    shutil.copyfile(final, copy)
                    flush(copy)
                    if digest(copy) != checksum:
                        raise OSError("Secondary backup verification failed.")
                    publish(copy, dest)
                    verify(dest)
                finally:
                    copy.unlink(missing_ok=True)
            prune(mirror)
        return final
    finally:
        temp.unlink(missing_ok=True)


def stage(backup, destination):
    """Rebuild a separate working store. Never replace an open or damaged original."""
    from .records import Store
    verify(backup)
    destination.mkdir(mode=0o700, parents=True, exist_ok=False)
    out = destination/DB
    shutil.copyfile(backup, out)
    flush(out)
    if digest(out) != PATTERN.fullmatch(backup.name)[2]:
        raise OSError("Restored copy failed verification.")
    with readonly(out) as db:
        check_db(db)
    Store(destination).export()


def main():
    import argparse
    base = Path(os.environ.get("LOCALAPPDATA") or Path.home()/".local"/"share")/"Gaze Review"
    parser = argparse.ArgumentParser(description="Verify and stage a private review backup offline")
    parser.add_argument("--data-dir", type=Path, default=base)
    parser.add_argument("--from-dir", type=Path, help="Dedicated backup folder on another drive")
    args = parser.parse_args()
    folder = args.from_dir or args.data_dir/"clinician"/FOLDER
    good = []
    for path in generations(folder):
        try:
            n = verify(path)
        except (OSError, sqlite3.Error):
            print("Skipped damaged copy:", path.name)
            continue
        good.append(path)
        print(len(good), path.name[:29], "UTC  |  clips including withdrawn:", n)
    if not good:
        raise OSError("No verified copies here. Check the backup drive.")
    choice = input("Choose a verified copy to stage, or Enter to cancel: ").strip()
    if not choice:
        return
    if not choice.isdecimal() or not 1 <= int(choice) <= len(good):
        raise OSError("Invalid selection.")
    location = args.data_dir/("Recovered-"+datetime.now().strftime("%Y%m%d-%H%M%S"))
    stage(good[int(choice)-1], location/"clinician")
    print("Verified recovery in", location)
    print("Original untouched. Check the queue locally before using it. See RECOVERY.md.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, sqlite3.Error) as exc:
        raise SystemExit(f"Recovery stopped: {exc}")
