#!/usr/bin/env node
/**
 * Serve the pages of this folder, and the libraries they load, from this machine only.
 *
 *     node serve.mjs            # http://localhost:4220/
 *     node serve.mjs 4225       # another port
 *
 * The libraries are read from this folder's node_modules (`npm install` here first), so a page
 * loads nothing from the network: `/vendor/<name>/…` is a folder of an installed package.
 *
 * It listens on 127.0.0.1 only, and gives its address as `localhost`: Babylon.js refuses to set
 * up WebXR on an `http:` page whose host name is anything else.
 */

import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));

/** Where each address prefix is read from. The first that fits wins. */
const ROOTS = [
  ['/vendor/aframe/', join(here, 'node_modules/aframe/dist')],
  ['/vendor/babylonjs/', join(here, 'node_modules/babylonjs')],
  ['/vendor/playcanvas/', join(here, 'node_modules/playcanvas/build')],
  ['/', join(here, 'pages')],
];

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.map': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.glb': 'model/gltf-binary',
  '.wasm': 'application/wasm',
};

/** The file an address stands for, or null. */
function resolve(path) {
  for (const [prefix, root] of ROOTS) {
    if (!path.startsWith(prefix)) continue;
    const file = normalize(join(root, decodeURIComponent(path.slice(prefix.length))));
    // Nothing outside the folder, whatever the address says.
    if (file !== root && !file.startsWith(root + sep)) return null;
    if (!existsSync(file)) return null;
    if (statSync(file).isDirectory()) {
      const index = join(file, 'index.html');
      return existsSync(index) ? index : null;
    }
    return file;
  }
  return null;
}

/**
 * Start the server. Port 0 takes any free port. Resolves with the address and a function that
 * stops it; `requests` lists every path asked for, for a test that wants to know.
 */
export function startServer({ port = 4220, host = '127.0.0.1' } = {}) {
  const requests = [];
  const server = createServer((request, response) => {
    const path = (request.url ?? '/').split('?')[0];
    requests.push(path);
    // A browser asks for this by itself. There is none: say so without an error in the console.
    if (path === '/favicon.ico') {
      response.writeHead(204).end();
      return;
    }
    let file = null;
    try {
      file = resolve(path);
    } catch {
      // An address that cannot be decoded names no file.
    }
    if (!file) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      response.end(`Nothing at ${path}. Has "npm install" been run in compat/?`);
      return;
    }
    // A folder is asked for with a slash at its end, so that the page's own addresses resolve.
    if (file.endsWith(`${sep}index.html`) && !path.endsWith('/') && !path.endsWith('.html')) {
      response.writeHead(302, { location: `${path}/` }).end();
      return;
    }
    response.writeHead(200, {
      'content-type': TYPES[extname(file)] ?? 'application/octet-stream',
      'cache-control': 'no-store',
    });
    createReadStream(file).pipe(response);
  });
  return new Promise((done, failed) => {
    server.once('error', failed);
    server.listen(port, host, () => {
      const address = server.address();
      done({
        url: `http://${host === '127.0.0.1' ? 'localhost' : host}:${address.port}/`,
        requests,
        close: () =>
          new Promise((closed) => {
            server.close(() => closed());
            server.closeAllConnections();
          }),
      });
    });
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.argv[2] ?? process.env.PORT ?? 4220);
  const { url } = await startServer({ port });
  console.log(`Serving the compatibility pages at ${url}`);
}
