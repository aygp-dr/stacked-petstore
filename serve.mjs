// Serves OUT under BASE on loopback only, as Pages would: dir -> index.html, else 404.html with 404.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const OUT = path.resolve(process.env.OUT || 'dist');
const BASE = process.env.BASE || '/';
const PORT = Number(process.env.PORT || 4173);
const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json' };

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  let file = null;
  if (url.pathname.startsWith(BASE)) {
    const candidate = path.join(OUT, decodeURIComponent(url.pathname.slice(BASE.length)));
    const withIndex = url.pathname.endsWith('/') ? path.join(candidate, 'index.html') : candidate;
    if (withIndex.startsWith(OUT) && fs.existsSync(withIndex) && fs.statSync(withIndex).isFile()) file = withIndex;
    else if (!url.pathname.endsWith('/') && fs.existsSync(path.join(candidate, 'index.html'))) { res.writeHead(301, { location: `${url.pathname}/` }); return res.end(); }
  }
  const status = file ? 200 : 404;
  file ||= path.join(OUT, '404.html');
  res.writeHead(status, { 'content-type': types[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}).listen(PORT, '127.0.0.1', () => console.log(`serving ${OUT} at http://127.0.0.1:${PORT}${BASE}`));
