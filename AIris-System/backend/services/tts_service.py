"""
Text-to-Speech Service (default Vietnamese via gTTS)
"""

import asyncio
import io
from typing import Optional
from gtts import gTTS


class TTSService:
    def __init__(self):
        self.default_lang = "vi"
        self._cache: dict[tuple[str, str], bytes] = {}
        self._max_cache_size = 128

    def _generate_sync(self, text: str, lang: str) -> bytes:
        tts = gTTS(text=text, lang=lang, slow=False)
        audio_buffer = io.BytesIO()
        tts.write_to_fp(audio_buffer)
        audio_buffer.seek(0)
        return audio_buffer.read()

    async def generate(self, text: str, lang: Optional[str] = None) -> Optional[bytes]:
        """Generate speech audio (MP3 bytes) from text with in-memory cache for low latency"""
        if not text or not text.strip():
            return None

        clean = text.strip()
        target_lang = lang or self.default_lang
        cache_key = (clean, target_lang)
        if cache_key in self._cache:
            return self._cache[cache_key]

        try:
            loop = asyncio.get_event_loop()
            audio_bytes = await loop.run_in_executor(None, self._generate_sync, clean, target_lang)
            if audio_bytes:
                if len(self._cache) >= self._max_cache_size:
                    self._cache.pop(next(iter(self._cache)))
                self._cache[cache_key] = audio_bytes
            return audio_bytes
        except Exception as e:
            print(f"TTS generation failed: {e}")
            return None

    def estimate_duration(self, text: str) -> float:
        """Estimate audio duration based on text length"""
        word_count = len(text.split())
        duration = (word_count / 2.5) + 0.5
        return max(duration, 1.5)
