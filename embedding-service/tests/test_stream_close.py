import asyncio
import socket

import httpx
import pytest
import uvicorn
from fastapi import FastAPI
from fastapi.responses import StreamingResponse

import main

STREAM_GENERATORS = [
    "_stream_siliconflow_response",
    "_stream_openrouter_response",
    "_stream_cli_proxy_response",
]


class EndlessUpstream:
    def __init__(self) -> None:
        self.closed = asyncio.Event()

    async def aiter_lines(self):
        index = 0
        while True:
            index += 1
            yield 'data: {"n": %d}' % index
            await asyncio.sleep(0.01)

    async def aclose(self) -> None:
        self.closed.set()


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


async def _disconnect_early(generator_name: str) -> bool:
    upstream = EndlessUpstream()
    app = FastAPI()

    @app.get("/stream")
    async def stream():
        return StreamingResponse(getattr(main, generator_name)(upstream, "model"), media_type="text/event-stream")

    port = _free_port()
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="error"))
    serving = asyncio.create_task(server.serve())
    try:
        while not server.started:
            await asyncio.sleep(0.01)

        async with httpx.AsyncClient() as client:
            async with client.stream("GET", f"http://127.0.0.1:{port}/stream") as response:
                async for _ in response.aiter_text():
                    break

        await asyncio.wait_for(upstream.closed.wait(), timeout=5)
        return True
    except asyncio.TimeoutError:
        return False
    finally:
        server.should_exit = True
        await serving


@pytest.mark.parametrize("generator_name", STREAM_GENERATORS)
def test_upstream_response_is_closed_when_client_disconnects(generator_name: str) -> None:
    assert asyncio.run(_disconnect_early(generator_name))
