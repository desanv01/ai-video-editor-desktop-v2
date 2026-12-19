"""Group 2D regression on a fresh isolated long lecture, with no provider calls."""
import asyncio
import os
from pathlib import Path
import sys
import time
import tempfile
import uuid

repo = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(repo / 'backend/app'))
for key in list(os.environ):
    if key.startswith("AIVE_") or key.endswith("API_KEY"):
        os.environ.pop(key)
os.environ["RUNTIME_PROFILE"] = "desktop-native"

from desktop_native.paths import NativeDesktopPaths

async def check(folder):
    paths = NativeDesktopPaths.from_environment(data_root=folder)
    paths.ensure_directories()
    os.environ.update(paths.settings_environment())
    from config import settings
    from httpx import AsyncClient, ASGITransport
    from fastapi import FastAPI
    from db.database import init_db, async_session, dispose_db
    from db.models import Video, VideoStatus, EditPlan, Segment, Transcript
    from api.routes import videos, storage
    from services.render_jobs import configure_render_job_store
    assert Path(settings.APP_STORAGE_ROOT).resolve() == folder
    configure_render_job_store(folder / "jobs.json")
    await init_db()
    app = FastAPI()
    app.include_router(videos.router)
    app.include_router(storage.router)
    vid = str(uuid.uuid4())
    length = 5464.61
    words = [{"word":"example", "start":i*.39, "end":i*.39+.34} for i in range(13854)]
    parts = [{"start":i*5.35, "end":(i+1)*5.35,"text":"example "*13} for i in range(1021)]
    async with async_session() as db:
        db.add(Video(id=vid, filename="lecture.mp4", original_filename="lecture.mp4",
                     file_path=str(folder/"lecture.mp4"), duration_seconds=length, status=VideoStatus.AWAITING_REVIEW))
        await db.flush()
        db.add(Transcript(video_id=vid, words_json=words, segments_json=parts, word_count=len(words),
                          full_text="example "*len(words), language='en',asr_provider='fixture'))
        for i in range(79):
            db.add(Segment(video_id=vid,segment_index=i,start_time=i*69,end_time=(i+1)*69,
                           duration=69,text="example "*40))
        db.add(EditPlan(video_id=vid, plan_json={"chapters":[],"sections":[],"metadata":{}},
                        original_duration=length,estimated_duration=length))
        await db.commit()
    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            base="/videos/"+vid
            async def call(path, method="GET", expected=200, **kwargs):
                start = time.monotonic()
                response = await client.request(method, path, **kwargs)
                print(path.split("/")[-1],response.status_code,round(time.monotonic()-start,3),flush=True)
                assert response.status_code==expected,response.text[:180]
                return response.json()
            chapters = [dict(timestamp=i*100,label="Topic "+str(i),segment_index=i) for i in range(54)]
            await call(base+"/chapters","PUT",json={"chapters":chapters})
            start = time.monotonic()
            ch, data, meta, catalog = await asyncio.gather(*(call(base+"/"+suffix) for suffix in
                ("chapters","transcript/timeline","transcript/metadata","exports")))
            assert len(ch["chapters"])==54 and ch["chapters"][30]["label"]=="Topic 30"
            assert len(data["words"])==13854
            print("Parallel reads", round(time.monotonic()-start,3))
            await call(base+"/chapters","PUT",expected=422,json={"chapters":chapters[:1]*2})
            await call(base+"/chapters","PUT",json={"chapters":[]})
            assert not (await call(base+"/chapters"))["chapters"]
            await call("/storage/cache")
            await call("/storage/cache/cleanup","POST",json={})
            await call("/storage/preferences","PUT",json=dict(cleanup="review",cache_limit_gb=2,simultaneous_exports=1))
            assert (await call("/storage/preferences"))["cleanup"]=="review"
            estimate=await call("/storage/export/"+vid+"?preset_id=youtube_1080p&duration_seconds=15")
            assert 0<estimate["output_bytes"]<20000000
            await call("/storage/range/"+vid,expected=404)
            await call(base+"/plan/approve","POST",json={"range_start_seconds":-1},expected=422)
            # An export cancelled while waiting must never start an encoder.
            from services.render_jobs import create_render_job_with_status, get_latest_render_job, request_render_cancel
            job, created = create_render_job_with_status(vid, "youtube_1080p")
            assert created
            async with videos._render_lane:
                worker = asyncio.create_task(videos._render_video_bg(vid, job["job_id"]))
                await asyncio.sleep(.05)
                assert get_latest_render_job(vid)["status"] == "queued"
                request_render_cancel(vid)
                await asyncio.wait_for(worker, timeout=5)
            assert get_latest_render_job(vid)["status"] == "cancelled"
            print("PASS fresh long editor, chapters, storage, range guards and queued cancellation")
    finally:
        await dispose_db()

if __name__ == "__main__":
    tmp = repo/".test-output"
    tmp.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=tmp,prefix="group2d-") as folder:
        asyncio.run(check(Path(folder).resolve()))
