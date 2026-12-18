/**
 * MK6 · Meta Ads ao vivo — servidor do painel (Google Apps Script).
 *
 * Guarda o token da Meta e o login da equipe nas Propriedades do script
 * (nunca no código nem no GitHub), confere o login de quem abre o painel,
 * busca os dados na API da Meta e guarda o cadastro de gestores, clientes e contas.
 *
 * Propriedades do script (Configurações do projeto → Propriedades do script):
 *   META_TOKEN    token de acesso da Meta com a permissão ads_read (obrigatório).
 *                 Pode ser o token do seu perfil (vê todas as contas que você vê) ou de um usuário do sistema.
 *   APP_USER      usuário do chefe geral (obrigatório); ele cria os outros usuários no painel
 *   APP_PASS      senha do chefe geral (obrigatório)
 *   GRAPH_VERSION versão da API, padrão v27.0 (opcional)
 *   SESSION_HOURS duração da sessão em horas, padrão 12 (opcional)
 */

const PROPS = PropertiesService.getScriptProperties();
const COLLECTIONS = ['gestores', 'clientes', 'contas'];
const STATUS = { 1: 'ACTIVE', 2: 'DISABLED', 3: 'UNSETTLED', 7: 'PENDING_RISK_REVIEW', 8: 'PENDING_SETTLEMENT', 9: 'IN_GRACE_PERIOD', 100: 'PENDING_CLOSURE', 101: 'CLOSED', 201: 'ANY_ACTIVE', 202: 'ANY_CLOSED' };

function doGet() { return json_({ ok: true, app: 'MK6 Meta Ads' }); }

function doPost(e) {
  let req;
  try { req = JSON.parse(e && e.postData && e.postData.contents || '{}'); }
  catch (x) { return json_({ error: 'Requisição inválida.', code: 'bad_request' }); }
  try {
    if (req.action === 'login') return json_(login_(req.user, req.pass));
    const me = session_(req.token);
    if (!me) return json_({ error: 'Sua sessão expirou. Entre de novo.', code: 'unauthorized' });
    const admin = me.papel === 'master' || me.papel === 'admin';
    switch (req.action) {
      case 'me': return json_({ data: publicUser_(me) });
      case 'tool': return json_({ data: admin ? tool_(String(req.tool || ''), req.input || {}, !!req.fresh) : gestorTool_(me, String(req.tool || ''), req.input || {}, !!req.fresh) });
      case 'dbList': return json_({ data: admin ? dbList_() : gestorDb_(me) });
      case 'dbSet': if (admin) dbSet_(req.path, req.data); else gestorSaldo_(me, req.path, req.data); return json_({ data: true });
      case 'dbDelete': need_(admin); dbDelete_(req.path); return json_({ data: true });
      case 'usersList': need_(admin); return json_({ data: usersList_() });
      case 'userSave': need_(admin); return json_({ data: userSave_(me, req.user || {}) });
      case 'userDelete': need_(admin); userDelete_(me, req.login); return json_({ data: true });
      case 'changePass': changePass_(me, req.atual, req.nova); return json_({ data: true });
    }
    return json_({ error: 'Ação desconhecida.', code: 'bad_request' });
  } catch (err) {
    return json_({ error: String(err && err.message || err), code: err && err.code || 'tool_error', retryable: !!(err && err.retryable) });
  }
}

function fail_(msg, code) { const e = new Error(msg); e.code = code || 'bad_request'; throw e; }
function need_(ok) { if (!ok) fail_('Seu usuário não tem permissão para isso.', 'blocked_by_policy'); }

/* ---------- Login e usuários ----------
 * Chefe geral: APP_USER / APP_PASS nas Propriedades do script (papel "master").
 * Demais usuários: criados no painel, guardados como "user:<login>" com a senha em hash.
 *   papel "admin"  vê e cadastra tudo, cria usuários
 *   papel "gestor" vê só os clientes do gestor ligado a ele
 */
function secret_() {
  let s = PROPS.getProperty('SESSION_SECRET');
  if (!s) { s = Utilities.getUuid() + Utilities.getUuid(); PROPS.setProperty('SESSION_SECRET', s); }
  return s;
}
function sign_(text) {
  return Utilities.base64EncodeWebSafe(Utilities.computeHmacSha256Signature(text, secret_())).replace(/=+$/, '');
}
function hash_(pass, salt) {
  let h = salt + ':' + pass;
  for (let i = 0; i < 300; i++) h = Utilities.base64Encode(Utilities.computeHmacSha256Signature(h, salt + secret_()));
  return h;
}
function cleanLogin_(l) { return String(l || '').trim().toLowerCase(); }
function getUser_(login) {
  const t = PROPS.getProperty('user:' + cleanLogin_(login));
  if (!t) return null;
  try { return JSON.parse(t); } catch (x) { return null; }
}
function publicUser_(u) { return { login: u.login, nome: u.nome || u.login, papel: u.papel, gestorId: u.gestorId || null }; }

function login_(user, pass) {
  const U = PROPS.getProperty('APP_USER'), P = PROPS.getProperty('APP_PASS');
  const login = cleanLogin_(user);
  const cache = CacheService.getScriptCache();
  const fk = 'fails:' + login.slice(0, 60);
  const fails = Number(cache.get(fk) || 0);
  if (fails >= 8) return { error: 'Muitas tentativas erradas com este usuário. Espere 10 minutos.', code: 'unauthorized' };
  let me = null;
  if (U && P && login === cleanLogin_(U) && String(pass || '') === P) me = { login: login, nome: 'Chefe geral', papel: 'master' };
  else {
    const u = getUser_(login);
    if (u && u.ativo !== false && hash_(String(pass || ''), u.salt) === u.hash) me = u;
  }
  if (!me) {
    cache.put(fk, String(fails + 1), 600);
    Utilities.sleep(800);
    return { error: 'Usuário ou senha incorretos.', code: 'unauthorized' };
  }
  cache.remove(fk);
  const hours = Number(PROPS.getProperty('SESSION_HOURS') || 12);
  const payload = Utilities.base64EncodeWebSafe(JSON.stringify({ l: me.login, p: me.papel, x: Date.now() + hours * 3600e3 }), Utilities.Charset.UTF_8).replace(/=+$/, '');
  return { data: { token: payload + '.' + sign_(payload), user: publicUser_(me) } };
}

/** Confere o token e relê o usuário: quem foi removido, desativado ou mudou de papel perde o acesso na hora. */
function session_(token) {
  const p = String(token || '').split('.');
  if (p.length !== 2 || sign_(p[0]) !== p[1]) return null;
  let d; try { d = JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(p[0] + '==='.slice((p[0].length + 3) % 4))).getDataAsString()); } catch (x) { return null; }
  if (!d || !(Number(d.x) > Date.now())) return null;
  if (d.p === 'master') {
    const U = PROPS.getProperty('APP_USER');
    return U && cleanLogin_(U) === d.l ? { login: d.l, nome: 'Chefe geral', papel: 'master' } : null;
  }
  const u = getUser_(d.l);
  if (!u || u.ativo === false || u.papel !== d.p) return null;
  return u;
}

function usersList_() {
  const all = PROPS.getProperties(), out = [];
  Object.keys(all).forEach(k => { if (k.indexOf('user:') === 0) { try { const u = JSON.parse(all[k]); out.push({ login: u.login, nome: u.nome, papel: u.papel, gestorId: u.gestorId || null, ativo: u.ativo !== false, criadoEm: u.criadoEm || null }); } catch (x) {} } });
  const U = PROPS.getProperty('APP_USER');
  return { master: U ? cleanLogin_(U) : null, users: out.sort((a, b) => String(a.nome).localeCompare(String(b.nome))) };
}
function userSave_(me, u) {
  const login = cleanLogin_(u.login);
  if (!/^[a-z0-9._-]{3,40}$/.test(login)) fail_('Usuário inválido: use de 3 a 40 letras minúsculas, números, ponto, hífen ou sublinhado.');
  if (login === cleanLogin_(PROPS.getProperty('APP_USER'))) fail_('Este usuário é o do chefe geral.');
  const papel = u.papel === 'admin' ? 'admin' : 'gestor';
  const gestorId = papel === 'gestor' ? String(u.gestorId || '') : null;
  if (papel === 'gestor' && !PROPS.getProperty('db:gestores/' + gestorId)) fail_('Escolha o gestor deste usuário.');
  const cur = getUser_(login);
  if (u.novo && cur) fail_('Já existe um usuário com este login.');
  if (!cur && !u.senha) fail_('Defina uma senha.');
  if (u.senha && String(u.senha).length < 6) fail_('A senha precisa ter pelo menos 6 caracteres.');
  const rec = cur || { login: login, criadoEm: Date.now(), criadoPor: me.login };
  rec.nome = String(u.nome || rec.nome || login).trim().slice(0, 80);
  rec.papel = papel; rec.gestorId = gestorId; rec.ativo = u.ativo !== false;
  if (u.senha) { rec.salt = Utilities.getUuid(); rec.hash = hash_(String(u.senha), rec.salt); }
  const lock = LockService.getScriptLock(); lock.waitLock(10000);
  try { PROPS.setProperty('user:' + login, JSON.stringify(rec)); } finally { lock.releaseLock(); }
  return publicUser_(rec);
}
function userDelete_(me, login) {
  login = cleanLogin_(login);
  if (login === me.login) fail_('Você não pode remover o seu próprio usuário.');
  PROPS.deleteProperty('user:' + login);
}
function changePass_(me, atual, nova) {
  if (me.papel === 'master') fail_('A senha do chefe geral é trocada no Apps Script (APP_PASS).');
  if (hash_(String(atual || ''), me.salt) !== me.hash) fail_('A senha atual não confere.');
  if (String(nova || '').length < 6) fail_('A nova senha precisa ter pelo menos 6 caracteres.');
  me.salt = Utilities.getUuid(); me.hash = hash_(String(nova), me.salt);
  PROPS.setProperty('user:' + me.login, JSON.stringify(me));
}

/* ---------- O que um gestor pode ver ---------- */
function gestorScope_(me) {
  const db = dbList_();
  const clientes = {};
  Object.keys(db).forEach(k => { if (k.indexOf('clientes/') === 0 && db[k] && db[k].gestorId === me.gestorId) clientes[k.slice(9)] = db[k]; });
  const byBm = {};
  Object.keys(db).forEach(k => { if (k.indexOf('clientes/') === 0 && db[k] && db[k].bmId && !byBm[db[k].bmId]) byBm[db[k].bmId] = k.slice(9); });
  const allowed = {};
  accounts_(false).ad_accounts.forEach(a => {
    const o = db['contas/' + a.ad_account_id];
    const cid = o && typeof o.clienteId === 'string' ? o.clienteId : byBm[a.business_id];
    if (cid && clientes[cid]) allowed[a.ad_account_id] = true;
  });
  return { db: db, clientes: clientes, allowed: allowed };
}
function gestorDb_(me) {
  const sc = gestorScope_(me), out = {};
  const g = sc.db['gestores/' + me.gestorId]; if (g) out['gestores/' + me.gestorId] = g;
  Object.keys(sc.clientes).forEach(id => { out['clientes/' + id] = sc.clientes[id]; });
  Object.keys(sc.allowed).forEach(id => { if (sc.db['contas/' + id]) out['contas/' + id] = sc.db['contas/' + id]; });
  return out;
}
function gestorTool_(me, name, input, fresh) {
  if (name === 'ads_get_ad_accounts') {
    const r = accounts_(fresh), sc = gestorScope_(me);
    return { ad_accounts: r.ad_accounts.filter(a => sc.allowed[a.ad_account_id]), next_cursor: null, token_expires_at: r.token_expires_at };
  }
  if (name === 'ads_get_ad_entities') {
    if (!gestorScope_(me).allowed[String(input.ad_account_id || '')]) fail_('Esta conta não é de um cliente seu.', 'blocked_by_policy');
    return insights_(input, fresh);
  }
  fail_('Consulta não suportada.');
}
/** Gestor só grava o saldo das contas dele; o resto do registro fica como está. */
function gestorSaldo_(me, path, data) {
  const p = validPath_(path).split('/');
  if (p[0] !== 'contas' || !gestorScope_(me).allowed[p[1]]) fail_('Seu usuário só pode atualizar o saldo das suas contas.', 'blocked_by_policy');
  const cur = JSON.parse(PROPS.getProperty('db:' + path) || '{}');
  if (data && data.saldo && typeof data.saldo === 'object') cur.saldo = data.saldo;
  if (!cur.nome && data && data.nome) cur.nome = String(data.nome).slice(0, 120);
  dbSet_(path, cur);
}

/* ---------- Cadastro (gestores, clientes, contas) ---------- */
function validPath_(path) {
  const p = String(path || '').split('/');
  if (p.length !== 2 || COLLECTIONS.indexOf(p[0]) < 0 || !/^[A-Za-z0-9_.\-]{1,80}$/.test(p[1])) {
    const e = new Error('Caminho inválido.'); e.code = 'bad_request'; throw e;
  }
  return p.join('/');
}
function dbList_() {
  const all = PROPS.getProperties(), out = {};
  Object.keys(all).forEach(k => { if (k.indexOf('db:') === 0) { try { out[k.slice(3)] = JSON.parse(all[k]); } catch (x) {} } });
  return out;
}
function dbSet_(path, data) {
  const key = 'db:' + validPath_(path);
  if (!data || typeof data !== 'object' || Array.isArray(data)) { const e = new Error('Dados inválidos.'); e.code = 'bad_request'; throw e; }
  const text = JSON.stringify(data);
  if (text.length > 8000) { const e = new Error('Registro grande demais.'); e.code = 'bad_request'; throw e; }
  const lock = LockService.getScriptLock(); lock.waitLock(10000);
  try { PROPS.setProperty(key, text); } finally { lock.releaseLock(); }
}
function dbDelete_(path) {
  const key = 'db:' + validPath_(path);
  const lock = LockService.getScriptLock(); lock.waitLock(10000);
  try { PROPS.deleteProperty(key); } finally { lock.releaseLock(); }
}

/* ---------- API da Meta ---------- */
function graph_(path, params) {
  const token = PROPS.getProperty('META_TOKEN');
  if (!token) { const e = new Error('O token da Meta (META_TOKEN) não foi configurado no servidor.'); e.code = 'needs_reauth'; throw e; }
  const v = PROPS.getProperty('GRAPH_VERSION') || 'v27.0';
  const qs = Object.keys(params).map(k => encodeURIComponent(k) + '=' + encodeURIComponent(params[k])).join('&');
  let url = 'https://graph.facebook.com/' + v + '/' + path + '?' + qs + '&access_token=' + encodeURIComponent(token);
  const rows = [];
  for (let i = 0; i < 25 && url; i++) {
    const r = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
    const code = r.getResponseCode();
    let j = {}; try { j = JSON.parse(r.getContentText() || '{}'); } catch (x) {}
    if (code >= 400 || j.error) {
      const ge = j.error || {};
      const e = new Error('Meta: ' + (ge.message || ('HTTP ' + code)));
      e.code = ge.code === 190 ? 'needs_reauth' : (code >= 500 || [1, 2, 4, 17, 32, 613, 80000, 80004].indexOf(ge.code) >= 0) ? 'server_unavailable' : 'tool_error';
      e.retryable = e.code === 'server_unavailable';
      e.metaCode = ge.code;
      throw e;
    }
    if (Array.isArray(j.data)) rows.push.apply(rows, j.data);
    url = j.paging && j.paging.next || null;
  }
  return rows;
}

function cached_(key, fresh, seconds, fn) {
  const cache = CacheService.getScriptCache();
  const k = 'c:' + Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, key));
  if (!fresh) { const hit = cache.get(k); if (hit) { try { return JSON.parse(hit); } catch (x) {} } }
  const val = fn();
  try { const t = JSON.stringify(val); if (t.length < 95000) cache.put(k, t, seconds); } catch (x) {}
  return val;
}

function money_(text) {
  // "R$ 1.234,56" ou "$1,234.56" → número
  const m = String(text || '').match(/-?\d[\d.,]*/);
  if (!m) return null;
  let s = m[0];
  const lc = Math.max(s.lastIndexOf(','), s.lastIndexOf('.'));
  if (lc >= 0 && s.length - lc - 1 === 2) s = s.slice(0, lc).replace(/[.,]/g, '') + '.' + s.slice(lc + 1);
  else s = s.replace(/[.,]/g, '');
  const n = Number(s);
  return isFinite(n) ? n : null;
}

function accounts_(fresh) {
  return cached_('accounts', fresh, 600, () => {
    let list;
    try {
      list = graph_('me/adaccounts', { fields: 'account_id,name,account_status,currency,business{id,name},is_prepay_account,spend_cap,amount_spent,funding_source_details', limit: 100 });
    } catch (e) {
      if (e.code !== 'tool_error') throw e;
      list = graph_('me/adaccounts', { fields: 'account_id,name,account_status,currency,business{id,name}', limit: 100 });
    }
    return {
      ad_accounts: list.map(a => {
        let saldo = null;
        if (a.is_prepay_account && a.funding_source_details && a.funding_source_details.display_string) saldo = money_(a.funding_source_details.display_string);
        if (saldo == null && Number(a.spend_cap) > 0) saldo = (Number(a.spend_cap) - Number(a.amount_spent || 0)) / 100;
        const status = STATUS[a.account_status] || String(a.account_status || '');
        return {
          ad_account_id: String(a.account_id || String(a.id || '').replace(/^act_/, '')),
          ad_account_name: a.name || '',
          business_id: a.business ? String(a.business.id) : '',
          business_name: a.business ? a.business.name || '' : '',
          account_status: status,
          currency: a.currency || 'BRL',
          is_ads_mcp_enabled: true,
          is_queryable: status !== 'CLOSED' && status !== 'DISABLED',
          has_payment_method: true,
          saldo_meta: saldo
        };
      }),
      next_cursor: null,
      token_expires_at: tokenExpiry_()
    };
  });
}

/** Data de validade do token (em segundos desde 1970), ou 0 se ele não vence. */
function tokenExpiry_() {
  const cache = CacheService.getScriptCache();
  const hit = cache.get('token_exp');
  if (hit != null) return Number(hit) || 0;
  let exp = null;
  try {
    const token = PROPS.getProperty('META_TOKEN');
    const v = PROPS.getProperty('GRAPH_VERSION') || 'v27.0';
    const r = UrlFetchApp.fetch('https://graph.facebook.com/' + v + '/debug_token?input_token=' + encodeURIComponent(token) + '&access_token=' + encodeURIComponent(token), { muteHttpExceptions: true });
    const d = (JSON.parse(r.getContentText() || '{}').data) || {};
    if (d.expires_at != null) exp = Number(d.expires_at) || 0;
  } catch (x) {}
  if (exp != null) cache.put('token_exp', String(exp), 3600);
  return exp;
}

const LEAD_TYPES = ['lead', 'onsite_conversion.lead_grouped', 'offsite_conversion.fb_pixel_lead'];
const MSG_TYPE = 'onsite_conversion.messaging_conversation_started_7d';
function leads_(actions) {
  const v = t => { const a = (actions || []).filter(x => x.action_type === t)[0]; return a ? Number(a.value) || 0 : 0; };
  let lead = 0; for (let i = 0; i < LEAD_TYPES.length && !lead; i++) lead = v(LEAD_TYPES[i]);
  return lead + v(MSG_TYPE);
}

function insights_(input, fresh) {
  const id = String(input.ad_account_id || '');
  if (!/^\d+$/.test(id)) { const e = new Error('Conta inválida.'); e.code = 'bad_request'; throw e; }
  const level = input.level === 'ad_account' || input.level === 'account' ? 'account' : 'campaign';
  const params = { level: level, fields: 'spend,impressions,clicks,actions,campaign_name', time_increment: String(input.time_increment || '1'), limit: 500 };
  if (input.time_range) params.time_range = typeof input.time_range === 'string' ? input.time_range : JSON.stringify(input.time_range);
  else params.date_preset = String(input.date_preset || 'last_7d');
  const today = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  const touchesToday = (params.time_range || '').indexOf(today) >= 0 || /today|this_/.test(params.date_preset || '');
  return cached_('ins:' + id + JSON.stringify(params), fresh, touchesToday ? 300 : 1800, () => {
    const rows = graph_('act_' + id + '/insights', params);
    return {
      ad_entities: JSON.stringify(rows.map(r => ({
        date_start: r.date_start, date_stop: r.date_stop,
        amount_spent: { value: String(r.spend || '0') },
        impressions: String(r.impressions || '0'),
        clicks: String(r.clicks || '0'),
        results: { values: [{ attribution_windows: ['default'], value: String(leads_(r.actions)) }] },
        name: r.campaign_name || ''
      })))
    };
  });
}

function tool_(name, input, fresh) {
  if (name === 'ads_get_ad_accounts') return accounts_(fresh);
  if (name === 'ads_get_ad_entities') return insights_(input, fresh);
  const e = new Error('Consulta não suportada.'); e.code = 'bad_request'; throw e;
}

function json_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

/** Rode uma vez pelo editor para testar o token: Executar → testarToken */
function testarToken() {
  const r = accounts_(true);
  Logger.log(r.ad_accounts.length + ' contas encontradas. Primeira: ' + (r.ad_accounts[0] ? r.ad_accounts[0].ad_account_name : '—'));
  const exp = r.token_expires_at;
  Logger.log(exp ? 'O token vence em ' + new Date(exp * 1000).toLocaleString('pt-BR') : exp === 0 ? 'O token não vence.' : 'Não consegui ler a validade do token.');
}
