// Timing out a browser API must not prevent the Worker from using a fallback.
// The caller owns any cancellation or cleanup required by the original task.
export const waitForWorkerTask = async <T>(
  task: Promise<T>,
  ms: number,
): Promise<T | undefined> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  try {
    return await Promise.race([task, timeout]);
  } finally {
    clearTimeout(timer);
  }
};
