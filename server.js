#!/usr/bin/env node
/**
 * ChoroPhotoStudio - Companion Local Proxy, REST API Bridge & MCP Server
 * Zero-dependency Node.js (>=18) server that:
 *   1. Serves the ChoroPhotoStudio web application on http://localhost:3030
 *   2. Proxies Cloudflare Workers AI requests (/api/cf-proxy) to eliminate CORS issues
 *   3. Exposes POST /api/generate for external tools, scripts, and AI assistants
 *   4. Broadcasts live external generations to open browser tabs via SSE (/api/events)
 *   5. Runs as a stdio Model Context Protocol (MCP) server when started with `--mcp`
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');

const PORT = parseInt(process.env.PORT || '3030', 10);
const HOST = process.env.HOST || '127.0.0.1';
const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const OUTPUT_DIR = path.join(ROOT_DIR, 'output');
const CONFIG_FILE = path.join(ROOT_DIR, '.chorophoto-config.json');

const DEFAULT_MODEL = '@cf/black-forest-labs/flux-1-schnell';
const DEFAULT_DELAY_SECONDS = 3;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const sseClients = new Set();

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function loadConfig() {
  let fileConfig = {};
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      fileConfig = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    }
  } catch (err) {
    // Ignore malformed config and fall back to defaults/env
  }

  return {
    accountId: process.env.CF_ACCOUNT_ID || fileConfig.accountId || '',
    apiToken: process.env.CF_API_TOKEN || fileConfig.apiToken || '',
    model: fileConfig.model || DEFAULT_MODEL,
    systemPrompt: fileConfig.systemPrompt || '',
    useSystemPrompt: typeof fileConfig.useSystemPrompt === 'boolean' ? fileConfig.useSystemPrompt : true,
    systemPromptPosition: fileConfig.systemPromptPosition === 'suffix' ? 'suffix' : 'prefix',
    delaySeconds: Number.isFinite(Number(fileConfig.delaySeconds))
      ? Number(fileConfig.delaySeconds)
      : DEFAULT_DELAY_SECONDS,
  };
}

function saveConfig(partial) {
  const current = loadConfig();
  const next = {
    accountId: partial.accountId !== undefined ? String(partial.accountId).trim() : current.accountId,
    apiToken: partial.apiToken !== undefined ? String(partial.apiToken).trim() : current.apiToken,
    model: partial.model !== undefined ? String(partial.model).trim() || DEFAULT_MODEL : current.model,
    systemPrompt: partial.systemPrompt !== undefined ? String(partial.systemPrompt) : current.systemPrompt,
    useSystemPrompt: partial.useSystemPrompt !== undefined ? Boolean(partial.useSystemPrompt) : current.useSystemPrompt,
    systemPromptPosition: partial.systemPromptPosition === 'suffix' ? 'suffix' : 'prefix',
    delaySeconds:
      partial.delaySeconds !== undefined && Number.isFinite(Number(partial.delaySeconds))
        ? Math.max(0, Number(partial.delaySeconds))
        : current.delaySeconds,
  };
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

function clearSavedConfig() {
  if (fs.existsSync(CONFIG_FILE)) {
    fs.unlinkSync(CONFIG_FILE);
  }
}

function maskSecret(value) {
  if (!value) return '';
  if (value.length <= 8) return '*'.repeat(value.length);
  return `${value.slice(0, 4)}...${value.slice(-4)}`;
}

function mergePrompt(rawPrompt, systemPrompt, useSystemPrompt, position = 'prefix') {
  const cleanRaw = String(rawPrompt || '').trim();
  const cleanSys = String(systemPrompt || '').trim();
  if (!useSystemPrompt || !cleanSys) return cleanRaw;
  return position === 'suffix' ? `${cleanRaw}, ${cleanSys}` : `${cleanSys}, ${cleanRaw}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function broadcastEvent(eventName, data) {
  const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

async function callCloudflareAI({ accountId, apiToken, model, prompt, extraParams = {} }) {
  if (!accountId || !apiToken) {
    const error = new Error(
      'Missing Cloudflare credentials. Save Account ID and API Token in ChoroPhotoStudio Settings or set CF_ACCOUNT_ID and CF_API_TOKEN.'
    );
    error.statusCode = 400;
    throw error;
  }

  const targetModel = (model || DEFAULT_MODEL).trim();
  const encodedModel = targetModel
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${encodedModel}`;

  const startedAt = Date.now();
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ prompt, ...extraParams }),
  });

  const durationMs = Date.now() - startedAt;
  const contentType = (response.headers.get('content-type') || '').toLowerCase();

  if (!response.ok) {
    let errorDetail = `Cloudflare API returned HTTP ${response.status}`;
    const retryAfterHeader = response.headers.get('retry-after');
    try {
      const text = await response.text();
      try {
        const json = JSON.parse(text);
        if (Array.isArray(json.errors) && json.errors.length > 0) {
          errorDetail = json.errors.map((e) => e.message || JSON.stringify(e)).join('; ');
        } else if (json.error) {
          errorDetail = typeof json.error === 'string' ? json.error : JSON.stringify(json.error);
        } else {
          errorDetail = text.slice(0, 400);
        }
      } catch {
        if (text) errorDetail = text.slice(0, 400);
      }
    } catch {
      // ignore body read error
    }

    const err = new Error(errorDetail);
    err.statusCode = response.status;
    if (retryAfterHeader) {
      const parsed = Number(retryAfterHeader);
      if (Number.isFinite(parsed)) err.retryAfterSeconds = parsed;
    }
    throw err;
  }

  if (contentType.includes('application/json')) {
    const json = await response.json();
    if (json.success === false) {
      const msg =
        Array.isArray(json.errors) && json.errors.length > 0
          ? json.errors.map((e) => e.message || JSON.stringify(e)).join('; ')
          : 'Cloudflare Workers AI returned success: false';
      const err = new Error(msg);
      err.statusCode = 502;
      throw err;
    }
    const base64Image = json?.result?.image;
    if (!base64Image) {
      const err = new Error('Cloudflare JSON response did not include result.image');
      err.statusCode = 502;
      throw err;
    }
    return {
      imageBase64: base64Image,
      mimeType: 'image/png',
      durationMs,
    };
  }

  const arrayBuffer = await response.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);
  return {
    imageBase64: buffer.toString('base64'),
    mimeType: contentType.startsWith('image/') ? contentType.split(';')[0] : 'image/png',
    durationMs,
  };
}

async function generateWithRetry(params, maxRetries = 4) {
  let attempt = 0;
  while (true) {
    try {
      return await callCloudflareAI(params);
    } catch (err) {
      if (err.statusCode === 429 && attempt < maxRetries) {
        attempt += 1;
        const backoffSec = err.retryAfterSeconds || Math.min(60, Math.pow(2, attempt) * 2);
        await sleep(backoffSec * 1000);
        continue;
      }
      throw err;
    }
  }
}

function sanitizeFilename(text, index) {
  const slug = String(text || 'image')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const padded = String(index + 1).padStart(3, '0');
  return `${padded}_${slug || 'prompt'}.png`;
}

async function runBatchGeneration(options = {}) {
  const cfg = loadConfig();
  const accountId = (options.accountId || cfg.accountId || '').trim();
  const apiToken = (options.apiToken || cfg.apiToken || '').trim();
  const model = (options.model || cfg.model || DEFAULT_MODEL).trim();
  const systemPrompt = options.systemPrompt !== undefined ? String(options.systemPrompt) : cfg.systemPrompt;
  const useSystemPrompt =
    options.useSystemPrompt !== undefined
      ? Boolean(options.useSystemPrompt)
      : options.systemPrompt !== undefined
        ? Boolean(systemPrompt.trim())
        : cfg.useSystemPrompt;
  const requestedPos = options.position || options.systemPromptPosition;
  const systemPromptPosition =
    requestedPos === 'suffix' || requestedPos === 'prefix' ? requestedPos : cfg.systemPromptPosition;
  const delaySeconds =
    options.delaySeconds !== undefined && Number.isFinite(Number(options.delaySeconds))
      ? Math.max(0, Number(options.delaySeconds))
      : cfg.delaySeconds;
  const saveToDisk = options.saveToDisk !== false;
  const includeBase64 = Boolean(options.includeBase64);

  let rawPrompts = [];
  if (Array.isArray(options.prompts)) {
    rawPrompts = options.prompts.map((p) => String(p).trim()).filter(Boolean);
  } else if (typeof options.prompt === 'string' && options.prompt.trim()) {
    rawPrompts = [options.prompt.trim()];
  }

  if (rawPrompts.length === 0) {
    const err = new Error('Request must include a non-empty "prompts" array (or "prompt" string).');
    err.statusCode = 400;
    throw err;
  }

  const batchId = `batch-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(2).toString('hex')}`;
  const batchDir = path.join(OUTPUT_DIR, batchId);
  if (saveToDisk) {
    ensureDir(batchDir);
  }

  broadcastEvent('batch_start', {
    batchId,
    total: rawPrompts.length,
    model,
    source: options.source || 'api',
  });

  const results = [];
  const manifest = [];

  for (let i = 0; i < rawPrompts.length; i += 1) {
    const rawPrompt = rawPrompts[i];
    const finalPrompt = mergePrompt(rawPrompt, systemPrompt, useSystemPrompt, systemPromptPosition);
    const filename = sanitizeFilename(rawPrompt, i);

    try {
      const output = await generateWithRetry({
        accountId,
        apiToken,
        model,
        prompt: finalPrompt,
      });

      let localUrl = null;
      let filePath = null;
      if (saveToDisk) {
        filePath = path.join(batchDir, filename);
        fs.writeFileSync(filePath, Buffer.from(output.imageBase64, 'base64'));
        localUrl = `/output/${batchId}/${filename}`;
      }

      const item = {
        index: i,
        filename,
        rawPrompt,
        finalPrompt,
        model,
        status: 'completed',
        durationMs: output.durationMs,
        mimeType: output.mimeType,
        localUrl,
        filePath,
        dataUrl: `data:${output.mimeType};base64,${output.imageBase64}`,
      };

      broadcastEvent('image_generated', {
        batchId,
        index: i,
        total: rawPrompts.length,
        item,
      });

      const responseItem = {
        index: i,
        filename,
        rawPrompt,
        finalPrompt,
        model,
        status: 'completed',
        durationMs: output.durationMs,
        localUrl,
        filePath,
      };
      if (includeBase64) {
        responseItem.dataUrl = item.dataUrl;
      }

      results.push(responseItem);
      manifest.push({
        filename,
        rawPrompt,
        finalPrompt,
        model,
        status: 'completed',
        durationMs: output.durationMs,
        generatedAt: new Date().toISOString(),
      });
    } catch (err) {
      const errorItem = {
        index: i,
        filename,
        rawPrompt,
        finalPrompt,
        model,
        status: 'failed',
        error: err.message,
      };
      results.push(errorItem);
      manifest.push({
        filename,
        rawPrompt,
        finalPrompt,
        model,
        status: 'failed',
        error: err.message,
        generatedAt: new Date().toISOString(),
      });
      broadcastEvent('image_failed', {
        batchId,
        index: i,
        total: rawPrompts.length,
        item: errorItem,
      });
    }

    if (i < rawPrompts.length - 1 && delaySeconds > 0) {
      await sleep(delaySeconds * 1000);
    }
  }

  if (saveToDisk) {
    fs.writeFileSync(
      path.join(batchDir, 'prompts_manifest.json'),
      JSON.stringify(
        {
          batchId,
          model,
          useSystemPrompt,
          systemPrompt: useSystemPrompt ? systemPrompt : '',
          createdAt: new Date().toISOString(),
          items: manifest,
        },
        null,
        2
      ),
      'utf8'
    );
  }

  const summary = {
    success: true,
    batchId,
    outputDir: saveToDisk ? batchDir : null,
    manifestUrl: saveToDisk ? `/output/${batchId}/prompts_manifest.json` : null,
    model,
    total: rawPrompts.length,
    succeeded: results.filter((r) => r.status === 'completed').length,
    failed: results.filter((r) => r.status === 'failed').length,
    results,
  };

  broadcastEvent('batch_complete', summary);
  return summary;
}

function getOpenApiSpec() {
  return {
    openapi: '3.1.0',
    info: {
      title: 'ChoroPhotoStudio Local Bridge API',
      version: '1.0.0',
      description: 'Trigger bulk AI image generation via Cloudflare Workers AI using ChoroPhotoStudio.',
    },
    servers: [{ url: `http://localhost:${PORT}` }],
    paths: {
      '/api/generate': {
        post: {
          operationId: 'generateImages',
          summary: 'Bulk generate images from a list of prompts',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['prompts'],
                  properties: {
                    prompts: {
                      type: 'array',
                      items: { type: 'string' },
                      description: 'List of image generation prompts',
                    },
                    useSystemPrompt: {
                      type: 'boolean',
                      default: true,
                      description: 'Whether to apply the saved Global System Prompt / Style Guide',
                    },
                    model: {
                      type: 'string',
                      description: 'Optional Cloudflare Workers AI model override',
                    },
                    delaySeconds: {
                      type: 'number',
                      default: 3,
                      description: 'Seconds to wait between requests',
                    },
                    saveToDisk: {
                      type: 'boolean',
                      default: true,
                      description: 'Save PNG files and prompts_manifest.json into ./output/',
                    },
                  },
                },
              },
            },
          },
          responses: {
            200: {
              description: 'Batch generation summary with saved file paths and URLs',
            },
          },
        },
      },
    },
  };
}

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-CF-Account-ID, X-CF-API-Token');
}

function extractHeaderCredentials(req) {
  const accountId = String(req.headers['x-cf-account-id'] || '').trim();
  const tokenHeader = String(req.headers['x-cf-api-token'] || '').trim();
  const authHeader = String(req.headers.authorization || '');
  const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
  return { accountId, apiToken: tokenHeader || bearer };
}

function sendJson(res, statusCode, data) {
  setCorsHeaders(res);
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function readRequestBody(req, maxBytes = 5 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('Invalid JSON payload'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function serveStaticFile(reqPath, res) {
  let cleanPath = decodeURIComponent(reqPath);
  let baseDir = PUBLIC_DIR;
  let relative = cleanPath === '/' ? 'index.html' : cleanPath.replace(/^\/+/, '');

  if (cleanPath.startsWith('/output/')) {
    baseDir = OUTPUT_DIR;
    relative = cleanPath.slice('/output/'.length);
  }

  const resolved = path.resolve(baseDir, relative);

  if (resolved !== baseDir && !resolved.startsWith(baseDir + path.sep)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  // Prevent exposing config file over HTTP
  if (path.basename(resolved) === '.chorophoto-config.json') {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.stat(resolved, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    setCorsHeaders(res);
    res.writeHead(200, { 'Content-Type': contentType });
    fs.createReadStream(resolved).pipe(res);
  });
}

function startHttpServer() {
  ensureDir(OUTPUT_DIR);

  const server = http.createServer(async (req, res) => {
    setCorsHeaders(res);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const urlObj = new URL(req.url, `http://${req.headers.host || `localhost:${PORT}`}`);
    const pathname = urlObj.pathname;

    try {
      if (req.method === 'GET' && pathname === '/api/health') {
        const cfg = loadConfig();
        return sendJson(res, 200, {
          ok: true,
          service: 'ChoroPhotoStudio',
          runtime: 'node-bridge',
          port: PORT,
          configured: Boolean(cfg.accountId && cfg.apiToken),
          model: cfg.model,
        });
      }

      if (req.method === 'GET' && pathname === '/api/config/status') {
        const cfg = loadConfig();
        return sendJson(res, 200, {
          configured: Boolean(cfg.accountId && cfg.apiToken),
          hasAccountId: Boolean(cfg.accountId),
          hasApiToken: Boolean(cfg.apiToken),
          accountIdMasked: maskSecret(cfg.accountId),
          model: cfg.model,
          systemPrompt: cfg.systemPrompt,
          useSystemPrompt: cfg.useSystemPrompt,
          systemPromptPosition: cfg.systemPromptPosition,
          delaySeconds: cfg.delaySeconds,
        });
      }

      if (req.method === 'POST' && pathname === '/api/config') {
        const body = await readRequestBody(req);
        const saved = saveConfig(body);
        return sendJson(res, 200, {
          success: true,
          configured: Boolean(saved.accountId && saved.apiToken),
          accountIdMasked: maskSecret(saved.accountId),
          model: saved.model,
        });
      }

      if (req.method === 'DELETE' && pathname === '/api/config') {
        clearSavedConfig();
        return sendJson(res, 200, { success: true });
      }

      if (req.method === 'GET' && pathname === '/api/openapi.json') {
        return sendJson(res, 200, getOpenApiSpec());
      }

      if (req.method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
        sseClients.add(res);
        req.on('close', () => {
          sseClients.delete(res);
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/cf-proxy') {
        const body = await readRequestBody(req);
        const cfg = loadConfig();
        const hdrs = extractHeaderCredentials(req);
        const accountId = (hdrs.accountId || body.accountId || cfg.accountId || '').trim();
        const apiToken = (hdrs.apiToken || body.apiToken || cfg.apiToken || '').trim();
        const model = (body.model || cfg.model || DEFAULT_MODEL).trim();
        const prompt = String(body.prompt || '').trim();

        if (!prompt) {
          return sendJson(res, 400, { success: false, error: 'Prompt is required.' });
        }

        const result = await callCloudflareAI({
          accountId,
          apiToken,
          model,
          prompt,
          extraParams: body.extraParams || {},
        });

        return sendJson(res, 200, {
          success: true,
          model,
          mimeType: result.mimeType,
          durationMs: result.durationMs,
          imageBase64: result.imageBase64,
          dataUrl: `data:${result.mimeType};base64,${result.imageBase64}`,
        });
      }

      if (req.method === 'POST' && pathname === '/api/generate') {
        const body = await readRequestBody(req);
        const hdrs = extractHeaderCredentials(req);
        const summary = await runBatchGeneration({
          ...body,
          accountId: hdrs.accountId || body.accountId,
          apiToken: hdrs.apiToken || body.apiToken,
          source: 'rest_api',
        });
        return sendJson(res, 200, summary);
      }

      if (req.method === 'GET') {
        return serveStaticFile(pathname, res);
      }

      sendJson(res, 404, { error: 'Endpoint not found' });
    } catch (err) {
      const status = err.statusCode || 500;
      sendJson(res, status, {
        success: false,
        error: err.message || 'Internal server error',
        retryAfterSeconds: err.retryAfterSeconds || null,
      });
    }
  });

  server.listen(PORT, HOST, () => {
    console.log(`\n  ChoroPhotoStudio Bridge Server running at http://localhost:${PORT}`);
    console.log(`  REST API Endpoint : POST http://localhost:${PORT}/api/generate`);
    console.log(`  OpenAPI Schema    : GET  http://localhost:${PORT}/api/openapi.json`);
    console.log(`  Output Directory  : ${OUTPUT_DIR}\n`);
  });
}

// ============================================================================
// Stdio Model Context Protocol (MCP) Server (--mcp)
// ============================================================================
function startMcpServer() {
  ensureDir(OUTPUT_DIR);

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  function writeMcpMessage(msg) {
    process.stdout.write(`${JSON.stringify(msg)}\n`);
  }

  function writeMcpError(id, code, message) {
    writeMcpMessage({
      jsonrpc: '2.0',
      id,
      error: { code, message },
    });
  }

  const TOOLS = [
    {
      name: 'generate_images',
      description:
        'Generate one or more AI images in bulk using ChoroPhotoStudio and Cloudflare Workers AI. Saves PNGs and prompts_manifest.json to the output directory.',
      inputSchema: {
        type: 'object',
        required: ['prompts'],
        properties: {
          prompts: {
            type: 'array',
            items: { type: 'string' },
            description: 'Array of text prompts to generate images for.',
          },
          useSystemPrompt: {
            type: 'boolean',
            default: true,
            description: 'Apply the saved Global System Prompt / Style Guide to every prompt.',
          },
          model: {
            type: 'string',
            description: 'Optional Cloudflare Workers AI model ID override.',
          },
          delaySeconds: {
            type: 'number',
            description: 'Delay between requests in seconds (defaults to saved pacing setting).',
          },
        },
      },
    },
    {
      name: 'get_studio_status',
      description:
        'Check ChoroPhotoStudio configuration status (whether Cloudflare credentials are saved, active model, and style guide).',
      inputSchema: {
        type: 'object',
        properties: {},
      },
    },
  ];

  async function tryForwardToRemoteOrLocal(args) {
    const remoteBase = (process.env.CHORO_API_URL || '').trim().replace(/\/+$/, '');
    const targetBase = remoteBase || `http://${HOST}:${PORT}`;
    const cfg = loadConfig();
    const headers = { 'Content-Type': 'application/json' };
    if (cfg.accountId) headers['X-CF-Account-ID'] = cfg.accountId;
    if (cfg.apiToken) headers['X-CF-API-Token'] = cfg.apiToken;

    try {
      const res = await fetch(`${targetBase}/api/generate`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ...args, saveToDisk: !remoteBase, includeBase64: Boolean(remoteBase) }),
      });
      if (res.ok) {
        return await res.json();
      }
      const errBody = await res.json().catch(() => null);
      if (errBody && errBody.error) {
        throw new Error(errBody.error);
      }
    } catch (err) {
      if (!remoteBase && ((err.cause && err.cause.code === 'ECONNREFUSED') || String(err.message || '').includes('fetch failed'))) {
        return null;
      }
      throw err;
    }
    return null;
  }

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    const { id, method, params } = msg;

    // Notifications (no id) do not receive responses
    if (id === undefined || id === null) {
      return;
    }

    try {
      if (method === 'initialize') {
        return writeMcpMessage({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params?.protocolVersion || '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: {
              name: 'chorophotostudio',
              version: '1.0.0',
            },
          },
        });
      }

      if (method === 'ping') {
        return writeMcpMessage({ jsonrpc: '2.0', id, result: {} });
      }

      if (method === 'tools/list') {
        return writeMcpMessage({
          jsonrpc: '2.0',
          id,
          result: { tools: TOOLS },
        });
      }

      if (method === 'tools/call') {
        const toolName = params?.name;
        const args = params?.arguments || {};

        if (toolName === 'get_studio_status') {
          const cfg = loadConfig();
          const statusObj = {
            configured: Boolean(cfg.accountId && cfg.apiToken),
            accountIdMasked: maskSecret(cfg.accountId),
            model: cfg.model,
            useSystemPrompt: cfg.useSystemPrompt,
            systemPromptPosition: cfg.systemPromptPosition,
            systemPrompt: cfg.systemPrompt,
            delaySeconds: cfg.delaySeconds,
            outputDir: OUTPUT_DIR,
          };
          return writeMcpMessage({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(statusObj, null, 2) }],
            },
          });
        }

        if (toolName === 'generate_images') {
          // Prefer CHORO_API_URL (deployed Worker) or running local HTTP bridge if active
          const forwarded = await tryForwardToRemoteOrLocal(args);
          const summary = forwarded || (await runBatchGeneration({ ...args, source: 'mcp' }));
          return writeMcpMessage({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }],
            },
          });
        }

        return writeMcpError(id, -32601, `Unknown tool: ${toolName}`);
      }

      return writeMcpError(id, -32601, `Method not found: ${method}`);
    } catch (err) {
      return writeMcpMessage({
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: err.message || 'Tool execution failed' }],
        },
      });
    }
  });
}

if (process.argv.includes('--mcp')) {
  startMcpServer();
} else {
  startHttpServer();
}
