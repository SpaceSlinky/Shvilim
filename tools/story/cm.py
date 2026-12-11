#!/usr/bin/env python3
"""Small research helper for Wikimedia Commons / Wikipedia (works through the sandbox proxy; the action API is rate-limited, so this uses HTML search + REST + thumbnails).

  cm.py search "<query>" [n]            -> file titles from Commons full-text search (bitmap files)
  cm.py near <lat> <lon> [radius_m] [n] -> file titles with coordinates near a point
  cm.py sheet <out.jpg> "<File:..>" ... -> contact sheet (numbered thumbnails) for visual review; prints index -> title
  cm.py thumb "<File:..>" <out.jpg> [width]   -> one thumbnail (width 500 or 960)
  cm.py cats "<File:..>"                -> categories + description of a file (from its HTML page)
  cm.py wp <lang> "<Article title>"     -> plain text of a Wikipedia article (REST)
"""
import sys, re, time, hashlib, html, io, urllib.parse, subprocess

UA = 'trail-app-dev/1.0 (research script; low volume)'


def get(url, binary=False, tries=6):
    for k in range(tries):
        p = subprocess.run(['curl', '-sS', '-m', '30', '-A', UA, '-w', '\n%{http_code}', url], capture_output=True)
        body, _, code = p.stdout.rpartition(b'\n')
        code = code.decode().strip()
        if code == '200':
            return body if binary else body.decode('utf-8', 'replace')
        if code in ('429', '503', '000'):
            time.sleep(3 + 4 * k)
            continue
        raise SystemExit(f'HTTP {code} for {url}')
    raise SystemExit(f'rate-limited: {url}')


def titles_from(htmltext):
    out = []
    for t in re.findall(r'title="(File:[^"]*)"', htmltext):
        t = html.unescape(t)
        if '(page does not exist)' in t or t in out:
            continue
        out.append(t)
    return out


def search(q, n=40):
    u = 'https://commons.wikimedia.org/w/index.php?' + urllib.parse.urlencode({'search': q + ' filetype:bitmap', 'ns6': 1, 'fulltext': 1, 'limit': n})
    return titles_from(get(u))


def thumb_url(title, w=500):
    name = title.split(':', 1)[1].replace(' ', '_')
    h = hashlib.md5(name.encode()).hexdigest()
    q = urllib.parse.quote(name)
    ext = name.rsplit('.', 1)[-1].lower()
    suf = '.png' if ext in ('svg', 'tif', 'tiff') else ''
    return f'https://upload.wikimedia.org/wikipedia/commons/thumb/{h[0]}/{h[:2]}/{q}/{w}px-{q}{suf}'


def thumb(title, w=500):
    return get(thumb_url(title, w), binary=True)


def main():
    a = sys.argv[1:]
    if not a:
        print(__doc__); return
    cmd = a[0]
    if cmd == 'search':
        for t in search(a[1], int(a[2]) if len(a) > 2 else 40): print(t)
    elif cmd == 'near':
        r = a[3] if len(a) > 3 else '300'
        for t in search(f'nearcoord:{r}m,{a[1]},{a[2]}', int(a[4]) if len(a) > 4 else 40): print(t)
    elif cmd == 'thumb':
        open(a[2], 'wb').write(thumb(a[1], int(a[3]) if len(a) > 3 else 500))
    elif cmd == 'sheet':
        from PIL import Image, ImageDraw
        out, ts = a[1], a[2:]
        cell, cols = 250, 4
        ims = []
        for t in ts:
            try:
                im = Image.open(io.BytesIO(thumb(t))).convert('RGB'); im.thumbnail((cell, cell)); ims.append(im)
            except SystemExit as e:
                print('skip', t, e); ims.append(None)
            time.sleep(0.4)
        rows = (len(ims) + cols - 1) // cols
        sh = Image.new('RGB', (cols * cell, rows * cell), 'white')
        d = ImageDraw.Draw(sh)
        for i, im in enumerate(ims):
            x, y = (i % cols) * cell, (i // cols) * cell
            if im: sh.paste(im, (x + (cell - im.width) // 2, y + (cell - im.height) // 2))
            d.rectangle([x, y, x + 34, y + 24], fill='black'); d.text((x + 6, y + 6), str(i), fill='yellow')
        sh.save(out, quality=85)
        for i, t in enumerate(ts): print(i, t)
    elif cmd == 'cats':
        t = get('https://commons.wikimedia.org/wiki/' + urllib.parse.quote(a[1].replace(' ', '_')))
        print('categories:', [html.unescape(c) for c in re.findall(r'title="Category:([^"]*)"', t)][:30])
        m = re.search(r'class="description[^"]*"[^>]*>(.*?)</div>', t, re.S)
        if m: print('description:', re.sub(r'<[^>]+>', '', m.group(1)).strip()[:600])
        m = re.search(r'(\d+\.\d+)°?\s*N.*?(\d+\.\d+)°?\s*E', re.sub(r'<[^>]+>', ' ', t))
        if m: print('coords:', m.group(1), m.group(2))
    elif cmd == 'wp':
        lang, title = a[1], a[2]
        t = get(f'https://{lang}.wikipedia.org/api/rest_v1/page/html/' + urllib.parse.quote(title.replace(' ', '_'), safe=''))
        t = re.sub(r'<(style|script)[^>]*>.*?</\1>', '', t, flags=re.S)
        t = re.sub(r'<(p|li|h[1-6]|tr|br)[^>]*>', '\n', t)
        t = html.unescape(re.sub(r'<[^>]+>', '', t))
        print(re.sub(r'\n\s*\n+', '\n\n', t).strip())
    else:
        print(__doc__)


if __name__ == '__main__':
    main()
