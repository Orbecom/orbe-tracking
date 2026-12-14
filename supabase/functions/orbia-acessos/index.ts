// Orbia (painel) — acessos de clientes, só para a agência.
// POST {acao:"listar", cliente}                -> logins de cliente daquela empresa (e-mail, último acesso, convite pendente)
// POST {acao:"convidar", cliente, email}       -> convida por e-mail (convite do Supabase Auth, modelo "convite" da Orbe) e amarra o login à empresa
// POST {acao:"remover", cliente, user_id}      -> tira o acesso do cliente àquela empresa (não apaga a conta, que pode ser do Tracking)
// O e-mail do convite sai pelo Resend, com remetente da Orbia (segredo RESEND_API_KEY, o mesmo da função boas-vindas).
// Só quem tem papel "agencia" pode chamar. Nada de senha passa por aqui: quem define a senha é o próprio cliente, pelo link do e-mail.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { ASSUNTO, HTML, TEXTO } from "./modelo.ts";

const URL_SB = Deno.env.get("SUPABASE_URL")!;
const admin = createClient(URL_SB, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const PAINEL = "https://orbia.orbemedia.com.br";
const ORIGENS = [PAINEL, "https://orbia-painel.vercel.app", "https://orbia-painel-edivaldotavares1-6446.vercel.app", "https://tracking.orbemedia.com.br"];
const cors = (req: Request) => {
  const o = req.headers.get("Origin") ?? "";
  return { "Access-Control-Allow-Origin": ORIGENS.includes(o) ? o : ORIGENS[0], "Access-Control-Allow-Headers": "content-type, apikey, authorization, x-client-info", "Access-Control-Allow-Methods": "POST, OPTIONS", "Vary": "Origin" };
};
const REMETENTE = "Orbia <orbia@marketing.orbemedia.com.br>";
// Gera o link de convite (cria a conta se não existir) e envia o e-mail da Orbia pelo Resend.
async function enviarConvite(email: string): Promise<{ ok: true; userId: string } | { ok: false; erro: string; userId?: string }> {
  const chave = Deno.env.get("RESEND_API_KEY");
  if (!chave) return { ok: false, erro: "RESEND_API_KEY não configurada no Supabase." };
  const { data, error } = await admin.auth.admin.generateLink({ type: "invite", email, options: { redirectTo: PAINEL + "/", data: { origem: "painel-orbia" } } });
  const link = data?.properties?.action_link; const userId = data?.user?.id;
  if (error || !link || !userId) { console.error("convite link", error?.message); return { ok: false, erro: "Não foi possível gerar o convite: " + (error?.message ?? "erro") }; }
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST", headers: { Authorization: `Bearer ${chave}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: REMETENTE, reply_to: "contato@orbemedia.com.br", to: [email], subject: ASSUNTO, html: HTML.replaceAll("{{{LINK}}}", link), text: TEXTO.replaceAll("{{{LINK}}}", link) }),
  });
  if (!r.ok) { console.error("convite resend", r.status, (await r.text()).slice(0, 300)); return { ok: false, erro: "O e-mail do convite não saiu. Tente de novo.", userId }; }
  return { ok: true, userId };
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

Deno.serve(async (req) => {
  const h = cors(req);
  const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...h, "Content-Type": "application/json" } });
  if (req.method === "OPTIONS") return new Response("ok", { headers: h });
  if (req.method !== "POST") return json({ ok: false, erro: "Método não permitido" }, 405);

  const usuarioSb = createClient(URL_SB, Deno.env.get("SUPABASE_ANON_KEY")!, {
    auth: { persistSession: false }, global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
  });
  const { data: u } = await usuarioSb.auth.getUser();
  if (!u?.user) return json({ ok: false, erro: "Faça login no painel." }, 401);
  const { data: papel } = await usuarioSb.rpc("meu_papel");
  if (papel !== "agencia") return json({ ok: false, erro: "Somente a agência pode fazer isso." }, 403);

  const b = await req.json().catch(() => ({}));
  const cliente = String(b.cliente ?? "");
  const { data: c } = await admin.from("clientes").select("id, nome").eq("id", cliente).maybeSingle();
  if (!c) return json({ ok: false, erro: "Cliente não encontrado." }, 404);

  if (b.acao === "listar") {
    const { data: ms } = await admin.from("membros").select("user_id").eq("cliente_id", c.id).eq("papel", "cliente");
    const acessos = await Promise.all((ms ?? []).map(async (m: any) => {
      const { data } = await admin.auth.admin.getUserById(m.user_id);
      const x = data?.user;
      return { user_id: m.user_id, email: x?.email ?? "(sem e-mail)", ultimo_acesso: x?.last_sign_in_at ?? null, convite_pendente: !!x && !x.last_sign_in_at };
    }));
    return json({ ok: true, acessos });
  }

  if (b.acao === "convidar") {
    const email = String(b.email ?? "").trim().toLowerCase();
    if (!EMAIL.test(email) || email.length > 200) return json({ ok: false, erro: "Informe um e-mail válido." }, 400);
    // Já tem conta? (pode ser do Tracking). Procura pelo e-mail em todas as páginas.
    let existente: any = null;
    for (let p = 1; p <= 20 && !existente; p++) {
      const { data, error } = await admin.auth.admin.listUsers({ page: p, perPage: 200 });
      if (error) return json({ ok: false, erro: "Não consegui consultar os usuários." }, 502);
      existente = data.users.find((x: any) => (x.email ?? "").toLowerCase() === email) ?? null;
      if (data.users.length < 200) break;
    }
    let userId: string;
    let conviteEnviado = false;
    const pendente = existente && !existente.last_sign_in_at && existente.user_metadata?.origem === "painel-orbia";
    if (existente && !pendente) {
      const { data: jaMembro } = await admin.from("membros").select("papel").eq("cliente_id", c.id).eq("user_id", existente.id).maybeSingle();
      if (jaMembro?.papel === "agencia") return json({ ok: false, erro: "Esse e-mail é da agência. Use outro e-mail para o cliente." }, 400);
      userId = existente.id;
    } else {
      // conta nova, ou convite ainda não aceito (reenvia com link novo)
      const env = await enviarConvite(email);
      if (!env.ok) {
        if (env.userId && !existente) await admin.auth.admin.deleteUser(env.userId); // não deixa conta pela metade
        return json({ ok: false, erro: env.erro }, 502);
      }
      userId = env.userId; conviteEnviado = true;
    }
    const { error: eM } = await admin.from("membros").upsert({ cliente_id: c.id, user_id: userId, papel: "cliente" }, { onConflict: "cliente_id,user_id", ignoreDuplicates: true });
    if (eM) { console.error("membro", eM.message); return json({ ok: false, erro: "O convite saiu, mas não consegui ligar o login à empresa. Tente de novo." }, 500); }
    return json({ ok: true, convite_enviado: conviteEnviado, ja_tinha_conta: !!existente });
  }

  if (b.acao === "remover") {
    const alvo = String(b.user_id ?? "");
    const { data: m } = await admin.from("membros").select("papel").eq("cliente_id", c.id).eq("user_id", alvo).maybeSingle();
    if (!m || m.papel !== "cliente") return json({ ok: false, erro: "Esse acesso não existe (ou é da agência)." }, 404);
    await admin.from("membros").delete().eq("cliente_id", c.id).eq("user_id", alvo).eq("papel", "cliente");
    // Sem nenhuma empresa restante, apaga também os avisos push desse login
    const { count } = await admin.from("membros").select("user_id", { count: "exact", head: true }).eq("user_id", alvo);
    if (!count) await admin.from("push_inscricoes").delete().eq("user_id", alvo);
    return json({ ok: true });
  }

  return json({ ok: false, erro: "Ação inválida" }, 400);
});
