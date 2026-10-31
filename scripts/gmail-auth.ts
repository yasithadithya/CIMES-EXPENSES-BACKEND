/**
 * One-time helper: signs in to the sending Gmail account and prints GMAIL_REFRESH_TOKEN.
 * Needs GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET in .env (a "Desktop app" OAuth client).
 * Usage: npm run gmail:auth, then open the printed link, sign in as the sending account and allow.
 */
import { randomBytes } from 'node:crypto';
import http from 'node:http';

const clientId = process.env.GMAIL_CLIENT_ID ?? '';
const clientSecret = process.env.GMAIL_CLIENT_SECRET ?? '';
const PORT = 53682;
const redirectUri = `http://127.0.0.1:${PORT}`;

if (!clientId || !clientSecret) {
  console.error('Set GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET in .env first.');
  process.exit(1);
}

const state = randomBytes(16).toString('hex');
const authUrl =
  'https://accounts.google.com/o/oauth2/v2/auth?' +
  new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'https://www.googleapis.com/auth/gmail.send',
    access_type: 'offline',
    prompt: 'consent', // always return a refresh token
    state,
  }).toString();

const server = http.createServer((req, res) => {
  void (async () => {
    const url = new URL(req.url ?? '/', redirectUri);
    const code = url.searchParams.get('code');
    if (!code || url.searchParams.get('state') !== state) {
      res.writeHead(400).end(`Sign-in failed: ${url.searchParams.get('error') ?? 'missing code'}`);
      return;
    }
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
      }),
    });
    const body = (await tokenRes.json()) as {
      refresh_token?: string;
      error?: string;
      error_description?: string;
    };
    if (!body.refresh_token) {
      res.writeHead(500).end('No refresh token returned. See the terminal.');
      console.error('Token exchange failed:', body.error, body.error_description);
    } else {
      res
        .writeHead(200, { 'Content-Type': 'text/plain' })
        .end('Done. You can close this tab and return to the terminal.');
      console.log('\nAdd this to .env and to the Render environment:\n');
      console.log(`GMAIL_REFRESH_TOKEN=${body.refresh_token}\n`);
    }
    server.close();
  })();
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(
    'Open this link, sign in as the Gmail account that should send the emails, and allow access:\n',
  );
  console.log(authUrl + '\n');
});
