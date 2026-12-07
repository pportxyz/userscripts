// ==UserScript==
// @name         Radarr / Sonarr / Seerr: FilmAffinity Rating & Link
// @namespace    http://tampermonkey.net/
// @version      1.7.1
// @description  Displays the FilmAffinity (ES) rating and direct link on Radarr, Sonarr, and Seerr detail pages, styled natively alongside IMDb/TMDB/RT/Trakt ratings. Uses Wikidata ID resolution with FilmAffinity search fallback and shared local caching.
// @match        https://radarr.laniakea.wtf/*
// @match        https://sonarr.laniakea.wtf/*
// @match        https://seerr.laniakea.wtf/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        unsafeWindow
// @connect      query.wikidata.org
// @connect      www.filmaffinity.com
// @downloadURL  https://raw.githubusercontent.com/pportxyz/tampermonkey/main/arr_filmaffinity_score.user.js
// @updateURL    https://raw.githubusercontent.com/pportxyz/tampermonkey/main/arr_filmaffinity_score.user.js
// @license      MIT
// ==/UserScript==

(function () {
    'use strict';

    const pageWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

    // ================== CONFIGURATION ==================
    const CONFIG = {
        cacheKey: 'arr_fa_cache_v1',
        maxCacheEntries: 2000,
        scoreTtlMs: 7 * 24 * 60 * 60 * 1000,        // 7 days for established titles
        recentScoreTtlMs: 24 * 60 * 60 * 1000,     // 24 hours for current-year or unrated titles
        missTtlMs: 24 * 60 * 60 * 1000,            // 24 hours for not-found entries
        debug: false,
    };
    // ===================================================

    const BADGE_ID = 'arr-fa-rating';
    const STYLE_ID = 'arr-fa-styles';
    const RESERVED_SLUGS = new Set(['import', 'editor', 'discover', 'collections', 'add', 'new']);

    const FA_FAVICON_PRIMARY = 'https://www.google.com/s2/favicons?domain=www.filmaffinity.com&sz=64';
    const FA_FAVICON_FALLBACK = 'https://www.filmaffinity.com/favicon.ico';

    // Official FilmAffinity favicon sized to match native rating icons
    function buildFaIconHtml(sizePx = 24, isSeerr = false) {
        const minPx = isSeerr ? 16 : 22;
        const maxPx = isSeerr ? 20 : 28;
        const s = Math.max(minPx, Math.min(maxPx, Math.round(sizePx)));
        return `<img class="arr-fa-icon" src="${FA_FAVICON_PRIMARY}" onerror="this.onerror=null;this.src='${FA_FAVICON_FALLBACK}';" width="${s}" height="${s}" alt="FilmAffinity" />`;
    }

    let activeRunId = 0;
    let lastHandledPath = null;
    let mountRetryTimer = null;

    function log(...args) {
        if (CONFIG.debug) {
            console.log('[Arr-FA]', ...args);
        }
    }

    // ================== STYLES ==================
    function injectStyles() {
        if (document.getElementById(STYLE_ID)) return;
        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = `
            #${BADGE_ID} {
                display: inline-block;
                color: inherit;
                font-size: inherit;
                font-weight: inherit;
                line-height: inherit;
                vertical-align: baseline;
                white-space: nowrap;
            }
            #${BADGE_ID}.arr-fa-spaced {
                margin-left: 15px;
            }
            #${BADGE_ID}.arr-fa-loading {
                opacity: 0.6;
            }
            #${BADGE_ID}.arr-fa-miss {
                opacity: 0.72;
            }
            #${BADGE_ID} a.arr-fa-link {
                display: inline;
                color: inherit !important;
                text-decoration: none !important;
                cursor: pointer;
                transition: opacity 0.15s ease;
            }
            #${BADGE_ID} a.arr-fa-link:hover {
                opacity: 0.8;
            }
            #${BADGE_ID} a.arr-fa-link:hover .arr-fa-score {
                text-decoration: underline;
                text-underline-offset: 2px;
            }
            #${BADGE_ID} .arr-fa-icon {
                display: inline-block;
                vertical-align: -0.22em;
                margin-right: 6px;
                border-radius: 3px;
                object-fit: contain;
            }
            #${BADGE_ID} .arr-fa-score {
                color: inherit;
                font-weight: inherit;
                vertical-align: baseline;
            }
            #${BADGE_ID} .arr-fa-muted {
                opacity: 0.8;
            }
            #${BADGE_ID} button.arr-fa-refresh {
                all: unset;
                cursor: pointer;
                display: inline-block;
                margin-left: 5px;
                padding: 0 2px;
                font-size: 0.82em;
                vertical-align: baseline;
                color: inherit;
                opacity: 0;
                transition: opacity 0.15s ease;
            }
            #${BADGE_ID}:hover button.arr-fa-refresh,
            #${BADGE_ID} button.arr-fa-refresh:focus-visible {
                opacity: 0.65;
            }
            #${BADGE_ID} button.arr-fa-refresh:hover {
                opacity: 1 !important;
            }
            /* Seerr native rating badge adaptation */
            .arr-fa-seerr-ratings-host {
                flex-wrap: wrap !important;
                height: auto !important;
                row-gap: 4px !important;
            }
            #${BADGE_ID}.arr-fa-seerr {
                position: relative;
                display: inline-flex;
                align-items: center;
                vertical-align: middle;
                flex-shrink: 0;
            }
            #${BADGE_ID}.arr-fa-seerr.arr-fa-seerr-fallback {
                margin-top: 6px;
            }
            #${BADGE_ID}.arr-fa-seerr a.arr-fa-link {
                display: inline-flex;
                align-items: center;
                gap: 5px;
                padding: 2px 4px;
                border-radius: 9999px;
                transition: background-color 0.15s ease, opacity 0.15s ease;
            }
            #${BADGE_ID}.arr-fa-seerr a.arr-fa-link:hover {
                background-color: rgba(255, 255, 255, 0.1);
                opacity: 1;
            }
            #${BADGE_ID}.arr-fa-seerr .arr-fa-icon {
                vertical-align: middle;
                margin-right: 0;
            }
            #${BADGE_ID}.arr-fa-seerr .arr-fa-score {
                line-height: 1.2;
            }
            #${BADGE_ID}.arr-fa-seerr button.arr-fa-refresh {
                position: absolute;
                left: 100%;
                top: 50%;
                transform: translateY(-50%);
                margin-left: 0;
                padding: 2px 3px;
                pointer-events: none;
            }
            #${BADGE_ID}.arr-fa-seerr:hover button.arr-fa-refresh,
            #${BADGE_ID}.arr-fa-seerr button.arr-fa-refresh:focus-visible {
                pointer-events: auto;
            }
        `;
        document.head.appendChild(style);
    }

    // ================== HTTP HELPER ==================
    function gmGet(url, headers = {}) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: 'GET',
                url,
                headers,
                timeout: 15000,
                onload: (res) => resolve(res),
                onerror: (err) => reject(new Error(err?.error || 'Network error')),
                ontimeout: () => reject(new Error('Request timed out')),
            });
        });
    }

    // ================== LOCAL CACHE ==================
    function loadCache() {
        try {
            const raw = GM_getValue(CONFIG.cacheKey, '{}');
            return typeof raw === 'string' ? JSON.parse(raw) : (raw || {});
        } catch {
            return {};
        }
    }

    function saveCache(cache) {
        const keys = Object.keys(cache);
        if (keys.length > CONFIG.maxCacheEntries) {
            keys
                .sort((a, b) => (cache[a]?.fetchedAt || 0) - (cache[b]?.fetchedAt || 0))
                .slice(0, keys.length - CONFIG.maxCacheEntries)
                .forEach((k) => delete cache[k]);
        }
        GM_setValue(CONFIG.cacheKey, JSON.stringify(cache));
    }

    function getCacheIdPart(meta) {
        return (
            meta.imdbId ||
            (meta.tmdbId ? `tmdb-${meta.tmdbId}` : null) ||
            (meta.tvdbId ? `tvdb-${meta.tvdbId}` : null) ||
            `slug-${meta.slug}`
        );
    }

    function getCacheKey(meta) {
        return `${meta.mediaType}:${getCacheIdPart(meta)}`;
    }

    function getLegacyCacheKey(meta) {
        return `${meta.service}:${getCacheIdPart(meta)}`;
    }

    function isEntryFresh(entry, meta) {
        if (!entry || !entry.fetchedAt) return false;
        const age = Date.now() - entry.fetchedAt;
        if (!entry.faId) {
            return age < CONFIG.missTtlMs;
        }
        const currentYear = new Date().getFullYear();
        const isRecentOrUnrated = !entry.score || (meta.year && meta.year >= currentYear);
        const ttl = isRecentOrUnrated ? CONFIG.recentScoreTtlMs : CONFIG.scoreTtlMs;
        return age < ttl;
    }

    // ================== ROUTE DETECTION ==================
    function detectApp() {
        const host = location.hostname.toLowerCase();
        if (host.includes('seerr')) return 'seerr';
        if (host.includes('radarr')) return 'radarr';
        if (host.includes('sonarr')) return 'sonarr';
        if (pageWin.Radarr) return 'radarr';
        if (pageWin.Sonarr) return 'sonarr';
        if (document.getElementById('__NEXT_DATA__')) return 'seerr';
        return null;
    }

    function parseRoute(pathname = location.pathname) {
        const app = detectApp();

        if (app === 'seerr') {
            const movieMatch = pathname.match(/^\/movie\/(\d+)\/?$/i);
            if (movieMatch) {
                return { service: 'seerr', mediaType: 'movie', slug: movieMatch[1], tmdbId: movieMatch[1] };
            }
            const tvMatch = pathname.match(/^\/tv\/(\d+)\/?$/i);
            if (tvMatch) {
                return { service: 'seerr', mediaType: 'series', slug: tvMatch[1], tmdbId: tvMatch[1] };
            }
            return null;
        }

        const movieMatch = pathname.match(/^\/movie\/([^/?#]+)\/?$/i);
        if (movieMatch && !RESERVED_SLUGS.has(movieMatch[1].toLowerCase())) {
            return { service: 'radarr', mediaType: 'movie', slug: decodeURIComponent(movieMatch[1]) };
        }
        const seriesMatch = pathname.match(/^\/series\/([^/?#]+)\/?$/i);
        if (seriesMatch && !RESERVED_SLUGS.has(seriesMatch[1].toLowerCase())) {
            return { service: 'sonarr', mediaType: 'series', slug: decodeURIComponent(seriesMatch[1]) };
        }
        return null;
    }

    // ================== METADATA FROM *ARR / SEERR API OR DOM ==================
    async function fetchSeerrMetadata(route) {
        if (!route.tmdbId) return null;

        const endpoint =
            route.mediaType === 'series'
                ? `/api/v1/tv/${encodeURIComponent(route.tmdbId)}`
                : `/api/v1/movie/${encodeURIComponent(route.tmdbId)}`;

        try {
            const res = await fetch(endpoint, {
                headers: { Accept: 'application/json' },
                credentials: 'same-origin',
            });
            if (!res.ok) return null;

            const data = await res.json();
            const title = (data.title || data.name || '').trim();
            const originalTitle = (data.originalTitle || data.originalName || title).trim();
            const dateStr = data.releaseDate || data.firstAirDate || '';
            const yearMatch = String(dateStr).match(/^(\d{4})/);
            const year = yearMatch ? parseInt(yearMatch[1], 10) : null;
            const imdbId = data.externalIds?.imdbId || null;
            const tvdbId = data.externalIds?.tvdbId ? String(data.externalIds.tvdbId) : null;

            if (!title && !imdbId && !data.id) return null;

            return {
                service: 'seerr',
                mediaType: route.mediaType,
                slug: route.slug,
                title,
                originalTitle,
                year,
                imdbId,
                tmdbId: String(data.id || route.tmdbId),
                tvdbId,
            };
        } catch (err) {
            log('Failed reading Seerr API, falling back to DOM:', err);
            return null;
        }
    }

    async function fetchAppMetadata(route) {
        if (route.service === 'seerr') {
            return fetchSeerrMetadata(route);
        }
        return fetchArrMetadata(route);
    }

    async function fetchArrMetadata(route) {
        const arrGlobal = route.service === 'radarr' ? pageWin.Radarr : pageWin.Sonarr;
        if (!arrGlobal?.apiKey) return null;

        const apiRoot = (arrGlobal.apiRoot || '/api/v3').replace(/\/$/, '');
        const headers = {
            'X-Api-Key': arrGlobal.apiKey,
            'Accept': 'application/json',
        };

        try {
            if (route.service === 'radarr') {
                // Radarr v4+ uses /movie/<tmdbId> or /movie/<slug>-<tmdbId>
                let tmdbCandidate = null;
                if (/^\d+$/.test(route.slug)) {
                    tmdbCandidate = route.slug;
                } else {
                    const tail = route.slug.match(/-(\d+)$/);
                    if (tail) tmdbCandidate = tail[1];
                }

                if (tmdbCandidate) {
                    const res = await fetch(`${apiRoot}/movie?tmdbId=${encodeURIComponent(tmdbCandidate)}`, {
                        headers,
                        credentials: 'same-origin',
                    });
                    if (res.ok) {
                        const data = await res.json();
                        const item = Array.isArray(data)
                            ? (data.find((m) => String(m.tmdbId) === tmdbCandidate) || data[0])
                            : data;
                        if (item?.title) {
                            return {
                                service: 'radarr',
                                mediaType: 'movie',
                                slug: route.slug,
                                title: item.title,
                                originalTitle: item.originalTitle || item.title,
                                year: item.year || null,
                                imdbId: item.imdbId || null,
                                tmdbId: item.tmdbId ? String(item.tmdbId) : null,
                                tvdbId: null,
                            };
                        }
                    }
                }
            } else if (route.service === 'sonarr') {
                const res = await fetch(`${apiRoot}/series?titleSlug=${encodeURIComponent(route.slug)}`, {
                    headers,
                    credentials: 'same-origin',
                });
                if (res.ok) {
                    const data = await res.json();
                    const item = Array.isArray(data)
                        ? (data.find((s) => s.titleSlug === route.slug) || data[0])
                        : data;
                    if (item?.title) {
                        return {
                            service: 'sonarr',
                            mediaType: 'series',
                            slug: route.slug,
                            title: item.title,
                            originalTitle: item.originalTitle || item.title,
                            year: item.year || null,
                            imdbId: item.imdbId || null,
                            tmdbId: item.tmdbId ? String(item.tmdbId) : null,
                            tvdbId: item.tvdbId ? String(item.tvdbId) : null,
                        };
                    }
                }
            }
        } catch (err) {
            log('Failed reading internal *arr API, falling back to DOM:', err);
        }

        return null;
    }

    function extractDomMetadata(route) {
        const imdbLink = document.querySelector('a[href*="imdb.com/title/tt"]');
        const imdbMatch = imdbLink?.href?.match(/\/title\/(tt\d+)/i);

        const tmdbLink = document.querySelector('a[href*="themoviedb.org/movie/"], a[href*="themoviedb.org/tv/"]');
        const tmdbMatch = tmdbLink?.href?.match(/themoviedb\.org\/(?:movie|tv)\/(\d+)/i);

        const tvdbLink = document.querySelector('a[href*="thetvdb.com"]');
        const tvdbMatch = tvdbLink?.href?.match(/(?:id=|series\/)(\d+)/i);

        const titleEl =
            document.querySelector('[class*="MovieDetails-title-"], [class*="SeriesDetails-title-"]') ||
            document.querySelector('.media-title h1') ||
            document.querySelector('h1');
        let title = titleEl?.textContent?.trim() || '';

        const yearEl =
            document.querySelector('[class*="MovieDetails-year-"], [class*="SeriesDetails-year-"]') ||
            document.querySelector('.media-title span');
        let year = null;
        if (yearEl) {
            const m = yearEl.textContent.match(/\b(19\d{2}|20\d{2})\b/);
            if (m) year = parseInt(m[1], 10);
        }
        if (!year && title) {
            const inlineYear = title.match(/\(\s*(19\d{2}|20\d{2})\s*\)\s*$/);
            if (inlineYear) {
                year = parseInt(inlineYear[1], 10);
            }
        }
        if (route.service === 'seerr' && title) {
            title = title.replace(/\s*\(\s*(?:19\d{2}|20\d{2})\s*\)\s*$/, '').trim();
        }

        const tmdbId = tmdbMatch ? tmdbMatch[1] : (route.tmdbId || null);

        if (!title && !imdbMatch && !tmdbId && !tvdbMatch) return null;

        return {
            service: route.service,
            mediaType: route.mediaType,
            slug: route.slug,
            title,
            originalTitle: title,
            year,
            imdbId: imdbMatch ? imdbMatch[1] : null,
            tmdbId,
            tvdbId: tvdbMatch ? tvdbMatch[1] : null,
        };
    }

    // ================== TIER 1: WIKIDATA SPARQL ==================
    async function lookupFaIdViaWikidata(meta) {
        const clauses = [];
        if (meta.imdbId) {
            clauses.push(`{ ?item wdt:P345 "${meta.imdbId}" . }`);
        }
        if (meta.tmdbId) {
            const prop = meta.mediaType === 'series' ? 'P4983' : 'P4947';
            clauses.push(`{ ?item wdt:${prop} "${meta.tmdbId}" . }`);
        }
        if (meta.tvdbId && meta.mediaType === 'series') {
            clauses.push(`{ ?item wdt:P4835 "${meta.tvdbId}" . }`);
        }

        if (clauses.length === 0) return null;

        const sparql = `SELECT DISTINCT ?faId WHERE { { ${clauses.join(' UNION ')} } ?item wdt:P480 ?faId . } LIMIT 1`;
        const url = `https://query.wikidata.org/sparql?format=json&query=${encodeURIComponent(sparql)}`;

        try {
            const res = await gmGet(url, {
                Accept: 'application/sparql-results+json',
                'User-Agent': 'ArrFilmAffinityUserscript/1.1 (Tampermonkey)',
            });
            if (res.status < 200 || res.status >= 300) {
                log('Wikidata HTTP', res.status);
                return null;
            }
            const data = JSON.parse(res.responseText);
            const faId = data?.results?.bindings?.[0]?.faId?.value?.trim();
            if (faId && /^\d+$/.test(faId)) {
                log('Wikidata resolved FA ID:', faId);
                return faId;
            }
        } catch (err) {
            log('Wikidata lookup error:', err);
        }
        return null;
    }

    // ================== TIER 2: FILMAFFINITY SEARCH FALLBACK ==================
    function normalizeTitle(str) {
        return (str || '')
            .replace(/\((?:Serie de TV|Miniserie de TV|TV Series|TV Miniseries|TV)\)/gi, '')
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toLowerCase()
            .replace(/[^a-z0-9\s]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    }

    function titleSimilarity(a, b) {
        const na = normalizeTitle(a);
        const nb = normalizeTitle(b);
        if (!na || !nb) return 0;
        if (na === nb) return 100;
        if (na.includes(nb) || nb.includes(na)) return 82;

        const wordsA = new Set(na.split(' '));
        const wordsB = new Set(nb.split(' '));
        let overlap = 0;
        for (const w of wordsA) {
            if (wordsB.has(w)) overlap++;
        }
        const union = new Set([...wordsA, ...wordsB]).size;
        return union ? Math.round((overlap / union) * 80) : 0;
    }

    function isCloudflareOrBlocked(res) {
        if (res.status === 403 || res.status === 429 || res.status === 503) return true;
        const body = res.responseText || '';
        return (
            body.includes('cf-browser-verification') ||
            body.includes('Just a moment...') ||
            body.includes('Attention Required! | Cloudflare')
        );
    }

    async function searchFilmAffinity(meta) {
        const queries = [];
        if (meta.originalTitle) queries.push(meta.originalTitle);
        if (meta.title && normalizeTitle(meta.title) !== normalizeTitle(meta.originalTitle)) {
            queries.push(meta.title);
        }

        for (const query of queries) {
            const url = `https://www.filmaffinity.com/es/search.php?stype=title&stext=${encodeURIComponent(query)}`;
            try {
                const res = await gmGet(url);
                if (isCloudflareOrBlocked(res)) {
                    return { faId: null, blocked: true };
                }

                // FilmAffinity redirects directly to the film page on an exact single match
                const directMatch = (res.finalUrl || '').match(/\/film(\d+)\.html/i);
                if (directMatch) {
                    return { faId: directMatch[1], directHtml: res.responseText, blocked: false };
                }

                const doc = new DOMParser().parseFromString(res.responseText, 'text/html');
                const items = Array.from(doc.querySelectorAll('.se-it'));
                let best = null;

                for (const item of items) {
                    const link = item.querySelector('.mc-title a[href*="/film"], a[href*="/film"]');
                    const idMatch = link?.getAttribute('href')?.match(/\/film(\d+)\.html/i);
                    if (!idMatch) continue;

                    const rawTitle = link.textContent.trim();
                    const isTvResult = /\((?:Serie de TV|Miniserie de TV|TV Series|TV Miniseries|TV)\)/i.test(rawTitle);

                    const yearText = item.querySelector('.ye-w, .mc-year')?.textContent || '';
                    const yearMatch = yearText.match(/\b(19\d{2}|20\d{2})\b/);
                    const itemYear = yearMatch ? parseInt(yearMatch[1], 10) : null;

                    let score = Math.max(
                        titleSimilarity(rawTitle, meta.originalTitle),
                        titleSimilarity(rawTitle, meta.title)
                    );

                    // Adjust by media type (Series vs Movie)
                    if (meta.mediaType === 'series') {
                        score += isTvResult ? 15 : -25;
                    } else {
                        score += isTvResult ? -30 : 5;
                    }

                    // Adjust by release year
                    if (meta.year && itemYear) {
                        const diff = Math.abs(meta.year - itemYear);
                        if (diff === 0) score += 25;
                        else if (diff === 1) score += 12;
                        else if (diff > 2) score -= 25;
                    }

                    if (!best || score > best.score) {
                        best = { faId: idMatch[1], score, rawTitle, itemYear };
                    }
                }

                log('Best FA search candidate for', query, best);
                if (best && best.score >= 70) {
                    return { faId: best.faId, directHtml: null, blocked: false };
                }
            } catch (err) {
                log('FilmAffinity search error:', err);
            }
        }

        return { faId: null, blocked: false };
    }

    // ================== FILMAFFINITY PAGE PARSING ==================
    function parseFaFilmHtml(html) {
        const doc = new DOMParser().parseFromString(html, 'text/html');

        const rawScore = doc.querySelector('#movie-rat-avg')?.textContent?.trim() || '';
        const score = /^\d+([.,]\d+)?$/.test(rawScore) ? rawScore.replace(',', '.') : null;

        const rawVotes =
            doc.querySelector('#movie-count-rat span[itemprop="ratingCount"]')?.textContent?.trim() ||
            doc.querySelector('#movie-count-rat')?.textContent?.trim() ||
            '';
        const votesNum = rawVotes.replace(/[^\d]/g, '');
        const votes = votesNum ? parseInt(votesNum, 10) : null;

        const faTitle =
            doc.querySelector('#main-title span[itemprop="name"]')?.textContent?.trim() ||
            doc.querySelector('#main-title')?.textContent?.trim() ||
            null;

        return { score, votes, faTitle };
    }

    async function fetchFaDetails(faId, preloadedHtml = null) {
        if (preloadedHtml) {
            return { ...parseFaFilmHtml(preloadedHtml), blocked: false };
        }

        const url = `https://www.filmaffinity.com/es/film${faId}.html`;
        try {
            const res = await gmGet(url);
            if (isCloudflareOrBlocked(res) || res.status < 200 || res.status >= 300) {
                log('FilmAffinity blocked or failed fetching page:', res.status);
                return { score: null, votes: null, faTitle: null, blocked: true };
            }
            return { ...parseFaFilmHtml(res.responseText), blocked: false };
        } catch (err) {
            log('Error fetching FilmAffinity page:', err);
            return { score: null, votes: null, faTitle: null, blocked: true };
        }
    }

    // ================== FULL RESOLUTION + CACHE ==================
    async function resolveFilmAffinity(meta, forceRefresh = false) {
        const cache = loadCache();
        const key = getCacheKey(meta);
        const legacyKey = getLegacyCacheKey(meta);
        const cached = cache[key] || (legacyKey !== key ? cache[legacyKey] : null);

        if (!forceRefresh && isEntryFresh(cached, meta)) {
            log('Cache hit:', key, cached);
            return cached;
        }

        // Reuse cached faId if only the score TTL expired
        let faId = !forceRefresh && cached?.faId ? cached.faId : null;
        let matchedBy = cached?.matchedBy || null;
        let preloadedHtml = null;
        let blocked = false;

        if (!faId) {
            faId = await lookupFaIdViaWikidata(meta);
            if (faId) {
                matchedBy = 'Wikidata';
            }
        }

        if (!faId) {
            const searchRes = await searchFilmAffinity(meta);
            faId = searchRes.faId;
            preloadedHtml = searchRes.directHtml || null;
            blocked = Boolean(searchRes.blocked);
            if (faId) {
                matchedBy = 'FilmAffinity Search';
            }
        }

        let result;
        if (faId) {
            const details = await fetchFaDetails(faId, preloadedHtml);
            blocked = blocked || details.blocked;
            result = {
                faId,
                score: details.score,
                votes: details.votes,
                faTitle: details.faTitle || cached?.faTitle || null,
                matchedBy: matchedBy || 'FilmAffinity',
                blocked,
                fetchedAt: Date.now(),
            };
        } else {
            result = {
                faId: null,
                score: null,
                votes: null,
                faTitle: null,
                matchedBy: null,
                blocked,
                fetchedAt: Date.now(),
            };
        }

        // Do not cache temporary block failures when no faId was resolved
        if (!(result.blocked && !result.faId)) {
            cache[key] = result;
            if (legacyKey !== key && cache[legacyKey]) {
                delete cache[legacyKey];
            }
            saveCache(cache);
        }

        return result;
    }

    // ================== UI RENDERING ==================
    function formatVotes(votes) {
        if (!votes || votes <= 0) return '';
        if (votes >= 1000000) return `${(votes / 1000000).toFixed(1)}M`;
        if (votes >= 1000) return `${(votes / 1000).toFixed(1)}k`;
        return votes.toLocaleString('en-US');
    }

    function normalizeScoreDisplay(score) {
        return score ? String(score).replace(',', '.') : null;
    }

    function getRatingComponentPrefix(el) {
        const cls = typeof el?.className === 'string' ? el.className : '';
        const m = cls.match(/\b((?:Tmdb|Imdb|RottenTomatoes|Metacritic|Trakt|Heart)Rating)-/);
        return m ? m[1] : null;
    }

    function lowestCommonAncestor(a, b) {
        const ancestors = new Set();
        for (let node = a; node; node = node.parentElement) {
            ancestors.add(node);
        }
        for (let node = b; node; node = node.parentElement) {
            if (ancestors.has(node)) return node;
        }
        return null;
    }

    function countNonBadgeChildren(el) {
        let count = 0;
        for (const child of el.children) {
            if (child.id !== BADGE_ID) count++;
        }
        return count;
    }

    function isRatingWrapper(el, prefix) {
        if (!el) return false;
        const cls = typeof el.className === 'string' ? el.className : '';
        if (/\b(?:MovieDetails|SeriesDetails|MovieRatings|Ratings)-/.test(cls)) return false;
        if (el.tagName === 'A') return true;
        if (getRatingComponentPrefix(el) === prefix) return true;
        if (/\b(?:Tooltip|Popover|Link)-/.test(cls)) return true;
        // Escape classless inline tooltip trigger spans wrapping a single rating
        return el.tagName === 'SPAN' && countNonBadgeChildren(el) === 1;
    }

    function isSeerrRatingLink(el) {
        if (!el || el.tagName !== 'A' || el.closest(`#${BADGE_ID}`)) return false;
        const hasIcon = Boolean(el.querySelector('svg, img'));
        if (!hasIcon) return false;
        const text = (el.textContent || '').trim();
        // Native rating links display short numeric/percent values (e.g. "78%", "8.1", "85% / 92%")
        return text.length > 0 && text.length <= 24 && /\d/.test(text);
    }

    function findSeerrMountTarget({ allowFallback = false } = {}) {
        // 1. Native Overseerr / Jellyseerr / Seerr ratings bar
        const ratingsRow = document.querySelector('.media-ratings');
        if (ratingsRow) {
            const ratingLinks = Array.from(ratingsRow.querySelectorAll('a.media-rating')).filter(
                (el) => !el.closest(`#${BADGE_ID}`)
            );
            const lastRating = ratingLinks[ratingLinks.length - 1] || null;
            if (lastRating && lastRating.parentElement === ratingsRow) {
                return { container: ratingsRow, insertAfter: lastRating, isSeerr: true, isFallback: false };
            }
            const children = Array.from(ratingsRow.children).filter((el) => el.id !== BADGE_ID);
            return {
                container: ratingsRow,
                insertAfter: children[children.length - 1] || null,
                isSeerr: true,
                isFallback: false,
            };
        }

        // 2. Resilient provider-link LCA heuristic (covers Tailwind refactors without .media-ratings)
        const scope = document.querySelector('.media-header, .media-overview, main') || document.body;
        const candidateLinks = Array.from(
            scope.querySelectorAll(
                'a[href*="rottentomatoes.com"], a[href*="imdb.com/title/"], a[href*="themoviedb.org/movie/"], a[href*="themoviedb.org/tv/"], a[href*="myanimelist.net"]'
            )
        ).filter(isSeerrRatingLink);

        if (candidateLinks.length >= 2) {
            const firstEl = candidateLinks[0];
            const lastEl = candidateLinks[candidateLinks.length - 1];
            const lca = lowestCommonAncestor(firstEl, lastEl);
            if (lca && lca !== document.body && lca !== scope) {
                let lastChild = lastEl;
                while (lastChild.parentElement && lastChild.parentElement !== lca) {
                    lastChild = lastChild.parentElement;
                }
                if (lastChild.parentElement === lca) {
                    return { container: lca, insertAfter: lastChild, isSeerr: true, isFallback: false };
                }
            }
        } else if (candidateLinks.length === 1) {
            const onlyEl = candidateLinks[0];
            if (onlyEl.parentElement) {
                return { container: onlyEl.parentElement, insertAfter: onlyEl, isSeerr: true, isFallback: false };
            }
        }

        // 3. Delayed fallback for upcoming/obscure titles where Seerr renders no ratings row
        if (!allowFallback) return null;

        const fallbackSelectors = ['.media-facts', '.media-title', '.media-overview-left'];
        for (const sel of fallbackSelectors) {
            const el = document.querySelector(sel);
            if (el) return { container: el, insertAfter: null, isSeerr: true, isFallback: true };
        }

        const h1 = document.querySelector('h1');
        return h1?.parentElement
            ? { container: h1.parentElement, insertAfter: h1, isSeerr: true, isFallback: true }
            : null;
    }

    function findMountTarget(route, options = {}) {
        if (route.service === 'seerr') {
            return findSeerrMountTarget(options);
        }

        const headerScope =
            document.querySelector('[class*="MovieDetails-header-"], [class*="SeriesDetails-header-"]') ||
            document;

        // 1. Prefer inserting right after the last native rating element (TMDB, IMDb, RT, Metacritic, Trakt, Heart)
        const rawRatings = Array.from(
            headerScope.querySelectorAll(
                '[class*="TmdbRating-"], [class*="ImdbRating-"], [class*="RottenTomatoesRating-"], [class*="MetacriticRating-"], [class*="TraktRating-"], [class*="HeartRating-"]'
            )
        );

        // Keep one representative element per distinct rating component (in DOM order)
        const distinctRatings = [];
        const seenPrefixes = new Set();
        for (const el of rawRatings) {
            const prefix = getRatingComponentPrefix(el);
            if (prefix && !seenPrefixes.has(prefix)) {
                seenPrefixes.add(prefix);
                distinctRatings.push(el);
            }
        }

        if (distinctRatings.length >= 2) {
            // The Lowest Common Ancestor of distinct ratings is guaranteed to be
            // the shared ratings row container — outside every individual Tooltip wrapper
            const firstEl = distinctRatings[0];
            const lastEl = distinctRatings[distinctRatings.length - 1];
            const lca = lowestCommonAncestor(firstEl, lastEl);
            if (lca) {
                let lastChild = lastEl;
                while (lastChild.parentElement && lastChild.parentElement !== lca) {
                    lastChild = lastChild.parentElement;
                }
                if (lastChild.parentElement === lca) {
                    return { container: lca, insertAfter: lastChild };
                }
            }
        } else if (distinctRatings.length === 1) {
            let lastEl = distinctRatings[0];
            const prefix = getRatingComponentPrefix(lastEl);
            while (lastEl.parentElement && isRatingWrapper(lastEl.parentElement, prefix)) {
                lastEl = lastEl.parentElement;
            }
            if (lastEl.parentElement) {
                return { container: lastEl.parentElement, insertAfter: lastEl };
            }
        }

        // 2. Direct ratings row container (singular or plural class names across Radarr/Sonarr versions)
        const selectors =
            route.service === 'radarr'
                ? [
                      '[class*="MovieDetails-movieRatings-"]',
                      '[class*="MovieDetails-ratings-"]',
                      '[class*="MovieDetails-rating-"]',
                      '[class*="MovieRatings-"]',
                      '[class*="Ratings-ratings-"]',
                      '[class*="MovieDetails-details-"]',
                      '[class*="MovieDetails-titleContainer-"]',
                  ]
                : [
                      '[class*="SeriesDetails-ratings-"]',
                      '[class*="SeriesDetails-rating-"]',
                      '[class*="Ratings-ratings-"]',
                      '[class*="SeriesDetails-details-"]',
                      '[class*="SeriesDetails-titleContainer-"]',
                  ];

        for (const sel of selectors) {
            const el = headerScope.querySelector(sel);
            if (el) return { container: el, insertAfter: null };
        }

        const h1 = document.querySelector('h1');
        return h1?.parentElement ? { container: h1.parentElement, insertAfter: null } : null;
    }

    function measureSiblingIconHeight(container, isSeerr = false) {
        const minH = isSeerr ? 14 : 16;
        const maxHLimit = isSeerr ? 32 : 36;
        const fallbackH = isSeerr ? 18 : 24;
        const icons = container.querySelectorAll('svg:not(.arr-fa-icon), img:not(.arr-fa-icon)');
        let maxH = 0;
        for (const icon of icons) {
            const rect = icon.getBoundingClientRect();
            if (rect.height >= minH && rect.height <= maxHLimit) {
                maxH = Math.max(maxH, rect.height);
            }
        }
        return maxH || fallbackH;
    }

    function needsLeftSpacing(container, insertAfter) {
        try {
            const cs = getComputedStyle(container);
            const colGap = parseFloat(cs.columnGap) || 0;
            const gap = parseFloat(cs.gap) || 0;
            if (colGap > 0 || gap > 0) return false;

            // Check if the preceding sibling (or its inner rating span) already provides right spacing
            let probe = insertAfter;
            for (let depth = 0; probe && depth < 3; depth++) {
                const pcs = getComputedStyle(probe);
                if ((parseFloat(pcs.marginRight) || 0) >= 6 || (parseFloat(pcs.paddingRight) || 0) >= 6) {
                    return false;
                }
                probe = probe.firstElementChild;
            }
        } catch {
            // Fall through to default spacing
        }
        return true;
    }

    function removeBadge() {
        document.getElementById(BADGE_ID)?.remove();
    }

    function renderBadge(target, state, meta, onRefresh) {
        injectStyles();

        const { container, insertAfter, isSeerr = false, isFallback = false } = target;

        let badge = document.getElementById(BADGE_ID);
        if (!badge) {
            badge = document.createElement('span');
            badge.id = BADGE_ID;
        }

        if (insertAfter && insertAfter.parentElement === container) {
            if (badge.previousElementSibling !== insertAfter) {
                insertAfter.insertAdjacentElement('afterend', badge);
            }
        } else if (badge.parentElement !== container) {
            container.appendChild(badge);
        }

        const iconHtml = buildFaIconHtml(measureSiblingIconHeight(container, isSeerr), isSeerr);

        badge.className = '';
        if (isSeerr) {
            badge.classList.add('arr-fa-seerr');
            if (isFallback) {
                badge.classList.add('arr-fa-seerr-fallback');
            } else {
                container.classList.add('arr-fa-seerr-ratings-host');
            }
        } else if (needsLeftSpacing(container, insertAfter)) {
            badge.classList.add('arr-fa-spaced');
        }
        badge.innerHTML = '';

        if (state.loading) {
            badge.classList.add('arr-fa-loading');
            badge.innerHTML = `${iconHtml}<span class="arr-fa-muted">…</span>`;
            return;
        }

        if (state.faId) {
            const faUrl = `https://www.filmaffinity.com/es/film${state.faId}.html`;
            const link = document.createElement('a');
            link.className = 'arr-fa-link';
            link.href = faUrl;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';

            const displayScore = normalizeScoreDisplay(state.score);
            const dateStr = state.fetchedAt ? new Date(state.fetchedAt).toLocaleDateString('en-US') : '';
            const lines = [];
            if (state.faTitle) lines.push(state.faTitle);
            if (displayScore && state.votes) {
                lines.push(`FilmAffinity: ${displayScore}/10 (${formatVotes(state.votes)} votes)`);
            } else if (displayScore) {
                lines.push(`FilmAffinity: ${displayScore}/10`);
            }
            if (state.blocked) {
                lines.push('Could not fetch score (temporary block). Click to open FilmAffinity.');
            } else {
                lines.push(`Source: ${state.matchedBy || 'FilmAffinity'} · Updated: ${dateStr}`);
            }
            link.title = lines.join('\n');

            const labelHtml = displayScore
                ? `<span class="arr-fa-score">${displayScore}</span>`
                : `<span class="arr-fa-score arr-fa-muted">${state.blocked ? 'View' : 'N/A'}</span>`;

            link.innerHTML = `${iconHtml}${labelHtml}`;
            badge.appendChild(link);
        } else {
            badge.classList.add('arr-fa-miss');
            const query = encodeURIComponent(meta?.originalTitle || meta?.title || '');
            const searchUrl = `https://www.filmaffinity.com/es/search.php?stext=${query}`;
            const link = document.createElement('a');
            link.className = 'arr-fa-link';
            link.href = searchUrl;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.title = state.blocked
                ? 'FilmAffinity blocked automatic lookup. Click to search manually.'
                : 'No automatic match found. Click to search on FilmAffinity.';
            link.innerHTML = `${iconHtml}<span class="arr-fa-score arr-fa-muted">Search</span>`;
            badge.appendChild(link);
        }

        const refreshBtn = document.createElement('button');
        refreshBtn.type = 'button';
        refreshBtn.className = 'arr-fa-refresh';
        refreshBtn.title = 'Refresh FilmAffinity rating';
        refreshBtn.textContent = '↻';
        refreshBtn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            onRefresh();
        });
        badge.appendChild(refreshBtn);
    }

    // ================== SPA LIFECYCLE ==================
    async function waitForMountAndMeta(route, runId, maxAttempts = 25) {
        const apiMetaPromise = fetchAppMetadata(route);
        let apiMeta = null;
        let apiResolved = false;

        apiMetaPromise.then((m) => {
            apiMeta = m;
            apiResolved = true;
        });

        for (let i = 0; i < maxAttempts; i++) {
            if (runId !== activeRunId) return null;

            // Give Seerr's async ratings row ~2s to mount before falling back to header/title
            const allowFallback = route.service !== 'seerr' || i >= 10;
            const target = findMountTarget(route, { allowFallback });
            const domMeta = extractDomMetadata(route);

            if (target && (apiMeta || (apiResolved && domMeta))) {
                return { target, meta: apiMeta || domMeta };
            }

            await new Promise((r) => setTimeout(r, 200));
        }

        if (runId !== activeRunId) return null;
        const target = findMountTarget(route, { allowFallback: true });
        const meta = apiMeta || extractDomMetadata(route);
        return target && meta ? { target, meta } : null;
    }

    function needsSeerrRelocation(route) {
        if (route.service !== 'seerr') return false;
        const badge = document.getElementById(BADGE_ID);
        if (!badge || !badge.classList.contains('arr-fa-seerr-fallback')) return false;
        return Boolean(findSeerrMountTarget({ allowFallback: false }));
    }

    async function handleRouteChange(forceRefresh = false) {
        const currentPath = location.pathname;
        const route = parseRoute(currentPath);

        if (!route) {
            lastHandledPath = currentPath;
            activeRunId++;
            removeBadge();
            return;
        }

        if (
            !forceRefresh &&
            currentPath === lastHandledPath &&
            document.getElementById(BADGE_ID) &&
            !needsSeerrRelocation(route)
        ) {
            return;
        }

        lastHandledPath = currentPath;
        const runId = ++activeRunId;
        removeBadge();

        const ready = await waitForMountAndMeta(route, runId);
        if (!ready || runId !== activeRunId) return;

        const { target, meta } = ready;
        log('Detected metadata:', meta);

        const triggerRefresh = () => handleRouteChange(true);
        renderBadge(target, { loading: true }, meta, triggerRefresh);

        const result = await resolveFilmAffinity(meta, forceRefresh);
        if (runId !== activeRunId) return;

        // Re-query mount target in case React re-rendered the header or ratings row appeared while loading
        const liveTarget = findMountTarget(route, { allowFallback: true }) || target;
        renderBadge(liveTarget, { loading: false, ...result }, meta, triggerRefresh);
    }

    function scheduleRouteCheck() {
        clearTimeout(mountRetryTimer);
        mountRetryTimer = setTimeout(() => {
            handleRouteChange(false);
        }, 120);
    }

    function installSpaHooks() {
        const hist = pageWin.history;
        if (hist && !hist.__arrFaHooked) {
            hist.__arrFaHooked = true;
            const origPush = hist.pushState;
            const origReplace = hist.replaceState;

            hist.pushState = function (...args) {
                const res = origPush.apply(this, args);
                scheduleRouteCheck();
                return res;
            };
            hist.replaceState = function (...args) {
                const res = origReplace.apply(this, args);
                scheduleRouteCheck();
                return res;
            };
        }

        window.addEventListener('popstate', scheduleRouteCheck);

        // Fallback if React re-mounts the detail header or Seerr's ratings row loads asynchronously
        const observer = new MutationObserver(() => {
            const route = parseRoute(location.pathname);
            if (!route) return;
            if (
                location.pathname !== lastHandledPath ||
                !document.getElementById(BADGE_ID) ||
                needsSeerrRelocation(route)
            ) {
                scheduleRouteCheck();
            }
        });

        observer.observe(document.body, { childList: true, subtree: true });
    }

    installSpaHooks();
    scheduleRouteCheck();
})();
