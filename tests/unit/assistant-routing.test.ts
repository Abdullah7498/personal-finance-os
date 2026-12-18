import { FAST_MODEL, PLANNING_MODEL, modelOrder, routedCompletion } from '../../supabase/functions/finance-assistant/routing';

const user = (content: string) => [{ role: 'user', content }];

it('routes routine actions to the fast model and complex planning to the larger model', () => {
  expect(modelOrder(user('Record 500 for groceries'))).toEqual([FAST_MODEL, PLANNING_MODEL]);
  expect(modelOrder(user('Compare debt payoff strategies for retirement'))).toEqual([PLANNING_MODEL, FAST_MODEL]);
  expect(modelOrder([
    ...user('Create a financial plan'),
    { role: 'assistant', content: 'Here is the plan.' },
    ...user('What about next year?'),
  ])[0]).toBe(PLANNING_MODEL);
});

it('falls back once on a rate limit and keeps streaming enabled', async () => {
  const fetchImpl = jest.fn()
    .mockResolvedValueOnce(new Response('limited', { status: 429 }))
    .mockResolvedValueOnce(new Response('data: [DONE]\n\n', { status: 200 }));
  const result = await routedCompletion({
    key: 'test', messages: user('Record groceries'), instruction: 'test', stream: true,
    fetchImpl: fetchImpl as typeof fetch,
  });
  expect(result?.status).toBe(200);
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  const requests = fetchImpl.mock.calls.map(([, init]) => JSON.parse(init.body));
  expect(requests.map((r) => r.model)).toEqual([FAST_MODEL, PLANNING_MODEL]);
  expect(requests.every((r) => r.stream && r.service_tier === 'on_demand')).toBe(true);
});

it('does not retry invalid credentials or billing failures', async () => {
  for (const status of [401, 402, 403]) {
    const fetchImpl = jest.fn().mockResolvedValue(new Response('denied', { status }));
    const result = await routedCompletion({
      key: 'test', messages: user('Hello'), instruction: 'test', stream: false,
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(result?.status).toBe(status);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  }
});

it('reports exhausted limits and handles a network failure before headers', async () => {
  const limited = jest.fn().mockResolvedValue(new Response('limited', { status: 429 }));
  const options = { key: 'test', messages: user('Hello'), instruction: 'test', stream: false };
  expect((await routedCompletion({ ...options, fetchImpl: limited as typeof fetch }))?.status).toBe(429);
  expect(limited).toHaveBeenCalledTimes(2);
  const flaky = jest.fn().mockRejectedValueOnce(new Error('network'))
    .mockResolvedValueOnce(new Response('ok'));
  expect((await routedCompletion({ ...options, fetchImpl: flaky as typeof fetch }))?.status).toBe(200);
});
