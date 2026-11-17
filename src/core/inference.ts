/**
 * Custom inference endpoints: models served somewhere other than the harness's own provider.
 *
 * In Warp a team configures endpoints in its admin panel and a definition selects one of their
 * models as `custom:<model-name>`, "using the exact, case-sensitive model name configured on
 * the endpoint", which "must match exactly one configured model". Here the endpoints are in the
 * server's configuration (`inference.endpoints`), and what runs the model depends on the
 * protocol the endpoint speaks:
 *
 *   openai     chat completions; run by this server's own agent (the `native` harness)
 *   anthropic  the Messages API; run by Claude Code pointed at the endpoint
 */
import type { Config, InferenceEndpoint } from '../config.js';

export interface Inference {
  endpoint: string;
  protocol: 'openai' | 'anthropic';
  baseUrl: string;
  apiKey?: string;
  /** The model's name on the endpoint. */
  model: string;
  /** USD per million tokens, when the endpoint's prices are configured. */
  pricing?: { input: number; output: number };
}

export const isCustom = (model: string) => model.startsWith('custom:');

/** The endpoints that serve a model name. */
export function endpointsFor(cfg: Config, model: string): InferenceEndpoint[] {
  const name = model.replace(/^custom:/, '');
  return cfg.inference.endpoints.filter((e) => e.models.includes(name));
}

/** The endpoint behind a `custom:` model. Throws when none or several serve it. */
export function resolveInference(cfg: Config, model: string, secret: (name: string) => string | undefined): Inference {
  const name = model.replace(/^custom:/, '');
  const hits = endpointsFor(cfg, model);
  if (!hits.length) throw new Error(`no inference endpoint on this server serves the model "${name}" (configured: ${cfg.inference.endpoints.flatMap((e) => e.models).join(', ') || 'none'})`);
  if (hits.length > 1) throw new Error(`the model "${name}" is served by several endpoints (${hits.map((e) => e.name).join(', ')}); a custom model must match exactly one`);
  const e = hits[0];
  const apiKey = e.apiKeySecret ? secret(e.apiKeySecret) : undefined;
  if (e.apiKeySecret && !apiKey) throw new Error(`the secret ${e.apiKeySecret} for the inference endpoint "${e.name}" is not configured on this server`);
  return { endpoint: e.name, protocol: e.protocol, baseUrl: e.baseUrl.replace(/\/+$/, ''), apiKey, model: name, pricing: e.pricing };
}

/** The harness a model runs on when the definition leaves it to the platform. */
export function harnessForCustom(cfg: Config, model: string): string | undefined {
  const e = endpointsFor(cfg, model)[0];
  return e ? (e.protocol === 'openai' ? 'native' : 'claude') : undefined;
}
