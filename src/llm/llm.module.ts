import { Global, Module } from '@nestjs/common';
import { FakeLlmProvider } from './fake.provider';
import { ModelCaller } from './model-caller';
import { LLM_FALLBACK, LLM_PRIMARY, LlmProvider } from './types';

export function createProvider(kind: string | undefined, role: string): LlmProvider {
  switch (kind ?? 'fake') {
    case 'fake':
      return new FakeLlmProvider(`fake-${role}`);
    default:
      throw new Error(`unknown LLM provider: ${kind}`);
  }
}

@Global()
@Module({
  providers: [
    { provide: LLM_PRIMARY, useFactory: () => createProvider(process.env.LLM_PROVIDER, 'primary') },
    {
      provide: LLM_FALLBACK,
      useFactory: () => createProvider(process.env.LLM_FALLBACK_PROVIDER, 'fallback'),
    },
    ModelCaller,
  ],
  exports: [LLM_PRIMARY, LLM_FALLBACK, ModelCaller],
})
export class LlmModule {}
