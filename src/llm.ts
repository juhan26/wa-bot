import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { config } from './config.js';
import { tools, toolMap } from './tools.js';

export type ContentBlock =
  | { type: 'text'; text: string }
  | {
      type: 'image';
      source: { type: 'base64'; media_type: string; data: string };
    }
  | {
      type: 'document';
      source: { type: 'base64'; media_type: 'application/pdf'; data: string };
    };

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: ContentBlock[] | string | any[];
}

const MAX_ITERATIONS = 8;

// --- Anthropic provider ---

function createAnthropicClient() {
  const opts: any = { apiKey: config.llmApiKey };
  if (config.llmBaseUrl) opts.baseURL = config.llmBaseUrl;
  return new Anthropic(opts);
}

const anthropicToolDefs = tools.map((t) => ({
  name: t.name,
  description: t.description,
  input_schema: t.input_schema,
}));

async function askAnthropic(
  jid: string,
  messages: ChatMessage[],
  systemExtra?: string,
): Promise<{ reply: string; finalMessages: ChatMessage[] }> {
  const client = createAnthropicClient();
  const working: any[] = messages.map((m) => ({ role: m.role, content: m.content }));
  const system = systemExtra
    ? `${config.systemPrompt}\n\n${systemExtra}`
    : config.systemPrompt;

  for (let i = 0; i < MAX_ITERATIONS; i++) {
    const resp = await client.messages.create({
      model: config.llmModel,
      max_tokens: 4096,
      system,
      tools: anthropicToolDefs as any,
      messages: working,
    });
    working.push({ role: 'assistant', content: resp.content });

    if (resp.stop_reason !== 'tool_use') {
      const text = resp.content
        .filter((b: any) => b.type === 'text')
        .map((b: any) => b.text)
        .join('\n')
        .trim();
      return { reply: text || '(kosong)', finalMessages: working };
    }

    const toolUses = resp.content.filter((b: any) => b.type === 'tool_use');
    const toolResults: any[] = [];
    for (const tu of toolUses as any[]) {
      const tool = toolMap.get(tu.name);
      let result: string;
      if (!tool) {
        result = JSON.stringify({ error: `unknown tool: ${tu.name}` });
      } else {
        try {
          result = await tool.handler(jid, tu.input || {});
        } catch (err: any) {
          result = JSON.stringify({ error: err?.message || String(err) });
        }
      }
      console.log(`[tool] ${tu.name}(${JSON.stringify(tu.input).slice(0, 80)}) => ${result.slice(0, 120)}`);
      toolResults.push({
        type: 'tool_result',
        tool_use_id: tu.id,
        content: result,
      });
    }
    working.push({ role: 'user', content: toolResults });
  }

  return {
    reply: 'Maaf, saya kebanyakan loop tool. Coba ulangi pertanyaannya.',
    finalMessages: working,
  };
}

// --- OpenAI-compatible provider ---

function createOpenAIClient() {
  return new OpenAI({
    apiKey: config.llmApiKey,
    baseURL: config.llmBaseUrl || 'https://api.openai.com/v1',
  });
}

const openaiToolDefs: OpenAI.Chat.Completions.ChatCompletionTool[] = tools.map((t) => ({
  type: 'function' as const,
  function: {
    name: t.name,
    description: t.description,
    parameters: t.input_schema,
  },
}));

function convertToOpenAIMessages(
  messages: ChatMessage[],
  system: string,
): OpenAI.Chat.Completions.ChatCompletionMessageParam[] {
  const result: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    { role: 'system', content: system },
  ];

  for (const msg of messages) {
    if (msg.role === 'user') {
      if (typeof msg.content === 'string') {
        result.push({ role: 'user', content: msg.content });
      } else if (Array.isArray(msg.content)) {
        const parts: OpenAI.Chat.Completions.ChatCompletionContentPart[] = [];
        for (const block of msg.content) {
          if (block.type === 'text') {
            parts.push({ type: 'text', text: block.text });
          } else if (block.type === 'image') {
            parts.push({
              type: 'image_url',
              image_url: {
                url: `data:${block.source.media_type};base64,${block.source.data}`,
              },
            });
          } else if (block.type === 'document') {
            // OpenAI doesn't natively support PDF blocks, send as text note
            parts.push({
              type: 'text',
              text: '[PDF document attached - base64 content omitted for compatibility]',
            });
          }
        }
        result.push({ role: 'user', content: parts });
      }
    } else if (msg.role === 'assistant') {
      if (typeof msg.content === 'string') {
        result.push({ role: 'assistant', content: msg.content });
      } else if (Array.isArray(msg.content)) {
        // Extract text from content blocks
        const text = msg.content
          .filter((b: any) => b.type === 'text')
          .map((b: any) => b.text)
          .join('\n');
        if (text) {
          result.push({ role: 'assistant', content: text });
        }
      }
    }
  }

  return result;
}

async function askOpenAI(
  jid: string,
  messages: ChatMessage[],
  systemExtra?: string,
): Promise<{ reply: string; finalMessages: ChatMessage[] }> {
  const client = createOpenAIClient();
  const system = systemExtra
    ? `${config.systemPrompt}\n\n${systemExtra}`
    : config.systemPrompt;

  const working = convertToOpenAIMessages(messages, system);

  for (let i = 0; i < MAX_ITERATIONS; i++) {
    const resp = await client.chat.completions.create({
      model: config.llmModel,
      max_tokens: 4096,
      messages: working,
      tools: openaiToolDefs,
    });

    const choice = resp.choices[0];
    if (!choice) {
      return { reply: '(kosong)', finalMessages: messages };
    }

    const assistantMsg = choice.message;
    working.push(assistantMsg as any);

    if (choice.finish_reason !== 'tool_calls' || !assistantMsg.tool_calls?.length) {
      const text = assistantMsg.content?.trim() || '(kosong)';
      return { reply: text, finalMessages: messages };
    }

    // Process tool calls
    for (const tc of assistantMsg.tool_calls) {
      if (tc.type !== 'function') continue;
      const fn = tc.function;
      const tool = toolMap.get(fn.name);
      let result: string;
      if (!tool) {
        result = JSON.stringify({ error: `unknown tool: ${fn.name}` });
      } else {
        try {
          const input = JSON.parse(fn.arguments || '{}');
          result = await tool.handler(jid, input);
        } catch (err: any) {
          result = JSON.stringify({ error: err?.message || String(err) });
        }
      }
      console.log(`[tool] ${fn.name}(${fn.arguments.slice(0, 80)}) => ${result.slice(0, 120)}`);
      working.push({
        role: 'tool' as const,
        tool_call_id: tc.id,
        content: result,
      });
    }
  }

  return {
    reply: 'Maaf, saya kebanyakan loop tool. Coba ulangi pertanyaannya.',
    finalMessages: messages,
  };
}

// --- Public API ---

export async function askLLM(
  jid: string,
  messages: ChatMessage[],
  systemExtra?: string,
): Promise<{ reply: string; finalMessages: ChatMessage[] }> {
  if (config.llmProvider === 'anthropic') {
    return askAnthropic(jid, messages, systemExtra);
  }
  return askOpenAI(jid, messages, systemExtra);
}
