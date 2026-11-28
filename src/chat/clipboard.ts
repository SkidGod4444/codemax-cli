import { platformCmd, which } from "../core/spawn.ts";

export type ClipboardContent = { image: Uint8Array } | { text: string };
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_CLIPBOARD_BYTES = 8 * 1024 * 1024;
const MIME_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];

export function clipboardImageExtension(bytes: Uint8Array): string | undefined {
  const header = Buffer.from(bytes.subarray(0, 12));
  if (header.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "png";
  if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) return "jpg";
  if (/^GIF8[79]a/.test(header.toString("ascii"))) return "gif";
  if (header.toString("ascii", 0, 4) === "RIFF" && header.toString("ascii", 8, 12) === "WEBP") return "webp";
  return undefined;
}

export function clipboardDataImage(bytes: Uint8Array, decoded: () => string): Uint8Array | undefined {
  if (clipboardImageExtension(bytes)) return bytes;
  if (bytes.length > MAX_CLIPBOARD_BYTES || !Buffer.from(bytes.subarray(0, 11)).toString().startsWith("data:image/")) return undefined;
  const data = /^data:image\/(?:png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(decoded().trim())?.[1];
  if (!data) return undefined;
  const image = Buffer.from(data, "base64");
  return clipboardImageExtension(image) ? image : undefined;
}

export function clipboardImageTooLarge(image: Uint8Array): boolean {
  return image.byteLength > MAX_IMAGE_BYTES;
}

async function readBytes(cmd: string[]): Promise<Buffer | undefined> {
  if (!which(cmd[0]!)) return undefined;
  try {
    const child = Bun.spawn({ ...platformCmd(cmd), stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    const timer = setTimeout(() => child.kill(), 2000);
    try {
      const chunks: Uint8Array[] = [];
      const reader = child.stdout.getReader();
      let total = 0;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_CLIPBOARD_BYTES) {
          child.kill();
          await reader.cancel();
          return undefined;
        }
        chunks.push(value);
      }
      if (await child.exited !== 0 || !total) return undefined;
      return Buffer.concat(chunks, total);
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return undefined;
  }
}

const MAC_IMAGE = `
ObjC.import('AppKit');
function run() {
  const board = $.NSPasteboard.generalPasteboard;
  const png = board.dataForType('public.png');
  if (png && !png.isNil()) return ObjC.unwrap(png.base64EncodedStringWithOptions(0));
  const image = $.NSImage.alloc.initWithPasteboard(board);
  if (!image || image.isNil()) return '';
  const bitmap = $.NSBitmapImageRep.imageRepWithData(image.TIFFRepresentation);
  if (!bitmap || bitmap.isNil()) return '';
  return ObjC.unwrap(bitmap.representationUsingTypeProperties($.NSPNGFileType, $.NSDictionary.dictionary).base64EncodedStringWithOptions(0));
}`;

function powershell(script: string): string[] {
  return ["powershell.exe", "-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
}

const WINDOWS_IMAGE = `
Add-Type -AssemblyName System.Windows.Forms
$image = [Windows.Forms.Clipboard]::GetImage()
if ($null -ne $image) {
  $stream = [IO.MemoryStream]::new()
  try {
    $image.Save($stream, [Drawing.Imaging.ImageFormat]::Png)
    [Console]::Write([Convert]::ToBase64String($stream.ToArray()))
  } finally {
    $stream.Dispose()
    $image.Dispose()
  }
}`;

export async function readClipboard(): Promise<ClipboardContent | undefined> {
  if (process.platform === "darwin" || process.platform === "win32") {
    const mac = process.platform === "darwin";
    const encoded = await readBytes(mac ? ["osascript", "-l", "JavaScript", "-e", MAC_IMAGE] : powershell(WINDOWS_IMAGE));
    if (encoded) {
      const image = Buffer.from(encoded.toString().trim(), "base64");
      if (clipboardImageExtension(image)) return { image };
    }
    const text = await readBytes(mac ? ["pbpaste"] : powershell("[Console]::OutputEncoding = [Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; [Console]::Write([Windows.Forms.Clipboard]::GetText())"));
    return text ? { text: text.toString().replace(/^\uFEFF/, "") } : undefined;
  }

  const backends = [
    { list: ["wl-paste", "--list-types"], read: (mime: string) => ["wl-paste", "--no-newline", "--type", mime], text: ["wl-paste", "--no-newline", "--type", "text"] },
    { list: ["xclip", "-selection", "clipboard", "-out", "-target", "TARGETS"], read: (mime: string) => ["xclip", "-selection", "clipboard", "-out", "-target", mime], text: ["xclip", "-selection", "clipboard", "-out"] },
  ];
  for (const backend of backends) {
    const advertised = (await readBytes(backend.list))?.toString().split(/\s+/) ?? [];
    for (const mime of MIME_TYPES) {
      if (!advertised.includes(mime)) continue;
      const image = await readBytes(backend.read(mime));
      if (image && clipboardImageExtension(image)) return { image };
    }
    const text = await readBytes(backend.text);
    if (text) return { text: text.toString() };
  }
  const text = await readBytes(["xsel", "--clipboard", "--output"]);
  return text ? { text: text.toString() } : undefined;
}
