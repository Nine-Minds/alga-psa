import type { ApiClient } from "./client";
import { appendLocalFile, type LocalFile } from "./multipartFile";
import type { SuccessResponse } from "./tickets";
import type { ApiResult } from "./types";

export type AttachedDocument = {
  document_id: string;
  document_name: string;
  type_name?: string | null;
  type_icon?: string | null;
  mime_type?: string | null;
  file_size?: number | null;
  created_by_full_name?: string | null;
  updated_at?: string | null;
  file_id?: string | null;
  thumbnail_file_id?: string | null;
  preview_file_id?: string | null;
};

export type DocumentVariant = "thumbnail" | "preview";

export function isImageDocument(document: Pick<AttachedDocument, "mime_type">): boolean {
  return (document.mime_type ?? "").startsWith("image/");
}

/** The REST collection holding an entity's documents; tickets and project tasks expose the same shape. */
export function ticketDocumentsPath(ticketId: string): string {
  return `/api/v1/tickets/${ticketId}/documents`;
}

export function taskDocumentsPath(taskId: string): string {
  return `/api/v1/projects/tasks/${taskId}/documents`;
}

export function documentUrl(baseUrl: string, documentsPath: string, documentId: string, variant?: DocumentVariant): string {
  const base = `${baseUrl.replace(/\/+$/, "")}${documentsPath}/${documentId}`;
  return variant ? `${base}/${variant}` : base;
}

export type DocumentUpload = LocalFile;

function toFormData(file: DocumentUpload): FormData {
  const formData = new FormData();
  appendLocalFile(formData, "file", file, "application/octet-stream");
  return formData;
}

export function listDocuments(
  client: ApiClient,
  params: { apiKey: string; documentsPath: string },
): Promise<ApiResult<SuccessResponse<AttachedDocument[]>>> {
  return client.request<SuccessResponse<AttachedDocument[]>>({
    method: "GET",
    path: params.documentsPath,
    headers: {
      "x-api-key": params.apiKey,
    },
  });
}

export function deleteDocument(
  client: ApiClient,
  params: { apiKey: string; documentsPath: string; documentId: string },
): Promise<ApiResult<SuccessResponse<null>>> {
  return client.request<SuccessResponse<null>>({
    method: "DELETE",
    path: `${params.documentsPath}/${params.documentId}`,
    headers: {
      "x-api-key": params.apiKey,
    },
  });
}

export function uploadDocument(
  client: ApiClient,
  params: { apiKey: string; documentsPath: string; file: DocumentUpload | FormData },
): Promise<ApiResult<SuccessResponse<AttachedDocument>>> {
  return client.request<SuccessResponse<AttachedDocument>>({
    method: "POST",
    path: params.documentsPath,
    headers: {
      "x-api-key": params.apiKey,
    },
    body: params.file instanceof FormData ? params.file : toFormData(params.file),
  });
}
