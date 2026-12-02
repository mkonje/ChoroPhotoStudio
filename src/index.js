/**
 * ChoroPhotoStudio - Cloudflare Worker Entry Point
 * Serves static UI assets (./public via env.ASSETS) and exposes CORS-enabled
 * REST endpoints (/api/health, /api/generate, /api/cf-proxy, /api/openapi.json)
 * deployable directly to *.workers.dev with zero custom domain required.
 */

const DEFAULT_MODEL = '@cf/black-forest-labs/flux-1-schnell';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-CF-Account-ID, X-CF-API-Token',
  'Access-Control-Max-Age': '86400',
};

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function mergePrompt(rawPrompt, systemPrompt, useSystemPrompt = true, position = 'prefix') {
  const cleanRaw = String(rawPrompt || '').trim();
  const cleanSys = String(systemPrompt || '').trim();
  if (!useSystemPrompt || !cleanSys) return cleanRaw;
  return position === 'suffix' ? `${cleanRaw}, ${cleanSys}` : `${cleanSys}, ${cleanRaw}`;
}

function sanitizeFilename(text, index) {
  const slug = String(text || 'image')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return `${String(index + 1).padStart(3, '0')}_${slug || 'image'}.png`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function extractCredentials(request, body, env) {
  const headerAccountId = request.headers.get('X-CF-Account-ID') || '';
  const headerApiToken = request.headers.get('X-CF-API-Token') || '';
  const authHeader = request.headers.get('Authorization') || '';
  const bearerToken = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';

  const accountId = (headerAccountId || body?.accountId || env?.CF_ACCOUNT_ID || '').trim();
  const apiToken = (headerApiToken || bearerToken || body?.apiToken || env?.CF_API_TOKEN || '').trim();

  return { accountId, apiToken };
}

async function runCloudflareImage({ accountId, apiToken, model, prompt, extraParams = {}, env }) {
  const targetModel = (model || DEFAULT_MODEL).trim();

  // Optional Workers AI binding fallback if configured and no explicit REST credentials were supplied
  if ((!accountId || !apiToken) && env?.AI && typeof env.AI.run === 'function') {
    const startedAt = Date.now();
    const aiResult = await env.AI.run(targetModel, { prompt, ...extraParams });
    const durationMs = Date.now() - startedAt;

    if (aiResult && typeof aiResult.image === 'string') {
      return { imageBase64: aiResult.image, mimeType: 'image/png', durationMs };
    }
    if (aiResult instanceof ReadableStream || aiResult instanceof Uint8Array || aiResult instanceof ArrayBuffer) {
      const buf =
        aiResult instanceof ArrayBuffer
          ? aiResult
          : aiResult instanceof Uint8Array
            ? aiResult.buffer
            : await new Response(aiResult).arrayBuffer();
      return { imageBase64: arrayBufferToBase64(buf), mimeType: 'image/png', durationMs };
    }
  }

  if (!accountId || !apiToken) {
    const err = new Error(
      'Missing Cloudflare credentials. Pass X-CF-Account-ID and X-CF-API-Token headers, include accountId/apiToken in the body, or configure Settings in the UI.'
    );
    err.statusCode = 400;
    throw err;
  }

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
        } else if (text) {
          errorDetail = text.slice(0, 400);
        }
      } catch {
        if (text) errorDetail = text.slice(0, 400);
      }
    } catch {
      // ignore body read failures
    }

    const err = new Error(errorDetail);
    err.statusCode = response.status;
    if (retryAfterHeader && Number.isFinite(Number(retryAfterHeader))) {
      err.retryAfterSeconds = Number(retryAfterHeader);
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

  const buffer = await response.arrayBuffer();
  return {
    imageBase64: arrayBufferToBase64(buffer),
    mimeType: contentType.startsWith('image/') ? contentType.split(';')[0] : 'image/png',
    durationMs,
  };
}

async function generateWithRetry(params, maxRetries = 4) {
  let attempt = 0;
  while (true) {
    try {
      return await runCloudflareImage(params);
    } catch (err) {
      if (err.statusCode === 429 && attempt < maxRetries) {
        attempt += 1;
        const backoffSec = err.retryAfterSeconds || Math.min(30, Math.pow(2, attempt) * 2);
        await sleep(backoffSec * 1000);
        continue;
      }
      throw err;
    }
  }
}

function buildOpenApiSpec(origin) {
  return {
    openapi: '3.1.0',
    info: {
      title: 'ChoroPhotoStudio API',
      version: '2.0.0',
      description: 'Bulk AI image generation via Cloudflare Workers AI (deployed on Cloudflare Workers).',
    },
    servers: [{ url: origin }],
    paths: {
      '/api/health': {
        get: {
          operationId: 'getHealth',
          summary: 'Check ChoroPhotoStudio service health',
          responses: { 200: { description: 'Service status JSON' } },
        },
      },
      '/api/generate': {
        post: {
          operationId: 'generateImages',
          summary: 'Generate one or more AI images in bulk',
          parameters: [
            {
              name: 'X-CF-Account-ID',
              in: 'header',
              required: false,
              schema: { type: 'string' },
              description: 'Cloudflare Account ID',
            },
            {
              name: 'X-CF-API-Token',
              in: 'header',
              required: false,
              schema: { type: 'string' },
              description: 'Cloudflare API Token with Workers AI permissions',
            },
          ],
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
                      description: 'List of image prompts',
                    },
                    model: {
                      type: 'string',
                      default: DEFAULT_MODEL,
                      description: 'Cloudflare Workers AI model ID',
                    },
                    systemPrompt: {
                      type: 'string',
                      description: 'Global style guide to prepend or append to every prompt',
                    },
                    useSystemPrompt: {
                      type: 'boolean',
                      default: true,
                    },
                    position: {
                      type: 'string',
                      enum: ['prefix', 'suffix'],
                      default: 'prefix',
                      description: 'Where to attach systemPrompt relative to each prompt',
                    },
                    delaySeconds: {
                      type: 'number',
                      default: 1,
                      description: 'Optional pacing delay in seconds between requests',
                    },
                  },
                },
              },
            },
          },
          responses: {
            200: { description: 'Generated images (base64 & dataUrl) with metadata' },
          },
        },
      },
    },
  };
}

async function parseJsonBody(request) {
  const text = await request.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    const err = new Error('Invalid JSON payload');
    err.statusCode = 400;
    throw err;
  }
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const { pathname } = url;

    try {
      if (request.method === 'GET' && pathname === '/api/health') {
        return jsonResponse({
          ok: true,
          service: 'ChoroPhotoStudio',
          runtime: 'cloudflare-worker',
          defaultModel: DEFAULT_MODEL,
          configured: Boolean((env?.CF_ACCOUNT_ID && env?.CF_API_TOKEN) || env?.AI),
          authModes: ['headers', 'body', 'worker-secrets'],
        });
      }

      if (request.method === 'GET' && pathname === '/api/openapi.json') {
        return jsonResponse(buildOpenApiSpec(url.origin));
      }

      if (request.method === 'POST' && pathname === '/api/cf-proxy') {
        const body = await parseJsonBody(request);
        const { accountId, apiToken } = extractCredentials(request, body, env);
        const model = (body.model || DEFAULT_MODEL).trim();
        const prompt = String(body.prompt || '').trim();

        if (!prompt) {
          return jsonResponse({ success: false, error: 'Prompt is required.' }, 400);
        }

        const result = await runCloudflareImage({
          accountId,
          apiToken,
          model,
          prompt,
          extraParams: body.extraParams || {},
          env,
        });

        return jsonResponse({
          success: true,
          model,
          mimeType: result.mimeType,
          durationMs: result.durationMs,
          imageBase64: result.imageBase64,
          dataUrl: `data:${result.mimeType};base64,${result.imageBase64}`,
        });
      }

      if (request.method === 'POST' && pathname === '/api/generate') {
        const body = await parseJsonBody(request);
        const { accountId, apiToken } = extractCredentials(request, body, env);
        const model = (body.model || DEFAULT_MODEL).trim();
        const systemPrompt = body.systemPrompt !== undefined ? String(body.systemPrompt) : '';
        const useSystemPrompt =
          body.useSystemPrompt !== undefined ? Boolean(body.useSystemPrompt) : Boolean(systemPrompt.trim());
        const position =
          body.position === 'suffix' || body.systemPromptPosition === 'suffix' ? 'suffix' : 'prefix';
        const delaySeconds =
          body.delaySeconds !== undefined && Number.isFinite(Number(body.delaySeconds))
            ? Math.max(0, Math.min(30, Number(body.delaySeconds)))
            : 0;

        let rawPrompts = [];
        if (Array.isArray(body.prompts)) {
          rawPrompts = body.prompts.map((p) => String(p).trim()).filter(Boolean);
        } else if (typeof body.prompt === 'string' && body.prompt.trim()) {
          rawPrompts = [body.prompt.trim()];
        }

        if (rawPrompts.length === 0) {
          return jsonResponse(
            { success: false, error: 'Request must include a non-empty "prompts" array (or "prompt" string).' },
            400
          );
        }

        if ((!accountId || !apiToken) && !(env?.AI && typeof env.AI.run === 'function')) {
          return jsonResponse(
            {
              success: false,
              error:
                'Missing Cloudflare credentials. Pass X-CF-Account-ID and X-CF-API-Token headers or include accountId/apiToken in the JSON body.',
            },
            400
          );
        }

        const results = [];
        for (let i = 0; i < rawPrompts.length; i += 1) {
          const rawPrompt = rawPrompts[i];
          const finalPrompt = mergePrompt(rawPrompt, systemPrompt, useSystemPrompt, position);
          const filename = sanitizeFilename(rawPrompt, i);

          try {
            const output = await generateWithRetry({
              accountId,
              apiToken,
              model,
              prompt: finalPrompt,
              extraParams: body.extraParams || {},
              env,
            });

            results.push({
              index: i,
              filename,
              rawPrompt,
              finalPrompt,
              model,
              status: 'completed',
              durationMs: output.durationMs,
              mimeType: output.mimeType,
              imageBase64: output.imageBase64,
              dataUrl: `data:${output.mimeType};base64,${output.imageBase64}`,
            });
          } catch (err) {
            results.push({
              index: i,
              filename,
              rawPrompt,
              finalPrompt,
              model,
              status: 'failed',
              error: err.message,
              statusCode: err.statusCode || 500,
            });
          }

          if (i < rawPrompts.length - 1 && delaySeconds > 0) {
            await sleep(delaySeconds * 1000);
          }
        }

        return jsonResponse({
          success: true,
          model,
          total: rawPrompts.length,
          succeeded: results.filter((r) => r.status === 'completed').length,
          failed: results.filter((r) => r.status === 'failed').length,
          results,
        });
      }

      if (env?.ASSETS) {
        return await env.ASSETS.fetch(request);
      }

      return jsonResponse({ error: 'Endpoint not found' }, 404);
    } catch (err) {
      return jsonResponse(
        {
          success: false,
          error: err.message || 'Internal server error',
          retryAfterSeconds: err.retryAfterSeconds || null,
        },
        err.statusCode || 500
      );
    }
  },
};
