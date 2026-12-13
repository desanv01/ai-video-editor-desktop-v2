"""Import replay, conflicts, document source mode and automatic review persistence.
No providers, installed profile writes, rendering or automatic approval.
"""
import argparse, asyncio, json, os, sys, uuid
from pathlib import Path
from types import SimpleNamespace
p=argparse.ArgumentParser();p.add_argument('--repo',type=Path,required=True);p.add_argument('--output',type=Path,required=True);a=p.parse_args();a.output.mkdir(parents=True,exist_ok=False)
for k in list(os.environ):
 if k.startswith('AIVE_') or k.endswith('_API_KEY') or k in ('DATABASE_URL','DESKTOP_DB_PATH','DESKTOP_VECTOR_ROOT'):os.environ.pop(k,None)
sys.path[:0]=[str(a.repo/'backend'),str(a.repo/'backend/app')]
from desktop_native.paths import NativeDesktopPaths
paths=NativeDesktopPaths.from_environment(data_root=a.output/'profile');paths.ensure_directories();os.environ.update(paths.settings_environment());os.environ['RUNTIME_PROFILE']='desktop-native';os.environ['EMBEDDING_DIMENSIONS']='3'
from db.database import init_db,dispose_db,async_session
from db.models import Video,VideoStatus,EditPlan
from desktop_native.app import create_native_app
import httpx
cases=[];token='EXPLICIT-PROGRESS-TEST-ONLY-SESSION-123456789'
def client():return httpx.AsyncClient(transport=httpx.ASGITransport(app=create_native_app(SimpleNamespace(bearer_token=token,paths=paths)),raise_app_exceptions=True),base_url='http://test',headers={'Authorization':'Bearer '+token})
from unittest.mock import patch, AsyncMock
from db.models import Segment, SegmentAction
from services.renderer import _record_full_export

async def check():
    await init_db()
    async with client() as c:
        res=await c.post('/api/v1/projects',json={'title':'Navigation','source_mode':'single_video'})
        assert res.is_success,res.text
        project='/api/v1/projects/'+res.json()['id']
        base=project+'/imports/browser/primary'
        payload={'original_filename':'demo.mov','file_size_bytes':8,'mime_type':'video/quicktime','content_fingerprint':'a'*64}
        async def begin():
            return await c.post(base+'/init',json=payload)
        first,second=await asyncio.gather(begin(),begin())
        assert first.is_success and second.is_success,(first.text,second.text)
        assert first.json()['token']==second.json()['token']
        url=base+'/'+first.json()['token']
        r=await c.put(url+'/chunk?offset=0',content=b'1234')
        assert r.is_success,r.text
        assert (await c.put(url+'/chunk?offset=0',content=b'1234')).status_code==409
        assert (await c.post(base+'/init',json={**payload,'content_fingerprint':'b'*64})).status_code==409
        assert (await c.delete(project)).status_code==409
        assert (await c.post(url+'/finalize',json={'copied_file_size_bytes':8})).status_code==409
    await dispose_db()
    async with client() as c:
        active=await c.get(base+'/active')
        assert active.json()['bytes_received']==4,active.text
        assert active.json()['content_fingerprint']==payload['content_fingerprint']
        assert (await c.put(url+'/chunk?offset=4',content=b'5678')).is_success
        with patch('api.routes.projects._media_metadata',new=AsyncMock(return_value={'duration':6,'resolution':'640x360','fps':30})):
            async def finish():
                return await c.post(url+'/finalize',json={'copied_file_size_bytes':8})
            a,b=await asyncio.gather(finish(),finish())
            assert a.is_success and b.is_success,(a.text,b.text)
            assert a.json()['id']==b.json()['id']
        assert (await c.get(base+'/active')).json() is None
        video=a.json()['id']
        draft=await begin()
        cancel=await c.post(base+'/'+draft.json()['token']+'/cancel')
        assert cancel.is_success and (await c.get(base+'/active')).json() is None
        print('PASS single writer, offset, conflict, delete guard, restart, replay and cancellation',flush=True)
        async with async_session() as db:
            sid=uuid.uuid4()
            db.add(Segment(id=sid,video_id=uuid.UUID(video),segment_index=0,start_time=0,end_time=6,action=SegmentAction.KEEP))
            db.add(EditPlan(video_id=uuid.UUID(video),original_duration=6,estimated_duration=6,is_approved=False,plan_json={'metadata':{'workflow_progress':{'completed_steps':['transcribe']}}}))
            await db.commit()
        bulk=await c.put(f'/api/v1/videos/{video}/segments/bulk',json={'complete_clean':True,'updates':[{'segment_id':str(sid),'teacher_action':'keep','teacher_note':'Auto-accepted (high confidence)'}]})
        assert bulk.is_success,bulk.text
    await dispose_db()
    async with client() as c:
        body=(await c.get(f'/api/v1/videos/{video}/plan')).json()
        assert body['metadata']['workflow_progress']['completed_steps']==['transcribe','clean'],body['metadata']
        plan=SimpleNamespace(plan_json={'metadata':{'workflow_progress':{'completed_steps':['transcribe','clean','sections','layout','polish']}}},is_approved=True)
        _record_full_export(plan,str(a_output/'missing'))
        assert len(plan.plan_json['metadata']['workflow_progress']['completed_steps'])==5
        _record_full_export(plan,__file__)
        _record_full_export(plan,__file__)
        assert plan.plan_json['metadata']['workflow_progress']['completed_steps']==['transcribe','clean','sections','layout','polish','export']
        print('PASS Clean persisted across restart and full export recorded once',flush=True)
        for kind,name in [('notes','notes.txt'),('notes','slides.pdf')]:
            content=b'Introduction to lecture materials'
            if name.endswith('.pdf'):
                from PIL import Image
                import io
                buf=io.BytesIO()
                Image.new('RGB',(400,260),'white').save(buf,format='PDF')
                content=buf.getvalue()
            r=await c.post(project+'/assets/upload',data={'asset_type':kind},files={'file':(name,content)})
            assert r.is_success,r.text
            assert (await c.get(project)).json()['source_mode']=='single_video'
        print('PASS document mode and source preservation',flush=True)
    await dispose_db()

a_output=a.output
asyncio.run(check())
