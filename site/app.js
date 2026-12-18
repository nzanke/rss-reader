/* RSSリーダー（nzanke/rss-reader）
 * 記事：items.json（GitHub Actions が30分ごとに作る）。設定：config.json（main の枝）。
 * 既読・あとで読む：state の枝の state.json に GitHub API で書く（トークンがあるとき）。ないときはこのブラウザだけに保存。 */
'use strict';
const OWNER = 'nzanke', REPO = 'rss-reader', API = `https://api.github.com/repos/${OWNER}/${REPO}`;
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const nz = s => String(s || '').normalize('NFKC').toLowerCase();
const now = () => Math.floor(Date.now() / 1000);
const LS = {
  get(k, d) { try { const v = localStorage.getItem('rr_' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('rr_' + k, JSON.stringify(v)); } catch {} },
};

let token = LS.get('token', '');
let cfg = null, cfgSha = null, items = [], status = {}, updated = 0, catalog = null;
let S = LS.get('state', { read: {}, later: {} }); S.hide ||= {};
let stateSha = null, dirty = false, saveTimer = null;
let view = { tab: location.hash.slice(1) || '', chip: 'new', limit: 120, showHidden: false };
let unreadOnly = LS.get('unreadOnly', false);
let sel = -1;

/* ---------- GitHub API ---------- */
async function gh(path, opt = {}) {
  return fetch(API + path, { cache: 'no-store', ...opt, headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', ...(opt.headers || {}) } });
}
const b64dec = b => new TextDecoder().decode(Uint8Array.from(atob(b.replace(/\s/g, '')), c => c.charCodeAt(0)));
function b64enc(s) { const u = new TextEncoder().encode(s); let r = ''; for (let i = 0; i < u.length; i += 0x8000) r += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(r); }
async function getFile(path, ref) {
  const r = await gh(`/contents/${path}?ref=${ref}&_=${Date.now()}`);
  if (r.status === 404) return { data: null, sha: null };
  if (!r.ok) throw new Error(path + ' を読めません（' + r.status + '）');
  const j = await r.json();
  return { data: JSON.parse(b64dec(j.content)), sha: j.sha };
}
async function putFile(path, ref, data, sha, msg) {
  const body = { message: msg, content: b64enc(JSON.stringify(data, null, ref === 'main' ? 2 : 0) + '\n'), branch: ref };
  if (sha) body.sha = sha;
  const r = await gh('/contents/' + path, { method: 'PUT', body: JSON.stringify(body) });
  if (!r.ok) { const e = new Error(path + ' を保存できません（' + r.status + '）'); e.status = r.status; throw e; }
  return (await r.json()).content.sha;
}

/* ---------- 既読・あとで読む（端末間でそろえる） ---------- */
// read[id] = 時刻（正：既読、負：未読に戻した）。hide[id] も同じ形（正：手で非表示、負：戻した）。later[id] = {t,u,s,d,at, del}
function merge(a, b) {
  const o = { read: { ...a.read }, hide: { ...(a.hide || {}) }, later: { ...a.later } };
  for (const [k, v] of Object.entries(b.read || {})) if (!(k in o.read) || Math.abs(v) > Math.abs(o.read[k])) o.read[k] = v;
  for (const [k, v] of Object.entries(b.hide || {})) if (!(k in o.hide) || Math.abs(v) > Math.abs(o.hide[k])) o.hide[k] = v;
  for (const [k, v] of Object.entries(b.later || {})) if (!(k in o.later) || (v.mt || v.at || 0) > (o.later[k].mt || o.later[k].at || 0)) o.later[k] = v;
  return o;
}
function prune() {
  const lim = now() - ((cfg?.keep_days || 14) + 7) * 86400;
  for (const [k, v] of Object.entries(S.read)) if (Math.abs(v) < lim) delete S.read[k];
  for (const [k, v] of Object.entries(S.hide)) if (Math.abs(v) < lim) delete S.hide[k];
  for (const [k, v] of Object.entries(S.later)) if (v.del && v.at < now() - 30 * 86400) delete S.later[k];
}
const isRead = id => (S.read[id] || 0) > 0;
const isHid = id => (S.hide[id] || 0) > 0;
function setHide(ids, v = true) { const t = now(); for (const id of ids) S.hide[id] = v ? t : -t; changed(); classify(); render(); toast(v ? '非表示にしました（「隠した記事を表示」で戻せます）' : '表示に戻しました'); }
function setRead(ids, v = true) { const t = now(); for (const id of ids) S.read[id] = v ? t : -t; changed(); }
function changed() { LS.set('state', S); dirty = true; clearTimeout(saveTimer); saveTimer = setTimeout(pushState, 2500); }
async function pullState() {
  if (!token) return;
  try { const { data, sha } = await getFile('state.json', 'state'); stateSha = sha; if (data) S = merge(S, data); LS.set('state', S); syncMsg('同期済み'); }
  catch (e) { syncMsg('同期できません'); console.warn(e); }
}
async function pushState(retry = true) {
  if (!token || !dirty) return;
  dirty = false; prune();
  try { stateSha = await putFile('state.json', 'state', S, stateSha, '既読を更新'); syncMsg('同期済み'); }
  catch (e) {
    if (retry && (e.status === 409 || e.status === 422)) { await pullState(); dirty = true; return pushState(false); }
    dirty = true; syncMsg('同期できません'); console.warn(e);
  }
}
function syncMsg(s) { $('#sync').textContent = token ? s : 'この端末だけに保存'; }
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'hidden') { if (dirty) pushState(); }
  else if (token) { await pullState(); render(); }
});

/* ---------- 振り分け ---------- */
function matcher(words) {
  const ps = (words || []).map(w => String(w).trim()).filter(Boolean).map(w => {
    if (/^\/.+\/$/.test(w)) { try { const re = new RegExp(w.slice(1, -1), 'i'); return t => re.test(t); } catch { return () => false; } }
    const n = nz(w); return t => t.includes(n);
  });
  return t => ps.some(p => p(t));
}
let feedMap = {}, clusters = {};
function classify() {
  feedMap = Object.fromEntries(cfg.feeds.map(f => [f.id, f]));
  const rules = cfg.rules.map(r => ({ ...r, hit: matcher(r.any), miss: matcher(r.none) }));
  clusters = {};
  for (const it of items) {
    const f = feedMap[it.f];
    it.n = nz(it.t);
    it.src = it.s || f?.name || '';
    if (it.g) it.g = [...new Set(it.g.map(g => g === 'エンタメ' || g === 'IT' ? 'エンタメ・IT' : g))];   // エンタメとITは1つにまとめる
    it.tabs = new Set(f ? [f.tab] : []);
    it.topics = []; it.stars = []; it.hidden = isHid(it.id);
    for (const r of rules) {
      if (!r.hit(it.n) || r.miss(it.n)) continue;
      if (r.action === 'copy' && r.tab) it.tabs.add(r.tab);
    }
    for (const r of rules) {
      if (!r.hit(it.n) || r.miss(it.n)) continue;
      const inScope = !r.tab || it.tabs.has(r.tab);
      if (r.action === 'hide' && inScope) it.hidden = true;
      if (r.action === 'star' && inScope) it.stars.push(r.name);
      if (r.action === 'topic' && inScope) it.topics.push(r.name);
    }
    (clusters[it.c] ||= []).push(it);
  }
  // 同じ日で作品名（n、アニメニュース検索が見出しから読み取ったキーワード）が同じ記事は、1行に折り畳む（同じまとまりにする）
  const day = d => new Date(d * 1000).toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo' });
  const byN = {}, to = {};
  const root = c => { while (to[c]) c = to[c]; return c; };   // 合流したまとまりは合流先をたどる
  for (const it of items) {
    if (!it.n) continue;
    const k = day(it.d) + '|' + nz(it.n);
    if (!byN[k]) { byN[k] = it.c; continue; }
    const c0 = root(byN[k]), c1 = root(it.c);
    if (c0 === c1) continue;
    for (const x of clusters[c1] || []) { x.c = c0; clusters[c0].push(x); }
    delete clusters[c1]; to[c1] = c0;
  }
  for (const c of Object.values(clusters)) c.sort((a, b) => a.d - b.d);
  learnedHost = {};
  for (const it of items) { const h = it.h || hostOf(it.u); if (it.s && h && !AGG.test(h) && !learnedHost[it.s]) learnedHost[it.s] = h; }
}
/* 媒体のファビコン：記事のドメイン → 媒体名から引く（Yahoo!・Googleニュース経由の記事） */
const AGG = /(^|\.)(news\.yahoo\.co\.jp|news\.google\.com)$/;
const NAME_HOST = { 'コミックナタリー': 'natalie.mu', 'アニメ！アニメ！': 'animeanime.jp', 'アニメージュプラス': 'animageplus.jp', '千葉日報オンライン': 'www.chibanippo.co.jp', 'チバテレ': 'www.chiba-tv.com', '千葉テレビ放送株式会社': 'www.chiba-tv.com', 'KAI-YOU': 'kai-you.net', '政治山': 'seijiyama.jp', 'Yahoo!ニュース': 'news.yahoo.co.jp', 'TBS NEWS DIG': 'newsdig.tbs.co.jp', 'FNNプライムオンライン': 'www.fnn.jp', '朝日新聞': 'www.asahi.com', '産経ニュース': 'www.sankei.com', '毎日新聞': 'mainichi.jp', '読売新聞': 'www.yomiuri.co.jp', '東京新聞': 'www.tokyo-np.co.jp', '日本経済新聞': 'www.nikkei.com', 'NHKニュース': 'news.web.nhk', 'NHK': 'news.web.nhk', '時事ドットコム': 'www.jiji.com', '47NEWS': 'www.47news.jp', 'テレ朝NEWS': 'news.tv-asahi.co.jp', '日テレNEWS NNN': 'news.ntv.co.jp', 'PR TIMES': 'prtimes.jp', 'ｄメニューニュース': 'topics.smt.docomo.ne.jp', 'Infoseek': 'news.infoseek.co.jp', 'ニコニコニュース': 'news.nicovideo.jp', 'ライブドアニュース': 'news.livedoor.com', 'au Webポータル': 'article.auone.jp', '千葉県公式ホームページ': 'www.pref.chiba.lg.jp', '選挙ドットコム': 'go2senkyo.com', '西日本新聞me': 'www.nishinippon.co.jp' };
let learnedHost = {};
function hostOf(u) { try { return new URL(u).hostname; } catch { return ''; } }
function favHost(u, src, h) {
  if (h) return h;
  const host = hostOf(u);
  if (host && !AGG.test(host)) return host;
  if (/^[\w-]+(\.[\w-]+)+$/.test(src || '')) return src;   // 媒体名がドメインのもの（rakumachi.jp など）
  return learnedHost[src] || NAME_HOST[src] || host;
}
function fav(u, src, h) {
  const d = favHost(u, src, h);
  return `<img class="fav" src="https://www.google.com/s2/favicons?domain=${encodeURIComponent(d)}&sz=32" alt="" width="16" height="16" loading="lazy" title="${esc(src || d)}">`;
}
function sourcesOf(c) { return new Set(clusters[c].filter(x => !x.hidden).map(x => x.src)).size; }

/* ---------- 表示 ---------- */
const TZ = { timeZone: 'Asia/Tokyo' };
function tm(d) {
  const x = new Date(d * 1000), t = new Date();
  const day = x.toLocaleDateString('ja-JP', TZ), today = t.toLocaleDateString('ja-JP', TZ);
  const hm = x.toLocaleTimeString('ja-JP', { ...TZ, hour: '2-digit', minute: '2-digit' });
  if (day === today) return hm;
  return x.toLocaleDateString('ja-JP', { ...TZ, month: 'numeric', day: 'numeric' }) + ' ' + hm;
}
function tmRow(d, nt) {   // 一覧の時刻：スマホでは前日以前を日付だけにする。nt（時刻のない記事）は日付だけ
  if (nt) return new Date(d * 1000).toLocaleDateString('ja-JP', { ...TZ, month: 'numeric', day: 'numeric' });
  const x = tm(d), i = x.indexOf(' ');
  return i < 0 ? x : `${x.slice(0, i)}<span class="hh">${x.slice(i)}</span>`;
}
function toast(s) { const t = $('#toast'); t.textContent = s; t.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(() => t.hidden = true, 3500); }

function tabsAll() {
  return [...cfg.tabs.map(t => ({ id: t.id, name: t.name })), { id: '_star', name: '★注目' }, { id: '_later', name: 'ブックマーク' }, { id: '_set', name: '設定' }];
}
function inView(it, tab) {
  if (tab === '_star') return it.stars.length > 0;
  return it.tabs.has(tab);
}
// その画面に出す「まとまり」（同じ話題を1行に）
function groupsFor(list) {
  const seen = new Map();
  for (const it of list) {
    const g = seen.get(it.c);
    if (!g) seen.set(it.c, { c: it.c, rep: it, members: [it], last: it.d });
    else { g.members.push(it); g.last = Math.max(g.last, it.d); if (it.d < g.rep.d) g.rep = it; }
  }
  return [...seen.values()].sort((a, b) => b.last - a.last);
}
const groupRead = g => g.members.every(x => isRead(x.id));

// 小カテゴリ（新着・話題・購読先・タグ）は、大カテゴリの下の段に出す
function subNav(chips) {
  const el = $('#sub'); el.hidden = !chips;
  el.innerHTML = chips ? chips.map(c => `<a href="javascript:void 0" class="${c.k === view.chip ? 'on' : ''}" data-chip="${esc(c.k)}">${esc(c.name)}${c.n ? `<span class="n">${c.n}</span>` : ''}</a>`).join('') : '';
  el.querySelector('.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
function renderNav() {
  const counts = {};
  for (const it of items) if (!it.hidden && !isRead(it.id)) { for (const t of it.tabs) counts[t] = (counts[t] || 0) + 1; if (it.stars.length) counts._star = (counts._star || 0) + 1; }
  counts._later = Object.values(S.later).filter(v => !v.del).length;
  $('#nav').innerHTML = tabsAll().map(t => `<a href="#${t.id}" class="${t.id === view.tab ? 'on' : ''}">${esc(t.name)}${counts[t.id] ? `<span class="n">${counts[t.id] > 999 ? '999+' : counts[t.id]}</span>` : ''}</a>`).join('');
}

function render() {
  if (!cfg) return;
  if (!tabsAll().some(t => t.id === view.tab)) view.tab = cfg.tabs[0]?.id || '_set';
  renderNav();
  $('#updated').textContent = updated ? '更新 ' + tm(updated) : '';
  $('#fetchNow').hidden = !token;
  if (!token) syncMsg('');
  if (view.tab === '_set') { subNav(null); return renderSettings(); }
  if (view.tab === '_later') return renderLater();
  renderTab();
}

const GORDER = ['エンタメ・IT', '訃報・人事', '社会', '経済', '国際', '中国・韓国', '政治', '地方・地域', 'サイエンス', 'スポーツ', 'その他'];   // アニメニュース検索の groups の順
function renderTab() {
  const tab = view.tab, isFirst = tab === cfg.tabs[0]?.id;
  const all = items.filter(it => inView(it, tab));
  const hiddenN = all.filter(x => x.hidden).length;
  const vis = view.showHidden ? all : all.filter(x => !x.hidden);
  // 小タブ：新着／話題（topic・star ルール）／購読先
  const chips = [{ k: 'new', name: '新着', n: 0 }];
  const tcount = {}, fcount = {};
  for (const it of vis) {
    for (const t of (tab === '_star' ? it.stars : it.topics)) tcount[t] = (tcount[t] || 0) + 1;
    if (feedMap[it.f]?.tab === tab) fcount[it.f] = (fcount[it.f] || 0) + 1;
  }
  // 記事にカテゴリ（g、アニメニュース検索の分類）があれば、それを小カテゴリにする（アニメニュース検索の並び順）
  const gcount = {};
  for (const it of vis) for (const g of it.g || []) gcount[g] = (gcount[g] || 0) + 1;
  for (const g of [...GORDER.filter(x => gcount[x]), ...Object.keys(gcount).filter(x => !GORDER.includes(x))]) chips.push({ k: 'g:' + g, name: g, n: gcount[g] });
  for (const [t, n] of Object.entries(tcount)) chips.push({ k: 't:' + t, name: t, n });
  for (const f of cfg.feeds) if (fcount[f.id]) chips.push({ k: 'f:' + f.id, name: f.name, n: fcount[f.id] });
  if (!chips.some(c => c.k === view.chip)) view.chip = 'new';
  let list = vis;
  if (view.chip.startsWith('t:')) { const t = view.chip.slice(2); list = vis.filter(it => (tab === '_star' ? it.stars : it.topics).includes(t)); }
  if (view.chip.startsWith('g:')) { const g = view.chip.slice(2); list = vis.filter(it => (it.g || []).includes(g)); }
  if (view.chip.startsWith('f:')) { const f = view.chip.slice(2); list = vis.filter(it => it.f === f); }
  let groups = groupsFor(list);
  if (unreadOnly) groups = groups.filter(g => !groupRead(g));

  let h = '';
  // トピックス（Yahoo!ニュースのように、いま多くの媒体が報じている話題を8本）
  if (view.chip === 'new' && tab !== '_star' && !isFirst) {   // 主要のタブは見出し自体がトピックスなので出さない
    const pool = (isFirst ? items : vis).filter(it => !it.hidden && it.d > now() - 86400);
    const tg = groupsFor(pool).map(g => ({ ...g, srcN: sourcesOf(g.c) }));
    const top = tg.filter(g => g.srcN >= 2).sort((a, b) => b.srcN - a.srcN || b.last - a.last).slice(0, 8);
    if (top.length < 8) { const usedF = new Set(top.map(g => g.rep.f)); for (const g of tg) { if (top.length >= 8) break; if (!top.includes(g) && g.srcN < 2 && !usedF.has(g.rep.f)) { top.push(g); usedF.add(g.rep.f); } } }
    if (top.length) h += `<section class="topics"><h2>トピックス${isFirst ? '（全タブ）' : ''}</h2><ol>${top.map(g => topicRow(g)).join('')}</ol></section>`;
  }
  subNav(chips);
  h += `<div class="bar"><label><input type="checkbox" id="unreadOnly" ${unreadOnly ? 'checked' : ''}>未読だけ</label>
    <span>${groups.length}件</span>${hiddenN ? `<button class="btn sm" id="showHidden">${view.showHidden ? '隠した記事を戻す' : `隠した記事 ${hiddenN}件を表示`}</button>` : ''}
    <span class="sp"></span><button class="btn sm" id="readAll">表示中を既読にする</button></div>`;
  if (tab === '_star' && !cfg.rules.some(r => r.action === 'star')) h += `<p class="empty">「設定」→「キーワードのルール」で、動作を「★注目」にしたルールを作ると、その語を含む記事がここに集まります。</p>`;
  else if (!groups.length) h += `<p class="empty">${unreadOnly ? '未読の記事はありません。' : '記事はまだありません（購読先を追加すると、数分後に届きます）。'}</p>`;
  h += `<ul class="list">${groups.slice(0, view.limit).map(g => row(g)).join('')}</ul>`;
  if (groups.length > view.limit) h += `<button class="btn more" id="more">さらに表示（残り${groups.length - view.limit}件）</button>`;
  $('#main').innerHTML = h;
  $('#main').dataset.ids = JSON.stringify(groups.slice(0, view.limit).flatMap(g => g.members.map(m => m.id)));
  sel = -1;
}
function topicRow(g) {
  const n = g.srcN;
  return `<li data-c="${esc(g.c)}">${fav(g.rep.u, g.rep.src, g.rep.h)}<span class="t"><a href="${esc(g.rep.u)}" target="_blank" rel="noopener" data-open="${esc(g.c)}">${esc(g.rep.t)}</a></span>
    ${n >= 2 ? `<span class="badge ${n >= 4 ? 'hot' : ''}" data-rel="${esc(g.c)}">${n}媒体</span>` : ''}</li>`;
}
function row(g) {
  const it = g.rep, others = clusters[g.c].filter(x => x !== it && !x.hidden);
  const read = groupRead(g), saved = S.later[it.id] && !S.later[it.id].del;
  const srcN = sourcesOf(g.c);
  return `<li class="row ${read ? 'read' : ''}" data-c="${esc(g.c)}" data-id="${esc(it.id)}">
    <span class="tm">${tmRow(g.last, g.members.every(x => x.nt))}</span>${fav(it.u, it.src, it.h)}
    <div class="bd"><div class="ln"><a class="tt" href="${esc(it.u)}" target="_blank" rel="noopener" data-open="${esc(g.c)}" title="${esc(it.t)}">${it.stars.length ? '<span class="star">★</span> ' : ''}${esc(it.t)}</a>
      <span class="meta">${it.topics.filter(t => view.chip !== 't:' + t).map(t => `<span class="topic">${esc(t)}</span>`).join('')}${others.length ? `<span class="badge ${srcN >= 4 ? 'hot' : ''}" data-rel="${esc(g.c)}">関連${others.length}</span>` : ''}${saved ? tagView(it.id) : ''}</span></div>
      <div class="relbox"></div><div class="tebox"></div></div>
    <span class="acts"><button class="ic ${saved ? 'on' : ''}" data-later="${esc(it.id)}" title="ブックマーク（s）">${saved ? '■' : '□'}</button>${g.members.some(x => isHid(x.id)) ? `<button class="ic" data-unhide="${esc(g.c)}" title="表示に戻す">↺</button>` : `<button class="ic" data-hide="${esc(g.c)}" title="このタブの記事ではないので非表示にする（x）">×</button>`}</span></li>`;
}
function relList(c) {
  return `<ul class="rel">${clusters[c].filter(x => !x.hidden).map(x => `<li>${fav(x.u, x.src, x.h)}<a href="${esc(x.u)}" target="_blank" rel="noopener" data-openid="${esc(x.id)}" title="${esc(x.src)}">${esc(x.t)}</a><span class="s">${tm(x.d)}</span></li>`).join('')}</ul>`;
}

function allTags() {
  const c = {};
  for (const v of Object.values(S.later)) if (!v.del) for (const t of v.tags || []) c[t] = (c[t] || 0) + 1;
  return Object.entries(c).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'ja'));
}
function tagView(id) {
  const v = S.later[id];
  return `${(v.tags || []).map(t => `<span class="btag">#${esc(t)}</span>`).join('')}<button class="badge" data-tagedit="${esc(id)}">${(v.tags || []).length ? '編集' : '＋タグ'}</button>`;
}
function tagEditor(id) {
  const cur = new Set(S.later[id]?.tags || []);
  return `<div class="tagedit">${allTags().map(([t]) => `<button class="chip ${cur.has(t) ? 'on' : ''}" data-tagtoggle="${esc(id)}" data-tag="${esc(t)}">#${esc(t)}</button>`).join('')}
    <input type="text" data-tagnew="${esc(id)}" placeholder="新しいタグ（Enter）" enterkeyhint="done"><button class="btn sm" data-tagclose="1">閉じる</button></div>`;
}
function setTags(id, tags) { const v = S.later[id]; if (!v) return; v.tags = [...new Set(tags)]; v.mt = now(); changed(); }
function openTagEditor(id) {
  const row = document.querySelector(`.row[data-id="${CSS.escape(id)}"]`), box = row?.querySelector('.tebox');
  if (!box) return;
  box.innerHTML = tagEditor(id);
  const inp = box.querySelector('input'); if (matchMedia('(hover:hover)').matches) inp.focus();
}
function refreshRowTags(id) {
  const row = document.querySelector(`.row[data-id="${CSS.escape(id)}"]`); if (!row) return render();
  const tv = row.querySelector('.meta'); tv.querySelectorAll('.btag,[data-tagedit]').forEach(x => x.remove()); tv.insertAdjacentHTML('beforeend', tagView(id));
  const box = row.querySelector('.tebox'); if (box.innerHTML) { box.innerHTML = tagEditor(id); }
  renderNav();
}
function renderLater() {
  const tags = allTags();
  let L = Object.entries(S.later).filter(([, v]) => !v.del).sort((a, b) => b[1].at - a[1].at);
  const notag = L.filter(([, v]) => !(v.tags || []).length).length;
  const chips = [{ k: 'new', name: 'すべて', n: L.length }, ...tags.map(([t, n]) => ({ k: 'g:' + t, name: '#' + t, n })), ...(notag && tags.length ? [{ k: 'none', name: 'タグなし', n: notag }] : [])];
  if (!chips.some(c => c.k === view.chip)) view.chip = 'new';
  if (view.chip.startsWith('g:')) { const t = view.chip.slice(2); L = L.filter(([, v]) => (v.tags || []).includes(t)); }
  if (view.chip === 'none') L = L.filter(([, v]) => !(v.tags || []).length);
  const q = nz(view.bq || '');
  if (q) L = L.filter(([, v]) => nz(v.t + ' ' + v.s + ' ' + (v.tags || []).join(' ')).includes(q));
  subNav(chips);
  $('#main').innerHTML = `<div class="bar"><input type="search" id="bq" class="bq" placeholder="ブックマークを検索（見出し・媒体・タグ）" value="${esc(view.bq || '')}"><span>${L.length}件</span></div>` +
    (L.length ? `<ul class="list">${L.map(([id, v]) => `<li class="row" data-id="${esc(id)}"><span class="tm">${tmRow(v.d)}</span>${fav(v.u, v.s, v.h)}<div class="bd"><div class="ln"><a class="tt" href="${esc(v.u)}" target="_blank" rel="noopener" title="${esc(v.t)}（${esc(v.s)}・${tm(v.at)}に保存）">${esc(v.t)}</a>
      <span class="meta">${tagView(id)}</span></div><div class="tebox"></div></div>
      <span class="acts"><button class="btn sm" data-unlater="${esc(id)}">外す</button></span></li>`).join('')}</ul>`
      : `<p class="empty">${Object.values(S.later).some(v => !v.del) ? '当てはまるブックマークはありません。' : '一覧の □ を押すとブックマークされ、タグを付けて分類できます（記事が一覧から消えたあとも残ります）。'}</p>`);
}

function toggleLater(id) {
  const it = items.find(x => x.id === id);
  const cur = S.later[id];
  if (cur && !cur.del) S.later[id] = { ...cur, del: true, at: now() };
  else if (it) { S.later[id] = { t: it.t, u: it.u, s: it.src, ...(it.h ? { h: it.h } : {}), d: it.d, at: now(), tags: [] }; changed(); render(); openTagEditor(id); return; }
  changed(); render();
}

/* ---------- 操作 ---------- */
document.addEventListener('click', e => {
  const a = e.target.closest('[data-open],[data-openid]');
  if (a) { const ids = a.dataset.open ? clusters[a.dataset.open].map(x => x.id) : [a.dataset.openid]; setRead(ids); setTimeout(render, 300); return; }
  const t = e.target.closest('button,[data-rel],[data-chip]'); if (!t) return; if (t.dataset.chip) e.preventDefault();
  const d = t.dataset;
  if (d.hide) { setHide(clusters[d.hide].map(x => x.id), true); return; }
  if (d.unhide) { setHide(clusters[d.unhide].map(x => x.id), false); return; }
  if (d.chip) { view.chip = d.chip; view.limit = 120; render(); scrollTo(0, 0); }
  else if (d.rel) {
    const li = t.closest('li'), box = li.querySelector('.relbox');
    if (box) box.innerHTML = box.innerHTML ? '' : relList(d.rel);
    else { const nx = li.querySelector('.rel'); if (nx) nx.remove(); else li.insertAdjacentHTML('beforeend', relList(d.rel)); }
  }
  else if (d.later) toggleLater(d.later);
  else if (d.tagedit) { const box = t.closest('.row').querySelector('.tebox'); if (box.innerHTML) box.innerHTML = ''; else openTagEditor(d.tagedit); }
  else if (d.tagtoggle) { const v = S.later[d.tagtoggle], cur = v.tags || []; setTags(d.tagtoggle, cur.includes(d.tag) ? cur.filter(x => x !== d.tag) : [...cur, d.tag]); refreshRowTags(d.tagtoggle); }
  else if (d.tagclose) { t.closest('.tebox').innerHTML = ''; if (view.tab === '_later') render(); }
  else if (d.unlater) { S.later[d.unlater] = { ...S.later[d.unlater], del: true, at: now() }; changed(); render(); }
  else if (d.toggle) { const ids = clusters[d.toggle].map(x => x.id); const r = ids.every(isRead); setRead(ids, !r); render(); }
  else if (t.id === 'readAll') { setRead(JSON.parse($('#main').dataset.ids || '[]')); render(); toast('表示中の記事を既読にしました'); }
  else if (t.id === 'more') { view.limit += 200; render(); }
  else if (t.id === 'showHidden') { view.showHidden = !view.showHidden; render(); }
  else if (t.id === 'fetchNow') fetchNow();
});
document.addEventListener('keydown', e => {
  const id = e.target.dataset?.tagnew; if (!id || e.key !== 'Enter' || e.isComposing) return;
  const t = e.target.value.trim().replace(/^#/, ''); e.preventDefault(); e.stopPropagation(); if (!t) return;
  setTags(id, [...(S.later[id].tags || []), t]); e.target.value = ''; refreshRowTags(id);
  const inp = document.querySelector(`.row[data-id="${CSS.escape(id)}"] [data-tagnew]`); if (inp) inp.focus();
}, true);
document.addEventListener('input', e => { if (e.target.id === 'bq') { view.bq = e.target.value; const pos = e.target.selectionStart; renderLater(); const b = $('#bq'); b.focus(); b.setSelectionRange(pos, pos); } });
document.addEventListener('change', e => { if (e.target.id === 'unreadOnly') { unreadOnly = e.target.checked; LS.set('unreadOnly', unreadOnly); render(); } });
addEventListener('hashchange', () => { view.tab = location.hash.slice(1); view.chip = 'new'; view.limit = 120; view.showHidden = false; render(); scrollTo(0, 0); });

// キーボード（Feedly と同じ j/k/o/s/m）
document.addEventListener('keydown', e => {
  if (e.target.closest('input,textarea,select') || e.metaKey || e.ctrlKey || e.altKey) return;
  const rows = [...document.querySelectorAll('ul.list > .row[data-c]')];
  if (!rows.length) return;
  const k = e.key;
  if (k === 'j' || k === 'k') {
    sel = Math.max(0, Math.min(rows.length - 1, sel + (k === 'j' ? 1 : -1)));
    rows.forEach((r, i) => r.classList.toggle('sel', i === sel));
    rows[sel].scrollIntoView({ block: 'nearest' });
    if (k === 'j' && sel > 0) { const p = rows[sel - 1]; if (!p.classList.contains('read')) { setRead(clusters[p.dataset.c].map(x => x.id)); p.classList.add('read'); } }
  } else if (sel >= 0) {
    const r = rows[sel];
    if (k === 'o' || k === 'Enter' || k === 'v') { r.querySelector('.tt').click(); e.preventDefault(); }
    else if (k === 's') toggleLater(r.dataset.id);
    else if (k === 'm') { const ids = clusters[r.dataset.c].map(x => x.id); setRead(ids, !ids.every(isRead)); render(); }
    else if (k === 'x') r.querySelector('[data-hide],[data-unhide]')?.click();
  }
});

async function fetchNow() {
  const r = await gh('/actions/workflows/pages.yml/dispatches', { method: 'POST', body: JSON.stringify({ ref: 'main' }) });
  toast(r.status === 204 ? '取得を始めました。数分後に再読み込みすると反映されます' : '始められませんでした（トークンに Actions の権限が必要です：' + r.status + '）');
}

/* ---------- 設定 ---------- */
const ACTIONS = { topic: '話題チップ（そのタブの小タブに）', copy: 'このタブにも出す', star: '★注目に集める', hide: '隠す' };
const words = s => String(s).split(/[,、，\n]/).map(x => x.trim()).filter(Boolean);
function tabOpts(cur, blank) { return (blank ? `<option value="" ${!cur ? 'selected' : ''}>${blank}</option>` : '') + cfg.tabs.map(t => `<option value="${esc(t.id)}" ${t.id === cur ? 'selected' : ''}>${esc(t.name)}</option>`).join(''); }
const uid = p => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);

function renderSettings() {
  const st = f => { const s = status[f.id]; if (!s) return '<span class="st">まだ読んでいません（保存後の次の取得で読みます）</span>';
    return s.ok ? `<span class="st">○ ${s.mode === 'page' ? 'ページから拾う' : 'RSS'}・${s.n}件・${tm(s.at)}${s.resolved ? '・RSSを見つけました' : ''}</span>` : `<span class="st ng">× 読めません（${s.fails}回続けて）：${esc(s.err || '')}</span>`; };
  let h = `<h2>同期（PCとスマホで既読をそろえる）</h2>
  <div class="card"><div class="r"><input type="password" id="tok" class="w" placeholder="GitHub のトークン（github_pat_…）" value="${esc(token)}"><button class="btn" id="tokSave">保存</button>${token ? '<button class="btn" id="tokDel">消す</button>' : ''}</div>
  <p class="note">${token ? '設定済み：既読・あとで読む・設定がほかの端末と共有されます。' : '未設定：既読はこの端末だけに保存され、設定の保存もできません。'}<br>
  作り方：GitHub → Settings → Developer settings → Fine-grained tokens → Generate new token。Repository access は「Only select repositories」で <b>rss-reader</b> だけ、Permissions は <b>Contents：Read and write</b> と <b>Actions：Read and write</b>。各端末で一度だけ貼ります（トークンはその端末のブラウザにだけ保存）。</p></div>
  <h2>タブ</h2>${cfg.tabs.map((t, i) => `<div class="card"><div class="r"><input type="text" class="w" data-tabname="${i}" value="${esc(t.name)}">
    <button class="btn sm" data-tabmv="${i},-1">↑</button><button class="btn sm" data-tabmv="${i},1">↓</button><button class="btn sm" data-tabdel="${i}">削除</button></div></div>`).join('')}
  <div class="r add"><input type="text" id="newTab" placeholder="新しいタブの名前"> <button class="btn" id="addTab">タブを追加</button></div>
  <h2>購読先を追加</h2>
  <div class="card add"><div class="r"><input type="url" id="nfUrl" class="w" placeholder="RSS のURL、またはサイトのURL（RSSがなければページから新着を拾います）"></div>
    <div class="r"><input type="text" id="nfName" class="w" placeholder="名前"><select id="nfTab">${tabOpts(view.lastTab || cfg.tabs[0]?.id)}</select></div>
    <div class="r"><input type="text" id="nfPat" class="w" placeholder="（RSSのないサイト用・任意）記事リンクだけを拾う語・正規表現 例：/articles/\\d+"><button class="btn pri" id="addFeed">追加</button></div></div>
  <h3>一覧から選ぶ（Yahoo!ニュースの媒体別RSS ${catalog ? catalog.length : ''}件）</h3>
  <div class="r add"><input type="text" id="catQ" class="w" placeholder="媒体名で検索（例：ナタリー、千葉、アニメ）"></div><div class="cat" id="catList"></div>
  <h3>Feedly から移す</h3><div class="r add"><input type="file" id="opml" accept=".opml,.xml"> <span class="note">Feedly の「OPML を書き出す」で保存したファイル。フォルダ名と同じ名前のタブがあればそこへ、なければ上の「追加」欄で選んだタブへ入れます。</span></div>
  <h2>購読先（${cfg.feeds.length}件）</h2>`;
  for (const t of cfg.tabs) {
    const fs = cfg.feeds.filter(f => f.tab === t.id); if (!fs.length) continue;
    h += `<h3>${esc(t.name)}</h3>` + fs.map(f => { const i = cfg.feeds.indexOf(f); return `<div class="card">
      <div class="r"><input type="text" class="w" data-ff="${i},name" value="${esc(f.name)}"><select data-ff="${i},tab">${tabOpts(f.tab)}</select><button class="btn sm" data-fdel="${i}">削除</button></div>
      <div class="r"><input type="url" class="w" data-ff="${i},url" value="${esc(f.url)}"></div>
      <div class="r"><span class="lbl">拾うリンク</span><input type="text" class="w" data-ff="${i},pattern" value="${esc(f.pattern || '')}" placeholder="（RSSのないサイトだけ）"></div>${st(f)}</div>`; }).join('');
  }
  const orphan = cfg.feeds.filter(f => !cfg.tabs.some(t => t.id === f.tab));
  if (orphan.length) h += `<p class="note">タブのない購読先が ${orphan.length}件あります（削除したタブ）。最初のタブへ移します。</p>`;
  h += `<h2>キーワードのルール</h2><p class="note">語は「、」か改行で区切ります。/…/ で囲むと正規表現。「含む語」のどれかを含み、「除く語」をどれも含まない見出しに効きます。対象のタブを「すべて」にすると全タブに効きます。</p>` +
    cfg.rules.map((r, i) => `<div class="card"><div class="r"><input type="text" class="w" data-rf="${i},name" value="${esc(r.name)}" placeholder="ルール名（話題チップの名前）">
      <select data-rf="${i},action">${Object.entries(ACTIONS).map(([k, v]) => `<option value="${k}" ${k === r.action ? 'selected' : ''}>${v}</option>`).join('')}</select>
      <select data-rf="${i},tab">${tabOpts(r.tab, 'すべてのタブ')}</select><button class="btn sm" data-rdel="${i}">削除</button></div>
      <div class="r"><span class="lbl">含む語</span><textarea data-rf="${i},any">${esc((r.any || []).join('、'))}</textarea></div>
      <div class="r"><span class="lbl">除く語</span><textarea data-rf="${i},none">${esc((r.none || []).join('、'))}</textarea></div>
      <span class="st">いまの一覧で ${items.filter(it => ruleHit(r, it)).length}件に当たります</span></div>`).join('') +
    `<button class="btn" id="addRule">ルールを追加</button>
    <div class="savebar"><button class="btn pri" id="saveCfg" ${token ? '' : 'disabled'}>設定を保存</button><span class="note" id="saveNote">${token ? 'ルールの変更は保存前から画面に反映されています。購読先の変更は保存後の取得で反映されます。' : '保存するには上の「同期」でトークンを設定してください。'}</span></div>`;
  $('#main').innerHTML = h;
  catSearch();
}
function ruleHit(r, it) { const n = it.n; return matcher(r.any)(n) && !matcher(r.none)(n); }
function catSearch() {
  const box = $('#catList'); if (!box || !catalog) return;
  const q = nz($('#catQ').value.trim());
  const have = new Set(cfg.feeds.map(f => f.url));
  const L = (q ? catalog.filter(x => nz(x.n).includes(q) || nz(x.g).includes(q)) : catalog).slice(0, 200);
  box.innerHTML = L.map(x => `<div><span>${esc(x.n)} <span class="g">${esc(x.g)}</span></span>${have.has(x.u) ? '<span class="note">購読中</span>' : `<button class="btn sm" data-cat="${esc(x.u)}" data-catname="${esc(x.n)}">追加</button>`}</div>`).join('') || '<div>見つかりません</div>';
}
function reclassify() { classify(); renderNav(); }
document.addEventListener('input', e => {
  const d = e.target.dataset;
  if (e.target.id === 'catQ') return catSearch();
  if (d.tabname != null) { cfg.tabs[+d.tabname].name = e.target.value; renderNav(); }
  if (d.ff) { const [i, k] = d.ff.split(','); cfg.feeds[+i][k] = e.target.value; if (k === 'pattern' && !e.target.value) delete cfg.feeds[+i].pattern; if (k === 'tab') reclassify(); }
  if (d.rf) { const [i, k] = d.rf.split(','); cfg.rules[+i][k] = (k === 'any' || k === 'none') ? words(e.target.value) : e.target.value; reclassify(); }
});
document.addEventListener('click', async e => {
  const t = e.target.closest('button'); if (!t || view.tab !== '_set') return;
  const d = t.dataset;
  if (t.id === 'tokSave') { token = $('#tok').value.trim(); LS.set('token', token); await boot(); toast('トークンを保存しました'); }
  else if (t.id === 'tokDel') { token = ''; LS.set('token', ''); render(); }
  else if (t.id === 'addTab') { const n = $('#newTab').value.trim(); if (!n) return; cfg.tabs.push({ id: uid('t'), name: n }); render(); }
  else if (d.tabmv) { const [i, dir] = d.tabmv.split(',').map(Number), j = i + dir; if (j < 0 || j >= cfg.tabs.length) return; [cfg.tabs[i], cfg.tabs[j]] = [cfg.tabs[j], cfg.tabs[i]]; render(); }
  else if (d.tabdel) { const i = +d.tabdel; if (cfg.tabs.length < 2) return toast('タブは1つ以上必要です'); const [gone] = cfg.tabs.splice(i, 1); cfg.feeds.forEach(f => { if (f.tab === gone.id) f.tab = cfg.tabs[0].id; }); reclassify(); render(); toast(`「${gone.name}」を削除し、購読先は「${cfg.tabs[0].name}」へ移しました`); }
  else if (t.id === 'addFeed') {
    const url = $('#nfUrl').value.trim(); if (!/^https?:\/\//.test(url)) return toast('URL を入れてください');
    if (cfg.feeds.some(f => f.url === url)) return toast('すでに購読しています');
    view.lastTab = $('#nfTab').value;
    const f = { id: uid('f'), name: $('#nfName').value.trim() || new URL(url).hostname, url, tab: view.lastTab, type: 'auto' };
    const p = $('#nfPat').value.trim(); if (p) f.pattern = p;
    cfg.feeds.push(f); render(); toast('追加しました。「設定を保存」で確定します');
  }
  else if (d.cat) { view.lastTab = $('#nfTab').value; cfg.feeds.push({ id: uid('f'), name: d.catname, url: d.cat, tab: view.lastTab, type: 'auto' }); const q = $('#catQ').value; render(); $('#catQ').value = q; catSearch(); toast(`「${d.catname}」を追加しました。「設定を保存」で確定します`); }
  else if (d.fdel) { const [f] = cfg.feeds.splice(+d.fdel, 1); reclassify(); render(); toast(`「${f.name}」を外しました`); }
  else if (t.id === 'addRule') { cfg.rules.push({ id: uid('r'), name: '', action: 'topic', tab: view.lastTab || cfg.tabs[0].id, any: [], none: [] }); render(); }
  else if (d.rdel) { cfg.rules.splice(+d.rdel, 1); reclassify(); render(); }
  else if (t.id === 'saveCfg') saveCfg();
});
document.addEventListener('change', async e => {
  if (e.target.id !== 'opml' || !e.target.files[0]) return;
  const doc = new DOMParser().parseFromString(await e.target.files[0].text(), 'text/xml');
  let n = 0;
  for (const o of doc.querySelectorAll('outline[xmlUrl]')) {
    const url = o.getAttribute('xmlUrl'); if (cfg.feeds.some(f => f.url === url)) continue;
    const folder = o.parentElement?.getAttribute?.('title') || o.parentElement?.getAttribute?.('text') || '';
    const tab = cfg.tabs.find(t => t.name === folder)?.id || $('#nfTab').value;
    cfg.feeds.push({ id: uid('f'), name: o.getAttribute('title') || o.getAttribute('text') || url, url, tab, type: 'auto' }); n++;
  }
  render(); toast(`${n}件を追加しました。「設定を保存」で確定します`);
});
async function saveCfg() {
  cfg.feeds.forEach(f => { if (!cfg.tabs.some(t => t.id === f.tab)) f.tab = cfg.tabs[0].id; });
  cfg.rules = cfg.rules.filter(r => r.name || (r.any || []).length);
  try {
    try { cfgSha = await putFile('config.json', 'main', cfg, cfgSha, '設定を更新'); }
    catch (e) { if (e.status !== 409 && e.status !== 422) throw e; cfgSha = (await getFile('config.json', 'main')).sha; cfgSha = await putFile('config.json', 'main', cfg, cfgSha, '設定を更新'); }
    LS.set('cfg', { at: now(), cfg });
    toast('保存しました。数分後に新しい購読先の記事が届きます');
  } catch (e) { toast(e.message); }
}

/* ---------- 起動 ---------- */
async function boot() {
  const j = u => fetch(u + '?_=' + Date.now(), { cache: 'no-store' }).then(r => r.ok ? r.json() : null).catch(() => null);
  const [it, stt] = await Promise.all([j('items.json'), j('status.json')]);
  items = it?.items || []; updated = it?.updated || 0; status = stt || {};
  cfg = null;
  if (token) { try { const r = await getFile('config.json', 'main'); cfg = r.data; cfgSha = r.sha; } catch (e) { toast('トークンで読めませんでした：' + e.message); } }
  if (!cfg) { cfg = await j('config.json'); const loc = LS.get('cfg', null); if (loc && loc.at > (updated || 0)) cfg = loc.cfg; }
  cfg.tabs ||= []; cfg.feeds ||= []; cfg.rules ||= [];
  if (token) await pullState();
  classify(); render();
  if (!catalog) j('catalog.json').then(c => { catalog = c || []; if (view.tab === '_set') catSearch(); });
}
boot();
setInterval(async () => {   // 開いたままでも10分ごとに新着を読み直す
  if (document.visibilityState !== 'visible' || view.tab === '_set') return;
  const it = await fetch('items.json?_=' + Date.now(), { cache: 'no-store' }).then(r => r.json()).catch(() => null);
  if (it && it.updated !== updated) { items = it.items; updated = it.updated; classify(); render(); }
}, 600000);
