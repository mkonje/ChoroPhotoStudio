# ChoroPhotoStudio

A sleek, dark-mode **bulk AI image generation studio** for **Cloudflare Workers AI** (`@cf/black-forest-labs/flux-1-schnell`, SDXL, and custom models). Ready to deploy directly to **Cloudflare Workers (`*.workers.dev`)** with **zero custom domain required**, while exposing clean REST, OpenAPI 3.1, and MCP connector endpoints for external AI tools like **Claude**, **Antigravity**, and **OpenCode**.

---

## Repository Structure

```text
ChoroPhotoStudio/
├── public/
│   ├── index.html        # Dark-mode Studio UI, Settings Modal, Gallery, Integrations tab
│   └── app.js            # Queue manager, 429 exponential backoff, JSZip export, URL/postMessage API
├── src/
│   └── index.js          # Cloudflare Worker (serves ./public via ASSETS + /api/health, /api/generate, /api/cf-proxy, /api/openapi.json)
├── wrangler.toml         # Cloudflare Workers configuration (workers_dev = true, no custom domain needed)
├── server.js             # Optional local Node.js bridge & stdio MCP server (port 3030)
├── package.json          # Scripts for local dev, Wrangler deploy, Node server, and MCP
└── .dev.vars.example     # Example template for optional local Wrangler secrets
```

---

## Features

- **Persistent Browser Settings (`localStorage`):**
  - **Cloudflare Account ID** & **Cloudflare API Token** (with Show/Hide toggles; never hardcoded on the server)
  - **Model Selector:** `@cf/black-forest-labs/flux-1-schnell` (default), SDXL Base 1.0, SDXL Lightning, DreamShaper 8 LCM, or Custom Model ID
  - **Global System Prompt / Style Guide:** Multiline style rule with `Prefix` / `Suffix` selector and per-batch toggle
  - **Rate-Limit Pacing:** Configurable delay slider (default `3s`) + automatic `429` exponential backoff
- **Bulk Image Generation Workspace:**
  - Line-by-line prompt editor with live counter, `.txt` / `.csv` upload, drag-and-drop, deduplication, and sample prompts
  - **Start**, **Pause / Resume**, **Stop / Cancel**, and **Retry Failed** controls
  - Live progress bar, active prompt preview, and real-time Studio Console Log
  - Responsive grid gallery with Lightbox preview, **Download PNG**, **Regenerate**, and **Download All as ZIP** (including `prompts_manifest.json`)
- **Cloudflare & External Tool Ready:**
  - Full CORS headers on every API route (`Access-Control-Allow-Origin: *`, `X-CF-Account-ID`, `X-CF-API-Token`)
  - Dynamic credential injection via request headers or body so your public `*.workers.dev` deployment stays safe and reusable

---

## Step 1: Push to GitHub

```bash
cd ChoroPhotoStudio
git init
git add .
git commit -m "Initial commit: ChoroPhotoStudio ready for Cloudflare Workers"
git branch -M main
git remote add origin https://github.com/<your-username>/ChoroPhotoStudio.git
git push -u origin main
```

---

## Step 2: Deploy to Cloudflare (No Custom Domain Needed)

### Option A: One-Click / Git Integration in Cloudflare Dashboard
1. Log in to the [Cloudflare Dashboard](https://dash.cloudflare.com/).
2. Go to **Workers & Pages → Create → Import a repository** and select your `ChoroPhotoStudio` GitHub repository.
3. Keep the default build/deploy command (`npx wrangler deploy`) and click **Deploy**.
4. Cloudflare will automatically assign a live HTTPS URL:
   ```text
   https://chorophotostudio.<your-subdomain>.workers.dev
   ```

### Option B: Deploy from Your Terminal with Wrangler
```bash
npx wrangler login
npx wrangler deploy
```

> No custom domain, DNS zone, or server secrets are required.

---

## Step 3: Enter Your Cloudflare Credentials in Settings

1. Open your deployed URL (`https://chorophotostudio.<your-subdomain>.workers.dev`) or local URL.
2. Create a Cloudflare API Token at **My Profile → API Tokens → Create Token** with **Workers AI: Read & Edit** (or **Run**) permission, and copy your **Account ID** from the Cloudflare Dashboard sidebar.
3. Click **Settings** in ChoroPhotoStudio, paste your **Cloudflare Account ID** and **Cloudflare API Token**, pick your model and System Prompt / Style Guide, and click **Save Settings**.

---

## Step 4: Connect External AI Tools (Claude, Antigravity, OpenCode)

### 1. REST Endpoint (`POST /api/generate`)
Call your deployed Worker URL directly from any script, plugin, or agent tool runner:

```bash
curl -X POST "https://chorophotostudio.<your-subdomain>.workers.dev/api/generate" \
  -H "Content-Type: application/json" \
  -H "X-CF-Account-ID: YOUR_CLOUDFLARE_ACCOUNT_ID" \
  -H "X-CF-API-Token: YOUR_CLOUDFLARE_API_TOKEN" \
  -d '{
    "prompts": [
      "A sleek obsidian studio microphone under cyan rim light",
      "A minimalist Japanese tea pavilion in morning mist"
    ],
    "model": "@cf/black-forest-labs/flux-1-schnell",
    "systemPrompt": "Cinematic lighting, 8k resolution, photorealistic",
    "position": "prefix"
  }'
```

- `GET /api/health` — Returns runtime status and default model.
- `GET /api/openapi.json` — Returns the live OpenAPI 3.1 schema for your deployed URL.

### 2. MCP Server Connector (Claude Desktop / Antigravity / OpenCode)
You can run the included zero-dependency stdio MCP bridge against either your deployed Cloudflare Worker (`CHORO_API_URL`) or your local machine:

```json
{
  "mcpServers": {
    "chorophotostudio": {
      "command": "node",
      "args": ["C:/path/to/ChoroPhotoStudio/server.js", "--mcp"],
      "env": {
        "CHORO_API_URL": "https://chorophotostudio.<your-subdomain>.workers.dev",
        "CF_ACCOUNT_ID": "YOUR_CLOUDFLARE_ACCOUNT_ID",
        "CF_API_TOKEN": "YOUR_CLOUDFLARE_API_TOKEN"
      }
    }
  }
}
```

### 3. Local Development Commands
- **Local Node.js Studio & Bridge (`localhost:3030`):**
  ```bash
  node server.js
  ```
- **Local Cloudflare Worker Emulator (Wrangler):**
  ```bash
  npx wrangler dev
  ```
