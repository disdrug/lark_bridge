import { realpathSync } from "node:fs";
import os from "node:os";

// macOS exposes the system temporary directory through /var, which resolves to
// /private/var. Normalize only the test process environment so fixtures built
// under os.tmpdir() match canonical product paths. Symlink checks inside tests
// remain unchanged.
const realTemporaryDirectory = realpathSync.native(os.tmpdir());
process.env.TMPDIR = realTemporaryDirectory;
process.env.TMP = realTemporaryDirectory;
process.env.TEMP = realTemporaryDirectory;
