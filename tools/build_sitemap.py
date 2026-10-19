# -*- coding: utf-8 -*-
"""Rebuild the XML sitemaps from the pages in site/.

    python tools/build_sitemap.py

A page is listed when site/<path>/index.html exists, it is not shadowed by a vercel.json
redirect, its canonical is its own URL and it has no robots noindex.

<lastmod> is the date of the last commit that changed the page's main content: the visible
text of <main>, minus header/nav/footer, the $99 offer blocks, scripts, styles and comments.
Site-wide boilerplate commits (tracker script, footer links, meta tags, JSON-LD) therefore
don't move every URL to the same day. A content change that isn't committed yet counts as today.

Writes sitemap-1.xml and page-sitemap.xml (same urlset) plus the sitemap.xml and
sitemap_index.xml indexes that point at them.
"""
import datetime, html, io, json, os, re, subprocess

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SITE = os.path.join(ROOT, 'site')
ORIGIN = 'https://arizonachimneypros.com'
TODAY = datetime.date.today().isoformat()
STRIP = [r'<!--\s*acp-offer:([a-z0-9-]+)\s*-->.*?<!--\s*/acp-offer:\1\s*-->',
         r'<(script|style|header|nav|footer|svg|noscript)\b[^>]*>.*?</\1>',
         r'<!--.*?-->']


def main_text(h):
    m = re.search(r'<main\b.*?</main>', h, re.S) or re.search(r'<body\b.*?</body>', h, re.S)
    body = m.group(0) if m else h
    for pat in STRIP:
        body = re.sub(pat, ' ', body, flags=re.S | re.I)
    return ' '.join(html.unescape(re.sub(r'<[^>]+>', ' ', body)).split())


class Git:
    def __init__(self):
        self.cat = subprocess.Popen(['git', '-C', ROOT, 'cat-file', '--batch'], stdin=subprocess.PIPE, stdout=subprocess.PIPE)

    def log(self, path):
        out = subprocess.run(['git', '-C', ROOT, 'log', '--format=%H %cI', '--', path], capture_output=True, check=True).stdout.decode()
        return [l.split() for l in out.splitlines() if l.strip()]

    def show(self, sha, path):
        self.cat.stdin.write(f'{sha}:{path}\n'.encode()); self.cat.stdin.flush()
        head = self.cat.stdout.readline().split()
        if head[-1] == b'missing':
            return None
        data = self.cat.stdout.read(int(head[2])); self.cat.stdout.read(1)
        return data.decode('utf-8', 'surrogateescape')


def lastmod(git, rel, current):
    commits = git.log('site/' + rel)
    texts = [main_text(git.show(sha, 'site/' + rel) or '') for sha, _ in commits]
    if not commits or current != texts[0]:
        return TODAY
    for i, (_, when) in enumerate(commits):
        if i + 1 == len(commits) or texts[i] != texts[i + 1]:
            return when[:10]


def pages():
    redirects = {r['source'] for r in json.load(io.open(os.path.join(SITE, 'vercel.json'), encoding='utf-8')).get('redirects', [])}
    for root, dirs, files in os.walk(SITE):
        dirs[:] = [d for d in dirs if d not in ('wp-content', 'wp-includes', '_static', 'api')]
        if 'index.html' not in files:
            continue
        rel = os.path.relpath(os.path.join(root, 'index.html'), SITE).replace(os.sep, '/')
        url = '/' + rel[:-len('index.html')]
        h = io.open(os.path.join(SITE, rel), encoding='utf-8', errors='surrogateescape').read()
        canon = re.search(r'<link rel="canonical" href="([^"]+)"', h)
        noindex = re.search(r'<meta name="robots" content="[^"]*noindex', h, re.I)
        if url in redirects or url.rstrip('/') in redirects or noindex or not canon or canon.group(1) != ORIGIN + url:
            print('  skip', url)
            continue
        yield url, rel, h


def write(name, text):
    io.open(os.path.join(SITE, name), 'w', encoding='utf-8', newline='\n').write(text)


def main():
    git = Git()
    rows = sorted(((url, lastmod(git, rel, main_text(h))) for url, rel, h in pages()), key=lambda r: (r[0] != '/', r[0]))
    urlset = ('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
              + ''.join(f' <url>\n  <loc>{ORIGIN}{u}</loc>\n  <lastmod>{d}</lastmod>\n </url>\n' for u, d in rows) + '</urlset>\n')
    newest = max(d for _, d in rows)
    for sm, child in (('sitemap-1.xml', 'sitemap.xml'), ('page-sitemap.xml', 'sitemap_index.xml')):
        write(sm, urlset)
        write(child, '<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
                     f' <sitemap>\n  <loc>{ORIGIN}/{sm}</loc>\n  <lastmod>{newest}</lastmod>\n </sitemap>\n</sitemapindex>\n')
    print(f'{len(rows)} URLs, newest lastmod {newest}')


if __name__ == '__main__':
    main()
