-- Erros de gravação do webhook (lead perdido não pode ficar em silêncio).
-- Só a service role (webhook) grava; ninguém lê pela API (RLS sem policies).
create table if not exists public.webhook_erros (
  id uuid primary key default gen_random_uuid(),
  criado_em timestamptz not null default now(),
  cliente_id uuid,
  canal text,
  etapa text not null,
  codigo text,
  mensagem text,
  contato text
);
alter table public.webhook_erros enable row level security;
revoke all on public.webhook_erros from anon, authenticated;
create index if not exists webhook_erros_criado_em_idx on public.webhook_erros (criado_em desc);
