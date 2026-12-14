"""One isolated, local MLX benchmark. No CLI server, network, plugins, or conversation state."""
import hashlib
import json
import math
import os
from pathlib import Path
from time import monotonic

os.environ.update(
    HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1",
    DO_NOT_TRACK="1", TOKENIZERS_PARALLELISM="false",
)

MODEL_SHA = "2a73c6c248601ab904e035548abd8e6abb65ea27dcb5f342fb0a8910eb44173f"


def text_of(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).replace("<|", r"\u003c|")


class Offline:
    def __init__(self, model_dir):
        folder = Path(model_dir).resolve(strict=True)
        with (folder / "model.safetensors").open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != MODEL_SHA:
                raise ValueError("Unexpected model")
        if any(p.suffix not in (".json", ".safetensors") or not p.is_file() or p.is_symlink() for p in folder.iterdir()):
            raise ValueError("Unexpected model directory layout")
        start = monotonic()
        import mlx.core as mx
        import mlx_lm
        from mlx_lm.sample_utils import make_sampler
        self.mx = mx
        self.runner = mlx_lm.stream_generate
        self.greedy = make_sampler(temp=0)
        self.model, self.tokenizer = mlx_lm.load(
            folder, tokenizer_config={"local_files_only": True, "trust_remote_code": False}, trust_remote_code=False,
        )
        self.load_ms = round(1000 * (monotonic() - start))
        self.calls = []

    def generate(self, instruction, data, max_tokens=96, timeout=30):
        started = monotonic()
        # Qwen3 Instruct uses ChatML. Synthetic input is a single JSON value with no template control markers.
        prompt = ("<|im_start|>system\n" + instruction + "<|im_end|>\n<|im_start|>user\n"
                  + text_of(data) + "<|im_end|>\n<|im_start|>assistant\n")
        tokens = self.tokenizer.encode(prompt, add_special_tokens=False)
        if len(tokens) > 12288:
            raise ValueError("Fixture exceeds local benchmark budget")
        output = []
        for step in self.runner(self.model, self.tokenizer, prompt=tokens, max_tokens=max_tokens, sampler=self.greedy):
            if monotonic() - started >= timeout:
                break
            output.append(step.text)
        elapsed = round(1000 * (monotonic() - started))
        self.calls.append((step.prompt_tokens, step.generation_tokens, elapsed))
        if elapsed >= timeout * 1000 or step.finish_reason != "stop":
            return ""
        return "".join(output).strip()

    def statistics(self):
        inputs, outputs, times = zip(*self.calls)
        return {
            "model": MODEL_SHA, "calls": len(times), "loadMs": self.load_ms,
            "inputTokens": sum(inputs), "generatedTokens": sum(outputs),
            "firstMs": times[0], "p95Ms": sorted(times)[math.ceil(.95*len(times))-1],
            "totalMs": sum(times), "peakMlxBytes": self.mx.get_peak_memory(),
        }
