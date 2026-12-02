// The three owner accounts are named like "dex (admin)". Their names show in red.
export function isOwnerName(name) {
  return /\(admin\)\s*$/i.test(String(name || ""));
}
