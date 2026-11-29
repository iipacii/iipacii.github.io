// Fetches Spotify top tracks/artists and the Letterboxd diary (RSS), merges the
// manually curated Letterboxd top four, books and games from data/manual.json,
// and writes data/stats.json for the static site.
//
// Failure handling:
//   * A live source (Spotify, Letterboxd RSS) that fails keeps its values from the
//     previous data/stats.json, so a flaky run never wipes good data.
//   * Any such fallback still makes the script exit non-zero at the end, after the
//     file is written. The run shows as failed and GitHub emails you, instead of a
//     green run that silently changed nothing (which is what happened Sept to Nov 2026).
//   * If nothing has changed for HEARTBEAT_DAYS, stats.json is rewritten anyway with a
//     new generatedAt. That commit counts as repository activity, so GitHub never
//     auto-disables the scheduled workflow (it does that after 60 days without commits).
//
// The Letterboxd profile page is not scraped any more: it returns 403 to requests
// from GitHub's runners. The top four now live in data/manual.json.
//
// Env vars: SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET, SPOTIFY_REFRESH_TOKEN,
//           LETTERBOXD_USERNAME, TMDB_API_KEY (optional), RAWG_API_KEY (optional)

const axios = require('axios');
const Parser = require('rss-parser');
const fs = require('fs');
const path = require('path');

const parser = new Parser({ timeout: 20000 });
const DATA_DIR = path.join(__dirname, '..', 'data');
const STATS_PATH = path.join(DATA_DIR, 'stats.json');
const MANUAL_PATH = path.join(DATA_DIR, 'manual.json');
const HEARTBEAT_DAYS = 30;
const HTTP_TIMEOUT_MS = 20000;

// --- ERROR REPORTING ---

// axios errors only say "Request failed with status code 400"; the useful part
// (e.g. Spotify's {"error":"invalid_grant"}) is in the response body.
const describeError = (e) => {
    const status = e.response?.status;
    let body = e.response?.data;
    if (body && typeof body !== 'string') body = JSON.stringify(body);
    if (body) body = body.replace(/\s+/g, ' ').slice(0, 300);
    return [status ? `HTTP ${status}` : null, body || e.message].filter(Boolean).join(': ');
};

// Lines starting with ::error:: show up as annotations on the run's summary page.
const problems = [];
const reportProblem = (source, message) => {
    problems.push(`${source}: ${message}`);
    console.log(`::error title=${source}::${message}`);
};

// --- ENRICHMENT HELPERS ---

// 1. Book Cover Lookup (Open Library - Free, No Key)
const getBookDetails = async (title, author) => {
    try {
        const query = encodeURIComponent(`title:${title} author:${author}`);
        const res = await axios.get(`https://openlibrary.org/search.json?q=${query}&limit=1`, { timeout: HTTP_TIMEOUT_MS });
        if (res.data.docs.length > 0) {
            const book = res.data.docs[0];
            return {
                cover: book.cover_i ? `https://covers.openlibrary.org/b/id/${book.cover_i}-L.jpg` : null,
                link: `https://openlibrary.org${book.key}`
            };
        }
    } catch (e) { console.error(`Book lookup failed for ${title}: ${describeError(e)}`); }
    return { cover: null, link: null };
};

// 2. Game Art Lookup (RAWG - Requires Free Key)
const getGameDetails = async (name) => {
    try {
        if (!process.env.RAWG_API_KEY) return { cover: null };
        const res = await axios.get(`https://api.rawg.io/api/games?key=${process.env.RAWG_API_KEY}&search=${encodeURIComponent(name)}&page_size=1`, { timeout: HTTP_TIMEOUT_MS });
        if (res.data.results.length > 0) {
            return { cover: res.data.results[0].background_image };
        }
    } catch (e) { console.error(`Game lookup failed for ${name}: ${describeError(e)}`); }
    return { cover: null };
};

// 3. Movie Poster Lookup (TMDB - Requires Free Key)
const getMoviePoster = async (title) => {
    try {
        if (!process.env.TMDB_API_KEY) return null;
        const res = await axios.get(`https://api.themoviedb.org/3/search/movie?api_key=${process.env.TMDB_API_KEY}&query=${encodeURIComponent(title)}`, { timeout: HTTP_TIMEOUT_MS });
        if (res.data.results.length > 0 && res.data.results[0].poster_path) {
            return `https://image.tmdb.org/t/p/w500${res.data.results[0].poster_path}`;
        }
    } catch (e) { console.error(`TMDB lookup failed for ${title}: ${describeError(e)}`); }
    return null;
};

// --- MEDIA HELPERS ---

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// GET a Spotify Web API URL, retrying 429 and 5xx responses (honouring Retry-After,
// capped at 30s). Spotify answers 503 "Turnstile Unavailable" when it is overloaded
// or when requests arrive in parallel.
const SPOTIFY_ATTEMPTS = 4;
const spotifyGet = async (url, token, label) => {
    for (let attempt = 1; ; attempt++) {
        try {
            return await axios.get(url, { headers: { Authorization: `Bearer ${token}` }, timeout: HTTP_TIMEOUT_MS });
        } catch (e) {
            const status = e.response?.status;
            const retryable = status === 429 || status >= 500 || !e.response;
            if (!retryable || attempt === SPOTIFY_ATTEMPTS) {
                throw new Error(`${label} request failed after ${attempt} attempt(s): ${describeError(e)}.`);
            }
            const retryAfter = Number(e.response?.headers?.['retry-after']);
            const waitMs = Math.min(retryAfter > 0 ? retryAfter * 1000 : 3000 * attempt, 30000);
            console.log(`${label}: ${describeError(e)}; retrying in ${Math.round(waitMs / 1000)}s (attempt ${attempt + 1} of ${SPOTIFY_ATTEMPTS})`);
            await sleep(waitMs);
        }
    }
};

const fetchSpotify = async () => {
    const { SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET, SPOTIFY_REFRESH_TOKEN } = process.env;
    if (!SPOTIFY_CLIENT_ID || !SPOTIFY_CLIENT_SECRET || !SPOTIFY_REFRESH_TOKEN) {
        throw new Error('SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET or SPOTIFY_REFRESH_TOKEN is not set.');
    }

    const basic = Buffer.from(`${SPOTIFY_CLIENT_ID.trim()}:${SPOTIFY_CLIENT_SECRET.trim()}`).toString('base64');
    const params = new URLSearchParams();
    params.append('grant_type', 'refresh_token');
    params.append('refresh_token', SPOTIFY_REFRESH_TOKEN.trim());

    let token;
    try {
        const tokenRes = await axios.post('https://accounts.spotify.com/api/token', params, {
            headers: { 'Authorization': `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
            timeout: HTTP_TIMEOUT_MS
        });
        token = tokenRes.data.access_token;
    } catch (e) {
        // Spotify refresh tokens expire 6 months after the original sign in and come
        // back as 400 invalid_grant. Refreshing does not extend that lifetime.
        if (e.response?.data?.error === 'invalid_grant') {
            throw new Error(`Refresh token rejected (${describeError(e)}). It has expired or been revoked: ` +
                'run "npm run spotify-token" on your computer and paste the new token into the ' +
                'SPOTIFY_REFRESH_TOKEN repository secret.');
        }
        throw new Error(`Token refresh failed: ${describeError(e)}`);
    }

    // One request at a time: parallel calls get 503 "Turnstile Unavailable" from Spotify.
    const tracksRes = await spotifyGet('https://api.spotify.com/v1/me/top/tracks?time_range=short_term&limit=10', token, 'Top tracks');
    const artistsRes = await spotifyGet('https://api.spotify.com/v1/me/top/artists?time_range=short_term&limit=10', token, 'Top artists');

    return {
        tracks: tracksRes.data.items.map(t => ({ name: t.name, artist: t.artists[0].name, img: t.album.images[0]?.url || null, url: t.external_urls.spotify })),
        artists: artistsRes.data.items.map(a => ({ name: a.name, img: a.images?.[0]?.url || null, url: a.external_urls.spotify }))
    };
};

const fetchLetterboxdDiary = async () => {
    const username = process.env.LETTERBOXD_USERNAME?.trim();
    if (!username) throw new Error('LETTERBOXD_USERNAME is not set.');

    const feed = await parser.parseURL(`https://letterboxd.com/${username}/rss/`);
    const starRegex = /(★{1,5}½?)|(½)/;

    // Lists also appear in the feed; only diary entries link to /<user>/film/...
    return feed.items
        .filter(item => item.link && item.link.includes('/film/'))
        .slice(0, 12)
        .map(item => {
            const rating = (item.title.match(starRegex) || ['No rating'])[0];
            const match = (item.content || '').match(/src="([^"]+)"/);

            return {
                // RSS titles look like "I, Tonya, 2017 - ★★★★": strip the trailing
                // ", YYYY - rating" rather than splitting on the first comma
                title: item.title.replace(/,\s*\d{4}(\s*-\s*.*)?$/, '').replace(starRegex, '').trim(),
                rating,
                poster: match ? match[1] : null,
                link: item.link,
                watchedDate: item.pubDate
            };
        });
};

// --- MAIN ---

const main = async () => {
    let previous = null;
    try { previous = JSON.parse(fs.readFileSync(STATS_PATH, 'utf8')); } catch { /* first run */ }

    const manual = JSON.parse(fs.readFileSync(MANUAL_PATH, 'utf8'));

    // 1. Spotify (fall back to the previous run on failure)
    let spotify = previous?.spotify || null;
    try {
        spotify = await fetchSpotify();
        console.log(`Spotify: ${spotify.tracks.length} tracks, ${spotify.artists.length} artists`);
    } catch (e) {
        reportProblem('Spotify', `${e.message} Keeping previous data.`);
    }

    // 2. Letterboxd diary from RSS (an empty feed also counts as a failure)
    let activity = previous?.letterboxd?.activity || [];
    try {
        const fresh = await fetchLetterboxdDiary();
        if (!fresh.length) throw new Error('RSS feed had no diary entries.');
        activity = fresh;
        console.log(`Letterboxd: ${fresh.length} diary entries`);
    } catch (e) {
        reportProblem('Letterboxd', `RSS fetch failed: ${describeError(e)}. Keeping previous data.`);
    }

    // 3. Letterboxd top four: manual list; fill missing posters from previous run, then TMDB
    const topFour = [];
    for (const entry of manual.letterboxdTopFour || []) {
        const film = { ...entry };
        if (!film.poster) {
            const prev = previous?.letterboxd?.topFour?.find(m => m.title === film.title);
            film.poster = prev?.poster || await getMoviePoster(film.title);
        }
        topFour.push(film);
    }

    // 4. Books: manual list; fill missing covers from previous run, then Open Library
    const books = [];
    for (const entry of manual.books) {
        const book = { ...entry };
        if (!book.cover) {
            const prev = previous?.books?.find(b => b.title === book.title);
            if (prev?.cover) {
                book.cover = prev.cover;
                book.link = book.link || prev.link;
            } else {
                console.log(`Fetching cover for book: ${book.title}`);
                const details = await getBookDetails(book.title, book.author);
                if (details.cover) {
                    book.cover = details.cover;
                    book.link = book.link || details.link;
                }
            }
        }
        books.push(book);
    }

    // 5. Games: manual list; fill missing covers from previous run, then RAWG
    const games = [];
    for (const entry of manual.games) {
        const game = { ...entry };
        if (!game.cover) {
            const prev = previous?.games?.find(g => g.name === game.name);
            if (prev?.cover) {
                game.cover = prev.cover;
            } else {
                console.log(`Fetching art for game: ${game.name}`);
                const details = await getGameDetails(game.name);
                if (details.cover) game.cover = details.cover;
            }
        }
        games.push(game);
    }

    if (!spotify) throw new Error('No Spotify data and no previous stats.json to fall back to.');

    const result = { spotify, letterboxd: { topFour, activity }, books, games };

    // 6. Write when the data changed, or as a heartbeat when it has not changed for a while
    let write = true;
    if (previous) {
        const { generatedAt, ...prevData } = previous;
        if (JSON.stringify(prevData) === JSON.stringify(result)) {
            const ageDays = (Date.now() - Date.parse(generatedAt)) / 86400000;
            if (ageDays >= HEARTBEAT_DAYS) {
                console.log(`No changes for ${Math.floor(ageDays)} days; refreshing generatedAt as a heartbeat.`);
            } else {
                console.log('No changes since last run; leaving stats.json untouched.');
                write = false;
            }
        }
    }

    if (write) {
        fs.writeFileSync(STATS_PATH, JSON.stringify({ generatedAt: new Date().toISOString(), ...result }, null, 2) + '\n');
        console.log(`Wrote ${STATS_PATH}`);
    }

    if (problems.length) {
        console.error(`\n${problems.length} source(s) failed; see the errors above. Exiting with failure so GitHub notifies you.`);
        process.exitCode = 1;
    }
};

main().catch(err => {
    console.log(`::error title=fetch-stats::${err.message}`);
    console.error('fetch-stats failed:', err.message);
    process.exit(1);
});
