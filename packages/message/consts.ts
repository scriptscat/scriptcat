export const ScriptEnvTag = {
  inject: "it",
  content: "ct",
} as const;

export type ScriptEnvTag = ValueOf<typeof ScriptEnvTag>;
