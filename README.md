# LiloIDC

OIDC Identity Provider superlite untuk development dan testing: "Mailpit"-nya IdP OIDC. Pengguna
dan client ditulis di berkas JSON, sesi in-memory, satu halaman login. Dibangun di atas
[`oidc-provider`](https://github.com/panva/node-oidc-provider) (certified OpenID Connect).

> **Bukan untuk produksi.** Password tersimpan polos, kunci tanda tangan bawaan adalah kunci dev
> publik milik `oidc-provider` (isi `JWKS_FILE` di luar localhost), dan restart = semua sesi dan
> token hilang. Untuk staging yang butuh IdP sungguhan, lihat [Keycloak](deploy/keycloak/README.md).

## Mulai cepat

Butuh Node.js ≥ 24.

```bash
npm ci
npm start                       # http://localhost:9876
```

Discovery: `http://localhost:9876/.well-known/openid-configuration`. Coba login dengan `alice` /
`alice`.

Docker:

```bash
docker compose up -d liloidc                                    # profil bawaan, port 9876
docker compose --profile kemluid up -d liloidc-kemluid          # profil kemluid, port 9877
```

## Konfigurasi

| Env | Bawaan | Isi |
|---|---|---|
| `PORT` | `9876` | port HTTP |
| `ISSUER` | `http://localhost:<PORT>` | URL issuer (yang dilihat client) |
| `LILO_PROFILE` | `stargan` | perilaku IdP: `stargan` atau `kemluid` (lihat di bawah) |
| `USERS_FILE` | `users.json` milik profil | berkas pengguna |
| `CLIENTS_FILE` | `clients.json` milik profil (kemluid: jatuh ke `clients.example.json` bila belum ada) | berkas client |
| `NODE_ENV` | — | `production` = percaya header `X-Forwarded-*` dari reverse proxy |
| `JWKS_FILE` | — | berkas kunci tanda tangan (dibuat sekali bila belum ada, mode 600). **Wajib** di deployment yang bisa dijangkau orang lain: tanpanya oidc-provider memakai DEV_KEYSTORE yang terbit di paket npm, sehingga id_token bisa dipalsukan |
| `COOKIE_KEYS` | kunci dev di repo | kunci tanda tangan cookie, dipisah koma. Wajib di deployment non-lokal |

`users.json` dan `clients.json` dibaca ulang pada setiap request, jadi perubahan berlaku tanpa
restart.

### `users.json`

```json
[{ "username": "alice", "password": "alice", "email": "alice@stargan.id", "name": "Alice Example", "role": "employee", "nip": "198001010000000001" }]
```

### `clients.json`

```json
[{
  "client_id": "web",
  "client_secret": "secret",
  "redirect_uris": ["http://localhost:3090/auth/oidc/callback"],
  "post_logout_redirect_uris": ["http://localhost:3090"],
  "grant_types": ["authorization_code", "refresh_token"],
  "response_types": ["code"],
  "scope": "openid email profile employee offline_access"
}]
```

Client publik (mobile/SPA): `"application_type": "native"` dan
`"token_endpoint_auth_method": "none"`, lalu pakai PKCE.

## Force logout manual

Buka `<ISSUER>/logout` di browser (semua profil, mis. `https://liloidc.intihexa.id/logout`).
Sesi IdP di browser itu dihapus dan semua grant yang terikat sesinya dicabut, termasuk refresh
token `offline_access`. Tidak perlu `id_token_hint` dan tidak ada konfirmasi. Endpoint ini tidak
diiklankan di discovery, jadi profil `kemluid` tetap tanpa `end_session_endpoint` seperti KemluID.

## Profil

### `stargan` (bawaan)

| Endpoint | Path |
|---|---|
| authorization | `/auth` |
| token | `/token` |
| userinfo | `/me` |
| logout | `/session/end` |
| jwks | `/jwks` |

| Scope | Klaim |
|---|---|
| `openid` | `sub` |
| `email` | `email`, `email_verified` |
| `profile` | `name`, `preferred_username`, `role` |
| `employee` | `nip` |

PKCE opsional. Klaim scope ikut di id_token.

#### API dan M2M

Client dengan `resource_scope` adalah API (resource server); audience token = `client_id`-nya.
Client lain yang `scope`-nya memuat scope API bisa meminta access token **JWT RS256** untuk API
itu, yang diverifikasi API sendiri lewat `/jwks`:

| Cara | Permintaan |
|---|---|
| M2M | `grant_type=client_credentials&scope=api:demo` |
| atas nama user | login dengan `api:demo offline_access` di scope dan `prompt=consent` (syarat refresh token), lalu `grant_type=refresh_token&scope=api:demo` |
| atas nama user, tanpa id_token | login dengan scope API saja (tanpa `openid`): access token hasil tukar kode langsung JWT |

Login biasa (scope memuat `openid`) tetap mendapat access token opaque untuk `/me`, jadi client
tanpa `resource_scope` tidak berubah. Contoh di `clients.json`: API `demo-api`
(`api:demo api:demo.write`) dan client M2M `demo-worker`:

```bash
curl -u demo-worker:secret -d grant_type=client_credentials -d scope=api:demo localhost:9876/token
```

Menambah `resource_scope` baru butuh restart. Token JWT tidak bisa diintrospeksi (tolakan
`oidc-provider`); verifikasi lokal lewat JWKS. Perbedaan dengan Keycloak dan kontrak yang aman
untuk keduanya: [`deploy/keycloak/README.md`](deploy/keycloak/README.md#kontrak-yang-aman-untuk-kedua-idp).

### `kemluid`

Meniru KemluID (OpenIddict) untuk uji lokal tte-web dan modul TTE SuperApp: endpoint `/connect/*`,
PKCE S256 wajib, klaim `nip`/`roles`/`uuid`/`jabatan` hanya lewat userinfo, tanpa logout RP,
client publik SuperApp, dan scope resource `api:<modul>` yang menghasilkan token ber-audience
backend modul yang bisa diintrospeksi. Data dan dokumentasinya ada di
[`profiles/kemluid/`](profiles/kemluid/README.md).

```bash
LILO_PROFILE=kemluid PORT=9877 npm start
```

## Uji

```bash
npm test
```

Menjalankan LiloIDC (profil stargan dan kemluid) di port acak, lalu menguji login dan klaim,
client publik + PKCE, M2M, token API JWT, dan introspeksi kemluid. Tanpa dependensi tambahan.
Skenario yang sama bisa dijalankan terhadap Keycloak: lihat
[`deploy/keycloak/README.md`](deploy/keycloak/README.md#uji).

## Struktur

```
index.js              server, adapter, login/logout UI
profiles/kemluid.js   perilaku profil kemluid
profiles/kemluid/     users.json, clients.example.json (salin ke clients.json, tidak dilacak git), README.md
deploy/intihexa/      deployment profil kemluid di liloidc.intihexa.id
deploy/keycloak/      gen-realm.mjs (realm Keycloak dari data stargan), docker-compose staging
test/                 uji integrasi OIDC (npm test)
users.json            pengguna profil bawaan
clients.json          client profil bawaan
```

## Deploy

Staging dengan Keycloak (realm dibuat dari `users.json`/`clients.json` profil stargan):
[`deploy/keycloak/README.md`](deploy/keycloak/README.md).

Profil `kemluid` untuk staging SuperApp/tte-web berjalan di `liloidc.intihexa.id`: lihat
[`deploy/intihexa/README.md`](deploy/intihexa/README.md).

Deploy otomatis ke `demoid.stargan.id` (GitHub Actions → rsync → PM2, profil bawaan)
**dinonaktifkan sejak 2026-11-28**: push ke `main` tidak lagi men-deploy. Workflow-nya masih ada
di repo dan bisa diaktifkan lagi dengan `gh workflow enable "Deploy LiloIDC"` setelah secret
`VPS_HOST`, `VPS_USER`, dan `VPS_SSH_KEY` diisi. Rinciannya di [`DEPLOY.md`](DEPLOY.md); pemulihan PM2 setelah reboot di
[`pm2-recovery.md`](pm2-recovery.md). Latar belakang rancangan: [`ideation.md`](ideation.md).
