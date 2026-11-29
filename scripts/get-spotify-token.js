// One-time helper: signs you in to Spotify and prints a new refresh token for the
// SPOTIFY_REFRESH_TOKEN repository secret. Run it on your own computer:
//
//   npm run spotify-token
//
// Needs SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET, either as environment variables
// or as lines in a .env file in the repo root (.env is gitignored):
//
//   SPOTIFY_CLIENT_ID=...
//   SPOTIFY_CLIENT_SECRET=...
//
// In the Spotify developer dashboard, your app's Redirect URIs must include
// http://127.0.0.1:8888/callback (Spotify does not accept "localhost" here).
// Override it with SPOTIFY_REDIRECT_URI if you registered a different one.
//
// Spotify refresh tokens expire 6 months after you sign in, so expect to run this
// again around then. The stats workflow will fail with a message pointing here.
//
// Uses only Node built-ins (Node 18 or newer), so no npm install is needed.

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const SCOPES = 'user-top-read';
const TIMEOUT_MS = 5 * 60 * 1000;

// Read KEY=value lines from .env without overriding real environment variables
const envPath = path.join(__dirname, '..', '.env');
if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
        const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
        if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
    }
}

const clientId = process.env.SPOTIFY_CLIENT_ID?.trim();
const clientSecret = process.env.SPOTIFY_CLIENT_SECRET?.trim();
const redirectUri = process.env.SPOTIFY_REDIRECT_URI?.trim() || 'http://127.0.0.1:8888/callback';

if (!clientId || !clientSecret) {
    console.error('Set SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET (environment or .env in the repo root).');
    console.error('Both are on your app\'s page at https://developer.spotify.com/dashboard');
    process.exit(1);
}

const redirect = new URL(redirectUri);
if (!['127.0.0.1', '[::1]'].includes(redirect.hostname)) {
    console.error(`Redirect URI must point at this computer (127.0.0.1), got ${redirectUri}`);
    process.exit(1);
}

const state = crypto.randomBytes(16).toString('hex');
const authorizeUrl = 'https://accounts.spotify.com/authorize?' + new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: SCOPES,
    state,
    show_dialog: 'true'
});

const openBrowser = (url) => {
    const [cmd, args] = process.platform === 'win32' ? ['explorer.exe', [url]]
        : process.platform === 'darwin' ? ['open', [url]]
        : ['xdg-open', [url]];
    try {
        spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
    } catch { /* the URL is printed anyway */ }
};

const page = (res, status, message) => {
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><title>Spotify token</title><body style="font:16px system-ui;padding:3em">${message}</body>`);
};

// Parse a JSON response, or explain exactly what came back instead
// (for example a Cloudflare/Turnstile bot check page rather than Spotify's API).
const readJson = async (res, step) => {
    const text = await res.text();
    try {
        return JSON.parse(text);
    } catch {
        const h = (name) => res.headers.get(name) || '-';
        throw new Error(`${step} did not return JSON.\n` +
            `  HTTP ${res.status} | content-type: ${h('content-type')} | server: ${h('server')} | cf-ray: ${h('cf-ray')}\n` +
            `  Body starts: ${text.replace(/\s+/g, ' ').slice(0, 400)}`);
    }
};

const finish = (code) => {
    server.close();
    clearTimeout(timer);
    process.exitCode = code;
};

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, redirectUri);
    if (url.pathname !== redirect.pathname) return page(res, 404, 'Not found.');

    if (url.searchParams.get('state') !== state) {
        page(res, 400, 'State mismatch. Close this tab and run the script again.');
        console.error('State mismatch in the callback; ignoring it.');
        return;
    }
    const error = url.searchParams.get('error');
    if (error) {
        page(res, 400, `Spotify returned: ${error}. You can close this tab.`);
        console.error(`Sign in failed: ${error}`);
        return finish(1);
    }

    try {
        const tokenRes = await fetch('https://accounts.spotify.com/api/token', {
            method: 'POST',
            headers: {
                'Authorization': 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64'),
                'Content-Type': 'application/x-www-form-urlencoded'
            },
            body: new URLSearchParams({
                grant_type: 'authorization_code',
                code: url.searchParams.get('code'),
                redirect_uri: redirectUri
            })
        });
        const tokens = await readJson(tokenRes, 'Token exchange (accounts.spotify.com/api/token)');
        if (!tokenRes.ok || !tokens.refresh_token) {
            throw new Error(`token exchange failed (HTTP ${tokenRes.status}): ${JSON.stringify(tokens)}`);
        }

        page(res, 200, 'Done. Go back to the terminal for your refresh token, then close this tab.');
        console.log('\nSigned in. New refresh token:\n');
        console.log(tokens.refresh_token);
        console.log('\nPaste it into GitHub: repo Settings > Secrets and variables > Actions >');
        console.log('SPOTIFY_REFRESH_TOKEN > Update secret. It expires in about 6 months.');

        // Prove the new token can read what the stats workflow needs. A failure here
        // does not make the refresh token above invalid.
        try {
            const topRes = await fetch('https://api.spotify.com/v1/me/top/tracks?time_range=short_term&limit=1', {
                headers: { Authorization: `Bearer ${tokens.access_token}` }
            });
            const top = await readJson(topRes, 'Top tracks check (api.spotify.com/v1/me/top/tracks)');
            if (!topRes.ok) throw new Error(`Top tracks check failed (HTTP ${topRes.status}): ${JSON.stringify(top)}`);
            const track = top.items?.[0];
            console.log('\nTop tracks check passed' +
                (track ? ` (current top track: ${track.name} by ${track.artists[0].name}).` : '.'));
        } catch (e) {
            console.error(`\nWarning, the token was issued but the check call failed: ${e.message}`);
        }
        finish(0);
    } catch (e) {
        page(res, 500, 'Something went wrong. Check the terminal.');
        console.error(`\nFailed: ${e.message}`);
        finish(1);
    }
});

const timer = setTimeout(() => {
    console.error('\nTimed out after 5 minutes without a sign in. Run the script again.');
    server.close();
    process.exit(1);
}, TIMEOUT_MS);

server.on('error', (e) => {
    console.error(`Could not listen on ${redirect.host}: ${e.message}`);
    process.exit(1);
});

server.listen(Number(redirect.port || 80), redirect.hostname.replace(/^\[|\]$/g, ''), () => {
    console.log('Opening Spotify sign in in your browser. If nothing opens, visit:\n');
    console.log(authorizeUrl + '\n');
    console.log(`Waiting for Spotify to redirect to ${redirectUri} ...`);
    openBrowser(authorizeUrl);
});
