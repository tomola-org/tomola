export const MIN_READING_MINUTES = 3;

export type ReadingInfo = {
  headings: Array<{ id: string; depth: 2 | 3; text: string }>;
  minutes: number;
  fullMinutes?: number;
};

export type ReadingVersions = {
  original: ReadingInfo;
  translation: ReadingInfo | null;
  older: ReadingInfo | null;
};
