# Detector de Golpes — versão pública para clientes

Aplicativo web completo e implantável: página de venda, cadastro/login (e-mail/senha, Google opcional e recuperação de senha por e-mail), análise de risco com saldo no servidor e VIP ativado automaticamente após a confirmação do pagamento na InfinitePay.

- **Free:** 10 links/mensagens, 5 contatos, 5 capturas de tela.
- **VIP:** R$ 14,90 por 30 dias, com 100 links, 100 contatos e 100 capturas.
- Indicadores de saldo sempre visíveis; ao zerar um tipo, ele bloqueia e aparece o botão de ativar o VIP / ativar novamente.
- Node.js **sem dependências externas** (Node 18+; recomendado 22/24). Sobe em Render, Railway, VPS ou qualquer lugar que rode Node ou Docker.

## Como o pagamento se confirma sozinho

1. Cliente logado toca em **Ativar o VIP**.
2. O servidor cria um pedido próprio e pede um link ao Checkout Integrado da InfinitePay (`POST https://api.checkout.infinitepay.io/links`, handle `arantedev`, item de 1490 centavos, `order_nsu`, `redirect_url` e `webhook_url`).
3. Cliente paga no Pix ou cartão na página da InfinitePay e volta para `/pagamento/retorno`.
4. A InfinitePay avisa nosso servidor pelo webhook (`/api/webhooks/infinitepay`).
5. **Antes de ativar qualquer coisa**, o servidor confirma direto na InfinitePay (`POST /payment_check` com handle, `order_nsu`, `transaction_nsu` e `slug`). O VIP só ativa se a resposta trouxer `paid: true` **e** o valor for R$ 14,90. Aviso falso, pagamento não feito ou valor errado não ativam nada. Webhook repetido também não recarrega de novo (pedido já pago é ignorado).
6. Confirmado: saldo vira 100/100/100 por 30 dias na conta do cliente. Ao expirar, volta ao Free com saldo novo.

> O link de pagamento manual criado no app da InfinitePay **não** serve para isso: ele não avisa o servidor nem identifica o cliente. Quem faz a confirmação automática é o Checkout Integrado acima.

## Denúncias: base pessoal + compartilhada anônima

Ao denunciar um link, telefone ou chave Pix, o identificador normalizado fica salvo na conta de quem denunciou e também passa a ajudar outras pessoas:

- **Sinal pessoal (+35):** se o identificador aparece de novo numa análise da própria conta, a nota sobe com o aviso "já denunciado por você".
- **Sinal compartilhado (+15 ou +30):** se o identificador foi denunciado por **outras** contas, a análise mostra só a contagem de contas distintas — "denunciado por N pessoa(s) no Detector (relato de usuários, não confirmação oficial)" — com +15 para 1 conta e +30 para 2 ou mais. Pessoal e compartilhada não somam para o mesmo identificador da própria conta, e a nota continua com teto de 100.
- **Privacidade:** nenhuma resposta da API ou da tela expõe quem denunciou, e-mail ou lista de denunciantes — só o número de contas distintas. Uma conta conta uma única vez por identificador, e remover a denúncia faz ela deixar de contar para todo mundo.
- **Honestidade:** denúncia é **relato de usuário, não fato confirmado** e não é enviada automaticamente para banco, polícia ou WhatsApp. Ainda **não há moderação nem contestação** (limitação conhecida): um identificador inocente pode ser denunciado por engano ou má-fé e só some da contagem se quem denunciou remover. Antes de divulgar identificadores publicamente ou usar a contagem como prova, é preciso criar moderação e direito de contestação.

## Login com Google e recuperação de senha (opcionais)

Os dois recursos ligam por variável de ambiente. Sem configurar, o botão "Entrar com Google" e o link "Esqueci minha senha" nem aparecem, as rotas respondem erro claro e o login por e-mail/senha funciona como antes. A tela descobre o que está ligado em `GET /api/config` (só booleanos, nenhum segredo).

### Login com Google
Fluxo OAuth 2.0 (authorization code) só com módulos nativos: `GET /api/auth/google` redireciona para o Google com `state` anti-CSRF (cookie `httpOnly` assinado + registro no servidor, uso único, 10 minutos), escopos `openid email profile`; o callback valida o `state`, troca o código por token, busca o perfil e exige `email_verified: true`. Se já existe conta com aquele e-mail, entra na **mesma** conta (saldo/plano intactos, Google vinculado); se não existe, cria conta Free 10/5/5 sem senha. Conta criada só com Google que tentar entrar por senha recebe orientação para entrar com o Google ou definir senha pela recuperação. `client_secret`, tokens e código de autorização nunca são logados.

Para ativar:
1. No [Google Cloud Console](https://console.cloud.google.com), crie um projeto e configure a **tela de consentimento OAuth** (externa, nome do app, e-mail de suporte).
2. Em **Credenciais → Criar credenciais → ID do cliente OAuth → Aplicativo da Web**, cadastre o URI de redirecionamento **exato**: `{PUBLIC_URL}/api/auth/google/callback` — em produção, `https://detector-de-golpes-production.up.railway.app/api/auth/google/callback`. Se o domínio mudar, cadastre o novo URI lá e atualize `PUBLIC_URL`.
3. Configure na hospedagem `GOOGLE_CLIENT_ID` e `GOOGLE_CLIENT_SECRET` (segredo só na hospedagem, nunca no código nem no chat) e reinicie.

### Recuperação de senha
"Esqueci minha senha" (`POST /api/auth/forgot`) responde **sempre a mesma mensagem genérica**, exista conta ou não. Para conta existente, gera token aleatório forte, guarda só o hash SHA-256 no banco, com validade de 1 hora e uso único (pedir de novo invalida o anterior), e envia o link `{PUBLIC_URL}/?reset=TOKEN` por e-mail via API do [Resend](https://resend.com). `POST /api/auth/reset` valida o token, grava a nova senha com `scrypt`, invalida o token e **encerra as outras sessões** da conta. Há limite de tentativas por IP e por e-mail.

Para ativar:
1. Crie conta no Resend, verifique um domínio seu (registros DNS que o Resend indica) e gere uma API key.
2. Configure na hospedagem `RESEND_API_KEY` e `EMAIL_FROM` (ex.: `Detector de Golpes <nao-responda@seudominio.com.br>`, usando o domínio verificado) e reinicie.
3. Sem essas variáveis, nenhum e-mail sai (o servidor só registra no log que o envio está desativado, sem token) e o link "Esqueci minha senha" fica escondido — quem esquecer a senha fica sem autoatendimento, então ative antes de divulgar.

Limitações honestas: o Google exige a tela de consentimento publicada para qualquer pessoa entrar (em modo de teste, só e-mails cadastrados como testadores); o Resend exige domínio verificado para enviar para qualquer destinatário (sem domínio, só envia para o e-mail dono da conta Resend); não há verificação de e-mail no cadastro por senha nem login por outros provedores.

## Rodar localmente

```bash
cd app-publico
PUBLIC_URL=http://localhost:3000 SESSION_SECRET=um-segredo-local-qualquer npm start
# abra http://localhost:3000
```

Testes (sobem um mock da InfinitePay; nenhum pagamento real, nenhuma credencial real):

```bash
npm test
```

Os testes cobrem: login com Google e recuperação de senha com mocks locais do Google e do Resend (config desativada sem variáveis, conta nova via Google, vínculo à conta existente pelo e-mail, e-mail não verificado e `state` inválido rejeitados, `forgot` sempre genérico sem enviar para e-mail inexistente, token guardado só como hash, expirado e de uso único rejeitados, reset trocando a senha e derrubando sessões, conta só-Google definindo senha pela recuperação), cadastro e saldo inicial 10/5/5, análise consumindo o crédito certo (link/contato/captura), bloqueio ao zerar, criação do checkout com handle e 1490 centavos, webhook com `paid: false` **sem** ativar, webhook com `paid: true` ativando 100/100/100 por 30 dias, webhook duplicado e simultâneo sem ativar duas vezes, valor errado sem ativar, estorno revogando o VIP, histórico/denúncias por conta, base compartilhada de denúncias (outra conta vê contagem e bônus +15/+30, mesma conta não dobra nem soma pessoal com compartilhada, remoção reduz/zera a contagem para terceiros e nenhuma resposta vaza a identidade de quem denunciou), segurança (CSRF, cookie malformado, corpo grande, path traversal), layout achatado com arquivos soltos na raiz e expiração do VIP voltando ao Free.

## Implantação pública — passo a passo

### 1. Habilitar o Checkout Integrado na InfinitePay
No app ou na Conta Web da InfinitePay, abra **Configurações do Checkout** e ligue **Habilitar checkout integrado**. Sem isso, a API recusa criar links. A chave de API (`inchk_...`) só é necessária para opções avançadas (validade do link, pagamento único, desconto no Pix); para o fluxo básico, handle + webhook + `payment_check` bastam. Se gerar a chave, guarde **só** na variável de ambiente da hospedagem — nunca no código, nunca no chat.

### 2. Escolher onde hospedar
Qualquer uma destas funciona; o app é um processo Node só:

- **Render** (web service): build vazio, start `npm start`. Para o banco JSON sobreviver a reinícios, adicione um **Persistent Disk** e aponte `DATA_FILE` para dentro dele (ex.: `/data/db.json`).
- **Railway**: deploy do repositório GitHub, start `npm start`, adicione um **Volume** montado em `/data`, `DATA_FILE=/data/db.json` e `TRUST_PROXY=1`. Netlify e Vercel **não** servem para esta versão: ela é um servidor Node ligado o tempo todo, não página parada nem função temporária.
- **VPS** (ex.: máquina sua com Docker): `docker build -t detector .` e `docker run -d -p 3000:3000 -v detector-data:/data --env-file .env detector`, com um proxy HTTPS na frente (Caddy ou Nginx + Let's Encrypt).

HTTPS é obrigatório em produção: a InfinitePay precisa alcançar seu webhook e o cookie de sessão ganha a marca `Secure` quando `PUBLIC_URL` começa com `https://`.

### 3. Variáveis de ambiente
Veja `.env.example`. As essenciais:

| Variável | Valor |
|---|---|
| `PUBLIC_URL` | URL pública final, sem barra no fim. Ex.: `https://detector.seudominio.com.br` |
| `INFINITEPAY_HANDLE` | `arantedev` |
| `INFINITEPAY_API_KEY` | opcional, só opções avançadas |
| `SESSION_SECRET` | segredo longo e aleatório, só seu |
| `PORT` | a hospedagem costuma definir sozinha |
| `DATA_FILE` | caminho do banco JSON em disco persistente |
| `TRUST_PROXY` | `1` na Railway/Render (atrás de proxy), para o limite de tentativas enxergar o IP real |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | opcionais; ligam o login com Google (ver seção acima) |
| `RESEND_API_KEY` / `EMAIL_FROM` | opcionais; ligam a recuperação de senha por e-mail (ver seção acima) |

A URL de webhook que a InfinitePay vai chamar é montada automaticamente: **`{PUBLIC_URL}/api/webhooks/infinitepay`**. Não precisa cadastrar em nenhum painel: ela vai em cada link criado.

### 4. Domínio
Aponte o domínio (ou subdomínio) para a hospedagem e só então fixe `PUBLIC_URL` com ele. Se trocar o domínio depois, atualize `PUBLIC_URL` e reinicie — links de checkout antigos continuam apontando para o endereço antigo.

### 5. Testar a compra real de R$ 14,90
1. Abra o app publicado, crie uma conta de teste sua.
2. Gaste os links do Free (ou vá direto) e toque em **Ativar o VIP**.
3. Confira se o checkout da InfinitePay abre com **R$ 14,90**, descrição "Detector de Golpes VIP mensal" e recebendo para a sua conta.
4. Pague de verdade (Pix ou cartão) — é a única forma de validar ponta a ponta; depois você pode se reembolsar/estornar pela InfinitePay se quiser.
5. Confira: volta para a tela "VIP ativado", saldo 100/100/100, validade de 30 dias.
6. Confira na InfinitePay, em **Suas vendas** (filtro Checkout integrado), se a venda aparece.
7. Teste também o caminho triste: abrir o checkout e **não** pagar — o plano tem que continuar Free.

## Banco de dados: limitação atual e caminho para Postgres

Hoje as contas, sessões, pedidos, histórico e denúncias ficam num **arquivo JSON** (`DATA_FILE`), com escrita atômica. Isso é suficiente para começar e validar vendas, com duas limitações claras:

- **Uma instância só:** não rode duas cópias do app ao mesmo tempo apontando para o mesmo arquivo.
- **Disco persistente obrigatório:** sem volume/disco, cada reinício da hospedagem apaga contas e saldos. Faça backup do arquivo.

Quando o volume de clientes crescer, migre para **Postgres**: crie tabelas `users`, `sessions`, `orders`, `analyses`, `reports` com os mesmos campos usados em `server.js` e troque as funções `loadDb`/`saveDb` e os acessos a `db.*` por consultas SQL. O restante (regras de saldo, análise, checkout, webhook) não muda.

## Estrutura

```
server.js            servidor completo (contas, saldo, análise, checkout, webhook)
index.html           página de venda + aplicativo (pt-BR, mobile-first)
styles.css
app.js
public/              cópia dos três arquivos acima (layout alternativo)
test/run-tests.js    testes locais com mock da InfinitePay
Dockerfile
.dockerignore
.env.example
```

## Layout dos arquivos (GitHub)

O servidor funciona nos dois layouts: com `index.html`, `app.js` e `styles.css` dentro de `public/` **ou** soltos na raiz do repositório (quando o envio pelo site do GitHub achata as pastas). Só esses três nomes são servidos da raiz — `server.js`, `.env` e o banco nunca são expostos. O zip de entrega já traz os arquivos na raiz, prontos para substituir no repositório.

## Segurança e honestidade do produto

- Senha guardada com hash `scrypt` + sal; sessão por cookie `httpOnly` assinado. Login com Google exige e-mail verificado e `state` anti-CSRF de uso único; token de recuperação é guardado só como hash, vale 1 hora, é de uso único e o pedido de recuperação não revela se o e-mail tem conta.
- Nenhum dado de cartão passa pelo nosso servidor: pagamento é na página da InfinitePay.
- A captura de tela não é enviada nem guardada no servidor (só o nome do arquivo no histórico); a análise usa o texto colado pelo cliente. Leitura automática da imagem (OCR) é uma melhoria futura — não prometa isso ao cliente ainda.
- A nota de risco é estimativa de prevenção, não prova de crime. Denúncias alimentam a base compartilhada anônima descrita acima (só contagem de contas distintas, relato não confirmado, sem envio automático a banco/polícia). Moderação e direito de contestação ainda não existem — são limitação conhecida e requisito antes de publicar qualquer identificador ou tratar a contagem como prova.
- Sem renovação automática: o VIP vale 30 dias por pagamento; acabou o saldo ou o prazo, o cliente ativa de novo pelo mesmo botão.
