import { parseAssistantReply } from '@/features/assistant/groqAssistant';

it('accepts only supported, well-formed proposed actions', () => {
  expect(
    parseAssistantReply(
      '{"reply":"Ready","action":{"type":"goal","amount":"80000","name":"IELTS","account":-1,"category":-1}}',
    ).action?.type,
  ).toBe('goal');
  expect(() =>
    parseAssistantReply(
      '{"reply":"Ready","action":{"type":"transfer","amount":"1","name":"x","account":0,"category":0}}',
    ),
  ).toThrow();
  expect(() =>
    parseAssistantReply(
      '{"reply":"Ready","action":{"type":"expense","amount":"-1","name":"x","account":0,"category":0}}',
    ),
  ).toThrow();
});
