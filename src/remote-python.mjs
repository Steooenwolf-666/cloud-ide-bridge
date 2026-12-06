export const REMOTE_PYTHON_CORE = String.raw`
import base64
import hashlib
import json
import os
import sys


class RemoteFailure(Exception):
    def __init__(self, code, message, details=None):
        super().__init__(message)
        self.code = code
        self.details = details or {}


def chunked_emit(request, payload):
    operation_id = request["operationId"]
    encoded = base64.b64encode(
        json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    ).decode("ascii")
    print(f"__CIDE_FILE_START_{operation_id}__")
    chunk_size = 2048
    for start in range(0, len(encoded), chunk_size):
        print(f"__CIDE_FILE_CHUNK_{operation_id}__ {encoded[start:start + chunk_size]}")
    digest = hashlib.sha256(encoded.encode("ascii")).hexdigest()
    print(f"__CIDE_FILE_END_{operation_id}__ {digest}")


def inside(root, path):
    try:
        return os.path.commonpath([root, path]) == root
    except ValueError:
        return False


def sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as stream:
        while True:
            block = stream.read(1024 * 1024)
            if not block:
                break
            digest.update(block)
    return digest.hexdigest()


def requested_path(root, value):
    if not isinstance(value, str) or not value or "\0" in value:
        raise RemoteFailure("invalid_path", "path must be a non-empty string without NUL")
    if ".." in value.split("/"):
        raise RemoteFailure("invalid_path", "path must not contain parent traversal segments")
    path = value if os.path.isabs(value) else os.path.join(root, value)
    path = os.path.normpath(path)
    if not inside(root, path):
        raise RemoteFailure("path_outside_root", f"path is outside the task root: {value}")
    return path
`;
