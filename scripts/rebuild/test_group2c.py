"""Offline regression cases for long-form ASR, model responses and saved layout identity."""
import asyncio
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'backend/app'))
from providers.interfaces import ChatRequest, StructuredChatError
from providers.openai_compatible import OpenAICompatibleChatProvider
from services.llm import StructuredBatchAnalysis, llm_service
from services import transcription as speech
from services.editorial_plan import normalize_editorial_blocks


async def check_provider():
    create = AsyncMock()
    provider = OpenAICompatibleChatProvider(provider_id='deepseek-chat', label='Test',
        provider_name='deepseek', api_key='fixture', default_model='deepseek-flash')
    provider._client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create)))
    for text, finish, reason in [('  ', 'stop', 'blank'), ('{"sections":', 'length', 'length'),
                                 ('{"sections":[]}', 'stop', None)]:
        create.return_value = SimpleNamespace(choices=[SimpleNamespace(finish_reason=finish,
            message=SimpleNamespace(content=text))])
        try:
            result = await provider.chat(ChatRequest(messages=[], model='deepseek-v4-pro',
                                                     response_format={'type':'json_object'}))
        except StructuredChatError as exc:
            assert reason and exc.reason == reason
        else:
            assert not reason and result.text == text
        assert create.call_args.kwargs['extra_body']['thinking']['type'] == 'disabled'
        assert create.call_args.kwargs['model'] == 'deepseek-v4-pro'
    for invalid in ('', '   ', '{"unclosed":', '[]', '{"number":NaN}'):
        with patch.object(llm_service, 'chat', AsyncMock(return_value=invalid)):
            try:
                await llm_service.chat_json([])
            except StructuredChatError:
                pass
            else:
                raise AssertionError('malformed JSON accepted')
    batches = StructuredBatchAnalysis('sections')
    async def partial(indices, retry):
        if retry:
            assert 0 not in indices
            raise StructuredChatError('blank')
        return {'sections':[{'segment_index':0}]}
    await batches.collect(list(range(8)), partial, lambda _: True)
    assert batches.attempts <= 3 and set(batches.results) == {0}
    print('PASS DeepSeek structured completion, partial retry budget and invalid JSON')


async def check_joins():
    # Four chunks with twenty seconds of repeated audio. Alternate punctuation,
    # timing and transcript segment boundaries while keeping real repeated words.
    duration = 1795
    tokens = ['again' if n in (589,590,1169,1170) else f'word{n}' for n in range(duration)]
    starts = iter([0,580,1160,1740])
    async def fake_tool(cmd, **kw):
        Path(cmd[-1]).write_bytes(b'fixture')
    async def recognize(_):
        offset = next(starts)
        size = min(600, duration-offset)
        values = tokens[offset:offset+size]
        words = [{'word':t + (',' if offset and i%3 == 0 else ''),
                  'start':i + (0.18 if offset else 0), 'end':i+0.95} for i,t in enumerate(values)]
        step=9 if offset else 7
        segments = [{'start':i,'end':min(size,i+step),'text':' '.join(values[i:i+step])}
                    for i in range(0,size,step)]
        return {'text':' '.join(values),'words':words,'segments':segments,'language':'en'}
    service = speech.transcription_service
    with tempfile.TemporaryDirectory() as tmp, patch.object(speech.settings,'TEMP_PATH',tmp), \
            patch.object(service,'_run_audio_tool',fake_tool), patch.object(speech,'ffmpeg_binary',return_value='fixture'):
        result = await service._transcribe_chunked('fixture',duration,recognize,provider='whisper',model='test')
    assert [w['word'].strip(',') for w in result['words']] == tokens
    assert result['text'].replace(',','').split() == tokens
    for name in ('words','segments'):
        items=result[name]
        assert all(a['end'] <= b['start'] for a,b in zip(items,items[1:]))
    print('PASS all three chunk joins, including intentional repeats')


def check_blocks():
    raw = [dict(id='rolling-fallback-word-0036',start_time=t,end_time=t+8,slide_index=i,
                slide_relation='related', confidence=0.12,planning_status='verified') for i,t in enumerate((0,8))]
    blocks = normalize_editorial_blocks(raw, duration_seconds=16,slide_count=2)
    assert len({b['id'] for b in blocks}) == 2
    assert all(b['review_required'] for b in blocks)
    assert blocks == normalize_editorial_blocks(blocks,duration_seconds=16,slide_count=2)
    print('PASS fallback review flags and stable unique IDs')


if __name__ == '__main__':
    asyncio.run(check_provider())
    asyncio.run(check_joins())
    check_blocks()
