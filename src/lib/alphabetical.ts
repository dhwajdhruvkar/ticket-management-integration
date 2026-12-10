/** A copy sorted for people to read (locale-aware). Not for hashing or anything that must be identical everywhere. */
export const alphabetical = (values: Iterable<string>): string[] => [...values].sort((a, b) => a.localeCompare(b));
