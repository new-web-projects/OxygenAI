"""
An in-process, OpenAI-compatible "local runtime" for the P4 tests.

A real HTTP server on 127.0.0.1 (an ephemeral port, in a background thread) rather than an httpx mock
transport, so the code under test makes real socket connections: "connection refused" when the server
is stopped is the genuine article, not a simulated exception. It speaks the two endpoints every
runtime in the catalog shares:

    GET  /v1/models
    POST /v1/chat/completions

and can be told to misbehave the ways real runtimes do: list no models, 404 on a model that is not
pulled, demand an API key, answer 5xx a few times, answer slowly, or stop listening entirely.

This is a TEST DOUBLE. It proves the application's handling of the OpenAI-compatible protocol and of
runtime failure modes; it is not evidence that llama.cpp, Ollama, vLLM, LiteRT-LM or MLX behave
identically, none of which exist in the development sandbox.
"""

from __future__ import annotations

import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

DEFAULT_REPLY = json.dumps(
    {
        "direction": "LONG",
        "confidence": 64,
        "reasoning_summary": "Local runtime reasoning over the supplied indicator values.",
        "supporting_evidence": ["rsi14", "ema20"],
        "contradicting_evidence": [],
    }
)


class FakeRuntime:
    def __init__(self) -> None:
        self.models: list[str] | None = ["fake-model"]  # None => /models answers 404 (no models endpoint)
        self.reply: str = DEFAULT_REPLY
        self.missing: set[str] = set()  # model names answered with an Ollama-style 404
        self.require_key: str | None = None
        self.chat_status: int | None = None  # force every chat call to this status
        self.fail_first: int = 0  # answer the first N chat calls with 503
        self.delay_seconds: float = 0.0
        self.requests: list[dict[str, Any]] = []
        self._server: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None
        self.port: int = 0

    # ---- lifecycle ------------------------------------------------------

    def start(self, port: int = 0) -> "FakeRuntime":
        runtime = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None:  # silence the test output
                pass

            def _send(self, status: int, body: Any) -> None:
                data = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def _auth_ok(self) -> bool:
                if runtime.require_key is None:
                    return True
                return self.headers.get("Authorization") == f"Bearer {runtime.require_key}"

            def do_GET(self) -> None:  # noqa: N802
                runtime.requests.append({"method": "GET", "path": self.path, "auth": self.headers.get("Authorization")})
                if not self._auth_ok():
                    return self._send(401, {"error": {"message": "invalid api key"}})
                if self.path.rstrip("/").endswith("/models"):
                    if runtime.models is None:
                        return self._send(404, {"error": {"message": "not found"}})
                    return self._send(200, {"object": "list", "data": [{"id": m, "object": "model"} for m in runtime.models]})
                self._send(404, {"error": {"message": "not found"}})

            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("Content-Length") or 0)
                body = json.loads(self.rfile.read(length) or b"{}")
                runtime.requests.append({"method": "POST", "path": self.path, "auth": self.headers.get("Authorization"), "body": body})
                if not self._auth_ok():
                    return self._send(401, {"error": {"message": "invalid api key"}})
                if runtime.delay_seconds:
                    time.sleep(runtime.delay_seconds)
                chat_calls = sum(1 for r in runtime.requests if r["method"] == "POST")
                if runtime.fail_first and chat_calls <= runtime.fail_first:
                    return self._send(503, {"error": {"message": "loading model"}})
                if runtime.chat_status:
                    return self._send(runtime.chat_status, {"error": {"message": "forced failure"}})
                model = body.get("model", "")
                if model in runtime.missing:
                    return self._send(404, {"error": {"message": f'model "{model}" not found, try pulling it first'}})
                self._send(200, {
                    "id": "chatcmpl-test", "object": "chat.completion", "model": model,
                    "choices": [{"index": 0, "message": {"role": "assistant", "content": runtime.reply}, "finish_reason": "stop"}],
                })

        self._server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
        self._server.daemon_threads = True
        self.port = self._server.server_address[1]
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()
        return self

    def stop(self) -> None:
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
            self._server = None

    # ---- conveniences ---------------------------------------------------

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}/v1"

    @property
    def running(self) -> bool:
        return self._server is not None

    def chat_requests(self) -> list[dict[str, Any]]:
        return [r for r in self.requests if r["method"] == "POST"]

    def models_requests(self) -> list[dict[str, Any]]:
        return [r for r in self.requests if r["method"] == "GET"]
