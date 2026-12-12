"""Native analysis lifecycle and review handoff. Offline, no user profile."""
import asyncio
import subprocess
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import uuid
import wave
from unittest.mock import AsyncMock, patch
from contextlib import ExitStack

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'backend/app'))


async def check(folder):
    for key in list(os.environ):
        if key.endswith('API_KEY') or key.startswith('AIVE_'):
            os.environ.pop(key)
    os.environ['RUNTIME_PROFILE'] = 'desktop-native'
    from desktop_native.paths import NativeDesktopPaths
    paths = NativeDesktopPaths.from_environment(data_root=folder)
    paths.ensure_directories()
    os.environ.update(paths.settings_environment())
    import httpx
    from fastapi import FastAPI
    from sqlalchemy import select, func
    from db.database import async_session, init_db, dispose_db
    from db.models import Video, VideoStatus, Transcript, Segment, EditPlan
    from desktop_native.jobs import DurableJobStore
    from services.analysis_jobs import NativeAnalysisJobs
    from services import progress as p
    from services.transcription import validate_transcript, NoSpeechDetected, _is_digital_silence
    from api.routes.videos import router
    from agents import orchestrator as pipeline, transcription as speech
    from agents.visual_structure import _page_scope_from_asset
    from agents.content_understanding import llm_service
    from services.job_adapter import analysis_failure
    from services.readiness import build_project_readiness
    from config import settings

    assert settings.is_native_desktop
    # A long silent introduction followed by even the quietest signal is not silence.
    audio_fixture = str(folder / 'quiet.wav')
    for last_byte in (0, 1):
        with wave.open(audio_fixture, 'wb') as audio:
            audio.setparams((1, 2, 16000, 0, 'NONE', ''))
            audio.writeframes(bytes(160000) + bytes([last_byte, 0]))
        assert _is_digital_silence(audio_fixture) == (last_byte == 0)
        if not last_byte:
            with patch.object(speech.transcription_service, '_get_audio_duration', AsyncMock(return_value=5)):
                try:
                    await speech.transcription_service.transcribe(audio_fixture)
                except NoSpeechDetected:
                    pass
                else:
                    raise AssertionError('digital silence reached a provider')
    assert _page_scope_from_asset(SimpleNamespace(metadata_json={'user_metadata': {'slide_page_mode':'entire'}}),36) == (0,35)
    try:
        validate_transcript({'text':'', 'segments':[]}, 12)
        raise AssertionError('empty speech accepted')
    except NoSpeechDetected:
        pass
    assert 'sk-private' not in analysis_failure('sk-private').message
    p.init_progress('example')
    p.start_step('example','transcribing')
    p.report_activity('Speech', fraction=.5, processed_seconds=10, total_seconds=20)
    assert p.get_progress('example')['progress_percent'] == 20
    p.complete_step('example','transcribing')
    for step in ('analyzing_fluency','analyzing_visual'):
        p.start_step('example',step)
    assert len(p.get_progress('example')['active_steps']) == 2
    p.complete_step('example','analyzing_visual')
    assert p.get_progress('example')['current_step'] == 'analyzing_fluency'
    p.cleanup_progress('example')
    await init_db()
    vid = str(uuid.uuid4())
    source = folder/'test.mp4'
    source.write_bytes(b'fixture')
    async with async_session() as db:
        db.add(Video(id=uuid.UUID(vid), filename='test.mp4', original_filename='test.mp4',
                     file_path=str(source), duration_seconds=12, status=VideoStatus.TRANSCRIBING))
        await db.commit()
    store = DurableJobStore(paths.database)
    assert store.recover_inflight() == 1
    assert store.recover_inflight() == 0
    jobs = NativeAnalysisJobs(store, 'fixture')
    app = FastAPI()
    app.state.native_runtime = SimpleNamespace(analysis_jobs=jobs, model_state={'ready':True},
                                               ffmpeg_probe=SimpleNamespace(ready=True))
    app.include_router(router)
    entered = asyncio.Event()
    release = asyncio.Event()
    async def extract(output_path, **kwargs):
        with wave.open(output_path,'wb') as w:
            w.setparams((1, 2, 16000, 0, 'NONE',''))
            w.writeframes(b'\x01\x00' * 16000 * 12)
    async def speech_result(**kwargs):
        p.report_activity('Reading speech', fraction=.40)
        entered.set()
        await release.wait()
        return {'text':'A useful lesson','provider':'fixture','duration':12,
                'segments':[{'start':0, 'end':12, 'text':'A useful lesson'}]}
    url = f'/videos/{vid}'
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
        async def status():
            response = await client.get(url+'/status')
            response.raise_for_status()
            return response.json()
        async def terminal():
            for _ in range(300):
                s = await status()
                if s['job']['state'] in ('completed','failed','cancelled','interrupted'):
                    return s
                await asyncio.sleep(.05)
            raise AssertionError('attempt did not stop')
        with ExitStack() as stack:
            fake = lambda obj, attr, value: stack.enter_context(patch.object(obj,attr,value))
            fake(speech.ffmpeg_service,'extract_audio',extract)
            fake(speech.ffmpeg_service,'detect_silence',AsyncMock(return_value=[]))
            fake(speech.transcription_service,'transcribe',speech_result)
            fake(pipeline.rag_service,'ensure_collection',AsyncMock())
            fake(pipeline.rag_service,'ingest_transcript',AsyncMock(return_value=1))
            fake(pipeline.rag_service,'search',AsyncMock(return_value=[]))
            fake(llm_service,'chat_json',AsyncMock(side_effect=RuntimeError('offline fixture')))
            fake(llm_service,'provider_id_for_kind',lambda *a: 'fixture')
            from agents import visual_structure
            fake(visual_structure,'_detect_scenes_with_timeout',AsyncMock(return_value=([],False)))
            assert (await status())['job']['state'] == 'interrupted'
            start = await client.post(url+'/process/retry')
            start.raise_for_status()
            await asyncio.wait_for(entered.wait(),10)
            snapshot = await status()
            assert snapshot['job']['cancellable'] and snapshot['progress_percent'] == 16, snapshot
            again = await client.post(url+'/process/retry')
            assert again.json()['job']['job_id'] == snapshot['job']['job_id']
            (await client.post(url+'/process/cancel')).raise_for_status()
            stopped = await terminal()
            assert stopped['job']['state'] == 'cancelled' and stopped['job']['retryable'], stopped
            assert source.read_bytes() == b'fixture'
            release.set()
            # Simulate a normal app shutdown while each operation is in flight.
            # Reopen with a new owner against the same database and source.
            for obj, method in (
                (speech.ffmpeg_service, 'extract_audio'),
                (speech.transcription_service, 'transcribe'),
                (pipeline.rag_service, 'ingest_transcript'),
                (pipeline, 'run_content_understanding_agent'),
                (pipeline, 'run_fluency_agent'),
                (pipeline, 'run_visual_structure_agent'),
                (pipeline, 'run_edit_planner_agent'),
            ):
                reached = asyncio.Event()
                async def pause(*args, **kwargs):
                    reached.set()
                    await asyncio.Event().wait()
                with patch.object(obj, method, pause):
                    (await client.post(url+'/process/retry?mode=restart')).raise_for_status()
                    await asyncio.wait_for(reached.wait(), 20)
                    await asyncio.wait_for(jobs.shutdown(), 15)
                assert store.latest_analysis(vid)['status'] == 'interrupted', method
                jobs = NativeAnalysisJobs(store, str(uuid.uuid4()))
                app.state.native_runtime.analysis_jobs = jobs
                assert (await status())['job']['state'] == 'interrupted'
                assert source.read_bytes() == b'fixture'
                print('PASS shutdown and reopen during', method, flush=True)
            original_plan = pipeline.run_edit_planner_agent
            with patch.object(pipeline,'run_edit_planner_agent',AsyncMock(side_effect=RuntimeError('simulated planner error'))):
                (await client.post(url+'/process/retry?mode=restart')).raise_for_status()
                failed = await terminal()
                assert failed['status']=='failed' and failed['progress_percent']<100, failed
                assert 'planning_edits' in failed['steps_failed'], failed
            assert pipeline.run_edit_planner_agent is original_plan
            fake(speech.transcription_service,'transcribe',AsyncMock(side_effect=AssertionError('repeat paid request')))
            (await client.post(url+'/process/retry')).raise_for_status()
            final = await terminal()
            assert final['status']=='awaiting_review' and final['progress_percent']==100, final
            assert not final['active_steps'] and final['warnings']
            async with async_session() as db:
                for model in (Transcript, Segment, EditPlan):
                    assert await db.scalar(select(func.count()).select_from(model)) == 1
            assert (await client.get(url+'/segments')).json()[0]['text']
            print('PASS recovery, double start, cancel, restart, failure, resume, persisted review, parallel progress')
    await jobs.shutdown()
    from db.database import engine
    if hasattr(engine.pool, 'checkedout'):
        assert engine.pool.checkedout() == 0, engine.pool.status()
    await dispose_db()


if __name__ == '__main__':
    if len(sys.argv) == 3 and sys.argv[1] == '--child':
        asyncio.run(check(Path(sys.argv[2])))
    else:
        # As in test_rebuild_runtime, release native resources on engine exit
        # before the supervisor removes the disposable Windows profile.
        with tempfile.TemporaryDirectory() as directory:
            subprocess.run([sys.executable, '-B', str(Path(__file__).resolve()),
                            '--child', directory], check=True, timeout=180)
