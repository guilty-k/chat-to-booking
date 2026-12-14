import { BookingTools } from '../booking/booking.tools';
import { EstimateTools } from '../outbox/estimate.tools';
import { ToolRegistry } from '../tools/tool-registry';
import { SYSTEM_PROMPT } from './turn.service';

describe('시스템 프롬프트', () => {
  it('등록된 tool을 모두 안내한다', () => {
    const registry = new ToolRegistry(undefined as never);
    new BookingTools(registry).onModuleInit();
    new EstimateTools(registry, undefined as never).onModuleInit();
    const names = registry.specs().map((s) => s.name);
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) expect(SYSTEM_PROMPT).toContain(name);
  });
});
