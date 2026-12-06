/**
 * SesseVision Chess — Cloudflare Worker Edge API & Asset Router
 * Mirrors server.py endpoints for zero-backend-server global deployment on Cloudflare Workers.
 */

const USER_AGENT = 'SesseVisionChess/1.0 (https://lichess.org)';

function jsonResponse(payload, status = 200, maxAge = 0) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': maxAge > 0 ? `public, max-age=${maxAge}` : 'no-store',
    },
  });
}

async function cachedFetch(cacheKeyPath, remoteUrl, { accept = 'application/json', ttl = 5, ctx } = {}) {
  const cache = caches.default;
  const cacheReq = new Request(`https://cache.sessevision.internal/${encodeURIComponent(cacheKeyPath)}`);
  const hit = await cache.match(cacheReq);
  if (hit) {
    return { ok: true, status: hit.status, text: await hit.text() };
  }

  try {
    const resp = await fetch(remoteUrl, {
      headers: {
        'User-Agent': USER_AGENT,
        Accept: accept,
      },
    });
    const text = await resp.text();
    if (resp.ok && ttl > 0) {
      const toCache = new Response(text, {
        status: resp.status,
        headers: {
          'Content-Type': resp.headers.get('Content-Type') || 'text/plain',
          'Cache-Control': `public, max-age=${ttl}`,
        },
      });
      ctx?.waitUntil(cache.put(cacheReq, toCache));
    }
    return { ok: resp.ok, status: resp.status, text };
  } catch (err) {
    console.error(JSON.stringify({ event: 'upstream_fetch_error', cacheKeyPath, error: String(err) }));
    return { ok: false, status: 502, text: '', error: String(err) };
  }
}

function scoreToCp(score) {
  if (!Array.isArray(score) || score.length < 2) return 0;
  const [kind, val] = score;
  const n = Number(val) || 0;
  if (kind === 'mate') {
    return n > 0 ? 100000 - Math.abs(n) : -100000 + Math.abs(n);
  }
  return n;
}

function normalizeSessePayload(raw) {
  const pos = raw?.position || {};
  const fen = pos.fen || '';
  const turn = fen.split(' ')[1] || 'w';
  const reverseSort = turn === 'w';

  const refLinesRaw = raw?.refutation_lines || {};
  const refutationLines = [];
  for (const [moveSan, info] of Object.entries(refLinesRaw)) {
    if (!info || typeof info !== 'object') continue;
    refutationLines.push({
      move: info.move || moveSan,
      depth: Number(info.depth || 0),
      score: info.score,
      sortKey: scoreToCp(info.score),
      pv: Array.isArray(info.pv) ? info.pv : [],
    });
  }
  refutationLines.sort((a, b) => (reverseSort ? b.sortKey - a.sortKey : a.sortKey - b.sortKey));

  return {
    online: Boolean(fen),
    fetchedAt: Date.now(),
    depth: Number(raw?.depth || 0),
    seldepth: Number(raw?.seldepth || 0),
    nodes: Number(raw?.nodes || 0),
    nps: Number(raw?.nps || 0),
    tbhits: Number(raw?.tbhits || 0),
    tablebase: raw?.tablebase ?? null,
    score: raw?.score ?? null,
    pv: Array.isArray(raw?.pv) ? raw.pv : [],
    refutationLines,
    scoreHistory: raw?.score_history || {},
    engine: raw?.engine || {},
    moveSource: raw?.move_source ?? null,
    moveSourceUrl: raw?.move_source_url ?? null,
    position: {
      fen,
      history: Array.isArray(pos.history) ? pos.history : [],
      lastMove: pos.last_move ?? null,
      lastMoveUci: pos.last_move_uci ?? null,
      playerW: pos.player_w ?? null,
      playerB: pos.player_b ?? null,
      whiteClock: pos.white_clock ?? null,
      blackClock: pos.black_clock ?? null,
      whiteClockTarget: pos.white_clock_target ?? null,
      blackClockTarget: pos.black_clock_target ?? null,
    },
  };
}

function normalizeTournaments(raw) {
  const extract = (section, statusLabel) => {
    const items = Array.isArray(section)
      ? section
      : Array.isArray(section?.results)
      ? section.results
      : [];
    return items.map((entry) => {
      const tour = entry.tour || {};
      const rd = entry.round || {};
      const info = tour.info || {};
      return {
        status: statusLabel,
        tourId: tour.id,
        name: tour.name,
        slug: tour.slug,
        tier: tour.tier || 0,
        url: tour.url,
        image: tour.image,
        dates: tour.dates || [],
        location: info.location,
        format: info.format,
        tc: info.tc,
        fideTC: info.fideTC,
        playersSummary: info.players,
        round: {
          id: rd.id,
          name: rd.name,
          slug: rd.slug,
          ongoing: Boolean(rd.ongoing),
          finished: Boolean(rd.finished),
          startsAt: rd.startsAt,
          url: rd.url,
        },
      };
    });
  };

  const active = extract(raw?.active, 'active').sort((a, b) => {
    const ongoingDiff = (b.round.ongoing ? 1 : 0) - (a.round.ongoing ? 1 : 0);
    if (ongoingDiff !== 0) return ongoingDiff;
    return (b.tier || 0) - (a.tier || 0);
  });

  return {
    fetchedAt: Date.now(),
    active,
    upcoming: extract(raw?.upcoming, 'upcoming'),
    past: extract(raw?.past, 'past'),
  };
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/api/health') {
      return jsonResponse({ status: 'ok', time: Date.now() });
    }

    if (path === '/api/sesse') {
      const res = await cachedFetch('sesse_live', 'https://analysis.sesse.net/analysis.pl', {
        accept: 'application/json, text/json',
        ttl: 2,
        ctx,
      });
      if (res.ok) {
        try {
          return jsonResponse(normalizeSessePayload(JSON.parse(res.text)));
        } catch {
          // Fall through to offline response
        }
      }
      return jsonResponse({
        online: false,
        fetchedAt: Date.now(),
        error: res.error || `http_${res.status}`,
        pv: [],
        refutationLines: [],
      });
    }

    if (path === '/api/tournaments') {
      const res = await cachedFetch('lichess_top', 'https://lichess.org/api/broadcast/top', {
        ttl: 15,
        ctx,
      });
      if (res.ok) {
        try {
          return jsonResponse(normalizeTournaments(JSON.parse(res.text)));
        } catch (err) {
          return jsonResponse({ error: String(err), active: [], upcoming: [], past: [] }, 502);
        }
      }
      return jsonResponse(
        { error: res.error || `http_${res.status}`, active: [], upcoming: [], past: [] },
        502
      );
    }

    if (path.startsWith('/api/tournament/')) {
      const tourId = path.slice('/api/tournament/'.length).replace(/^\/+|\/+$/g, '');
      if (!tourId || tourId.includes('/')) {
        return jsonResponse({ error: 'Invalid tournament ID' }, 400);
      }
      const res = await cachedFetch(
        `tour_${tourId}`,
        `https://lichess.org/api/broadcast/${encodeURIComponent(tourId)}`,
        { ttl: 15, ctx }
      );
      if (res.ok) {
        return new Response(res.text, {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
        });
      }
      return jsonResponse({ error: `http_${res.status}` }, res.status === 404 ? 404 : 502);
    }

    if (path.startsWith('/api/round/')) {
      const roundId = path.slice('/api/round/'.length).replace(/^\/+|\/+$/g, '');
      if (!roundId || roundId.includes('/')) {
        return jsonResponse({ error: 'Invalid round ID' }, 400);
      }
      const enc = encodeURIComponent(roundId);
      const [jsonRes, pgnRes] = await Promise.all([
        cachedFetch(`round_json_${roundId}`, `https://lichess.org/api/broadcast/-/-/${enc}`, {
          ttl: 3,
          ctx,
        }),
        cachedFetch(`round_pgn_${roundId}`, `https://lichess.org/api/broadcast/round/${enc}.pgn`, {
          accept: 'application/x-chess-pgn, text/plain',
          ttl: 3,
          ctx,
        }),
      ]);

      if (!jsonRes.ok) {
        return jsonResponse({ error: `http_${jsonRes.status}` }, jsonRes.status === 404 ? 404 : 502);
      }
      try {
        const payload = JSON.parse(jsonRes.text);
        payload.pgn = pgnRes.ok ? pgnRes.text : '';
        return jsonResponse(payload);
      } catch (err) {
        return jsonResponse({ error: String(err) }, 502);
      }
    }

    if (path === '/api/cloud-eval') {
      const fen = (url.searchParams.get('fen') || '').trim();
      if (!fen) {
        return jsonResponse({ error: 'Missing fen query parameter' }, 400);
      }
      const rawMpv = parseInt(url.searchParams.get('multiPv') || '3', 10);
      const mpv = Number.isNaN(rawMpv) ? 3 : Math.max(1, Math.min(5, rawMpv));
      const remoteUrl = `https://lichess.org/api/cloud-eval?fen=${encodeURIComponent(fen)}&multiPv=${mpv}`;
      const res = await cachedFetch(`cloud_${fen}_${mpv}`, remoteUrl, { ttl: 60, ctx });
      if (res.ok) {
        try {
          const data = JSON.parse(res.text);
          return jsonResponse({ ok: true, ...data }, 200, 60);
        } catch {
          // Fall through
        }
      }
      return jsonResponse({ ok: false, fen, pvs: [], reason: `http_${res.status}` });
    }

    if (path === '/vendor/stockfish-19-lite-single.wasm') {
      const assetResp = await env.ASSETS.fetch(request);
      if (assetResp.ok) return assetResp;

      const cache = caches.default;
      const cacheKey = new Request('https://cache.sessevision.internal/stockfish-19-lite-single.wasm');
      const cached = await cache.match(cacheKey);
      if (cached) return cached;

      const upstream = await fetch(
        'https://raw.githubusercontent.com/ghastly-croc/sessevision-chess/main/static/vendor/stockfish-19-lite-single.wasm',
        { headers: { 'User-Agent': USER_AGENT } }
      );
      if (upstream.ok) {
        const wasmResp = new Response(upstream.body, {
          status: 200,
          headers: {
            'Content-Type': 'application/wasm',
            'Cache-Control': 'public, max-age=604800',
          },
        });
        ctx?.waitUntil(cache.put(cacheKey, wasmResp.clone()));
        return wasmResp;
      }
    }

    return env.ASSETS.fetch(request);
  },
};
