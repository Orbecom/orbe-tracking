-- Aba Orbia dentro do Orbe Tracking.
-- 1) clientes.orbia_habilitada: contratou a Orbia (aparece a aba). Separada de agente_ativo (ligada = respondendo).
-- 2) clientes.orbia_teste_wa_ids: lista de teste POR CLIENTE (antes era global em privado.config / orbia_teste_wa_ids).
-- 3) Funções: habilitar (só agência), lista de teste (só agência), etiqueta "Atendido pela IA" (webhook).
-- 4) Proteção no banco: ligar a Orbia e salvar instruções exigem Orbia habilitada (agência sempre pode).
-- ATENÇÃO: não aplicada em produção. Rodar no SQL Editor do Supabase (projeto orbe-leads), tudo de uma vez.

alter table public.clientes add column if not exists orbia_habilitada boolean not null default false;
alter table public.clientes add column if not exists orbia_teste_wa_ids text not null default '';

-- Quem já usa a Orbia fica habilitado: Orbe Company (ligada) e Império Iphones (piloto)
update public.clientes set orbia_habilitada = true
 where agente_ativo = true or nome in ('Orbe Company', 'Império Iphones');

-- A lista de teste global passa para os clientes habilitados (mantém o comportamento de hoje)
update public.clientes c set orbia_teste_wa_ids = coalesce((select valor from privado.config where chave = 'orbia_teste_wa_ids'), '')
 where c.orbia_habilitada;

-- Lista de teste da Orbe Company: número do Edivaldo (pedido em 01/12)
-- Só a Orbe Company fica com lista de teste (Império começa sem restrição)
update public.clientes set orbia_teste_wa_ids = '' where orbia_habilitada;
update public.clientes set orbia_teste_wa_ids = '554195791124' where nome = 'Orbe Company';

-- Agência habilita/desabilita a Orbia de um cliente. Ao desabilitar, desliga também.
create or replace function public.definir_orbia_habilitada(p_cliente uuid, p_habilitada boolean)
returns void
language plpgsql
security definer
set search_path to ''
as $$
begin
  if not privado.eh_agencia(p_cliente) then raise exception 'Somente a agência pode habilitar a Orbia'; end if;
  update public.clientes
     set orbia_habilitada = p_habilitada,
         agente_ativo = case when p_habilitada then agente_ativo else false end
   where id = p_cliente;
end $$;
revoke all on function public.definir_orbia_habilitada(uuid, boolean) from public, anon;
grant execute on function public.definir_orbia_habilitada(uuid, boolean) to authenticated;

-- Agência define a lista de teste do cliente (números, um por linha; vazia = atende todos os contatos novos)
create or replace function public.definir_orbia_teste(p_cliente uuid, p_lista text)
returns void
language plpgsql
security definer
set search_path to ''
as $$
begin
  if not privado.eh_agencia(p_cliente) then raise exception 'Somente a agência pode alterar a lista de teste'; end if;
  if length(coalesce(p_lista, '')) > 2000 then raise exception 'Lista longa demais'; end if;
  update public.clientes set orbia_teste_wa_ids = coalesce(p_lista, '') where id = p_cliente;
end $$;
revoke all on function public.definir_orbia_teste(uuid, text) from public, anon;
grant execute on function public.definir_orbia_teste(uuid, text) to authenticated;

-- Ligar/desligar: cliente só liga se a Orbia estiver habilitada; desligar sempre pode
create or replace function public.definir_orbia_ativa(p_cliente uuid, p_ativa boolean)
returns void
language plpgsql
security definer
set search_path to ''
as $$
begin
  if not privado.eh_membro(p_cliente) then raise exception 'Sem acesso a este cliente'; end if;
  if p_ativa and not (select orbia_habilitada from public.clientes where id = p_cliente) then
    raise exception 'A Orbia não está habilitada para este cliente';
  end if;
  update public.clientes set agente_ativo = p_ativa,
    agente_ativado_em = case when p_ativa and agente_ativado_em is null then now() else agente_ativado_em end
  where id = p_cliente;
end $$;

-- Salvar instruções: só com a Orbia habilitada (a agência sempre pode)
create or replace function public.salvar_orbia_instrucoes(p_cliente uuid, p_dados jsonb)
returns void
language plpgsql
security definer
set search_path to ''
as $$
begin
  if not privado.eh_membro(p_cliente) then raise exception 'Sem acesso a este cliente'; end if;
  if not privado.eh_agencia(p_cliente) and not (select orbia_habilitada from public.clientes where id = p_cliente) then
    raise exception 'A Orbia não está habilitada para este cliente';
  end if;
  if length(p_dados::text) > 60000 then raise exception 'Texto longo demais'; end if;
  insert into public.orbia_instrucoes (cliente_id, dados, atualizado_em, atualizado_por)
  values (p_cliente, p_dados, now(), auth.uid())
  on conflict (cliente_id) do update set dados = excluded.dados, atualizado_em = now(), atualizado_por = auth.uid(),
    aprovado_em = case when privado.eh_agencia(p_cliente) then public.orbia_instrucoes.aprovado_em else null end;
end $$;

-- Etiqueta "Atendido pela IA": o webhook marca o lead quando a Orbia responde (igual a marcar_ia_parou)
create or replace function public.marcar_atendido_pela_ia(p_cliente uuid, p_wa_id text)
returns boolean
language plpgsql
security definer
set search_path to 'public', 'privado'
as $$
declare
  n int;
begin
  update public.clientes set tags = array_append(tags, 'Atendido pela IA')
   where id = p_cliente and not ('Atendido pela IA' = any (tags));

  update public.leads l
     set tags = array_append(l.tags, 'Atendido pela IA')
   where l.id = (
     select id from public.leads
      where cliente_id = p_cliente and canal = 'whatsapp' and wa_id = p_wa_id
      order by criado_em desc limit 1
   ) and not ('Atendido pela IA' = any (l.tags));
  get diagnostics n = row_count;
  return n > 0;
end $$;
revoke all on function public.marcar_atendido_pela_ia(uuid, text) from public, anon, authenticated;
grant execute on function public.marcar_atendido_pela_ia(uuid, text) to service_role;
