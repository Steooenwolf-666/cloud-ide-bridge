import { parseFileResponse } from './file-operations.mjs';
import { REMOTE_PYTHON_CORE } from './remote-python.mjs';

export const MAX_TRANSFER_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_TRANSFER_FILES = 20;
export const TRANSFER_CHUNK_BYTES = 32 * 1024;

export function uploadReceiptMatchesManifest(result, expectedFiles) {
  if (result?.status !== 'succeeded' || result.direction !== 'upload' ||
      !Array.isArray(result.files) ||
      result.files.length !== expectedFiles.length) {
    return false;
  }
  const byPath = new Map();
  for (const file of result.files) {
    if (!file || typeof file.path !== 'string' ||
        typeof file.canonicalPath !== 'string' || file.canonicalPath.length === 0 ||
        !/^[0-9a-f]{64}$/.test(file.hash) ||
        !Number.isSafeInteger(file.size) || file.size < 0 ||
        file.verified !== true || byPath.has(file.path)) {
      return false;
    }
    byPath.set(file.path, file);
  }
  const matched = expectedFiles.every(expected => {
    const actual = byPath.get(expected.path);
    return actual?.hash === expected.hash && actual.size === expected.size;
  });
  const totalBytes = result.files.reduce((total, file) => total + file.size, 0);
  return matched && result.totalBytes === totalBytes;
}

const remoteScript = String.raw`
${REMOTE_PYTHON_CORE}
TransferFailure = RemoteFailure


def resolve_existing(root, value):
    path = requested_path(root, value)
    if not os.path.exists(path):
        raise TransferFailure("path_not_found", f"path does not exist: {value}")
    canonical = os.path.realpath(path)
    if not inside(root, canonical):
        raise TransferFailure("path_outside_root", f"path resolves outside the task root: {value}")
    return path, canonical


def fingerprint(info):
    return {
        "device": str(info.st_dev),
        "inode": str(info.st_ino),
        "size": str(info.st_size),
        "mtimeNs": str(info.st_mtime_ns),
    }


def decode_chunk(value):
    try:
        content = base64.b64decode(value, validate=True)
    except Exception:
        raise TransferFailure("invalid_content", "chunk must be valid base64")
    if len(content) > ${TRANSFER_CHUNK_BYTES}:
        raise TransferFailure("content_too_large", "chunk exceeds the transfer chunk limit")
    return content


def write_chunk(path, content, offset):
    flags = os.O_WRONLY | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0)
    flags |= os.O_EXCL if offset == 0 else os.O_APPEND
    descriptor = os.open(path, flags, 0o600)
    try:
        if offset != 0:
            current = os.fstat(descriptor).st_size
            if current != offset:
                raise TransferFailure(
                    "chunk_offset_mismatch",
                    f"staging offset {current} does not match expected offset {offset}",
                )
        with os.fdopen(descriptor, "wb", closefd=False) as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        return os.fstat(descriptor).st_size
    finally:
        os.close(descriptor)


try:
    request = json.loads(base64.b64decode(sys.argv[1], validate=True).decode("utf-8"))
    action = request["action"]
    root = os.path.realpath(request["root"])
    if not os.path.isdir(root):
        raise TransferFailure("invalid_root", "task root is not a directory")

    if action in ("upload-begin", "upload-chunk"):
        staging_path = requested_path(root, request["path"])
        if os.path.dirname(staging_path) != root:
            raise TransferFailure("invalid_path", "transfer staging files must be at the task root")
        offset = int(request["offset"])
        content = decode_chunk(request.get("contentBase64"))
        size = write_chunk(staging_path, content, offset)
        chunked_emit(request, {"ok": True, "data": {
            "path": request["path"],
            "offset": offset + len(content),
            "size": size,
        }})
        sys.exit(0)

    if action == "upload-commit":
        files = request["files"]
        prepared = []
        for item in files:
            staging_path = requested_path(root, item["stagingPath"])
            if os.path.dirname(staging_path) != root:
                raise TransferFailure("invalid_path", "transfer staging files must be at the task root")
            if not os.path.isfile(staging_path) or os.path.islink(staging_path):
                raise TransferFailure("transfer_incomplete", f"staged file is missing: {item['stagingPath']}")
            actual_hash = sha256(staging_path)
            actual_size = os.stat(staging_path).st_size
            if actual_hash != item["expectedHash"] or actual_size != int(item["size"]):
                raise TransferFailure(
                    "transfer_incomplete",
                    f"staged file is incomplete: {item['stagingPath']}",
                    {"path": item["path"], "expectedHash": item["expectedHash"],
                     "actualHash": actual_hash, "expectedSize": int(item["size"]),
                     "actualSize": actual_size},
                )
            destination = requested_path(root, item["path"])
            parent = os.path.realpath(os.path.dirname(destination))
            if not os.path.isdir(parent) or not inside(root, parent):
                raise TransferFailure("path_not_found", f"destination parent does not exist: {item['path']}")
            if os.path.lexists(destination):
                raise TransferFailure("file_exists", f"file already exists: {item['path']}")
            prepared.append((item, staging_path, destination))

        result = []
        linked = []
        try:
            for item, staging_path, destination in prepared:
                os.link(staging_path, destination)
                linked.append((destination, os.stat(destination).st_ino))
                verified = sha256(destination)
                if verified != item["expectedHash"]:
                    raise TransferFailure(
                        "file_verification_failed",
                        f"destination hash {verified} does not match {item['expectedHash']}",
                    )
                os.unlink(staging_path)
                result.append({
                    "path": item["path"],
                    "canonicalPath": os.path.realpath(destination),
                    "hash": verified,
                    "size": int(item["size"]),
                    "verified": True,
                })
        except Exception as error:
            rollback_errors = []
            for destination, inode in reversed(linked):
                try:
                    current = os.lstat(destination)
                    if current.st_ino != inode:
                        raise RuntimeError("destination changed before rollback")
                    os.unlink(destination)
                except FileNotFoundError:
                    pass
                except Exception as rollback_error:
                    rollback_errors.append(f"{destination}: {rollback_error}")
            if rollback_errors:
                raise TransferFailure(
                    "submission_unknown",
                    "upload commit failed and could not be rolled back cleanly",
                    {"cause": str(error), "rollbackErrors": rollback_errors},
                )
            raise
        chunked_emit(request, {"ok": True, "data": {"files": result}})
        sys.exit(0)

    if action == "inspect":
        result = []
        for value in request["files"]:
            path = requested_path(root, value)
            if not os.path.lexists(path):
                result.append({"path": value, "exists": False})
                continue
            canonical = os.path.realpath(path)
            if not inside(root, canonical):
                raise TransferFailure("path_outside_root", f"path resolves outside the task root: {value}")
            kind = "file" if os.path.isfile(canonical) else "directory" if os.path.isdir(canonical) else "other"
            if kind != "file":
                result.append({
                    "path": value,
                    "canonicalPath": canonical,
                    "exists": True,
                    "type": kind,
                })
                continue
            info = os.stat(canonical)
            result.append({
                "path": value,
                "canonicalPath": canonical,
                "exists": True,
                "type": kind,
                "size": info.st_size,
                "hash": sha256(canonical),
                "fingerprint": fingerprint(info),
            })
        chunked_emit(request, {"ok": True, "data": {"files": result}})
        sys.exit(0)

    if action == "read-chunk":
        path, canonical = resolve_existing(root, request["path"])
        with open(canonical, "rb") as stream:
            current = fingerprint(os.fstat(stream.fileno()))
            if current != request["fingerprint"]:
                raise TransferFailure(
                    "source_changed",
                    "source file changed during transfer",
                    {"path": request["path"], "expected": request["fingerprint"],
                     "actual": current},
                )
            offset = int(request["offset"])
            maximum = int(request["maxBytes"])
            stream.seek(offset)
            content = stream.read(maximum)
            after = fingerprint(os.fstat(stream.fileno()))
            if after != current:
                raise TransferFailure("source_changed", "source file changed during transfer")
        chunked_emit(request, {"ok": True, "data": {
            "path": request["path"],
            "canonicalPath": canonical,
            "offset": offset,
            "bytesRead": len(content),
            "nextOffset": offset + len(content),
            "eof": offset + len(content) >= int(current["size"]),
            "size": int(current["size"]),
            "fingerprint": current,
            "contentBase64": base64.b64encode(content).decode("ascii"),
        }})
        sys.exit(0)

    if action == "cleanup":
        prefix = request["prefix"]
        deleted = []
        for value in request["files"]:
            path = requested_path(root, value)
            if os.path.dirname(path) != root or not os.path.basename(path).startswith(prefix):
                raise TransferFailure("invalid_path", f"refusing to clean non-transfer path: {value}")
            if os.path.lexists(path):
                os.unlink(path)
                deleted.append(value)
        chunked_emit(request, {"ok": True, "data": {"deleted": deleted}})
        sys.exit(0)

    raise TransferFailure("invalid_action", f"unknown transfer action: {action}")
except TransferFailure as error:
    chunked_emit(request, {
        "ok": False,
        "error": {"code": error.code, "message": str(error), "details": error.details},
    })
    sys.exit(1)
except Exception as error:
    chunked_emit(request, {
        "ok": False,
        "error": {
            "code": "transfer_operation_failed",
            "message": str(error),
            "details": {},
        },
    })
    sys.exit(1)
`;

function quoteShell(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

export function buildTransferCommand({
  operationId,
  root,
  action,
  path,
  content,
  offset,
  maxBytes,
  files,
  fingerprint,
  prefix,
}) {
  const request = {
    operationId,
    root,
    action,
    path,
    ...(content === undefined ? {} : {
      contentBase64: Buffer.from(content).toString('base64'),
    }),
    ...(offset === undefined ? {} : { offset }),
    ...(maxBytes === undefined ? {} : { maxBytes }),
    ...(files === undefined ? {} : { files }),
    ...(fingerprint === undefined ? {} : { fingerprint }),
    ...(prefix === undefined ? {} : { prefix }),
  };
  const payload = Buffer.from(JSON.stringify(request), 'utf8').toString('base64');
  return `python3 -c ${quoteShell(remoteScript)} ${quoteShell(payload)}`;
}

export function parseTransferResponse(output, operationId) {
  return parseFileResponse(output, operationId);
}
