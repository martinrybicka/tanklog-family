"""Instalace oficiálního Codex CLI pro linuxový obraz podle kontrolního součtu vydání."""

import hashlib
import json
import platform
import shutil
import tarfile
import tempfile
import urllib.request
from pathlib import Path

lock = json.loads(Path(__file__).with_name("codex.lock.json").read_text())
arch = platform.machine()
expected = lock["sha256"][arch]
name = f"codex-{arch}-unknown-linux-musl"
url = f"https://github.com/openai/codex/releases/download/rust-v{lock['version']}/{name}.tar.gz"
target = Path("/usr/local/bin/codex")
with tempfile.TemporaryFile() as temp:
    with urllib.request.urlopen(url, timeout=120) as response:
        shutil.copyfileobj(response, temp)
    temp.seek(0)
    if hashlib.file_digest(temp, "sha256").hexdigest() != expected:
        raise SystemExit("Nesouhlasí kontrolní součet Codex CLI.")
    temp.seek(0)
    with tarfile.open(fileobj=temp) as archive, target.open("wb") as out:
        shutil.copyfileobj(archive.extractfile(name), out)
target.chmod(0o755)
