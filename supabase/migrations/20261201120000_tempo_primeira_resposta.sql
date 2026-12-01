-- Tempo de primeira resposta (lead -> primeira mensagem enviada pela Orbia ou pelo vendedor).
-- ATENÇÃO: não aplicada em produção. Precisa da aprovação do Edivaldo.

alter table public.leads
  add column if not exists primeira_resposta_em  timestamptz,
  add column if not exists primeira_resposta_por text check (primeira_resposta_por in ('orbia', 'humano'));

comment on column public.leads.primeira_resposta_em is 'Quando o lead recebeu a primeira resposta (Orbia ou vendedor). Tempo = isto menos criado_em.';

-- Chamada só pelo webhook (service_role). Grava uma única vez, no lead de WhatsApp mais recente que ainda não foi respondido.
create or replace function public.registrar_primeira_resposta(p_cliente uuid, p_wa_id text, p_por text)
returns boolean
language plpgsql
security definer
set search_path to 'public', 'privado'
as $$
declare
  n int;
begin
  if p_por not in ('orbia', 'humano') then return false; end if;
  update public.leads l
     set primeira_resposta_em = now(), primeira_resposta_por = p_por
   where l.id = (
     select id from public.leads
      where cliente_id = p_cliente and canal = 'whatsapp' and wa_id = p_wa_id
      order by criado_em desc limit 1
   ) and l.primeira_resposta_em is null;
  get diagnostics n = row_count;
  return n > 0;
end $$;

revoke all on function public.registrar_primeira_resposta(uuid, text, text) from public, anon, authenticated;
grant execute on function public.registrar_primeira_resposta(uuid, text, text) to service_role;

-- Resumo para o painel: respeita o RLS de quem chama (security invoker).
create or replace function public.tempo_primeira_resposta(p_cliente uuid, p_dias int default 30)
returns table (por text, leads int, mediana_seg numeric, p90_seg numeric, ate_5min_pct numeric)
language sql
stable
security invoker
as $$
  with t as (
    select primeira_resposta_por as por,
           extract(epoch from (primeira_resposta_em - criado_em)) as seg
      from public.leads
     where cliente_id = p_cliente and canal = 'whatsapp'
       and primeira_resposta_em is not null
       and criado_em >= now() - make_interval(days => p_dias)
  )
  select coalesce(por, 'todos'), count(*)::int,
         round((percentile_cont(0.5) within group (order by seg))::numeric, 1),
         round((percentile_cont(0.9) within group (order by seg))::numeric, 1),
         round(100.0 * count(*) filter (where seg <= 300) / count(*), 1)
    from t group by rollup (por);
$$;
