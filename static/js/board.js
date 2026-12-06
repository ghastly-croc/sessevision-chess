import { Chess } from '/vendor/chess.js';
import { getPieceUrl } from './pieces.js';
import { formatScore } from './engine.js';

const FILES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];

function squareToCoords(sq, flipped) {
  const fileIdx = FILES.indexOf(sq[0]);
  const rankIdx = parseInt(sq[1], 10) - 1;
  const col = flipped ? 7 - fileIdx : fileIdx;
  const row = flipped ? rankIdx : 7 - rankIdx;
  return { col, row, cx: col * 100 + 50, cy: row * 100 + 50 };
}

function getAllSquares(flipped) {
  const list = [];
  for (let r = 0; r < 8; r += 1) {
    for (let c = 0; c < 8; c += 1) {
      const fileIdx = flipped ? 7 - c : c;
      const rankIdx = flipped ? r : 7 - r;
      const sq = `${FILES[fileIdx]}${rankIdx + 1}`;
      const isLight = (fileIdx + rankIdx) % 2 === 1;
      list.push({ sq, r, c, fileIdx, rankIdx, isLight });
    }
  }
  return list;
}

function parsePiecesFromFen(fen) {
  const map = new Map();
  if (!fen) return map;
  const placement = fen.split(' ')[0];
  const rows = placement.split('/');
  for (let r = 0; r < 8 && r < rows.length; r += 1) {
    let fileIdx = 0;
    for (const ch of rows[r]) {
      if (/[1-8]/.test(ch)) {
        fileIdx += parseInt(ch, 10);
      } else {
        const color = ch === ch.toUpperCase() ? 'w' : 'b';
        const type = ch.toLowerCase();
        const rank = 8 - r;
        const sq = `${FILES[fileIdx]}${rank}`;
        map.set(sq, { color, type });
        fileIdx += 1;
      }
    }
  }
  return map;
}

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) el.setAttribute(k, String(v));
  }
  return el;
}

function arrowGeometry(x1, y1, x2, y2, { trimStart = 20, trimEnd = 24, offset = 0 } = {}) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len;
  const uy = dy / len;
  const px = -uy * offset;
  const py = ux * offset;
  return {
    sx: x1 + ux * trimStart + px,
    sy: y1 + uy * trimStart + py,
    ex: x2 - ux * trimEnd + px,
    ey: y2 - uy * trimEnd + py,
  };
}

export class VisualChessBoard {
  constructor(containerEl, callbacks = {}) {
    this.container = containerEl;
    this.callbacks = callbacks;
    this.fen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    this.flipped = false;
    this.lastMove = null;
    this.selectedSquare = null;
    this.legalTargets = [];
    this.overlayState = {
      candidates: [],
      activeChain: null,
      hoveredLineId: null,
      showFullChain: false, // false = clean Best + Reply on rest, full multi-ply chain on hover/select/preview
      showEvalBadges: true,
      showLastMoveArrow: false,
      chainPlies: 5,
      ghostPiece: null,
    };

    this._buildDOM();
    this.renderBoard();
  }

  _buildDOM() {
    this.container.innerHTML = '';
    this.container.classList.add('chessboard-root');

    this.squaresLayer = document.createElement('div');
    this.squaresLayer.className = 'board-squares';

    this.piecesLayer = document.createElement('div');
    this.piecesLayer.className = 'board-pieces';

    this.svgOverlay = svgEl('svg', {
      class: 'board-overlay-svg',
      viewBox: '0 0 800 800',
      preserveAspectRatio: 'none',
    });

    this.defsEl = svgEl('defs');
    this.svgOverlay.appendChild(this.defsEl);
    this._initMarkers();

    this.lastMoveLayer = svgEl('g', { class: 'overlay-last-move' });
    this.candidatesLayer = svgEl('g', { class: 'overlay-candidates' });
    this.chainLayer = svgEl('g', { class: 'overlay-chain' });
    this.badgesLayer = svgEl('g', { class: 'overlay-badges' });

    this.svgOverlay.append(
      this.lastMoveLayer,
      this.candidatesLayer,
      this.chainLayer,
      this.badgesLayer
    );

    this.ghostLayer = document.createElement('div');
    this.ghostLayer.className = 'board-ghost-layer';

    this.container.append(
      this.squaresLayer,
      this.piecesLayer,
      this.ghostLayer,
      this.svgOverlay
    );
  }

  _initMarkers() {
    const markerColors = {
      'sesse-main': '#e11d48',
      'sesse-reply': '#2563eb',
      'sesse-alt': '#f59e0b',
      'sf-main': '#10b981',
      'sf-alt1': '#06b6d4',
      'sf-alt2': '#8b5cf6',
      'cloud-main': '#0ea5e9',
      'consensus': '#eab308',
      'chain-w': '#f8fafc',
      'chain-b': '#60a5fa',
      'last-move': 'rgba(234, 179, 8, 0.5)',
    };

    for (const [id, color] of Object.entries(markerColors)) {
      const marker = svgEl('marker', {
        id: `arrow-${id}`,
        viewBox: '0 0 10 10',
        refX: '6',
        refY: '5',
        markerWidth: '3.4',
        markerHeight: '3.4',
        orient: 'auto-start-reverse',
      });
      marker.appendChild(
        svgEl('path', {
          d: 'M 1 1.5 L 8.6 5 L 1 8.5 L 2.8 5 z',
          fill: color,
        })
      );
      this.defsEl.appendChild(marker);
    }
  }

  setPosition(fen, { lastMove = null } = {}) {
    this.fen = fen;
    this.lastMove = lastMove;
    this.selectedSquare = null;
    this.legalTargets = [];
    this.renderBoard();
    this.renderOverlays();
  }

  setFlipped(flipped) {
    this.flipped = Boolean(flipped);
    this.renderBoard();
    this.renderOverlays();
  }

  setOverlays(partial) {
    Object.assign(this.overlayState, partial);
    this.renderOverlays();
  }

  _getLegalMovesForSquare(sq) {
    try {
      const chess = new Chess(this.fen);
      return chess.moves({ square: sq, verbose: true });
    } catch {
      return [];
    }
  }

  _handleSquareClick(sq) {
    if (this.selectedSquare) {
      const targetMove = this.legalTargets.find((m) => m.to === sq);
      if (targetMove) {
        const from = this.selectedSquare;
        this.selectedSquare = null;
        this.legalTargets = [];
        this.renderBoard();
        this.callbacks.onUserMove?.({
          from,
          to: sq,
          promotion: targetMove.promotion ? 'q' : undefined,
        });
        return;
      }
    }

    const pieces = parsePiecesFromFen(this.fen);
    const piece = pieces.get(sq);
    const turn = this.fen.split(' ')[1] || 'w';

    if (piece && piece.color === turn && this.selectedSquare !== sq) {
      this.selectedSquare = sq;
      this.legalTargets = this._getLegalMovesForSquare(sq);
    } else {
      this.selectedSquare = null;
      this.legalTargets = [];
    }
    this.renderBoard();
  }

  renderBoard() {
    const squares = getAllSquares(this.flipped);
    const pieces = parsePiecesFromFen(this.fen);

    let checkKingSq = null;
    try {
      const chess = new Chess(this.fen);
      if (chess.inCheck()) {
        const turn = chess.turn();
        for (const [sq, p] of pieces.entries()) {
          if (p.color === turn && p.type === 'k') {
            checkKingSq = sq;
            break;
          }
        }
      }
    } catch {
      // Ignore
    }

    const legalToSet = new Set(this.legalTargets.map((m) => m.to));

    this.squaresLayer.innerHTML = '';
    this.piecesLayer.innerHTML = '';

    for (const item of squares) {
      const sqEl = document.createElement('div');
      sqEl.className = `board-sq ${item.isLight ? 'sq-light' : 'sq-dark'}`;
      sqEl.dataset.square = item.sq;

      if (this.lastMove && (item.sq === this.lastMove.from || item.sq === this.lastMove.to)) {
        sqEl.classList.add('sq-last-move');
      }
      if (this.selectedSquare === item.sq) {
        sqEl.classList.add('sq-selected');
      }
      if (checkKingSq === item.sq) {
        sqEl.classList.add('sq-check');
      }

      if (item.c === 0) {
        const rankLabel = document.createElement('span');
        rankLabel.className = 'coord-rank';
        rankLabel.textContent = String(item.rankIdx + 1);
        sqEl.appendChild(rankLabel);
      }
      if (item.r === 7) {
        const fileLabel = document.createElement('span');
        fileLabel.className = 'coord-file';
        fileLabel.textContent = FILES[item.fileIdx];
        sqEl.appendChild(fileLabel);
      }

      if (legalToSet.has(item.sq)) {
        const dot = document.createElement('div');
        dot.className = pieces.has(item.sq) ? 'legal-capture-ring' : 'legal-dot';
        sqEl.appendChild(dot);
      }

      sqEl.addEventListener('click', () => this._handleSquareClick(item.sq));
      sqEl.addEventListener('dragover', (e) => e.preventDefault());
      sqEl.addEventListener('drop', (e) => {
        e.preventDefault();
        const fromSq = e.dataTransfer?.getData('text/plain');
        if (!fromSq || fromSq === item.sq) return;
        const moves = this._getLegalMovesForSquare(fromSq);
        const found = moves.find((m) => m.to === item.sq);
        if (found) {
          this.selectedSquare = null;
          this.legalTargets = [];
          this.callbacks.onUserMove?.({
            from: fromSq,
            to: item.sq,
            promotion: found.promotion ? 'q' : undefined,
          });
        }
      });

      this.squaresLayer.appendChild(sqEl);

      const piece = pieces.get(item.sq);
      if (piece) {
        const pWrap = document.createElement('div');
        pWrap.className = 'board-piece';
        pWrap.style.left = `${item.c * 12.5}%`;
        pWrap.style.top = `${item.r * 12.5}%`;
        pWrap.draggable = true;

        const img = document.createElement('img');
        img.src = getPieceUrl(piece.color, piece.type);
        img.alt = '';
        img.draggable = false;
        pWrap.appendChild(img);

        pWrap.addEventListener('dragstart', (e) => {
          e.dataTransfer?.setData('text/plain', item.sq);
          const turn = this.fen.split(' ')[1] || 'w';
          if (piece.color === turn) {
            this.selectedSquare = item.sq;
            this.legalTargets = this._getLegalMovesForSquare(item.sq);
            this._refreshLegalDots();
          }
        });

        pWrap.addEventListener('click', (e) => {
          e.stopPropagation();
          this._handleSquareClick(item.sq);
        });

        this.piecesLayer.appendChild(pWrap);
      }
    }
  }

  _refreshLegalDots() {
    const pieces = parsePiecesFromFen(this.fen);
    const legalToSet = new Set(this.legalTargets.map((m) => m.to));
    for (const sqEl of this.squaresLayer.children) {
      sqEl.querySelectorAll('.legal-dot, .legal-capture-ring').forEach((n) => n.remove());
      sqEl.classList.toggle('sq-selected', sqEl.dataset.square === this.selectedSquare);
      if (legalToSet.has(sqEl.dataset.square)) {
        const dot = document.createElement('div');
        dot.className = pieces.has(sqEl.dataset.square) ? 'legal-capture-ring' : 'legal-dot';
        sqEl.appendChild(dot);
      }
    }
  }

  _pickArrowStyle(cand) {
    const isMain = cand.rank === 1;
    if (cand.isConsensus && isMain) return { color: '#eab308', marker: 'consensus' };
    if (cand.source === 'sesse') {
      return isMain
        ? { color: '#e11d48', marker: 'sesse-main' }
        : { color: '#f59e0b', marker: 'sesse-alt' };
    }
    if (cand.source === 'cloud') {
      return { color: '#0ea5e9', marker: 'cloud-main' };
    }
    if (isMain) return { color: '#10b981', marker: 'sf-main' };
    if (cand.rank === 2) return { color: '#06b6d4', marker: 'sf-alt1' };
    return { color: '#8b5cf6', marker: 'sf-alt2' };
  }

  renderOverlays() {
    this.lastMoveLayer.innerHTML = '';
    this.candidatesLayer.innerHTML = '';
    this.chainLayer.innerHTML = '';
    this.badgesLayer.innerHTML = '';
    this.ghostLayer.innerHTML = '';

    // Optional subtle last-move arrow (off by default)
    if (this.overlayState.showLastMoveArrow && this.lastMove?.from && this.lastMove?.to) {
      const a = squareToCoords(this.lastMove.from, this.flipped);
      const b = squareToCoords(this.lastMove.to, this.flipped);
      const g = arrowGeometry(a.cx, a.cy, b.cx, b.cy, { trimStart: 22, trimEnd: 26 });
      this.lastMoveLayer.appendChild(
        svgEl('line', {
          x1: g.sx,
          y1: g.sy,
          x2: g.ex,
          y2: g.ey,
          stroke: 'rgba(234, 179, 8, 0.32)',
          'stroke-width': '6',
          'stroke-linecap': 'round',
          'marker-end': 'url(#arrow-last-move)',
        })
      );
    }

    const candidates = this.overlayState.candidates || [];
    const chain = this.overlayState.activeChain;
    const isHoveredMode = Boolean(this.overlayState.hoveredLineId);

    // Draw candidate arrows (lower priority first, best on top)
    const ordered = [...candidates].sort((a, b) => b.rank - a.rank);
    const usedBadgeSquares = new Set();

    for (const cand of ordered) {
      const a = squareToCoords(cand.from, this.flipped);
      const b = squareToCoords(cand.to, this.flipped);
      const isMain = cand.rank === 1;
      const isThisHovered = this.overlayState.hoveredLineId === cand.line.id;

      // When hovering a specific arrow/line, dim unrelated candidates so the active line pops cleanly
      if (isHoveredMode && !isThisHovered) continue;

      const { color, marker } = this._pickArrowStyle(cand);
      const strokeWidth = isMain || isThisHovered ? 11 : 6.5;
      const opacity = isThisHovered ? 0.94 : isMain ? 0.84 : 0.44;
      const g = arrowGeometry(a.cx, a.cy, b.cx, b.cy, {
        trimStart: 20,
        trimEnd: isMain ? 25 : 22,
      });

      const group = svgEl('g', {
        class: 'candidate-arrow-group',
        'data-line-id': cand.line.id,
      });

      group.appendChild(
        svgEl('line', {
          x1: g.sx,
          y1: g.sy,
          x2: g.ex,
          y2: g.ey,
          stroke: color,
          'stroke-width': strokeWidth,
          'stroke-linecap': 'round',
          opacity,
          'marker-end': `url(#arrow-${marker})`,
        })
      );

      const hitLine = svgEl('line', {
        x1: a.cx,
        y1: a.cy,
        x2: b.cx,
        y2: b.cy,
        stroke: 'transparent',
        'stroke-width': '34',
        'stroke-linecap': 'round',
        style: 'cursor: pointer; pointer-events: stroke;',
      });

      hitLine.addEventListener('mouseenter', () => this.callbacks.onArrowHover?.(cand.line));
      hitLine.addEventListener('mouseleave', () => this.callbacks.onArrowHover?.(null));
      hitLine.addEventListener('click', (e) => {
        e.stopPropagation();
        this.callbacks.onArrowClick?.(cand.line);
      });

      group.appendChild(hitLine);
      this.candidatesLayer.appendChild(group);

      // Clean non-overlapping eval badge on destination square corner
      if (this.overlayState.showEvalBadges && !usedBadgeSquares.has(cand.to)) {
        usedBadgeSquares.add(cand.to);
        const label = formatScore(cand.scoreCp, cand.scoreMate);
        const badgeW = Math.max(32, label.length * 8.2 + 12);
        const bx = Math.min(796 - badgeW, Math.max(4, b.cx + 10));
        const by = Math.min(776, Math.max(4, b.cy - 44));

        const bg = svgEl('rect', {
          x: bx,
          y: by,
          width: badgeW,
          height: 19,
          rx: 6,
          fill: 'rgba(15, 23, 42, 0.9)',
          stroke: color,
          'stroke-width': '1.5',
          opacity: isMain || isThisHovered ? '0.96' : '0.8',
          style: 'pointer-events: auto; cursor: pointer;',
        });
        const txt = svgEl('text', {
          x: bx + badgeW / 2,
          y: by + 13,
          'text-anchor': 'middle',
          fill: '#f8fafc',
          'font-size': '11.5',
          'font-weight': '700',
          'font-family': 'Inter, system-ui, sans-serif',
          style: 'pointer-events: none;',
        });
        txt.textContent = label;

        bg.addEventListener('mouseenter', () => this.callbacks.onArrowHover?.(cand.line));
        bg.addEventListener('mouseleave', () => this.callbacks.onArrowHover?.(null));
        bg.addEventListener('click', (e) => {
          e.stopPropagation();
          this.callbacks.onArrowClick?.(cand.line);
        });

        this.badgesLayer.append(bg, txt);
      }
    }

    // Continuation chain:
    // At rest (when showFullChain is false and nothing is hovered), show ONLY Best Reply (ply 2) cleanly in blue!
    // When hovering a line OR when showFullChain is true, draw plies 2..chainPlies with step numbers 1..N!
    if (chain && Array.isArray(chain.steps) && chain.steps.length > 1) {
      const expandChain = isHoveredMode || this.overlayState.showFullChain;
      const maxPlies = expandChain
        ? Math.min(this.overlayState.chainPlies || 5, chain.steps.length)
        : 2;
      const stepsToDraw = chain.steps.slice(0, maxPlies);

      stepsToDraw.forEach((step, idx) => {
        const plyNum = idx + 1;
        const a = squareToCoords(step.from, this.flipped);
        const b = squareToCoords(step.to, this.flipped);

        if (plyNum >= 2) {
          const isResponse = plyNum === 2;
          const isWhite = step.color === 'w';
          const opacity = isResponse ? 0.78 : Math.max(0.35, 0.85 - idx * 0.12);
          const strokeWidth = isResponse ? 8 : Math.max(4.5, 7.5 - idx * 0.7);
          const strokeColor = isResponse ? '#2563eb' : isWhite ? '#f8fafc' : '#38bdf8';
          const marker = isResponse ? 'sesse-reply' : isWhite ? 'chain-w' : 'chain-b';

          const g = arrowGeometry(a.cx, a.cy, b.cx, b.cy, {
            trimStart: 18,
            trimEnd: 22,
          });

          const lineAttrs = {
            x1: g.sx,
            y1: g.sy,
            x2: g.ex,
            y2: g.ey,
            stroke: strokeColor,
            'stroke-width': strokeWidth,
            'stroke-linecap': 'round',
            opacity,
            'marker-end': `url(#arrow-${marker})`,
          };
          if (plyNum >= 3) {
            lineAttrs['stroke-dasharray'] = '9 7';
          }
          this.chainLayer.appendChild(svgEl('line', lineAttrs));
        }

        // Only show numbered step badges when expanding the full chain (hover or Full Line toggle)
        if (expandChain) {
          const t = plyNum === 1 ? 0.42 : 0.54;
          const bx = a.cx + (b.cx - a.cx) * t;
          const by = a.cy + (b.cy - a.cy) * t;
          const isWhite = step.color === 'w';

          const badge = svgEl('circle', {
            cx: bx,
            cy: by,
            r: 10,
            fill: isWhite ? '#f8fafc' : '#0f172a',
            stroke: plyNum === 1 ? '#e11d48' : plyNum === 2 ? '#2563eb' : '#94a3b8',
            'stroke-width': '2',
            opacity: '0.94',
          });
          const numTxt = svgEl('text', {
            x: bx,
            y: by + 3.8,
            'text-anchor': 'middle',
            fill: isWhite ? '#0f172a' : '#f8fafc',
            'font-size': '11.5',
            'font-weight': '800',
            'font-family': 'Inter, system-ui, sans-serif',
          });
          numTxt.textContent = String(plyNum);
          this.badgesLayer.append(badge, numTxt);
        }
      });
    }

    // Ghost piece preview on hover
    const ghost = this.overlayState.ghostPiece;
    if (ghost && ghost.square && ghost.type && ghost.color) {
      const { col, row } = squareToCoords(ghost.square, this.flipped);
      const ghostEl = document.createElement('div');
      ghostEl.className = 'ghost-piece';
      ghostEl.style.left = `${col * 12.5}%`;
      ghostEl.style.top = `${row * 12.5}%`;
      const img = document.createElement('img');
      img.src = getPieceUrl(ghost.color, ghost.type);
      img.alt = '';
      ghostEl.appendChild(img);
      this.ghostLayer.appendChild(ghostEl);
    }
  }
}
