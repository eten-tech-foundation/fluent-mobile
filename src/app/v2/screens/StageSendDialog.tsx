import React, { useRef } from 'react';
import { Dialog, type DialogProps } from '../../../components/ui/Dialog';

/** The Send question on Home and the book page; the last one stays while it fades. */
export function StageSendDialog({
  dialog,
  testID,
}: {
  dialog: Omit<DialogProps, 'visible'> | null;
  testID: string;
}) {
  const last = useRef(dialog);
  if (dialog) last.current = dialog;
  return last.current ? (
    <Dialog {...last.current} visible={dialog !== null} testID={testID} />
  ) : null;
}
