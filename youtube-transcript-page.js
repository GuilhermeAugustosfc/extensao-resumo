// youtube-transcript-page.js
// Script injetado no contexto da PÁGINA (MAIN world)
// Usa iframe oculto para navegar à página do vídeo e extrair transcrição
// com o contexto completo da sessão do YouTube

(function() {
    'use strict';

    const RE_XML_TRANSCRIPT = /<text start="([^"]*)" dur="([^"]*)">([^<]*)<\/text>/g;
    const SUBFRAME_PREFIX = '__yt_transcript_frame:';
    const isTopFrame = window === window.top;

    function parseSubframeConfig() {
        if (isTopFrame) return null;
        const rawName = String(window.name || '');
        if (!rawName.startsWith(SUBFRAME_PREFIX)) return null;
        const payload = rawName.slice(SUBFRAME_PREFIX.length);
        const parts = payload.split(':');
        if (parts.length < 2) return null;
        const [token, videoId, ...rest] = parts;
        if (!token || !videoId) return null;
        return {
            token,
            videoId,
            targetLang: rest.join(':') || ''
        };
    }

    const subframeConfig = parseSubframeConfig();
    if (!isTopFrame && !subframeConfig) return;

    // Respostas de /api/timedtext que o player (com pot) realmente baixa.
    // A extensão não deve chamar essa URL sozinha: sem o token o YouTube responde 429.
    const captionCache = new Map();
    const inFlightTranscripts = new Map();
    let captionVersion = 0;
    let captionWaiters = [];

    installCaptionCapture();

    if (subframeConfig) {
        driveSubframePlayer(subframeConfig);
        return;
    }

    // ==================== UTILIDADES ====================

    function parseXmlTranscript(xmlBody, langCode) {
        const results = [...xmlBody.matchAll(RE_XML_TRANSCRIPT)];
        return results.map((result) => ({
            text: result[3],
            duration: parseFloat(result[2]),
            offset: parseFloat(result[1]),
            lang: langCode,
        }));
    }

    function decodeHtmlEntities(text) {
        // Usar replace manual em vez de innerHTML (Trusted Types do YouTube bloqueia innerHTML)
        const entities = {
            '&amp;': '&',
            '&lt;': '<',
            '&gt;': '>',
            '&quot;': '"',
            '&#39;': "'",
            '&apos;': "'",
            '&#x27;': "'",
            '&#x2F;': '/',
            '&#32;': ' ',
            '&nbsp;': ' ',
        };
        let decoded = text;
        for (const [entity, char] of Object.entries(entities)) {
            decoded = decoded.split(entity).join(char);
        }
        // Decode numeric entities (&#123; e &#x1F;)
        decoded = decoded.replace(/&#(\d+);/g, (_, num) => String.fromCharCode(parseInt(num, 10)));
        decoded = decoded.replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
        return decoded;
    }

    function findKey(obj, targetKey) {
        if (!obj || typeof obj !== 'object') return null;
        if (targetKey in obj) return obj[targetKey];
        for (const key of Object.keys(obj)) {
            const result = findKey(obj[key], targetKey);
            if (result !== null && result !== undefined) return result;
        }
        return null;
    }

    function getYtcfgValue(key) {
        if (window.ytcfg?.data_ && key in window.ytcfg.data_) {
            return window.ytcfg.data_[key];
        }
        if (typeof window.ytcfg?.get === 'function') {
            return window.ytcfg.get(key);
        }
        return undefined;
    }

    function getClientVersion() {
        return getYtcfgValue('INNERTUBE_CLIENT_VERSION') || '2.20260206.01.00';
    }

    function getInnertubeApiKey() {
        return getYtcfgValue('INNERTUBE_API_KEY') || '';
    }

    function getVisitorData() {
        return getYtcfgValue('VISITOR_DATA');
    }

    function getDelegatedSessionId() {
        return getYtcfgValue('DELEGATED_SESSION_ID');
    }

    function splitTextIntoChunks(text, maxChunkSize = 7500, overlap = 500) {
        if (!text) return [];
        if (text.length <= maxChunkSize) {
            return [text];
        }
        
        const chunks = [];
        let startIndex = 0;
        
        while (startIndex < text.length) {
            // Se o resto do texto cabe inteiramente no bloco, pegar o resto e encerrar
            if (startIndex + maxChunkSize >= text.length) {
                chunks.push(text.substring(startIndex).trim());
                break;
            }
            
            let endIndex = startIndex + maxChunkSize;
            
            // Tentar cortar em um espaço para evitar quebrar palavras no meio
            const lastSpace = text.lastIndexOf(' ', endIndex);
            if (lastSpace > startIndex + (maxChunkSize / 2)) {
                endIndex = lastSpace;
            }
            
            chunks.push(text.substring(startIndex, endIndex).trim());
            
            // Avançar considerando o overlap
            startIndex = endIndex - overlap;
            
            // Garantir que startIndex avança pelo menos 1 caractere para evitar loops infinitos
            if (startIndex <= endIndex - maxChunkSize) {
                startIndex = endIndex;
            }
        }
        
        return chunks;
    }

    // ==================== ESTRATÉGIA 1: Simular clique no botão de transcrição via YT API interna ====================

    /**
     * Usa a API interna do YouTube (yt.player) para buscar a transcrição
     * navegando para a página do vídeo via window.location da SPA do YouTube
     */
    async function fetchViaYtNavigate(videoId, targetLang) {
        console.log(`[YT-Transcript] === Estratégia 1: YT SPA navigate + extract ===`);

        return new Promise((resolve, reject) => {
            // Criar iframe oculto que navega para a página do vídeo
            const iframe = document.createElement('iframe');
            iframe.style.display = 'none';
            iframe.style.width = '0';
            iframe.style.height = '0';
            iframe.sandbox = ''; // Sem sandbox para ter acesso total
            
            // Usar about:blank primeiro, depois navegar
            iframe.src = `https://www.youtube.com/watch?v=${videoId}`;
            
            const timeout = setTimeout(() => {
                console.error('[YT-Transcript] iframe timeout (20s)');
                iframe.remove();
                reject(new Error('iframe timeout'));
            }, 20000);

            iframe.onload = async () => {
                try {
                    console.log('[YT-Transcript] iframe carregado');
                    
                    // Tentar acessar o conteúdo do iframe
                    const iframeDoc = iframe.contentDocument || iframe.contentWindow?.document;
                    if (!iframeDoc) {
                        throw new Error('Não conseguiu acessar document do iframe');
                    }

                    const iframeHtml = iframeDoc.documentElement.innerHTML;
                    console.log(`[YT-Transcript] iframe HTML: ${iframeHtml.length} chars`);

                    // Extrair ytInitialPlayerResponse do iframe
                    const iframeWindow = iframe.contentWindow;
                    const playerResponse = iframeWindow?.ytInitialPlayerResponse;
                    
                    if (playerResponse?.captions?.playerCaptionsTracklistRenderer?.captionTracks) {
                        const tracks = playerResponse.captions.playerCaptionsTracklistRenderer.captionTracks;
                        console.log(`[YT-Transcript] iframe: ${tracks.length} caption tracks`);
                        
                        let selected = targetLang
                            ? (tracks.find(t => t.languageCode === targetLang) || tracks.find(t => t.languageCode.startsWith(targetLang)))
                            : null;
                        const track = selected || tracks[0];
                        
                        // Fazer fetch do timedtext a partir do iframe (mesmo contexto)
                        const response = await iframeWindow.fetch(track.baseUrl);
                        if (response.ok) {
                            const xml = await response.text();
                            console.log(`[YT-Transcript] iframe fetch XML: ${xml.length} chars`);
                            if (xml.length > 0) {
                                let segments = parseXmlTranscript(xml, track.languageCode);
                                segments = segments.map(s => ({ ...s, text: decodeHtmlEntities(s.text) }));
                                if (segments.length > 0) {
                                    clearTimeout(timeout);
                                    iframe.remove();
                                    resolve({ error: null, segments, lang: track.languageCode });
                                    return;
                                }
                            }
                        }
                    }

                    throw new Error('iframe: sem dados de transcrição');
                } catch (e) {
                    console.warn(`[YT-Transcript] iframe erro: ${e.message}`);
                    clearTimeout(timeout);
                    iframe.remove();
                    reject(e);
                }
            };

            iframe.onerror = () => {
                clearTimeout(timeout);
                iframe.remove();
                reject(new Error('iframe falhou ao carregar'));
            };

            document.body.appendChild(iframe);
        });
    }

    // ==================== ESTRATÉGIA 2: Innertube com contexto completo ====================

    async function fetchViaInnertubeFullContext(videoId, targetLang) {
        console.log(`[YT-Transcript] === Estratégia 2: Innertube contexto completo ===`);

        const clientVersion = getClientVersion();
        const apiKey = getInnertubeApiKey();
        const visitorData = getVisitorData();
        const sessionId = getDelegatedSessionId();

        console.log(`[YT-Transcript] version=${clientVersion}, visitor=${visitorData?.substring(0,20)}...`);

        // Construir contexto completo como o YouTube faz
        const context = {
            client: {
                clientName: 'WEB',
                clientVersion: clientVersion,
                hl: document.documentElement.lang || 'pt',
                gl: 'BR',
                userAgent: navigator.userAgent,
                platform: 'DESKTOP',
                clientFormFactor: 'UNKNOWN_FORM_FACTOR',
            }
        };

        if (visitorData) {
            context.client.visitorData = visitorData;
        }

        if (sessionId) {
            context.user = { delegatedSessionId: sessionId };
        }

        // Tentar pegar SAPISIDHASH para autenticação
        const sapisidHash = await generateSapisidHash();
        const headers = {
            'Content-Type': 'application/json',
            'X-Youtube-Client-Name': '1',
            'X-Youtube-Client-Version': clientVersion,
        };
        if (sapisidHash) {
            headers['Authorization'] = `SAPISIDHASH ${sapisidHash}`;
        }
        if (visitorData) {
            headers['X-Goog-Visitor-Id'] = visitorData;
        }

        const playerUrl = `https://www.youtube.com/youtubei/v1/player?key=${apiKey}&prettyPrint=false`;
        console.log('[YT-Transcript] Innertube: POST /player...');

        const playerResponse = await fetch(playerUrl, {
            method: 'POST',
            headers: headers,
            credentials: 'include',
            body: JSON.stringify({ context, videoId })
        });

        if (!playerResponse.ok) {
            throw new Error(`player HTTP ${playerResponse.status}`);
        }

        const playerJson = await playerResponse.json();
        const status = playerJson?.playabilityStatus?.status;
        console.log(`[YT-Transcript] playabilityStatus=${status}`);

        // Tentar captions
        const captionTracks = playerJson?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
        if (captionTracks && captionTracks.length > 0) {
            console.log(`[YT-Transcript] ${captionTracks.length} tracks: ${captionTracks.map(t => t.languageCode).join(', ')}`);

            let selected = targetLang
                ? (captionTracks.find(t => t.languageCode === targetLang) || captionTracks.find(t => t.languageCode.startsWith(targetLang)))
                : null;
            const track = selected || captionTracks[0];

            // Buscar XML com mesmos headers
            const xmlResponse = await fetch(track.baseUrl, {
                credentials: 'include',
                headers: sapisidHash ? { 'Authorization': `SAPISIDHASH ${sapisidHash}` } : {}
            });

            if (xmlResponse.ok) {
                const xml = await xmlResponse.text();
                console.log(`[YT-Transcript] XML: ${xml.length} chars`);
                if (xml.length > 0 && xml.includes('<text')) {
                    let segments = parseXmlTranscript(xml, track.languageCode);
                    segments = segments.map(s => ({ ...s, text: decodeHtmlEntities(s.text) }));
                    if (segments.length > 0) {
                        return { error: null, segments, lang: track.languageCode };
                    }
                }
            }
        }

        // Tentar get_transcript
        const transcriptEndpoint = findKey(playerJson, 'getTranscriptEndpoint');
        if (transcriptEndpoint?.params) {
            console.log('[YT-Transcript] Tentando get_transcript...');
            const trUrl = `https://www.youtube.com/youtubei/v1/get_transcript?key=${apiKey}&prettyPrint=false`;
            const trResponse = await fetch(trUrl, {
                method: 'POST',
                headers: headers,
                credentials: 'include',
                body: JSON.stringify({ context, params: transcriptEndpoint.params })
            });

            if (trResponse.ok) {
                const trJson = await trResponse.json();
                const segments = extractSegmentsFromTranscriptJson(trJson, targetLang);
                if (segments.length > 0) {
                    return { error: null, segments, lang: targetLang || 'unknown' };
                }
            }
        }

        throw new Error(`Innertube full: status=${status}, sem dados`);
    }

    /**
     * Gera SAPISIDHASH para autenticação com a API do YouTube
     */
    async function generateSapisidHash() {
        try {
            const cookies = document.cookie.split(';').map(c => c.trim());
            const sapisid = cookies.find(c =>
                c.startsWith('SAPISID=')
                || c.startsWith('__Secure-3PAPISID=')
                || c.startsWith('__Secure-1PAPISID=')
            );
            if (!sapisid) return null;

            const value = sapisid.split('=')[1];
            const timestamp = Math.floor(Date.now() / 1000);
            const origin = window.location.origin;
            const input = `${timestamp} ${value} ${origin}`;

            const encoder = new TextEncoder();
            const data = encoder.encode(input);
            const hashBuffer = await crypto.subtle.digest('SHA-1', data);
            const hashArray = Array.from(new Uint8Array(hashBuffer));
            const hashHex = hashArray.map(b => b.toString(16).padStart(2, '0')).join('');

            return `${timestamp}_${hashHex}`;
        } catch (e) {
            console.warn('[YT-Transcript] SAPISIDHASH falhou:', e.message);
            return null;
        }
    }

    function extractSegmentsFromTranscriptJson(json, targetLang) {
        const transcriptRenderer = findKey(json, 'transcriptRenderer');
        const initialSegments = transcriptRenderer
            ?.content?.transcriptSearchPanelRenderer?.body
            ?.transcriptSegmentListRenderer?.initialSegments;

        if (initialSegments && initialSegments.length > 0) {
            const segs = initialSegments
                .map(seg => seg?.transcriptSegmentRenderer)
                .filter(Boolean)
                .map(seg => segmentFromRenderer(seg, targetLang))
                .filter(seg => seg.text);
            if (segs.length > 0) return segs;
        }

        // Busca recursiva
        const allSegs = [];
        function findAllSegs(obj) {
            if (!obj || typeof obj !== 'object') return;
            if (obj.transcriptSegmentRenderer) allSegs.push(obj.transcriptSegmentRenderer);
            for (const val of Object.values(obj)) findAllSegs(val);
        }
        findAllSegs(json);

        return allSegs.map(seg => segmentFromRenderer(seg, targetLang)).filter(seg => seg.text);
    }

    function segmentFromRenderer(seg, targetLang) {
        const start = parseInt(seg?.startMs || '0', 10);
        const end = parseInt(seg?.endMs || '0', 10);
        const text = decodeHtmlEntities(
            seg?.snippet?.runs?.map(r => r.text).join('') || seg?.snippet?.simpleText || ''
        ).trim();
        return {
            text,
            offset: (Number.isFinite(start) ? start : 0) / 1000,
            duration: end > start ? (end - start) / 1000 : 0,
            lang: targetLang || 'unknown'
        };
    }

    function langMatches(code, target) {
        if (!code || !target) return false;
        const a = String(code).toLowerCase();
        const b = String(target).toLowerCase();
        return a === b || a.startsWith(b + '-') || b.startsWith(a + '-');
    }

    function isAutomatedQueryBlock(text) {
        if (!text) return false;
        const sample = String(text).slice(0, 1200).toLowerCase();
        return sample.includes('automated queries')
            || sample.includes("we're sorry")
            || sample.includes('we’re sorry')
            || (sample.includes('<html') && sample.includes('sorry'));
    }

    function parseJson3Transcript(body, langCode) {
        const data = typeof body === 'string' ? JSON.parse(body) : body;
        const segments = [];
        for (const event of data?.events || []) {
            const text = (event?.segs || [])
                .map(seg => seg?.utf8 || '')
                .join('')
                .replace(/\n/g, ' ')
                .trim();
            if (!text) continue;
            segments.push({
                text,
                offset: (event.tStartMs || 0) / 1000,
                duration: (event.dDurationMs || 0) / 1000,
                lang: langCode || 'unknown'
            });
        }
        return segments;
    }

    function parseSrv3Transcript(xmlBody, langCode) {
        const results = [];
        const re = /<p\b([^>]*)>([\s\S]*?)<\/p>/g;
        let match;
        while ((match = re.exec(xmlBody))) {
            const t = match[1].match(/\bt="(\d+)"/);
            const d = match[1].match(/\bd="(\d+)"/);
            if (!t) continue;
            const text = decodeHtmlEntities(match[2].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
            if (!text) continue;
            results.push({
                text,
                offset: parseInt(t[1], 10) / 1000,
                duration: d ? parseInt(d[1], 10) / 1000 : 0,
                lang: langCode || 'unknown'
            });
        }
        return results;
    }

    function parseCaptionBody(body, langCode) {
        const trimmed = String(body || '').trim();
        if (!trimmed || isAutomatedQueryBlock(trimmed)) return [];
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
            try {
                return parseJson3Transcript(trimmed, langCode);
            } catch (e) {
                return [];
            }
        }
        if (trimmed.includes('<text')) {
            return parseXmlTranscript(trimmed, langCode)
                .map(seg => ({ ...seg, text: decodeHtmlEntities(seg.text).trim() }))
                .filter(seg => seg.text);
        }
        if (trimmed.includes('<p')) {
            return parseSrv3Transcript(trimmed, langCode);
        }
        return [];
    }

    function installCaptionCapture() {
        if (window.__ytCaptionCaptureInstalled) return;
        window.__ytCaptionCaptureInstalled = true;

        const originalFetch = window.fetch;
        if (typeof originalFetch === 'function') {
            window.fetch = function(input, init) {
                const responsePromise = originalFetch.apply(this, arguments);
                const url = captionRequestUrl(input);
                if (!url || !url.includes('timedtext')) return responsePromise;
                const extra = requestBodyText(init) || requestBodyText(input);
                return responsePromise.then(response => {
                    try {
                        response.clone().text().then(text => {
                            rememberCaption(url, text, extra);
                        }).catch(() => {});
                    } catch (e) { /* não atrapalha o fetch original do player */ }
                    return response;
                });
            };
        }

        const originalOpen = XMLHttpRequest.prototype.open;
        const originalSend = XMLHttpRequest.prototype.send;
        XMLHttpRequest.prototype.open = function(method, url) {
            this.__ytCaptionUrl = url;
            return originalOpen.apply(this, arguments);
        };
        XMLHttpRequest.prototype.send = function(body) {
            const extra = requestBodyText(body);
            this.addEventListener('load', function() {
                const url = this.__ytCaptionUrl;
                if (!url || !String(url).includes('timedtext')) return;
                let text = '';
                try {
                    if (!this.responseType || this.responseType === 'text') text = this.responseText;
                    else if (this.responseType === 'json') text = JSON.stringify(this.response);
                } catch (e) { /* responseType incompatível */ }
                rememberCaption(url, text, extra);
            });
            return originalSend.apply(this, arguments);
        };
    }

    function captionRequestUrl(input) {
        if (!input) return '';
        if (typeof input === 'string') return input;
        if (typeof input.url === 'string') return input.url;
        return '';
    }

    function requestBodyText(body) {
        if (!body) return '';
        if (typeof body === 'string') return body;
        if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return body.toString();
        return '';
    }

    function storeCaption(videoId, lang, text, logLabel) {
        if (!videoId || !text || isAutomatedQueryBlock(text) || text.length < 20) return null;
        if (!parseCaptionBody(text, lang).length && !text.includes('<text') && !text.includes('"events"') && !text.includes('<p')) {
            return null;
        }

        let slot = captionCache.get(videoId);
        if (!slot) {
            slot = { byLang: new Map(), latest: null };
            captionCache.set(videoId, slot);
        }
        const entry = { body: text, lang, version: ++captionVersion };
        slot.latest = entry;
        if (lang) slot.byLang.set(lang.toLowerCase(), entry);

        const pending = captionWaiters;
        captionWaiters = [];
        for (const waiter of pending) {
            if (waiter(videoId, entry) !== true) captionWaiters.push(waiter);
        }
        const suffix = logLabel ? ` [${logLabel}]` : '';
        console.log(`[YT-Transcript] legenda do player capturada${suffix} (${videoId}, ${lang || 'sem lang'}, ${text.length} chars)`);
        return entry;
    }

    function rememberCaption(url, text, extra) {
        if (!text || isAutomatedQueryBlock(text) || text.length < 20) return;
        let videoId = '';
        let lang = '';
        try {
            const parsed = new URL(url, location.href);
            videoId = parsed.searchParams.get('v') || '';
            lang = parsed.searchParams.get('tlang') || parsed.searchParams.get('lang') || '';
        } catch (e) { /* URL relativa inválida */ }
        if (!videoId && extra) {
            const fromBody = String(extra).match(/(?:^|[?&])v=([a-zA-Z0-9_-]{11})/);
            if (fromBody) videoId = fromBody[1];
        }
        if (!videoId && subframeConfig?.videoId) {
            videoId = subframeConfig.videoId;
        }
        if (!videoId) {
            try { videoId = new URL(location.href).searchParams.get('v') || ''; } catch (e) { videoId = ''; }
        }
        if (!videoId) return;

        const entry = storeCaption(videoId, lang, text);
        if (entry && subframeConfig) {
            try {
                window.parent.postMessage({
                    source: 'yt-transcript-frame',
                    type: 'caption',
                    token: subframeConfig.token,
                    videoId,
                    lang: entry.lang,
                    body: entry.body,
                }, window.location.origin);
            } catch (e) { /* janela pai indisponível */ }
        }
    }

    function cachedCaption(videoId, targetLang) {
        const slot = captionCache.get(videoId);
        if (!slot) return null;
        if (!targetLang) return slot.latest;
        const exact = slot.byLang.get(String(targetLang).toLowerCase());
        if (exact) return exact;
        for (const [lang, entry] of slot.byLang) {
            if (langMatches(lang, targetLang)) return entry;
        }
        return null;
    }

    function waitForCaption(videoId, targetLang, timeoutMs) {
        const existing = cachedCaption(videoId, targetLang);
        const startVersion = existing?.version || 0;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                const current = cachedCaption(videoId, targetLang) || captionCache.get(videoId)?.latest;
                if (current?.body && current.version !== startVersion) resolve(current);
                else if (current?.body && !targetLang) resolve(current);
                else if (captionCache.get(videoId)?.latest?.body) resolve(captionCache.get(videoId).latest);
                else reject(new Error('o player não baixou a legenda'));
            }, timeoutMs);
            captionWaiters.push((vid, entry) => {
                if (vid !== videoId || entry.version <= startVersion) return false;
                if (targetLang && entry.lang && !langMatches(entry.lang, targetLang)) return false;
                clearTimeout(timer);
                resolve(entry);
                return true;
            });
        });
    }

    function sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    function choosePlayerTrack(tracks, targetLang) {
        if (!Array.isArray(tracks) || !tracks.length) return null;
        const codeOf = (track) => track?.languageCode || track?.language || '';
        const isManual = (track) => track?.kind !== 'asr';
        const isDefaultTrack = (track) => Boolean(track?.isDefault || track?.is_default);
        const labelOf = (track) => String(
            track?.displayName || track?.name?.simpleText || track?.name || ''
        ).toLowerCase();
        const isAutoDubbed = (track) => {
            const label = labelOf(track);
            return label.includes('dub') || label.includes('dubl') || label.includes('auto-translated');
        };

        if (targetLang) {
            const matches = tracks.filter(track => langMatches(codeOf(track), targetLang));
            if (!matches.length) return null;
            return matches.find(isManual) || matches.find(isDefaultTrack) || matches[0] || null;
        }

        const nonDubbed = tracks.filter(track => !isAutoDubbed(track));
        const activePool = nonDubbed.length ? nonDubbed : tracks;

        const defaultManual = activePool.find(track => isDefaultTrack(track) && isManual(track));
        if (defaultManual) return defaultManual;

        const defaultAny = activePool.find(isDefaultTrack);
        if (defaultAny) return defaultAny;

        const pageLang = String(document.documentElement?.lang || 'pt').split('-')[0].toLowerCase();
        const preferredLangs = Array.from(new Set([pageLang, 'pt', 'en'].filter(Boolean)));

        for (const lang of preferredLangs) {
            const manualPref = activePool.find(track => isManual(track) && langMatches(codeOf(track), lang));
            if (manualPref) return manualPref;
        }

        const anyManual = activePool.find(isManual);
        if (anyManual) return anyManual;

        for (const lang of preferredLangs) {
            const asrPref = activePool.find(track => langMatches(codeOf(track), lang));
            if (asrPref) return asrPref;
        }

        return activePool[0] || null;
    }

    async function readPlayerTracks(player, videoId, targetLang) {
        if (typeof player.loadModule === 'function') {
            try { player.loadModule('captions'); } catch (e) { /* módulo opcional */ }
            try { player.loadModule('cc'); } catch (e) { /* módulo opcional */ }
        }
        for (let attempt = 0; attempt < 12; attempt++) {
            // A legenda pode chegar pelo player antes da lista de faixas aparecer.
            if (cachedCaption(videoId, targetLang)?.body) return [];
            try {
                const tracks = player.getOption('captions', 'tracklist') || [];
                if (tracks.length) return tracks;
            } catch (e) { /* player ainda sem o módulo de legendas */ }
            await sleep(250);
        }
        return [];
    }

    function segmentsFromCache(videoId, targetLang) {
        const cached = cachedCaption(videoId, targetLang);
        if (!cached?.body) return null;
        const segments = parseCaptionBody(cached.body, cached.lang || targetLang);
        if (!segments.length) return null;
        return { error: null, segments, lang: cached.lang || targetLang || 'unknown' };
    }

    function findPlayerForVideo(videoId) {
        const candidates = ['movie_player', 'inline-preview-player', 'c4-player'];
        for (const id of candidates) {
            const player = document.getElementById(id);
            if (!player || typeof player.setOption !== 'function') continue;
            const playingId = player.getVideoData?.()?.video_id;
            if (playingId && playingId === videoId) {
                return player;
            }
        }
        return null;
    }

    /**
     * Pede a faixa ao player da página. O player faz o POST/GET em /api/timedtext
     * com o pot da sessão; a gente só lê a resposta. Sem esse token o YouTube
     * devolve a página "automated queries".
     */
    async function fetchViaPlayerCaptions(videoId, targetLang) {
        console.log('[YT-Transcript] === Player: legenda com pot da sessão ===');
        const hit = segmentsFromCache(videoId, targetLang);
        if (hit) {
            console.log(`[YT-Transcript] cache do player: ${hit.segments.length} segs`);
            return hit;
        }

        const player = findPlayerForVideo(videoId);
        if (!player) {
            throw new Error('vídeo não está carregado no player da página');
        }

        let tracks = await readPlayerTracks(player, videoId, targetLang);
        let early = segmentsFromCache(videoId, targetLang);
        if (early) return early;
        if (!tracks.length) {
            const ccButton = player.querySelector('.ytp-subtitles-button');
            if (ccButton && ccButton.getAttribute('aria-pressed') !== 'true') {
                // Ligar o CC faz o player baixar a legenda sozinho; só esperamos a captura.
                const pendingCc = waitForCaption(videoId, targetLang, 8000).catch(() => null);
                ccButton.click();
                tracks = await readPlayerTracks(player, videoId, targetLang);
                early = segmentsFromCache(videoId, targetLang);
                if (!early && !tracks.length) {
                    const entry = await pendingCc;
                    if (entry?.body) {
                        const lang = entry.lang || targetLang || 'unknown';
                        const segments = parseCaptionBody(entry.body, lang);
                        if (segments.length) early = { error: null, segments, lang };
                    }
                }
                if (ccButton.getAttribute('aria-pressed') === 'true') ccButton.click();
                if (early) return early;
            }
        }
        if (!tracks.length) throw new Error('player sem faixas de legenda');

        const track = choosePlayerTrack(tracks, targetLang);
        if (!track) throw new Error(`sem faixa ${targetLang || ''}`.trim());

        let previous = {};
        try { previous = player.getOption('captions', 'track') || {}; } catch (e) { previous = {}; }

        const pending = waitForCaption(videoId, track.languageCode || targetLang, 12000);
        player.setOption('captions', 'track', track);
        let entry;
        try {
            entry = await pending;
        } finally {
            try {
                const same = previous && previous.languageCode && previous.languageCode === track.languageCode;
                if (!same) player.setOption('captions', 'track', previous?.languageCode ? previous : {});
            } catch (e) { /* não impede o uso do texto já capturado */ }
        }

        const lang = entry.lang || track.languageCode || targetLang || 'unknown';
        const segments = parseCaptionBody(entry.body, lang);
        if (!segments.length) throw new Error('resposta de legenda sem segmentos');
        return { error: null, segments, lang };
    }

    async function driveSubframePlayer({ token, videoId, targetLang }) {
        function notifyParent(type, extra = {}) {
            try {
                window.parent.postMessage({
                    source: 'yt-transcript-frame',
                    type,
                    token,
                    videoId,
                    ...extra
                }, window.location.origin);
            } catch (e) { /* janela pai indisponível */ }
        }

        function forceMuteAll(player) {
            try { player?.mute?.(); } catch (e) { /* ignore */ }
            try {
                const videos = document.querySelectorAll('video');
                for (const v of videos) {
                    if (!v.muted) v.muted = true;
                    if (v.volume !== 0) v.volume = 0;
                }
            } catch (e) { /* ignore */ }
        }

        function readInitialPlayerResponse() {
            if (window.ytInitialPlayerResponse && typeof window.ytInitialPlayerResponse === 'object') {
                return window.ytInitialPlayerResponse;
            }
            try {
                const rawEmbedded = getYtcfgValue('PLAYER_VARS')?.embedded_player_response;
                if (rawEmbedded) {
                    return typeof rawEmbedded === 'string' ? JSON.parse(rawEmbedded) : rawEmbedded;
                }
            } catch (e) { /* ignore */ }
            return null;
        }

        function detectEmbedError() {
            const resp = readInitialPlayerResponse();
            const status = resp?.playabilityStatus?.status;
            if (status && status !== 'OK') {
                const reason = resp?.playabilityStatus?.reason
                    || resp?.playabilityStatus?.errorScreen?.playerErrorMessageRenderer?.reason?.simpleText
                    || status;
                return String(reason);
            }
            const errEl = document.querySelector('.ytp-error');
            if (errEl) {
                const style = window.getComputedStyle(errEl);
                if (style.display !== 'none' && style.visibility !== 'hidden') {
                    const reasonText = errEl.querySelector('.ytp-error-content-wrap-reason, .ytp-error-content-wrap-subreason')?.textContent?.trim();
                    return reasonText || 'player error';
                }
            }
            return null;
        }

        const muteTimer = setInterval(() => {
            forceMuteAll(document.getElementById('movie_player'));
        }, 150);

        try {
            if (document.readyState === 'loading') {
                await new Promise(resolve => {
                    document.addEventListener('DOMContentLoaded', resolve, { once: true });
                });
            }

            let player = null;
            for (let attempt = 0; attempt < 50; attempt++) {
                const candidate = document.getElementById('movie_player');
                forceMuteAll(candidate);

                if (segmentsFromCache(videoId, targetLang)) {
                    try { candidate?.pauseVideo?.(); } catch (e) { /* ignore */ }
                    return;
                }

                const embedErr = detectEmbedError();
                if (embedErr) {
                    notifyParent('embed-error', { reason: embedErr });
                    return;
                }

                if (candidate && typeof candidate.setOption === 'function') {
                    player = candidate;
                    break;
                }
                await sleep(200);
            }

            if (!player) {
                notifyParent('error', { reason: 'player do subframe não carregou' });
                return;
            }

            try {
                player.addEventListener?.('onError', (code) => {
                    notifyParent('embed-error', { reason: `player error ${code}` });
                });
            } catch (e) { /* ignore */ }

            forceMuteAll(player);

            // Aguardar playback realmente iniciar para garantir inicialização de legendas e pot
            for (let playAttempt = 0; playAttempt < 20; playAttempt++) {
                forceMuteAll(player);

                if (segmentsFromCache(videoId, targetLang)) {
                    try { player.pauseVideo?.(); } catch (e) { /* ignore */ }
                    return;
                }

                const embedErr = detectEmbedError();
                if (embedErr) {
                    notifyParent('embed-error', { reason: embedErr });
                    return;
                }

                const state = player.getPlayerState?.();
                if (state === 1 || state === 3) break;

                try { player.playVideo?.(); } catch (e) { /* ignore */ }
                if (playAttempt >= 1) {
                    const largePlayBtn = player.querySelector('.ytp-large-play-button');
                    if (largePlayBtn) {
                        const btnStyle = window.getComputedStyle(largePlayBtn);
                        if (btnStyle.display !== 'none' && btnStyle.visibility !== 'hidden') {
                            try { largePlayBtn.click(); } catch (e) { /* ignore */ }
                        }
                    }
                }
                await sleep(200);
            }

            const initResp = readInitialPlayerResponse();
            let tracks = await readPlayerTracks(player, videoId, targetLang);
            if (segmentsFromCache(videoId, targetLang)) {
                try { player.pauseVideo?.(); } catch (e) { /* ignore */ }
                return;
            }

            if (!tracks.length) {
                const ccButton = player.querySelector('.ytp-subtitles-button');
                if (ccButton && ccButton.getAttribute('aria-pressed') !== 'true') {
                    const ccStyle = window.getComputedStyle(ccButton);
                    if (ccStyle.display !== 'none') {
                        const pendingCc = waitForCaption(videoId, targetLang, 4000).catch(() => null);
                        ccButton.click();
                        tracks = await readPlayerTracks(player, videoId, targetLang);
                        if (!segmentsFromCache(videoId, targetLang) && !tracks.length) {
                            await pendingCc;
                        }
                    }
                }
            }

            if (segmentsFromCache(videoId, targetLang)) {
                try { player.pauseVideo?.(); } catch (e) { /* ignore */ }
                return;
            }

            if (!tracks.length) {
                const embedErr = detectEmbedError();
                if (embedErr) {
                    notifyParent('embed-error', { reason: embedErr });
                    return;
                }
                const initTracks = initResp?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [];
                if (initTracks.length > 0) {
                    const initTrack = choosePlayerTrack(initTracks, targetLang);
                    const chosen = initTrack || choosePlayerTrack(initTracks, '');
                    if (chosen) {
                        try { player.loadModule?.('captions'); } catch (e) { /* módulo opcional */ }
                        const pendingInit = waitForCaption(videoId, chosen.languageCode || targetLang, 6000).catch(() => null);
                        try {
                            player.setOption('captions', 'track', { languageCode: chosen.languageCode });
                        } catch (e) { /* ignore */ }
                        await pendingInit;
                        try { player.pauseVideo?.(); } catch (e) { /* ignore */ }

                        if (initTrack && segmentsFromCache(videoId, targetLang)) {
                            return;
                        }
                        if (!initTrack) {
                            notifyParent('no-track', { reason: `sem faixa ${targetLang}` });
                            return;
                        }
                    }
                }
                if (initResp?.playabilityStatus?.status === 'OK' && !initTracks.length) {
                    notifyParent('no-captions', { reason: 'vídeo sem legendas' });
                    return;
                }
                notifyParent('error', { reason: 'player sem faixas de legenda' });
                return;
            }

            const track = choosePlayerTrack(tracks, targetLang);
            if (track) {
                const pending = waitForCaption(videoId, track.languageCode || targetLang, 8000);
                player.setOption('captions', 'track', track);
                await pending;
                try { player.pauseVideo?.(); } catch (e) { /* ignore */ }
                return;
            }

            // targetLang solicitado não existe: pré-aquecer cache com a faixa padrão antes de notificar no-track
            if (!captionCache.get(videoId)?.latest?.body) {
                const fallbackTrack = choosePlayerTrack(tracks, '');
                if (fallbackTrack) {
                    const pendingFallback = waitForCaption(videoId, fallbackTrack.languageCode || '', 5000).catch(() => null);
                    player.setOption('captions', 'track', fallbackTrack);
                    await pendingFallback;
                }
            }
            try { player.pauseVideo?.(); } catch (e) { /* ignore */ }
            notifyParent('no-track', { reason: `sem faixa ${targetLang}` });
        } catch (err) {
            if (!segmentsFromCache(videoId, targetLang)) {
                notifyParent('error', { reason: err?.message || 'erro no player do subframe' });
            }
        } finally {
            clearInterval(muteTimer);
        }
    }

    function fetchViaHiddenPlayerFrame(videoId, targetLang, mode = 'embed') {
        console.log(`[YT-Transcript] === Player oculto (${mode} com pot) ===`);
        const hit = segmentsFromCache(videoId, targetLang);
        if (hit) {
            console.log(`[YT-Transcript] cache do player: ${hit.segments.length} segs`);
            return Promise.resolve(hit);
        }

        const token = `${Math.random().toString(36).slice(2)}_${Date.now()}`;
        const isWatch = mode === 'watch';
        const timeoutMs = isWatch ? 18000 : 12000;
        const url = isWatch
            ? `https://www.youtube.com/watch?v=${videoId}`
            : `https://www.youtube.com/embed/${videoId}?autoplay=1&mute=1&cc_load_policy=1&controls=0&disablekb=1&fs=0&rel=0&playsinline=1&enablejsapi=1`;

        return new Promise((resolve, reject) => {
            const iframe = document.createElement('iframe');
            iframe.name = `${SUBFRAME_PREFIX}${token}:${videoId}:${targetLang || ''}`;
            iframe.style.cssText = 'position:fixed;bottom:0;right:0;width:240px;height:135px;opacity:0.001;pointer-events:none;border:0;z-index:-2147483648;';
            iframe.referrerPolicy = 'strict-origin-when-cross-origin';
            iframe.setAttribute('aria-hidden', 'true');
            iframe.setAttribute('tabindex', '-1');
            iframe.allow = 'autoplay; encrypted-media';

            let settled = false;
            let timer = null;

            function parentCaptionWaiter(vid) {
                if (vid !== videoId) return false;
                const cached = segmentsFromCache(videoId, targetLang);
                if (cached) {
                    finishResolve(cached);
                    return true;
                }
                return false;
            }

            function cleanup() {
                clearTimeout(timer);
                window.removeEventListener('message', onMessage);
                captionWaiters = captionWaiters.filter(w => w !== parentCaptionWaiter);
                iframe.remove();
            }

            function finishResolve(result) {
                if (settled) return;
                settled = true;
                cleanup();
                resolve(result);
            }

            function finishReject(reason, code) {
                if (settled) return;
                settled = true;
                cleanup();
                const err = new Error(reason);
                if (code) err.code = code;
                reject(err);
            }

            function onMessage(event) {
                if (event.origin !== window.location.origin) return;
                const data = event.data;
                if (!data || data.source !== 'yt-transcript-frame' || data.token !== token) return;

                if (data.type === 'caption') {
                    storeCaption(data.videoId || videoId, data.lang || '', data.body, 'subframe');
                    const cached = segmentsFromCache(videoId, targetLang);
                    if (cached) {
                        finishResolve(cached);
                    }
                    return;
                }

                if (data.type === 'embed-error' || data.type === 'no-captions' || data.type === 'no-track' || data.type === 'error') {
                    const cached = segmentsFromCache(videoId, targetLang);
                    if (cached) {
                        finishResolve(cached);
                        return;
                    }
                    finishReject(data.reason || data.type, data.type);
                }
            }

            timer = setTimeout(() => {
                const cached = segmentsFromCache(videoId, targetLang);
                if (cached) {
                    finishResolve(cached);
                } else {
                    finishReject(`player oculto (${mode}) timeout`, 'timeout');
                }
            }, timeoutMs);

            captionWaiters.push(parentCaptionWaiter);
            window.addEventListener('message', onMessage);
            iframe.src = url;
            (document.body || document.documentElement).appendChild(iframe);
        });
    }

    function buildInnertubeContext() {
        const rawContext = getYtcfgValue('INNERTUBE_CONTEXT');
        if (rawContext && typeof rawContext === 'object' && rawContext.client) {
            const context = JSON.parse(JSON.stringify(rawContext));
            if (!context.client.clientVersion) {
                context.client.clientVersion = getClientVersion();
            }
            const visitorData = getVisitorData();
            if (visitorData && !context.client.visitorData) {
                context.client.visitorData = visitorData;
            }
            return context;
        }

        const context = {
            client: {
                clientName: 'WEB',
                clientVersion: getClientVersion(),
                hl: document.documentElement.lang || 'pt',
                gl: 'BR',
                userAgent: navigator.userAgent,
                platform: 'DESKTOP',
                clientFormFactor: 'UNKNOWN_FORM_FACTOR',
            }
        };
        const visitorData = getVisitorData();
        if (visitorData) context.client.visitorData = visitorData;
        const sessionId = getDelegatedSessionId();
        if (sessionId) context.user = { delegatedSessionId: sessionId };
        return context;
    }

    async function buildInnertubeHeaders() {
        const headers = {
            'Content-Type': 'application/json',
            'X-Origin': window.location.origin,
            'X-Youtube-Client-Name': String(getYtcfgValue('INNERTUBE_CONTEXT_CLIENT_NAME') || '1'),
            'X-Youtube-Client-Version': getClientVersion(),
        };
        const sapisidHash = await generateSapisidHash();
        if (sapisidHash) {
            headers.Authorization = `SAPISIDHASH ${sapisidHash}`;
            headers['X-Goog-AuthUser'] = String(getYtcfgValue('SESSION_INDEX') ?? '0');
            headers['X-Youtube-Bootstrap-Logged-In'] = 'true';
        }
        const sessionId = getDelegatedSessionId();
        if (sessionId) headers['X-Goog-PageId'] = sessionId;
        const visitorData = getVisitorData();
        if (visitorData) headers['X-Goog-Visitor-Id'] = visitorData;
        return headers;
    }

    function extractTranscriptParams(root, targetLang) {
        const found = [];
        function walk(obj, inheritedLang) {
            if (!obj || typeof obj !== 'object') return;
            const lang = obj.languageCode || inheritedLang || null;
            if (obj.getTranscriptEndpoint?.params) {
                found.push({ params: obj.getTranscriptEndpoint.params, languageCode: lang });
            }
            const values = Array.isArray(obj) ? obj : Object.values(obj);
            for (const value of values) walk(value, lang);
        }

        const panels = root?.engagementPanels;
        if (Array.isArray(panels)) {
            const panel = panels.find(item =>
                item?.engagementPanelSectionListRenderer?.panelIdentifier === 'engagement-panel-searchable-transcript'
            );
            if (panel) walk(panel, null);
        }
        if (!found.length) walk(root, null);
        if (!found.length) return null;
        if (targetLang) {
            const match = found.find(item => langMatches(item.languageCode, targetLang));
            if (match) return match.params;
        }
        return found[0].params;
    }

    function findSegmentListContinuation(json) {
        const lists = [];
        function walk(obj) {
            if (!obj || typeof obj !== 'object') return;
            if (obj.transcriptSegmentListRenderer) lists.push(obj.transcriptSegmentListRenderer);
            for (const value of Object.values(obj)) walk(value);
        }
        walk(json);
        for (const list of lists) {
            for (const item of list.continuations || []) {
                const token = item?.nextContinuationData?.continuation || item?.continuationCommand?.token;
                if (token) return token;
            }
        }
        return null;
    }

    async function downloadTranscriptByParams(params, targetLang) {
        const apiKey = getInnertubeApiKey();
        if (!apiKey) throw new Error('sem INNERTUBE_API_KEY');
        const url = `https://www.youtube.com/youtubei/v1/get_transcript?key=${apiKey}&prettyPrint=false`;
        const headers = await buildInnertubeHeaders();
        const context = buildInnertubeContext();
        const all = [];
        const seen = new Set();
        let payload = { context, params };

        for (let page = 0; page < 20; page++) {
            const response = await fetch(url, {
                method: 'POST',
                headers,
                credentials: 'include',
                body: JSON.stringify(payload)
            });
            const raw = await response.text();
            if (!response.ok) {
                throw new Error(`get_transcript HTTP ${response.status}: ${raw.slice(0, 140)}`);
            }
            if (isAutomatedQueryBlock(raw)) {
                throw new Error('YouTube bloqueou get_transcript');
            }
            const json = JSON.parse(raw);
            const segs = extractSegmentsFromTranscriptJson(json, targetLang)
                .map(seg => ({ ...seg, lang: targetLang || seg.lang }));
            all.push(...segs);
            const token = findSegmentListContinuation(json);
            if (!token || seen.has(token)) break;
            seen.add(token);
            payload = { context, continuation: token };
        }
        return all.filter(seg => seg.text);
    }

    async function fetchViaEngagementTranscript(videoId, targetLang) {
        console.log('[YT-Transcript] === Painel get_transcript ===');
        let params = null;
        const pageVideoId = new URL(window.location.href).searchParams.get('v');
        if (pageVideoId === videoId && window.ytInitialData) {
            params = extractTranscriptParams(window.ytInitialData, targetLang);
        }
        if (!params) {
            const apiKey = getInnertubeApiKey();
            if (!apiKey) throw new Error('sem INNERTUBE_API_KEY');
            const nextResponse = await fetch(`https://www.youtube.com/youtubei/v1/next?key=${apiKey}&prettyPrint=false`, {
                method: 'POST',
                headers: await buildInnertubeHeaders(),
                credentials: 'include',
                body: JSON.stringify({ context: buildInnertubeContext(), videoId })
            });
            if (!nextResponse.ok) throw new Error(`next HTTP ${nextResponse.status}`);
            params = extractTranscriptParams(await nextResponse.json(), targetLang);
        }
        if (!params) throw new Error('painel de transcrição sem params');

        const segments = await downloadTranscriptByParams(params, targetLang);
        if (!segments.length) throw new Error('get_transcript sem segmentos');
        return { error: null, segments, lang: targetLang || segments[0].lang || 'unknown' };
    }

    // ==================== ESTRATÉGIA 3: Fetch HTML + extrair dados completos ====================

    async function fetchViaHtmlFullExtract(videoId, targetLang) {
        console.log(`[YT-Transcript] === Estratégia 3: HTML full extract ===`);

        const pageResponse = await fetch(`https://www.youtube.com/watch?v=${videoId}`, {
            credentials: 'include',
            headers: {
                'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
            }
        });
        if (!pageResponse.ok) throw new Error(`HTTP ${pageResponse.status}`);

        const html = await pageResponse.text();
        console.log(`[YT-Transcript] HTML: ${html.length} chars`);

        // Extrair ytInitialPlayerResponse completo
        const ytInitMatch = html.match(/var ytInitialPlayerResponse\s*=\s*(\{.+?\});\s*(?:var|<\/script)/s);
        let playerResponse = null;
        if (ytInitMatch) {
            try {
                playerResponse = JSON.parse(ytInitMatch[1]);
                console.log(`[YT-Transcript] ytInitialPlayerResponse extraído`);
            } catch (e) {
                console.warn('[YT-Transcript] parse ytInitialPlayerResponse falhou');
            }
        }

        // Fallback: extrair de "captions":
        if (!playerResponse) {
            const splitByCaptions = html.split('"captions":');
            if (splitByCaptions.length > 1) {
                try {
                    const captionsJsonStr = splitByCaptions[1].split(',"videoDetails')[0].replace(/\n/g, '');
                    const captionsObj = JSON.parse(captionsJsonStr);
                    playerResponse = { captions: captionsObj };
                } catch (e) { /* ignore */ }
            }
        }

        const captionTracks = playerResponse?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
        if (!captionTracks || captionTracks.length === 0) {
            throw new Error('HTML: sem caption tracks');
        }

        console.log(`[YT-Transcript] HTML: ${captionTracks.length} tracks (${captionTracks.map(t => t.languageCode).join(', ')})`);

        let selected = targetLang
            ? (captionTracks.find(t => t.languageCode === targetLang) || captionTracks.find(t => t.languageCode.startsWith(targetLang)))
            : null;
        const track = selected || captionTracks[0];

        // Extrair clientVersion e apiKey da página para usar no get_transcript
        const versionMatch = html.match(/"INNERTUBE_CLIENT_VERSION"\s*:\s*"([^"]+)"/);
        const apiKeyMatch = html.match(/"INNERTUBE_API_KEY"\s*:\s*"([^"]+)"/);
        const pageVersion = versionMatch ? versionMatch[1] : getClientVersion();
        const pageApiKey = apiKeyMatch ? apiKeyMatch[1] : getInnertubeApiKey();

        // Tentar buscar XML do timedtext
        console.log(`[YT-Transcript] Tentando timedtext para track ${track.languageCode}...`);
        try {
            const xmlResponse = await fetch(track.baseUrl, { credentials: 'include' });
            if (xmlResponse.ok) {
                const xml = await xmlResponse.text();
                if (xml.length > 0 && xml.includes('<text')) {
                    let segments = parseXmlTranscript(xml, track.languageCode);
                    segments = segments.map(s => ({ ...s, text: decodeHtmlEntities(s.text) }));
                    if (segments.length > 0) {
                        console.log(`[YT-Transcript] HTML timedtext OK: ${segments.length} segs`);
                        return { error: null, segments, lang: track.languageCode };
                    }
                }
                console.log(`[YT-Transcript] timedtext retornou ${xml.length} chars mas sem segmentos`);
            }
        } catch (e) {
            console.warn(`[YT-Transcript] timedtext falhou: ${e.message}`);
        }

        // Fallback: get_transcript com params do HTML
        const paramsMatch = html.match(/"getTranscriptEndpoint"\s*:\s*\{[^}]*"params"\s*:\s*"([^"]+)"/);
        if (paramsMatch) {
            console.log('[YT-Transcript] Tentando get_transcript com params do HTML...');

            const visitorData = getVisitorData();
            const context = {
                client: {
                    clientName: 'WEB',
                    clientVersion: pageVersion,
                    hl: 'pt',
                    gl: 'BR',
                }
            };
            if (visitorData) context.client.visitorData = visitorData;

            const trResponse = await fetch(`https://www.youtube.com/youtubei/v1/get_transcript?key=${pageApiKey}`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'X-Youtube-Client-Name': '1',
                    'X-Youtube-Client-Version': pageVersion,
                },
                credentials: 'include',
                body: JSON.stringify({ context, params: paramsMatch[1] })
            });

            if (trResponse.ok) {
                const trJson = await trResponse.json();
                const segments = extractSegmentsFromTranscriptJson(trJson, targetLang);
                if (segments.length > 0) {
                    console.log(`[YT-Transcript] get_transcript OK: ${segments.length} segs`);
                    return { error: null, segments, lang: targetLang || track.languageCode };
                }
            } else {
                console.warn(`[YT-Transcript] get_transcript HTTP ${trResponse.status}`);
            }
        }

        throw new Error('HTML full extract: todas as sub-tentativas falharam');
    }

    // ==================== ESTRATÉGIA 4: Variável global ====================

    async function fetchViaGlobalVar(videoId, targetLang) {
        console.log(`[YT-Transcript] === Estratégia 4: Variável global ===`);

        const captionTracks = window.ytInitialPlayerResponse
            ?.captions?.playerCaptionsTracklistRenderer?.captionTracks;

        if (!captionTracks || captionTracks.length === 0) {
            throw new Error('ytInitialPlayerResponse sem caption tracks');
        }

        const track = (targetLang
            ? captionTracks.find(t => t.languageCode === targetLang || t.languageCode.startsWith(targetLang))
            : null) || captionTracks[0];

        const response = await fetch(track.baseUrl, { credentials: 'include' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);

        const xml = await response.text();
        if (!xml || xml.length === 0) throw new Error('XML vazio');

        let segments = parseXmlTranscript(xml, track.languageCode);
        segments = segments.map(s => ({ ...s, text: decodeHtmlEntities(s.text) }));
        if (segments.length === 0) throw new Error('0 segmentos');

        return { error: null, segments, lang: track.languageCode };
    }

    // ==================== ORQUESTRADOR ====================

    async function fetchTranscript(videoId, targetLang) {
        const inflightKey = `${videoId}:${(targetLang || '').toLowerCase()}`;
        const existing = inFlightTranscripts.get(inflightKey);
        if (existing) {
            return existing;
        }

        const promise = (async () => {
            console.log(`[YT-Transcript] ========================================`);
            console.log(`[YT-Transcript] Video: ${videoId} | Lang: ${targetLang || 'any'}`);
            console.log(`[YT-Transcript] Page: ${window.location.href}`);
            console.log(`[YT-Transcript] Version: ${getClientVersion()}`);
            console.log(`[YT-Transcript] ========================================`);

            const strategies = [
                { name: 'Player (pot da sessão)', fn: () => fetchViaPlayerCaptions(videoId, targetLang) },
                { name: 'Player oculto (watch com pot)', fn: () => fetchViaHiddenPlayerFrame(videoId, targetLang, 'watch') },
                { name: 'Player oculto (embed com pot)', fn: () => fetchViaHiddenPlayerFrame(videoId, targetLang, 'embed'), skipIfTerminal: true },
            ];

            let terminalReason = null;
            for (const strategy of strategies) {
                if (terminalReason && strategy.skipIfTerminal) {
                    console.log(`[YT-Transcript] Pulando "${strategy.name}": ${terminalReason}`);
                    continue;
                }
                try {
                    console.log(`[YT-Transcript] Tentando: ${strategy.name}...`);
                    const result = await strategy.fn();
                    if (result?.segments?.length > 0) {
                        console.log(`[YT-Transcript] ✅ "${strategy.name}": ${result.segments.length} segmentos`);
                        return result;
                    }
                } catch (e) {
                    console.warn(`[YT-Transcript] ❌ "${strategy.name}": ${e.message}`);
                    if (e.code === 'no-captions' || e.code === 'no-track') {
                        terminalReason = e.message;
                    }
                }
            }

            console.error('[YT-Transcript] ❌❌❌ TODAS falharam');
            return { error: terminalReason || 'Nenhuma estratégia conseguiu obter a transcrição', segments: [] };
        })();

        inFlightTranscripts.set(inflightKey, promise);
        try {
            return await promise;
        } finally {
            inFlightTranscripts.delete(inflightKey);
        }
    }

    window.__youtubeTranscriptFetch = fetchTranscript;

    window.addEventListener('yt-transcript-request', async function(event) {
        const { videoId, targetLang, requestId } = event.detail;
        console.log(`[YT-Transcript] Req: ${requestId} (${videoId})`);
        const result = await fetchTranscript(videoId, targetLang);
        console.log(`[YT-Transcript] Res ${requestId}: ${result.error ? 'ERR ' + result.error : result.segments.length + ' segs'}`);
        window.dispatchEvent(new CustomEvent('yt-transcript-response', {
            detail: { requestId, result }
        }));
    });

    window.addEventListener('yt-summarize-request', async function(event) {
        const { text, presetPrompt, videoTitle, options, requestId } = event.detail;
        console.log(`[YT-Summarize] Req recebida no MAIN world: ${requestId}`);
        
        try {
            // Obter a API de sumarização disponível no escopo MAIN
            let summarizerApi = null;
            if (typeof window.Summarizer !== 'undefined') {
                summarizerApi = window.Summarizer;
            } else if (typeof Summarizer !== 'undefined') {
                summarizerApi = Summarizer;
            } else if (typeof window.summarizer !== 'undefined') {
                summarizerApi = window.summarizer;
            } else if (typeof window.ai !== 'undefined' && typeof window.ai.summarizer !== 'undefined') {
                summarizerApi = window.ai.summarizer;
            }
            
            if (!summarizerApi) {
                throw new Error("A API de sumarização (Gemini Nano) não foi encontrada no escopo global da página do YouTube. Certifique-se de que ativou as flags de IA Local em chrome://flags.");
            }
            
            // 1. Fatiar a transcrição em pedaços de tamanho ideal (limite de 7500 caracteres)
            const chunks = splitTextIntoChunks(text, 7500, 500);
            const totalChunks = chunks.length;
            console.log(`[YT-Summarize] Texto dividido em ${totalChunks} parte(s).`);
            
            // 2. Comunicar ao Isolated World a contagem de partes para criar as abas
            // A UI criará as abas: Visão Geral (idx 0) e depois as partes (idx 1 a totalChunks)
            window.dispatchEvent(new CustomEvent('yt-summarize-chunks-count', {
                detail: { requestId, totalChunks }
            }));
            
            // 3. PASSO 1: Resumir tudo de uma vez para gerar a Visão Geral (idx 0)
            console.log(`[YT-Summarize] Gerando Visão Geral diretamente...`);
            window.dispatchEvent(new CustomEvent('yt-summarize-progress', {
                detail: { requestId, chunkIndex: 0, text: "Gerando Visão Geral localmente com toda a transcrição..." }
            }));
            
            let finalConsolidatedResult = "";
            try {
                const summarizerInstance = await summarizerApi.create(options);
                
                let mainPrompt = text;
                if (presetPrompt) {
                    mainPrompt = presetPrompt
                        .replace('[VIDEO_TITLE]', videoTitle || '')
                        .replace('[TRANSCRIPTION]', text);
                }
                
                finalConsolidatedResult = await summarizerInstance.summarize(mainPrompt);
                
                if (summarizerInstance.destroy) {
                    summarizerInstance.destroy();
                }
                
                console.log(`[YT-Summarize] Visão Geral gerada com sucesso!`);
                window.dispatchEvent(new CustomEvent('yt-summarize-chunk-ready', {
                    detail: { requestId, chunkIndex: 0, result: finalConsolidatedResult }
                }));
            } catch (errOverview) {
                console.error("[YT-Summarize] Erro ao gerar Visão Geral direta:", errOverview);
                // Caso a IA local falhe no texto inteiro (limite de contexto), geramos uma mensagem amigável de erro na Visão Geral
                finalConsolidatedResult = `⚠️ **IA Local Indisponível para o texto completo**\n\nOcorreu um erro ao processar o texto inteiro de uma só vez devido ao limite de capacidade de memória da IA local do navegador (Gemini Nano):\n*Erro: ${errOverview.message}*\n\nPor favor, leia os resumos detalhados das **Partes** abaixo, que estão sendo processadas de forma fracionada e segura!`;
                window.dispatchEvent(new CustomEvent('yt-summarize-chunk-ready', {
                    detail: { requestId, chunkIndex: 0, result: finalConsolidatedResult }
                }));
            }
            
            // 4. PASSO 2: Processar sequencialmente cada pedaço (idx 1 a totalChunks)
            const summaries = [];
            for (let i = 0; i < totalChunks; i++) {
                const partIdx = i + 1;
                console.log(`[YT-Summarize] Criando instância para a parte ${i + 1}/${totalChunks} (Aba idx ${partIdx})...`);
                
                window.dispatchEvent(new CustomEvent('yt-summarize-progress', {
                    detail: { requestId, chunkIndex: partIdx, text: `Inicializando IA para Parte ${i + 1} de ${totalChunks}...` }
                }));
                
                const summarizerInstance = await summarizerApi.create(options);
                
                window.dispatchEvent(new CustomEvent('yt-summarize-progress', {
                    detail: { requestId, chunkIndex: partIdx, text: `Resumindo Parte ${i + 1} de ${totalChunks} localmente...` }
                }));
                
                let chunkPrompt = chunks[i];
                if (presetPrompt) {
                    chunkPrompt = presetPrompt
                        .replace('[VIDEO_TITLE]', videoTitle || '')
                        .replace('[TRANSCRIPTION]', chunks[i]);
                }
                
                const chunkSummary = await summarizerInstance.summarize(chunkPrompt);
                summaries.push(chunkSummary);
                
                if (summarizerInstance.destroy) {
                    summarizerInstance.destroy();
                }
                
                console.log(`[YT-Summarize] Parte ${i + 1} pronta.`);
                window.dispatchEvent(new CustomEvent('yt-summarize-chunk-ready', {
                    detail: { requestId, chunkIndex: partIdx, result: chunkSummary }
                }));
            }
            
            console.log('[YT-Summarize] Processamento de todas as partes concluído!');
            
            // 5. Encerrar fluxo e notificar o isolated world
            window.dispatchEvent(new CustomEvent('yt-summarize-response', {
                detail: { requestId, result: finalConsolidatedResult, error: null }
            }));
            
        } catch (err) {
            console.error("[YT-Summarize] Erro na sumarização progressiva local:", err);
            window.dispatchEvent(new CustomEvent('yt-summarize-response', {
                detail: { requestId, result: null, error: err.message }
            }));
        }
    });

    window.addEventListener('yt-translate-request', async function(event) {
        const { text, sourceLanguage = 'en', targetLanguage = 'pt', requestId } = event.detail;
        console.log(`[YT-Translate] Req recebida no MAIN world: ${requestId}`);
        
        try {
            // Identificar a Translator API preferencial ou APIs alternativas de fallback
            let translatorApi = null;
            let isModernApi = false;
            
            if (typeof Translator !== 'undefined') {
                translatorApi = Translator;
                isModernApi = true;
            } else if (typeof window.Translator !== 'undefined') {
                translatorApi = window.Translator;
                isModernApi = true;
            } else if (typeof self.Translator !== 'undefined') {
                translatorApi = self.Translator;
                isModernApi = true;
            } else if (typeof window.translation !== 'undefined') {
                translatorApi = window.translation;
            } else if (typeof window.ai !== 'undefined' && typeof window.ai.translator !== 'undefined') {
                translatorApi = window.ai.translator;
            }
            
            if (!translatorApi) {
                throw new Error("A API Translator local não foi encontrada no escopo. Certifique-se de que ativou as flags de tradução local em chrome://flags.");
            }
            
            // Fluxo usando a API de Tradução moderna (classe Translator) que o usuário demonstrou
            if (isModernApi) {
                console.log("[YT-Translate] Usando API Translator preferencial.");
                
                // Verificar disponibilidade
                const availability = await translatorApi.availability({
                    sourceLanguage,
                    targetLanguage
                });
                
                console.log(`[YT-Translate] Disponibilidade para en->pt: ${availability}`);
                if (availability === 'no') {
                    throw new Error(`Tradução de '${sourceLanguage}' para '${targetLanguage}' não é suportada localmente.`);
                }
                
                // Criar instância
                const translatorInstance = await translatorApi.create({
                    sourceLanguage,
                    targetLanguage
                });
                
                if (!translatorInstance) {
                    throw new Error("Falha ao instanciar o tradutor local do Chrome.");
                }
                
                console.log('[YT-Translate] Traduzindo texto localmente...');
                const translatedText = await translatorInstance.translate(text);
                
                if (translatorInstance.destroy) {
                    translatorInstance.destroy();
                }
                
                console.log('[YT-Translate] Tradução concluída com sucesso!');
                window.dispatchEvent(new CustomEvent('yt-translate-response', {
                    detail: { requestId, result: translatedText, error: null }
                }));
                return;
            }
            
            // Fluxo de Fallback (para APIs experimentais legadas window.translation / window.ai.translator)
            console.log("[YT-Translate] Usando API de tradução experimental como fallback.");
            let canTranslate = 'maybe';
            if (typeof translatorApi.canTranslate === 'function') {
                canTranslate = await translatorApi.canTranslate({ sourceLanguage, targetLanguage });
            }
            
            if (canTranslate === 'no') {
                throw new Error(`Tradução de '${sourceLanguage}' para '${targetLanguage}' não é suportada localmente.`);
            }
            
            let translatorInstance = null;
            if (typeof translatorApi.createTranslator === 'function') {
                translatorInstance = await translatorApi.createTranslator({ sourceLanguage, targetLanguage });
            } else if (typeof translatorApi.create === 'function') {
                translatorInstance = await translatorApi.create({ sourceLanguage, targetLanguage });
            }
            
            if (!translatorInstance) {
                throw new Error("Falha ao instanciar o tradutor local experimental.");
            }
            
            console.log('[YT-Translate] Traduzindo com API experimental...');
            const translatedText = await translatorInstance.translate(text);
            
            if (translatorInstance.destroy) {
                translatorInstance.destroy();
            }
            
            console.log('[YT-Translate] Tradução experimental concluída!');
            window.dispatchEvent(new CustomEvent('yt-translate-response', {
                detail: { requestId, result: translatedText, error: null }
            }));
        } catch (err) {
            console.error("[YT-Translate] Erro na tradução local:", err);
            window.dispatchEvent(new CustomEvent('yt-translate-response', {
                detail: { requestId, result: null, error: err.message }
            }));
        }
    });

    console.log('[YT-Transcript] 🚀 MAIN world ready v2 (player + embed/watch com pot + local AI)');
})();
