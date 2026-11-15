import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { supabase } from '../lib/supabase';
import { useAuth } from './useAuth';
import {
    listPending, getPending, clearPending, savePendingNew, onSyncChange,
    cacheMatch, removeCachedMatch, cacheValue, getCachedValue,
} from '../lib/offlineSync';
import { rowToMatch, countActions, isNetworkError, isOffline, withTimeout } from '../lib/matchFormat';

const FREE_MONTHLY_LIMIT = 2;

// Traduce errores del servidor (RLS / rate limit) a mensajes claros en español.
function friendlyError(error) {
    if (!error) return error;
    const msg = error.message || String(error);
    if (/operaciones por minuto/i.test(msg)) {
        return 'Estás haciendo demasiadas operaciones muy rápido. Espera un momento e inténtalo de nuevo.';
    }
    if (/row-level security|violates row-level security|RLS/i.test(msg)) {
        return 'Alcanzaste el límite mensual del plan Free (2 partidos). Actualiza a Pro para crear más.';
    }
    return msg;
}

// `columns` permite listar sin descargar las acciones de cada partido (ver Dashboard).
export function useMatchesDB({ autoFetch = true, columns = '*' } = {}) {
    const { user, isPaid } = useAuth();
    const [matches, setMatches]   = useState([]);
    // Si no hacemos fetch automático, no arrancamos en estado "loading".
    const [loading, setLoading]   = useState(autoFetch);
    const [error, setError]       = useState(null);
    // true = la lista viene de la copia guardada en este equipo (sin conexión).
    const [offline, setOffline]   = useState(false);
    const shown = useRef(false); // ya hay una lista en pantalla

    const fetchMatches = useCallback(async () => {
        if (!user) { setLoading(false); return; }
        setLoading(true);
        const cacheName = `list:${columns}`;
        // Primera carga: mostrar de inmediato la lista guardada en este equipo mientras responde
        // el servidor (con señal débil la respuesta puede tardar; sin señal, no llega).
        let cached = null;
        if (!shown.current) {
            cached = await getCachedValue(user.id, cacheName);
            if (cached) { shown.current = true; setMatches(cached); setLoading(false); }
        }
        let data = null;
        let error = null;
        if (isOffline()) {
            error = { message: 'Sin conexión' };
        } else {
            try {
                ({ data, error } = await withTimeout(
                    supabase.from('matches').select(columns).eq('user_id', user.id).order('created_at', { ascending: false }),
                    12000,
                ));
            } catch (err) {
                error = { message: err.message };
            }
        }

        if (error) {
            // Sin conexión: se queda la última lista guardada en este equipo.
            cached = cached || await getCachedValue(user.id, cacheName);
            if (cached) { shown.current = true; setMatches(cached); setError(null); }
            else setError(error.message);
            setOffline(true);
        } else {
            shown.current = true;
            setMatches(data || []);
            setError(null);
            setOffline(false);
            cacheValue(user.id, cacheName, data || []);
        }
        setLoading(false);
    }, [user, columns]);

    // autoFetch=false evita un SELECT innecesario cuando el hook se usa solo
    // para mutaciones (ej. MatchApp solo necesita updateMatch).
    useEffect(() => { if (autoFetch) fetchMatches(); }, [autoFetch, fetchMatches]);

    // Al volver la conexión, refrescar la lista desde el servidor.
    useEffect(() => {
        if (!autoFetch || !offline) return;
        window.addEventListener('online', fetchMatches);
        return () => window.removeEventListener('online', fetchMatches);
    }, [autoFetch, offline, fetchMatches]);

    // Lo guardado en este equipo y aún sin subir se refleja en la lista: los partidos creados
    // sin conexión aparecen, y los editados muestran su marcador y estado actuales.
    const [pendingTick, setPendingTick] = useState(0);
    useEffect(() => onSyncChange((d) => { if (!d?.cache) setPendingTick(t => t + 1); }), []);
    const serverMatches = matches;
    const merged = useMemo(() => {
        const pending = listPending(user?.id);
        if (!pending.length) return serverMatches;
        const byId = new Map(pending.map(e => [e.matchId, e]));
        const local = (e, base) => ({
            ...base,
            sets: e.match.sets,
            score: e.match.score,
            status: e.match.status || 'in_progress',
            action_count: countActions(e.match.actions),
            updated_at: new Date(e.savedAt).toISOString(),
        });
        const known = new Set(serverMatches.map(m => m.id));
        const created = pending.filter(e => e.isNew && e.row && !known.has(e.matchId))
            .sort((a, b) => (b.row.created_at || '').localeCompare(a.row.created_at || ''))
            .map(e => local(e, { ...e.row, unsynced: true }));
        return [...created, ...serverMatches.map(m => (byId.has(m.id) ? local(byId.get(m.id), m) : m))];
        // pendingTick: recalcular cuando cambia lo pendiente.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [serverMatches, user?.id, pendingTick]);

    // Partidos del mes actual (para límite Free).
    // Usa UTC para coincidir con la política RLS del servidor: date_trunc('month', created_at).
    const matchesThisMonth = merged.filter(m => {
        const created = new Date(m.created_at);
        const now = new Date();
        return created.getUTCMonth() === now.getUTCMonth() && created.getUTCFullYear() === now.getUTCFullYear();
    });

    const canCreateMatch = isPaid || matchesThisMonth.length < FREE_MONTHLY_LIMIT;
    const monthlyUsed    = matchesThisMonth.length;

    const createMatch = useCallback(async (matchData) => {
        if (!canCreateMatch) return { error: 'Límite mensual alcanzado. Actualiza a Pro.' };
        // El id se genera aquí: si la respuesta del servidor se pierde, el reintento no duplica.
        const row = { ...matchData, id: crypto.randomUUID(), user_id: user.id, status: 'in_progress' };
        if (!isOffline()) {
            try {
                const { data, error, status } = await withTimeout(
                    supabase.from('matches').insert([row]).select().single(),
                    10000,
                );
                if (!error) {
                    setMatches(prev => [data, ...prev]);
                    cacheMatch(user.id, rowToMatch(data), data.updated_at);
                    return { data, error: null };
                }
                if (!isNetworkError(error, status)) return { data: null, error: friendlyError(error) };
            } catch { /* sin respuesta: se crea en este equipo */ }
        }
        // Sin conexión: el partido se crea en este equipo y se sube solo cuando vuelva la señal.
        const now = new Date().toISOString();
        const localRow = { ...row, created_at: now, updated_at: now, action_count: 0 };
        const match = rowToMatch(localRow);
        savePendingNew(user.id, { ...row, created_at: now }, match);
        cacheMatch(user.id, match);
        return { data: localRow, error: null, offline: true };
    }, [canCreateMatch, user]);

    const updateMatch = useCallback(async (id, matchData) => {
        if (!user) return { error: 'No autenticado' };
        const { data, error } = await supabase
            .from('matches')
            .update({ ...matchData, updated_at: new Date().toISOString() })
            .eq('id', id)
            .eq('user_id', user.id)
            .select()
            .single();
        if (!error) setMatches(prev => prev.map(m => m.id === id ? data : m));
        return { data, error: error ? friendlyError(error) : null };
    }, [user]);

    const deleteMatch = useCallback(async (id) => {
        if (!user) return { error: 'No autenticado' };
        // Partido creado sin conexión que aún no se subió: solo existe en este equipo.
        if (getPending(user.id, id)?.isNew && isOffline()) {
            clearPending(user.id, id);
            removeCachedMatch(user.id, id);
            return { error: null };
        }
        let error = null;
        try {
            ({ error } = await withTimeout(
                supabase.from('matches').delete().eq('id', id).eq('user_id', user.id),
                12000,
            ));
        } catch (err) {
            error = { message: err.message };
        }
        if (error) {
            return { error: isNetworkError(error) ? 'Sin conexión: no se puede borrar ahora. Inténtalo cuando vuelva la señal.' : friendlyError(error) };
        }
        setMatches(prev => prev.filter(m => m.id !== id));
        removeCachedMatch(user.id, id);
        return { error: null };
    }, [user]);

    return {
        matches: merged,
        offline,
        loading,
        error,
        canCreateMatch,
        monthlyUsed,
        monthlyLimit: FREE_MONTHLY_LIMIT,
        createMatch,
        updateMatch,
        deleteMatch,
        refetch: fetchMatches,
    };
}
