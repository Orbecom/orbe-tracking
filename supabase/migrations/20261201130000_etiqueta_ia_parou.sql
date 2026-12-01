-- Etiqueta "IA parou": o webhook marca o lead quando a chave de IA do cliente falha e a conversa passa para o humano.
-- O Tracking mostra a etiqueta no lead e um alerta no sino. ATENÇÃO: não aplicada em produção.

create or replace function public.marcar_ia_parou(p_cliente uuid, p_wa_id text)
returns boolean
language plpgsql
security definer
set search_path to 'public', 'privado'
as $$
declare
  n int;
begin
  -- A etiqueta precisa estar na lista de tags do cliente (é de lá que o painel escolhe)
  update public.clientes set tags = array_append(tags, 'IA parou')
   where id = p_cliente and not ('IA parou' = any (tags));

  update public.leads l
     set tags = array_append(l.tags, 'IA parou')
   where l.id = (
     select id from public.leads
      where cliente_id = p_cliente and canal = 'whatsapp' and wa_id = p_wa_id
      order by criado_em desc limit 1
   ) and not ('IA parou' = any (l.tags));
  get diagnostics n = row_count;
  return n > 0;
end $$;

revoke all on function public.marcar_ia_parou(uuid, text) from public, anon, authenticated;
grant execute on function public.marcar_ia_parou(uuid, text) to service_role;
