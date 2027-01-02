import asyncio

import main
import numpy as np


class FakeEmbeddingModel:
    def __init__(self) -> None:
        self.calls: list[list[str]] = []

    def encode(self, texts: list[str]) -> np.ndarray:
        self.calls.append(list(texts))
        return np.array([[float(len(text)), 1.0] for text in texts])


def test_local_provider_encodes_the_whole_batch_in_one_call(monkeypatch):
    fake = FakeEmbeddingModel()
    monkeypatch.setattr(main, "EMBEDDING_PROVIDER", "local")
    monkeypatch.setattr(main, "embedding_model", fake)
    monkeypatch.setattr(main, "TARGET_DIMENSION", 2)

    request = main.OpenAIEmbedRequest(model="test-model", input=["alpha", "beta", "gamma"])
    response = asyncio.run(main.v1_embeddings(request))

    assert fake.calls == [["alpha", "beta", "gamma"]]
    assert [item.index for item in response.data] == [0, 1, 2]
    assert response.data[1].embedding == [4.0, 1.0]
    assert response.usage.total_tokens == sum(len(text) // 4 for text in ["alpha", "beta", "gamma"])


def test_local_provider_still_accepts_a_single_string_input(monkeypatch):
    fake = FakeEmbeddingModel()
    monkeypatch.setattr(main, "EMBEDDING_PROVIDER", "local")
    monkeypatch.setattr(main, "embedding_model", fake)
    monkeypatch.setattr(main, "TARGET_DIMENSION", 2)

    request = main.OpenAIEmbedRequest(model="test-model", input="alpha")
    response = asyncio.run(main.v1_embeddings(request))

    assert fake.calls == [["alpha"]]
    assert response.data[0].embedding == [5.0, 1.0]
