import fs from "node:fs";
import path from "node:path";
import type { MiddlewareHandler } from "hono";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

export interface StaticMiddlewareOptions {
  distDir?: string;
}

export function createStaticMiddleware(
  options?: StaticMiddlewareOptions,
): MiddlewareHandler {
  const distDir = path.resolve(
    options?.distDir ?? path.resolve(import.meta.dirname, "../../dist/client"),
  );

  return async (c, next) => {
    const reqPath = c.req.path;

    if (
      reqPath === "/api" ||
      reqPath.startsWith("/api/") ||
      reqPath === "/demo" ||
      reqPath.startsWith("/demo/")
    ) {
      await next();
      return;
    }

    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      await next();
      return;
    }

    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(reqPath);
    } catch {
      return c.text("Bad Request", 400);
    }

    if (decodedPath.includes("\0")) {
      return c.text("Bad Request", 400);
    }

    const relativePath = decodedPath.replace(/^\/+/, "");
    const resolved = path.resolve(distDir, relativePath);

    if (resolved !== distDir && !resolved.startsWith(distDir + path.sep)) {
      return c.text("Forbidden", 403);
    }

    const sendFile = (filePath: string, isHtmlFallback = false) => {
      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
      const body = fs.readFileSync(filePath);
      const cacheControl =
        isHtmlFallback || ext === ".html"
          ? "no-cache"
          : reqPath.startsWith("/assets/")
            ? "public, max-age=31536000, immutable"
            : "public, max-age=300";

      return new Response(body, {
        status: 200,
        headers: {
          "content-type": contentType,
          "cache-control": cacheControl,
        },
      });
    };

    try {
      if (fs.existsSync(resolved)) {
        const stat = fs.statSync(resolved);
        if (stat.isFile()) {
          return sendFile(resolved);
        }
        if (stat.isDirectory()) {
          const dirIndex = path.join(resolved, "index.html");
          if (fs.existsSync(dirIndex) && fs.statSync(dirIndex).isFile()) {
            return sendFile(dirIndex, true);
          }
        }
      }
    } catch {
      // Fall through to SPA fallback check
    }

    const spaIndex = path.join(distDir, "index.html");
    if (fs.existsSync(spaIndex) && fs.statSync(spaIndex).isFile()) {
      return sendFile(spaIndex, true);
    }

    return c.text(
      "Client bundle not built. Run `npm run build` or start Vite dev server on port 4510.",
      404,
    );
  };
}
