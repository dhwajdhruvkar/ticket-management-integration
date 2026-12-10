/** Stable 32-bit string hash for picking an avatar colour. Storing into an Int32Array wraps exactly as 32-bit math does. */
export function avatarHash(name: string): number {
  const hash = new Int32Array(1);
  for (let i = 0; i < name.length; i++) hash[0] = hash[0] * 31 + name.charCodeAt(i);
  return hash[0];
}
