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
 *   EVO_KEY       chave da Evolution API (opcional; também pode ser salva pelo painel, aba Equipe)
 *
 * Alertas automáticos (WhatsApp pela Evolution API e e-mail): configure na aba Equipe do painel
 * e rode uma vez, pelo editor, a função instalarAlertas (ela pede as permissões e cria os horários).
 */

const PROPS = PropertiesService.getScriptProperties();
const COLLECTIONS = ['gestores', 'clientes', 'contas', 'notas', 'recargas', 'checks'];
const STAMPED = ['notas', 'recargas', 'checks']; // registros com autor e data
const STATUS = { 1: 'ACTIVE', 2: 'DISABLED', 3: 'UNSETTLED', 7: 'PENDING_RISK_REVIEW', 8: 'PENDING_SETTLEMENT', 9: 'IN_GRACE_PERIOD', 100: 'PENDING_CLOSURE', 101: 'CLOSED', 201: 'ANY_ACTIVE', 202: 'ANY_CLOSED' };

function doGet() { return json_({ ok: true, app: 'MK6 Meta Ads' }); }

function doPost(e) {
  let req;
  try { req = JSON.parse(e && e.postData && e.postData.contents || '{}'); }
  catch (x) { return json_({ error: 'Requisição inválida.', code: 'bad_request' }); }
  try {
    if (req.action === 'login') return json_(login_(req.user, req.pass));
    if (req.action === 'publicReport') return json_({ data: publicReport_(req.r, req.preset) });
    const me = session_(req.token);
    if (!me) return json_({ error: 'Sua sessão expirou. Entre de novo.', code: 'unauthorized' });
    const admin = me.papel === 'master' || me.papel === 'admin';
    switch (req.action) {
      case 'me': return json_({ data: publicUser_(me) });
      case 'tool': return json_({ data: admin ? tool_(String(req.tool || ''), req.input || {}, !!req.fresh) : gestorTool_(me, String(req.tool || ''), req.input || {}, !!req.fresh) });
      case 'dbList': return json_({ data: admin ? dbList_() : gestorDb_(me) });
      case 'dbSet': dbWrite_(me, admin, req.path, req.data); return json_({ data: true });
      case 'dbDelete': dbRemove_(me, admin, req.path); return json_({ data: true });
      case 'reportLink': return json_({ data: reportLink_(me, admin, String(req.clienteId || ''), !!req.renovar) });
      case 'accessLog': need_(admin); return json_({ data: accessLog_() });
      case 'alertCfg': need_(admin); return json_({ data: alertCfgGet_() });
      case 'alertCfgSet': need_(admin); alertCfgSet_(req.cfg || {}, req.evoKey); return json_({ data: alertCfgGet_() });
      case 'alertTest': need_(admin); return json_({ data: alertTest_(req.whats, req.email) });
      case 'alertPreview': need_(admin); return json_({ data: alertPreview_() });
      case 'alertRun': need_(admin); return json_({ data: alertaDiario() });
      case 'alertInstall': need_(admin); return json_({ data: instalarAlertas() });
      case 'evoStatus': need_(admin); return json_({ data: evoStatus_() });
      case 'evoConnect': need_(admin); return json_({ data: evoConnect_() });
      case 'evoLogout': need_(admin); return json_({ data: evoLogout_() });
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
    if (login) logAccess_(login, '', false);
    cache.put(fk, String(fails + 1), 600);
    Utilities.sleep(800);
    return { error: 'Usuário ou senha incorretos.', code: 'unauthorized' };
  }
  cache.remove(fk);
  logAccess_(me.login, me.nome || me.login, true);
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
  Object.keys(sc.db).forEach(k => {
    const v = sc.db[k] || {};
    if ((k.indexOf('notas/') === 0 && sc.clientes[v.clienteId]) || (k.indexOf('checks/') === 0 && v.gestorId === me.gestorId) || (k.indexOf('recargas/') === 0 && sc.allowed[v.contaId])) out[k] = v;
  });
  return out;
}
function gestorTool_(me, name, input, fresh) {
  if (name === 'ads_get_ad_accounts') {
    const r = accounts_(fresh), sc = gestorScope_(me);
    return { ad_accounts: r.ad_accounts.filter(a => sc.allowed[a.ad_account_id]), next_cursor: null, token_expires_at: r.token_expires_at };
  }
  if (!gestorScope_(me).allowed[String(input.ad_account_id || '')]) fail_('Esta conta não é de um cliente seu.', 'blocked_by_policy');
  return tool_(name, input, fresh);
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

/** Grava um registro conferindo o que cada papel pode alterar. Anotações, recargas e conferências levam autor e data. */
function dbWrite_(me, admin, path, data) {
  const p = validPath_(path).split('/'), col = p[0];
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail_('Dados inválidos.');
  if (!admin && col === 'contas') return gestorSaldo_(me, path, data);
  const cur = readDoc_(path);
  if (STAMPED.indexOf(col) >= 0) {
    data = JSON.parse(JSON.stringify(data));
    if (cur && cur.autorLogin) { data.autor = cur.autor; data.autorLogin = cur.autorLogin; }
    else { data.autor = me.nome || me.login; data.autorLogin = me.login; }
    if (!data.em) data.em = Date.now();
    if (col === 'notas') data.texto = String(data.texto || '').slice(0, 1000);
  }
  if (!admin) {
    const sc = gestorScope_(me);
    const mine = !cur || cur.autorLogin === me.login;
    const okW = (col === 'notas' && sc.clientes[data.clienteId] && mine)
      || (col === 'recargas' && sc.allowed[data.contaId] && mine)
      || (col === 'checks' && data.gestorId === me.gestorId && p[1] === me.gestorId + '_' + data.dia);
    if (!okW) fail_('Seu usuário não pode alterar este registro.', 'blocked_by_policy');
  }
  dbSet_(path, data);
  if (STAMPED.indexOf(col) >= 0) prune_(col, 300);
}
function dbRemove_(me, admin, path) {
  const p = validPath_(path).split('/');
  if (!admin) {
    const cur = readDoc_(path);
    if (!cur || ['notas', 'recargas'].indexOf(p[0]) < 0 || cur.autorLogin !== me.login) fail_('Seu usuário não pode apagar este registro.', 'blocked_by_policy');
  }
  dbDelete_(path);
}
function readDoc_(path) { try { return JSON.parse(PROPS.getProperty('db:' + path) || 'null'); } catch (x) { return null; } }
/** Guarda só os registros mais recentes de uma coleção (as Propriedades do script têm limite de espaço). */
function prune_(col, max) {
  const all = PROPS.getProperties(), keys = [];
  Object.keys(all).forEach(k => { if (k.indexOf('db:' + col + '/') === 0) { let em = 0; try { em = Number(JSON.parse(all[k]).em) || 0; } catch (x) {} keys.push([k, em]); } });
  if (keys.length <= max) return;
  keys.sort((a, b) => a[1] - b[1]).slice(0, keys.length - max).forEach(k => PROPS.deleteProperty(k[0]));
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
function graph_(path, params, maxPages) {
  const token = PROPS.getProperty('META_TOKEN');
  if (!token) { const e = new Error('O token da Meta (META_TOKEN) não foi configurado no servidor.'); e.code = 'needs_reauth'; throw e; }
  const v = PROPS.getProperty('GRAPH_VERSION') || 'v27.0';
  const qs = Object.keys(params).map(k => encodeURIComponent(k) + '=' + encodeURIComponent(params[k])).join('&');
  let url = 'https://graph.facebook.com/' + v + '/' + path + '?' + qs + '&access_token=' + encodeURIComponent(token);
  const rows = [];
  for (let i = 0; i < (maxPages || 25) && url; i++) {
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

/** Uma chamada só (sem paginar), devolvendo o JSON inteiro. */
function graphRaw_(path, params) {
  const token = PROPS.getProperty('META_TOKEN');
  if (!token) fail_('O token da Meta (META_TOKEN) não foi configurado no servidor.', 'needs_reauth');
  const r = UrlFetchApp.fetch(graphUrl_(path, params, token), { muteHttpExceptions: true });
  let j = {}; try { j = JSON.parse(r.getContentText() || '{}'); } catch (x) {}
  if (r.getResponseCode() >= 400 || j.error) { const ge = j.error || {}; fail_('Meta: ' + (ge.message || ('HTTP ' + r.getResponseCode())), ge.code === 190 ? 'needs_reauth' : 'tool_error'); }
  return j;
}
function graphUrl_(path, params, token) {
  const v = PROPS.getProperty('GRAPH_VERSION') || 'v27.0';
  const qs = Object.keys(params).map(k => encodeURIComponent(k) + '=' + encodeURIComponent(params[k])).join('&');
  return 'https://graph.facebook.com/' + v + '/' + path + '?' + qs + '&access_token=' + encodeURIComponent(token || PROPS.getProperty('META_TOKEN'));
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

function rangeParams_(input, params) {
  if (input.time_range) params.time_range = typeof input.time_range === 'string' ? input.time_range : JSON.stringify(input.time_range);
  else params.date_preset = /^(today|yesterday|last_7d|last_14d|last_30d|this_month|last_month)$/.test(String(input.date_preset)) ? String(input.date_preset) : 'last_7d';
  return params;
}
function accId_(input) { const id = String(input.ad_account_id || ''); if (!/^\d+$/.test(id)) fail_('Conta inválida.'); return id; }

/** Anúncios com mais gasto no período, com a miniatura do criativo. */
function ads_(input, fresh) {
  const id = accId_(input);
  const params = rangeParams_(input, { level: 'ad', fields: 'ad_id,ad_name,campaign_name,spend,impressions,clicks,actions', limit: 200 });
  return cached_('ads:' + id + JSON.stringify(params), fresh, 600, () => {
    const rows = graph_('act_' + id + '/insights', params).sort((a, b) => Number(b.spend || 0) - Number(a.spend || 0)).slice(0, 40);
    const info = {};
    for (let i = 0; i < rows.length; i += 40) {
      const ids = rows.slice(i, i + 40).map(r => r.ad_id).join(',');
      try { const j = graphRaw_('', { ids: ids, fields: 'effective_status,creative{thumbnail_url,image_url}' }); Object.keys(j).forEach(k => { info[k] = j[k]; }); } catch (x) {}
    }
    return { ads: rows.map(r => { const c = (info[r.ad_id] || {}).creative || {}; return {
      id: r.ad_id, name: r.ad_name || '', campaign: r.campaign_name || '', spend: Number(r.spend || 0), impr: Number(r.impressions || 0), clicks: Number(r.clicks || 0),
      res: leads_(r.actions), status: (info[r.ad_id] || {}).effective_status || '', thumb: c.thumbnail_url || c.image_url || '' }; }) };
  });
}
/** Anúncios reprovados ou com problema. */
function issues_(input, fresh) {
  const id = accId_(input);
  return cached_('iss:' + id, fresh, 900, () => {
    const rows = graph_('act_' + id + '/ads', { fields: 'name,effective_status,issues_info,ad_review_feedback', effective_status: JSON.stringify(['DISAPPROVED', 'WITH_ISSUES']), limit: 50 }, 2);
    return { issues: rows.map(a => {
      let motivo = '';
      const fb = a.ad_review_feedback && a.ad_review_feedback.global;
      if (fb) motivo = Object.keys(fb).map(k => fb[k]).join(' ');
      if (!motivo && a.issues_info && a.issues_info[0]) motivo = a.issues_info[0].error_summary || a.issues_info[0].error_message || '';
      return { id: a.id, name: a.name || '', status: a.effective_status || '', motivo: String(motivo).slice(0, 400) };
    }) };
  });
}
/** Histórico de alterações da conta nos últimos 14 dias. */
function activity_(input, fresh) {
  const id = accId_(input);
  return cached_('act:' + id, fresh, 900, () => {
    const since = Math.floor(Date.now() / 1000) - 14 * 86400;
    const rows = graph_('act_' + id + '/activities', { fields: 'event_time,actor_name,translated_event_type,event_type,object_name,extra_data', since: since, limit: 100 }, 2);
    return { activities: rows.slice(0, 150).map(a => {
      let extra = ''; try { const d = JSON.parse(a.extra_data || '{}'); if (d.old_value != null || d.new_value != null) extra = 'de ' + JSON.stringify(d.old_value) + ' para ' + JSON.stringify(d.new_value); } catch (x) {}
      return { em: a.event_time, quem: a.actor_name || '', tipo: a.translated_event_type || a.event_type || '', objeto: a.object_name || '', extra: extra.slice(0, 200) };
    }) };
  });
}

function tool_(name, input, fresh) {
  if (name === 'ads_get_ad_accounts') return accounts_(fresh);
  if (name === 'ads_get_ad_entities') return insights_(input, fresh);
  if (name === 'mk6_ads') return ads_(input, fresh);
  if (name === 'mk6_issues') return issues_(input, fresh);
  if (name === 'mk6_activity') return activity_(input, fresh);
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

/* ---------- Registro de acessos ---------- */
function logAccess_(login, nome, ok) {
  try {
    PROPS.setProperty('log:' + Date.now() + Math.floor(Math.random() * 1000), JSON.stringify({ l: String(login).slice(0, 40), n: String(nome || '').slice(0, 60), ok: !!ok, t: Date.now() }));
    const keys = Object.keys(PROPS.getProperties()).filter(k => k.indexOf('log:') === 0).sort();
    keys.slice(0, Math.max(0, keys.length - 300)).forEach(k => PROPS.deleteProperty(k));
  } catch (x) {}
}
function accessLog_() {
  const all = PROPS.getProperties(), out = [];
  Object.keys(all).forEach(k => { if (k.indexOf('log:') === 0) { try { out.push(JSON.parse(all[k])); } catch (x) {} } });
  return out.sort((a, b) => b.t - a.t);
}

/* ---------- Mapa conta → cliente → gestor ---------- */
function mapa_(db, accs) {
  const byBm = {}, cliOf = {};
  Object.keys(db).forEach(k => { if (k.indexOf('clientes/') === 0 && db[k] && db[k].bmId && !byBm[db[k].bmId]) byBm[db[k].bmId] = k.slice(9); });
  accs.forEach(a => {
    const o = db['contas/' + a.ad_account_id];
    const cid = o && typeof o.clienteId === 'string' ? o.clienteId : byBm[a.business_id];
    if (cid && db['clientes/' + cid]) cliOf[a.ad_account_id] = cid;
  });
  return cliOf;
}

/* ---------- Link de relatório do cliente (só leitura, sem login) ---------- */
function reportLink_(me, admin, cid, renovar) {
  const cli = readDoc_('clientes/' + validPath_('clientes/' + cid).split('/')[1]);
  if (!cli) fail_('Cliente não encontrado.');
  if (!admin && !gestorScope_(me).clientes[cid]) fail_('Este cliente não é seu.', 'blocked_by_policy');
  let ver = Number(cli.reportVer) || 1;
  if (renovar) { ver++; cli.reportVer = ver; dbSet_('clientes/' + cid, cli); }
  return { token: cid + '.' + ver + '.' + sign_('rep|' + cid + '|' + ver) };
}
function publicReport_(r, preset) {
  const p = String(r || '').split('.');
  if (p.length !== 3 || !/^[A-Za-z0-9_.\-]{1,80}$/.test(p[0]) || sign_('rep|' + p[0] + '|' + p[1]) !== p[2]) fail_('Link de relatório inválido.', 'unauthorized');
  const cli = readDoc_('clientes/' + p[0]);
  if (!cli || String(Number(cli.reportVer) || 1) !== p[1]) fail_('Este link de relatório foi desativado. Peça um novo à MK6.', 'unauthorized');
  preset = /^(last_7d|last_14d|last_30d|this_month|last_month)$/.test(String(preset)) ? String(preset) : 'last_7d';
  return cached_('pub:' + p[0] + ':' + p[1] + ':' + preset, false, 900, () => {
    const accs = accounts_(false).ad_accounts, cliOf = mapa_(dbList_(), accs);
    const mine = accs.filter(a => cliOf[a.ad_account_id] === p[0] && a.is_queryable);
    const cur = mine.length && mine.every(a => a.currency === mine[0].currency) ? mine[0].currency : 'BRL';
    const days = {}, camps = {};
    mine.filter(a => a.currency === cur).forEach(a => {
      let rows = [];
      try { rows = JSON.parse(insights_({ ad_account_id: a.ad_account_id, level: 'campaign', date_preset: preset }, false).ad_entities); } catch (x) {}
      rows.forEach(x => {
        const s = Number(x.amount_spent.value) || 0, i = Number(x.impressions) || 0, c = Number(x.clicks) || 0, l = Number(x.results.values[0].value) || 0;
        const d = days[x.date_start] || (days[x.date_start] = { date: x.date_start, spend: 0, impr: 0, clicks: 0, res: 0 });
        d.spend += s; d.impr += i; d.clicks += c; d.res += l;
        const k = x.name || 'Campanha';
        const m = camps[k] || (camps[k] = { name: k, spend: 0, impr: 0, clicks: 0, res: 0 });
        m.spend += s; m.impr += i; m.clicks += c; m.res += l;
      });
    });
    return {
      cliente: cli.nome || 'Cliente', preset: preset, moeda: cur, contas: mine.length, metas: cli.metas || null,
      daily: Object.keys(days).sort().map(k => days[k]),
      campanhas: Object.keys(camps).map(k => camps[k]).filter(c => c.spend > 0).sort((a, b) => b.spend - a.spend).slice(0, 15),
      geradoEm: Date.now()
    };
  });
}

/* ---------- Alertas automáticos: WhatsApp (Evolution API) e e-mail ---------- */
const SITE_PADRAO = 'https://mk6-corporation.github.io/mk6-meta-ads-dashboard/';
function alertCfg_() { try { return JSON.parse(PROPS.getProperty('cfg:alertas') || '{}'); } catch (x) { return {}; } }
function alertCfgGet_() {
  const c = alertCfg_();
  let gatilhos = null;
  try { gatilhos = ScriptApp.getProjectTriggers().map(t => t.getHandlerFunction()); } catch (x) {}
  return { cfg: c, temChave: !!PROPS.getProperty('EVO_KEY'), gatilhos: gatilhos, fuso: Session.getScriptTimeZone() };
}
function alertCfgSet_(c, key) {
  const lista = v => String(v || '').split(/[,;\n]/).map(x => x.trim()).filter(Boolean).slice(0, 10);
  const url = String(c.evoUrl || '').trim();
  if (url && !/^https?:\/\/[^\s]+$/.test(url)) fail_('Endereço da Evolution API inválido. Use algo como https://evolution.seudominio.com');
  const n = {
    evoUrl: url.replace(/\/+$/, ''), evoInstance: String(c.evoInstance || '').trim().slice(0, 80),
    adminWhats: lista(c.adminWhats), adminEmails: lista(c.adminEmails),
    siteUrl: String(c.siteUrl || '').trim().slice(0, 200),
    hora: Math.min(12, Math.max(5, Number(c.hora) || 8)),
    diario: c.diario !== false, horario: c.horario !== false, email: c.email !== false, whats: c.whats !== false
  };
  PROPS.setProperty('cfg:alertas', JSON.stringify(n));
  if (key != null && String(key).trim()) PROPS.setProperty('EVO_KEY', String(key).trim());
}

function evoSend_(numero, texto) {
  const c = alertCfg_(), key = PROPS.getProperty('EVO_KEY');
  if (!c.evoUrl || !c.evoInstance || !key) fail_('Configure a Evolution API (endereço, instância e chave) na aba Equipe.');
  let n = String(numero || '').trim();
  if (n.indexOf('@') < 0) { n = n.replace(/\D/g, ''); if (n.length === 10 || n.length === 11) n = '55' + n; if (n.length < 12) fail_('Número de WhatsApp inválido: ' + numero); }
  const url = c.evoUrl + '/message/sendText/' + encodeURIComponent(c.evoInstance);
  const send = body => UrlFetchApp.fetch(url, { method: 'post', contentType: 'application/json', headers: { apikey: key }, payload: JSON.stringify(body), muteHttpExceptions: true });
  let r = send({ number: n, text: texto });
  if (r.getResponseCode() === 400) r = send({ number: n, options: { delay: 500 }, textMessage: { text: texto } }); // Evolution v1
  if (r.getResponseCode() >= 300) fail_('Evolution API respondeu ' + r.getResponseCode() + ': ' + r.getContentText().slice(0, 200));
  return true;
}
/* Conexão do WhatsApp na Evolution API: cria a instância, gera o QR Code e mostra a situação. */
function evoReq_(method, path, body) {
  const c = alertCfg_(), key = PROPS.getProperty('EVO_KEY');
  if (!c.evoUrl || !key) fail_('Preencha o endereço da Evolution API e a chave (apikey) e salve.');
  const o = { method: method, headers: { apikey: key }, muteHttpExceptions: true };
  if (body) { o.contentType = 'application/json'; o.payload = JSON.stringify(body); }
  let r;
  try { r = UrlFetchApp.fetch(c.evoUrl + path, o); } catch (e) { fail_('Não consegui falar com a Evolution API em ' + c.evoUrl + '. Confira o endereço.'); }
  const txt = r.getContentText() || '';
  let j = null; try { j = JSON.parse(txt || 'null'); } catch (x) {}
  if (r.getResponseCode() === 401 || r.getResponseCode() === 403) fail_('A Evolution API recusou a chave (apikey). Use a chave global da sua Evolution.');
  return { code: r.getResponseCode(), j: j, txt: txt.slice(0, 300) };
}
function evoInst_() { const c = alertCfg_(); if (!c.evoInstance) fail_('Preencha o nome da instância e salve.'); return encodeURIComponent(c.evoInstance); }
function evoQr_(j) {
  if (!j) return null;
  const q = j.qrcode && typeof j.qrcode === 'object' ? j.qrcode : j;
  const b = q.base64 || j.base64;
  if (!b || typeof b !== 'string') return null;
  return { img: b.indexOf('data:') === 0 ? b : 'data:image/png;base64,' + b, pairing: q.pairingCode || j.pairingCode || null };
}
function evoStatus_() {
  const r = evoReq_('get', '/instance/connectionState/' + evoInst_());
  if (r.code === 404) return { state: 'inexistente', instancia: alertCfg_().evoInstance };
  if (r.code >= 300) fail_('A Evolution API respondeu ' + r.code + ': ' + r.txt);
  const j = r.j || {};
  return { state: (j.instance && j.instance.state) || j.state || 'desconhecido', instancia: alertCfg_().evoInstance };
}
function evoConnect_() {
  const st = evoStatus_();
  if (st.state === 'open') return st;
  let qr = null;
  if (st.state === 'inexistente') {
    const c = alertCfg_();
    let r = evoReq_('post', '/instance/create', { instanceName: c.evoInstance, qrcode: true, integration: 'WHATSAPP-BAILEYS' });
    if (r.code === 400) r = evoReq_('post', '/instance/create', { instanceName: c.evoInstance, qrcode: true }); // Evolution v1
    if (r.code >= 300) fail_('Não consegui criar a instância na Evolution: ' + r.code + ' ' + r.txt);
    qr = evoQr_(r.j);
  }
  if (!qr) {
    const r = evoReq_('get', '/instance/connect/' + evoInst_());
    if (r.code >= 300) fail_('Não consegui gerar o QR Code: ' + r.code + ' ' + r.txt);
    qr = evoQr_(r.j);
    if (!qr && r.j && r.j.instance && r.j.instance.state === 'open') return { state: 'open', instancia: st.instancia };
  }
  if (!qr) fail_('A Evolution não devolveu o QR Code. Tente de novo em alguns segundos.');
  return { state: 'qrcode', qr: qr.img, pairing: qr.pairing, instancia: st.instancia };
}
function evoLogout_() {
  const r = evoReq_('delete', '/instance/logout/' + evoInst_());
  if (r.code >= 300 && r.code !== 404) fail_('A Evolution API respondeu ' + r.code + ': ' + r.txt);
  return evoStatus_();
}

function emailSend_(to, assunto, texto) {
  MailApp.sendEmail({ to: to, subject: assunto, body: texto.replace(/\*/g, ''), name: 'MK6 Meta Ads' });
}
function alertTest_(whats, email) {
  const out = {}, txt = '*MK6 Meta Ads*\nTeste de alerta: se você recebeu esta mensagem, os avisos automáticos estão funcionando. ✅';
  if (whats) { try { evoSend_(whats, txt); out.whats = 'enviado'; } catch (e) { out.whats = String(e.message || e); } }
  if (email) { try { emailSend_(email, 'MK6 Meta Ads · teste de alerta', txt); out.email = 'enviado'; } catch (e) { out.email = String(e.message || e); } }
  return out;
}

const TZ_ = () => Session.getScriptTimeZone() || 'America/Sao_Paulo';
const dia_ = d => Utilities.formatDate(d, TZ_(), 'yyyy-MM-dd');
const somaDia_ = (s, n) => { const p = s.split('-').map(Number); return Utilities.formatDate(new Date(Date.UTC(p[0], p[1] - 1, p[2] + n, 12)), 'UTC', 'yyyy-MM-dd'); };
const ddmm_ = s => s.slice(8, 10) + '/' + s.slice(5, 7);
function brl_(n) {
  if (n == null || !isFinite(n)) return '—';
  const neg = n < 0, v = Math.abs(n).toFixed(2).split('.');
  return (neg ? '-' : '') + 'R$ ' + v[0].replace(/\B(?=(\d{3})+(?!\d))/g, '.') + ',' + v[1];
}

/** Lê todas as contas ligadas a clientes e calcula os alertas de cada cliente, agrupados por gestor. */
function alertData_(leve) {
  const T = dia_(new Date()), mes = T.slice(0, 8) + '01';
  const since = mes < somaDia_(T, -8) ? mes : somaDia_(T, -8);
  const db = dbList_(), accs = accounts_(true).ad_accounts, cliOf = mapa_(db, accs);
  const alvo = accs.filter(a => cliOf[a.ad_account_id] && a.is_queryable);
  const token = PROPS.getProperty('META_TOKEN');
  const precisaDados = a => !leve || (a.saldo_meta == null && db['contas/' + a.ad_account_id] && db['contas/' + a.ad_account_id].saldo);
  const ins = {}, iss = {};
  const lote = alvo.filter(precisaDados);
  for (let i = 0; i < lote.length; i += 20) {
    const grupo = lote.slice(i, i + 20);
    const reqs = grupo.map(a => ({ url: graphUrl_('act_' + a.ad_account_id + '/insights', { level: 'account', fields: 'spend,actions', time_increment: 1, time_range: JSON.stringify({ since: since, until: T }), limit: 100 }, token), muteHttpExceptions: true }));
    if (!leve) grupo.forEach(a => reqs.push({ url: graphUrl_('act_' + a.ad_account_id + '/ads', { fields: 'id', effective_status: JSON.stringify(['DISAPPROVED', 'WITH_ISSUES']), limit: 50 }, token), muteHttpExceptions: true }));
    const res = UrlFetchApp.fetchAll(reqs);
    grupo.forEach((a, k) => {
      try { ins[a.ad_account_id] = JSON.parse(res[k].getContentText()).data || null; } catch (x) { ins[a.ad_account_id] = null; }
      if (!leve) { try { iss[a.ad_account_id] = (JSON.parse(res[grupo.length + k].getContentText()).data || []).length; } catch (x) {} }
    });
  }
  const contas = {};
  alvo.forEach(a => {
    const id = a.ad_account_id, rows = ins[id], al = [], add = (lvl, txt, tipo) => al.push({ lvl: lvl, txt: txt, tipo: tipo || '' });
    if (a.account_status === 'UNSETTLED') add(2, 'Pagamento pendente: a conta está parada', 'pagamento');
    else if (a.account_status === 'DISABLED') add(2, 'Conta desativada pela Meta', 'desativada');
    const by = {};
    (rows || []).forEach(r => { by[r.date_start] = { spend: Number(r.spend || 0), res: leads_(r.actions) }; });
    const day = k => by[k] || { spend: 0, res: 0 };
    const t = day(T), y = day(somaDia_(T, -1));
    let s7 = 0, r7 = 0, ativos = 0, sMes = 0, rMes = 0;
    for (let i = 1; i <= 7; i++) { const d = day(somaDia_(T, -i)); s7 += d.spend; r7 += d.res; if (i > 2 && d.spend > 0) ativos++; }
    Object.keys(by).forEach(k => { if (k >= mes && k < T) { sMes += by[k].spend; rMes += by[k].res; } });
    const m = { id: id, nome: a.ad_account_name, moeda: a.currency, spendT: t.spend, resT: t.res, spendY: y.spend, resY: y.res, s7: s7, r7: r7, sMes: sMes, rMes: rMes, temDados: !!rows };
    let saldo = null;
    const inf = db['contas/' + id] && db['contas/' + id].saldo;
    if (a.saldo_meta != null) saldo = a.saldo_meta;
    else if (inf && isFinite(Number(inf.valor)) && /^\d{4}-\d{2}-\d{2}$/.test(String(inf.dia || '')) && inf.dia >= since && rows) {
      let gasto = 0; Object.keys(by).forEach(k => { if (k >= inf.dia) gasto += by[k].spend; });
      saldo = Number(inf.valor) - Math.max(0, gasto - (Number(inf.gastoNoDia) || 0));
    }
    m.saldo = saldo;
    const media = s7 / 7;
    if (saldo != null) {
      const dias = media > 0 ? saldo / media : null; m.saldoDias = dias;
      if (saldo <= 0) add(2, 'Saldo zerado', 'zerado');
      else if (dias != null && dias <= 1) add(2, 'Saldo acaba hoje ou amanhã (' + brl_(saldo) + ')', 'acabando');
      else if (dias != null && dias <= 3) { const n = Math.max(1, Math.floor(dias)); add(1, 'Saldo dura cerca de ' + n + (n === 1 ? ' dia' : ' dias') + ' (' + brl_(saldo) + ')', 'acabando'); }
    }
    if (rows && (saldo == null || saldo > 0) && y.spend === 0 && day(somaDia_(T, -2)).spend === 0 && t.spend === 0 && ativos >= 2) add(2, 'Parou de veicular: confira saldo e pagamento', 'parou');
    if (!leve && rows) {
      if (r7 === 0 && s7 > 0) add(1, 'Nenhum lead nos últimos 7 dias');
      else if (r7 > 0 && y.res > 0 && (y.spend / y.res) > 1.4 * (s7 / r7)) add(1, 'CPL de ontem ' + Math.round(((y.spend / y.res) / (s7 / r7) - 1) * 100) + '% acima da média');
      if (iss[id]) add(1, iss[id] + (iss[id] === 1 ? ' anúncio reprovado ou com problema' : ' anúncios reprovados ou com problema'));
    }
    m.alertas = al; contas[id] = m;
  });
  // Por cliente, com metas do mês
  const clientes = {};
  Object.keys(contas).forEach(id => {
    const cid = cliOf[id], c = clientes[cid] || (clientes[cid] = { id: cid, nome: (db['clientes/' + cid] || {}).nome || 'Cliente', gestorId: (db['clientes/' + cid] || {}).gestorId || null, contas: [], alertas: [], resY: 0, spendY: 0, s7: 0, r7: 0, sMes: 0, rMes: 0 });
    const m = contas[id]; c.contas.push(m);
    m.alertas.forEach(x => c.alertas.push({ lvl: x.lvl, txt: x.txt + (Object.keys(contas).filter(k => cliOf[k] === cid).length > 1 ? ' — ' + m.nome : ''), tipo: x.tipo, conta: id }));
    if (m.moeda === 'BRL') { c.resY += m.resY; c.spendY += m.spendY; c.s7 += m.s7; c.r7 += m.r7; c.sMes += m.sMes; c.rMes += m.rMes; }
  });
  const dia = Number(T.slice(8)), p = T.split('-').map(Number), diasMes = new Date(p[0], p[1], 0).getDate(), passados = dia - 1;
  Object.keys(clientes).forEach(cid => {
    const c = clientes[cid], metas = (db['clientes/' + cid] || {}).metas || {};
    if (leve) return;
    const cpl7 = c.r7 > 0 ? c.s7 / c.r7 : null;
    if (Number(metas.cplMax) > 0 && cpl7 != null && cpl7 > Number(metas.cplMax)) c.alertas.push({ lvl: 1, txt: 'CPL de 7 dias ' + brl_(cpl7) + ' acima da meta de ' + brl_(Number(metas.cplMax)) });
    if (passados >= 4) {
      const projS = c.sMes / passados * diasMes, projL = c.rMes / passados * diasMes;
      if (Number(metas.verbaMes) > 0) {
        if (projS > 1.1 * metas.verbaMes) c.alertas.push({ lvl: 1, txt: 'Verba do mês vai estourar: projeção ' + brl_(projS) + ' de ' + brl_(Number(metas.verbaMes)) });
        else if (projS < 0.85 * metas.verbaMes) c.alertas.push({ lvl: 1, txt: 'Gastando abaixo do ritmo: projeção ' + brl_(projS) + ' de ' + brl_(Number(metas.verbaMes)) });
      }
      if (Number(metas.leadsMes) > 0 && projL < 0.85 * metas.leadsMes) c.alertas.push({ lvl: 1, txt: 'Leads abaixo da meta: projeção ' + Math.round(projL) + ' de ' + Number(metas.leadsMes) });
    }
  });
  const gestores = {};
  Object.keys(db).forEach(k => { if (k.indexOf('gestores/') === 0) gestores[k.slice(9)] = Object.assign({ id: k.slice(9) }, db[k]); });
  return { T: T, clientes: clientes, gestores: gestores };
}

function msgGestor_(g, lista, T, site) {
  const urg = lista.filter(c => c.alertas.some(a => a.lvl === 2)), att = lista.filter(c => !urg.includes(c) && c.alertas.length), okc = lista.length - urg.length - att.length;
  const resY = lista.reduce((s, c) => s + c.resY, 0), spY = lista.reduce((s, c) => s + c.spendY, 0);
  const s7 = lista.reduce((s, c) => s + c.s7, 0), r7 = lista.reduce((s, c) => s + c.r7, 0);
  const linhas = ['*MK6 · Bom dia, ' + (g.nome || 'gestor') + '!* (' + ddmm_(T) + ')',
    'Ontem: ' + resY + ' leads · CPL ' + (resY ? brl_(spY / resY) : '—') + ' · investido ' + brl_(spY) + (r7 ? '\nMédia 7 dias: CPL ' + brl_(s7 / r7) : ''), ''];
  if (urg.length) { linhas.push('🔴 *Urgente*'); urg.forEach(c => c.alertas.filter(a => a.lvl === 2).forEach(a => linhas.push('• *' + c.nome + '*: ' + a.txt))); linhas.push(''); }
  const atencao = lista.filter(c => c.alertas.some(a => a.lvl === 1));
  if (atencao.length) { linhas.push('🟡 *Atenção*'); atencao.forEach(c => c.alertas.filter(a => a.lvl === 1).forEach(a => linhas.push('• *' + c.nome + '*: ' + a.txt))); linhas.push(''); }
  linhas.push(okc ? '✅ ' + okc + (okc === 1 ? ' cliente em dia' : ' clientes em dia') : (urg.length || att.length ? '' : '✅ Tudo em ordem nas suas contas'));
  linhas.push('Painel: ' + site);
  return linhas.filter((l, i, a) => !(l === '' && a[i - 1] === '')).join('\n');
}
function tokenAviso_() {
  const exp = tokenExpiry_();
  if (!exp) return '';
  const dias = Math.ceil((exp * 1000 - Date.now()) / 864e5);
  if (dias > 10) return '';
  return dias <= 0 ? '⚠️ O token da Meta VENCEU. Gere um novo e atualize o META_TOKEN no Apps Script.' : '⚠️ O token da Meta vence em ' + dias + (dias === 1 ? ' dia.' : ' dias.') + ' Gere um novo e atualize o META_TOKEN no Apps Script.';
}
function montarAlertas_() {
  const c = alertCfg_(), site = c.siteUrl || SITE_PADRAO, d = alertData_(false), out = [];
  const porG = {};
  Object.keys(d.clientes).forEach(k => { const cl = d.clientes[k]; if (cl.gestorId) (porG[cl.gestorId] = porG[cl.gestorId] || []).push(cl); });
  Object.keys(d.gestores).forEach(gid => { const g = d.gestores[gid], lista = porG[gid] || []; if (lista.length) out.push({ gestor: g.nome || gid, whats: g.whatsapp || '', email: g.email || '', texto: msgGestor_(g, lista, d.T, site) }); });
  const todos = Object.keys(d.clientes).map(k => d.clientes[k]);
  const urg = todos.filter(x => x.alertas.some(a => a.lvl === 2));
  const admin = ['*MK6 · Resumo da equipe* (' + ddmm_(d.T) + ')', ''];
  Object.keys(d.gestores).forEach(gid => { const l = porG[gid] || []; if (!l.length) return;
    const u = l.filter(x => x.alertas.some(a => a.lvl === 2)).length, a = l.filter(x => x.alertas.length && !x.alertas.some(z => z.lvl === 2)).length, r = l.reduce((s, x) => s + x.resY, 0);
    admin.push('• *' + (d.gestores[gid].nome || gid) + '*: ' + u + (u === 1 ? ' urgente, ' : ' urgentes, ') + a + ' em atenção, ' + r + ' leads ontem'); });
  if (urg.length) { admin.push('', '🔴 *Urgentes*'); urg.forEach(x => x.alertas.filter(a => a.lvl === 2).forEach(a => admin.push('• ' + x.nome + ': ' + a.txt))); }
  const tk = tokenAviso_(); if (tk) admin.push('', tk);
  admin.push('', 'Painel: ' + site);
  return { T: d.T, gestores: out, admin: admin.join('\n'), cfg: c, d: d };
}
function alertPreview_() { const m = montarAlertas_(); return { gestores: m.gestores, admin: m.admin }; }
function marcarEnviados_(T, d) {
  const k = 'sent:' + T, ja = JSON.parse(PROPS.getProperty(k) || '[]');
  Object.keys(d.clientes).forEach(cid => d.clientes[cid].alertas.forEach(a => { if (a.lvl === 2 && a.conta) ja.push(a.conta + ':' + a.tipo); }));
  PROPS.setProperty(k, JSON.stringify(ja.filter((x, i) => ja.indexOf(x) === i).slice(-400)));
  Object.keys(PROPS.getProperties()).forEach(x => { if (x.indexOf('sent:') === 0 && x !== k) PROPS.deleteProperty(x); });
}

/** Resumo da manhã: roda todo dia no horário escolhido (e pelo botão "Enviar agora" do painel). */
function alertaDiario() {
  const m = montarAlertas_(), c = m.cfg, rel = [];
  const env = (tipo, para, f) => { try { f(); rel.push({ tipo: tipo, para: para, ok: true }); } catch (e) { rel.push({ tipo: tipo, para: para, ok: false, erro: String(e.message || e) }); } };
  m.gestores.forEach(g => {
    if (c.whats !== false && g.whats) env('WhatsApp', g.gestor, () => evoSend_(g.whats, g.texto));
    if (c.email !== false && g.email) env('E-mail', g.gestor, () => emailSend_(g.email, 'MK6 · Suas contas hoje (' + ddmm_(m.T) + ')', g.texto));
  });
  (c.adminWhats || []).forEach(n => { if (c.whats !== false) env('WhatsApp', 'Administração ' + n, () => evoSend_(n, m.admin)); });
  (c.adminEmails || []).forEach(e => { if (c.email !== false) env('E-mail', 'Administração ' + e, () => emailSend_(e, 'MK6 · Resumo da equipe (' + ddmm_(m.T) + ')', m.admin)); });
  marcarEnviados_(m.T, m.d);
  PROPS.setProperty('cfg:ultimoEnvio', JSON.stringify({ em: Date.now(), rel: rel }));
  return rel;
}
/** A cada hora (8h às 21h): avisa na hora quando uma conta zera, para de rodar ou fica com pagamento pendente. */
function alertaHora() {
  const c = alertCfg_();
  if (c.horario === false || c.whats === false) return;
  const h = Number(Utilities.formatDate(new Date(), TZ_(), 'H'));
  if (h < 8 || h > 21) return;
  const d = alertData_(true), k = 'sent:' + d.T, ja = JSON.parse(PROPS.getProperty(k) || '[]'), novos = [];
  Object.keys(d.clientes).forEach(cid => { const cl = d.clientes[cid];
    cl.alertas.forEach(a => { const chave = a.conta + ':' + a.tipo; if (a.lvl === 2 && ja.indexOf(chave) < 0) { ja.push(chave); novos.push({ cl: cl, a: a }); } }); });
  if (!novos.length) return;
  PROPS.setProperty(k, JSON.stringify(ja.slice(-400)));
  const site = c.siteUrl || SITE_PADRAO, porG = {};
  novos.forEach(n => (porG[n.cl.gestorId || ''] = porG[n.cl.gestorId || ''] || []).push(n));
  const txt = l => '🔴 *MK6 · Atenção agora*\n' + l.map(n => '• *' + n.cl.nome + '*: ' + n.a.txt).join('\n') + '\nPainel: ' + site;
  Object.keys(porG).forEach(gid => { const g = d.gestores[gid]; if (g && g.whatsapp) { try { evoSend_(g.whatsapp, txt(porG[gid])); } catch (e) {} } });
  (c.adminWhats || []).forEach(n => { try { evoSend_(n, txt(novos)); } catch (e) {} });
}

/** Rode uma vez pelo editor (Executar → instalarAlertas): pede as permissões e cria os horários dos alertas. */
function instalarAlertas() {
  const c = alertCfg_();
  ScriptApp.getProjectTriggers().forEach(t => { if (['alertaDiario', 'alertaHora'].indexOf(t.getHandlerFunction()) >= 0) ScriptApp.deleteTrigger(t); });
  if (c.diario !== false) ScriptApp.newTrigger('alertaDiario').timeBased().everyDays(1).atHour(Number(c.hora) || 8).inTimezone(TZ_()).create();
  if (c.horario !== false) ScriptApp.newTrigger('alertaHora').timeBased().everyHours(1).create();
  const r = ScriptApp.getProjectTriggers().map(t => t.getHandlerFunction());
  Logger.log('Alertas instalados: ' + r.join(', '));
  return r;
}
