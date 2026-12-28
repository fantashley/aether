declare module "virtual:pdf-frame" {
  /** Addresses of the script the PDF frame runs, and of PDF.js's worker (see pdfFrame.ts). */
  export const frameUrl: string;
  export const workerUrl: string;
  /** The folder with what PDF.js needs for some PDFs only. */
  export const extrasUrl: string;
}
declare module "pdfjs-dist/legacy/build/pdf.min.mjs" {
  export * from "pdfjs-dist";
}
