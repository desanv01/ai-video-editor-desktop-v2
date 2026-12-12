"""OpenAI-compatible provider adapters."""

import logging
import time
from typing import Optional

from providers.interfaces import (
    ChatProvider,
    ChatRequest,
    ChatResponse,
    EmbeddingProvider,
    EmbeddingRequest,
    EmbeddingResponse,
    ProviderCapability,
    ProviderHealth,
    ProviderHealthStatus,
    ProviderKind,
    ProviderMetadata,
    StructuredChatError,
)

logger = logging.getLogger(__name__)


class OpenAICompatibleChatProvider(ChatProvider):
    """Chat provider for OpenAI-compatible completion APIs such as DeepSeek."""

    def __init__(
        self,
        *,
        provider_id: str,
        label: str,
        provider_name: str,
        api_key: str,
        default_model: str,
        base_url: Optional[str] = None,
    ):
        self._api_key = api_key
        self._default_model = default_model
        self._client = None
        self._client_api_key = api_key or "not-configured"
        self._base_url = base_url
        self._metadata = ProviderMetadata(
            provider_id=provider_id,
            kind=ProviderKind.CHAT,
            label=label,
            provider_name=provider_name,
            default_model=default_model,
            capabilities=(
                ProviderCapability("chat", "General chat/reasoning completions."),
                ProviderCapability("json", "Structured JSON response format when supported."),
            ),
        )

    @property
    def metadata(self) -> ProviderMetadata:
        return self._metadata

    async def health(self) -> ProviderHealth:
        if not self._api_key:
            return ProviderHealth(
                status=ProviderHealthStatus.NOT_CONFIGURED,
                message=f"{self.metadata.label} API key is not configured.",
            )
        return await super().health()

    def _get_client(self):
        if self._client is None:
            from openai import AsyncOpenAI

            self._client = AsyncOpenAI(
                api_key=self._client_api_key,
                base_url=self._base_url,
            )
        return self._client

    async def chat(self, request: ChatRequest) -> ChatResponse:
        model = request.model or self._default_model
        structured = (request.response_format or {}).get("type") == "json_object"
        kwargs = {
            "model": model,
            "messages": request.messages,
            "temperature": request.temperature,
            "max_tokens": request.max_tokens,
        }
        if request.response_format:
            kwargs["response_format"] = request.response_format
        if structured and self.metadata.provider_name == "deepseek":
            kwargs["extra_body"] = {"thinking": {"type": "disabled"}}

        started = time.monotonic()
        try:
            response = await self._get_client().chat.completions.create(**kwargs)
        except Exception as exc:
            if not structured:
                raise
            status = getattr(exc, "status_code", None)
            logger.warning(
                "Structured chat provider=%s outcome=provider_error http_status=%s elapsed_ms=%d",
                self.metadata.provider_name,
                status if type(status) is int and 100 <= status <= 599 else None,
                (time.monotonic() - started) * 1000,
            )
            raise StructuredChatError("provider_error") from None

        if not structured:
            return ChatResponse(
                text=response.choices[0].message.content or "",
                provider_id=self.metadata.provider_id,
                model=model,
                raw=response,
            )

        choices = getattr(response, "choices", None)
        choice = choices[0] if choices else None
        finish = getattr(choice, "finish_reason", None)
        content = getattr(getattr(choice, "message", None), "content", None)
        if finish == "length":
            outcome = "length"
        elif choice is None or finish not in (None, "stop"):
            outcome = "invalid_completion"
        elif content is None or (isinstance(content, str) and not content.strip()):
            outcome = "blank"
        elif not isinstance(content, str):
            outcome = "invalid_completion"
        else:
            outcome = "received"
        logger.info(
            "Structured chat provider=%s outcome=%s content_chars=%d elapsed_ms=%d",
            self.metadata.provider_name, outcome,
            len(content) if isinstance(content, str) else 0,
            (time.monotonic() - started) * 1000,
        )
        if outcome != "received":
            raise StructuredChatError(outcome)
        return ChatResponse(
            text=content,
            provider_id=self.metadata.provider_id,
            model=model,
        )


class OpenAIEmbeddingProvider(EmbeddingProvider):
    """Embedding provider backed by OpenAI's embedding API."""

    def __init__(
        self,
        *,
        provider_id: str,
        label: str,
        api_key: str,
        default_model: str,
        default_dimensions: int,
    ):
        self._api_key = api_key
        self._default_model = default_model
        self._default_dimensions = default_dimensions
        self._client = None
        self._client_api_key = api_key or "not-configured"
        self._metadata = ProviderMetadata(
            provider_id=provider_id,
            kind=ProviderKind.EMBEDDING,
            label=label,
            provider_name="openai",
            default_model=default_model,
            capabilities=(
                ProviderCapability("embed", "Text embedding vectors."),
                ProviderCapability("batching", "Multiple texts per embedding call."),
            ),
        )

    @property
    def metadata(self) -> ProviderMetadata:
        return self._metadata

    async def health(self) -> ProviderHealth:
        if not self._api_key:
            return ProviderHealth(
                status=ProviderHealthStatus.NOT_CONFIGURED,
                message="OpenAI API key is not configured.",
            )
        return await super().health()

    def _get_client(self):
        if self._client is None:
            from openai import AsyncOpenAI

            self._client = AsyncOpenAI(api_key=self._client_api_key)
        return self._client

    async def embed(self, request: EmbeddingRequest) -> EmbeddingResponse:
        model = request.model or self._default_model
        dimensions = request.dimensions or self._default_dimensions
        response = await self._get_client().embeddings.create(
            model=model,
            input=request.texts,
            dimensions=dimensions,
        )
        return EmbeddingResponse(
            embeddings=[item.embedding for item in response.data],
            provider_id=self.metadata.provider_id,
            model=model,
            dimensions=dimensions,
            raw=response,
        )
