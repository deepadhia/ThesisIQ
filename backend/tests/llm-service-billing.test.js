import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('../config/env.js', () => ({
  NVIDIA_API_KEY: '', GROQ_API_KEY: 'groq-test', GEMINI_API_KEY: '', OPENROUTER_API_KEY: 'openrouter-test', CEREBRAS_API_KEY: '', MISTRAL_API_KEY: ''
}));

import { initModelRegistry, getConfiguredProviders, resetModelRegistryForTests, runLlm } from '../services/llm.service.js';
import { resetLlmState } from '../services/llm-failover.service.js';

const REGISTRY = { version: 1, fetchedAt: new Date().toISOString(), providers: { groq: [{ model: 'openai/gpt-oss-120b' }], openrouter: [{ model: 'meta-llama/llama-3.3-70b-instruct' }] } };
const makeStore = (cooldown = null) => {
  const data = new Map([['llm_model_registry', REGISTRY]]);
  if (cooldown) data.set('llm_billing_cooldown_openrouter', cooldown);
  return { data, get: vi.fn(async key => data.get(key) ?? null), set: vi.fn(async (key, value) => { data.set(key, value); }) };
};

afterEach(() => { resetModelRegistryForTests(); resetLlmState(); vi.unstubAllGlobals(); });

describe('provider billing cooldown survives scanner restarts', () => {
  it('skips an OpenRouter account with a stored 402 cooldown but leaves Groq available', async () => {
    const store = makeStore(new Date(Date.now() + 60 * 60_000).toISOString());
    await initModelRegistry({ store });
    const providers = getConfiguredProviders();
    expect(providers.some(p => p.url.includes('openrouter.ai'))).toBe(false);
    expect(providers.some(p => p.url.includes('groq.com'))).toBe(true);
  });

  it('persists a new 402 before falling back, and reloads it in the next process', async () => {
    const store = makeStore();
    await initModelRegistry({ store });
    vi.stubGlobal('fetch', vi.fn(async url => url.includes('openrouter.ai')
      ? { ok: false, status: 402, statusText: 'Payment Required', headers: new Headers() }
      : { ok: true, status: 200, headers: new Headers(), json: async () => ({ choices: [{ message: { content: 'fallback' } }] }) }));
    expect(await runLlm('system', 'user', { quality: true })).toBe('fallback');
    expect(store.data.has('llm_billing_cooldown_openrouter')).toBe(true);
    resetModelRegistryForTests();
    resetLlmState();
    await initModelRegistry({ store });
    expect(getConfiguredProviders().some(p => p.url.includes('openrouter.ai'))).toBe(false);
  });
});
