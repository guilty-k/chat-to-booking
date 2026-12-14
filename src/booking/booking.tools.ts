import { kstLabel } from './kst';
import { Injectable, OnModuleInit } from '@nestjs/common';
import { PoolClient } from 'pg';
import { Tool, ToolInputError, ToolRegistry } from '../tools/tool-registry';

export const HOLD_SECONDS = () => Number(process.env.BOOKING_HOLD_SECONDS ?? 600);
const SLOT_HOURS_KST = [9, 13, 16];
const SLOT_CAPACITY = 2;
const DAYS_AHEAD = 3;

function str(args: Record<string, unknown>, key: string, max = 200): string {
  const v = args[key];
  if (typeof v !== 'string' || v.trim() === '' || v.length > max) {
    throw new ToolInputError(`invalid_argument:${key}`);
  }
  return v.trim();
}

/** 오늘부터 며칠 치 슬롯을 필요할 때 만든다(데모가 언제 돌든 빈 시간이 있게). */
export async function ensureSlots(c: PoolClient, serviceId: string, now = new Date()): Promise<void> {
  const kstToday = new Date(now.getTime() + 9 * 3600_000);
  for (let d = 0; d <= DAYS_AHEAD; d++) {
    for (const h of SLOT_HOURS_KST) {
      const startsAt = new Date(
        Date.UTC(kstToday.getUTCFullYear(), kstToday.getUTCMonth(), kstToday.getUTCDate() + d, h - 9),
      );
      const id = `${serviceId}_${startsAt.toISOString().slice(0, 13).replace(/[-T]/g, '')}`;
      await c.query(
        `INSERT INTO slots (id, service_id, starts_at, capacity) VALUES ($1, $2, $3, $4)
         ON CONFLICT DO NOTHING`,
        [id, serviceId, startsAt, SLOT_CAPACITY],
      );
    }
  }
}

@Injectable()
export class BookingTools implements OnModuleInit {
  constructor(private readonly registry: ToolRegistry) {}

  onModuleInit(): void {
    for (const t of [
      this.searchServices,
      this.listSlots,
      this.holdBooking,
      this.listBookings,
      this.cancelBooking,
      this.rescheduleBooking,
    ])
      this.registry.register(t);
  }

  readonly searchServices: Tool = {
    spec: {
      name: 'search_services',
      description: '고객이 설명한 상황(자연어)에 맞는 홈서비스를 찾는다.',
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string', description: '고객이 한 말 또는 핵심어' } },
        required: ['query'],
      },
    },
    run: async (args, _ctx, c) => {
      const query = str(args, 'query', 2000);
      // 순서: 맞은 키워드 수 → 맞은 키워드 글자 수 합(더 구체적인 말이 이긴다) → 가격.
      // "에어컨 청소"에서 에어컨(3자)이 청소(2자)를 이긴다. 가격은 앞의 두 기준이 같을 때만 본다.
      const rows = await c.query<{
        id: string;
        name: string;
        base_price: number;
        duration_min: number;
        matched: string[];
      }>(
        `SELECT id, name, base_price, duration_min, matched
         FROM services s,
              LATERAL (SELECT coalesce(array_agg(k ORDER BY char_length(k) DESC, k), '{}') AS matched
                       FROM unnest(s.keywords) k WHERE strpos($1, k) > 0) m
         WHERE cardinality(matched) > 0
         ORDER BY cardinality(matched) DESC,
                  (SELECT sum(char_length(k)) FROM unnest(matched) k) DESC,
                  base_price
         LIMIT 3`,
        [query],
      );
      return {
        services: rows.rows.map((r) => ({
          id: r.id,
          name: r.name,
          basePrice: r.base_price,
          durationMin: r.duration_min,
          matched: r.matched,
        })),
      };
    },
  };

  readonly listSlots: Tool = {
    spec: {
      name: 'list_slots',
      description: '서비스의 가까운 예약 가능 시간을 보여 준다.',
      inputSchema: {
        type: 'object',
        properties: { serviceId: { type: 'string' } },
        required: ['serviceId'],
      },
    },
    run: async (args, _ctx, c) => {
      const serviceId = str(args, 'serviceId');
      const svc = await c.query('SELECT 1 FROM services WHERE id = $1', [serviceId]);
      if (svc.rowCount === 0) throw new ToolInputError('unknown_service');
      await ensureSlots(c, serviceId);
      const rows = await c.query<{ id: string; starts_at: Date; remaining: number }>(
        `SELECT id, starts_at, capacity - reserved AS remaining FROM slots
         WHERE service_id = $1 AND starts_at > now() + interval '2 hours' AND reserved < capacity
         ORDER BY starts_at LIMIT 6`,
        [serviceId],
      );
      return {
        serviceId,
        slots: rows.rows.map((r) => ({
          id: r.id,
          startsAt: r.starts_at.toISOString(),
          startsAtKst: kstLabel(r.starts_at),
          remaining: r.remaining,
        })),
      };
    },
  };

  readonly holdBooking: Tool = {
    spec: {
      name: 'hold_booking',
      description:
        '고객이 고른 시간에 자리를 잠시 잡아 둔다(홀드). 확정은 하지 않는다. 고객이 직접 확정해야 예약이 완료된다.',
      inputSchema: {
        type: 'object',
        properties: {
          serviceId: { type: 'string' },
          slotId: { type: 'string' },
          address: { type: 'string' },
        },
        required: ['serviceId', 'slotId', 'address'],
      },
    },
    run: async (args, ctx, c) => {
      const serviceId = str(args, 'serviceId');
      const slotId = str(args, 'slotId');
      const address = str(args, 'address');
      // 슬롯 행을 잠가 같은 슬롯에 대한 홀드를 줄 세운다. 정원 검사와 증가가 한 덩어리가 된다.
      const slot = await c.query<{ service_id: string; starts_at: Date; capacity: number; reserved: number }>(
        'SELECT service_id, starts_at, capacity, reserved FROM slots WHERE id = $1 FOR UPDATE',
        [slotId],
      );
      const s = slot.rows[0];
      if (!s || s.service_id !== serviceId) throw new ToolInputError('unknown_slot');
      if (s.starts_at.getTime() < Date.now()) return { status: 'unavailable', reason: 'past_slot' };
      if (s.reserved >= s.capacity) return { status: 'unavailable', reason: 'sold_out' };

      const price = await c.query<{ base_price: number }>('SELECT base_price FROM services WHERE id = $1', [
        serviceId,
      ]);
      await c.query('UPDATE slots SET reserved = reserved + 1 WHERE id = $1', [slotId]);
      const holdSeconds = HOLD_SECONDS();
      const b = await c.query<{ id: string; hold_expires_at: Date }>(
        `INSERT INTO bookings (conversation_id, service_id, slot_id, address, price, status, hold_expires_at)
         VALUES ($1, $2, $3, $4, $5, 'held', now() + make_interval(secs => $6))
         RETURNING id, hold_expires_at`,
        [ctx.conversationId, serviceId, slotId, address, price.rows[0].base_price, holdSeconds],
      );
      return {
        status: 'held',
        bookingId: b.rows[0].id,
        startsAt: s.starts_at.toISOString(),
        startsAtKst: kstLabel(s.starts_at),
        price: price.rows[0].base_price,
        holdSeconds,
        holdExpiresAt: b.rows[0].hold_expires_at.toISOString(),
      };
    },
  };

  readonly listBookings: Tool = {
    spec: {
      name: 'list_bookings',
      description: '이 대화에서 잡은 예약을 최근 순으로 보여 준다. 취소·변경할 예약의 ID를 찾을 때 쓴다.',
      inputSchema: { type: 'object', properties: {} },
    },
    run: async (_args, ctx, c) => {
      const rows = await c.query<{
        id: string;
        service_id: string;
        status: string;
        starts_at: Date;
        hold_expires_at: Date;
        replaces_booking_id: string | null;
      }>(
        `SELECT b.id, b.service_id, b.status, s.starts_at, b.hold_expires_at, b.replaces_booking_id
         FROM bookings b JOIN slots s ON s.id = b.slot_id
         WHERE b.conversation_id = $1
         ORDER BY b.created_at DESC LIMIT 10`,
        [ctx.conversationId],
      );
      return {
        bookings: rows.rows.map((r) => ({
          id: r.id,
          serviceId: r.service_id,
          status: r.status,
          startsAt: r.starts_at.toISOString(),
          startsAtKst: kstLabel(r.starts_at),
          ...(r.status === 'held' ? { holdExpiresAt: r.hold_expires_at.toISOString() } : {}),
          ...(r.replaces_booking_id ? { replacesBookingId: r.replaces_booking_id } : {}),
        })),
      };
    },
  };

  /**
   * 홀드만 대화로 취소한다. 확정된 예약은 돈이 걸린 단계라 고객이 직접 취소 API를 부르게 돌려보낸다.
   * 원래 예약을 취소하면 진행 중인 변경 홀드도 같이 취소한다. 변경 홀드를 취소하면 변경만 취소된다.
   */
  readonly cancelBooking: Tool = {
    spec: {
      name: 'cancel_booking',
      description:
        '이 대화의 홀드(확정 전 예약)를 취소하고 자리를 돌려놓는다. 확정된 예약은 취소하지 않는다(고객이 직접 취소해야 한다).',
      inputSchema: {
        type: 'object',
        properties: { bookingId: { type: 'string' } },
        required: ['bookingId'],
      },
    },
    run: async (args, ctx, c) => {
      const bookingId = uuid(args, 'bookingId');
      // 잠금 순서: 원래 예약 → 변경 홀드 → 슬롯 (BookingService와 같다).
      const b = (
        await c.query<{ status: string; slot_id: string; replaces_booking_id: string | null }>(
          'SELECT status, slot_id, replaces_booking_id FROM bookings WHERE id = $1 AND conversation_id = $2 FOR UPDATE',
          [bookingId, ctx.conversationId],
        )
      ).rows[0];
      if (!b) throw new ToolInputError('unknown_booking');
      if (b.status === 'confirmed') {
        return {
          status: 'requires_customer_action',
          reason: 'confirmed_booking',
          bookingId,
          message: '확정된 예약은 고객이 직접 취소해야 합니다.',
        };
      }
      if (b.status !== 'held') return { status: 'already_closed', bookingId, bookingStatus: b.status };

      const cancelled = [bookingId];
      const pending = await c.query<{ id: string; slot_id: string }>(
        `SELECT id, slot_id FROM bookings WHERE replaces_booking_id = $1 AND status = 'held' FOR UPDATE`,
        [bookingId],
      );
      const slotIds = [b.slot_id, ...pending.rows.map((r) => r.slot_id)];
      cancelled.push(...pending.rows.map((r) => r.id));
      await lockSlots(c, slotIds);
      await c.query(`UPDATE bookings SET status = 'cancelled' WHERE id = ANY($1)`, [cancelled]);
      for (const id of slotIds) await c.query('UPDATE slots SET reserved = reserved - 1 WHERE id = $1', [id]);
      return { status: 'cancelled', bookingId, alsoCancelled: cancelled.slice(1) };
    },
  };

  /**
   * 예약 시간 변경. 원래 예약은 건드리지 않고 새 시간에 홀드를 잡아 원래 예약을 가리키게 한다.
   * 고객이 새 홀드를 확정하는 트랜잭션에서 원래 예약이 취소된다(BookingService.confirm).
   * 그래서 확정 전에 홀드가 만료되거나 취소돼도 원래 예약은 그대로 남는다.
   */
  readonly rescheduleBooking: Tool = {
    spec: {
      name: 'reschedule_booking',
      description:
        '이 대화의 예약을 다른 시간(다른 서비스의 슬롯도 가능)으로 바꾸기 위해 새 시간에 홀드를 잡는다. 고객이 새 홀드를 확정해야 바뀌고, 그때 원래 예약이 취소된다. 서비스가 바뀌면 가격도 그 서비스 가격으로 바뀐다(serviceChanged, previousPrice).',
      inputSchema: {
        type: 'object',
        properties: { bookingId: { type: 'string' }, slotId: { type: 'string' } },
        required: ['bookingId', 'slotId'],
      },
    },
    run: async (args, ctx, c) => {
      const givenId = uuid(args, 'bookingId');
      const slotId = str(args, 'slotId');

      // 변경 홀드를 다시 바꾸려 하면 그 홀드가 가리키는 원래 예약을 바꾼다. replaces_booking_id는 바뀌지 않는 값이라 잠그지 않고 읽는다.
      const given = (
        await c.query<{ status: string; replaces_booking_id: string | null }>(
          'SELECT status, replaces_booking_id FROM bookings WHERE id = $1 AND conversation_id = $2',
          [givenId, ctx.conversationId],
        )
      ).rows[0];
      if (!given) throw new ToolInputError('unknown_booking');
      const rootId = given.status === 'held' && given.replaces_booking_id ? given.replaces_booking_id : givenId;

      const root = (
        await c.query<{
          service_id: string;
          slot_id: string;
          address: string;
          status: string;
          hold_expires_at: Date;
          price: number;
        }>('SELECT service_id, slot_id, address, status, hold_expires_at, price FROM bookings WHERE id = $1 FOR UPDATE', [
          rootId,
        ])
      ).rows[0];
      const active = root.status === 'confirmed' || (root.status === 'held' && root.hold_expires_at.getTime() > Date.now());
      if (!active) return { status: 'unavailable', reason: 'booking_closed', bookingId: rootId };
      if (root.slot_id === slotId) return { status: 'unavailable', reason: 'same_slot', bookingId: rootId };

      const prev = (
        await c.query<{ id: string; slot_id: string }>(
          `SELECT id, slot_id FROM bookings WHERE replaces_booking_id = $1 AND status = 'held' FOR UPDATE`,
          [rootId],
        )
      ).rows[0];
      const slots = await lockSlots(c, prev ? [slotId, prev.slot_id] : [slotId]);
      const s = slots.get(slotId);
      if (!s) throw new ToolInputError('unknown_slot');
      // 새 홀드의 서비스·가격은 고른 슬롯의 서비스를 따른다(다른 서비스로 바꾸는 것도 같은 흐름).
      if (s.starts_at.getTime() < Date.now()) return { status: 'unavailable', reason: 'past_slot', bookingId: rootId };
      // 앞의 변경 홀드가 같은 슬롯에 있으면 그 자리를 넘겨받는다.
      const freed = prev?.slot_id === slotId ? 1 : 0;
      if (s.reserved - freed >= s.capacity) return { status: 'unavailable', reason: 'sold_out', bookingId: rootId };

      if (prev) {
        await c.query(`UPDATE bookings SET status = 'cancelled' WHERE id = $1`, [prev.id]);
        await c.query('UPDATE slots SET reserved = reserved - 1 WHERE id = $1', [prev.slot_id]);
      }
      await c.query('UPDATE slots SET reserved = reserved + 1 WHERE id = $1', [slotId]);
      const price = await c.query<{ base_price: number; name: string }>('SELECT base_price, name FROM services WHERE id = $1', [
        s.service_id,
      ]);
      const holdSeconds = HOLD_SECONDS();
      const b = await c.query<{ id: string; hold_expires_at: Date }>(
        `INSERT INTO bookings (conversation_id, service_id, slot_id, address, price, status, hold_expires_at, replaces_booking_id)
         VALUES ($1, $2, $3, $4, $5, 'held', now() + make_interval(secs => $6), $7)
         RETURNING id, hold_expires_at`,
        [ctx.conversationId, s.service_id, slotId, root.address, price.rows[0].base_price, holdSeconds, rootId],
      );
      const prevStart = await c.query<{ starts_at: Date }>('SELECT starts_at FROM slots WHERE id = $1', [root.slot_id]);
      return {
        status: 'held',
        bookingId: b.rows[0].id,
        replacesBookingId: rootId,
        replacedPendingChange: prev?.id ?? null,
        startsAt: s.starts_at.toISOString(),
        startsAtKst: kstLabel(s.starts_at),
        previousStartsAt: prevStart.rows[0].starts_at.toISOString(),
        previousStartsAtKst: kstLabel(prevStart.rows[0].starts_at),
        price: price.rows[0].base_price,
        previousPrice: root.price,
        serviceId: s.service_id,
        serviceName: price.rows[0].name,
        serviceChanged: s.service_id !== root.service_id,
        holdSeconds,
        holdExpiresAt: b.rows[0].hold_expires_at.toISOString(),
      };
    },
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 모델이 만든 ID가 uuid 모양이 아니면 DB 형 변환 오류 대신 입력 오류로 돌려준다. */
function uuid(args: Record<string, unknown>, key: string): string {
  const v = str(args, key, 64);
  if (!UUID_RE.test(v)) throw new ToolInputError('unknown_booking');
  return v;
}

/** 여러 슬롯을 ID 순으로 잠근다. 두 트랜잭션이 같은 두 슬롯을 반대 순서로 잠가 교착되는 일을 막는다. */
async function lockSlots(
  c: PoolClient,
  ids: string[],
): Promise<Map<string, { service_id: string; starts_at: Date; capacity: number; reserved: number }>> {
  const rows = await c.query<{ id: string; service_id: string; starts_at: Date; capacity: number; reserved: number }>(
    'SELECT id, service_id, starts_at, capacity, reserved FROM slots WHERE id = ANY($1) ORDER BY id FOR UPDATE',
    [[...new Set(ids)]],
  );
  return new Map(rows.rows.map((r) => [r.id, r]));
}
