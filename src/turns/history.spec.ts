import { toApiMessages } from '../llm/anthropic.provider';
import { LlmMessage } from '../llm/types';
import { findDanglingToolCalls, repairHistory } from './turn.service';

/** Messages API 규칙: tool_use가 있는 assistant 메시지 바로 다음 user 메시지에 그 id의 tool_result가 모두 있어야 한다. */
function expectToolPairs(messages: LlmMessage[]) {
  const api = toApiMessages(messages);
  api.forEach((m, i) => {
    if (m.role !== 'assistant' || !Array.isArray(m.content)) return;
    const uses = m.content.filter((b) => b.type === 'tool_use').map((b) => (b as { id: string }).id);
    if (uses.length === 0) return;
    const next = api[i + 1];
    expect(next?.role).toBe('user');
    const results = Array.isArray(next.content)
      ? next.content.filter((b) => b.type === 'tool_result').map((b) => (b as { tool_use_id: string }).tool_use_id)
      : [];
    expect(results.sort()).toEqual([...uses].sort());
  });
}

describe('끊긴 tool call 메우기', () => {
  const call = (id: string) => ({ id, name: 'search_services', args: { query: 'x' } });
  const broken: LlmMessage[] = [
    { role: 'user', text: '집이 엉망이에요' },
    { role: 'assistant', text: '찾아볼게요.', toolCalls: [call('a'), call('b')] },
    { role: 'tool', toolCallId: 'a', name: 'search_services', result: { services: [] } },
    // b의 결과 없이 턴이 끊겼다.
    { role: 'user', text: '다시 해 주세요' },
  ];

  it('결과 없는 tool call을 찾는다', () => {
    expect(findDanglingToolCalls(broken).map((c) => c.id)).toEqual(['b']);
    expect(findDanglingToolCalls(broken.slice(0, 3)).map((c) => c.id)).toEqual(['b']);
    expect(findDanglingToolCalls([broken[0], broken[3]])).toEqual([]);
  });

  it('그대로 넘기면 tool_use/tool_result 짝이 깨지고, 메우면 맞는다', () => {
    expect(() => expectToolPairs(broken)).toThrow();
    const fixed = repairHistory(broken, () => ({ error: 'not_executed' }));
    expect(fixed).toHaveLength(5);
    expect(fixed[3]).toEqual({ role: 'tool', toolCallId: 'b', name: 'search_services', result: { error: 'not_executed' } });
    expect(fixed[4]).toEqual(broken[3]);
    expectToolPairs(fixed);
  });

  it('결과가 모두 있으면 그대로 둔다', () => {
    const ok = repairHistory(broken.slice(0, 3).concat([{ role: 'tool', toolCallId: 'b', name: 'search_services', result: {} }]), () => {
      throw new Error('불리면 안 된다');
    });
    expect(ok).toHaveLength(4);
    expectToolPairs(ok);
  });
});
