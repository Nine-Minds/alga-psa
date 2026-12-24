import React from "react";
import { Text } from "react-native";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { beforeEach, describe, expect, it, vi } from "vitest";

function MockModal(props: Record<string, unknown>) {
  return props.visible
    ? React.createElement("MockModal", { ...props, testID: "preview-modal" }, props.children as React.ReactNode)
    : null;
}
function MockImage(props: Record<string, unknown>) {
  return React.createElement("MockImage", { ...props, testID: props.testID ?? "preview-image" });
}

const mockAlert = vi.fn();
vi.mock("react-native", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("react-native");
  return {
    ...actual,
    Modal: MockModal,
    Image: MockImage,
    Alert: { alert: (...args: unknown[]) => mockAlert(...args) },
  };
});

const getTicketDocumentsMock = vi.fn();
const uploadTicketDocumentMock = vi.fn();
const deleteTicketDocumentMock = vi.fn();
const requestCameraPermissionsAsyncMock = vi.fn();
const launchCameraAsyncMock = vi.fn();
const requestMediaLibraryPermissionsAsyncMock = vi.fn();
const launchImageLibraryAsyncMock = vi.fn();
const getDocumentAsyncMock = vi.fn();
const downloadFileAsyncMock = vi.fn();
const shareAsyncMock = vi.fn();
const translate = (key: string) => key;

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: translate,
  }),
}));

function MockBadge(props: Record<string, unknown>) { return React.createElement("span", props, props.label as React.ReactNode); }
vi.mock("../../../ui/components/Badge", () => ({
  Badge: MockBadge,
}));

vi.mock("../../../ui/components/Card", () => ({
  Card: (props: Record<string, unknown>) => React.createElement("MockCard", props, props.children as React.ReactNode),
}));

vi.mock("../../../ui/components/PrimaryButton", () => ({
  PrimaryButton: (props: Record<string, unknown>) =>
    React.createElement("MockPrimaryButton", props, props.children as React.ReactNode),
}));

vi.mock("../../../ui/components/SectionHeader", () => ({
  SectionHeader: (props: Record<string, unknown>) => React.createElement("MockSectionHeader", props, props.action as React.ReactNode),
}));

vi.mock("../../../api/documents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../api/documents")>()),
  listDocuments: (...args: unknown[]) => getTicketDocumentsMock(...args),
  uploadDocument: (...args: unknown[]) => uploadTicketDocumentMock(...args),
  deleteDocument: (...args: unknown[]) => deleteTicketDocumentMock(...args),
}));

const mockFileUri = "file:///cache/test-file";
const mockFileExists = vi.fn().mockReturnValue(false);
const mockFileDelete = vi.fn();

vi.mock("expo-file-system", () => {
  class MockFile {
    uri = mockFileUri;
    get exists() { return mockFileExists(); }
    delete = mockFileDelete;
    static downloadFileAsync = (...args: unknown[]) => downloadFileAsyncMock(...args);
  }
  class MockDirectory {}
  return {
    File: MockFile,
    Directory: MockDirectory,
    Paths: { cache: { uri: "file:///cache/" } },
  };
});

vi.mock("expo-image-picker", () => ({
  requestCameraPermissionsAsync: (...args: unknown[]) => requestCameraPermissionsAsyncMock(...args),
  launchCameraAsync: (...args: unknown[]) => launchCameraAsyncMock(...args),
  requestMediaLibraryPermissionsAsync: (...args: unknown[]) => requestMediaLibraryPermissionsAsyncMock(...args),
  launchImageLibraryAsync: (...args: unknown[]) => launchImageLibraryAsyncMock(...args),
}));

vi.mock("expo-document-picker", () => ({
  getDocumentAsync: (...args: unknown[]) => getDocumentAsyncMock(...args),
}));

vi.mock("expo-sharing", () => ({
  shareAsync: (...args: unknown[]) => shareAsyncMock(...args),
}));

import { DocumentsSection } from "./DocumentsSection";

async function flushAsyncWork() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function renderSection(props: Partial<React.ComponentProps<typeof DocumentsSection>> = {}): ReactTestRenderer {
  let renderer: ReactTestRenderer | null = null;
  act(() => {
    renderer = create(
      React.createElement(DocumentsSection, {
        client: { request: vi.fn() },
        apiKey: "api-key-1",
        documentsPath: "/api/v1/tickets/ticket-1/documents",
        baseUrl: "https://example.com",
        ...props,
      }),
    );
  });

  if (!renderer) {
    throw new Error("Renderer was not created");
  }

  return renderer;
}

function getTextContent(renderer: ReactTestRenderer): string[] {
  return renderer.root.findAllByType(Text).map((node) => {
    const value = node.props.children;
    return Array.isArray(value) ? value.join("") : String(value);
  });
}

const imageDoc = {
  document_id: "doc-img",
  document_name: "photo.jpg",
  type_name: "Image",
  mime_type: "image/jpeg",
  file_size: 50000,
  updated_at: "2026-03-26T12:00:00.000Z",
  file_id: "file-img",
};

const pdfDoc = {
  document_id: "doc-1",
  document_name: "report.pdf",
  type_name: "PDF",
  mime_type: "application/pdf",
  file_size: 42000,
  updated_at: "2026-03-26T12:00:00.000Z",
  file_id: "file-1",
};

describe("DocumentsSection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getTicketDocumentsMock.mockResolvedValue({ ok: true, data: { data: [] } });
    uploadTicketDocumentMock.mockResolvedValue({ ok: true, data: { data: { document_id: "doc-1" } } });
    deleteTicketDocumentMock.mockResolvedValue({ ok: true, data: { data: null } });
    downloadFileAsyncMock.mockResolvedValue({ uri: mockFileUri });
    requestMediaLibraryPermissionsAsyncMock.mockResolvedValue({ granted: true });
    launchImageLibraryAsyncMock.mockResolvedValue({ canceled: true, assets: null });
    shareAsyncMock.mockResolvedValue(undefined);
    requestCameraPermissionsAsyncMock.mockResolvedValue({ granted: true });
    launchCameraAsyncMock.mockResolvedValue({ canceled: true, assets: [] });
    getDocumentAsyncMock.mockResolvedValue({ canceled: true, assets: [] });
    mockFileExists.mockReturnValue(false);
  });

  it("renders the document list, count badge, and metadata", async () => {
    getTicketDocumentsMock.mockResolvedValue({
      ok: true,
      data: { data: [pdfDoc] },
    });

    const renderer = renderSection();
    await flushAsyncWork();
    const textContent = getTextContent(renderer);

    expect(textContent).toContain("report.pdf");
    expect(textContent.some((value) => value.includes("PDF"))).toBe(true);
    expect(renderer.root.findByType(MockBadge).props.label).toBe("1");
  });

  it("serves task photos from the task's routes and omits the controls a caller turns off", async () => {
    getTicketDocumentsMock.mockResolvedValue({ ok: true, data: { data: [imageDoc] } });
    const documentsPath = "/api/v1/projects/tasks/task-1/documents";
    const renderer = renderSection({ documentsPath, canAttach: false, canDelete: false });
    await flushAsyncWork();

    expect(getTicketDocumentsMock).toHaveBeenCalledWith(expect.anything(), { apiKey: "api-key-1", documentsPath });
    expect(renderer.root.findByProps({ testID: "document-thumbnail-doc-img" }).props.source.uri)
      .toBe(`https://example.com${documentsPath}/doc-img/thumbnail`);
    expect(renderer.root.findAllByProps({ accessibilityLabel: "documents.attach" })).toHaveLength(0);
    expect(renderer.root.findAllByProps({ accessibilityLabel: "documents.delete" })).toHaveLength(0);
  });

  it.each([[404, true], [403, true], [500, false]])("on a %s list response with hideIfUnavailable, hidden is %s", async (status, hidden) => {
    getTicketDocumentsMock.mockResolvedValue({ ok: false, status, error: { kind: "http", message: "x" } });
    const renderer = renderSection({ hideIfUnavailable: true });
    await flushAsyncWork();
    expect(renderer.toJSON() === null).toBe(hidden);
  });

  it("shows the empty state when no documents are attached", async () => {
    const renderer = renderSection();
    await flushAsyncWork();
    expect(getTextContent(renderer)).toContain("documents.empty");
  });

  it("downloads and opens share sheet for a tapped non-image document", async () => {
    getTicketDocumentsMock.mockResolvedValue({
      ok: true,
      data: { data: [pdfDoc] },
    });

    const renderer = renderSection();
    await flushAsyncWork();
    const documentPressable = renderer.root.findByProps({ accessibilityLabel: "report.pdf" });

    await act(async () => {
      await documentPressable.props.onPress();
    });

    expect(downloadFileAsyncMock).toHaveBeenCalledWith(
      "https://example.com/api/v1/tickets/ticket-1/documents/doc-1",
      expect.anything(),
      { headers: { "x-api-key": "api-key-1" } },
    );
    expect(shareAsyncMock).toHaveBeenCalledWith(mockFileUri, {
      mimeType: "application/pdf",
      dialogTitle: "report.pdf",
    });
  });

  it("opens image preview modal when tapping an image document", async () => {
    getTicketDocumentsMock.mockResolvedValue({
      ok: true,
      data: { data: [imageDoc] },
    });

    const renderer = renderSection();
    await flushAsyncWork();
    const documentPressable = renderer.root.findByProps({ accessibilityLabel: "photo.jpg" });

    await act(async () => {
      await documentPressable.props.onPress();
    });

    // Share sheet should NOT be shown for images
    expect(shareAsyncMock).not.toHaveBeenCalled();

    // Image preview modal should be visible
    const modal = renderer.root.findAllByProps({ testID: "preview-modal" });
    expect(modal.length).toBe(1);

    // Preview streams the 800x600 server variant with the API key, no full download
    const previewImage = renderer.root.findAllByProps({ testID: "preview-image" }).filter((node) => typeof node.type === "string");
    expect(previewImage.length).toBe(1);
    expect(previewImage[0].props.source).toEqual({
      uri: "https://example.com/api/v1/tickets/ticket-1/documents/doc-img/preview",
      headers: { "x-api-key": "api-key-1" },
    });
    expect(downloadFileAsyncMock).not.toHaveBeenCalled();

    // File name shown in preview
    const previewTexts = getTextContent(renderer);
    expect(previewTexts).toContain("photo.jpg");
  });

  it("closes image preview when tapping the close button", async () => {
    getTicketDocumentsMock.mockResolvedValue({
      ok: true,
      data: { data: [imageDoc] },
    });

    const renderer = renderSection();
    await flushAsyncWork();

    // Open preview
    await act(async () => {
      await renderer.root.findByProps({ accessibilityLabel: "photo.jpg" }).props.onPress();
    });

    expect(renderer.root.findAllByProps({ testID: "preview-modal" }).length).toBe(1);

    // Close preview
    await act(async () => {
      renderer.root.findByProps({ accessibilityLabel: "documents.closePreview" }).props.onPress();
    });

    // Modal should be gone
    expect(renderer.root.findAllByProps({ testID: "preview-modal" }).length).toBe(0);
  });

  it("opens share sheet on long press for any document type", async () => {
    getTicketDocumentsMock.mockResolvedValue({
      ok: true,
      data: { data: [imageDoc] },
    });

    const renderer = renderSection();
    await flushAsyncWork();
    const documentPressable = renderer.root.findByProps({ accessibilityLabel: "photo.jpg" });

    await act(async () => {
      await documentPressable.props.onLongPress();
    });

    // Long press always opens share sheet, even for images
    expect(shareAsyncMock).toHaveBeenCalledWith(mockFileUri, {
      mimeType: "image/jpeg",
      dialogTitle: "photo.jpg",
    });
  });

  it("deletes existing cached file before downloading", async () => {
    mockFileExists.mockReturnValue(true);
    getTicketDocumentsMock.mockResolvedValue({
      ok: true,
      data: { data: [pdfDoc] },
    });

    const renderer = renderSection();
    await flushAsyncWork();

    await act(async () => {
      await renderer.root.findByProps({ accessibilityLabel: "report.pdf" }).props.onPress();
    });

    expect(mockFileDelete).toHaveBeenCalled();
    expect(downloadFileAsyncMock).toHaveBeenCalled();
  });

  it("shows error when download fails", async () => {
    downloadFileAsyncMock.mockRejectedValue(new Error("Network error"));
    getTicketDocumentsMock.mockResolvedValue({
      ok: true,
      data: { data: [pdfDoc] },
    });

    const renderer = renderSection();
    await flushAsyncWork();

    await act(async () => {
      await renderer.root.findByProps({ accessibilityLabel: "report.pdf" }).props.onPress();
    });

    expect(getTextContent(renderer)).toContain("documents.errors.open");
  });

  it("shows upload options and uploads a picked file, then refreshes the list", async () => {
    getTicketDocumentsMock
      .mockResolvedValueOnce({ ok: true, data: { data: [] } })
      .mockResolvedValueOnce({
        ok: true,
        data: {
          data: [
            {
              document_id: "doc-2",
              document_name: "invoice.pdf",
              type_name: "PDF",
              mime_type: "application/pdf",
              file_size: 1200,
              updated_at: "2026-03-26T12:00:00.000Z",
              file_id: "file-2",
            },
          ],
        },
      });
    getDocumentAsyncMock.mockResolvedValue({
      canceled: false,
      assets: [
        {
          uri: "file:///tmp/invoice.pdf",
          name: "invoice.pdf",
          mimeType: "application/pdf",
        },
      ],
    });

    const renderer = renderSection();
    await flushAsyncWork();
    const attachButton = renderer.root.findByProps({ accessibilityLabel: "documents.attach" });

    await act(async () => {
      attachButton.props.onPress();
    });

    expect(renderer.root.findByProps({ accessibilityLabel: "documents.camera" })).toBeTruthy();
    expect(renderer.root.findByProps({ accessibilityLabel: "documents.file" })).toBeTruthy();

    await act(async () => {
      await renderer.root.findByProps({ accessibilityLabel: "documents.file" }).props.onPress();
    });
    await flushAsyncWork();

    expect(getDocumentAsyncMock).toHaveBeenCalled();
    expect(uploadTicketDocumentMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        documentsPath: "/api/v1/tickets/ticket-1/documents",
        file: expect.objectContaining({
          uri: "file:///tmp/invoice.pdf",
          name: "invoice.pdf",
          mimeType: "application/pdf",
        }),
      }),
    );
    expect(getTicketDocumentsMock).toHaveBeenCalledTimes(2);
    expect(getTextContent(renderer)).toContain("invoice.pdf");
  });

  it("shows an upload progress indicator while an upload is in flight", async () => {
    let resolveUpload: ((value: unknown) => void) | null = null;
    uploadTicketDocumentMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveUpload = resolve;
        }),
    );
    getDocumentAsyncMock.mockResolvedValue({
      canceled: false,
      assets: [
        {
          uri: "file:///tmp/invoice.pdf",
          name: "invoice.pdf",
          mimeType: "application/pdf",
        },
      ],
    });

    const renderer = renderSection();
    await flushAsyncWork();
    await act(async () => {
      renderer.root.findByProps({ accessibilityLabel: "documents.attach" }).props.onPress();
    });

    await act(async () => {
      renderer.root.findByProps({ accessibilityLabel: "documents.file" }).props.onPress();
    });

    expect(getTextContent(renderer)).toContain("documents.uploading");

    await act(async () => {
      resolveUpload?.({ ok: true, data: { data: { document_id: "doc-1" } } });
    });
    await flushAsyncWork();
  });

  it("shows an error when upload fails", async () => {
    uploadTicketDocumentMock.mockResolvedValue({
      ok: false,
      error: { message: "upload failed" },
    });
    getDocumentAsyncMock.mockResolvedValue({
      canceled: false,
      assets: [
        {
          uri: "file:///tmp/invoice.pdf",
          name: "invoice.pdf",
          mimeType: "application/pdf",
        },
      ],
    });

    const renderer = renderSection();
    await flushAsyncWork();
    await act(async () => {
      renderer.root.findByProps({ accessibilityLabel: "documents.attach" }).props.onPress();
    });

    await act(async () => {
      await renderer.root.findByProps({ accessibilityLabel: "documents.file" }).props.onPress();
    });
    await flushAsyncWork();

    expect(getTextContent(renderer)).toContain("upload failed");
  });

  it("shows a camera permission error when camera access is denied", async () => {
    requestCameraPermissionsAsyncMock.mockResolvedValue({ granted: false });

    const renderer = renderSection();
    await flushAsyncWork();
    await act(async () => {
      renderer.root.findByProps({ accessibilityLabel: "documents.attach" }).props.onPress();
    });

    await act(async () => {
      await renderer.root.findByProps({ accessibilityLabel: "documents.camera" }).props.onPress();
    });
    await flushAsyncWork();

    expect(getTextContent(renderer)).toContain("documents.errors.cameraPermission");
  });

  it("shows confirmation alert when tapping delete button", async () => {
    getTicketDocumentsMock.mockResolvedValue({
      ok: true,
      data: { data: [pdfDoc] },
    });

    const renderer = renderSection();
    await flushAsyncWork();

    const deleteButton = renderer.root.findByProps({ accessibilityLabel: "documents.delete" });
    await act(async () => {
      deleteButton.props.onPress();
    });

    expect(mockAlert).toHaveBeenCalledWith(
      "documents.deleteConfirmTitle",
      expect.any(String),
      expect.arrayContaining([
        expect.objectContaining({ style: "cancel" }),
        expect.objectContaining({ style: "destructive" }),
      ]),
    );
  });

  it("deletes document and refreshes list after confirmation", async () => {
    getTicketDocumentsMock
      .mockResolvedValueOnce({ ok: true, data: { data: [pdfDoc] } })
      .mockResolvedValueOnce({ ok: true, data: { data: [] } });

    const renderer = renderSection();
    await flushAsyncWork();

    const deleteButton = renderer.root.findByProps({ accessibilityLabel: "documents.delete" });
    await act(async () => {
      deleteButton.props.onPress();
    });

    // Simulate user pressing destructive button in the alert
    const alertButtons = mockAlert.mock.calls[0][2] as Array<{ onPress?: () => void; style: string }>;
    const destructiveButton = alertButtons.find((b) => b.style === "destructive");

    await act(async () => {
      destructiveButton?.onPress?.();
    });
    await flushAsyncWork();

    expect(deleteTicketDocumentMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        apiKey: "api-key-1",
        documentsPath: "/api/v1/tickets/ticket-1/documents",
        documentId: "doc-1",
      }),
    );
    // Should refresh the list after delete
    expect(getTicketDocumentsMock).toHaveBeenCalledTimes(2);
  });

  it("shows error when delete fails", async () => {
    deleteTicketDocumentMock.mockResolvedValue({
      ok: false,
      error: { message: "delete failed" },
    });
    getTicketDocumentsMock.mockResolvedValue({
      ok: true,
      data: { data: [pdfDoc] },
    });

    const renderer = renderSection();
    await flushAsyncWork();

    const deleteButton = renderer.root.findByProps({ accessibilityLabel: "documents.delete" });
    await act(async () => {
      deleteButton.props.onPress();
    });

    const alertButtons = mockAlert.mock.calls[0][2] as Array<{ onPress?: () => void; style: string }>;
    const destructiveButton = alertButtons.find((b) => b.style === "destructive");

    await act(async () => {
      destructiveButton?.onPress?.();
    });
    await flushAsyncWork();

    expect(getTextContent(renderer)).toContain("delete failed");
  });

  it("disables the row and shows spinner while downloading", async () => {
    let resolveDownload: ((value: unknown) => void) | null = null;
    downloadFileAsyncMock.mockImplementation(
      () => new Promise((resolve) => { resolveDownload = resolve; }),
    );
    getTicketDocumentsMock.mockResolvedValue({
      ok: true,
      data: { data: [pdfDoc] },
    });

    const renderer = renderSection();
    await flushAsyncWork();

    // Start download (don't await — it's pending)
    act(() => {
      void renderer.root.findByProps({ accessibilityLabel: "report.pdf" }).props.onPress();
    });

    // Row should be disabled and dimmed
    const row = renderer.root.findByProps({ accessibilityLabel: "report.pdf" });
    expect(row.props.disabled).toBe(true);
    expect(row.props.style).toEqual(expect.objectContaining({ opacity: 0.6 }));

    // Resolve to clean up
    await act(async () => {
      resolveDownload?.({ uri: mockFileUri });
    });
  });

  it("renders server thumbnails for image documents and icons for the rest", async () => {
    getTicketDocumentsMock.mockResolvedValue({ ok: true, data: { data: [imageDoc, pdfDoc] } });

    const renderer = renderSection();
    await flushAsyncWork();

    const thumbnail = renderer.root.findByProps({ testID: "document-thumbnail-doc-img" });
    expect(thumbnail.props.source).toEqual({
      uri: "https://example.com/api/v1/tickets/ticket-1/documents/doc-img/thumbnail",
      headers: { "x-api-key": "api-key-1" },
    });
    expect(renderer.root.findAllByProps({ testID: "document-thumbnail-doc-1" })).toHaveLength(0);
  });

  it("falls back to the type icon when a thumbnail fails to load", async () => {
    getTicketDocumentsMock.mockResolvedValue({ ok: true, data: { data: [imageDoc] } });

    const renderer = renderSection();
    await flushAsyncWork();

    await act(async () => {
      renderer.root.findByProps({ testID: "document-thumbnail-doc-img" }).props.onError();
    });

    expect(renderer.root.findAllByProps({ testID: "document-thumbnail-doc-img" })).toHaveLength(0);
  });

  it("uploads several photos picked from the library one after another and refreshes once each lands", async () => {
    const uploadOrder: string[] = [];
    uploadTicketDocumentMock.mockImplementation(async (_client: unknown, params: { file: { name: string } }) => {
      uploadOrder.push(params.file.name);
      return { ok: true, data: { data: { document_id: params.file.name } } };
    });
    launchImageLibraryAsyncMock.mockResolvedValue({
      canceled: false,
      assets: [
        { uri: "file:///tmp/a.jpg", fileName: "a.jpg", mimeType: "image/jpeg" },
        { uri: "file:///tmp/b.png", fileName: "b.png", mimeType: "image/png" },
        { uri: "file:///tmp/c.heic", fileName: null, mimeType: null },
      ],
    });

    const renderer = renderSection();
    await flushAsyncWork();
    await act(async () => {
      renderer.root.findByProps({ accessibilityLabel: "documents.attach" }).props.onPress();
    });
    await act(async () => {
      await renderer.root.findByProps({ accessibilityLabel: "documents.photos" }).props.onPress();
    });
    await flushAsyncWork();
    await flushAsyncWork();

    expect(launchImageLibraryAsyncMock).toHaveBeenCalledWith(expect.objectContaining({
      allowsMultipleSelection: true,
      mediaTypes: ["images"],
    }));
    expect(uploadOrder).toEqual(["a.jpg", "b.png", expect.stringMatching(/^photo-\d+-3\.jpg$/)]);
    expect(uploadTicketDocumentMock).toHaveBeenNthCalledWith(3, expect.anything(), expect.objectContaining({
      file: expect.objectContaining({ uri: "file:///tmp/c.heic", mimeType: "image/jpeg" }),
    }));
    // Initial load + one refresh per successful upload
    expect(getTicketDocumentsMock).toHaveBeenCalledTimes(4);
  });

  it("shows batch progress while several files upload", async () => {
    let resolveFirst: ((value: unknown) => void) | undefined;
    uploadTicketDocumentMock
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValue({ ok: true, data: { data: { document_id: "x" } } });
    getDocumentAsyncMock.mockResolvedValue({
      canceled: false,
      assets: [
        { uri: "file:///tmp/1.pdf", name: "1.pdf", mimeType: "application/pdf" },
        { uri: "file:///tmp/2.pdf", name: "2.pdf", mimeType: "application/pdf" },
      ],
    });

    const renderer = renderSection();
    await flushAsyncWork();
    await act(async () => {
      renderer.root.findByProps({ accessibilityLabel: "documents.attach" }).props.onPress();
    });
    await act(async () => {
      await renderer.root.findByProps({ accessibilityLabel: "documents.file" }).props.onPress();
    });
    await flushAsyncWork();

    expect(getDocumentAsyncMock).toHaveBeenCalledWith(expect.objectContaining({ multiple: true }));
    expect(getTextContent(renderer)).toContain("documents.uploadingProgress");

    await act(async () => {
      resolveFirst?.({ ok: true, data: { data: { document_id: "1" } } });
    });
    await flushAsyncWork();
    await flushAsyncWork();

    expect(uploadTicketDocumentMock).toHaveBeenCalledTimes(2);
    expect(getTextContent(renderer)).not.toContain("documents.uploadingProgress");
  });

  it("keeps a failed upload visible with retry and uploads it again on retry", async () => {
    uploadTicketDocumentMock
      .mockResolvedValueOnce({ ok: false, error: { message: "too large" } })
      .mockResolvedValueOnce({ ok: true, data: { data: { document_id: "doc-9" } } });
    getDocumentAsyncMock.mockResolvedValue({
      canceled: false,
      assets: [{ uri: "file:///tmp/big.zip", name: "big.zip", mimeType: "application/zip" }],
    });

    const renderer = renderSection();
    await flushAsyncWork();
    await act(async () => {
      renderer.root.findByProps({ accessibilityLabel: "documents.attach" }).props.onPress();
    });
    await act(async () => {
      await renderer.root.findByProps({ accessibilityLabel: "documents.file" }).props.onPress();
    });
    await flushAsyncWork();

    const texts = getTextContent(renderer);
    expect(texts).toContain("big.zip");
    expect(texts).toContain("too large");

    await act(async () => {
      renderer.root.findByProps({ accessibilityLabel: "documents.retry big.zip" }).props.onPress();
    });
    await flushAsyncWork();
    await flushAsyncWork();

    expect(uploadTicketDocumentMock).toHaveBeenCalledTimes(2);
    expect(renderer.root.findAllByProps({ accessibilityLabel: "documents.retry big.zip" })).toHaveLength(0);
  });

  it("dismisses a failed upload without retrying", async () => {
    uploadTicketDocumentMock.mockResolvedValueOnce({ ok: false, error: { message: "nope" } });
    getDocumentAsyncMock.mockResolvedValue({
      canceled: false,
      assets: [{ uri: "file:///tmp/x.txt", name: "x.txt", mimeType: "text/plain" }],
    });

    const renderer = renderSection();
    await flushAsyncWork();
    await act(async () => {
      renderer.root.findByProps({ accessibilityLabel: "documents.attach" }).props.onPress();
    });
    await act(async () => {
      await renderer.root.findByProps({ accessibilityLabel: "documents.file" }).props.onPress();
    });
    await flushAsyncWork();

    await act(async () => {
      renderer.root.findByProps({ accessibilityLabel: "documents.dismiss x.txt" }).props.onPress();
    });

    expect(getTextContent(renderer)).not.toContain("x.txt");
    expect(uploadTicketDocumentMock).toHaveBeenCalledTimes(1);
  });

  it("shows a photo library permission error when access is denied", async () => {
    requestMediaLibraryPermissionsAsyncMock.mockResolvedValue({ granted: false });

    const renderer = renderSection();
    await flushAsyncWork();
    await act(async () => {
      renderer.root.findByProps({ accessibilityLabel: "documents.attach" }).props.onPress();
    });
    await act(async () => {
      await renderer.root.findByProps({ accessibilityLabel: "documents.photos" }).props.onPress();
    });

    expect(launchImageLibraryAsyncMock).not.toHaveBeenCalled();
    expect(getTextContent(renderer)).toContain("documents.errors.photosPermission");
  });

  it("steps through image documents in the preview gallery", async () => {
    const secondImage = { ...imageDoc, document_id: "doc-img-2", document_name: "second.jpg" };
    getTicketDocumentsMock.mockResolvedValue({ ok: true, data: { data: [imageDoc, pdfDoc, secondImage] } });

    const renderer = renderSection();
    await flushAsyncWork();
    await act(async () => {
      await renderer.root.findByProps({ accessibilityLabel: "photo.jpg" }).props.onPress();
    });

    expect(getTextContent(renderer)).toContain("documents.previewCounter");
    expect(renderer.root.findByProps({ accessibilityLabel: "documents.previousImage" }).props.disabled).toBe(true);

    await act(async () => {
      renderer.root.findByProps({ accessibilityLabel: "documents.nextImage" }).props.onPress();
    });

    expect(renderer.root.findByProps({ testID: "preview-image" }).props.source.uri)
      .toBe("https://example.com/api/v1/tickets/ticket-1/documents/doc-img-2/preview");
    expect(renderer.root.findByProps({ accessibilityLabel: "documents.nextImage" }).props.disabled).toBe(true);
    expect(getTextContent(renderer)).toContain("second.jpg");
  });

  it("falls back to the full download when the preview variant fails to load", async () => {
    getTicketDocumentsMock.mockResolvedValue({ ok: true, data: { data: [imageDoc] } });

    const renderer = renderSection();
    await flushAsyncWork();
    await act(async () => {
      await renderer.root.findByProps({ accessibilityLabel: "photo.jpg" }).props.onPress();
    });

    await act(async () => {
      await renderer.root.findByProps({ testID: "preview-image" }).props.onError();
    });

    expect(downloadFileAsyncMock).toHaveBeenCalledWith(
      "https://example.com/api/v1/tickets/ticket-1/documents/doc-img",
      expect.anything(),
      { headers: { "x-api-key": "api-key-1" } },
    );
    expect(renderer.root.findByProps({ testID: "preview-image" }).props.source).toEqual({ uri: mockFileUri, headers: undefined });
  });

  it("shares the full-size file from the preview gallery", async () => {
    getTicketDocumentsMock.mockResolvedValue({ ok: true, data: { data: [imageDoc] } });

    const renderer = renderSection();
    await flushAsyncWork();
    await act(async () => {
      await renderer.root.findByProps({ accessibilityLabel: "photo.jpg" }).props.onPress();
    });
    await act(async () => {
      await renderer.root.findByProps({ accessibilityLabel: "documents.share" }).props.onPress();
    });

    expect(shareAsyncMock).toHaveBeenCalledWith(mockFileUri, { mimeType: "image/jpeg", dialogTitle: "photo.jpg" });
  });
});
