import { Injectable } from '@nestjs/common';

export interface TurnEvent {
  seq: number;
  type: string;
  data: Record<string, unknown>;
}

export const TERMINAL_EVENTS = new Set(['turn_completed', 'turn_failed', 'turn_cancelled']);

export type AbortReason = 'user_cancel' | 'client_gone' | 'shutdown';

interface Entry {
  listeners: Set<(ev: TurnEvent) => void>;
  abort: AbortController;
  idleTimer?: NodeJS.Timeout;
}

/**
 * 이 프로세스에서 돌고 있는 턴의 실시간 이벤트를 구독자에게 나눠 준다.
 * 저장은 DB(turn_events)가 원본이고, 여기는 지연을 줄이기 위한 통로일 뿐이다.
 *
 * 구독자가 하나도 없는 상태가 idleAbortMs 동안 이어지면 모델 호출을 멈춘다(client_gone).
 * 연결이 잠깐 끊긴 것만으로는 멈추지 않는다.
 */
@Injectable()
export class TurnHub {
  private readonly entries = new Map<string, Entry>();
  /** 다른 인스턴스에서 도는 턴을 이 인스턴스에서 기다리는 구독자들. */
  private readonly remote = new Map<string, Set<() => void>>();
  readonly idleAbortMs = Number(process.env.TURN_IDLE_ABORT_MS ?? 30_000);

  open(turnId: string): AbortController {
    const entry: Entry = { listeners: new Set(), abort: new AbortController() };
    this.entries.set(turnId, entry);
    this.armIdle(turnId, entry);
    return entry.abort;
  }

  isLocal(turnId: string): boolean {
    return this.entries.has(turnId);
  }

  publish(turnId: string, ev: TurnEvent): void {
    const entry = this.entries.get(turnId);
    if (!entry) return;
    for (const l of entry.listeners) l(ev);
  }

  close(turnId: string): void {
    const entry = this.entries.get(turnId);
    if (!entry) return;
    clearTimeout(entry.idleTimer);
    this.entries.delete(turnId);
  }

  /** 구독. 해제 함수를 돌려준다. 이 프로세스에 없는 턴이면 undefined. */
  listen(turnId: string, fn: (ev: TurnEvent) => void): (() => void) | undefined {
    const entry = this.entries.get(turnId);
    if (!entry) return undefined;
    entry.listeners.add(fn);
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
    return () => {
      entry.listeners.delete(fn);
      if (entry.listeners.size === 0 && this.entries.get(turnId) === entry) this.armIdle(turnId, entry);
    };
  }

  /**
   * 다른 인스턴스에 붙은 구독자가 보낸 "아직 보고 있다" 신호. 이 인스턴스에 구독자가 없어도
   * idle 타이머를 다시 감아서, 보는 사람이 있는 턴을 client_gone으로 끊지 않는다.
   */
  touch(turnId: string): void {
    const entry = this.entries.get(turnId);
    if (entry && entry.listeners.size === 0) this.armIdle(turnId, entry);
  }

  /** 이 프로세스에 없는 턴에 새 이벤트가 생기면 fn을 부른다. 해제 함수를 돌려준다. */
  waitRemote(turnId: string, fn: () => void): () => void {
    let set = this.remote.get(turnId);
    if (!set) this.remote.set(turnId, (set = new Set()));
    set.add(fn);
    return () => {
      set.delete(fn);
      if (set.size === 0 && this.remote.get(turnId) === set) this.remote.delete(turnId);
    };
  }

  wakeRemote(turnId: string): void {
    const set = this.remote.get(turnId);
    if (set) for (const fn of set) fn();
  }

  wakeAllRemote(): void {
    for (const set of this.remote.values()) for (const fn of set) fn();
  }

  cancel(turnId: string, reason: AbortReason): boolean {
    const entry = this.entries.get(turnId);
    if (!entry || entry.abort.signal.aborted) return false;
    entry.abort.abort(reason);
    return true;
  }

  cancelAll(reason: AbortReason): void {
    for (const id of this.entries.keys()) this.cancel(id, reason);
  }

  private armIdle(turnId: string, entry: Entry): void {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => this.cancel(turnId, 'client_gone'), this.idleAbortMs);
    entry.idleTimer.unref();
  }
}
