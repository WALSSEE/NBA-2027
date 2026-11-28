"use client";

// NBA Cup -välilehti: syötä jatkopelien bracket, ja jokainen mahdollinen ottelu
// lasketaan Matchup-laskurin logiikalla (sama projectPair-laskenta: malli +
// nykyiset kokoonpanot/poissaolot + tehokkuussäätö). Puolivälierissä ylempi
// siemen pelaa kotona joukkueen omalla kotiedulla; välierät ja finaali
// oletuksena neutraalilla kentällä. Bracket tallentuu app_settings.cup-avaimeen.

import { useEffect, useState } from "react";
import { teamLogoUrl } from "@/lib/nbaAssets";
import { fairOdds, gameProbabilities, normCdf } from "@/lib/probability";

type Proj = { homePts: number; awayPts: number; margin: number; total: number };

export type CupViewProps = {
  teams: { team: string; home_adv: number | null }[];
  project: (home: string, away: string, neutral: boolean) => Proj | null;
  marginSd: number;
  totalSd: number;
  secret: string;
  loading: boolean;
};

// Paikat: [W1, W4, W2, W3, E1, E4, E2, E3]
const SLOT_LABEL = ["Länsi 1", "Länsi 4", "Länsi 2", "Länsi 3", "Itä 1", "Itä 4", "Itä 2", "Itä 3"];
const SLOT_SEED = [1, 4, 2, 3, 1, 4, 2, 3];
const DEFAULT_SLOTS = [
  "Dallas Mavericks",
  "San Antonio Spurs",
  "Portland Trail Blazers",
  "Memphis Grizzlies",
  "Detroit Pistons",
  "Boston Celtics",
  "Atlanta Hawks",
  "Philadelphia 76ers",
];
const QF_PAIRS: [number, number][] = [
  [0, 1],
  [2, 3],
  [4, 5],
  [6, 7],
];

type Lines = Record<string, { spread: string; total: string }>;
type CupSettings = { slots: string[]; neutralLate: boolean; lines: Lines };

const short = (t: string) => t.split(" ").pop() ?? t;
const sg = (x: number) => `${x > 0 ? "+" : ""}${x.toFixed(1)}`;
const pc = (p: number) => `${(p * 100).toFixed(1)} %`;
const num = (s: string | undefined) => {
  if (!s || !s.trim()) return null;
  const v = Number(s.replace(",", "."));
  return Number.isFinite(v) ? v : null;
};

function Logo({ team, size = 20 }: { team: string; size?: number }) {
  const url = teamLogoUrl(team);
  if (!url) return null;
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={url} alt="" width={size} height={size} style={{ objectFit: "contain", verticalAlign: "middle" }} />;
}

export default function CupView({ teams, project, marginSd, totalSd, secret, loading }: CupViewProps) {
  const [cfg, setCfg] = useState<CupSettings>({ slots: DEFAULT_SLOTS, neutralLate: true, lines: {} });
  const [loaded, setLoaded] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  useEffect(() => {
    (async () => {
      try {
        const j = await fetch("/api/settings").then((r) => r.json());
        const c = j?.settings?.cup;
        if (c && Array.isArray(c.slots) && c.slots.length === 8) {
          setCfg({ slots: c.slots, neutralLate: c.neutralLate !== false, lines: c.lines && typeof c.lines === "object" ? c.lines : {} });
        }
      } catch {
        // oletusbracket
      } finally {
        setLoaded(true);
      }
    })();
  }, []);

  const cfgJson = JSON.stringify(cfg);
  useEffect(() => {
    if (!loaded) return;
    if (!secret) {
      setMsg("Lisää CRON_SECRET Matchup-sivulla, niin bracket tallentuu kaikille laitteille.");
      return;
    }
    const t = setTimeout(async () => {
      try {
        const res = await fetch("/api/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
          body: JSON.stringify({ key: "cup", value: JSON.parse(cfgJson) }),
        });
        setMsg(res.ok ? `Bracket tallennettu ${new Date().toLocaleTimeString("fi-FI", { hour: "2-digit", minute: "2-digit" })}.` : `Tallennus epäonnistui (${res.status}).`);
      } catch (e: any) {
        setMsg(`Tallennus epäonnistui: ${e?.message ?? e}`);
      }
    }, 1000);
    return () => clearTimeout(t);
  }, [cfgJson, loaded, secret]);

  const slots = cfg.slots;
  const seedOf = (team: string) => SLOT_SEED[slots.indexOf(team)] ?? 9;

  // Ottelu: koti/vieras. Puolivälierä = ylempi siemen kotona. Myöhemmät kierrokset
  // neutraalisti, tai (valinnalla) ylempi siemen kotona.
  function game(a: string, b: string, round: "qf" | "late") {
    let home = a;
    let away = b;
    let neutral = false;
    if (round === "late") {
      neutral = cfg.neutralLate;
      if (!neutral && seedOf(b) < seedOf(a)) {
        home = b;
        away = a;
      }
    }
    const pr = project(home, away, neutral);
    if (!pr) return null;
    const pHome = normCdf(pr.margin / marginSd);
    return { home, away, neutral, pr, pHome };
  }
  const pBeats = (a: string, b: string, round: "qf" | "late") => {
    const g = game(a, b, round);
    if (!g) return 0.5;
    return g.home === a ? g.pHome : 1 - g.pHome;
  };

  const valid = slots.every((s) => teams.some((t) => t.team === s)) && new Set(slots).size === 8;

  // Etenemistodennäköisyydet (tarkka laskenta kaikista poluista).
  const qfWin: Record<string, number> = {};
  const sfWin: Record<string, number> = {};
  const champ: Record<string, number> = {};
  if (valid) {
    for (const [i, j] of QF_PAIRS) {
      const p = pBeats(slots[i], slots[j], "qf");
      qfWin[slots[i]] = p;
      qfWin[slots[j]] = 1 - p;
    }
    const semis: [number[], number[]][] = [
      [[0, 1], [2, 3]],
      [[4, 5], [6, 7]],
    ];
    for (const [x, y] of semis) {
      for (const [mine, theirs] of [
        [x, y],
        [y, x],
      ]) {
        for (const i of mine) {
          const t = slots[i];
          sfWin[t] = qfWin[t] * theirs.reduce((s, k) => s + qfWin[slots[k]] * pBeats(t, slots[k], "late"), 0);
        }
      }
    }
    const west = [0, 1, 2, 3].map((i) => slots[i]);
    const east = [4, 5, 6, 7].map((i) => slots[i]);
    for (const t of west) champ[t] = sfWin[t] * east.reduce((s, o) => s + sfWin[o] * pBeats(t, o, "late"), 0);
    for (const t of east) champ[t] = sfWin[t] * west.reduce((s, o) => s + sfWin[o] * pBeats(t, o, "late"), 0);
  }

  const card = { background: "#111827", border: "1px solid #1f2937", borderRadius: 12, padding: 14, marginBottom: 14 };
  const input = { background: "#1e293b", color: "#e2e8f0", border: "1px solid #334155", borderRadius: 6, padding: "4px 6px", fontSize: 12 };
  const th = { padding: "4px 8px", color: "#94a3b8", fontWeight: 500, textAlign: "right" as const, whiteSpace: "nowrap" as const };
  const td = { padding: "4px 8px", textAlign: "right" as const, whiteSpace: "nowrap" as const };

  function setSlot(i: number, team: string) {
    const s = [...slots];
    s[i] = team;
    setCfg({ ...cfg, slots: s });
  }
  function setLine(key: string, field: "spread" | "total", v: string) {
    const cur = cfg.lines[key] ?? { spread: "", total: "" };
    setCfg({ ...cfg, lines: { ...cfg.lines, [key]: { ...cur, [field]: v } } });
  }

  // Yksittäisen ottelun rivi (puolivälierä tai mahdollinen jatkopari).
  // Kutsutaan funktiona (ei komponenttina), jotta syöttökentät eivät menetä fokusta.
  function gameRow(a: string, b: string, round: "qf" | "late", reach?: number) {
    const g = game(a, b, round);
    if (!g) return null;
    const key = `${g.home}|${g.away}`;
    const ln = cfg.lines[key];
    const sp = num(ln?.spread);
    const tot = num(ln?.total);
    const pr = gameProbabilities({ margin: g.pr.margin, total: g.pr.total, marginSd, totalSd, spreadLine: sp, totalLine: tot });
    return (
      <tr key={`${a}-${b}`} style={{ borderTop: "1px solid #1e293b" }}>
        <td style={{ ...td, textAlign: "left" }}>
          <Logo team={g.away} /> {short(g.away)} <span style={{ color: "#64748b" }}>{g.neutral ? "vs" : "@"}</span> <Logo team={g.home} /> {short(g.home)}
          {g.neutral && <span style={{ color: "#64748b", fontSize: 11 }}> (neutraali)</span>}
        </td>
        {reach !== undefined && <td style={{ ...td, color: "#64748b" }}>{pc(reach)}</td>}
        <td style={td}>
          {g.pr.awayPts.toFixed(1)}–{g.pr.homePts.toFixed(1)}
        </td>
        <td style={{ ...td, color: "#e2e8f0", fontWeight: 600 }}>
          {short(g.home)} {sg(-g.pr.margin)}
        </td>
        <td style={{ ...td, color: "#e2e8f0", fontWeight: 600 }}>{g.pr.total.toFixed(1)}</td>
        <td style={td}>
          {short(g.home)} {pc(g.pHome)} <span style={{ color: "#64748b" }}>({fairOdds(g.pHome)})</span>
        </td>
        <td style={td}>
          {short(g.away)} {pc(1 - g.pHome)} <span style={{ color: "#64748b" }}>({fairOdds(1 - g.pHome)})</span>
        </td>
        <td style={td}>
          <input value={ln?.spread ?? ""} onChange={(e) => setLine(key, "spread", e.target.value)} placeholder="koti ±" style={{ ...input, width: 54 }} />
          {pr.homeCover != null && <span style={{ marginLeft: 6, color: pr.homeCover > 0.5 ? "#4ade80" : "#f87171" }}>{pc(Math.max(pr.homeCover, 1 - pr.homeCover))} {pr.homeCover > 0.5 ? short(g.home) : short(g.away)}</span>}
        </td>
        <td style={td}>
          <input value={ln?.total ?? ""} onChange={(e) => setLine(key, "total", e.target.value)} placeholder="total" style={{ ...input, width: 54 }} />
          {pr.over != null && <span style={{ marginLeft: 6, color: "#e2e8f0" }}>{pr.over > 0.5 ? `O ${pc(pr.over)}` : `U ${pc(1 - (pr.over ?? 0))}`}</span>}
        </td>
      </tr>
    );
  }
  const head = (withReach: boolean) => (
    <thead>
      <tr>
        <th style={{ ...th, textAlign: "left" }}>Ottelu</th>
        {withReach && <th style={th}>Toteutuu</th>}
        <th style={th}>Pisteet</th>
        <th style={th}>Tasoitus</th>
        <th style={th}>Total</th>
        <th style={th}>Koti voittaa (reilu)</th>
        <th style={th}>Vieras voittaa (reilu)</th>
        <th style={th}>Markkina tasoitus</th>
        <th style={th}>Markkina total</th>
      </tr>
    </thead>
  );

  // Mahdolliset välierä- ja finaaliparit todennäköisyysjärjestyksessä.
  const latePairs: { a: string; b: string; reach: number; label: string }[] = [];
  if (valid) {
    const reachSf = (t: string) => qfWin[t];
    for (const [x, y, label] of [
      [[0, 1], [2, 3], "Länsi välierä"],
      [[4, 5], [6, 7], "Itä välierä"],
    ] as [number[], number[], string][]) {
      for (const i of x) for (const j of y) latePairs.push({ a: slots[i], b: slots[j], reach: reachSf(slots[i]) * reachSf(slots[j]), label });
    }
    for (const i of [0, 1, 2, 3]) for (const j of [4, 5, 6, 7]) latePairs.push({ a: slots[i], b: slots[j], reach: sfWin[slots[i]] * sfWin[slots[j]], label: "Finaali" });
  }

  return (
    <div style={{ padding: "20px clamp(12px, 3vw, 20px)", fontFamily: "system-ui", background: "#0f172a", color: "#e2e8f0", minHeight: "100vh", fontSize: 13 }}>
      <h2 style={{ fontSize: 18, margin: "0 0 4px" }}>NBA Cup — jatkopelit</h2>
      <div style={{ color: "#94a3b8", fontSize: 12, marginBottom: 14, maxWidth: 900, lineHeight: 1.5 }}>
        Laskenta on sama kuin Matchupissa: mallin taso + nykyiset kokoonpanot ja OUT-merkinnät + liigan tehokkuussäätö. Väsymystä
        (B2B) ei huomioida. Puolivälierissä ylempi siemen pelaa kotona omalla kotiedullaan. Muuta poissaoloja Matchup-sivulla, niin
        luvut päivittyvät tänne.
        {loading && <span style={{ color: "#fbbf24" }}> Ladataan mallia…</span>}
      </div>

      {/* Bracketin syöttö */}
      <div style={card}>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 8 }}>
          {slots.map((s, i) => (
            <label key={i} style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <span style={{ width: 52, color: "#94a3b8", fontSize: 12 }}>{SLOT_LABEL[i]}</span>
              <Logo team={s} />
              <select value={s} onChange={(e) => setSlot(i, e.target.value)} style={{ ...input, flex: 1 }}>
                {!teams.some((t) => t.team === s) && <option value={s}>{s}</option>}
                {teams.map((t) => (
                  <option key={t.team} value={t.team}>
                    {t.team}
                  </option>
                ))}
              </select>
            </label>
          ))}
        </div>
        <label style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 10, color: "#94a3b8", fontSize: 12 }}>
          <input type="checkbox" checked={cfg.neutralLate} onChange={(e) => setCfg({ ...cfg, neutralLate: e.target.checked })} />
          Välierät ja finaali neutraalilla kentällä (pois päältä: ylempi siemen kotona)
        </label>
        {!valid && <div style={{ color: "#f87171", marginTop: 8 }}>Valitse kahdeksan eri joukkuetta.</div>}
        {msg && <div style={{ color: "#64748b", marginTop: 6, fontSize: 11 }}>{msg}</div>}
      </div>

      {valid && (
        <>
          {/* Etenemistodennäköisyydet */}
          <div style={card}>
            <div style={{ fontWeight: 600, marginBottom: 8 }}>Etenemistodennäköisyydet</div>
            <div style={{ overflowX: "auto" }}>
              <table style={{ borderCollapse: "collapse", fontVariantNumeric: "tabular-nums" }}>
                <thead>
                  <tr>
                    <th style={{ ...th, textAlign: "left" }}>Joukkue</th>
                    <th style={th}>Välieriin</th>
                    <th style={th}>Finaaliin</th>
                    <th style={th}>Mestari</th>
                    <th style={th}>Reilu kerroin</th>
                  </tr>
                </thead>
                <tbody>
                  {[...slots]
                    .sort((a, b) => champ[b] - champ[a])
                    .map((t) => (
                      <tr key={t} style={{ borderTop: "1px solid #1e293b" }}>
                        <td style={{ ...td, textAlign: "left" }}>
                          <Logo team={t} /> {t} <span style={{ color: "#64748b", fontSize: 11 }}>{SLOT_LABEL[slots.indexOf(t)]}</span>
                        </td>
                        <td style={td}>{pc(qfWin[t])}</td>
                        <td style={td}>{pc(sfWin[t])}</td>
                        <td style={{ ...td, fontWeight: 600, color: "#e2e8f0" }}>{pc(champ[t])}</td>
                        <td style={{ ...td, color: "#94a3b8" }}>{fairOdds(champ[t])}</td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Puolivälierät */}
          <div style={card}>
            <div style={{ fontWeight: 600, marginBottom: 8 }}>Puolivälierät</div>
            <div style={{ overflowX: "auto" }}>
              <table style={{ borderCollapse: "collapse", fontVariantNumeric: "tabular-nums" }}>
                {head(false)}
                <tbody>
                  {QF_PAIRS.map(([i, j]) => (
                    gameRow(slots[i], slots[j], "qf")
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Mahdolliset jatko-ottelut */}
          {["Länsi välierä", "Itä välierä", "Finaali"].map((label) => (
            <div key={label} style={card}>
              <div style={{ fontWeight: 600, marginBottom: 8 }}>{label} — mahdolliset parit</div>
              <div style={{ overflowX: "auto" }}>
                <table style={{ borderCollapse: "collapse", fontVariantNumeric: "tabular-nums" }}>
                  {head(true)}
                  <tbody>
                    {latePairs
                      .filter((p) => p.label === label)
                      .sort((x, y) => y.reach - x.reach)
                      .map((p) => (
                        gameRow(p.a, p.b, "late", p.reach)
                      ))}
                  </tbody>
                </table>
              </div>
            </div>
          ))}
        </>
      )}
    </div>
  );
}
