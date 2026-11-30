import { Injectable } from '@nestjs/common';
import { ToolCall, ToolSpec } from '../llm/types';

export interface ToolContext {
  conversationId: string;
  turnId: string;
}

export interface Tool {
  spec: ToolSpec;
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<unknown>;
}

export interface ToolOutcome {
  status: 'succeeded' | 'failed';
  result: unknown;
  /** 같은 tool call을 이미 실행한 기록을 돌려준 경우 true */
  replayed: boolean;
}

/** LLM이 부를 수 있는 tool 목록과 실행. */
@Injectable()
export class ToolRegistry {
  protected readonly tools = new Map<string, Tool>();

  register(tool: Tool): void {
    this.tools.set(tool.spec.name, tool);
  }

  specs(): ToolSpec[] {
    return [...this.tools.values()].map((t) => t.spec);
  }

  async execute(call: ToolCall, ctx: ToolContext): Promise<ToolOutcome> {
    const tool = this.tools.get(call.name);
    if (!tool) {
      return { status: 'failed', result: { error: 'unknown_tool', name: call.name }, replayed: false };
    }
    try {
      return { status: 'succeeded', result: await tool.run(call.args, ctx), replayed: false };
    } catch (err) {
      return { status: 'failed', result: { error: (err as Error).message }, replayed: false };
    }
  }
}
