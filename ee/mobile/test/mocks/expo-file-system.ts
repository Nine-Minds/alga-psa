import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

/** Reads real files, so tests can check the bytes an upload would send. */
export class File {
  constructor(public uri: string) {}
  async bytes(): Promise<Uint8Array> {
    return new Uint8Array(await readFile(fileURLToPath(this.uri)));
  }
}
export class Directory {}
export const Paths = { cache: { uri: "file:///cache/" } };
