import { Chess } from '/vendor/chess.js';
import { VisualChessBoard } from './board.js';
import { getPieceGlyph } from './pieces.js';
import {
  StockfishEngine,
  fetchCloudEval,
  formatScore,
  scoreToWhitePct,
} from './engine.js';
import { normalizeFenKey } from './pgn.js';

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

function formatCompactNum(n) {
  if (!n) return '0';
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(0)}k`;
  return String(n);
}

class LineAnalysisApp {
  constructor() {
    this.state = {
      baseFen: START_FEN,
      title: 'Engine Line Analysis',
      subtitle: '',
      capturedLines: [], // Lines transferred from main broadcast tab
      activeLine: null, // Currently loaded line being stepped through
      lineStep: 0, // 0 = baseFen, 1..steps.length
      branchPlies: null, // [{ fen, from, to, color, piece }] when user plays custom moves
      branchIdx: 0,
      autoPlayTimer: null,

      chainPlies: 5,
      showFullChain: true,
      showEvalBadges: true,
      hoveredLine: null,

      stockfish: { status: 'loading', fen: null, stats: {}, lines: [] },
      cloud: null,
    };

    this._cacheDom();
    this._loadPayloadFromUrl();
    this._bindEvents();

    this.board = new VisualChessBoard(this.dom.boardContainer, {
      onUserMove: (mv) => this.handleUserBoardMove(mv),
      onArrowHover: (line) => {
        this.state.hoveredLine = line;
        this.renderBoardOverlays();
      },
      onArrowClick: (line) => this.adoptLiveLine(line),
    });

    this.sfEngine = new StockfishEngine((sfState) => {
      this.state.stockfish = sfState;
      this.renderLiveTelemetry();
      this.renderLiveLinesList();
      this.renderBoardOverlays();
      this.renderEvalBar();
    });

    this.renderCapturedLines();
    this.syncBoard();
  }

  _cacheDom() {
    const $ = (id) => document.getElementById(id);
    this.dom = {
      boardContainer: $('chessboard'),
      evalBarFill: $('eval-bar-fill'),
      evalLabelTop: $('eval-label-top'),
      evalLabelBottom: $('eval-label-bottom'),

      sourceBadge: $('analysis-source-badge'),
      title: $('analysis-title'),
      sub: $('analysis-sub'),
      btnResetBase: $('btn-reset-base'),
      branchBanner: $('branch-banner'),
      btnRejoinLine: $('btn-rejoin-line'),

      activeLineLabel: $('active-line-label'),
      lineStepStrip: $('line-step-strip'),
      btnStepFirst: $('btn-step-first'),
      btnStepPrev: $('btn-step-prev'),
      btnStepPlay: $('btn-step-play'),
      btnStepNext: $('btn-step-next'),
      btnStepEnd: $('btn-step-end'),

      capturedLinesList: $('captured-lines-list'),
      liveLinesList: $('live-lines-list'),
      sfCardStatus: $('sf-card-status'),
      sfCardMeta: $('sf-card-meta'),

      btnFlip: $('btn-flip'),
      btnSettingsToggle: $('btn-settings-toggle'),
      settingsPopover: $('settings-popover'),
      themeSelect: $('theme-select'),
      multiPvSelect: $('multipv-select'),
      depthSelect: $('depth-select'),
      chainPliesInput: $('chain-plies-input'),
      chainPliesVal: $('chain-plies-val'),
      toggleFullChain: $('toggle-full-chain'),
      toggleEvalBadges: $('toggle-eval-badges'),
    };
  }

  _loadPayloadFromUrl() {
    const params = new URLSearchParams(window.location.search);
    const id = params.get('id');
    const fenParam = params.get('fen');
    const flippedParam = params.get('flipped') === '1';

    if (id) {
      try {
        const raw = localStorage.getItem(`sessevision_analysis_${id}`);
        if (raw) {
          const payload = JSON.parse(raw);
          this.state.baseFen = payload.baseFen || fenParam || START_FEN;
          this.state.title = payload.title || 'Engine Line Analysis';
          this.state.subtitle = payload.subtitle || '';
          this.state.capturedLines = Array.isArray(payload.lines) ? payload.lines : [];
          const selected =
            this.state.capturedLines.find((l) => l.id === payload.selectedLineId) ||
            this.state.capturedLines[0] ||
            null;
          this.state.activeLine = selected;
          this.state.lineStep = selected && selected.steps?.length > 0 ? 1 : 0;
          if (payload.flipped) {
            setTimeout(() => this.board.setFlipped(true), 0);
          }
        }
      } catch {
        // Fallback to query params
      }
    } else if (fenParam) {
      this.state.baseFen = fenParam;
    }

    if (flippedParam) {
      setTimeout(() => this.board.setFlipped(true), 0);
    }

    this.dom.title.textContent = this.state.title;
    this.dom.sub.textContent =
      this.state.subtitle || 'Step through engine lines or play moves on the board to branch';
  }

  _bindEvents() {
    this.dom.btnFlip.addEventListener('click', () => {
      this.board.setFlipped(!this.board.flipped);
      this.renderEvalBar();
    });

    this.dom.btnResetBase.addEventListener('click', () => {
      this.stopAutoPlay();
      this.state.branchPlies = null;
      this.state.branchIdx = 0;
      this.state.lineStep = 0;
      this.syncBoard();
    });

    this.dom.btnRejoinLine.addEventListener('click', () => {
      this.state.branchPlies = null;
      this.state.branchIdx = 0;
      this.syncBoard();
    });

    this.dom.btnStepFirst.addEventListener('click', () => this.goToStep(0));
    this.dom.btnStepPrev.addEventListener('click', () => this.stepMove(-1));
    this.dom.btnStepNext.addEventListener('click', () => this.stepMove(1));
    this.dom.btnStepEnd.addEventListener('click', () => {
      const len = this.state.activeLine?.steps?.length || 0;
      this.goToStep(len);
    });
    this.dom.btnStepPlay.addEventListener('click', () => this.toggleAutoPlay());

    this.dom.btnSettingsToggle.addEventListener('click', (e) => {
      e.stopPropagation();
      const closed = this.dom.settingsPopover.classList.toggle('hidden');
      this.dom.btnSettingsToggle.setAttribute('aria-expanded', String(!closed));
    });
    document.addEventListener('click', (e) => {
      if (
        !this.dom.settingsPopover.classList.contains('hidden') &&
        !this.dom.settingsPopover.contains(e.target) &&
        e.target !== this.dom.btnSettingsToggle
      ) {
        this.dom.settingsPopover.classList.add('hidden');
        this.dom.btnSettingsToggle.setAttribute('aria-expanded', 'false');
      }
    });

    this.dom.themeSelect.addEventListener('change', (e) => {
      document.body.dataset.boardTheme = e.target.value;
    });
    this.dom.multiPvSelect.addEventListener('change', (e) => {
      this.sfEngine.setMultiPv(parseInt(e.target.value, 10) || 3);
    });
    this.dom.depthSelect.addEventListener('change', (e) => {
      this.sfEngine.setMaxDepth(parseInt(e.target.value, 10) || 24);
    });
    this.dom.chainPliesInput.addEventListener('input', (e) => {
      this.state.chainPlies = parseInt(e.target.value, 10) || 5;
      this.dom.chainPliesVal.textContent = String(this.state.chainPlies);
      this.renderBoardOverlays();
    });
    this.dom.toggleFullChain.addEventListener('change', (e) => {
      this.state.showFullChain = e.target.checked;
      this.renderBoardOverlays();
    });
    this.dom.toggleEvalBadges.addEventListener('change', (e) => {
      this.state.showEvalBadges = e.target.checked;
      this.renderBoardOverlays();
    });

    window.addEventListener('keydown', (e) => {
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        this.stepMove(-1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        this.stepMove(1);
      } else if (e.key === 'f' || e.key === 'F') {
        this.dom.btnFlip.click();
      }
    });
  }

  getDisplayedPosition() {
    if (this.state.branchPlies && this.state.branchPlies.length > 0) {
      return this.state.branchPlies[this.state.branchIdx];
    }
    if (this.state.activeLine && this.state.lineStep > 0) {
      const s = this.state.activeLine.steps[this.state.lineStep - 1];
      if (s) {
        return { fen: s.fenAfter, from: s.from, to: s.to };
      }
    }
    return { fen: this.state.baseFen, from: null, to: null };
  }

  syncBoard() {
    const pos = this.getDisplayedPosition();
    this.board.setPosition(pos.fen, {
      lastMove: pos.from && pos.to ? { from: pos.from, to: pos.to } : null,
    });
    this.dom.branchBanner.classList.toggle('hidden', !this.state.branchPlies);

    this.triggerEngine(pos.fen);
    this.renderStepStrip();
    this.renderCapturedLines();
    this.renderLiveLinesList();
    this.renderBoardOverlays();
    this.renderEvalBar();
  }

  async triggerEngine(fen) {
    this.sfEngine.analyze(fen);
    const fenKey = normalizeFenKey(fen);
    if (this.state.cloud?.fenKey !== fenKey) {
      const cloud = await fetchCloudEval(fen, 4);
      const curr = this.getDisplayedPosition();
      if (curr && normalizeFenKey(curr.fen) === fenKey && cloud) {
        this.state.cloud = { fenKey, ...cloud };
        this.renderLiveLinesList();
        this.renderBoardOverlays();
        this.renderEvalBar();
      }
    }
  }

  goToStep(stepIdx) {
    this.stopAutoPlay();
    this.state.branchPlies = null;
    this.state.branchIdx = 0;
    const maxStep = this.state.activeLine?.steps?.length || 0;
    this.state.lineStep = Math.max(0, Math.min(maxStep, stepIdx));
    this.syncBoard();
  }

  stepMove(delta) {
    if (this.state.branchPlies) {
      const next = this.state.branchIdx + delta;
      if (next <= 0) {
        this.state.branchPlies = null;
        this.state.branchIdx = 0;
        this.syncBoard();
        return;
      }
      if (next < this.state.branchPlies.length) {
        this.state.branchIdx = next;
        this.syncBoard();
      }
      return;
    }
    this.goToStep(this.state.lineStep + delta);
  }

  toggleAutoPlay() {
    if (this.state.autoPlayTimer) {
      this.stopAutoPlay();
      return;
    }
    if (!this.state.activeLine || !this.state.activeLine.steps?.length) return;
    if (this.state.lineStep >= this.state.activeLine.steps.length) {
      this.goToStep(0);
    }
    this.dom.btnStepPlay.textContent = '⏸ Pause';
    this.state.autoPlayTimer = setInterval(() => {
      const max = this.state.activeLine?.steps?.length || 0;
      if (this.state.lineStep >= max) {
        this.stopAutoPlay();
        return;
      }
      this.stepMove(1);
    }, 900);
  }

  stopAutoPlay() {
    if (this.state.autoPlayTimer) {
      clearInterval(this.state.autoPlayTimer);
      this.state.autoPlayTimer = null;
    }
    this.dom.btnStepPlay.textContent = '▶ Auto-Play';
  }

  handleUserBoardMove({ from, to, promotion }) {
    const pos = this.getDisplayedPosition();
    const chess = new Chess(pos.fen);
    try {
      const mv = chess.move({ from, to, promotion });
      if (!mv) return;
      this.stopAutoPlay();

      if (!this.state.branchPlies) {
        this.state.branchPlies = [{ fen: pos.fen, from: pos.from, to: pos.to }];
        this.state.branchIdx = 0;
      } else {
        this.state.branchPlies = this.state.branchPlies.slice(0, this.state.branchIdx + 1);
      }

      this.state.branchPlies.push({
        fen: chess.fen(),
        from: mv.from,
        to: mv.to,
        color: mv.color,
        piece: mv.piece,
      });
      this.state.branchIdx = this.state.branchPlies.length - 1;
      this.syncBoard();
    } catch {
      // Illegal move
    }
  }

  adoptLiveLine(line) {
    if (!line || !line.steps?.length) return;
    this.stopAutoPlay();
    const pos = this.getDisplayedPosition();
    // Make this live line from the current board state the active stepped line
    this.state.baseFen = pos.fen;
    this.state.branchPlies = null;
    this.state.branchIdx = 0;
    this.state.activeLine = line;
    this.state.lineStep = 1;
    this.syncBoard();
  }

  selectCapturedLine(line) {
    this.stopAutoPlay();
    this.state.branchPlies = null;
    this.state.branchIdx = 0;
    this.state.activeLine = line;
    this.state.lineStep = line.steps?.length > 0 ? 1 : 0;
    this.syncBoard();
  }

  getCurrentLiveLines() {
    const pos = this.getDisplayedPosition();
    if (this.state.stockfish.fen === pos.fen && this.state.stockfish.lines.length > 0) {
      return this.state.stockfish.lines;
    }
    if (this.state.cloud?.fenKey === normalizeFenKey(pos.fen) && this.state.cloud.lines.length > 0) {
      return this.state.cloud.lines;
    }
    return [];
  }

  renderBoardOverlays() {
    const pos = this.getDisplayedPosition();
    const liveLines = this.getCurrentLiveLines();

    const candidates = [];
    for (const line of liveLines.slice(0, 3)) {
      const first = line.steps[0];
      if (!first) continue;
      candidates.push({
        line,
        source: line.source,
        rank: line.rank,
        uci: first.uci,
        from: first.from,
        to: first.to,
        scoreCp: line.scoreCp,
        scoreMate: line.scoreMate,
        depth: line.depth,
        isConsensus: false,
      });
    }

    // If stepping along a captured line (not branched) and not yet at end, show remaining steps on board
    let chainLine = this.state.hoveredLine;
    if (!chainLine && !this.state.branchPlies && this.state.activeLine) {
      const remaining = this.state.activeLine.steps.slice(this.state.lineStep);
      if (remaining.length > 0) {
        chainLine = {
          ...this.state.activeLine,
          steps: remaining,
        };
        // Also ensure the next move of the captured line appears if Stockfish hasn't popped it yet
        if (candidates.length === 0) {
          const next = remaining[0];
          candidates.push({
            line: this.state.activeLine,
            source: this.state.activeLine.source,
            rank: 1,
            uci: next.uci,
            from: next.from,
            to: next.to,
            scoreCp: this.state.activeLine.scoreCp,
            scoreMate: this.state.activeLine.scoreMate,
            depth: this.state.activeLine.depth,
            isConsensus: false,
          });
        }
      }
    }
    if (!chainLine) {
      chainLine = liveLines[0] || null;
    }

    let ghostPiece = null;
    if (this.state.hoveredLine?.steps?.[0]) {
      const s0 = this.state.hoveredLine.steps[0];
      ghostPiece = { square: s0.to, color: s0.color, type: s0.promotion || s0.piece };
    }

    this.board.setOverlays({
      candidates,
      activeChain: chainLine
        ? { line: chainLine, source: chainLine.source, steps: chainLine.steps }
        : null,
      hoveredLineId: this.state.hoveredLine?.id || null,
      showFullChain: this.state.showFullChain,
      showEvalBadges: this.state.showEvalBadges,
      showLastMoveArrow: false,
      chainPlies: this.state.chainPlies,
      ghostPiece,
    });
  }

  renderEvalBar() {
    const liveLines = this.getCurrentLiveLines();
    const best = liveLines[0] || this.state.activeLine;
    const cp = best?.scoreCp ?? 0;
    const mate = best?.scoreMate ?? null;
    const whitePct = scoreToWhitePct(cp, mate);
    const label = formatScore(cp, mate);

    this.dom.evalBarFill.style.height = `${whitePct}%`;
    this.dom.evalBarFill.parentElement.classList.toggle('flipped', this.board.flipped);

    const whiteWinning = mate !== null ? mate > 0 : cp >= 0;
    this.dom.evalBarLabelBottom.textContent = whiteWinning ? label : '';
    this.dom.evalBarLabelTop.textContent = !whiteWinning ? label : '';
  }

  renderStepStrip() {
    const line = this.state.activeLine;
    const strip = this.dom.lineStepStrip;
    strip.innerHTML = '';

    if (!line || !line.steps?.length) {
      this.dom.activeLineLabel.textContent = 'Play moves on board or select a line';
      return;
    }

    const src = line.source === 'sesse' ? 'Sesse' : line.source === 'cloud' ? 'Cloud' : 'Stockfish';
    this.dom.activeLineLabel.textContent = `${src} Line ${line.rank} (${formatScore(
      line.scoreCp,
      line.scoreMate
    )} • d${line.depth}) — Step ${this.state.lineStep}/${line.steps.length}`;

    const baseBtn = document.createElement('button');
    baseBtn.type = 'button';
    baseBtn.className = `ply-chip ${this.state.lineStep === 0 && !this.state.branchPlies ? 'active' : ''}`;
    baseBtn.textContent = 'Base';
    baseBtn.addEventListener('click', () => this.goToStep(0));
    strip.appendChild(baseBtn);

    line.steps.forEach((s, idx) => {
      const stepNum = idx + 1;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `ply-chip ${
        stepNum === this.state.lineStep && !this.state.branchPlies ? 'active' : ''
      }`;
      btn.innerHTML = `<span class="ply-num">${stepNum}.</span><span class="ply-glyph side-${s.color}">${getPieceGlyph(
        s.piece,
        s.color
      )}</span>${
        s.isCheck
          ? '<span class="ply-marker is-check">+</span>'
          : s.captured
          ? '<span class="ply-marker is-cap">×</span>'
          : ''
      }`;
      btn.addEventListener('click', () => this.goToStep(stepNum));
      strip.appendChild(btn);
    });

    if (this.state.branchPlies && this.state.branchPlies.length > 1) {
      const sep = document.createElement('span');
      sep.className = 'branch-sep';
      sep.textContent = '↳ Branch:';
      strip.appendChild(sep);

      this.state.branchPlies.slice(1).forEach((bp, idx) => {
        const bBtn = document.createElement('button');
        bBtn.type = 'button';
        bBtn.className = `ply-chip ${idx + 1 === this.state.branchIdx ? 'active' : ''}`;
        bBtn.innerHTML = `<span class="ply-glyph side-${bp.color}">${getPieceGlyph(
          bp.piece || 'p',
          bp.color || 'w'
        )}</span>`;
        bBtn.addEventListener('click', () => {
          this.state.branchIdx = idx + 1;
          this.syncBoard();
        });
        strip.appendChild(bBtn);
      });
    }
  }

  renderCapturedLines() {
    const list = this.dom.capturedLinesList;
    list.innerHTML = '';
    if (this.state.capturedLines.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'telemetry-meta';
      empty.textContent = 'No pre-captured lines — use Live Lines below.';
      list.appendChild(empty);
      return;
    }

    this.state.capturedLines.forEach((line) => {
      const btn = this._makeLineCard(line, this.state.activeLine?.id === line.id, () =>
        this.selectCapturedLine(line)
      );
      list.appendChild(btn);
    });
  }

  renderLiveTelemetry() {
    const pos = this.getDisplayedPosition();
    const sf = this.state.stockfish;
    const depth = sf.fen === pos.fen ? sf.stats.depth : 0;
    const nps = sf.fen === pos.fen ? sf.stats.nps : 0;
    this.dom.sfCardStatus.textContent =
      sf.status === 'analyzing'
        ? `Analyzing d${depth}`
        : sf.status === 'done'
        ? `Depth ${depth}`
        : 'Ready';
    this.dom.sfCardMeta.textContent = `${formatCompactNum(nps)} nps`;
  }

  renderLiveLinesList() {
    const list = this.dom.liveLinesList;
    list.innerHTML = '';
    const liveLines = this.getCurrentLiveLines();
    if (liveLines.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'telemetry-meta';
      empty.textContent = 'Calculating Stockfish 19 lines...';
      list.appendChild(empty);
      return;
    }

    liveLines.forEach((line) => {
      const btn = this._makeLineCard(line, false, () => this.adoptLiveLine(line));
      btn.addEventListener('mouseenter', () => {
        this.state.hoveredLine = line;
        this.renderBoardOverlays();
      });
      btn.addEventListener('mouseleave', () => {
        this.state.hoveredLine = null;
        this.renderBoardOverlays();
      });
      list.appendChild(btn);
    });
  }

  _makeLineCard(line, isActive, onClick) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `line-pill source-${line.source} captured-card ${isActive ? 'active' : ''}`;

    const tag = document.createElement('span');
    tag.className = 'line-source-tag';
    tag.textContent =
      line.source === 'sesse' ? `S${line.rank}` : line.source === 'cloud' ? `C${line.rank}` : `SF${line.rank}`;

    const ev = document.createElement('span');
    ev.className = 'line-eval';
    ev.textContent = formatScore(line.scoreCp, line.scoreMate);

    const seq = document.createElement('span');
    seq.className = 'line-visual-seq';
    line.steps.slice(0, 8).forEach((s) => {
      const g = document.createElement('span');
      g.className = `seq-glyph side-${s.color}`;
      g.textContent = getPieceGlyph(s.piece, s.color);
      seq.appendChild(g);
    });

    const d = document.createElement('span');
    d.className = 'line-depth';
    d.textContent = `d${line.depth}`;

    btn.append(tag, ev, seq, d);
    btn.addEventListener('click', onClick);
    return btn;
  }
}

window.addEventListener('DOMContentLoaded', () => {
  window.__lineLab = new LineAnalysisApp();
});
