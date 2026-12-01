#!/usr/bin/env python3
"""Verify the bundled archives before building the Windows installer."""

import argparse
import os
from pathlib import Path
import zipfile

from package_delivery import (
    identity,
    inspect_zip,
    read_metadata,
    read_runtime_policy,
    require,
    validate_component,
)

ROOT = Path(__file__).resolve().parents[2]
BUNDLED_IDS = {"aive-engine", "whisper-small"}


def verify(manifest_path: Path, directory: Path, *, allow_empty: bool = False) -> bool:
    manifest = read_metadata(manifest_path, identity(manifest_path))
    require(manifest.get("schemaVersion") == "aive.components.v1", "Invalid component manifest schema")
    rows = manifest.get("components")
    require(isinstance(rows, list) and all(isinstance(row, dict) and isinstance(row.get("id"), str) for row in rows),
            "Invalid component manifest rows")
    components = [row for row in rows if row.get("id") in BUNDLED_IDS]
    require(len(components) == len(BUNDLED_IDS) and {row["id"] for row in components} == BUNDLED_IDS,
            "Expected one bundled Engine row and one bundled Whisper row")
    for row in components:
        validate_component(row)
        require(row.get("distribution", "bundled") == "bundled", f"Expected bundled component: {row['id']}")
    require(len({row["archive"].casefold() for row in components}) == len(components),
            "Bundled archive filenames must be distinct")
    paths = [directory / row["archive"] for row in components]
    if allow_empty and all(not os.path.lexists(path) for path in paths):
        return False

    for row, path in zip(components, paths, strict=True):
        require(os.path.lexists(path), f"Required bundled archive missing: {path.name}")
        verify_archive(row, path)
    return True


def verify_archive(row: dict, path: Path) -> None:
    actual = identity(path)
    require(actual["sizeBytes"] == row["sizeBytes"] and actual["sha256"] == row["sha256"],
            f"Bundled archive size or SHA-256 differs from manifest: {path.name}")
    entries = inspect_zip(path, expanded_limit=row["expandedBytes"], component_id=row["id"])
    require(sum(entry.file_size for entry in entries.values()) == row["expandedBytes"],
            f"Bundled archive expanded size differs from manifest: {path.name}")
    for name in row["entrypoints"].values():
        entry = entries.get(name.casefold())
        require(entry is not None and entry.filename == name and not entry.is_dir() and entry.file_size > 0,
                f"Missing bundled archive entrypoint: {path.name}/{name}")
    if row["id"] == "aive-engine":
        internal = entries.get("bin/_internal")
        require((internal is not None and internal.is_dir()) or any(name.startswith("bin/_internal/") for name in entries),
                "Engine archive requires the bin/_internal directory")
    marker = "bin/.msvc-composition.json" if row["id"] == "aive-engine" else ".msvc-composition.json"
    require(marker not in entries and all(".verified.json" not in name.split("/") for name in entries),
            f"Reserved generated marker in bundled archive: {path.name}")
    with zipfile.ZipFile(path) as archive:
        read_runtime_policy(row, entries, archive)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, default=ROOT / "contracts/rebuild/components.json")
    parser.add_argument("--component-directory", type=Path, default=ROOT / "desktop/offline-components")
    args = parser.parse_args()
    try:
        bundled = verify(args.manifest, args.component_directory,
                         allow_empty=os.environ.get("AIVORA_ALLOW_ENGINEERING_PACKAGE_WITHOUT_COMPONENTS") == "1")
    except (OSError, ValueError, RuntimeError, zipfile.BadZipFile) as error:
        raise SystemExit(f"Windows packaging inputs: {error}") from None
    print("Verified both bundled component archives." if bundled else
          "Engineering package selected. No bundled component archives are present.")


if __name__ == "__main__":
    main()
