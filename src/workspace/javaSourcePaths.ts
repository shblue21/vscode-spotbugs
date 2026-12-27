export const OUTPUT_PROJECT_ROOT_SUFFIXES: readonly string[] = [
  '/build/classes/java/main',
  '/build/classes/kotlin/main',
  '/build/classes/java/test',
  '/build/classes/kotlin/test',
  '/target/test-classes',
  '/target/classes',
  '/bin/main',
  '/bin/test',
  '/out/production',
  '/build/classes',
  '/classes',
  '/bin',
  '/out',
];

export const SOURCE_DIRECTORY_MARKERS: readonly string[] = [
  '/src/main/java',
  '/src/test/java',
  '/src/java',
  '/src',
];

export type JavaSourceSet = 'main' | 'test' | 'unknown';

export function inferProjectRootFromOutputPath(outputPath: string): string | undefined {
  const normalized = normalizeForSourceSet(outputPath);
  for (const suffix of OUTPUT_PROJECT_ROOT_SUFFIXES) {
    if (normalized.endsWith(suffix)) {
      const root = normalized.slice(0, normalized.length - suffix.length);
      if (root) {
        return root;
      }
    }
  }
  return undefined;
}

export function classifyJavaSourcePath(sourcePath: string): JavaSourceSet {
  const normalized = normalizeForSourceSet(sourcePath);
  if (
    normalized.includes('/src/test/java/') ||
    normalized.endsWith('/src/test/java') ||
    normalized.includes('/src/test/') ||
    normalized.endsWith('/src/test')
  ) {
    return 'test';
  }
  if (
    normalized.includes('/src/main/java/') ||
    normalized.endsWith('/src/main/java') ||
    normalized.includes('/src/main/') ||
    normalized.endsWith('/src/main')
  ) {
    return 'main';
  }
  return 'unknown';
}

export function classifyJavaOutputPath(outputPath: string): JavaSourceSet {
  const normalized = normalizeForSourceSet(outputPath);
  if (
    normalized.endsWith('/target/test-classes') ||
    normalized.includes('/target/test-classes/') ||
    normalized.endsWith('/build/classes/java/test') ||
    normalized.includes('/build/classes/java/test/') ||
    normalized.endsWith('/build/classes/kotlin/test') ||
    normalized.includes('/build/classes/kotlin/test/') ||
    normalized.endsWith('/bin/test') ||
    normalized.includes('/bin/test/')
  ) {
    return 'test';
  }
  if (
    normalized.endsWith('/target/classes') ||
    normalized.includes('/target/classes/') ||
    normalized.endsWith('/build/classes/java/main') ||
    normalized.includes('/build/classes/java/main/') ||
    normalized.endsWith('/build/classes/kotlin/main') ||
    normalized.includes('/build/classes/kotlin/main/') ||
    normalized.endsWith('/bin/main') ||
    normalized.includes('/bin/main/') ||
    normalized.endsWith('/out/production') ||
    normalized.includes('/out/production/')
  ) {
    return 'main';
  }
  return 'unknown';
}

export function normalizeForSourceSet(value: string): string {
  let normalized = value.replace(/\\/g, '/').replace(/\/+$/, '');
  while (normalized.endsWith('/.')) {
    normalized = normalized.slice(0, -2).replace(/\/+$/, '');
  }
  return normalized;
}

export function matchJavaSourceDirectory(
  sourceDir: string,
): { root: string; relative: string } | undefined {
  const normalized = normalizeForSourceSet(sourceDir);
  const match = (root: string) => ({ root, relative: normalized.slice(root.length + 1) });
  for (const marker of SOURCE_DIRECTORY_MARKERS) {
    const markerWithChild = `${marker}/`;
    const markerIndex = normalized.indexOf(markerWithChild);
    if (markerIndex >= 0) {
      return match(normalized.slice(0, markerIndex + marker.length));
    }
    const exactMarkerIndex = normalized.indexOf(marker);
    if (exactMarkerIndex >= 0 && exactMarkerIndex + marker.length === normalized.length) {
      return match(normalized);
    }
  }

  const javaRootIndex = normalized.lastIndexOf('/java/');
  if (javaRootIndex >= 0 && javaRootIndex + '/java/'.length < normalized.length) {
    return match(normalized.slice(0, javaRootIndex + '/java'.length));
  }
  if (normalized.endsWith('/java')) {
    return match(normalized);
  }
  return undefined;
}
