"""Non-secret desktop processing preferences stored outside project data."""
import json
import os
from pathlib import Path
from uuid import uuid4

from config import settings

DEFAULTS = dict(cleanup="conservative", cache_limit_gb=4, simultaneous_exports=1)


def preferences():
    try:
        obj = json.loads((Path(settings.CONFIG_PATH) / "workspace.json").read_text("utf-8"))
        if (isinstance(obj, dict) and obj.get("cleanup") in ("review", "conservative", "aggressive")
                and obj.get("cache_limit_gb") in (1, 2, 4, 8, 16)
                and obj.get("simultaneous_exports") in (1, 2)):
            return {k: obj[k] for k in DEFAULTS}
    except (OSError, ValueError, TypeError):
        pass
    return DEFAULTS.copy()


def save_preferences(obj):
    dest = Path(settings.CONFIG_PATH) / "workspace.json"
    dest.parent.mkdir(exist_ok=True, parents=True)
    temp = dest.with_suffix("." + uuid4().hex + ".tmp")
    try:
        temp.write_text(json.dumps(obj), encoding="utf-8")
        os.replace(temp, dest)
    finally:
        temp.unlink(missing_ok=True)
    return obj
