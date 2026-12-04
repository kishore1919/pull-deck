export interface ZipInspectionResult {
  mediaCount: number;
  hasNotes: boolean;
  hasMetadata: boolean;
  totalEntries: number;
}

const EOCD_SIGNATURE = 0x06054b50;
const CD_FILE_HEADER_SIGNATURE = 0x02014b50;

/**
 * Reads a ZIP Blob's Central Directory directly in-browser (<1ms, zero dependencies)
 * to report the exact number of media files actually packaged vs skipped.
 */
export async function inspectZipBlob(
  blob: Blob,
): Promise<ZipInspectionResult | null> {
  try {
    if (blob.size < 22) return null;

    // End of Central Directory (EOCD) is within the final 65,557 bytes
    const tailLength = Math.min(blob.size, 65_557);
    const tailBuffer = await blob.slice(blob.size - tailLength).arrayBuffer();
    const tailView = new DataView(tailBuffer);

    let eocdOffset = -1;
    for (let pos = tailBuffer.byteLength - 22; pos >= 0; pos -= 1) {
      if (tailView.getUint32(pos, true) === EOCD_SIGNATURE) {
        eocdOffset = pos;
        break;
      }
    }
    if (eocdOffset < 0) return null;

    const cdSize = tailView.getUint32(eocdOffset + 12, true);
    const cdOffset = tailView.getUint32(eocdOffset + 16, true);
    if (
      cdSize === 0xffffffff ||
      cdOffset === 0xffffffff ||
      cdOffset + cdSize > blob.size
    ) {
      return null;
    }

    const cdBuffer = await blob.slice(cdOffset, cdOffset + cdSize).arrayBuffer();
    const cdBytes = new Uint8Array(cdBuffer);
    const cdView = new DataView(cdBuffer);
    const decoder = new TextDecoder('utf-8');

    let pos = 0;
    let mediaCount = 0;
    let totalEntries = 0;
    let hasNotes = false;
    let hasMetadata = false;

    while (pos + 46 <= cdBytes.byteLength) {
      if (cdView.getUint32(pos, true) !== CD_FILE_HEADER_SIGNATURE) break;
      const nameLen = cdView.getUint16(pos + 28, true);
      const extraLen = cdView.getUint16(pos + 30, true);
      const commentLen = cdView.getUint16(pos + 32, true);
      const nameStart = pos + 46;
      const nameEnd = nameStart + nameLen;
      if (nameEnd > cdBytes.byteLength) break;

      const entryName = decoder.decode(cdBytes.subarray(nameStart, nameEnd));
      pos = nameEnd + extraLen + commentLen;

      if (entryName.endsWith('/')) continue;
      totalEntries += 1;

      const lower = entryName.toLowerCase();
      if (lower === 'download-notes.txt') {
        hasNotes = true;
      } else if (lower === 'metadata.json') {
        hasMetadata = true;
      } else {
        mediaCount += 1;
      }
    }

    return { mediaCount, hasNotes, hasMetadata, totalEntries };
  } catch {
    return null;
  }
}
