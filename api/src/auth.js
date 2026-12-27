// Instagram OAuth sign-in + API session tokens.
//
// Lets a borrower who has LINKED Instagram to their wallet (see
// profiles.js) also SIGN IN with Instagram:
//
//   GET /auth/instagram           -> 302 to Instagram's OAuth authorize URL
//   GET /auth/instagram/callback  -> exchanges the code, resolves the linked
//                                    wallet, issues a session token
//   GET /auth/me                  -> the session's wallet address + profile
//
// HARD SECURITY RULE: an Instagram session can read the profile and manage
// the profile/socials ONLY (the HTTP layer additionally accepts a session
// for the challenge/unlink calls on the session's OWN address). A session
// can NEVER authorize a value-moving action. This API never custodies keys
// and every action endpoint returns an UNSIGNED payload for a wallet to
// sign — session auth does not change that and is not a signing path.
//
// Configuration (env): IG_APP_ID, IG_APP_SECRET, IG_REDIRECT_URI and
// API_SESSION_SECRET must ALL be set. Without them the auth endpoints
// return 503 "Instagram sign-in not configured" — never a fake success.
// A real Meta app (and Meta app review for public use) is a separate,
// later step; see api/README.md.
//
// Sessions are signed JWTs (HS256, implemented here on node:crypto — no
// new dependency), 7-day expiry, verified statelessly with
// API_SESSION_SECRET.

import crypto from "node:crypto";

export const SESSION_TTL_SECONDS = 7 * 24 * 3600; // 7 days

// ---- minimal HS256 JWT ---------------------------------------------------------

function b64url(buf) {
  return Buffer.from(buf).toString("base64url");
}

export function signJwt(payload, secret, ttlSeconds = SESSION_TTL_SECONDS) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "HS256", typ: "JWT" };
  const body = { ...payload, iat: now, exp: now + ttlSeconds };
  const unsigned = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(body))}`;
  const sig = crypto.createHmac("sha256", secret).update(unsigned).digest();
  return { token: `${unsigned}.${b64url(sig)}`, expiresAt: new Date(body.exp * 1000).toISOString() };
}

export function verifyJwt(token, secret) {
  const err = (msg) => {
    const e = new Error(msg);
    e.status = 401;
    return e;
  };
  if (typeof token !== "string") throw err("missing session token");
  const parts = token.split(".");
  if (parts.length !== 3) throw err("malformed session token");
  const [h, p, s] = parts;
  const expected = crypto.createHmac("sha256", secret).update(`${h}.${p}`).digest();
  const given = Buffer.from(s, "base64url");
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    throw err("invalid session token signature");
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
  } catch {
    throw err("malformed session token payload");
  }
  if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) throw err("session token expired");
  if (!payload.sub) throw err("session token has no subject");
  return payload;
}

// ---- Instagram OAuth client ------------------------------------------------------
// Endpoints follow Instagram's current login flow:
//   authorize:  GET  {oauthBase}/oauth/authorize?client_id&redirect_uri&scope&response_type=code
//   exchange:   POST {tokenBase}/oauth/access_token  (form: client_id, client_secret,
//               grant_type=authorization_code, redirect_uri, code) -> { access_token, user_id }
//   profile:    GET  {graphBase}/me?fields=id,username&access_token -> { id, username }
// The bases are env-overridable (IG_OAUTH_BASE_URL / IG_TOKEN_BASE_URL /
// IG_GRAPH_BASE_URL) so the flow can be tested against a mock Instagram.

export function createInstagramClient({
  appId,
  appSecret,
  redirectUri,
  fetchImpl = fetch,
  oauthBase = process.env.IG_OAUTH_BASE_URL || "https://www.instagram.com",
  tokenBase = process.env.IG_TOKEN_BASE_URL || "https://api.instagram.com",
  graphBase = process.env.IG_GRAPH_BASE_URL || "https://graph.instagram.com",
} = {}) {
  const trim = (u) => String(u).replace(/\/+$/, "");

  function authorizeUrl(state) {
    const params = new URLSearchParams({
      client_id: appId,
      redirect_uri: redirectUri,
      scope: "instagram_business_basic",
      response_type: "code",
      state,
    });
    return `${trim(oauthBase)}/oauth/authorize?${params.toString()}`;
  }

  async function exchangeCode(code) {
    const body = new URLSearchParams({
      client_id: appId,
      client_secret: appSecret,
      grant_type: "authorization_code",
      redirect_uri: redirectUri,
      code,
    });
    const res = await fetchImpl(`${trim(tokenBase)}/oauth/access_token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) {
      throw new Error(
        `Instagram code exchange failed (${res.status}): ${data.error_message || data.error?.message || "no access_token in response"}`
      );
    }
    return { accessToken: data.access_token, igUserId: data.user_id ? String(data.user_id) : null };
  }

  async function fetchUser(accessToken) {
    const url = `${trim(graphBase)}/me?fields=id,username&access_token=${encodeURIComponent(accessToken)}`;
    const res = await fetchImpl(url);
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.id) {
      throw new Error(
        `Instagram profile fetch failed (${res.status}): ${data.error?.message || "no user id in response"}`
      );
    }
    return { igUserId: String(data.id), username: data.username || null };
  }

  return { authorizeUrl, exchangeCode, fetchUser };
}

// ---- auth service ------------------------------------------------------------------

export function createAuthService({ profiles, getProfile, env = process.env, igClient = null } = {}) {
  const appId = env.IG_APP_ID || "";
  const appSecret = env.IG_APP_SECRET || "";
  const redirectUri = env.IG_REDIRECT_URI || "";
  const sessionSecret = env.API_SESSION_SECRET || "";
  const missing = [];
  if (!appId) missing.push("IG_APP_ID");
  if (!appSecret) missing.push("IG_APP_SECRET");
  if (!redirectUri) missing.push("IG_REDIRECT_URI");
  if (!sessionSecret) missing.push("API_SESSION_SECRET");
  const configured = missing.length === 0;

  const ig =
    igClient ||
    (configured ? createInstagramClient({ appId, appSecret, redirectUri }) : null);

  const states = new Map(); // oauth state -> expiresAt (ms)
  const STATE_TTL_MS = 10 * 60 * 1000;

  function notConfigured() {
    const e = new Error(
      `Instagram sign-in not configured: set ${missing.join(", ")} to enable it. ` +
        "A real Meta (Instagram) app is required; until then this endpoint honestly reports itself unavailable rather than faking a sign-in."
    );
    e.status = 503;
    return e;
  }

  // GET /auth/instagram
  function beginAuth() {
    if (!configured) throw notConfigured();
    const state = crypto.randomBytes(16).toString("hex");
    states.set(state, Date.now() + STATE_TTL_MS);
    return ig.authorizeUrl(state);
  }

  // GET /auth/instagram/callback
  async function handleCallback({ code = null, state = null, error = null, errorDescription = null } = {}) {
    if (!configured) throw notConfigured();
    if (error) {
      const e = new Error(`Instagram sign-in was not completed: ${error}${errorDescription ? ` — ${errorDescription}` : ""}`);
      e.status = 400;
      throw e;
    }
    if (!code) {
      const e = new Error("Instagram callback is missing the authorization code");
      e.status = 400;
      throw e;
    }
    if (state) {
      const exp = states.get(state);
      states.delete(state);
      if (!exp || exp < Date.now()) {
        const e = new Error("Instagram sign-in state is unknown or expired — restart sign-in at GET /auth/instagram");
        e.status = 400;
        throw e;
      }
    }
    const { accessToken, igUserId: tokenUserId } = await ig.exchangeCode(code);
    const user = await ig.fetchUser(accessToken);
    const igUserId = user.igUserId || tokenUserId;
    const username = user.username;

    const record = profiles.findByInstagram({ igUserId, username });
    if (!record) {
      // Honest dead end, with enough info for the client to continue into
      // the wallet-signed link flow for this exact IG account.
      return {
        __status: 404,
        error: "no_linked_wallet",
        message:
          "This Instagram account is not linked to any wallet profile, so no session was issued. " +
          "Link it first: sign the canonical link message with the wallet and POST it to /profile/<wallet>/instagram/link, then sign in again.",
        igUserId,
        username,
      };
    }
    // Handles change; ids can't. Bind the immutable id on first resolution.
    if (igUserId && !record.socials.instagram.igUserId) {
      profiles.bindIgUserId(record.address, igUserId);
    }
    const { token, expiresAt } = signJwt(
      { sub: record.address, ig: igUserId, username },
      sessionSecret
    );
    return {
      token,
      tokenType: "Bearer",
      expiresAt,
      address: record.address,
      username,
      profile: await getProfile(record.address),
    };
  }

  // Bearer session -> { address, igUserId, username } | null. Never throws;
  // callers decide whether a session is required or an alternative.
  function authenticate(req) {
    if (!sessionSecret) return null;
    const header = req && req.headers ? req.headers.authorization : null;
    if (!header || !/^Bearer\s+/i.test(header)) return null;
    try {
      const payload = verifyJwt(header.replace(/^Bearer\s+/i, "").trim(), sessionSecret);
      return { address: payload.sub, igUserId: payload.ig || null, username: payload.username || null };
    } catch {
      return null;
    }
  }

  // Strict variant for /auth/me: a bad/absent token is a 401.
  async function me(req) {
    const header = req && req.headers ? req.headers.authorization : null;
    if (!header || !/^Bearer\s+/i.test(header || "")) {
      const e = new Error("missing session token — sign in via GET /auth/instagram and send the token as 'Authorization: Bearer <token>'");
      e.status = 401;
      throw e;
    }
    if (!sessionSecret) throw notConfigured();
    const payload = verifyJwt(header.replace(/^Bearer\s+/i, "").trim(), sessionSecret);
    return { address: payload.sub, username: payload.username || null, profile: await getProfile(payload.sub) };
  }

  return { configured, missing, beginAuth, handleCallback, authenticate, me };
}
