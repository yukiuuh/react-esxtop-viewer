"""Check web, desktop and release tag versions using Python 3.11+."""

import json
import os
import tomllib
from pathlib import Path

root = Path(__file__).resolve().parents[1]
desktop = root / "src-tauri"
version = json.loads((root / "package.json").read_text())["version"]
config = json.loads((desktop / "tauri.conf.json").read_text())
if config["version"] != "../package.json":
    raise SystemExit("Tauri must read its version from ../package.json")

package = tomllib.loads((desktop / "Cargo.toml").read_text())["package"]
locked = tomllib.loads((desktop / "Cargo.lock").read_text())["package"]
app = next(p for p in locked if p["name"] == package["name"] and "source" not in p)
for file, data in (("Cargo.toml", package), ("Cargo.lock", app)):
    if data["version"] != version:
        raise SystemExit(f"{file} has {data['version']}, expected {version}")

ref = os.getenv("GITHUB_REF", "")
if ref.startswith("refs/tags/v") and ref != f"refs/tags/v{version}":
    raise SystemExit(f"Release tag {ref} does not match v{version}")
print(f"Application version {version}")
