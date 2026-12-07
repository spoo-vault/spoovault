import { useEffect, useRef, useState } from "react";
import {
  Modal,
  ModalContent,
  ModalHeader,
  ModalBody,
  ModalFooter,
  Button,
} from "@heroui/react";
import { createZeroizedBlobUrl, zeroizeBuffer } from "../../utils/memoryZeroize";

export interface DocumentPreviewModalProps {
  isOpen: boolean;
  onClose: () => void;
  fileName: string;
  mimeType: string;
  /** Decrypted plaintext bytes. Immediately zero-wiped via `.fill(0)` once rendered or downloaded. */
  decryptedBytes: Uint8Array | null;
}

/**
 * Ephemeral document preview modal that immediately zero-wipes decrypted
 * `Uint8Array` buffers via `.fill(0)` once handed off to an object URL for
 * rendering or download, and revokes the object URL on close/unmount.
 */
export const DocumentPreviewModal = ({
  isOpen,
  onClose,
  fileName,
  mimeType,
  decryptedBytes,
}: DocumentPreviewModalProps) => {
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [textPreview, setTextPreview] = useState<string | null>(null);
  const activeUrlRef = useRef<string | null>(null);
  const latestBufferRef = useRef<Uint8Array | null>(null);

  useEffect(() => {
    // Revoke any previous preview URL before creating a new one
    if (activeUrlRef.current) {
      URL.revokeObjectURL(activeUrlRef.current);
      activeUrlRef.current = null;
    }

    if (!isOpen || !decryptedBytes) {
      if (decryptedBytes) {
        zeroizeBuffer(decryptedBytes);
      }
      setPreviewUrl(null);
      setTextPreview(null);
      return;
    }

    latestBufferRef.current = decryptedBytes;
    const isTextLike =
      mimeType.startsWith("text/") ||
      mimeType === "application/json" ||
      mimeType === "application/xml";

    try {
      if (isTextLike) {
        const decoded = new TextDecoder().decode(decryptedBytes);
        setTextPreview(decoded);
      } else {
        setTextPreview(null);
      }

      // Build Blob URL and immediately zero-wipe decryptedBytes + intermediate copy
      const { url } = createZeroizedBlobUrl(decryptedBytes, mimeType || "application/octet-stream");
      activeUrlRef.current = url;
      setPreviewUrl(url);
    } finally {
      // Defensive wipe in case an error occurred before createZeroizedBlobUrl ran
      zeroizeBuffer(decryptedBytes);
      latestBufferRef.current = null;
    }

    return () => {
      if (latestBufferRef.current) {
        zeroizeBuffer(latestBufferRef.current);
        latestBufferRef.current = null;
      }
      if (activeUrlRef.current) {
        URL.revokeObjectURL(activeUrlRef.current);
        activeUrlRef.current = null;
      }
    };
  }, [isOpen, decryptedBytes, mimeType]);

  const handleDownload = () => {
    if (!previewUrl) return;
    const link = document.createElement("a");
    link.href = previewUrl;
    link.download = fileName || "document";
    link.click();
  };

  const handleClose = () => {
    if (latestBufferRef.current) {
      zeroizeBuffer(latestBufferRef.current);
      latestBufferRef.current = null;
    }
    if (activeUrlRef.current) {
      URL.revokeObjectURL(activeUrlRef.current);
      activeUrlRef.current = null;
    }
    setPreviewUrl(null);
    setTextPreview(null);
    onClose();
  };

  return (
    <Modal isOpen={isOpen} onClose={handleClose} size="3xl" scrollBehavior="inside">
      <ModalContent>
        <ModalHeader className="flex flex-col gap-1">
          <span>{fileName || "Document Preview"}</span>
          <span className="text-xs font-normal text-gray-400">
            Ephemeral preview — plaintext buffer zero-wiped after load
          </span>
        </ModalHeader>
        <ModalBody>
          {textPreview !== null ? (
            <pre
              data-testid="document-text-preview"
              className="max-h-96 overflow-auto rounded-lg bg-gray-900 p-4 text-xs text-gray-100 whitespace-pre-wrap"
            >
              {textPreview}
            </pre>
          ) : previewUrl && mimeType.startsWith("image/") ? (
            <img
              src={previewUrl}
              alt={fileName}
              className="mx-auto max-h-96 rounded-lg object-contain"
            />
          ) : previewUrl ? (
            <iframe
              title={`Preview of ${fileName}`}
              src={previewUrl}
              className="h-96 w-full rounded-lg border border-gray-700"
            />
          ) : (
            <p className="text-sm text-gray-400">No preview available.</p>
          )}
        </ModalBody>
        <ModalFooter>
          <Button variant="flat" onPress={handleClose}>
            Close
          </Button>
          <Button color="primary" isDisabled={!previewUrl} onPress={handleDownload}>
            Download
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
};

export default DocumentPreviewModal;
