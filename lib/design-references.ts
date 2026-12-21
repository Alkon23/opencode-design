import { randomUUID } from "node:crypto";
import { lstat, mkdir, realpath, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { locateDesignFile, locateRootFile, readDesignFile, replaceDesignFile, serializeDesignWrite } from "./design-comments.ts";
import { MAX_IMPORT_BYTES, readSnapshot, snapshotHtml } from "./design-import.ts";

const INDEX = "references.json";
const ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export type Capture = { id: string; name: string };
export type CaptureRequest = { id: string; slug: string; name: string; screen: string };

export function captureName(value: unknown) {
  if (typeof value !== "string" || !value.trim() || value.length > 100 || /[\x00-\x1f]/.test(value)) throw new Error("Enter a reference name (1–100 characters).");
  return value.trim();
}

async function target(root: string, slug: string) {
  if (!(await lstat(root)).isDirectory()) throw new Error("The design root must be a real directory.");
  const location = await locateDesignFile(root, slug, INDEX, message => new Error(message));
  if (location.dir !== join(await realpath(root), slug)) throw new Error("Invalid reference directory.");
  return location;
}

export async function listCaptures(root: string, slug: string): Promise<Capture[]> {
  const { path } = await target(root, slug);
  const text = await readDesignFile(path, 128 * 1024, () => new Error("Reference index too large."));
  if (text === undefined) return [];
  const items = JSON.parse(text);
  if (!Array.isArray(items) || items.length > 100) throw new Error("Invalid reference index.");
  return items.map(({ id, name }) => {
    if (typeof id !== "string" || !ID.test(id)) throw new Error("Invalid reference ID.");
    return { id, name: captureName(name) };
  });
}

async function folder(dir: string, create = false) {
  const path = join(dir, "references");
  if (create) await mkdir(path, { recursive: true });
  if (!(await lstat(path)).isDirectory() || await realpath(path) !== path) throw new Error("Invalid references folder.");
  return path;
}

function format(bytes: Buffer) {
  if (!bytes.length || bytes.length > MAX_IMPORT_BYTES) throw new Error("Choose a nonempty file up to 32 MiB.");
  if (bytes.length > 32 && bytes.toString("hex", 0, 8) === "89504e470d0a1a0a" && bytes.toString("ascii", 12, 16) === "IHDR") return "image/png";
  if (bytes.length > 16 && bytes.toString("hex", 0, 3) === "ffd8ff" && bytes.toString("hex", bytes.length - 2) === "ffd9") return "image/jpeg";
  if (bytes.length > 20 && bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 15) === "WEBPVP8") return "image/webp";
  const html = snapshotHtml(bytes);
  if (/<meta\b[^>]*http-equiv\s*=\s*["']?refresh/i.test(html)) throw new Error("Remove automatic redirects from this snapshot.");
  return "text/html";
}

type Change = { action: "add"; name: string; bytes: Buffer }
  | { action: "remove"; id: string };

export async function changeCapture(root: string, slug: string, change: Change) {
  const { dir, path } = await target(root, slug);
  return serializeDesignWrite(path, async () => {
    const items = await listCaptures(root, slug);
    const save = () => replaceDesignFile(dir, path, INDEX, JSON.stringify(items, null, 2) + "\n");
    if (change.action === "remove") {
      const index = items.findIndex(item => item.id === change.id);
      if (index < 0) throw new Error("Reference no longer exists.");
      const directory = await folder(dir);
      items.splice(index, 1);
      await save();
      await unlink(join(directory, `${change.id}.bin`));
      return;
    }
    if (items.length >= 100) throw new Error("Remove a reference before adding another.");
    const capture = { id: randomUUID(), name: captureName(change.name) };
    format(change.bytes);
    const created = join(await folder(dir, true), `${capture.id}.bin`);
    await writeFile(created, change.bytes, { flag: "wx" });
    items.push(capture);
    try { await save(); }
    catch (error) {
      await unlink(created);
      throw error;
    }
    return capture;
  });
}

export async function captureDocument(root: string, slug: string, id: string) {
  if (!(await listCaptures(root, slug)).some(item => item.id === id)) return;
  const { dir } = await target(root, slug);
  const file = await locateRootFile(await folder(dir), `${id}.bin`);
  const bytes = await readSnapshot(file.path);
  const type = format(bytes);
  if (type === "text/html") return bytes;
  return `<!doctype html><style>body{margin:0;background:#191c21}img{display:block;width:100%;height:100vh;object-fit:contain;object-position:top}</style><img alt="Current design screenshot" src="data:${type};base64,${bytes.toString("base64")}">`;
}
