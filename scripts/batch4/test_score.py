"""Unit fixtures are unrelated to the held-out set."""
import random
import unittest

from score import AUDIT_REF, PAIRS, blinded, check_pairs, compare, decide, desktop_pass, measure, score, validate


class ReviewTest(unittest.TestCase):
    sources = {
        "s": dict(title="sample", project="a", body="🍵abc"),
        "x": dict(title="outside", project="b", body="abc")
    }
    anchors = [dict(sid="s", start=1, end=4, quote="abc")]
    q = dict(group="key", expected=["s"], forbidden=["x"], question="text?", answer="abc")
    label = dict(primary=True, anchors=anchors)

    def row(self, ref="R1"):
        p = [dict(sid="s", ref=ref, text="abc")]
        return dict(answer="abc [" + ref + "]", method="basic", searches=[dict(raw=p)],
                    initial=p, delivered=p, cited=p, wrongRef=False, primary=True, group="key",
                    grade={k: dict(total=1, found=1, complete=True) for k in ("first", "initial", "sent", "cited")})

    def test_offsets_and_validation(self):
        self.assertFalse(measure(self.sources, self.anchors, [dict(sid="s", text="ab")])["complete"])
        row = self.row()
        validate(row, self.q, self.label, self.sources)
        row["searches"][0]["raw"] = [dict(sid="x", text="abc")]
        with self.assertRaises(ValueError):
            validate(row, self.q, self.label, self.sources)
        row = self.row()
        row["grade"]["sent"]["complete"] = False
        with self.assertRaises(ValueError):
            validate(row, self.q, self.label, self.sources)

    def test_audit_spacing_and_pair_checks(self):
        row = self.row()
        row["answer"] = "abc [ R1 ]"
        with self.assertRaises(ValueError):
            validate(row, self.q, self.label, self.sources)
        validate(row, self.q, self.label, self.sources, AUDIT_REF)
        b = blinded(self.q, self.label, [row], self.sources, random.Random(3), AUDIT_REF)
        self.assertEqual(b["answers"], ["abc [1]"])
        rows = [dict(row, id="q", rep=1, method=m, contextSha="a"*64) for pair in PAIRS for m in pair]
        check_pairs(rows)
        rows[0]["contextSha"] = "b"*64
        with self.assertRaises(ValueError):
            check_pairs(rows)
        rows[0]["contextSha"] = "a"*64
        rows[1]["initial"] = []
        with self.assertRaises(ValueError):
            check_pairs(rows)

    def test_merge_identical_spans_only(self):
        rows = [self.row("R2"), self.row("R9"), self.row("R3")]
        rows[2]["cited"][0]["text"] = "🍵abc"
        out = blinded(self.q, self.label, rows, self.sources, random.Random(3))
        self.assertNotIn("method", out)
        self.assertNotIn("R2", str(out))
        self.assertEqual(len(out["answers"]), 2)
        self.assertEqual(rows[0]["choice"], rows[1]["choice"])
        self.assertNotEqual(rows[0]["choice"], rows[2]["choice"])

    def test_resolve(self):
        a, b = {"v": "PSFPD"}, {"v": "PSIUD"}
        pack, positions = compare({"v": {"answers": list("abcde")}}, a, b)
        self.assertEqual(pack["v"]["answers"], list("bcde"))
        self.assertEqual(decide(a, b, {"v": "PFPF"}, positions)["v"], list("PSFPD"))

    def test_desktop_never_upgrades_an_initial_vote(self):
        row = dict(self.row(), code="P")
        for missing, used in [(1, ["R1"]), (0, [])]:
            vetted, stats = desktop_pass(row, dict(missing=missing, used=used), self.sources, self.anchors)
            self.assertEqual(vetted["code"], "C")
            self.assertTrue(stats["passLost"])
            self.assertEqual(row["code"], "P")
        for code in ("F", "P", "S", "C"):
            vetted, stats = desktop_pass(dict(row, code=code), dict(missing=0, used=["R1"]), self.sources, self.anchors)
            self.assertEqual(vetted["code"], code)
            self.assertFalse(stats["passLost"])
        with self.assertRaises(ValueError):
            desktop_pass(row, dict(missing=0, used=["R2"]), self.sources, self.anchors)

    def test_veto(self):
        row = self.row()
        self.assertEqual(score(row, "P"), "P")
        row["wrongRef"] = True
        self.assertEqual(score(row, "P"), "C")
        self.assertEqual(score(row, "S"), "S")
        row["wrongRef"] = False
        row["grade"]["cited"]["complete"] = False
        self.assertEqual(score(row, "P"), "C")
        row["group"] = "insufficient"
        self.assertEqual(score(row, "P"), "P")


if __name__ == "__main__":
    unittest.main()
