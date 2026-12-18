export const FAST_MODEL = 'openai/gpt-oss-20b';
export const PLANNING_MODEL = 'openai/gpt-oss-120b';

type Message = { role: string; content: string };

/** Keep routine requests fast; reserve the larger model for multi-step planning. */
export function modelOrder(messages: readonly Message[]): readonly string[] {
  const users = messages.filter((m) => m.role === 'user');
  const question = users[users.length - 1]?.content.toLowerCase() ?? '';
  const previous = users[users.length - 2]?.content.toLowerCase() ?? '';
  const complex = /\b(compare|comparison|forecast|projection|projected|retirement|portfolio|strategy|strategies|optimi[sz]e|analyse|analy[sz]e|analysis|detailed|long.term|debt payoff|multiple goals|financial plan|payment plan)\b/i;
  const followUp = /^(why|explain|continue|what about|how about|and if|aur|kyun|kaise)\b/i;
  return question.length > 500 || complex.test(question) || (followUp.test(question) && complex.test(previous))
    ? [PLANNING_MODEL, FAST_MODEL]
    : [FAST_MODEL, PLANNING_MODEL];
}

type CompletionRequest = {
  key: string;
  messages: readonly Message[];
  instruction: string;
  stream: boolean;
  fetchImpl?: typeof fetch;
};

/** Retry once before sending any response bytes to the client. */
export async function routedCompletion(options: CompletionRequest): Promise<Response | null> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const models = modelOrder(options.messages);
  let lastResponse: Response | null = null;
  for (const model of models) {
    try {
      const response = await fetchImpl('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + options.key, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          service_tier: 'on_demand',
          response_format: { type: 'json_object' },
          stream: options.stream,
          max_completion_tokens: 1800,
          messages: [{ role: 'system', content: options.instruction }, ...options.messages],
        }),
        signal: AbortSignal.timeout(25000),
      });
      if (response.ok) return response;
      const retryable = [404, 429, 502, 503, 504].includes(response.status);
      if (!retryable || model === models[models.length - 1]) return response;
      lastResponse = response;
      await response.body?.cancel().catch(() => undefined);
    } catch {
      // A network failure before response headers can use the other model once.
    }
  }
  return lastResponse?.status === 429 ? new Response(null, { status: 429 }) : null;
}
