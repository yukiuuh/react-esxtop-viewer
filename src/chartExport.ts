export interface ChartImageExportOperations {
  render(): Promise<string>;
  loadBlob(dataUrl: string): Promise<Blob>;
  persist(blob: Blob): Promise<void>;
}

export const exportChartImage = async (operations: ChartImageExportOperations): Promise<void> => {
  const dataUrl = await operations.render();
  const blob = await operations.loadBlob(dataUrl);
  await operations.persist(blob);
};
