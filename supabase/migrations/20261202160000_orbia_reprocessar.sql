-- Orbia, confiabilidade (entrega 1): reprocessar conversas em que o cliente falou e ninguém respondeu.
-- 1) Colunas de controle na conversa: contador de tentativas e carimbo "em atendimento" (proteção contra resposta dupla).
-- 2) Funções: reservar/liberar a conversa, listar pendentes.
-- 3) Rotina pg_cron a cada 2 minutos chamando o whatsapp-webhook (?acao=reprocessar), com o x-cron-secret.
-- ATENÇÃO: não aplicada em produção.

alter table public.agente_conversas add column if not exists tentativas int not null default 0;
alter table public.agente_conversas add column if not exists em_atendimento_ate timestamptz;
alter table public.agente_conversas add column if not exists em_atendimento_token uuid;

-- Reserva a conversa por p_segundos. Devolve um token, ou null se outra execução já está atendendo.
create or replace function public.orbia_reservar_conversa(p_conversa uuid, p_segundos int default 180)
returns uuid
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  v_token uuid := gen_random_uuid();
  n int;
begin
  update public.agente_conversas
     set em_atendimento_ate = now() + make_interval(secs => p_segundos), em_atendimento_token = v_token
   where id = p_conversa and (em_atendimento_ate is null or em_atendimento_ate < now());
  get diagnostics n = row_count;
  return case when n > 0 then v_token end;
end $$;

-- Libera só se o token for o de quem reservou (quem perdeu a reserva por tempo não derruba a do outro)
create or replace function public.orbia_liberar_conversa(p_conversa uuid, p_token uuid)
returns void
language sql
security definer
set search_path to 'public'
as $$
  update public.agente_conversas set em_atendimento_ate = null, em_atendimento_token = null
   where id = p_conversa and em_atendimento_token = p_token;
$$;

-- Conversas em modo bot cuja última mensagem é do cliente, parada há mais de p_minutos e há menos de 24 h.
-- Só de números com a Orbia ativa. A rotina decide o que fazer com cada uma (tentar de novo ou passar ao humano).
create or replace function public.orbia_pendentes(p_minutos int default 2)
returns table (conversa_id uuid, cliente_id uuid, wa_id text, tentativas int, ultima_id bigint, phone_id text)
language sql
security definer
set search_path to 'public'
as $$
  select c.id, c.cliente_id, c.wa_id, c.tentativas, u.id, cl.wa_phone_number_id
    from public.agente_conversas c
    join public.clientes cl on cl.id = c.cliente_id and cl.agente_ativo
    join lateral (
      select m.id, m.papel, m.criado_em from public.agente_mensagens m
       where m.conversa_id = c.id order by m.id desc limit 1
    ) u on true
   where c.modo = 'bot'
     and u.papel = 'cliente'
     and u.criado_em < now() - make_interval(mins => p_minutos)
     and u.criado_em > now() - interval '24 hours'
     and (c.em_atendimento_ate is null or c.em_atendimento_ate < now());
$$;

revoke all on function public.orbia_reservar_conversa(uuid, int) from public, anon, authenticated;
revoke all on function public.orbia_liberar_conversa(uuid, uuid) from public, anon, authenticated;
revoke all on function public.orbia_pendentes(int) from public, anon, authenticated;
grant execute on function public.orbia_reservar_conversa(uuid, int) to service_role;
grant execute on function public.orbia_liberar_conversa(uuid, uuid) to service_role;
grant execute on function public.orbia_pendentes(int) to service_role;

-- Rotina a cada 2 minutos (idempotente)
select cron.unschedule(jobid) from cron.job where jobname = 'orbia-reprocessar';
select cron.schedule('orbia-reprocessar', '*/2 * * * *', $cron$
  select net.http_post(
    url := 'https://kpdurajnbnpdnjofwefn.supabase.co/functions/v1/whatsapp-webhook?acao=reprocessar',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-cron-secret', (select valor from privado.config where chave = 'cron_secret')),
    body := '{}'::jsonb,
    timeout_milliseconds := 55000);
$cron$);
