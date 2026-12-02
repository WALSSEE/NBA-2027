// Pelaajavetojen (props) malli.
//   ennuste = minuutit × per minuutti -taso × käyttöastekorjaus × tempokorjaus
// Minuutit ja per minuutti -tasot painotetusta kauden datasta (uusimmat painavat
// enemmän), tasot kutistettu kohti liigan keskitasoa pienellä otoksella.
// Jakauma: negatiivinen binomi (varianssi = φ × keskiarvo), φ markkinakohtainen.
// Ei käytetä osumaprosentteja, koti/vieras- tai B2B-splittejä: ne ovat lähes kohinaa.

import { normalizePlayerName } from "@/lib/parseTransactions";
import { looseKey } from "@/lib/prevSeason";

export type StatKey = "pts" | "reb" | "ast" | "fg3m";

export const MARKETS: Record<StatKey, { label: string; short: string; api: string; phi: number; usage: number }> = {
  pts: { label: "Pisteet", short: "PTS", api: "player_points", phi: 2.0, usage: 0.5 },
  reb: { label: "Levypallot", short: "REB", api: "player_rebounds", phi: 1.35, usage: 0.15 },
  ast: { label: "Syötöt", short: "AST", api: "player_assists", phi: 1.3, usage: 0.35 },
  fg3m: { label: "Kolmoset", short: "3PM", api: "player_threes", phi: 1.2, usage: 0.4 },
};
export const STAT_KEYS: StatKey[] = ["pts", "reb", "ast", "fg3m"];
export const MARKET_BY_API: Record<string, StatKey> = Object.fromEntries(STAT_KEYS.map((k) => [MARKETS[k].api, k])) as Record<string, StatKey>;

export type BoxLog = {
  date: string;
  home?: string;
  away?: string;
  team: string;
  player_name: string;
  minutes: number;
  did_play: boolean;
  pts: number | null;
  reb: number | null;
  ast: number | null;
  fg3m: number | null;
};

export const nameKey = (n: string) => normalizePlayerName(n);

// Lokit pelaajittain (nimen normalisointi + löysä avain sukunimi|etunimen alku).
export function indexLogs(logs: BoxLog[]) {
  const byName = new Map<string, BoxLog[]>();
  const byLoose = new Map<string, Set<string>>();
  for (const l of logs) {
    const k = nameKey(l.player_name);
    (byName.get(k) ?? byName.set(k, []).get(k)!).push(l);
    const lk = looseKey(l.player_name);
    if (lk) (byLoose.get(lk) ?? byLoose.set(lk, new Set()).get(lk)!).add(k);
  }
  byName.forEach((arr) => arr.sort((a, b) => a.date.localeCompare(b.date)));
  return (name: string): BoxLog[] => {
    const exact = byName.get(nameKey(name));
    if (exact) return exact;
    const cands = byLoose.get(looseKey(name) ?? "");
    if (cands && cands.size === 1) return byName.get(Array.from(cands)[0]) ?? [];
    return [];
  };
}

// Liigan per minuutti -tasot (rotaatiopelaajat, ≥ 10 min).
export function leagueRates(logs: BoxLog[]): Record<StatKey, number> {
  const sum: Record<string, number> = { pts: 0, reb: 0, ast: 0, fg3m: 0 };
  let min = 0;
  for (const l of logs) {
    if (!l.did_play || l.minutes < 10 || l.pts == null) continue;
    min += l.minutes;
    for (const k of STAT_KEYS) sum[k] += Number(l[k]) || 0;
  }
  const out = {} as Record<StatKey, number>;
  for (const k of STAT_KEYS) out[k] = min > 0 ? sum[k] / min : 0;
  return out;
}

export const MIN_DECAY = 0.88; // minuuttien painotus per peli (uusin = 1)
export const RATE_DECAY = 0.96; // per minuutti -tasojen painotus per peli
export const SHRINK_MIN = 120; // kutistus liigan tasoon: vastaa 120 minuutin otosta

export type BaseProj = {
  games: number;
  baseMin: number; // painotettu minuuttikeskiarvo pelatuista
  seasonMin: number;
  rate: Record<StatKey, number>; // per minuutti
  avg: Record<StatKey, number>; // kauden keskiarvo per peli (vertailuksi)
};

// Pelaajan lähtötaso ennen päivää `date` (vain sitä ennen pelatut ottelut).
export function baseFor(logs: BoxLog[], date: string, league: Record<StatKey, number>, fallbackMin = 0): BaseProj {
  const played = logs.filter((l) => l.date < date && l.did_play && l.pts != null);
  let wSum = 0;
  let mSum = 0;
  const rN: Record<string, number> = { pts: 0, reb: 0, ast: 0, fg3m: 0 };
  let rD = 0;
  const tot: Record<string, number> = { pts: 0, reb: 0, ast: 0, fg3m: 0 };
  let minTot = 0;
  for (let i = played.length - 1, age = 0; i >= 0; i--, age++) {
    const l = played[i];
    const wm = Math.pow(MIN_DECAY, age);
    wSum += wm;
    mSum += wm * l.minutes;
    const wr = Math.pow(RATE_DECAY, age);
    rD += wr * l.minutes;
    for (const k of STAT_KEYS) {
      rN[k] += wr * (Number(l[k]) || 0);
      tot[k] += Number(l[k]) || 0;
    }
    minTot += l.minutes;
  }
  const n = played.length;
  let baseMin = wSum > 0 ? mSum / wSum : 0;
  // Vähän pelejä: sekoitetaan kauden oletusminuutteihin (players.mpg_base).
  if (n < 5 && fallbackMin > 0) baseMin = (baseMin * n + fallbackMin * (5 - n)) / 5;
  const rate = {} as Record<StatKey, number>;
  const avg = {} as Record<StatKey, number>;
  for (const k of STAT_KEYS) {
    rate[k] = (rN[k] + SHRINK_MIN * league[k]) / (rD + SHRINK_MIN);
    avg[k] = n > 0 ? tot[k] / n : 0;
  }
  return { games: n, baseMin, seasonMin: n > 0 ? minTot / n : 0, rate, avg };
}

// defMin = oletusminuutit (Matchupin roolipaino), muuten lokien painotettu keskiarvo.
// exact = käytetään minuutteja sellaisenaan (Matchupissa käsin syötetty kokoonpano), ei skaalausta 240:een.
export type RosterEntry = { name: string; base: BaseProj; out: boolean; minOverride?: number | null; defMin?: number | null };
export type PlayerProj = { name: string; out: boolean; min: number; mean: Record<StatKey, number>; base: BaseProj; usage: Record<StatKey, number> };

// Joukkueen ottelukohtainen ennuste: poissaolijoiden minuutit jaetaan muille
// suhteessa omiin minuutteihin (max 42 min), käyttöastekorjaus poissaolijoiden
// osuudesta joukkueen tuotannosta, tempokorjaus ottelun ja joukkueen tempon suhteesta.
export function projectTeam(roster: RosterEntry[], paceFactor: number, exact = false): PlayerProj[] {
  const CAP = 42;
  const dm = (r: RosterEntry) => (r.defMin != null ? r.defMin : r.base.baseMin);
  const active = roster.filter((r) => !r.out);
  const min = new Map<string, number>();
  // Käsin asetetut minuutit kiinteinä, muut skaalataan 240:een (vain rotaatio ≥ 6 min skaalautuu).
  let fixed = 0;
  for (const r of active) if (r.minOverride != null) fixed += r.minOverride;
  const flex = active.filter((r) => r.minOverride == null);
  const scalable = exact ? [] : flex.filter((r) => dm(r) >= 6);
  const small = exact ? flex : flex.filter((r) => dm(r) < 6);
  for (const r of small) min.set(r.name, dm(r));
  const target = Math.max(0, 240 - fixed - small.reduce((s, r) => s + dm(r), 0));
  let pool = scalable.map((r) => ({ r, m: dm(r) }));
  // Skaalaus + katto iteratiivisesti.
  for (let it = 0; it < 6; it++) {
    const capped = pool.filter((x) => x.m >= CAP);
    const free = pool.filter((x) => x.m < CAP);
    const left = target - capped.length * CAP;
    const s = free.reduce((a, x) => a + x.m, 0);
    if (s <= 0) break;
    const k = left / s;
    pool = pool.map((x) => (x.m >= CAP ? { ...x, m: CAP } : { ...x, m: Math.min(CAP, x.m * k) }));
  }
  for (const x of pool) min.set(x.r.name, x.m);
  for (const r of active) if (r.minOverride != null) min.set(r.name, r.minOverride);

  // Poissaolijoiden osuus joukkueen tuotannosta (täydellä kokoonpanolla).
  const share = {} as Record<StatKey, number>;
  for (const k of STAT_KEYS) {
    let all = 0;
    let out = 0;
    for (const r of roster) {
      const v = dm(r) * r.base.rate[k];
      all += v;
      if (r.out) out += v;
    }
    share[k] = all > 0 ? out / all : 0;
  }
  return roster.map((r) => {
    const m = r.out ? 0 : min.get(r.name) ?? 0;
    const mean = {} as Record<StatKey, number>;
    const usage = {} as Record<StatKey, number>;
    for (const k of STAT_KEYS) {
      usage[k] = 1 + MARKETS[k].usage * share[k];
      mean[k] = m * r.base.rate[k] * usage[k] * paceFactor;
    }
    return { name: r.name, out: r.out, min: m, mean, base: r.base, usage };
  });
}

// --- Jakauma ---------------------------------------------------------------
// Negatiivinen binomi, varianssi = φ × μ (φ ≤ 1 → Poisson).
export function pmfArray(mean: number, phi: number, kMax: number): number[] {
  const out: number[] = new Array(kMax + 1).fill(0);
  if (!(mean > 0)) {
    out[0] = 1;
    return out;
  }
  if (phi <= 1.0001) {
    let p = Math.exp(-mean);
    out[0] = p;
    for (let k = 1; k <= kMax; k++) {
      p = (p * mean) / k;
      out[k] = p;
    }
    return out;
  }
  const r = mean / (phi - 1);
  const q = 1 / phi; // onnistumistodennäköisyys
  let p = Math.pow(q, r);
  out[0] = p;
  for (let k = 0; k < kMax; k++) {
    p = (p * (k + r)) / (k + 1) * (1 - q);
    out[k + 1] = p;
  }
  return out;
}

// P(over), P(under), P(push) linjalle (x.5 → ei pushia).
export function overUnder(line: number, mean: number, phi: number) {
  const kMax = Math.max(60, Math.ceil(mean * 4 + 20));
  const pmf = pmfArray(mean, phi, kMax);
  let under = 0;
  let push = 0;
  for (let k = 0; k <= kMax; k++) {
    if (k < line) under += pmf[k];
    else if (k === line) push += pmf[k];
  }
  const over = Math.max(0, 1 - under - push);
  return { over, under, push };
}

export const ev = (p: number, push: number, odds: number) => p * odds + push - 1;

// --- Normaalijakauma (CLV:n linjasiirtoon) --------------------------------
export function normCdf(x: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989423 * Math.exp((-x * x) / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return x > 0 ? 1 - p : p;
}
export function normInv(p: number): number {
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const pl = 0.02425;
  const q = Math.min(Math.max(p, 1e-9), 1 - 1e-9);
  if (q < pl) {
    const r = Math.sqrt(-2 * Math.log(q));
    return (((((c[0] * r + c[1]) * r + c[2]) * r + c[3]) * r + c[4]) * r + c[5]) / ((((d[0] * r + d[1]) * r + d[2]) * r + d[3]) * r + 1);
  }
  if (q > 1 - pl) {
    const r = Math.sqrt(-2 * Math.log(1 - q));
    return -(((((c[0] * r + c[1]) * r + c[2]) * r + c[3]) * r + c[4]) * r + c[5]) / ((((d[0] * r + d[1]) * r + d[2]) * r + d[3]) * r + 1);
  }
  const r = q - 0.5;
  const s = r * r;
  return ((((((a[0] * s + a[1]) * s + a[2]) * s + a[3]) * s + a[4]) * s + a[5]) * r) / (((((b[0] * s + b[1]) * s + b[2]) * s + b[3]) * s + b[4]) * s + 1);
}

// CLV: vedon arvo close-hinnalla. Close no-vig -todennäköisyys omalle puolelle;
// jos linja liikkui, siirretään normaalijakaumalla (sd = √(φ·μ)).
export function clvEv(opts: { side: "over" | "under"; line: number; odds: number; closeLine: number | null; closeOver: number | null; closeUnder: number | null; mean: number; phi: number }) {
  const { side, line, odds, closeLine, closeOver, closeUnder, mean, phi } = opts;
  if (closeLine == null || !closeOver || !closeUnder) return null;
  const io = 1 / closeOver;
  const iu = 1 / closeUnder;
  const pOverClose = io / (io + iu);
  const sd = Math.sqrt(Math.max(1, phi * Math.max(mean, 1)));
  // Over: alempi linja on parempi omalle puolelle.
  const zOver = normInv(pOverClose) + (closeLine - line) / sd;
  const pOver = normCdf(zOver);
  const p = side === "over" ? pOver : 1 - pOver;
  return { p, ev: p * odds - 1, pts: side === "over" ? closeLine - line : line - closeLine };
}

// Ottelupäivä USA:n itäisen ajan mukaan.
export function usDate(iso: string): string {
  return new Date(new Date(iso).getTime() - 5 * 3600 * 1000).toISOString().slice(0, 10);
}
