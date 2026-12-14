"""Pipe to the isolated MLX model. Requests contain only a prompt and already-authorized material."""
import json
import sys
from offline import Offline

engine = Offline(sys.argv[1])
print('{"ready":true}', flush=True)
for line in sys.stdin:
    request = json.loads(line)
    if request == "end":
        print(json.dumps(engine.statistics()), flush=True)
        break
    assert request["mode"] in ("plan", "answer")
    text = engine.generate(request["instruction"], request["prompt"], 96 if request["mode"] == "plan" else 192)
    tokens, output, elapsed = engine.calls[-1]
    print(json.dumps({"text": text, "input": tokens, "output": output, "ms": elapsed}), flush=True)
