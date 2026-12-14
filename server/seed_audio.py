from base64 import b64encode
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
from shutil import which
from sqlite3 import Connection
import subprocess
from typing import Annotated, Literal
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen
from uuid import uuid4
import wave

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field, SecretStr, StringConstraints

from server.audio import AudioClip, DIRECTORY, GenerateRequest, MAX_UPLOAD, audio_path, describe
from server.workspace import database

router = APIRouter()
ARK = "https://ark.cn-beijing.volces.com/api/v3"
MODEL = "doubao-seed-audio-1-5-261128"
REFERENCE_LIMIT = 15_000_000
TRANSIENT_ERRORS = (OSError, KeyError, IndexError, ValueError, TypeError)


class KeySettings(BaseModel):
    key: SecretStr | None


class KeyStatus(BaseModel):
    source: Literal["local", "environment", "none"]
    verified: bool = False


class SeedRequest(GenerateRequest):
    prompt: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=10_000)]
    reference_id: str | None = Field(default=None, max_length=40)


class SeedResult(BaseModel):
    clips: list[AudioClip]
    duration_ms: int | None = None
    failures: list[str]


def read_credentials(connection: Connection) -> tuple[str, KeyStatus]:
    settings = dict(connection.execute(
        "SELECT name, value FROM settings WHERE name IN ('seed_audio_key', 'seed_audio_verified')"
    ).fetchall())
    local = settings.get("seed_audio_key", "")
    key = local or os.getenv("ARK_API_KEY", "").strip()
    source = "local" if local else "environment" if key else "none"
    verified = bool(key and settings.get("seed_audio_verified") == sha256(key.encode()).hexdigest())
    return key, KeyStatus(source=source, verified=verified)


def credentials() -> tuple[str, KeyStatus]:
    with database() as connection:
        return read_credentials(connection)


def set_verification(key: str, verified: bool) -> KeyStatus:
    with database() as connection:
        connection.execute("BEGIN IMMEDIATE")
        if read_credentials(connection)[0] != key:
            raise HTTPException(409, "密钥已更改，请重新测试")
        if verified:
            connection.execute("INSERT OR REPLACE INTO settings (name, value) VALUES ('seed_audio_verified', ?)",
                               (sha256(key.encode()).hexdigest(),))
        else:
            connection.execute("DELETE FROM settings WHERE name = 'seed_audio_verified'")
        return read_credentials(connection)[1]


@router.get("/api/settings/api/seed-audio")
def key_status() -> KeyStatus:
    return credentials()[1]


@router.put("/api/settings/api/seed-audio")
def save_key(inputs: KeySettings) -> KeyStatus:
    key = inputs.key.get_secret_value().strip() if inputs.key else ""
    if len(key) > 256 or any(ord(char) < 33 or ord(char) > 126 for char in key):
        raise HTTPException(422, "API 密钥格式无效")
    with database() as connection:
        connection.execute("BEGIN IMMEDIATE")
        previous = connection.execute("SELECT value FROM settings WHERE name = 'seed_audio_key'").fetchone()
        if key != (previous["value"] if previous else ""):
            connection.execute("DELETE FROM settings WHERE name = 'seed_audio_verified'")
        connection.execute("INSERT OR REPLACE INTO settings (name, value) VALUES ('seed_audio_key', ?)", (key,))
    return key_status()


def ark_json(path: str, key: str, timeout: int, payload: dict | None = None) -> dict:
    request = Request(
        f"{ARK}/{path}",
        data=json.dumps(payload, ensure_ascii=False).encode() if payload is not None else None,
        headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
    )
    with urlopen(request, timeout=timeout) as response:
        return json.load(response)


@router.post("/api/settings/api/seed-audio/test")
def test_key() -> KeyStatus:
    key, _ = credentials()
    if not key:
        raise HTTPException(412, "请先配置火山方舟 API 密钥")
    try:
        models = ark_json("models", key, 15)["data"]
        visible = any(model.get("id") == MODEL for model in models)
    except HTTPError as error:
        if error.code in (401, 403):
            set_verification(key, False)
            raise HTTPException(412, "方舟 API 密钥无效或缺少权限") from error
        raise HTTPException(502, f"方舟 API 测试失败（HTTP {error.code}）") from error
    except TRANSIENT_ERRORS as error:
        raise HTTPException(502, "方舟 API 测试失败，请检查网络或稍后重试") from error
    status = set_verification(key, visible)
    if not visible:
        raise HTTPException(412, "当前密钥未查询到 Seed-Audio 1.5，请检查方舟模型开通情况及密钥权限")
    return status


def convert_reference(path: Path) -> bytes:
    ffmpeg = which("ffmpeg")
    if not ffmpeg:
        raise HTTPException(415, "参考音频请使用 PCM WAV，其他格式需要后端安装 FFmpeg")
    try:
        # Raw PCM keeps the frame length measurable when FFmpeg writes to a pipe.
        result = subprocess.run(
            [ffmpeg, "-nostdin", "-v", "error", "-i", str(path), "-vn", "-t", "31",
             "-ac", "2", "-ar", "48000", "-f", "s16le", "pipe:1"],
            check=True, capture_output=True, timeout=20,
        )
    except (OSError, subprocess.SubprocessError) as error:
        raise HTTPException(422, "无法解码参考音频") from error
    data = BytesIO()
    with wave.open(data, "wb") as wav:
        wav.setparams((2, 2, 48000, 0, "NONE", "not compressed"))
        wav.writeframes(result.stdout)
    return data.getvalue()


def prepare_reference(path: Path) -> str:
    with path.open("rb") as source:
        try:
            wav = wave.open(source, "rb")
        except (wave.Error, EOFError):
            wav = wave.open(BytesIO(convert_reference(path)), "rb")
        with wav:
            rate, frames = wav.getframerate(), wav.getnframes()
            if not 0 < frames <= rate * 30:
                raise HTTPException(422, "参考音频必须有声音数据且时长不超过 30 秒")
            frame_size = wav.getnchannels() * wav.getsampwidth()
            if max(frames, 2 * rate) * frame_size + 44 > REFERENCE_LIMIT:
                raise HTTPException(413, "参考音频处理后超过 15 MB")
            samples = wav.readframes(frames)
            if len(samples) != frames * frame_size:
                raise HTTPException(422, "参考音频不完整，请重新导入")
            padded = BytesIO()
            with wave.open(padded, "wb") as output:
                output.setparams(wav.getparams())
                output.writeframes(samples)
                silence = b"\x80" if wav.getsampwidth() == 1 else b"\x00"
                output.writeframes(silence * (max(0, 2 * rate - frames) * frame_size))
    return "data:audio/wav;base64," + b64encode(padded.getvalue()).decode("ascii")


def generate_clip(key: str, payload: dict, index: int) -> tuple[AudioClip, int | None]:
    result = ark_json("contents/generations", key, 180, payload)
    url = result["content"]["audios"][0]["url"]
    host = urlsplit(url)
    if host.scheme != "https" or not host.hostname or not host.hostname.endswith(".volces.com"):
        raise ValueError("Unexpected Ark output URL")
    path = DIRECTORY / f"{uuid4().hex}.wav"
    temporary = path.with_suffix(".download")
    try:
        with urlopen(url, timeout=60) as response:
            if urlsplit(response.geturl()).scheme != "https":
                raise ValueError("Unexpected download protocol")
            data = response.read(MAX_UPLOAD + 1)
        if len(data) > MAX_UPLOAD or data[0:4] != b"RIFF" or data[8:12] != b"WAVE":
            raise ValueError("Invalid WAV download")
        temporary.write_bytes(data)
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)
    duration = (result.get("usage") or {}).get("duration_ms")
    return describe(path, f"Seed-Audio {index:02}.wav"), duration if isinstance(duration, int) and duration >= 0 else None


def error_message(error: Exception) -> str:
    if isinstance(error, HTTPError):
        if error.code in (401, 403):
            return "未正确配置火山方舟 API，请检查密钥、模型权限及计费状态"
        if error.code == 429:
            return "方舟 API 请求受限，请稍后重试"
        if error.code == 402:
            return "方舟 API 余额或计费状态异常"
        return f"方舟 API 返回 HTTP {error.code}"
    if isinstance(error, (URLError, TimeoutError)):
        return "方舟 API 或音频下载连接超时或失败"
    return "方舟返回的音频无法读取或保存"


@router.post("/api/audio/seed-audio/generate")
def generate_seed_audio(inputs: SeedRequest) -> SeedResult:
    key, _ = credentials()
    if not key:
        raise HTTPException(412, "未正确配置 API，请在设置里配置火山方舟密钥")
    content = [{"type": "text", "text": inputs.prompt}]
    if inputs.reference_id:
        try:
            reference = prepare_reference(audio_path(inputs.reference_id))
        except OSError as error:
            raise HTTPException(422, "无法读取参考音频，请重新导入") from error
        content.append({"type": "audio_url", "role": "reference_audio", "audio_url": {"url": reference}})
    payload = {"model": MODEL, "content": content, "output_format": "wav"}
    DIRECTORY.mkdir(parents=True, exist_ok=True)
    # Validate the real generation request with the first candidate before submitting the rest.
    try:
        first = generate_clip(key, payload, 1)
    except TRANSIENT_ERRORS as error:
        status = 412 if isinstance(error, HTTPError) and error.code in (401, 403) else 502
        raise HTTPException(status, error_message(error)) from error
    results = [first]
    failures = []
    if inputs.count > 1:
        with ThreadPoolExecutor(max_workers=3) as pool:
            jobs = {pool.submit(generate_clip, key, payload, index): index for index in range(2, inputs.count + 1)}
            for job, index in jobs.items():
                try:
                    results.append(job.result())
                except TRANSIENT_ERRORS as error:
                    failures.append(f"第 {index} 条：{error_message(error)}")
    durations = [duration for _, duration in results if duration is not None]
    return SeedResult(
        clips=[clip for clip, _ in results],
        duration_ms=sum(durations) if len(durations) == len(results) else None,
        failures=failures,
    )
