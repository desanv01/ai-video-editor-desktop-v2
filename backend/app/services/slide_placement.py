"""Choose a non-obscuring inset from a small, cached slide occupancy map."""
from functools import lru_cache
import os

@lru_cache(maxsize=96)
def _occupancy(path, mtime, length):
    from PIL import Image, ImageChops, ImageFilter, ImageOps
    with Image.open(path) as original:
        if original.width * original.height > 40_000_000:
            return None
        slide = ImageOps.contain(original.convert("L"), (320, 180))
    # Local contrast identifies both dark-on-light text and light-on-dark diagrams.
    edges = ImageChops.difference(slide.filter(ImageFilter.MaxFilter(3)),
                                  slide.filter(ImageFilter.MinFilter(3)))
    result = Image.new("L", (320, 180), 0)
    result.paste(edges.point(lambda x: 255 if x >= 32 else 0),
                 ((320-slide.width)//2, (180-slide.height)//2))
    return result

def protect_slide(layout, camera, path, *, manual=False):
    if not path or layout != "picture_in_picture" or camera.get("inset_role") == "screen":
        return layout, camera
    try:
        stat = os.stat(path)
        mask = _occupancy(str(path), stat.st_mtime_ns, stat.st_size)
    except (OSError, ValueError, ImportError):
        return layout, camera
    if mask is None:
        return layout, camera
    sizes = ["large", "medium", "small"]
    requested = camera.get("size", "medium")
    if requested not in sizes:
        requested = "medium"
    margin = round(1.8 * min(12, max(0, float(camera.get("margin_percent", 4)))))
    def score(corner, size):
        w = {"small":64, "medium":83, "large":109}[size]
        if camera.get("shape") == "circle":
            w = h = min(w, 81)
        else:
            h = round(w*9/16)
        x = margin if corner.endswith("left") else 320-margin-w
        y = margin if corner.startswith("top") else 180-margin-h
        hits = mask.crop((x-2,y-2,x+w+2,y+h+2)).histogram()[255]
        return hits/(w*h)
    corner = camera.get("corner", "bottom_right")
    if manual:
        return layout, {**camera, "placement":"manual", "collision_warning":score(corner, requested) > .012,
                        "safe_area_strategy":"teacher_override"}
    corners = list(dict.fromkeys([corner, "bottom_right", "bottom_left", "top_right", "top_left"]))
    for size in sizes[sizes.index(requested):]:
        best = min(corners, key=lambda c: score(c, size))
        if score(best,size) <= .012:
            return layout, {**camera, "corner":best, "size":size, "placement":"auto",
                            "safe_area_strategy":"slide_clear_corner"}
    return "side_by_side", {**camera, "placement":"auto", "safe_area_strategy":"slide_clear_panels"}
