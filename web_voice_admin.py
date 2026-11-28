"""관리자 음성 생성 작업. API 키는 작업 스레드에만 전달합니다."""
from threading import Lock, Thread

from generate_alert_audio import DEFAULT_VOICE, clips, generate


_lock = Lock()
_job = {"state": "idle", "done": 0, "total": sum(1 for _ in clips())}


def get_voice_job():
    with _lock:
        return _job.copy()


def start_voice_job(body):
    key = body.get("apiKey")
    voice = body.get("voiceId") or DEFAULT_VOICE
    if not isinstance(key, str) or not 8 <= len(key.strip()) <= 300 or not key.strip().isascii():
        raise ValueError("ElevenLabs API 키를 확인해 주세요.")
    if not isinstance(voice, str) or len(voice) > 64:
        raise ValueError("목소리 ID를 확인해 주세요.")
    with _lock:
        if _job["state"] == "running":
            raise ValueError("이미 음성을 생성하고 있습니다.")
        _job.update(state="running", done=0, error=None)
        Thread(target=_generate, args=(key.strip(), voice.strip(), body.get("replace") is True), daemon=True).start()
        return _job.copy()


def _generate(key, voice, replace):
    def progress(done):
        with _lock:
            _job["done"] = done

    try:
        generate(key, voice, replace=replace, progress=progress)
    except ValueError as error:
        with _lock:
            _job.update(state="error", error=str(error))
    except Exception:
        with _lock:
            _job.update(state="error", error="음성을 저장하는 중 문제가 생겼습니다.")
    else:
        with _lock:
            _job["state"] = "complete"
