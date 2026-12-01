// Orbia — chamadas ao OpenRouter (respostas e transcrição), usando a chave do cliente.
// Se não houver chave, ou o OpenRouter falhar, quem chamou cai na reserva (Gemini).

const OR = "https://openrouter.ai/api/v1";
const CABECALHOS_EXTRA = { "HTTP-Referer": "https://tracking.orbemedia.com.br", "X-Title": "Orbe Tracking - Orbia" };

export type RespostaIA = { resposta: string; transferir: boolean; qualificado: boolean };
export type MsgIA = { papel: "cliente" | "orbia"; texto: string };

function lerJson(texto: string): RespostaIA | null {
  const limpo = texto.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  const ini = limpo.indexOf("{"), fim = limpo.lastIndexOf("}");
  if (ini < 0 || fim <= ini) return null;
  try {
    const j = JSON.parse(limpo.slice(ini, fim + 1));
    const resposta = String(j.resposta ?? "").trim();
    if (!resposta) return null;
    const transferir = j.transferir === true;
    return { resposta, transferir, qualificado: transferir && j.qualificado === true };
  } catch {
    return null;
  }
}

// Respostas: modelo do cliente (padrão Claude Haiku 5.5). Duas tentativas; null = usar a reserva.
export async function responderOpenRouter(chave: string, modelo: string, prompt: string, historico: MsgIA[]): Promise<RespostaIA | null> {
  const mensagens: { role: string; content: string }[] = [{ role: "system", content: prompt }];
  for (const m of historico) {
    const role = m.papel === "cliente" ? "user" : "assistant";
    if (mensagens.length === 1 && role === "assistant") continue;
    const ultimo = mensagens[mensagens.length - 1];
    if (ultimo.role === role) ultimo.content += "\n" + m.texto;
    else mensagens.push({ role, content: m.texto });
  }
  if (mensagens.length === 1) return null;
  // Modelos gratuitos nem sempre aceitam o modo JSON: se recusarem (400), tenta sem ele (o formato vem pelo prompt)
  let comJson = true;
  for (let tentativa = 0; tentativa < 3; tentativa++) {
    if (tentativa) await new Promise((r) => setTimeout(r, 2000));
    const inicio = Date.now();
    try {
      const r = await fetch(`${OR}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${chave}`, "Content-Type": "application/json", ...CABECALHOS_EXTRA },
        signal: AbortSignal.timeout(40000),
        body: JSON.stringify({ model: modelo, messages: mensagens, temperature: 0.5, max_tokens: 700, ...(comJson ? { response_format: { type: "json_object" } } : {}) }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        console.error(`Orbia/OpenRouter: erro ${r.status} (${modelo})`, JSON.stringify(d?.error ?? d).slice(0, 300));
        // Sem crédito / teto atingido / chave inválida: não adianta tentar de novo
        if ([401, 402, 403].includes(r.status)) return null;
        if (r.status === 400 && comJson) comJson = false;
        continue;
      }
      const texto = d?.choices?.[0]?.message?.content ?? "";
      const resp = lerJson(texto);
      console.log(`Orbia/OpenRouter: ${modelo} respondeu em ${Date.now() - inicio}ms${resp ? "" : " (fora do formato)"}`);
      if (resp) return resp;
    } catch (e) {
      console.error(`Orbia/OpenRouter: ${modelo} não respondeu`, String(e));
    }
  }
  return null;
}

// Transcrição: OpenRouter /audio/transcriptions (Whisper). null = usar a reserva.
export async function transcreverOpenRouter(chave: string, base64: string, mime: string): Promise<string | null> {
  const formato = mime.includes("ogg") ? "ogg" : mime.includes("mpeg") || mime.includes("mp3") ? "mp3"
    : mime.includes("mp4") || mime.includes("m4a") || mime.includes("aac") ? "m4a" : mime.includes("wav") ? "wav" : "ogg";
  for (const modelo of ["openai/whisper-1", "openai/whisper-large-v3"]) {
    const inicio = Date.now();
    try {
      const r = await fetch(`${OR}/audio/transcriptions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${chave}`, "Content-Type": "application/json", ...CABECALHOS_EXTRA },
        signal: AbortSignal.timeout(30000),
        body: JSON.stringify({ model: modelo, input_audio: { data: base64, format: formato }, language: "pt" }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        console.error(`Orbia/OpenRouter: transcrição ${modelo} erro ${r.status}`, JSON.stringify(d?.error ?? d).slice(0, 300));
        if ([401, 402, 403].includes(r.status)) return null;
        continue;
      }
      const texto = String(d?.text ?? "").trim();
      console.log(`Orbia/OpenRouter: áudio transcrito por ${modelo} em ${Date.now() - inicio}ms (${texto.length} caracteres)`);
      if (texto) return texto;
    } catch (e) {
      console.error(`Orbia/OpenRouter: transcrição ${modelo} não respondeu`, String(e));
    }
  }
  return null;
}
