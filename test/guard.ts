import { delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';

// A spec starts real Kit processes, which would otherwise reach the account's service manager and restart the Kit this machine runs.
process.env.PATH = `${fileURLToPath(new URL('./refused-tools', import.meta.url))}${delimiter}${process.env.PATH}`;
process.env.XDG_RUNTIME_DIR = '/nonexistent/kit-specs';
delete process.env.DBUS_SESSION_BUS_ADDRESS;
