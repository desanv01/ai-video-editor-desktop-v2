"""Explicit tests of the cloud connections configured for Desktop Settings."""

import json
from urllib.parse import urlsplit

import httpx


PROVIDER_CARD_ROUTES = {
    "mistral": "voxtral",
    "openai": "openai-embeddings",
    "deepseek": "deepseek-v4-flash",
    "deepseek-flash": "deepseek-v4-flash",
    "deepseek-chat": "deepseek-v4-flash",
    "deepseek-reasoner": "deepseek-v4-flash",
    "alibaba": "qwen-3.7-plus",
}


async def check_cloud_connection(settings, family: str, model: str | None) -> dict:
    settings_fields = {
        "mistral": (settings.MISTRAL_API_KEY, settings.MISTRAL_BASE_URL),
        "openai": (settings.OPENAI_API_KEY, "https://api.openai.com/v1"),
        "deepseek": (settings.DEEPSEEK_API_KEY, settings.DEEPSEEK_BASE_URL),
        "alibaba": (settings.ALIBABA_API_KEY, settings.ALIBABA_BASE_URL),
    }
    key, base = settings_fields[family]
    configured = bool(key)

    def result(code: str, message: str, *, contacted: bool = True, details: dict | None = None) -> dict:
        return {
            "status": code, "configured": configured, "usable": code == "available",
            "network_tested": contacted, "message": message, "details": details or {},
        }

    def invalid_deepseek_response(*, incomplete: bool) -> dict:
        return result(
            "unexpected_response",
            "DeepSeek returned an incomplete JSON response." if incomplete
            else "DeepSeek returned an invalid JSON response.",
            details={
                "response_kind": "incomplete_json" if incomplete else "invalid_json",
                "retryable": True,
            },
        )

    if not configured:
        return result("not_configured", "Save a provider key, then test the connection.", contacted=False)
    url = urlsplit(base)
    if url.scheme != "https" or not url.hostname or url.username or url.password or url.query or url.fragment:
        return result("invalid_endpoint", "The configured provider endpoint is invalid.", contacted=False)

    # Use the chat endpoint for compatible deployments where model aliases can be
    # callable even when they are absent from the vendor's catalog.
    chat = family in {"deepseek", "alibaba"}
    try:
        async with httpx.AsyncClient(timeout=12.0, follow_redirects=False) as client:
            headers = {"Authorization": f"Bearer {key}"}
            if chat:
                body = {
                    "model": model, "messages": [{"role": "user", "content": "Reply OK."}], "max_tokens": 16,
                }
                if family == "deepseek":
                    body.update({
                        "messages": [
                            {
                                "role": "system",
                                "content": (
                                    'Respond with a single JSON object containing the boolean field "ok". '
                                    'Example: {"ok": true}. Omit Markdown and explanations.'
                                ),
                            },
                            {"role": "user", "content": 'Confirm this connection by setting "ok" to true in JSON.'},
                        ],
                        "max_tokens": 256,
                        "response_format": {"type": "json_object"},
                        "thinking": {"type": "disabled"},
                    })
                response = await client.post(base.rstrip("/") + "/chat/completions", headers=headers, json=body)
            else:
                response = await client.get(base.rstrip("/") + "/models", headers=headers)
    except httpx.RequestError:
        return result("network_error", "Could not reach the provider. Check your connection and try again.")

    if response.status_code in {401, 403}:
        return result("authentication_failed", "The provider rejected this key or its permissions.")
    if response.status_code in {400, 404, 422}:
        return result("model_unavailable", "The provider did not accept the configured model or endpoint.")
    if response.status_code in {402, 429}:
        return result("limited", "The provider reported a quota, billing, or rate limit.")
    if not response.is_success:
        return result("unavailable", "The provider could not complete the connection test.")

    try:
        payload = response.json()
        entries = payload.get("choices" if chat else "data") if isinstance(payload, dict) else None
    except ValueError:
        entries = None
    if not isinstance(entries, list) or (chat and not entries):
        if family == "deepseek":
            return invalid_deepseek_response(incomplete=isinstance(entries, list))
        return result("unexpected_response", "The provider returned an unexpected response.")
    if family == "deepseek":
        first = entries[0] if isinstance(entries[0], dict) else {}
        message = first.get("message")
        content = message.get("content") if isinstance(message, dict) else None
        if first.get("finish_reason") == "length" or content is None or content == "":
            return invalid_deepseek_response(incomplete=True)
        try:
            confirmation = json.loads(content)
        except (TypeError, ValueError, RecursionError):
            confirmation = None
        if first.get("finish_reason") != "stop" or not isinstance(confirmation, dict) or confirmation.get("ok") is not True:
            return invalid_deepseek_response(incomplete=False)
    if not chat and model and not any(
        isinstance(item, dict) and (item.get("id") == model or model in (item.get("aliases") or []))
        for item in entries
    ):
        return result("model_unavailable", "The key was accepted, but the configured model was not in its catalog.")
    return result("available", "The provider accepted the connection test.")
