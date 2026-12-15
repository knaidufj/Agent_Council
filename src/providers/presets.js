// Free cloud AI services the app knows about. All of them speak the
// OpenAI chat format, so one adapter covers them all. Model lists are
// loaded live from each service, because they change often.

const PRESETS = {
  nvidia: {
    name: 'NVIDIA Build',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    keyUrl: 'https://build.nvidia.com/settings/api-keys',
    note: 'Open models (Llama, Qwen, DeepSeek, Nemotron…) on NVIDIA DGX Cloud GPUs. Free with an NVIDIA Developer account.',
  },
  gemini: {
    name: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    keyUrl: 'https://aistudio.google.com/apikey',
    note: 'Google\'s Gemini models. Free tier with daily limits; Google may use free-tier data to improve its products.',
  },
  groq: {
    name: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    keyUrl: 'https://console.groq.com/keys',
    note: 'Very fast open models. Free tier limited per model per minute and per day.',
  },
  openrouter: {
    name: 'OpenRouter (free models)',
    baseUrl: 'https://openrouter.ai/api/v1',
    keyUrl: 'https://openrouter.ai/keys',
    note: 'Many providers behind one key. Only models ending in ":free" are listed, so nothing is charged.',
    modelFilter: (id) => id.endsWith(':free'),
  },
  cerebras: {
    name: 'Cerebras',
    baseUrl: 'https://api.cerebras.ai/v1',
    keyUrl: 'https://cloud.cerebras.ai/',
    note: 'Fast open models with a free daily allowance.',
  },
  custom: {
    name: 'Custom (OpenAI-compatible)',
    baseUrl: '',
    keyUrl: '',
    note: 'Any OpenAI-compatible server: a rented GPU, a friend\'s PC running Ollama (use http://their-ip:11434/v1), LM Studio, vLLM…',
  },
};

// Rough strength guess from a model's name, 1 (small) to 10 (frontier). You can override it in the app.
function guessPower(id) {
  const s = id.toLowerCase();
  if (/embed|whisper|tts|guard|rerank|moderation|vision-only|clip/.test(s)) return 0;
  if (/(^|[-/])pro([-.]|$)|ultra|opus|405b|671b|deepseek-(v3|v4|r1)|kimi|qwen3?[.-]?(235|480)|nemotron.*(ultra|super)|gpt-oss-120b/.test(s)) return 9;
  const m = s.match(/(\d+(?:\.\d+)?)b\b/);
  if (m) {
    const b = parseFloat(m[1]);
    return b >= 200 ? 9 : b >= 65 ? 8 : b >= 27 ? 7 : b >= 13 ? 6 : b >= 7 ? 5 : b >= 3 ? 3 : 2;
  }
  if (/flash-lite|mini|nano|small|lite/.test(s)) return 5;
  if (/flash|haiku|turbo/.test(s)) return 7;
  return 6;
}

module.exports = { PRESETS, guessPower };
