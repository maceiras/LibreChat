import { readFile } from 'node:fs/promises';
import { parentPort, workerData } from 'node:worker_threads';

interface PdfWorkerData {
  filePath: string;
}

interface PdfLoadingTask {
  promise: Promise<{ numPages: number }>;
  destroy: () => Promise<void>;
}

void (async () => {
  let task: PdfLoadingTask | undefined;
  let result: { error?: true; pages?: number };
  try {
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const { filePath } = workerData as PdfWorkerData;
    task = getDocument({
      data: new Uint8Array(await readFile(filePath)),
      isEvalSupported: false,
      useSystemFonts: false,
      disableFontFace: true,
      verbosity: 0,
    });
    const document = await task.promise;
    result = { pages: document.numPages };
  } catch {
    result = { error: true };
  } finally {
    await task?.destroy();
  }
  parentPort?.postMessage(result);
})().catch(() => parentPort?.postMessage({ error: true }));
