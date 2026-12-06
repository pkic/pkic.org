/** Vite serves the prebuilt pdf.js library and its worker as their own files and hands the page their addresses. */
declare module "pdfjs-dist/build/pdf.min.mjs?url" {
  const url: string;
  export default url;
}

declare module "pdfjs-dist/build/pdf.worker.min.mjs?url" {
  const url: string;
  export default url;
}
