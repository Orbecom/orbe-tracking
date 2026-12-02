-- Funil SDR da Orbia: etiquetas "Reunião marcada", "Reunião feita" e "Proposta" na lista de tags da Orbe Company.
-- A Orbia qualifica ("Qualificado pela IA"); o Edivaldo marca as demais à mão no lead.
-- Idempotente. ATENÇÃO: não aplicada em produção.
update public.clientes c
   set tags = c.tags || array(
         select t from unnest(array['Reunião marcada', 'Reunião feita', 'Proposta']) as t where not (t = any (c.tags))
       )
 where c.id = 'a3331950-4ab3-4c5d-b26b-9a89cb7f08c8';
