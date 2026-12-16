// Joukkueen mallitaso ilman ottelukohtaista kokoonpanoa — sama laskenta kuin
// Matchup-laskurissa (lähtötaso + kesän muutos → EWMA pelatuista otteluista →
// kauden aikaiset siirrot → käsin tehdyt säädöt). Käyttävät Matchup ja Teams.

export type PlayedGame = { date: string; ortg: number; drtg: number; pace: number; opp?: string; home?: boolean };
export type TxRow = { team: string; date: string; delta_o: number | string | null; delta_d: number | string | null };

export const LEAGUE_AVG_PACE = 100;

export function ewma(prior: number, values: number[], alpha: number): number {
  let rating = prior;
  for (const v of values) rating = alpha * v + (1 - alpha) * rating;
  return rating;
}

// Pelatut runkosarjaottelut joukkueittain (harjoituspelit pois).
export function gamesByTeamFrom(games: any[]): Record<string, PlayedGame[]> {
  const map: Record<string, PlayedGame[]> = {};
  for (const g of games) {
    if (g.home_ortg == null || g.away_ortg == null || g.season_type === "pre") continue;
    (map[g.home] ??= []).push({ date: g.date, ortg: Number(g.home_ortg), drtg: Number(g.home_drtg ?? 0), pace: Number(g.home_pace ?? LEAGUE_AVG_PACE), opp: g.away, home: true });
    (map[g.away] ??= []).push({ date: g.date, ortg: Number(g.away_ortg), drtg: Number(g.away_drtg ?? 0), pace: Number(g.away_pace ?? LEAGUE_AVG_PACE), opp: g.home, home: false });
  }
  for (const k of Object.keys(map)) map[k].sort((a, b) => a.date.localeCompare(b.date));
  return map;
}

// --- Vastustajakorjaus -------------------------------------------------------
// Raa'at ottelukohtaiset luvut riippuvat vastustajasta: nopea joukkue näyttää
// hitaalta, jos se on pelannut paljon hitaita vastaan, ja sama ORTG/DRTG:lle.
// Korjattu havainto (joukkue t, vastustaja v):
//   ORTG' = ORTG − (D_v − L) − h·(koti ? 1 : −1)
//   DRTG' = DRTG − (O_v − L) + h·(koti ? 1 : −1)
//   pace' = pace − (P_v − LP)
// missä O/D/P ovat vastustajakorjattuja tasoja (ratkaistaan iteroimalla kaikille
// joukkueille yhtä aikaa, SRS-tyyliin), L/LP liigan keskiarvot ja h kotiedun
// osuus ORTG:ssä. Pienellä otoksella tasot kutistetaan lähtötason suhteelliseen
// eroon (K = otteluiden määrä, jolla lähtötaso painaa puolet).
// Vain ennen refDate-päivää pelatut ottelut; palauttaa korjatut havainnot EWMA:ta varten.
export function opponentAdjustedByTeam(
  byTeam: Record<string, PlayedGame[]>,
  refDate: string,
  prior: Record<string, { o: number; d: number; p: number }>,
  K = 8,
  iterations = 25,
  // Sen illan kokoonpano (lib/lineupDelta): kun annettu, ottelun luvut suhteutetaan
  // molempien joukkueiden kokoonpanoon → tulos on joukkueen täyden kokoonpanon taso.
  lineup?: ((team: string, date: string) => { o: number; d: number } | null) | null
): Record<string, PlayedGame[]> {
  const teams = Object.keys(byTeam);
  const before: Record<string, PlayedGame[]> = {};
  for (const t of teams) before[t] = (byTeam[t] ?? []).filter((g) => g.date < refDate);
  const all = teams.flatMap((t) => before[t]);
  if (!all.length) return before;
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  const L = mean(all.map((g) => g.ortg));
  const LP = mean(all.map((g) => g.pace));
  const homeO = all.filter((g) => g.home === true).map((g) => g.ortg);
  const awayO = all.filter((g) => g.home === false).map((g) => g.ortg);
  const h = homeO.length && awayO.length ? (mean(homeO) - mean(awayO)) / 2 : 0;

  // Lähtötason suhteelliset erot (liigan keskiarvo pois).
  const pts = teams.filter((t) => prior[t]);
  const pO = mean(pts.map((t) => prior[t].o));
  const pD = mean(pts.map((t) => prior[t].d));
  const pP = mean(pts.map((t) => prior[t].p));
  const rel: Record<string, { o: number; d: number; p: number }> = {};
  for (const t of teams) {
    const pr = prior[t];
    rel[t] = { o: pr ? pr.o - pO : 0, d: pr ? pr.d - pD : 0, p: pr ? pr.p - pP : 0 };
  }
  const priorRel = JSON.parse(JSON.stringify(rel)) as typeof rel;
  const sgn = (g: PlayedGame) => (g.home === true ? 1 : g.home === false ? -1 : 0);
  const Z = { o: 0, d: 0 };
  const adjOf = (t: string, g: PlayedGame) => {
    const v = g.opp && rel[g.opp] ? rel[g.opp] : { o: 0, d: 0, p: 0 };
    // Oma ja vastustajan kokoonpano (o/d > 0 = parempi kuin täydellä kokoonpanolla).
    const me = (lineup && lineup(t, g.date)) || Z;
    const op = (lineup && g.opp && lineup(g.opp, g.date)) || Z;
    // Vastustajan puolustus sinä iltana = D_v − op.d (DRTG: pienempi = parempi).
    return {
      o: g.ortg - me.o - (v.d - op.d) - h * sgn(g),
      d: g.drtg + me.d - (v.o + op.o) + h * sgn(g),
      p: g.pace - v.p,
    };
  };
  for (let it = 0; it < iterations; it++) {
    const next: typeof rel = {};
    for (const t of teams) {
      const gs = before[t];
      const n = gs.length;
      if (!n) {
        next[t] = priorRel[t];
        continue;
      }
      let so = 0;
      let sd = 0;
      let sp = 0;
      for (const g of gs) {
        const a = adjOf(t, g);
        so += a.o - L;
        sd += a.d - L;
        sp += a.p - LP;
      }
      const w = n / (n + K);
      next[t] = {
        o: w * (so / n) + (1 - w) * priorRel[t].o,
        d: w * (sd / n) + (1 - w) * priorRel[t].d,
        p: w * (sp / n) + (1 - w) * priorRel[t].p,
      };
    }
    // Keskitetään (summa 0), jottei taso ajelehdi.
    const cO = mean(teams.map((t) => next[t].o));
    const cD = mean(teams.map((t) => next[t].d));
    const cP = mean(teams.map((t) => next[t].p));
    for (const t of teams) rel[t] = { o: next[t].o - cO, d: next[t].d - cD, p: next[t].p - cP };
  }
  const out: Record<string, PlayedGame[]> = {};
  for (const t of teams) out[t] = before[t].map((g) => ({ ...g, ...(() => { const a = adjOf(t, g); return { ortg: a.o, drtg: a.d, pace: a.p }; })() }));
  return out;
}

// Lähtötasot vastustajakorjauksen kutistukseen (computePreseason(...).byTeam).
export function priorsFromPre(byTeam: Record<string, { ortgBlend: number; drtgBlend: number; paceBlend: number; offO: number; offD: number }>) {
  const out: Record<string, { o: number; d: number; p: number }> = {};
  for (const [t, pr] of Object.entries(byTeam)) out[t] = { o: pr.ortgBlend + pr.offO, d: pr.drtgBlend - pr.offD, p: pr.paceBlend };
  return out;
}

export function seasonStartFrom(games: any[]): string {
  return games.reduce((m: string, g: any) => (g.season_type !== "pre" && g.date && g.date < m ? g.date : m), "9999-12-31");
}

export type TeamAdj = { adj_ortg?: number | null; adj_drtg?: number | null; adj_pace?: number | null };

export type TeamModel = {
  gamesPlayed: number;
  ortgActual: number; // EWMA (ilman siirtoja ja säätöjä)
  drtgActual: number;
  paceActual: number; // EWMA + tempon säätö
  paceEwma: number;
  netO: number; // kauden aikaiset siirrot
  netD: number;
  adjO: number; // käsin säätö (Teams-sivu)
  adjD: number;
  adjPace: number;
  shift: number; // liigan tehokkuussäätö (ORTG kaikille)
  modelOrtg: number; // EWMA + siirrot + säätö + tehokkuussäätö
  modelDrtg: number;
};

// pr = computePreseason(...).byTeam[team]; usePrev = uusi rakenne (viime kauden minuutit käytössä).
export function teamModelFor(
  team: string,
  pr: { ortgBlend: number; drtgBlend: number; paceBlend: number; offO: number; offD: number },
  opts: {
    played: PlayedGame[];
    transactions: TxRow[];
    alpha: number;
    paceAlpha: number;
    usePrev: boolean;
    seasonStart: string;
    refDate: string; // ottelupäivä; siirtojen painotus pelien mukaan ennen tätä
    adj?: TeamAdj | null;
    ortgShift?: number;
  }
): TeamModel {
  const { played, transactions, alpha, paceAlpha, usePrev, seasonStart, refDate } = opts;
  const ortgActual = ewma(pr.ortgBlend + pr.offO, played.map((g) => g.ortg), alpha);
  const drtgActual = ewma(pr.drtgBlend - pr.offD, played.map((g) => g.drtg), alpha);
  const paceEwma = ewma(pr.paceBlend, played.map((g) => g.pace), paceAlpha);

  const net = { o: 0, d: 0 };
  if (!usePrev) {
    for (const tx of transactions) {
      if (tx.team !== team) continue;
      const decay = Math.pow(1 - alpha, played.filter((g) => g.date >= tx.date).length);
      net.o += (Number(tx.delta_o) || 0) * decay;
      net.d += (Number(tx.delta_d) || 0) * decay;
    }
  } else {
    const before = played.filter((g) => g.date < refDate);
    const wAll = Math.pow(1 - alpha, before.length);
    for (const tx of transactions) {
      if (tx.team !== team || tx.date < seasonStart) continue;
      const wSince = Math.pow(1 - alpha, before.filter((g) => g.date >= tx.date).length);
      net.o += (Number(tx.delta_o) || 0) * (wSince - wAll);
      net.d += (Number(tx.delta_d) || 0) * (wSince - wAll);
    }
  }
  const adjO = Number(opts.adj?.adj_ortg) || 0;
  const adjD = Number(opts.adj?.adj_drtg) || 0;
  const adjPace = Number(opts.adj?.adj_pace) || 0;
  const shift = Number(opts.ortgShift) || 0;
  return {
    gamesPlayed: played.length,
    ortgActual,
    drtgActual,
    paceActual: paceEwma + adjPace,
    paceEwma,
    netO: net.o,
    netD: net.d,
    adjO,
    adjD,
    adjPace,
    shift,
    modelOrtg: ortgActual + net.o + adjO + shift,
    modelDrtg: drtgActual - net.d + adjD,
  };
}

// Liigan tehokkuussäätö (app_settings: efficiency.ortgShift). Lisätään kaikkien
// joukkueiden ORTG:hen: muuttaa totaleita (2 × säätö × pace/100), ei tasoituksia.
export async function loadEfficiencyShift(): Promise<number> {
  try {
    const j = await fetch("/api/settings").then((r) => r.json());
    const v = Number(j?.settings?.efficiency?.ortgShift);
    return Number.isFinite(v) ? v : 0;
  } catch {
    return 0;
  }
}
