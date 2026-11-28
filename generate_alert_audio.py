"""ElevenLabs에서 수압데모에 사용할 짧은 한국어 음성을 생성합니다."""
import argparse
import json
import os
import re
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

import config

OUT = config.AUDIO_DIR
DEFAULT_VOICE = "JBFqnCBsd6RMkjVDRZzb"
LINES = {
    "hammer": "{name}에서 수충격이 의심됩니다.",
    "outage": "{name} 센서의 통신이 끊겼습니다.",
    "pressure": "{name}에서 압력 이상이 감지됐습니다.",
}


def clips():
    yield "preview", "음성 알림을 켰어요. 이상 상황이 생기면 알려드릴게요."
    for sensor in config.SENSORS:
        for kind, line in LINES.items():
            yield f"{sensor['sensor_id']}-{kind}", line.format(name=sensor["name"])


def synthesize(key, voice, text):
    request = Request(
        f"https://api.elevenlabs.io/v1/text-to-speech/{voice}?output_format=mp3_44100_64",
        data=json.dumps({"text": text, "model_id": "eleven_multilingual_v2"}, ensure_ascii=False).encode(),
        headers={"Content-Type": "application/json", "Accept": "audio/mpeg", "xi-api-key": key},
        method="POST",
    )
    with urlopen(request, timeout=40) as response:
        audio = response.read(1_048_577)
        if response.headers.get_content_type() != "audio/mpeg" or not 256 <= len(audio) <= 1_048_576:
            raise ValueError("받은 파일이 정상 범위의 MP3가 아닙니다.")
        return audio


def generate(key, voice=DEFAULT_VOICE, *, replace=False, progress=None):
    if not re.fullmatch(r"[A-Za-z0-9]{1,64}", voice):
        raise ValueError("목소리 ID 형식을 확인해 주세요.")
    OUT.mkdir(parents=True, exist_ok=True)
    created = []
    for name, text in clips():
        path = OUT / f"{name}.mp3"
        if replace or not path.exists():
            try:
                audio = synthesize(key, voice, text)
            except HTTPError as error:
                raise ValueError(f"ElevenLabs 요청 실패 (HTTP {error.code}, 항목 {name}).") from None
            except (URLError, TimeoutError, ValueError):
                raise ValueError(f"ElevenLabs 응답을 확인해 주세요 (항목 {name}).") from None
            temp = path.with_suffix(".tmp")
            temp.write_bytes(audio)
            temp.replace(path)
        created.append(name)
        if progress:
            progress(len(created))
    manifest = OUT / "voices.json"
    temp = manifest.with_suffix(".tmp")
    temp.write_text(json.dumps(created), encoding="utf-8")
    temp.replace(manifest)
    return len(created)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--replace", action="store_true", help="이미 있는 음성도 다시 생성")
    args = parser.parse_args()
    key = os.getenv("ELEVENLABS_API_KEY")
    if not key:
        parser.error("ELEVENLABS_API_KEY 환경 변수가 필요합니다.")
    try:
        count = generate(key, os.getenv("ELEVENLABS_VOICE_ID") or DEFAULT_VOICE,
                         replace=args.replace, progress=lambda done: print(f"{done}개 준비", flush=True))
    except ValueError as error:
        parser.exit(1, f"{error}\n")
    print(f"음성 {count}개 준비 완료")


if __name__ == "__main__":
    main()
