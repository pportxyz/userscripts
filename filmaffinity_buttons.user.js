// ==UserScript==
// @name         FilmAffinity: Auto-Add a Radarr / Sonarr
// @namespace    http://tampermonkey.net/
// @version      2.5
// @description  Detecta película o serie en FilmAffinity, busca su TMDB/TVDB ID y permite añadirla en 1 clic a Radarr o Sonarr eligiendo la biblioteca de destino.
// @match        https://www.filmaffinity.com/es/film*.html
// @grant        GM_xmlhttpRequest
// @grant        GM.getValue
// @grant        GM.setValue
// @grant        GM_registerMenuCommand
// @connect      radarr.laniakea.wtf
// @connect      sonarr.laniakea.wtf
// @downloadURL  https://raw.githubusercontent.com/pportxyz/userscripts/main/filmaffinity_buttons.user.js
// @updateURL    https://raw.githubusercontent.com/pportxyz/userscripts/main/filmaffinity_buttons.user.js
// @license      MIT
// ==/UserScript==

(function () {
    'use strict';

    // ================== CONFIGURACIÓN ==================
    // Las API keys se guardan en el almacenamiento local de Violentmonkey/Tampermonkey
    // (menú del icono del gestor o pestaña "Values") para no guardarlas en el código.
    const CONFIG = {
        radarr: {
            url: 'https://radarr.laniakea.wtf',
            apiKeyStorage: 'radarrApiKey',
            // Déjalo en null para usar automáticamente el primero configurado en Radarr
            qualityProfileId: null,
            rootFolderPath: null,
            searchOnAdd: true,
        },
        sonarr: {
            url: 'https://sonarr.laniakea.wtf',
            apiKeyStorage: 'sonarrApiKey',
            // Déjalo en null para usar automáticamente el primero configurado en Sonarr
            qualityProfileId: null,
            rootFolderPath: null,
            searchOnAdd: true,
        },
    };
    // ===================================================

    const BUTTON_ID = 'arr-auto-button';
    const FOLDER_SELECT_ID = 'arr-folder-select';

    async function getApiKey(service) {
        const key = await GM.getValue(CONFIG[service].apiKeyStorage, '');
        return typeof key === 'string' ? key.trim() : '';
    }

    async function promptApiKey(service) {
        const label = service === 'sonarr' ? 'Sonarr' : 'Radarr';
        const current = await getApiKey(service);
        const input = window.prompt(
            `Introduce tu API Key de ${label} (Ajustes → General → API Key).\nDéjalo vacío para borrarla:`,
            current
        );
        if (input === null) return false;
        await GM.setValue(CONFIG[service].apiKeyStorage, input.trim());
        return true;
    }

    if (typeof GM_registerMenuCommand === 'function') {
        GM_registerMenuCommand('Configurar API Key de Radarr', async () => {
            if (await promptApiKey('radarr')) window.location.reload();
        });
        GM_registerMenuCommand('Configurar API Key de Sonarr', async () => {
            if (await promptApiKey('sonarr')) window.location.reload();
        });
    }

    // Wrapper de GM_xmlhttpRequest como Promise
    async function arrRequest(service, method, endpoint, body = null) {
        const { url } = CONFIG[service];
        const apiKey = await getApiKey(service);
        if (!apiKey) {
            const label = service === 'sonarr' ? 'Sonarr' : 'Radarr';
            throw new Error(`Falta la API Key de ${label}`);
        }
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
            .replace(/\s+(?:Mini)?[Ss]erie de TV$/gi, '')
            .trim();

        // Detectar si es serie o película (múltiples señales para resistir cambios de marcado de FA)
        const isTVMicrodata = Boolean(
            document.querySelector('[itemtype*="TVSeries"], [itemtype*="TVMiniSeries"]')
        );
        const isTVJsonLd = [...document.querySelectorAll('script[type="application/ld+json"]')].some((s) =>
            /"@type"\s*:\s*"TV(?:Mini)?Series"/i.test(s.textContent || '')
        );
        const ogType = document.querySelector('meta[property="og:type"]')?.getAttribute('content') || '';
        const isTVOg = /tv_show|series/i.test(ogType);

        const tvTextPattern = /\b(?:mini)?serie\s+de\s+tv\b|\btv\s*(?:mini[-\s]?)?series\b/i;
        const ogTitle = document.querySelector('meta[property="og:title"]')?.getAttribute('content') || '';
        const typeBadge = document.querySelector('#main-title .type, .movie-type')?.textContent || '';
        const isTVTitle =
            tvTextPattern.test(fullHeader) ||
            tvTextPattern.test(document.title || '') ||
            tvTextPattern.test(ogTitle) ||
            tvTextPattern.test(typeBadge);

        const isTVGenre = (() => {
            const genreDt = [...document.querySelectorAll('dl.movie-info dt')].find(
                (el) => el.textContent.trim() === 'Género'
            );
            const genreDd = genreDt?.nextElementSibling;
            if (!genreDd) return false;
            return [...genreDd.querySelectorAll('a')].some((a) =>
                /^(?:mini)?serie\s+de\s+tv$/i.test(a.textContent.trim())
            );
        })();

        const isSeries = isTVMicrodata || isTVJsonLd || isTVOg || isTVTitle || isTVGenre;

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

    // Normaliza rutas eliminando barras finales sobrantes
    function normalizePath(path) {
        if (!path) return '';
        const trimmed = path.trim();
        return trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed;
    }

    // Obtiene las bibliotecas (root folders) configuradas en Radarr/Sonarr
    async function getRootFolders(service) {
        const folders = await arrRequest(service, 'GET', '/api/v3/rootfolder');
        console.log(`[FA -> Arr] Root folders (${service}):`, folders);
        if (!Array.isArray(folders)) return [];
        return folders.filter((f) => f && typeof f.path === 'string' && f.path.trim() !== '');
    }

    // Resuelve la biblioteca por defecto entre las disponibles
    function resolveDefaultRootFolder(folders, configuredDefault) {
        const target = normalizePath(configuredDefault);
        if (target) {
            const found = folders.find((f) => normalizePath(f.path) === target);
            if (found) return found.path;
        }
        return folders[0]?.path || null;
    }

    // Calcula el número de segmentos de directorio comunes para eliminar el prefijo de forma homogénea
    function getCommonPrefixLength(paths) {
        const splitPaths = paths.map((p) => normalizePath(p).split('/').filter(Boolean));
        if (splitPaths.length === 0) return 0;
        if (splitPaths.length === 1) return Math.max(0, splitPaths[0].length - 1);

        const minLen = Math.min(...splitPaths.map((s) => s.length));
        let common = 0;
        while (common < minLen - 1 && splitPaths.every((s) => s[common] === splitPaths[0][common])) {
            common++;
        }
        return common;
    }

    // Elimina el prefijo común de cada ruta para mostrar etiquetas homogéneas
    function formatFolderLabel(path, commonPrefixLen) {
        const segments = normalizePath(path).split('/').filter(Boolean);
        if (segments.length === 0) return path;
        return segments.slice(commonPrefixLen).join('/') || segments[segments.length - 1];
    }

    function ensureStyles() {
        if (document.getElementById('arr-auto-styles')) return;
        const style = document.createElement('style');
        style.id = 'arr-auto-styles';
        style.textContent = `
            #arr-auto-wrapper {
                display: flex !important;
                flex-direction: column;
                align-items: stretch;
                gap: 6px;
                width: 100% !important;
                height: auto !important;
                float: none !important;
                margin: 0 !important;
                box-sizing: border-box !important;
            }
            #arr-btn-box {
                width: 100% !important;
                height: auto !important;
                min-height: 0 !important;
                float: none !important;
                margin: 0 !important;
                padding: 0 !important;
                box-sizing: border-box !important;
            }
            #${BUTTON_ID} {
                display: flex !important;
                align-items: center;
                justify-content: center;
                width: 100% !important;
                height: auto !important;
                line-height: 1.25 !important;
                padding: 6px 10px !important;
                margin: 0 !important;
                border: none !important;
                box-sizing: border-box !important;
                white-space: normal !important;
                word-break: break-word;
                text-align: center;
                cursor: pointer;
            }
            #arr-folder-select-wrap {
                position: relative;
                width: 100%;
                box-sizing: border-box;
            }
            #${FOLDER_SELECT_ID} {
                appearance: none;
                -webkit-appearance: none;
                -moz-appearance: none;
                width: 100%;
                box-sizing: border-box;
                margin: 0;
                padding: 5px 24px 5px 8px;
                font-size: 12px;
                line-height: 1.3;
                cursor: pointer;
                text-overflow: ellipsis;
                overflow: hidden;
                white-space: nowrap;
                outline: none;
                transition: opacity 0.15s ease;
            }
            #${FOLDER_SELECT_ID}:hover:not(:disabled) {
                opacity: 0.85;
            }
            #${FOLDER_SELECT_ID}:disabled {
                opacity: 0.5;
                cursor: not-allowed;
            }
            #arr-folder-select-chevron {
                position: absolute;
                right: 8px;
                top: 50%;
                transform: translateY(-50%);
                width: 11px;
                height: 11px;
                pointer-events: none;
                opacity: 0.75;
            }
        `;
        document.head.appendChild(style);
    }

    // Crea el menú desplegable de bibliotecas compatibles
    function createFolderSelect(folders, defaultPath, boxStyle = null, textStyle = null, fallbackBg = '') {
        const paths = folders.map((f) => f.path);
        if (paths.length === 0) return null;

        const commonPrefixLen = getCommonPrefixLength(paths);

        const wrap = document.createElement('div');
        wrap.id = 'arr-folder-select-wrap';

        const bgColor =
            boxStyle?.backgroundColor && boxStyle.backgroundColor !== 'rgba(0, 0, 0, 0)'
                ? boxStyle.backgroundColor
                : fallbackBg || 'transparent';
        const textColor = textStyle?.color || boxStyle?.color || 'inherit';
        const hasBoxBorder = boxStyle?.borderTopStyle && boxStyle.borderTopStyle !== 'none';
        const borderColor = hasBoxBorder ? boxStyle.borderTopColor : 'rgba(128, 128, 128, 0.45)';
        const borderWidth = hasBoxBorder ? boxStyle.borderTopWidth : '1px';
        const borderStyle = hasBoxBorder ? boxStyle.borderTopStyle : 'solid';
        const borderRadius = boxStyle?.borderRadius || '0px';

        const select = document.createElement('select');
        select.id = FOLDER_SELECT_ID;
        select.setAttribute('aria-label', 'Biblioteca de destino');
        Object.assign(select.style, {
            backgroundColor: bgColor,
            color: textColor,
            border: `${borderWidth} ${borderStyle} ${borderColor}`,
            borderRadius,
            fontFamily: textStyle?.fontFamily || boxStyle?.fontFamily || 'inherit',
        });

        const optionBg = bgColor !== 'transparent' ? bgColor : fallbackBg;
        for (const path of paths) {
            const opt = document.createElement('option');
            opt.value = path;
            opt.textContent = formatFolderLabel(path, commonPrefixLen);
            opt.title = path;
            if (optionBg) opt.style.backgroundColor = optionBg;
            if (textColor && textColor !== 'inherit') opt.style.color = textColor;
            if (defaultPath && normalizePath(path) === normalizePath(defaultPath)) {
                opt.selected = true;
            }
            select.appendChild(opt);
        }

        const svgNS = 'http://www.w3.org/2000/svg';
        const chevron = document.createElementNS(svgNS, 'svg');
        chevron.id = 'arr-folder-select-chevron';
        chevron.setAttribute('viewBox', '0 0 12 12');
        chevron.setAttribute('fill', 'none');
        chevron.setAttribute('aria-hidden', 'true');
        chevron.style.color = textColor;
        const pathEl = document.createElementNS(svgNS, 'path');
        pathEl.setAttribute('d', 'M2.5 4.25L6 7.75L9.5 4.25');
        pathEl.setAttribute('stroke', 'currentColor');
        pathEl.setAttribute('stroke-width', '1.6');
        pathEl.setAttribute('stroke-linecap', 'round');
        pathEl.setAttribute('stroke-linejoin', 'round');
        chevron.appendChild(pathEl);

        const updateTitle = () => {
            select.title = `Biblioteca de destino: ${select.value}`;
        };
        updateTitle();
        select.addEventListener('change', updateTitle);
        select.addEventListener('click', (e) => e.stopPropagation());

        wrap.appendChild(select);
        wrap.appendChild(chevron);
        return { wrap, select };
    }

    // Añade la película o serie a Radarr/Sonarr
    async function addMedia(meta, match, selectedRootFolderPath = null) {
        const cfg = CONFIG[meta.service];

        let rootFolderPath = selectedRootFolderPath || cfg.rootFolderPath;
        if (!rootFolderPath) {
            const folders = await getRootFolders(meta.service);
            if (!folders.length) throw new Error('No hay root folders configurados.');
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

    // Construye e inserta el botón único y el selector de biblioteca
    async function init() {
        const container = document.querySelector('.add-movie-list-cont');
        if (!container || document.getElementById(BUTTON_ID)) return;

        const meta = parseFilmAffinity();
        if (!meta) return;

        ensureStyles();

        const serviceLabel = meta.isSeries ? 'Sonarr' : 'Radarr';
        const baseUrl = CONFIG[meta.service].url.replace(/\/$/, '');

        const nativeBtn = container.querySelector('.add-movie-list-info a, a');
        const nativeBox = container.querySelector('.add-movie-list-info') || nativeBtn;
        const nativeWrapper = container.querySelector('.add-text-content');
        const cStyle = window.getComputedStyle(container);
        const boxStyle = nativeBox ? window.getComputedStyle(nativeBox) : null;
        const textStyle = nativeBtn ? window.getComputedStyle(nativeBtn) : boxStyle;

        let padL = 10;
        let padR = 10;
        let padB = 0;
        let padT = 8;
        let minBtnHeight = 32;

        if (nativeBox) {
            const cRect = container.getBoundingClientRect();
            const bRect = nativeBox.getBoundingClientRect();
            if (bRect.width > 0 && cRect.width > 0) {
                const borderL = parseFloat(cStyle.borderLeftWidth) || 0;
                const borderR = parseFloat(cStyle.borderRightWidth) || 0;
                const borderT = parseFloat(cStyle.borderTopWidth) || 0;
                const cPadL = parseFloat(cStyle.paddingLeft) || 0;
                const cPadR = parseFloat(cStyle.paddingRight) || 0;
                const cPadB = parseFloat(cStyle.paddingBottom) || 0;

                padL = Math.max(0, Math.round(bRect.left - cRect.left - borderL - cPadL));
                padR = Math.max(0, Math.round(cRect.right - bRect.right - borderR - cPadR));
                const totalTopSpace = Math.max(0, Math.round(bRect.top - cRect.top - borderT));
                padB = Math.max(0, totalTopSpace - cPadB);

                const boxBorderV =
                    (parseFloat(boxStyle?.borderTopWidth) || 0) +
                    (parseFloat(boxStyle?.borderBottomWidth) || 0);
                minBtnHeight = Math.max(26, Math.round(bRect.height - boxBorderV));

                const nativeBottom = nativeWrapper
                    ? nativeWrapper.getBoundingClientRect().bottom
                    : bRect.bottom;
                const existingGap = Math.max(0, Math.round(nativeBottom - bRect.bottom));
                padT = Math.max(0, 8 - existingGap);
            }
        }

        container.style.height = 'auto';

        const wrapper = document.createElement('div');
        wrapper.id = 'arr-auto-wrapper';
        wrapper.style.padding = `${padT}px ${padR}px ${padB}px ${padL}px`;

        const btnBox = document.createElement('div');
        btnBox.id = 'arr-btn-box';
        btnBox.className = 'add-movie-list-info';

        const btn = document.createElement('a');
        btn.id = BUTTON_ID;
        btn.href = `${baseUrl}/add/new?term=${encodeURIComponent(meta.title)}`;
        btn.target = '_blank';
        btn.textContent = `⏳ Buscando en ${serviceLabel}...`;
        btn.style.minHeight = `${minBtnHeight}px`;

        btnBox.appendChild(btn);
        wrapper.appendChild(btnBox);
        container.appendChild(wrapper);

        if (!(await getApiKey(meta.service))) {
            btn.href = '#';
            btn.removeAttribute('target');
            btn.textContent = `🔑 API Key de ${serviceLabel}`;
            btn.title = `Haz clic para guardar tu API Key de ${serviceLabel} en Violentmonkey.`;
            btn.addEventListener('click', async (e) => {
                e.preventDefault();
                e.stopPropagation();
                if (await promptApiKey(meta.service)) {
                    wrapper.remove();
                    init();
                }
            });
            return;
        }

        try {
            const [{ match, existing }, rootFolders] = await Promise.all([
                lookupMedia(meta),
                getRootFolders(meta.service).catch((err) => {
                    console.warn('[FA -> Arr] No se pudieron cargar las bibliotecas:', err);
                    return [];
                }),
            ]);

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

            const defaultFolder = resolveDefaultRootFolder(rootFolders, CONFIG[meta.service].rootFolderPath);
            const folderControl = createFolderSelect(
                rootFolders,
                defaultFolder,
                boxStyle,
                textStyle,
                cStyle.backgroundColor
            );
            if (folderControl) {
                wrapper.appendChild(folderControl.wrap);
            }

            const extId = meta.isSeries ? `TVDB: ${match.tvdbId}` : `TMDB: ${match.tmdbId}`;
            btn.textContent = `+ Añadir a ${serviceLabel}`;
            btn.title = `${match.title} (${match.year}) — ${extId}`;

            btn.addEventListener('click', async (e) => {
                e.preventDefault();
                if (btn.dataset.busy === '1') return;
                btn.dataset.busy = '1';
                if (folderControl) folderControl.select.disabled = true;
                btn.textContent = `⏳ Añadiendo a ${serviceLabel}...`;

                const chosenFolder = folderControl?.select.value || defaultFolder || null;

                try {
                    const added = await addMedia(meta, match, chosenFolder);
                    const itemUrl = meta.isSeries
                        ? `${baseUrl}/series/${added.titleSlug}`
                        : `${baseUrl}/movie/${added.tmdbId}`;
                    btn.textContent = `✓ Añadido a ${serviceLabel}`;
                    btn.href = itemUrl;
                    if (chosenFolder) {
                        btn.title = `${match.title} (${match.year}) añadido a ${chosenFolder}`;
                    }
                    if (folderControl) folderControl.wrap.remove();
                    // Reemplazar listener para que el siguiente clic abra la ficha
                    const clone = btn.cloneNode(true);
                    btn.replaceWith(clone);
                } catch (err) {
                    console.error('[FA -> Arr] Error al añadir:', err);
                    btn.dataset.busy = '0';
                    if (folderControl) folderControl.select.disabled = false;
                    btn.textContent = `❌ Error (abrir ${serviceLabel})`;
                    btn.title = err.message;
                }
            });
        } catch (err) {
            console.error('[FA -> Arr] Error en lookup:', err);
            if (/^HTTP (401|403)\b/.test(err.message)) {
                btn.href = '#';
                btn.removeAttribute('target');
                btn.textContent = `🔑 API Key inválida`;
                btn.title = `${err.message}. Haz clic para volver a configurarla.`;
                btn.addEventListener('click', async (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    if (await promptApiKey(meta.service)) {
                        wrapper.remove();
                        init();
                    }
                });
                return;
            }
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
