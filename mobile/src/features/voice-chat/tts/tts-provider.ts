import type { TtsProvider } from '../types'

/**
 * Pluggable TTS provider registry.
 * Add Doubao / MiniMax / Azure / local providers by implementing `TtsProvider` and registering them here.
 */
export class TtsProviderRegistry {
  private readonly providers = new Map<string, TtsProvider>()

  register(provider: TtsProvider): void {
    this.providers.set(provider.id, provider)
  }

  get(id: string): TtsProvider | undefined {
    return this.providers.get(id)
  }

  list(): TtsProvider[] {
    return [...this.providers.values()]
  }
}
