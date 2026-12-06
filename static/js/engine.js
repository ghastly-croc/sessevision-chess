import { normalizeFenKey, sanListToSteps, uciListToSteps } from './pgn.js';

/**
 * Format centipawn / mate score (already normalized to White's perspective)
 * into a compact visual eval label like "+0.4", "-1.8", "#3", "-#2".
 */
export function formatScore(scoreCp, scoreMate) {
  if (scoreMate !== null && scoreMate !== undefined) {
    return scoreMate > 0 ? `#${scoreMate}` : `-#${Math.abs(scoreMate)}`;
  }
  if (scoreCp === null || scoreCp === undefined) return '0.0';
  const pawns = scoreCp / 100;
  if (Math.abs(pawns) < 0.05) return '0.0';
  const sign = pawns > 0 ? '+' : '';
  return Math.abs(pawns) >= 10 ? `${sign}${pawns.toFixed(0)}` : `${sign}${pawns.toFixed(1)}`;
}

/**
 * Convert White-perspective score to eval bar percentage (White share 4..96%).
 */
export function scoreToWhitePct(scoreCp, scoreMate) {
  if (scoreMate !== null && scoreMate !== undefined) {
    return scoreMate > 0 ? 97 : 3;
  }
  const cp = scoreCp ?? 0;
  // Lichess-style smooth sigmoid: 50 + 50 * (2 / (1 + exp(-0.00368208 * cp)) - 1)
  const winChance = 2 / (1 + Math.exp(-0.00368208 * cp)) - 1;
  const pct = 50 + 50 * winChance;
  return Math.max(4, Math.min(96, pct));
}

/**
 * Local Stockfish 19 WASM Web Worker Engine Manager.
 */
export class StockfishEngine {
  constructor(onUpdate) {
    this.onUpdate = onUpdate;
    this.worker = null;
    this.ready = false;
    this.multiPv = 4;
    this.maxDepth = 24;
    this.running = false;
    this.currentFen = null;
    this.pendingFen = null;
    this.lines = new Map();
    this.stats = { depth: 0, seldepth: 0, nodes: 0, nps: 0 };
    this.status = 'loading';
    this._init();
  }

  _init() {
    try {
      this.worker = new Worker('/vendor/stockfish-19-lite-single.js');
      this.worker.onmessage = (event) => this._handleMessage(String(event.data || ''));
      this.worker.onerror = (err) => {
        console.error('Stockfish worker error:', err);
        this.status = 'error';
        this._emit();
      };
      this.worker.postMessage('uci');
      this.worker.postMessage('setoption name Hash value 32');
      this.worker.postMessage(`setoption name MultiPV value ${this.multiPv}`);
      this.worker.postMessage('setoption name UCI_ShowWDL value true');
      this.worker.postMessage('isready');
    } catch (err) {
      console.error('Failed to spawn Stockfish worker:', err);
      this.status = 'error';
      this._emit();
    }
  }

  setMultiPv(count) {
    const clamped = Math.max(1, Math.min(5, count));
    if (clamped === this.multiPv) return;
    this.multiPv = clamped;
    if (this.worker && this.ready) {
      this.worker.postMessage('stop');
      this.worker.postMessage(`setoption name MultiPV value ${this.multiPv}`);
      if (this.currentFen) {
        this.analyze(this.currentFen, { force: true });
      }
    }
  }

  setMaxDepth(depth) {
    this.maxDepth = depth;
    if (this.currentFen) {
      this.analyze(this.currentFen, { force: true });
    }
  }

  stop() {
    if (this.worker && this.ready) {
      this.worker.postMessage('stop');
    }
    this.running = false;
  }

  analyze(fen, { force = false } = {}) {
    if (!fen) return;
    if (!force && this.currentFen === fen && this.running) return;
    this.currentFen = fen;
    this.lines.clear();
    this.stats = { depth: 0, seldepth: 0, nodes: 0, nps: 0 };

    if (!this.ready) {
      this.pendingFen = fen;
      this.status = 'loading';
      this._emit();
      return;
    }

    this.worker.postMessage('stop');
    this.worker.postMessage(`position fen ${fen}`);
    const goCmd = this.maxDepth >= 99 ? 'go infinite' : `go depth ${this.maxDepth}`;
    this.worker.postMessage(goCmd);
    this.running = true;
    this.status = 'analyzing';
    this._emit();
  }

  _handleMessage(line) {
    if (line === 'readyok') {
      this.ready = true;
      this.status = 'ready';
      if (this.pendingFen) {
        const fen = this.pendingFen;
        this.pendingFen = null;
        this.analyze(fen, { force: true });
      } else {
        this._emit();
      }
      return;
    }

    if (line.startsWith('bestmove')) {
      this.running = false;
      this.status = 'done';
      this._emit();
      return;
    }

    if (!line.startsWith('info ') || !line.includes(' pv ')) return;

    const parsed = this._parseInfoLine(line);
    if (!parsed || !this.currentFen) return;

    // Ignore stale info from an earlier position search by validating first move legality
    const steps = uciListToSteps(this.currentFen, parsed.pvUci, 16);
    if (steps.length === 0) return;

    this.stats.depth = Math.max(this.stats.depth, parsed.depth);
    this.stats.seldepth = Math.max(this.stats.seldepth, parsed.seldepth);
    if (parsed.nodes) this.stats.nodes = parsed.nodes;
    if (parsed.nps) this.stats.nps = parsed.nps;

    // Normalize score from side-to-move to White's perspective
    const turn = this.currentFen.split(' ')[1] || 'w';
    const flip = turn === 'b' ? -1 : 1;
    const scoreCp = parsed.scoreCp !== null ? parsed.scoreCp * flip : null;
    const scoreMate = parsed.scoreMate !== null ? parsed.scoreMate * flip : null;

    this.lines.set(parsed.multipv, {
      id: `sf-${parsed.multipv}`,
      source: 'stockfish',
      rank: parsed.multipv,
      depth: parsed.depth,
      seldepth: parsed.seldepth,
      scoreCp,
      scoreMate,
      wdl: parsed.wdl,
      nodes: parsed.nodes,
      nps: parsed.nps,
      steps,
    });

    this._emit();
  }

  _parseInfoLine(line) {
    const tokens = line.trim().split(/\s+/);
    let depth = 0;
    let seldepth = 0;
    let multipv = 1;
    let scoreCp = null;
    let scoreMate = null;
    let nodes = 0;
    let nps = 0;
    let wdl = null;
    let pvUci = [];

    for (let i = 1; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (tok === 'depth' && tokens[i + 1]) {
        depth = parseInt(tokens[++i], 10) || 0;
      } else if (tok === 'seldepth' && tokens[i + 1]) {
        seldepth = parseInt(tokens[++i], 10) || 0;
      } else if (tok === 'multipv' && tokens[i + 1]) {
        multipv = parseInt(tokens[++i], 10) || 1;
      } else if (tok === 'nodes' && tokens[i + 1]) {
        nodes = parseInt(tokens[++i], 10) || 0;
      } else if (tok === 'nps' && tokens[i + 1]) {
        nps = parseInt(tokens[++i], 10) || 0;
      } else if (tok === 'wdl' && tokens[i + 3]) {
        wdl = [
          parseInt(tokens[++i], 10) || 0,
          parseInt(tokens[++i], 10) || 0,
          parseInt(tokens[++i], 10) || 0,
        ];
      } else if (tok === 'score' && tokens[i + 2]) {
        const kind = tokens[i + 1];
        const val = parseInt(tokens[i + 2], 10);
        if (kind === 'cp' && !Number.isNaN(val)) scoreCp = val;
        if (kind === 'mate' && !Number.isNaN(val)) scoreMate = val;
        i += 2;
      } else if (tok === 'lowerbound' || tok === 'upperbound') {
        // Ignore bound-only aspiration lines if exact isn't present? Keep if first, skip noisy intermediate bounds
      } else if (tok === 'pv') {
        pvUci = tokens.slice(i + 1);
        break;
      }
    }

    if (pvUci.length === 0) return null;
    return { depth, seldepth, multipv, scoreCp, scoreMate, nodes, nps, wdl, pvUci };
  }

  _emit() {
    const sorted = Array.from(this.lines.values()).sort((a, b) => a.rank - b.rank);
    this.onUpdate({
      status: this.status,
      fen: this.currentFen,
      stats: { ...this.stats },
      lines: sorted,
    });
  }
}

/**
 * Convert Sesse /api/sesse payload into normalized visual lines for the current board.
 */
export function parseSesseLines(sesseData) {
  if (!sesseData || !sesseData.online || !sesseData.position?.fen) {
    return {
      online: false,
      fen: '',
      fenKey: '',
      depth: 0,
      seldepth: 0,
      nodes: 0,
      nps: 0,
      tbhits: 0,
      engine: null,
      scoreCp: null,
      scoreMate: null,
      scoreHistory: {},
      position: null,
      lines: [],
    };
  }

  const fen = sesseData.position.fen;
  const lines = [];

  const decodeScore = (sc) => {
    if (!Array.isArray(sc) || sc.length < 2) return { cp: null, mate: null };
    if (sc[0] === 'mate') return { cp: null, mate: parseInt(sc[1], 10) };
    return { cp: parseInt(sc[1], 10), mate: null };
  };

  const mainScore = decodeScore(sesseData.score);
  const mainSteps = sanListToSteps(fen, sesseData.pv || [], 18);
  const mainFirstUci = mainSteps[0]?.uci || null;

  if (mainSteps.length > 0) {
    lines.push({
      id: 'sesse-1',
      source: 'sesse',
      rank: 1,
      depth: sesseData.depth || 0,
      seldepth: sesseData.seldepth || 0,
      scoreCp: mainScore.cp,
      scoreMate: mainScore.mate,
      nodes: sesseData.nodes || 0,
      nps: sesseData.nps || 0,
      steps: mainSteps,
      isMainPv: true,
    });
  }

  // Add top refutation/alternative lines (excluding the main PV's first move)
  let altRank = 2;
  for (const ref of sesseData.refutationLines || []) {
    if (altRank > 4) break;
    const steps = sanListToSteps(fen, ref.pv || [ref.move], 14);
    if (steps.length === 0) continue;
    if (mainFirstUci && steps[0].uci === mainFirstUci) continue;
    const sc = decodeScore(ref.score);
    lines.push({
      id: `sesse-${altRank}`,
      source: 'sesse',
      rank: altRank,
      depth: ref.depth || 0,
      seldepth: 0,
      scoreCp: sc.cp,
      scoreMate: sc.mate,
      nodes: 0,
      nps: 0,
      steps,
      isMainPv: false,
    });
    altRank += 1;
  }

  return {
    online: true,
    fen,
    fenKey: normalizeFenKey(fen),
    depth: sesseData.depth || 0,
    seldepth: sesseData.seldepth || 0,
    nodes: sesseData.nodes || 0,
    nps: sesseData.nps || 0,
    tbhits: sesseData.tbhits || 0,
    tablebase: sesseData.tablebase,
    engine: sesseData.engine,
    scoreCp: mainScore.cp,
    scoreMate: mainScore.mate,
    scoreHistory: sesseData.scoreHistory || {},
    position: sesseData.position,
    lines,
  };
}

/**
 * Fetch Lichess Cloud Eval and normalize into visual lines.
 */
export async function fetchCloudEval(fen, multiPv = 4) {
  try {
    const url = `/api/cloud-eval?fen=${encodeURIComponent(fen)}&multiPv=${multiPv}`;
    const res = await fetch(url);
    if (!res.ok) return null;
    const data = await res.json();
    if (!data.ok || !Array.isArray(data.pvs) || data.pvs.length === 0) return null;

    const lines = [];
    data.pvs.forEach((pv, idx) => {
      const uciMoves = (pv.moves || '').trim().split(/\s+/).filter(Boolean);
      const steps = uciListToSteps(fen, uciMoves, 14);
      if (steps.length === 0) return;
      lines.push({
        id: `cloud-${idx + 1}`,
        source: 'cloud',
        rank: idx + 1,
        depth: data.depth || 0,
        seldepth: 0,
        scoreCp: pv.cp !== undefined ? pv.cp : null,
        scoreMate: pv.mate !== undefined ? pv.mate : null,
        nodes: (data.knodes || 0) * 1000,
        nps: 0,
        steps,
      });
    });

    return {
      depth: data.depth || 0,
      knodes: data.knodes || 0,
      lines,
    };
  } catch {
    return null;
  }
}
