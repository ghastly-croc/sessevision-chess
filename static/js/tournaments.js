import { splitMultiPgn, parseSingleGamePgn } from './pgn.js';

/**
 * Format seconds or centiseconds clock into HH:MM:SS or MM:SS.
 */
export function formatClock(seconds) {
  if (seconds === null || seconds === undefined || Number.isNaN(seconds)) return '--:--';
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

/**
 * Fetch top active/upcoming/past tournaments from backend proxy.
 */
export async function fetchTournaments() {
  const res = await fetch('/api/tournaments');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/**
 * Fetch tournament details & full round list.
 */
export async function fetchTournamentDetail(tourId) {
  const res = await fetch(`/api/tournament/${encodeURIComponent(tourId)}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/**
 * Fetch a round's live games + PGN and merge into rich game objects with visual ply timelines.
 */
export async function fetchRoundState(roundId) {
  const res = await fetch(`/api/round/${encodeURIComponent(roundId)}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();

  const pgnChunks = splitMultiPgn(data.pgn || '');
  const parsedByNames = new Map();
  const parsedList = pgnChunks.map((chunk) => {
    const p = parseSingleGamePgn(chunk);
    const w = (p.headers.White || '').toLowerCase();
    const b = (p.headers.Black || '').toLowerCase();
    parsedByNames.set(`${w}|${b}`, p);
    return p;
  });

  const games = (data.games || []).map((g, idx) => {
    const p0 = g.players?.[0] || {};
    const p1 = g.players?.[1] || {};
    const key = `${(p0.name || '').toLowerCase()}|${(p1.name || '').toLowerCase()}`;
    const parsed = parsedByNames.get(key) || parsedList[idx] || null;

    // Lichess broadcast game clock is in centiseconds (e.g. 89700 -> 897s)
    const wClk = typeof p0.clock === 'number' ? p0.clock / 100 : null;
    const bClk = typeof p1.clock === 'number' ? p1.clock / 100 : null;

    return {
      id: g.id,
      name: g.name,
      fen: g.fen || parsed?.currentFen || 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
      lastMove: g.lastMove || null,
      thinkTime: typeof g.thinkTime === 'number' ? g.thinkTime : 0,
      status: g.status || '*',
      players: [
        { ...p0, clockSec: wClk },
        { ...p1, clockSec: bClk },
      ],
      plies: parsed?.plies || [],
      headers: parsed?.headers || {},
    };
  });

  return {
    round: data.round || {},
    tour: data.tour || {},
    games,
    fetchedAt: Date.now(),
  };
}
