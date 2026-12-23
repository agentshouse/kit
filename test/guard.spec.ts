import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it("gives a spec's processes no real service manager, user bus or sudo", () => {
  const found = execFileSync('/bin/sh', ['-c', 'for tool in systemctl launchctl loginctl sudo; do command -v "$tool"; done; printf "%s\\n" "$XDG_RUNTIME_DIR" "${DBUS_SESSION_BUS_ADDRESS-none}"'], { encoding: 'utf8' });
  const refused = fileURLToPath(new URL('./refused-tools', import.meta.url));

  expect(found.trimEnd().split('\n')).toEqual([`${refused}/systemctl`, `${refused}/launchctl`, `${refused}/loginctl`, `${refused}/sudo`, '/nonexistent/kit-specs', 'none']);
});
