import { getEnv } from '../../config/env.js';
import { GEMINI_TOOL_DECLARATIONS } from './support.tools.js';

export interface LlmFunctionCall {
  name: string;
  args: Record<string, unknown>;
}

export interface LlmMessagePart {
  text?: string;
  thoughtSignature?: string;
  functionCall?: LlmFunctionCall;
  functionResponse?: {
    name: string;
    response: Record<string, unknown>;
  };
}

export interface LlmContent {
  role: 'user' | 'model';
  parts: LlmMessagePart[];
}

export interface LlmClient {
  generate(input: {
    systemPrompt: string;
    contents: LlmContent[];
    timeoutMs: number;
  }): Promise<{
    text?: string;
    functionCalls: LlmFunctionCall[];
    rawParts?: LlmMessagePart[];
  }>;
}

export class GeminiLlmClient implements LlmClient {
  async generate(input: {
    systemPrompt: string;
    contents: LlmContent[];
    timeoutMs: number;
  }): Promise<{ text?: string; functionCalls: LlmFunctionCall[]; rawParts?: LlmMessagePart[] }> {
    const env = getEnv();
    if (!env.GEMINI_API_KEY) {
      throw new Error('GEMINI_API_KEY is not configured');
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), input.timeoutMs);

    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        env.GEMINI_MODEL,
      )}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;

      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: input.systemPrompt }],
          },
          contents: input.contents,
          tools: [{ functionDeclarations: GEMINI_TOOL_DECLARATIONS }],
          generationConfig: {
            temperature: 0.1,
            maxOutputTokens: 300,
          },
        }),
      });

      if (!res.ok) {
        throw new Error(`Gemini API returned HTTP ${res.status}`);
      }

      const data = (await res.json()) as {
        candidates?: Array<{
          content?: { parts?: LlmMessagePart[] };
        }>;
      };

      const parts = data.candidates?.[0]?.content?.parts ?? [];
      const functionCalls: LlmFunctionCall[] = [];
      const texts: string[] = [];

      for (const part of parts) {
        if (part.functionCall?.name) {
          functionCalls.push({
            name: part.functionCall.name,
            args: part.functionCall.args ?? {},
          });
        }
        if (typeof part.text === 'string' && part.text.trim().length > 0) {
          texts.push(part.text.trim());
        }
      }

      return {
        ...(texts.length > 0 ? { text: texts.join('\n') } : {}),
        functionCalls,
        rawParts: parts,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
