import React, { useState, useEffect } from 'react';
import { useParams, useNavigate, useLocation } from 'react-router-dom';
import { useAuth } from './hooks/useAuth';
import { useMatches } from './hooks/useMatches';
import { useMatchSync } from './hooks/useMatchSync';
import {
    getPending, clearPending, pickNewer, savePending, pushPending,
    cacheMatch, getCachedMatch, removeCachedMatch, hasLiveSession,
} from './lib/offlineSync';
import { rowToMatch, isOffline, withTimeout } from './lib/matchFormat';
import { supabase } from './lib/supabase';
import GameTracker from './components/GameTracker';
import ReportViewer from './components/ReportViewer';
import BoardWorkspace from './components/BoardWorkspace';
import VideoScout from './components/VideoScout';
import { IconBack, IconPulse, IconVideo, IconChart, IconBoard } from './components/Icons';
import { formatDay } from './lib/matchGrouping';

export default function MatchApp() {
    const { matchId }    = useParams();
    const { pathname }   = useLocation();
    const navigate       = useNavigate();
    const { user, isPaid, signOut } = useAuth();
    const userId = user?.id;
    const { currentMatch, setCurrentMatch, endCurrentMatch } = useMatches();
    // Guardado: primero en el dispositivo, después en Supabase (reintenta sin conexión).
    const { status: syncStatus, flush, markSynced } = useMatchSync(userId, matchId, currentMatch);

    async function handleSignOut() {
        endCurrentMatch();
        await signOut();
    }
    const [loadError, setLoadError]   = useState(null);
    const [localCopy, setLocalCopy]   = useState(false); // abierto desde la copia de este equipo
    const [loadingMatch, setLoadingMatch] = useState(false);

    const isTracker = pathname.includes('/tracker');
    const view      = isTracker ? 'tracker'
        : pathname.includes('/pizarra') ? 'board'
        : pathname.includes('/video') ? 'video'
        : 'report';

    // Cargar partido desde Supabase y adaptarlo al formato de MatchContext
    useEffect(() => {
        async function loadMatch() {
            // Ya está cargado
            if (currentMatch?.id === matchId) return;

            setLoadingMatch(true);
            setLoadError(null);
            const pending = getPending(userId, matchId);
            // Con copia en este equipo no se espera tanto al servidor (señal débil).
            const cached = await getCachedMatch(userId, matchId);
            if (cancelled) return;
            let data = null;
            let error = null;
            if (isOffline()) {
                error = { offline: true };
            } else {
                try {
                    ({ data, error } = await withTimeout(
                        supabase.from('matches').select('*').eq('id', matchId).single(),
                        pending || cached ? 5000 : 12000,
                    ));
                } catch {
                    error = { offline: true }; // sin respuesta: señal muy débil
                }
            }
            if (cancelled) return;

            if (error || !data) {
                // "Sin filas" con sesión válida = el partido no existe. Sin sesión válida (caducó
                // sin conexión) no se sabe: se trata como falta de conexión y no se borra nada.
                const gone = error?.code === 'PGRST116' && await hasLiveSession();
                if (cancelled) return;

                // Cambios sin subir (o partido creado sin conexión): abrir esa versión.
                if (pending?.match?.id === matchId && (!gone || pending.isNew)) {
                    setLocalCopy(!gone);
                    setCurrentMatch(pending.match);
                    setLoadingMatch(false);
                    return;
                }
                // Sin conexión: abrir la copia completa guardada en este equipo.
                if (!gone && cached?.id === matchId) {
                    markSynced(cached); // es lo último que se subió: no genera cambios pendientes
                    setLocalCopy(true);
                    setCurrentMatch(cached);
                    setLoadingMatch(false);
                    return;
                }
                if (gone && userId) { clearPending(userId, matchId); removeCachedMatch(userId, matchId); }
                setLoadingMatch(false);
                setLoadError(gone || !error
                    ? 'No se encontró el partido.'
                    : 'Este partido no está guardado en este equipo y no hay conexión. Ábrelo una vez con internet para tenerlo disponible sin conexión.');
                return;
            }

            // Adaptar formato snake_case (Supabase) → camelCase (MatchContext/GameTracker)
            const fromServer = rowToMatch(data);
            setLocalCopy(false);
            setLoadingMatch(false);

            // Cambios guardados en el dispositivo que no alcanzaron a subirse: ganan si son más nuevos.
            const newer = pickNewer(pending, data.updated_at);
            if (newer) {
                const { sets, score, actions, status } = newer.match;
                setCurrentMatch({ ...fromServer, sets, score, actions, status });
            } else {
                if (pending && userId) clearPending(userId, matchId);
                markSynced(fromServer);
                cacheMatch(userId, fromServer, data.updated_at); // copia para abrirlo sin conexión
                setCurrentMatch(fromServer);
            }
        }

        let cancelled = false;

        loadMatch();
        // No limpiamos el partido al desmontar para no perder datos al cambiar entre tracker/report.
        return () => { cancelled = true; };
    }, [matchId, currentMatch?.id, setCurrentMatch, userId, markSynced]);

    // Al volver la conexión deja de ser "solo la copia de este equipo".
    useEffect(() => {
        const onOnline = () => setLocalCopy(false);
        window.addEventListener('online', onOnline);
        return () => window.removeEventListener('online', onOnline);
    }, []);

    async function handleFinishMatch() {
        // Estado final: se guarda en el dispositivo y se intenta subir. Si no hay conexión,
        // queda pendiente y se sube solo después (Mis partidos avisa).
        if (currentMatch && userId) {
            savePending(userId, { ...currentMatch, status: 'completed' });
            await pushPending(userId, matchId);
        }
        endCurrentMatch();
        navigate('/dashboard');
    }

    if (loadingMatch) {
        return (
            <div className="mload" role="status">
                <span className="mload-ring" />
                <p>Cargando partido…</p>
            </div>
        );
    }

    if (loadError) {
        return (
            <div className="mload">
                <p>{loadError}</p>
                <button className="btn-new" onClick={() => navigate('/dashboard')}><IconBack size={15} /> Volver a Mis partidos</button>
            </div>
        );
    }

    return (
        <div className={`container ${{ tracker: 'container--tracker', board: 'container--board', video: 'container--video', report: 'container--report' }[view] || ''}`}>
            <div className="mbar">
                <button className="mbar-back" onClick={() => { endCurrentMatch(); navigate('/dashboard'); }} aria-label="Volver a Mis partidos" title="Mis partidos">
                    <IconBack size={18} />
                </button>
                <div className="mbar-title">
                    <div className="mbar-teams">
                        {currentMatch
                            ? <><span>{currentMatch.ownTeamName}</span><i>vs</i><span>{currentMatch.opponentTeamName}</span></>
                            : <span>Partido</span>}
                    </div>
                    <div className="mbar-sub">
                        {currentMatch && (
                            <span className="mbar-meta">
                                {[currentMatch.tournament, currentMatch.date && formatDay(currentMatch.date)].filter(Boolean).join(' · ')}
                            </span>
                        )}
                        {currentMatch && <SyncBadge status={syncStatus} localCopy={localCopy} onRetry={flush} />}
                    </div>
                </div>
                <nav className="mbar-nav" aria-label="Secciones del partido">
                    <button onClick={() => navigate(`/match/${matchId}/tracker`)} className={view === 'tracker' ? 'on' : ''} disabled={!currentMatch}>
                        <IconPulse size={15} /> Partido
                    </button>
                    <button onClick={() => navigate(`/match/${matchId}/video`)} className={view === 'video' ? 'on' : ''} disabled={!currentMatch}>
                        <IconVideo size={15} /> Video{!isPaid && <span className="pro-badge">PRO</span>}
                    </button>
                    <button onClick={() => navigate(`/match/${matchId}`)} className={view === 'report' ? 'on' : ''}>
                        <IconChart size={15} /> Tendencias
                    </button>
                    <button onClick={() => navigate(`/match/${matchId}/pizarra`)} className={view === 'board' ? 'on' : ''}>
                        <IconBoard size={15} /> Pizarra
                    </button>
                </nav>
                <button className="mbar-exit" onClick={handleSignOut}>Salir</button>
            </div>
            <main>
                {view === 'tracker' && <GameTracker onFinishMatch={handleFinishMatch} />}
                {view === 'video' && <VideoScout key={matchId} matchId={matchId} />}
                {view === 'board' && (
                    <BoardWorkspace
                        key={matchId}
                        scope={matchId}
                        ownTeamName={currentMatch?.ownTeamName}
                        opponentTeamName={currentMatch?.opponentTeamName}
                        ownPlayers={currentMatch?.ownPlayers}
                        opponentPlayers={currentMatch?.opponentPlayers}
                    />
                )}
                {view === 'report' && (
                    <ReportViewer
                        onGoToTracker={() => navigate(`/match/${matchId}/tracker`)}
                        isPaid={isPaid}
                        matchId={matchId}
                    />
                )}
            </main>
        </div>
    );
}

// Estado del guardado del partido, junto al logo.
function SyncBadge({ status, localCopy, onRetry }) {
    if (status === 'saved' && localCopy) {
        return <span className="sync-badge is-offline is-static" role="status">Sin conexión · copia de este equipo</span>;
    }
    if (status === 'offline') {
        return (
            <button className="sync-badge is-offline" onClick={onRetry} title="Reintentar ahora">
                ⚠ Sin conexión · guardado en este equipo
            </button>
        );
    }
    return (
        <span className={`sync-badge is-${status}`} role="status">
            {status === 'saving' ? 'Guardando…' : '✓ Guardado'}
        </span>
    );
}
