"""Optional CPU experiment, restricted to the synthetic cases in this directory."""
import hashlib
import json
import sys
import time
import urllib.request
from pathlib import Path

import numpy as np
import onnxruntime as ort
import tokenizers

MODELS = {
    "bge-small-zh-v1.5": (
        "75c43b069aac4d136ba6bc1122f995fedcfd2781",
        "15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc",
        "48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26"),
    "multilingual-e5-small": (
        "761b726dd34fb83930e26aab4e9ac3899aa1fa78",
        "f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193",
        "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39")
}
root = Path(sys.argv[1])
fixture = Path(__file__).with_name("cases.json").read_bytes()
cases = json.loads(fixture)
out = {"caseSha256": hashlib.sha256(fixture).hexdigest(), "onnxruntime": ort.__version__,
       "tokenizers": tokenizers.__version__, "numpy": np.__version__, "models": {}}


def verified(name, rev, filename, digest):
    path = root / (name + "-" + filename.split("/")[-1])
    if not path.exists() and "--download" in sys.argv:
        url = f"https://huggingface.co/Xenova/{name}/resolve/{rev}/{filename}"
        with urllib.request.urlopen(url, timeout=180) as stream:
            data = stream.read()
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError(filename)
        path.write_bytes(data)
    if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
        raise ValueError(filename)
    return str(path)


def benchmark(name, rev, weights, tokenizer):
    model = verified(name, rev, "onnx/model_quantized.onnx", weights)
    tokens = verified(name, rev, "tokenizer.json", tokenizer)
    start = time.perf_counter()
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 2
    session = ort.InferenceSession(model, opts, providers=["CPUExecutionProvider"])
    tokenizer = tokenizers.Tokenizer.from_file(tokens)
    tokenizer.enable_truncation(max_length=512)
    cold = time.perf_counter() - start
    e5 = "e5" in name

    def encode(text, query=False):
        if e5:
            text = ("query: " if query else "passage: ") + text
        elif query:
            text = "为这个句子生成表示以用于检索相关文章：" + text
        t = tokenizer.encode(text)
        fields = {"input_ids": t.ids, "attention_mask": t.attention_mask, "token_type_ids": t.type_ids}
        feed = {k.name: np.array([fields[k.name]], dtype=np.int64) for k in session.get_inputs()}
        h = session.run(None, feed)[0][0]
        v = np.average(h, axis=0, weights=t.attention_mask) if e5 else h[0]
        return (v / np.linalg.norm(v)).astype(np.float32)

    start = time.perf_counter()
    docs = np.stack([encode(s) for s in cases["sources"].values()])
    build = time.perf_counter() - start
    qs = [q[1] for q in cases["queries"]]
    scores = [list(map(float, docs @ encode(q, True))) for q in qs]
    # Post-hoc diagnostic only. No labels, aliases or extra model calls via a server.
    followups = []
    texts = list(cases["sources"].values())
    ids = list(cases["sources"])
    for q, row in zip(qs, scores):
        ranked = sorted(range(len(row)), key=row.__getitem__, reverse=True)[:20]
        for n in range(len(q), 1, -1):
            if not all(q[:n] in texts[i] for i in ranked[:5]):
                continue
            residual = q[n:]
            if sum(c.isalnum() for c in residual) >= 2:
                extra = docs @ encode(residual, True)
                order = sorted(ranked, key=lambda i: extra[i], reverse=True)
                followups.append(dict(query=q, removed=q[:n], retry=residual,
                                      top5=[ids[i] for i in order[:5]]))
            break
    large = np.tile(docs, (313, 1))[:10000]
    timings = []
    for i in range(100):
        start = time.perf_counter()
        similarities = large @ encode(qs[i % len(qs)], True)
        np.argpartition(-similarities, 19)[:20]
        timings.append((time.perf_counter() - start) * 1000)
    return dict(revision=rev, dimension=docs.shape[1], filesBytes=Path(model).stat().st_size + Path(tokens).stat().st_size,
                loadMs=round(cold*1000, 2), docsMs=round(build*1000, 2),
                search10kP95ms=round(sorted(timings)[94], 2), scores=scores, followups=followups)


for key, args in MODELS.items():
    out["models"][key] = benchmark(key, *args)
print(json.dumps(out))
