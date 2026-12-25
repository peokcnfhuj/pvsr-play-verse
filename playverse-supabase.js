/* =====================================================================
   PLAY VERSE — Integração Supabase (Auth + sync + publicação + ADM)
   PVSR PLAY BY PVSR HOLDING TECH

   Uso (antes do <script> principal do index.html):

     <script>
       window.PV_SUPABASE = { url: 'https://SEU-PROJETO.supabase.co',
                              anonKey: 'SUA-ANON-KEY' };
     </script>
     <script src="playverse-supabase.js"></script>

   Sem url/anonKey (ou sem internet), tudo continua funcionando no modo
   local atual (localStorage pvUsers/pvSession/pvState/pvsrRatings):
   cada função devolve { ok:false, ... } em vez de lançar erro.

   A anon key é pública por natureza; quem protege os dados é o RLS do
   schema.sql. NUNCA coloque a service_role key aqui.
   ===================================================================== */
(function (global) {
  'use strict';

  var SDK_URL = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2';
  var CATEGORIES = ['Jogos', 'Aplicativos', 'Livros', 'Música', 'Ferramentas', 'Educação'];
  var APP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,79}$/;
  var DEFAULT_GRADIENT = 'linear-gradient(140deg,#1e3a8a,#7c3aed)';

  var client = null;
  var currentUser = null;   // { id, email, nome } ou null (visitante)
  var adminFlag = false;
  var options = {};
  var initPromise = null;
  var syncTimer = null;
  var syncing = false;
  var syncAgain = null;
  var lastLoginHandledFor = null;

  /* ---------------- config / estado do módulo ---------------- */

  function cfg() {
    var c = global.PV_SUPABASE || {};
    return { url: String(c.url || '').trim(), anonKey: String(c.anonKey || '').trim() };
  }

  function isEnabled() {
    var c = cfg();
    return /^https:\/\/[^/]+\.supabase\.co\/?$/.test(c.url) && c.anonKey.length > 20;
  }

  function status() {
    return { enabled: isEnabled(), user: currentUser, isAdmin: adminFlag };
  }

  function fail(error, extra) {
    var out = { ok: false, error: traduzErro(error) };
    if (extra) for (var k in extra) out[k] = extra[k];
    return out;
  }

  function traduzErro(error) {
    if (!error) return 'Erro desconhecido.';
    var msg = String(error.message || error);
    if (/invalid login credentials/i.test(msg)) return 'E-mail ou senha incorretos.';
    if (/user already registered/i.test(msg)) return 'Este e-mail já tem conta. Entre com sua senha.';
    if (/email not confirmed/i.test(msg)) return 'Confirme seu e-mail pelo link que enviamos e tente entrar de novo.';
    if (/password should be at least/i.test(msg)) return 'A senha precisa ter pelo menos 6 caracteres.';
    if (/rate limit|too many requests/i.test(msg)) return 'Muitas tentativas. Aguarde um minuto e tente de novo.';
    if (/duplicate key|submissions_one_pending/i.test(msg)) return 'Você já enviou este app e ele aguarda aprovação.';
    if (/failed to fetch|network/i.test(msg)) return 'Sem conexão com o servidor. Seus dados locais continuam salvos neste aparelho.';
    return msg;
  }

  /* ---------------- localStorage (mesmas chaves do index atual) ---------------- */

  function lsGet(key, fallback) {
    try {
      var v = global.localStorage && global.localStorage.getItem(key);
      return v ? JSON.parse(v) : fallback;
    } catch (e) { return fallback; }
  }

  function lsSet(key, value) {
    try { if (global.localStorage) global.localStorage.setItem(key, JSON.stringify(value)); } catch (e) {}
  }

  function lsRemove(key) {
    try { if (global.localStorage) global.localStorage.removeItem(key); } catch (e) {}
  }

  function emptyState() {
    return { installed: [], favs: [], hist: [], progress: {}, ratings: {} };
  }

  // Deixa qualquer estado no formato exato do loadState() do index:
  // { installed:[ids], favs:[ids], hist:[{acao,nome,quando}],
  //   progress:{id:0..100}, ratings:{id:1..5} }
  function normalizeState(st) {
    var out = emptyState();
    if (!st || typeof st !== 'object') return out;
    var seen = {};
    (Array.isArray(st.installed) ? st.installed : []).forEach(function (id) {
      if (typeof id === 'string' && APP_ID_RE.test(id) && !seen['i' + id]) {
        seen['i' + id] = 1; out.installed.push(id);
      }
    });
    (Array.isArray(st.favs) ? st.favs : []).forEach(function (id) {
      if (typeof id === 'string' && APP_ID_RE.test(id) && !seen['f' + id]) {
        seen['f' + id] = 1; out.favs.push(id);
      }
    });
    (Array.isArray(st.hist) ? st.hist : []).slice(0, 60).forEach(function (h) {
      if (h && h.acao && h.nome) {
        out.hist.push({
          acao: String(h.acao).slice(0, 120),
          nome: String(h.nome).slice(0, 200),
          quando: String(h.quando || '')
        });
      }
    });
    if (st.progress && typeof st.progress === 'object') {
      Object.keys(st.progress).forEach(function (id) {
        var p = Math.round(Number(st.progress[id]) || 0);
        if (APP_ID_RE.test(id) && p > 0) out.progress[id] = Math.min(100, p);
      });
    }
    if (st.ratings && typeof st.ratings === 'object') {
      Object.keys(st.ratings).forEach(function (id) {
        var s = Math.round(Number(st.ratings[id]) || 0);
        if (APP_ID_RE.test(id) && s >= 1 && s <= 5) out.ratings[id] = s;
      });
    }
    return out;
  }

  // Estado local completo: pvState:<email> (ou visitante) + pvsrRatings,
  // que no index atual vive em chave separada (função ratings()/rate()).
  function collectLocalState(email) {
    var st = normalizeState(lsGet('pvState:' + (email || 'visitante'), emptyState()));
    var r = lsGet('pvsrRatings', {});
    if (r && typeof r === 'object') {
      Object.keys(r).forEach(function (id) { st.ratings[id] = r[id]; });
    }
    return normalizeState(st);
  }

  function writeLocalState(email, st) {
    var n = normalizeState(st);
    lsSet('pvState:' + email, n);
    lsSet('pvsrRatings', n.ratings);
    return n;
  }

  // Espelha a sessão no formato que o index já usa (pvSession {email,nome}),
  // para renderMine()/openAccount() funcionarem sem mudança.
  function mirrorLocalSession(user) {
    if (user) lsSet('pvSession', { email: user.email, nome: user.nome || user.email });
    else lsRemove('pvSession');
  }

  // União local + servidor: nada se perde na migração.
  // Progresso fica o maior; avaliação fica a deste aparelho (mais recente).
  function mergeStates(local, remote) {
    var a = normalizeState(local), b = normalizeState(remote), out = emptyState();
    out.installed = a.installed.concat(b.installed.filter(function (id) {
      return a.installed.indexOf(id) < 0;
    }));
    out.favs = a.favs.concat(b.favs.filter(function (id) {
      return a.favs.indexOf(id) < 0;
    }));
    var keys = {};
    a.hist.concat(b.hist).forEach(function (h) {
      var k = histKey(h);
      if (!keys[k] && out.hist.length < 60) { keys[k] = 1; out.hist.push(h); }
    });
    [b.progress, a.progress].forEach(function (p) {
      Object.keys(p).forEach(function (id) {
        out.progress[id] = Math.max(out.progress[id] || 0, p[id]);
      });
    });
    out.ratings = {};
    [b.ratings, a.ratings].forEach(function (r) {
      Object.keys(r).forEach(function (id) { out.ratings[id] = r[id]; });
    });
    return normalizeState(out);
  }

  function histKey(h) {
    return (h.acao + '|' + String(h.nome).slice(0, 100) + '|' + h.quando).slice(0, 200);
  }

  // '25/12/2026, 14:27:33' (toLocaleString pt-BR do logHist) -> ISO.
  // Sem data legível, usa agora menos o índice, só para manter a ordem.
  function histWhen(h, index) {
    var m = /^(\d{2})\/(\d{2})\/(\d{4})[ ,]+(\d{2}):(\d{2})(?::(\d{2}))?/.exec(h.quando || '');
    if (m) {
      var d = new Date(+m[3], +m[2] - 1, +m[1], +m[4], +m[5], +(m[6] || 0));
      if (!isNaN(d)) return d.toISOString();
    }
    return new Date(Date.now() - index * 60000).toISOString();
  }

  function quandoTxt(iso) {
    var d = new Date(iso);
    return isNaN(d) ? '' : d.toLocaleString('pt-BR');
  }

  /* ---------------- SDK / inicialização ---------------- */

  function loadSdk() {
    if (global.supabase && global.supabase.createClient) return Promise.resolve();
    if (typeof document === 'undefined') return Promise.reject(new Error('sem navegador'));
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      var timer = setTimeout(function () { reject(new Error('tempo esgotado ao carregar o Supabase')); }, 15000);
      s.src = SDK_URL;
      s.onload = function () { clearTimeout(timer); resolve(); };
      s.onerror = function () { clearTimeout(timer); reject(new Error('falha ao carregar o Supabase')); };
      document.head.appendChild(s);
    });
  }

  function userFromSession(session) {
    if (!session || !session.user) return null;
    var u = session.user;
    var meta = u.user_metadata || {};
    return {
      id: u.id,
      email: String(u.email || '').toLowerCase(),
      nome: meta.nome || meta.display_name || String(u.email || '').split('@')[0]
    };
  }

  function refreshAdmin() {
    if (!client || !currentUser) { adminFlag = false; return Promise.resolve(false); }
    return client.from('user_roles').select('role')
      .eq('user_id', currentUser.id).eq('role', 'admin').maybeSingle()
      .then(function (res) {
        adminFlag = !res.error && !!res.data;
        return adminFlag;
      })
      .catch(function () { adminFlag = false; return false; });
  }

  function notifyAuth() {
    if (typeof options.onAuth === 'function') {
      try { options.onAuth(currentUser, adminFlag); } catch (e) {}
    }
  }

  function afterLogin() {
    if (!currentUser) return Promise.resolve();
    if (lastLoginHandledFor === currentUser.id) { notifyAuth(); return Promise.resolve(); }
    lastLoginHandledFor = currentUser.id;
    return refreshAdmin()
      .then(function () { return migrateLocalToAccount(); })
      .then(function (res) {
        if (res.ok && typeof options.onState === 'function') {
          try { options.onState(res.state); } catch (e) {}
        }
        notifyAuth();
      })
      .catch(function () { notifyAuth(); });
  }

  // opts: { onAuth(user, isAdmin), onState(state), onCatalog(apps),
  //         autoMigrate: true }
  // Sem config: devolve { ok:false, enabled:false } e o site segue local.
  function init(opts) {
    options = opts || {};
    if (!isEnabled()) return Promise.resolve({ ok: false, enabled: false, reason: 'sem-config' });
    if (initPromise) return initPromise;

    initPromise = loadSdk().then(function () {
      var c = cfg();
      client = global.supabase.createClient(c.url.replace(/\/$/, ''), c.anonKey, {
        auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
      });

      client.auth.onAuthStateChange(function (event, session) {
        var user = userFromSession(session);
        if (event === 'SIGNED_OUT' || !user) {
          currentUser = null; adminFlag = false; lastLoginHandledFor = null;
          mirrorLocalSession(null);
          notifyAuth();
          return;
        }
        currentUser = user;
        mirrorLocalSession(user);
        if (event === 'SIGNED_IN' || event === 'INITIAL_SESSION') afterLogin();
      });

      return client.auth.getSession().then(function (res) {
        currentUser = userFromSession(res.data && res.data.session);
        if (currentUser) mirrorLocalSession(currentUser);
        return refreshAdmin();
      }).then(function () {
        return fetchApprovedSubmissions();
      }).then(function (res) {
        if (res.ok && typeof options.onCatalog === 'function') {
          try { options.onCatalog(res.apps); } catch (e) {}
        }
        if (currentUser) return afterLogin();
        notifyAuth();
      }).then(function () {
        return { ok: true, enabled: true, user: currentUser, isAdmin: adminFlag };
      });
    }).catch(function (e) {
      initPromise = null;
      return fail(e, { enabled: true });
    });

    return initPromise;
  }

  /* ---------------- Auth (e-mail/senha) ---------------- */

  function redirectUrl() {
    try { return global.location.origin + global.location.pathname; }
    catch (e) { return undefined; }
  }

  function signUp(email, password, nome) {
    if (!client) return Promise.resolve(fail('Backend não ligado.'));
    return client.auth.signUp({
      email: String(email || '').trim().toLowerCase(),
      password: String(password || ''),
      options: { data: { nome: String(nome || '').trim() }, emailRedirectTo: redirectUrl() }
    }).then(function (res) {
      if (res.error) return fail(res.error);
      var user = userFromSession(res.data.session);
      if (user) { currentUser = user; mirrorLocalSession(user); }
      return {
        ok: true,
        user: user,
        // true = confirmação por e-mail ligada no Supabase: a pessoa
        // precisa clicar no link antes de conseguir entrar.
        needsConfirmation: !res.data.session
      };
    }).catch(function (e) { return fail(e); });
  }

  function signIn(email, password) {
    if (!client) return Promise.resolve(fail('Backend não ligado.'));
    return client.auth.signInWithPassword({
      email: String(email || '').trim().toLowerCase(),
      password: String(password || '')
    }).then(function (res) {
      if (res.error) return fail(res.error);
      currentUser = userFromSession(res.data.session);
      mirrorLocalSession(currentUser);
      return afterLogin().then(function () {
        return { ok: true, user: currentUser, isAdmin: adminFlag };
      });
    }).catch(function (e) { return fail(e); });
  }

  function signOut() {
    mirrorLocalSession(null);
    currentUser = null; adminFlag = false; lastLoginHandledFor = null;
    if (!client) return Promise.resolve({ ok: true });
    return client.auth.signOut()
      .then(function () { notifyAuth(); return { ok: true }; })
      .catch(function () { notifyAuth(); return { ok: true }; });
  }

  function resetPassword(email) {
    if (!client) return Promise.resolve(fail('Backend não ligado.'));
    return client.auth.resetPasswordForEmail(
      String(email || '').trim().toLowerCase(),
      { redirectTo: redirectUrl() }
    ).then(function (res) {
      return res.error ? fail(res.error) : { ok: true };
    }).catch(function (e) { return fail(e); });
  }

  /* ---------------- Sync do estado (instalados/favs/progresso/
                      histórico/avaliações) ---------------- */

  function pullState() {
    if (!client || !currentUser) return Promise.resolve(fail('Sem login.', { state: emptyState() }));
    var uid = currentUser.id;
    function q(table, cols) {
      return client.from(table).select(cols).eq('user_id', uid);
    }
    return Promise.all([
      q('installed_apps', 'app_id'),
      q('favorites', 'app_id'),
      q('progress', 'app_id,percent'),
      q('ratings', 'app_id,stars'),
      client.from('history').select('action,app_name,created_at')
        .eq('user_id', uid).order('created_at', { ascending: false }).limit(60)
    ]).then(function (rs) {
      for (var i = 0; i < rs.length; i++) {
        if (rs[i].error) return fail(rs[i].error, { state: emptyState() });
      }
      var st = emptyState();
      st.installed = rs[0].data.map(function (r) { return r.app_id; });
      st.favs = rs[1].data.map(function (r) { return r.app_id; });
      rs[2].data.forEach(function (r) { st.progress[r.app_id] = r.percent; });
      rs[3].data.forEach(function (r) { st.ratings[r.app_id] = r.stars; });
      st.hist = rs[4].data.map(function (r) {
        return { acao: r.action, nome: r.app_name, quando: quandoTxt(r.created_at) };
      });
      return { ok: true, state: normalizeState(st) };
    }).catch(function (e) { return fail(e, { state: emptyState() }); });
  }

  // Espelha o estado local no servidor (upsert do que existe, delete do
  // que saiu). É o que faz remover instalado/favorito e limpar histórico
  // valerem em todos os aparelhos.
  function pushState(state) {
    if (!client || !currentUser) return Promise.resolve(fail('Sem login.'));
    var uid = currentUser.id;
    var st = normalizeState(state);

    function syncIds(table, ids) {
      return client.from(table).select('app_id').eq('user_id', uid).then(function (res) {
        if (res.error) throw res.error;
        var have = res.data.map(function (r) { return r.app_id; });
        var remove = have.filter(function (id) { return ids.indexOf(id) < 0; });
        var steps = [];
        if (remove.length) {
          steps.push(client.from(table).delete().eq('user_id', uid).in('app_id', remove));
        }
        if (ids.length) {
          steps.push(client.from(table).upsert(
            ids.map(function (id) { return { user_id: uid, app_id: id }; }),
            { onConflict: 'user_id,app_id', ignoreDuplicates: true }
          ));
        }
        return Promise.all(steps);
      });
    }

    function syncMap(table, map, col) {
      var ids = Object.keys(map);
      return client.from(table).select('app_id').eq('user_id', uid).then(function (res) {
        if (res.error) throw res.error;
        var have = res.data.map(function (r) { return r.app_id; });
        var remove = have.filter(function (id) { return ids.indexOf(id) < 0; });
        var steps = [];
        if (remove.length) {
          steps.push(client.from(table).delete().eq('user_id', uid).in('app_id', remove));
        }
        if (ids.length) {
          steps.push(client.from(table).upsert(
            ids.map(function (id) {
              var row = { user_id: uid, app_id: id };
              row[col] = map[id];
              return row;
            }),
            { onConflict: 'user_id,app_id' }
          ));
        }
        return Promise.all(steps);
      });
    }

    function syncHistory() {
      var wanted = {};
      var rows = st.hist.map(function (h, i) {
        var k = histKey(h);
        wanted[k] = 1;
        return {
          user_id: uid, action: h.acao, app_name: h.nome,
          client_key: k, created_at: histWhen(h, i)
        };
      });
      return client.from('history').select('client_key').eq('user_id', uid).then(function (res) {
        if (res.error) throw res.error;
        var remove = res.data.map(function (r) { return r.client_key; })
          .filter(function (k) { return !wanted[k]; });
        var steps = [];
        if (remove.length) {
          steps.push(client.from('history').delete().eq('user_id', uid).in('client_key', remove));
        }
        if (rows.length) {
          steps.push(client.from('history').upsert(rows, {
            onConflict: 'user_id,client_key', ignoreDuplicates: true
          }));
        }
        return Promise.all(steps);
      });
    }

    function check(results) {
      (results || []).forEach(function (r) { if (r && r.error) throw r.error; });
    }

    return syncIds('installed_apps', st.installed).then(check)
      .then(function () { return syncIds('favorites', st.favs); }).then(check)
      .then(function () { return syncMap('progress', st.progress, 'percent'); }).then(check)
      .then(function () { return syncMap('ratings', st.ratings, 'stars'); }).then(check)
      .then(syncHistory).then(check)
      .then(function () { return { ok: true }; })
      .catch(function (e) { return fail(e); });
  }

  // Chamar de dentro do saveState() do index (e do rate()): agenda o sync
  // sem travar a tela. Visitante/sem backend: não faz nada.
  function queueSync(state) {
    if (!client || !currentUser) return false;
    var snapshot = normalizeState(state);
    // Avaliações vivem em pvsrRatings no index atual; garante que vão junto.
    var local = collectLocalState(currentUser.email);
    Object.keys(local.ratings).forEach(function (id) {
      if (!(id in snapshot.ratings)) snapshot.ratings[id] = local.ratings[id];
    });
    if (syncing) { syncAgain = snapshot; return true; }
    clearTimeout(syncTimer);
    syncTimer = setTimeout(function () {
      syncing = true;
      pushState(snapshot).then(function () {
        syncing = false;
        if (syncAgain) { var next = syncAgain; syncAgain = null; queueSync(next); }
      });
    }, 700);
    return true;
  }

  // Ao logar: junta o que estava neste aparelho (visitante + conta local
  // do mesmo e-mail) com o que já está na conta, grava de volta no
  // localStorage e sobe o resultado. Visitante é limpo depois de subir,
  // para a próxima conta neste aparelho não herdar os dados.
  function migrateLocalToAccount() {
    if (!client || !currentUser) return Promise.resolve(fail('Sem login.'));
    var email = currentUser.email;
    var local = mergeStates(
      collectLocalState('visitante'),
      collectLocalState(email)
    );
    return pullState().then(function (res) {
      if (!res.ok) return res;
      var merged = mergeStates(local, res.state);
      writeLocalState(email, merged);
      return pushState(merged).then(function (push) {
        if (push.ok) lsRemove('pvState:visitante');
        return { ok: push.ok, error: push.error, state: merged };
      });
    }).catch(function (e) { return fail(e); });
  }

  /* ---------------- Catálogo da comunidade / publicação / ADM ---------------- */

  // Linha de submissions -> formato do CATALOG do index
  // { id, n, sub, c, i, g, d, u, dev, price, cover }
  function mapSubmission(row) {
    return {
      id: 'pub-' + row.id,
      submissionId: row.id,
      n: row.name,
      sub: row.category,
      c: row.category,
      i: row.icon || '🎮',
      g: DEFAULT_GRADIENT,
      d: row.description,
      u: row.url,
      dev: row.dev_name,
      price: row.price || 'Grátis',
      cover: row.cover_url || '',
      status: row.status,
      contactEmail: row.contact_email || '',
      reviewNote: row.review_note || '',
      createdAt: row.created_at
    };
  }

  function fetchApprovedSubmissions() {
    if (!client) return Promise.resolve(fail('Backend não ligado.', { apps: [] }));
    return client.from('submissions')
      .select('id,dev_name,name,category,price,icon,description,url,cover_url,status,created_at')
      .eq('status', 'approved')
      .order('created_at', { ascending: false })
      .then(function (res) {
        if (res.error) return fail(res.error, { apps: [] });
        return { ok: true, apps: res.data.map(mapSubmission) };
      })
      .catch(function (e) { return fail(e, { apps: [] }); });
  }

  // CATALOG fixo + aprovados locais (pvsrApproved) + aprovados do servidor,
  // sem duplicar por id nem por nome+link.
  function mergeCatalog(catalog, remoteApps, localApproved) {
    var out = [], ids = {}, links = {};
    [].concat(catalog || [], localApproved || [], remoteApps || []).forEach(function (a) {
      if (!a || !a.id || ids[a.id]) return;
      var linkKey = String(a.n || '').trim().toLowerCase() + '|' + String(a.u || '').trim().toLowerCase();
      if (a.u && links[linkKey]) return;
      ids[a.id] = 1;
      if (a.u) links[linkKey] = 1;
      out.push(a);
    });
    return out;
  }

  // form: { dev, email, name, cat, price, icon, desc, url, coverData|coverUrl }
  // (nomes dos campos do pubForm: pDev, pEmail, pName, pCat, pPrice,
  //  pIcon, pDesc, pUrl, pCover/coverData)
  function submitApp(form) {
    if (!client) return Promise.resolve(fail('Backend não ligado.'));
    if (!currentUser) {
      return Promise.resolve(fail('Entre na sua conta para publicar. Assim o envio fica ligado a você e dá para acompanhar a aprovação.'));
    }
    form = form || {};
    var url = String(form.url || '').trim();
    if (!/^https:\/\/\S+$/.test(url)) {
      return Promise.resolve(fail('O link do app precisa começar com https://'));
    }
    if (CATEGORIES.indexOf(form.cat) < 0) {
      return Promise.resolve(fail('Categoria inválida.'));
    }

    var warning = '';
    var coverUrl = null;
    if (form.coverUrl && /^https:\/\/\S+$/.test(String(form.coverUrl).trim())) {
      coverUrl = String(form.coverUrl).trim();
    } else if (form.coverData) {
      // Capa escolhida no aparelho vira data:URL gigante no index atual.
      // Não sobe para o banco: o envio vai sem capa (ícone/emoji aparece).
      // Capa de verdade pede Supabase Storage — passo seguinte, opcional.
      warning = 'A capa escolhida neste aparelho não foi enviada (precisa de um link https). O app foi enviado com o ícone.';
    }

    return client.rpc('submit_app', {
      p_dev_name: String(form.dev || '').trim(),
      p_contact_email: String(form.email || currentUser.email).trim().toLowerCase(),
      p_name: String(form.name || '').trim(),
      p_category: form.cat,
      p_price: form.price === 'Pago' ? 'Pago' : 'Grátis',
      p_icon: String(form.icon || '🎮').trim() || '🎮',
      p_description: String(form.desc || '').trim(),
      p_url: url,
      p_cover_url: coverUrl
    }).then(function (res) {
      if (res.error) return fail(res.error);
      return { ok: true, id: res.data, warning: warning };
    }).catch(function (e) { return fail(e); });
  }

  function fetchMySubmissions() {
    if (!client || !currentUser) return Promise.resolve(fail('Sem login.', { items: [] }));
    return client.rpc('my_submissions').then(function (res) {
      if (res.error) return fail(res.error, { items: [] });
      return { ok: true, items: res.data.map(mapSubmission) };
    }).catch(function (e) { return fail(e, { items: [] }); });
  }

  function fetchPendingForAdmin() {
    if (!client || !currentUser) return Promise.resolve(fail('Sem login.', { items: [] }));
    if (!adminFlag) return Promise.resolve(fail('Só o ADM vê a fila de aprovação.', { items: [] }));
    return client.rpc('admin_pending_submissions').then(function (res) {
      if (res.error) return fail(res.error, { items: [] });
      return { ok: true, items: res.data.map(mapSubmission) };
    }).catch(function (e) { return fail(e, { items: [] }); });
  }

  // decision: 'approved' | 'rejected'. O RLS + trigger do schema garantem
  // que só o ADM consegue, mesmo chamando a API direto.
  function reviewSubmission(submissionId, decision, note) {
    if (!client || !currentUser) return Promise.resolve(fail('Sem login.'));
    if (decision !== 'approved' && decision !== 'rejected') {
      return Promise.resolve(fail('Decisão inválida.'));
    }
    return client.from('submissions')
      .update({ status: decision, review_note: note ? String(note).slice(0, 1000) : null })
      .eq('id', submissionId)
      .select('id,status')
      .single()
      .then(function (res) {
        if (res.error) return fail(res.error);
        return fetchApprovedSubmissions().then(function (cat) {
          if (cat.ok && typeof options.onCatalog === 'function') {
            try { options.onCatalog(cat.apps); } catch (e) {}
          }
          return { ok: true, id: res.data.id, status: res.data.status };
        });
      })
      .catch(function (e) { return fail(e); });
  }

  // Média pública por app: { appId: { avg: 4.5, total: 12 } }
  function ratingSummary() {
    if (!client) return Promise.resolve(fail('Backend não ligado.', { summary: {} }));
    return client.rpc('rating_summary').then(function (res) {
      if (res.error) return fail(res.error, { summary: {} });
      var summary = {};
      res.data.forEach(function (r) {
        summary[r.app_id] = { avg: Number(r.avg_stars), total: Number(r.total) };
      });
      return { ok: true, summary: summary };
    }).catch(function (e) { return fail(e, { summary: {} }); });
  }

  global.PVBackend = {
    init: init,
    isEnabled: isEnabled,
    status: status,
    signUp: signUp,
    signIn: signIn,
    signOut: signOut,
    resetPassword: resetPassword,
    pullState: pullState,
    pushState: pushState,
    queueSync: queueSync,
    migrateLocalToAccount: migrateLocalToAccount,
    collectLocalState: collectLocalState,
    mergeStates: mergeStates,
    mergeCatalog: mergeCatalog,
    fetchApprovedSubmissions: fetchApprovedSubmissions,
    submitApp: submitApp,
    fetchMySubmissions: fetchMySubmissions,
    fetchPendingForAdmin: fetchPendingForAdmin,
    reviewSubmission: reviewSubmission,
    ratingSummary: ratingSummary
  };
})(typeof window !== 'undefined' ? window : globalThis);
