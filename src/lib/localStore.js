// Almacenamiento local grande (IndexedDB) para trabajar sin conexión.
//
// localStorage solo admite ~5 MB en total; aquí caben los partidos completos con sus acciones.
// Todo falla "en silencio": si el navegador bloquea IndexedDB (modo privado antiguo, disco lleno),
// las funciones devuelven null/false y la app sigue funcionando solo con conexión.
const DB_NAME = 'bva-offline';
const DB_VERSION = 1;

// pending   → cambios sin subir            (clave `${userId}:${matchId}`)
// matches   → copia completa de un partido (clave `${userId}:${matchId}`)
// matchMeta → versión de cada copia        (misma clave → { updatedAt })
// kv        → listas y datos sueltos       (clave libre)
export const STORES = ['pending', 'matches', 'matchMeta', 'kv'];

let dbPromise = null;
function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve) => {
        try {
            if (typeof indexedDB === 'undefined') { resolve(null); return; }
            const req = indexedDB.open(DB_NAME, DB_VERSION);
            req.onupgradeneeded = () => {
                for (const name of STORES) {
                    if (!req.result.objectStoreNames.contains(name)) req.result.createObjectStore(name);
                }
            };
            req.onsuccess = () => {
                // Otra pestaña con una versión más nueva de la app: soltar la conexión.
                req.result.onversionchange = () => { req.result.close(); dbPromise = null; };
                resolve(req.result);
            };
            req.onerror = () => resolve(null);
            req.onblocked = () => resolve(null);
        } catch {
            resolve(null);
        }
    });
    return dbPromise;
}

// Ejecuta `work(tx)` en una transacción y resuelve con su resultado al confirmarse.
async function run(stores, mode, work) {
    const db = await openDb();
    if (!db) return null;
    return new Promise((resolve) => {
        try {
            const tx = db.transaction(stores, mode);
            let result = null;
            tx.oncomplete = () => resolve(result);
            tx.onerror = () => resolve(null);
            tx.onabort = () => resolve(null);
            work(tx, (value) => { result = value; });
        } catch {
            resolve(null);
        }
    });
}

export const idbGet = (store, key) => run([store], 'readonly', (tx, done) => {
    const req = tx.objectStore(store).get(key);
    req.onsuccess = () => done(req.result ?? null);
});

export const idbSet = async (store, key, value) =>
    (await run([store], 'readwrite', (tx, done) => { tx.objectStore(store).put(value, key); done(true); })) === true;

export const idbDel = (store, key) => run([store], 'readwrite', (tx) => { tx.objectStore(store).delete(key); });

// Varias escrituras/borrados en una sola transacción: [{ store, key, value }] (value undefined = borrar).
export const idbBatch = async (ops) => {
    if (!ops.length) return true;
    const stores = [...new Set(ops.map(o => o.store))];
    return (await run(stores, 'readwrite', (tx, done) => {
        for (const o of ops) {
            if (o.value === undefined) tx.objectStore(o.store).delete(o.key);
            else tx.objectStore(o.store).put(o.value, o.key);
        }
        done(true);
    })) === true;
};

// Todas las entradas cuya clave empieza por `prefix`: [{ key, value }].
export const idbEntries = async (store, prefix = '') => (await run([store], 'readonly', (tx, done) => {
    const out = [];
    const range = prefix ? IDBKeyRange.bound(prefix, `${prefix}￿`) : undefined;
    const req = tx.objectStore(store).openCursor(range);
    req.onsuccess = () => {
        const cur = req.result;
        if (!cur) { done(out); return; }
        out.push({ key: cur.key, value: cur.value });
        cur.continue();
    };
})) || [];

// Pide al navegador que no borre estos datos si el equipo se queda sin espacio.
export function requestPersistence() {
    try { navigator.storage?.persist?.().catch(() => {}); } catch { /* no disponible */ }
}
