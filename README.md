# ChoroPhotoStudio

A sleek, dark-mode **bulk AI image generation studio** and **external AI connector** powered by **Cloudflare Workers AI** (`@cf/black-forest-labs/flux-1-schnell`, SDXL, and custom models).

Live at **`[https://chorophotostudio.nmkonje.workers.dev](https://chorophotostudio.nmkonje.workers.dev)`** with **zero custom domain required** and **bring-your-own-credentials (BYOK)**—use it directly in your browser without deploying, deploy your own copy to Cloudflare Workers, or connect external AI tools (**Claude**, **Antigravity**, **OpenCode**, scripts, and browser extensions).

---

## Use Immediately (No Deployment Required)

Don't want to deploy your own instance? Open the live studio in your browser and bring your own Cloudflare **Account ID** and **API Token** (saved locally in your browser's `localStorage` or passed dynamically per request—zero credentials are stored on the server):

1. **Open the Live Studio:** Visit [https://chorophotostudio.nmkonje.workers.dev](https://chorophotostudio.nmkonje.workers.dev).
2. **Get Your Cloudflare Credentials:** In the [Cloudflare Dashboard](https://dash.cloudflare.com/), copy your **Account ID** from the sidebar and create an API Token (**My Profile → API Tokens → Create Token**) with **Workers AI Read & Write** permissions.
3. **Configure in Settings:** Click **Settings**, paste your **Cloudflare Account ID** and **Cloudflare API Token**, choose your model and System Prompt / Style Guide, and click **Save Settings**.
4. **Generate or Connect:** Run bulk prompts directly in **Studio Workspace** or open **Integrations / Connector** to copy ready-made snippets for external tools.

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

- **Persistent Browser Settings (`localStorage` + Dynamic Headers):**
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
  - Dynamic credential injection via request headers or body so public deployments stay safe and reusable across users and tools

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

## Step 2: Deploy Your Own Copy to Cloudflare (Optional — No Custom Domain Needed)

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

1. Open your deployed URL (`[https://chorophotostudio.nmkonje.workers.dev](https://chorophotostudio.nmkonje.workers.dev)` or your own `*.workers.dev` URL) or local URL.
2. Create a Cloudflare API Token at **My Profile → API Tokens → Create Token** with **Workers AI: Read & Edit** (or **Run**) permission, and copy your **Account ID** from the Cloudflare Dashboard sidebar.
3. Click **Settings** in ChoroPhotoStudio, paste your **Cloudflare Account ID** and **Cloudflare API Token**, pick your model and System Prompt / Style Guide, and click **Save Settings**.

---

## Step 4: Connect External AI Tools (Claude, Antigravity, OpenCode)

### 1. REST Plugin Endpoint (`POST /api/generate`)
Call the deployed Worker URL directly from any script, plugin, or agent tool runner using dynamic `X-CF-Account-ID` and `X-CF-API-Token` headers:

```bash
curl -X POST "https://chorophotostudio.nmkonje.workers.dev/api/generate" \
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

### 2. MCP Server Config (Claude Desktop / Antigravity / OpenCode)
Exposes `generate_images` and `get_studio_status` tools via the local stdio MCP bridge (`server.js --mcp`) while routing requests to `CHORO_API_URL` (such as `[https://chorophotostudio.nmkonje.workers.dev](https://chorophotostudio.nmkonje.workers.dev)` or your local bridge):

```json
{
  "mcpServers": {
    "chorophotostudio": {
      "command": "node",
      "args": ["C:/path/to/ChoroPhotoStudio/server.js", "--mcp"],
      "env": {
        "CHORO_API_URL": "https://chorophotostudio.nmkonje.workers.dev",
        "CF_ACCOUNT_ID": "YOUR_CLOUDFLARE_ACCOUNT_ID",
        "CF_API_TOKEN": "YOUR_CLOUDFLARE_API_TOKEN"
      }
    }
  }
}
```

### 3. OpenAPI 3.1 Tool Schema
Use the live OpenAPI 3.1 schema directly in compatible AI tools and action runners:
- **OpenAPI 3.1 URL:** `[https://chorophotostudio.nmkonje.workers.dev/api/openapi.json](https://chorophotostudio.nmkonje.workers.dev/api/openapi.json)`

### 4. URL Query & `window.postMessage` Trigger
Send prompts into the web UI from bookmarks, browser extensions, or a parent frame using URL query parameters or `window.postMessage` events (copy the ready snippet inside the **Integrations / Connector** tab).

### 5. Local Development Commands
- **Local Node.js Studio & Bridge (`localhost:3030`):**
  ```bash
  node server.js
  ```
- **Local Cloudflare Worker Emulator (Wrangler):**
  ```bash
  npx wrangler dev
  ```
