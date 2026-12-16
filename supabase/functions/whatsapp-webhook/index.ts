// Orbe Tracking — webhook de mensagens da Meta (WhatsApp Cloud API, Direct do Instagram e Messenger)
// GET  : verificação do webhook pela Meta (hub.challenge)
// POST : mensagens recebidas (WhatsApp, Direct do Instagram e Messenger da página) -> cria/atualiza leads com a origem do anúncio
// O texto das mensagens não é guardado: só quem chamou, por qual canal e de qual anúncio veio.
// Exceção: nos números com agente_ativo, a Orbia (orbia.ts) guarda o histórico das conversas que atende.
// Diagnóstico: cada mensagem nova do WhatsApp grava em webhook_payloads só metadados (tipo e referral), nunca o texto.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { atenderComOrbia, especialistaRespondeu, reprocessarPendentes, type ClienteAgente } from "./orbia.ts";

const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

async function config(chave: string): Promise<string | null> {
  const { data } = await supabase.rpc("ler_config", { p_chave: chave });
  return (data as string) ?? null;
}

function hex(buf: ArrayBuffer) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function iguais(a: string, b: string) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

// Aceita a assinatura do app do Facebook (WhatsApp / Instagram via página)
// ou do app do Instagram (API do Instagram com login do Instagram)
async function assinaturaValida(corpo: string, cabecalho: string | null) {
  if (!cabecalho?.startsWith("sha256=")) return false;
  const segredos = [Deno.env.get("META_APP_SECRET"), Deno.env.get("META_IG_APP_SECRET")].filter(Boolean) as string[];
  for (const segredo of segredos) {
    const chave = await crypto.subtle.importKey(
      "raw", new TextEncoder().encode(segredo),
      { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
    );
    const sig = hex(await crypto.subtle.sign("HMAC", chave, new TextEncoder().encode(corpo)));
    if (iguais(sig, cabecalho.slice(7))) return true;
  }
  return false;
}

// Erro de gravação não pode ficar em silêncio: registra em webhook_erros (só service role lê)
// e no log da função. Nunca lança — o retorno 200 para a Meta continua igual.
async function registrarErroWebhook(clienteId: string | null, canal: string | null, etapa: string, erro: unknown, contato: string | null = null) {
  const e = erro as { code?: string; message?: string } | null;
  console.error(`Webhook: erro em ${etapa}`, e?.code ?? "", e?.message ?? String(erro));
  try {
    await supabase.from("webhook_erros").insert({
      cliente_id: clienteId, canal, etapa,
      codigo: e?.code ?? null, mensagem: (e?.message ?? String(erro)).slice(0, 500), contato,
    });
  } catch (_) { /* tabela indisponível: o console.error acima é o rastro */ }
}

// Deduplicação: a Meta pode reenviar o mesmo evento.
// Só a chave duplicada (23505) quer dizer "já processada"; outro erro não descarta a mensagem.
async function jaProcessada(idMensagem: string) {
  const { error } = await supabase.from("mensagens_processadas").insert({ wa_message_id: idMensagem });
  if (!error) return false;
  if (error.code === "23505") return true;
  await registrarErroWebhook(null, null, "deduplicacao", error, idMensagem);
  return false;
}

type Contato =
  | { canal: "whatsapp"; wa_id: string }
  | { canal: "instagram"; ig_sid: string }
  | { canal: "messenger"; fb_psid: string };

async function registrarLead(
  clienteId: string,
  contato: Contato,
  quando: string,
  anuncio: Record<string, unknown> | null,
  perfil: () => Promise<{ nome?: string | null; ig_username?: string | null }>,
  tentativa = 0,
): Promise<void> {
  const chave = contato.canal === "whatsapp" ? ["wa_id", contato.wa_id]
    : contato.canal === "instagram" ? ["ig_sid", contato.ig_sid]
    : ["fb_psid", contato.fb_psid];

  // Um lead por contato e canal: se já existe (em qualquer status), atualiza em vez de duplicar
  const { data: existente, error: erroBusca } = await supabase.from("leads")
    .select("id, origem, status, ultima_mensagem_em, vendido_em")
    .eq("cliente_id", clienteId).eq("canal", contato.canal).eq(chave[0], chave[1])
    .order("criado_em", { ascending: true }).limit(1).maybeSingle();
  if (erroBusca) await registrarErroWebhook(clienteId, contato.canal, "buscar_lead", erroBusca, chave[1]);

  if (existente) {
    const update: Record<string, unknown> = {};
    // Volta para o topo da lista (só avança a data; reenvio antigo da Meta não mexe)
    if (!existente.ultima_mensagem_em || new Date(quando) > new Date(existente.ultima_mensagem_em)) {
      update.ultima_mensagem_em = quando;
    }
    // Perdido que chamou de novo vira negociação
    if (existente.status === "perdido") update.status = "negociando";
    // Já comprou e voltou a chamar depois de 1 dia: libera para uma nova venda
    // (a venda anterior continua registrada; mensagens logo após a compra, tipo "obrigado", não reabrem)
    if (existente.status === "vendido" && existente.vendido_em &&
        new Date(quando).getTime() - new Date(existente.vendido_em).getTime() > 86400000) {
      update.status = "negociando";
    }
    // Atribui ao anúncio: contato sem origem que clicou num anúncio, ou contato reaberto
    // (perdido/comprador) que voltou por um anúncio novo — a próxima venda conta para esse anúncio
    if (anuncio && (existente.origem !== "anuncio" || update.status === "negociando")) Object.assign(update, anuncio);
    if (Object.keys(update).length) {
      const { error: erroUpdate } = await supabase.from("leads").update(update).eq("id", existente.id);
      if (erroUpdate) await registrarErroWebhook(clienteId, contato.canal, "atualizar_lead", erroUpdate, chave[1]);
    }
    return;
  }

  const p: { nome?: string | null; ig_username?: string | null } = await perfil().catch(() => ({}));
  const { error } = await supabase.from("leads").insert({
    cliente_id: clienteId,
    ...contato,
    nome: p.nome ?? null,
    ig_username: p.ig_username ?? null,
    origem: "organico",
    ...(anuncio ?? {}),
    ultima_mensagem_em: quando,
    criado_em: quando,
  });
  // Duas mensagens ao mesmo tempo: a outra já criou o lead, então só atualiza
  if (error?.code === "23505" && tentativa === 0) {
    await registrarLead(clienteId, contato, quando, anuncio, perfil, 1);
  } else if (error) {
    await registrarErroWebhook(clienteId, contato.canal, "criar_lead", error, chave[1]);
  }
}

// ---------- WhatsApp ----------
// Diagnóstico de origem: grava só metadados da mensagem (nunca o texto). Qualquer falha aqui é ignorada.
async function logarPayload(clienteId: string, phoneId: string | null, m: any, ref: any, classificadoAnuncio: boolean) {
  try {
    const { error } = await supabase.from("webhook_payloads").insert({
      cliente_id: clienteId,
      phone_number_id: phoneId,
      wa_id: m.from ? String(m.from) : null,
      wa_message_id: m.id ?? null,
      tipo: m.type ?? null,
      tem_referral: !!ref,
      referral: ref ? {
        source_type: ref.source_type ?? null,
        source_id: ref.source_id ?? null,
        ctwa_clid: ref.ctwa_clid ?? null,
        source_url: ref.source_url ?? null,
        headline: ref.headline ?? null,
      } : null,
      classificado_anuncio: classificadoAnuncio,
    });
    if (error) console.warn("Log de diagnóstico não gravado:", error.message);
  } catch (e) {
    console.warn("Log de diagnóstico falhou:", String(e));
  }
}

// Retorna true se a mensagem é nova (não é reenvio da Meta)
async function processarWhatsApp(clienteId: string, phoneId: string | null, m: any, nomes: Map<string, string>) {
  if (await jaProcessada(m.id)) return false;
  const ref = m.referral;
  const veioDeAnuncio = !!ref?.ctwa_clid || ref?.source_type === "ad";
  await logarPayload(clienteId, phoneId, m, ref, veioDeAnuncio);
  const anuncio = veioDeAnuncio ? {
    origem: "anuncio",
    ctwa_clid: ref.ctwa_clid ?? null,
    ad_id: ref.source_type === "ad" ? (ref.source_id ?? null) : null,
    anuncio_titulo: ref.headline ?? null,
    anuncio_url: ref.source_url ?? null,
  } : null;
  await registrarLead(
    clienteId, { canal: "whatsapp", wa_id: m.from },
    new Date(Number(m.timestamp) * 1000).toISOString(), anuncio,
    async () => ({ nome: nomes.get(m.from) ?? null }),
  );
  return true;
}

// ---------- Instagram ----------
async function perfilInstagram(igsid: string, pageId: string | null, clienteId: string) {
  const versao = (await config("graph_version")) ?? "v23.0";
  // 1) Token da pópria conta do Instagram (API com login do Instagram)
  const { data: igToken } = await supabase.rpc("ler_token_ig", { p_cliente: clienteId });
  if (igToken) {
    const r = await fetch(`https://graph.instagram.com/${versao}/${igsid}?fields=name,username&access_token=${igToken}`);
    if (r.ok) {
      const d = await r.json();
      if (d?.name || d?.username) return { nome: d.name ?? null, ig_username: d.username ?? null };
    }
  }
  // 2) Alternativa: token do Business / da página (API com login do Facebook)
  const token = Deno.env.get("META_ACCESS_TOKEN");
  const base = `https://graph.facebook.com/${versao}`;
  const buscar = async (tk: string) => {
    const r = await fetch(`${base}/${igsid}?fields=name,username&access_token=${tk}`);
    return r.ok ? await r.json() : null;
  };
  let dados = token ? await buscar(token) : null;
  if (!dados && token && pageId) {
    // Alguns perfis só são lidos com o token da página
    const pg = await (await fetch(`${base}/${pageId}?fields=access_token&access_token=${token}`)).json();
    if (pg?.access_token) dados = await buscar(pg.access_token);
  }
  return { nome: dados?.name ?? null, ig_username: dados?.username ?? null };
}

async function processarInstagram(entry: any) {
  const igAccount = String(entry.id);
  const { data: cliente } = await supabase.from("clientes")
    .select("id, page_id").eq("ig_account_id", igAccount).maybeSingle();
  if (!cliente) { console.warn("Instagram não cadastrado:", igAccount); return; }

  for (const ev of entry.messaging ?? []) {
    const msg = ev.message;
    // Só mensagens recebidas: ignora ecos (o que a própria empresa envia), leituras e reações
    if (!msg || msg.is_echo || ev.sender?.id === igAccount) continue;
    if (msg.mid && await jaProcessada(msg.mid)) continue;

    const ref = msg.referral ?? ev.referral;
    const veioDeAnuncio = ref?.source === "ADS" || !!ref?.ad_id;
    const anuncio = veioDeAnuncio ? {
      origem: "anuncio",
      ad_id: ref.ad_id ?? null,
      anuncio_titulo: ref.ads_context_data?.ad_title ?? null,
      anuncio_url: ref.ads_context_data?.photo_url ?? ref.ads_context_data?.video_url ?? null,
    } : null;

    const igsid = String(ev.sender.id);
    await registrarLead(
      cliente.id, { canal: "instagram", ig_sid: igsid },
      new Date(Number(ev.timestamp)).toISOString(), anuncio,
      () => perfilInstagram(igsid, cliente.page_id, cliente.id),
    );
  }
}

// ---------- Messenger (Página do Facebook) ----------
// Token da página, obtido com o token do sistema (a página precisa estar atribuída ao usuário do sistema)
const tokensPagina = new Map<string, string | null>();
async function tokenPagina(pageId: string) {
  if (tokensPagina.has(pageId)) return tokensPagina.get(pageId)!;
  const versao = (await config("graph_version")) ?? "v23.0";
  const token = Deno.env.get("META_ACCESS_TOKEN");
  let tk: string | null = null;
  if (token) {
    const r = await fetch(`https://graph.facebook.com/${versao}/${pageId}?fields=access_token&access_token=${token}`);
    if (r.ok) tk = (await r.json())?.access_token ?? null;
  }
  tokensPagina.set(pageId, tk);
  return tk;
}

async function perfilMessenger(psid: string, pageId: string) {
  const tk = await tokenPagina(pageId);
  if (!tk) return {};
  const versao = (await config("graph_version")) ?? "v23.0";
  const base = `https://graph.facebook.com/${versao}`;
  // 1) Perfil direto (exige o recurso "Business Asset User Profile Access")
  const r = await fetch(`${base}/${psid}?fields=name,first_name,last_name&access_token=${tk}`);
  if (r.ok) {
    const d = await r.json();
    const nome = d?.name || [d?.first_name, d?.last_name].filter(Boolean).join(" ") || null;
    if (nome) return { nome };
  }
  // 2) Participantes da conversa da página (só pages_messaging)
  const rc = await fetch(`${base}/${pageId}/conversations?platform=messenger&user_id=${psid}&fields=participants&access_token=${tk}`);
  if (!rc.ok) return {};
  const conv = await rc.json();
  const p = conv?.data?.[0]?.participants?.data?.find((x: any) => String(x.id) === psid);
  return { nome: p?.name ?? null };
}

function anuncioMessenger(ref: any) {
  if (!ref || !(ref.source === "ADS" || ref.ad_id)) return null;
  return {
    origem: "anuncio",
    ad_id: ref.ad_id ?? null,
    anuncio_titulo: ref.ads_context_data?.ad_title ?? null,
    anuncio_url: ref.ads_context_data?.photo_url ?? ref.ads_context_data?.video_url ?? null,
  };
}

async function processarMessenger(entry: any) {
  const pageId = String(entry.id);
  const { data: cliente } = await supabase.from("clientes")
    .select("id").eq("page_id", pageId).maybeSingle();
  if (!cliente) { console.warn("Página não cadastrada:", pageId); return; }

  for (const ev of entry.messaging ?? []) {
    const msg = ev.message;
    const psid = String(ev.sender?.id ?? "");
    // Ignora ecos (o que a própria página envia), leituras, entregas e reações
    if (!psid || psid === pageId || msg?.is_echo) continue;
    // Mensagem nova, ou clique num anúncio que abriu uma conversa já existente (messaging_referrals)
    if (!msg && !ev.referral) continue;
    if (msg?.mid && await jaProcessada(msg.mid)) continue;

    const anuncio = anuncioMessenger(msg?.referral ?? ev.referral);
    await registrarLead(
      cliente.id, { canal: "messenger", fb_psid: psid },
      new Date(Number(ev.timestamp)).toISOString(), anuncio,
      () => perfilMessenger(psid, pageId),
    );
  }
}

Deno.serve(async (req) => {
  const url = new URL(req.url);

  if (req.method === "GET") {
    const token = await config("wa_verify_token");
    if (url.searchParams.get("hub.mode") === "subscribe" &&
        token && url.searchParams.get("hub.verify_token") === token) {
      return new Response(url.searchParams.get("hub.challenge") ?? "", { status: 200 });
    }
    return new Response("Forbidden", { status: 403 });
  }

  if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 });

  // Rotina de reprocessamento da Orbia (pg_cron a cada 2 min): autenticada pelo x-cron-secret, não pela assinatura da Meta
  if (url.searchParams.get("acao") === "reprocessar") {
    const { data: segredo } = await supabase.rpc("ler_config", { p_chave: "cron_secret" });
    if (!segredo || req.headers.get("x-cron-secret") !== segredo) return new Response("Forbidden", { status: 403 });
    EdgeRuntime.waitUntil(reprocessarPendentes(supabase).then((r) => console.log("Orbia: reprocessamento", JSON.stringify(r))));
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
  }

  const corpo = await req.text();
  if (!(await assinaturaValida(corpo, req.headers.get("x-hub-signature-256")))) {
    return new Response("Invalid signature", { status: 401 });
  }

  let payload: any;
  try { payload = JSON.parse(corpo); } catch { return new Response("Bad Request", { status: 400 }); }

  try {
    if (payload.object === "instagram") {
      for (const entry of payload.entry ?? []) await processarInstagram(entry);
    } else if (payload.object === "page") {
      for (const entry of payload.entry ?? []) await processarMessenger(entry);
    } else {
      for (const entry of payload.entry ?? []) {
        for (const change of entry.changes ?? []) {
          // Mensagens recebidas viram leads. Ecos do app (smb_message_echoes) só servem para a Orbia
          // saber que o especialista assumiu. Histórico e status são ignorados.
          if (change.field !== "messages" && change.field !== "smb_message_echoes") continue;
          const v = change.value ?? {};
          const ecos = change.field === "smb_message_echoes" ? (v.message_echoes ?? []) : [];
          if (!v.messages?.length && !ecos.length) continue;

          const phoneId = v.metadata?.phone_number_id;
          const { data: cliente } = await supabase.from("clientes")
            .select("id, agente_ativo, agente_ativado_em, orbia_limite_mes, orbia_modelo, orbia_teste_wa_ids").eq("wa_phone_number_id", phoneId)
            .maybeSingle<ClienteAgente>();
          if (!cliente) { console.warn("Número não cadastrado:", phoneId); continue; }

          if (ecos.length) {
            if (cliente.agente_ativo) for (const eco of ecos) await especialistaRespondeu(supabase, cliente, eco);
            continue;
          }

          const nomes = new Map<string, string>(
            (v.contacts ?? []).map((c: any) => [c.wa_id, c.profile?.name]),
          );
          for (const m of v.messages) {
            const nova = await processarWhatsApp(cliente.id, phoneId ?? null, m, nomes);
            // A Orbia responde em segundo plano, para a Meta receber o 200 na hora
            if (nova && cliente.agente_ativo) EdgeRuntime.waitUntil(atenderComOrbia(supabase, cliente, phoneId, m));
          }
        }
      }
    }
  } catch (e) {
    await registrarErroWebhook(null, null, "processar_webhook", e);
  }
  // Sempre 200 para a Meta não ficar reenviando
  return new Response("OK", { status: 200 });
});
