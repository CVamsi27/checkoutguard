import fs from "node:fs";
import path from "node:path";

export type ArtifactKind = "png" | "zip";

export class ArtifactValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArtifactValidationError";
  }
}

export interface ArtifactStorage {
  putArtifact(filename: string, bytes: Uint8Array | Buffer): Promise<void>;
  getArtifact(filename: string): Promise<Buffer | null>;
  hasArtifact(filename: string): Promise<boolean>;
  deleteArtifact(filename: string): Promise<boolean>;
  getContentType(filename: string): string;
}

export const ARTIFACT_FILENAME_RE = /^[a-zA-Z0-9._-]+\.(png|zip)$/;

const ARTIFACT_CONTENT_TYPES: Record<ArtifactKind, string> = {
  png: "image/png",
  zip: "application/zip",
};

export function getArtifactContentType(filename: string): string {
  if (!ARTIFACT_FILENAME_RE.test(filename) || filename.includes("..")) {
    throw new ArtifactValidationError("Invalid artifact filename");
  }
  const kind: ArtifactKind = filename.endsWith(".zip") ? "zip" : "png";
  return ARTIFACT_CONTENT_TYPES[kind];
}

export function createLocalArtifactStorage(artifactsDir: string): ArtifactStorage {
  const root = path.resolve(artifactsDir);
  fs.mkdirSync(root, { recursive: true });

  const resolveSafePath = (filename: string): string => {
    if (!ARTIFACT_FILENAME_RE.test(filename) || filename.includes("..")) {
      throw new ArtifactValidationError("Invalid artifact filename");
    }
    const resolved = path.resolve(root, filename);
    if (!resolved.startsWith(root + path.sep)) {
      throw new ArtifactValidationError("Invalid artifact path");
    }
    return resolved;
  };

  return {
    async putArtifact(filename: string, bytes: Uint8Array | Buffer): Promise<void> {
      const target = resolveSafePath(filename);
      await fs.promises.mkdir(root, { recursive: true });
      await fs.promises.writeFile(target, bytes);
    },

    async getArtifact(filename: string): Promise<Buffer | null> {
      const target = resolveSafePath(filename);
      try {
        return await fs.promises.readFile(target);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          return null;
        }
        throw err;
      }
    },

    async hasArtifact(filename: string): Promise<boolean> {
      const target = resolveSafePath(filename);
      try {
        await fs.promises.access(target, fs.constants.F_OK);
        return true;
      } catch {
        return false;
      }
    },

    async deleteArtifact(filename: string): Promise<boolean> {
      const target = resolveSafePath(filename);
      try {
        await fs.promises.unlink(target);
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          return false;
        }
        throw err;
      }
    },

    getContentType(filename: string): string {
      return getArtifactContentType(filename);
    },
  };
}
