/**
 * An OpenAI-shaped image shim in front of ComfyUI (PET-1209). Thalamus's image door forwards to any server that
 * speaks `POST /v1/images/generations`. ComfyUI speaks its own graph API, so this small server translates:
 * it fills a workflow template, queues it on ComfyUI, waits for the image, and returns it as base64 PNG.
 *
 * The model is a deploy setting, not code: the default template is SDXL text-to-image, and COMFY_WORKFLOW_FILE
 * points at any other API-format workflow (such as FLUX.1 schnell) that uses the placeholders below.
 */
import { createHash, timingSafeEqual } from 'node:crypto';

/** A string value equal to one of these is replaced: `{{prompt}}`, `{{width}}`, `{{height}}`, `{{seed}}`. */
export type Workflow = Record<string, { class_type: string; inputs: Record<string, unknown> }>;

export function sdxlWorkflow(checkpoint: string): Workflow {
  return {
    '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: checkpoint } },
    '2': { class_type: 'CLIPTextEncode', inputs: { text: '{{prompt}}', clip: ['1', 1] } },
    '3': { class_type: 'CLIPTextEncode', inputs: { text: 'blurry, low quality, watermark, text', clip: ['1', 1] } },
    '4': { class_type: 'EmptyLatentImage', inputs: { width: '{{width}}', height: '{{height}}', batch_size: 1 } },
    '5': { class_type: 'KSampler', inputs: { model: ['1', 0], positive: ['2', 0], negative: ['3', 0], latent_image: ['4', 0], seed: '{{seed}}', steps: 25, cfg: 7, sampler_name: 'dpmpp_2m', scheduler: 'karras', denoise: 1 } },
    '6': { class_type: 'VAEDecode', inputs: { samples: ['5', 0], vae: ['1', 2] } },
    '7': { class_type: 'SaveImage', inputs: { images: ['6', 0], filename_prefix: 'thalamus' } },
  };
}

/** Fills the placeholders on a copy of the workflow. A workflow with no `{{prompt}}` is refused, so a bad file cannot run a fixed image for every caller. */
export function fill(wf: Workflow, v: { prompt: string; width: number; height: number; seed: number }): Workflow {
  let hasPrompt = false;
  const sub = (x: unknown): unknown => {
    if (x === '{{prompt}}') return ((hasPrompt = true), v.prompt);
    if (x === '{{width}}') return v.width;
    if (x === '{{height}}') return v.height;
    if (x === '{{seed}}') return v.seed;
    if (Array.isArray(x)) return x.map(sub);
    if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, sub(y)]));
    return x;
  };
  const out = sub(wf) as Workflow;
  if (!hasPrompt) throw new Error('the workflow has no {{prompt}} placeholder');
  return out;
}

export interface ShimOptions {
  comfyUrl: string;
  workflow: Workflow;
  /** Bearer for callers. Empty refuses every request. */
  token: string;
  /** The model name reported to callers. */
  model?: string;
  /** Total time for one image. */
  timeoutMs?: number;
  pollMs?: number;
  fetchImpl?: typeof fetch;
}

const SIZES = new Set(['512x512', '768x768', '1024x1024']);
const err = (status: number, message: string) => Response.json({ error: { message, type: status >= 500 ? 'server_error' : 'invalid_request_error' } }, { status });

function bearerOk(req: Request, expected: string): boolean {
  const got = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  if (!expected) return false;
  return timingSafeEqual(createHash('sha256').update(got).digest(), createHash('sha256').update(expected).digest());
}

/** The shim's fetch handler. One image at a time: a second request gets 429, because the GPU runs one graph. */
export function createShim(o: ShimOptions): (req: Request) => Promise<Response> {
  const f = o.fetchImpl ?? fetch;
  const base = o.comfyUrl.replace(/\/$/, '');
  let busy = false;
  return async (req) => {
    const { pathname } = new URL(req.url);
    if (pathname === '/health') {
      try {
        const r = await f(`${base}/system_stats`, { signal: AbortSignal.timeout(2500), redirect: 'error' });
        return Response.json({ ok: r.ok, comfyui: r.ok }, { status: r.ok ? 200 : 503 });
      } catch {
        return Response.json({ ok: false, comfyui: false }, { status: 503 });
      }
    }
    if (pathname !== '/v1/images/generations' || req.method !== 'POST') return new Response('not found', { status: 404 });
    if (!bearerOk(req, o.token)) return err(401, 'unauthorized');
    let b: Record<string, unknown>;
    try {
      b = (await req.json()) as Record<string, unknown>;
    } catch {
      return err(400, 'body must be JSON');
    }
    if (!b || typeof b !== 'object' || Array.isArray(b) || typeof b.prompt !== 'string' || !b.prompt.trim() || b.prompt.length > 4000) return err(400, 'prompt must be 1-4000 chars');
    const size = typeof b.size === 'string' ? b.size : '1024x1024';
    if (!SIZES.has(size)) return err(400, 'size must be 512x512, 768x768 or 1024x1024');
    if (busy) return err(429, 'the GPU is running another image');
    busy = true;
    const deadline = AbortSignal.timeout(o.timeoutMs ?? 280_000);
    try {
      const [w, h] = size.split('x').map(Number) as [number, number];
      const graph = fill(o.workflow, { prompt: b.prompt, width: w, height: h, seed: Math.floor(Math.random() * 2 ** 32) });
      const q = await f(`${base}/prompt`, { method: 'POST', redirect: 'error', signal: deadline, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: graph }) });
      if (!q.ok) return err(502, `ComfyUI refused the workflow (${q.status})`);
      const promptId = ((await q.json()) as { prompt_id?: string }).prompt_id;
      if (!promptId || !/^[\w-]{8,64}$/.test(promptId)) return err(502, 'ComfyUI sent no prompt id');
      for (;;) {
        await new Promise((r) => setTimeout(r, o.pollMs ?? 1000));
        if (deadline.aborted) return err(504, 'no image before the deadline');
        const h2 = await f(`${base}/history/${promptId}`, { signal: deadline, redirect: 'error' });
        if (!h2.ok) return err(502, `ComfyUI history answered ${h2.status}`);
        const entry = ((await h2.json()) as Record<string, { status?: { status_str?: string }; outputs?: Record<string, { images?: Array<{ filename: string; subfolder: string; type: string }> }> }>)[promptId];
        if (!entry) continue;
        if (entry.status?.status_str === 'error') return err(502, 'ComfyUI failed the workflow');
        const img = Object.values(entry.outputs ?? {}).flatMap((n) => n.images ?? [])[0];
        if (!img) {
          if (entry.status?.status_str === 'success') return err(502, 'the workflow produced no image');
          continue;
        }
        const v = await f(`${base}/view?${new URLSearchParams({ filename: img.filename, subfolder: img.subfolder, type: img.type })}`, { signal: deadline, redirect: 'error' });
        if (!v.ok) return err(502, `ComfyUI view answered ${v.status}`);
        const png = new Uint8Array(await v.arrayBuffer());
        if (png.length < 8 || png[0] !== 0x89 || png[1] !== 0x50) return err(502, 'ComfyUI did not return a PNG');
        return Response.json({ created: Math.floor(Date.now() / 1000), model: o.model ?? 'comfyui', data: [{ b64_json: Buffer.from(png).toString('base64') }] });
      }
    } catch (e) {
      return err(deadline.aborted ? 504 : 502, deadline.aborted ? 'no image before the deadline' : `ComfyUI did not answer: ${(e as Error).message.slice(0, 120)}`);
    } finally {
      busy = false;
    }
  };
}
