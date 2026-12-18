"""config.json の購読先を読み、新着の見出しを data/items.json に足す（30分ごと、.github/workflows/pages.yml）。

- type=auto：返ってきたのが RSS/Atom ならそのまま読む。HTML なら <link rel="alternate"> の RSS を探して読む。
  それもなければ「ページ」として扱い、ページ内の記事リンクを新着として拾う（RSS のないサイトの購読）。
- type=page：pattern（正規表現）に合うリンクだけを拾う。pattern がなければ同じサイト内の長めのリンク文字を拾う。
- 同じ記事（リンクが同じ）は1件にし、見出しが似ている別サイトの記事は「同じ話題」として c（まとまりの番号）をそろえる。
- 記事の本文・説明文は保存しない（見出し・リンク・媒体名・日時だけ）。
"""
import concurrent.futures as cf
import datetime, email.utils, hashlib, html, json, os, re, time, unicodedata
import urllib.request
from urllib.parse import urljoin, urlsplit, parse_qsl, urlencode

HERE = os.path.dirname(os.path.abspath(__file__))
CFG = json.load(open(os.path.join(HERE, 'config.json'), encoding='utf-8'))
ITEMS = os.path.join(HERE, 'data', 'items.json')
STATUS = os.path.join(HERE, 'data', 'status.json')
SKIP = os.path.join(HERE, 'data', 'skip.json')   # ジャンルで弾いた記事（開き直さないための記録）
UA = 'Mozilla/5.0 (compatible; rss-reader; +https://nzanke.github.io/rss-reader/)'
NOW = int(time.time())
KEEP = int(CFG.get('keep_days', 14)) * 86400
PER_FEED = 400

DROP_Q = {'c', 'g', 'from', 'ref', 'rf', 'fbclid', 'gclid', 'via', 'source', 'share', 'cx_testId', 'cx_testVariant', 'cx_artPos'}


def canon(u):
    p = urlsplit((u or '').strip())
    q = [(k, v) for k, v in parse_qsl(p.query) if not (k.startswith('utm_') or k in DROP_Q)]
    return re.sub(r'^www\.', '', p.netloc.lower()) + p.path.rstrip('/') + ('?' + urlencode(sorted(q)) if q else '')


def iid(u):
    return hashlib.sha1(canon(u).encode()).hexdigest()[:12]


def fid(f):
    return f.get('id') or hashlib.sha1(f['url'].encode()).hexdigest()[:8]


def get(url):
    req = urllib.request.Request(url, headers={'User-Agent': UA, 'Accept': '*/*', 'Accept-Language': 'ja,en;q=0.5'})
    with urllib.request.urlopen(req, timeout=30) as r:
        raw, ct, final = r.read(), r.headers.get('Content-Type', ''), r.geturl()
    m = re.search(r'charset=([\w-]+)', ct, re.I) or re.search(rb'(?:encoding|charset)=["\']?([\w-]+)', raw[:2000], re.I)
    enc = (m.group(1).decode() if isinstance(m.group(1), bytes) else m.group(1)) if m else 'utf-8'
    for e in (enc, 'utf-8', 'cp932', 'euc_jp'):
        try:
            return raw.decode(e), final
        except Exception:
            pass
    return raw.decode('utf-8', 'replace'), final


def clean(s):
    s = re.sub(r'<!\[CDATA\[(.*?)\]\]>', r'\1', s or '', flags=re.S)
    s = re.sub(r'<[^>]+>', ' ', s)
    return re.sub(r'\s+', ' ', html.unescape(html.unescape(s))).strip()


def tag(b, k):
    m = re.search(r'<' + k + r'\b[^>]*>(.*?)</' + k + r'>', b, re.S | re.I)
    return clean(m.group(1)) if m else ''


def pdate(s):
    s = (s or '').strip()
    if not s:
        return 0
    try:
        return int(email.utils.parsedate_to_datetime(s).timestamp())
    except Exception:
        pass
    try:
        d = datetime.datetime.fromisoformat(s.replace('Z', '+00:00'))
        if d.tzinfo is None:
            d = d.replace(tzinfo=datetime.timezone(datetime.timedelta(hours=9)))
        return int(d.timestamp())
    except Exception:
        return 0


def is_feed(text):
    head = text[:3000].lower()
    return '<rss' in head or '<feed' in head or '<rdf:rdf' in head


def parse_feed(text, base):
    out = []
    for _, b in re.findall(r'<(item|entry)\b[^>]*>(.*?)</\1>', text, re.S | re.I):
        t = tag(b, 'title')
        u = ''
        for m in re.finditer(r'<link\b([^>]*?)/?>', b, re.I):   # Atom：rel="alternate" か rel なしを使う
            a = m.group(1)
            h = re.search(r'href=["\']([^"\']+)', a)
            if h and (not re.search(r'rel=', a) or re.search(r'rel=["\']alternate', a)):
                u = html.unescape(h.group(1)); break
        if not u:
            u = tag(b, 'link') or tag(b, 'guid')
        if not u or not t:
            continue
        d = pdate(tag(b, 'pubDate') or tag(b, 'dc:date') or tag(b, 'published') or tag(b, 'updated'))
        s = tag(b, 'source')
        sm = re.search(r'<source\b[^>]*\burl=["\']([^"\']+)', b, re.I)   # Googleニュースの元媒体（ファビコン用）
        h = urlsplit(html.unescape(sm.group(1))).hostname or '' if sm else ''
        m = re.match(r'(.*\S)\s+-\s+([^-]{1,30})$', t) if 'news.google.' in base else None   # Googleニュース「見出し - 媒体名」
        if m:
            t, s = m.group(1), s or m.group(2)
        if 'ceek.jp' in base or 'news.yahoo.co.jp/rss/media' in base:   # 「見出し（媒体名）」
            t, s2 = split_src(t)
            s = s2 or s
        out.append({'u': urljoin(base, u), 't': t, 'd': d, 's': s, **({'h': h} if h else {})})
    return out


def split_src(t):
    """見出し末尾の（媒体名）を外す。「（テレビ朝日系（ANN））」のような入れ子にも対応"""
    t = t.rstrip()
    if not t or t[-1] not in ')）':
        return t, ''
    depth = 0
    for i in range(len(t) - 1, -1, -1):
        if t[i] in ')）':
            depth += 1
        elif t[i] in '(（':
            depth -= 1
            if depth == 0:
                inner, head = t[i + 1:-1].strip(), t[:i].rstrip()
                return (head, inner) if head and 1 <= len(inner) <= 40 else (t, '')
    return t, ''


def discover(text, base):
    for m in re.finditer(r'<link\b[^>]*>', text[:200000], re.I):
        a = m.group(0)
        if re.search(r'rel=["\']?alternate', a, re.I) and re.search(r'(rss|atom)\+xml', a, re.I):
            h = re.search(r'href=["\']([^"\']+)', a)
            if h:
                return urljoin(base, html.unescape(h.group(1)))
    return ''


def parse_page(text, base, pattern):
    host = urlsplit(base).netloc
    seen, out = {}, []
    for m in re.finditer(r'<a\b([^>]*)>(.*?)</a>', text, re.S | re.I):
        h = re.search(r'href\s*=\s*["\']([^"\'#]+)', m.group(1))
        if not h:
            continue
        u = urljoin(base, html.unescape(h.group(1).strip()))
        if not u.startswith('http'):
            continue
        if pattern:
            if not re.search(pattern, u):
                continue
        else:
            p = urlsplit(u)
            if p.netloc != host or p.path.strip('/') == '' or u.rstrip('/') == base.rstrip('/'):
                continue
        hd = re.search(r'<(h[1-4])\b[^>]*>(.*?)</\1>', m.group(2), re.S | re.I) or re.search(r'class=["\'][^"\']*\btitle\b[^"\']*["\'][^>]*>(.*?)</', m.group(2), re.S | re.I)
        t = clean(hd.group(hd.lastindex) if hd else m.group(2))   # カードの中に見出しの欄があればそれだけ使う（リード文を混ぜない）
        if len(t) < (6 if pattern else 14):
            continue
        k = canon(u)
        if k in seen:   # 同じ記事のリンクが何度か出てくるときは、いちばん長い見出しを使う（「…」で縮めた欄を避ける）
            if len(t) > len(seen[k]['t']):
                seen[k]['t'] = t[:200]
            continue
        seen[k] = {'u': u, 't': t[:200], 'd': 0, 's': ''}
        out.append(seen[k])
    return out[:120]


CUT = re.compile(r'(\.\.\.|…|‥)\s*$')


def page_title(u):
    """記事ページの og:title（なければ <title>）。読めなければ None"""
    try:
        text, _ = get(u)
    except Exception:
        return None
    m = re.search(r'<meta[^>]+property=["\']og:title["\'][^>]+content=["\']([^"\']+)', text) or re.search(r'<title>(.*?)</title>', text, re.S)
    return clean(m.group(1)) if m else None


def parse_newsall(text):
    """newsall.json の items（d=日付だけ・t・u・s・g）を読む。日付しかないので、今日の記事は見つけた時刻、
    前日以前は日付の正午にして nt=1（表示は日付だけ）にする"""
    jst = datetime.timezone(datetime.timedelta(hours=9))
    today = datetime.datetime.now(jst).strftime('%Y-%m-%d')
    out = []
    for x in json.loads(text).get('items', []):
        if not x.get('u') or not x.get('t') or not x.get('d'):
            continue
        if x['d'] >= today:
            d, nt = NOW, 0
        else:
            d, nt = int(datetime.datetime.strptime(x['d'] + ' 12:00', '%Y-%m-%d %H:%M').replace(tzinfo=jst).timestamp()), 1
        out.append({'u': x['u'], 't': x['t'], 'd': d, 's': x.get('s', ''), **({'g': x['g']} if x.get('g') else {}), **({'n': x['n']} if x.get('n') else {}), **({'nt': 1} if nt else {})})
    return out


def read_feed(f):
    """1つの購読先を読む。戻り値：(記事の一覧, 状態)"""
    st = {'at': NOW, 'ok': False}
    try:
        typ = f.get('type', 'auto')
        text, final = get(f['url'])
        if typ == 'newsall':   # アニメニュース検索（nzanke/anime-news-all）が公開している仕上がりの一覧をそのまま読む
            st['mode'] = 'newsall'
            items = parse_newsall(text)
            st['ok'], st['n'] = True, len(items)
            return items, st
        if typ == 'page' or (typ == 'auto' and not is_feed(text) and f.get('pattern')):
            st['mode'] = 'page'
            items = parse_page(text, final, f.get('pattern', ''))
        elif is_feed(text):
            st['mode'] = 'rss'
            items = parse_feed(text, final)
        else:
            alt = discover(text, final)
            if alt:
                st['mode'], st['resolved'] = 'rss', alt
                text, final = get(alt)
                items = parse_feed(text, final)
            else:
                st['mode'] = 'page'
                items = parse_page(text, final, f.get('pattern', ''))
        st['ok'], st['n'] = True, len(items)
        return items, st
    except Exception as e:
        st['err'] = str(e)[:200]
        return [], st


# ---- 記事ページのジャンル（section を指定した購読先だけ） ----
def page_section(u):
    """記事ページの JSON-LD の articleSection か、階層表示（BreadcrumbList）からジャンルを読む。読めなければ None"""
    try:
        text, _ = get(u)
    except Exception:
        return None
    for j in re.findall(r'<script[^>]*application/ld\+json[^>]*>(.*?)</script>', text, re.S):
        try:
            d = json.loads(j)
        except Exception:
            continue
        for x in (d if isinstance(d, list) else d.get('@graph', [d])):
            sec = x.get('articleSection') if isinstance(x, dict) else None
            if sec:
                return [t.strip() for t in (sec if isinstance(sec, list) else sec.split(',')) if t.strip()]
    for j in re.findall(r'<script[^>]*application/ld\+json[^>]*>(.*?)</script>', text, re.S):
        try:
            d = json.loads(j)
        except Exception:
            continue
        for x in (d if isinstance(d, list) else [d]):
            if isinstance(x, dict) and x.get('@type') == 'BreadcrumbList':
                names = [e.get('name') or (e.get('item') or {}).get('name') for e in x.get('itemListElement', [])]
                return [n for n in names if n and n not in ('HOME', 'TOP', 'ホーム', '記事')]
    m = re.search(r'BreadcrumbList.*?</(?:ol|ul)>', text, re.S)
    if m:
        names = [html.unescape(n).strip() for n in re.findall(r'itemprop="name">(.*?)<', m.group(0))]
        return [n for n in names if n and n not in ('HOME', 'TOP', 'ホーム', '記事')]
    return []


# ---- 同じ話題をまとめる ----
def norm(t):
    t = unicodedata.normalize('NFKC', t).lower()
    t = re.sub(r'[\[【<〈《][^\]】>〉》]{0,20}[\]】>〉》]', ' ', t)    # 【速報】【動画】などの飾り
    t = re.sub(r'\s[-|｜]\s[^-|｜]{1,25}$', '', t)                      # 末尾の「 - 媒体名」
    return re.sub(r'[^\w]', '', t)


def grams(t):
    n = norm(t)
    return {n[i:i + 2] for i in range(len(n) - 1)} if len(n) > 1 else {n}


def cluster(items):
    WIN = 48 * 3600
    order = sorted(items, key=lambda x: x['d'])
    cl = []            # [代表の番号, 最後の時刻, [(gram集合, feed, 媒体)]]
    index = {}         # gram -> まとまりの番号の集合
    for it in order:
        g = grams(it['t'])
        cnt = {}
        for x in g:
            for k in index.get(x, ()):
                cnt[k] = cnt.get(k, 0) + 1
        best, bs = None, 0.0
        for k, c in cnt.items():
            if c < 3 or it['d'] - cl[k][1] > WIN:
                continue
            for mg, mf, ms in cl[k][2]:
                if mf == it['f'] and ms == it.get('s', ''):
                    continue
                sc = 2 * len(g & mg) / (len(g) + len(mg))
                if sc > bs:
                    best, bs = k, sc
        if best is not None and bs >= 0.5:
            k = best
            cl[k][1] = max(cl[k][1], it['d'])
            cl[k][2].append((g, it['f'], it.get('s', '')))
        else:
            k = len(cl)
            cl.append([it['id'], it['d'], [(g, it['f'], it.get('s', ''))]])
        it['c'] = cl[k][0]
        for x in g:
            index.setdefault(x, set()).add(k)


def main():
    os.makedirs(os.path.dirname(ITEMS), exist_ok=True)
    old = json.load(open(ITEMS, encoding='utf-8'))['items'] if os.path.exists(ITEMS) else []
    store = {x['id']: x for x in old}
    status = json.load(open(STATUS, encoding='utf-8')) if os.path.exists(STATUS) else {}
    skip = json.load(open(SKIP, encoding='utf-8')) if os.path.exists(SKIP) else {}
    feeds = CFG['feeds']
    with cf.ThreadPoolExecutor(8) as ex:
        results = list(ex.map(read_feed, feeds))
    for f, (items, st) in zip(feeds, results):
        k = fid(f)
        prev = status.get(k, {})
        st['fails'] = 0 if st['ok'] else prev.get('fails', 0) + 1
        if st['ok']:
            st['last_ok'] = NOW
        elif prev.get('last_ok'):
            st['last_ok'] = prev['last_ok']
        added = 0
        sec = f.get('section')
        if sec:   # 新しい記事だけページを開いてジャンルを読み、keep に当たらないものは弾く
            new = [x for x in items if iid(x['u']) not in store and iid(x['u']) not in skip]
            with cf.ThreadPoolExecutor(5) as ex:
                gs = dict(zip([iid(x['u']) for x in new], ex.map(lambda x: page_section(x['u']), new)))
            keep = set(sec.get('keep', []))
            st['skipped'] = 0
        cut = [x for x in items if iid(x['u']) not in store and CUT.search(x['t'])][:20]
        if cut:   # 見出しが「…」で縮められている新着は、記事ページから完全な見出しを取る
            with cf.ThreadPoolExecutor(5) as ex:
                for x, t in zip(cut, ex.map(lambda x: page_title(x['u']), cut)):
                    if t:
                        x['t'] = t[:200]
        for x in items:
            i = iid(x['u'])
            if i in store:
                continue
            if sec:
                if i in skip:
                    continue
                g = gs.get(i)
                if g is None:      # ページが読めなかった：次回また試す
                    continue
                if not keep & set(g):
                    skip[i] = NOW; st['skipped'] += 1
                    continue
                x['g'] = g
            d = x['d'] if 0 < x['d'] <= NOW + 600 else NOW
            store[i] = {'id': i, 'f': k, 't': x['t'], 'u': x['u'], 's': x['s'], 'd': min(d, NOW), 'seen': NOW, **({'h': x['h']} if x.get('h') else {}), **({'g': x['g']} if x.get('g') else {}), **({'n': x['n']} if x.get('n') else {}), **({'nt': 1} if x.get('nt') else {})}
            added += 1
        st['added'] = added
        status[k] = st
        print(('○' if st['ok'] else '×'), f['name'], st.get('mode', ''), f"{st.get('n', 0)}件中 新着{added}件", st.get('err', ''))
    strip = {fid(f) for f in feeds if 'ceek.jp' in f['url'] or 'news.yahoo.co.jp/rss/media' in f['url']}
    for x in store.values():   # 以前に保存した見出しにも当てる
        if x['f'] in strip and not x['s']:
            x['t'], x['s'] = split_src(x['t'])
    live = {fid(f) for f in feeds}
    status = {k: v for k, v in status.items() if k in live}
    items = [x for x in store.values() if x['f'] in live and max(x['d'], x['seen']) >= NOW - KEEP]
    by = {}
    for x in sorted(items, key=lambda x: -x['d']):
        by.setdefault(x['f'], []).append(x)
    lim = {fid(f): int(f.get('max', PER_FEED)) for f in feeds}   # 購読先ごとの上限（max があればそれ）
    items = [x for k, v in by.items() for x in v[:lim.get(k, PER_FEED)]]
    cluster(items)
    items.sort(key=lambda x: -x['d'])
    json.dump({'updated': NOW, 'items': items}, open(ITEMS, 'w', encoding='utf-8'), ensure_ascii=False, separators=(',', ':'))
    json.dump(status, open(STATUS, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    skip = {k: v for k, v in skip.items() if v >= NOW - KEEP - 86400}
    json.dump(skip, open(SKIP, 'w', encoding='utf-8'), separators=(',', ':'))
    from collections import Counter
    multi = sum(1 for v in Counter(x['c'] for x in items).values() if v > 1)
    print('記事', len(items), '件／まとまった話題', multi, '件')


if __name__ == '__main__':
    main()
