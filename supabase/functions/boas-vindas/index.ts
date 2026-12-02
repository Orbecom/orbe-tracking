// Orbe Tracking — e-mail de boas-vindas (uma única vez), enviado pelo Resend.
// O app chama esta função logo depois que a pessoa cria a senha pela primeira vez, com o login dela (JWT).
// A função confere o login, evita repetir (marca boas_vindas_enviada nos dados da conta) e envia.
// Segredo necessário (Supabase > Edge Functions > Secrets): RESEND_API_KEY (chave "Sending access" do domínio marketing.orbemedia.com.br).
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { ASSUNTO, HTML, TEXTO } from "./modelo.ts";

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const LINK = "https://tracking.orbemedia.com.br/";
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type" };

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
function preencher(modelo: string, nome: string, html: boolean) {
  const n = html ? esc(nome) : nome;
  // sem nome: tira a vírgula antes da variável ("Bem-vindo(a), {{{NOME}}}" vira "Bem-vindo(a)")
  return (nome ? modelo.replaceAll("{{{NOME}}}", n) : modelo.replaceAll(", {{{NOME}}}", "").replaceAll("{{{NOME}}}", "")).replaceAll("{{{LINK_TRACKING}}}", LINK);
}

Deno.serve(async (req) => {
  const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ ok: false, erro: "Método não permitido" }, 405);

  const jwt = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  const { data: auth } = await admin.auth.getUser(jwt);
  const user = auth?.user;
  if (!user || !user.email) return json({ ok: false, erro: "Não autorizado" }, 401);

  const meta = user.user_metadata ?? {};
  if (!meta.senha_definida) return json({ ok: true, enviado: false, motivo: "senha ainda não criada" });
  if (meta.boas_vindas_enviada) return json({ ok: true, enviado: false, motivo: "já enviado" });

  const chave = Deno.env.get("RESEND_API_KEY");
  if (!chave) return json({ ok: false, erro: "RESEND_API_KEY não configurada" }, 500);

  // Nome: o que estiver na conta; senão, o nome do cliente ligado a ela
  let nome = typeof meta.nome === "string" ? meta.nome.trim() : "";
  if (!nome) {
    const { data: m } = await admin.from("membros").select("clientes(nome)").eq("user_id", user.id).eq("papel", "cliente").limit(1).maybeSingle();
    nome = String((m as any)?.clientes?.nome ?? "").trim();
  }

  // Marca antes de enviar, para dois toques seguidos não mandarem duas vezes; desfaz se o envio falhar
  const marcar = (v: boolean) => admin.auth.admin.updateUserById(user.id, { user_metadata: { ...meta, boas_vindas_enviada: v } });
  await marcar(true);

  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${chave}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: "Orbe Tracking <tracking@marketing.orbemedia.com.br>",
      reply_to: "contato@orbemedia.com.br",
      to: [user.email],
      subject: preencher(ASSUNTO, nome, false),
      html: preencher(HTML, nome, true),
      text: preencher(TEXTO, nome, false),
    }),
  });
  if (!r.ok) {
    await marcar(false);
    console.error("boas-vindas: Resend", r.status, (await r.text()).slice(0, 300));
    return json({ ok: false, erro: "Falha ao enviar" }, 502);
  }
  return json({ ok: true, enviado: true });
});
