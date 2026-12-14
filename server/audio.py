from math import exp, pi, sin
from pathlib import Path
import struct
from uuid import uuid4
import wave

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

router = APIRouter(prefix="/api/audio")
DIRECTORY = Path(__file__).resolve().parent.parent / ".data" / "audio"
MAX_UPLOAD = 50 * 1024 * 1024
FORMATS = {
    ".wav": "audio/wav",
    ".mp3": "audio/mpeg",
    ".ogg": "audio/ogg",
    ".opus": "audio/ogg",
    ".flac": "audio/flac",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
    ".webm": "audio/webm",
    ".aiff": "audio/aiff",
    ".aif": "audio/aiff",
}


class AudioClip(BaseModel):
    id: str
    name: str
    url: str


class GenerateRequest(BaseModel):
    count: int = Field(ge=1, le=32)


def describe(path: Path, name: str) -> AudioClip:
    return AudioClip(id=path.name, name=name, url=f"/api/audio/files/{path.name}")


@router.post("/upload")
async def upload(request: Request, name: str) -> AudioClip:
    extension = Path(name).suffix.lower()
    if extension not in FORMATS:
        raise HTTPException(415, "不支持此音频格式")

    DIRECTORY.mkdir(parents=True, exist_ok=True)
    path = DIRECTORY / f"{uuid4().hex}{extension}"
    temporary = path.with_suffix(".upload")
    size = 0
    try:
        with temporary.open("xb") as file:
            async for chunk in request.stream():
                size += len(chunk)
                if size > MAX_UPLOAD:
                    raise HTTPException(413, "单个音频不能超过 50 MB")
                file.write(chunk)
        if size == 0:
            raise HTTPException(400, "音频文件为空")
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)
    return describe(path, name)


@router.get("/files/{filename}")
def read_audio(filename: str) -> FileResponse:
    path = audio_path(filename)
    return FileResponse(path, media_type=FORMATS[path.suffix])


def audio_path(filename: str) -> Path:
    stem = Path(filename).stem
    extension = Path(filename).suffix
    if (
        filename != stem + extension
        or len(stem) != 32
        or any(char not in "0123456789abcdef" for char in stem)
        or extension not in FORMATS
    ):
        raise HTTPException(404)
    path = DIRECTORY / filename
    if not path.is_file():
        raise HTTPException(404)
    return path


@router.post("/generate")
def generate_test_audio(request: GenerateRequest) -> list[AudioClip]:
    DIRECTORY.mkdir(parents=True, exist_ok=True)
    results = []
    sample_rate = 24_000
    for index in range(request.count):
        path = DIRECTORY / f"{uuid4().hex}.wav"
        frequency = 380 + index * 31
        frames = bytearray()
        for sample in range(int(sample_rate * 0.24)):
            time = sample / sample_rate
            envelope = min(time * 350, 1) * exp(-time * 24)
            value = int(12_000 * envelope * sin(2 * pi * frequency * time))
            frames.extend(struct.pack("<h", value))
        with wave.open(str(path), "wb") as audio:
            audio.setparams((1, 2, sample_rate, 0, "NONE", "not compressed"))
            audio.writeframes(frames)
        results.append(describe(path, f"测试音效 {index + 1:02}.wav"))
    return results
