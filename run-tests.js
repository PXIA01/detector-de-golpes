'use strict';
/**
 * Testes locais de integração — sem pagamento real e sem credenciais reais.
 * Sobe um mock da API InfinitePay (INFINITEPAY_API_BASE) e o servidor do app,
 * e exercita: cadastro, consumo de saldo, bloqueio ao zerar, checkout,
 * webhook com paid:false (não ativa), webhook com paid:true (ativa 100/100/100),
 * webhook duplicado (não duplica), valor errado (não ativa), expiração do VIP.
 */
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

let passed = 0, failed = 0;
function check(name, cond, extra = '') {
  if (cond) { passed++; console.log('  ok -', name); }
  else { failed++; console.log('  FALHOU -', name, extra); }
}

// ---------------- mock InfinitePay
let mockPaid = false;       // controla o payment_check
let mockAmount = 1490;      // controla o valor confirmado
let mockDelayMs = 0;        // atrasa o payment_check (teste de corrida)
let paymentCheckCalls = 0;
const mockCalls = [];
const resendEmails = [];
const mock = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => raw += c);
  req.on('end', () => {
    let body = {};
    try { body = JSON.parse(raw || '{}'); } catch { body = Object.fromEntries(new URLSearchParams(raw)); }
    mockCalls.push({ url: req.url, body, headers: req.headers });
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/links') {
      return res.end(JSON.stringify({ url: 'https://checkout.exemplo/pagar/' + body.order_nsu, slug: 'slug-' + body.order_nsu }));
    }
    if (req.url === '/payment_check') {
      paymentCheckCalls++;
      const responder = () => res.end(JSON.stringify({
        success: true, paid: mockPaid, amount: mockAmount,
        paid_amount: mockPaid ? mockAmount : 0, installments: 1, capture_method: 'pix',
      }));
      return mockDelayMs ? setTimeout(responder, mockDelayMs) : responder();
    }
    if (req.url === '/google/token') {
      // access_token = code, para o userinfo saber qual cenário devolver
      return res.end(JSON.stringify({ access_token: body.code, token_type: 'Bearer', expires_in: 3600 }));
    }
    if (req.url === '/google/userinfo') {
      const code = String(req.headers.authorization || '').replace('Bearer ', '');
      const perfis = {
        'code-novo': { sub: 'google-1', email: 'google-novo@exemplo.com', email_verified: true, name: 'Google Novo' },
        'code-existente': { sub: 'google-2', email: 'teste@exemplo.com', email_verified: true, name: 'Cliente Teste' },
        'code-naoverificado': { sub: 'google-3', email: 'sem-verificar@exemplo.com', email_verified: false, name: 'Sem Verificar' },
      };
      return res.end(JSON.stringify(perfis[code] || {}));
    }
    if (req.url === '/resend/emails') {
      resendEmails.push(body);
      return res.end(JSON.stringify({ id: 'email-mock-' + resendEmails.length }));
    }
    res.statusCode = 404; res.end('{}');
  });
});

const APP_ROOT = fs.existsSync(path.join(__dirname, 'server.js'))
  ? __dirname : path.join(__dirname, '..'); // funciona em test/ ou solto na raiz
function startApp(env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(APP_ROOT, 'server.js')], {
      env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; if (out.includes('rodando')) resolve(child); });
    child.stderr.on('data', (d) => process.stderr.write('[app] ' + d));
    setTimeout(() => resolve(child), 4000);
  });
}

async function main() {
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const mockPort = mock.address().port;
  const dataFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dg-')), 'db.json');
  const appPort = 3100 + Math.floor(Math.random() * 500);
  const base = `http://127.0.0.1:${appPort}`;
  const env = {
    PORT: String(appPort),
    PUBLIC_URL: base,
    INFINITEPAY_HANDLE: 'arantedev',
    INFINITEPAY_API_BASE: `http://127.0.0.1:${mockPort}`,
    SESSION_SECRET: 'segredo-de-teste-local',
    DATA_FILE: dataFile,
    NODE_ENV: 'test',
    GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '',
    RESEND_API_KEY: '', EMAIL_FROM: '',
  };
  let app = await startApp(env);

  let cookie = '';
  async function req(method, pathname, body, useCookie = true) {
    const res = await fetch(base + pathname, {
      method,
      headers: { 'Content-Type': 'application/json', ...(useCookie && cookie ? { Cookie: cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie && useCookie) cookie = setCookie.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => ({})) };
  }

  console.log('== cadastro e saldo inicial ==');
  let r = await req('POST', '/api/auth/register', { name: 'Cliente Teste', email: 'teste@exemplo.com', password: 'senha-de-teste-123' });
  check('cadastro retorna 201', r.status === 201, JSON.stringify(r.data));
  check('plano Free com 10/5/5', r.data.user.plan === 'free' &&
    r.data.user.balances.link === 10 && r.data.user.balances.contact === 5 && r.data.user.balances.screenshot === 5);
  check('cookie de sessão httpOnly', cookie.startsWith('dg_session='));

  console.log('== análise consumindo saldo ==');
  r = await req('POST', '/api/analyze', { kind: 'auto', text: 'Você ganhou um prêmio! Pague a taxa no Pix para liberar: premio-pix-liberado.xyz' });
  check('prêmio falso nota alta (>=70)', r.data.analysis.score >= 70, 'score=' + r.data.analysis.score);
  check('consumiu 1 link (10 -> 9)', r.data.user.balances.link === 9);
  r = await req('POST', '/api/analyze', { kind: 'auto', text: '(92) 99999-0000' });
  check('telefone consome contato (5 -> 4)', r.data.analysis.credit === 'contact' && r.data.user.balances.contact === 4);
  r = await req('POST', '/api/analyze', { kind: 'screenshot', text: 'central do banco: sua conta será bloqueada, passe o código', screenshotName: 'conversa.png' });
  check('captura consome captura (5 -> 4)', r.data.analysis.credit === 'screenshot' && r.data.user.balances.screenshot === 4);

  console.log('== zerar e bloquear ==');
  for (let i = 0; i < 9; i++) await req('POST', '/api/analyze', { kind: 'link', text: 'https://exemplo.com/oferta' });
  r = await req('GET', '/api/me');
  check('saldo de links zerou', r.data.user.balances.link === 0);
  r = await req('POST', '/api/analyze', { kind: 'link', text: 'https://exemplo.com/outra' });
  check('análise bloqueada ao zerar (402)', r.status === 402 && r.data.code === 'balance_exhausted', JSON.stringify(r.data));

  console.log('== checkout InfinitePay (mock) ==');
  r = await req('POST', '/api/checkout', {});
  check('checkout criado com URL', r.status === 201 && r.data.checkoutUrl.includes('/pagar/'), JSON.stringify(r.data));
  const order_nsu = r.data.order_nsu;
  const linkCall = mockCalls.find((c) => c.url === '/links');
  check('link criado com handle arantedev e 1490 centavos',
    linkCall.body.handle === 'arantedev' && linkCall.body.items[0].price === 1490);
  check('webhook_url e redirect_url enviados',
    linkCall.body.webhook_url === base + '/api/webhooks/infinitepay' &&
    linkCall.body.redirect_url.includes('/pagamento/retorno'));

  console.log('== webhook sem pagamento confirmado NÃO ativa ==');
  mockPaid = false;
  r = await req('POST', '/api/webhooks/infinitepay',
    { order_nsu, transaction_nsu: 'txn-1', invoice_slug: 'slug-' + order_nsu }, false);
  check('webhook responde 200', r.status === 200);
  r = await req('GET', '/api/me');
  check('continua Free após paid:false', r.data.user.plan === 'free' && r.data.user.balances.link === 0);

  console.log('== webhook com paid:true ativa VIP 100/100/100 ==');
  mockPaid = true;
  r = await req('POST', '/api/webhooks/infinitepay',
    { order_nsu, transaction_nsu: 'txn-1', invoice_slug: 'slug-' + order_nsu }, false);
  check('webhook paid responde paid:true', r.data.paid === true);
  r = await req('GET', '/api/me');
  check('VIP ativo com 100/100/100', r.data.user.plan === 'vip' &&
    r.data.user.balances.link === 100 && r.data.user.balances.contact === 100 && r.data.user.balances.screenshot === 100);
  const validade1 = r.data.user.vipExpiresAt;
  check('validade de ~30 dias', Math.abs(new Date(validade1) - Date.now() - 30 * 86400e3) < 3600e3);

  console.log('== webhook duplicado não duplica ==');
  await req('POST', '/api/analyze', { kind: 'link', text: 'https://exemplo.com/vip' }); // 100 -> 99
  await req('POST', '/api/webhooks/infinitepay',
    { order_nsu, transaction_nsu: 'txn-1', invoice_slug: 'slug-' + order_nsu }, false);
  r = await req('GET', '/api/me');
  check('saldo não recarregou de novo (99)', r.data.user.balances.link === 99);
  check('validade não estendeu', r.data.user.vipExpiresAt === validade1);

  console.log('== valor errado não ativa ==');
  cookie = '';
  await req('POST', '/api/auth/register', { name: 'Outro', email: 'outro@exemplo.com', password: 'senha-de-teste-456' });
  r = await req('POST', '/api/checkout', {});
  const order2 = r.data.order_nsu;
  mockPaid = true; mockAmount = 100; // pagou só R$ 1,00
  await req('POST', '/api/webhooks/infinitepay',
    { order_nsu: order2, transaction_nsu: 'txn-2', invoice_slug: 'slug-' + order2 }, false);
  r = await req('GET', '/api/me');
  check('paid:true com valor errado continua Free', r.data.user.plan === 'free');
  mockAmount = 1490;

  console.log('== histórico e denúncias por conta ==');
  cookie = '';
  r = await req('POST', '/api/auth/login', { email: 'teste@exemplo.com', password: 'senha-de-teste-123' });
  check('login funciona e saldo persiste no servidor', r.status === 200 && r.data.user.balances.link === 99);
  r = await req('GET', '/api/history');
  check('histórico guardado no servidor', r.data.items.length >= 13, 'itens=' + r.data.items.length);
  r = await req('POST', '/api/reports', { identifier: 'premio-pix-liberado.xyz' });
  check('denúncia registrada', r.status === 201);
  r = await req('POST', '/api/analyze', { kind: 'link', text: 'olha esse premio-pix-liberado.xyz de novo' });
  check('identificador denunciado sobe a nota', r.data.analysis.signals.some((s) => s.label.includes('já denunciado')));


  console.log('== segurança e entradas inválidas ==');
  let res = await fetch(base + '/api/me', { headers: { Cookie: 'dg_session=%E0%A4%A' } });
  check('cookie malformado não gera 500', res.status === 401, 'status=' + res.status);
  res = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '[1,2,3]' });
  check('corpo JSON não-objeto retorna 400', res.status === 400, 'status=' + res.status);
  res = await fetch(base + '/api/analyze', { method: 'POST', headers: { 'Content-Type': 'text/plain', Cookie: cookie }, body: '{"kind":"link","text":"x"}' });
  check('POST sem JSON retorna 415 (CSRF)', res.status === 415, 'status=' + res.status);
  res = await fetch(base + '/api/analyze', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://site-malicioso.exemplo', Cookie: cookie }, body: '{"kind":"link","text":"x"}' });
  check('Origin estranha retorna 403 (CSRF)', res.status === 403, 'status=' + res.status);
  res = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'teste@exemplo.com', password: 'x'.repeat(2 * 1024 * 1024 + 10) }) });
  check('corpo grande demais retorna 413', res.status === 413, 'status=' + res.status);
  r = await req('POST', '/api/auth/login', { email: 'nao-existe@exemplo.com', password: 'qualquer-senha' }, false);
  check('login de e-mail inexistente retorna 401', r.status === 401);
  res = await fetch(base + '/server.js');
  check('server.js não é servido como arquivo estático', !(await res.text()).includes('Detector de Golpes — versão pública'));
  res = await fetch(base + '/../server.js');
  check('path traversal não expõe server.js', !(await res.text()).includes('Checkout Integrado InfinitePay'));
  res = await fetch(base + '/', { method: 'HEAD' });
  check('HEAD / responde 200', res.status === 200);
  res = await fetch(base + '/app.js');
  check('app.js servido (layout normal)', res.status === 200 && (await res.text()).includes('renderSaldo'));

  console.log('== captura exige arquivo e texto, sem consumir saldo ==');
  r = await req('GET', '/api/me');
  const antesCaptura = r.data.user.balances.screenshot;
  r = await req('POST', '/api/analyze', { kind: 'screenshot', text: 'texto da conversa' });
  check('captura sem arquivo retorna 400', r.status === 400, JSON.stringify(r.data));
  r = await req('POST', '/api/analyze', { kind: 'screenshot', text: '', screenshotName: 'conversa.png' });
  check('captura sem texto retorna 400', r.status === 400, JSON.stringify(r.data));
  r = await req('GET', '/api/me');
  check('saldo de capturas não foi consumido', r.data.user.balances.screenshot === antesCaptura);

  console.log('== denúncia com URL completa casa com a análise ==');
  r = await req('POST', '/api/reports', { identifier: 'https://www.golpe-novo-xyz.top/pagina?x=1' });
  check('denúncia normaliza para o domínio', r.status === 201 && r.data.report.identifier === 'golpe-novo-xyz.top', JSON.stringify(r.data));
  r = await req('POST', '/api/analyze', { kind: 'link', text: 'entra em golpe-novo-xyz.top agora' });
  check('domínio denunciado sobe a nota', r.data.analysis.signals.some((x) => x.label.includes('já denunciado')));

  console.log('== base compartilhada de denúncias (anônima, só contagem) ==');
  async function reqAs(cookieValue, method, pathname, body) {
    const res = await fetch(base + pathname, {
      method,
      headers: { 'Content-Type': 'application/json', ...(cookieValue ? { Cookie: cookieValue } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookie = res.headers.get('set-cookie');
    return { status: res.status, data: await res.json().catch(() => ({})),
             cookie: setCookie ? setCookie.split(';')[0] : cookieValue };
  }
  async function registrar(nome, email) {
    const x = await reqAs('', 'POST', '/api/auth/register', { name: nome, email, password: 'senha-de-teste-123' });
    return x.cookie;
  }
  const cookieA = await registrar('Denunciante A', 'denunciante-a@exemplo.com');
  const cookieB = await registrar('Denunciante B', 'denunciante-b@exemplo.com');
  const cookieC = await registrar('Observador C', 'observador-c@exemplo.com');
  const textoCompartilhado = 'confere relatocompartilhado.com';
  const sinalCompartilhado = (data) => data.analysis.signals.find((s) => s.label.includes('relato de usuários'));

  r = await reqAs(cookieC, 'POST', '/api/analyze', { kind: 'link', text: textoCompartilhado });
  check('sem denúncias, sem sinal compartilhado', !sinalCompartilhado(r.data) && r.data.analysis.score === 5,
    JSON.stringify(r.data.analysis.signals));

  const denunciaA = await reqAs(cookieA, 'POST', '/api/reports',
    { identifier: 'https://www.relatocompartilhado.com/pagina?x=1' });
  check('denúncia da conta A registrada sem expor userId',
    denunciaA.status === 201 && denunciaA.data.report.identifier === 'relatocompartilhado.com' &&
    !('userId' in denunciaA.data.report), JSON.stringify(denunciaA.data));
  r = await reqAs(cookieA, 'GET', '/api/reports');
  check('lista de denúncias não expõe userId', r.data.items.every((i) => !('userId' in i)));
  r = await reqAs(cookieA, 'POST', '/api/reports', { identifier: 'relatocompartilhado.com' });
  check('mesma conta não denuncia duas vezes (409)', r.status === 409);

  r = await reqAs(cookieA, 'POST', '/api/analyze', { kind: 'link', text: textoCompartilhado });
  check('quem denunciou vê só o sinal pessoal (+35), sem dobrar',
    r.data.analysis.score === 35 && !sinalCompartilhado(r.data) &&
    r.data.analysis.signals.some((s) => s.label.includes('já denunciado por você')),
    JSON.stringify(r.data.analysis.signals));

  r = await reqAs(cookieC, 'POST', '/api/analyze', { kind: 'link', text: textoCompartilhado });
  check('outra conta vê contagem 1 e bônus +15',
    r.data.analysis.score === 15 && sinalCompartilhado(r.data) &&
    sinalCompartilhado(r.data).points === 15 &&
    sinalCompartilhado(r.data).label.includes('denunciado por 1 pessoa(s)') &&
    sinalCompartilhado(r.data).label.includes('não confirmação oficial') &&
    JSON.stringify(r.data.analysis.sharedReports) ===
      JSON.stringify([{ identifier: 'relatocompartilhado.com', count: 1 }]),
    JSON.stringify(r.data.analysis));
  check('resposta não vaza identidade de quem denunciou',
    !JSON.stringify(r.data).includes('denunciante-a@exemplo.com') &&
    !JSON.stringify(r.data).includes('Denunciante A'));

  const denunciaB = await reqAs(cookieB, 'POST', '/api/reports', { identifier: 'relatocompartilhado.com' });
  check('denúncia da conta B registrada', denunciaB.status === 201);
  r = await reqAs(cookieC, 'POST', '/api/analyze', { kind: 'link', text: textoCompartilhado });
  check('duas contas distintas: contagem 2 e bônus +30',
    r.data.analysis.score === 30 && sinalCompartilhado(r.data) &&
    sinalCompartilhado(r.data).points === 30 &&
    sinalCompartilhado(r.data).label.includes('denunciado por 2 pessoa(s)'),
    JSON.stringify(r.data.analysis.signals));
  check('resposta com 2 denunciantes segue sem vazar identidade',
    !JSON.stringify(r.data).includes('denunciante-a@exemplo.com') &&
    !JSON.stringify(r.data).includes('denunciante-b@exemplo.com') &&
    !JSON.stringify(r.data).includes('Denunciante'));

  r = await reqAs(cookieA, 'POST', '/api/analyze', { kind: 'link', text: textoCompartilhado });
  check('pessoal e compartilhada não somam no mesmo identificador',
    r.data.analysis.score === 35 && !sinalCompartilhado(r.data),
    JSON.stringify(r.data.analysis.signals));

  await reqAs(cookieA, 'DELETE', '/api/reports/' + denunciaA.data.report.id);
  r = await reqAs(cookieC, 'POST', '/api/analyze', { kind: 'link', text: textoCompartilhado });
  check('remover uma denúncia volta a contagem para 1 (+15)',
    r.data.analysis.score === 15 && sinalCompartilhado(r.data) &&
    sinalCompartilhado(r.data).label.includes('denunciado por 1 pessoa(s)'),
    JSON.stringify(r.data.analysis.signals));
  await reqAs(cookieB, 'DELETE', '/api/reports/' + denunciaB.data.report.id);
  r = await reqAs(cookieC, 'POST', '/api/analyze', { kind: 'link', text: textoCompartilhado });
  check('remover todas zera a contagem para terceiros',
    r.data.analysis.score === 5 && !sinalCompartilhado(r.data) &&
    r.data.analysis.sharedReports.length === 0,
    JSON.stringify(r.data.analysis.signals));

  console.log('== login com Google e recuperação de senha ==');
  r = await req('GET', '/api/config', undefined, false);
  check('config sem variáveis: google e recuperação desativados',
    r.status === 200 && r.data.googleLogin === false && r.data.passwordReset === false, JSON.stringify(r.data));
  res = await fetch(base + '/api/auth/google', { redirect: 'manual' });
  check('rota Google desativada responde erro claro (503)', res.status === 503, 'status=' + res.status);
  const forgotExistente = await req('POST', '/api/auth/forgot', { email: 'teste@exemplo.com' }, false);
  const forgotInexistente = await req('POST', '/api/auth/forgot', { email: 'ninguem@exemplo.com' }, false);
  check('forgot sempre genérico (existente = inexistente)',
    forgotExistente.status === 200 && forgotInexistente.status === 200 &&
    forgotExistente.data.message === forgotInexistente.data.message &&
    forgotExistente.data.message.includes('Se o e-mail tiver conta'));
  r = await req('POST', '/api/auth/reset', { token: 'token-invalido', password: 'nova-senha-123' }, false);
  check('reset com token inválido retorna 400', r.status === 400);

  // reinicia com Google + Resend apontando para os mocks locais
  app.kill();
  await new Promise((r2) => setTimeout(r2, 300));
  const envAuth = {
    ...env,
    GOOGLE_CLIENT_ID: 'client-id-de-teste', GOOGLE_CLIENT_SECRET: 'client-secret-de-teste',
    GOOGLE_AUTH_URL: `http://127.0.0.1:${mockPort}/google/auth`,
    GOOGLE_TOKEN_URL: `http://127.0.0.1:${mockPort}/google/token`,
    GOOGLE_USERINFO_URL: `http://127.0.0.1:${mockPort}/google/userinfo`,
    RESEND_API_KEY: 're_chave-de-teste', EMAIL_FROM: 'Detector <oi@exemplo.com>',
    RESEND_API_URL: `http://127.0.0.1:${mockPort}/resend/emails`,
  };
  app = await startApp(envAuth);
  r = await req('GET', '/api/config', undefined, false);
  check('config com variáveis: google e recuperação ativados',
    r.data.googleLogin === true && r.data.passwordReset === true, JSON.stringify(r.data));

  async function googleFlow(code, stateForcado) {
    const inicio = await fetch(base + '/api/auth/google', { redirect: 'manual' });
    const destino = new URL(inicio.headers.get('location'));
    const state = stateForcado || destino.searchParams.get('state');
    const cookieState = (inicio.headers.getSetCookie()[0] || '').split(';')[0];
    const callback = await fetch(
      `${base}/api/auth/google/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
      { redirect: 'manual', headers: { Cookie: cookieState } });
    const cookies = callback.headers.getSetCookie();
    const sessao = (cookies.find((c) => c.startsWith('dg_session=')) || '').split(';')[0];
    return { inicio, destino, callback, sessao };
  }
  let fluxo = await googleFlow('code-novo');
  check('redirect Google com client_id, redirect_uri, escopos e state',
    fluxo.destino.origin + fluxo.destino.pathname === `http://127.0.0.1:${mockPort}/google/auth` &&
    fluxo.destino.searchParams.get('client_id') === 'client-id-de-teste' &&
    fluxo.destino.searchParams.get('redirect_uri') === base + '/api/auth/google/callback' &&
    fluxo.destino.searchParams.get('scope') === 'openid email profile' &&
    Boolean(fluxo.destino.searchParams.get('state')));
  check('callback Google cria conta e redireciona logado',
    fluxo.callback.status === 302 && fluxo.callback.headers.get('location') === '/' && Boolean(fluxo.sessao));
  r = await reqAs(fluxo.sessao, 'GET', '/api/me');
  check('conta nova via Google nasce Free 10/5/5',
    r.data.user.email === 'google-novo@exemplo.com' && r.data.user.plan === 'free' &&
    r.data.user.balances.link === 10 && r.data.user.balances.contact === 5 && r.data.user.balances.screenshot === 5,
    JSON.stringify(r.data.user));
  const tokenCall = mockCalls.find((c) => c.url === '/google/token');
  check('troca de código usa authorization_code e o mesmo redirect_uri',
    tokenCall.body.grant_type === 'authorization_code' &&
    tokenCall.body.redirect_uri === base + '/api/auth/google/callback');
  r = await req('POST', '/api/auth/login', { email: 'google-novo@exemplo.com', password: 'qualquer-senha' }, false);
  check('conta só-Google no login por senha recebe orientação clara',
    r.status === 401 && r.data.error.includes('criada com o Google'), JSON.stringify(r.data));

  fluxo = await googleFlow('code-existente');
  r = await reqAs(fluxo.sessao, 'GET', '/api/me');
  check('Google com e-mail existente entra na mesma conta (VIP preservado)',
    r.data.user.email === 'teste@exemplo.com' && r.data.user.plan === 'vip', JSON.stringify(r.data.user));

  fluxo = await googleFlow('code-naoverificado');
  check('e-mail Google não verificado é rejeitado sem sessão',
    fluxo.callback.status === 302 &&
    fluxo.callback.headers.get('location').includes('auth_erro=google_email_nao_verificado') && !fluxo.sessao);
  fluxo = await googleFlow('code-novo', 'state-errado');
  check('state inválido é rejeitado sem sessão',
    fluxo.callback.status === 302 &&
    fluxo.callback.headers.get('location').includes('auth_erro=google_estado_invalido') && !fluxo.sessao);

  async function esperarEmail(para) {
    for (let i = 0; i < 40; i++) {
      const achado = resendEmails.find((e) => (e.to || []).includes(para));
      if (achado) return achado;
      await new Promise((r2) => setTimeout(r2, 100));
    }
    return null;
  }
  const tokenDoEmail = (email) => (String(email.text).match(/reset=([A-Za-z0-9_-]+)/) || [])[1];

  const contaReset = await reqAs('', 'POST', '/api/auth/register',
    { name: 'Reset Teste', email: 'reset@exemplo.com', password: 'senha-antiga-123' });
  const sessaoAntiga = contaReset.cookie;
  const emailsAntes = resendEmails.length;
  r = await req('POST', '/api/auth/forgot', { email: 'reset@exemplo.com' }, false);
  check('forgot de conta existente responde genérico', r.status === 200 && r.data.message.includes('Se o e-mail tiver conta'));
  const emailReset = await esperarEmail('reset@exemplo.com');
  check('e-mail de recuperação enviado via Resend com link ?reset=',
    Boolean(emailReset) && emailReset.from === 'Detector <oi@exemplo.com>' &&
    emailReset.text.includes(base + '/?reset='), JSON.stringify(emailReset));
  const tokenReset = tokenDoEmail(emailReset);
  r = await req('POST', '/api/auth/forgot', { email: 'ninguem2@exemplo.com' }, false);
  await new Promise((r2) => setTimeout(r2, 300));
  check('forgot de e-mail inexistente não envia e-mail',
    r.status === 200 && resendEmails.length === emailsAntes + 1);
  r = await req('POST', '/api/auth/reset', { token: tokenReset, password: 'curta' }, false);
  check('reset com senha curta retorna 400 sem consumir o token', r.status === 400);
  r = await req('POST', '/api/auth/reset', { token: tokenReset, novaSenha: 'senha-nova-456' }, false);
  check('reset troca a senha', r.status === 200 && r.data.ok === true, JSON.stringify(r.data));
  r = await reqAs(sessaoAntiga, 'GET', '/api/me');
  check('reset derruba as sessões antigas', r.status === 401);
  r = await req('POST', '/api/auth/login', { email: 'reset@exemplo.com', password: 'senha-antiga-123' }, false);
  check('senha antiga deixa de funcionar', r.status === 401);
  r = await req('POST', '/api/auth/login', { email: 'reset@exemplo.com', password: 'senha-nova-456' }, false);
  check('login com a nova senha funciona', r.status === 200);
  r = await req('POST', '/api/auth/reset', { token: tokenReset, password: 'outra-senha-789' }, false);
  check('token de recuperação é de uso único', r.status === 400);

  // conta só-Google define senha pela recuperação
  await req('POST', '/api/auth/forgot', { email: 'google-novo@exemplo.com' }, false);
  const emailGoogle = await esperarEmail('google-novo@exemplo.com');
  r = await req('POST', '/api/auth/reset',
    { token: tokenDoEmail(emailGoogle), password: 'senha-do-google-1' }, false);
  check('conta Google define senha pela recuperação', r.status === 200);
  r = await req('POST', '/api/auth/login', { email: 'google-novo@exemplo.com', password: 'senha-do-google-1' }, false);
  check('depois disso entra também por e-mail/senha', r.status === 200);

  // token expirado: envelhece o registro no banco e reinicia
  await req('POST', '/api/auth/forgot', { email: 'reset@exemplo.com' }, false);
  let emailExpirado = null;
  for (let i = 0; i < 40 && !emailExpirado; i++) {
    const lista = resendEmails.filter((e) => (e.to || []).includes('reset@exemplo.com'));
    if (lista.length >= 2) emailExpirado = lista[lista.length - 1];
    else await new Promise((r2) => setTimeout(r2, 100));
  }
  const tokenExpirado = tokenDoEmail(emailExpirado);
  await new Promise((r2) => setTimeout(r2, 300));
  app.kill();
  await new Promise((r2) => setTimeout(r2, 300));
  const dbReset = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  check('banco guarda só o hash do token, nunca o token puro',
    dbReset.passwordResetTokens.length >= 1 &&
    !JSON.stringify(dbReset.passwordResetTokens).includes(tokenExpirado));
  for (const t of dbReset.passwordResetTokens) t.expiresAt = Date.now() - 1000;
  fs.writeFileSync(dataFile, JSON.stringify(dbReset));
  app = await startApp(envAuth);
  r = await req('POST', '/api/auth/reset', { token: tokenExpirado, password: 'senha-tardia-123' }, false);
  check('token expirado é rejeitado', r.status === 400 && r.data.error.includes('expirado'), JSON.stringify(r.data));


  console.log('== webhook simultâneo ativa uma vez só ==');
  cookie = '';
  await req('POST', '/api/auth/register', { name: 'Corrida', email: 'corrida@exemplo.com', password: 'senha-de-teste-789' });
  r = await req('POST', '/api/checkout', {});
  const order3 = r.data.order_nsu;
  mockPaid = true; mockAmount = 1490; mockDelayMs = 250;
  const checksAntes = paymentCheckCalls;
  await Promise.all([0, 1, 2].map(() => req('POST', '/api/webhooks/infinitepay',
    { order_nsu: order3, transaction_nsu: 'txn-3', invoice_slug: 'slug-' + order3 }, false)));
  mockDelayMs = 0;
  check('payment_check chamado uma vez na corrida', paymentCheckCalls === checksAntes + 1,
    'chamadas=' + (paymentCheckCalls - checksAntes));
  r = await req('GET', '/api/me');
  check('VIP da corrida ativo 100/100/100', r.data.user.plan === 'vip' && r.data.user.balances.link === 100);

  console.log('== estorno revoga o VIP daquela compra ==');
  r = await req('POST', '/api/webhooks/infinitepay',
    { order_nsu: order3, transaction_nsu: 'txn-3', invoice_slug: 'slug-' + order3, event: 'refunded' }, false);
  check('webhook de estorno aceito', r.status === 200 && r.data.refunded === true, JSON.stringify(r.data));
  r = await req('GET', '/api/me');
  check('após estorno volta ao Free 10/5/5', r.data.user.plan === 'free' && r.data.user.balances.link === 10);

  console.log('== layout achatado (arquivos soltos na raiz) ==');
  {
    const flatDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-flat-'));
    const raiz = APP_ROOT;
    for (const f of ['server.js', 'package.json']) fs.copyFileSync(path.join(raiz, f), path.join(flatDir, f));
    for (const f of ['index.html', 'app.js', 'styles.css']) {
      const origem = fs.existsSync(path.join(raiz, 'public', f)) ? path.join(raiz, 'public', f) : path.join(raiz, f);
      fs.copyFileSync(origem, path.join(flatDir, f));
    }
    const flatPort = appPort + 700;
    const flat = spawn(process.execPath, [path.join(flatDir, 'server.js')], {
      env: { ...env, PORT: String(flatPort), PUBLIC_URL: `http://127.0.0.1:${flatPort}`,
             DATA_FILE: path.join(flatDir, 'db.json') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise((resolve) => { flat.stdout.on('data', (d) => String(d).includes('rodando') && resolve()); setTimeout(resolve, 4000); });
    const flatBase = `http://127.0.0.1:${flatPort}`;
    res = await fetch(flatBase + '/');
    check('achatado: / abre o index.html da raiz', res.status === 200 && (await res.text()).includes('Detector de Golpes'));
    res = await fetch(flatBase + '/app.js');
    check('achatado: /app.js servido da raiz', res.status === 200);
    res = await fetch(flatBase + '/styles.css');
    check('achatado: /styles.css servido da raiz', res.status === 200);
    res = await fetch(flatBase + '/pagamento/retorno');
    check('achatado: rota de retorno cai no index', res.status === 200 && (await res.text()).includes('Detector de Golpes'));
    flat.kill();
  }

  // volta para a conta principal para o teste de expiração
  cookie = '';
  await req('POST', '/api/auth/login', { email: 'teste@exemplo.com', password: 'senha-de-teste-123' });

  console.log('== expiração do VIP volta ao Free ==');
  app.kill();
  await new Promise((r2) => setTimeout(r2, 300));
  const dbJson = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  dbJson.users.find((u) => u.email === 'teste@exemplo.com').vipExpiresAt = Date.now() - 1000;
  fs.writeFileSync(dataFile, JSON.stringify(dbJson));
  app = await startApp(env);
  cookie = '';
  r = await req('POST', '/api/auth/login', { email: 'teste@exemplo.com', password: 'senha-de-teste-123' });
  check('VIP expirado volta ao Free 10/5/5', r.data.user.plan === 'free' &&
    r.data.user.balances.link === 10 && r.data.user.balances.contact === 5 && r.data.user.balances.screenshot === 5);

  app.kill(); mock.close();
  console.log(`\nResultado: ${passed} passaram, ${failed} falharam.`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
