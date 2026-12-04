// Orbia — chamadas ao OpenRouter (respostas e transcrição), usando a chave do cliente.
// Sem chave: quem chamou usa a reserva (Gemini). Chave que falha (sem saldo, teto atingido, fora do ar): a conversa vai para o humano.

const OR = "https://openrouter.ai/api/v1";
const CABECALHOS_EXTRA = { "HTTP-Referer": "https://tracking.orbemedia.com.br", "X-Title": "Orbe Tracking - Orbia" };

export type RespostaIA = { resposta: string; transferir: boolean; qualificado: boolean; resumo?: string };
export type MsgIA = { papel: "cliente" | "orbia"; texto: string };
// Falha de uma chamada: "credito" = chave sem saldo, teto atingido ou inválida (401/402/403); "erro" = qualquer outra
export type FalhaIA = { falha: "credito" | "erro" };

function lerJson(texto: string): RespostaIA | null {
  const limpo = texto.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  const ini = limpo.indexOf("{"), fim = limpo.lastIndexOf("}");
  if (ini < 0 || fim <= ini) return null;
  try {
    const j = JSON.parse(limpo.slice(ini, fim + 1));
    const resposta = String(j.resposta ?? "").trim();
    if (!resposta) return null;
    const transferir = j.transferir === true;
    const qualificado = transferir && j.qualificado === true;
    return { resposta, transferir, qualificado, resumo: qualificado ? String(j.resumo ?? "").trim().slice(0, 220) : undefined };
  } catch {
    return null;
  }
}

// Cache de prompt (Anthropic via OpenRouter): o prompt fixo (2-3 mil tokens) e o histórico se repetem a cada resposta.
// Dois pontos de cache: o fim do prompt e a última mensagem. Leitura de cache custa 10% do preço de entrada.
const CACHE = { type: "ephemeral" };
const comCache = (modelo: string) => modelo.startsWith("anthropic/");

// Respostas: modelo do cliente (padrão Claude Haiku 5.5). Até 3 tentativas.
// Devolve a resposta, ou { falha } quando não deu: quem chamou decide o que fazer (nunca cai sozinho para uma conta da Orbe).
export async function responderOpenRouter(chave: string, modelo: string, prompt: string, historico: MsgIA[]): Promise<RespostaIA | FalhaIA> {
  const mensagens: { role: string; content: unknown }[] = [{ role: "system", content: prompt }];
  for (const m of historico) {
    const role = m.papel === "cliente" ? "user" : "assistant";
    if (mensagens.length === 1 && role === "assistant") continue;
    const ultimo = mensagens[mensagens.length - 1];
    if (ultimo.role === role) ultimo.content = String(ultimo.content) + "\n" + m.texto;
    else mensagens.push({ role, content: m.texto });
  }
  if (mensagens.length === 1) return { falha: "erro" };
  if (comCache(modelo)) {
    const blocos = (i: number) => { mensagens[i].content = [{ type: "text", text: String(mensagens[i].content), cache_control: CACHE }]; };
    blocos(0);
    blocos(mensagens.length - 1);
  }
  const falha: FalhaIA = { falha: "erro" };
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
        body: JSON.stringify({ model: modelo, messages: mensagens, temperature: 0.5, max_tokens: 8000, ...(comJson ? { response_format: { type: "json_object" } } : {}) }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        console.error(`Orbia/OpenRouter: erro ${r.status} (${modelo})`, JSON.stringify(d?.error ?? d).slice(0, 300));
        // Sem crédito / teto atingido / chave inválida: não adianta tentar de novo
        if ([401, 402, 403].includes(r.status)) return { falha: "credito" };
        if (r.status === 400 && comJson) comJson = false;
        continue;
      }
      const texto = d?.choices?.[0]?.message?.content ?? "";
      // max_tokens (8000) é só proteção contra loop; o tamanho da resposta vem das instruções de estilo do prompt. Se mesmo assim cortar, nunca enviar (o JSON pode vir "fechado" com o texto pela metade). Tenta de novo.
      if (d?.choices?.[0]?.finish_reason === "length") {
        console.error(`Orbia/OpenRouter: ${modelo} resposta cortada pelo limite de tokens (saída ${d?.usage?.completion_tokens ?? "?"}); descartada`);
        continue;
      }
      const resp = lerJson(texto);
      const u = d?.usage ?? {};
      console.log(`Orbia/OpenRouter: ${modelo} respondeu em ${Date.now() - inicio}ms${resp ? "" : " (fora do formato)"}; tokens entrada ${u.prompt_tokens ?? "?"}, cache lido ${u.prompt_tokens_details?.cached_tokens ?? 0}, cache gravado ${u.prompt_tokens_details?.cache_write_tokens ?? 0}, saída ${u.completion_tokens ?? "?"}, custo US$ ${u.cost ?? "?"}`);
      if (resp) return resp;
    } catch (e) {
      console.error(`Orbia/OpenRouter: ${modelo} não respondeu`, String(e));
    }
  }
  return falha;
}

// Transcrição: OpenRouter /audio/transcriptions (Whisper). null = usar a reserva.
export async function transcreverOpenRouter(chave: string, base64: string, mime: string): Promise<string | null> {
  const formato = mime.includes("ogg") ? "ogg" : mime.includes("mpeg") || mime.includes("mp3") ? "mp3"
    : mime.includes("mp4") || mime.includes("m4a") || mime.includes("aac") ? "m4a" : mime.includes("wav") ? "wav" : "ogg";
  for (const modelo of ["openai/whisper-large-v3-turbo", "openai/whisper-large-v3"]) {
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
