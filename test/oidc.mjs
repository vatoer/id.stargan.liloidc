// Klien OIDC minimal untuk uji: discovery, token endpoint, verifikasi JWT lewat JWKS, dan login
// browser (authorization code + PKCE) dengan mengisi form login. Bekerja untuk halaman login
// LiloIDC maupun Keycloak. Tanpa dependensi selain Node.js.
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';

const b64json = (s) => JSON.parse(Buffer.from(s, 'base64url').toString());
const basic = (id, secret) => ({
  authorization: 'Basic ' + Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString('base64'),
});
const form = (headers = {}) => ({ 'content-type': 'application/x-www-form-urlencoded', ...headers });

export async function connect(issuer) {
  const disc = await (await fetch(`${issuer}/.well-known/openid-configuration`)).json();
  const jwks = await (await fetch(disc.jwks_uri)).json();

  /** Payload JWT bila tanda tangannya sah terhadap JWKS issuer, selain itu null (termasuk token opaque). */
  function verifyJwt(jwt) {
    const [h, p, s] = String(jwt || '').split('.');
    if (!s) return null;
    const jwk = jwks.keys.find((k) => k.kid === b64json(h).kid);
    if (!jwk) return null;
    const good = verify('RSA-SHA256', Buffer.from(`${h}.${p}`), createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(s, 'base64url'));
    return good ? b64json(p) : null;
  }

  async function token(params, clientId, secret) {
    const body = new URLSearchParams(secret ? params : { ...params, client_id: clientId });
    const r = await fetch(disc.token_endpoint, { method: 'POST', headers: form(secret ? basic(clientId, secret) : {}), body });
    return { status: r.status, body: await r.json() };
  }

  async function introspect(tokenValue, clientId, secret) {
    const r = await fetch(disc.introspection_endpoint, { method: 'POST', headers: form(basic(clientId, secret)), body: new URLSearchParams({ token: tokenValue }) });
    return r.json();
  }

  async function userinfo(accessToken) {
    const r = await fetch(disc.userinfo_endpoint, { headers: { authorization: `Bearer ${accessToken}` } });
    return { status: r.status, body: await r.json().catch(() => null) };
  }

  /** Login sampai redirect ke `redirect`, lalu tukar kode. Mengembalikan respons token endpoint,
   * cookie sesi IdP, dan URL authorize yang dipakai. */
  async function login({ client, secret, redirect, scope, username, password, params = {} }) {
    const jar = new Map();
    const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const keep = (r) => {
      for (const c of r.headers.getSetCookie()) {
        const [kv] = c.split(';');
        const i = kv.indexOf('=');
        jar.set(kv.slice(0, i), kv.slice(i + 1));
      }
    };
    const verifier = randomBytes(32).toString('base64url');
    const query = {
      client_id: client,
      response_type: 'code',
      redirect_uri: redirect,
      scope,
      state: randomBytes(8).toString('hex'),
      ...(scope.split(' ').includes('openid') && { nonce: randomBytes(8).toString('hex') }),
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      ...params,
    };
    let url = `${disc.authorization_endpoint}?${new URLSearchParams(query)}`;
    let submit = null;
    let submitted = false;
    for (let i = 0; i < 20; i++) {
      const r = submit
        ? await fetch(submit.action, { method: 'POST', redirect: 'manual', headers: form({ cookie: cookie() }), body: new URLSearchParams(submit.fields) })
        : await fetch(url, { redirect: 'manual', headers: { cookie: cookie() } });
      submit = null;
      keep(r);
      const loc = r.headers.get('location');
      if (loc) {
        url = new URL(loc, url).toString();
        if (!url.startsWith(redirect)) continue;
        const back = new URL(url).searchParams;
        if (!back.get('code')) throw new Error(`authorize gagal: ${back.get('error')} ${back.get('error_description') ?? ''}`);
        const t = await token({ grant_type: 'authorization_code', code: back.get('code'), redirect_uri: redirect, code_verifier: verifier }, client, secret);
        return { ...t, cookie: cookie(), authorizeUrl: `${disc.authorization_endpoint}?${new URLSearchParams(query)}` };
      }
      const html = await r.text();
      const action = /<form[^>]*action="([^"]+)"/i.exec(html);
      if (!action || !/name="password"/.test(html)) throw new Error(`halaman tak terduga (HTTP ${r.status}) di ${url}: ${html.replace(/\s+/g, ' ').slice(0, 200)}`);
      if (submitted) throw new Error(`login ditolak untuk ${username}`);
      const fields = { username, password };
      for (const [tag] of html.matchAll(/<input[^>]*type="hidden"[^>]*>/gi)) {
        const n = /name="([^"]+)"/.exec(tag);
        const v = /value="([^"]*)"/.exec(tag);
        if (n) fields[n[1]] = v ? v[1].replace(/&amp;/g, '&') : '';
      }
      submit = { action: new URL(action[1].replace(/&amp;/g, '&'), url).toString(), fields };
      submitted = true;
    }
    throw new Error('terlalu banyak redirect');
  }

  return { issuer, disc, verifyJwt, token, introspect, userinfo, login };
}
