import json
from typing import Annotated, Literal
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from fastapi import APIRouter, HTTPException
from pydantic import AliasChoices, BaseModel, Field, StringConstraints, model_validator

from server.workspace import ApiStatus, deepseek_credentials, read_project_settings, set_deepseek_verification

router = APIRouter(prefix="/api/prompts")
api_router = APIRouter(prefix="/api/settings/api")
PromptText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=6000)]
DeepSeekModel = Literal["deepseek-flash", "deepseek-v4-pro"]


class PromptRequest(BaseModel):
    mode: Literal["generate", "rewrite"] = "rewrite"
    original: PromptText | None = None
    user_input: PromptText = Field(validation_alias=AliasChoices("user_input", "direction"))
    model: DeepSeekModel = "deepseek-flash"

    @model_validator(mode="after")
    def require_original_for_rewrite(self) -> "PromptRequest":
        if self.mode == "rewrite" and self.original is None:
            raise ValueError("修改模式需要原提示词")
        return self


class RewriteResult(BaseModel):
    prompt: str
    mode: Literal["deepseek"] = "deepseek"


def complete(api_key: str, model: DeepSeekModel, messages: list[dict[str, str]], max_tokens: int, timeout: int) -> str:
    payload = {
        "model": model,
        "thinking": {"type": "disabled"},
        "max_tokens": max_tokens,
        "messages": messages,
    }
    request = Request(
        "https://api.deepseek.com/chat/completions",
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
        method="POST",
    )
    with urlopen(request, timeout=timeout) as response:
        result = json.load(response)["choices"][0]["message"]["content"]
    if not isinstance(result, str) or not result.strip():
        raise ValueError("Empty prompt")
    return result.strip()


@api_router.post("/test", response_model=ApiStatus)
def test_api() -> ApiStatus:
    api_key, _ = deepseek_credentials()
    if not api_key:
        raise HTTPException(412, "请先配置 DeepSeek API")
    try:
        complete(api_key, "deepseek-flash", [{"role": "user", "content": "Reply with OK."}], max_tokens=8, timeout=15)
    except HTTPError as error:
        set_deepseek_verification(api_key, False)
        raise HTTPException(502, f"API 测试失败（DeepSeek HTTP {error.code}）") from error
    except (URLError, TimeoutError, KeyError, IndexError, TypeError, ValueError) as error:
        set_deepseek_verification(api_key, False)
        raise HTTPException(502, "API 测试失败，请检查网络后重试") from error
    if not set_deepseek_verification(api_key, True):
        raise HTTPException(409, "密钥已更改，请重新测试")
    return deepseek_credentials()[1]


@router.post("/rewrite", include_in_schema=False)
@router.post("/generate")
def generate_prompt(inputs: PromptRequest) -> RewriteResult:
    api_key, status = deepseek_credentials()
    if not status.verified:
        raise HTTPException(412, "未正确配置 API")
    context = {
        "project": read_project_settings().model_dump(),
        "user_input": inputs.user_input,
    }
    if inputs.mode == "generate":
        instruction = (
            "Turn the user's idea into a concrete, standalone game sound-effect generation prompt. "
            "Describe the foreground sound, material, attack, decay and timing as relevant. "
            "Respect explicit constraints and use the user's language."
        )
    else:
        context["original"] = inputs.original
        instruction = (
            "Rewrite the original game sound-effect prompt using the user's revision. "
            "Preserve unaffected sound characteristics and hard constraints. Resolve conflicts "
            "in favor of the revision and use the original prompt's language."
        )
    messages = [
        {
            "role": "system",
            "content": (
                f"{instruction} Return one complete, standalone sound generation prompt that can be "
                "used directly, without a title, quotation, or explanation. Integrate the project "
                "style and requirements into the resulting prompt."
            ),
        },
        {
            "role": "user",
            "content": json.dumps(context, ensure_ascii=False),
        },
    ]
    try:
        result = complete(api_key, inputs.model, messages, max_tokens=1024, timeout=40)
    except HTTPError as error:
        if error.code in (401, 403):
            set_deepseek_verification(api_key, False)
            raise HTTPException(412, "未正确配置 API") from error
        raise HTTPException(502, "生成失败") from error
    except (URLError, TimeoutError, KeyError, IndexError, TypeError, ValueError) as error:
        raise HTTPException(502, "生成失败") from error
    return RewriteResult(prompt=result)
