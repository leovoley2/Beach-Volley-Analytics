// App disponible sin conexión.
//
// Registra el service worker (public/video-sw.js) y le envía la lista de archivos de esta versión
// (/precache.json, generado en el build) para que los guarde en el equipo. A partir de la primera
// visita con internet, la app abre aunque no haya señal.
//
// Solo en producción: en desarrollo no hay precache.json y el service worker no guarda nada.
export function registerAppShell() {
    if (!import.meta.env.PROD || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;

    const send = async () => {
        try {
            const reg = await navigator.serviceWorker.register('/video-sw.js', { scope: '/' });
            await navigator.serviceWorker.ready;
            if (navigator.onLine === false) return;
            const res = await fetch('/precache.json', { cache: 'no-store' });
            if (!res.ok) return;
            const urls = await res.json();
            if (Array.isArray(urls)) (reg.active || navigator.serviceWorker.controller)?.postMessage({ type: 'bva-precache', urls });
        } catch { /* sin service worker: la app funciona igual, solo con conexión */ }
    };

    if (document.readyState === 'complete') send();
    else window.addEventListener('load', send, { once: true });
    // Tras recuperar la señal, completar lo que haya faltado por guardar.
    window.addEventListener('online', send);
}
