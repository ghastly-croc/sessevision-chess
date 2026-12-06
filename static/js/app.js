import { Chess } from '/vendor/chess.js';
import { VisualChessBoard } from './board.js';
import { getPieceGlyph, getPieceUrl } from './pieces.js';
import {
  StockfishEngine,
  fetchCloudEval,
  formatScore,
  parseSesseLines,
  scoreToWhitePct,
} from './engine.js';
import { normalizeFenKey, parseSingleGamePgn } from './pgn.js';
import {
  fetchRoundState,
  fetchTournamentDetail,
  fetchTournaments,
  formatClock,
} from './tournaments.js';

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

function formatCompactNum(n) {
  if (!n) return '0';
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(0)}k`;
  return String(n);
}

class SesseVisionApp {
  constructor() {
    this.state = {
      tournaments: { active: [], upcoming: [], past: [] },
      selectedTourId: null,
      selectedTourDetail: null,
      selectedRoundId: null,
      roundGames: [],
      selectedGameIdx: 0,
      plies: [{ ply: 0, fen: START_FEN, from: null, to: null }],
      viewPly: 0,
      followLive: true,

      // Custom exploration ("what-if" moves made on board)
      sandboxPlies: null, // null when following game; array of { fen, from, to, color, piece } when exploring
      sandboxIdx: 0,

      // On-board engine line preview (stepping through PV1/PV2/etc.)
      previewLine: null, // line object
      previewStep: 0, // 0 = not stepping; 1..steps.length
      previewTimer: null,
      gameAutoPlayTimer: null,

      // Engine settings & data
      engineMode: 'both', // 'both' | 'sesse' | 'stockfish'
      chainPlies: 5,
      showFullChain: false,
      showEvalBadges: true,
      showLastMoveArrow: false,
      selectedLineId: null,
      hoveredLine: null,
      boardTheme: 'classic',

      sesse: parseSesseLines(null),
      stockfish: { status: 'loading', fen: null, stats: {}, lines: [] },
      cloud: null, // { fenKey, depth, knodes, lines }
      evalHistoryByFen: new Map(), // fenKey -> { cp, mate }
      tourFilter: '',
      showAllBoardsModal: false,
    };

    this._cacheDom();
    this._bindEvents();

    this.board = new VisualChessBoard(this.dom.boardContainer, {
      onUserMove: (mv) => this.handleUserBoardMove(mv),
      onArrowHover: (line) => this.handleArrowHover(line),
      onArrowClick: (line) => this.handleArrowClick(line),
    });

    this.sfEngine = new StockfishEngine((sfState) => {
      this.state.stockfish = sfState;
      const top = sfState.lines?.[0];
      if (top && sfState.fen) {
        this.state.evalHistoryByFen.set(normalizeFenKey(sfState.fen), {
          cp: top.scoreCp,
          mate: top.scoreMate,
        });
      }
      this.renderEnginePanel();
      this.renderBoardOverlays();
      this.renderEvalBar();
      this.renderEvalChart();
    });

    this.boot();
  }

  _cacheDom() {
    const $ = (id) => document.getElementById(id);
    this.dom = {
      boardContainer: $('chessboard'),
      evalBarFill: $('eval-bar-fill'),
      evalBarLabelTop: $('eval-label-top'),
      evalBarLabelBottom: $('eval-label-bottom'),

      playerTopName: $('player-top-name'),
      playerTopTitle: $('player-top-title'),
      playerTopRating: $('player-top-rating'),
      playerTopFed: $('player-top-fed'),
      playerTopClock: $('player-top-clock'),
      playerTopTurn: $('player-top-turn'),

      playerBottomName: $('player-bottom-name'),
      playerBottomTitle: $('player-bottom-title'),
      playerBottomRating: $('player-bottom-rating'),
      playerBottomFed: $('player-bottom-fed'),
      playerBottomClock: $('player-bottom-clock'),
      playerBottomTurn: $('player-bottom-turn'),

      sesseSpotlight: $('sesse-spotlight'),
      tournamentList: $('tournament-list'),
      tournamentSearch: $('tournament-search'),
      roundSelect: $('round-select'),
      gameSelect: $('game-select'),
      btnAllBoards: $('btn-all-boards'),
      matchHeaderTitle: $('match-header-title'),
      matchHeaderSub: $('match-header-sub'),
      liveBadge: $('live-badge'),

      engineModeBtns: document.querySelectorAll('[data-engine-mode]'),
      btnSettingsToggle: $('btn-settings-toggle'),
      settingsPopover: $('settings-popover'),
      chainPliesInput: $('chain-plies-input'),
      chainPliesVal: $('chain-plies-val'),
      toggleFullChain: $('toggle-full-chain'),
      toggleEvalBadges: $('toggle-eval-badges'),
      toggleLastMove: $('toggle-last-move'),
      multiPvSelect: $('multipv-select'),
      depthSelect: $('depth-select'),
      themeSelect: $('theme-select'),

      linePillsRow: $('line-pills-row'),
      linePreviewBar: $('line-preview-bar'),
      linePreviewDots: $('line-preview-dots'),
      linePreviewStatus: $('line-preview-status'),
      btnPreviewPrev: $('btn-preview-prev'),
      btnPreviewNext: $('btn-preview-next'),
      btnPreviewPlay: $('btn-preview-play'),
      btnPreviewPopout: $('btn-preview-popout'),
      btnPreviewExit: $('btn-preview-exit'),
      btnOpenAnalysisTab: $('btn-open-analysis-tab'),

      sandboxBanner: $('sandbox-banner'),
      btnSandboxExit: $('btn-sandbox-exit'),

      sesseCardStatus: $('sesse-card-status'),
      sesseCardMeta: $('sesse-card-meta'),
      sesseCardHardware: $('sesse-card-hardware'),
      btnJumpSesse: $('btn-jump-sesse'),

      sfCardStatus: $('sf-card-status'),
      sfCardMeta: $('sf-card-meta'),

      evalChartSvg: $('eval-chart-svg'),
      visualPlyStrip: $('visual-ply-strip'),

      btnFirst: $('btn-first'),
      btnPrev: $('btn-prev'),
      btnPlayGame: $('btn-play-game'),
      btnNext: $('btn-next'),
      btnLive: $('btn-live'),
      btnFlip: $('btn-flip'),
      btnOpenImport: $('btn-open-import'),

      importModal: $('import-modal'),
      importTextarea: $('import-textarea'),
      btnImportApply: $('btn-import-apply'),
      btnImportClose: $('btn-import-close'),
      btnResetStart: $('btn-reset-start'),

      allBoardsModal: $('all-boards-modal'),
      allBoardsGrid: $('all-boards-grid'),
      btnAllBoardsClose: $('btn-all-boards-close'),
    };
  }

  _bindEvents() {
    this.dom.tournamentSearch.addEventListener('input', (e) => {
      this.state.tourFilter = e.target.value.trim().toLowerCase();
      this.renderTournamentList();
    });

    this.dom.roundSelect.addEventListener('change', (e) => {
      this.selectRound(e.target.value);
    });

    this.dom.gameSelect.addEventListener('change', (e) => {
      this.selectGame(parseInt(e.target.value, 10) || 0);
    });

    this.dom.engineModeBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        this.state.engineMode = btn.dataset.engineMode;
        this.dom.engineModeBtns.forEach((b) =>
          b.classList.toggle('active', b === btn)
        );
        this.state.selectedLineId = null;
        this.renderEnginePanel();
        this.renderBoardOverlays();
      });
    });

    this.dom.btnSettingsToggle.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = this.dom.settingsPopover.classList.toggle('hidden');
      this.dom.btnSettingsToggle.setAttribute('aria-expanded', String(!open));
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

    this.dom.chainPliesInput.addEventListener('input', (e) => {
      this.state.chainPlies = parseInt(e.target.value, 10) || 5;
      this.dom.chainPliesVal.textContent = `${this.state.chainPlies}`;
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

    this.dom.toggleLastMove.addEventListener('change', (e) => {
      this.state.showLastMoveArrow = e.target.checked;
      this.renderBoardOverlays();
    });

    this.dom.multiPvSelect.addEventListener('change', (e) => {
      this.sfEngine.setMultiPv(parseInt(e.target.value, 10) || 4);
    });

    this.dom.depthSelect.addEventListener('change', (e) => {
      this.sfEngine.setMaxDepth(parseInt(e.target.value, 10) || 24);
    });

    this.dom.themeSelect.addEventListener('change', (e) => {
      document.body.dataset.boardTheme = e.target.value;
    });

    // Line preview controls
    this.dom.btnPreviewPrev.addEventListener('click', () => this.stepPreview(-1));
    this.dom.btnPreviewNext.addEventListener('click', () => this.stepPreview(1));
    this.dom.btnPreviewPlay.addEventListener('click', () => this.togglePreviewAutoPlay());
    this.dom.btnPreviewPopout.addEventListener('click', () =>
      this.openLineInNewTab(this.state.previewLine)
    );
    this.dom.btnPreviewExit.addEventListener('click', () => this.exitPreview());
    this.dom.btnOpenAnalysisTab.addEventListener('click', () =>
      this.openLineInNewTab(null)
    );

    // Sandbox exit
    this.dom.btnSandboxExit.addEventListener('click', () => this.exitSandbox());

    // Jump to Sesse live board
    this.dom.btnJumpSesse.addEventListener('click', () => this.jumpToSesseMatch());

    // Game navigation
    this.dom.btnFirst.addEventListener('click', () => this.goToPly(0));
    this.dom.btnPrev.addEventListener('click', () => this.stepGamePly(-1));
    this.dom.btnNext.addEventListener('click', () => this.stepGamePly(1));
    this.dom.btnLive.addEventListener('click', () => this.goLive());
    this.dom.btnPlayGame.addEventListener('click', () => this.toggleGameAutoPlay());
    this.dom.btnFlip.addEventListener('click', () => {
      this.board.setFlipped(!this.board.flipped);
      this.renderPlayers();
      this.renderEvalBar();
    });

    // Import modal
    this.dom.btnOpenImport.addEventListener('click', () => {
      this.dom.importModal.classList.remove('hidden');
    });
    this.dom.btnImportClose.addEventListener('click', () => {
      this.dom.importModal.classList.add('hidden');
    });
    this.dom.btnImportApply.addEventListener('click', () => this.applyImportedPosition());
    this.dom.btnResetStart.addEventListener('click', () => {
      this.loadCustomFen(START_FEN);
      this.dom.importModal.classList.add('hidden');
    });

    // All boards modal
    this.dom.btnAllBoards.addEventListener('click', () => {
      this.renderAllBoardsGrid();
      this.dom.allBoardsModal.classList.remove('hidden');
    });
    this.dom.btnAllBoardsClose.addEventListener('click', () => {
      this.dom.allBoardsModal.classList.add('hidden');
    });

    // Keyboard shortcuts
    window.addEventListener('keydown', (e) => {
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        if (this.state.previewLine && this.state.previewStep > 0) this.stepPreview(-1);
        else this.stepGamePly(-1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        if (this.state.previewLine && this.state.previewStep > 0) this.stepPreview(1);
        else this.stepGamePly(1);
      } else if (e.key === 'Escape') {
        if (this.state.previewStep > 0) this.exitPreview();
        else if (this.state.sandboxPlies) this.exitSandbox();
        this.dom.importModal.classList.add('hidden');
        this.dom.allBoardsModal.classList.add('hidden');
      } else if (e.key === 'f' || e.key === 'F') {
        this.dom.btnFlip.click();
      }
    });
  }

  async boot() {
    // Poll Sesse + Tournaments in parallel right away
    await Promise.all([this.pollSesse(), this.refreshTournaments()]);

    // Auto-select top live tournament (prefer matching Sesse or tier 5 ongoing)
    const active = this.state.tournaments.active || [];
    if (active.length > 0) {
      let chosen = active[0];
      if (this.state.sesse.online && this.state.sesse.position?.playerW) {
        const wLast = this.state.sesse.position.playerW.split(/[\s,]+/)[0].toLowerCase();
        const match = active.find(
          (t) =>
            (t.playersSummary || '').toLowerCase().includes(wLast) ||
            (t.name || '').toLowerCase().includes('world chess championship')
        );
        if (match) chosen = match;
      }
      await this.selectTournament(chosen.tourId, chosen.round?.id);
    } else if (this.state.sesse.online) {
      this.jumpToSesseMatch();
    } else {
      this.loadCustomFen(START_FEN);
    }

    // Periodic live polling
    setInterval(() => this.pollSesse(), 2500);
    setInterval(() => this.pollCurrentRound(), 4000);
    setInterval(() => this.refreshTournaments(), 30000);
    setInterval(() => this.tickClocks(), 1000);
  }

  async pollSesse() {
    try {
      const res = await fetch('/api/sesse');
      if (!res.ok) return;
      const data = await res.json();
      const parsed = parseSesseLines(data);
      this.state.sesse = parsed;

      // Record Sesse score_history if present
      if (parsed.online && parsed.position?.history) {
        // Store main score for current Sesse FEN
        if (parsed.fenKey) {
          this.state.evalHistoryByFen.set(parsed.fenKey, {
            cp: parsed.scoreCp,
            mate: parsed.scoreMate,
          });
        }
      }

      this.renderSesseSpotlight();
      this.renderEnginePanel();
      this.renderBoardOverlays();
      this.renderEvalBar();
      this.renderEvalChart();
    } catch {
      // Non-fatal
    }
  }

  async refreshTournaments() {
    try {
      const data = await fetchTournaments();
      this.state.tournaments = data;
      this.renderTournamentList();
    } catch (err) {
      console.warn('Tournament fetch warning:', err);
    }
  }

  async selectTournament(tourId, preferredRoundId = null) {
    if (!tourId) return;
    this.state.selectedTourId = tourId;
    this.renderTournamentList();

    try {
      const detail = await fetchTournamentDetail(tourId);
      this.state.selectedTourDetail = detail;
      const rounds = detail.rounds || [];
      this.dom.roundSelect.innerHTML = '';
      rounds.forEach((r) => {
        const opt = document.createElement('option');
        opt.value = r.id;
        opt.textContent = `${r.name}${r.ongoing ? ' ● LIVE' : r.finished ? ' ✓' : ''}`;
        this.dom.roundSelect.appendChild(opt);
      });

      const ongoingRound = rounds.find((r) => r.ongoing);
      const chosenRoundId =
        preferredRoundId ||
        ongoingRound?.id ||
        detail.defaultRoundId ||
        rounds[rounds.length - 1]?.id;

      if (chosenRoundId) {
        this.dom.roundSelect.value = chosenRoundId;
        await this.selectRound(chosenRoundId);
      }
    } catch (err) {
      console.error('Failed to load tournament:', err);
    }
  }

  async selectRound(roundId) {
    if (!roundId) return;
    this.state.selectedRoundId = roundId;
    try {
      const roundState = await fetchRoundState(roundId);
      this.applyRoundState(roundState, { resetGameIdx: true });
    } catch (err) {
      console.error('Failed to load round:', err);
    }
  }

  async pollCurrentRound() {
    if (!this.state.selectedRoundId) return;
    try {
      const roundState = await fetchRoundState(this.state.selectedRoundId);
      this.applyRoundState(roundState, { resetGameIdx: false });
    } catch {
      // Non-fatal
    }
  }

  applyRoundState(roundState, { resetGameIdx }) {
    this.state.roundGames = roundState.games || [];
    const games = this.state.roundGames;

    this.dom.gameSelect.innerHTML = '';
    games.forEach((g, idx) => {
      const opt = document.createElement('option');
      opt.value = String(idx);
      const p0 = g.players?.[0]?.name || 'White';
      const p1 = g.players?.[1]?.name || 'Black';
      opt.textContent = `Board ${idx + 1}: ${p0} vs ${p1} (${g.status})`;
      this.dom.gameSelect.appendChild(opt);
    });

    this.dom.btnAllBoards.textContent = `All Boards (${games.length})`;
    this.dom.btnAllBoards.disabled = games.length <= 1;

    const tourName = roundState.tour?.name || this.state.selectedTourDetail?.tour?.name || 'Live Broadcast';
    const roundName = roundState.round?.name || '';
    this.dom.matchHeaderTitle.textContent = tourName;
    this.dom.matchHeaderSub.textContent = `${roundName}${roundState.tour?.info?.location ? ' • ' + roundState.tour.info.location : ''}`;
    this.dom.liveBadge.classList.toggle('is-live', Boolean(roundState.round?.ongoing));
    this.dom.liveBadge.textContent = roundState.round?.ongoing ? 'LIVE' : 'BROADCAST';

    if (resetGameIdx || this.state.selectedGameIdx >= games.length) {
      this.state.selectedGameIdx = 0;
    }
    this.dom.gameSelect.value = String(this.state.selectedGameIdx);
    this.loadSelectedGame({ preserveViewPly: !resetGameIdx });
  }

  selectGame(idx) {
    this.state.selectedGameIdx = idx;
    this.state.followLive = true;
    this.dom.gameSelect.value = String(idx);
    this.loadSelectedGame({ preserveViewPly: false });
  }

  loadSelectedGame({ preserveViewPly = false } = {}) {
    const game = this.state.roundGames[this.state.selectedGameIdx];
    if (!game) return;

    let plies = game.plies;
    if (!plies || plies.length === 0) {
      plies = [{ ply: 0, fen: game.fen, from: null, to: null }];
    }

    const prevLen = this.state.plies.length;
    this.state.plies = plies;

    if (!preserveViewPly || this.state.followLive) {
      this.state.viewPly = plies.length - 1;
    } else if (this.state.viewPly >= plies.length) {
      this.state.viewPly = plies.length - 1;
    }

    // Do not interrupt user if actively exploring sandbox variation unless new move & following live
    if (!this.state.sandboxPlies && this.state.previewStep === 0) {
      if (!preserveViewPly || plies.length !== prevLen) {
        this.syncBoardToCurrentState();
      } else {
        this.renderPlayers();
      }
    } else {
      this.renderPlayers();
      this.renderVisualPlyStrip();
    }
  }

  async jumpToSesseMatch() {
    const s = this.state.sesse;
    if (!s.online || !s.position?.fen) return;

    // 1. Check current round's games first
    const sesseKey = s.fenKey;
    const idx = this.state.roundGames.findIndex(
      (g) => normalizeFenKey(g.fen) === sesseKey
    );
    if (idx >= 0) {
      this.exitPreview();
      this.exitSandbox();
      this.selectGame(idx);
      return;
    }

    // 2. Check active Lichess tournaments to restore full tournament/round context
    const wLast = (s.position.playerW || '').split(/[\s,]+/)[0].toLowerCase();
    const bLast = (s.position.playerB || '').split(/[\s,]+/)[0].toLowerCase();
    const matchingTour = (this.state.tournaments.active || []).find((t) => {
      const summary = (t.playersSummary || '').toLowerCase();
      const name = (t.name || '').toLowerCase();
      if (wLast && bLast && summary.includes(wLast) && summary.includes(bLast)) return true;
      if (wLast && summary.includes(wLast)) return true;
      return name.includes('world chess championship') && t.round?.ongoing;
    });
    if (matchingTour && matchingTour.tourId !== this.state.selectedTourId) {
      this.exitPreview();
      this.exitSandbox();
      await this.selectTournament(matchingTour.tourId, matchingTour.round?.id);
      if (this.state.roundGames.some((g) => normalizeFenKey(g.fen) === sesseKey)) {
        const matchedIdx = this.state.roundGames.findIndex(
          (g) => normalizeFenKey(g.fen) === sesseKey
        );
        this.selectGame(matchedIdx);
        return;
      }
    }

    // Otherwise reconstruct game plies directly from Sesse position.history!
    const chess = new Chess();
    const plies = [{ ply: 0, fen: chess.fen(), from: null, to: null }];
    for (const san of s.position.history || []) {
      try {
        const mv = chess.move(san, { strict: false });
        if (!mv) break;
        plies.push({
          ply: plies.length,
          fen: chess.fen(),
          from: mv.from,
          to: mv.to,
          color: mv.color,
          piece: mv.piece,
          captured: mv.captured || null,
          isCheck: chess.inCheck(),
        });
      } catch {
        break;
      }
    }

    this.state.roundGames = [
      {
        id: 'sesse-live',
        name: `${s.position.playerW || 'White'} - ${s.position.playerB || 'Black'}`,
        fen: s.position.fen,
        status: '*',
        players: [
          {
            name: s.position.playerW || 'White',
            title: 'GM',
            clockSec: parseFloat(s.position.whiteClock) || null,
          },
          {
            name: s.position.playerB || 'Black',
            title: 'GM',
            clockSec: parseFloat(s.position.blackClock) || null,
          },
        ],
        plies,
      },
    ];
    this.state.selectedGameIdx = 0;
    this.state.plies = plies;
    this.state.viewPly = plies.length - 1;
    this.state.followLive = true;
    this.state.sandboxPlies = null;
    this.state.previewLine = null;
    this.state.previewStep = 0;
    this.dom.matchHeaderTitle.textContent = 'Sesse Live Featured Match';
    this.dom.matchHeaderSub.textContent = s.moveSource ? `Feed: ${s.moveSource}` : 'analysis.sesse.net';
    this.dom.liveBadge.classList.add('is-live');
    this.dom.liveBadge.textContent = 'SESSE LIVE';
    this.syncBoardToCurrentState();
  }

  getActiveBasePosition() {
    if (this.state.sandboxPlies && this.state.sandboxPlies.length > 0) {
      return this.state.sandboxPlies[this.state.sandboxIdx];
    }
    return this.state.plies[this.state.viewPly] || this.state.plies[0];
  }

  getDisplayedPosition() {
    if (this.state.previewLine && this.state.previewStep > 0) {
      const step = this.state.previewLine.steps[this.state.previewStep - 1];
      if (step) {
        return {
          fen: step.fenAfter,
          from: step.from,
          to: step.to,
        };
      }
    }
    return this.getActiveBasePosition();
  }

  syncBoardToCurrentState() {
    const pos = this.getDisplayedPosition();
    if (!pos?.fen) return;

    this.board.setPosition(pos.fen, {
      lastMove: pos.from && pos.to ? { from: pos.from, to: pos.to } : null,
    });

    this.dom.sandboxBanner.classList.toggle('hidden', !this.state.sandboxPlies);

    // Run Stockfish 19 & Cloud Eval on the active base position (or preview position)
    this.triggerEngineAnalysis(pos.fen);

    this.renderPlayers();
    this.renderVisualPlyStrip();
    this.renderPreviewBar();
    this.renderEnginePanel();
    this.renderBoardOverlays();
    this.renderEvalBar();
    this.renderEvalChart();
  }

  async triggerEngineAnalysis(fen) {
    this.sfEngine.analyze(fen);
    const fenKey = normalizeFenKey(fen);
    if (this.state.cloud?.fenKey !== fenKey) {
      const cloud = await fetchCloudEval(fen, 4);
      // Verify position hasn't changed while fetching
      const curr = this.getDisplayedPosition();
      if (curr && normalizeFenKey(curr.fen) === fenKey && cloud) {
        this.state.cloud = { fenKey, ...cloud };
        if (cloud.lines?.[0]) {
          this.state.evalHistoryByFen.set(fenKey, {
            cp: cloud.lines[0].scoreCp,
            mate: cloud.lines[0].scoreMate,
          });
        }
        this.renderEnginePanel();
        this.renderBoardOverlays();
        this.renderEvalBar();
      }
    }
  }

  doesSesseMatchPosition(fen) {
    return (
      this.state.sesse.online &&
      this.state.sesse.fenKey &&
      normalizeFenKey(fen) === this.state.sesse.fenKey
    );
  }

  getVisibleLinesForBoard() {
    const pos = this.getDisplayedPosition();
    const fen = pos?.fen || START_FEN;
    const sesseMatches = this.doesSesseMatchPosition(fen);

    const sesseLines = sesseMatches ? this.state.sesse.lines : [];
    let sfLines = [];
    if (this.state.stockfish.fen === fen && this.state.stockfish.lines.length > 0) {
      sfLines = this.state.stockfish.lines;
    } else if (
      this.state.cloud?.fenKey === normalizeFenKey(fen) &&
      this.state.cloud.lines.length > 0
    ) {
      sfLines = this.state.cloud.lines;
    }

    if (this.state.engineMode === 'sesse') {
      return {
        sesseMatches,
        sesseLines,
        sfLines: sesseMatches ? [] : sfLines, // Helpful fallback when Sesse isn't on this board
        usingFallback: !sesseMatches,
      };
    }
    if (this.state.engineMode === 'stockfish') {
      return {
        sesseMatches,
        sesseLines: [],
        sfLines,
        usingFallback: false,
      };
    }
    return {
      sesseMatches,
      sesseLines,
      sfLines,
      usingFallback: false,
    };
  }

  renderBoardOverlays() {
    const { sesseLines, sfLines } = this.getVisibleLinesForBoard();
    const allLines = [...sesseLines, ...sfLines];

    // Identify consensus between Sesse rank-1 and Stockfish rank-1
    const sesseTopUci = sesseLines[0]?.steps[0]?.uci;
    const sfTopUci = sfLines[0]?.steps[0]?.uci;
    const isTopConsensus = Boolean(sesseTopUci && sfTopUci && sesseTopUci === sfTopUci);

    // Deduplicate candidate moves on the board and cap at 3 crisp arrows
    const candidates = [];
    const seenMoves = new Set();
    for (const line of allLines) {
      const first = line.steps[0];
      if (!first) continue;
      const moveKey = `${first.from}-${first.to}`;
      if (seenMoves.has(moveKey)) continue;
      seenMoves.add(moveKey);
      candidates.push({
        line,
        source: line.source,
        rank: candidates.length + 1,
        uci: first.uci,
        from: first.from,
        to: first.to,
        scoreCp: line.scoreCp,
        scoreMate: line.scoreMate,
        depth: line.depth,
        isConsensus: isTopConsensus && candidates.length === 0,
      });
      if (candidates.length >= 3) break;
    }

    // Ensure hovered line (if from a 4th pill) is still included when hovered
    if (this.state.hoveredLine?.steps[0]) {
      const h = this.state.hoveredLine;
      const f0 = h.steps[0];
      if (!candidates.some((c) => c.line.id === h.id)) {
        candidates.push({
          line: h,
          source: h.source,
          rank: h.rank,
          uci: f0.uci,
          from: f0.from,
          to: f0.to,
          scoreCp: h.scoreCp,
          scoreMate: h.scoreMate,
          depth: h.depth,
          isConsensus: false,
        });
      }
    }

    // Determine which multi-ply line chain to draw on the board
    let chainLine = this.state.hoveredLine;
    if (!chainLine && this.state.selectedLineId) {
      chainLine = allLines.find((l) => l.id === this.state.selectedLineId) || null;
    }
    if (!chainLine) {
      chainLine = sesseLines[0] || sfLines[0] || null;
    }

    // Ghost piece when hovering a line
    let ghostPiece = null;
    if (this.state.hoveredLine && this.state.hoveredLine.steps[0]) {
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
      showLastMoveArrow: this.state.showLastMoveArrow,
      chainPlies: this.state.chainPlies,
      ghostPiece,
    });
  }

  handleArrowHover(line) {
    this.state.hoveredLine = line;
    this.renderBoardOverlays();
  }

  handleArrowClick(line) {
    if (!line || !line.steps || line.steps.length === 0) return;
    this.state.selectedLineId = line.id;
    this.state.previewLine = line;
    this.state.previewStep = 1; // Immediately advance 1 move on the board along clicked arrow!
    this.syncBoardToCurrentState();
  }

  handleUserBoardMove({ from, to, promotion }) {
    // If currently in line preview, exit preview first and branch from displayed position
    const basePos = this.getDisplayedPosition();
    const chess = new Chess(basePos.fen);
    try {
      const mv = chess.move({ from, to, promotion });
      if (!mv) return;
      this.stopPreviewAutoPlay();
      this.state.previewLine = null;
      this.state.previewStep = 0;
      this.state.followLive = false;

      if (!this.state.sandboxPlies) {
        this.state.sandboxPlies = [
          { fen: basePos.fen, from: basePos.from, to: basePos.to },
        ];
        this.state.sandboxIdx = 0;
      } else {
        this.state.sandboxPlies = this.state.sandboxPlies.slice(0, this.state.sandboxIdx + 1);
      }

      this.state.sandboxPlies.push({
        fen: chess.fen(),
        from: mv.from,
        to: mv.to,
        color: mv.color,
        piece: mv.piece,
      });
      this.state.sandboxIdx = this.state.sandboxPlies.length - 1;
      this.syncBoardToCurrentState();
    } catch {
      // Illegal move
    }
  }

  exitSandbox() {
    this.state.sandboxPlies = null;
    this.state.sandboxIdx = 0;
    this.state.selectedLineId = null;
    this.syncBoardToCurrentState();
  }

  stepPreview(delta) {
    if (!this.state.previewLine) return;
    const maxStep = this.state.previewLine.steps.length;
    const next = this.state.previewStep + delta;
    if (next <= 0) {
      this.exitPreview();
      return;
    }
    this.state.previewStep = Math.min(maxStep, next);
    this.syncBoardToCurrentState();
  }

  togglePreviewAutoPlay() {
    if (this.state.previewTimer) {
      this.stopPreviewAutoPlay();
      return;
    }
    if (!this.state.previewLine) {
      const { sesseLines, sfLines } = this.getVisibleLinesForBoard();
      const top = sesseLines[0] || sfLines[0];
      if (!top) return;
      this.state.previewLine = top;
      this.state.previewStep = 1;
      this.syncBoardToCurrentState();
    }
    this.dom.btnPreviewPlay.textContent = '⏸ Pause';
    this.state.previewTimer = setInterval(() => {
      if (!this.state.previewLine || this.state.previewStep >= this.state.previewLine.steps.length) {
        this.stopPreviewAutoPlay();
        return;
      }
      this.stepPreview(1);
    }, 900);
  }

  stopPreviewAutoPlay() {
    if (this.state.previewTimer) {
      clearInterval(this.state.previewTimer);
      this.state.previewTimer = null;
    }
    this.dom.btnPreviewPlay.textContent = '▶ Play Line';
  }

  exitPreview() {
    this.stopPreviewAutoPlay();
    this.state.previewLine = null;
    this.state.previewStep = 0;
    this.syncBoardToCurrentState();
  }

  goToPly(plyIdx) {
    this.stopPreviewAutoPlay();
    this.stopGameAutoPlay();
    this.state.previewLine = null;
    this.state.previewStep = 0;
    this.state.sandboxPlies = null;
    const clamped = Math.max(0, Math.min(this.state.plies.length - 1, plyIdx));
    this.state.viewPly = clamped;
    this.state.followLive = clamped === this.state.plies.length - 1;
    this.syncBoardToCurrentState();
  }

  stepGamePly(delta) {
    if (this.state.sandboxPlies) {
      const next = this.state.sandboxIdx + delta;
      if (next >= 0 && next < this.state.sandboxPlies.length) {
        this.state.sandboxIdx = next;
        this.syncBoardToCurrentState();
      }
      return;
    }
    this.goToPly(this.state.viewPly + delta);
  }

  goLive() {
    this.exitPreview();
    this.exitSandbox();
    this.state.followLive = true;
    this.goToPly(this.state.plies.length - 1);
  }

  toggleGameAutoPlay() {
    if (this.state.gameAutoPlayTimer) {
      this.stopGameAutoPlay();
      return;
    }
    if (this.state.viewPly >= this.state.plies.length - 1) {
      this.goToPly(0);
    }
    this.dom.btnPlayGame.textContent = '⏸';
    this.state.gameAutoPlayTimer = setInterval(() => {
      if (this.state.viewPly >= this.state.plies.length - 1) {
        this.stopGameAutoPlay();
        return;
      }
      this.goToPly(this.state.viewPly + 1);
    }, 850);
  }

  stopGameAutoPlay() {
    if (this.state.gameAutoPlayTimer) {
      clearInterval(this.state.gameAutoPlayTimer);
      this.state.gameAutoPlayTimer = null;
    }
    this.dom.btnPlayGame.textContent = '▶';
  }

  applyImportedPosition() {
    const raw = this.dom.importTextarea.value.trim();
    if (!raw) return;
    // Try FEN first
    if (raw.split('/').length === 8 && !raw.includes('\n')) {
      try {
        new Chess(raw);
        this.loadCustomFen(raw);
        this.dom.importModal.classList.add('hidden');
        return;
      } catch {
        // Fall through to PGN
      }
    }
    const parsed = parseSingleGamePgn(raw);
    if (parsed && parsed.plies.length > 0) {
      this.state.roundGames = [
        {
          id: 'custom-pgn',
          name: `${parsed.headers.White || 'White'} vs ${parsed.headers.Black || 'Black'}`,
          fen: parsed.currentFen,
          status: parsed.headers.Result || '*',
          players: [
            { name: parsed.headers.White || 'White', rating: parsed.headers.WhiteElo || '' },
            { name: parsed.headers.Black || 'Black', rating: parsed.headers.BlackElo || '' },
          ],
          plies: parsed.plies,
        },
      ];
      this.state.selectedGameIdx = 0;
      this.state.plies = parsed.plies;
      this.state.viewPly = parsed.plies.length - 1;
      this.state.followLive = false;
      this.state.sandboxPlies = null;
      this.state.previewLine = null;
      this.state.previewStep = 0;
      this.dom.matchHeaderTitle.textContent = parsed.headers.Event || 'Custom Analysis';
      this.dom.matchHeaderSub.textContent = parsed.headers.Site || 'Imported Position';
      this.dom.liveBadge.classList.remove('is-live');
      this.dom.liveBadge.textContent = 'ANALYSIS';
      this.syncBoardToCurrentState();
      this.dom.importModal.classList.add('hidden');
    }
  }

  loadCustomFen(fen) {
    this.state.plies = [{ ply: 0, fen, from: null, to: null }];
    this.state.viewPly = 0;
    this.state.sandboxPlies = null;
    this.state.previewLine = null;
    this.state.previewStep = 0;
    this.state.followLive = false;
    this.state.roundGames = [
      {
        id: 'custom-fen',
        name: 'Custom Board',
        fen,
        status: '*',
        players: [{ name: 'White' }, { name: 'Black' }],
        plies: this.state.plies,
      },
    ];
    this.state.selectedGameIdx = 0;
    this.dom.matchHeaderTitle.textContent = 'Custom Board Analysis';
    this.dom.matchHeaderSub.textContent = 'Drag or click pieces to explore lines';
    this.dom.liveBadge.classList.remove('is-live');
    this.dom.liveBadge.textContent = 'BOARD';
    this.syncBoardToCurrentState();
  }

  tickClocks() {
    const game = this.state.roundGames[this.state.selectedGameIdx];
    if (!game || game.status !== '*') return;
    const lastPly = game.plies?.[game.plies.length - 1];
    const turn = (game.fen.split(' ')[1] || 'w');
    const isTopWhite = this.board.flipped;

    // Live decrement active player's clock visually if viewing live ply
    const p0 = game.players?.[0];
    const p1 = game.players?.[1];
    if (turn === 'w' && typeof p0?.clockSec === 'number' && p0.clockSec > 0) {
      p0.clockSec = Math.max(0, p0.clockSec - 1);
    } else if (turn === 'b' && typeof p1?.clockSec === 'number' && p1.clockSec > 0) {
      p1.clockSec = Math.max(0, p1.clockSec - 1);
    }

    if (this.state.followLive && !this.state.sandboxPlies) {
      const topPlayer = isTopWhite ? p0 : p1;
      const bottomPlayer = isTopWhite ? p1 : p0;
      this.dom.playerTopClock.textContent = formatClock(topPlayer?.clockSec);
      this.dom.playerBottomClock.textContent = formatClock(bottomPlayer?.clockSec);
    }
  }

  renderPlayers() {
    const game = this.state.roundGames[this.state.selectedGameIdx];
    const pWhite = game?.players?.[0] || { name: 'White' };
    const pBlack = game?.players?.[1] || { name: 'Black' };
    const topIsWhite = this.board.flipped;
    const topP = topIsWhite ? pWhite : pBlack;
    const botP = topIsWhite ? pBlack : pWhite;

    const displayed = this.getDisplayedPosition();
    const turn = (displayed?.fen?.split(' ')[1] || 'w');
    const topActive = (topIsWhite && turn === 'w') || (!topIsWhite && turn === 'b');
    const botActive = !topActive;

    const fillBar = (prefix, player, isActive, plyClockFallback) => {
      this.dom[`${prefix}Name`].textContent = player.name || 'Player';
      this.dom[`${prefix}Title`].textContent = player.title || '';
      this.dom[`${prefix}Title`].classList.toggle('hidden', !player.title);
      this.dom[`${prefix}Rating`].textContent = player.rating ? String(player.rating) : '';
      this.dom[`${prefix}Fed`].textContent = player.fed || '';
      const clk = this.state.followLive ? player.clockSec : plyClockFallback ?? player.clockSec;
      this.dom[`${prefix}Clock`].textContent = formatClock(clk);
      this.dom[`${prefix}Turn`].classList.toggle('active', isActive);
    };

    const ply = this.state.plies[this.state.viewPly];
    fillBar('playerTop', topP, topActive, topIsWhite ? ply?.whiteClock : ply?.blackClock);
    fillBar('playerBottom', botP, botActive, topIsWhite ? ply?.blackClock : ply?.whiteClock);
  }

  renderEvalBar() {
    const { sesseLines, sfLines } = this.getVisibleLinesForBoard();
    const best = sesseLines[0] || sfLines[0];
    const cp = best?.scoreCp ?? 0;
    const mate = best?.scoreMate ?? null;
    const whitePct = scoreToWhitePct(cp, mate);
    const label = formatScore(cp, mate);

    // If board is NOT flipped, White is at bottom -> whitePct grows from bottom
    // If flipped, White is at top -> we invert bar visually via class
    this.dom.evalBarFill.style.height = `${whitePct}%`;
    this.dom.evalBarFill.parentElement.classList.toggle('flipped', this.board.flipped);

    const whiteWinning = mate !== null ? mate > 0 : cp >= 0;
    this.dom.evalBarLabelBottom.textContent = whiteWinning ? label : '';
    this.dom.evalBarLabelTop.textContent = !whiteWinning ? label : '';
  }

  renderEnginePanel() {
    const pos = this.getDisplayedPosition();
    const fen = pos?.fen || START_FEN;
    const { sesseMatches, sesseLines, sfLines, usingFallback } = this.getVisibleLinesForBoard();

    // Update Sesse Telemetry Card
    const s = this.state.sesse;
    if (s.online) {
      this.dom.sesseCardStatus.textContent = sesseMatches
        ? `LIVE • Matches Board (d${s.depth}/${s.seldepth})`
        : `LIVE • ${s.position?.playerW || 'Match'} vs ${s.position?.playerB || ''}`;
      this.dom.sesseCardStatus.className = `status-pill ${sesseMatches ? 'pill-live' : 'pill-warn'}`;
      this.dom.sesseCardMeta.textContent = `Depth ${s.depth} • ${formatCompactNum(s.nodes)} nodes • ${formatCompactNum(s.nps)} nps • TB ${formatCompactNum(s.tbhits)}`;
      this.dom.sesseCardHardware.textContent = s.engine?.details || s.engine?.name || 'analysis.sesse.net';
      this.dom.btnJumpSesse.classList.toggle('hidden', sesseMatches);
    } else {
      this.dom.sesseCardStatus.textContent = 'STANDBY (Off-Broadcast)';
      this.dom.sesseCardStatus.className = 'status-pill pill-muted';
      this.dom.sesseCardMeta.textContent = 'analysis.sesse.net is idle or between rounds';
      this.dom.sesseCardHardware.textContent = 'Stockfish 19 + Cloud Eval active on board';
      this.dom.btnJumpSesse.classList.add('hidden');
    }

    // Update Stockfish Telemetry Card
    const sf = this.state.stockfish;
    const cloudHit = this.state.cloud?.fenKey === normalizeFenKey(fen);
    const sfDepth = sf.fen === fen ? sf.stats.depth : 0;
    const sfNps = sf.fen === fen ? sf.stats.nps : 0;
    this.dom.sfCardStatus.textContent =
      sf.status === 'analyzing'
        ? `ANALYZING • d${sfDepth}`
        : sf.status === 'done'
        ? `DEPTH ${sfDepth} COMPLETE`
        : sf.status === 'loading'
        ? 'STARTING WASM...'
        : 'READY';
    this.dom.sfCardMeta.textContent = `${formatCompactNum(sfNps)} nps${
      cloudHit ? ` • Cloud d${this.state.cloud.depth}` : ''
    }`;

    // Render Visual Line Pills (up to 4 clean pills, NO written move notation!)
    const pillLines =
      sesseLines.length > 0 && sfLines.length > 0
        ? [...sesseLines.slice(0, 2), ...sfLines.slice(0, 2)]
        : [...sesseLines, ...sfLines].slice(0, 4);
    this.dom.linePillsRow.innerHTML = '';

    if (usingFallback && sfLines.length > 0) {
      const note = document.createElement('span');
      note.className = 'fallback-chip';
      note.textContent = 'Stockfish 19';
      this.dom.linePillsRow.appendChild(note);
    }

    if (pillLines.length === 0) {
      const empty = document.createElement('span');
      empty.className = 'empty-lines-hint';
      empty.textContent = 'Analyzing position...';
      this.dom.linePillsRow.appendChild(empty);
      return;
    }

    const activeChainId =
      this.state.selectedLineId || pillLines[0]?.id;

    pillLines.forEach((line) => {
      const pill = document.createElement('button');
      pill.type = 'button';
      pill.className = `line-pill source-${line.source} ${
        line.id === activeChainId ? 'active' : ''
      }`;

      const badge = document.createElement('span');
      badge.className = 'line-source-tag';
      badge.textContent =
        line.source === 'sesse'
          ? `S${line.rank}`
          : line.source === 'cloud'
          ? `C${line.rank}`
          : `SF${line.rank}`;

      const evalSpan = document.createElement('span');
      evalSpan.className = 'line-eval';
      evalSpan.textContent = formatScore(line.scoreCp, line.scoreMate);

      const depthSpan = document.createElement('span');
      depthSpan.className = 'line-depth';
      depthSpan.textContent = `d${line.depth}`;

      // Pure visual ply-piece sequence dots (piece glyph + color dot, NO algebraic square text!)
      const visualDots = document.createElement('span');
      visualDots.className = 'line-visual-seq';
      line.steps.slice(0, 5).forEach((step) => {
        const dot = document.createElement('span');
        dot.className = `seq-glyph side-${step.color}`;
        dot.textContent = getPieceGlyph(step.piece, step.color);
        visualDots.appendChild(dot);
      });

      pill.append(badge, evalSpan, visualDots, depthSpan);

      const group = document.createElement('div');
      group.className = 'line-pill-group';

      pill.addEventListener('mouseenter', () => {
        this.state.hoveredLine = line;
        this.renderBoardOverlays();
      });
      pill.addEventListener('mouseleave', () => {
        this.state.hoveredLine = null;
        this.renderBoardOverlays();
      });
      pill.addEventListener('click', () => {
        this.state.selectedLineId = line.id;
        this.state.previewLine = line;
        this.state.previewStep = 1;
        this.syncBoardToCurrentState();
      });

      const popBtn = document.createElement('button');
      popBtn.type = 'button';
      popBtn.className = 'line-pop-btn';
      popBtn.title = 'Open this line in a separate analysis tab';
      popBtn.textContent = '↗';
      popBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.openLineInNewTab(line);
      });

      group.append(pill, popBtn);
      this.dom.linePillsRow.appendChild(group);
    });
  }

  openLineInNewTab(preferredLine = null) {
    const basePos = this.getActiveBasePosition();
    const baseFen = basePos?.fen || START_FEN;
    const { sesseLines, sfLines } = this.getVisibleLinesForBoard();
    const lines = [...sesseLines, ...sfLines];
    const targetLine =
      preferredLine ||
      lines.find((l) => l.id === this.state.selectedLineId) ||
      lines[0] ||
      null;

    const id = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const payload = {
      baseFen,
      title: this.dom.matchHeaderTitle.textContent || 'Engine Line Analysis',
      subtitle: this.dom.matchHeaderSub.textContent || '',
      selectedLineId: targetLine?.id || null,
      lines,
      flipped: this.board.flipped,
    };

    try {
      localStorage.setItem(`sessevision_analysis_${id}`, JSON.stringify(payload));
    } catch {
      // Ignore storage quota issues; URL fallback still passes fen
    }

    const url = `/analysis.html?id=${encodeURIComponent(id)}&fen=${encodeURIComponent(baseFen)}${
      this.board.flipped ? '&flipped=1' : ''
    }`;
    window.open(url, '_blank', 'noopener');
  }

  renderPreviewBar() {
    const line = this.state.previewLine;
    const step = this.state.previewStep;
    const active = Boolean(line && step > 0);
    this.dom.linePreviewBar.classList.toggle('hidden', !active);
    if (!active) return;

    const srcLabel =
      line.source === 'sesse' ? 'Sesse' : line.source === 'cloud' ? 'Cloud' : 'Stockfish';
    this.dom.linePreviewStatus.textContent = `${srcLabel} Line ${line.rank} (${formatScore(
      line.scoreCp,
      line.scoreMate
    )}) • Step ${step}/${line.steps.length}`;

    this.dom.linePreviewDots.innerHTML = '';
    line.steps.slice(0, 12).forEach((s, idx) => {
      const dot = document.createElement('button');
      dot.type = 'button';
      dot.className = `preview-dot side-${s.color} ${idx + 1 === step ? 'current' : ''} ${
        idx + 1 < step ? 'passed' : ''
      }`;
      dot.title = `Step ${idx + 1}`;
      dot.textContent = getPieceGlyph(s.piece, s.color);
      dot.addEventListener('click', () => {
        this.state.previewStep = idx + 1;
        this.syncBoardToCurrentState();
      });
      this.dom.linePreviewDots.appendChild(dot);
    });
  }

  renderVisualPlyStrip() {
    const plies = this.state.plies;
    this.dom.visualPlyStrip.innerHTML = '';

    plies.forEach((p, idx) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `ply-chip ${idx === this.state.viewPly && !this.state.sandboxPlies ? 'active' : ''}`;

      if (idx === 0) {
        chip.textContent = 'Start';
      } else {
        const moveNum = Math.ceil(idx / 2);
        const numSpan = document.createElement('span');
        numSpan.className = 'ply-num';
        numSpan.textContent = p.color === 'w' ? `${moveNum}.` : '';

        const glyph = document.createElement('span');
        glyph.className = `ply-glyph side-${p.color}`;
        glyph.textContent = getPieceGlyph(p.piece || 'p', p.color || 'w');

        chip.append(numSpan, glyph);

        if (p.captured || p.isCheck) {
          const marker = document.createElement('span');
          marker.className = `ply-marker ${p.isCheck ? 'is-check' : 'is-cap'}`;
          marker.textContent = p.isCheck ? '+' : '×';
          chip.appendChild(marker);
        }
      }

      chip.addEventListener('click', () => this.goToPly(idx));
      this.dom.visualPlyStrip.appendChild(chip);
    });

    // Keep active ply chip scrolled into view cleanly
    const activeChip = this.dom.visualPlyStrip.querySelector('.ply-chip.active');
    if (activeChip) {
      activeChip.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }

  renderEvalChart() {
    const svg = this.dom.evalChartSvg;
    const plies = this.state.plies;
    const sesseHist = this.doesSesseMatchPosition(plies[plies.length - 1]?.fen)
      ? this.state.sesse.scoreHistory
      : {};

    const values = plies.map((p, idx) => {
      const sEntry = sesseHist?.[String(idx - 1)] || sesseHist?.[String(idx)];
      if (Array.isArray(sEntry) && sEntry.length >= 2) {
        if (sEntry[0] === 'mate') return sEntry[1] > 0 ? 1000 : -1000;
        return sEntry[1];
      }
      const cached = this.state.evalHistoryByFen.get(normalizeFenKey(p.fen));
      if (cached) {
        if (cached.mate !== null && cached.mate !== undefined) {
          return cached.mate > 0 ? 1000 : -1000;
        }
        return cached.cp ?? 0;
      }
      return null;
    });

    const w = 320;
    const h = 86;
    const midY = h / 2;
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    svg.innerHTML = '';

    // Zero baseline
    const ns = 'http://www.w3.org/2000/svg';
    const baseLine = document.createElementNS(ns, 'line');
    baseLine.setAttribute('x1', '0');
    baseLine.setAttribute('y1', String(midY));
    baseLine.setAttribute('x2', String(w));
    baseLine.setAttribute('y2', String(midY));
    baseLine.setAttribute('stroke', 'rgba(148, 163, 184, 0.28)');
    baseLine.setAttribute('stroke-dasharray', '3 3');
    svg.appendChild(baseLine);

    const n = Math.max(1, plies.length - 1);
    const pts = [];
    let lastKnown = 0;
    for (let i = 0; i < plies.length; i += 1) {
      const v = values[i] !== null ? values[i] : lastKnown;
      lastKnown = v;
      const clamped = Math.max(-600, Math.min(600, v));
      const x = (i / n) * w;
      const y = midY - (clamped / 600) * (midY - 6);
      pts.push({ x, y, ply: i });
    }

    if (pts.length > 1) {
      const pathD = pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
      const areaD = `${pathD} L ${w} ${midY} L 0 ${midY} Z`;

      const area = document.createElementNS(ns, 'path');
      area.setAttribute('d', areaD);
      area.setAttribute('fill', 'rgba(16, 185, 129, 0.22)');

      const line = document.createElementNS(ns, 'path');
      line.setAttribute('d', pathD);
      line.setAttribute('fill', 'none');
      line.setAttribute('stroke', '#10b981');
      line.setAttribute('stroke-width', '2');

      svg.append(area, line);
    }

    // Current ply vertical cursor
    const currX = (Math.min(this.state.viewPly, n) / n) * w;
    const cursor = document.createElementNS(ns, 'line');
    cursor.setAttribute('x1', currX.toFixed(1));
    cursor.setAttribute('y1', '0');
    cursor.setAttribute('x2', currX.toFixed(1));
    cursor.setAttribute('y2', String(h));
    cursor.setAttribute('stroke', '#fbbf24');
    cursor.setAttribute('stroke-width', '1.8');
    svg.appendChild(cursor);

    // Click anywhere on chart to jump to that ply
    svg.onclick = (e) => {
      const rect = svg.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const targetPly = Math.round(ratio * n);
      this.goToPly(targetPly);
    };
  }

  renderSesseSpotlight() {
    const s = this.state.sesse;
    const el = this.dom.sesseSpotlight;
    if (!s.online) {
      el.innerHTML = `
        <div class="spotlight-head">
          <span class="dot dot-muted"></span>
          <span>Sesse Supercomputer Standby</span>
        </div>
        <div class="spotlight-sub">No active analysis.sesse.net broadcast right now — Stockfish 19 + Cloud Eval running live.</div>
      `;
      return;
    }
    el.innerHTML = `
      <div class="spotlight-head">
        <span class="dot dot-live"></span>
        <span>Sesse Live • Depth ${s.depth}</span>
        <span class="spotlight-score">${formatScore(s.scoreCp, s.scoreMate)}</span>
      </div>
      <div class="spotlight-players">${s.position?.playerW || 'White'} vs ${s.position?.playerB || 'Black'}</div>
      <button type="button" class="spotlight-btn" id="spotlight-watch-btn">Open Sesse Live Board</button>
    `;
    el.querySelector('#spotlight-watch-btn')?.addEventListener('click', () => {
      this.jumpToSesseMatch();
    });
  }

  renderTournamentList() {
    const list = this.dom.tournamentList;
    const filter = this.state.tourFilter;
    const active = (this.state.tournaments.active || []).filter((t) => {
      if (!filter) return true;
      return (
        (t.name || '').toLowerCase().includes(filter) ||
        (t.playersSummary || '').toLowerCase().includes(filter) ||
        (t.location || '').toLowerCase().includes(filter)
      );
    });

    list.innerHTML = '';
    if (active.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'tour-empty';
      empty.textContent = 'No matching live tournaments';
      list.appendChild(empty);
      return;
    }

    active.slice(0, 35).forEach((t) => {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = `tour-card ${t.tourId === this.state.selectedTourId ? 'active' : ''}`;

      const top = document.createElement('div');
      top.className = 'tour-card-top';

      const name = document.createElement('span');
      name.className = 'tour-name';
      name.textContent = t.name;

      const badge = document.createElement('span');
      badge.className = `tour-badge ${t.round?.ongoing ? 'live' : ''}`;
      badge.textContent = t.round?.ongoing ? 'LIVE' : t.tier >= 5 ? 'MAJOR' : 'ACTIVE';

      top.append(name, badge);

      const meta = document.createElement('div');
      meta.className = 'tour-meta';
      meta.textContent = `${t.round?.name || ''}${t.location ? ' • ' + t.location : ''}`;

      card.append(top, meta);
      card.addEventListener('click', () => this.selectTournament(t.tourId, t.round?.id));
      list.appendChild(card);
    });
  }

  renderAllBoardsGrid() {
    const grid = this.dom.allBoardsGrid;
    grid.innerHTML = '';
    const FILES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];

    this.state.roundGames.forEach((g, idx) => {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = `mini-board-card ${idx === this.state.selectedGameIdx ? 'active' : ''}`;

      const boardDiv = document.createElement('div');
      boardDiv.className = 'mini-board-grid';

      // Render lightweight 8x8 thumbnail from FEN
      const placement = (g.fen || START_FEN).split(' ')[0].split('/');
      for (let r = 0; r < 8; r += 1) {
        let f = 0;
        for (const ch of placement[r] || '') {
          if (/[1-8]/.test(ch)) {
            const count = parseInt(ch, 10);
            for (let k = 0; k < count; k += 1) {
              const sq = document.createElement('div');
              sq.className = `mini-sq ${(r + f) % 2 === 0 ? 'l' : 'd'}`;
              boardDiv.appendChild(sq);
              f += 1;
            }
          } else {
            const sq = document.createElement('div');
            sq.className = `mini-sq ${(r + f) % 2 === 0 ? 'l' : 'd'}`;
            const img = document.createElement('img');
            img.src = getPieceUrl(ch === ch.toUpperCase() ? 'w' : 'b', ch.toLowerCase());
            img.alt = '';
            sq.appendChild(img);
            boardDiv.appendChild(sq);
            f += 1;
          }
        }
      }

      const info = document.createElement('div');
      info.className = 'mini-board-info';
      const p0 = g.players?.[0] || {};
      const p1 = g.players?.[1] || {};
      info.innerHTML = `
        <div class="mini-row"><span>${p1.name || 'Black'}</span><span>${formatClock(p1.clockSec)}</span></div>
        <div class="mini-row"><span>${p0.name || 'White'}</span><span>${formatClock(p0.clockSec)}</span></div>
        <div class="mini-status">Board ${idx + 1} • ${g.status}</div>
      `;

      card.append(boardDiv, info);
      card.addEventListener('click', () => {
        this.selectGame(idx);
        this.dom.allBoardsModal.classList.add('hidden');
      });
      grid.appendChild(card);
    });
  }
}

window.addEventListener('DOMContentLoaded', () => {
  window.__sesseVision = new SesseVisionApp();
});
