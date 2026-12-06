# SesseVision Chess

A visual-first live chess broadcast and engine analysis website powered by **Stockfish 19 (WebAssembly NNUE)**, **Sesse (`analysis.sesse.net`)**, and **Lichess Live Broadcasts**.

Instead of displaying written algebraic move lists (`1. e4 e5 2. Nf3...`), SesseVision draws candidate moves, opponent replies, evaluation badges, and multi-ply variation sequences directly on the chessboard.

## Key Features
- **On-Board Engine Lines (Zero Written Move Notation)**
  - **Sesse Live Integration**: Streams live supercomputer analysis from `analysis.sesse.net/analysis.pl` (best line, refutation lines, evaluation history, hardware telemetry).
  - **Stockfish 19 WASM**: Runs locally in a Web Worker on every tournament board, historical ply, or custom variation (`MultiPV 2–5`), paired with Lichess Cloud Eval caching.
  - **Interactive Multi-Ply Board Overlay**: Shows candidate arrows, best-reply blue arrows, consensus highlights, eval pills, ghost piece previews on hover, and numbered step chains (`1 → 2 → 3 → ...`) directly on the board.
  - **Separate-Tab Line Lab (`analysis.html`)**: Click **`↗ Line Lab`** or **`↗`** on any Line Pill to play and branch over engine lines in a dedicated tab.
- **Live Tournament & Championship Tracker**
  - Tracks active FIDE Championships, major tournaments, rounds, multi-board rounds (`All Boards` mini-grid), and live player clocks via Lichess Broadcasts.

## Running Locally (Python)
```powershell
python server.py --host 127.0.0.1 --port 8765
```
Then open `http://127.0.0.1:8765` in your browser.

## Publishing to GitHub
1. Initialize Git and commit the repository:
   ```powershell
   git init
   git add .
   git commit -m "Initial SesseVision Chess release"
   git branch -M main
   ```
2. Create a GitHub repo and push:
   ```powershell
   gh repo create sessevision-chess --public --source=. --remote=origin --push
   ```
   *(Or create an empty repo on github.com, then run `git remote add origin https://github.com/<your-username>/sessevision-chess.git` and `git push -u origin main`.)*

## Hosting on Cloudflare Workers (Free Tier)
This repository includes [wrangler.jsonc](wrangler.jsonc) and [src/worker.js](src/worker.js), which serve `./static` via Cloudflare Static Assets and proxy `/api/*` at the edge.

### Option A — Automatic Git Deploy (Recommended, zero local Node needed)
1. Push your repo to GitHub.
2. Open the **Cloudflare Dashboard** → **Workers & Pages** → **Create** → **Import a repository**.
3. Select your `sessevision-chess` GitHub repository.
4. Keep the default deploy command (`npx wrangler deploy`) and click **Save and Deploy**. Every future `git push` automatically deploys to `*.workers.dev`.

### Option B — Deploy via CLI
```powershell
npm install
npx wrangler login
npx wrangler deploy
```

## Running Tests
```powershell
python -m unittest discover -s tests -v
```
