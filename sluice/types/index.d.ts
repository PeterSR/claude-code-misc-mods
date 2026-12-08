export type SluiceBand = string | null

declare module 'claude-code' {
  interface PluginState {
    'sluice': { band: SluiceBand }
  }
}
