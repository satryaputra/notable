"""Extract GitHub artifacts into a fresh directory without trusting ZIP paths."""
import shutil
import sys
from pathlib import Path
from zipfile import ZipFile

archive, target = map(Path, sys.argv[1:])
target.mkdir(mode=0o700)
with ZipFile(archive) as bundle:
    entries = bundle.infolist()
    if len(entries) > 15000 or sum(item.file_size for item in entries) > 512 * 1024**2:
        raise ValueError("artifact too large")
    for item in entries:
        parts = item.filename.rstrip("/").split("/")
        if item.orig_filename != item.filename or "\\" in item.filename or ":" in item.filename or any(p in ("", ".", "..") for p in parts):
            raise ValueError("invalid path")
        if (item.external_attr >> 16) & 0o170000 not in (0, 0o100000, 0o040000):
            raise ValueError("unsupported file type")
        path = target.joinpath(*parts)
        if item.is_dir():
            path.mkdir(parents=True, exist_ok=True)
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            with bundle.open(item) as src, path.open("xb") as dst:
                shutil.copyfileobj(src, dst)
