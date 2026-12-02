import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase";
import { oddsTeam } from "@/lib/odds";
import { MARKET_BY_API, MARKETS, STAT_KEYS, usDate } from "@/lib/props";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

// Pelaajavetojen kertoimet The Odds API:sta valitun päivän (USA) otteluille.
// Hinta: (markkinoita × alueita) krediittiä per ottelu → välimuisti 10 min (?refresh=1 ohittaa).
// Jokainen haku tallennetaan prop_odds-tauluun (viimeisin ennen alkua = close, ensimmäinen = avaus).
type PropLine = { player: string; market: string; book: string; bookTitle: string; point: number; over: number; under: number };
type PropEvent = { eventId: string; commence: string; home: string; away: string; props: PropLine[] };

const cache = new Map<string, { at: number; body: any }>();
const TTL = 10 * 60 * 1000;

async function getJson(url: string) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 20000);
  try {
    const res = await fetch(url, { signal: ctrl.signal, cache: "no-store" });
    const text = await res.text();
    if (!res.ok) {
      let msg = text;
      try {
        msg = JSON.parse(text).message ?? text;
      } catch {}
      throw new Error(`The Odds API ${res.status}: ${msg}`);
    }
    return { json: JSON.parse(text), remaining: res.headers.get("x-requests-remaining"), used: res.headers.get("x-requests-used") };
  } finally {
    clearTimeout(t);
  }
}

export async function GET(request: Request) {
  const key = process.env.ODDS_API_KEY;
  if (!key) return NextResponse.json({ error: "ODDS_API_KEY puuttuu Vercelin ympäristömuuttujista." }, { status: 500 });
  const sp = new URL(request.url).searchParams;
  const date = sp.get("date") ?? usDate(new Date().toISOString());
  const refresh = sp.get("refresh") === "1";
  const hit = cache.get(date);
  if (hit && !refresh && Date.now() - hit.at < TTL) return NextResponse.json({ ...hit.body, cached: true });

  const regions = process.env.ODDS_API_PROP_REGIONS || "us";
  const markets = STAT_KEYS.map((k) => MARKETS[k].api).join(",");
  try {
    // Tapahtumalista ei kuluta krediittejä.
    const evs = await getJson(`https://api.the-odds-api.com/v4/sports/basketball_nba/events?dateFormat=iso&apiKey=${encodeURIComponent(key)}`);
    const todays = (evs.json as any[]).filter((e) => usDate(e.commence_time) === date);
    let remaining: string | null = evs.remaining;
    let used: string | null = evs.used;
    const errors: string[] = [];
    const events: PropEvent[] = [];
    for (const e of todays) {
      try {
        const r = await getJson(
          `https://api.the-odds-api.com/v4/sports/basketball_nba/events/${e.id}/odds?regions=${encodeURIComponent(regions)}` +
            `&markets=${markets}&oddsFormat=decimal&dateFormat=iso&apiKey=${encodeURIComponent(key)}`
        );
        remaining = r.remaining ?? remaining;
        used = r.used ?? used;
        const props: PropLine[] = [];
        for (const bk of r.json.bookmakers ?? []) {
          for (const m of bk.markets ?? []) {
            const stat = MARKET_BY_API[m.key];
            if (!stat) continue;
            const pairs = new Map<string, { over?: number; under?: number; point: number; player: string }>();
            for (const o of m.outcomes ?? []) {
              if (typeof o.point !== "number" || !o.description) continue;
              const k = `${o.description}|${o.point}`;
              const cur: { over?: number; under?: number; point: number; player: string } = pairs.get(k) ?? { point: o.point, player: String(o.description) };
              if (o.name === "Over") cur.over = o.price;
              else if (o.name === "Under") cur.under = o.price;
              pairs.set(k, cur);
            }
            pairs.forEach((p) => {
              if (p.over && p.under) props.push({ player: p.player, market: stat, book: bk.key, bookTitle: bk.title, point: p.point, over: p.over, under: p.under });
            });
          }
        }
        events.push({ eventId: e.id, commence: e.commence_time, home: oddsTeam(e.home_team), away: oddsTeam(e.away_team), props });
      } catch (err: any) {
        errors.push(`${e.away_team} @ ${e.home_team}: ${err?.message ?? err}`);
      }
    }

    // Tallennus prop_odds-tauluun (vain ennen ottelun alkua).
    let saved: string | null = null;
    try {
      const supabase = getSupabaseAdmin();
      const now = Date.now();
      const upcoming = events.filter((e) => new Date(e.commence).getTime() > now);
      const ids = upcoming.map((e) => e.eventId);
      if (ids.length) {
        const { data: existing, error } = await supabase.from("prop_odds").select("event_id, player, market, book").in("event_id", ids);
        if (error) throw new Error(error.message);
        const have = new Set((existing ?? []).map((r: any) => `${r.event_id}|${r.player}|${r.market}|${r.book}`));
        // Yksi linja per (pelaaja, markkina, kirja): lähin tasakerrointa.
        const rows = new Map<string, Record<string, unknown>>();
        for (const e of upcoming) {
          for (const p of e.props) {
            const k = `${e.eventId}|${p.player}|${p.market}|${p.book}`;
            const cur = rows.get(k) as any;
            if (cur && Math.abs(cur.over - cur.under) <= Math.abs(p.over - p.under)) continue;
            const row: Record<string, unknown> = {
              event_id: e.eventId,
              commence: e.commence,
              date,
              player: p.player,
              market: p.market,
              book: p.book,
              point: p.point,
              over: p.over,
              under: p.under,
              fetched_at: new Date().toISOString(),
            };
            if (!have.has(k)) Object.assign(row, { open_point: p.point, open_over: p.over, open_under: p.under });
            rows.set(k, row);
          }
        }
        const all = Array.from(rows.values());
        for (let i = 0; i < all.length; i += 500) {
          const { error: e2 } = await supabase.from("prop_odds").upsert(all.slice(i, i + 500), { onConflict: "event_id,player,market,book" });
          if (e2) throw new Error(e2.message);
        }
        saved = `${all.length} linjaa tallennettu`;
      }
    } catch (err: any) {
      saved = `Tallennus prop_odds-tauluun epäonnistui: ${err?.message ?? err} (onko add_props.sql ajettu?)`;
    }

    const body = { date, events, regions, remaining, used, errors, saved, fetchedAt: new Date().toISOString() };
    cache.set(date, { at: Date.now(), body });
    return NextResponse.json(body);
  } catch (e: any) {
    return NextResponse.json({ error: `Kertoimien haku epäonnistui: ${e?.message ?? e}` }, { status: 502 });
  }
}
