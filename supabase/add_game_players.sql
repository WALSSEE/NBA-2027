-- Ottelukohtaiset kokoonpanot (ESPN box score): kuka pelasi ja minuutit.
-- Käytetään Teams-sivun takautuvassa testissä. Aja kerran Supabasen SQL Editorissa.
create table if not exists game_players (
  id uuid primary key default gen_random_uuid(),
  date date not null,
  home text not null,
  away text not null,
  team text not null,
  player_name text not null,
  espn_id text,
  minutes numeric not null default 0,
  did_play boolean not null default false,
  starter boolean not null default false,
  reason text,
  created_at timestamptz default now(),
  unique (date, team, player_name)
);
create index if not exists game_players_date_idx on game_players (date);
