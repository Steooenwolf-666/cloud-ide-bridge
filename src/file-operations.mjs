import { createHash } from 'node:crypto';
import { REMOTE_PYTHON_CORE } from './remote-python.mjs';

export { REMOTE_PYTHON_CORE };

export const MAX_FILE_BYTES = 32 * 1024;
export const MAX_FILE_ENTRIES = 100;
export const MAX_FILE_ENTRY_PAGE = 150;

const KNOWN_PRE_MUTATION_FILE_ERRORS = new Set([
  'content_too_large',
  'file_exists',
  'invalid_action',
  'invalid_content',
  'invalid_path',
  'invalid_root',
  'not_a_directory',
  'not_a_file',
  'path_not_found',
  'path_outside_root',
  'protected_path',
  'stale_file',
]);

export function isKnownPreMutationFileError(code) {
  return KNOWN_PRE_MUTATION_FILE_ERRORS.has(code);
}

const remoteScript = String.raw`
import stat
import tempfile

${REMOTE_PYTHON_CORE}
FileFailure = RemoteFailure


def resolve_existing(root, path):
    if not os.path.exists(path):
        raise FileFailure("path_not_found", f"path does not exist: {path}")
    canonical = os.path.realpath(path)
    if not inside(root, canonical):
        raise FileFailure(
            "path_outside_root",
            f"path resolves outside the task root: {path}",
            {"path": path, "canonicalPath": canonical},
        )
    return canonical


def resolve_missing(root, path):
    parent_path = os.path.dirname(path)
    if not os.path.isdir(parent_path):
        raise FileFailure("path_not_found", f"parent directory does not exist: {parent_path}")
    parent = os.path.realpath(parent_path)
    if not inside(root, parent):
        raise FileFailure(
            "path_outside_root",
            f"path parent resolves outside the task root: {path}",
            {"path": path, "canonicalParent": parent},
        )
    canonical = os.path.join(parent, os.path.basename(path))
    if not inside(root, canonical):
        raise FileFailure("path_outside_root", f"path resolves outside the task root: {path}")
    return canonical


def metadata(path, canonical):
    return {
        "path": path,
        "canonicalPath": canonical,
        "symlink": os.path.islink(path),
    }


def ensure_not_root(root, path):
    if path == root:
        raise FileFailure("protected_path", "the task root itself cannot be modified or deleted")


def atomic_replace(canonical, content, mode):
    descriptor, temporary = tempfile.mkstemp(prefix=".cide-write-", dir=os.path.dirname(canonical))
    try:
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(temporary, mode)
        os.replace(temporary, canonical)
        directory = os.open(os.path.dirname(canonical), os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def atomic_create(path, content):
    old_umask = os.umask(0)
    os.umask(old_umask)
    descriptor, temporary = tempfile.mkstemp(prefix=".cide-create-", dir=os.path.dirname(path))
    try:
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(temporary, 0o666 & ~old_umask)
        try:
            os.link(temporary, path)
        except FileExistsError:
            raise FileFailure("file_exists", f"file already exists: {path}")
        directory = os.open(os.path.dirname(path), os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def verify_hash(path, expected):
    actual = sha256(path)
    if actual != expected:
        raise FileFailure(
            "file_verification_failed",
            f"written file hash {actual} does not match {expected}",
            {"expectedHash": expected, "actualHash": actual},
        )
    return actual


def decode_content(value):
    try:
        decoded = base64.b64decode(value, validate=True)
    except Exception:
        raise FileFailure("invalid_content", "content must be valid base64")
    if len(decoded) > ${MAX_FILE_BYTES}:
        raise FileFailure(
            "content_too_large",
            f"content exceeds the ${MAX_FILE_BYTES}-byte structured edit limit",
        )
    return decoded


try:
    request = json.loads(base64.b64decode(sys.argv[1], validate=True).decode("utf-8"))
    action = request["action"]
    root = os.path.realpath(request["root"])
    if not os.path.isdir(root):
        raise FileFailure("invalid_root", "task root is not a directory")
    requested = request["path"]
    path = requested_path(root, requested)

    if action == "list":
        canonical = resolve_existing(root, path)
        if not os.path.isdir(canonical):
            raise FileFailure("not_a_directory", f"path is not a directory: {path}")
        maximum = min(
            max(int(request.get("maxEntries", ${MAX_FILE_ENTRIES})), 1),
            ${MAX_FILE_ENTRY_PAGE},
        )
        entries = sorted(os.scandir(canonical), key=lambda entry: entry.name)
        offset = min(max(int(request.get("offset", 0)), 0), len(entries))
        result = []
        page = entries[offset:offset + maximum]
        for entry in page:
            item_path = os.path.join(requested, entry.name)
            item = {
                "name": entry.name,
                "path": item_path,
                "type": (
                    "symlink" if entry.is_symlink()
                    else "directory" if entry.is_dir(follow_symlinks=False)
                    else "file" if entry.is_file(follow_symlinks=False)
                    else "other"
                ),
                "size": entry.stat(follow_symlinks=False).st_size,
            }
            if entry.is_symlink():
                try:
                    if os.path.exists(item_path):
                        target = os.path.realpath(item_path)
                        item["targetWithinRoot"] = inside(root, target)
                        item["canonicalTarget"] = target if inside(root, target) else None
                    else:
                        item["targetWithinRoot"] = False
                        item["canonicalTarget"] = None
                except OSError:
                    item["targetWithinRoot"] = False
                    item["canonicalTarget"] = None
            result.append(item)
        data = {
            **metadata(requested, canonical),
            "entries": result,
            "offset": offset,
            "nextOffset": offset + len(page),
            "truncated": len(entries) > offset + len(page),
        }
        chunked_emit(request, {"ok": True, "data": data})
        sys.exit(0)

    if action == "create":
        ensure_not_root(root, path)
        if os.path.lexists(path):
            raise FileFailure("file_exists", f"file already exists: {path}")
        canonical = resolve_missing(root, path)
        content = decode_content(request.get("contentBase64"))
        expected = request["expectedHash"]
        atomic_create(path, content)
        verified = verify_hash(path, expected)
        chunked_emit(request, {"ok": True, "data": {
            **metadata(requested, canonical),
            "hash": verified,
            "size": len(content),
            "verified": True,
        }})
        sys.exit(0)

    if not os.path.lexists(path):
        if action == "stat":
            chunked_emit(request, {"ok": True, "data": {
                **metadata(requested, resolve_missing(root, path)),
                "exists": False,
            }})
            sys.exit(0)
        raise FileFailure("path_not_found", f"path does not exist: {path}")

    canonical = resolve_existing(root, path)
    if action == "read":
        if not os.path.isfile(canonical):
            raise FileFailure("not_a_file", f"path is not a file: {path}")
        offset = max(int(request.get("offset", 0)), 0)
        maximum = min(max(int(request.get("maxBytes", ${MAX_FILE_BYTES})), 1), ${MAX_FILE_BYTES})
        with open(canonical, "rb") as stream:
            stream.seek(offset)
            content = stream.read(maximum)
            size = os.fstat(stream.fileno()).st_size
        chunked_emit(request, {"ok": True, "data": {
            **metadata(requested, canonical),
            "exists": True,
            "size": size,
            "offset": offset,
            "bytesRead": len(content),
            "nextOffset": offset + len(content),
            "eof": offset + len(content) >= size,
            "hash": sha256(canonical),
            "contentBase64": base64.b64encode(content).decode("ascii"),
        }})
        sys.exit(0)

    if action == "stat":
        kind = "directory" if os.path.isdir(canonical) else "file" if os.path.isfile(canonical) else "other"
        chunked_emit(request, {"ok": True, "data": {
            **metadata(requested, canonical),
            "exists": True,
            "type": kind,
            "size": os.stat(canonical).st_size,
            "hash": sha256(canonical) if kind == "file" else None,
        }})
        sys.exit(0)

    if not os.path.isfile(canonical):
        raise FileFailure("not_a_file", f"path is not a file: {path}")
    previous = sha256(canonical)
    expected = request.get("expectedHash")
    if previous != expected:
        raise FileFailure(
            "stale_file",
            "file content changed before the operation",
            {"expectedHash": expected, "actualHash": previous},
        )

    if action == "update":
        ensure_not_root(root, path)
        content = decode_content(request.get("contentBase64"))
        mode = stat.S_IMODE(os.stat(canonical).st_mode)
        atomic_replace(canonical, content, mode)
        verified = verify_hash(canonical, request["newHash"])
        chunked_emit(request, {"ok": True, "data": {
            **metadata(requested, canonical),
            "previousHash": previous,
            "hash": verified,
            "size": len(content),
            "verified": True,
        }})
        sys.exit(0)

    if action == "delete":
        ensure_not_root(root, path)
        os.unlink(path)
        directory = os.open(os.path.dirname(path), os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
        chunked_emit(request, {"ok": True, "data": {
            **metadata(requested, canonical),
            "previousHash": previous,
            "deleted": True,
            "verified": not os.path.lexists(path),
        }})
        sys.exit(0)

    raise FileFailure("invalid_action", f"unknown file action: {action}")
except FileFailure as error:
    chunked_emit(request, {
        "ok": False,
        "error": {"code": error.code, "message": str(error), "details": error.details},
    })
    sys.exit(1)
except Exception as error:
    chunked_emit(request, {
        "ok": False,
        "error": {
            "code": "file_operation_failed",
            "message": str(error),
            "details": {},
        },
    })
    sys.exit(1)
`;

function quoteShell(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

export function sha256Content(content) {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

export function buildFileCommand({
  operationId,
  root,
  action,
  path,
  content,
  expectedHash,
  offset,
  maxBytes,
  maxEntries,
}) {
  const request = {
    operationId,
    root,
    action,
    path,
    ...(content === undefined ? {} : {
      contentBase64: Buffer.from(content, 'utf8').toString('base64'),
      expectedHash: sha256Content(content),
      newHash: sha256Content(content),
    }),
    ...(expectedHash === undefined ? {} : { expectedHash }),
    ...(offset === undefined ? {} : { offset }),
    ...(maxBytes === undefined ? {} : { maxBytes }),
    ...(maxEntries === undefined ? {} : { maxEntries }),
  };
  const payload = Buffer.from(JSON.stringify(request), 'utf8').toString('base64');
  return `python3 -c ${quoteShell(remoteScript)} ${quoteShell(payload)}`;
}

export function parseFileResponse(output, operationId) {
  const wrappedMarker = marker => marker
    .split('')
    .map(character => character.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('\\n*');
  const text = String(output ?? '');
  const start = `__CIDE_FILE_START_${operationId}__`;
  const chunk = `__CIDE_FILE_CHUNK_${operationId}__`;
  const end = `__CIDE_FILE_END_${operationId}__`;
  let joined = text;
  for (const marker of [start, chunk, end]) {
    joined = joined.replace(new RegExp(wrappedMarker(marker), 'g'), marker);
  }
  const startIndex = joined.lastIndexOf(start);
  const endIndex = joined.lastIndexOf(end);
  if (endIndex === -1 || (startIndex !== -1 && endIndex < startIndex)) return null;
  const digest = joined.slice(endIndex + end.length)
    .match(/^\s+([0-9a-f](?:\s*[0-9a-f]){63})(?=\s|$)/)?.[1]?.replace(/\s/g, '');
  if (!digest) return null;
  const section = joined.slice(
    startIndex === -1 ? 0 : startIndex + start.length,
    endIndex,
  );
  const chunks = section.split(chunk).slice(1).map(part =>
    part.replace(/[\s\u00a0]+/g, ''));
  if (chunks.length === 0 || chunks.some(part => !part ||
      /[^A-Za-z0-9+/=]/.test(part))) return null;
  const payload = chunks.join('');
  if (sha256Content(payload) !== digest) return null;
  try {
    return JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
  } catch {
    return null;
  }
}
