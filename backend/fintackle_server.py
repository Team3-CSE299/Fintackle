import os
import sys
import json
import time
import sqlite3
import mimetypes
import re
import uuid
import random
import concurrent.futures
import base64
import urllib.parse
import threading
import signal
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from dotenv import load_dotenv
from nace_sdk import NaceClient, Noul
import httpx

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
FRONTEND_DIR = os.path.abspath(os.path.join(BASE_DIR, "..", "frontend"))
CONFIG_DIR = os.path.abspath(os.path.join(BASE_DIR, "..", "config"))
DB_PATH = "/tmp/fintackle.db" if os.environ.get("VERCEL") else os.path.join(BASE_DIR, "fintackle.db")

load_dotenv(os.path.join(BASE_DIR, ".env"), override=False)

DIFY_BASE_URL = os.getenv("DIFY_BASE_URL", "https://api.dify.ai/v1").rstrip("/")
NACE_API_KEY = os.getenv("NACE_API_KEY", "")
GROQ_API_KEY = os.getenv("GROQ_API_KEY", "")
SUPABASE_URL = os.getenv("SUPABASE_URL", "")
SUPABASE_ANON_KEY = os.getenv("SUPABASE_ANON_KEY", "")

NACE_TIMEOUT = 3.5
GROQ_FALLBACK_MODEL = "llama-3.3-70b-versatile"

groq_client = None
if GROQ_API_KEY:
    try:
        from groq import Groq
        groq_client = Groq(api_key=GROQ_API_KEY)
    except Exception:
        groq_client = None

SPECIALISTS_PATH = os.path.join(CONFIG_DIR, "specialists.json")

def load_specialists():
    if not os.path.isfile(SPECIALISTS_PATH):
        return []
    with open(SPECIALISTS_PATH, "r") as f:
        data = json.load(f)
    return data.get("specialists", [])

SPECIALISTS = load_specialists()
SPECIALIST_IDS = [s["id"] for s in SPECIALISTS]

SPECIALIST_KEYWORDS = {s["id"]: [k.lower() for k in s.get("keywords", [])] for s in SPECIALISTS}

# Map each specialist to its dedicated Dify app key (env var name).
DIFY_KEY_MAP = {
    "IDX-01": "DIFY_KEY_IDX_01",
    "IDX-02": "DIFY_KEY_IDX_02",
    "IDX-03": "DIFY_KEY_IDX_03",
    "IDX-04": "DIFY_KEY_IDX_04",
    "IDX-05": "DIFY_KEY_IDX_05",
    "IDX-06": "DIFY_KEY_IDX_06",
    "IDX-07": "DIFY_KEY_IDX_07",
}

# Legacy fallback used only when the dedicated DIFY_KEY_IDX_XX is unset/empty.
DIFY_KEY_LEGACY_MAP = {
    "IDX-01": "DIFY_KEY_EXTRACTION",
    "IDX-02": "DIFY_KEY_ANALYSIS",
    "IDX-03": "DIFY_KEY_EXTRACTION",
    "IDX-04": "DIFY_KEY_ANALYSIS",
    "IDX-05": "DIFY_KEY_MATH",
    "IDX-06": "DIFY_KEY_MATH",
    "IDX-07": "DIFY_KEY_CHARTING",
}

def get_dify_key(spec_id):
    var = DIFY_KEY_MAP.get(spec_id)
    if not var:
        return None
    key = os.getenv(var, "")
    if not key:
        legacy_var = DIFY_KEY_LEGACY_MAP.get(spec_id)
        if legacy_var:
            key = os.getenv(legacy_var, "")
    return key or None

def init_db():
    conn = sqlite3.connect(DB_PATH)
    conn.execute("""CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        prompt TEXT NOT NULL,
        threshold REAL NOT NULL,
        judge_enabled INTEGER NOT NULL,
        subtasks TEXT NOT NULL,
        totals TEXT NOT NULL,
        verified_answer TEXT,
        answer_model TEXT,
        used_parallel INTEGER DEFAULT 0,
        fallback_used INTEGER DEFAULT 0,
        latency_ms REAL DEFAULT 0,
        user_id TEXT,
        assigned_agent TEXT,
        routing_reason TEXT,
        decision_engine TEXT,
        source_citation TEXT
    )""")
    cursor = conn.execute("PRAGMA table_info(runs)")
    columns = {row[1] for row in cursor.fetchall()}
    if "user_id" not in columns:
        conn.execute("ALTER TABLE runs ADD COLUMN user_id TEXT")
    if "assigned_agent" not in columns:
        conn.execute("ALTER TABLE runs ADD COLUMN assigned_agent TEXT")
    if "routing_reason" not in columns:
        conn.execute("ALTER TABLE runs ADD COLUMN routing_reason TEXT")
    if "decision_engine" not in columns:
        conn.execute("ALTER TABLE runs ADD COLUMN decision_engine TEXT")
    if "source_citation" not in columns:
        conn.execute("ALTER TABLE runs ADD COLUMN source_citation TEXT")
    conn.execute("""CREATE TABLE IF NOT EXISTS conversation_locks (
        conversation_id TEXT PRIMARY KEY,
        assigned_agent TEXT NOT NULL,
        created_at TEXT NOT NULL
    )""")
    conn.commit()
    conn.close()

CONVERSATION_LOCKS = {}

def get_conversation_lock(conversation_id):
    if not conversation_id:
        return None
    if conversation_id in CONVERSATION_LOCKS:
        return CONVERSATION_LOCKS[conversation_id]
    try:
        conn = sqlite3.connect(DB_PATH)
        row = conn.execute(
            "SELECT assigned_agent FROM conversation_locks WHERE conversation_id = ?",
            (conversation_id,),
        ).fetchone()
        conn.close()
        if row:
            CONVERSATION_LOCKS[conversation_id] = row[0]
            return row[0]
    except Exception as e:
        print(f"get_conversation_lock error: {e}")
    return None

def set_conversation_lock(conversation_id, spec_id):
    if not conversation_id or not spec_id:
        return
    CONVERSATION_LOCKS[conversation_id] = spec_id
    try:
        conn = sqlite3.connect(DB_PATH)
        conn.execute(
            "INSERT INTO conversation_locks (conversation_id, assigned_agent, created_at) VALUES (?, ?, ?) "
            "ON CONFLICT(conversation_id) DO UPDATE SET assigned_agent = excluded.assigned_agent",
            (conversation_id, spec_id, time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())),
        )
        conn.commit()
        conn.close()
    except Exception as e:
        print(f"set_conversation_lock error: {e}")

def save_run(run_record):
    user_id = run_record.get("user_id") or "default"
    conn = sqlite3.connect(DB_PATH)
    conn.execute("""INSERT INTO runs (id, created_at, prompt, threshold, judge_enabled, subtasks, totals, verified_answer, answer_model, used_parallel, fallback_used, latency_ms, user_id, assigned_agent, routing_reason, decision_engine, source_citation)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""", (
        run_record["id"],
        run_record["createdAt"],
        run_record["prompt"],
        run_record["threshold"],
        1 if run_record.get("judgeEnabled") else 0,
        json.dumps(run_record.get("subtasks", [])),
        json.dumps(run_record["totals"]),
        run_record.get("verified_answer", ""),
        run_record.get("answer_model", ""),
        1 if run_record.get("usedParallel") else 0,
        1 if run_record.get("fallbackUsed") else 0,
        run_record.get("latency_ms", 0),
        user_id,
        run_record.get("assigned_agent", ""),
        run_record.get("routing_reason", ""),
        run_record.get("decision_engine", ""),
        run_record.get("source_citation", ""),
    ))
    conn.commit()
    conn.close()

def get_runs(limit=50):
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    rows = conn.execute("SELECT * FROM runs ORDER BY created_at DESC LIMIT ?", (limit,)).fetchall()
    conn.close()
    runs = []
    for row in rows:
        runs.append({
            "id": row["id"],
            "createdAt": row["created_at"],
            "prompt": row["prompt"],
            "threshold": row["threshold"],
            "judgeEnabled": bool(row["judge_enabled"]),
            "subtasks": json.loads(row["subtasks"]) if row["subtasks"] else [],
            "totals": json.loads(row["totals"]) if row["totals"] else {},
            "verified_answer": row["verified_answer"],
            "answer_model": row["answer_model"],
            "usedParallel": bool(row["used_parallel"]),
            "fallbackUsed": bool(row["fallback_used"]),
            "latency_ms": row["latency_ms"],
            "assigned_agent": row["assigned_agent"],
            "routing_reason": row["routing_reason"],
            "decision_engine": row["decision_engine"],
            "source_citation": row["source_citation"],
        })
    return runs

def extract_text_from_file(filename, content_b64):
    try:
        raw = base64.b64decode(content_b64)
    except Exception:
        return ""
    ext = os.path.splitext(filename.lower())[1]
    text = ""
    if ext == ".txt":
        text = raw.decode("utf-8", errors="ignore")
    elif ext == ".csv":
        text = raw.decode("utf-8", errors="ignore")
    elif ext == ".xlsx":
        try:
            import openpyxl
            from io import BytesIO
            wb = openpyxl.load_workbook(BytesIO(raw), data_only=True)
            parts = []
            for sheet_name in wb.sheetnames:
                ws = wb[sheet_name]
                parts.append(f"--- Sheet: {sheet_name} ---")
                for row in ws.iter_rows(values_only=True):
                    row_vals = [str(v) if v is not None else "" for v in row]
                    if any(row_vals):
                        parts.append(" | ".join(row_vals))
            text = "\n".join(parts)
        except Exception:
            try:
                import pandas as pd
                from io import BytesIO
                df = pd.read_excel(BytesIO(raw))
                text = df.to_csv(index=False)
            except Exception:
                text = "[Excel file - install openpyxl or pandas for extraction]"
    elif ext == ".pdf":
        try:
            import fitz
            doc = fitz.open(stream=raw, filetype="pdf")
            parts = []
            for i, page in enumerate(doc):
                parts.append(f"--- Page {i+1} ---")
                parts.append(page.get_text())
            text = "\n".join(parts)
        except Exception:
            text = "[PDF file - install PyMuPDF for extraction]"
    else:
        text = raw.decode("utf-8", errors="ignore")
    return text

def build_citation_map(attachments):
    citations = {}
    for att in attachments:
        filename = att.get("filename", "")
        content = att.get("content", "")
        text = extract_text_from_file(filename, content)
        if text:
            lines = text.split("\n")
            for idx, line in enumerate(lines):
                if line.strip():
                    key = f"{filename}:L{idx+1}"
                    citations[key] = line.strip()[:200]
    return citations

def _keyword_hit(keyword, text):
    """Match keyword at a word start, allowing plural/-ed/-ing endings (anomaly -> anomalies)."""
    stems = [re.escape(keyword)]
    if keyword.endswith("y"):
        stems.append(re.escape(keyword[:-1]) + "ies")
    pattern = r"(?<![a-z0-9])(?:" + "|".join(stems) + r")(?:s|es|ed|ing)?(?![a-z0-9])"
    return re.search(pattern, text) is not None

def keyword_score_specialists(prompt, attachments_text):
    combined = (prompt + " " + attachments_text).lower()
    scores = {}
    for spec in SPECIALISTS:
        spec_id = spec["id"]
        keywords = SPECIALIST_KEYWORDS.get(spec_id, [])
        matches = sum(1 for kw in keywords if _keyword_hit(kw, combined))
        # Stronger curve so clear domain prompts reach >= 0.85 with a few matches.
        score = min(0.97, 0.2 + matches * 0.22)
        scores[spec_id] = round(score, 3)
    return scores

def score_specialists_with_nace(prompt, attachments_text, decision_engine):
    questions = {}
    for spec in SPECIALISTS:
        q_text = f"Does this prompt require {spec['name'].lower()}? Consider the specialist's domain: {spec['benchmark_index']}. Keywords: {', '.join(spec['keywords'])}. Prompt: {prompt}. Attachments summary: {attachments_text[:500] if attachments_text else 'None'}"
        questions[spec["id"]] = Noul(instructions=q_text)
    
    client = NaceClient(model="drex-max-finance", timeout=NACE_TIMEOUT)
    if decision_engine == "Gemini decision API":
        try:
            from google import genai
            gemini_key = os.getenv("GEMINI_API_KEY", "")
            if gemini_key:
                client = genai.Client(api_key=gemini_key)
        except Exception:
            pass
    
    def nace_call():
        return client.system_one(state=prompt, questions=questions)
    
    try:
        with concurrent.futures.ThreadPoolExecutor(max_workers=1) as executor:
            future = executor.submit(nace_call)
            result = future.result(timeout=NACE_TIMEOUT)
        scores = {spec_id: round(item.noul, 3) for spec_id, item in result.nouls.items()}
        top = max(scores.values()) if scores else 0.0
        if top < 0.45:
            # Flat/low softmax from NaceClient: blend with keyword scoring so clear
            # domain prompts still score >= 0.85.
            kw = keyword_score_specialists(prompt, attachments_text)
            scores = {k: round(0.5 * scores.get(k, 0.0) + 0.5 * kw.get(k, 0.0), 3) for k in kw}
            print(f"NaceClient low top_score ({top:.3f}), blended with keyword scoring")
        return scores
    except concurrent.futures.TimeoutError:
        print(f"NaceClient timeout after {NACE_TIMEOUT}s, falling back to keyword scoring")
        return keyword_score_specialists(prompt, attachments_text)
    except Exception as e:
        print(f"NaceClient error: {e}, falling back to keyword scoring")
        return keyword_score_specialists(prompt, attachments_text)

def execute_dify(spec, prompt, attachments_text):
    key = get_dify_key(spec["id"])
    if not key:
        return None
    headers = {"Authorization": f"Bearer {key}"}
    url = f"{DIFY_BASE_URL}/chat-messages"
    payload = {
        "inputs": {"attachments": (attachments_text or "")[:2000]},
        "query": prompt,
        "response_mode": "streaming",
        "user": "fintackle-user",
    }
    print(f"[DIFY_DISPATCH] specialist={spec['id']} prompt_len={len(prompt)}")
    try:
        collected = []
        with httpx.stream("POST", url, json=payload, headers=headers, timeout=60) as resp:
            if resp.status_code != 200:
                print(f"Dify HTTP {resp.status_code} for {spec['id']}: {resp.read()[:200]}", file=sys.stderr)
                return None
            for line in resp.iter_lines():
                if not line or not line.startswith("data:"):
                    continue
                chunk = line[len("data:"):].strip()
                if chunk == "[DONE]":
                    break
                try:
                    ev = json.loads(chunk)
                except Exception:
                    continue
                if ev.get("event") in ("agent_message", "message"):
                    collected.append(ev.get("answer", ""))
                elif ev.get("event") == "error":
                    print(f"Dify stream error for {spec['id']}: {ev}", file=sys.stderr)
                    return None
        answer = "".join(collected).strip()
        if answer:
            return {"model": f"dify:{spec['id']}", "answer": answer, "cost": 0.001}
        print(f"Dify empty stream for {spec['id']}", file=sys.stderr)
        return None
    except Exception as e:
        print(f"Dify error for {spec['id']}: {e}", file=sys.stderr)
        return None

def execute_specialist(spec, prompt, attachments_text, citations, groq_client):
    dify_result = execute_dify(spec, prompt, attachments_text)
    if dify_result:
        return dify_result

    system_prompt = spec["system_prompt"]
    full_prompt = f"{system_prompt}\n\nUser Prompt: {prompt}\n\nAttachments Summary:\n{attachments_text if attachments_text else 'None'}\n\nCitations available:\n" + "\n".join([f"{k}: {v}" for k, v in list(citations.items())[:20]])
    
    if groq_client:
        # spec["model"] is a display label; only a "groq_model" field is a real Groq model id.
        models_to_try = [m for m in (spec.get("groq_model"), GROQ_FALLBACK_MODEL) if m]
        for model in models_to_try:
            try:
                chat = groq_client.chat.completions.create(
                    model=model,
                    messages=[{"role": "user", "content": full_prompt}],
                    temperature=0.2,
                    max_tokens=1500,
                )
                answer = chat.choices[0].message.content.strip()
                return {
                    "model": model,
                    "answer": answer,
                    "cost": 0.001,
                }
            except Exception as e:
                print(f"Groq error for {spec['id']} (model={model}): {e}")
    return {
        "model": spec["model"],
        "answer": f"[Fallback] {spec['name']} analysis for: {prompt[:100]}...",
        "cost": 0.002,
    }

MULTI_ROUTE_COUNT = 3          # how many specialists answer in parallel
MULTI_ROUTE_TIMEOUT = 40       # seconds to wait for the slowest candidate
JUDGE_MODEL = "llama-3.1-8b-instant"
JUDGE_COST = 0.0005
FRONTIER_COST_ESTIMATE = 0.0185  # assumed cost of one frontier-model run (same figure as the old mockApi)

def judge_candidates_groq(prompt, candidates, groq_client):
    """Blind judge: sees only letters A/B/C (no agent or model names).
    Returns the winning candidate dict, or None if the judge could not decide."""
    if not groq_client or len(candidates) < 2:
        return None
    shuffled = list(candidates)
    random.shuffle(shuffled)
    texts = [f"Candidate {chr(65 + i)}:\n{c['answer']}\n" for i, c in enumerate(shuffled)]
    judge_prompt = (
        "You are an impartial judge. Pick the best candidate answer for financial accuracy, "
        "completeness, internal consistency and citation quality.\n"
        f'The user prompt was: "{prompt}"\n\n' + "\n".join(texts) +
        "\nReply with exactly one line in the form: Candidate X - short reason."
    )
    try:
        chat = groq_client.chat.completions.create(
            model=JUDGE_MODEL,
            messages=[{"role": "user", "content": judge_prompt}],
            temperature=0.1,
            max_tokens=120,
        )
        text = (chat.choices[0].message.content or "").strip()
        m = re.search(r"candidate\s+([A-Z])\b", text, re.I) or re.match(r"\s*([A-Z])\b", text)
        if m:
            idx = ord(m.group(1).upper()) - ord("A")
            if 0 <= idx < len(shuffled):
                return shuffled[idx]
    except Exception as e:
        print(f"Judge error: {e}")
    return None

def _run_candidate(spec, score, prompt, attachments_text, citations):
    t0 = time.perf_counter()
    try:
        r = execute_specialist(spec, prompt, attachments_text, citations, groq_client)
    except Exception as e:
        print(f"Candidate error for {spec['id']}: {e}")
        r = {"model": spec["model"], "answer": f"[Fallback] {spec['name']} failed: {e}", "cost": 0.002}
    return {
        "agent_id": spec["id"],
        "agent": spec["name"],
        "model": r["model"],
        "answer": r["answer"],
        "cost": r["cost"],
        "score": score,
        "time_ms": round((time.perf_counter() - t0) * 1000),
        "is_winner": False,
    }

def run_multi_route(scored_specs, prompt, attachments_text, citations, judge_enabled):
    """Run the top-N specialists in parallel, then pick a winner (Judge if enabled, else best score).
    Returns (candidates, winner, judge_used)."""
    picks = scored_specs[:MULTI_ROUTE_COUNT]
    executor = concurrent.futures.ThreadPoolExecutor(max_workers=len(picks))
    futures = [executor.submit(_run_candidate, spec, score, prompt, attachments_text, citations)
               for spec, score in picks]
    done, pending = concurrent.futures.wait(futures, timeout=MULTI_ROUTE_TIMEOUT)
    executor.shutdown(wait=False, cancel_futures=True)
    if pending:
        print(f"Multi-route: {len(pending)} candidate(s) timed out after {MULTI_ROUTE_TIMEOUT}s")
    candidates = [f.result() for f in futures if f in done]  # keeps score order
    for i, c in enumerate(candidates):
        c["label"] = f"Candidate {chr(65 + i)}"
    if not candidates:
        raise RuntimeError("All parallel candidates timed out")

    usable = [c for c in candidates if not c["answer"].startswith("[Fallback]")]
    pool = usable or candidates
    winner = pool[0]  # highest-scoring usable candidate
    judge_used = False
    if judge_enabled and len(pool) >= 2:
        picked = judge_candidates_groq(prompt, pool, groq_client)
        if picked is not None:
            winner, judge_used = picked, True
    winner["is_winner"] = True
    return candidates, winner, judge_used

ALLOWED_SOURCE_EXT = {".txt", ".csv", ".xlsx", ".pdf"}

def get_source_excerpt(filename, location):
    if not filename:
        return {"text": "No filename provided"}
    # Security: bare file names only (blocks ../backend/.env) and only document types.
    filename = os.path.basename(str(filename))
    if os.path.splitext(filename.lower())[1] not in ALLOWED_SOURCE_EXT:
        return {"text": "File type not allowed"}
    filepath = os.path.join(BASE_DIR, "..", "sample_data", filename)
    if not os.path.isfile(filepath):
        for root, dirs, files in os.walk(os.path.join(BASE_DIR, "..")):
            for f in files:
                if f == filename:
                    filepath = os.path.join(root, f)
                    break
    if not os.path.isfile(filepath):
        return {"text": f"File not found: {filename}"}
    try:
        content_b64 = ""
        with open(filepath, "rb") as f:
            import base64
            content_b64 = base64.b64encode(f.read()).decode("utf-8")
        text = extract_text_from_file(filename, content_b64)
        if location and "!" in location:
            sheet_range = location.split("!")[1]
            return parse_excel_range(text, sheet_range)
        return {"table": [line.split(" | ") for line in text.split("\n") if line.strip()]}
    except Exception as e:
        return {"text": f"Error reading file: {str(e)}"}

def parse_excel_range(text, sheet_range):
    lines = text.split("\n")
    in_sheet = False
    table = []
    sheet_name = sheet_range.split("!")[0] if "!" in sheet_range else ""
    for line in lines:
        if line.startswith("--- Sheet:") and sheet_name in line:
            in_sheet = True
            continue
        if in_sheet and line.startswith("--- Sheet:"):
            break
        if in_sheet and " | " in line:
            table.append([c.strip() for c in line.split(" | ")])
    return {"table": table} if table else {"text": text[:2000]}

class FintackleHandler(BaseHTTPRequestHandler):
    def _send_cors_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")

    def do_OPTIONS(self):
        self.send_response(200)
        self._send_cors_headers()
        self.end_headers()

    def _send_json(self, data, status_code=200):
        self.send_response(status_code)
        self.send_header("Content-Type", "application/json")
        self._send_cors_headers()
        self.end_headers()
        self.wfile.write(json.dumps(data).encode("utf-8"))

    def log_message(self, format, *args):
        pass

    def do_GET(self):
        parsed_path = urllib.parse.urlparse(self.path).path
        if parsed_path == "/health":
            self._send_json({"status": "ok"})
            return
        if parsed_path == "/api/specialists":
            self._send_json({"specialists": SPECIALISTS})
            return
        if parsed_path == "/api/config":
            self._send_json({
                "supabase_url": SUPABASE_URL,
                "supabase_anon_key": SUPABASE_ANON_KEY
            })
            return
        if parsed_path == "/api/runs":
            runs = get_runs()
            self._send_json({"runs": runs})
            return
        if parsed_path == "/api/agents":
            agents_info = {}
            for spec in SPECIALISTS:
                agents_info[spec["id"]] = {
                    "name": spec["name"],
                    "model": spec["model"],
                    "benchmark_index": spec["benchmark_index"],
                }
            self._send_json(agents_info)
            return
        if parsed_path.startswith("/api/source"):
            from urllib.parse import parse_qs
            params = parse_qs(urllib.parse.urlparse(self.path).query)
            filename = params.get("file", [""])[0]
            location = params.get("location", [""])[0]
            source_data = get_source_excerpt(filename, location)
            self._send_json(source_data)
            return
        req_path = "/index.html" if parsed_path in ("", "/") else parsed_path
        file_path = os.path.normpath(os.path.join(FRONTEND_DIR, req_path.lstrip("/")))
        if not file_path.startswith(FRONTEND_DIR) or not os.path.isfile(file_path):
            self.send_response(404)
            self.end_headers()
            return
        mime, _ = mimetypes.guess_type(file_path)
        self.send_response(200)
        self.send_header("Content-Type", mime or "application/octet-stream")
        self._send_cors_headers()
        self.send_header("Cross-Origin-Opener-Policy", "same-origin-allow-popups")
        self.send_header("Referrer-Policy", "strict-origin-when-cross-origin")
        self.end_headers()
        with open(file_path, "rb") as f:
            self.wfile.write(f.read())

    def do_POST(self):
        parsed_path = urllib.parse.urlparse(self.path).path
        if parsed_path in ("/api/chat", "/classify"):
            self.handle_chat()
        else:
            self.send_response(404)
            self.end_headers()

    def handle_chat(self):
        try:
            self._handle_chat()
        except ValueError as e:  # includes json.JSONDecodeError
            self._send_json({"status": "error", "error": f"Bad request: {e}"}, 400)
        except Exception as e:
            print(f"handle_chat error: {e}", file=sys.stderr)
            self._send_json({"status": "error", "error": "Internal error while routing the request"}, 500)

    def _handle_chat(self):
        content_length = int(self.headers.get("Content-Length", 0))
        body = json.loads(self.rfile.read(content_length).decode("utf-8"))
        user_prompt = body.get("prompt", "")
        attachments = body.get("attachments", [])
        conversation_id = body.get("conversation_id")
        decision_engine = "Gemini decision API" if len(attachments) > 0 else "Drex Max Finance"
        forced_agent_id = body.get("forcedAgentId")
        threshold = float(body.get("threshold", 0.85))
        judge_enabled = bool(body.get("judgeEnabled", True))
        dry_run = bool(body.get("dry_run", False))
        multi_route = bool(body.get("multiRoute", True))

        start_time = time.perf_counter()

        attachments_text = ""
        for att in attachments:
            text = extract_text_from_file(att.get("filename", ""), att.get("content", ""))
            if text:
                attachments_text += f"\n--- {att.get('filename')} ---\n{text[:2000]}\n"

        citations = build_citation_map(attachments)

        locked_agent_id = get_conversation_lock(conversation_id) if conversation_id else None
        forced_agent_id = forced_agent_id or locked_agent_id

        clarification = None
        if forced_agent_id:
            forced = next((s for s in SPECIALISTS if s["id"] == forced_agent_id), None)
            if forced:
                top_spec = forced
                top_score = 1.0
                scores = {s["id"]: (1.0 if s["id"] == forced_agent_id else 0.0) for s in SPECIALISTS}
                scored_specs = sorted(
                    ((s, scores[s["id"]]) for s in SPECIALISTS),
                    key=lambda x: x[1], reverse=True,
                )
            else:
                forced_agent_id = None

        if not forced_agent_id:
            scores = score_specialists_with_nace(user_prompt, attachments_text, decision_engine)
            scored_specs = [(spec, scores.get(spec["id"], 0)) for spec in SPECIALISTS]
            scored_specs.sort(key=lambda x: x[1], reverse=True)

            top_spec, top_score = scored_specs[0]
            second_spec, second_score = scored_specs[1] if len(scored_specs) > 1 else (None, 0)

            if second_spec and top_score >= 0.72 and second_score >= 0.72 and (top_score - second_score) < 0.08:
                clarification = {
                    "question": "Which task should lead?",
                    "subtitle": f"Both {top_spec['name']} ({top_score:.2f}) and {second_spec['name']} ({second_score:.2f}) are strong matches.",
                    "options": [
                        {"id": top_spec["id"], "name": top_spec["name"], "score": top_score},
                        {"id": second_spec["id"], "name": second_spec["name"], "score": second_score},
                    ]
                }
                response_data = {
                    "status": "clarification",
                    "clarification": clarification,
                    "scores": {s["id"]: sc for s, sc in scored_specs},
                    "decision_engine": decision_engine,
                    "latency_ms": round((time.perf_counter() - start_time) * 1000, 2),
                }
                self._send_json(response_data)
                return

        assigned_agent = top_spec
        routing_reason = f"Top score: {top_score:.2f} for {top_spec['name']}" + (" (forced)" if forced_agent_id else "")

        if conversation_id and not locked_agent_id:
            set_conversation_lock(conversation_id, assigned_agent["id"])

        # Multi-routing: low confidence (below the user's threshold) => several specialists answer.
        use_multi = multi_route and not forced_agent_id and top_score < threshold and len(scored_specs) >= 2
        all_scores = {s["id"]: sc for s, sc in scored_specs}

        if dry_run:
            print(f"[DIFY_DRY_RUN] specialist={assigned_agent['id']} score={top_score:.2f} multi={use_multi}")
            self._send_json({
                "status": "dry_run",
                "assigned_agent": assigned_agent["id"],
                "assigned_agent_name": assigned_agent["name"],
                "routing_reason": routing_reason,
                "decision_engine": decision_engine,
                "scores": all_scores,
                "would_multi_route": use_multi,
                "candidate_agents": [s["id"] for s, _ in scored_specs[:MULTI_ROUTE_COUNT]] if use_multi else [assigned_agent["id"]],
            })
            return

        judge_used = False
        if use_multi:
            candidates, winner, judge_used = run_multi_route(
                scored_specs, user_prompt, attachments_text, citations, judge_enabled)
            how = "Judge picked" if judge_used else "highest score picked"
            routing_reason = (f"Low confidence ({top_score:.2f} < {threshold:.2f}): "
                              f"{len(candidates)} specialists ran in parallel, {how} {winner['agent']}")
        else:
            t0 = time.perf_counter()
            primary = execute_specialist(assigned_agent, user_prompt, attachments_text, citations, groq_client)
            winner = {
                "agent_id": assigned_agent["id"], "agent": assigned_agent["name"],
                "model": primary["model"], "answer": primary["answer"], "cost": primary["cost"],
                "score": top_score, "time_ms": round((time.perf_counter() - t0) * 1000),
                "is_winner": True, "label": "Candidate A",
            }
            candidates = [winner]

        final_answer = winner["answer"]
        citations_json = json.dumps(citations)
        latency_ms = round((time.perf_counter() - start_time) * 1000, 2)
        total_cost = round(sum(c["cost"] for c in candidates) + (JUDGE_COST if judge_used else 0), 4)
        saved_pct = max(0, round((1 - total_cost / FRONTIER_COST_ESTIMATE) * 100))  # estimate, see constant

        run_record = {
            "id": "run_" + uuid.uuid4().hex[:12],
            "createdAt": time.strftime("%Y-%m-%dT%H:%M:%S.%fZ", time.gmtime()),
            "prompt": user_prompt,
            "threshold": threshold,
            "judgeEnabled": judge_enabled,
            "subtasks": [{
                "id": "t1",
                "type": winner["agent"],
                "label": user_prompt[:80],
                "category": winner["agent_id"],
                "confidence": top_score,
                "model": winner["model"],
                "path": "Parallel" if len(candidates) > 1 else "Single",
                "status": "Judged" if judge_used else "Done",
                "cost": total_cost,
                "timeMs": latency_ms,
                "output": final_answer,
                "candidates": candidates,
            }],
            "totals": {
                "cost": total_cost,
                "timeMs": latency_ms,
                "frontierCost": FRONTIER_COST_ESTIMATE,
                "savedPct": saved_pct,
            },
            "verified_answer": final_answer,
            "answer_model": winner["model"],
            "usedParallel": len(candidates) > 1,
            "fallbackUsed": False,
            "latency_ms": latency_ms,
            "assigned_agent": winner["agent_id"],
            "routing_reason": routing_reason,
            "decision_engine": decision_engine,
            "source_citation": citations_json,
        }
        try:
            save_run(run_record)
        except Exception as e:  # a DB problem must not lose the answer
            print(f"save_run error: {e}", file=sys.stderr)

        self._send_json({
            "status": "completed",
            "assigned_agent": winner["agent_id"],
            "assigned_agent_name": winner["agent"],
            "routing_reason": routing_reason,
            "decision_engine": decision_engine,
            "agent_model": winner["model"],
            "source_citation": citations,
            "answer": final_answer,
            "latency_ms": latency_ms,
            "multi_routed": len(candidates) > 1,
            "judge_used": judge_used,
            "candidates": candidates,
            "scores": all_scores,
            "totals": run_record["totals"],
        })

if __name__ == "__main__":
    init_db()
    server = ThreadingHTTPServer(("0.0.0.0", 8080), FintackleHandler)
    print("Fintackle 7-Specialist System-1 running on http://localhost:8080")
    print(f"Loaded {len(SPECIALISTS)} specialists: {[s['id'] for s in SPECIALISTS]}")
    print(f"NaceClient timeout: {NACE_TIMEOUT}s with keyword fallback")
    print("ThreadingHTTPServer enabled for concurrent requests")
    server.serve_forever()