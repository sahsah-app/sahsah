# Sahsah (صحصح)

Turn your Windows PCs on, off and to sleep with Alexa — **self-hosted on your own free accounts**.

Sahsah has three small parts that you deploy yourself:

| Part | Where it runs | What it does |
| --- | --- | --- |
| `desktop/` | Each Windows PC (Rust + Tauri tray app) | Keeps an outbound WebSocket to your Worker, runs shutdown/sleep, sends Wake-on-LAN packets for other PCs |
| `cloud/` | Your Cloudflare account (Worker + SQLite Durable Object) | Household device registry, OAuth account linking for Alexa, Alexa Smart Home logic |
| `aws-lambda-proxy/` | Your AWS account (one Lambda, zero dependencies) | Alexa Smart Home skills must call a Lambda; this one just forwards to your Worker |

No inbound port, tunnel or local web server is needed. There is **no shared hosted service**: every user creates their own Worker, Alexa skill and Lambda. Everything below fits the free tiers of Cloudflare and AWS for a household, but free-tier quotas and account eligibility are set by those providers, not by this project.

> **Safety:** the app can really shut down or sleep your PC when Alexa asks. Test with care, save your work first, and keep your pairing passphrase private.

**[⬇ Download the Windows installer](https://github.com/sahsah-app/sahsah/releases/latest)** — no need to build the app yourself. You still set up your own Cloudflare, Alexa and AWS parts below.

---

## What you need

- Windows 10/11 PCs (the desktop app is Windows-only).
- [Node.js](https://nodejs.org/) 22.12 or newer (for deploying the Worker).
- A free [Cloudflare](https://dash.cloudflare.com/sign-up) account.
- A free [Amazon Developer](https://developer.amazon.com/) account, signed in with the **same Amazon account your Echo uses**.
- A free [AWS](https://aws.amazon.com/free/) account (for the tiny Lambda).
- Only if you build the app yourself: the Rust MSVC toolchain, Visual Studio C++ Build Tools with the Windows SDK, and the WebView2 Runtime (already present on current Windows).

You will create a few secret values along the way. Generate long random strings (for example with a password manager) and keep them in a password manager. **Never commit them**; `.env` and `.dev.vars` are already in `.gitignore`.

| Secret | Who makes it | Used by |
| --- | --- | --- |
| `API_SECRET` | You | Your pairing passphrase: every PC and the account-linking page use it |
| `OAUTH_CLIENT_ID`, `OAUTH_CLIENT_SECRET` | You | Alexa ↔ your Worker account linking |
| `LAMBDA_SHARED_SECRET` | You | Lambda ↔ Worker |
| `LWA_CLIENT_ID`, `LWA_CLIENT_SECRET` | Amazon (shown in your skill) | Sending Alexa events and the "Link with Amazon" button |

---

## 1. Deploy the Cloudflare Worker

From PowerShell in the repository root:

```powershell
Set-Location .\cloud
npm ci
npm run check
npm test
npx wrangler login
```

`npm test` runs the full Worker + Durable Object + Lambda test suite locally in Miniflare with fake credentials; it never contacts Amazon and never runs power commands.

Open `cloud/wrangler.toml`:

- `name` — pick a Worker name (default `sahsah`).
- `account_id` — leave commented out unless your Cloudflare login has several accounts.
- Leave `OAUTH_REDIRECT_URIS` and `ALEXA_SKILL_ID` as placeholders for now; you fill them in step 2.

Set your four self-made secrets (each command prompts for the value):

```powershell
npx wrangler secret put API_SECRET
npx wrangler secret put OAUTH_CLIENT_ID
npx wrangler secret put OAUTH_CLIENT_SECRET
npx wrangler secret put LAMBDA_SHARED_SECRET
npx wrangler deploy
```

Wrangler prints your Worker URL, e.g. `https://sahsah.<your-subdomain>.workers.dev`. Call this **`WORKER`** from now on. Open `WORKER/health` in a browser; it should return `{"ok":true,...}`.

> Rotating `API_SECRET` or `OAUTH_CLIENT_SECRET` invalidates existing Alexa tokens; you will need to relink the skill.

---

## 2. Create your Alexa Smart Home skill

1. Open the [Alexa Developer Console](https://developer.amazon.com/alexa/console/ask) → **Create Skill**.
   Name it e.g. **Sahsah**, choose the **Smart Home** model and **Provision your own** hosting. Pick your language (for example English (US)). Do **not** choose a Custom model.
2. Copy the **Skill ID** (`amzn1.ask.skill....`) into `ALEXA_SKILL_ID` in `cloud/wrangler.toml`.
3. **Permissions** → enable **Send Alexa Events**. Amazon shows an **Alexa Client Id** and **Alexa Client Secret**. Store them in your Worker:

   ```powershell
   npx wrangler secret put LWA_CLIENT_ID
   npx wrangler secret put LWA_CLIENT_SECRET
   ```

   These are Amazon-issued and are different from your own `OAUTH_CLIENT_ID/SECRET`.
4. Set `ALEXA_EVENT_URL` in `wrangler.toml` for your Alexa region (North America is the default; Europe/India and Far East URLs are listed in the file).

The skill stays in **development** mode. You do not need to publish or certify it; it works for the Amazon account that owns the developer console.

---

## 3. Deploy the AWS Lambda proxy

1. In the AWS console, switch to the region that matches your Alexa region (**US East (N. Virginia) `us-east-1`** for North America, **EU (Ireland) `eu-west-1`** for Europe/India, **US West (Oregon) `us-west-2`** for Far East).
2. **Lambda → Create function → Author from scratch**. Name it e.g. `sahsah-alexa`, runtime **Node.js 22.x or newer**, architecture x86_64, a new role with basic Lambda permissions.
3. In **Code**, open `index.mjs`, replace everything with the contents of [`aws-lambda-proxy/index.mjs`](aws-lambda-proxy/index.mjs), and click **Deploy**. Handler stays `index.handler`. No packages, layers, Function URL or API Gateway are needed. To copy the file:

   ```powershell
   Get-Content -LiteralPath .\aws-lambda-proxy\index.mjs -Raw | Set-Clipboard
   ```

4. **Configuration → General configuration**: timeout **8 seconds** (128 MB memory is enough).
5. **Configuration → Environment variables**:
   - `WORKER_URL` = your `WORKER` origin (no path; the proxy appends `/alexa`).
   - `LAMBDA_SHARED_SECRET` = the same value you stored in the Worker.
6. **Add trigger → Alexa → Alexa Smart Home**, enable skill-ID verification and paste your Skill ID.
7. Copy the function **ARN**. Back in the Alexa console, open your skill's **Smart Home** page, paste the ARN into **Default endpoint** (and your region's endpoint), and **Save**.

---

## 4. Account linking (Alexa ↔ your Worker)

In the Alexa console, open your skill → **Account Linking** and fill in (replace `WORKER` with your URL):

| Setting | Value |
| --- | --- |
| Authorization grant type | Auth Code Grant |
| Web Authorization URI | `WORKER/oauth/authorize` |
| Access Token URI | `WORKER/oauth/token` |
| Your Client ID | your `OAUTH_CLIENT_ID` |
| Your Secret | your `OAUTH_CLIENT_SECRET` |
| Client authentication scheme | HTTP Basic |
| Scope | `sahsah` |
| Default access token expiration | `3600` |

**Save.** The page now shows **Alexa Redirect URLs** (usually three). Copy them **exactly** into `OAUTH_REDIRECT_URIS` in `cloud/wrangler.toml`, comma-separated, then:

```powershell
npx wrangler deploy
```

### Enable the "Link with Amazon" button (optional, recommended)

The desktop app has a **Link with Amazon** button that enables and links the skill straight from the PC (Alexa app-to-app linking), and lets a new PC join your household without typing the passphrase.

1. On the same **Account Linking** page, turn on **Allow users to link their account to your skill from within your application or website**.
2. Under **Your Redirect URLs**, add exactly: `WORKER/link/callback`
3. **Save**, make sure `ALEXA_SKILL_ID`, `LWA_CLIENT_ID` and `LWA_CLIENT_SECRET` are set (step 2), and redeploy with `npx wrangler deploy`.

The first time, press the button on a PC that already has your `API_SECRET` saved; that links your Amazon account as the household owner. Afterwards, a new PC can press the button, sign in with the **same** Amazon account, confirm, and receive the passphrase automatically. Other Amazon accounts are refused.

### Link without the button

In the Alexa mobile app: **More → Skills & Games → Your Skills → Dev → Sahsah → Enable to Use**. On the Sahsah page that opens, enter your `API_SECRET`. Amazon then sends an `AcceptGrant`, and the Worker stores the Alexa event tokens in the Durable Object.

---

## 5. Install the Windows app

**Easiest:** download the setup `.exe` (or `.msi`) from the [latest release](https://github.com/sahsah-app/sahsah/releases/latest) and run it. The installers are built by GitHub Actions from this repository ([workflow](.github/workflows/release.yml)) and are **not code-signed**, so Windows SmartScreen may warn (**More info → Run anyway**). `SHA256SUMS.txt` in the release lists their checksums.

**Or build it yourself:**

```powershell
Set-Location .\desktop
cargo check
cargo test
cargo install tauri-cli --version '^2' --locked
cargo tauri build
```

Installers land in `desktop/target/release/bundle/nsis/` (`.exe`) and `desktop/target/release/bundle/msi/` (`.msi`). Packaging may download the official NSIS/WiX tools on first build; WiX needs the Windows optional **VBSCRIPT** feature. Installers are unsigned, so Windows SmartScreen may warn.

There is **no built-in server address**: the app asks for your own Worker URL. (If you build for your family, you can set `DEFAULT_WORKER` in `desktop/src/link.rs`.)

On each PC:

1. **Settings** → enter your `WORKER` URL and `API_SECRET` → **Save** → **Test connection**. (Or, once the first PC is linked, enter only the Worker URL and press **Link with Amazon**.)
2. **Add device** → **Auto-Detect This PC** → choose the name Alexa should use → mark **This PC**. Check the MAC address if you use VPNs or several network adapters.
3. Optionally enable the **Sleep** endpoint, start with Windows, and close-to-tray.

Then say **"Alexa, discover devices"**. A PC named `PC` appears as `PC` plus (optionally) a `PC Sleep` switch. Examples: "Alexa, turn off PC", "Alexa, turn on PC Sleep", "Alexa, turn on PC". Rediscover after renaming; remove deleted devices manually in the Alexa app.

Configuration is stored at `%APPDATA%\Sahsah\config.json`. Exported backups contain the pairing passphrase in plain JSON — treat them as a password.

---

## Wake-on-LAN notes

- Waking a PC that is off needs firmware/NIC support, AC power and **Wake on Magic Packet** enabled. Ethernet is far more reliable than Wi-Fi. Disable Windows Fast Startup if wake from shutdown fails.
- Alexa can wake a PC directly through `WakeOnLANController` only in some locales (Amazon lists `de-DE`, `en-AU`, `en-IN`, `en-US`, `es-ES`, `it-IT`, `ja-JP`) and only from an Echo on the same LAN. Otherwise another Sahsah PC that is online on the same LAN sends the magic packet.
- A "done" from Alexa means the command or packet was sent, not proof the hardware changed state. Shutdown does not force-close apps, so Windows may block it for unsaved work.

## How it works

- The agent connects to `WORKER/ws` with `Authorization: Bearer API_SECRET`. The Durable Object keeps the household registry (up to 32 PCs) and relays commands; only the addressed PC can acknowledge a command. Heartbeats use Durable Object hibernation to stay within free quotas.
- The Worker is a minimal OAuth 2.0 provider for Alexa account linking (single-use 5-minute codes, 1-hour access tokens, 1-year refresh tokens, exact redirect allowlist).
- Power commands are never queued while a PC is offline.
- This is a trusted, single-household design for one Alexa account and region — not a multi-tenant service.

References: [Alexa WakeOnLANController](https://developer.amazon.com/en-US/docs/alexa/device-apis/alexa-wakeonlancontroller.html), [Send Alexa events](https://developer.amazon.com/en-US/docs/alexa/smarthome/authenticate-a-customer-permissions.html), [App-to-app account linking](https://developer.amazon.com/en-US/docs/alexa/account-linking/app-to-app-account-linking-starting-from-your-app.html), [Smart Home multi-region setup](https://developer.amazon.com/en-US/docs/alexa/smarthome/develop-smart-home-skills-in-multiple-languages.html), [Cloudflare WebSocket hibernation](https://developers.cloudflare.com/durable-objects/best-practices/websockets/), [Tauri Windows installers](https://v2.tauri.app/distribute/windows-installer/).

## License

Copyright (C) 2026 The Sahsah contributors

Sahsah is free software: you can redistribute it and/or modify it under the terms of the **GNU Affero General Public License, version 3** ([AGPL-3.0-only](LICENSE)).

In plain words: you may use, study, share and modify Sahsah for free. If you distribute a modified version, **or run a modified version as a service for other people** (for example a hosted Worker), you must publish your complete source code under the same license. Nobody can turn Sahsah into a closed or locked-down product. It comes with no warranty.
