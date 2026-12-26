/**
 * Replaces the text of a file so that the file is never half written.
 *
 * The new text goes to a new file in the same folder. When all of it is on
 * the disk, that file takes the place of the old one in one step. A full
 * disk, a crash or a lost connection in the middle leaves the old file as it
 * was. Writing into the file itself would empty it first.
 */
import * as nodeFs from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";

/** The file system calls used here. Tests replace one of them to make a step fail. */
export type FileOps = Pick<
  typeof nodeFs,
  | "accessSync"
  | "closeSync"
  | "fchmodSync"
  | "fchownSync"
  | "fstatSync"
  | "fsyncSync"
  | "openSync"
  | "readFileSync"
  | "realpathSync"
  | "renameSync"
  | "rmSync"
  | "statSync"
  | "writeFileSync"
>;

const PERMISSION_BITS = 0o7777;

/** Why a file whose text changed after it was read is left alone. */
export const CHANGED_MEANWHILE =
  "The file was changed by something else while it was worked on. It was left as it is now. Run the command again.";

const codeOf = (error: unknown): string =>
  typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : "";

/**
 * Writes `text` to the file at `path`, as UTF-8. Throws when it cannot, and
 * the file is then as it was before the call.
 *
 * - A link stays a link: the file it points at is replaced.
 * - The new file gets the permissions, the owner and the group of the old
 *   one. When the owner cannot be kept, nothing is replaced: a server that
 *   may read the old file might not be allowed to read the new one.
 * - A file that may not be written is refused, although replacing it needs
 *   only the right to write to its folder.
 * - `read` is the text the new one was made from. When the file no longer
 *   holds it, somebody changed the file in the meantime, and nothing is
 *   replaced: the new text would undo that change without a word. The look
 *   is the last step before the file is replaced. A change in the instant
 *   between the two is still lost; only a lock that every program honours
 *   could prevent that.
 */
export function replaceFile(
  path: string,
  text: string,
  ops: FileOps = nodeFs,
  read?: string,
): void {
  const target = ops.realpathSync(path);
  const old = ops.statSync(target);
  ops.accessSync(target, nodeFs.constants.W_OK);

  // The name starts with a dot and ends in .tmp, so a folder search that
  // runs at the same moment passes over it.
  const copy = join(
    dirname(target),
    `.httpd-config-tools-${randomBytes(6).toString("hex")}.tmp`,
  );
  let fd: number;
  try {
    fd = ops.openSync(copy, "wx", old.mode & PERMISSION_BITS);
  } catch (error) {
    if (codeOf(error) === "EACCES" || codeOf(error) === "EPERM") {
      throw new Error(
        "The folder of the file may not be written to. The new text is put in a new file there first, so that the file is never half written.",
        { cause: error },
      );
    }
    throw error;
  }

  let open = true;
  try {
    ops.writeFileSync(fd, text);
    // The permissions given to open() are cut down by the umask.
    ops.fchmodSync(fd, old.mode & PERMISSION_BITS);
    const made = ops.fstatSync(fd);
    if (made.uid !== old.uid || made.gid !== old.gid) {
      try {
        ops.fchownSync(fd, old.uid, old.gid);
      } catch (error) {
        throw new Error(
          "The file belongs to another user or group, and replacing it would change that. Run the command as the owner of the file.",
          { cause: error },
        );
      }
    }
    ops.fsyncSync(fd);
    ops.closeSync(fd);
    open = false;
    if (
      read !== undefined &&
      !Buffer.from(read, "utf8").equals(ops.readFileSync(target))
    ) {
      throw new Error(CHANGED_MEANWHILE);
    }
    ops.renameSync(copy, target);
  } catch (error) {
    // Tidy up, and report the first error whatever the tidying runs into.
    try {
      if (open) ops.closeSync(fd);
    } catch {}
    try {
      ops.rmSync(copy, { force: true });
    } catch {}
    throw error;
  }
}
