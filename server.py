"""
SesseVision Chess Backend Server
Serves static assets (including Stockfish 19 WASM and chess.js) and proxies
live tournament broadcasts (Lichess Broadcasts API), Lichess Cloud Eval, and
Sesse live supercomputer analysis (analysis.sesse.net/analysis.pl) with
thread-safe TTL caching.
"""

from __future__ import annotations

import argparse
import http.server
import json
import mimetypes
import os
import socketserver
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"

USER_AGENT = "SesseVisionChess/1.0 (https://lichess.org)"

# Ensure proper MIME types on Windows (especially .wasm and .mjs/.js)
mimetypes.add_type("application/wasm", ".wasm")
mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("text/css", ".css")
mimetypes.add_type("image/svg+xml", ".svg")


class TTLCache:
    """Thread-safe in-memory TTL cache with stale-on-error fallback."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._store: dict[str, tuple[float, Any]] = {}

    def get(self, key: str, ttl: float) -> tuple[bool, Any]:
        now = time.monotonic()
        with self._lock:
            entry = self._store.get(key)
            if entry is None:
                return False, None
            ts, value = entry
            if now - ts <= ttl:
                return True, value
            return False, value  # stale value still returned for error fallback

    def set(self, key: str, value: Any) -> None:
        with self._lock:
            self._store[key] = (time.monotonic(), value)


CACHE = TTLCache()


def fetch_remote(
    url: str,
    *,
    accept: str = "application/json",
    timeout: float = 8.0,
) -> tuple[int, str]:
    """Fetch remote URL over HTTPS with consistent headers."""
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": USER_AGENT,
            "Accept": accept,
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8", errors="replace")
        return resp.status, raw


def cached_fetch_json(
    cache_key: str,
    url: str,
    ttl: float,
    *,
    timeout: float = 8.0,
) -> tuple[bool, Any, str | None]:
    """Fetch JSON from remote URL with TTL caching and stale fallback."""
    fresh, cached_val = CACHE.get(cache_key, ttl)
    if fresh:
        return True, cached_val, None
    try:
        _, raw = fetch_remote(url, accept="application/json, text/json", timeout=timeout)
        parsed = json.loads(raw)
        CACHE.set(cache_key, parsed)
        return True, parsed, None
    except urllib.error.HTTPError as exc:
        if exc.code == 404:
            return False, None, "not_found"
        if cached_val is not None:
            return True, cached_val, f"stale_http_{exc.code}"
        return False, None, f"http_{exc.code}"
    except Exception as exc:
        if cached_val is not None:
            return True, cached_val, f"stale_{type(exc).__name__}"
        return False, None, str(exc)


def cached_fetch_text(
    cache_key: str,
    url: str,
    ttl: float,
    *,
    timeout: float = 8.0,
) -> tuple[bool, str, str | None]:
    """Fetch plain text (e.g. PGN) from remote URL with TTL caching."""
    fresh, cached_val = CACHE.get(cache_key, ttl)
    if fresh:
        return True, cached_val, None
    try:
        _, raw = fetch_remote(url, accept="application/x-chess-pgn, text/plain", timeout=timeout)
        CACHE.set(cache_key, raw)
        return True, raw, None
    except urllib.error.HTTPError as exc:
        if cached_val is not None:
            return True, cached_val, f"stale_http_{exc.code}"
        return False, "", f"http_{exc.code}"
    except Exception as exc:
        if cached_val is not None:
            return True, cached_val, f"stale_{type(exc).__name__}"
        return False, "", str(exc)


def normalize_sesse_payload(raw_data: dict[str, Any]) -> dict[str, Any]:
    """Normalize analysis.sesse.net/analysis.pl payload for frontend consumption."""
    pos = raw_data.get("position") or {}
    ref_lines_raw = raw_data.get("refutation_lines") or {}

    def score_to_cp(score: Any) -> int:
        if not isinstance(score, list) or len(score) < 2:
            return 0
        kind, val = score[0], score[1]
        if kind == "mate":
            return (100000 - abs(int(val))) if int(val) > 0 else (-100000 + abs(int(val)))
        return int(val)

    # Sort refutation lines best-first for White/Black depending on side to move
    fen = pos.get("fen", "")
    turn = fen.split(" ")[1] if len(fen.split(" ")) > 1 else "w"
    reverse_sort = turn == "w"

    ref_list = []
    for move_san, info in ref_lines_raw.items():
        if not isinstance(info, dict):
            continue
        ref_list.append(
            {
                "move": info.get("move", move_san),
                "depth": int(info.get("depth") or 0),
                "score": info.get("score"),
                "sortKey": score_to_cp(info.get("score")),
                "pv": info.get("pv") or [],
            }
        )
    ref_list.sort(key=lambda x: x["sortKey"], reverse=reverse_sort)

    return {
        "online": bool(fen),
        "fetchedAt": int(time.time() * 1000),
        "depth": int(raw_data.get("depth") or 0),
        "seldepth": int(raw_data.get("seldepth") or 0),
        "nodes": int(raw_data.get("nodes") or 0),
        "nps": int(raw_data.get("nps") or 0),
        "tbhits": int(raw_data.get("tbhits") or 0),
        "tablebase": raw_data.get("tablebase"),
        "score": raw_data.get("score"),
        "pv": raw_data.get("pv") or [],
        "refutationLines": ref_list,
        "scoreHistory": raw_data.get("score_history") or {},
        "engine": raw_data.get("engine") or {},
        "moveSource": raw_data.get("move_source"),
        "moveSourceUrl": raw_data.get("move_source_url"),
        "position": {
            "fen": fen,
            "history": pos.get("history") or [],
            "lastMove": pos.get("last_move"),
            "lastMoveUci": pos.get("last_move_uci"),
            "playerW": pos.get("player_w"),
            "playerB": pos.get("player_b"),
            "whiteClock": pos.get("white_clock"),
            "blackClock": pos.get("black_clock"),
            "whiteClockTarget": pos.get("white_clock_target"),
            "blackClockTarget": pos.get("black_clock_target"),
        },
    }


def normalize_tournaments(raw_data: dict[str, Any]) -> dict[str, Any]:
    """Normalize Lichess /api/broadcast/top payload."""
    def extract_items(section: Any, status_label: str) -> list[dict[str, Any]]:
        if isinstance(section, list):
            items = section
        elif isinstance(section, dict):
            items = section.get("results") or []
        else:
            items = []

        out = []
        for entry in items:
            tour = entry.get("tour") or {}
            rd = entry.get("round") or {}
            info = tour.get("info") or {}
            out.append(
                {
                    "status": status_label,
                    "tourId": tour.get("id"),
                    "name": tour.get("name"),
                    "slug": tour.get("slug"),
                    "tier": tour.get("tier") or 0,
                    "url": tour.get("url"),
                    "image": tour.get("image"),
                    "dates": tour.get("dates") or [],
                    "location": info.get("location"),
                    "format": info.get("format"),
                    "tc": info.get("tc"),
                    "fideTC": info.get("fideTC"),
                    "playersSummary": info.get("players"),
                    "round": {
                        "id": rd.get("id"),
                        "name": rd.get("name"),
                        "slug": rd.get("slug"),
                        "ongoing": bool(rd.get("ongoing")),
                        "finished": bool(rd.get("finished")),
                        "startsAt": rd.get("startsAt"),
                        "url": rd.get("url"),
                    },
                }
            )
        return out

    active = extract_items(raw_data.get("active"), "active")
    upcoming = extract_items(raw_data.get("upcoming"), "upcoming")
    past = extract_items(raw_data.get("past"), "past")

    # Sort active: ongoing first, then tier desc
    active.sort(
        key=lambda item: (
            1 if item["round"]["ongoing"] else 0,
            item["tier"],
        ),
        reverse=True,
    )

    return {
        "fetchedAt": int(time.time() * 1000),
        "active": active,
        "upcoming": upcoming,
        "past": past,
    }


class ChessHandler(http.server.SimpleHTTPRequestHandler):
    """HTTP handler serving static frontend files and live API endpoints."""

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, directory=str(STATIC_DIR), **kwargs)

    def log_message(self, format: str, *args: Any) -> None:
        # Keep logs concise and clean
        pass

    def _send_json(self, status: int, payload: Any, max_age: int = 0) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", f"max-age={max_age}" if max_age > 0 else "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == "/api/health":
            self._send_json(200, {"status": "ok", "time": int(time.time() * 1000)})
            return

        if path == "/api/sesse":
            ok, data, err = cached_fetch_json(
                "sesse_live",
                "https://analysis.sesse.net/analysis.pl",
                ttl=2.0,
                timeout=6.0,
            )
            if ok and isinstance(data, dict):
                payload = normalize_sesse_payload(data)
                if err:
                    payload["warning"] = err
                self._send_json(200, payload)
            else:
                self._send_json(
                    200,
                    {
                        "online": False,
                        "fetchedAt": int(time.time() * 1000),
                        "error": err or "unavailable",
                        "pv": [],
                        "refutationLines": [],
                    },
                )
            return

        if path == "/api/tournaments":
            ok, data, err = cached_fetch_json(
                "lichess_broadcast_top",
                "https://lichess.org/api/broadcast/top",
                ttl=15.0,
                timeout=8.0,
            )
            if ok and isinstance(data, dict):
                payload = normalize_tournaments(data)
                if err:
                    payload["warning"] = err
                self._send_json(200, payload)
            else:
                self._send_json(
                    502,
                    {"error": err or "Failed to fetch live broadcasts", "active": [], "upcoming": [], "past": []},
                )
            return

        if path.startswith("/api/tournament/"):
            tour_id = path[len("/api/tournament/"):].strip("/")
            if not tour_id or "/" in tour_id:
                self._send_json(400, {"error": "Invalid tournament ID"})
                return
            ok, data, err = cached_fetch_json(
                f"tour_{tour_id}",
                f"https://lichess.org/api/broadcast/{urllib.parse.quote(tour_id)}",
                ttl=15.0,
                timeout=8.0,
            )
            if ok and isinstance(data, dict):
                self._send_json(200, data)
            else:
                self._send_json(404 if err == "not_found" else 502, {"error": err or "Tournament unavailable"})
            return

        if path.startswith("/api/round/"):
            round_id = path[len("/api/round/"):].strip("/")
            if not round_id or "/" in round_id:
                self._send_json(400, {"error": "Invalid round ID"})
                return

            # Fetch both JSON metadata (clocks, live FEN, status) and PGN (move history + clk tags)
            ok_json, round_data, err_json = cached_fetch_json(
                f"round_json_{round_id}",
                f"https://lichess.org/api/broadcast/-/-/{urllib.parse.quote(round_id)}",
                ttl=3.0,
                timeout=8.0,
            )
            ok_pgn, pgn_text, err_pgn = cached_fetch_text(
                f"round_pgn_{round_id}",
                f"https://lichess.org/api/broadcast/round/{urllib.parse.quote(round_id)}.pgn",
                ttl=3.0,
                timeout=8.0,
            )
            if ok_json and isinstance(round_data, dict):
                round_data["pgn"] = pgn_text if ok_pgn else ""
                if err_json or err_pgn:
                    round_data["warning"] = err_json or err_pgn
                self._send_json(200, round_data)
            else:
                self._send_json(404 if err_json == "not_found" else 502, {"error": err_json or "Round unavailable"})
            return

        if path == "/api/cloud-eval":
            qs = urllib.parse.parse_qs(parsed.query)
            fen = (qs.get("fen") or [""])[0].strip()
            multi_pv = (qs.get("multiPv") or ["3"])[0].strip()
            if not fen:
                self._send_json(400, {"error": "Missing fen query parameter"})
                return
            try:
                mpv = max(1, min(5, int(multi_pv)))
            except ValueError:
                mpv = 3
            remote_url = (
                f"https://lichess.org/api/cloud-eval?fen={urllib.parse.quote(fen, safe='')}&multiPv={mpv}"
            )
            ok, data, err = cached_fetch_json(
                f"cloud_{fen}_{mpv}",
                remote_url,
                ttl=60.0,
                timeout=6.0,
            )
            if ok and isinstance(data, dict):
                self._send_json(200, {"ok": True, **data})
            else:
                self._send_json(200, {"ok": False, "fen": fen, "pvs": [], "reason": err or "not_cached"})
            return

        # Serve static files; SPA fallback to index.html for unknown non-file routes
        if path == "/" or path == "":
            self.path = "/index.html"
        else:
            candidate = (STATIC_DIR / path.lstrip("/")).resolve()
            if not str(candidate).startswith(str(STATIC_DIR.resolve())) or not candidate.is_file():
                if "." not in Path(path).name:
                    self.path = "/index.html"
        super().do_GET()


class ThreadingHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main() -> None:
    parser = argparse.ArgumentParser(description="SesseVision Chess Server")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host")
    parser.add_argument("--port", type=int, default=8765, help="Bind port")
    args = parser.parse_args()

    server = ThreadingHTTPServer((args.host, args.port), ChessHandler)
    print(f"SesseVision Chess server listening on http://{args.host}:{args.port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
