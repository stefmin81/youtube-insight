
const express = require("express");
const cors = require("cors");
const dotenv = require("dotenv");
const { rateLimit } = require("express-rate-limit");
const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");

dotenv.config();

const app = express();

app.set("trust proxy", 1);

app.use(cors());
app.use(express.json());

const commentsLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 20,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: {
        error: "Hai raggiunto il limite temporaneo di recupero commenti. Riprova più tardi."
    }
});

const searchLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 10,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: {
        error: "Hai raggiunto il limite temporaneo di ricerche. Riprova più tardi."
    }
});

const analysisLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 5,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    skipFailedRequests: true,
    message: {
        error: "Hai già completato 5 analisi nell'ultima ora. Riprova più tardi."
    }
});

const testLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 2,
    standardHeaders: "draft-7",
    legacyHeaders: false
});

app.use(express.static(__dirname));

const API_KEY = process.env.YOUTUBE_API_KEY;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const PORT = process.env.PORT || 3000;
const MAX_COMMENTS_FOR_ANALYSIS =100;
const REPLY_FETCH_CONCURRENCY = 5;
const GEMINI_REQUEST_TIMEOUT_MS = 180000;
const JOB_STORE_PATH = process.env.ANALYSIS_JOBS_PATH ||
    path.join(__dirname, ".data", "analysis-jobs.json");
const analysisJobs = new Map();
const analysisAbortControllers = new Map();
const videoSearchCache = new Map();
const MAX_VIDEO_SEARCHES_PER_DAY = 90;
let videoSearchQuotaDay = getPacificQuotaDay();
let videoSearchesToday = 0;
let jobStoreWrite = Promise.resolve();
let jobsReady;

function saveAnalysisJobs() {
    jobStoreWrite = jobStoreWrite.then(async () => {
        const directory = path.dirname(JOB_STORE_PATH);
        await fs.mkdir(directory, { recursive: true });
        const temporaryPath = `${JOB_STORE_PATH}.tmp`;
        await fs.writeFile(
            temporaryPath,
            JSON.stringify([...analysisJobs.values()]),
            "utf8"
        );
        await fs.rename(temporaryPath, JOB_STORE_PATH);
    });

    return jobStoreWrite;
}

async function loadAnalysisJobs() {
    try {
        const savedJobs = JSON.parse(await fs.readFile(JOB_STORE_PATH, "utf8"));
        const retentionCutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;

        for (const job of savedJobs) {
            if (Date.parse(job.updatedAt) < retentionCutoff) continue;
            if (job.status === "running" || job.status === "queued") {
                job.status = "queued";
                job.stage = "queued";
                job.updatedAt = new Date().toISOString();
            }
            analysisJobs.set(job.id, job);
        }
    } catch (error) {
        if (error.code !== "ENOENT") {
            console.error("Impossibile leggere i lavori salvati:", error.message);
        }
    }

    for (const job of analysisJobs.values()) {
        if (job.status === "queued") {
            setImmediate(() => processAnalysisJob(job.id));
        }
    }
}

jobsReady = loadAnalysisJobs();

function getPacificQuotaDay() {
    const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: "America/Los_Angeles",
        year: "numeric",
        month: "2-digit",
        day: "2-digit"
    }).formatToParts(new Date());
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
}
function getVideoId(url) {
    try {
        const parsed = new URL(url);

        if (parsed.hostname.includes("youtu.be")) {
            return parsed.pathname.slice(1);
        }

        if (parsed.pathname === "/watch") {
            return parsed.searchParams.get("v");
        }

        const match = parsed.pathname.match(
            /\/(shorts|embed|live)\/([^/?]+)/
        );

        return match ? match[2] : null;
    } catch {
        return null;
    }
}

async function youtubeRequest(endpoint, params, signal) {
    const url = new URL(
        `https://www.googleapis.com/youtube/v3/${endpoint}`
    );

    Object.entries({
        ...params,
        key: API_KEY
    }).forEach(([key, value]) => {
        url.searchParams.set(key, value);
    });

    const response = await fetch(url, { signal });

    const data = await response.json();

    if (!response.ok) {
        throw new Error(
            data.error?.message || "Errore durante la richiesta a YouTube"
        );
    }

    return data;
}

app.get("/api/status", (req, res) => {
    res.json({
        message: "YouTube Insight server is running!"
    });
});

app.get("/api/search-videos", searchLimiter, async (req, res) => {
    if (!API_KEY) {
        return res.status(500).json({ error: "Chiave API YouTube non configurata." });
    }

    const query = String(req.query.q || "").trim();
    if (query.length < 2) {
        return res.status(400).json({ error: "Inserisci almeno due caratteri per cercare." });
    }
    if (query.length > 150) {
        return res.status(400).json({ error: "La ricerca è troppo lunga." });
    }

    const cacheKey = query.toLocaleLowerCase("it-IT");
    const cached = videoSearchCache.get(cacheKey);
    if (cached && Date.now() - cached.cachedAt < 5 * 60 * 1000) {
        return res.json({ success: true, videos: cached.videos, cached: true });
    }

    const currentQuotaDay = getPacificQuotaDay();
    if (currentQuotaDay !== videoSearchQuotaDay) {
        videoSearchQuotaDay = currentQuotaDay;
        videoSearchesToday = 0;
    }
    if (videoSearchesToday >= MAX_VIDEO_SEARCHES_PER_DAY) {
        return res.status(429).json({
            error: "Per oggi è stato raggiunto il limite di ricerche YouTube. Riprova domani."
        });
    }

    videoSearchesToday += 1;
    try {
        const data = await youtubeRequest("search", {
            part: "snippet",
            type: "video",
            q: query,
            maxResults: 20,
            order: "relevance"
        });
        const videos = (data.items || [])
            .filter(item => item.id?.videoId)
            .map(item => ({
                id: item.id.videoId,
                title: item.snippet?.title || "Titolo non disponibile",
                author: item.snippet?.channelTitle || "Autore non disponibile",
                publishedAt: item.snippet?.publishedAt || null,
                thumbnail: item.snippet?.thumbnails?.medium?.url ||
                    item.snippet?.thumbnails?.high?.url ||
                    item.snippet?.thumbnails?.default?.url || null
            }));

        videoSearchCache.set(cacheKey, { videos, cachedAt: Date.now() });
        if (videoSearchCache.size > 200) {
            const oldestKey = videoSearchCache.keys().next().value;
            videoSearchCache.delete(oldestKey);
        }

        res.json({ success: true, videos, cached: false });
    } catch (error) {
        console.error("Errore ricerca video:", error.message);
        res.status(500).json({ error: error.message });
    }
});

async function fetchVideoComments(url, signal) {
    const startedAt = Date.now();
    if (!API_KEY) throw new Error("Chiave API YouTube non configurata.");

    const videoId = getVideoId(url || "");
    if (!videoId) throw new Error("Link YouTube non valido.");

    // Recupera i dettagli del video mentre vengono caricati i commenti.
    const videoDetailsPromise = youtubeRequest("videos", {
        part: "snippet",
        id: videoId
    }, signal);

    let comments = [];
    let pageToken = null;

    // Recupera tutti i commenti principali disponibili.
    do {
        const params = {
            part: "snippet,replies",
            videoId,
            maxResults: 100,
            order: "time"
        };

        if (pageToken) params.pageToken = pageToken;

        const data = await youtubeRequest("commentThreads", params, signal);
        const threads = data.items || [];

        for (let index = 0; index < threads.length; index += REPLY_FETCH_CONCURRENCY) {
            const batch = threads.slice(index, index + REPLY_FETCH_CONCURRENCY);
            const batchComments = await Promise.all(batch.map(async (thread) => {
                const topComment = thread.snippet.topLevelComment;
                const snippet = topComment.snippet;
                const threadComments = [{
                    author: snippet.authorDisplayName,
                    text: snippet.textDisplay,
                    likes: snippet.likeCount,
                    date: snippet.publishedAt,
                    isReply: false
                }];

                const totalReplies = thread.snippet.totalReplyCount || 0;
                let replies = thread.replies?.comments || [];

                // Recupera tutte le risposte non incluse nella risposta iniziale.
                if (replies.length < totalReplies) {
                    replies = [];
                    let replyToken = null;

                    do {
                        const replyParams = {
                            part: "snippet",
                            parentId: topComment.id,
                            maxResults: 100
                        };

                        if (replyToken) replyParams.pageToken = replyToken;

                        const replyData = await youtubeRequest("comments", replyParams, signal);
                        replies.push(...(replyData.items || []));
                        replyToken = replyData.nextPageToken || null;
                    } while (replyToken);
                }

                for (const reply of replies) {
                    threadComments.push({
                        author: reply.snippet.authorDisplayName,
                        text: reply.snippet.textDisplay,
                        likes: reply.snippet.likeCount,
                        date: reply.snippet.publishedAt,
                        isReply: true
                    });
                }

                return threadComments;
            }));

            comments.push(...batchComments.flat());
        }

        pageToken = data.nextPageToken || null;
    } while (pageToken);

    const videoDetails = await videoDetailsPromise;
    const videoSnippet = videoDetails.items?.[0]?.snippet;

    return {
        videoId,
        video: videoSnippet ? {
            title: videoSnippet.title,
            author: videoSnippet.channelTitle,
            thumbnail: videoSnippet.thumbnails?.medium?.url ||
                videoSnippet.thumbnails?.default?.url ||
                videoSnippet.thumbnails?.high?.url || null
        } : null,
        totalComments: comments.length,
        elapsedMs: Date.now() - startedAt,
        comments
    };
}

app.post("/api/comments", commentsLimiter, async (req, res) => {
    try {
        const data = await fetchVideoComments(req.body.url || "");
        res.json({
            success: true,
            ...data
        });
    } catch (error) {
        console.error("Errore YouTube:", error.message);
        const statusCode = error.message === "Link YouTube non valido." ? 400 : 500;
        res.status(statusCode).json({ error: error.message });
    }
});
app.get("/api/gemini-test", testLimiter, async (req, res) => {
    try {
        if (!GEMINI_API_KEY) {
            return res.status(500).json({
                error: "Chiave Gemini non configurata."
            });
        }

        const response = await fetch(
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent",
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "x-goog-api-key": GEMINI_API_KEY
                },
                body: JSON.stringify({
                    contents: [{
                        parts: [{
                            text: "Rispondi in italiano: Gemini è collegato correttamente a YouTube Insight."
                        }]
                    }]
                })
            }
        );

        const data = await response.json();

        if (!response.ok) {
            throw new Error(
                data.error?.message || "Errore di collegamento a Gemini."
            );
        }

        const answer = data.candidates?.[0]?.content?.parts
            ?.map(part => part.text || "")
            .join("");

        res.json({
            success: true,
            answer
        });

    } catch (error) {
        console.error("Errore Gemini:", error.message);

        res.status(500).json({
            error: error.message
        });
    }
});
async function analyzeComments(comments, signal) {
    const startedAt = Date.now();
    if (!GEMINI_API_KEY) throw new Error("Chiave Gemini non configurata.");
    if (!Array.isArray(comments) || comments.length === 0) {
        throw new Error("Non ci sono commenti da analizzare.");
    }

    const selectedComments = comments.slice(0, MAX_COMMENTS_FOR_ANALYSIS);

console.log("Commenti inviati a Gemini:", selectedComments.length);

        const commentsText = selectedComments
            .map((comment, index) => {
                const type = comment.isReply ? "Risposta" : "Commento";
                return `${index + 1}. [${type}] ${comment.text}`;
            })
            .join("\n");

        
const prompt = `
Sei un analista esperto di opinioni del pubblico su YouTube.
Analizza i commenti forniti e scrivi un rapporto in italiano, approfondito, equilibrato e facile da leggere.
STRUTTURA OBBLIGATORIA:
SINTESI INIZIALE
Scrivi una sintesi autonoma di 5-8 righe effettive.
Deve spiegare cosa pensa complessivamente il pubblico, quali sono i temi principali e quali sono gli eventuali punti di consenso o disaccordo.
Non limitarti a una frase introduttiva.
OPINIONE GENERALE
Descrivi la percezione complessiva del pubblico, distinguendo gli orientamenti prevalenti dalle opinioni minoritarie.
SENTIMENT
Valuta il tono generale: positivo, negativo, neutro o misto.
Fornisci una stima percentuale dei commenti positivi, negativi e neutri, considerando soltanto quelli classificabili.
Le percentuali devono totalizzare 100%.
Riporta le percentuali in una riga con questo formato esatto: Positivi: X%; Negativi: Y%; Neutri: Z%.
Se non ci sono elementi sufficienti per una stima attendibile, dichiaralo.
Spiega le ragioni del sentiment.
TEMI RICORRENTI
Individua i principali argomenti discussi e ordinali dal più ricorrente al meno ricorrente.
Distingui i temi frequenti da quelli citati soltanto da pochi utenti.
Non inventare frequenze o conteggi.
COSA PIACE
Descrivi gli aspetti del video maggiormente apprezzati, con esempi concreti quando disponibili.
CRITICHE E ASPETTI NEGATIVI
Descrivi le principali obiezioni e insoddisfazioni.
Distingui le critiche ricorrenti da quelle isolate.
POLEMICHE, IRONIA E SARCASMO
Evidenzia eventuali controversie, battute ironiche o sarcasmo.
Descrivi le diverse posizioni senza prendere parte alla discussione.
Non attribuire intenzioni quando non sono chiare.
CONCLUSIONE
Fornisci una valutazione complessiva dell'opinione del pubblico, distinguendo i dati osservabili dalle interpretazioni.
REGOLE DI ACCURATEZZA:
Usa un tono neutro e professionale.
Scrivi in modo discorsivo, naturale e approfondito.
Evita ripetizioni.
Non inventare informazioni.
Non generalizzare il pensiero dell'intera community sulla base di pochi commenti.
Non confondere i like con il numero di persone che condividono un'opinione.
Se un'informazione non è ricavabile dai commenti, dichiaralo.
FORMATO:
Non usare Markdown.
Non usare asterischi, cancelletto, backtick o simboli di formattazione.
Scrivi i titoli delle sezioni su una riga separata.
Lascia una riga vuota tra un paragrafo e l'altro.
Non aggiungere introduzioni al di fuori del rapporto.
Numero di commenti analizzati: ${selectedComments.length}
COMMENTI:
${commentsText}
`;

        const response = await fetch(
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent",
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "x-goog-api-key": GEMINI_API_KEY
                },
                signal: signal
                    ? AbortSignal.any([signal, AbortSignal.timeout(GEMINI_REQUEST_TIMEOUT_MS)])
                    : AbortSignal.timeout(GEMINI_REQUEST_TIMEOUT_MS),
                body: JSON.stringify({
                    contents: [{
                        parts: [{
                            text: prompt
                        }]
                    }]
                })
            }
        );

        const data = await response.json();

        if (!response.ok) {
            throw new Error(
                data.error?.message || "Errore durante l'analisi Gemini."
            );
        }

        const analysis = data.candidates?.[0]?.content?.parts
            ?.map(part => part.text || "")
            .join("");

        if (!analysis) {
            throw new Error("Gemini non ha restituito un'analisi.");
        }

    return {
        commentsAnalyzed: selectedComments.length,
        elapsedMs: Date.now() - startedAt,
        analysis
    };
}

function publicAnalysisJob(job) {
    const result = {
        id: job.id,
        status: job.status,
        stage: job.stage,
        createdAt: job.createdAt,
        updatedAt: job.updatedAt,
        elapsedMs: job.completedAt
            ? job.completedAt - Date.parse(job.createdAt)
            : Date.now() - Date.parse(job.createdAt)
    };

    if (job.status === "completed") {
        Object.assign(result, {
            video: job.video,
            comments: job.comments,
            commentsAnalyzed: job.commentsAnalyzed,
            totalComments: job.totalComments,
            commentsElapsedMs: job.commentsElapsedMs,
            analysisElapsedMs: job.analysisElapsedMs,
            analysis: job.analysis
        });
    }
    if (job.status === "failed") result.error = job.error;
    if (job.status === "cancelled") result.error = "Analisi interrotta.";
    return result;
}

async function processAnalysisJob(jobId) {
    const job = analysisJobs.get(jobId);
    if (!job || job.status === "running" || job.status === "completed" || job.status === "cancelled") return;

    const controller = new AbortController();
    analysisAbortControllers.set(jobId, controller);

    job.status = "running";
    job.stage = "fetching_comments";
    job.updatedAt = new Date().toISOString();
    await saveAnalysisJobs();

    try {
        const videoData = await fetchVideoComments(job.url, controller.signal);
        if (videoData.comments.length === 0) {
            throw new Error("Non sono stati trovati commenti accessibili per questo video.");
        }

        const selectedComments = videoData.comments
            .map((comment, index) => ({
                comment,
                index,
                timestamp: Date.parse(comment.date)
            }))
            .sort((a, b) => {
                const aTime = Number.isFinite(a.timestamp) ? a.timestamp : Infinity;
                const bTime = Number.isFinite(b.timestamp) ? b.timestamp : Infinity;
                return aTime - bTime || a.index - b.index;
            })
            .slice(0, MAX_COMMENTS_FOR_ANALYSIS)
            .map(({ comment }) => comment);

        job.video = videoData.video;
        job.comments = selectedComments;
        job.totalComments = videoData.totalComments;
        job.commentsElapsedMs = videoData.elapsedMs;
        job.stage = "analyzing";
        job.updatedAt = new Date().toISOString();
        await saveAnalysisJobs();

        const analysisData = await analyzeComments(selectedComments, controller.signal);
        job.commentsAnalyzed = analysisData.commentsAnalyzed;
        job.analysisElapsedMs = analysisData.elapsedMs;
        job.analysis = analysisData.analysis;
        job.status = "completed";
        job.stage = "completed";
        job.completedAt = Date.now();
        job.updatedAt = new Date().toISOString();
        await saveAnalysisJobs();
    } catch (error) {
        if (job.status === "cancelled") return;
        job.status = "failed";
        job.stage = "failed";
        job.error = error.name === "TimeoutError"
            ? "Gemini non ha risposto entro 3 minuti. Potrebbe essere sovraccarico: riprova più tardi."
            : error.message;
        job.updatedAt = new Date().toISOString();
        console.error("Errore analisi:", job.error);
        await saveAnalysisJobs();
    } finally {
        analysisAbortControllers.delete(jobId);
    }
}

app.post("/api/analyze-jobs", analysisLimiter, async (req, res) => {
    await jobsReady;
    const url = String(req.body.url || "").trim();
    const requestId = String(req.body.requestId || "").slice(0, 100);

    if (!getVideoId(url)) {
        return res.status(400).json({ error: "Link YouTube non valido." });
    }
    if (!requestId) {
        return res.status(400).json({ error: "Identificativo della richiesta mancante." });
    }
    if (!API_KEY || !GEMINI_API_KEY) {
        return res.status(500).json({
            error: !API_KEY ? "Chiave API YouTube non configurata." : "Chiave Gemini non configurata."
        });
    }

    const retentionCutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    for (const [id, existing] of analysisJobs.entries()) {
        if (Date.parse(existing.updatedAt) < retentionCutoff) analysisJobs.delete(id);
    }

    const existingJob = [...analysisJobs.values()].find(job => job.requestId === requestId);
    if (existingJob) return res.status(202).json(publicAnalysisJob(existingJob));

    const job = {
        id: crypto.randomUUID(),
        requestId,
        url,
        status: "queued",
        stage: "queued",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
    };
    analysisJobs.set(job.id, job);
    await saveAnalysisJobs();
    res.status(202).json(publicAnalysisJob(job));
    setImmediate(() => processAnalysisJob(job.id));
});

app.get("/api/analyze-jobs/:id", async (req, res) => {
    await jobsReady;
    const job = analysisJobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: "Analisi non trovata o scaduta." });
    res.json(publicAnalysisJob(job));
});

app.post("/api/analyze-jobs/:id/cancel", async (req, res) => {
    await jobsReady;
    const job = analysisJobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: "Analisi non trovata o scaduta." });

    if (job.status === "queued" || job.status === "running") {
        job.status = "cancelled";
        job.stage = "cancelled";
        job.updatedAt = new Date().toISOString();
        analysisAbortControllers.get(job.id)?.abort();
        await saveAnalysisJobs();
    }

    res.json(publicAnalysisJob(job));
});

app.post("/api/analyze", analysisLimiter, async (req, res) => {
    try {
        const result = await analyzeComments(req.body.comments);
        res.json({ success: true, ...result });
    } catch (error) {
        const timedOut = error.name === "TimeoutError";
        const message = timedOut
            ? "Gemini non ha risposto entro 3 minuti. Potrebbe essere sovraccarico: riprova più tardi."
            : error.message;
        console.error("Errore analisi:", message);
        res.status(timedOut ? 504 : 500).json({ error: message });
    }
});

app.listen(PORT, () => {
    console.log(
        `YouTube Insight attivo su http://localhost:${PORT}`
    );
});
