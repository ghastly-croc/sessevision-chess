import json
import sys
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import server


class TestNormalizationAndCache(unittest.TestCase):
    def test_ttl_cache_fresh_and_stale(self):
        cache = server.TTLCache()
        cache.set("k1", {"val": 42})
        fresh, val = cache.get("k1", ttl=5.0)
        self.assertTrue(fresh)
        self.assertEqual(val, {"val": 42})

        time.sleep(0.05)
        fresh2, stale_val = cache.get("k1", ttl=0.01)
        self.assertFalse(fresh2)
        self.assertEqual(stale_val, {"val": 42})

    def test_normalize_sesse_payload_sorts_by_side_to_move(self):
        raw = {
            "depth": "64",
            "seldepth": 90,
            "nodes": "123456",
            "nps": "987654",
            "tbhits": 55,
            "score": ["cp", 35],
            "pv": ["e4", "e5"],
            "position": {
                "fen": "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
                "history": [],
                "player_w": "Gukesh D",
                "player_b": "Sindarov",
            },
            "refutation_lines": {
                "a3": {"depth": "18", "move": "a3", "score": ["cp", -10], "pv": ["a3"]},
                "e4": {"depth": "19", "move": "e4", "score": ["cp", 35], "pv": ["e4", "e5"]},
                "d4": {"depth": "19", "move": "d4", "score": ["cp", 30], "pv": ["d4", "d5"]},
            },
        }
        out = server.normalize_sesse_payload(raw)
        self.assertTrue(out["online"])
        self.assertEqual(out["depth"], 64)
        self.assertEqual([r["move"] for r in out["refutationLines"]], ["e4", "d4", "a3"])

        # For Black to move, lower (more negative) cp score is better for Black and sorts first
        raw["position"]["fen"] = "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1"
        out_b = server.normalize_sesse_payload(raw)
        self.assertEqual([r["move"] for r in out_b["refutationLines"]], ["a3", "d4", "e4"])

    def test_normalize_tournaments_sorting(self):
        raw = {
            "active": [
                {"tour": {"id": "t1", "name": "Club Open", "tier": 2}, "round": {"id": "r1", "ongoing": False}},
                {"tour": {"id": "t2", "name": "World Championship", "tier": 5}, "round": {"id": "r2", "ongoing": True}},
                {"tour": {"id": "t3", "name": "Super Rapid", "tier": 5}, "round": {"id": "r3", "ongoing": False}},
            ],
            "upcoming": [],
            "past": [],
        }
        out = server.normalize_tournaments(raw)
        self.assertEqual([t["tourId"] for t in out["active"]], ["t2", "t3", "t1"])


class TestHttpServer(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.httpd = server.ThreadingHTTPServer(("127.0.0.1", 0), server.ChessHandler)
        cls.port = cls.httpd.server_address[1]
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    def _get(self, path):
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(f"http://127.0.0.1:{self.port}{path}", timeout=5) as resp:
            return resp.status, resp.headers.get("Content-Type"), resp.read()

    def test_health_and_static_assets(self):
        st, ct, body = self._get("/api/health")
        self.assertEqual(st, 200)
        self.assertIn("application/json", ct)
        self.assertEqual(json.loads(body.decode("utf-8"))["status"], "ok")

        st_html, ct_html, html_body = self._get("/")
        self.assertEqual(st_html, 200)
        self.assertIn("SesseVision", html_body.decode("utf-8"))

        st_wasm, ct_wasm, wasm_body = self._get("/vendor/stockfish-19-lite-single.wasm")
        self.assertEqual(st_wasm, 200)
        self.assertIn("wasm", ct_wasm.lower())
        self.assertGreater(len(wasm_body), 1_000_000)

        st_chess, _, chess_body = self._get("/vendor/chess.js")
        self.assertEqual(st_chess, 200)
        self.assertIn("class Chess", chess_body.decode("utf-8"))

    def test_cloud_eval_missing_fen_returns_400(self):
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            self._get("/api/cloud-eval")
        self.assertEqual(ctx.exception.code, 400)

    def test_normalize_sesse_offline_payload(self):
        out = server.normalize_sesse_payload({})
        self.assertFalse(out["online"])
        self.assertEqual(out["pv"], [])
        self.assertEqual(out["refutationLines"], [])

    def test_static_css_and_js_served(self):
        st_css, _, css_body = self._get("/css/styles.css")
        self.assertEqual(st_css, 200)
        self.assertIn("1020px", css_body.decode("utf-8"))

        st_app, _, app_body = self._get("/js/app.js")
        self.assertEqual(st_app, 200)
        self.assertIn("jumpToSesseMatch", app_body.decode("utf-8"))

        st_svg, ct_svg, svg_body = self._get("/pieces/cburnett/wQ.svg")
        self.assertEqual(st_svg, 200)
        self.assertIn("svg", ct_svg.lower())
        self.assertIn("<svg", svg_body.decode("utf-8"))

        st_ana, _, ana_body = self._get("/analysis.html")
        self.assertEqual(st_ana, 200)
        self.assertIn("Line Lab", ana_body.decode("utf-8"))

        st_ana_js, _, ana_js_body = self._get("/js/analysis.js")
        self.assertEqual(st_ana_js, 200)
        self.assertIn("LineAnalysisApp", ana_js_body.decode("utf-8"))

    def test_cloudflare_deploy_configs_valid(self):
        root = Path(__file__).resolve().parent.parent
        wrangler = json.loads((root / "wrangler.jsonc").read_text(encoding="utf-8"))
        self.assertEqual(wrangler["main"], "src/worker.js")
        self.assertEqual(wrangler["assets"]["directory"], "./static")
        self.assertIn("/api/*", wrangler["assets"]["run_worker_first"])
        self.assertTrue(wrangler["observability"]["enabled"])
        self.assertTrue(wrangler["observability"]["traces"]["enabled"])

        pkg = json.loads((root / "package.json").read_text(encoding="utf-8"))
        self.assertIn("wrangler", pkg["devDependencies"])
        self.assertTrue((root / "src" / "worker.js").is_file())
        self.assertTrue((root / ".gitignore").is_file())


if __name__ == "__main__":
    unittest.main()
