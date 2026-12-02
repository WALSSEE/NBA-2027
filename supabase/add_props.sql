-- Props-välilehti. Aja kerran Supabasen SQL Editorissa.

-- 1) Box scoren pelaajatilastot (pisteet, levypallot, syötöt, kolmoset, yritykset).
alter table game_players add column if not exists pts numeric;
alter table game_players add column if not exists reb numeric;
alter table game_players add column if not exists ast numeric;
alter table game_players add column if not exists fg3m numeric;
alter table game_players add column if not exists fg3a numeric;
alter table game_players add column if not exists fga numeric;
alter table game_players add column if not exists fta numeric;

-- 2) Pelaajavetojen kertoimet (viimeisin ennen ottelun alkua = close; ensimmäinen haettu = avaus).
create table if not exists prop_odds (
  id uuid primary key default gen_random_uuid(),
  event_id text not null,
  commence timestamptz not null,
  date date not null,
  player text not null,
  market text not null,
  book text not null,
  point numeric,
  over numeric,
  under numeric,
  open_point numeric,
  open_over numeric,
  open_under numeric,
  fetched_at timestamptz default now(),
  unique (event_id, player, market, book)
);
create index if not exists prop_odds_date_idx on prop_odds (date);

-- 3) Seuratut (paperi)vedot.
create table if not exists prop_bets (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz default now(),
  date date not null,
  event_id text,
  commence timestamptz,
  home text,
  away text,
  player text not null,
  team text,
  market text not null,
  side text not null,
  line numeric not null,
  odds numeric not null,
  book text,
  stake numeric not null default 1,
  model_mean numeric,
  model_p numeric,
  model_phi numeric,
  close_line numeric,
  close_over numeric,
  close_under numeric,
  actual numeric,
  result text
);
create index if not exists prop_bets_date_idx on prop_bets (date);
