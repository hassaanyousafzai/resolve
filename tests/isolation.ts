export function isolated(url: string) {
  const target = new URL(url);
  if (
    target.hostname !== "127.0.0.1" ||
    target.pathname !== "/resolve_test" ||
    target.search ||
    !["postgres:", "postgresql:"].includes(target.protocol)
  )
    throw Error("Local resolve_test required");
  for (const key of ["DATABASE_URL", "MIGRATION_DATABASE_URL"]) {
    const other = new URL(process.env[key]!);
    if (other.pathname === target.pathname) throw Error("Shared database");
  }
  return url;
}
