"""
Local / offline inference — Passage 1 §4.4 and §4.4.1 (Gemma 4 and Custom AI).

Before P4 "local" meant one environment variable and an OpenAI-compatible POST. This module is the
rest of what the blueprint asks for, shared by both providers that can run offline:

* the **runtime catalog** (§4.4.1) — llama.cpp, MLX, LiteRT-LM, vLLM, Ollama, with their
  classifications, constraints (MLX is Apple-Silicon only; LiteRT-LM serves E2B/E4B only) and the
  alternates the table lists "for completeness", each as a descriptor over ONE OpenAI-compatible
  local transport — a runtime is a way of serving that API, not a different code path;
* the **admin-managed configuration** (§4.4.1's list, one for one): local model path, runtime,
  host, port, model identifier, quantization, GPU/CPU mode, context configuration, local-inference
  enable/disable, offline-mode toggle, fallback model — plus the three derived/read-only items:
  health check, local-model-availability status, resource-requirement display;
* **reachability detection** — "the system must detect whether the configured local runtime is
  actually reachable and return a controlled fallback/error rather than implying offline inference
  works when it doesn't";
* the transport call itself (`local_chat`), which never labels anything but `local_model`.

What this module does NOT do: start, stop or configure the runtime. Runtimes are configured at
launch; the API only reads them. Quantization, GPU/CPU and context are therefore *declarations*
that feed the resource estimate and a reference launch command (never executed) — the honest shape
of "the admin can configure it" when the thing being configured is another process.

Not live-verified: no runtime, GPU or weights exist in the development sandbox. Everything here is
exercised against an in-process OpenAI-compatible server over real sockets (tests/local_runtime_fake.py);
a real llama.cpp / Ollama / vLLM / LiteRT-LM / MLX server has not been called.
"""

from __future__ import annotations

import ipaddress
import platform
import re
import sys
import time
from dataclasses import dataclass, field, replace
from typing import Any, Literal
from urllib.parse import urlparse

import httpx

from ..observability import get_logger
from .transport import (
    ProviderTransportError,
    TransportPolicy,
    extract_chat_content,
    post_json,
)

logger = get_logger("providers.local_runtime")

# Providers that can run locally (Passage 1 §4.4). Grok has no verified offline path.
LOCAL_CAPABLE_PROVIDERS = ("gemma", "custom")
# Passage 1 §4.4: "The Admin Panel's offline row for Grok must render 'Unavailable — hosted API only'
# unless a separately-licensed local Grok-compatible model is configured."
OFFLINE_UNAVAILABLE_REASON = "Unavailable — hosted API only"


# ---------------------------------------------------------------------------
# Runtime catalog (Passage 1 §4.4.1 — each researched individually there, not assumed here)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class RuntimeDescriptor:
    id: str
    display_name: str
    # recommended | supported | alternate | reference | community
    tier: str
    classification: str  # §4.4.1's own wording
    # Can it serve the OpenAI-compatible API this transport speaks? Hugging Face Transformers is a
    # library and Unsloth a fine-tuning toolkit: listed (the classification requirement) but not selectable.
    selectable: bool
    default_port: int | None  # the project's own server command's default; None = not verified
    model_format: str
    recommended_for: str
    notes: str
    platforms: tuple[str, ...] = ()  # () = any; ("apple_silicon",) = Apple Silicon only
    max_model_b: float | None = None  # LiteRT-LM: E2B/E4B only (≈4B effective)
    # llama.cpp's server answers with the model it was started with whatever the request's `model` says.
    ignores_model_field: bool = False


RUNTIME_CATALOG: tuple[RuntimeDescriptor, ...] = (
    RuntimeDescriptor(
        "llama.cpp", "llama.cpp (llama-server)", "recommended", "Officially documented by Google",
        True, 8080, "GGUF",
        "Server/CPU deployments and general portability — the recommended v1 default.",
        "Dedicated integration guide on ai.google.dev; strongest CPU story; works across server and desktop.",
        ignores_model_field=True,
    ),
    RuntimeDescriptor(
        "mlx", "MLX (mlx_lm.server)", "recommended", "Officially documented by Google",
        True, 8080, "MLX",
        "Mac / workstation deployments on Apple Silicon.",
        "Dedicated integration guide on ai.google.dev. Apple Silicon only.",
        platforms=("apple_silicon",),
    ),
    RuntimeDescriptor(
        "litert-lm", "LiteRT-LM (litert-lm serve)", "supported",
        "Officially documented by Google (Google's own runtime)",
        True, None, "LiteRT-LM",
        "Edge / mobile / on-device; a future desktop-app deployment target.",
        "Supports E2B and E4B only as of the blueprint's research date — it cannot be the sole local "
        "path if 26B A4B or 31B are required offline. `litert-lm serve` is a drop-in OpenAI-compatible "
        "local server; its default port was not verified, so it must be set explicitly.",
        max_model_b=4.0,
    ),
    RuntimeDescriptor(
        "vllm", "vLLM (vllm serve)", "recommended", "Official day-one launch partner (third-party project)",
        True, 8000, "safetensors (Hugging Face)",
        "Self-hosted server-side inference at the larger sizes, when a GPU server is already planned.",
        "Server/GPU-focused; NVIDIA, AMD and Google Cloud TPU backends.",
    ),
    RuntimeDescriptor(
        "ollama", "Ollama", "supported", "Official day-one launch partner (third-party project)",
        True, 11434, "GGUF (managed by Ollama)",
        "Desktop / workstation development: the simplest path to a local OpenAI-compatible server.",
        "Pull the model first (`ollama pull <name>`); the runtime's own tag is the model identifier.",
    ),
    RuntimeDescriptor(
        "sglang", "SGLang", "alternate", "Official day-one launch partner (third-party project)",
        True, 30000, "safetensors (Hugging Face)",
        "Viable alternate; not the default recommendation for v1.", "Listed for completeness.",
    ),
    RuntimeDescriptor(
        "nvidia-nim", "NVIDIA NIM / NeMo", "alternate", "Official day-one launch partner (third-party project)",
        True, None, "container",
        "Viable alternate on NVIDIA infrastructure; not the default recommendation for v1.",
        "Listed for completeness; the port is per deployment.",
    ),
    RuntimeDescriptor(
        "lm-studio", "LM Studio", "alternate", "Official day-one launch partner (third-party project)",
        True, 1234, "GGUF / MLX",
        "Viable alternate for a desktop GUI workflow; not the default recommendation for v1.",
        "Listed for completeness.",
    ),
    RuntimeDescriptor(
        "docker", "Docker (Model Runner)", "alternate", "Official day-one launch partner (third-party project)",
        True, None, "container",
        "Viable alternate for containerised setups; not the default recommendation for v1.",
        "Listed for completeness; the port is per deployment.",
    ),
    RuntimeDescriptor(
        "transformers", "Hugging Face Transformers", "reference",
        "Official day-one launch partner (third-party project)",
        False, None, "safetensors",
        "Fine-tuning and evaluation work rather than production serving.",
        "Reference implementation, the most flexible, not the fastest. A library, not an OpenAI-compatible "
        "server, so it cannot be selected as this transport's runtime.",
    ),
    RuntimeDescriptor(
        "unsloth", "Unsloth", "community", "Community / third-party",
        False, None, "safetensors / GGUF",
        "Fine-tuning.",
        "Primarily a fine-tuning toolkit; it ships an inference path but that is not its primary purpose, "
        "so it cannot be selected as this transport's runtime.",
    ),
)

_BY_ID = {r.id: r for r in RUNTIME_CATALOG}


def get_runtime(runtime_id: str | None) -> RuntimeDescriptor | None:
    return _BY_ID.get(runtime_id) if runtime_id else None


def runtime_to_json(r: RuntimeDescriptor) -> dict[str, Any]:
    return {
        "id": r.id, "displayName": r.display_name, "tier": r.tier, "classification": r.classification,
        "selectable": r.selectable, "defaultPort": r.default_port, "modelFormat": r.model_format,
        "recommendedFor": r.recommended_for, "notes": r.notes, "platforms": list(r.platforms),
        "maxModelParametersB": r.max_model_b,
    }


def server_is_apple_silicon() -> bool:
    return sys.platform == "darwin" and platform.machine().lower() in ("arm64", "aarch64")


# ---------------------------------------------------------------------------
# Hosts and URLs
# ---------------------------------------------------------------------------

_LABEL = re.compile(r"^(?!-)[A-Za-z0-9-]{1,63}(?<!-)$")
_NUMERIC_TLD = re.compile(r"^(0x[0-9a-f]+|\d+)$", re.IGNORECASE)


def is_loopback_host(host: str | None) -> bool:
    """
    True for the machine itself. Parsed, not substring-matched: before P4 Custom AI treated any URL
    that merely CONTAINED "localhost" as local, so `https://localhost.evil.example/v1` or
    `https://api.example.com/?x=127.0.0.1` was tagged `local_model` and allowed without an API key.
    """
    if not host:
        return False
    h = host.strip().strip("[]").lower().rstrip(".")
    if h == "localhost" or h.endswith(".localhost"):
        return True
    try:
        ip = ipaddress.ip_address(h)
    except ValueError:
        return False
    if ip.version == 6 and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    # 0.0.0.0 / :: as a connect target reach the local machine.
    return ip.is_loopback or ip.is_unspecified


def is_loopback_url(url: str | None) -> bool:
    if not url:
        return False
    try:
        return is_loopback_host(urlparse(url).hostname)
    except ValueError:
        return False


def validate_host(host: str) -> str | None:
    """An error message, or None. A bare hostname or IP literal — never a URL, port or credentials."""
    if not host or host != host.strip():
        return "host must not be empty or have surrounding whitespace"
    if any(c in host for c in "/\\?#@ \t\r\n"):
        return "host must be a bare hostname or IP address (no scheme, path, port or credentials)"
    literal = host.strip("[]")
    try:
        ip = ipaddress.ip_address(literal)
    except ValueError:
        ip = None
    if ip is not None:
        if ip.version == 6 and ip.ipv4_mapped is not None:
            ip = ip.ipv4_mapped
        if ip.is_unspecified:
            return "0.0.0.0 / :: is not an address to connect to; use 127.0.0.1 or localhost"
        if ip.is_multicast or ip.is_link_local:
            return (
                "link-local and multicast addresses are not allowed "
                "(this includes the cloud metadata address 169.254.169.254)"
            )
        return None
    if ":" in host:
        return "a host containing ':' must be an IPv6 literal; give the port separately"
    labels = host.rstrip(".").split(".")
    if len(host) > 253 or not all(_LABEL.match(label) for label in labels):
        return "not a valid hostname"
    if _NUMERIC_TLD.match(labels[-1]):
        # inet_aton-style forms ("2852039166", "0xA9FEA9FE") resolve to IPv4 addresses on some platforms.
        return "an all-numeric or hexadecimal host must be a dotted-quad IPv4 address"
    return None


# ---------------------------------------------------------------------------
# Model size parsing and resource estimate
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class ModelSize:
    total_b: float | None = None
    active_b: float | None = None
    effective_b: float | None = None


_MOE = re.compile(r"(?<![a-z\d.])(\d+(?:\.\d+)?)b[-_ ]?a(\d+(?:\.\d+)?)b(?![a-z])", re.IGNORECASE)
_DENSE = re.compile(r"(?<![a-z\d.])(\d+(?:\.\d+)?)b(?![a-z])", re.IGNORECASE)
_EFFECTIVE = re.compile(r"(?<![a-z\d.])e(\d+(?:\.\d+)?)b(?![a-z])", re.IGNORECASE)


def parse_model_size(name: str | None) -> ModelSize:
    """
    Parameter count from a model name: "gemma-4-4b-it" -> 4B, "gemma-4-26b-a4b-it" -> 26B total /
    4B active (Mixture-of-Experts), "gemma-4-e4b" -> 4B *effective*, "llama3.1:70b-q4_K_M" -> 70B.
    """
    if not name:
        return ModelSize()
    moe = _MOE.search(name)
    if moe:
        return ModelSize(total_b=float(moe.group(1)), active_b=float(moe.group(2)))
    eff = _EFFECTIVE.search(name)
    if eff:
        return ModelSize(effective_b=float(eff.group(1)))
    dense = _DENSE.search(name)
    return ModelSize(total_b=float(dense.group(1))) if dense else ModelSize()


# Approximate bits per weight (llama.cpp GGUF figures; the 16/8/4-bit rows are the nominal widths).
_BITS_PER_WEIGHT: dict[str, float] = {
    "fp32": 32, "f32": 32, "fp16": 16, "f16": 16, "bf16": 16, "fp8": 8, "int8": 8, "8bit": 8,
    "q8_0": 8.5, "q6_k": 6.56, "q5_k_m": 5.68, "q5_0": 5.5, "q4_k_m": 4.85, "q4_0": 4.5,
    "int4": 4, "4bit": 4, "awq": 4, "gptq": 4, "q3_k_m": 3.91, "q2_k": 3.35,
}


def _norm_quant(q: str | None) -> str:
    return (q or "").strip().lower().replace("-", "_")


def estimate_resources(cfg: "LocalRuntimeConfig", model_hint: str | None = None) -> dict[str, Any]:
    """
    Resource-requirement display (§4.4.1): weights ≈ parameters × bits-per-weight / 8, plus ~20%
    headroom. Deliberately an ESTIMATE of the one part that is simple arithmetic: the KV cache
    grows with context length and depends on architecture details this module does not have, so it
    is called out rather than guessed.
    """
    size = parse_model_size(cfg.model_name or model_hint)
    notes: list[str] = []
    if cfg.parameters_b:
        params, source = cfg.parameters_b, "declared"
    elif size.total_b:
        params, source = size.total_b, "parsed from the model name"
    elif size.effective_b:
        params, source = size.effective_b, "parsed from the model name (effective parameters)"
        notes.append("E2B/E4B names give *effective* parameters; the stored model is larger — treat this as a lower bound.")
    else:
        return {
            "parametersB": None, "parametersSource": "unknown", "bitsPerWeight": None,
            "weightsGb": None, "recommendedMemoryGb": None, "memoryKind": None,
            "notes": ["Declare the model's parameter count (or use a model name that contains it, e.g. '…-12b-…') to see an estimate."],
        }
    quant = _norm_quant(cfg.quantization)
    bits = _BITS_PER_WEIGHT.get(quant)
    if bits is None:
        bits = 16
        notes.append(
            f"Quantization '{cfg.quantization}' is not in the estimator's table; assuming 16-bit weights."
            if quant
            else "No quantization declared; assuming 16-bit weights."
        )
    if size.active_b and size.total_b:
        notes.append(f"Mixture-of-Experts: only {size.active_b:g}B parameters are active per token, but all {size.total_b:g}B must be resident.")
    weights_gb = round(params * bits / 8, 1)
    notes.append("Estimate: parameters × bits-per-weight ÷ 8, +20% headroom. Excludes the KV cache, which grows with the context length.")
    return {
        "parametersB": params,
        "parametersSource": source,
        "bitsPerWeight": bits,
        "weightsGb": weights_gb,
        "recommendedMemoryGb": round(weights_gb * 1.2, 1),
        "memoryKind": {"gpu": "gpu_vram", "cpu": "system_ram"}.get(cfg.compute_mode, "gpu_vram_or_system_ram"),
        "notes": notes,
    }


# ---------------------------------------------------------------------------
# Configuration (the admin-managed part of §4.4.1)
# ---------------------------------------------------------------------------

COMPUTE_MODES = ("auto", "cpu", "gpu")


@dataclass(frozen=True)
class LocalRuntimeConfig:
    enabled: bool = False  # local-inference enable/disable
    offline_mode: bool = False  # offline-mode toggle: local inference only, never a hosted call
    runtime: str | None = None
    host: str | None = None
    port: int | None = None
    use_tls: bool = False
    base_path: str = "/v1"
    model_name: str | None = None  # the identifier the RUNTIME serves the model under (e.g. an Ollama tag)
    model_path: str | None = None  # weights on the runtime's host (display / reference launch command)
    quantization: str | None = None
    compute_mode: str = "auto"
    gpu_layers: int | None = None
    context_length: int | None = None
    parameters_b: float | None = None
    fallback_model_name: str | None = None

    @property
    def active(self) -> bool:
        """Offline mode implies local inference: it would be meaningless without it."""
        return self.enabled or self.offline_mode

    def endpoint_url(self) -> str | None:
        """
        The runtime's base URL when this config names an endpoint: a host and/or port, or — once the
        config is active — a chosen runtime with a known default port. None otherwise (the caller
        falls back to the settings override, the environment, then the Ollama default).
        """
        descriptor = get_runtime(self.runtime)
        if self.host is None and self.port is None and not (self.active and descriptor and descriptor.default_port):
            return None
        host = self.host or "localhost"
        port = self.port or (descriptor.default_port if descriptor else None)
        if port is None:
            return None
        shown = f"[{host}]" if ":" in host and not host.startswith("[") else host
        return f"{'https' if self.use_tls else 'http'}://{shown}:{port}{self.base_path}"

    def to_json(self) -> dict[str, Any]:
        raw = {
            "enabled": self.enabled, "offlineMode": self.offline_mode, "runtime": self.runtime,
            "host": self.host, "port": self.port, "useTls": self.use_tls, "basePath": self.base_path,
            "modelName": self.model_name, "modelPath": self.model_path, "quantization": self.quantization,
            "computeMode": self.compute_mode, "gpuLayers": self.gpu_layers,
            "contextLength": self.context_length, "parametersB": self.parameters_b,
            "fallbackModelName": self.fallback_model_name,
        }
        return {k: v for k, v in raw.items() if v is not None}

    @classmethod
    def from_json(cls, raw: Any) -> "LocalRuntimeConfig | None":
        """Tolerant: a stored value that is not an object, or a field of the wrong type, is ignored."""
        if not isinstance(raw, dict):
            return None

        def text(key: str) -> str | None:
            v = raw.get(key)
            return v if isinstance(v, str) and v.strip() else None

        def integer(key: str) -> int | None:
            v = raw.get(key)
            return v if isinstance(v, int) and not isinstance(v, bool) else None

        def number(key: str) -> float | None:
            v = raw.get(key)
            return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else None

        mode = raw.get("computeMode")
        return cls(
            enabled=raw.get("enabled") is True,
            offline_mode=raw.get("offlineMode") is True,
            runtime=text("runtime"), host=text("host"), port=integer("port"),
            use_tls=raw.get("useTls") is True,
            base_path=text("basePath") or "/v1",
            model_name=text("modelName"), model_path=text("modelPath"), quantization=text("quantization"),
            compute_mode=mode if mode in COMPUTE_MODES else "auto",
            gpu_layers=integer("gpuLayers"), context_length=integer("contextLength"),
            parameters_b=number("parametersB"), fallback_model_name=text("fallbackModelName"),
        )


@dataclass
class ConfigCheck:
    errors: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)


def validate_config(
    provider_id: str, cfg: LocalRuntimeConfig, *, apple_silicon: bool | None = None
) -> ConfigCheck:
    """Everything that can be checked without touching the network."""
    check = ConfigCheck()
    if provider_id == "grok":
        check.errors.append(OFFLINE_UNAVAILABLE_REASON)
        return check
    if provider_id not in LOCAL_CAPABLE_PROVIDERS:
        check.errors.append(f"'{provider_id}' has no local runtime")
        return check

    descriptor = get_runtime(cfg.runtime)
    if cfg.runtime is not None:
        if descriptor is None:
            check.errors.append(
                f"Unknown runtime '{cfg.runtime}'. Choose one of: "
                + ", ".join(r.id for r in RUNTIME_CATALOG if r.selectable)
            )
        elif not descriptor.selectable:
            check.errors.append(f"{descriptor.display_name} cannot be selected: {descriptor.notes}")

    if cfg.host is not None and (problem := validate_host(cfg.host)):
        check.errors.append(f"host: {problem}")
    if cfg.port is not None and not 1 <= cfg.port <= 65535:
        check.errors.append("port must be between 1 and 65535")
    if not cfg.base_path.startswith("/") or any(c in cfg.base_path for c in "?# \t\r\n") or len(cfg.base_path) > 100:
        check.errors.append("basePath must start with '/' and contain no query string, fragment or whitespace")
    for name, value, limit in (
        ("modelName", cfg.model_name, 200), ("modelPath", cfg.model_path, 500),
        ("quantization", cfg.quantization, 40), ("fallbackModelName", cfg.fallback_model_name, 200),
    ):
        if value is not None and (len(value) > limit or any(ord(c) < 32 for c in value)):
            check.errors.append(f"{name} must be at most {limit} characters with no control characters")
    if cfg.quantization is not None and not re.fullmatch(r"[A-Za-z0-9_.\-]+", cfg.quantization):
        check.errors.append("quantization may contain only letters, digits, '_', '.' and '-'")
    if cfg.context_length is not None and not 256 <= cfg.context_length <= 2_097_152:
        check.errors.append("contextLength must be between 256 and 2,097,152 tokens")
    if cfg.gpu_layers is not None and not 0 <= cfg.gpu_layers <= 1000:
        check.errors.append("gpuLayers must be between 0 and 1000")
    if cfg.parameters_b is not None and not 0.05 <= cfg.parameters_b <= 5000:
        check.errors.append("parametersB must be between 0.05 and 5000")
    if cfg.compute_mode not in COMPUTE_MODES:
        check.errors.append(f"computeMode must be one of {', '.join(COMPUTE_MODES)}")
    if cfg.fallback_model_name and cfg.fallback_model_name == cfg.model_name:
        check.errors.append("fallbackModelName must differ from modelName")

    if descriptor is not None and descriptor.selectable:
        if "apple_silicon" in descriptor.platforms:
            if is_loopback_host(cfg.host or "localhost"):
                local_ok = server_is_apple_silicon() if apple_silicon is None else apple_silicon
                if not local_ok:
                    check.errors.append(
                        f"{descriptor.display_name} runs on Apple Silicon only, and this server is not one "
                        "(point host at an Apple-Silicon machine, or choose another runtime)"
                    )
            else:
                check.warnings.append(f"The remote host cannot be verified to be Apple Silicon, which {descriptor.display_name} requires.")
        if descriptor.max_model_b is not None:
            size = parse_model_size(cfg.model_name)
            biggest = max((v for v in (size.total_b, size.effective_b, cfg.parameters_b) if v), default=None)
            if biggest is not None and biggest > descriptor.max_model_b + 0.5:
                check.errors.append(
                    f"{descriptor.display_name} serves only the E2B and E4B models as of the blueprint's research "
                    f"date; {biggest:g}B is larger (use vLLM or llama.cpp for 12B, 26B A4B and 31B)"
                )
            elif biggest is None and cfg.active:
                check.warnings.append(f"{descriptor.display_name} serves only E2B/E4B; the model size could not be determined.")
        if descriptor.default_port is None and cfg.port is None and cfg.active and cfg.host is None:
            check.errors.append(f"{descriptor.display_name} has no verified default port; set port")
    if cfg.active and cfg.endpoint_url() is None:
        check.warnings.append(
            "No host/port is configured: the provider will use the settings base URL, then "
            "GEMMA_LOCAL_BASE_URL / CUSTOM_AI_BASE_URL, then http://localhost:11434/v1 (Ollama's default)."
        )
    if cfg.offline_mode and provider_id == "custom":
        check.warnings.append("Offline mode makes Custom AI refuse any endpoint that is not a local runtime.")
    return check


def launch_hint(cfg: LocalRuntimeConfig) -> str | None:
    """
    A reference command for starting the chosen runtime with the declared settings. Shown to admins;
    NEVER executed by this application (it starts no processes). None when the runtime has no
    command this module can state with confidence.
    """
    r = cfg.runtime
    descriptor = get_runtime(r)
    host = cfg.host or "localhost"
    port = cfg.port or (descriptor.default_port if descriptor else None)
    if r is None or (port is None and r != "ollama"):
        return None
    path = cfg.model_path or "<path-to-model>"
    if r == "llama.cpp":
        parts = ["llama-server", "-m", path, "--host", host, "--port", str(port)]
        if cfg.context_length:
            parts += ["-c", str(cfg.context_length)]
        if cfg.compute_mode == "cpu":
            parts += ["-ngl", "0"]
        elif cfg.compute_mode == "gpu":
            parts += ["-ngl", str(cfg.gpu_layers if cfg.gpu_layers is not None else 99)]
        elif cfg.gpu_layers is not None:
            parts += ["-ngl", str(cfg.gpu_layers)]
        return " ".join(parts)
    if r == "mlx":
        return " ".join(["mlx_lm.server", "--model", cfg.model_path or cfg.model_name or "<model>", "--host", host, "--port", str(port)])
    if r == "vllm":
        parts = ["vllm", "serve", cfg.model_name or cfg.model_path or "<model>", "--host", host, "--port", str(port)]
        if cfg.context_length:
            parts += ["--max-model-len", str(cfg.context_length)]
        return " ".join(parts)
    if r == "ollama":
        return f"ollama serve    # then: ollama pull {cfg.model_name or '<model>'}"
    if r == "sglang":
        return " ".join(["python", "-m", "sglang.launch_server", "--model-path", cfg.model_path or cfg.model_name or "<model>", "--host", host, "--port", str(port)])
    return None


# ---------------------------------------------------------------------------
# Reachability and availability
# ---------------------------------------------------------------------------


class LocalRuntimeUnreachableError(RuntimeError):
    """
    Nothing answered at the configured local runtime. A controlled, specific failure: callers
    fall back (single-provider mode) or report the slot unavailable (comparison) — they never
    imply that offline inference worked.
    """

    def __init__(self, base_url: str, detail: str) -> None:
        self.base_url = base_url
        self.detail = detail
        super().__init__(f"Local runtime at {base_url} is not reachable: {detail}")


@dataclass(frozen=True)
class RuntimeProbe:
    base_url: str
    status: Literal["reachable", "unreachable"]
    latency_ms: float | None
    detail: str
    models: tuple[str, ...] | None = None  # None = the runtime did not list its models
    http_status: int | None = None
    auth_required: bool = False


async def probe_runtime(base_url: str, *, api_key: str = "", timeout: float = 3.0) -> RuntimeProbe:
    """
    GET {base_url}/models. ANY HTTP response means something is listening — including 404/405
    (a runtime without a models endpoint) and 401 (one that wants a key); only a connection that
    cannot be made or times out is "unreachable".
    """
    headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
    started = time.perf_counter()
    try:
        async with httpx.AsyncClient(timeout=timeout, trust_env=not is_loopback_url(base_url)) as client:
            response = await client.get(f"{base_url.rstrip('/')}/models", headers=headers)
    except httpx.TransportError as err:
        return RuntimeProbe(
            base_url, "unreachable", round((time.perf_counter() - started) * 1000, 2),
            f"{type(err).__name__}: {err}"[:300],
        )
    latency = round((time.perf_counter() - started) * 1000, 2)
    models: tuple[str, ...] | None = None
    if response.status_code == 200:
        try:
            body = response.json()
            items = body.get("data") if isinstance(body, dict) else None
            if items is None and isinstance(body, dict):
                items = body.get("models")  # Ollama's native list shape
            if isinstance(items, list):
                ids = [m.get("id") or m.get("name") for m in items if isinstance(m, dict)]
                models = tuple(i for i in ids if isinstance(i, str))
        except ValueError:
            models = None
    auth = response.status_code in (401, 403)
    detail = (
        f"Runtime reachable (HTTP {response.status_code}); it requires an API key"
        if auth
        else f"Runtime reachable (HTTP {response.status_code})"
        + (f"; {len(models)} model(s) listed" if models is not None else "")
    )
    return RuntimeProbe(base_url, "reachable", latency, detail, models, response.status_code, auth)


# Short-lived memory of the last probe so a burst of requests (or a comparison) does not probe once
# each, while a runtime that just came back is noticed within seconds.
PROBE_TTL_REACHABLE = 10.0
PROBE_TTL_UNREACHABLE = 3.0
_probe_cache: dict[tuple[str, bool], tuple[float, RuntimeProbe]] = {}


def _now() -> float:
    """The cache's clock — a seam, so tests need not patch the global time.monotonic the event loop uses."""
    return time.monotonic()


def invalidate_probe_cache(base_url: str | None = None) -> None:
    for key in [k for k in _probe_cache if base_url is None or k[0] == base_url]:
        del _probe_cache[key]


async def cached_probe(base_url: str, *, api_key: str = "", timeout: float = 3.0) -> RuntimeProbe:
    key = (base_url, bool(api_key))
    hit = _probe_cache.get(key)
    now = _now()
    if hit is not None and hit[0] > now:
        return hit[1]
    probe = await probe_runtime(base_url, api_key=api_key, timeout=timeout)
    ttl = PROBE_TTL_REACHABLE if probe.status == "reachable" else PROBE_TTL_UNREACHABLE
    _probe_cache[key] = (now + ttl, probe)
    return probe


def _same_model(wanted: str, listed: str) -> bool:
    def norm(s: str) -> str:
        s = s.strip().lower()
        return s[: -len(":latest")] if s.endswith(":latest") else s

    return norm(wanted) == norm(listed)


def model_availability(
    probe: RuntimeProbe | None, model_name: str | None, runtime_id: str | None = None
) -> dict[str, str]:
    """Local-model-availability status (§4.4.1): is the configured model actually served?"""
    if probe is None:
        return {"status": "not_checked", "detail": "The runtime was not probed."}
    if probe.status == "unreachable":
        return {"status": "runtime_unreachable", "detail": probe.detail}
    if not model_name:
        return {"status": "unknown", "detail": "No model identifier is configured to look for."}
    if probe.models is None:
        return {"status": "unknown", "detail": "The runtime is reachable but does not list its models, so availability cannot be confirmed."}
    if any(_same_model(model_name, m) for m in probe.models):
        return {"status": "model_available", "detail": f"'{model_name}' is served by the runtime."}
    descriptor = get_runtime(runtime_id)
    if descriptor is not None and descriptor.ignores_model_field:
        return {
            "status": "unknown",
            "detail": f"{descriptor.display_name} serves the model it was started with and ignores the request's model "
                      f"field; it lists {', '.join(probe.models) or 'no models'}, not '{model_name}'.",
        }
    return {
        "status": "model_not_found",
        "detail": f"'{model_name}' is not among the models the runtime lists ({', '.join(probe.models) or 'none'}).",
    }


# ---------------------------------------------------------------------------
# The transport
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class LocalChatResult:
    content: str
    model_used: str
    # Set when the configured fallback model answered because the primary was not available.
    fallback_note: str | None = None


def _runtime_says_model_missing(err: ProviderTransportError, model: str) -> bool:
    from .lifecycle import is_model_not_found  # lazy: lifecycle pulls in the registry/db layer

    return is_model_not_found(err.status_code, str(err), model)


async def local_chat(
    *,
    base_url: str,
    model_name: str,
    prompt: str,
    provider_label: str,
    api_key: str = "",
    fallback_model_name: str | None = None,
    policy: TransportPolicy | None = None,
    temperature: float = 0.2,
) -> LocalChatResult:
    """
    One OpenAI-compatible chat call to a local runtime.

    * The runtime is probed first (cached for seconds): if nothing answers, raise
      `LocalRuntimeUnreachableError` at once rather than burning the whole retry budget on a
      connection that will not be made.
    * A runtime that says the PRIMARY model is missing ("not pulled", "not loaded") is retried once
      on `fallback_model_name` if one is configured; the substitution is returned, never hidden.
      Unlike a hosted vendor's "model not found", this does NOT retire anything: a model absent from
      a local runtime has not been withdrawn upstream, it just is not installed there.
    """
    probe = await cached_probe(base_url, api_key=api_key)
    if probe.status == "unreachable":
        raise LocalRuntimeUnreachableError(base_url, probe.detail)

    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"

    async def ask(model: str) -> str:
        body = await post_json(
            f"{base_url.rstrip('/')}/chat/completions",
            headers=headers,
            payload={"model": model, "messages": [{"role": "user", "content": prompt}], "temperature": temperature},
            provider_id=provider_label,
            policy=policy,
            trust_env=not is_loopback_url(base_url),
        )
        return extract_chat_content(body, provider_label)

    try:
        try:
            return LocalChatResult(await ask(model_name), model_name)
        except ProviderTransportError as err:
            if (
                fallback_model_name
                and fallback_model_name != model_name
                and _runtime_says_model_missing(err, model_name)
            ):
                logger.warning(
                    "local model unavailable; using the configured fallback model",
                    extra={"model": model_name, "fallback": fallback_model_name},
                )
                content = await ask(fallback_model_name)
                return LocalChatResult(
                    content,
                    fallback_model_name,
                    f"Local model '{model_name}' is not available in the runtime; answered by the configured "
                    f"fallback model '{fallback_model_name}'.",
                )
            raise
    except ProviderTransportError as err:
        if err.kind == "unreachable":
            invalidate_probe_cache(base_url)
            raise LocalRuntimeUnreachableError(base_url, str(err)) from err
        raise
