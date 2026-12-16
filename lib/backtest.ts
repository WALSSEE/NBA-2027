// Takautuva testi: jokaiselle pelatulle runkosarjaottelulle lasketaan, mitä malli
// olisi ennustanut ottelupäivänä (vain sitä ennen pelatut ottelut EWMA:ssa),
// ja verrataan toteutuneeseen. Ei ottelukohtaista kokoonpanoa (poissaoloja ei
// tiedetä takautuvasti), ei käsin säätöjä eikä liigan tehokkuussäätöä.
import { teamModelFor, gamesByTeamFrom, seasonStartFrom, opponentAdjustedByTeam, priorsFromPre, LEAGUE_AVG_PACE, type TxRow } from "@/lib/teamModel";
import { teamMinuteScale, canonTeam, makePlayerFinder } from "@/lib/prevSeason";
import { REPL_O, REPL_D } from "@/lib/availability";
import { makeLineupDelta } from "@/lib/lineupDelta";

export type LineupPlayer = { team: string; name: string; oepm: number; depm: number; mpg_base: number; active: boolean };
export type GamePlayerRow = { date: string; team: string; player_name: string; did_play: boolean };

type PreRow = { ortgBlend: number; drtgBlend: number; paceBlend: number; offO: number; offD: number };

export type BtGame = {
  date: string;
  home: string;
  away: string;
  predHome: number;
  predAway: number;
  lineup: boolean; // kokoonpano mukana
  outHome: string[];
  outAway: string[];
  actHome: number;
  actAway: number;
};

export type BtTeam = {
  team: string;
  gp: number;
  scoredBias: number; // toteutuneet tehdyt − ennuste (pistettä / ottelu)
  allowedBias: number; // toteutuneet päästetyt − ennuste
  totalBias: number; // toteutunut total − ennuste
  marginBias: number; // toteutunut marginaali (joukkueen näkökulmasta) − ennuste
};

export type BtResult = {
  games: BtGame[];
  n: number;
  nLineup: number; // otteluita, joissa kokoonpano mukana
  totalBias: number;
  totalMae: number;
  marginBias: number; // kotijoukkueen näkökulmasta
  marginMae: number;
  recent: { n: number; totalBias: number; marginBias: number } | null; // viimeiset 14 päivää
  teams: BtTeam[];
};

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function runBacktest(opts: {
  games: any[];
  preByTeam: Record<string, PreRow>;
  transactions: TxRow[];
  alpha: number;
  paceAlpha: number;
  usePrev: boolean;
  homeAdv: Record<string, number>;
  paceMethod?: "excel" | "additive" | "average";
  b2bPenalty?: number;
  threeInFourPenalty?: number;
  b2bPaceAdj?: number;
  // Kokoonpanot: kuka pelasi kussakin ottelussa (ESPN box score). Poissaolijat
  // käsitellään kuten Matchupin OUT: minuutit korvaavan tason pelaajalle ja
  // tuplalaskennan korjaus (1 − E), E = poissaolon EWMA joukkueen aiemmista peleistä.
  lineups?: { players: LineupPlayer[]; rows: GamePlayerRow[] } | null;
  // Vastustajakorjatut ottelukohtaiset luvut EWMA:han (lib/teamModel opponentAdjustedByTeam).
  oppAdj?: boolean;
}): BtResult | null {
  const { games, preByTeam, transactions, alpha, paceAlpha, usePrev, homeAdv } = opts;
  const paceMethod = opts.paceMethod ?? "additive";
  const b2bPen = opts.b2bPenalty ?? 2;
  const p34 = opts.threeInFourPenalty ?? 1.5;
  const b2bPace = opts.b2bPaceAdj ?? -0.45;
  const byTeamAll = gamesByTeamFrom(games);
  const priors = priorsFromPre(preByTeam);
  // Vastustajakorjaus + kokoonpanot: luvut suhteutetaan molempien sen illan kokoonpanoon,
  // jolloin malli oppii täyden kokoonpanon tason eikä poissaoloja ole upotettu EWMA:han (E = 0).
  const ldelta = opts.oppAdj && opts.lineups && opts.lineups.rows.length ? makeLineupDelta(opts.lineups.players, opts.lineups.rows) : null;
  const seasonStart = seasonStartFrom(games);
  const teams = Object.keys(preByTeam);
  const played = games
    .filter((g) => g.season_type !== "pre" && g.home_score != null && g.away_score != null && g.date >= seasonStart)
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));
  if (!played.length) return null;
  const playedDates = new Map<string, Set<string>>();
  for (const g of games) {
    if (g.season_type === "pre") continue;
    (playedDates.get(g.home) ?? playedDates.set(g.home, new Set()).get(g.home)!).add(g.date);
    (playedDates.get(g.away) ?? playedDates.set(g.away, new Set()).get(g.away)!).add(g.date);
  }
  const fatigue = (team: string, date: string): "b2b" | "3in4" | "none" => {
    const s = playedDates.get(team);
    if (!s) return "none";
    if (s.has(addDays(date, -1))) return "b2b";
    return [-1, -2, -3].filter((d) => s.has(addDays(date, d))).length >= 2 ? "3in4" : "none";
  };

  // Mallin tila päivämäärittäin (kaikki joukkueet, vain ennen päivää pelatut ottelut).
  const cache = new Map<string, { m: Record<string, { o: number; d: number; p: number; oa: number; da: number }>; L: number; LP: number }>();
  const stateAt = (date: string) => {
    const hit = cache.get(date);
    if (hit) return hit;
    const m: Record<string, { o: number; d: number; p: number; oa: number; da: number }> = {};
    const adjMap = opts.oppAdj ? opponentAdjustedByTeam(byTeamAll, date, priors, 8, 25, ldelta) : null;
    for (const t of teams) {
      const pr = preByTeam[t];
      const tm = teamModelFor(t, pr, {
        played: adjMap ? adjMap[t] ?? [] : (byTeamAll[t] ?? []).filter((g) => g.date < date),
        transactions: transactions.filter((x) => x.date < date),
        alpha,
        paceAlpha,
        usePrev,
        seasonStart,
        refDate: date,
      });
      m[t] = { o: tm.modelOrtg, d: tm.modelDrtg, p: tm.paceActual, oa: tm.ortgActual, da: tm.drtgActual };
    }
    const vals = Object.values(m);
    const L = vals.reduce((s, v) => s + (v.oa + v.da) / 2, 0) / vals.length;
    const LP = vals.reduce((s, v) => s + v.p, 0) / vals.length || LEAGUE_AVG_PACE;
    const st = { m, L, LP };
    cache.set(date, st);
    return st;
  };

  // --- Kokoonpanot ---
  const lu = opts.lineups && opts.lineups.rows.length ? opts.lineups : null;
  const boxBy = new Map<string, GamePlayerRow[]>();
  const rosters: Record<string, { p: LineupPlayer; base: number }[]> = {};
  if (lu) {
    for (const r of lu.rows) {
      const k = `${r.date}|${r.team}`;
      (boxBy.get(k) ?? boxBy.set(k, []).get(k)!).push(r);
    }
    const scale = teamMinuteScale(lu.players);
    for (const p of lu.players) {
      if (!p.active) continue;
      const t = canonTeam(p.team) ?? p.team;
      const base = (Number(p.mpg_base) || 0) * (scale[t] ?? 1);
      if (base <= 0) continue;
      (rosters[p.team] ??= []).push({ p, base });
    }
  }
  const embedded: Record<string, number> = {}; // pelaaja -> E
  const lineupFor = (team: string, date: string): { o: number; d: number; out: string[] } | null => {
    if (!lu) return null;
    const box = boxBy.get(`${date}|${team}`);
    const roster = rosters[team];
    if (!box || !box.length || !roster) return null;
    const find = makePlayerFinder(box.map((r) => ({ name: r.player_name, active: r.did_play, mpg_base: r.did_play ? 1 : 0, row: r })));
    const st = roster.map(({ p, base }) => {
      const r = find(p.name) as any;
      const present = !!r?.row?.did_play;
      const key = `${team}|${p.name}`;
      return { p, base, present, key, E: ldelta ? 0 : embedded[key] ?? 0 };
    });
    let outBase = 0, outW = 0, presentBase = 0;
    for (const x of st) {
      if (!x.present) {
        outBase += x.base;
        outW += x.base * (1 - x.E);
      } else presentBase += x.base;
    }
    const redist = outBase > 0 ? outW / outBase : 1;
    let o = 0, d = 0;
    for (const x of st) {
      if (!x.present) {
        o += ((x.p.oepm * -x.base) / 48) * (1 - x.E);
        d += ((x.p.depm * -x.base) / 48) * (1 - x.E);
      } else if (x.E > 0.001) {
        o += ((x.p.oepm * x.base) / 48) * x.E;
        d += ((x.p.depm * x.base) / 48) * x.E;
      }
    }
    const fill = Math.max(0, 240 - presentBase);
    if (fill > 0.5) {
      o += ((REPL_O * fill) / 48) * redist;
      d += ((REPL_D * fill) / 48) * redist;
    }
    // Päivitä E tämän ottelun jälkeen (käytetään seuraavissa).
    for (const x of st) embedded[x.key] = alpha * (x.present ? 0 : 1) + (1 - alpha) * x.E;
    return { o, d, out: st.filter((x) => !x.present && x.base >= 10).map((x) => x.p.name) };
  };

  const out: BtGame[] = [];
  for (const g of played) {
    const st = stateAt(g.date);
    const h = st.m[g.home];
    const a = st.m[g.away];
    if (!h || !a) continue;
    const fh = fatigue(g.home, g.date);
    const fa = fatigue(g.away, g.date);
    const b2bCount = (fh === "b2b" ? 1 : 0) + (fa === "b2b" ? 1 : 0);
    const hp = h.p, ap = a.p;
    let pace = paceMethod === "excel" ? Math.max(hp, ap) * 0.6 + Math.min(hp, ap) * 0.4 : paceMethod === "average" ? (hp + ap) / 2 : hp + ap - st.LP;
    pace += b2bPace * b2bCount;
    const hca = homeAdv[g.home] ?? 0;
    const hB = fh === "b2b" ? b2bPen : fh === "3in4" ? p34 : 0;
    const aB = fa === "b2b" ? b2bPen : fa === "3in4" ? p34 : 0;
    const lh = lineupFor(g.home, g.date);
    const la = lineupFor(g.away, g.date);
    const hO = h.o + (lh?.o ?? 0), hD = h.d - (lh?.d ?? 0);
    const aO = a.o + (la?.o ?? 0), aD = a.d - (la?.d ?? 0);
    const predHome = (hO + aD - st.L) * (pace / 100) + hca / 2 - hB / 2 + aB / 2;
    const predAway = (aO + hD - st.L) * (pace / 100) - hca / 2 + hB / 2 - aB / 2;
    out.push({
      date: g.date,
      home: g.home,
      away: g.away,
      predHome,
      predAway,
      actHome: Number(g.home_score),
      actAway: Number(g.away_score),
      lineup: !!(lh && la),
      outHome: lh?.out ?? [],
      outAway: la?.out ?? [],
    });
  }
  if (!out.length) return null;

  const mean = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);
  const totErr = out.map((g) => g.actHome + g.actAway - (g.predHome + g.predAway));
  const marErr = out.map((g) => g.actHome - g.actAway - (g.predHome - g.predAway));
  const lastDate = out[out.length - 1].date;
  const cut = addDays(lastDate, -13);
  const rec = out.filter((g) => g.date >= cut);

  const per: Record<string, { s: number[]; a: number[]; m: number[] }> = {};
  for (const g of out) {
    const H = (per[g.home] ??= { s: [], a: [], m: [] });
    const A = (per[g.away] ??= { s: [], a: [], m: [] });
    H.s.push(g.actHome - g.predHome);
    H.a.push(g.actAway - g.predAway);
    H.m.push(g.actHome - g.actAway - (g.predHome - g.predAway));
    A.s.push(g.actAway - g.predAway);
    A.a.push(g.actHome - g.predHome);
    A.m.push(g.actAway - g.actHome - (g.predAway - g.predHome));
  }
  const teamsOut: BtTeam[] = Object.entries(per).map(([team, v]) => ({
    team,
    gp: v.s.length,
    scoredBias: mean(v.s),
    allowedBias: mean(v.a),
    totalBias: mean(v.s) + mean(v.a),
    marginBias: mean(v.m),
  }));

  return {
    games: out,
    n: out.length,
    nLineup: out.filter((g) => g.lineup).length,
    totalBias: mean(totErr),
    totalMae: mean(totErr.map(Math.abs)),
    marginBias: mean(marErr),
    marginMae: mean(marErr.map(Math.abs)),
    recent: rec.length
      ? {
          n: rec.length,
          totalBias: mean(rec.map((g) => g.actHome + g.actAway - (g.predHome + g.predAway))),
          marginBias: mean(rec.map((g) => g.actHome - g.actAway - (g.predHome - g.predAway))),
        }
      : null,
    teams: teamsOut,
  };
}
