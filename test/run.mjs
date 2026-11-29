// Uji integrasi OIDC: login, klaim, M2M, dan token API.
//
//   npm test                              menjalankan LiloIDC (stargan dan kemluid) sendiri, lalu menguji
//   node test/run.mjs --issuer <url>      skenario stargan terhadap IdP lain (mis. Keycloak hasil
//                                         deploy/keycloak/gen-realm.mjs --keep-passwords)
//   node test/run.mjs --emit-clients <f>  menulis clients uji (clients.json + spa-test) untuk gen-realm
//
// Skenario stargan memakai clients.json ditambah client uji `spa-test`; realm Keycloak untuk uji
// harus dibuat dari berkas yang sama (lihat deploy/keycloak/README.md § Uji).
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { connect } from './oidc.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

const SPA = {
  client_id: 'spa-test',
  client_secret: 'secret',
  redirect_uris: ['http://localhost:5555/cb'],
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  scope: 'openid profile employee offline_access api:demo',
};
const testClients = () => [...JSON.parse(readFileSync(join(root, 'clients.json'), 'utf8')), SPA];

// --- pelaporan
let failed = 0;
let section = '';
const check = (name, cond, detail = '') => {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${name}${!cond && detail ? `  → ${detail}` : ''}`);
  if (!cond) failed++;
};
const show = (v) => JSON.stringify(v)?.slice(0, 240);
async function scenario(name, fn) {
  console.log(`\n${section} · ${name}`);
  try {
    await fn();
  } catch (e) {
    check('tanpa error', false, e.message);
  }
}
const hasScope = (p, s) => String(p?.scope).split(' ').includes(s);
const hasAud = (p, a) => [].concat(p?.aud ?? []).includes(a);

// --- skenario
async function stargan(issuer, { liloidc }) {
  section = `stargan (${issuer})`;
  const op = await connect(issuer);
  const SPA_LOGIN = { client: SPA.client_id, secret: SPA.client_secret, redirect: SPA.redirect_uris[0], username: 'alice', password: 'alice' };

  await scenario('M2M client_credentials (demo-worker → demo-api)', async () => {
    const t = await op.token({ grant_type: 'client_credentials', scope: 'api:demo' }, 'demo-worker', 'secret');
    check('HTTP 200', t.status === 200, show(t.body));
    const p = op.verifyJwt(t.body.access_token);
    check('access token JWT, tanda tangan sah lewat JWKS', !!p);
    check('iss = issuer', p?.iss === issuer, p?.iss);
    check('aud memuat demo-api', hasAud(p, 'demo-api'), show(p?.aud));
    check('scope memuat api:demo', hasScope(p, 'api:demo'), p?.scope);
    check('sub = demo-worker', p?.sub === 'demo-worker', p?.sub);
    check('exp di masa depan', p?.exp > Date.now() / 1000);
    const bad = await op.token({ grant_type: 'client_credentials', scope: 'api:demo' }, 'demo-worker', 'salah');
    check('secret salah → 401', bad.status === 401, bad.status);
    if (liloidc) {
      // Keycloak membuang scope yang tidak diizinkan alih-alih menolak permintaan.
      const deny = await op.token({ grant_type: 'client_credentials', scope: 'api:demo.write' }, 'demo-worker', 'secret');
      check('scope di luar izin client → invalid_scope', deny.body.error === 'invalid_scope', show(deny.body));
    }
  });

  await scenario('login web (alice): klaim id_token dan userinfo', async () => {
    const t = await op.login({ client: 'web', secret: 'secret', redirect: 'http://localhost:3090/auth/oidc/callback', scope: 'openid email profile employee', username: 'alice', password: 'alice' });
    check('tukar kode HTTP 200', t.status === 200, show(t.body));
    const idt = op.verifyJwt(t.body.id_token);
    check('id_token sah, aud = web', hasAud(idt, 'web'), show(idt?.aud));
    const ui = await op.userinfo(t.body.access_token);
    check('userinfo HTTP 200', ui.status === 200, show(ui.body));
    const expect = { sub: 'alice', name: 'Alice Example', preferred_username: 'alice', role: 'employee', nip: '198001010000000001', email: 'alice@stargan.id', email_verified: true };
    for (const [k, v] of Object.entries(expect)) {
      check(`userinfo ${k}`, ui.body?.[k] === v, show(ui.body?.[k]));
      check(`id_token ${k}`, idt?.[k] === v, show(idt?.[k]));
    }
  });

  await scenario('scope menentukan klaim: tanpa employee tidak ada nip', async () => {
    const t = await op.login({ client: 'web', secret: 'secret', redirect: 'http://localhost:3090/auth/oidc/callback', scope: 'openid profile', username: 'bob', password: 'bob' });
    const ui = await op.userinfo(t.body.access_token);
    check('sub = bob', ui.body?.sub === 'bob', show(ui.body));
    check('nip tidak ada', ui.body?.nip === undefined, show(ui.body));
    check('email tidak ada', ui.body?.email === undefined, show(ui.body));
  });

  await scenario('client publik mobile + PKCE (redirect skema kustom)', async () => {
    const t = await op.login({ client: 'mobile', redirect: 'id.stargan.presensi://auth/oidc/callback', scope: 'openid profile employee', username: 'bob', password: 'bob' });
    check('tukar kode tanpa secret HTTP 200', t.status === 200, show(t.body));
    const ui = await op.userinfo(t.body.access_token);
    check('userinfo nip bob', ui.body?.nip === '198001010000000002', show(ui.body));
  });

  await scenario('token API atas nama user: login lalu refresh scope=api:demo', async () => {
    const t = await op.login({ ...SPA_LOGIN, scope: 'openid profile employee offline_access api:demo', params: { prompt: 'consent' } });
    check('tukar kode HTTP 200', t.status === 200, show(t.body));
    check('userinfo tetap bisa dengan access token login', (await op.userinfo(t.body.access_token)).status === 200);
    check('refresh token terbit', !!t.body.refresh_token, show(Object.keys(t.body)));
    const r = await op.token({ grant_type: 'refresh_token', refresh_token: t.body.refresh_token, scope: 'api:demo' }, SPA.client_id, SPA.client_secret);
    const p = op.verifyJwt(r.body.access_token);
    check('access token API JWT sah', !!p, show(r.body));
    check('aud memuat demo-api', hasAud(p, 'demo-api'), show(p?.aud));
    check('sub = alice', p?.sub === 'alice', p?.sub);
    check('scope memuat api:demo', hasScope(p, 'api:demo'), p?.scope);
  });

  await scenario('token API atas nama user: login tanpa openid', async () => {
    const t = await op.login({ ...SPA_LOGIN, scope: 'api:demo' });
    const p = op.verifyJwt(t.body.access_token);
    check('access token hasil tukar kode langsung JWT', !!p, show(t.body));
    check('aud memuat demo-api', hasAud(p, 'demo-api'), show(p?.aud));
    check('sub = alice', p?.sub === 'alice', p?.sub);
  });

  if (liloidc) {
    await scenario('login OIDC biasa tetap mendapat access token opaque', async () => {
      const t = await op.login({ client: 'palugada', secret: 'secret', redirect: 'http://localhost:3000/api/auth/callback/oidc', scope: 'openid email profile employee', username: 'alice', password: 'alice' });
      check('access token bukan JWT', !op.verifyJwt(t.body.access_token) && !String(t.body.access_token).includes('.'), String(t.body.access_token).slice(0, 40));
    });
  }
}

async function kemluid(issuer) {
  section = `kemluid (${issuer})`;
  const op = await connect(issuer);
  await scenario('M2M sumber-contoh → introspeksi sapp-api', async () => {
    const t = await op.token({ grant_type: 'client_credentials', scope: 'api:sapp.integrations' }, 'sumber-contoh', 'sumber-contoh-secret-lokal');
    check('HTTP 200', t.status === 200, show(t.body));
    const j = await op.introspect(t.body.access_token, 'sapp-api', 'sapp-api-secret-lokal');
    check('aktif', j.active === true, show(j));
    check('aud = sapp-api', hasAud(j, 'sapp-api'), show(j.aud));
    check('scope api:sapp.integrations', hasScope(j, 'api:sapp.integrations'), j.scope);
    const bad = await op.token({ grant_type: 'client_credentials', scope: 'api:sapp.integrations' }, 'sumber-contoh', 'salah');
    check('secret salah → 401', bad.status === 401, bad.status);
  });
  await scenario('force logout manual GET /logout', async () => {
    const t = await op.login({ client: 'sapp', redirect: 'http://127.0.0.1:8765/callback', scope: 'openid profile offline_access', username: 'hendra.wijaya', password: 'hendra.wijaya' });
    check('login dapat refresh token', !!t.body.refresh_token, show(t.body));
    check('tanpa end_session_endpoint di discovery', !op.disc.end_session_endpoint, op.disc.end_session_endpoint);
    const silent = async () => new URL((await fetch(`${t.authorizeUrl}&prompt=none`, { redirect: 'manual', headers: { cookie: t.cookie } })).headers.get('location'), issuer).searchParams;
    const pre = await silent();
    // Client native selalu butuh interaksi; yang membedakan: ada sesi → interaction_required, tanpa sesi → login_required.
    check('sebelum logout: sesi ada (bukan login_required)', pre.get('error') === 'interaction_required', pre.toString());
    const r = await fetch(`${issuer}/logout`, { headers: { cookie: t.cookie } });
    check('/logout HTTP 200', r.status === 200, r.status);
    check('sesudah logout: prompt=none → login_required', (await silent()).get('error') === 'login_required');
    const rt = await op.token({ grant_type: 'refresh_token', refresh_token: t.body.refresh_token }, 'sapp');
    check('refresh token dicabut', rt.status === 400 && rt.body.error === 'invalid_grant', show(rt.body));
    const anon = await fetch(`${issuer}/logout`);
    check('/logout tanpa sesi tetap 200', anon.status === 200, anon.status);
  });
}

// --- menjalankan LiloIDC
const freePort = () => new Promise((res) => {
  const s = createServer().listen(0, () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});

async function startLiloidc(env) {
  const port = await freePort();
  const child = spawn(process.execPath, ['index.js'], { cwd: root, env: { ...process.env, NODE_ENV: '', JWKS_FILE: '', ...env, PORT: String(port), ISSUER: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  const issuer = `http://localhost:${port}`;
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`LiloIDC berhenti:\n${log}`);
    try {
      if ((await fetch(`${issuer}/.well-known/openid-configuration`)).ok) return { issuer, stop: () => child.kill() };
    } catch { /* belum siap */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill();
  throw new Error(`LiloIDC tidak siap:\n${log}`);
}

const emit = opt('--emit-clients');
const external = opt('--issuer');
for (const name of ['--emit-clients', '--issuer']) {
  if (args.includes(name) && (!opt(name) || opt(name).startsWith('--'))) {
    console.error(`${name} butuh nilai`);
    process.exit(1);
  }
}
if (emit) {
  writeFileSync(emit, JSON.stringify(testClients(), null, 2) + '\n');
  console.log(`clients uji ditulis ke ${emit}`);
  process.exit(0);
} else if (external) {
  await stargan(external.replace(/\/$/, ''), { liloidc: false });
} else {
  const dir = mkdtempSync(join(tmpdir(), 'liloidc-test-'));
  const clientsFile = join(dir, 'clients.json');
  writeFileSync(clientsFile, JSON.stringify(testClients()));
  const servers = [];
  try {
    const s = await startLiloidc({ LILO_PROFILE: 'stargan', CLIENTS_FILE: clientsFile, USERS_FILE: '' });
    servers.push(s);
    await stargan(s.issuer, { liloidc: true });
    const k = await startLiloidc({ LILO_PROFILE: 'kemluid', CLIENTS_FILE: join(root, 'profiles', 'kemluid', 'clients.example.json'), USERS_FILE: '' });
    servers.push(k);
    await kemluid(k.issuer);
  } finally {
    servers.forEach((s) => s.stop());
    rmSync(dir, { recursive: true, force: true });
  }
}
console.log(failed ? `\n${failed} pemeriksaan GAGAL` : '\nsemua pemeriksaan lolos');
process.exit(failed ? 1 : 0);
