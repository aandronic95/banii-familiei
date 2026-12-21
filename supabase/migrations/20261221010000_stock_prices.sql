-- Acțiuni / ETF: prețul de piață al unei acțiuni (luat automat după simbol, ex. NVDA), ca valoarea = bucăți × preț
alter table public.investments add column if not exists price numeric(18,6) check (price is null or price >= 0);
alter table public.investments add column if not exists price_at timestamptz;
alter table public.investments add column if not exists price_currency text;
