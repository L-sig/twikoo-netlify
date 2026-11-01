import twikooHandler from "twikoo-netlify";

function corsHeaders(req) {
  const origin = req.headers.get("origin");
  if (!origin) return {};
  const requested = req.headers.get("access-control-request-headers");
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": requested || "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

/* ------------------------------------------------------------------ *
 * 图片上传规范化（2026-11-02 追加）
 *
 * Twikoo 2.0.17 服务端 parseImage 只认 JPEG/PNG/GIF/WebP 四种魔数，
 * 且 data URL 声明的 MIME 必须与魔数一致，否则报
 * 「图片 MIME 类型与文件内容不匹配」；HEIC 则直接报「仅支持…图片」。
 * iPhone 在微信内置浏览器里选相册照片时，声明类型与实际内容经常对不上
 * （内容已被转成 JPEG、声明还写着 heic），真 HEIC 内容也会出现。
 * 这里在请求进 Twikoo 之前做一层规范化：
 *   1. 四种支持格式：把声明 MIME 改写成魔数嗅探出的真实类型；
 *   2. HEIC/HEIF 内容：转码成 JPEG 后再交给 Twikoo；
 *   3. 其余情况原样透传，错误仍由 Twikoo 自己返回。
 * 只处理 UPLOAD_IMAGE 事件的 photo 字段，其他请求逐字透传。
 * ------------------------------------------------------------------ */

const IMAGE_SNIFFERS = [
  {
    mime: "image/jpeg",
    test: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  },
  {
    mime: "image/png",
    test: (b) =>
      b.length >= 8 &&
      b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  },
  {
    mime: "image/gif",
    test: (b) =>
      b.length >= 6 &&
      (b.subarray(0, 6).equals(Buffer.from("GIF87a")) ||
        b.subarray(0, 6).equals(Buffer.from("GIF89a"))),
  },
  {
    mime: "image/webp",
    test: (b) =>
      b.length >= 12 &&
      b.subarray(0, 4).equals(Buffer.from("RIFF")) &&
      b.subarray(8, 12).equals(Buffer.from("WEBP")),
  },
];

function sniffImageMime(buf) {
  for (const sniffer of IMAGE_SNIFFERS) {
    try {
      if (sniffer.test(buf)) return sniffer.mime;
    } catch {
      /* 长度不足等异常时跳过该嗅探器 */
    }
  }
  return null;
}

const HEIC_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis"]);

function isHeic(buf) {
  if (buf.length < 16 || buf.toString("ascii", 4, 8) !== "ftyp") return false;
  const boxSize = buf.readUInt32BE(0);
  const end = Math.min(boxSize > 16 ? boxSize : 32, buf.length);
  for (let off = 8; off + 4 <= end; off += 4) {
    if (HEIC_BRANDS.has(buf.toString("ascii", off, off + 4))) return true;
  }
  return false;
}

export async function normalizePhotoDataUrl(photo) {
  const header = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,/i.exec(photo);
  if (!header) return photo;
  const declaredMime = header[1].toLowerCase();
  const base64 = photo.slice(header[0].length);
  let buf;
  try {
    buf = Buffer.from(base64, "base64");
  } catch {
    return photo;
  }
  const sniffedMime = sniffImageMime(buf);
  if (sniffedMime) {
    return declaredMime === sniffedMime ? photo : `data:${sniffedMime};base64,${base64}`;
  }
  if (isHeic(buf)) {
    try {
      const convert = (await import("heic-convert")).default;
      const jpeg = await convert({ buffer: buf, format: "JPEG", quality: 0.9 });
      return `data:image/jpeg;base64,${Buffer.from(jpeg).toString("base64")}`;
    } catch {
      return photo;
    }
  }
  return photo;
}

function rebuildRequest(req, bodyText) {
  const headers = new Headers(req.headers);
  headers.delete("content-length");
  return new Request(req.url, { method: req.method, headers, body: bodyText });
}

async function normalizeRequest(req) {
  if (req.method !== "POST") return req;
  const contentType = req.headers.get("content-type") || "";
  if (!contentType.includes("application/json")) return req;
  const text = await req.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return rebuildRequest(req, text);
  }
  if (!data || data.event !== "UPLOAD_IMAGE" || typeof data.photo !== "string") {
    return rebuildRequest(req, text);
  }
  const photo = await normalizePhotoDataUrl(data.photo);
  if (photo === data.photo) return rebuildRequest(req, text);
  data.photo = photo;
  return rebuildRequest(req, JSON.stringify(data));
}

export default async function handler(req, context) {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(req) });
  }
  const outReq = await normalizeRequest(req);
  const res = await twikooHandler(outReq, context);
  const headers = new Headers(res.headers);
  for (const [key, value] of Object.entries(corsHeaders(req))) {
    headers.set(key, value);
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}
