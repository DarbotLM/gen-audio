"""Publish local DLM Speech narration and verify decoded sound in a second participant."""

import asyncio
import uuid


async def audition(text: str, output, original) -> dict:
    import aiohttp
    import numpy as np
    import soundfile as sf
    from livekit import api, rtc
    from livekit.plugins.dlm_speech import TTS

    room = f"framegen-{uuid.uuid4().hex}"
    sender, receiver = rtc.Room(), rtc.Room()
    subscribed = asyncio.get_running_loop().create_future()
    source = rtc.AudioSource(24000, 1)
    stream = None
    reader = None

    @receiver.on("track_subscribed")
    def on_track(track, publication, participant):
        if participant.identity == "studio" and not subscribed.done():
            subscribed.set_result(track)

    async def connect(client, identity):
        grants = api.VideoGrants(
            room_join=True, room=room, can_publish=identity == "studio"
        )
        token = (
            api.AccessToken("devkey", "secret")
            .with_identity(identity)
            .with_grants(grants)
        )
        config = rtc.RtcConfiguration(
            ice_servers=[rtc.IceServer(urls=["stun:127.0.0.1:3478"])]
        )
        await client.connect(
            "ws://127.0.0.1:7880", token.to_jwt(), rtc.RoomOptions(rtc_config=config)
        )

    received = []

    async def read_frames():
        async for event in stream:
            received.append(bytes(event.frame.data))

    try:
        async with aiohttp.ClientSession(trust_env=False) as session:
            plugin = TTS(
                base_url="http://127.0.0.1:8999",
                voice="en-Carter_man",
                http_session=session,
            )
            try:
                async with plugin.synthesize(text) as events:
                    frames = [event.frame async for event in events]
            finally:
                await plugin.aclose()
        if not frames:
            raise ValueError("DLM Speech returned no frames")
        samples = np.frombuffer(b"".join(bytes(f.data) for f in frames), dtype=np.int16)
        sf.write(original, samples, 24000)
        await asyncio.wait_for(connect(receiver, "monitor"), 12)
        await asyncio.wait_for(connect(sender, "studio"), 12)
        track = rtc.LocalAudioTrack.create_audio_track("narration", source)
        await sender.local_participant.publish_track(track)
        remote = await asyncio.wait_for(subscribed, 12)
        stream = rtc.AudioStream(remote, sample_rate=24000, num_channels=1)
        reader = asyncio.create_task(read_frames())
        # Give the Opus receiver time to fill its jitter buffer before the first syllable.
        silence = rtc.AudioFrame(bytes(960), 24000, 1, 480)
        for _ in range(10):
            await source.capture_frame(silence)
        for frame in frames:
            await source.capture_frame(frame)
        for _ in range(8):
            await source.capture_frame(silence)
        await source.wait_for_playout()
        await asyncio.sleep(0.4)
        pcm = np.frombuffer(b"".join(received), dtype=np.int16)
        if (
            pcm.size < max(2400, samples.size * 0.90)
            or np.abs(pcm.astype(float)).max() < 64
        ):
            raise ValueError("LiveKit monitor did not receive audible narration")
        sf.write(output, pcm, 24000)
        return {"room": room, "receivedSamples": pcm.size, "sentSamples": samples.size}
    finally:
        if reader:
            reader.cancel()
            await asyncio.gather(reader, return_exceptions=True)
        if stream:
            await stream.aclose()
        await source.aclose()
        await asyncio.gather(
            sender.disconnect(), receiver.disconnect(), return_exceptions=True
        )
