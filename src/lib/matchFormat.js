// Conversión entre la fila de Supabase (snake_case) y el partido en memoria (MatchContext).

export function rowToMatch(data) {
    return {
        id:               data.id,          // UUID real de Supabase
        ownTeamName:      data.own_team_name,
        opponentTeamName: data.opponent_team_name,
        ownPlayers:       data.own_players       || [],
        opponentPlayers:  data.opponent_players  || [],
        sets:             data.sets              || [{ own: 0, opponent: 0 }],
        score:            data.score             || { own: 0, opponent: 0 },
        setsToWin:        data.sets_to_win       || 2,
        actions:          data.actions           || [],
        matchType:        data.match_type        || 'scouting',
        date:             data.match_date,
        tournament:       data.tournament        || '',
        location:         data.location          || '',
        status:           data.status,
    };
}

// Mismo cálculo que la columna generada `matches.action_count`: acciones con fundamento.
export const countActions = (actions) =>
    Array.isArray(actions) ? actions.filter(a => a?.skill != null && a.skill !== '').length : 0;

// ¿El fallo es de conexión (reintentar más tarde) y no una respuesta del servidor?
// supabase-js no lanza: devuelve status 0 y un error sin código ("TypeError: Failed to fetch").
export function isNetworkError(error, status) {
    if (!error) return false;
    if (status === 0) return true;
    return !error.code && /fetch|network|load failed|tiempo|timeout|abort/i.test(error.message || String(error));
}

export const isOffline = () => typeof navigator !== 'undefined' && navigator.onLine === false;

export const withTimeout = (promise, ms, message = 'Tiempo de espera agotado') => Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms)),
]);
