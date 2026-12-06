import { Chess } from '/vendor/chess.js';

/**
 * Parse "[%clk 1:59:56]" or "[%clk 0:05:12.4]" into total seconds.
 */
export function parseClkSeconds(commentText) {
  if (!commentText) return null;
  const m = commentText.match(/\[%clk\s+(\d+):(\d+):(\d+(?:\.\d+)?)\]/);
  if (!m) return null;
  return parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseFloat(m[3]);
}

/**
 * Split a multi-game PGN text into individual game PGN strings.
 */
export function splitMultiPgn(pgnText) {
  if (!pgnText || !pgnText.trim()) return [];
  const lines = pgnText.replace(/\r\n/g, '\n').split('\n');
  const games = [];
  let current = [];
  let seenMoves = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[Event ') && seenMoves && current.length > 0) {
      games.push(current.join('\n').trim());
      current = [line];
      seenMoves = false;
    } else {
      if (trimmed && !trimmed.startsWith('[')) {
        seenMoves = true;
      }
      current.push(line);
    }
  }
  if (current.length > 0) {
    games.push(current.join('\n').trim());
  }
  return games;
}

/**
 * Strip nested PGN variations "(...)" and NAGs "$12" while keeping "{...}" comments for clock extraction.
 */
function tokenizeMovesAndComments(movetext) {
  const tokens = [];
  let i = 0;
  let parenDepth = 0;
  const n = movetext.length;

  while (i < n) {
    const ch = movetext[i];
    if (ch === '{') {
      const end = movetext.indexOf('}', i + 1);
      const comment = end === -1 ? movetext.slice(i + 1) : movetext.slice(i + 1, end);
      if (parenDepth === 0) {
        tokens.push({ type: 'comment', value: comment });
      }
      i = end === -1 ? n : end + 1;
    } else if (ch === '(') {
      parenDepth += 1;
      i += 1;
    } else if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      i += 1;
    } else if (parenDepth > 0) {
      i += 1;
    } else if (/\s/.test(ch)) {
      i += 1;
    } else {
      let j = i;
      while (j < n && !/[\s{}()]/.test(movetext[j])) j += 1;
      const word = movetext.slice(i, j);
      i = j;
      // Ignore move numbers ("1.", "12..."), NAGs ("$1"), and result tokens
      if (/^\d+\.+$/.test(word)) continue;
      if (/^\$\d+$/.test(word)) continue;
      if (word === '*' || word === '1-0' || word === '0-1' || word === '1/2-1/2') continue;
      // Strip leading move number attached to move like "1.e4" or "12...Nf6"
      const cleaned = word.replace(/^\d+\.+/, '');
      if (cleaned) {
        tokens.push({ type: 'san', value: cleaned });
      }
    }
  }
  return tokens;
}

/**
 * Parse a single PGN string into headers + visual ply timeline.
 */
export function parseSingleGamePgn(pgnStr) {
  const headers = {};
  const headerRegex = /^\[([A-Za-z0-9_]+)\s+"(.*)"\]$/gm;
  let m;
  while ((m = headerRegex.exec(pgnStr)) !== null) {
    headers[m[1]] = m[2];
  }

  // Extract movetext after headers
  const bodyStart = pgnStr.replace(/^\[.*\]\s*$/gm, '').trim();
  const initialFen = headers.FEN || new Chess().fen();
  const chess = new Chess(initialFen);

  const tokens = tokenizeMovesAndComments(bodyStart);
  const plies = [
    {
      ply: 0,
      fen: chess.fen(),
      from: null,
      to: null,
      color: null,
      piece: null,
      captured: null,
      isCheck: chess.inCheck(),
      isMate: chess.isCheckmate(),
      whiteClock: null,
      blackClock: null,
    },
  ];

  let lastWhiteClk = null;
  let lastBlackClk = null;

  for (const tok of tokens) {
    if (tok.type === 'san') {
      try {
        const mv = chess.move(tok.value, { strict: false });
        if (mv) {
          plies.push({
            ply: plies.length,
            fen: chess.fen(),
            from: mv.from,
            to: mv.to,
            promotion: mv.promotion || null,
            color: mv.color,
            piece: mv.piece,
            captured: mv.captured || null,
            isCastle: mv.flags.includes('k') || mv.flags.includes('q'),
            isCheck: chess.inCheck(),
            isMate: chess.isCheckmate(),
            whiteClock: lastWhiteClk,
            blackClock: lastBlackClk,
          });
        }
      } catch {
        // Ignore unparseable token safely
      }
    } else if (tok.type === 'comment' && plies.length > 1) {
      const clk = parseClkSeconds(tok.value);
      if (clk !== null) {
        const lastPly = plies[plies.length - 1];
        if (lastPly.color === 'w') {
          lastWhiteClk = clk;
          lastPly.whiteClock = clk;
        } else {
          lastBlackClk = clk;
          lastPly.blackClock = clk;
        }
      }
    }
  }

  return {
    headers,
    initialFen,
    plies,
    currentFen: plies[plies.length - 1].fen,
  };
}

/**
 * Normalize a FEN to its first 4 fields (board, side, castling, ep) for matching
 * between Lichess games and Sesse live position.
 */
export function normalizeFenKey(fen) {
  if (!fen) return '';
  return fen.trim().split(/\s+/).slice(0, 4).join(' ');
}

/**
 * Convert an array of SAN moves (e.g. from Sesse pv) starting at `fen` into UCI/square steps.
 */
export function sanListToSteps(fen, sanList, maxPlies = 16) {
  if (!fen || !Array.isArray(sanList) || sanList.length === 0) return [];
  const chess = new Chess(fen);
  const steps = [];
  for (let i = 0; i < Math.min(sanList.length, maxPlies); i += 1) {
    const san = sanList[i];
    try {
      const mv = chess.move(san, { strict: false });
      if (!mv) break;
      steps.push({
        plyOffset: i + 1,
        from: mv.from,
        to: mv.to,
        promotion: mv.promotion || null,
        uci: `${mv.from}${mv.to}${mv.promotion || ''}`,
        color: mv.color,
        piece: mv.piece,
        captured: mv.captured || null,
        isCheck: chess.inCheck(),
        isMate: chess.isCheckmate(),
        fenAfter: chess.fen(),
      });
    } catch {
      break;
    }
  }
  return steps;
}

/**
 * Convert an array of UCI moves (e.g. from Stockfish pv) starting at `fen` into square steps.
 */
export function uciListToSteps(fen, uciList, maxPlies = 16) {
  if (!fen || !Array.isArray(uciList) || uciList.length === 0) return [];
  const chess = new Chess(fen);
  const steps = [];
  for (let i = 0; i < Math.min(uciList.length, maxPlies); i += 1) {
    const uci = uciList[i];
    if (!uci || uci.length < 4) break;
    const from = uci.slice(0, 2);
    const to = uci.slice(2, 4);
    const promotion = uci.length > 4 ? uci[4] : undefined;
    try {
      const mv = chess.move({ from, to, promotion });
      if (!mv) break;
      steps.push({
        plyOffset: i + 1,
        from: mv.from,
        to: mv.to,
        promotion: mv.promotion || null,
        uci: `${mv.from}${mv.to}${mv.promotion || ''}`,
        color: mv.color,
        piece: mv.piece,
        captured: mv.captured || null,
        isCheck: chess.inCheck(),
        isMate: chess.isCheckmate(),
        fenAfter: chess.fen(),
      });
    } catch {
      break;
    }
  }
  return steps;
}
