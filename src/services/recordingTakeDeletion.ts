import { deleteRecordingTake } from '../db/repository';
import {
  clearAllUploadReceipts,
  readUploadReceiptServerTakeId,
} from './uploadReceipts';
import {
  clearUploadOperation,
  readUploadOperation,
} from './uploadOperationState';
import { logger } from '../utils/logger';

const log = logger.create('RecordingTakeDeletion');

/**
 * Delete a local take and the upload ledger kept for it in KV. A receipt's
 * server take id is handed to the delete so the server copy is still queued
 * for removal (#716) when the accepted upload never got its local marker.
 * `claimUndone` is true when deleting the account's last take also undid its
 * unsent chapter claim (#1094).
 */
export async function deleteRecordingTakeWithUploadState(
  id: string,
): Promise<{ claimUndone: boolean }> {
  const receiptServerTakeId =
    readUploadReceiptServerTakeId(id) ??
    readUploadOperation(id)?.serverTakeId ??
    null;
  const { applied, claimUndone } = await deleteRecordingTake(id, {
    receiptServerTakeId,
  });
  if (!applied) return { claimUndone: false };
  // The delete has committed; ledger cleanup must never reject it.
  try {
    clearAllUploadReceipts(id);
    clearUploadOperation(id);
  } catch (error) {
    log.warn('Failed to clear upload state after delete', { id, error });
  }
  return { claimUndone };
}
