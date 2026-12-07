// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import {
  zeroizeBuffer,
  zeroizeBuffers,
  withEphemeralBuffer,
  createZeroizedBlobUrl,
} from "../utils/memoryZeroize";
import { DocumentPreviewModal } from "../components/modals/DocumentPreviewModal";

vi.mock("@heroui/react", () => ({
  Modal: ({ isOpen, children }: { isOpen: boolean; children: React.ReactNode }) =>
    isOpen ? <div data-testid="modal-root">{children}</div> : null,
  ModalContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ModalHeader: ({ children }: { children: React.ReactNode }) => <header>{children}</header>,
  ModalBody: ({ children }: { children: React.ReactNode }) => <section>{children}</section>,
  ModalFooter: ({ children }: { children: React.ReactNode }) => <footer>{children}</footer>,
  Button: ({
    children,
    onPress,
    isDisabled,
  }: {
    children: React.ReactNode;
    onPress?: () => void;
    isDisabled?: boolean;
  }) => (
    <button type="button" disabled={isDisabled} onClick={onPress}>
      {children}
    </button>
  ),
}));

describe("memoryZeroize utilities", () => {
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  beforeEach(() => {
    URL.createObjectURL = vi.fn(() => "blob:ephemeral-test-url");
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    cleanup();
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    vi.restoreAllMocks();
  });

  it("zero-wipes every byte of a Uint8Array and ArrayBuffer", () => {
    const u8 = new TextEncoder().encode("top-secret-vault-payload");
    expect(u8.some((b) => b !== 0)).toBe(true);

    zeroizeBuffer(u8);
    expect(u8.every((b) => b === 0)).toBe(true);

    const ab = new Uint8Array([1, 2, 3, 4, 5]).buffer;
    zeroizeBuffer(ab);
    expect(new Uint8Array(ab).every((b) => b === 0)).toBe(true);

    // Null/undefined safe
    expect(() => zeroizeBuffers([null, undefined, new Uint8Array(0)])).not.toThrow();
  });

  it("guarantees zeroization in withEphemeralBuffer even when callback throws", async () => {
    const payload = new Uint8Array([9, 8, 7, 6]);
    await expect(
      withEphemeralBuffer(payload, async () => {
        throw new Error("simulated render failure");
      })
    ).rejects.toThrow("simulated render failure");

    expect(payload.every((b) => b === 0)).toBe(true);
  });

  it("creates a Blob URL and immediately zero-wipes the source Uint8Array", () => {
    const payload = new TextEncoder().encode("sensitive-pdf-bytes");
    const { blob, url } = createZeroizedBlobUrl(payload, "application/pdf");

    expect(url).toBe("blob:ephemeral-test-url");
    expect(blob.size).toBe("sensitive-pdf-bytes".length);
    expect(payload.every((b) => b === 0)).toBe(true);
  });

  it("DocumentPreviewModal renders text payload, zero-wipes buffer immediately, and revokes URL on unmount", () => {
    const payload = new TextEncoder().encode("confidential-secret-note");
    const fillSpy = vi.spyOn(payload, "fill");
    const onClose = vi.fn();

    const { unmount } = render(
      <DocumentPreviewModal
        isOpen={true}
        onClose={onClose}
        fileName="secret.txt"
        mimeType="text/plain"
        decryptedBytes={payload}
      />
    );

    expect(screen.getByTestId("document-text-preview").textContent).toBe(
      "confidential-secret-note"
    );
    expect(fillSpy).toHaveBeenCalledWith(0);
    expect(payload.every((b) => b === 0)).toBe(true);

    unmount();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:ephemeral-test-url");
  });
});
