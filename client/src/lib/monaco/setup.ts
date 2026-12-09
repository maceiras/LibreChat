import * as monaco from 'monaco-editor';
import { loader } from '@monaco-editor/react';
import EditorWorker from 'monaco-editor/editor/editor.worker?worker';
import CssWorker from 'monaco-editor/language/css/css.worker?worker';
import HtmlWorker from 'monaco-editor/language/html/html.worker?worker';
import JsonWorker from 'monaco-editor/language/json/json.worker?worker';
import TypeScriptWorker from 'monaco-editor/language/typescript/ts.worker?worker';

type MonacoWorkerConstructor = new () => Worker;
type MonacoEnvironment = {
  getWorker(moduleId: string, label: string): Worker;
};

const workerByLanguage: Record<string, MonacoWorkerConstructor> = {
  css: CssWorker,
  handlebars: HtmlWorker,
  html: HtmlWorker,
  javascript: TypeScriptWorker,
  json: JsonWorker,
  less: CssWorker,
  razor: HtmlWorker,
  scss: CssWorker,
  typescript: TypeScriptWorker,
};

const scope = globalThis as typeof globalThis & {
  MonacoEnvironment?: Partial<MonacoEnvironment>;
};

if (typeof Worker !== 'undefined') {
  scope.MonacoEnvironment = {
    ...scope.MonacoEnvironment,
    getWorker(_moduleId, label) {
      const WorkerConstructor = workerByLanguage[label] ?? EditorWorker;
      return new WorkerConstructor();
    },
  };
}

/**
 * Supplying the installed ESM instance keeps @monaco-editor/react from falling back to its
 * independently versioned jsDelivr AMD build. This module remains behind the Artifacts lazy
 * boundary, and Vite emits each language service as an on-demand worker asset.
 */
loader.config({ monaco });
