"""Rotate a completed VAD buffer before another audio frame can reuse it.

The pinned Speaches release rotates it in a separately dispatched event,
which can emit duplicate commits when audio frames arrive faster than VAD.
"""
from pathlib import Path
import py_compile

path = Path("/home/ubuntu/speaches/src/speaches/realtime/input_audio_buffer_event_router.py")
source = path.read_text()
old = """        if vad_event is not None:
            ctx.pubsub.publish_nowait(vad_event)"""
new = """        if vad_event is not None:
            if isinstance(vad_event, InputAudioBufferSpeechStoppedEvent):
                next_buffer = InputAudioBuffer(ctx.pubsub)
                ctx.input_audio_buffers[next_buffer.id] = next_buffer
            ctx.pubsub.publish_nowait(vad_event)"""
old_rotate = """def handle_input_audio_buffer_speech_stopped(ctx: SessionContext, event: InputAudioBufferSpeechStoppedEvent) -> None:
    input_audio_buffer = InputAudioBuffer(ctx.pubsub)
    ctx.input_audio_buffers[input_audio_buffer.id] = input_audio_buffer"""
new_rotate = """def handle_input_audio_buffer_speech_stopped(ctx: SessionContext, event: InputAudioBufferSpeechStoppedEvent) -> None:"""
for before, after in ((old, new), (old_rotate, new_rotate)):
    if source.count(before) != 1:
        raise RuntimeError("Speaches source changed; review the VAD buffer fix")
    source = source.replace(before, after)
path.write_text(source)
py_compile.compile(str(path), doraise=True)

# This release requires prefix_padding_ms in session.update, but rejects it
# even when it is the only supported value (zero). Allow that value explicitly.
path = path.with_name("session_event_router.py")
source = path.read_text()
before = "event.session.turn_detection.prefix_padding_ms != NOT_GIVEN"
if source.count(before) != 1:
    raise RuntimeError("Speaches session validation changed; review the fix")
path.write_text(source.replace(before, "event.session.turn_detection.prefix_padding_ms != 0"))
py_compile.compile(str(path), doraise=True)

# Use language detection instead of silently forcing English for every session.
path = path.with_name("session.py")
source = path.read_text()
before = 'model="Systran/faster-distil-whisper-small.en", language="en"'
if source.count(before) != 1:
    raise RuntimeError("Speaches default session changed; review the language fix")
path.write_text(source.replace(before, 'model="Systran/faster-distil-whisper-small.en", language=None'))
py_compile.compile(str(path), doraise=True)
