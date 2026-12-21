-- Impozitul pe dobândă: reținut automat (implicit 6%), cu procent pe tip de investiție (setările familiei)
-- și, la fiecare investiție, opțiunea „îl achit singur” sau un procent propriu
alter table public.investments add column if not exists tax_withheld boolean not null default true;
alter table public.investments add column if not exists tax_rate numeric(5,2) check (tax_rate is null or (tax_rate >= 0 and tax_rate <= 50));
alter table public.families add column if not exists tax_rates jsonb not null default '{}'::jsonb;
