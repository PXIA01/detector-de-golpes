'use strict';
/**
 * Detector de Golpes — versão pública de produção (código implantável)
 * Node.js sem dependências externas. Requer Node 18+ (fetch nativo); recomendado Node 22/24.
 *
 * Pagamento: Checkout Integrado InfinitePay.
 *  - Servidor cria link: POST {INFINITEPAY_API_BASE}/links
 *  - Webhook avisa; servidor confirma: POST {INFINITEPAY_API_BASE}/payment_check
 *  - VIP só ativa se payment_check responder paid:true e o valor bater (R$ 14,90 = 1490 centavos).
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');

const CONFIG = {
  port: Number(process.env.PORT || 3000),
  publicUrl: (process.env.PUBLIC_URL || '').replace(/\/+$/, ''),
  handle: process.env.INFINITEPAY_HANDLE || 'arantedev',
  apiKey: process.env.INFINITEPAY_API_KEY || '',
  apiBase: (process.env.INFINITEPAY_API_BASE || 'https://api.checkout.infinitepay.io').replace(/\/+$/, ''),
  sessionSecret: process.env.SESSION_SECRET || '',
  dataFile: process.env.DATA_FILE || path.join(ROOT, 'data', 'db.json'),
  // Atrás de proxy confiável (Railway/Render): use TRUST_PROXY=1 para o
  // rate-limit enxergar o IP real do cliente via X-Forwarded-For.
  trustProxy: process.env.TRUST_PROXY === '1',
  // Login com Google (opcional): sem as duas variáveis, o botão some da tela
  // e as rotas respondem erro claro — o login por e-mail/senha segue igual.
  googleClientId: process.env.GOOGLE_CLIENT_ID || '',
  googleClientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
  // Recuperação de senha por e-mail via Resend (opcional).
  resendApiKey: process.env.RESEND_API_KEY || '',
  emailFrom: process.env.EMAIL_FROM || '',
  vipPriceCents: 1490,
  vipDays: 30,
};
if (!Number.isInteger(CONFIG.port) || CONFIG.port < 1 || CONFIG.port > 65535) CONFIG.port = 3000;
if (CONFIG.publicUrl && !/^https?:\/\/[^/\s]+$/.test(CONFIG.publicUrl)) {
  console.warn('[aviso] PUBLIC_URL inválida (esperado https://dominio, sem caminho):', CONFIG.publicUrl);
  CONFIG.publicUrl = '';
}
const TEST_MODE = process.env.NODE_ENV === 'test';
const GOOGLE_AUTH_URL = TEST_MODE && process.env.GOOGLE_AUTH_URL
  ? process.env.GOOGLE_AUTH_URL : 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = TEST_MODE && process.env.GOOGLE_TOKEN_URL
  ? process.env.GOOGLE_TOKEN_URL : 'https://oauth2.googleapis.com/token';
const GOOGLE_USERINFO_URL = TEST_MODE && process.env.GOOGLE_USERINFO_URL
  ? process.env.GOOGLE_USERINFO_URL : 'https://openidconnect.googleapis.com/v1/userinfo';
const RESEND_API_URL = TEST_MODE && process.env.RESEND_API_URL
  ? process.env.RESEND_API_URL : 'https://api.resend.com/emails';
const googleLoginEnabled = () => Boolean(CONFIG.googleClientId && CONFIG.googleClientSecret);
const passwordResetEnabled = () => Boolean(CONFIG.resendApiKey && CONFIG.emailFrom);
if (!CONFIG.sessionSecret) {
  CONFIG.sessionSecret = crypto.randomBytes(32).toString('hex');
  console.warn('[aviso] SESSION_SECRET não definido: sessões serão invalidadas a cada reinício. Defina em produção.');
}

const QUOTAS = {
  free: { link: 10, contact: 5, screenshot: 5 },
  vip: { link: 100, contact: 100, screenshot: 100 },
};
const CREDIT_LABEL = { link: 'links', contact: 'contatos', screenshot: 'capturas de tela' };

// ---------------------------------------------------------------- banco (JSON)
let db = loadDb();
let writeQueue = Promise.resolve();

function emptyDb() { return { users: [], sessions: [], orders: [], analyses: [], reports: [], passwordResetTokens: [] }; }
function loadDb() {
  let raw;
  try { raw = fs.readFileSync(CONFIG.dataFile, 'utf8'); }
  catch { return emptyDb(); } // primeira execução: arquivo ainda não existe
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('formato inválido');
    const loaded = emptyDb();
    for (const key of Object.keys(loaded)) {
      if (Array.isArray(parsed[key])) loaded[key] = parsed[key];
    }
    // Normaliza usuários antigos/incompletos para nunca quebrar saldo/plano.
    for (const u of loaded.users) {
      if (!QUOTAS[u.plan]) u.plan = 'free';
      u.balances = { ...QUOTAS[u.plan], ...(u.balances || {}) };
      for (const k of Object.keys(QUOTAS.free)) {
        if (!Number.isFinite(u.balances[k]) || u.balances[k] < 0) u.balances[k] = QUOTAS[u.plan][k];
      }
      if (!u.createdAt) u.createdAt = Date.now();
    }
    return loaded;
  } catch (e) {
    // Banco corrompido: preserva cópia para recuperação manual em vez de
    // apagar contas/saldos silenciosamente na próxima gravação.
    const backup = CONFIG.dataFile + '.corrompido-' + Date.now();
    try { fs.renameSync(CONFIG.dataFile, backup); } catch { /* mantém o original */ }
    console.error(`[erro] banco ilegível (${e.message}). Cópia preservada em ${backup}; começando vazio.`);
    return emptyDb();
  }
}
function saveDb() {
  const snapshot = JSON.stringify(db, null, 2);
  writeQueue = writeQueue.then(async () => {
    await fs.promises.mkdir(path.dirname(CONFIG.dataFile), { recursive: true });
    const tmp = CONFIG.dataFile + '.tmp';
    const handle = await fs.promises.open(tmp, 'w');
    try { await handle.writeFile(snapshot, 'utf8'); await handle.sync(); }
    finally { await handle.close(); }
    await fs.promises.rename(tmp, CONFIG.dataFile); // escrita atômica
  }).catch((e) => console.error('[erro] salvar banco:', e.message));
  return writeQueue;
}

// ---------------------------------------------------------------- utilidades
const now = () => Date.now();
const iso = (t) => new Date(t).toISOString();
function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function sign(value) { return crypto.createHmac('sha256', CONFIG.sessionSecret).update(value).digest('hex'); }
function safeEqual(a, b) {
  const ba = Buffer.from(String(a)); const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}
function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}
function publicUser(u) {
  return {
    id: u.id, name: u.name, email: u.email, plan: u.plan,
    balances: { ...u.balances }, quotas: { ...QUOTAS[u.plan] },
    vipExpiresAt: u.vipExpiresAt ? iso(u.vipExpiresAt) : null,
    createdAt: iso(u.createdAt),
  };
}
/** Se o VIP expirou, volta ao Free com saldo novo. Retorna true se mudou. */
function applyExpiry(user) {
  if (user.plan === 'vip' && user.vipExpiresAt && user.vipExpiresAt <= now()) {
    user.plan = 'free';
    user.balances = { ...QUOTAS.free };
    user.vipExpiresAt = null;
    user.vipOrderNsu = null;
    return true;
  }
  return false;
}
function activateVip(user, orderNsu) {
  user.plan = 'vip';
  user.balances = { ...QUOTAS.vip };
  user.vipExpiresAt = now() + CONFIG.vipDays * 24 * 60 * 60 * 1000;
  user.vipOrderNsu = orderNsu || null;
}

// rate limit simples em memória (por IP + rota)
const rateBuckets = new Map();
function rateLimited(key, limit, windowMs) {
  const t = now();
  if (rateBuckets.size > 5000) { // evita crescimento sem limite da memória
    for (const [k, arr] of rateBuckets) {
      if (!arr.length || t - arr[arr.length - 1] > 3600e3) rateBuckets.delete(k);
    }
  }
  const arr = (rateBuckets.get(key) || []).filter((x) => t - x < windowMs);
  arr.push(t);
  rateBuckets.set(key, arr);
  return arr.length > limit;
}
function clientIp(req) {
  if (CONFIG.trustProxy) {
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (forwarded) return forwarded;
  }
  return req.socket.remoteAddress || 'local';
}

// ---------------------------------------------------------------- análise de risco
const OFFICIAL_DOMAINS = [
  'shopee.com.br', 'mercadolivre.com.br', 'amazon.com.br', 'magazineluiza.com.br',
  'americanas.com.br', 'casasbahia.com.br', 'nubank.com.br', 'itau.com.br',
  'bradesco.com.br', 'santander.com.br', 'bb.com.br', 'caixa.gov.br', 'gov.br',
  'correios.com.br', 'pix.bcb.gov.br', 'bcb.gov.br', 'google.com', 'youtube.com',
  'instagram.com', 'facebook.com', 'whatsapp.com', 'tiktok.com',
];
const BRAND_WORDS = ['shopee', 'mercadolivre', 'mercado-livre', 'amazon', 'magalu', 'nubank',
  'itau', 'bradesco', 'santander', 'correios', 'americanas', 'casasbahia', 'pix', 'banco'];
const SUSPICIOUS_TLDS = ['.xyz', '.top', '.click', '.online', '.site', '.fun', '.icu', '.buzz', '.live', '.shop', '.store', '.vip', '.win', '.loan'];
const SHORTENERS = ['bit.ly', 'tinyurl.com', 'cutt.ly', 'rebrand.ly', 'is.gd', 't.co', 'encurtador.dev', 'abre.ai'];

const FILE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'pdf', 'doc', 'docx', 'xls', 'xlsx', 'zip', 'mp3', 'mp4', 'txt']);
function extractDomains(text) {
  const matches = String(text).toLowerCase().match(/\b(?:https?:\/\/)?(?:www\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?:\/[^\s]*)?/g) || [];
  const domains = matches.map((m) => m.replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0])
    .filter((d) => {
      const tld = d.split('.').pop();
      // Ignora nome de arquivo (conversa.png), versão (1.2.3) e número solto.
      return /^[a-z]{2,}$/.test(tld) && !FILE_EXTENSIONS.has(tld);
    });
  return [...new Set(domains)];
}
function extractIdentifiers(text) {
  const t = String(text).toLowerCase();
  const ids = new Set(extractDomains(t));
  // Telefone: sequências com cara de telefone, não todos os dígitos da mensagem juntos.
  for (const m of t.match(/(?:\+?55[\s().-]*)?(?:\(?\d{2}\)?[\s.-]*)?9?\d{4}[\s.-]?\d{4}\b/g) || []) {
    const digits = m.replace(/\D/g, '');
    if (digits.length >= 10 && digits.length <= 13) ids.add(digits);
  }
  for (const m of t.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/g) || []) ids.add(m);
  for (const m of t.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g) || []) ids.add(m);
  return [...ids];
}
/** Normaliza o que o cliente denuncia para casar com o que a análise extrai. */
function normalizeIdentifier(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return '';
  const domains = extractDomains(raw);
  if (/https?:\/\/|www\./.test(raw) && domains.length) return domains[0];
  const digits = raw.replace(/\D/g, '');
  if (/^\+?[\d\s().-]+$/.test(raw) && digits.length >= 10 && digits.length <= 13) return digits;
  return raw.slice(0, 200);
}

function classifyCredit(kind, text, hasScreenshot) {
  if (hasScreenshot || kind === 'screenshot') return 'screenshot';
  if (kind === 'link' || kind === 'contact') return kind;
  const t = String(text).trim();
  const digits = t.replace(/\D/g, '');
  const hasUrl = /https?:\/\/|www\.|\b[a-z0-9-]+\.[a-z]{2,}\b/i.test(t);
  const looksContact =
    /^\+?[\d\s().-]{10,}$/.test(t) ||                       // telefone
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t) ||                 // e-mail / chave Pix
    /^[0-9a-f-]{36}$/i.test(t) ||                           // chave Pix aleatória
    /^@[\w.]+$/.test(t) ||                                  // perfil
    (!hasUrl && digits.length >= 10 && digits.length <= 13 && t.length <= 40);
  return looksContact ? 'contact' : 'link';
}

/**
 * sharedReportCounts: { identificadorNormalizado: nº de OUTRAS contas distintas
 * que denunciaram }. Só a contagem entra aqui — nunca quem denunciou.
 */
function analyzeRisk(text, userReports, sharedReportCounts = {}) {
  const raw = String(text || '');
  const t = raw.toLowerCase();
  const domains = extractDomains(t);
  const signals = [];
  let score = 0;
  const add = (points, label) => { score += points; signals.push({ points, label }); };

  const official = domains.some((d) => OFFICIAL_DOMAINS.some((o) => d === o || d.endsWith('.' + o)));
  if (official) add(-35, 'Domínio oficial reconhecido. Confira mesmo assim se o endereço está digitado igual ao oficial.');

  for (const d of domains) {
    if (SHORTENERS.some((s) => d === s || d.endsWith('.' + s))) add(20, `Link encurtado (${d}) esconde o destino real.`);
    if (SUSPICIOUS_TLDS.some((tld) => d.endsWith(tld))) add(20, `Domínio com final pouco usado por empresas sérias (${d}).`);
    const brand = BRAND_WORDS.find((b) => d.includes(b));
    const isOfficialBrand = OFFICIAL_DOMAINS.some((o) => d === o || d.endsWith('.' + o));
    if (brand && !isOfficialBrand) add(30, `O endereço imita uma marca conhecida ("${brand}"), mas não é o domínio oficial dela.`);
    if ((d.match(/-/g) || []).length >= 2) add(10, `Endereço cheio de hífens (${d}), padrão comum em site falso.`);
    if (/^\d+\.\d+\.\d+\.\d+$/.test(d)) add(25, 'Endereço é só um número de IP, sem nome de empresa.');
  }
  if (/https?:\/\//.test(t) && !/https:\/\//.test(t)) add(10, 'Link sem HTTPS (sem o cadeado de segurança).');

  if (/(pr[êe]mio|ganhou|premiado|sorteio|contemplado|resgatar|recompensa)/.test(t)) add(25, 'Promessa de prêmio ou dinheiro fácil.');
  if (/(taxa|pague|pagamento|pix|dep[óo]sito|transfer[êe]ncia).{0,60}(liberar|resgatar|receber|desbloquear|ativar)/.test(t) ||
      /(liberar|resgatar|receber).{0,60}(taxa|pague|pix)/.test(t)) {
    add(35, 'Pede pagar antes para liberar prêmio/dinheiro. Empresa séria não cobra taxa para entregar prêmio.');
  }
  if (/(urgente|hoje|agora|imediatamente|[úu]ltima chance|expira|vence em|restam|s[óo] hoje)/.test(t)) add(15, 'Urgência para você agir sem pensar.');
  if (/(senha|c[óo]digo de verifica|token|cvv|n[úu]mero do cart[ãa]o|dados banc[áa]rios)/.test(t)) add(35, 'Pede senha, código ou dados do cartão. Banco nunca pede isso por mensagem.');
  if (/(central do banco|setor de seguran[çc]a|conta (ser[áa]|foi) (bloqueada|suspensa)|compra suspeita)/.test(t)) add(25, 'Imita central do banco ou ameaça bloquear sua conta.');
  if (/(desconto de (7|8|9)\d\s?%|90%\s?off|gr[áa]tis|de gra[çc]a)/.test(t)) add(20, 'Desconto bom demais para ser verdade.');
  if (/(lucro garantido|retorno garantido|dobre seu|investimento seguro|renda garantida)/.test(t)) add(30, 'Promessa de lucro garantido, clássico de golpe financeiro.');
  if (/(cupom|vale|voucher|brinde)/.test(t) && domains.length) add(10, 'Cupom/brinde levando para site fora do oficial.');
  if (/(emprego|vaga|trabalhe de casa).{0,80}(pague|taxa|pix|dep[óo]sito)/.test(t)) add(30, 'Vaga de emprego pedindo pagamento antes de contratar.');

  const identifiers = extractIdentifiers(raw);
  const reported = identifiers.filter((id) => userReports.some((r) => r.identifier === id));
  if (reported.length) add(35, `Identificador já denunciado por você antes: ${reported.join(', ')}.`);

  // Base compartilhada: relatos de OUTRAS contas. Identificador que a própria
  // conta já denunciou fica só no sinal pessoal (+35) — pessoal e compartilhada
  // não somam para o mesmo identificador. O bônus compartilhado é único por
  // análise, pela maior contagem: +15 (1 conta) ou +30 (2+ contas distintas).
  const shared = identifiers
    .filter((id) => !reported.includes(id))
    .map((id) => ({ identifier: id, count: Number(sharedReportCounts[id]) || 0 }))
    .filter((s) => s.count > 0);
  let sharedReports = [];
  if (shared.length) {
    const maxCount = Math.max(...shared.map((s) => s.count));
    sharedReports = shared.filter((s) => s.count === maxCount);
    const points = maxCount >= 2 ? 30 : 15;
    const ids = sharedReports.map((s) => s.identifier).join(', ');
    add(points, sharedReports.length === 1
      ? `Este identificador foi denunciado por ${maxCount} pessoa(s) no Detector (relato de usuários, não confirmação oficial): ${ids}.`
      : `Estes identificadores foram denunciados por ${maxCount} pessoa(s) cada um no Detector (relato de usuários, não confirmação oficial): ${ids}.`);
  }

  if (!signals.length) add(5, 'Nenhum sinal clássico encontrado, mas isso não garante que é seguro.');
  score = Math.max(0, Math.min(100, score));
  const level = score >= 70 ? 'Golpe muito provável' : score >= 40 ? 'Risco alto' : score >= 20 ? 'Atenção' : 'Risco baixo';
  const recommendation = score >= 40
    ? 'Não pague, não clique e não passe código nenhum. Se for banco/loja, abra o aplicativo oficial você mesmo e confira por lá.'
    : score >= 20
      ? 'Desconfie: confirme pelo canal oficial da empresa antes de pagar ou clicar.'
      : 'Parece menos arriscado, mas confira o endereço e o recebedor antes de confirmar qualquer Pix.';
  return { score, level, signals, recommendation, domains, identifiers, sharedReports };
}

// ---------------------------------------------------------------- InfinitePay
async function infinitePay(pathname, payload) {
  const headers = { 'Content-Type': 'application/json' };
  if (CONFIG.apiKey) headers['X-Api-Key'] = CONFIG.apiKey;
  const res = await fetch(CONFIG.apiBase + pathname, {
    method: 'POST', headers, body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { status: res.status, ok: res.ok, data };
}

/**
 * Confirma um pedido na InfinitePay e ativa o VIP somente com paid:true
 * e valor igual ao preço do VIP. Idempotente: pedido já pago não ativa de novo.
 */
const confirmInFlight = new Map();
async function confirmOrder(order, opts = {}) {
  // Webhook e retorno do cliente podem chegar juntos: sem esta trava, os dois
  // confirmariam em paralelo e o VIP ativaria duas vezes.
  if (confirmInFlight.has(order.order_nsu)) return confirmInFlight.get(order.order_nsu);
  const promise = confirmOrderOnce(order, opts).finally(() => confirmInFlight.delete(order.order_nsu));
  confirmInFlight.set(order.order_nsu, promise);
  return promise;
}
async function confirmOrderOnce(order, { transaction_nsu, slug } = {}) {
  if (order.status === 'paid') return { paid: true, already: true };
  if (transaction_nsu) order.transaction_nsu = transaction_nsu;
  if (slug) order.slug = slug;
  if (!order.transaction_nsu || !order.slug) {
    return { paid: false, reason: 'missing_transaction' };
  }
  const { ok, data } = await infinitePay('/payment_check', {
    handle: CONFIG.handle,
    order_nsu: order.order_nsu,
    transaction_nsu: order.transaction_nsu,
    slug: order.slug,
  });
  const amount = Number(data.amount ?? data.paid_amount ?? 0);
  const paidAmount = Number(data.paid_amount ?? data.amount ?? 0);
  const confirmed = ok && data.success !== false && data.paid === true &&
    amount === CONFIG.vipPriceCents && paidAmount >= CONFIG.vipPriceCents;
  if (!confirmed) {
    order.status = data.paid === false ? 'payment_not_confirmed' : order.status;
    await saveDb();
    return { paid: false, reason: 'not_paid', check: { paid: data.paid === true, amount, paidAmount } };
  }
  const user = db.users.find((u) => u.id === order.userId);
  if (!user) return { paid: false, reason: 'user_not_found' };
  order.status = 'paid';
  order.paidAt = now();
  order.captureMethod = data.capture_method || null;
  activateVip(user, order.order_nsu);
  await saveDb();
  return { paid: true, already: false };
}

// ---------------------------------------------------------------- HTTP
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}
function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0; let tooLarge = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { tooLarge = true; chunks.length = 0; return; } // drena sem guardar
      if (!tooLarge) chunks.push(c);
    });
    req.on('end', () => {
      if (tooLarge) return reject(new Error('body_too_large'));
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      let parsed;
      try { parsed = JSON.parse(raw); } catch { return reject(new Error('invalid_json')); }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return reject(new Error('invalid_json'));
      }
      resolve(parsed);
    });
    req.on('error', reject);
  });
}
function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) {
      try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); }
      catch { out[part.slice(0, i).trim()] = part.slice(i + 1).trim(); } // cookie malformado não derruba a rota
    }
  }
  return out;
}
function sessionUser(req) {
  const cookie = parseCookies(req).dg_session || '';
  const [token, sig] = cookie.split('.');
  if (!token || !sig || !safeEqual(sig, sign(token))) return null;
  const session = db.sessions.find((s) => s.idHash === sha256(token) && s.expiresAt > now());
  if (!session) return null;
  return db.users.find((u) => u.id === session.userId) || null;
}
async function startSession(res, user) {
  const token = crypto.randomBytes(32).toString('hex');
  db.sessions = db.sessions.filter((s) => s.expiresAt > now());
  db.sessions.push({ idHash: sha256(token), userId: user.id, expiresAt: now() + 30 * 24 * 3600 * 1000 });
  await saveDb();
  const sessionCookie =
    `dg_session=${token}.${sign(token)}; HttpOnly; Path=/; Max-Age=${30 * 24 * 3600}; SameSite=Lax` +
    (CONFIG.publicUrl.startsWith('https://') ? '; Secure' : '');
  const existing = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie', existing ? [].concat(existing, sessionCookie) : sessionCookie);
}
function publicBase(req) {
  if (CONFIG.publicUrl) return CONFIG.publicUrl;
  const proto = req.headers['x-forwarded-proto'] || 'http';
  return `${proto}://${req.headers.host}`;
}

// ---------------------------------------------------------------- Google / recuperação
const oauthStates = new Map(); // sha256(state) -> expira em (uso único, 10 min)
function googleRedirectUri(req) { return publicBase(req) + '/api/auth/google/callback'; }
function redirectAuthError(res, code) {
  res.writeHead(302, { Location: '/?auth_erro=' + encodeURIComponent(code), 'Cache-Control': 'no-store' });
  res.end();
}
async function sendPasswordResetEmail(email, resetUrl) {
  if (!passwordResetEnabled()) {
    console.warn('[auth] envio de e-mail de recuperação desativado (RESEND_API_KEY/EMAIL_FROM não configurados).');
    return false;
  }
  const res = await fetch(RESEND_API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + CONFIG.resendApiKey },
    body: JSON.stringify({
      from: CONFIG.emailFrom,
      to: [email],
      subject: 'Detector de Golpes — recuperar sua senha',
      text: 'Você pediu para recuperar a senha do Detector de Golpes.\n\n' +
        'Crie uma nova senha neste link (vale por 1 hora e só pode ser usado uma vez):\n' + resetUrl +
        '\n\nSe não foi você, ignore este e-mail: sua senha continua a mesma.',
      html: '<p>Você pediu para recuperar a senha do <strong>Detector de Golpes</strong>.</p>' +
        '<p><a href="' + resetUrl + '">Criar uma nova senha</a> (o link vale por 1 hora e só pode ser usado uma vez).</p>' +
        '<p>Se não foi você, ignore este e-mail: sua senha continua a mesma.</p>',
    }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error('resend_status_' + res.status);
  return true;
}

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
// Se o envio para o GitHub achatar as pastas (index.html, app.js e styles.css
// soltos na raiz, sem public/), o servidor ainda encontra esses três arquivos.
// Só esses nomes são servidos da raiz: server.js, .env etc. nunca são expostos.
const ROOT_STATIC = new Set(['index.html', 'app.js', 'styles.css']);
const STATIC_EXTENSIONS = new Set(Object.keys(MIME));
function findStatic(file) {
  if (!STATIC_EXTENSIONS.has(path.extname(file).toLowerCase())) return null;
  const inPublic = path.normalize(path.join(PUBLIC_DIR, file));
  if (inPublic.startsWith(PUBLIC_DIR + path.sep) && fs.existsSync(inPublic)) {
    // realpath: symlink dentro de public/ não pode apontar para fora dela.
    const real = fs.realpathSync(inPublic);
    const realPublic = fs.existsSync(PUBLIC_DIR) ? fs.realpathSync(PUBLIC_DIR) : PUBLIC_DIR;
    if (real.startsWith(realPublic + path.sep) && !fs.statSync(real).isDirectory()) return real;
  }
  if (ROOT_STATIC.has(file)) {
    const inRoot = path.join(ROOT, file);
    if (fs.existsSync(inRoot) && !fs.statSync(inRoot).isDirectory()) return inRoot;
  }
  return null;
}
function serveStatic(req, res, pathname) {
  const file = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  let full = findStatic(file);
  if (!full) {
    // SPA: só rotas sem extensão (ex.: /pagamento/retorno) caem no index.
    // Arquivo inexistente com extensão é 404, nunca o HTML disfarçado.
    if (path.extname(file)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end(req.method === 'HEAD' ? undefined : 'Não encontrado.');
    }
    full = findStatic('index.html');
    if (!full) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('index.html não encontrado (esperado em public/ ou na raiz).');
    }
  }
  const body = fs.readFileSync(full);
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(full).toLowerCase()] || 'application/octet-stream',
    'Content-Length': body.length,
    // HTML sempre fresco; JS/CSS com cache curto para não prender versão velha.
    'Cache-Control': full.endsWith('.html') ? 'no-cache' : 'public, max-age=300',
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

async function handleApi(req, res, url) {
  const p = url.pathname;
  const ip = clientIp(req);

  if (p === '/api/health') return sendJson(res, 200, { ok: true, service: 'detector-de-golpes' });

  // Configuração pública da tela de login: só booleanos, nenhum segredo.
  if (p === '/api/config' && req.method === 'GET') {
    return sendJson(res, 200, { googleLogin: googleLoginEnabled(), passwordReset: passwordResetEnabled() });
  }

  // ------------------------------------------------ login com Google (OAuth 2.0)
  if (p === '/api/auth/google' && req.method === 'GET') {
    if (!googleLoginEnabled()) return sendJson(res, 503, { error: 'Login com Google não está ativado neste servidor.' });
    if (rateLimited('google:' + ip, 30, 900e3)) return sendJson(res, 429, { error: 'Muitas tentativas. Aguarde alguns minutos.' });
    const state = crypto.randomBytes(32).toString('hex');
    for (const [k, exp] of oauthStates) if (exp <= now()) oauthStates.delete(k);
    oauthStates.set(sha256(state), now() + 10 * 60 * 1000);
    res.setHeader('Set-Cookie',
      `dg_oauth_state=${state}.${sign(state)}; HttpOnly; Path=/api/auth/google; Max-Age=600; SameSite=Lax` +
      (CONFIG.publicUrl.startsWith('https://') ? '; Secure' : ''));
    const params = new URLSearchParams({
      client_id: CONFIG.googleClientId,
      redirect_uri: googleRedirectUri(req),
      response_type: 'code',
      scope: 'openid email profile',
      state,
      prompt: 'select_account',
    });
    res.writeHead(302, { Location: GOOGLE_AUTH_URL + '?' + params.toString(), 'Cache-Control': 'no-store' });
    return res.end();
  }
  if (p === '/api/auth/google/callback' && req.method === 'GET') {
    if (!googleLoginEnabled()) return sendJson(res, 503, { error: 'Login com Google não está ativado neste servidor.' });
    const clearStateCookie = 'dg_oauth_state=; HttpOnly; Path=/api/auth/google; Max-Age=0; SameSite=Lax' +
      (CONFIG.publicUrl.startsWith('https://') ? '; Secure' : '');
    const fail = (code) => { res.setHeader('Set-Cookie', clearStateCookie); return redirectAuthError(res, code); };
    const state = String(url.searchParams.get('state') || '');
    const code = String(url.searchParams.get('code') || '');
    const cookieState = String(parseCookies(req).dg_oauth_state || '');
    const [cookieValue, cookieSig] = cookieState.split('.');
    const stateExpiry = oauthStates.get(sha256(state));
    oauthStates.delete(sha256(state)); // uso único, mesmo se falhar depois
    if (!state || !code || cookieValue !== state || !cookieSig || !safeEqual(cookieSig, sign(state)) ||
        !stateExpiry || stateExpiry <= now()) {
      return fail('google_estado_invalido');
    }
    try {
      const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code,
          client_id: CONFIG.googleClientId,
          client_secret: CONFIG.googleClientSecret,
          redirect_uri: googleRedirectUri(req),
          grant_type: 'authorization_code',
        }).toString(),
        signal: AbortSignal.timeout(15000),
      });
      const tokenData = await tokenRes.json().catch(() => ({}));
      if (!tokenRes.ok || !tokenData.access_token) return fail('google_falhou');
      const infoRes = await fetch(GOOGLE_USERINFO_URL, {
        headers: { Authorization: 'Bearer ' + tokenData.access_token },
        signal: AbortSignal.timeout(15000),
      });
      const info = await infoRes.json().catch(() => ({}));
      const email = String(info.email || '').trim().toLowerCase().slice(0, 254);
      if (!infoRes.ok || !email || info.email_verified !== true) return fail('google_email_nao_verificado');
      let user = db.users.find((u) => u.email === email);
      if (user) {
        // Mesma conta do e-mail/senha: só vincula o Google, saldo/plano intactos.
        if (info.sub) user.googleId = String(info.sub);
        if (!user.passwordHash) user.authProvider = 'google';
      } else {
        user = {
          id: crypto.randomUUID(),
          name: String(info.name || email.split('@')[0]).trim().slice(0, 80) || email.split('@')[0],
          email, salt: null, passwordHash: null,
          googleId: info.sub ? String(info.sub) : null, authProvider: 'google',
          plan: 'free', balances: { ...QUOTAS.free }, vipExpiresAt: null, createdAt: now(),
        };
        db.users.push(user);
      }
      if (applyExpiry(user)) { /* saldo/plano atualizados abaixo na gravação da sessão */ }
      res.setHeader('Set-Cookie', clearStateCookie);
      await startSession(res, user); // grava o banco e define o cookie de sessão
      res.writeHead(302, { Location: '/', 'Cache-Control': 'no-store' });
      return res.end();
    } catch (e) {
      console.error('[auth] login com Google falhou:', e.message); // nunca loga código/token/segredo
      return fail('google_falhou');
    }
  }

  // CSRF: rotas que mudam estado (exceto webhook, que não usa cookie) só
  // aceitam JSON e, quando o navegador manda Origin, ela tem que ser a nossa.
  if (['POST', 'DELETE', 'PUT', 'PATCH'].includes(req.method) && p !== '/api/webhooks/infinitepay') {
    const contentType = String(req.headers['content-type'] || '');
    if (req.method !== 'DELETE' && contentType && !contentType.includes('application/json')) {
      return sendJson(res, 415, { error: 'Formato não aceito.' });
    }
    const origin = req.headers.origin;
    if (origin) {
      const allowed = new Set([`http://${req.headers.host}`, `https://${req.headers.host}`]);
      if (CONFIG.publicUrl) allowed.add(CONFIG.publicUrl);
      if (!allowed.has(origin.replace(/\/+$/, ''))) {
        return sendJson(res, 403, { error: 'Origem não permitida.' });
      }
    }
  }

  // ------------------------------------------------ webhook InfinitePay (sem login)
  if (p === '/api/webhooks/infinitepay' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch { return sendJson(res, 400, { ok: false }); }
    const order_nsu = String(body.order_nsu || body.orderNsu || '');
    const transaction_nsu = body.transaction_nsu || body.transactionNsu;
    const slug = body.invoice_slug || body.slug;
    const order = db.orders.find((o) => o.order_nsu === order_nsu);
    if (!order) return sendJson(res, 400, { ok: false, error: 'pedido_desconhecido' });
    const event = String(body.event || body.status || body.type || '').toLowerCase();
    if (['refunded', 'chargeback', 'refund'].includes(event) && order.status === 'paid') {
      // Estorno do pedido que ativou o VIP: revoga o plano dessa compra.
      order.status = 'refunded';
      const owner = db.users.find((u) => u.id === order.userId);
      if (owner && owner.vipOrderNsu === order.order_nsu) {
        owner.plan = 'free';
        owner.balances = { ...QUOTAS.free };
        owner.vipExpiresAt = null;
        owner.vipOrderNsu = null;
      }
      await saveDb();
      return sendJson(res, 200, { ok: true, paid: false, refunded: true });
    }
    if (['canceled', 'cancelled', 'payment_failed'].includes(event) && order.status !== 'paid') {
      order.status = 'canceled';
      await saveDb();
      return sendJson(res, 200, { ok: true, paid: false });
    }
    try {
      const result = await confirmOrder(order, { transaction_nsu, slug });
      // 200 sempre que processamos o aviso; ativação só com paid:true confirmado.
      return sendJson(res, 200, { ok: true, paid: result.paid });
    } catch (e) {
      console.error('[webhook] erro ao confirmar:', e.message);
      return sendJson(res, 400, { ok: false }); // InfinitePay reenvia em erro
    }
  }

  // ------------------------------------------------ cadastro / login
  if (p === '/api/auth/register' && req.method === 'POST') {
    if (rateLimited('register:' + ip, 10, 3600e3)) return sendJson(res, 429, { error: 'Muitas tentativas. Aguarde um pouco.' });
    const body = await readBody(req);
    const name = String(body.name || '').trim().slice(0, 80);
    const email = String(body.email || '').trim().toLowerCase().slice(0, 254);
    const password = String(body.password || '');
    if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 8 || password.length > 128) {
      return sendJson(res, 400, { error: 'Informe nome, e-mail válido e senha de 8 a 128 caracteres.' });
    }
    if (db.users.some((u) => u.email === email)) return sendJson(res, 409, { error: 'Já existe conta com esse e-mail. Faça login.' });
    const salt = crypto.randomBytes(16).toString('hex');
    const user = {
      id: crypto.randomUUID(), name, email, salt,
      passwordHash: hashPassword(password, salt),
      plan: 'free', balances: { ...QUOTAS.free }, vipExpiresAt: null, createdAt: now(),
    };
    db.users.push(user);
    await startSession(res, user);
    return sendJson(res, 201, { user: publicUser(user) });
  }
  if (p === '/api/auth/login' && req.method === 'POST') {
    if (rateLimited('login:' + ip, 20, 900e3)) return sendJson(res, 429, { error: 'Muitas tentativas. Aguarde alguns minutos.' });
    const body = await readBody(req);
    const email = String(body.email || '').trim().toLowerCase().slice(0, 254);
    const password = String(body.password || '').slice(0, 128);
    const user = db.users.find((u) => u.email === email);
    // Hash fictício quando o e-mail não existe: mesmo tempo de resposta,
    // sem revelar se a conta existe.
    const salt = user && user.salt ? user.salt : '00000000000000000000000000000000';
    const expected = user && user.passwordHash ? user.passwordHash : '0'.repeat(128);
    const ok = Boolean(user && user.passwordHash) && safeEqual(hashPassword(password, salt), expected);
    if (!ok) {
      if (user && !user.passwordHash) {
        return sendJson(res, 401, { error: 'Esta conta foi criada com o Google e ainda não tem senha. Entre com o Google ou use "Esqueci minha senha" para definir uma senha.' });
      }
      return sendJson(res, 401, { error: 'E-mail ou senha incorretos.' });
    }
    if (applyExpiry(user)) await saveDb();
    await startSession(res, user);
    return sendJson(res, 200, { user: publicUser(user) });
  }
  if (p === '/api/auth/logout' && req.method === 'POST') {
    const cookie = parseCookies(req).dg_session || '';
    const token = cookie.split('.')[0];
    db.sessions = db.sessions.filter((s) => s.idHash !== sha256(token));
    await saveDb();
    res.setHeader('Set-Cookie', 'dg_session=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax' +
      (CONFIG.publicUrl.startsWith('https://') ? '; Secure' : ''));
    return sendJson(res, 200, { ok: true });
  }

  // ------------------------------------------------ recuperação de senha
  if (p === '/api/auth/forgot' && req.method === 'POST') {
    const body = await readBody(req);
    const email = String(body.email || '').trim().toLowerCase().slice(0, 254);
    if (rateLimited('forgot:ip:' + ip, 10, 3600e3) ||
        (email && rateLimited('forgot:email:' + sha256(email), 5, 3600e3))) {
      return sendJson(res, 429, { error: 'Muitas tentativas. Aguarde um pouco.' });
    }
    // Resposta sempre igual, exista conta ou não: não revela quem é cliente.
    const generic = { ok: true, message: 'Se o e-mail tiver conta, enviamos o link de recuperação. Confira sua caixa de entrada e o spam.' };
    const user = db.users.find((u) => u.email === email);
    if (!user) return sendJson(res, 200, generic);
    const token = crypto.randomBytes(32).toString('base64url');
    db.passwordResetTokens = db.passwordResetTokens.filter((t) => t.userId !== user.id && t.expiresAt > now());
    db.passwordResetTokens.push({
      id: crypto.randomUUID(), userId: user.id, tokenHash: sha256(token),
      expiresAt: now() + 3600e3, usedAt: null, createdAt: now(),
    });
    await saveDb();
    const resetUrl = publicBase(req) + '/?reset=' + encodeURIComponent(token);
    // Envio fora do caminho da resposta: tempo igual para e-mail com/sem conta.
    sendPasswordResetEmail(user.email, resetUrl)
      .catch((e) => console.error('[auth] falha ao enviar e-mail de recuperação:', e.message));
    return sendJson(res, 200, generic);
  }
  if (p === '/api/auth/reset' && req.method === 'POST') {
    if (rateLimited('reset:' + ip, 20, 900e3)) return sendJson(res, 429, { error: 'Muitas tentativas. Aguarde alguns minutos.' });
    const body = await readBody(req);
    const token = String(body.token || '');
    const password = String(body.password || body.novaSenha || '');
    if (password.length < 8 || password.length > 128) {
      return sendJson(res, 400, { error: 'A nova senha precisa ter de 8 a 128 caracteres.' });
    }
    const record = token ? db.passwordResetTokens.find((t) => t.tokenHash === sha256(token)) : null;
    if (!record || record.usedAt || record.expiresAt <= now()) {
      return sendJson(res, 400, { error: 'Link inválido ou expirado. Peça um novo em "Esqueci minha senha".' });
    }
    const user = db.users.find((u) => u.id === record.userId);
    if (!user) return sendJson(res, 400, { error: 'Link inválido ou expirado. Peça um novo em "Esqueci minha senha".' });
    user.salt = crypto.randomBytes(16).toString('hex');
    user.passwordHash = hashPassword(password, user.salt);
    record.usedAt = now();
    db.passwordResetTokens = db.passwordResetTokens.filter((t) => t.userId !== user.id);
    db.sessions = db.sessions.filter((s) => s.userId !== user.id); // derruba sessões antigas
    await saveDb();
    return sendJson(res, 200, { ok: true, message: 'Senha alterada. Faça login com a nova senha.' });
  }

  // ------------------------------------------------ rotas com login
  const user = sessionUser(req);
  if (!user) return sendJson(res, 401, { error: 'Faça login para continuar.' });
  if (applyExpiry(user)) await saveDb();

  if (p === '/api/me' && req.method === 'GET') return sendJson(res, 200, { user: publicUser(user) });

  if (p === '/api/analyze' && req.method === 'POST') {
    if (rateLimited('analyze:' + user.id, 120, 3600e3)) return sendJson(res, 429, { error: 'Limite de análises por hora atingido.' });
    const body = await readBody(req, 6 * 1024 * 1024);
    const text = String(body.text || '').trim().slice(0, 5000);
    const hasScreenshot = Boolean(body.screenshotName);
    if (body.kind === 'screenshot' && !hasScreenshot) {
      return sendJson(res, 400, { error: 'Anexe a captura de tela ou troque o tipo de verificação.' });
    }
    if (!text) {
      return sendJson(res, 400, {
        error: hasScreenshot
          ? 'Cole também o texto da conversa: a análise usa o texto, a captura fica no seu aparelho.'
          : 'Cole o link, a mensagem ou o contato suspeito.',
      });
    }
    const credit = classifyCredit(body.kind, text, hasScreenshot);
    if (user.balances[credit] <= 0) {
      return sendJson(res, 402, {
        error: `Saldo de ${CREDIT_LABEL[credit]} esgotado.`,
        code: 'balance_exhausted', credit, user: publicUser(user),
      });
    }
    user.balances[credit] -= 1;
    const userReports = db.reports.filter((r) => r.userId === user.id);
    // Contagem compartilhada: contas DISTINTAS diferentes da atual, por
    // identificador normalizado. Só o número sai daqui — nenhuma identidade.
    const sharedReportCounts = {};
    for (const id of extractIdentifiers(text)) {
      sharedReportCounts[id] = new Set(
        db.reports.filter((r) => r.identifier === id && r.userId !== user.id).map((r) => r.userId),
      ).size;
    }
    const result = analyzeRisk(text, userReports, sharedReportCounts);
    const analysis = {
      id: crypto.randomUUID(), userId: user.id, credit,
      inputPreview: text.slice(0, 300),
      screenshotName: hasScreenshot ? String(body.screenshotName || 'captura').slice(0, 120) : null,
      score: result.score, level: result.level, signals: result.signals,
      recommendation: result.recommendation, identifiers: result.identifiers,
      sharedReports: result.sharedReports,
      createdAt: now(),
    };
    db.analyses.unshift(analysis);
    // Teto de histórico por conta para o banco JSON não crescer sem limite.
    let kept = 0;
    db.analyses = db.analyses.filter((a) => a.userId !== user.id || ++kept <= 500);
    await saveDb();
    return sendJson(res, 200, { analysis, user: publicUser(user) });
  }

  if (p === '/api/history' && req.method === 'GET') {
    const items = db.analyses.filter((a) => a.userId === user.id).slice(0, 100)
      .map((a) => ({ ...a, createdAt: iso(a.createdAt) }));
    return sendJson(res, 200, { items });
  }

  if (p === '/api/reports' && req.method === 'GET') {
    // userId nunca sai na API: denúncia é anônima para fora da conta dona.
    const items = db.reports.filter((r) => r.userId === user.id)
      .map(({ userId, ...r }) => ({ ...r, createdAt: iso(r.createdAt) }));
    return sendJson(res, 200, { items });
  }
  if (p === '/api/reports' && req.method === 'POST') {
    const body = await readBody(req);
    const identifier = normalizeIdentifier(body.identifier);
    if (!identifier) return sendJson(res, 400, { error: 'Informe o link, telefone ou chave Pix denunciado.' });
    if (db.reports.some((r) => r.userId === user.id && r.identifier === identifier)) {
      return sendJson(res, 409, { error: 'Você já denunciou esse identificador.' });
    }
    if (db.reports.filter((r) => r.userId === user.id).length >= 200) {
      return sendJson(res, 400, { error: 'Limite de denúncias atingido. Remova alguma antiga.' });
    }
    const report = {
      id: crypto.randomUUID(), userId: user.id, identifier,
      category: String(body.category || 'Golpe').slice(0, 60),
      note: String(body.note || '').slice(0, 500),
      createdAt: now(),
    };
    db.reports.unshift(report);
    await saveDb();
    const { userId: _dono, ...publicReport } = report;
    return sendJson(res, 201, { report: { ...publicReport, createdAt: iso(report.createdAt) } });
  }
  if (p.startsWith('/api/reports/') && req.method === 'DELETE') {
    let id = p.slice('/api/reports/'.length);
    try { id = decodeURIComponent(id); } catch { /* id malformado: não casa com nada */ }
    db.reports = db.reports.filter((r) => !(r.id === id && r.userId === user.id));
    await saveDb();
    return sendJson(res, 200, { ok: true });
  }

  // ------------------------------------------------ checkout VIP
  if (p === '/api/checkout' && req.method === 'POST') {
    if (rateLimited('checkout:' + user.id, 10, 3600e3)) {
      return sendJson(res, 429, { error: 'Muitas tentativas de checkout. Aguarde um pouco.' });
    }
    const base = publicBase(req);
    const order = {
      id: crypto.randomUUID(),
      order_nsu: `DG-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`,
      userId: user.id, status: 'pending', amount: CONFIG.vipPriceCents,
      slug: null, transaction_nsu: null, createdAt: now(), paidAt: null,
    };
    db.orders.push(order);
    await saveDb();
    try {
      const { ok, status, data } = await infinitePay('/links', {
        handle: CONFIG.handle,
        items: [{ description: 'Detector de Golpes VIP mensal', price: CONFIG.vipPriceCents, quantity: 1 }],
        order_nsu: order.order_nsu,
        redirect_url: `${base}/pagamento/retorno?order_nsu=${encodeURIComponent(order.order_nsu)}`,
        webhook_url: `${base}/api/webhooks/infinitepay`,
        customer: { name: user.name, email: user.email },
      });
      const checkoutUrl = data.url || data.link || data.checkout_url || data.checkoutUrl;
      if (!ok || !checkoutUrl) {
        order.status = 'checkout_error';
        await saveDb();
        console.error('[checkout] InfinitePay respondeu', status, JSON.stringify(data).slice(0, 300));
        return sendJson(res, 502, { error: 'Não foi possível abrir o checkout agora. Tente de novo em instantes.' });
      }
      order.slug = data.slug || data.invoice_slug || order.slug;
      order.checkoutUrl = checkoutUrl;
      await saveDb();
      return sendJson(res, 201, { checkoutUrl, order_nsu: order.order_nsu });
    } catch (e) {
      order.status = 'checkout_error';
      await saveDb();
      console.error('[checkout] erro:', e.message);
      return sendJson(res, 502, { error: 'Não foi possível abrir o checkout agora. Tente de novo em instantes.' });
    }
  }

  // Retorno do cliente: confirma no payment_check (não confia só na volta do navegador)
  if (p === '/api/checkout/confirm' && req.method === 'POST') {
    const body = await readBody(req);
    const order = db.orders.find((o) => o.order_nsu === body.order_nsu && o.userId === user.id);
    if (!order) return sendJson(res, 404, { error: 'Pedido não encontrado.' });
    try {
      const result = await confirmOrder(order, {
        transaction_nsu: body.transaction_nsu || url.searchParams.get('transaction_nsu'),
        slug: body.slug || url.searchParams.get('slug'),
      });
      return sendJson(res, 200, { paid: result.paid, status: order.status, user: publicUser(user) });
    } catch (e) {
      console.error('[confirm] erro:', e.message);
      return sendJson(res, 502, { error: 'Não foi possível confirmar o pagamento agora. Se já pagou, aguarde um minuto e atualize.' });
    }
  }

  if (p === '/api/orders' && req.method === 'GET') {
    const items = db.orders.filter((o) => o.userId === user.id).slice(-20).reverse()
      .map((o) => ({ order_nsu: o.order_nsu, status: o.status, amount: o.amount, createdAt: iso(o.createdAt), paidAt: o.paidAt ? iso(o.paidAt) : null }));
    return sendJson(res, 200, { items });
  }

  return sendJson(res, 404, { error: 'Rota não encontrada.' });
}

function createServer() {
  return http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
      "img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
      return serveStatic(req, res, url.pathname);
    } catch (e) {
      if (e.message === 'invalid_json') return sendJson(res, 400, { error: 'Dados inválidos.' });
      if (e.message === 'body_too_large') return sendJson(res, 413, { error: 'Envio grande demais.' });
      console.error('[erro]', e);
      if (!res.headersSent) return sendJson(res, 500, { error: 'Erro interno. Tente de novo.' });
      res.end();
    }
  });
}

if (require.main === module) {
  const server = createServer().listen(CONFIG.port, () => {
    console.log(`Detector de Golpes rodando em http://localhost:${CONFIG.port}`);
    console.log(`Handle InfinitePay: ${CONFIG.handle} | Webhook: ${(CONFIG.publicUrl || 'http://localhost:' + CONFIG.port)}/api/webhooks/infinitepay`);
    if (!CONFIG.publicUrl) {
      console.warn('[aviso] PUBLIC_URL não definido: em produção defina a URL pública final, senão redirect/webhook da InfinitePay usam o endereço da requisição.');
    }
  });
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => server.close(async () => { await writeQueue; process.exit(0); }));
  }
}

module.exports = { createServer, analyzeRisk, classifyCredit, applyExpiry, normalizeIdentifier, QUOTAS, CONFIG };
