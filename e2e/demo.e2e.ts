import { expect, Page, test } from '@playwright/test';

/** 메시지를 보내고 턴이 끝날 때까지(스트림 응답이 닫힐 때까지) 기다린다. */
async function send(page: Page, text: string) {
  const res = page.waitForResponse((r) => r.request().method() === 'POST' && /\/conversations\/[^/]+\/turns$/.test(r.url()));
  await page.locator('#input').fill(text);
  await page.locator('#send').click();
  await (await res).finished();
  await expect(page.locator('#turn-state')).toHaveText('');
}

/** 화면이 들고 있는 대화 토큰으로 기록을 읽는다(화면에는 슬롯 ID·시각이 다 보이지 않으므로). */
function messages(page: Page): Promise<Array<{ role: string; content: any }>> {
  return page.evaluate(async () => {
    // 데모 화면의 전역 상태(public/index.html의 state)
    const s = (globalThis as any).eval('state');
    const r = await fetch(`/conversations/${s.conv}/messages`, { headers: { authorization: 'Bearer ' + s.token } });
    return (await r.json()) as Array<{ role: string; content: any }>;
  });
}

async function slotHours(page: Page): Promise<number[]> {
  const tool = (await messages(page)).filter((m) => m.role === 'tool' && m.content.name === 'list_slots').at(-1)!;
  return tool.content.result.slots.map((s: { startsAt: string }) => new Date(new Date(s.startsAt).getTime() + 9 * 3600_000).getUTCHours());
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#chat .note').first()).toContainText('새 대화');
});

test('홀드 카드에서 확정하고, 대화로 시간을 바꾸면 변경 카드를 확정해 원래 예약 카드가 취소된다', async ({ page }) => {
  await send(page, '집이 너무 엉망이에요');
  const hours = await slotHours(page);
  await send(page, `${hours[0]}시로 할게요, 종로구 율곡로 6`);

  const first = page.locator('.card').first();
  await expect(first).toContainText('예약 홀드');
  await expect(first.locator('.left')).toContainText('남음');
  await first.getByRole('button', { name: '예약 확정' }).click();
  await expect(first.locator('.st')).toHaveText('확정됨');

  const other = hours.find((h) => h !== hours[0])!;
  await send(page, `${other}시로 바꿔 주세요`);
  const change = page.locator('.card').nth(1);
  await expect(change).toContainText('예약 변경 홀드');
  await expect(change.locator('.info')).toContainText('→');
  await expect(change.locator('.info')).toContainText('확정하면 원래 예약은 취소');
  await change.getByRole('button', { name: '예약 확정' }).click();
  await expect(change.locator('.st')).toHaveText('확정됨');
  await expect(first.locator('.st')).toHaveText('새 시간으로 변경되어 취소됨');
});

test('연결을 끊었다가 이어받으면 응답이 빠짐도 중복도 없이 이어진다', async ({ page }) => {
  await page.locator('#input').fill('[[slow]] 길게 말해 주세요');
  await page.locator('#send').click();
  const bot = page.locator('#chat .bot').last();
  await expect(bot).not.toHaveText('');
  await page.locator('#btn-drop').click();
  await expect(page.locator('#chat')).toContainText('연결을 끊었습니다');
  const cut = (await bot.textContent())!;
  await page.waitForTimeout(500); // 끊긴 동안에도 서버는 계속 만든다.
  await page.locator('#btn-resume').click();
  await expect(page.locator('#turn-state')).toHaveText('', { timeout: 30_000 });

  // 한 턴에 모델 호출이 여러 번(tool 앞뒤)이면 응답 글도 여러 개다. 화면에 보인 글을 이어 붙이면 저장된 글과 같아야 한다.
  const stored = (await messages(page))
    .filter((m) => m.role === 'assistant')
    .map((m) => m.content.text as string)
    .join('');
  const shown = (await page.locator('#chat .bot').allTextContents()).join('');
  expect(stored.startsWith(cut)).toBe(true);
  expect(stored.length).toBeGreaterThan(cut.length);
  expect(shown).toBe(stored);
});

test('현장 견적을 요청하면 업체 전달 뒤 알림 말풍선이 뜬다', async ({ page }) => {
  await send(page, '이사 청소 현장 견적 받고 싶어요, 종로구 율곡로 1');
  await expect(page.locator('#chat .notice')).toContainText('🔔', { timeout: 15_000 });
});
