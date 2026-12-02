-- Painel da Orbia: aba "Leads qualificados" (para quem não usa o Orbe Tracking).
-- Guarda o andamento do lead dentro do painel (orbia_status) e expõe duas funções para o painel.
-- O painel só vê leads da própria empresa (privado.eh_membro) e nunca altera o funil do Tracking (leads.status).
-- Idempotente. ATENÇÃO: não aplicada em produção.

alter table public.leads
  add column if not exists orbia_status text,
  add column if not exists orbia_qualificado_em timestamptz;

alter table public.leads drop constraint if exists leads_orbia_status_chk;
alter table public.leads add constraint leads_orbia_status_chk
  check (orbia_status is null or orbia_status in ('novo', 'em_contato', 'reuniao', 'fechado', 'perdido'));

-- Quando a Orbia registra a nota "Lead qualificado pela Orbia: ...", o lead entra na aba como "novo".
create or replace function privado.orbia_nota_qualificou() returns trigger
language plpgsql security definer set search_path = public, privado as $$
begin
  if new.texto like 'Lead qualificado pela Orbia:%' then
    update public.leads
       set orbia_status = coalesce(orbia_status, 'novo'),
           orbia_qualificado_em = coalesce(orbia_qualificado_em, new.criado_em, now())
     where id = new.lead_id;
  end if;
  return new;
end $$;
revoke all on function privado.orbia_nota_qualificou() from public, anon, authenticated;

drop trigger if exists orbia_nota_qualificou on public.lead_notas;
create trigger orbia_nota_qualificou after insert on public.lead_notas
  for each row execute function privado.orbia_nota_qualificou();

-- Leads que já foram qualificados antes desta migração: "novo" se a bolinha ainda existe, senão "em contato".
update public.leads l
   set orbia_qualificado_em = n.primeira,
       orbia_status = case
         when l.status = 'vendido' then 'fechado'
         when l.status = 'perdido' then 'perdido'
         when 'Reunião marcada' = any (coalesce(l.tags, '{}')) then 'reuniao'
         when 'Qualificado pela IA' = any (coalesce(l.tags, '{}')) then 'novo'
         else 'em_contato' end
  from (select lead_id, min(criado_em) as primeira from public.lead_notas
         where texto like 'Lead qualificado pela Orbia:%' group by lead_id) n
 where n.lead_id = l.id and l.orbia_status is null;

-- Lista da aba: leads qualificados da empresa, com o resumo da Orbia.
create or replace function public.orbia_leads_qualificados(p_cliente uuid) returns jsonb
language plpgsql stable security definer set search_path = public, privado as $$
begin
  if not privado.eh_membro(p_cliente) then raise exception 'Sem acesso'; end if;
  return coalesce((
    select jsonb_agg(x order by (x->>'status' = 'novo') desc, x->>'qualificado_em' desc)
    from (
      select jsonb_build_object(
        'id', l.id,
        'nome', coalesce(nullif(l.nome, ''), l.wa_id),
        'telefone', l.wa_id,
        'status', l.orbia_status,
        'qualificado_em', l.orbia_qualificado_em,
        'tags', coalesce(l.tags, '{}'),
        'resumo', (select regexp_replace(n.texto, '^Lead qualificado pela Orbia:\s*', '')
                     from public.lead_notas n
                    where n.lead_id = l.id and n.texto like 'Lead qualificado pela Orbia:%'
                    order by n.criado_em desc limit 1)
      ) as x
      from public.leads l
      where l.cliente_id = p_cliente and l.orbia_status is not null
      limit 500
    ) q
  ), '[]'::jsonb);
end $$;

-- Muda o andamento do lead na aba. Não mexe em venda nem em etapa do Tracking.
create or replace function public.orbia_definir_status_lead(p_lead uuid, p_status text) returns text
language plpgsql security definer set search_path = public, privado as $$
declare l public.leads;
begin
  select * into l from public.leads where id = p_lead;
  if l.id is null or not privado.eh_membro(l.cliente_id) or l.orbia_status is null then raise exception 'Lead não encontrado'; end if;
  if p_status not in ('novo', 'em_contato', 'reuniao', 'fechado', 'perdido') then raise exception 'Status inválido'; end if;
  update public.leads
     set orbia_status = p_status,
         tags = case when p_status <> 'novo' then array_remove(coalesce(tags, '{}'), 'Qualificado pela IA') else tags end
   where id = l.id;
  return p_status;
end $$;

revoke all on function public.orbia_leads_qualificados(uuid) from public, anon;
revoke all on function public.orbia_definir_status_lead(uuid, text) from public, anon;
grant execute on function public.orbia_leads_qualificados(uuid) to authenticated;
grant execute on function public.orbia_definir_status_lead(uuid, text) to authenticated;
