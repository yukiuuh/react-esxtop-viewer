export const FILTER_INPUT_DELAY_MS = 500;

export const scheduleFilterKeywordChange = (
  inputValue: string,
  onFilterKeywordChange: ((keyword: string) => void) | undefined,
): (() => void) => {
  const timer = setTimeout(() => {
    onFilterKeywordChange?.(inputValue);
  }, FILTER_INPUT_DELAY_MS);

  return () => clearTimeout(timer);
};
