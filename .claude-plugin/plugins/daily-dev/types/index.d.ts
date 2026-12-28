declare module 'claude-code' {
  interface PluginState {
    'daily-dev': {
      /** Current headline: plain-text title and its click link. */
      headline?: { title: string; url?: string };
      /** User dismissed the band for this session. */
      bandHidden?: boolean;
    };
  }
}
export type Headline = { title: string; url?: string };
