// What an HD work order photo upload tells the tech when it fails (Dec 19, 2026).
//
// The upload is three steps and each fails for a different reason the tech can act on:
//   prepare - the browser could not read or shrink the picture (an unsupported format,
//             e.g. some HEIC files, or a file that is not an image);
//   store   - Supabase Storage refused the file (bucket "hd-work-order-photos": missing,
//             a storage policy, size, or the connection);
//   record  - the picture is stored but the work order's photo record was not saved.
// The underlying reason is appended so a screenshot of the message is enough to fix it.

export type PhotoUploadStage = 'prepare' | 'store' | 'record'

const LEAD: Record<PhotoUploadStage, string> = {
  prepare: 'This picture could not be read on this device, so nothing was uploaded. Try a JPG or PNG, or take the photo again.',
  store:   'The photo could not be uploaded to storage, so nothing was saved. Check the connection and try again.',
  record:  'The photo was uploaded but could not be saved to this work order. Try again - if it keeps failing, the photo is stored but not listed here.',
}

export function photoUploadMessage(stage: PhotoUploadStage, err: unknown): string {
  const reason = err instanceof Error ? err.message : typeof err === 'object' && err && 'message' in err ? String((err as { message: unknown }).message) : String(err ?? '')
  return reason.trim() ? `${LEAD[stage]}\n\n(${reason.trim()})` : LEAD[stage]
}
