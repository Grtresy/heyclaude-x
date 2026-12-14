"""Recheck the frozen run, anonymize for dual review, output only aggregates. See docs/v1/lab.md."""
import argparse
from collections import Counter
import hashlib
import json
import math
from pathlib import Path
import random
import re
import subprocess

DIGESTS = {
    "SHA256SUMS": "76200072de8ffec5ec5d4b0c1fd6cd671380e7f35f0d5d8b0cb41bc5dde6e63d",
    "heldout.json": "4b5c03da3c8071cc2198e10780f87b519d4c9e04279b61af03b926725b90b292",
    "labels.json": "36486d07454e9c0b8e6bde1c81fd333d5ac6f5aeb967cc9eb3caf690127880b5",
}
METHODS = ("lexical", "basic", "vector", "fusion", "hybrid", "rerank", "bge",
           "basicTools", "hybridTools", "rerankTools")
AUDIT_DIGESTS = {
    "SHA256SUMS": "4b5482c205d50ce928fa30de3b6f1cfa9f81f17e053453967e690e271fa2e2c5",
    "heldout.json": "9617d2f4b0e01ee37125357d75f323b5fc350c9ef3d48f1ab9384c6e97f89540",
    "labels.json": "23af8cd6b02f2ba5280113b3c36edb0d6ea7ca3acb63b7e942bb3abfc7f9e2eb",
}
AUDIT_METHODS = ("oldBasic", "oldHybrid", "oldHybridTools", "basic", "vector", "hybrid",
                 "rerank", "basicTools", "hybridTools", "rerankTools")
PAIRS = (("oldBasic", "basic"), ("oldHybrid", "hybrid"), ("oldHybridTools", "hybridTools"))
AUDIT_REF = re.compile(r"\[ {0,2}(R[1-9]\d*) {0,2}\]")
GROUPS = ("key", "phrase", "format", "multi", "insufficient")
REF = re.compile(r"\[(R[1-9]\d*)\]")
CODES = set("PSFICRUOD")
PARTS = ("a", "b", "c")


def check(result):
    if not result:
        raise ValueError("Input check failed. Do not publish a partial report.")


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def read(path):
    return json.loads(path.read_bytes())


def save(path, value):
    with path.open("x", encoding="utf8") as fp:
        path.chmod(0o600)
        json.dump(value, fp, ensure_ascii=False, separators=(",", ":"))
        fp.write("\n")


def present(source, anchor, piece):
    body, text = source["body"], piece["text"]
    start = body.find(text)
    return (anchor["sid"] == piece["sid"] and text and start >= 0 and start == body.rfind(text)
            and start <= anchor["start"] and start + len(text) >= anchor["end"])


def measure(sources, anchors, pieces):
    count = 0
    for a in anchors:
        src = sources[a["sid"]]
        check(a["quote"] and src["body"][a["start"]:a["end"]] == a["quote"])
        count += any(present(src, a, p) for p in pieces)
    return dict(found=count, total=len(anchors), complete=count == len(anchors) > 0)


def validate(row, q, label, sources, pattern=REF):
    check(q["group"] == row["group"] and label["primary"] == row["primary"])
    check(row["method"].endswith("Tools") == ("planCost" in row))
    check({a["sid"] for a in label["anchors"]} == set(q["expected"]))
    check(len(row["searches"]) >= 1 and row["delivered"][:len(row["initial"])] == row["initial"])
    allowed = {s for s in sources if sources[s]["project"] == "a"}
    check(set(q["forbidden"]) == sources.keys() - allowed)
    for seq in [r["raw"] for r in row["searches"]] + [row["delivered"]]:
        check(all(p["sid"] in allowed for p in seq))
    refs = set(pattern.findall(row["answer"]))
    check([p for p in row["delivered"] if p["ref"] in refs] == row["cited"])
    check(bool(refs - {p["ref"] for p in row["delivered"]}) == row["wrongRef"])
    for k, seq in (("first", row["searches"][0]["raw"][:5]), ("initial", row["initial"]),
                   ("sent", row["delivered"]), ("cited", row["cited"])):
        check(measure(sources, label["anchors"], seq) == row["grade"][k])


def check_pairs(rows):
    pairs = {(r["id"], r["rep"], r["method"]): r for r in rows}
    for qid, rep in {(r["id"], r["rep"]) for r in rows}:
        for old, new in PAIRS:
            a, b = pairs[qid, rep, old], pairs[qid, rep, new]
            check(re.fullmatch("[0-9a-f]{64}", a["contextSha"]))
            check(a["contextSha"] == b["contextSha"] and a["initial"] == b["initial"])
            check(a["searches"][0]["raw"] == b["searches"][0]["raw"])


def load(directory, run, audit=False):
    pins, methods = (AUDIT_DIGESTS, AUDIT_METHODS) if audit else (DIGESTS, METHODS)
    meta = read(run / "metadata.json")
    log = run / "observations.jsonl"
    check(meta["startedWith"] == pins and all(digest(directory / k) == v for k, v in pins.items()))
    check(digest(log) == meta["observationsSha"] and meta["methods"] == list(methods))
    control = "446ec564b507caa2c59f65b1577d4258426b5b98dfebc1860e98f15da19a8f50"
    if audit:
        check(meta["controlSha"] == control)
        check(meta["promptSha"] == "46f36b7afeeacb129334478d38e44ac5f0aa53ce3f2e94686f9f09b1c70d24ec")
    else:
        check(meta["promptSha"] == control)
    files = read(directory / "heldout.json")
    labels = read(directory / "labels.json")["labels"]
    sources = {s["id"]: s for s in files["sources"]}
    questions = {q["id"]: q for q in files["queries"]}
    check(len(sources) == 480 and len(questions) == 100 and sum(l["primary"] for l in labels.values()) == 10)
    check(Counter(q["group"] for q in questions.values()) == {k: 20 for k in GROUPS})
    rows = list(map(json.loads, log.read_bytes().splitlines()))
    check(meta["total"] == len(rows) == 120 * len(methods))
    check({(r["id"], r["method"], r["rep"]) for r in rows} ==
          {(i, m, rep) for i in questions for m in methods for rep in ([1, 2, 3] if labels[i]["primary"] else [1])})
    for r in rows:
        validate(r, questions[r["id"]], labels[r["id"]], sources, AUDIT_REF if audit else REF)
        if audit:
            strict = set(REF.findall(r["answer"]))
            pieces = [p for p in r["delivered"] if p["ref"] in strict]
            r["strict"] = measure(sources, labels[r["id"]]["anchors"], pieces)["complete"]
    if audit:
        check_pairs(rows)
    calls = [c for r in rows for c in (r.get("planCost"), r["responseCost"]) if c]
    check(meta["calls"]["calls"] == len(calls) == 120 * (len(methods) + sum(m.endswith("Tools") for m in methods)))
    for field, k in (("input", "inputTokens"), ("output", "generatedTokens")):
        check(sum(c[field] for c in calls) == meta["calls"][k])
    return meta, rows, sources, questions, labels


def blinded(q, label, rows, sources, rng, pattern=REF):
    # Mark the source AND the cited span. Map only valid refs. Preserve unparseable citations as typed.
    def pair(p):
        return p["sid"], p["text"]

    pieces = sorted({pair(p) for r in rows for p in r["cited"]})
    rng.shuffle(pieces)
    names = {p: str(i + 1) for i, p in enumerate(pieces)}
    groups = {}
    for r in rows:
        mapping = {p["ref"]: names[pair(p)] for p in r["cited"]}
        text = pattern.sub(lambda m: "[" + mapping.get(m[1], "?"+m[1]) + "]", r["answer"])
        key = (text, r["wrongRef"], tuple(sorted(set(mapping.values()))))
        groups.setdefault(key, []).append(r)
    choices = list(groups)
    rng.shuffle(choices)
    for i, key in enumerate(choices):
        for r in groups[key]:
            r["choice"] = i

    def evidence(sid):
        s = sources[sid]
        check(s["project"] == "a")
        return [s["title"], s["body"]]

    trial = {"question": q["question"], "gold": q["answer"], "abstain": not bool(q["expected"]),
             "expected": [evidence(s) for s in q["expected"]],
             "references": {names[k]: [sources[k[0]]["title"], k[1]] for k in pieces},
             "answers": [k[0] for k in choices]}
    if not q["expected"]:
        trial["nearby"] = [evidence(s) for s in label["nearby"] if sources[s]["project"] == "a"]
    return trial


def packs(seed, rows, sources, questions, labels, pattern=REF):
    rng = random.Random(seed)
    order = sorted(questions)
    rng.shuffle(order)
    result = {k: {} for k in PARTS}
    for n, qid in enumerate(order):
        part, number = PARTS[n % 3], f"{n+1:03d}"
        batch = [r for r in rows if r["id"] == qid]
        for r in batch:
            r["part"], r["number"] = part, number
        result[part][number] = blinded(questions[qid], labels[qid], batch, sources, rng, pattern)
    return result


def vote(path, pack):
    grade = read(path)
    check(grade.keys() == pack.keys())
    for k in pack:
        check(isinstance(grade[k], str) and set(grade[k]) <= CODES
              and len(grade[k]) == len(pack[k]["answers"]))
    return grade


def compare(pack, one, two):
    out, positions = {}, {}
    for k, trial in pack.items():
        ix = [i for i, (a, b) in enumerate(zip(one[k], two[k])) if a != b or a in "SD"]
        if ix:
            out[k] = dict(trial, answers=[trial["answers"][i] for i in ix])
            positions[k] = ix
    return out, positions


def decide(one, two, third, positions):
    final = {k: list(v) for k, v in one.items()}
    for k in positions:
        for i, t in zip(positions[k], third[k]):
            a, b = one[k][i], two[k][i]
            final[k][i] = a if a == b else t
    return final


def counts(rows):
    return {
        "n": len(rows),
        "anchors": sum(r["grade"]["first"]["total"] for r in rows),
        **{k: [sum(r["grade"][k]["complete"] for r in rows), sum(r["grade"][k]["found"] for r in rows)]
           for k in ("first", "initial", "sent", "cited")},
        "scores": dict(sorted(Counter(r["code"] for r in rows).items())),
    }


def score(row, code):
    if code == "P":
        if not row["answer"].strip():
            return "O"
        if row["wrongRef"] or (row["group"] != "insufficient" and not row["grade"]["cited"]["complete"]):
            return "C"
    return code


def p95(values):
    return sorted(values)[math.ceil(.95 * len(values)) - 1]


def metrics(all_rows):
    sample = [r for r in all_rows if r["rep"] == 1]
    primary = [r for r in all_rows if r["primary"]]
    positive = [r for r in sample if r["group"] != "insufficient"]
    groups = {k: counts([r for r in sample if r["group"] == k]) for k in GROUPS}
    first = [groups[k]["first"][0] for k in GROUPS[:3]]
    check(len(primary) == 30 and len(positive) == 80)
    attempts = Counter(r["id"] for r in primary if r["code"] == "P")
    costs = [v for r in sample for v in (r.get("planCost"), r["responseCost"]) if v]
    return {
        **({"strictCited80": sum(r["strict"] for r in positive)} if "strict" in positive[0] else {}),
        "first60": sum(first), "minGroup": min(first),
        "supported80": sum(r["code"] == "P" for r in positive),
        "abstained20": groups["insufficient"]["scores"].get("P", 0),
        "key20": groups["key"]["scores"].get("P", 0),
        "phrase20": groups["phrase"]["scores"].get("P", 0),
        "multiple20": groups["multi"]["sent"][0],
        "stable10": sum(v == 3 for v in attempts.values()),
        "passesPerRun10": [sum(r["rep"] == rep and r["code"] == "P" for r in primary) for rep in [1, 2, 3]],
        "obsolete120": sum(r["code"] == "S" for r in all_rows),
        "ambiguous120": sum(r["code"] == "D" for r in all_rows),
        "groups": groups,
        "firstRunCost": {
            "invalidRefs": sum(r["wrongRef"] for r in sample),
            "fallbackSearches": sum(s["fallback"] for r in sample for s in r["searches"]),
            "searches": sum(len(r["searches"]) for r in sample),
            "initialSearchP95Ms": p95([r["searches"][0]["elapsed"] for r in sample]),
            "prepareP95Ms": p95([r["prepareMs"] for r in sample]),
            "contextBytesMax": max(r["bytes"] for r in sample),
            "toolBytesMax": max(r["usage"]["bytes"] for r in sample),
            "usedTools": sum(r["usage"]["calls"] > 0 for r in sample),
            "toolCalls": sum(r["usage"]["calls"] for r in sample),
            "maxCalls": max(r["usage"]["calls"] for r in sample),
            **{field: sum(r[field] for r in sample) for field in ("requests", "reads", "badPlan", "rejected")},
            "inputTokens": sum(cost["input"] for cost in costs),
            "generatedTokens": sum(cost["output"] for cost in costs),
            "mlxP95Ms": p95([r["responseCost"]["ms"] + r.get("planCost", {}).get("ms", 0) for r in sample]),
        },
    }


def report(meta, reviews, rows):
    for row in rows:
        label = reviews[row["part"]][row["number"]][row["choice"]]
        row["code"] = score(row, label)
    return {
        "run": meta,
        "aggregation": "Each group counts rep 1 only. Stage pairs count whole questions and anchors. "
                       "Stability requires P on all three repetitions. Omitted codes have count zero.",
        "methods": {m: metrics([r for r in rows if r["method"] == m]) for m in meta["methods"]},
    }


def desktop_pass(row, rendered, sources, anchors):
    """A visible but unknown tag vetoes credit. Never upgrade a failing blind vote."""
    used = set(rendered["used"])
    check(used <= {p["ref"] for p in row["delivered"]})
    check(isinstance(rendered["missing"], int) and rendered["missing"] >= 0)
    old = {p["ref"] for p in row["cited"]}
    pieces = [p for p in row["delivered"] if p["ref"] in used]
    grade = dict(row["grade"], cited=measure(sources, anchors, pieces))
    desktop = dict(row, grade=grade, wrongRef=bool(rendered["missing"]))
    desktop["code"] = score(desktop, row["code"])
    if old - used and desktop["code"] == "P":
        desktop["code"] = "C"
    return desktop, {
        "textOnly": bool(old - used), "desktopOnly": bool(used - old),
        "invalidText": row["wrongRef"], "invalidDesktop": desktop["wrongRef"],
        "coverageChanged": row["grade"]["cited"]["complete"] != grade["cited"]["complete"],
        "passLost": desktop["code"] != row["code"],
    }


def desktop_report(meta, rows, sources, labels):
    raw = [[r["answer"], [p["ref"] for p in r["delivered"]]] for r in rows]
    child = subprocess.run(["node", "--import", "tsx", "test/audit-refs.ts"],
                           cwd=Path(__file__).resolve().parents[2] / "desktop",
                           input=json.dumps(raw).encode(), capture_output=True, timeout=120)
    check(child.returncode == 0)
    parsed = json.loads(child.stdout)
    check(len(parsed) == len(rows))
    totals, methods = Counter(), {}
    checked = []
    for row, rendered in zip(rows, parsed):
        result, stat = desktop_pass(row, rendered, sources, labels[row["id"]]["anchors"])
        totals.update(stat)
        checked.append(result)
    for name in meta["methods"]:
        sample = [r for r in checked if r["method"] == name]
        values = metrics(sample)
        methods[name] = {
            "visibleCited80": sum(r["grade"]["cited"]["complete"] for r in sample if r["rep"] == 1),
            "invalid120": sum(r["wrongRef"] for r in sample),
            **{k: values[k] for k in ("supported80", "abstained20", "stable10", "obsolete120")},
        }
    return {"observationsSha": meta["observationsSha"], "total": len(checked),
            "countsByAnswer": dict(totals), "methods": methods}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["pack", "disputes", "report"])
    parser.add_argument("corpus", type=Path)
    parser.add_argument("run", type=Path)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--audit", action="store_true", help="Require the paired second evaluation")
    parser.add_argument("--desktop", action="store_true", help="Also require visible desktop citations, report only")
    args = parser.parse_args()
    check(not args.desktop or args.mode == "report")
    meta, rows, sources, questions, labels = load(args.corpus, args.run, args.audit)
    folder = args.directory
    trials = packs(meta["observationsSha"], rows, sources, questions, labels, AUDIT_REF if args.audit else REF)
    if args.mode == "pack":
        folder.mkdir(mode=0o700)
    reviews, stats = {}, Counter()
    for part, pack in trials.items():
        file = folder / f"pack-{part}.json"
        total = sum(len(v["answers"]) for v in pack.values())
        stats["unique"] += total
        if args.mode == "pack":
            save(file, pack)
            print(part, len(pack), total, file.stat().st_size)
            continue
        check(read(file) == pack)
        one, two = [vote(folder / f"{part}-{n}.json", pack) for n in [1, 2]]
        cases, positions = compare(pack, one, two)
        stats["thirdReview"] += sum(map(len, positions.values()))
        for k in pack:
            for a, b in zip(one[k], two[k]):
                stats["agreed"] += a == b
                stats["passFailAgreed"] += (a == "P") == (b == "P")
        review = folder / f"check-{part}.json"
        if args.mode == "disputes":
            save(review, cases)
            print(part, len(cases), sum(map(len, positions.values())))
        else:
            check(read(review) == cases)
            third = vote(folder / f"{part}-3.json", cases) if cases else {}
            reviews[part] = decide(one, two, third, positions)
    if args.mode == "report":
        result = dict(review=dict(stats), **report(meta, reviews, rows))
        if args.desktop:
            result = desktop_report(meta, rows, sources, labels)
        print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
