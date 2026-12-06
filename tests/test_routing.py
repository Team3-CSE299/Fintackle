#!/usr/bin/env python3
"""
Fintackle routing tests against the live HTTP API (no extra packages needed).

1. Start the server:       python backend/fintackle_server.py
2. Run the routing checks: python tests/test_routing.py
   Full checks (real model calls, uses your API keys/credits):
                           python tests/test_routing.py --full
   Test a deployed copy:   python tests/test_routing.py --url https://your-app.vercel.app

Routing cases use "dry_run": true, so they exercise the decision engine
(Drex Max Finance / keyword fallback) without calling Dify or Groq.
A case passes if the expected specialist is the top pick, OR it appears in the
"Which task should lead?" clarification (status == "clarification").
Exit code is 1 if anything fails.
"""
import argparse
import json
import sys
import time
import urllib.error
import urllib.request
import uuid

# (prompt, set of acceptable specialists)
ROUTING_CASES = [
    ("Detect anomalies and potential fraud red flags in these journal entries", {"IDX-04"}),
    ("Build a DCF forecast with growth rate assumptions and a sensitivity analysis", {"IDX-05", "IDX-06"}),
    ("Calculate the WACC and EV/EBITDA multiple for my portfolio allocation", {"IDX-06"}),
    ("Plan my retirement savings with a 401k, an IRA and tax planning", {"IDX-07"}),
    ("Compute revenue variance and profit margin from the spreadsheet table", {"IDX-03"}),
    ("Synthesize the latest 10-K and 10-Q filings and market news", {"IDX-02"}),
    ("What is accounting? Give me a basic overview", {"IDX-01"}),
    ("Current assets are $180,000 and current liabilities are $125,000. What is our working capital?",
     {"IDX-01", "IDX-03"}),
]


class Runner:
    def __init__(self, base):
        self.base = base.rstrip("/")
        self.passed = 0
        self.failed = 0

    def call(self, path, body=None, timeout=90):
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(
            self.base + path, data=data, method="POST" if body is not None else "GET",
            headers={"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.status, json.loads(r.read().decode() or "{}")
        except urllib.error.HTTPError as e:
            try:
                return e.code, json.loads(e.read().decode() or "{}")
            except Exception:
                return e.code, {}

    def check(self, name, ok, detail=""):
        print(f"  [{'PASS' if ok else 'FAIL'}] {name}" + (f"  ({detail})" if detail else ""))
        if ok:
            self.passed += 1
        else:
            self.failed += 1

    # ---------------------------------------------------------------
    def basics(self):
        print("\nBasic endpoints")
        code, body = self.call("/health")
        self.check("GET /health", code == 200 and body.get("status") == "ok", f"HTTP {code}")
        code, body = self.call("/api/specialists")
        n = len(body.get("specialists", []))
        self.check("GET /api/specialists returns 7 specialists", code == 200 and n == 7, f"got {n}")

    def routing(self):
        print("\nRouting (dry run)")
        for prompt, expected in ROUTING_CASES:
            t0 = time.perf_counter()
            code, body = self.call("/api/chat", {"prompt": prompt, "dry_run": True, "threshold": 0.85})
            ms = round((time.perf_counter() - t0) * 1000)
            short = prompt[:58] + ("..." if len(prompt) > 58 else "")
            if code != 200:
                self.check(short, False, f"HTTP {code}")
                continue
            if body.get("status") == "clarification":
                ids = {o["id"] for o in body["clarification"]["options"]}
                self.check(short, bool(ids & expected), f"clarification {sorted(ids)}, expected {sorted(expected)}, {ms} ms")
            else:
                got = body.get("assigned_agent")
                self.check(short, got in expected,
                           f"got {got}, expected {sorted(expected)}, engine={body.get('decision_engine')}, {ms} ms")

    def edge_cases(self):
        print("\nEdge cases")
        code, body = self.call("/api/chat", {"prompt": "Explain WACC", "dry_run": True, "forcedAgentId": "IDX-06"})
        self.check("forcedAgentId is honoured", body.get("assigned_agent") == "IDX-06", f"got {body.get('assigned_agent')}")

        conv = "test_" + uuid.uuid4().hex[:8]
        _, first = self.call("/api/chat", {"prompt": "Detect fraud and anomalies in the audit", "dry_run": True,
                                           "conversation_id": conv})
        _, second = self.call("/api/chat", {"prompt": "Now build a retirement savings plan", "dry_run": True,
                                            "conversation_id": conv})
        self.check("conversation stays locked to its first specialist",
                   first.get("assigned_agent") is not None and first.get("assigned_agent") == second.get("assigned_agent"),
                   f"{first.get('assigned_agent')} then {second.get('assigned_agent')}")

        req = urllib.request.Request(self.base + "/api/chat", data=b"not json", method="POST",
                                     headers={"Content-Type": "application/json"})
        try:
            urllib.request.urlopen(req, timeout=20)
            self.check("malformed JSON gets a 400, not a crash", False, "got 200")
        except urllib.error.HTTPError as e:
            self.check("malformed JSON gets a 400, not a crash", e.code == 400, f"HTTP {e.code}")

        code, body = self.call("/api/source?file=../backend/.env&location=")
        self.check("path traversal on /api/source is blocked",
                   "NACE_API_KEY" not in json.dumps(body) and "GROQ_API_KEY" not in json.dumps(body),
                   f"HTTP {code}: {json.dumps(body)[:60]}")

    def multi_route_dry(self):
        print("\nMulti-routing decision (dry run)")
        # A vague prompt should score low everywhere, so several specialists are chosen.
        _, low = self.call("/api/chat", {"prompt": "hmm tell me something useful", "dry_run": True, "threshold": 0.85})
        if low.get("status") == "dry_run":
            self.check("low-confidence prompt would multi-route", low.get("would_multi_route") is True,
                       f"candidates {low.get('candidate_agents')}")
        _, off = self.call("/api/chat", {"prompt": "hmm tell me something useful", "dry_run": True,
                                         "threshold": 0.85, "multiRoute": False})
        if off.get("status") == "dry_run":
            self.check("multiRoute=false disables it", off.get("would_multi_route") is False)
        _, forced = self.call("/api/chat", {"prompt": "hmm", "dry_run": True, "forcedAgentId": "IDX-01"})
        self.check("forced specialist never multi-routes", forced.get("would_multi_route") is False)

    def full(self):
        print("\nFull run (real model calls)")
        t0 = time.perf_counter()
        code, body = self.call("/api/chat", {"prompt": "hmm tell me something useful about finance",
                                             "threshold": 0.95, "judgeEnabled": True, "multiRoute": True})
        secs = round(time.perf_counter() - t0, 1)
        self.check("request completes", code == 200 and body.get("status") == "completed", f"HTTP {code}, {secs}s")
        cands = body.get("candidates", [])
        self.check("several candidates returned", len(cands) >= 2, f"{len(cands)} candidates")
        self.check("exactly one winner", sum(1 for c in cands if c.get("is_winner")) == 1)
        self.check("winner answer is the final answer",
                   any(c.get("is_winner") and c.get("answer") == body.get("answer") for c in cands))
        print(f"    judge_used={body.get('judge_used')}  reason: {body.get('routing_reason')}")

        code, body = self.call("/api/chat", {"prompt": "Calculate WACC and EV/EBITDA for portfolio valuation",
                                             "multiRoute": False})
        self.check("single-route request returns one candidate",
                   code == 200 and len(body.get("candidates", [])) == 1, f"HTTP {code}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", default="http://localhost:8080")
    ap.add_argument("--full", action="store_true", help="also run real model calls")
    args = ap.parse_args()

    r = Runner(args.url)
    print(f"Testing {r.base}")
    try:
        r.basics()
    except Exception as e:
        print(f"\nCould not reach the server: {e}\nStart it first: python backend/fintackle_server.py")
        sys.exit(2)
    r.routing()
    r.edge_cases()
    r.multi_route_dry()
    if args.full:
        r.full()
    print(f"\n{r.passed} passed, {r.failed} failed")
    sys.exit(1 if r.failed else 0)


if __name__ == "__main__":
    main()
