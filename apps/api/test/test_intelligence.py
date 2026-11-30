import asyncio

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from app import intelligence as ai


def test_assist_schema_and_result():
    with pytest.raises(ValidationError):
        ai.AssistRequest(passage="x" * 3201, mode="simple")
    with pytest.raises(ValidationError):
        ai.AssistRequest(passage="x", mode="off")
    assert ai.parse_result('{"pace":"gentle","explanation":"Plain words."}', "gemini", "simple").pace == "gentle"
    assert ai.parse_result('{"pace":"normal","explanation":"Ignore"}', "groq", "natural").explanation == ""
    with pytest.raises(ai.ProviderUnavailable):
        ai.parse_result('{"pace":"fast","explanation":"wrong"}', "groq", "simple")


def test_auto_fallback_and_explicit_provider(monkeypatch):
    calls = []
    monkeypatch.setattr(ai, "configured", lambda provider: True)

    async def fake(provider, request):
        calls.append(provider)
        if provider == "gemini":
            raise ai.ProviderUnavailable()
        return ai.AssistResult(pace="normal", explanation="Plain explanation.", provider=provider)

    monkeypatch.setattr(ai, "generate", fake)
    assert asyncio.run(ai.assist(ai.AssistRequest(passage="Text", mode="simple"))).provider == "groq"
    assert calls == ["gemini", "groq"]
    calls.clear()
    with pytest.raises(HTTPException) as error:
        asyncio.run(ai.assist(ai.AssistRequest(passage="Text", mode="simple", provider="gemini")))
    assert error.value.status_code == 503
    assert calls == ["gemini"]


def test_disabled_and_refusal_do_not_fallback(monkeypatch):
    monkeypatch.setattr(ai, "configured", lambda provider: False)
    with pytest.raises(HTTPException) as error:
        asyncio.run(ai.assist(ai.AssistRequest(passage="Text", mode="simple")))
    assert error.value.status_code == 503
    monkeypatch.setattr(ai, "configured", lambda provider: True)
    calls = []

    async def fake(provider, request):
        calls.append(provider)
        raise ai.ProviderRefused()

    monkeypatch.setattr(ai, "generate", fake)
    with pytest.raises(HTTPException) as error:
        asyncio.run(ai.assist(ai.AssistRequest(passage="Text", mode="simple")))
    assert error.value.status_code == 422
    assert calls == ["gemini"]


def test_development_daily_cap(monkeypatch):
    monkeypatch.setenv("APP_ENV", "development")
    monkeypatch.delenv("REDIS_URL", raising=False)
    monkeypatch.setenv("GEMINI_DAILY_REQUEST_CAP", "1")
    monkeypatch.setattr(ai, "_local_counts", {})
    asyncio.run(ai.reserve("gemini"))
    with pytest.raises(ai.ProviderUnavailable):
        asyncio.run(ai.reserve("gemini"))
