import dotenv from 'dotenv';
dotenv.config({ override: true });

export const config = {
  llmProvider: (process.env.LLM_PROVIDER || 'openai') as 'openai' | 'anthropic',
  llmBaseUrl: process.env.LLM_BASE_URL,
  llmApiKey: requireEnv('LLM_API_KEY'),
  llmModel: process.env.LLM_MODEL || 'gpt-4o',
  botName: process.env.BOT_NAME || 'Claude',
  systemPrompt:
    process.env.SYSTEM_PROMPT ||
    'Kamu adalah AI Executive Assistant di WhatsApp.',
  allowedJids: (process.env.ALLOWED_JIDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  maxHistory: parseInt(process.env.MAX_HISTORY || '20', 10),
  authDir: process.env.AUTH_DIR || './auth_info',
};

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing env: ${name}`);
  return v;
}
