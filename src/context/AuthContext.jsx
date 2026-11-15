import React, { useEffect, useState, useCallback } from 'react';
import { supabase } from '../lib/supabase';
import { AuthContext } from '../hooks/useAuth';
import { clearUserCache } from '../lib/offlineSync';

// ── Sin conexión ──────────────────────────────────────────────────────────────
// El token de acceso dura ~1 hora. Si la app se abre sin internet con el token vencido,
// Supabase no puede renovarlo y getSession() devuelve "sin sesión" (tras ~25 s de reintentos),
// aunque la sesión siga guardada en el equipo. Para poder trabajar en la cancha usamos esa
// sesión guardada: Supabase la borra él mismo cuando de verdad deja de valer (cierre de sesión
// o renovación rechazada por el servidor), así que mientras exista, el usuario sigue dentro.
const SESSION_KEY = (() => {
    try { return `sb-${new URL(import.meta.env.VITE_SUPABASE_URL).hostname.split('.')[0]}-auth-token`; }
    catch { return ''; }
})();
function readStoredSession() {
    try {
        const s = JSON.parse(localStorage.getItem(SESSION_KEY));
        return s?.user?.id && s.refresh_token ? s : null;
    } catch {
        return null;
    }
}

// Última suscripción conocida, para que las funciones PRO (Video) sigan disponibles sin internet.
// Vale 30 días sin verificar; con conexión siempre manda lo que diga el servidor.
const SUB_KEY = (userId) => `bva:sub:${userId}`;
const SUB_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
function readSubCache(userId) {
    try {
        const c = JSON.parse(localStorage.getItem(SUB_KEY(userId)));
        return c?.sub && Date.now() - c.at < SUB_MAX_AGE_MS ? c.sub : null;
    } catch {
        return null;
    }
}
function writeSubCache(userId, sub) {
    try { localStorage.setItem(SUB_KEY(userId), JSON.stringify({ at: Date.now(), sub })); } catch { /* sin almacenamiento */ }
}
const FREE_SUB = { plan: 'free', status: 'active' };

// Las llamadas del cliente Supabase pueden quedarse colgadas (ver lock no-op en
// lib/supabase.js): en flujos de UI siempre con tope de tiempo.
function withTimeout(promise, ms = 10000) {
    return Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('Tiempo de espera agotado. Revisa tu conexión e inténtalo de nuevo.')), ms)),
    ]);
}

export function AuthProvider({ children }) {
    const [user, setUser]                 = useState(null);
    const [session, setSession]           = useState(null);
    const [subscription, setSubscription] = useState(null);
    const [loading, setLoading]           = useState(true);
    // Sólo para mostrar/ocultar el panel en la UI; api/admin.js verifica el rol en el servidor.
    const [isAdmin, setIsAdmin]           = useState(false);

    // Definida ANTES del useEffect que la usa como dependencia: si se declara después,
    // el array [fetchSubscription] la lee en zona muerta temporal (TDZ) y la app crashea
    // en producción con "Cannot access ... before initialization".
    const fetchSubscription = useCallback(async (userId) => {
        try {
            const { data, error } = await supabase
                .from('subscriptions')
                .select('*')
                .eq('user_id', userId)
                .single();

            if (error && error.code !== 'PGRST116') {
                // PGRST116 = no rows found (usuario nuevo aún sin fila).
                // Cualquier otro fallo (sin conexión): conservar la última suscripción conocida.
                console.error('Error fetching subscription:', error.message);
                const cached = readSubCache(userId);
                setSubscription(cached ?? FREE_SUB);
                return cached;
            }
            const sub = data ?? FREE_SUB;
            writeSubCache(userId, sub);
            setSubscription(sub);
            return data;
        } catch (err) {
            console.error('fetchSubscription error:', err);
            const cached = readSubCache(userId);
            setSubscription(cached ?? FREE_SUB);
            return cached;
        }
        // Nota: NO tocamos `loading` aquí. La app se desbloquea en cuanto hay sesión
        // (ver loadSession); la suscripción se carga en segundo plano, en paralelo
        // con los partidos, para que el dashboard aparezca lo antes posible.
    }, []);

    const fetchRole = useCallback(async (userId) => {
        try {
            const { data } = await supabase.from('profiles').select('role').eq('id', userId).maybeSingle();
            setIsAdmin(data?.role === 'admin');
        } catch {
            setIsAdmin(false);
        }
    }, []);

    useEffect(() => {
        let mounted = true;
        // Id del usuario ya cargado. Evita:
        //  - Doble fetch de suscripción (getSession + evento INITIAL_SESSION del listener).
        //  - Re-descargar los partidos en cada refresco de token: si NO cambiamos la
        //    referencia de `user`, el efecto de useMatchesDB no se vuelve a disparar.
        let loadedUserId = null;

        // Timeout de seguridad: si en 8 segundos no resuelve, desbloquear la app
        const safetyTimeout = setTimeout(() => {
            if (mounted) {
                console.warn('AuthContext: timeout de seguridad activado');
                setLoading(false);
            }
        }, 8000);

        function loadSession(session) {
            if (!mounted) return;
            // Sin sesión activa pero con una guardada en el equipo: no se pudo renovar el token
            // (sin conexión). Seguimos con el usuario guardado; al volver la señal se renueva solo.
            if (!session?.user) session = readStoredSession();
            if (session?.user) {
                // Mantener el token/session siempre fresco (útil tras TOKEN_REFRESHED).
                setSession(session);
                // Desbloquear la app de inmediato: ProtectedRoute solo necesita `user`.
                // No esperamos a la suscripción → el dashboard monta y carga los
                // partidos en paralelo con la consulta de suscripción.
                setLoading(false);
                if (session.user.id !== loadedUserId) {
                    loadedUserId = session.user.id;
                    setUser(session.user);           // solo al cambiar de usuario
                    // Última suscripción conocida mientras responde el servidor (o si no hay red).
                    const cachedSub = readSubCache(session.user.id);
                    if (cachedSub) setSubscription(cachedSub);
                    fetchSubscription(session.user.id); // en segundo plano (sin await)
                    fetchRole(session.user.id);
                }
            } else {
                loadedUserId = null;
                setUser(null);
                setSession(null);
                setSubscription(null);
                setIsAdmin(false);
                setLoading(false);
            }
        }

        // Entrar de inmediato con la sesión guardada: no depende de la red.
        if (readStoredSession()) loadSession(null);

        supabase.auth.getSession()
            .then(({ data: { session }, error }) => {
                if (error) console.error('Error al obtener sesión:', error.message);
                loadSession(session);
            })
            .catch(err => {
                console.error('AuthContext init error:', err);
                if (mounted) setLoading(false);
            })
            .finally(() => clearTimeout(safetyTimeout));

        // Listener para cambios de sesión (login / logout / refresh de token).
        const { data: { subscription: authListener } } = supabase.auth.onAuthStateChange(
            (_event, session) => loadSession(session)
        );

        return () => {
            mounted = false;
            clearTimeout(safetyTimeout);
            authListener?.unsubscribe();
        };
    }, [fetchSubscription, fetchRole]);

    // Refresca la suscripción desde la BD — útil después de un pago.
    // Memoizada para no reiniciar efectos que la usan como dependencia (ej. PaymentSuccess).
    const refreshSubscription = useCallback(async () => {
        if (!user) return null;
        return fetchSubscription(user.id);
    }, [user, fetchSubscription]);

    async function signUp(email, password, fullName) {
        const { data, error } = await supabase.auth.signUp({
            email,
            password,
            options: { data: { full_name: fullName } },
        });
        return { data, error };
    }

    async function signIn(email, password) {
        const { data, error } = await supabase.auth.signInWithPassword({ email, password });
        return { data, error };
    }

    async function signInWithGoogle() {
        const { data, error } = await supabase.auth.signInWithOAuth({
            provider: 'google',
            options: { redirectTo: `${window.location.origin}/dashboard` },
        });
        return { data, error };
    }

    async function signOut() {
        const leavingId = user?.id;
        try {
            // Copias locales de los partidos y plan guardado: no deben quedar en un equipo compartido.
            // (Los cambios sin subir se conservan y se suben cuando el mismo usuario vuelva a entrar.)
            if (leavingId) {
                try { localStorage.removeItem(SUB_KEY(leavingId)); } catch { /* sin almacenamiento */ }
                await Promise.race([clearUserCache(leavingId), new Promise(resolve => setTimeout(resolve, 1500))]);
            }
            // scope:'local' limpia la sesión de localStorage SIN llamada de red.
            // El signOut global (por defecto) hace un revoke por red que puede
            // colgarse → el await nunca resolvía y el botón "Salir" no hacía nada.
            // Lo envolvemos además en un timeout para garantizar la salida siempre.
            await Promise.race([
                supabase.auth.signOut({ scope: 'local' }),
                new Promise(resolve => setTimeout(resolve, 1500)),
            ]);
        } catch (err) {
            console.error('signOut error:', err);
        } finally {
            setUser(null);
            setSession(null);
            setSubscription(null);
            setLoading(false);
        }
        // Forzar recarga completa del navegador para limpiar todo estado
        window.location.replace('/');
    }

    // Cambia el nombre visible: metadata de auth (lo que lee la UI) + profiles.
    // `user` sólo se actualiza al cambiar de usuario (ver loadSession), así que
    // lo reemplazamos a mano con el usuario que devuelve updateUser.
    async function updateDisplayName(fullName) {
        const { data, error } = await withTimeout(
            supabase.auth.updateUser({ data: { full_name: fullName } })
        );
        if (error) return { error };
        if (data?.user) setUser(data.user);
        await withTimeout(
            supabase.from('profiles').update({ full_name: fullName }).eq('id', data.user.id)
        ).catch(err => console.error('profiles update error:', err));
        return { error: null };
    }

    async function updatePassword(password) {
        const { error } = await withTimeout(supabase.auth.updateUser({ password }));
        return { error };
    }

    // Misma regla que is_paid_user() en la BD:
    //  - activa: periodo vigente (+3 días de gracia para la renovación); sin fecha = vigente.
    //  - cancelada: conserva el acceso hasta current_period_end (lo ya pagado).
    const GRACE_MS  = 3 * 24 * 60 * 60 * 1000;
    const periodEnd = subscription?.current_period_end ? new Date(subscription.current_period_end).getTime() : null;
    const isActive  =
        (subscription?.status === 'active'   && (periodEnd === null || periodEnd > Date.now() - GRACE_MS)) ||
        (subscription?.status === 'canceled' && periodEnd !== null && periodEnd > Date.now());
    const isPro  = subscription?.plan === 'pro'  && isActive;
    const isTeam = subscription?.plan === 'team' && isActive;
    const isPaid = isPro || isTeam;
    // Cancelada pero aún dentro del periodo pagado: Pro hasta current_period_end, sin renovación.
    const isCanceling = isPaid && subscription?.status === 'canceled';

    return (
        <AuthContext.Provider value={{
            user, session, subscription, loading,
            isPaid, isPro, isTeam, isCanceling, isAdmin,
            signUp, signIn, signInWithGoogle, signOut,
            refreshSubscription, setSubscription,
            updateDisplayName, updatePassword,
        }}>
            {children}
        </AuthContext.Provider>
    );
}
