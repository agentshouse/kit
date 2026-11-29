const TRUST = 'sha256:20dc9b780bc1cebb45777433a3bb7e37b3002cd8b7ecd1618e11241aeaaf0e15';

export function codexTrust(hooks: string, at: number, hash = TRUST): string[] {
  return [`[hooks.state."${hooks}:pre_tool_use:${at}:0"]`, `trusted_hash = "${hash}"`];
}
