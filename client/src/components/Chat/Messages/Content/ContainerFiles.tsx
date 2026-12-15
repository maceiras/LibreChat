import { FileContext } from 'librechat-data-provider';
import type { TAttachment } from 'librechat-data-provider';
import { AttachmentGroup } from './Parts/Attachment';

/**
 * A native image placeholder only belongs to the live stream. If Stop leaves its pending event
 * in the client attachment atom, hiding it as soon as the stream settles avoids a permanently
 * spinning image on the transcript. A failed placeholder similarly yields to the durable error
 * content part once it arrives.
 */
export function isVisibleContainerFile(
  file: TAttachment,
  {
    isSubmitting,
    hasNativeImageFailure,
  }: { isSubmitting: boolean; hasNativeImageFailure: boolean },
): boolean {
  if (!('context' in file) || file.toolCallId) {
    return false;
  }
  if (file.context !== FileContext.image_generation) {
    return file.context === FileContext.code_interpreter;
  }
  const { status } = file;
  if (status === 'pending') {
    return isSubmitting;
  }
  if (status === 'failed') {
    return !hasNativeImageFailure;
  }
  return true;
}

export default function ContainerFiles({
  attachments,
  isSubmitting = false,
  hasNativeImageFailure = false,
}: {
  attachments?: TAttachment[];
  isSubmitting?: boolean;
  hasNativeImageFailure?: boolean;
}) {
  const files = attachments?.filter((file) =>
    isVisibleContainerFile(file, { isSubmitting, hasNativeImageFailure }),
  );
  if (!files?.length) {
    return null;
  }
  return <AttachmentGroup attachments={files} />;
}
