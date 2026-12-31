import { File as ExpoFile } from "expo-file-system";

export type LocalFile = {
  uri: string;
  name: string;
  mimeType?: string | null;
};

/**
 * Adds a file on the device to a multipart body.
 *
 * Since Expo SDK 56 the global `fetch` is `expo/fetch`, whose multipart encoder throws on React
 * Native's `{ uri, name, type }` parts. It accepts an object with `name`, `type` and `bytes()`.
 * A bare `ExpoFile` would also do, but it reports the picker's cache file name, not the real one.
 */
export function appendLocalFile(formData: FormData, field: string, file: LocalFile, fallbackMimeType: string): void {
  const source = new ExpoFile(file.uri);
  formData.append(field, {
    name: file.name,
    type: file.mimeType ?? fallbackMimeType,
    bytes: () => source.bytes(),
  } as unknown as Blob);
}
