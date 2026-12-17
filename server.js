
const express = require("express");
const cors = require("cors");
const dotenv = require("dotenv");
const { rateLimit } = require("express-rate-limit");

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

async function youtubeRequest(endpoint, params) {
    const url = new URL(
        `https://www.googleapis.com/youtube/v3/${endpoint}`
    );

    Object.entries({
        ...params,
        key: API_KEY
    }).forEach(([key, value]) => {
        url.searchParams.set(key, value);
    });

    const response = await fetch(url);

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

app.post("/api/comments", commentsLimiter, async (req, res) => {
    try {
        if (!API_KEY) {
            return res.status(500).json({
                error: "Chiave API YouTube non configurata."
            });
        }

        const videoId = getVideoId(req.body.url || "");

        if (!videoId) {
            return res.status(400).json({
                error: "Link YouTube non valido."
            });
        }

        let comments = [];
        let pageToken = null;

        // Recupera tutti i commenti principali disponibili
        do {
            const params = {
                part: "snippet,replies",
                videoId,
                maxResults: 100,
                order: "time"
            };

            if (pageToken) {
                params.pageToken = pageToken;
            }

            const data = await youtubeRequest(
                "commentThreads",
                params
            );

            for (const thread of data.items || []) {
                const topComment = thread.snippet.topLevelComment;
                const snippet = topComment.snippet;

                comments.push({
                    author: snippet.authorDisplayName,
                    text: snippet.textDisplay,
                    likes: snippet.likeCount,
                    date: snippet.publishedAt,
                    isReply: false
                });

                const totalReplies = thread.snippet.totalReplyCount || 0;
                let replies = thread.replies?.comments || [];

                // Recupera tutte le risposte, anche quelle
                // non incluse nella risposta iniziale di YouTube
                if (replies.length < totalReplies) {
                    replies = [];
                    let replyToken = null;

                    do {
                        const replyParams = {
                            part: "snippet",
                            parentId: topComment.id,
                            maxResults: 100
                        };

                        if (replyToken) {
                            replyParams.pageToken = replyToken;
                        }

                        const replyData = await youtubeRequest(
                            "comments",
                            replyParams
                        );

                        replies.push(...(replyData.items || []));
                        replyToken = replyData.nextPageToken || null;

                    } while (replyToken);
                }

                for (const reply of replies) {
                    comments.push({
                        author: reply.snippet.authorDisplayName,
                        text: reply.snippet.textDisplay,
                        likes: reply.snippet.likeCount,
                        date: reply.snippet.publishedAt,
                        isReply: true
                    });
                }
            }

            pageToken = data.nextPageToken || null;

        } while (pageToken);

        res.json({
            success: true,
            videoId,
            totalComments: comments.length,
            comments
        });

    } catch (error) {
        console.error("Errore YouTube:", error.message);

        res.status(500).json({
            error: error.message
        });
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
app.post("/api/analyze", analysisLimiter, async (req, res) => {
    try {
        if (!GEMINI_API_KEY) {
            return res.status(500).json({
                error: "Chiave Gemini non configurata."
            });
        }

        const comments = req.body.comments;

        if (!Array.isArray(comments) || comments.length === 0) {
            return res.status(400).json({
                error: "Non ci sono commenti da analizzare."
            });
        }

        const selectedComments = comments.slice(
            0,
            MAX_COMMENTS_FOR_ANALYSIS
        );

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

        res.json({
            success: true,
            commentsAnalyzed: selectedComments.length,
            analysis
        });

    } catch (error) {
        console.error("Errore analisi:", error.message);

        res.status(500).json({
            error: error.message
        });
    }
});

app.listen(PORT, () => {
    console.log(
        `YouTube Insight attivo su http://localhost:${PORT}`
    );
});
