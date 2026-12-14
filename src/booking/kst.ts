const FMT = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul',
  month: 'numeric',
  day: 'numeric',
  weekday: 'short',
  hour: 'numeric',
  minute: 'numeric',
  hour12: true,
});

/**
 * 고객에게 말할 한국 시간 표기("12월 15일 (화) 오전 9시"). 서버 시간대와 상관없이 Asia/Seoul로 만든다.
 * tool 결과의 ISO(UTC) 시각만 주면 모델이 UTC 시각을 그대로 읽어 안내할 수 있어 함께 넘긴다.
 */
export function kstLabel(d: Date): string {
  const p = Object.fromEntries(FMT.formatToParts(d).map((x) => [x.type, x.value]));
  const minute = p.minute && p.minute !== '00' ? ` ${Number(p.minute)}분` : '';
  const hour = Number(p.hour) % 12 === 0 && p.dayPeriod === '오후' ? 12 : Number(p.hour) % 12;
  return `${Number(p.month)}월 ${Number(p.day)}일 (${p.weekday}) ${p.dayPeriod} ${hour}시${minute}`;
}
