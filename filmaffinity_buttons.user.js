// ==UserScript==
// @name         FilmAffinity: Auto-Add a Radarr / Sonarr
// @namespace    http://tampermonkey.net/
// @version      2.0
// @description  Detecta película o serie en FilmAffinity, busca su TMDB/TVDB ID y permite añadirla en 1 clic a Radarr o Sonarr.
// @match        https://www.filmaffinity.com/es/film*.html
// @grant        GM_xmlhttpRequest
// @connect      radarr.laniakea.wtf
// @connect      sonarr.laniakea.wtf
// @license      MIT
// ==/UserScript==

(function () {
    'use strict';

    // ================== CONFIGURACIÓN ==================
    const CONFIG = {
        radarr: {
            url: 'https://radarr.laniakea.wtf',
            apiKey: 'PON_AQUI_TU_RADARR_API_KEY',
            // Déjalo en null para usar automáticamente el primero configurado en Radarr
            qualityProfileId: null,
            rootFolderPath: null,
            searchOnAdd: true,
        },
        sonarr: {
            url: 'https://sonarr.laniakea.wtf',
            apiKey: 'PON_AQUI_TU_SONARR_API_KEY',
            // Déjalo en null para usar automáticamente el primero configurado en Sonarr
            qualityProfileId: null,
            rootFolderPath: null,
            searchOnAdd: true,
        },
    };
    // ===================================================

    const BUTTON_ID = 'arr-auto-button';

    // Wrapper de GM_xmlhttpRequest como Promise
    function arrRequest(service, method, endpoint, body = null) {
        const { url, apiKey } = CONFIG[service];
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method,
                url: `${url.replace(/\/$/, '')}${endpoint}`,
                headers: {
                    'X-Api-Key': apiKey,
                    'Content-Type': 'application/json',
                    'Accept': 'application/json',
                },
                data: body ? JSON.stringify(body) : undefined,
                onload: (res) => {
                    if (res.status >= 200 && res.status < 300) {
                        try {
                            resolve(res.responseText ? JSON.parse(res.responseText) : null);
                        } catch {
                            resolve(res.responseText);
                        }
                    } else {
                        reject(new Error(`HTTP ${res.status}: ${res.responseText}`));
                    }
                },
                onerror: (err) => reject(new Error(`Error de red: ${err.error || 'desconocido'}`)),
            });
        });
    }

    // Extrae metadatos de FilmAffinity
    function parseFilmAffinity() {
        const mainTitleEl =
            document.querySelector('#main-title span[itemprop="name"]') ||
            document.querySelector('h1#main-title') ||
            document.querySelector('h1');
        if (!mainTitleEl) return null;

        const fullHeader = (document.querySelector('h1#main-title')?.textContent || mainTitleEl.textContent).trim();
        const spanishTitle = mainTitleEl.textContent
            .replace(/\((?:Mini)?[Ss]erie de TV\)/gi, '')
            .trim();

        // Detectar si es serie o película
        const isTVSchema = Boolean(document.querySelector('[itemtype*="TVSeries"]'));
        const isTVTitle = /\((?:Mini)?[Ss]erie de TV\)/i.test(fullHeader);
        const isSeries = isTVSchema || isTVTitle;

        // Título original
        const originalTitle = (() => {
            const dt = [...document.querySelectorAll('dl.movie-info dt')]
                .find((el) => el.textContent.trim() === 'Título original');
            if (!dt || !dt.nextElementSibling) return null;
            for (const node of dt.nextElementSibling.childNodes) {
                if (node.nodeType === Node.TEXT_NODE && node.textContent.trim() !== '') {
                    return node.textContent.trim();
                }
            }
            return null;
        })();

        // Año
        const yearText =
            document.querySelector('dd[itemprop="datePublished"]')?.textContent.trim() ||
            [...document.querySelectorAll('dl.movie-info dt')]
                .find((el) => el.textContent.trim() === 'Año')
                ?.nextElementSibling?.textContent.trim();
        const year = yearText ? parseInt(yearText, 10) : null;

        return {
            service: isSeries ? 'sonarr' : 'radarr',
            isSeries,
            title: originalTitle || spanishTitle,
            spanishTitle,
            year: Number.isNaN(year) ? null : year,
        };
    }

    // Selecciona el mejor resultado del lookup priorizando año exacto (±1) y coincidencia de título
    function pickBestMatch(results, meta) {
        if (!Array.isArray(results) || results.length === 0) return null;

        const norm = (s) => (s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
        const targets = [norm(meta.title), norm(meta.spanishTitle)];

        const score = (item) => {
            let s = 0;
            const titles = [norm(item.title), norm(item.originalTitle)];
            if (titles.some((t) => targets.includes(t))) s += 10;
            if (meta.year && item.year) {
                const diff = Math.abs(item.year - meta.year);
                if (diff === 0) s += 8;
                else if (diff === 1) s += 4;
                else s -= 5;
            }
            return s;
        };

        return [...results].sort((a, b) => score(b) - score(a))[0];
    }

    // Busca en Radarr/Sonarr y comprueba si ya existe en la biblioteca
    async function lookupMedia(meta) {
        const endpoint = meta.isSeries ? '/api/v3/series/lookup' : '/api/v3/movie/lookup';
        const query = meta.year ? `${meta.title} ${meta.year}` : meta.title;

        let results = await arrRequest(meta.service, 'GET', `${endpoint}?term=${encodeURIComponent(query)}`);
        if (!results?.length && meta.year) {
            results = await arrRequest(meta.service, 'GET', `${endpoint}?term=${encodeURIComponent(meta.title)}`);
        }

        const match = pickBestMatch(results, meta);
        if (!match) return { match: null, existing: null };

        // Comprobar si ya está añadida
        const checkEndpoint = meta.isSeries
            ? `/api/v3/series?tvdbId=${match.tvdbId}`
            : `/api/v3/movie?tmdbId=${match.tmdbId}`;
        const existingList = await arrRequest(meta.service, 'GET', checkEndpoint);
        const existing = Array.isArray(existingList) && existingList.length > 0 ? existingList[0] : null;

        return { match, existing };
    }

    // Añade la película o serie a Radarr/Sonarr
    async function addMedia(meta, match) {
        const cfg = CONFIG[meta.service];

        let rootFolderPath = cfg.rootFolderPath;
        if (!rootFolderPath) {
            const folders = await arrRequest(meta.service, 'GET', '/api/v3/rootfolder');
            if (!folders?.length) throw new Error('No hay root folders configurados.');
            rootFolderPath = folders[0].path;
        }

        let qualityProfileId = cfg.qualityProfileId;
        if (!qualityProfileId) {
            const profiles = await arrRequest(meta.service, 'GET', '/api/v3/qualityprofile');
            if (!profiles?.length) throw new Error('No hay perfiles de calidad configurados.');
            qualityProfileId = profiles[0].id;
        }

        const payload = { ...match };
        delete payload.id;

        if (meta.isSeries) {
            Object.assign(payload, {
                qualityProfileId,
                rootFolderPath,
                monitored: true,
                seasonFolder: true,
                addOptions: {
                    monitor: 'all',
                    searchForMissingEpisodes: cfg.searchOnAdd,
                },
            });
            return arrRequest('sonarr', 'POST', '/api/v3/series', payload);
        } else {
            Object.assign(payload, {
                qualityProfileId,
                rootFolderPath,
                monitored: true,
                minimumAvailability: 'released',
                addOptions: {
                    searchForMovie: cfg.searchOnAdd,
                },
            });
            return arrRequest('radarr', 'POST', '/api/v3/movie', payload);
        }
    }

    // Construye e inserta el botón único
    async function init() {
        const container = document.querySelector('.add-movie-list-cont');
        if (!container || document.getElementById(BUTTON_ID)) return;

        const meta = parseFilmAffinity();
        if (!meta) return;

        const serviceLabel = meta.isSeries ? 'Sonarr' : 'Radarr';
        const baseUrl = CONFIG[meta.service].url.replace(/\/$/, '');

        const wrapper = document.createElement('div');
        wrapper.className = 'add-text-content';

        const inner = document.createElement('div');
        inner.className = 'add-movie-list-info';
        inner.style.marginLeft = '8px';

        const btn = document.createElement('a');
        btn.id = BUTTON_ID;
        btn.href = `${baseUrl}/add/new?term=${encodeURIComponent(meta.title)}`;
        btn.target = '_blank';
        btn.textContent = `⏳ Buscando en ${serviceLabel}...`;
        btn.style.display = 'inline-block';
        btn.style.cursor = 'pointer';

        inner.appendChild(btn);
        wrapper.appendChild(inner);
        container.appendChild(wrapper);

        try {
            const { match, existing } = await lookupMedia(meta);

            if (existing) {
                const itemUrl = meta.isSeries
                    ? `${baseUrl}/series/${existing.titleSlug}`
                    : `${baseUrl}/movie/${existing.tmdbId}`;
                btn.textContent = `✓ En ${serviceLabel}`;
                btn.href = itemUrl;
                btn.title = `${existing.title} (${existing.year}) ya está en ${serviceLabel}`;
                return;
            }

            if (!match) {
                btn.textContent = `🔍 Buscar en ${serviceLabel}`;
                btn.title = 'No se encontró coincidencia automática. Haz clic para buscar manualmente.';
                return;
            }

            const extId = meta.isSeries ? `TVDB: ${match.tvdbId}` : `TMDB: ${match.tmdbId}`;
            btn.textContent = `+ Añadir a ${serviceLabel}`;
            btn.title = `${match.title} (${match.year}) — ${extId}`;

            btn.addEventListener('click', async (e) => {
                e.preventDefault();
                if (btn.dataset.busy === '1') return;
                btn.dataset.busy = '1';
                btn.textContent = `⏳ Añadiendo a ${serviceLabel}...`;

                try {
                    const added = await addMedia(meta, match);
                    const itemUrl = meta.isSeries
                        ? `${baseUrl}/series/${added.titleSlug}`
                        : `${baseUrl}/movie/${added.tmdbId}`;
                    btn.textContent = `✓ Añadido a ${serviceLabel}`;
                    btn.href = itemUrl;
                    // Reemplazar listener para que el siguiente clic abra la ficha
                    const clone = btn.cloneNode(true);
                    btn.replaceWith(clone);
                } catch (err) {
                    console.error('[FA -> Arr] Error al añadir:', err);
                    btn.dataset.busy = '0';
                    btn.textContent = `❌ Error (abrir ${serviceLabel})`;
                    btn.title = err.message;
                }
            });
        } catch (err) {
            console.error('[FA -> Arr] Error en lookup:', err);
            btn.textContent = `🔍 ${serviceLabel} (manual)`;
            btn.title = `Lookup fallido: ${err.message}. Haz clic para buscar manualmente.`;
        }
    }

    // Ejecutar una sola vez cuando el contenedor esté listo (sin hacer polling infinito)
    const timer = setInterval(() => {
        if (document.querySelector('.add-movie-list-cont')) {
            clearInterval(timer);
            init();
        }
    }, 300);
    setTimeout(() => clearInterval(timer), 10000);
})();
