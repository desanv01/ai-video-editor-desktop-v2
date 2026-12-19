"""Regression checks for review history, inset safety and atomic evidence delivery."""
import tempfile
import sys
import unittest
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend/app"))
from PIL import Image, ImageDraw
from services.slide_placement import protect_slide
from services.edit_plan_payload import normalize_plan_payload, update_editorial_blocks, restore_editorial_history
from services.export_artifacts import create_artifact_bundle, reusable_artifact_bundle, EvidenceBundleCancelled


class EditorDelivery(unittest.TestCase):
    def test_layout_history(self):
        blocks = [dict(id=f"b{i}", start_time=i*5, end_time=i*5+5, title=f"Topic {i}", slide_index=None,
                       layout="full_camera_source", confidence=.75, slide_relation="uncertain",
                       review_required=True, planning_status="needs_review") for i in range(2)]
        plan = normalize_plan_payload({"editorial_blocks": blocks, "summary": {"original_duration_seconds":10}})
        def review(p):
            return p["metadata"]["layout_review"]
        self.assertEqual(review(plan)["outstanding"], 2)
        saved = update_editorial_blocks(plan,[dict(blocks[0], teacher_modified=True, review_required=False,
                    slide_relation="unrelated", planning_status="teacher_adjusted", source="teacher_editorial_override"), blocks[1]], expected_revision=0)
        self.assertEqual(review(saved)["outstanding"], 1)
        self.assertEqual(review(saved)["revision"], 1)
        with self.assertRaises(ValueError):
            update_editorial_blocks(saved, blocks, expected_revision=0)
        undone = restore_editorial_history(saved, "undo", 1)
        self.assertEqual(review(undone)["outstanding"], 2)
        redone = restore_editorial_history(undone, "redo", 2)
        self.assertEqual(review(redone)["outstanding"], 1)
        reset = update_editorial_blocks(redone, [dict(redone["editorial_blocks"][0], restore_ai=True), blocks[1]])
        self.assertEqual(review(reset)["outstanding"], 2)

    def test_avoid_content_and_respect_manual(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "slide.png"
            image = Image.new("RGB", (320, 180), "white")
            ink = ImageDraw.Draw(image)
            for y in range(118, 180, 5):
                ink.line((212, y, 317, y), fill="black")
            image.save(path)
            cam = dict(corner="bottom_right", size="medium")
            mode, auto = protect_slide("picture_in_picture", cam, path)
            self.assertEqual(mode, "picture_in_picture")
            self.assertNotEqual(auto["corner"], cam["corner"])
            _, manual = protect_slide("picture_in_picture", cam, path, manual=True)
            self.assertEqual(manual["corner"], cam["corner"])
            self.assertTrue(manual["collision_warning"])
            for y in range(0, 180, 5):
                ink.line((0, y, 319, y), fill="black")
            full = Path(tmp) / "busy.png"
            image.save(full)
            self.assertEqual(protect_slide("picture_in_picture", cam, full)[0], "side_by_side")

    def test_bundle(self):
        with tempfile.TemporaryDirectory() as tmp:
            base=Path(tmp)
            movie = base / "clip.mp4"
            movie.write_bytes(b"media"*25000)
            bundle = base / "bundle.zip"
            artifacts = [dict(path=str(movie),filename=movie.name)]
            create_artifact_bundle(str(bundle),artifacts,revision="test")
            self.assertTrue(reusable_artifact_bundle(str(bundle),"test"))
            self.assertFalse(reusable_artifact_bundle(str(bundle),"stale"))
            with zipfile.ZipFile(bundle) as archive:
                self.assertEqual(archive.getinfo(movie.name).compress_type, zipfile.ZIP_STORED)
                self.assertEqual(archive.read(movie.name), movie.read_bytes())
            with self.assertRaises(EvidenceBundleCancelled):
                create_artifact_bundle(str(bundle),artifacts,revision="changed",cancelled=lambda:True)
            self.assertTrue(reusable_artifact_bundle(str(bundle),"test"))

if __name__ == "__main__":
    unittest.main()
