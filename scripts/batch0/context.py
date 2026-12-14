"""Proxy token counts for six short, synthetic references. Not Claude billing."""
import json
import sys
from pathlib import Path
from tokenizers import Tokenizer

data = json.loads(Path(__file__).with_name("cases.json").read_text())
items = [{"ref": f"R{i}", "kind": "document", "excerpt": data["sources"][f"F{i}"]} for i in range(1,7)]
context = json.dumps({"items": items}, ensure_ascii=False, separators=(",", ":"))
print(json.dumps({"contextBytes": len(context.encode()),
                  "bgeWordpieceProxy": len(Tokenizer.from_file(str(Path(sys.argv[1]) / "bge-small-zh-v1.5-tokenizer.json")).encode(context,add_special_tokens=False).ids),
                  "e5Proxy": len(Tokenizer.from_file(str(Path(sys.argv[1]) / "multilingual-e5-small-tokenizer.json")).encode(context,add_special_tokens=False).ids),
                  "billableClaudeTokens": None}, indent=2))
