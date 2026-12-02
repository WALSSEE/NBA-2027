"use client";

// Props-välilehti: pelaajavetojen ennusteet (minuutit × per minuutti -taso ×
// käyttöaste × tempo), over/under-todennäköisyydet bookkerien linjoille ja
// paperivetojen seuranta CLV:n kanssa. Laskenta: lib/props.ts.

import { Fragment, useEffect, useMemo, useState } from "react";
import { teamLogoUrl } from "@/lib/nbaAssets";
import {
  MARKETS,
  STAT_KEYS,
  baseFor,
  clvEv,
  ev,
  indexLogs,
  leagueRates,
  nameKey,
  overUnder,
  projectTeam,
  usDate,
  type BoxLog,
  type PlayerProj,
  type StatKey,
} from "@/lib/props";
import { looseKey, canonTeam, teamMinuteScale } from "@/lib/prevSeason";

type Player = { id: string; team: string; name: string; mpg_base: number; active: boolean; out_since: string | null; out_until: string | null };
type Game = { date: string; home: string; away: string; season_type?: string; home_pace?: number | null; away_pace?: number | null; home_score?: number | null };
type PropLine = { player: string; market: string; book: string; bookTitle: string; point: number; over: number; under: number };
type PropEvent = { eventId: string; commence: string; home: string; away: string; props: PropLine[] };
type Bet = {
  id: string;
  date: string;
  commence: string | null;
  home: string | null;
  away: string | null;
  player: string;
  team: string | null;
  market: StatKey;
  side: "over" | "under";
  line: number;
  odds: number;
  book: string | null;
  stake: number;
  model_mean: number | null;
  model_p: number | null;
  model_phi: number | null;
  close_line: number | null;
  close_over: number | null;
  close_under: number | null;
  actual: number | null;
  result: string | null;
};

const PHI_KEY = "props_phi_v1";
const short = (t: string) => t.split(" ").pop() ?? t;
const pc = (p: number) => `${(p * 100).toFixed(1)} %`;
const sgPct = (x: number) => `${x > 0 ? "+" : ""}${(x * 100).toFixed(1)} %`;
const todayUs = () => usDate(new Date().toISOString());

function Logo({ team, size = 18 }: { team: string; size?: number }) {
  const url = teamLogoUrl(team);
  if (!url) return null;
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={url} alt="" width={size} height={size} style={{ objectFit: "contain", verticalAlign: "middle" }} />;
}

// Konsensuslinja: yleisin linja, paras over- ja under-hinta sillä linjalla.
function consensusLine(lines: PropLine[]) {
  if (!lines.length) return null;
  const cnt = new Map<number, number>();
  for (const l of lines) cnt.set(l.point, (cnt.get(l.point) ?? 0) + 1);
  const point = Array.from(cnt.entries()).sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0];
  const same = lines.filter((l) => l.point === point);
  const bestO = same.reduce((a, b) => (b.over > a.over ? b : a));
  const bestU = same.reduce((a, b) => (b.under > a.under ? b : a));
  const pin = lines.find((l) => l.book === "pinnacle");
  return { point, n: same.length, books: lines.length, bestO, bestU, pin };
}

export default function PropsPage() {
  const [date, setDate] = useState(todayUs());
  const [open, setOpen] = useState<null | { team: string; name: string; stat: StatKey }>(null);
  const [usePrev, setUsePrev] = useState(false);
  const [games, setGames] = useState<Game[]>([]);
  const [players, setPlayers] = useState<Player[]>([]);
  const [logs, setLogs] = useState<BoxLog[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [odds, setOdds] = useState<PropEvent[]>([]);
  const [oddsMsg, setOddsMsg] = useState<string | null>(null);
  const [oddsBusy, setOddsBusy] = useState(false);
  const [secret, setSecret] = useState("");
  const [outOv, setOutOv] = useState<Record<string, boolean>>({});
  // Ottelukohtaiset minuutit: sama tallennus kuin Matchupissa (app_settings.game_minutes, pelaajan id:llä).
  const [minStore, setMinStore] = useState<Record<string, Record<string, number>>>({});
  const [minStoreLoaded, setMinStoreLoaded] = useState(false);
  const [minDirty, setMinDirty] = useState(0);
  const [phi, setPhi] = useState<Record<StatKey, number>>(() => Object.fromEntries(STAT_KEYS.map((k) => [k, MARKETS[k].phi])) as Record<StatKey, number>);
  const [bets, setBets] = useState<Bet[]>([]);
  const [betMsg, setBetMsg] = useState<string | null>(null);
  const [boxMsg, setBoxMsg] = useState<string | null>(null);
  const [boxBusy, setBoxBusy] = useState(false);
  const [calib, setCalib] = useState<null | { n: number; rows: { k: StatKey; mae: number; maeAvg: number; bias: number; phi: number }[]; minMae: number }>(null);
  const [tab, setTab] = useState<"proj" | "bets" | "calib">("proj");

  useEffect(() => {
    try {
      setSecret(localStorage.getItem("cron_secret") ?? "");
      const p = JSON.parse(localStorage.getItem(PHI_KEY) ?? "null");
      if (p && typeof p === "object") setPhi((cur) => ({ ...cur, ...p }));
    } catch {
      // ei tallennusta
    }
  }, []);

  async function loadLogs() {
    const g = await fetch("/api/game-players?stats=1").then((r) => r.json());
    if (g.error) throw new Error(g.error);
    setLogs((g.rows ?? []).map((r: any) => ({ ...r, minutes: Number(r.minutes) || 0 })));
  }
  async function loadBets() {
    try {
      const j = await fetch("/api/props/bets").then((r) => r.json());
      if (j.error) setBetMsg(j.error);
      setBets(j.bets ?? []);
    } catch (e: any) {
      setBetMsg(`Seurannan haku epäonnistui: ${e?.message ?? e}`);
    }
  }
  useEffect(() => {
    (async () => {
      try {
        const [s, p, pr] = await Promise.all([
          fetch("/api/schedule").then((r) => r.json()),
          fetch("/api/players/import").then((r) => r.json()),
          fetch("/api/prev-season").then((r) => r.json()).catch(() => ({ rows: [] })),
        ]);
        setUsePrev((pr?.rows ?? []).length > 0);
        setGames(s.games ?? []);
        try {
          const st = await fetch("/api/settings").then((r) => r.json());
          const gm = st?.settings?.game_minutes;
          if (gm && typeof gm === "object") setMinStore(gm);
        } catch {
          // ei tallennettuja minuutteja
        }
        setMinStoreLoaded(true);
        setPlayers(p.players ?? []);
        await loadLogs();
      } catch (e: any) {
        setError(e?.message ?? String(e));
      } finally {
        setLoading(false);
      }
      loadBets();
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Minuuttimuutosten tallennus (yhdistetään tietokannan versioon, jottei Matchupin muutokset katoa).
  useEffect(() => {
    if (!minStoreLoaded || !secret || !minDirty) return;
    const t = setTimeout(async () => {
      try {
        const cut = new Date(Date.now() - 21 * 86400000).toISOString().slice(0, 10);
        const cur = await fetch("/api/settings").then((r) => r.json()).catch(() => null);
        const db = (cur?.settings?.game_minutes ?? {}) as Record<string, Record<string, number>>;
        const merged: Record<string, Record<string, number>> = {};
        for (const [d, v] of Object.entries(db)) if (d >= cut) merged[d] = v;
        merged[date] = minStore[date] ?? {};
        for (const d of Object.keys(merged)) if (!Object.keys(merged[d]).length) delete merged[d];
        await fetch("/api/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
          body: JSON.stringify({ key: "game_minutes", value: merged }),
        });
      } catch {
        // seuraava muutos yrittää uudelleen
      }
    }, 1500);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [minDirty]);
  function setPlayerMin(id: string, v: number | null) {
    setMinStore((st) => {
      const day = { ...(st[date] ?? {}) };
      if (v == null) delete day[id];
      else day[id] = Math.max(0, v);
      return { ...st, [date]: day };
    });
    setMinDirty((n) => n + 1);
  }

  const league = useMemo(() => leagueRates(logs), [logs]);
  // Sama minuuttiskaalaus kuin Matchupissa (uusi rakenne: roolipainot skaalataan 240:een).
  const minuteScale = useMemo(() => (usePrev ? teamMinuteScale(players as any) : {}) as Record<string, number>, [usePrev, players]);
  const findLogs = useMemo(() => indexLogs(logs), [logs]);
  const hasStats = logs.some((l) => l.pts != null);

  // Joukkueiden tempo (15 viimeisintä ottelua ennen päivää) ja liigan keskitaso.
  const paceOf = useMemo(() => {
    const byTeam = new Map<string, { d: string; p: number }[]>();
    for (const g of games) {
      if (g.season_type === "pre" || g.home_pace == null) continue;
      (byTeam.get(g.home) ?? byTeam.set(g.home, []).get(g.home)!).push({ d: g.date, p: Number(g.home_pace) });
      (byTeam.get(g.away) ?? byTeam.set(g.away, []).get(g.away)!).push({ d: g.date, p: Number(g.away_pace ?? g.home_pace) });
    }
    return (team: string, before: string) => {
      const xs = (byTeam.get(team) ?? []).filter((x) => x.d < before).slice(-15);
      return xs.length ? xs.reduce((s, x) => s + x.p, 0) / xs.length : null;
    };
  }, [games]);

  const dayGames = useMemo(
    () => games.filter((g) => g.date === date && g.season_type !== "pre").sort((a, b) => a.home.localeCompare(b.home)),
    [games, date]
  );

  const inStint = (p: Player, d: string) => !!p.out_since && d >= p.out_since && (!p.out_until || d < p.out_until);
  const pkey = (team: string, name: string) => `${date}|${team}|${name}`;

  function rosterFor(team: string, opp: string): (PlayerProj & { id: string; fromStore: boolean })[] {
    const roster = players
      .filter((p) => p.team === team)
      .map((p) => {
        // Oletusminuutit samalla tavalla kuin Matchupissa: mpg_base (vain aktiiviset) × joukkueen skaalaus 240:een.
        const ct = canonTeam(p.team);
        const defMin = Math.round((p.active ? Number(p.mpg_base) || 0 : 0) * (ct ? minuteScale[ct] ?? 1 : 1) * 10) / 10;
        const base = baseFor(findLogs(p.name), date, league, defMin);
        const k = pkey(team, p.name);
        const mOv = minStore[date]?.[p.id];
        // Matchupissa syötetty minuuttimäärä ratkaisee (0 = ei pelaa); muuten OUT-merkintä.
        const out = outOv[k] ?? (mOv != null ? mOv === 0 : inStint(p, date) || defMin <= 0);
        return { id: p.id, name: p.name, base, out, defMin, minOverride: mOv != null && mOv > 0 ? mOv : null };
      })
      .filter((r) => r.defMin > 0 || r.minOverride != null);
    // Jos joukkueen minuutteja on muokattu Matchupissa, käytetään niitä sellaisenaan (kuten Matchup).
    const exact = roster.some((r) => minStore[date]?.[r.id] != null);
    const tp = paceOf(team, date);
    const op = paceOf(opp, date);
    const paceFactor = tp && op ? (tp + op) / 2 / tp : 1;
    const ids = new Map(roster.map((r) => [r.name, r.id]));
    return projectTeam(roster, paceFactor, exact)
      .map((p) => ({ ...p, id: ids.get(p.name) ?? "", fromStore: minStore[date]?.[ids.get(p.name) ?? ""] != null }))
      .sort((a, b) => Number(a.out) - Number(b.out) || b.min - a.min);
  }

  // Kertoimet pelaajittain (nimi → markkina → linjat).
  const oddsIndex = useMemo(() => {
    const exact = new Map<string, { ev: PropEvent; lines: Record<string, PropLine[]> }>();
    const loose = new Map<string, { ev: PropEvent; lines: Record<string, PropLine[]> }[]>();
    for (const e of odds) {
      const per = new Map<string, Record<string, PropLine[]>>();
      for (const l of e.props) {
        const rec = per.get(l.player) ?? per.set(l.player, {}).get(l.player)!;
        (rec[l.market] ??= []).push(l);
      }
      per.forEach((lines, name) => {
        const v = { ev: e, lines };
        exact.set(nameKey(name), v);
        const lk = looseKey(name);
        if (lk) (loose.get(lk) ?? loose.set(lk, []).get(lk)!).push(v);
      });
    }
    return (name: string) => exact.get(nameKey(name)) ?? ((loose.get(looseKey(name) ?? "") ?? []).length === 1 ? loose.get(looseKey(name) ?? "")![0] : undefined);
  }, [odds]);

  async function fetchOdds(refresh = false) {
    setOddsBusy(true);
    setOddsMsg(null);
    try {
      const j = await fetch(`/api/props/odds?date=${date}${refresh ? "&refresh=1" : ""}`).then((r) => r.json());
      if (j.error) throw new Error(j.error);
      setOdds(j.events ?? []);
      const n = (j.events ?? []).reduce((s: number, e: PropEvent) => s + e.props.length, 0);
      setOddsMsg(
        `${(j.events ?? []).length} ottelua, ${n} linjaa (${j.regions})${j.cached ? " · välimuistista" : ""} · krediittejä jäljellä ${j.remaining ?? "?"}` +
          (j.saved ? ` · ${j.saved}` : "") +
          (j.errors?.length ? ` · virheitä: ${j.errors.join("; ")}` : "")
      );
    } catch (e: any) {
      setOddsMsg(e?.message ?? String(e));
    } finally {
      setOddsBusy(false);
    }
  }

  async function refreshBox() {
    if (!secret) {
      setBoxMsg("Vaatii CRON_SECRETin (alla).");
      return;
    }
    setBoxBusy(true);
    let total = 0;
    try {
      for (let i = 0; i < 40; i++) {
        const res = await fetch("/api/cron/update-boxscores", { headers: { Authorization: `Bearer ${secret}` } });
        const j = await res.json().catch(() => ({}));
        if (!res.ok || !j.ok) {
          setBoxMsg(`Virhe: ${j.error ?? res.status}`);
          break;
        }
        total += j.rows ?? 0;
        setBoxMsg(`Haetaan... ${total} pelaajariviä, ${j.remainingDates} päivää jäljellä`);
        if (!j.remainingDates || !j.processedDates) {
          setBoxMsg(`Valmis: ${total} pelaajariviä päivitetty.`);
          break;
        }
      }
      await loadLogs();
    } catch (e: any) {
      setBoxMsg(`Virhe: ${e?.message ?? e}`);
    } finally {
      setBoxBusy(false);
    }
  }

  async function track(p: PlayerProj, team: string, ev0: PropEvent, side: "over" | "under", line: PropLine, prob: number, market: StatKey) {
    if (!secret) {
      setBetMsg("Seuranta vaatii CRON_SECRETin (alla).");
      return;
    }
    const res = await fetch("/api/props/bets", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
      body: JSON.stringify({
        action: "add",
        bet: {
          date,
          event_id: ev0.eventId,
          commence: ev0.commence,
          home: ev0.home,
          away: ev0.away,
          player: line.player,
          team,
          market,
          side,
          line: line.point,
          odds: side === "over" ? line.over : line.under,
          book: line.book,
          model_mean: Math.round(p.mean[market] * 100) / 100,
          model_p: Math.round(prob * 1000) / 1000,
          model_phi: phi[market],
        },
      }),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) setBetMsg(`Tallennus epäonnistui: ${j.error ?? res.status}`);
    else {
      setBetMsg(`Seurannassa: ${line.player} ${side === "over" ? "O" : "U"} ${line.point} ${MARKETS[market].short} @ ${side === "over" ? line.over : line.under} (${line.bookTitle})`);
      loadBets();
    }
  }
  async function delBet(id: string) {
    if (!secret) return;
    await fetch("/api/props/bets", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
      body: JSON.stringify({ action: "delete", id }),
    });
    loadBets();
  }

  // Kalibrointi: viimeiset N päivää, kokoonpanot jälkikäteen (kuka pelasi), vain sitä ennen pelatut ottelut.
  function runCalib(days = 21) {
    const dates = Array.from(new Set(logs.filter((l) => l.pts != null).map((l) => l.date))).sort();
    const use = dates.slice(-days);
    const acc: Record<string, { se: number; mu: number; ae: number; aeAvg: number; bias: number; n: number }> = {};
    for (const k of STAT_KEYS) acc[k] = { se: 0, mu: 0, ae: 0, aeAvg: 0, bias: 0, n: 0 };
    let minAe = 0;
    let minN = 0;
    for (const d of use) {
      const day = logs.filter((l) => l.date === d && l.pts != null);
      const teams = Array.from(new Set(day.map((l) => l.team)));
      for (const team of teams) {
        const tl = day.filter((l) => l.team === team);
        const opp = tl[0]?.home === team ? tl[0]?.away : tl[0]?.home;
        const roster = tl
          .map((l) => ({ name: l.player_name, base: baseFor(findLogs(l.player_name), d, league), out: !l.did_play, minOverride: null, log: l }))
          .filter((r) => r.base.baseMin >= 3 || r.log.did_play);
        const tp = paceOf(team, d);
        const op = opp ? paceOf(opp, d) : null;
        const proj = projectTeam(roster, tp && op ? (tp + op) / 2 / tp : 1);
        proj.forEach((p, i) => {
          const r = roster[i];
          if (!r.log.did_play || r.base.games < 3) return;
          minAe += Math.abs(r.log.minutes - p.min);
          minN++;
          for (const k of STAT_KEYS) {
            const a = Number(r.log[k]) || 0;
            const mu = Math.max(0.05, p.mean[k]);
            acc[k].se += (a - mu) ** 2;
            acc[k].mu += mu;
            acc[k].ae += Math.abs(a - mu);
            acc[k].aeAvg += Math.abs(a - r.base.avg[k]);
            acc[k].bias += a - mu;
            acc[k].n++;
          }
        });
      }
    }
    const rows = STAT_KEYS.map((k) => {
      const x = acc[k];
      return { k, mae: x.ae / Math.max(1, x.n), maeAvg: x.aeAvg / Math.max(1, x.n), bias: x.bias / Math.max(1, x.n), phi: x.mu > 0 ? x.se / x.mu : MARKETS[k].phi };
    });
    setCalib({ n: acc.pts.n, rows, minMae: minAe / Math.max(1, minN) });
  }
  function applyPhi() {
    if (!calib) return;
    const p = Object.fromEntries(calib.rows.map((r) => [r.k, Math.round(Math.max(1, r.phi) * 100) / 100])) as Record<StatKey, number>;
    setPhi(p);
    try {
      localStorage.setItem(PHI_KEY, JSON.stringify(p));
    } catch {
      // ei tallennusta
    }
  }

  // Avatun pelaajan over/under-taulukko: linjat ennusteen ympäriltä (+ bookkerien linja, jos haettu).
  function lineDetail(p: PlayerProj, team: string, stat: StatKey) {
    const mu = p.mean[stat];
    const f = phi[stat];
    const span = stat === "pts" ? 4 : stat === "fg3m" ? 2 : 3;
    const center = Math.floor(mu);
    const set = new Set<number>();
    for (let i = -span; i <= span; i++) {
      const l = center + i + 0.5;
      if (l > 0) set.add(l);
    }
    const o = oddsIndex(p.name);
    const bookLines = o?.lines[stat] ?? [];
    const c = consensusLine(bookLines);
    if (c) set.add(c.point);
    const lineList = Array.from(set).sort((a, b) => a - b);
    const fair = (x: number) => (x > 0.001 ? (1 / x).toFixed(2) : "—");
    return (
      <div>
        <div style={{ color: "#94a3b8", fontSize: 12, marginBottom: 6 }}>
          {p.name} · {MARKETS[stat].label}: ennuste <strong style={{ color: "#e2e8f0" }}>{mu.toFixed(1)}</strong> ({p.min.toFixed(0)} min) · kauden ka.{" "}
          {p.base.avg[stat].toFixed(1)} ({p.base.games} peliä)
        </div>
        <table style={{ borderCollapse: "collapse", fontVariantNumeric: "tabular-nums" }}>
          <thead>
            <tr>
              <th style={{ ...th, textAlign: "left" }}>Linja</th>
              <th style={th}>Over</th>
              <th style={th}>Under</th>
              <th style={th}>Reilu O / U</th>
              {c && <th style={th}>Bookkeri</th>}
            </tr>
          </thead>
          <tbody>
            {lineList.map((l) => {
              const pr = overUnder(l, mu, f);
              const isBook = c && l === c.point;
              const evO = isBook ? ev(pr.over, pr.push, c!.bestO.over) : null;
              const evU = isBook ? ev(pr.under, pr.push, c!.bestU.under) : null;
              const strong = (x: number) => (x >= 0.55 ? "#4ade80" : x <= 0.45 ? "#94a3b8" : "#e2e8f0");
              return (
                <tr key={l} style={{ borderTop: "1px solid #1e293b", background: isBook ? "#1e3a2f" : undefined }}>
                  <td style={{ ...td, textAlign: "left", fontWeight: isBook ? 700 : 400 }}>
                    {l}
                    {isBook && <span style={{ color: "#4ade80", fontSize: 10 }}> markkina</span>}
                  </td>
                  <td style={{ ...td, color: strong(pr.over) }}>{pc(pr.over)}</td>
                  <td style={{ ...td, color: strong(pr.under) }}>{pc(pr.under)}</td>
                  <td style={{ ...td, color: "#64748b" }}>
                    {fair(pr.over)} / {fair(pr.under)}
                  </td>
                  {c && (
                    <td style={td}>
                      {isBook && o && (
                        <span>
                          O {c!.bestO.over.toFixed(2)} <span style={{ color: evO! > 0 ? "#4ade80" : "#64748b" }}>({sgPct(evO!)})</span> · U {c!.bestU.under.toFixed(2)}{" "}
                          <span style={{ color: evU! > 0 ? "#4ade80" : "#64748b" }}>({sgPct(evU!)})</span>{" "}
                          <button onClick={() => track(p, team, o.ev, "over", c!.bestO, pr.over, stat)} style={{ ...btn, padding: "1px 6px", fontSize: 11 }}>
                            +O
                          </button>{" "}
                          <button onClick={() => track(p, team, o.ev, "under", c!.bestU, pr.under, stat)} style={{ ...btn, padding: "1px 6px", fontSize: 11 }}>
                            +U
                          </button>
                        </span>
                      )}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  }

  const card = { background: "#111827", border: "1px solid #1f2937", borderRadius: 12, padding: 14, marginBottom: 14 };
  const input = { background: "#1e293b", color: "#e2e8f0", border: "1px solid #334155", borderRadius: 6, padding: "4px 6px", fontSize: 12 };
  const btn = { ...input, cursor: "pointer", padding: "5px 10px" };
  const th = { padding: "4px 6px", color: "#94a3b8", fontWeight: 500, textAlign: "right" as const, whiteSpace: "nowrap" as const, fontSize: 11 };
  const td = { padding: "4px 6px", textAlign: "right" as const, whiteSpace: "nowrap" as const };
  const tabBtn = (t: typeof tab, label: string) => (
    <button onClick={() => setTab(t)} style={{ ...btn, background: tab === t ? "#2563eb" : "#1e293b", border: "none" }}>
      {label}
    </button>
  );

  // Seurannan yhteenveto.
  const settled = bets.filter((b) => b.result === "win" || b.result === "loss" || b.result === "push");
  const profit = settled.reduce((s, b) => s + (b.result === "win" ? (b.odds - 1) * b.stake : b.result === "loss" ? -b.stake : 0), 0);
  const staked = settled.reduce((s, b) => s + b.stake, 0);
  const clvs = bets
    .map((b) =>
      clvEv({ side: b.side, line: Number(b.line), odds: Number(b.odds), closeLine: b.close_line, closeOver: b.close_over, closeUnder: b.close_under, mean: Number(b.model_mean) || Number(b.line), phi: Number(b.model_phi) || MARKETS[b.market]?.phi || 1.5 })
    )
    .filter((x): x is NonNullable<typeof x> => !!x);
  const avgClv = clvs.length ? clvs.reduce((s, x) => s + x.ev, 0) / clvs.length : null;
  const beatClose = clvs.length ? clvs.filter((x) => x.ev > 0).length / clvs.length : null;

  return (
    <div style={{ padding: "20px clamp(12px, 3vw, 20px)", fontFamily: "system-ui", background: "#0f172a", color: "#e2e8f0", minHeight: "100vh", fontSize: 13 }}>
      <h2 style={{ fontSize: 18, margin: "0 0 4px" }}>Props — pelaajavedot</h2>
      <div style={{ color: "#94a3b8", fontSize: 12, marginBottom: 12, maxWidth: 980, lineHeight: 1.5 }}>
        Ennusteet pisteille, levypalloille, syötöille ja kolmosille. Minuutit tulevat Matchupista (keltainen) tai mallista, poissaolot
        Matchupin OUT-merkinnöistä. Pelaa ensin paperilla ja seuraa CLV:tä.
      </div>
      {error && <div style={{ color: "#f87171", marginBottom: 10 }}>Virhe: {error}</div>}
      {!loading && !hasStats && (
        <div style={{ ...card, borderColor: "#92400e", color: "#fbbf24" }}>
          Box scoreista puuttuvat pelaajatilastot. Aja <code>supabase/add_props.sql</code> Supabasessa ja paina sitten "Päivitä box scoret".
        </div>
      )}

      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginBottom: 12 }}>
        {tabBtn("proj", "Ennusteet")}
        {tabBtn("bets", `Seuranta (${bets.length})`)}
        {tabBtn("calib", "Kalibrointi")}
        <span style={{ flex: 1 }} />
        <button onClick={refreshBox} disabled={boxBusy} style={btn}>
          {boxBusy ? "Haetaan..." : "Päivitä box scoret"}
        </button>
        <input
          type="password"
          placeholder="CRON_SECRET"
          value={secret}
          onChange={(e) => {
            setSecret(e.target.value);
            try {
              localStorage.setItem("cron_secret", e.target.value);
            } catch {}
          }}
          style={{ ...input, width: 120 }}
        />
      </div>
      {boxMsg && <div style={{ color: "#94a3b8", fontSize: 12, marginBottom: 8 }}>{boxMsg}</div>}

      {loading && <div style={{ color: "#64748b" }}>Ladataan...</div>}

      {!loading && tab === "proj" && (
        <>
          <div style={{ ...card, display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center", padding: 10 }}>
            <input type="date" value={date} onChange={(e) => { setDate(e.target.value); setOpen(null); }} style={input} />
            <button onClick={() => fetchOdds(false)} disabled={oddsBusy} style={btn} title="Bookkerien linjat näkyvät avatussa pelaajassa (kuluttaa krediittejä)">
              {oddsBusy ? "Haetaan..." : odds.length ? "Päivitä kertoimet" : "Hae kertoimet"}
            </button>
            <span style={{ color: "#64748b", fontSize: 11 }}>Klikkaa lukua, niin näet over/under-todennäköisyydet linjoille.</span>
          </div>
          {oddsMsg && <div style={{ color: "#94a3b8", fontSize: 12, marginBottom: 8 }}>{oddsMsg}</div>}
          {betMsg && <div style={{ color: "#4ade80", fontSize: 12, marginBottom: 8 }}>{betMsg}</div>}
          {dayGames.length === 0 && <div style={{ color: "#64748b" }}>Ei otteluita tälle päivälle.</div>}

          {dayGames.map((g) => (
            <div key={`${g.home}-${g.away}`} style={card}>
              <div style={{ fontWeight: 600, marginBottom: 6 }}>
                <Logo team={g.away} /> {short(g.away)} @ <Logo team={g.home} /> {short(g.home)}
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(340px, 1fr))", gap: 14 }}>
                {[g.away, g.home].map((team) => {
                  const opp = team === g.home ? g.away : g.home;
                  const rows = rosterFor(team, opp);
                  const playing = rows.filter((r) => !r.out && r.min >= 1);
                  const outs = rows.filter((r) => r.out);
                  return (
                    <div key={team}>
                      <div style={{ color: "#94a3b8", fontSize: 12, marginBottom: 4 }}>
                        <Logo team={team} size={16} /> {team}
                        {(() => {
                          const tot = rows.reduce((a, r) => a + (r.out ? 0 : r.min), 0);
                          const manual = rows.some((r) => r.fromStore);
                          return (
                            <span style={{ color: Math.abs(tot - 240) > 3 ? "#f87171" : "#64748b", fontSize: 11 }}>
                              {" "}
                              · {tot.toFixed(0)}/240 min {manual ? "(Matchupista)" : "(oletus)"}
                            </span>
                          );
                        })()}
                      </div>
                      <table style={{ borderCollapse: "collapse", fontVariantNumeric: "tabular-nums", width: "100%" }}>
                        <thead>
                          <tr>
                            <th style={{ ...th, textAlign: "left" }}>Pelaaja</th>
                            <th style={th}>Min</th>
                            {STAT_KEYS.map((k) => (
                              <th key={k} style={th}>
                                {MARKETS[k].short}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {playing.map((p) => {
                            const isOpen = open?.team === team && open?.name === p.name;
                            return (
                              <Fragment key={p.name}>
                                <tr style={{ borderTop: "1px solid #1e293b", background: isOpen ? "#172033" : undefined }}>
                                  <td style={{ ...td, textAlign: "left", color: "#e2e8f0" }}>
                                    {p.name}
                                    {p.usage.pts > 1.02 && <span style={{ color: "#fbbf24", fontSize: 10 }} title="Käyttöaste nousee poissaolojen takia"> ↑</span>}
                                  </td>
                                  <td style={{ ...td, color: p.fromStore ? "#fbbf24" : "#94a3b8" }} title={p.fromStore ? "Matchupissa syötetty" : "Mallin ennuste"}>
                                    {p.min.toFixed(0)}
                                  </td>
                                  {STAT_KEYS.map((k) => {
                                    const sel = isOpen && open?.stat === k;
                                    return (
                                      <td key={k} style={td}>
                                        <button
                                          onClick={() => setOpen(sel ? null : { team, name: p.name, stat: k })}
                                          style={{
                                            background: sel ? "#2563eb" : "transparent",
                                            color: "#e2e8f0",
                                            border: "1px solid " + (sel ? "#2563eb" : "#1e293b"),
                                            borderRadius: 5,
                                            padding: "2px 7px",
                                            cursor: "pointer",
                                            fontSize: 13,
                                            fontVariantNumeric: "tabular-nums",
                                          }}
                                        >
                                          {p.mean[k].toFixed(1)}
                                        </button>
                                      </td>
                                    );
                                  })}
                                </tr>
                                {isOpen && open && (
                                  <tr>
                                    <td colSpan={2 + STAT_KEYS.length} style={{ padding: "6px 6px 10px", background: "#172033" }}>
                                      {lineDetail(p, team, open.stat)}
                                    </td>
                                  </tr>
                                )}
                              </Fragment>
                            );
                          })}
                        </tbody>
                      </table>
                      {outs.length > 0 && (
                        <div style={{ color: "#64748b", fontSize: 11, marginTop: 4 }}>
                          Poissa: {outs.map((o) => o.name).join(", ")}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </>
      )}

      {!loading && tab === "bets" && (
        <div style={card}>
          <div style={{ display: "flex", gap: 16, flexWrap: "wrap", marginBottom: 10 }}>
            <span>Vetoja {bets.length} · ratkenneet {settled.length}</span>
            <span>
              Saldo {settled.filter((b) => b.result === "win").length}–{settled.filter((b) => b.result === "loss").length}
              {settled.some((b) => b.result === "push") ? `–${settled.filter((b) => b.result === "push").length}` : ""}
            </span>
            <span style={{ color: profit >= 0 ? "#4ade80" : "#f87171" }}>
              {profit >= 0 ? "+" : ""}
              {profit.toFixed(2)} u{staked > 0 ? ` (ROI ${sgPct(profit / staked)})` : ""}
            </span>
            <span>CLV (EV closella): {avgClv != null ? <strong style={{ color: avgClv >= 0 ? "#4ade80" : "#f87171" }}>{sgPct(avgClv)}</strong> : "—"}</span>
            <span>Voitti closen: {beatClose != null ? pc(beatClose) : "—"}</span>
            <button onClick={loadBets} style={btn}>
              Päivitä closet ja tulokset
            </button>
          </div>
          <div style={{ color: "#64748b", fontSize: 11, marginBottom: 8 }}>
            Close = viimeisin haettu linja ennen ottelun alkua (sama kirja, muuten konsensus). Hae kertoimet uudelleen juuri ennen pelien
            alkua, niin close on tarkka. Tulokset täydentyvät, kun box scoret on päivitetty.
          </div>
          {betMsg && <div style={{ color: "#f87171", fontSize: 12 }}>{betMsg}</div>}
          <div style={{ overflowX: "auto" }}>
            <table style={{ borderCollapse: "collapse", fontVariantNumeric: "tabular-nums", width: "100%" }}>
              <thead>
                <tr>
                  <th style={{ ...th, textAlign: "left" }}>Pvm</th>
                  <th style={{ ...th, textAlign: "left" }}>Pelaaja</th>
                  <th style={th}>Veto</th>
                  <th style={th}>Kerroin</th>
                  <th style={th}>Malli</th>
                  <th style={th}>EV (malli)</th>
                  <th style={th}>Close</th>
                  <th style={th}>CLV</th>
                  <th style={th}>Tulos</th>
                  <th style={th}></th>
                </tr>
              </thead>
              <tbody>
                {bets.map((b) => {
                  const cl = clvEv({ side: b.side, line: Number(b.line), odds: Number(b.odds), closeLine: b.close_line, closeOver: b.close_over, closeUnder: b.close_under, mean: Number(b.model_mean) || Number(b.line), phi: Number(b.model_phi) || 1.5 });
                  const mEv = b.model_p != null ? Number(b.model_p) * Number(b.odds) - 1 : null;
                  return (
                    <tr key={b.id} style={{ borderTop: "1px solid #1e293b" }}>
                      <td style={{ ...td, textAlign: "left", color: "#64748b" }}>{b.date.slice(5)}</td>
                      <td style={{ ...td, textAlign: "left" }}>
                        {b.player} <span style={{ color: "#64748b", fontSize: 11 }}>{b.team ? short(b.team) : ""}</span>
                      </td>
                      <td style={td}>
                        {b.side === "over" ? "O" : "U"} {Number(b.line)} {MARKETS[b.market]?.short ?? b.market}
                      </td>
                      <td style={td}>
                        {Number(b.odds).toFixed(2)} <span style={{ color: "#64748b", fontSize: 10 }}>{b.book ?? ""}</span>
                      </td>
                      <td style={td}>{b.model_mean != null ? Number(b.model_mean).toFixed(1) : ""}</td>
                      <td style={td}>{mEv != null ? sgPct(mEv) : ""}</td>
                      <td style={td}>
                        {b.close_line != null ? (
                          <>
                            {Number(b.close_line)} <span style={{ color: "#64748b", fontSize: 10 }}>{Number(b.close_over).toFixed(2)}/{Number(b.close_under).toFixed(2)}</span>
                          </>
                        ) : (
                          <span style={{ color: "#475569" }}>—</span>
                        )}
                      </td>
                      <td style={{ ...td, color: cl ? (cl.ev >= 0 ? "#4ade80" : "#f87171") : "#475569" }}>{cl ? sgPct(cl.ev) : "—"}</td>
                      <td style={{ ...td, color: b.result === "win" ? "#4ade80" : b.result === "loss" ? "#f87171" : "#94a3b8" }}>
                        {b.result ? `${b.result === "win" ? "W" : b.result === "loss" ? "L" : b.result === "push" ? "P" : "mit."} ${b.actual ?? ""}` : "—"}
                      </td>
                      <td style={td}>
                        <button onClick={() => delBet(b.id)} style={{ ...btn, padding: "1px 6px", fontSize: 11 }} title="Poista">
                          ×
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {!loading && tab === "calib" && (
        <div style={card}>
          <div style={{ color: "#94a3b8", fontSize: 12, marginBottom: 10, maxWidth: 900, lineHeight: 1.5 }}>
            Takautuva testi viimeisiltä 21 pelipäivältä: ennuste vain sitä ennen pelatuilla otteluilla, kokoonpanot sen mukaan kuka oikeasti
            pelasi. Vertailu kauden keskiarvoon (naiivi ennuste). φ = toteutunut varianssi / ennuste — käytetään over/under-todennäköisyyksissä.
          </div>
          <button onClick={() => runCalib(21)} style={{ ...btn, background: "#2563eb", border: "none" }} disabled={!hasStats}>
            Aja kalibrointi
          </button>{" "}
          {calib && (
            <button onClick={applyPhi} style={btn}>
              Käytä sovitettuja φ-arvoja
            </button>
          )}
          {calib && (
            <div style={{ marginTop: 12, overflowX: "auto" }}>
              <div style={{ color: "#94a3b8", fontSize: 12, marginBottom: 6 }}>
                {calib.n} pelaaja-ottelua · minuuttiennusteen MAE {calib.minMae.toFixed(1)} min
              </div>
              <table style={{ borderCollapse: "collapse", fontVariantNumeric: "tabular-nums" }}>
                <thead>
                  <tr>
                    <th style={{ ...th, textAlign: "left" }}>Markkina</th>
                    <th style={th}>MAE malli</th>
                    <th style={th}>MAE kauden ka.</th>
                    <th style={th}>Bias (tot. − malli)</th>
                    <th style={th}>φ sovitettu</th>
                    <th style={th}>φ käytössä</th>
                  </tr>
                </thead>
                <tbody>
                  {calib.rows.map((r) => (
                    <tr key={r.k} style={{ borderTop: "1px solid #1e293b" }}>
                      <td style={{ ...td, textAlign: "left" }}>{MARKETS[r.k].label}</td>
                      <td style={{ ...td, color: r.mae <= r.maeAvg ? "#4ade80" : "#f87171" }}>{r.mae.toFixed(2)}</td>
                      <td style={td}>{r.maeAvg.toFixed(2)}</td>
                      <td style={td}>{r.bias >= 0 ? "+" : ""}{r.bias.toFixed(2)}</td>
                      <td style={td}>{r.phi.toFixed(2)}</td>
                      <td style={td}>{phi[r.k].toFixed(2)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
