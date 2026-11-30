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
    for (const t of [this.searchServices, this.listSlots, this.holdBooking]) this.registry.register(t);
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
      const rows = await c.query<{
        id: string;
        name: string;
        base_price: number;
        duration_min: number;
        score: number;
      }>(
        `SELECT id, name, base_price, duration_min,
                (SELECT count(*) FROM unnest(keywords) k WHERE strpos($1, k) > 0)::int AS score
         FROM services
         ORDER BY score DESC, base_price
         LIMIT 3`,
        [query],
      );
      return {
        services: rows.rows
          .filter((r) => r.score > 0)
          .map((r) => ({ id: r.id, name: r.name, basePrice: r.base_price, durationMin: r.duration_min })),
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
        slots: rows.rows.map((r) => ({ id: r.id, startsAt: r.starts_at.toISOString(), remaining: r.remaining })),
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
        price: price.rows[0].base_price,
        holdSeconds,
        holdExpiresAt: b.rows[0].hold_expires_at.toISOString(),
      };
    },
  };
}
