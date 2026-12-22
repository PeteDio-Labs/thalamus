import { createShim, sdxlWorkflow, fill, type Workflow } from './comfyui';

/**
 * Runs the ComfyUI shim. Settings (all read at start, a bad one exits 2):
 * COMFY_URL (default http://127.0.0.1:8188), SHIM_TOKEN (required, 24+ chars), SHIM_BIND (default 127.0.0.1), SHIM_PORT (default 8189),
 * COMFY_CHECKPOINT (SDXL checkpoint file name), COMFY_WORKFLOW_FILE (an API-format workflow with {{prompt}}, {{width}}, {{height}}, {{seed}}), SHIM_MODEL.
 */
const env = process.env;
const die = (m: string): never => {
  console.error(`config error: ${m}`);
  process.exit(2);
};
const token = env.SHIM_TOKEN ?? '';
if (token.length < 24) die('SHIM_TOKEN must be set to 24 or more characters');
let workflow: Workflow;
if (env.COMFY_WORKFLOW_FILE) {
  try {
    workflow = JSON.parse(await Bun.file(env.COMFY_WORKFLOW_FILE).text()) as Workflow;
    fill(workflow, { prompt: 'x', width: 512, height: 512, seed: 1 });
  } catch (e) {
    die(`COMFY_WORKFLOW_FILE is unusable: ${(e as Error).message}`);
  }
} else {
  if (!env.COMFY_CHECKPOINT) die('set COMFY_CHECKPOINT (the SDXL checkpoint file name) or COMFY_WORKFLOW_FILE');
  workflow = sdxlWorkflow(env.COMFY_CHECKPOINT!);
}
const port = Number(env.SHIM_PORT || 8189);
if (!Number.isInteger(port) || port < 1 || port > 65535) die('SHIM_PORT must be a port number');
Bun.serve({ hostname: env.SHIM_BIND || '127.0.0.1', port, idleTimeout: 255, fetch: createShim({ comfyUrl: env.COMFY_URL || 'http://127.0.0.1:8188', workflow: workflow!, token, model: env.SHIM_MODEL }) });
console.log(`comfyui shim listening on :${port}`);
