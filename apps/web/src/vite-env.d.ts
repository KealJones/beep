declare module "*?worker&url" {
  const url: string;
  export default url;
}

// Vite's build-time variables (Node has none, so it's optional).
interface ImportMeta {
  readonly env?: Record<string, string | undefined>;
}

// The version shown in Settings, filled in by vite.config.ts.
declare const __BEEP_VERSION__: string;
