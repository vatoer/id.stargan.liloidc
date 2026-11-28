# Keycloak dari data LiloIDC (profil stargan)

> **Untuk**: pengelola staging (`*.intihexa`) dan pengembang aplikasi yang memakai SSO/M2M ·
> **Kelas**: panduan · **Terakhir diverifikasi**: 2026-11-28, Keycloak 26.4.7

LiloIDC untuk lokal dan CI, Keycloak untuk staging. `gen-realm.mjs` mengubah `users.json` dan
`clients.json` profil stargan menjadi berkas import realm Keycloak, sehingga aplikasi cukup
mengganti issuer (dan secret) tanpa mengubah kode.

**Bukan untuk profil `kemluid`.** Aplikasi yang di produksi memakai KemluID (OpenIddict) tetap
diuji dengan `liloidc.intihexa.id` ([`deploy/intihexa`](../intihexa/README.md)): Keycloak tidak
meniru endpoint `/connect/*`, token opaque + introspeksi, atau klaim yang hanya ada di userinfo.

## Membuat realm

```bash
# staging: password dan secret DIACAK, keluaran di luar repo
node deploy/keycloak/gen-realm.mjs ~/.keycloak-staging --realm stargan

# Keycloak lokal: pakai password/secret dari repo
node deploy/keycloak/gen-realm.mjs ./tmp-kc --keep-passwords
```

Hasil: `<realm>-realm.json` dan `CREDENTIALS.md` (mode 600). Jangan commit keduanya. Redirect URI
diambil apa adanya dari `clients.json` (localhost); tambahkan URL staging di `clients.json`
sebelum generate, atau di admin console sesudahnya.

Coba lokal:

```bash
docker run --rm -p 8089:8080 -e KC_BOOTSTRAP_ADMIN_USERNAME=admin -e KC_BOOTSTRAP_ADMIN_PASSWORD=admin \
  -v "$PWD/tmp-kc:/opt/keycloak/data/import:ro" quay.io/keycloak/keycloak:26.4 start-dev --import-realm
# issuer: http://localhost:8089/realms/stargan
```

## Staging

[`docker-compose.yml`](docker-compose.yml): Keycloak mode produksi + Postgres, pola yang sama
dengan `liloidc.intihexa.id`: tanpa port host, edge-caddy menjangkau lewat jaringan docker `edge`
(alias `keycloak:8080`). Butuh sekitar 1,3 GB RAM (Keycloak 1 GB + Postgres 256 MB), jauh di atas
LiloIDC (256 MB); periksa kapasitas VPS dulu. Di server:

```
~/keycloak/
├── docker-compose.yml
├── .env                       KC_HOSTNAME=https://sso.<domain>, KC_DB_PASSWORD, KC_BOOTSTRAP_ADMIN_PASSWORD (600)
└── import/stargan-realm.json  hasil gen-realm.mjs (600)
```

```bash
docker compose -p keycloak up -d
```

Caddy: salin [`keycloak.caddy`](keycloak.caddy) ke `~/edge/sites-enabled/`, sesuaikan nama host
dengan `KC_HOSTNAME`, lalu validate dan reload edge-caddy. Setelah login pertama ke admin console,
ganti akun admin bootstrap dengan akun admin permanen.

`--import-realm` hanya mengimpor realm yang belum ada ("already exists. Import skipped" di log).
Perubahan berikutnya lewat admin console, atau hapus realm lalu restart untuk import ulang
(semua sesi dan perubahan manual hilang).

## Pemetaan

| LiloIDC | Keycloak |
|---|---|
| `username` | `username` dan **`id`** → `sub` sama dengan LiloIDC (`alice`, bukan UUID) |
| `name` | `firstName` = kata pertama, `lastName` = sisanya; klaim `name` dari full-name mapper |
| `email` | `email`, `emailVerified` = `email_verified` (bawaan `true`) |
| atribut lain (`role`, `nip`, …) | atribut user, dideklarasikan di user profile |
| scope `profile` | `name`, `preferred_username`, `role` |
| scope `email` | `email`, `email_verified` |
| scope `employee` | `nip` |
| `token_endpoint_auth_method: none` | client publik, PKCE S256 wajib |
| `grant_types` | `authorization_code` → standard flow; `client_credentials` → service account (`sub` = client_id); `refresh_token` → `use.refresh.tokens` |
| `post_logout_redirect_uris` | atribut `post.logout.redirect.uris` |
| `resource_scope` (API) | client scope per scope API dengan audience mapper → `aud` = client_id API |
| `scope` client | scope optional client: klaim hanya keluar bila scope-nya diminta, seperti LiloIDC |

Batasan: username harus huruf kecil dan maksimal 36 karakter (dipakai sebagai `id`); generator
berhenti dengan pesan bila tidak terpenuhi. `sub` = username hanya berlaku untuk pengguna dan
service account hasil import; yang dibuat belakangan lewat admin console mendapat `sub` UUID.

## Kontrak yang aman untuk kedua IdP

Hal-hal berikut berbeda antara LiloIDC dan Keycloak. Aplikasi yang mengikuti kolom "Lakukan"
berjalan di keduanya.

| Topik | LiloIDC | Keycloak | Lakukan |
|---|---|---|---|
| Endpoint | `/auth`, `/token`, `/me` | `/realms/<r>/protocol/openid-connect/*` | baca dari discovery |
| Access token login (scope memuat `openid`) | opaque, hanya untuk `/me` | JWT; `aud` memuat API yang scope-nya diminta | jangan mem-parse access token login; untuk API pakai token API |
| Token untuk API (user) | refresh dengan `scope=api:x` (butuh refresh token, lihat baris terakhir), atau login tanpa `openid` | sama (atau token login langsung) | minta `api:x` saat login, lalu refresh dengan `scope=api:x` |
| Isi token API | `sub`, `aud`, `scope`, `client_id` | `sub`, `aud`, `scope`, `azp` | jangan mengandalkan `role`/`nip` di token API (tidak ada di keduanya); ambil dari userinfo atau data aplikasi |
| Token M2M | JWT, `typ: at+jwt`, ada `client_id` | JWT, `typ: JWT`, ada `azp`, tanpa `client_id` | verifikasi `iss`, `aud`, `exp`, tanda tangan lewat JWKS; identitas pemanggil dari `sub`; jangan wajibkan `typ` tertentu |
| `scope` di token | persis scope API | bisa memuat scope lain | cek scope yang dibutuhkan ada di dalamnya, bukan sama persis |
| `client_credentials` tanpa `scope` | token opaque tanpa `aud` API | JWT tanpa `aud` API | selalu kirim `scope=<scope API>` |
| Introspeksi JWT | ditolak (`unsupported_token_type`) | didukung | verifikasi lokal lewat JWKS |
| Scope API yang tidak diizinkan untuk client | permintaan ditolak (`invalid_target`) | scope dibuang diam-diam, token tetap terbit | minta hanya scope yang tercantum di `scope` client; cek `scope` di token |
| Introspeksi token opaque | hanya client pemilik token atau yang ada di `aud` | client confidential mana pun di realm | introspeksi dari client API sendiri |
| Refresh token | hanya dengan `offline_access` **dan** `prompt=consent` | setiap code flow, bila client punya grant `refresh_token` | minta `offline_access` + `prompt=consent` bila butuh refresh token |

## Uji

`test/run.mjs` menjalankan skenario stargan yang sama terhadap Keycloak. Realm uji harus dibuat
dari clients uji (clients.json + `spa-test`) dengan password repo:

```bash
node test/run.mjs --emit-clients ./tmp-kc-clients.json
CLIENTS_FILE=./tmp-kc-clients.json node deploy/keycloak/gen-realm.mjs ./tmp-kc --keep-passwords
docker run --rm -d --name kc-test -p 8089:8080 -e KC_BOOTSTRAP_ADMIN_USERNAME=admin -e KC_BOOTSTRAP_ADMIN_PASSWORD=admin   -v "$PWD/tmp-kc:/opt/keycloak/data/import:ro" quay.io/keycloak/keycloak:26.4 start-dev --import-realm
node test/run.mjs --issuer http://localhost:8089/realms/stargan
docker stop kc-test
```

Pemeriksaan khusus LiloIDC (scope di luar izin ditolak, login biasa mendapat token opaque)
dilewati pada `--issuer`.

## Hasil uji 2026-11-28

Skenario yang sama dijalankan terhadap LiloIDC (stargan) dan Keycloak 26.4.7 (`start-dev`, dan
`docker-compose.yml` ini dengan Postgres di jaringan `edge` uji). Skenario 1–7 kini ada di
[`test/run.mjs`](../../test/run.mjs); lihat § Uji.

| # | Skenario | LiloIDC | Keycloak |
|---|---|---|---|
| 1 | `demo-worker` `client_credentials scope=api:demo` | JWT RS256 valid lewat JWKS, `aud: demo-api`, `sub: demo-worker` | sama (`azp` alih-alih `client_id`) |
| 2 | secret salah | 401 | 401 |
| 3 | scope di luar izin client (`api:demo.write`) | `invalid_scope` | — |
| 4 | login `web` (alice), scope `openid email profile employee` | id_token dan userinfo: `sub alice`, `name`, `preferred_username`, `role`, `nip`, `email` | klaim identik |
| 5 | client publik `mobile` + PKCE, redirect skema kustom | — | userinfo `sub bob`, `nip` |
| 6 | login dengan `api:demo` + `offline_access`, refresh `scope=api:demo` | JWT `aud: demo-api`, `sub: alice` | sama |
| 7 | pengguna dengan nama satu kata | — | `name` utuh, tanpa layar update profile |
| 8 | restart Keycloak (Postgres) | — | import dilewati, token tetap terbit |
