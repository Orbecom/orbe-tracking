-- 1) Push no PWA: inscrições dos aparelhos dos usuários.
-- 2) RLS ligado nas duas tabelas do schema privado que estavam sem proteção (sem grants para anon/authenticated hoje;
--    service_role e funções SECURITY DEFINER continuam funcionando, pois ignoram o RLS).
-- ATENÇÃO: não aplicada em produção até a publicação.

create table if not exists public.push_inscricoes (
  id        bigint generated always as identity primary key,
  user_id   uuid not null references auth.users (id) on delete cascade,
  endpoint  text not null unique,
  p256dh    text not null,
  auth      text not null,
  criado_em timestamptz not null default now()
);
alter table public.push_inscricoes enable row level security;

drop policy if exists push_proprias_select on public.push_inscricoes;
create policy push_proprias_select on public.push_inscricoes for select to authenticated using (user_id = auth.uid());
drop policy if exists push_proprias_delete on public.push_inscricoes;
create policy push_proprias_delete on public.push_inscricoes for delete to authenticated using (user_id = auth.uid());
revoke all on public.push_inscricoes from anon, authenticated;
grant select, delete on public.push_inscricoes to authenticated;

-- Salvar a inscrição do aparelho (se o aparelho já era de outro usuário, passa para quem entrou agora)
create or replace function public.salvar_push(p_endpoint text, p_p256dh text, p_auth text)
returns void
language plpgsql
security definer
set search_path to 'public'
as $$
begin
  if auth.uid() is null then raise exception 'Faça login.'; end if;
  insert into public.push_inscricoes (user_id, endpoint, p256dh, auth)
  values (auth.uid(), p_endpoint, p_p256dh, p_auth)
  on conflict (endpoint) do update set user_id = auth.uid(), p256dh = excluded.p256dh, auth = excluded.auth;
end $$;
revoke all on function public.salvar_push(text, text, text) from public, anon;
grant execute on function public.salvar_push(text, text, text) to authenticated;

alter table privado.orbia_chaves     enable row level security;
alter table privado.fb_login_sessao  enable row level security;
