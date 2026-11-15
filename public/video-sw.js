// Service worker de Beach Volley Analytics. Hace dos cosas:
//
// 1. APP SIN CONEXIÓN. Guarda en el equipo los archivos de la app (página, JS, CSS, iconos) para
//    que abra aunque no haya internet. La página le envía la lista de archivos de la versión
//    actual (/precache.json, generado en el build) con el mensaje `bva-precache`.
//      - Navegación: primero la red (siempre la versión más nueva); si no hay red, la copia.
//      - Archivos: primero la copia (los de /assets/ llevan un hash: nunca cambian).
//    No toca /api/, Supabase ni ninguna petición que no sea GET del mismo origen.
//
// 2. VIDEO LOCAL. Sirve el video que el entrenador abrió desde su equipo como si fuera una descarga normal:
// el reproductor pide rangos (/__localvideo/<token>) y aquí se responden trozo a trozo, pidiendo
// cada trozo a la página, que es la que tiene el archivo. Así un video de varios GB no llega
// entero de golpe al reproductor (en iPad eso lo deja trabado en "Cargando…").
//
const PREFIX = '/__localvideo/';
const SHELL = 'bva-shell-v1';
const INDEX = '/index.html';
const NAV_TIMEOUT_MS = 4000;
const CHUNK = 1024 * 1024; // 1 MB por trozo

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (event) => {
    const req = event.request;
    const url = new URL(req.url);
    if (url.origin !== self.location.origin) return;
    if (url.pathname.startsWith(PREFIX)) { event.respondWith(handle(event)); return; }
    if (req.method !== 'GET' || req.headers.has('range')) return;
    if (url.pathname.startsWith('/api/') || url.pathname === '/version.json' || url.pathname === '/precache.json') return;
    if (req.mode === 'navigate') { event.respondWith(navigation(req)); return; }
    event.respondWith(asset(req, url));
});

self.addEventListener('message', (event) => {
    if (event.data?.type === 'bva-precache' && Array.isArray(event.data.urls)) {
        event.waitUntil(precache(event.data.urls).catch(() => {}));
    }
});

// Guarda los archivos de la versión actual y borra los de versiones anteriores.
async function precache(urls) {
    const cache = await caches.open(SHELL);
    const wanted = new Set(urls.map(u => new URL(u, self.location.origin).pathname));
    const have = new Set((await cache.keys()).map(r => new URL(r.url).pathname));
    // La página siempre se refresca: es la que apunta a los archivos de esta versión.
    const tasks = [fetchInto(cache, '/', INDEX)];
    for (const path of wanted) {
        if (path !== INDEX && path !== '/' && !have.has(path)) tasks.push(fetchInto(cache, path, path));
    }
    await Promise.all(tasks);
    for (const path of have) {
        if (path !== INDEX && !wanted.has(path)) await cache.delete(path);
    }
}

async function fetchInto(cache, from, key) {
    try {
        const res = await fetch(from, { cache: 'no-cache' });
        if (res.ok) await cache.put(key, res);
    } catch { /* sin red: se intentará en la próxima carga */ }
}

// Página: red primero; si no responde (sin conexión o señal muy débil), la copia guardada.
async function navigation(req) {
    const cache = await caches.open(SHELL);
    const saved = await cache.match(INDEX);
    try {
        const res = await (saved
            ? Promise.race([fetch(req), new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), NAV_TIMEOUT_MS))])
            : fetch(req));
        if (saved && res.ok && (res.headers.get('content-type') || '').includes('text/html')) {
            cache.put(INDEX, res.clone()).catch(() => {});
        }
        return res;
    } catch (err) {
        if (saved) return saved;
        throw err;
    }
}

// Archivos: la copia si existe; si no, la red (y los de /assets/ se guardan al vuelo).
async function asset(req, url) {
    const cache = await caches.open(SHELL);
    const saved = await cache.match(url.pathname);
    if (saved) return saved;
    const res = await fetch(req);
    if (res.ok && url.pathname.startsWith('/assets/')) cache.put(url.pathname, res.clone()).catch(() => {});
    return res;
}

// Pregunta a una página y espera su respuesta (o null si no contesta a tiempo).
function ask(client, message, timeoutMs) {
    return new Promise((resolve) => {
        const channel = new MessageChannel();
        const timer = setTimeout(() => resolve(null), timeoutMs);
        channel.port1.onmessage = (e) => { clearTimeout(timer); resolve(e.data); };
        try { client.postMessage(message, [channel.port2]); } catch { clearTimeout(timer); resolve(null); }
    });
}

// Busca la pestaña que tiene abierto ese video.
async function findSource(token, clientId) {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const ordered = [...all.filter(c => c.id === clientId), ...all.filter(c => c.id !== clientId)];
    for (const client of ordered) {
        const info = await ask(client, { type: 'bva-video-info', token }, 3000);
        if (info && info.size > 0) return { client, size: info.size, type: info.type };
    }
    return null;
}

async function handle(event) {
    const token = decodeURIComponent(new URL(event.request.url).pathname.slice(PREFIX.length));
    const source = await findSource(token, event.clientId);
    if (!source) return new Response('', { status: 404 });
    const { client, size, type } = source;

    let start = 0;
    let end = size - 1;
    const range = /bytes=(\d*)-(\d*)/.exec(event.request.headers.get('range') || '');
    const partial = !!range && (range[1] !== '' || range[2] !== '');
    if (partial) {
        if (range[1] === '') start = Math.max(0, size - Number(range[2])); // últimos N bytes
        else {
            start = Number(range[1]);
            if (range[2] !== '') end = Math.min(Number(range[2]), size - 1);
        }
    }
    if (start >= size || start > end) {
        return new Response('', { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
    }

    let pos = start;
    let seq = 0;
    let cancelled = false;
    const body = new ReadableStream({
        async pull(controller) {
            if (pos > end) { controller.close(); return; }
            const to = Math.min(pos + CHUNK, end + 1);
            // La página puede demorar la respuesta para no adelantarse demasiado a la reproducción.
            const buf = await ask(client, { type: 'bva-video-read', token, start: pos, end: to, seq: seq++ }, 90000);
            if (cancelled) return;
            if (!buf || !buf.byteLength) { controller.error(new Error('No se pudo leer el video')); return; }
            pos += buf.byteLength;
            controller.enqueue(new Uint8Array(buf));
            if (pos > end) controller.close();
        },
        cancel() { cancelled = true; },
    });

    const headers = {
        'Content-Type': type || 'video/mp4',
        'Content-Length': String(end - start + 1),
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store',
    };
    if (partial) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    return new Response(body, { status: partial ? 206 : 200, headers });
}
