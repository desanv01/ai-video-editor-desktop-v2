"""Regression tests for Windows installer's bundled component input guard."""

import hashlib
import json
from pathlib import Path
import tempfile
import unittest
import zipfile

from package_delivery import MSVC_SUPPLIER
from verify_packaged_components import verify


class PackagedComponentsTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.manifest = self.root / "components.json"
        self.rows = [
            {"id": component, "archive": component + ".zip", "version": "1.0.0", "required": True,
             "requiresMsvcSupplier": True, "entrypoints": {"tool": "bin/tool.exe"},
             "probes": [{"entrypoint": "tool", "kind": "engine-self-test"}]}
            for component in ("aive-engine", "whisper-small")
        ]
        for row in self.rows:
            self.write_archive(row)

    def write_archive(self, row, *, marker=True, extra=None, internal=True):
        name = "bin/.msvc-supplier-required.json" if row["id"] == "aive-engine" else ".msvc-supplier-required.json"
        files = {"bin/tool.exe": b"fixture"}
        if row["id"] == "aive-engine" and internal:
            files["bin/_internal/runtime.pyd"] = b"engine dependency fixture"
        if marker:
            files[name] = json.dumps({
                "schema": "aive.external-msvc.v1", "component": row["id"], "minimumWindowsMajor": 10,
                "packageSha256": MSVC_SUPPLIER["sha256"],
            }).encode()
        if extra:
            files[extra] = b"conflicting file"
        path = self.root / row["archive"]
        with zipfile.ZipFile(path, "w") as archive:
            for filename, content in files.items():
                archive.writestr(filename, content)
        data = path.read_bytes()
        row.update(sizeBytes=len(data), sha256=hashlib.sha256(data).hexdigest(),
                   expandedBytes=sum(len(value) for value in files.values()))

    def check(self, *, allow_empty=False):
        self.manifest.write_text(json.dumps({"schemaVersion": "aive.components.v1", "components": self.rows}),
                                 encoding="utf-8")
        return verify(self.manifest, self.root, allow_empty=allow_empty)

    def test_accepts_the_pinned_compatible_pair(self):
        self.assertTrue(self.check())

    def test_missing_archive_requires_explicit_engineering_mode_and_no_partial_pair(self):
        (self.root / self.rows[0]["archive"]).unlink()
        with self.assertRaisesRegex(ValueError, "Required bundled archive missing"):
            self.check(allow_empty=True)
        (self.root / self.rows[1]["archive"]).unlink()
        with self.assertRaisesRegex(ValueError, "Required bundled archive missing"):
            self.check()
        self.assertFalse(self.check(allow_empty=True))

    def test_rejects_mismatched_zip_bytes(self):
        self.rows[0]["sha256"] = "0" * 64
        with self.assertRaisesRegex(ValueError, "size or SHA-256"):
            self.check(allow_empty=True)

    def test_rejects_policy_missing_even_with_matching_pins(self):
        for row in self.rows:
            with self.subTest(component=row["id"]):
                self.write_archive(row, marker=False)
                with self.assertRaisesRegex(ValueError, "Actual external supplier policy required"):
                    self.check()
                self.write_archive(row)

    def test_rejects_missing_engine_internal_directory(self):
        self.write_archive(self.rows[0], internal=False)
        with self.assertRaisesRegex(ValueError, "bin/_internal directory"):
            self.check()

    def test_rejects_reserved_generated_markers(self):
        for marker in ("bin/.msvc-composition.json", "bin/_internal/.verified.json"):
            with self.subTest(marker=marker):
                self.write_archive(self.rows[0], extra=marker)
                with self.assertRaisesRegex(ValueError, "Reserved generated marker"):
                    self.check()

    def test_rejects_existing_crt_or_ucrt_even_with_matching_pins_and_policy(self):
        for row, filename in zip(self.rows, ("bin/_internal/ucrtbase.dll", "bin/msvcp140.dll"), strict=True):
            with self.subTest(component=row["id"]):
                self.write_archive(row, extra=filename)
                with self.assertRaisesRegex(ValueError, "Bundled Microsoft runtime remains"):
                    self.check()
                self.write_archive(row)


if __name__ == "__main__":
    unittest.main()
