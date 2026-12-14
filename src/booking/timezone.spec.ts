import { ensureSlots } from './booking.tools';
import { kstLabel } from './kst';

/** 프로세스 시간대(TZ)를 바꿔 돌려도 같은 결과여야 한다(CI는 다른 TZ로 한 번 더 돈다). */
describe('시간대와 무관한 시각 계산', () => {
  it('한국 시간 자정 직후에 만들면 그날(한국 날짜)의 9시부터 슬롯이 생긴다', async () => {
    const params: unknown[][] = [];
    const c = { query: async (_sql: string, p: unknown[]) => void params.push(p) } as never;
    // 2026-12-15 00:30 KST = 2026-12-14 15:30 UTC
    await ensureSlots(c, 'svc', new Date('2026-12-14T15:30:00Z'));
    const starts = params.map((p) => (p[2] as Date).toISOString());
    expect(starts[0]).toBe('2026-12-15T00:00:00.000Z'); // 12월 15일 9시 KST
    expect(starts).toContain('2026-12-15T04:00:00.000Z'); // 13시
    expect(starts).not.toContain('2026-12-14T00:00:00.000Z');
  });

  it('한국 시간 표기는 서버 시간대와 상관없이 같다', () => {
    expect(kstLabel(new Date('2026-12-15T00:00:00Z'))).toBe('12월 15일 (화) 오전 9시');
    expect(kstLabel(new Date('2026-12-15T07:00:00Z'))).toBe('12월 15일 (화) 오후 4시');
    expect(kstLabel(new Date('2026-12-31T15:30:00Z'))).toBe('1월 1일 (금) 오전 0시 30분');
  });
});
