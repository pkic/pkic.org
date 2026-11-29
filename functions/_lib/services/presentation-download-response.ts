/** The attachment response for a stored presentation file, named safely for every browser. */
export function presentationDownloadResponse(
  object: { body: ReadableStream; size: number },
  version: { fileName: string | null; mimeType: string | null; versionNumber: number },
): Response {
  const fileName = version.fileName ?? `presentation-v${version.versionNumber}`;
  const safeFileName = fileName.replace(/[^\x20-\x7e]|["\\]/g, "_");
  const encodedFileName = encodeURIComponent(fileName).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  const headers = new Headers();
  headers.set("Content-Type", version.mimeType ?? "application/octet-stream");
  headers.set("Content-Disposition", `attachment; filename="${safeFileName}"; filename*=UTF-8''${encodedFileName}`);
  headers.set("Content-Length", String(object.size));
  return new Response(object.body, { headers });
}
