// Trabajo sin conexión: respaldo local, copia de los partidos y sincronización.
//
// 1. PENDIENTES. Cada cambio del partido se guarda primero en el dispositivo y después se sube a
//    Supabase. Sin conexión queda pendiente y se reintenta solo: al volver la señal, cada cierto
//    tiempo, al reabrir el partido o al entrar a "Mis partidos". También los partidos CREADOS sin
//    conexión (`isNew`): se insertan en el servidor en la primera subida.
//    Cada subida envía el partido completo (sets, marcador, acciones, estado), por lo que basta
//    con guardar la última versión: no hace falta una cola de operaciones.
//
// 2. COPIAS. Los partidos ya subidos también quedan guardados en el dispositivo (completos, con
//    acciones y tiempos de video) para abrirlos, ver Tendencias y reproducir clips sin internet.
//
// Los pendientes viven en IndexedDB (sin el tope de ~5 MB de localStorage), con un espejo en
// memoria para leerlos de forma síncrona y una segunda copia en localStorage mientras quepa
// (se escribe al instante: protege el último toque si la pestaña se cierra de golpe).
import { supabase } from './supabase';
import { idbSet, idbDel, idbGet, idbBatch, idbEntries, requestPersistence } from './localStore';
import { rowToMatch, isNetworkError, isOffline, withTimeout } from './matchFormat';

const PREFIX = 'bva:pending:';
const keyFor = (userId, matchId) => `${userId}:${matchId}`;
const lsKey = (key) => `${PREFIX}${key}`;
const PUSH_TIMEOUT_MS = 12000;

// Aviso a la interfaz (indicador de estado, Mis partidos) cuando cambia algo guardado.
const EVENT = 'bva:sync';
const notify = (detail) => window.dispatchEvent(new CustomEvent(EVENT, { detail }));
export function onSyncChange(fn) {
    const handler = (e) => fn(e.detail);
    window.addEventListener(EVENT, handler);
    return () => window.removeEventListener(EVENT, handler);
}

// ───────────────────────── Pendientes ─────────────────────────

const pendingMap = new Map(); // key → entry
let ready = false;

function readLS(key) {
    try { return JSON.parse(localStorage.getItem(lsKey(key))); } catch { return null; }
}
function listLS() {
    const out = [];
    try {
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (!k?.startsWith(PREFIX)) continue;
            const e = readLS(k.slice(PREFIX.length));
            if (e?.match) out.push({ key: k.slice(PREFIX.length), value: e });
        }
    } catch { /* sin almacenamiento */ }
    return out;
}

// Carga los pendientes guardados (antes de pintar la app). Une IndexedDB y localStorage:
// gana la versión más reciente de cada partido.
let initPromise = null;
export function initOfflineStore() {
    if (!initPromise) {
        initPromise = (async () => {
            const fromDb = await idbEntries('pending');
            for (const { key, value } of [...fromDb, ...listLS()]) {
                const cur = pendingMap.get(key);
                if (value?.match && (!cur || value.savedAt > cur.savedAt)) pendingMap.set(key, value);
            }
            // Lo que solo estaba en localStorage (versiones anteriores de la app) pasa a IndexedDB.
            const inDb = new Map(fromDb.map(e => [e.key, e.value?.savedAt]));
            await idbBatch([...pendingMap].filter(([k, v]) => inDb.get(k) !== v.savedAt)
                .map(([key, value]) => ({ store: 'pending', key, value })));
            ready = true;
            if (pendingMap.size) requestPersistence();
        })().catch(() => { ready = true; });
    }
    return initPromise;
}

const read = (key) => pendingMap.get(key) ?? (ready ? null : readLS(key));

function persist(key, entry) {
    pendingMap.set(key, entry);
    idbSet('pending', key, entry);
    try { localStorage.setItem(lsKey(key), JSON.stringify(entry)); } catch { /* lleno: queda en IndexedDB */ }
}

// Guarda en el dispositivo la última versión del partido (formato de MatchContext).
export function savePending(userId, match) {
    if (!userId || !match?.id) return false;
    const key = keyFor(userId, match.id);
    const prev = read(key);
    const entry = { userId, matchId: match.id, savedAt: Date.now(), match };
    if (prev?.isNew) { entry.isNew = true; entry.row = prev.row; } // aún no existe en el servidor
    persist(key, entry);
    notify({ matchId: match.id, pending: true });
    return true;
}

// Partido creado sin conexión: `row` es la fila a insertar en el servidor cuando haya señal.
export function savePendingNew(userId, row, match) {
    if (!userId || !row?.id) return false;
    persist(keyFor(userId, row.id), { userId, matchId: row.id, savedAt: Date.now(), match, isNew: true, row });
    requestPersistence();
    notify({ matchId: row.id, pending: true });
    return true;
}

export const getPending = (userId, matchId) => (userId && matchId ? read(keyFor(userId, matchId)) : null);

export function clearPending(userId, matchId, savedAt = null) {
    const key = keyFor(userId, matchId);
    const cur = read(key);
    // Si mientras se subía hubo otro cambio, no borrar la versión nueva.
    if (savedAt != null && cur && cur.savedAt !== savedAt) return;
    pendingMap.delete(key);
    idbDel('pending', key);
    try { localStorage.removeItem(lsKey(key)); } catch { /* sin almacenamiento */ }
    notify({ matchId, pending: false });
}

export function listPending(userId) {
    if (!userId) return [];
    const source = ready ? [...pendingMap].map(([key, value]) => ({ key, value })) : listLS();
    return source.filter(e => e.key.startsWith(`${userId}:`) && e.value?.match).map(e => e.value);
}

// El partido ya existe en el servidor: las siguientes subidas son actualizaciones.
function markInserted(userId, matchId) {
    const key = keyFor(userId, matchId);
    const cur = read(key);
    if (!cur?.isNew) return;
    const { isNew: _isNew, row: _row, ...rest } = cur;
    persist(key, rest);
}

// "Sin filas" también ocurre si la sesión caducó (RLS oculta todo). Solo se da un partido por
// borrado cuando hay una sesión válida: así nunca se descartan cambios por un problema de sesión.
export async function hasLiveSession() {
    try {
        const { data } = await withTimeout(supabase.auth.getSession(), 8000);
        return !!data?.session;
    } catch {
        return false;
    }
}
const isNoRows = (error) => error?.code === 'PGRST116'; // .single() sin filas: borrado o ajeno

function serverMessage(error) {
    const msg = error?.message || String(error);
    if (/row-level security/i.test(msg)) return 'Alcanzaste el límite mensual del plan Free: este partido está guardado en este equipo y se subirá al pasar a Pro o al cambiar de mes.';
    if (/operaciones por minuto/i.test(msg)) return 'Demasiadas operaciones seguidas. Se reintentará en un momento.';
    return msg;
}

// Una sola subida a la vez por partido.
const inFlight = new Map();

// Sube la versión pendiente de un partido. Devuelve { ok, offline, error }.
export function pushPending(userId, matchId) {
    const k = keyFor(userId, matchId);
    if (inFlight.has(k)) return inFlight.get(k);
    const run = (async () => {
        const entry = getPending(userId, matchId);
        if (!entry) return { ok: true };
        if (isOffline()) return { ok: false, offline: true };
        const m = entry.match;
        const state = { sets: m.sets, score: m.score, actions: m.actions, status: m.status || 'in_progress' };
        try {
            if (entry.isNew) {
                // La fecha de creación la pone el servidor.
                const { created_at: _createdAt, ...row } = entry.row;
                const { error, status } = await withTimeout(
                    supabase.from('matches').insert([{ ...row, ...state, user_id: userId }]).select('id').single(),
                    PUSH_TIMEOUT_MS,
                );
                // 23505 = ya existe: una subida anterior llegó pero se perdió la respuesta.
                if (error && error.code !== '23505') {
                    if (isNetworkError(error, status)) return { ok: false, offline: true, error: error.message };
                    return { ok: false, error: serverMessage(error) };
                }
                markInserted(userId, matchId);
                if (!error) {
                    clearPending(userId, matchId, entry.savedAt);
                    return { ok: true };
                }
            }
            const { error, status } = await withTimeout(
                supabase.from('matches')
                    .update({ ...state, updated_at: new Date(entry.savedAt).toISOString() })
                    .eq('id', matchId)
                    .eq('user_id', userId)
                    .select('id')
                    .single(),
                PUSH_TIMEOUT_MS,
            );
            if (error) {
                if (isNoRows(error)) {
                    if (!(await hasLiveSession())) return { ok: false, offline: true, error: 'Sesión caducada' };
                    clearPending(userId, matchId);
                    return { ok: false, error: 'El partido ya no existe.' };
                }
                if (isNetworkError(error, status)) return { ok: false, offline: true, error: error.message };
                return { ok: false, error: serverMessage(error) };
            }
            clearPending(userId, matchId, entry.savedAt);
            return { ok: true };
        } catch (err) {
            return { ok: false, offline: true, error: err?.message || String(err) };
        } finally {
            inFlight.delete(k);
        }
    })();
    inFlight.set(k, run);
    return run;
}

// Sube todo lo pendiente del usuario. Devuelve { synced, blocked }: cuántos partidos se subieron
// y, si el servidor rechazó alguno (no por falta de conexión), el motivo.
export async function syncAllPending(userId) {
    let synced = 0;
    let blocked = '';
    for (const e of listPending(userId)) {
        const res = await pushPending(userId, e.matchId);
        if (res.ok) synced++;
        else if (!res.offline && res.error && !blocked) blocked = res.error;
    }
    return { synced, blocked };
}

// Decide qué versión usar al abrir un partido: la del servidor o la guardada en el dispositivo.
// Gana la local si es posterior al último guardado del servidor (cambios sin subir).
export function pickNewer(pending, serverUpdatedAt) {
    if (!pending) return null;
    const server = serverUpdatedAt ? Date.parse(serverUpdatedAt) : 0;
    return pending.savedAt > server ? pending : null;
}

// ───────────────────────── Copias locales ─────────────────────────

// Versión de una copia con cambios hechos en este equipo (aún no coincide con el servidor).
const LOCAL_VERSION = 'local';

// Guarda la copia completa de un partido. `updatedAt` = `updated_at` del servidor al descargarlo.
export function cacheMatch(userId, match, updatedAt = LOCAL_VERSION) {
    if (!userId || !match?.id) return Promise.resolve(false);
    const key = keyFor(userId, match.id);
    return idbBatch([
        { store: 'matches', key, value: match },
        { store: 'matchMeta', key, value: { updatedAt } },
    ]);
}

export const getCachedMatch = (userId, matchId) =>
    (userId && matchId ? idbGet('matches', keyFor(userId, matchId)) : Promise.resolve(null));

export function removeCachedMatch(userId, matchId) {
    const key = keyFor(userId, matchId);
    return idbBatch([{ store: 'matches', key }, { store: 'matchMeta', key }]);
}

// Datos sueltos por usuario (lista de Mis partidos, torneos).
export const cacheValue = (userId, name, value) =>
    (userId ? idbSet('kv', `${userId}:${name}`, value) : Promise.resolve(false));
export const getCachedValue = (userId, name) =>
    (userId ? idbGet('kv', `${userId}:${name}`) : Promise.resolve(null));

// Ids de los partidos con copia en este equipo → versión guardada.
async function cachedVersions(userId) {
    const prefix = `${userId}:`;
    const metas = await idbEntries('matchMeta', prefix);
    return new Map(metas.map(e => [e.key.slice(prefix.length), e.value?.updatedAt]));
}

export async function countCached(userId, ids) {
    if (!userId) return 0;
    const have = await cachedVersions(userId);
    return ids.filter(id => have.has(id)).length;
}

const BATCH = 6;
let prefetching = null;

// Descarga en segundo plano los partidos que aún no tienen copia al día en este equipo
// (`rows` = lista de Mis partidos, con id y updated_at; los más recientes primero).
export function prefetchMatches(userId, rows) {
    if (!userId || !rows?.length || isOffline()) return Promise.resolve();
    if (prefetching) return prefetching;
    prefetching = (async () => {
        const have = await cachedVersions(userId);
        const listed = new Set(rows.map(r => r.id));
        // Copias de partidos que ya no existen (borrados desde otro equipo).
        const stale = [...have.keys()].filter(id => !listed.has(id) && !getPending(userId, id));
        await idbBatch(stale.flatMap(id => [
            { store: 'matches', key: keyFor(userId, id) }, { store: 'matchMeta', key: keyFor(userId, id) },
        ]));

        const todo = rows.filter(r => have.get(r.id) !== r.updated_at && !getPending(userId, r.id)).map(r => r.id);
        if (todo.length) requestPersistence();
        for (let i = 0; i < todo.length; i += BATCH) {
            if (isOffline()) break;
            const { data, error } = await withTimeout(
                supabase.from('matches').select('*').eq('user_id', userId).in('id', todo.slice(i, i + BATCH)),
                20000,
            );
            if (error || !data) break;
            for (const row of data) {
                // Si entre tanto hubo cambios locales, no pisarlos con la versión del servidor.
                if (!getPending(userId, row.id)) await cacheMatch(userId, rowToMatch(row), row.updated_at);
            }
            notify({ cache: true });
            await new Promise(r => setTimeout(r, 150));
        }
    })().catch(() => {}).finally(() => { prefetching = null; });
    return prefetching;
}

// Al cerrar sesión: borra las copias y listas de ese usuario. Los pendientes NO se tocan
// (son trabajo sin subir) y se suben cuando el mismo usuario vuelve a entrar.
export async function clearUserCache(userId) {
    if (!userId) return;
    const prefix = `${userId}:`;
    const ops = [];
    for (const store of ['matches', 'matchMeta', 'kv']) {
        for (const { key } of await idbEntries(store, prefix)) ops.push({ store, key });
    }
    await idbBatch(ops);
}
