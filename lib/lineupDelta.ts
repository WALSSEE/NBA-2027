// Ottelukohtainen kokoonpanon vaikutus täyteen kokoonpanoon nähden (ESPN box score:
// kuka pelasi). Poissaolijan vaikutus = −EPM × oletusminuutit / 48; hänen minuuttinsa
// pelaa korvaavan tason pelaaja (REPL_O / REPL_D). Ei EWMA-upotusta (E = 0): tätä
// käytetään vastustajakorjauksessa, jossa ottelun luvut suhteutetaan molempien
// joukkueiden sen illan kokoonpanoon ja malli oppii täyden kokoonpanon tason.
// Palauttaa { o, d }: o > 0 = hyökkäys parempi kuin täydellä kokoonpanolla, d > 0 = puolustus parempi.
import { teamMinuteScale, canonTeam, makePlayerFinder } from "@/lib/prevSeason";
import { REPL_O, REPL_D } from "@/lib/availability";

export type LdPlayer = { team: string; name: string; oepm: number; depm: number; mpg_base: number; active: boolean };
export type LdRow = { date: string; team: string; player_name: string; did_play: boolean };

export function makeLineupDelta(players: LdPlayer[], rows: LdRow[]) {
  const boxBy = new Map<string, LdRow[]>();
  for (const r of rows) {
    const k = `${r.date}|${r.team}`;
    (boxBy.get(k) ?? boxBy.set(k, []).get(k)!).push(r);
  }
  const scale = teamMinuteScale(players as any);
  const rosters: Record<string, { p: LdPlayer; base: number }[]> = {};
  for (const p of players) {
    if (!p.active) continue;
    const t = canonTeam(p.team) ?? p.team;
    const base = (Number(p.mpg_base) || 0) * (scale[t] ?? 1);
    if (base <= 0) continue;
    (rosters[p.team] ??= []).push({ p, base });
  }
  const cache = new Map<string, { o: number; d: number } | null>();
  return (team: string, date: string): { o: number; d: number } | null => {
    const key = `${date}|${team}`;
    if (cache.has(key)) return cache.get(key)!;
    const box = boxBy.get(key);
    const roster = rosters[team];
    let res: { o: number; d: number } | null = null;
    if (box && box.length && roster) {
      const find = makePlayerFinder(box.map((r) => ({ name: r.player_name, active: r.did_play, mpg_base: r.did_play ? 1 : 0, row: r })));
      let o = 0;
      let d = 0;
      let outMin = 0;
      for (const { p, base } of roster) {
        const r = find(p.name) as any;
        // Ei box scoressa lainkaan = ei joukkueessa vielä / siirretty → ei lasketa poissaoloksi.
        if (!r?.row) continue;
        if (!r.row.did_play) {
          o -= ((Number(p.oepm) || 0) * base) / 48;
          d -= ((Number(p.depm) || 0) * base) / 48;
          outMin += base;
        }
      }
      if (outMin > 0) {
        o += (REPL_O * outMin) / 48;
        d += (REPL_D * outMin) / 48;
      }
      res = { o, d };
    }
    cache.set(key, res);
    return res;
  };
}
