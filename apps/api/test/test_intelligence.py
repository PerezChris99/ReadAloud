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


@pytest.mark.parametrize("provider", ["gemini", "groq"])
def test_provider_request_contract(monkeypatch, provider):
    import json
    import httpx

    monkeypatch.setenv("GEMINI_API_KEY", "fake-google")
    monkeypatch.setenv("GROQ_API_KEY", "fake-groq")
    monkeypatch.delenv("REDIS_URL", raising=False)
    monkeypatch.setenv("APP_ENV", "development")
    monkeypatch.setattr(ai, "_local_counts", {})
    client_class = httpx.AsyncClient

    def respond(request):
        body = json.loads(request.content)
        assert request.method == "POST"
        if provider == "gemini":
            assert request.url.host == "generativelanguage.googleapis.com"
            assert request.headers["x-goog-api-key"] == "fake-google"
            assert json.loads(body["contents"][0]["parts"][0]["text"])["quoted_passage"] == "A difficult idea."
            assert body["generationConfig"]["responseMimeType"] == "application/json"
            return httpx.Response(200, json={"candidates": [{"content": {"parts": [{"text": '{"pace":"gentle","explanation":"Plain words."}'}]}}]})
        assert request.url.host == "api.groq.com"
        assert request.headers["authorization"] == "Bearer fake-groq"
        assert json.loads(body["messages"][1]["content"])["quoted_passage"] == "A difficult idea."
        assert body["response_format"]["type"] == "json_object"
        return httpx.Response(200, json={"choices": [{"message": {"content": '{"pace":"gentle","explanation":"Plain words."}'}}]})

    monkeypatch.setattr(ai.httpx, "AsyncClient", lambda **kwargs: client_class(transport=httpx.MockTransport(respond), **kwargs))
    result = asyncio.run(ai.generate(provider, ai.AssistRequest(passage="A difficult idea.", mode="simple")))
    assert result.provider == provider
    assert result.explanation == "Plain words."


def test_assist_validation_error_does_not_echo_passage(monkeypatch):
    from fastapi.testclient import TestClient
    from app.main import app
    from app.security import verify_client
    monkeypatch.setitem(app.dependency_overrides, verify_client, lambda: None)
    response = TestClient(app).post("/v1/reading/assist", json={"passage": "private marker", "mode": "invalid"})
    assert response.status_code == 422
    assert "private marker" not in response.text


def test_provider_status_and_disabled_endpoint(monkeypatch):
    from fastapi.testclient import TestClient
    from app.main import app
    from app.security import verify_client
    monkeypatch.setitem(app.dependency_overrides, verify_client, lambda: None)
    monkeypatch.setenv("READALOUD_AI_ENABLED", "false")
    client = TestClient(app)
    status = client.get("/v1/reading/providers")
    assert status.status_code == 200
    assert status.json() == {"gemini": False, "groq": False}
    response = client.post("/v1/reading/assist", json={"passage": "A sentence.", "mode": "simple"})
    assert response.status_code == 503
