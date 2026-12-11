-- Patch 3: services and combos may be offered at home only (no salon price).
alter table public.services alter column price_is drop not null;
alter table public.combos   alter column price_is drop not null;
