import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import Router from '@koa/router';
import { koaBody } from 'koa-body';
import Provider, { errors } from 'oidc-provider';

import * as kemluid from './profiles/kemluid.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 9876;
const ISSUER = process.env.ISSUER || `http://localhost:${PORT}`;

// Profil perilaku IdP. "stargan" (bawaan) = perilaku asli LiloIDC. "kemluid" = meniru KemluID
// (OpenIddict) untuk tte-web — lihat profiles/kemluid.js.
const PROFILE = process.env.LILO_PROFILE || 'stargan';
if (!['stargan', 'kemluid'].includes(PROFILE)) {
  throw new Error(`LILO_PROFILE tidak dikenal: ${PROFILE} (pilihan: stargan, kemluid)`);
}
const DATA_DIR = PROFILE === 'kemluid' ? join(__dirname, 'profiles', 'kemluid') : __dirname;
const USERS_FILE = process.env.USERS_FILE || join(DATA_DIR, 'users.json');
const CLIENTS_FILE = process.env.CLIENTS_FILE || defaultClientsFile();

// Profil kemluid: clients.json tidak dilacak git (bisa memuat secret lokal); bila belum dibuat,
// pakai templat clients.example.json.
function defaultClientsFile() {
  const file = join(DATA_DIR, 'clients.json');
  const example = join(DATA_DIR, 'clients.example.json');
  if (PROFILE === 'kemluid' && !existsSync(file) && existsSync(example)) {
    console.warn(`  ${file} belum ada; memakai ${example}. Salin templat itu untuk menyesuaikan client.`);
    return example;
  }
  return file;
}

// Kunci tanda tangan. Tanpa JWKS_FILE, oidc-provider memakai DEV_KEYSTORE yang ikut terbit di
// paket npm (siapa pun bisa memalsukan id_token) — hanya pantas untuk localhost. Deployment yang
// bisa dijangkau orang lain WAJIB mengisi JWKS_FILE: berkas dibuat sekali (RS256, mode 600) dan
// dipakai ulang sehingga token tetap sah setelah restart.
function loadJwks() {
  const file = process.env.JWKS_FILE;
  if (!file) return undefined;
  if (!existsSync(file)) {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = { ...privateKey.export({ format: 'jwk' }), kid: randomUUID(), use: 'sig', alg: 'RS256' };
    writeFileSync(file, JSON.stringify({ keys: [jwk] }), { mode: 0o600 });
    try { chmodSync(file, 0o600); } catch { /* Windows */ }
    console.log(`  JWKS baru dibuat: ${file}`);
  }
  return JSON.parse(readFileSync(file, 'utf8'));
}

// Kunci tanda tangan cookie. COOKIE_KEYS (dipisah koma) wajib di deployment non-lokal.
function cookieKeys() {
  const keys = (process.env.COOKIE_KEYS || '').split(',').map((k) => k.trim()).filter(Boolean);
  if (keys.length) return keys;
  if (process.env.NODE_ENV === 'production') {
    console.warn('  COOKIE_KEYS kosong: memakai kunci cookie dev yang tercantum di repo.');
  }
  return ['liloidc-secret-key-dev-only'];
}

function loadUsers() {
  return JSON.parse(readFileSync(USERS_FILE, 'utf8'));
}

function loadClients() {
  return JSON.parse(readFileSync(CLIENTS_FILE, 'utf8'));
}

function formatClient(c) {
  return {
    client_id: c.client_id,
    client_secret: c.client_secret,
    application_type: c.application_type || 'web',
    redirect_uris: c.redirect_uris,
    grant_types: c.grant_types || ['authorization_code'],
    response_types: c.response_types || ['code'],
    scope: c.scope || 'openid email profile',
    token_endpoint_auth_method: c.token_endpoint_auth_method || 'client_secret_basic',
    post_logout_redirect_uris: c.post_logout_redirect_uris || [],
  };
}

// In-memory store for all non-Client models
const stores = new Map();
function getStore(name) {
  if (!stores.has(name)) stores.set(name, new Map());
  return stores.get(name);
}

// Custom adapter: Client reads from clients.json on every lookup; others use in-memory Maps
function adapterFactory(modelName) {
  if (modelName === 'Client') {
    return {
      async find(id) {
        try {
          const client = loadClients().find((c) => c.client_id === id);
          return client ? formatClient(client) : undefined;
        } catch { return undefined; }
      },
      async upsert() {},
      async destroy() {},
      async consume() {},
      async revokeByGrantId() {},
      async findByUserCode() {},
      async findByUid() {},
    };
  }

  const store = getStore(modelName);
  return {
    async upsert(id, payload, expiresIn) {
      store.set(id, { payload, expiresAt: expiresIn ? Date.now() + expiresIn * 1000 : undefined });
    },
    async find(id) {
      const entry = store.get(id);
      if (!entry) return undefined;
      if (entry.expiresAt && Date.now() > entry.expiresAt) { store.delete(id); return undefined; }
      return entry.payload;
    },
    async findByUserCode(userCode) {
      for (const { payload } of store.values()) {
        if (payload.userCode === userCode) return payload;
      }
    },
    async findByUid(uid) {
      for (const { payload } of store.values()) {
        if (payload.uid === uid) return payload;
      }
    },
    async consume(id) {
      const entry = store.get(id);
      if (entry) entry.payload.consumed = Math.floor(Date.now() / 1000);
    },
    async destroy(id) { store.delete(id); },
    async revokeByGrantId(grantId) {
      for (const [id, { payload }] of store) {
        if (payload.grantId === grantId) store.delete(id);
      }
    },
  };
}

// Account model — reads users.json fresh on every call
function findAccount(ctx, id) {
  const user = loadUsers().find((u) => u.username === id);
  if (!user) return undefined;
  if (PROFILE === 'kemluid') {
    return {
      accountId: id,
      async claims(use, scope) {
        const claims = kemluid.accountClaims(user, use, scope);
        console.log(`[liloidc:kemluid] claims(use=${use}, scope="${scope}") =>`, JSON.stringify(claims));
        return claims;
      },
    };
  }
  return {
    accountId: id,
    async claims(use, scope) {
      const claims = { sub: id };
      if (scope.includes('email')) {
        claims.email = user.email;
        claims.email_verified = true;
      }
      if (scope.includes('profile')) {
        claims.name = user.name;
        claims.preferred_username = user.username;
        claims.role = user.role;
      }
      if (scope.includes('employee')) {
        claims.nip = user.nip;
      }
      console.log(`[liloidc] claims(use=${use}, scope="${scope}") =>`, JSON.stringify(claims));
      return claims;
    },
  };
}

// API dan M2M (profil stargan, opt-in). Client ber-`resource_scope` di clients.json adalah resource
// server (API), audience = client_id-nya. Client yang `scope`-nya memuat scope itu bisa meminta
// access token JWT RS256 ber-`aud` itu, yang diverifikasi API lewat /jwks tanpa memanggil IdP:
// - client_credentials dengan `scope=<scope API>`;
// - authorization_code/refresh_token tanpa `openid` di scope, atau refresh_token dengan
//   `scope=<scope API>`.
// Login OIDC biasa (scope memuat `openid`) tetap mendapat access token opaque untuk /me, jadi
// client yang tidak memakai `resource_scope` tidak berubah. Menambah `resource_scope` baru butuh
// restart (daftar scope provider dibaca saat start).
const RESOURCE_PREFIX = 'urn:liloidc:resource:';
const splitScope = (v) => String(v || '').split(' ').filter(Boolean);

function resourceServers() {
  return loadClients()
    .filter((c) => splitScope(c.resource_scope).length > 0)
    .map((c) => ({ indicator: `${RESOURCE_PREFIX}${c.client_id}`, scopes: splitScope(c.resource_scope), audience: c.client_id }));
}

const apiFeatures = {
  clientCredentials: { enabled: true },
  introspection: {
    enabled: true,
    // Hanya client pemilik token atau yang tercantum di audience token (sama dengan profil kemluid);
    // kebijakan bawaan oidc-provider mengizinkan client confidential mana pun.
    async allowedPolicy(ctx, client, token) {
      if (token.clientId === client.clientId) return true;
      if (client.clientAuthMethod === 'none') return false;
      return [].concat(token.aud ?? []).includes(client.clientId);
    },
  },
  revocation: { enabled: true },
  resourceIndicators: {
    enabled: true,
    // Scope API cukup diminta lewat `scope` (tanpa parameter `resource`), seperti Keycloak.
    async defaultResource(ctx, client, oneOf) {
      const requested = new Set(splitScope(ctx.oidc.params?.scope));
      const hits = resourceServers().filter((s) => s.scopes.some((x) => requested.has(x))).map((s) => s.indicator);
      if (oneOf) return oneOf.find((r) => hits.includes(r)) ?? (ctx.oidc.params?.scope ? undefined : oneOf[0]);
      if (hits.length === 0) return undefined;
      return hits.length === 1 ? hits[0] : hits;
    },
    async getResourceServerInfo(ctx, indicator, client) {
      const server = resourceServers().find((s) => s.indicator === indicator);
      if (!server) throw new errors.InvalidTarget();
      const allowed = new Set(splitScope(client.scope));
      const scope = server.scopes.filter((x) => allowed.has(x));
      if (scope.length === 0) throw new errors.InvalidTarget();
      return { scope: scope.join(' '), audience: server.audience, accessTokenTTL: 3600, accessTokenFormat: 'jwt', jwt: { sign: { alg: 'RS256' } } };
    },
  },
};

// Provider config
const baseConfig = {

  adapter: adapterFactory,
  findAccount,
  claims: {
    openid: ['sub'],
    email: ['email', 'email_verified'],
    profile: ['name', 'preferred_username', 'role'],
    employee: ['nip'],
  },
  conformIdTokenClaims: false,
  features: {
    devInteractions: { enabled: false },
  },
  logoutSource(ctx, form) {
    ctx.type = 'html';
    ctx.body = logoutPage(form);
  },
  postLogoutSuccessSource(ctx) {
    ctx.type = 'html';
    ctx.body = logoutSuccessPage();
  },
  pkce: {
    required: () => false,
  },
  cookies: {
    keys: cookieKeys(),
  },
  ttl: {
    AccessToken: 3600,
    AuthorizationCode: 600,
    IdToken: 3600,
    RefreshToken: 86400,
    Session: 86400,
  },
};

function profileConfig() {
  if (PROFILE !== 'kemluid') {
    const apiScopes = resourceServers().flatMap((s) => s.scopes);
    const reserved = new Set(['openid', 'offline_access', ...Object.keys(baseConfig.claims)]);
    const clash = apiScopes.filter((s, i) => reserved.has(s) || apiScopes.indexOf(s) !== i);
    if (clash.length) {
      // Scope yang dipakai dua API membuat client_credentials gagal (dua resource) dan audience ambigu.
      throw new Error(`resource_scope ganda atau bentrok dengan scope OIDC: ${[...new Set(clash)].join(' ')}`);
    }
    return {
      ...baseConfig,
      scopes: ['openid', 'offline_access', ...apiScopes],
      features: { ...baseConfig.features, ...apiFeatures },
    };
  }
  const over = kemluid.providerConfig({ loadClients, loadUsers });
  return { ...baseConfig, ...over, features: { ...baseConfig.features, ...over.features } };
}

const jwks = loadJwks();
if (!jwks && process.env.NODE_ENV === 'production') {
  console.warn('  JWKS_FILE kosong: memakai DEV_KEYSTORE publik oidc-provider. Jangan dipakai di internet.');
}
const provider = new Provider(ISSUER, { ...profileConfig(), ...(jwks && { jwks }) });
// Percayai X-Forwarded-* dari reverse proxy (nginx/Caddy). oidc-provider v9 tidak lagi membaca
// opsi konfigurasi `proxy`; yang berlaku adalah properti Koa app ini. Tanpa ini endpoint di
// discovery diiklankan sebagai http:// walau issuer https://.
if (process.env.NODE_ENV === 'production') provider.proxy = true;

// Mount interaction routes directly on the provider (which IS a Koa app)
const router = new Router();

// Profil kemluid: userinfo ala OpenIddict (menerima token ber-audience resource), dipasang
// sebelum rute bawaan oidc-provider di path yang sama.
if (PROFILE === 'kemluid') {
  kemluid.mountOfflineAccessShim(provider);
  kemluid.mountUserinfo(router, provider, findAccount);
}

// Login page
router.get('/interaction/:uid', async (ctx) => {
  const details = await provider.interactionDetails(ctx.req, ctx.res);
  const { prompt, params } = details;

  if (prompt.name === 'login') {
    ctx.type = 'html';
    ctx.body = loginPage(ctx.params.uid);
  } else if (prompt.name === 'consent') {
    // Auto-consent (superlite — no consent screen needed)
    const grant = new provider.Grant({
      accountId: details.session.accountId,
      clientId: params.client_id,
    });
    if (prompt.details.missingOIDCScope) {
      grant.addOIDCScope(prompt.details.missingOIDCScope.join(' '));
    }
    if (prompt.details.missingOIDCClaims) {
      grant.addOIDCClaims(prompt.details.missingOIDCClaims);
    }
    if (prompt.details.missingResourceScopes) {
      for (const [indicator, scope] of Object.entries(prompt.details.missingResourceScopes)) {
        grant.addResourceScope(indicator, scope.join(' '));
      }
    }
    const grantId = await grant.save();
    const result = { consent: { grantId } };
    await provider.interactionFinished(ctx.req, ctx.res, result, {
      mergeWithLastSubmission: true,
    });
  } else {
    ctx.throw(501, 'not implemented');
  }
});

// Login submit
router.post('/interaction/:uid/login', koaBody(), async (ctx) => {
  const { username, password } = ctx.request.body;
  const user = loadUsers().find((u) => u.username === username && u.password === password);

  if (!user) {
    ctx.type = 'html';
    ctx.body = loginPage(ctx.params.uid, 'Invalid username or password');
    return;
  }

  const result = {
    login: { accountId: user.username },
  };

  await provider.interactionFinished(ctx.req, ctx.res, result, {
    mergeWithLastSubmission: false,
  });
});

// Abort
router.get('/interaction/:uid/abort', async (ctx) => {
  const result = {
    error: 'access_denied',
    error_description: 'End-User aborted interaction',
  };
  await provider.interactionFinished(ctx.req, ctx.res, result, {
    mergeWithLastSubmission: false,
  });
});

// Force logout manual: buka /logout di browser. Sesi IdP dihapus dan semua grant yang terikat sesi
// itu dicabut (termasuk refresh token offline_access), tanpa id_token_hint dan tanpa konfirmasi.
// Sengaja tidak diiklankan di discovery agar profil kemluid tetap setara KemluID (tanpa
// end_session_endpoint).
router.get('/logout', async (ctx) => {
  const session = await provider.Session.get(ctx);
  const grantIds = Object.values(session.authorizations || {}).map((a) => a.grantId).filter(Boolean);
  await Promise.all(grantIds.flatMap((grantId) => [
    provider.AccessToken.revokeByGrantId(grantId),
    provider.RefreshToken.revokeByGrantId(grantId),
    provider.AuthorizationCode.revokeByGrantId(grantId),
    provider.Grant.adapter.destroy(grantId),
  ]));
  await session.destroy();
  ctx.cookies.set(provider.cookieName('session'), null, { httpOnly: true, sameSite: 'lax' });
  ctx.set('Cache-Control', 'no-store');
  ctx.type = 'html';
  ctx.body = logoutSuccessPage();
});

// Mount interaction routes BEFORE provider's own routes
provider.use(router.routes());
provider.use(router.allowedMethods());

// Start
const server = createServer(provider.callback());
server.listen(PORT, () => {
  console.log(`\n  LiloIDC running on ${ISSUER} (profile: ${PROFILE})\n`);
  console.log(`  Discovery: ${ISSUER}/.well-known/openid-configuration`);
  console.log(`  Users:     ${loadUsers().map((u) => u.username).join(', ')}`);
  console.log(`  Clients:   ${loadClients().map((c) => c.client_id).join(', ')}\n`);
});

// HTML login page
function loginPage(uid, error) {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>LiloIDC - Sign In</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      background: #f0f2f5;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
    }
    .card {
      background: #fff;
      border-radius: 12px;
      box-shadow: 0 2px 16px rgba(0,0,0,0.08);
      padding: 40px;
      width: 360px;
    }
    .card h1 {
      font-size: 20px;
      font-weight: 600;
      margin-bottom: 4px;
      color: #111;
    }
    .card p.sub {
      font-size: 13px;
      color: #666;
      margin-bottom: 24px;
    }
    .error {
      background: #fee;
      color: #c00;
      padding: 10px 14px;
      border-radius: 8px;
      font-size: 13px;
      margin-bottom: 16px;
    }
    label {
      display: block;
      font-size: 13px;
      font-weight: 500;
      color: #333;
      margin-bottom: 6px;
    }
    input[type=text], input[type=password] {
      width: 100%;
      padding: 10px 12px;
      border: 1px solid #d0d5dd;
      border-radius: 8px;
      font-size: 14px;
      margin-bottom: 16px;
      outline: none;
      transition: border-color 0.15s;
    }
    input:focus { border-color: #4d90fe; }
    button {
      width: 100%;
      padding: 10px;
      background: #4d90fe;
      color: #fff;
      border: none;
      border-radius: 8px;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      transition: background 0.15s;
    }
    button:hover { background: #3a7be0; }
    .footer {
      text-align: center;
      margin-top: 20px;
      font-size: 11px;
      color: #aaa;
    }
    .footer a { color: #999; }
  </style>
</head>
<body>
  <div class="card">
    <h1>LiloIDC</h1>
    <p class="sub">Superlite OIDC Identity Provider</p>
    ${error ? `<div class="error">${error}</div>` : ''}
    <form method="post" action="/interaction/${uid}/login">
      <label for="username">Username</label>
      <input type="text" id="username" name="username" placeholder="alice" autofocus required>
      <label for="password">Password</label>
      <input type="password" id="password" name="password" placeholder="alice" required>
      <button type="submit">Sign In</button>
    </form>
    <div class="footer">
      <a href="/interaction/${uid}/abort">Cancel</a>
    </div>
  </div>
</body>
</html>`;
}

function logoutPage(form) {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>LiloIDC - Sign Out</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      background: #f0f2f5;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
    }
    .card {
      background: #fff;
      border-radius: 12px;
      box-shadow: 0 2px 16px rgba(0,0,0,0.08);
      padding: 40px;
      width: 360px;
      text-align: center;
    }
    .card h1 { font-size: 20px; font-weight: 600; margin-bottom: 4px; color: #111; }
    .card p { font-size: 14px; color: #555; margin: 16px 0 24px; }
    .actions { display: flex; gap: 10px; }
    button[value="yes"] {
      flex: 1;
      padding: 10px;
      background: #e53935;
      color: #fff;
      border: none;
      border-radius: 8px;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      transition: background 0.15s;
    }
    button[value="yes"]:hover { background: #c62828; }
    button[value=""] {
      flex: 1;
      padding: 10px;
      background: #f0f2f5;
      color: #333;
      border: none;
      border-radius: 8px;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      transition: background 0.15s;
    }
    button[value=""]:hover { background: #e0e2e5; }
    .footer { margin-top: 20px; font-size: 11px; color: #aaa; }
  </style>
</head>
<body>
  <div class="card">
    <h1>LiloIDC</h1>
    <p>Apakah Anda yakin ingin keluar dari semua sesi?</p>
    ${form}
    <div class="actions">
      <button autofocus type="submit" value="yes" name="logout">Ya, Keluar</button>
      <button type="submit" value="" name="logout">Batal</button>
    </div>
    <div class="footer">Superlite OIDC Identity Provider</div>
  </div>
</body>
</html>`;
}

function logoutSuccessPage() {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>LiloIDC - Signed Out</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      background: #f0f2f5;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
    }
    .card {
      background: #fff;
      border-radius: 12px;
      box-shadow: 0 2px 16px rgba(0,0,0,0.08);
      padding: 40px;
      width: 360px;
      text-align: center;
    }
    .card h1 { font-size: 20px; font-weight: 600; margin-bottom: 4px; color: #111; }
    .card p { font-size: 14px; color: #555; margin: 16px 0 0; }
    .footer { margin-top: 20px; font-size: 11px; color: #aaa; }
  </style>
</head>
<body>
  <div class="card">
    <h1>LiloIDC</h1>
    <p>Anda telah berhasil keluar.</p>
    <div class="footer">Superlite OIDC Identity Provider</div>
  </div>
</body>
</html>`;
}
