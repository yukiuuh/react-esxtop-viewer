export type LoadSessionId = string;

export const nextLoadSessionId = (): LoadSessionId => `load-${crypto.randomUUID()}`;
