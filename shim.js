// Connects the page to Supabase by providing the small `window.claude` interface the page
// was written against (user / db / sample), so the page itself needed only small changes.
//   user   -> Supabase auth: applicants sign in anonymously, the company with email+password
//   db     -> tables jobs / apps / evals / decisions, kept in sync by polling
//   sample -> the "ai" edge function, which holds the Claude API key
// Open the page with ?mock=1 to try everything locally with fake data and a fake AI.
(function () {
  const cfg = window.HIRING_CONFIG || {};
  const MOCK = new URLSearchParams(location.search).has('mock');
  const isCompany = () => location.hash === '#company';
  if (!MOCK && !(cfg.supabaseUrl && cfg.supabaseAnonKey)) return; // no backend: page runs as a demo

  const TABLES = new Set(['jobs', 'apps', 'evals', 'decisions', 'bookings']);
  const split = path => {
    const i = String(path).indexOf('/');
    const col = String(path).slice(0, i), id = String(path).slice(i + 1);
    if (!TABLES.has(col) || !id) throw new Error('bad path ' + path);
    return [col, id];
  };
  const err = (code, msg) => Object.assign(new Error(msg || code), { code });

  /* ---------- backends: each gives auth + rows + ai ---------- */
  function supabaseBackend() {
    const sbP = import('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm')
      .then(m => m.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey));
    const must = ({ data, error }) => { if (error) throw error; return data; };
    return {
      async session() { const sb = await sbP; return (await sb.auth.getSession()).data.session; },
      async signInAnon() {
        const sb = await sbP;
        const captchaToken = cfg.turnstileSiteKey ? await turnstile(cfg.turnstileSiteKey) : undefined;
        return must(await sb.auth.signInAnonymously(captchaToken ? { options: { captchaToken } } : undefined)).session;
      },
      async login(email, password) {
        const sb = await sbP;
        // With bot protection on, the server wants a check token for password sign-ins too.
        const captchaToken = cfg.turnstileSiteKey ? await turnstile(cfg.turnstileSiteKey) : undefined;
        must(await sb.auth.signInWithPassword({ email, password, options: captchaToken ? { captchaToken } : undefined }));
      },
      async logout() { const sb = await sbP; await sb.auth.signOut(); },
      async isAdmin() { const sb = await sbP; return must(await sb.rpc('is_admin')) === true; },
      async get(col, id) { const sb = await sbP; return must(await sb.from(col).select('data').eq('id', id).maybeSingle())?.data ?? null; },
      async set(col, id, data) {
        const sb = await sbP;
        // apps are insert-only for applicants; the rest are saved by the company and may be overwritten
        if (col === 'apps') {
          const [job_id, user_id] = id.split(':');
          must(await sb.from(col).insert({ id, job_id, user_id, data }));
        } else if (col === 'bookings') {
          const [job_id, user_id] = id.split(':');
          must(await sb.from(col).upsert({ id, job_id, user_id, data }));
        } else must(await sb.from(col).upsert({ id, data }));
      },
      async del(col, id) { const sb = await sbP; must(await sb.from(col).delete().eq('id', id)); },
      async slotCounts(job) { const sb = await sbP; return Object.fromEntries(must(await sb.rpc('slot_counts', { p_job: job })).map(r => [r.t, +r.n])); },
      async stamps(col) { const sb = await sbP; return must(await sb.from(col).select('id,updated_at')).map(r => [r.id, r.updated_at]); },
      async rows(col, ids) {
        const sb = await sbP; const out = [];
        for (let i = 0; i < ids.length; i += 50) out.push(...must(await sb.from(col).select('id,data,updated_at').in('id', ids.slice(i, i + 50))));
        return out;
      },
      async ai(payload) {
        const sb = await sbP;
        const { data, error } = await sb.functions.invoke('ai', { body: payload });
        if (!error) return data;
        let code = 'ai_error';
        try { code = (await error.context.json()).code || code; } catch {}
        throw err(code === 'quota' ? 'rate_limited' : code);
      },
    };
  }

  function mockBackend() {
    const K = 'hiring-mock:';
    const load = () => ({ jobs: {}, apps: {}, evals: {}, decisions: {}, bookings: {}, ...JSON.parse(localStorage.getItem(K + 'db') || '{}') });
    const save = d => localStorage.setItem(K + 'db', JSON.stringify(d));
    const me = () => localStorage.getItem(K + 'user');
    const fakeScore = s => 55 + ([...s].reduce((a, c) => a + c.charCodeAt(0), 0) % 40);
    return {
      async session() { return me() ? { user: { id: me() } } : null; },
      async signInAnon() { localStorage.setItem(K + 'user', crypto.randomUUID()); localStorage.removeItem(K + 'admin'); return this.session(); },
      async login(email, password) { if (password !== 'test1234') throw err('bad_login'); localStorage.setItem(K + 'user', 'admin-' + email); localStorage.setItem(K + 'admin', '1'); },
      async logout() { localStorage.removeItem(K + 'user'); localStorage.removeItem(K + 'admin'); },
      async isAdmin() { return localStorage.getItem(K + 'admin') === '1'; },
      async get(col, id) { return load()[col][id]?.data ?? null; },
      async set(col, id, data) {
        const d = load();
        if (col === 'apps') {
          // the same rebuilding the database does (see apps_prepare in the migration)
          if (d.apps[id]) throw err('exists');
          const j = d.jobs[id.split(':')[0]]?.data;
          if (!j) throw err('no_job');
          if (j.open === false) throw err('closed');
          const keep = ['name', 'phone', 'exp', 'cv', 'ko', 'tx', 'integ', 'src'];
          data = Object.fromEntries(keep.filter(k => k in data).map(k => [k, data[k]]));
          Object.assign(data, { v: 5, jobId: id.split(':')[0], job: j.title, at: Date.now(),
            snap: { title: j.title, desc: j.desc, min: j.min, req: j.req, ko: j.ko, qs: j.qs, crit: j.crit } });
        }
        if (col === 'bookings') {
          const s = d.decisions[id]?.data?.s;
          if (s !== 'short' && s !== 'hire') throw err('not_invited');
          const j = d.jobs[id.split(':')[0]]?.data, slot = (j?.slots || []).find(x => x.t === data.t);
          if (!slot) throw err('no_slot');
          const n = Object.entries(d.bookings).filter(([k, b]) => k !== id && k.split(':')[0] === id.split(':')[0] && b.data.t === data.t).length;
          if (n >= slot.cap) throw err('slot_full');
          data = { t: data.t, at: Date.now() };
        }
        if (col === 'jobs' && !/^[a-z0-9]{6,24}$/.test(id)) throw err('bad_id');
        d[col][id] = { data, updated_at: new Date().toISOString() + Math.random() }; save(d);
      },
      async del(col, id) {
        const d = load(); delete d[col][id];
        if (col === 'apps') for (const c of ['evals', 'decisions', 'bookings']) delete d[c][id];
        save(d);
      },
      async slotCounts(job) {
        const out = {};
        for (const [k, b] of Object.entries(load().bookings)) if (k.split(':')[0] === job) out[b.data.t] = (out[b.data.t] || 0) + 1;
        return out;
      },
      async stamps(col) { return Object.entries(load()[col]).map(([id, r]) => [id, r.updated_at]); },
      async rows(col, ids) { const d = load()[col]; return ids.filter(i => d[i]).map(id => ({ id, ...d[id] })); },
      async ai({ input, tier, images, template }) {
        await new Promise(r => setTimeout(r, 400));
        if (template === 'follow') return { text: 'ممكن تديني مثال محدد حصل معاك الأسبوع ده؟' };
        if (template === 'feedback') return { text: 'إجاباتك فيها أرقام واضحة، ودي حاجة قوية.\nحاول تختصر أكتر.\nاذكر نتيجة كل موقف في الآخر.' };
        if (localStorage.getItem(K + 'admin') !== '1') throw err('not_granted');
        if (/أعد JSON فقط: \{"cv"/.test(input)) {
          const s = fakeScore(input);
          return { text: JSON.stringify({ cv: s - 5, iv: s, criteria: [{ name: 'التواصل', score: 4, reason: 'تقييم تجريبي', evidence: 'اقتباس تجريبي' }],
            strengths: ['أمثلة محددة بأرقام'], weaknesses: ['تقييم تجريبي من غير AI حقيقي'], flags: [], summary: 'ده تقييم تجريبي بيانات وهمية.', rec: 'محتمل' }) };
        }
        if (/أعد JSON فقط: \{"title"/.test(input)) return { text: '{"title":"وظيفة تجريبية","desc":"وصف تجريبي","min":1,"req":["متطلب 1"],"ko":["عندك لابتوب؟"],"qs":["سؤال 1","سؤال 2","مهمة عملية: اكتب رد"],"crit":["معيار 1"]}' };
        return { text: 'إجاباتك فيها أرقام واضحة، ودي حاجة قوية.\nحاول تختصر أكتر.\nاذكر نتيجة كل موقف في الآخر.' };
      },
    };
  }

  const be = MOCK ? mockBackend() : supabaseBackend();

  /* ---------- session ---------- */
  const ready = (async () => {
    let s = await be.session().catch(() => null);
    // Applicants get an anonymous account the first time they open the form.
    if (!s && !isCompany()) s = await be.signInAnon().catch(e => { console.error(e); return null; });
    const admin = s ? await be.isAdmin().catch(() => false) : false;
    return { uid: s?.user?.id || null, admin };
  })();

  /* ---------- live sync by polling ---------- */
  const pokes = {};
  function watch(col, onChange, everyMs) {
    const cache = new Map();
    let stopped = false, first = true, running = false, timer = null;
    (pokes[col] || (pokes[col] = [])).push(() => { if (!running) { clearTimeout(timer); tick(); } });
    async function tick() {
      if (stopped) return;
      running = true;
      try {
        const stamps = await be.stamps(col);
        const seen = new Set(stamps.map(s => s[0]));
        let changed = first;
        for (const id of [...cache.keys()]) if (!seen.has(id)) { cache.delete(id); changed = true; }
        const stale = stamps.filter(([id, ts]) => cache.get(id)?.ts !== ts).map(s => s[0]);
        if (stale.length) {
          for (const r of await be.rows(col, stale)) cache.set(r.id, { ts: r.updated_at, data: r.data });
          changed = true;
        }
        if (changed) { first = false; onChange(cache); }
      } catch (e) { console.warn('sync', col, e); }
      running = false;
      timer = setTimeout(tick, document.hidden ? everyMs * 3 : everyMs);
    }
    tick();
    return () => { stopped = true; };
  }
  const snap = (id, data) => ({ id, exists: data != null, data: () => data, ref: { id } });

  const db = {
    doc(path) {
      const [col, id] = split(path);
      return {
        async get() { return snap(id, await be.get(col, id)); },
        async set(data) { await be.set(col, id, JSON.parse(JSON.stringify(data))); poke(col); },
        async delete() { await be.del(col, id); poke(col); },
        onSnapshot(cb) {
          return watch(col, cache => cb(snap(id, cache.get(id)?.data ?? null)), col === 'jobs' ? 30000 : 5000);
        },
      };
    },
    collection(col) {
      split(col + '/x');
      return {
        onSnapshot(cb) {
          const every = col === 'jobs' && !isCompany() ? 30000 : 4000;
          return watch(col, cache => cb({ docs: [...cache].map(([id, r]) => snap(id, r.data)) }), every);
        },
      };
    },
  };
  // After our own write, refresh now instead of waiting for the next poll.
  function poke(col) { (pokes[col] || []).forEach(f => f()); }

  /* ---------- AI ---------- */
  const toB64 = blob => new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => { const s = String(fr.result); res({ media_type: blob.type || 'image/jpeg', data: s.slice(s.indexOf(',') + 1) }); };
    fr.onerror = rej; fr.readAsDataURL(blob);
  });
  // sample(prompt, {modelTier, images}) for the company; sample(null, {template, vars}) for applicants.
  async function sample(input, opts = {}) {
    const images = opts.images ? await Promise.all(opts.images.map(toB64)) : undefined;
    const out = await be.ai(opts.template ? { template: opts.template, vars: opts.vars }
      : { input, tier: opts.modelTier === 'quick' ? 'quick' : 'default', images });
    const text = out?.text || '';
    if (opts.onText) try { opts.onText({ text }); } catch {}
    return { text };
  }
  sample.limits = async () => ({ images: (await ready).admin });

  db.slotCounts = job => be.slotCounts(job).catch(() => ({}));

  /* ---------- optional bot check (Cloudflare Turnstile) before an anonymous sign-in ---------- */
  function turnstile(sitekey) {
    return new Promise((res, rej) => {
      const run = () => {
        const box = document.createElement('div');
        box.style.cssText = 'position:fixed;bottom:12px;left:50%;transform:translateX(-50%);z-index:50;text-align:center';
        // Shown only if Cloudflare asks the visitor to tick the box (most visitors pass silently).
        const hint = document.createElement('div');
        hint.textContent = 'دوسة واحدة على المربع عشان نتأكد إنك مش روبوت';
        hint.style.cssText = 'display:none;margin-bottom:6px;padding:6px 10px;border-radius:8px;background:#0b1730;color:#fff;font-size:14px';
        const slot = document.createElement('div');
        box.append(hint, slot);
        document.body.append(box);
        window.turnstile.render(slot, {
          sitekey,
          callback: t => { box.remove(); res(t); },
          'error-callback': () => { box.remove(); rej(err('captcha')); },
          'before-interactive-callback': () => { hint.style.display = 'block'; },
        });
      };
      if (window.turnstile) return run();
      const s = document.createElement('script');
      s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      s.onload = run; s.onerror = () => rej(err('captcha'));
      document.head.append(s);
    });
  }

  /* ---------- what the page uses ---------- */
  window.claude = {
    async use(name) {
      const st = await ready;
      if (name === 'user') {
        if (!st.uid) throw err('no_user');
        return { id: async () => st.uid, canEdit: async () => st.admin };
      }
      if (name === 'db') return db;
      if (name === 'sample') { if (!st.uid) throw err('no_user'); return sample; }
      throw err('unknown');
    },
  };
  // Company sign-in, used by the form on the dashboard.
  window.hiringAuth = {
    ready,
    mock: MOCK,
    async login(email, password) { await be.login(email, password); location.reload(); },
    async logout() { await be.logout(); location.reload(); },
  };
})();
