# Modelos de e-mail da Orbe

Aprovados por Edivaldo em 01/12/2026. Cada modelo tem: `.html` (corpo), `.txt` (versão em texto puro de reserva) e, nos 4 do Supabase e nos demais, `.assunto.txt`.

## Supabase Auth (Authentication > Email Templates)
- acesso → Magic Link / primeiro acesso e definir senha
- redefinir → Reset Password
- confirmacao → Confirm signup
- convite → Invite user
Mantêm `{{ .ConfirmationURL }}`.

## Resend (variáveis no formato {{{VARIAVEL}}})
- boas-vindas (enviar uma vez, no primeiro acesso): NOME, LINK_TRACKING. Remetente tracking@
- relatorio-mensal: NOME, MES, LEADS, LEADS_VARIACAO, VENDAS, VENDAS_VARIACAO, INVESTIMENTO, INVESTIMENTO_NOTA, CUSTO_POR_LEAD, CPL_NOTA, DESTAQUE, PROXIMO_PASSO, LINK_RELATORIO. Remetente relatorios@
- fatura: NOME, MES, NUMERO, DESCRICAO, VENCIMENTO, FORMA_PAGAMENTO, VALOR, LINK_FATURA, LINK_PDF. Remetente financeiro@

## Logos (precisam estar hospedados)
- https://tracking.orbemedia.com.br/logo/horizontal-claro.png (já existe)
- https://tracking.orbemedia.com.br/logo/orbe-media-email.png (hospedar `logo-orbe-media.png`)

Prévias em `previa-*.png` e `previas-html/` (com dados de exemplo).
