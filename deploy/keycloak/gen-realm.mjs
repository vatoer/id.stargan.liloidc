// Membuat realm Keycloak (berkas import JSON) dari users.json dan clients.json profil stargan,
// supaya Keycloak staging memberi kontrak token yang sama dengan LiloIDC: claim per scope,
// `sub` = username, client M2M dan API (`resource_scope`) dengan access token ber-`aud`.
//
//   node deploy/keycloak/gen-realm.mjs <dir-keluaran> [--realm stargan] [--keep-passwords]
//
// Bawaan: password pengguna dan secret client DIACAK (seperti deploy/intihexa/gen-data.mjs);
// nilai di repo publik tidak boleh berlaku di host yang bisa dijangkau orang lain.
// --keep-passwords hanya untuk Keycloak lokal. Keluaran berisi rahasia: simpan di luar repo.
//
// Berkas masukan bisa diganti lewat USERS_FILE dan CLIENTS_FILE.
// Diuji dengan Keycloak 26.4 (`start-dev --import-realm`), lihat deploy/keycloak/README.md.
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : def;
};
const outDir = args.find((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--realm'));
if (!outDir) {
  console.error('pakai: node deploy/keycloak/gen-realm.mjs <dir-keluaran> [--realm stargan] [--keep-passwords]');
  process.exit(1);
}
const realm = opt('--realm', 'stargan');
const keep = flag('--keep-passwords');

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const users = JSON.parse(readFileSync(process.env.USERS_FILE || join(root, 'users.json'), 'utf8'));
const clients = JSON.parse(readFileSync(process.env.CLIENTS_FILE || join(root, 'clients.json'), 'utf8'));
const rand = (n) => randomBytes(n).toString('base64url');
const split = (v) => String(v || '').split(' ').filter(Boolean);

// --- Claim per scope: sama dengan `claims` profil stargan di index.js.
const T = 'true';
const claimCfg = (claim, { idToken = T, json = 'String' } = {}) => ({
  'claim.name': claim,
  'jsonType.label': json,
  'id.token.claim': idToken,
  'access.token.claim': T,
  'userinfo.token.claim': T,
  'introspection.token.claim': T,
});
const attr = (name, attribute, claim = attribute) => ({
  name,
  protocol: 'openid-connect',
  protocolMapper: 'oidc-usermodel-attribute-mapper',
  config: { 'user.attribute': attribute, ...claimCfg(claim) },
});
const scope = (name, mappers = [], { inToken = T, consent = 'false' } = {}) => ({
  name,
  protocol: 'openid-connect',
  attributes: { 'include.in.token.scope': inToken, 'display.on.consent.screen': consent },
  protocolMappers: mappers,
});

// Realm yang mendefinisikan `clientScopes` tidak mendapat scope bawaan Keycloak, jadi scope yang
// dipakai (basic, profile, email, offline_access, web-origins) didefinisikan ulang di sini.
const clientScopes = [
  scope('basic', [
    { name: 'sub', protocol: 'openid-connect', protocolMapper: 'oidc-sub-mapper', config: { 'access.token.claim': T, 'introspection.token.claim': T } },
    { name: 'auth_time', protocol: 'openid-connect', protocolMapper: 'oidc-usersessionmodel-note-mapper', config: { 'user.session.note': 'AUTH_TIME', ...claimCfg('auth_time', { json: 'long' }) } },
  ], { inToken: 'false' }),
  scope('web-origins', [
    { name: 'allowed web origins', protocol: 'openid-connect', protocolMapper: 'oidc-allowed-origins-mapper', config: { 'access.token.claim': T, 'introspection.token.claim': T } },
  ], { inToken: 'false' }),
  scope('profile', [
    { name: 'full name', protocol: 'openid-connect', protocolMapper: 'oidc-full-name-mapper', config: { 'id.token.claim': T, 'access.token.claim': T, 'userinfo.token.claim': T, 'introspection.token.claim': T } },
    attr('username', 'username', 'preferred_username'),
    attr('role', 'role'),
  ]),
  scope('email', [
    attr('email', 'email'),
    { name: 'email verified', protocol: 'openid-connect', protocolMapper: 'oidc-usermodel-property-mapper', config: { 'user.attribute': 'emailVerified', ...claimCfg('email_verified', { json: 'boolean' }) } },
  ]),
  scope('employee', [attr('nip', 'nip')]),
  scope('offline_access', [], { consent: 'false' }),
];

// --- API (resource server): client ber-`resource_scope`. Scope API → audience = client_id API.
const apiScopes = new Map();
for (const c of clients) {
  for (const s of split(c.resource_scope)) {
    if (apiScopes.has(s) || clientScopes.some((x) => x.name === s)) {
      throw new Error(`resource_scope ganda atau bentrok dengan scope bawaan: ${s} (${c.client_id})`);
    }
    apiScopes.set(s, c.client_id);
  }
}
for (const [s, audience] of apiScopes) {
  clientScopes.push(scope(s, [{
    name: `audience ${audience}`,
    protocol: 'openid-connect',
    protocolMapper: 'oidc-audience-mapper',
    config: { 'included.client.audience': audience, 'access.token.claim': T, 'introspection.token.claim': T, 'id.token.claim': 'false' },
  }]));
}
const knownScopes = new Set(clientScopes.map((s) => s.name));

// --- Client
const secrets = {};
const kcClients = clients.map((c) => {
  const grants = c.grant_types || ['authorization_code'];
  const isPublic = c.token_endpoint_auth_method === 'none';
  const code = grants.includes('authorization_code');
  const secret = isPublic ? undefined : keep ? c.client_secret : rand(24);
  if (!isPublic) secrets[c.client_id] = secret;
  const unknown = split(c.scope).filter((s) => s !== 'openid' && !knownScopes.has(s));
  if (unknown.length) console.warn(`  ${c.client_id}: scope tidak dikenal, dilewati: ${unknown.join(' ')}`);
  return {
    clientId: c.client_id,
    name: c.client_id,
    enabled: true,
    protocol: 'openid-connect',
    publicClient: isPublic,
    ...(secret && { clientAuthenticatorType: 'client-secret', secret }),
    standardFlowEnabled: code,
    implicitFlowEnabled: false,
    directAccessGrantsEnabled: false,
    serviceAccountsEnabled: grants.includes('client_credentials'),
    redirectUris: c.redirect_uris || [],
    webOrigins: code ? ['+'] : [],
    fullScopeAllowed: true,
    attributes: {
      'post.logout.redirect.uris': (c.post_logout_redirect_uris || []).join('##'),
      ...(isPublic && { 'pkce.code.challenge.method': 'S256' }),
      'use.refresh.tokens': String(grants.includes('refresh_token')),
      'client_credentials.use_refresh_token': 'false',
    },
    // Seperti LiloIDC, claim hanya keluar bila scope-nya diminta: hanya basic dan web-origins
    // yang default, sisanya optional.
    defaultClientScopes: ['basic', 'web-origins'],
    optionalClientScopes: split(c.scope).filter((s) => knownScopes.has(s) && !['basic', 'web-origins'].includes(s)),
  };
});

// --- Pengguna. `id` = username supaya `sub` sama dengan LiloIDC (aplikasi yang menyimpan `sub`
// tidak perlu migrasi). Keycloak membatasi id 36 karakter dan menyimpan username huruf kecil.
const STANDARD = new Set(['username', 'password', 'email', 'name', 'email_verified']);
const extraAttrs = [...new Set(users.flatMap((u) => Object.keys(u).filter((k) => !STANDARD.has(k))))];
const passwords = {};
const kcUsers = users.map((u) => {
  if (u.username.length > 36) throw new Error(`username > 36 karakter tidak bisa dijadikan id/sub: ${u.username}`);
  if (u.username !== u.username.toLowerCase()) throw new Error(`Keycloak menyimpan username huruf kecil: ${u.username}`);
  const [firstName, ...rest] = String(u.name || u.username).trim().split(/\s+/);
  const password = keep ? u.password : rand(12);
  passwords[u.username] = password;
  const attributes = {};
  for (const k of extraAttrs) if (u[k] != null) attributes[k] = [].concat(u[k]).map(String);
  return {
    id: u.username,
    username: u.username,
    email: u.email,
    emailVerified: u.email_verified ?? true,
    firstName,
    lastName: rest.join(' '),
    enabled: true,
    attributes,
    // Pengguna hasil import tidak otomatis mendapat default role; tanpa role offline_access
    // permintaan scope offline_access ditolak ("Offline tokens not allowed").
    realmRoles: [`default-roles-${realm}`],
    credentials: [{ type: 'password', value: password, temporary: false }],
  };
});

// Service account: `sub` token client_credentials = client_id, sama dengan LiloIDC.
for (const c of kcClients.filter((x) => x.serviceAccountsEnabled)) {
  if (c.clientId.length > 36) throw new Error(`client_id > 36 karakter tidak bisa dijadikan id/sub service account: ${c.clientId}`);
  if (kcUsers.some((u) => u.id === c.clientId)) throw new Error(`client_id service account sama dengan username: ${c.clientId}`);
  kcUsers.push({ id: c.clientId, username: `service-account-${c.clientId}`, enabled: true, serviceAccountClientId: c.clientId });
}

// User profile deklaratif (Keycloak 24+): atribut yang tidak dideklarasikan tidak disimpan.
const viewAdminUser = { view: ['admin', 'user'], edit: ['admin'] };
const userProfile = {
  attributes: [
    { name: 'username', displayName: '${username}', validations: { length: { min: 3, max: 255 } }, permissions: viewAdminUser, multivalued: false },
    { name: 'email', displayName: '${email}', validations: { email: {}, length: { max: 255 } }, permissions: viewAdminUser, multivalued: false },
    { name: 'firstName', displayName: '${firstName}', validations: { length: { max: 255 } }, permissions: viewAdminUser, multivalued: false },
    { name: 'lastName', displayName: '${lastName}', validations: { length: { max: 255 } }, permissions: viewAdminUser, multivalued: false },
    ...extraAttrs.map((name) => ({ name, displayName: name, permissions: viewAdminUser, multivalued: users.some((u) => Array.isArray(u[name])) })),
  ],
  groups: [],
};

const realmRep = {
  realm,
  enabled: true,
  sslRequired: 'external',
  registrationAllowed: false,
  resetPasswordAllowed: false,
  rememberMe: false,
  loginWithEmailAllowed: false,
  duplicateEmailsAllowed: false,
  accessTokenLifespan: 3600,
  ssoSessionIdleTimeout: 86400,
  ssoSessionMaxLifespan: 86400,
  clientScopes,
  defaultDefaultClientScopes: ['basic', 'web-origins'],
  defaultOptionalClientScopes: ['profile', 'email', 'offline_access'],
  components: {
    'org.keycloak.userprofile.UserProfileProvider': [{
      providerId: 'declarative-user-profile',
      subComponents: {},
      config: { 'kc.user.profile.config': [JSON.stringify(userProfile)] },
    }],
  },
  users: kcUsers,
  clients: kcClients,
};

mkdirSync(outDir, { recursive: true });
// `mode` hanya berlaku untuk berkas baru; chmod juga berkas yang sudah ada dari run sebelumnya.
const writeSecret = (file, data) => {
  writeFileSync(file, data, { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch { /* Windows */ }
};
const realmFile = join(outDir, `${realm}-realm.json`);
writeSecret(realmFile, JSON.stringify(realmRep, null, 2) + '\n');
const lines = [
  `# Keycloak realm ${realm} — kredensial (RAHASIA, jangan commit)`,
  '',
  '| Username | Password |',
  '|---|---|',
  ...Object.entries(passwords).map(([u, p]) => `| ${u} | ${p} |`),
  '',
  '| Client | Secret |',
  '|---|---|',
  ...kcClients.map((c) => `| ${c.clientId} | ${secrets[c.clientId] ?? '(publik, PKCE S256)'} |`),
  '',
];
writeSecret(join(outDir, 'CREDENTIALS.md'), lines.join('\n'));
console.log(`ditulis: ${realmFile}, ${join(outDir, 'CREDENTIALS.md')}${keep ? ' (password dari repo, hanya untuk lokal)' : ''}`);
