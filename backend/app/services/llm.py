"""
LLM service - compatibility wrapper around the provider registry.
"""

import json
import logging
import re
from typing import Awaitable, Callable, List, Optional

from providers import (
    ChatProvider,
    ChatRequest,
    EmbeddingProvider,
    EmbeddingRequest,
    ProviderKind,
    get_provider_registry,
)
from providers.interfaces import StructuredChatError

logger = logging.getLogger(__name__)


def _reject_json_constant(_value: str):
    raise ValueError("Non-finite JSON constant")


def is_unit_score(value: object) -> bool:
    return type(value) in (int, float) and 0 <= value <= 1


class StructuredBatchAnalysis:
    """Collect validated section results and retry unresolved sections in smaller groups."""

    def __init__(self, result_key: str):
        self.result_key = result_key
        self.results: dict[int, dict] = {}
        self.warnings: list[str] = []
        self.attempts = 0
        self.failures = 0

    async def collect(
        self,
        indices: list[int],
        request: Callable[[list[int], bool], Awaitable[dict]],
        valid_entry: Callable[[dict], bool],
        *,
        retry: bool = False,
    ) -> None:
        self.attempts += 1
        try:
            response = await request(indices, retry)
        except StructuredChatError as exc:
            self.failures += 1
            if exc.reason == "provider_error":
                return
            response = {}
        except json.JSONDecodeError:
            self.failures += 1
            response = {}
        except Exception:
            self.failures += 1
            logger.warning("Structured batch request failed with a provider error")
            return
        else:
            entries = response.get(self.result_key) if isinstance(response, dict) else None
            if not isinstance(entries, list):
                entries = []
            requested = set(indices)
            by_index = {}
            duplicates = set()
            for entry in entries:
                index = entry.get("segment_index") if isinstance(entry, dict) else None
                if type(index) is not int or index not in requested:
                    continue
                if index in by_index:
                    duplicates.add(index)
                by_index[index] = entry
            valid = {
                index: entry for index, entry in by_index.items()
                if index not in duplicates and valid_entry(entry)
            }
            self.results.update(valid)
            if valid and isinstance(response.get("warnings"), list):
                self.warnings.extend(warning for warning in response["warnings"]
                                     if isinstance(warning, str) and warning.strip())
            if len(valid) != len(indices):
                self.failures += 1
                logger.info("Structured batch schema mismatch: requested=%d validated=%d", len(indices), len(valid))

        if retry:
            return
        unresolved = [index for index in indices if index not in self.results]
        if len(unresolved) > 1:
            midpoint = len(unresolved) // 2
            await self.collect(unresolved[:midpoint], request, valid_entry, retry=True)
            await self.collect(unresolved[midpoint:], request, valid_entry, retry=True)
        elif unresolved:
            await self.collect(unresolved, request, valid_entry, retry=True)

    def summary(self, total: int, fallback_segments: int | None = None) -> dict:
        if fallback_segments is None:
            fallback_segments = total - len(self.results)
        if fallback_segments == 0:
            source = "llm"
        elif fallback_segments == total:
            source = "local_rules"
        else:
            source = "llm_with_local_fallback"
        return {
            "analysis_source": source,
            "batches_attempted": self.attempts,
            "batches_failed": self.failures,
            "fallback_segments": fallback_segments,
        }


class LLMService:
    """Handles existing LLM calls while delegating to typed AI providers."""

    def _provider_for_kind(self, kind: ProviderKind):
        registry = get_provider_registry()
        mode_config = registry.processing_mode_for(kind)
        provider_id = mode_config.api_provider_id or registry.default_provider_id(kind)
        return registry.get(kind, provider_id)

    def provider_id_for_kind(self, kind: ProviderKind) -> str:
        """Return the provider id that will be used for a capability."""
        return self._provider_for_kind(kind).metadata.provider_id

    def chat_route(self) -> tuple[str, str | None]:
        metadata = self._provider_for_kind(ProviderKind.CHAT).metadata
        return metadata.provider_id, metadata.default_model

    async def chat(
        self,
        messages: List[dict],
        model: Optional[str] = None,
        temperature: float = 0.3,
        max_tokens: int = 4096,
        response_format: Optional[dict] = None,
    ) -> str:
        """
        Send a chat completion request through the default chat provider.

        Args:
            messages: [{"role": "system", "content": "..."}, {"role": "user", "content": "..."}]
            model: Override model name
            temperature: 0.0 = deterministic, 1.0 = creative
            response_format: {"type": "json_object"} for structured output

        Returns:
            The assistant's response text.
        """
        provider = self._provider_for_kind(ProviderKind.CHAT)
        if not isinstance(provider, ChatProvider):
            raise TypeError("Default chat provider does not implement ChatProvider")

        response = await provider.chat(
            ChatRequest(
                messages=messages,
                model=model,
                temperature=temperature,
                max_tokens=max_tokens,
                response_format=response_format,
            )
        )
        return response.text

    async def chat_json(
        self,
        messages: List[dict],
        model: Optional[str] = None,
        temperature: float = 0.1,
        max_tokens: int = 4096,
    ) -> dict:
        """
        Send a chat request expecting JSON response.
        Automatically parses the response.
        """
        result = await self.chat(
            messages=messages,
            model=model,
            temperature=temperature,
            max_tokens=max_tokens,
            response_format={"type": "json_object"},
        )
        if not isinstance(result, str) or not result.strip():
            reason = "blank" if isinstance(result, str) or result is None else "invalid_json"
            logger.info("Structured chat outcome=%s", reason)
            raise StructuredChatError(reason)
        text = result.strip()
        fenced = re.fullmatch(r"```(?:json)?\s*(.*?)\s*```", text, re.IGNORECASE | re.DOTALL)
        if fenced:
            text = fenced.group(1)
        try:
            parsed = json.loads(text, parse_constant=_reject_json_constant)
        except (ValueError, RecursionError):
            logger.info("Structured chat outcome=invalid_json")
            raise StructuredChatError("invalid_json") from None
        if not isinstance(parsed, dict):
            logger.info("Structured chat outcome=invalid_json_object")
            raise StructuredChatError("invalid_json")
        return parsed

    async def embed(self, texts: List[str]) -> List[List[float]]:
        """
        Generate embeddings through the default embedding provider.

        Args:
            texts: List of strings to embed

        Returns:
            List of embedding vectors
        """
        provider = self._provider_for_kind(ProviderKind.EMBEDDING)
        if not isinstance(provider, EmbeddingProvider):
            raise TypeError("Default embedding provider does not implement EmbeddingProvider")

        response = await provider.embed(EmbeddingRequest(texts=texts))
        return response.embeddings

    async def embed_single(self, text: str) -> List[float]:
        """Embed a single text string."""
        embeddings = await self.embed([text])
        return embeddings[0]


# Singleton
llm_service = LLMService()
