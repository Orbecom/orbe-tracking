// Orbe Tracking — envia um push (Web Push) aos vendedores de um cliente.
// POST {cliente, titulo, texto, url?}  com o cabeçalho x-cron-secret (uso interno, chamado pelo whatsapp-webhook).
// Quem recebe: usuários com papel "cliente" daquele cliente que ativaram os avisos no aparelho (tabela push_inscricoes).
// Chaves VAPID: lidas de privado.config (vapid_public, vapid_private), como o cron_secret; as variáveis VAPID_* têm prioridade se existirem.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

Deno.serve(async (req) => {
  const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json" } });
  if (req.method !== "POST") return json({ ok: false, erro: "Método não permitido" }, 405);

  const { data: segredo } = await admin.rpc("ler_config", { p_chave: "cron_secret" });
  if (!segredo || req.headers.get("x-cron-secret") !== segredo) return json({ ok: false, erro: "Não autorizado" }, 401);

  const pub = Deno.env.get("VAPID_PUBLIC_KEY") ?? (await admin.rpc("ler_config", { p_chave: "vapid_public" })).data;
  const priv = Deno.env.get("VAPID_PRIVATE_KEY") ?? (await admin.rpc("ler_config", { p_chave: "vapid_private" })).data;
  if (!pub || !priv) return json({ ok: false, erro: "Chaves VAPID não configuradas" }, 400);
  webpush.setVapidDetails(Deno.env.get("VAPID_SUBJECT") ?? "mailto:contato@orbemedia.com.br", pub, priv);

  const b = await req.json().catch(() => ({}));
  const cliente = String(b.cliente ?? "");
  if (!cliente) return json({ ok: false, erro: "cliente" }, 400);

  const { data: membros } = await admin.from("membros").select("user_id").eq("cliente_id", cliente).eq("papel", "cliente");
  const ids = (membros ?? []).map((m: any) => m.user_id);
  if (!ids.length) return json({ ok: true, enviados: 0 });
  const { data: subs } = await admin.from("push_inscricoes").select("id, endpoint, p256dh, auth").in("user_id", ids);

  const carga = JSON.stringify({
    titulo: String(b.titulo ?? "Orbe Tracking").slice(0, 80),
    texto: String(b.texto ?? "").slice(0, 200),
    url: typeof b.url === "string" && b.url.startsWith("/") ? b.url : "/",
    tag: typeof b.tag === "string" && b.tag ? b.tag.slice(0, 60) : "ia-parou",
  });
  let enviados = 0;
  const mortos: number[] = [];
  await Promise.all((subs ?? []).map(async (s: any) => {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, carga, { TTL: 60 * 60 * 24 });
      enviados++;
    } catch (e: any) {
      // 404/410: o aparelho cancelou ou desinstalou o app
      if (e?.statusCode === 404 || e?.statusCode === 410) mortos.push(s.id);
      else console.error("push: erro", e?.statusCode, String(e?.body ?? e).slice(0, 200));
    }
  }));
  if (mortos.length) await admin.from("push_inscricoes").delete().in("id", mortos);
  return json({ ok: true, enviados, removidos: mortos.length });
});
