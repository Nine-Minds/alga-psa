import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiClient, type ApiClient } from "./client";
import { uploadContactAvatar } from "./contacts";
import { taskDocumentsPath, ticketDocumentsPath, uploadDocument } from "./documents";

// The installed Expo sources, not a mock: what matters is that the encoder the app ships with accepts our parts.
const expoWinter = path.resolve(__dirname, "../../node_modules/expo/src/winter");
const loadExpo = (file: string) => import(/* @vite-ignore */ path.join(expoWinter, file));

/** The storage React Native's FormData keeps; Expo patches the other methods on. */
class ReactNativeFormData {
  _parts: [string, unknown][] = [];
  append(name: string, value: unknown) {
    this._parts.push([name, value]);
  }
}

const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0x00, 0x0d, 0x0a, 0x42]);
let dir: string;
let uri: string;

/** Encodes like `expo/fetch`, then parses the result the way the server does. */
async function sentParts(upload: (client: ApiClient) => Promise<unknown>) {
  const { convertFormDataAsync } = await loadExpo("fetch/convertFormData.ts");
  let received: { url: string; form: FormData } | null = null;
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
    const encoded = await convertFormDataAsync(init.body);
    const parsed = new Response(encoded.body, { headers: { "content-type": `multipart/form-data; boundary=${encoded.boundary}` } });
    received = { url, form: await parsed.formData() as unknown as FormData };
    return new Response(JSON.stringify({ data: {} }), { status: 201, headers: { "content-type": "application/json" } });
  });
  const result = await upload(createApiClient({ baseUrl: "https://example.com", fetchImpl: fetchImpl as unknown as typeof fetch }));
  return { result, received: received as { url: string; form: FormData } | null };
}

describe("multipart uploads through Expo's fetch encoder", () => {
  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "upload-"));
    writeFileSync(path.join(dir, "picker-cache-name.jpg"), bytes);
    uri = pathToFileURL(path.join(dir, "picker-cache-name.jpg")).toString();
    const { installFormDataPatch } = await loadExpo("FormData.ts");
    installFormDataPatch(ReactNativeFormData);
    vi.stubGlobal("FormData", ReactNativeFormData);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ["ticket", ticketDocumentsPath("t-1"), "https://example.com/api/v1/tickets/t-1/documents"],
    ["project task", taskDocumentsPath("k-1"), "https://example.com/api/v1/projects/tasks/k-1/documents"],
  ])("sends a %s photo's bytes, name and type", async (_label, documentsPath, url) => {
    const { result, received } = await sentParts((client) =>
      uploadDocument(client, { apiKey: "key", documentsPath, file: { uri, name: "145894.jpg", mimeType: "image/jpeg" } }));

    expect(result).toMatchObject({ ok: true, status: 201 });
    expect(received?.url).toBe(url);
    const file = received?.form.get("file") as unknown as File;
    expect(file.name).toBe("145894.jpg");
    expect(file.type).toBe("image/jpeg");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
  });

  it("sends a contact photo in the avatar field", async () => {
    const { result, received } = await sentParts((client) =>
      uploadContactAvatar(client, { apiKey: "key", contactId: "c-1", file: { uri, name: "me.jpg" } }));

    expect(result).toMatchObject({ ok: true });
    const file = received?.form.get("avatar") as unknown as File;
    expect(file.type).toBe("image/jpeg");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
  });

  it("guards the reason for the helper: Expo rejects React Native's uri parts", async () => {
    const { result } = await sentParts((client) => {
      const form = new FormData();
      form.append("file", { uri, name: "a.jpg", type: "image/jpeg" } as unknown as Blob);
      return client.request({ method: "POST", path: "/x", body: form });
    });
    expect(result).toMatchObject({ ok: false, error: { kind: "network" } });
  });
});
