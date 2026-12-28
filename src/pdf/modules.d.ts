declare module "virtual:pdf-frame" {
  /** Addresses of the script the PDF frame runs, and of PDF.js's worker (see pdfFrame.ts). */
  export const frameUrl: string;
  export const workerUrl: string;
}
declare module "pdfjs-dist/build/pdf.min.mjs" {
  export * from "pdfjs-dist";
}
