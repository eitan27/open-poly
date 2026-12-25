// A thin client for the few Google Drive v3 calls sync needs. The base URL is
// the only thing that differs between Google (https://www.googleapis.com) and
// the local mock (/api/mock-drive — server/drive/mockDrive.ts), which mirrors
// Google's paths below it.
//
// Files are found by `appProperties` (app-private key/values), never by folder
// or name: the user can move or rename them in Drive and they're still ours.
// With the drive.file scope the app only ever sees files it created anyway.

export const DOC_SUFFIX = ".openpoly.json";
const KIND = "openpolyKind";
const DOC_ID = "openpolyDocId";
/** A document folder's Open Poly id (storage/folders.ts), on the Drive folder
 *  mirroring it — so every device agrees which folder is which, whatever it's
 *  called or wherever it's moved. */
const FOLDER_ID = "openpolyFolderId";
/** On a document: when Open Poly last moved it between folders (ms). Drive
 *  merges appProperties on PATCH, so setting it leaves the others alone. */
const MOVED_AT = "openpolyMovedAt";
const FOLDER_MIME = "application/vnd.google-apps.folder";
const FOLDER_NAME = "Open Poly";
/** Share-link bundles (src/share/bundle.ts) are tagged `share`, never `doc`,
 *  so sync never lists one as a document; they live in their own folder,
 *  outside the synced "Open Poly" tree. server/share/share.ts checks the tag. */
export const SHARE_SUFFIX = ".openpoly-share.json";
const SHARE_FOLDER_NAME = "Open Poly shared links";
/** On a bundle: its link id, written by the server once the link exists. */
const SHARE_ID = "openpolyShareId";
/** On a bundle: `<sharedAt>:<built parts>:<hash>` of what it holds, written
 *  once its link works (recordShared). The time ties it to that content: Drive
 *  keeps it when an app from before it was recorded replaces the bundle. */
const SHARE_HASH = "openpolyShareHash";
const FIELDS = "id,name,version,modifiedTime,appProperties,size,thumbnailLink,parents";
// Google's simple multipart upload tops out at 5 MB; STEP imports can push a
// document past that, so larger bodies go through a resumable session.
const MULTIPART_MAX = 4 * 1024 * 1024;

/** A document file in Drive, as listed. `name` is the display name (suffix
 *  stripped); `docId` is the Open Poly id it was uploaded under. */
export interface RemoteDoc {
  fileId: string;
  name: string;
  version: string;
  modifiedTime: string;
  docId?: string;
  /** Drive's short-lived link to the preview image we supplied (see
   *  `thumbnail` on createDoc/updateDoc). Shown in an <img>, which needs no
   *  CORS; absent until Drive has processed one. */
  thumbnailUrl?: string;
  /** The Drive folder it's in (its first parent). */
  parentId?: string;
  /** When Open Poly last filed it in a folder (ms; our own appProperty, so
   *  absent for a move made in Drive itself). */
  movedAt?: number;
  /** Not from Drive: the engine's annotation on a Drive-only document — the
   *  local folder its Drive folder mirrors, so a list can show where it is. */
  folderId?: string;
}

/** What a share bundle was made from (share/bundle.ts). */
export interface SharedContent {
  /** Hash of its documents (shareHash). */
  hash: string;
  /** How many of its parts came with their built meshes. */
  built: number;
}

/** A share-link bundle file in Drive. */
export interface RemoteShare {
  fileId: string;
  /** The shared document's Open Poly id. */
  docId?: string;
  /** The link id, once the server has made the link. */
  shareId?: string;
  /** The shared document's name when it was shared (from the file's name),
   *  so a link outlives its document in the list. */
  name: string;
  /** When the bundle's content was written (Drive's modifiedTime, which we set). */
  sharedAt: number;
  /** What the bundle holds, to tell whether that has changed since. Absent
   *  when it isn't known: written by an older app, or its link wasn't made. */
  content?: SharedContent;
}

/** A document folder in Drive (inside the "Open Poly" folder, or another
 *  of these). */
export interface RemoteFolder {
  fileId: string;
  name: string;
  version: string;
  modifiedTime: string;
  /** The Open Poly folder id it mirrors. */
  folderId?: string;
  /** The Drive folder it's in. */
  parentId?: string;
}

/** A document's preview for Drive: a JPEG, as Drive's contentHints want it. */
export interface DocThumbnail {
  /** URL-safe base64 (RFC 4648 §5), no data: prefix. */
  image: string;
  mimeType: "image/jpeg";
}

export class DriveError extends Error {
  /** HTTP status, or 0 for "never reached Drive" (offline, DNS, CORS). */
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface DriveApiOptions {
  apiBase: string;
  /** An access token; `force` = the last one was rejected, mint a new one. */
  getToken: (force?: boolean) => Promise<string>;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  maxRetries?: number;
}

export type DriveApi = ReturnType<typeof createDriveApi>;

interface RawFile {
  id: string;
  name: string;
  version: string;
  modifiedTime: string;
  appProperties?: Record<string, string>;
  thumbnailLink?: string;
  parents?: string[];
  mimeType?: string;
}

export function displayName(fileName: string): string {
  if (fileName.endsWith(DOC_SUFFIX)) return fileName.slice(0, -DOC_SUFFIX.length);
  if (fileName.endsWith(".json")) return fileName.slice(0, -5);
  return fileName;
}

function toRemote(f: RawFile): RemoteDoc {
  return {
    fileId: f.id,
    name: displayName(f.name),
    version: String(f.version),
    modifiedTime: f.modifiedTime,
    docId: f.appProperties?.[DOC_ID],
    ...(f.thumbnailLink ? { thumbnailUrl: f.thumbnailLink } : {}),
    ...(f.parents?.[0] ? { parentId: f.parents[0] } : {}),
    ...(Number(f.appProperties?.[MOVED_AT]) ? { movedAt: Number(f.appProperties![MOVED_AT]) } : {}),
  };
}

function sharedContentOf(f: RawFile): SharedContent | undefined {
  const [at, built, hash] = (f.appProperties?.[SHARE_HASH] ?? "").split(":");
  if (!hash || Number(at) !== Date.parse(f.modifiedTime)) return undefined;
  return { hash, built: Number(built) };
}

function toRemoteShare(f: RawFile): RemoteShare {
  const content = sharedContentOf(f);
  return {
    fileId: f.id,
    ...(f.appProperties?.[DOC_ID] ? { docId: f.appProperties[DOC_ID] } : {}),
    ...(f.appProperties?.[SHARE_ID] ? { shareId: f.appProperties[SHARE_ID] } : {}),
    name: f.name.endsWith(SHARE_SUFFIX) ? f.name.slice(0, -SHARE_SUFFIX.length) : f.name,
    sharedAt: Date.parse(f.modifiedTime) || 0,
    ...(content ? { content } : {}),
  };
}

function toRemoteFolder(f: RawFile): RemoteFolder {
  return {
    fileId: f.id,
    name: f.name,
    version: String(f.version),
    modifiedTime: f.modifiedTime,
    ...(f.appProperties?.[FOLDER_ID] ? { folderId: f.appProperties[FOLDER_ID] } : {}),
    ...(f.parents?.[0] ? { parentId: f.parents[0] } : {}),
  };
}

/** Drive files are JSON, which Drive can't preview itself, so it shows the
 *  image an app hints instead — in Drive's own UI, and back to us as
 *  `thumbnailLink`. */
const edited = (at?: number) => (at ? { modifiedTime: new Date(at).toISOString() } : {});

const hints = (thumbnail?: DocThumbnail) => (thumbnail ? { contentHints: { thumbnail } } : {});

export function createDriveApi(opts: DriveApiOptions) {
  const doFetch = opts.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const maxRetries = opts.maxRetries ?? 5;
  const base = opts.apiBase.replace(/\/$/, "");
  let folderId: string | null = null;
  let shareFolderId: string | null = null;

  /** One Drive call: bearer auth, one re-mint on 401, exponential backoff on
   *  rate limits and server errors (Google's documented retry policy). */
  async function request(url: string, init: RequestInit = {}): Promise<Response> {
    let forceToken = false;
    for (let attempt = 0; ; attempt++) {
      const token = await opts.getToken(forceToken);
      const headers = new Headers(init.headers);
      headers.set("authorization", `Bearer ${token}`);
      let res: Response;
      try {
        res = await doFetch(url, { ...init, headers });
      } catch (e) {
        throw new DriveError(0, `Couldn't reach Google Drive (${(e as Error).message})`);
      }
      if (res.ok) return res;
      if (res.status === 401 && !forceToken) {
        forceToken = true;
        continue;
      }
      const body = await res.text().catch(() => "");
      const retryable =
        res.status === 429 ||
        res.status >= 500 ||
        (res.status === 403 && /rateLimitExceeded|userRateLimitExceeded/.test(body));
      if (retryable && attempt < maxRetries) {
        await sleep(Math.min(32_000, 500 * 2 ** attempt) + Math.random() * 250);
        continue;
      }
      let message = `Google Drive error ${res.status}`;
      try {
        message = (JSON.parse(body) as { error?: { message?: string } }).error?.message ?? message;
      } catch {
        /* not JSON */
      }
      throw new DriveError(res.status, message);
    }
  }

  async function list(q: string): Promise<RawFile[]> {
    const out: RawFile[] = [];
    let pageToken: string | undefined;
    do {
      const params = new URLSearchParams({ q, fields: `nextPageToken,files(${FIELDS})`, pageSize: "1000" });
      if (pageToken) params.set("pageToken", pageToken);
      const res = await request(`${base}/drive/v3/files?${params}`);
      const page = (await res.json()) as { files: RawFile[]; nextPageToken?: string };
      out.push(...page.files);
      pageToken = page.nextPageToken;
    } while (pageToken);
    return out;
  }

  /** The visible "Open Poly" folder new documents are created in — found by
   *  its appProperty (so a rename in Drive doesn't orphan it), else created. */
  async function ensureFolder(): Promise<string> {
    if (folderId) return folderId;
    const found = await list(`appProperties has { key='${KIND}' and value='folder' } and trashed = false`);
    if (found.length) return (folderId = found[0].id);
    const res = await request(`${base}/drive/v3/files?fields=${FIELDS}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: FOLDER_NAME,
        mimeType: "application/vnd.google-apps.folder",
        appProperties: { [KIND]: "folder" },
      }),
    });
    return (folderId = ((await res.json()) as RawFile).id);
  }

  /** `upload`, but a preview Drive rejects never costs the document: on a 400
   *  with a thumbnail attached, the same upload goes again without it. */
  async function uploadWithHints(
    fileId: string | null,
    meta: Record<string, unknown>,
    content: string,
    thumbnail?: DocThumbnail,
  ): Promise<RemoteDoc> {
    if (!thumbnail) return upload(fileId, meta, content);
    try {
      return await upload(fileId, { ...meta, ...hints(thumbnail) }, content);
    } catch (e) {
      if (e instanceof DriveError && e.status === 400) return upload(fileId, meta, content);
      throw e;
    }
  }

  /** Create (no fileId) or replace (fileId) a document's content + metadata. */
  async function upload(fileId: string | null, meta: Record<string, unknown>, content: string): Promise<RemoteDoc> {
    const path = fileId ? `/upload/drive/v3/files/${fileId}` : "/upload/drive/v3/files";
    const method = fileId ? "PATCH" : "POST";
    if (new TextEncoder().encode(content).length <= MULTIPART_MAX) {
      const boundary = `openpoly-${Math.random().toString(36).slice(2)}`;
      const body =
        `--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n` +
        `--${boundary}\r\ncontent-type: application/json\r\n\r\n${content}\r\n--${boundary}--`;
      const res = await request(`${base}${path}?uploadType=multipart&fields=${FIELDS}`, {
        method,
        headers: { "content-type": `multipart/related; boundary=${boundary}` },
        body,
      });
      return toRemote((await res.json()) as RawFile);
    }
    const start = await request(`${base}${path}?uploadType=resumable&fields=${FIELDS}`, {
      method,
      headers: { "content-type": "application/json; charset=UTF-8", "x-upload-content-type": "application/json" },
      body: JSON.stringify(meta),
    });
    const session = start.headers.get("location");
    if (!session) throw new DriveError(500, "Drive didn't return an upload session");
    // The mock answers with an origin-relative URL; resolve it against an
    // absolute base (tests) and leave it relative in the page.
    const sessionUrl = session.startsWith("/") && /^https?:/.test(base) ? new URL(session, base).toString() : session;
    const res = await request(sessionUrl, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: content,
    });
    return toRemote((await res.json()) as RawFile);
  }

  /** "Open Poly shared links", at the top of the user's Drive. */
  async function ensureShareFolder(): Promise<string> {
    if (shareFolderId) return shareFolderId;
    const found = await list(`appProperties has { key='${KIND}' and value='sharedir' } and trashed = false`);
    if (found.length) return (shareFolderId = found[0].id);
    const res = await request(`${base}/drive/v3/files?fields=id`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: SHARE_FOLDER_NAME, mimeType: FOLDER_MIME, appProperties: { [KIND]: "sharedir" } }),
    });
    return (shareFolderId = ((await res.json()) as { id: string }).id);
  }

  return {
    ensureFolder,

    /** Every share-link bundle in the user's Drive (not trashed). */
    async listShares(): Promise<RemoteShare[]> {
      return (await list(`appProperties has { key='${KIND}' and value='share' } and trashed = false`)).map(
        toRemoteShare,
      );
    },

    /** Write a bundle: a new file (no `fileId`) or new content for one. Its
     *  modifiedTime is set to `sharedAt`, so a listing tells every device how
     *  old the shared version is. */
    async putShare(
      fileId: string | null,
      p: { name: string; docId: string; content: string; sharedAt: number },
    ): Promise<RemoteShare> {
      const meta = {
        name: `${p.name}${SHARE_SUFFIX}`,
        appProperties: { [KIND]: "share", [DOC_ID]: p.docId },
        ...edited(p.sharedAt),
      };
      const created = await upload(
        fileId,
        fileId ? meta : { ...meta, mimeType: "application/json", parents: [await ensureShareFolder()] },
        p.content,
      );
      return { fileId: created.fileId, docId: p.docId, name: p.name, sharedAt: p.sharedAt };
    },

    /** Note on a bundle what it holds, once its link works. */
    async recordShared(fileId: string, sharedAt: number, content: SharedContent): Promise<void> {
      await request(`${base}/drive/v3/files/${fileId}?fields=id`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          appProperties: { [SHARE_HASH]: `${sharedAt}:${content.built}:${content.hash}` },
          ...edited(sharedAt),
        }),
      });
    },

    /** Every Open Poly document file in the user's Drive (not trashed). */
    async listDocs(): Promise<RemoteDoc[]> {
      return (await list(`appProperties has { key='${KIND}' and value='doc' } and trashed = false`)).map(toRemote);
    },

    /** One file's current metadata, or null if it's gone or trashed. */
    async getDoc(fileId: string): Promise<RemoteDoc | null> {
      try {
        const res = await request(`${base}/drive/v3/files/${fileId}?fields=${FIELDS},trashed`);
        const f = (await res.json()) as RawFile & { trashed?: boolean };
        return f.trashed ? null : toRemote(f);
      } catch (e) {
        if (e instanceof DriveError && e.status === 404) return null;
        throw e;
      }
    },

    async download(fileId: string): Promise<string> {
      const res = await request(`${base}/drive/v3/files/${fileId}?alt=media`);
      return res.text();
    },

    /** `editedAt` (ms) becomes Drive's modifiedTime, which otherwise records
     *  the UPLOAD — and a connect uploads in bulk, so "most recently edited"
     *  would follow upload order instead of edits. */
    async createDoc(p: {
      name: string;
      docId: string;
      content: string;
      thumbnail?: DocThumbnail;
      editedAt?: number;
      /** The Drive folder to create it in; default the "Open Poly" folder. */
      parentId?: string;
    }): Promise<RemoteDoc> {
      const parent = p.parentId ?? (await ensureFolder());
      return uploadWithHints(
        null,
        {
          name: `${p.name}${DOC_SUFFIX}`,
          mimeType: "application/json",
          parents: [parent],
          appProperties: { [KIND]: "doc", [DOC_ID]: p.docId },
          ...edited(p.editedAt),
        },
        p.content,
        p.thumbnail,
      );
    },

    /** Replace just the preview, leaving the content alone. */
    async setThumbnail(fileId: string, thumbnail: DocThumbnail, editedAt?: number): Promise<RemoteDoc> {
      const res = await request(`${base}/drive/v3/files/${fileId}?fields=${FIELDS}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        // Keep modifiedTime on the content's edit: a new preview isn't an edit.
        body: JSON.stringify({ ...hints(thumbnail), ...edited(editedAt) }),
      });
      return toRemote((await res.json()) as RawFile);
    },

    async updateDoc(
      fileId: string,
      p: { name: string; docId: string; content: string; thumbnail?: DocThumbnail; editedAt?: number },
    ): Promise<RemoteDoc> {
      return uploadWithHints(
        fileId,
        { name: `${p.name}${DOC_SUFFIX}`, appProperties: { [KIND]: "doc", [DOC_ID]: p.docId }, ...edited(p.editedAt) },
        p.content,
        p.thumbnail,
      );
    },

    /** Every Open Poly document folder in the user's Drive (not trashed). */
    async listFolders(): Promise<RemoteFolder[]> {
      return (await list(`appProperties has { key='${KIND}' and value='dir' } and trashed = false`)).map(
        toRemoteFolder,
      );
    },

    /** What's directly inside a Drive folder (not trashed): documents and
     *  document folders alike. */
    async listChildren(fileId: string): Promise<{ fileId: string; isFolder: boolean }[]> {
      const files = await list(`'${fileId}' in parents and trashed = false`);
      return files.map((f) => ({ fileId: f.id, isFolder: f.appProperties?.[KIND] === "dir" }));
    },

    /** Mirror a local folder: a Drive folder tagged with its Open Poly id. */
    async createFolder(p: { name: string; folderId: string; parentId?: string }): Promise<RemoteFolder> {
      const parent = p.parentId ?? (await ensureFolder());
      const res = await request(`${base}/drive/v3/files?fields=${FIELDS}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: p.name,
          mimeType: FOLDER_MIME,
          parents: [parent],
          appProperties: { [KIND]: "dir", [FOLDER_ID]: p.folderId },
        }),
      });
      return toRemoteFolder((await res.json()) as RawFile);
    },

    /** Rename a file and/or move it from one Drive folder to another (a
     *  document or a folder). Resolves the file's new metadata — its version
     *  moves on, which the caller records as its own change. */
    async patchMeta(
      fileId: string,
      p: { name?: string; from?: string; to?: string; editedAt?: number; movedAt?: number },
    ): Promise<{ version: string }> {
      const params = new URLSearchParams({ fields: FIELDS });
      if (p.to && p.to !== p.from) {
        params.set("addParents", p.to);
        if (p.from) params.set("removeParents", p.from);
      }
      const res = await request(`${base}/drive/v3/files/${fileId}?${params}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        // Keep a document's modifiedTime on its content's edit: filing isn't one.
        body: JSON.stringify({
          ...(p.name !== undefined ? { name: p.name } : {}),
          ...(p.movedAt ? { appProperties: { [MOVED_AT]: String(p.movedAt) } } : {}),
          ...edited(p.editedAt),
        }),
      });
      return { version: String(((await res.json()) as RawFile).version) };
    },

    /** Move to Drive's trash (recoverable there for 30 days), never delete.
     *  Also how a stopped share's bundle is put away. */
    async trash(fileId: string): Promise<void> {
      await request(`${base}/drive/v3/files/${fileId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ trashed: true }),
      });
    },
  };
}
