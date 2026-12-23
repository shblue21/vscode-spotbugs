package com.spotbugs.vscode.runner.internal;

import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.charset.Charset;
import java.nio.charset.IllegalCharsetNameException;
import java.nio.charset.UnsupportedCharsetException;
import java.nio.file.Files;
import java.nio.file.InvalidPathException;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.CancellationException;

import org.apache.bcel.classfile.ClassParser;
import org.apache.bcel.classfile.JavaClass;
import org.eclipse.core.resources.IFile;
import org.eclipse.core.resources.IResource;
import org.eclipse.core.runtime.CoreException;
import org.eclipse.core.runtime.IProgressMonitor;
import org.eclipse.core.runtime.OperationCanceledException;
import org.eclipse.jdt.core.ICompilationUnit;
import org.eclipse.jdt.core.IType;
import org.eclipse.jdt.core.JavaModelException;
import org.eclipse.jdt.core.compiler.IProblem;
import org.eclipse.jdt.core.dom.AST;
import org.eclipse.jdt.core.dom.ASTParser;
import org.eclipse.jdt.core.dom.AbstractTypeDeclaration;
import org.eclipse.jdt.core.dom.CompilationUnit;

/**
 * Resolves input paths (.java/.class/.jar/.zip/directories) into concrete analysis targets
 * (.class, .jar, and .zip files). Uses target-resolution root directories to map sources to outputs.
 */
public class SourceInputMaterializer {

    public List<String> resolveTargets(String[] inputs, List<File> targetResolutionRootDirs) throws IOException {
        return resolveTargets(inputs, targetResolutionRootDirs, null, null);
    }

    public List<String> resolveTargets(
            String[] inputs,
            List<File> targetResolutionRootDirs,
            List<String> sourcepaths,
            IProgressMonitor monitor
    ) throws IOException {
        return resolveTargets(inputs, targetResolutionRootDirs, sourcepaths, Collections.emptyMap(), monitor);
    }

    public List<String> resolveTargets(
            String[] inputs,
            List<File> targetResolutionRootDirs,
            List<String> sourcepaths,
            Map<String, String> sourceOutputs,
            IProgressMonitor monitor
    ) throws IOException {
        ResolvedTargets resolved = resolveTargetsWithSources(
                inputs, targetResolutionRootDirs, sourcepaths, sourceOutputs, List.of(), false, monitor);
        return new ArrayList<>(resolved.paths);
    }

    ResolvedTargets resolveTargetsWithSources(String[] inputs, List<File> targetResolutionRootDirs,
            List<String> sourcepaths, Map<String, String> sourceOutputs, List<String> nestedSourceRoots,
            boolean checkMissingOutputs, IProgressMonitor monitor) throws IOException {
        List<String> targets = new ArrayList<>();
        Set<String> seen = new HashSet<>();
        SourceMetadataCache metadata = new SourceMetadataCache(checkMissingOutputs);
        List<SourceRoot> sourceRoots = normalizeSourceRoots(sourcepaths, sourceOutputs);
        if (inputs == null) {
            return new ResolvedTargets(targets, metadata.verifiedSources);
        }
        for (String inputPath : inputs) {
            checkCanceled(monitor);
            if (inputPath == null || inputPath.trim().isEmpty()) {
                continue;
            }
            File inputFile = new File(inputPath);
            if (inputFile.isDirectory()) {
                // Additional project inputs have an output mapping and are omitted from the primary source roots.
                Path mappedOutput = sourceOutputs == null ? null : toNormalizedPath(sourceOutputs.get(inputPath));
                boolean additionalSourceRoot =
                        mappedOutput != null && sourcepaths != null && !sourcepaths.contains(inputPath);
                if (additionalSourceRoot) {
                    if (!isSelectedOutput(mappedOutput, targetResolutionRootDirs)) continue;

                    SourceRoot owner = new SourceRoot(inputFile.toPath().toAbsolutePath().normalize(), mappedOutput, 0);
                    Set<Path> boundaries = new HashSet<>();
                    for (String nested : nestedSourceRoots) {
                        Path boundary = toNormalizedPath(nested);
                        if (boundary != null) boundaries.add(boundary);
                    }
                    collectDeclaredSourceTree(inputFile, owner, boundaries, targets, seen, metadata, monitor);
                    continue;
                }
                // If a source directory is selected, map it to an output directory first.
                boolean handledAsSource = collectOutputClassesForSourceDirectory(
                        inputPath,
                        targetResolutionRootDirs,
                        sourceRoots,
                        sourceOutputs != null && !sourceOutputs.isEmpty(),
                        targets,
                        seen,
                        metadata,
                        monitor
                );
                if (!handledAsSource) {
                    collectTargetsRecursively(inputFile, targetResolutionRootDirs, sourceRoots, targets, seen, metadata, monitor);
                }
                continue;
            }
            if (isAnalysisTargetFile(inputPath)) {
                if (inputFile.exists() && inputFile.isFile()) addIfNew(inputFile.getAbsolutePath(), targets, seen);
                continue;
            }
            if (isJavaSourceFile(inputPath)) {
                addTargetsForJavaFile(inputPath, targetResolutionRootDirs, sourceRoots, targets, seen, metadata, monitor);
                continue;
            }
            // Unknown type: add existing file or scan directory
            if (inputFile.exists()) {
                if (inputFile.isFile()) addIfNew(inputFile.getAbsolutePath(), targets, seen);
                else if (inputFile.isDirectory()) collectTargetsRecursively(inputFile, targetResolutionRootDirs, sourceRoots, targets, seen, metadata, monitor);
            }
        }
        return new ResolvedTargets(targets, metadata.verifiedSources, metadata.missingSourceOutputs);
    }

    private static boolean isSelectedOutput(Path mappedOutput, List<File> outputRoots) {
        if (outputRoots == null) return false;
        return outputRoots.stream()
                .anyMatch(root -> root != null && mappedOutput.equals(root.toPath().toAbsolutePath().normalize()));
    }

    private void collectTargetsRecursively(
            File dir,
            List<File> targetResolutionRootDirs,
            List<SourceRoot> sourceRoots,
            List<String> out,
            Set<String> seen,
            SourceMetadataCache metadata,
            IProgressMonitor monitor
    ) throws IOException {
        File[] children = dir.listFiles();
        if (children == null) return;
        for (File c : children) {
            checkCanceled(monitor);
            if (c.isDirectory()) {
                collectTargetsRecursively(c, targetResolutionRootDirs, sourceRoots, out, seen, metadata, monitor);
                continue;
            }
            if (!c.isFile()) {
                continue;
            }
            String name = c.getName();
            if (isAnalysisTargetFile(name)) {
                addIfNew(c.getAbsolutePath(), out, seen);
                continue;
            }
            if (isJavaSourceFile(name)) {
                addTargetsForJavaFile(c.getAbsolutePath(), targetResolutionRootDirs, sourceRoots, out, seen, metadata, monitor);
                continue;
            }
        }
    }

    private boolean collectOutputClassesForSourceDirectory(
            String sourceDir,
            List<File> targetResolutionRootDirs,
            List<SourceRoot> sourceRoots,
            boolean sourceOutputsDeclared,
            List<String> out,
            Set<String> seen,
            SourceMetadataCache metadata,
            IProgressMonitor monitor
    ) throws IOException {
        String relativeDir = deriveRelativeDirectoryPathFromSource(sourceDir, sourceRoots, monitor);
        boolean aggregateSourceRoots = relativeDir == null
                && sourceRoots != null
                && !sourceRoots.isEmpty()
                && sourceOutputsDeclared
                && !isInsideOutputRoot(sourceDir, targetResolutionRootDirs);
        if (relativeDir == null && !aggregateSourceRoots) {
            return false;
        }

        File sourceDirFile = new File(sourceDir);
        if (!aggregateSourceRoots && !containsJavaSourceRecursively(sourceDirFile, monitor)) {
            return false;
        }

        if (targetResolutionRootDirs == null || targetResolutionRootDirs.isEmpty()) {
            return true;
        }

        if (aggregateSourceRoots) {
            for (SourceRoot sourceRoot : sourceRoots) {
                checkCanceled(monitor);
                File sourceRootDir = sourceRoot.path.toFile();
                if (sourceRootDir.isDirectory()) {
                    collectMappedClassesForSourceTree(
                            sourceRootDir,
                            targetResolutionRootDirs,
                            sourceRoots,
                            out,
                            seen,
                            metadata,
                            monitor
                    );
                }
            }
            return true;
        }

        Path selected = toNormalizedPath(sourceDir);
        SourceRoot owner = null;
        Set<Path> boundaries = new HashSet<>();
        for (SourceRoot root : sourceRoots) {
            if (owner == null && selected != null && selected.startsWith(root.path)) owner = root;
            if (selected != null && !root.path.equals(selected) && root.path.startsWith(selected)) {
                boundaries.add(root.path);
            }
        }
        if (relativeDir.isEmpty()) {
            if (!boundaries.isEmpty() && owner != null && owner.outputRoot != null) {
                collectDeclaredSourceTree(sourceDirFile, owner, boundaries, out, seen, metadata, monitor);
            } else {
                collectMappedClassesForSourceTree(sourceDirFile, targetResolutionRootDirs, sourceRoots,
                        out, seen, metadata, monitor);
            }
        } else {
            List<File> selectedOutputs = owner != null && owner.outputRoot != null
                    ? Collections.singletonList(owner.outputRoot.toFile()) : targetResolutionRootDirs;
            for (File outputRoot : selectedOutputs) {
                checkCanceled(monitor);
                if (outputRoot == null) continue;
                File outputDir = new File(outputRoot, normalizePath(relativeDir));
                if (outputDir.isDirectory()) {
                    collectClassesForSelectedSources(sourceDirFile, outputDir, outputRoot, boundaries,
                            out, seen, metadata, monitor);
                }
            }
        }
        for (SourceRoot root : sourceRoots) {
            checkCanceled(monitor);
            if (boundaries.contains(root.path) && root.outputRoot != null) {
                collectDeclaredSourceTree(root.path.toFile(), root, boundaries, out, seen, metadata, monitor);
            }
        }
        return true;
    }

    /** Each declared descendant owns its walk; deeper roots are handled independently. */
    private void collectDeclaredSourceTree(File directory, SourceRoot owner,
            Set<Path> boundaries, List<String> out, Set<String> seen,
            SourceMetadataCache metadata, IProgressMonitor monitor) throws IOException {
        checkCanceled(monitor);
        File[] children = directory.listFiles();
        if (children == null) return;
        for (File child : children) {
            checkCanceled(monitor);
            if (child.isDirectory()) {
                if (boundaries.contains(child.toPath().toAbsolutePath().normalize())) continue;
                collectDeclaredSourceTree(child, owner, boundaries, out, seen, metadata, monitor);
            } else if (child.isFile() && isJavaSourceFile(child.getName())) {
                String relative = normalizeRelativePath(owner.path.relativize(child.toPath()
                        .toAbsolutePath().normalize()).toString());
                String classRelative = toClassRelativePath(relative);
                if (classRelative == null) continue;

                boolean found = addClassFamily(child, owner.outputRoot.toFile(),
                        classRelative, out, seen, metadata, monitor);
                if (!found) {
                    metadata.checkMissingOutput(child, owner.outputRoot, monitor);
                }
            }
        }
    }

    private boolean isInsideOutputRoot(String sourceDir, List<File> outputRoots) {
        Path selected = toNormalizedPath(sourceDir);
        if (selected == null || outputRoots == null) {
            return false;
        }
        for (File outputRoot : outputRoots) {
            if (outputRoot == null) continue;
            Path root = toNormalizedPath(outputRoot.getAbsolutePath());
            if (root != null && selected.startsWith(root)) {
                return true;
            }
        }
        return false;
    }

    private void collectMappedClassesForSourceTree(
            File sourceDir,
            List<File> targetResolutionRootDirs,
            List<SourceRoot> sourceRoots,
            List<String> out,
            Set<String> seen,
            SourceMetadataCache metadata,
            IProgressMonitor monitor
    ) throws IOException {
        File[] children = sourceDir.listFiles();
        if (children == null) return;
        for (File c : children) {
            checkCanceled(monitor);
            if (c.isDirectory()) {
                collectMappedClassesForSourceTree(c, targetResolutionRootDirs, sourceRoots, out, seen, metadata, monitor);
            } else if (c.isFile() && isJavaSourceFile(c.getName())) {
                addTargetsForJavaFile(c.getAbsolutePath(), targetResolutionRootDirs, sourceRoots, out, seen, metadata, monitor);
            }
        }
    }

    private boolean containsJavaSourceRecursively(File dir, IProgressMonitor monitor) {
        File[] children = dir.listFiles();
        if (children == null) return false;
        for (File c : children) {
            checkCanceled(monitor);
            if (c.isDirectory()) {
                if (containsJavaSourceRecursively(c, monitor)) {
                    return true;
                }
                continue;
            }
            if (c.isFile() && isJavaSourceFile(c.getName())) {
                return true;
            }
        }
        return false;
    }

    private void collectClassesForSelectedSources(
            File sourceDir,
            File outputDir,
            File outputRoot,
            Set<Path> boundaries,
            List<String> out,
            Set<String> seen,
            SourceMetadataCache metadata,
            IProgressMonitor monitor
    ) {
        File[] children = outputDir.listFiles();
        if (children == null) return;
        for (File c : children) {
            checkCanceled(monitor);
            if (c.isDirectory()) {
                File childSource = new File(sourceDir, c.getName());
                if (!boundaries.isEmpty() && boundaries.contains(toNormalizedPath(childSource.getPath()))) continue;
                collectClassesForSelectedSources(
                        childSource,
                        c,
                        outputRoot,
                        boundaries,
                        out,
                        seen,
                        metadata,
                        monitor
                );
                continue;
            }
            if (c.isFile() && isClassFile(c.getName())) {
                if (hasSelectedSource(c, sourceDir, outputRoot, metadata, monitor)) {
                    addIfNew(c.getAbsolutePath(), out, seen);
                }
            }
        }
    }

    private boolean hasSelectedSource(File classFile, File sourceDir, File outputRoot,
            SourceMetadataCache metadata, IProgressMonitor monitor) {
        ClassMetadata info = metadata.read(classFile, monitor);
        if (info == null || !isJavaSourceFile(info.sourceFile)) return true;
        File source = new File(sourceDir, info.sourceFile);
        return source.isFile() && matchesDeclaredType(source, classFile, outputRoot, info, metadata, monitor);
    }

    private void addTargetsForJavaFile(
            String javaPath,
            List<File> targetResolutionRootDirs,
            List<SourceRoot> sourceRoots,
            List<String> out,
            Set<String> seen,
            SourceMetadataCache metadata,
            IProgressMonitor monitor
    ) throws IOException {
        if (targetResolutionRootDirs == null || targetResolutionRootDirs.isEmpty()) return;
        SourceMatch match = deriveRelativePathFromSource(javaPath, sourceRoots, monitor);
        if (match == null) return;
        String classRel = toClassRelativePath(match.relativePath);
        if (classRel == null) return;
        List<File> outputRoots = match.outputRoot == null
                ? targetResolutionRootDirs
                : Collections.singletonList(match.outputRoot.toFile());
        File source = new File(javaPath);
        for (File dir : outputRoots) {
            checkCanceled(monitor);
            if (dir != null && addClassFamily(source, dir, classRel, out, seen, metadata, monitor)) {
                return;
            }
        }
        if (match.outputRoot != null) metadata.checkMissingOutput(source, match.outputRoot, monitor);
    }

    private boolean addClassFamily(
            File source,
            File outputRoot,
            String classRel,
            List<String> out,
            Set<String> seen,
            SourceMetadataCache metadata,
            IProgressMonitor monitor
    ) {
        File anchor = new File(outputRoot, classRel);
        File packageDir = anchor.getParentFile();
        String anchorName = anchor.getName();
        String baseName = anchorName.substring(0, anchorName.length() - ".class".length());
        boolean found = anchor.isFile();
        if (found) addIfNew(anchor.getAbsolutePath(), out, seen);

        File[] siblings = packageDir != null ? packageDir.listFiles() : null;
        if (siblings == null) {
            return found;
        }

        List<File> nestedClasses = new ArrayList<>();
        String nestedPrefix = baseName + "$";
        for (File sibling : siblings) {
            checkCanceled(monitor);
            if (!sibling.isFile()) {
                continue;
            }
            String siblingName = sibling.getName();
            if (isClassFile(siblingName) && (
                    (anchor.isFile() && siblingName.startsWith(nestedPrefix))
                    || belongsToSource(sibling, source, outputRoot, metadata, monitor))) {
                nestedClasses.add(sibling);
            }
        }
        nestedClasses.sort((a, b) -> a.getName().compareTo(b.getName()));
        for (File nestedClass : nestedClasses) {
            checkCanceled(monitor);
            addIfNew(nestedClass.getAbsolutePath(), out, seen);
            found = true;
        }
        return found;
    }

    private boolean belongsToSource(File classFile, File source, File outputRoot,
            SourceMetadataCache metadata, IProgressMonitor monitor) {
        ClassMetadata info = metadata.read(classFile, monitor);
        return info != null && source.getName().equals(info.sourceFile)
                && matchesDeclaredType(source, classFile, outputRoot, info, metadata, monitor);
    }

    // A shared output may contain classes from two different files named e.g. Definitions.java.
    // Keep the old selection when the enclosing chain or the source model is unavailable.
    private boolean matchesDeclaredType(File source, File classFile, File outputRoot, ClassMetadata info,
            SourceMetadataCache metadata, IProgressMonitor monitor) {
        ClassMetadata owner = findTopLevelClass(classFile, info, metadata, monitor);
        if (owner == null) return true;
        String type = owner.className;
        if (owner.sourceFile.equals(unqualifiedClassName(type) + ".java")) return true;

        // A fallback may allow analysis without proving which file owns the class.
        Optional<Set<String>> declared = metadata.declaredTypes(source.toPath(), outputRoot.toPath(), monitor);
        if (declared.isEmpty()) return true;
        if (!declared.get().contains(type)) return false;
        metadata.recordVerifiedSource(info.className, source.toPath());
        return true;
    }

    private static String unqualifiedClassName(String className) {
        return className.substring(className.lastIndexOf('.') + 1);
    }

    private ClassMetadata findTopLevelClass(File classFile, ClassMetadata info,
            SourceMetadataCache metadata, IProgressMonitor monitor) {
        if (info.enclosingClass == null) return info;
        Path packageDir = classFile.toPath().toAbsolutePath().normalize().getParent();
        Set<String> visited = new HashSet<>();
        while (info.enclosingClass != null) {
            if (!visited.add(info.className)) return null;
            String parent = info.enclosingClass;
            String simpleName = unqualifiedClassName(parent);
            if (SourcePathPolicy.sourceFileName(simpleName) == null) return null;
            File parentFile = packageDir.resolve(simpleName + ".class").toFile();
            ClassMetadata enclosing = metadata.read(parentFile, monitor);
            if (enclosing == null
                    || !parent.equals(enclosing.className)
                    || !info.sourceFile.equals(enclosing.sourceFile)) {
                return null;
            }
            info = enclosing;
        }
        return info;
    }

    JavaClass readClass(File classFile) throws IOException {
        return new ClassParser(classFile.getAbsolutePath()).parse();
    }

    // External compilers may produce valid classes without a JDT build state.
    private Optional<Set<String>> declaredTopLevelTypes(Path source, Path outputDir, IProgressMonitor monitor) {
        try {
            ICompilationUnit unit = findCompilationUnit(source, outputDir, monitor);
            if (unit == null) return Optional.empty();
            if (unit.hasUnsavedChanges()) return savedTopLevelTypeNames(unit, monitor);

            // JDT can return no types when syntax errors prevent structure recovery.
            Set<String> names = topLevelTypeNames(unit, monitor);
            if (names.isEmpty() && !unit.isStructureKnown()) return Optional.empty();
            return Optional.of(names);
        } catch (CancellationException cancelled) {
            throw cancelled;
        } catch (OperationCanceledException cancelled) {
            throw new CancellationException(cancelled.getMessage());
        } catch (CoreException | IOException | IllegalStateException
                | IllegalCharsetNameException | UnsupportedCharsetException unavailable) {
            return Optional.empty();
        }
    }

    private static Set<String> topLevelTypeNames(ICompilationUnit unit, IProgressMonitor monitor)
            throws JavaModelException {
        Set<String> names = new HashSet<>();
        for (IType type : unit.getTypes()) {
            checkCanceled(monitor);
            names.add(type.getFullyQualifiedName('$'));
        }
        return names;
    }

    private static Optional<Set<String>> savedTopLevelTypeNames(ICompilationUnit unit, IProgressMonitor monitor)
            throws CoreException, IOException {
        IResource resource = unit.getResource();
        if (!(resource instanceof IFile)) return Optional.empty();
        checkCanceled(monitor);
        String savedSource = readSavedSource((IFile) resource);
        checkCanceled(monitor);

        // Parse the saved text, since the primary JDT buffer contains the editor's changes.
        ASTParser parser = ASTParser.newParser(AST.getJLSLatest());
        parser.setProject(unit.getJavaProject());
        parser.setResolveBindings(false);
        parser.setIgnoreMethodBodies(true);
        parser.setSource(savedSource.toCharArray());
        // Each parser starts its own task. Share cancellation, not the analysis progress.
        IProgressMonitor parseMonitor = IProgressMonitor.nullSafe(monitor).slice(0);
        CompilationUnit ast;
        try {
            ast = (CompilationUnit) parser.createAST(parseMonitor);
        } finally {
            parseMonitor.done();
        }
        checkCanceled(monitor);

        // A recovered AST may omit valid types. Only trust a complete declaration list.
        for (IProblem problem : ast.getProblems()) {
            if (problem.isError()) return Optional.empty();
        }
        Set<String> names = new HashSet<>();
        for (Object node : ast.types()) {
            checkCanceled(monitor);
            if (!(node instanceof AbstractTypeDeclaration)) return Optional.empty();
            String name = ((AbstractTypeDeclaration) node).getName().getIdentifier();
            names.add(unit.getType(name).getFullyQualifiedName('$'));
        }
        return Optional.of(names);
    }

    private static String readSavedSource(IFile file) throws CoreException, IOException {
        try (InputStream input = file.getContents()) {
            String source = Charset.forName(file.getCharset()).newDecoder()
                    .decode(ByteBuffer.wrap(input.readAllBytes())).toString();
            return source.startsWith("\uFEFF") ? source.substring(1) : source;
        }
    }

    ICompilationUnit findCompilationUnit(Path source, Path output, IProgressMonitor monitor)
            throws JavaModelException, IOException {
        return CompilationUnitInputMaterializer.findUniqueUnit(source, output, false, monitor);
    }

    /** Cache facts for this input, never a selection decision shared between source roots. */
    private final class SourceMetadataCache {
        private final Map<Path, Optional<ClassMetadata>> classes = new HashMap<>();
        private final Map<List<Path>, Optional<Set<String>>> declarations = new HashMap<>();
        private final Map<String, Optional<Path>> verifiedSources = new HashMap<>();
        private final boolean checkMissingOutputs;
        private boolean missingSourceOutputs;

        SourceMetadataCache(boolean checkMissingOutputs) {
            this.checkMissingOutputs = checkMissingOutputs;
        }

        // A class without SourceFile metadata may exist even though no family matched.
        void checkMissingOutput(File source, Path output, IProgressMonitor monitor) {
            if (!checkMissingOutputs || missingSourceOutputs) return;
            Set<String> types = declaredTypes(source.toPath(), output, monitor).orElse(Set.of());
            for (String name : types) {
                checkCanceled(monitor);
                Path classFile = output.resolve(name.replace('.', '/') + ".class");
                if (Files.notExists(classFile)) {
                    missingSourceOutputs = true;
                    return;
                }
            }
        }

        void recordVerifiedSource(String className, Path file) {
            verifiedSources.merge(className, Optional.of(file.toAbsolutePath().normalize()),
                    ResolvedTargets::mergeVerifiedSource);
        }

        Optional<Set<String>> declaredTypes(Path source, Path output, IProgressMonitor monitor) {
            checkCanceled(monitor);
            Path path = source.toAbsolutePath().normalize();
            Path root = output.toAbsolutePath().normalize();
            Optional<Set<String>> names = declarations.computeIfAbsent(List.of(path, root),
                    key -> declaredTopLevelTypes(path, root, monitor));
            checkCanceled(monitor);
            return names;
        }

        ClassMetadata read(File file, IProgressMonitor monitor) {
            checkCanceled(monitor);
            Path key = file.toPath().toAbsolutePath().normalize();
            Optional<ClassMetadata> info = classes.get(key);
            if (info == null) {
                try {
                    info = Optional.of(new ClassMetadata(readClass(file)));
                } catch (CancellationException cancelled) {
                    throw cancelled;
                } catch (IOException | RuntimeException unreadable) {
                    info = Optional.empty();
                }
                checkCanceled(monitor);
                classes.put(key, info);
            }
            return info.orElse(null);
        }
    }

    private SourceMatch deriveRelativePathFromSource(
            String sourcePath,
            List<SourceRoot> sourceRoots,
            IProgressMonitor monitor
    ) {
        Path source = toNormalizedPath(sourcePath);
        if (source != null && sourceRoots != null) {
            for (SourceRoot root : sourceRoots) {
                checkCanceled(monitor);
                if (!source.startsWith(root.path)) {
                    continue;
                }
                Path relative = root.path.relativize(source);
                String rel = normalizeRelativePath(relative.toString());
                return rel.isEmpty() ? null : new SourceMatch(rel, root.outputRoot);
            }
        }

        String markerCandidate = deriveRelativePathFromSource(sourcePath);
        return markerCandidate == null ? null
                : new SourceMatch(normalizeRelativePath(markerCandidate), null);
    }

    private String deriveRelativeDirectoryPathFromSource(
            String sourceDir,
            List<SourceRoot> sourceRoots,
            IProgressMonitor monitor
    ) {
        Path source = toNormalizedPath(sourceDir);
        if (source != null && sourceRoots != null) {
            for (SourceRoot root : sourceRoots) {
                checkCanceled(monitor);
                if (source.startsWith(root.path)) {
                    return normalizeRelativePath(root.path.relativize(source).toString());
                }
            }
        }
        return deriveRelativeDirectoryPathFromSource(sourceDir);
    }

    private String deriveRelativePathFromSource(String sourcePath) {
        String norm = sourcePath.replace('\\', '/');
        String[] markers = new String[]{"/src/main/java/", "/src/test/java/", "/src/java/", "/src/"};
        for (String m : markers) {
            int idx = norm.indexOf(m);
            if (idx >= 0) return norm.substring(idx + m.length());
        }
        int j = norm.lastIndexOf("/java/");
        if (j >= 0 && j + 6 < norm.length()) return norm.substring(j + 6);
        return null;
    }

    private String deriveRelativeDirectoryPathFromSource(String sourceDir) {
        String norm = normalizeSourceDirectoryPath(sourceDir);
        String[] markers = new String[]{"/src/main/java", "/src/test/java", "/src/java", "/src"};
        for (String marker : markers) {
            String markerWithChild = marker + "/";
            int markerWithChildIndex = norm.indexOf(markerWithChild);
            if (markerWithChildIndex >= 0) {
                return norm.substring(markerWithChildIndex + markerWithChild.length());
            }
            if (norm.endsWith(marker)) {
                return "";
            }
        }
        int javaRootIndex = norm.lastIndexOf("/java/");
        if (javaRootIndex >= 0 && javaRootIndex + 6 < norm.length()) {
            return norm.substring(javaRootIndex + 6);
        }
        return norm.endsWith("/java") ? "" : null;
    }

    private String normalizeSourceDirectoryPath(String sourceDir) {
        String norm = sourceDir.replace('\\', '/');
        while (norm.endsWith("/.")) {
            norm = norm.substring(0, norm.length() - 2);
        }
        while (norm.endsWith("/") && norm.length() > 1) {
            norm = norm.substring(0, norm.length() - 1);
        }
        return norm;
    }

    private String normalizePath(String value) {
        if (value == null || value.isEmpty()) {
            return "";
        }
        String withFsSep = value.replace('/', File.separatorChar).replace('\\', File.separatorChar);
        // Avoid absolute path interpretation in File(child) on Windows when value starts with a separator.
        while (withFsSep.startsWith(String.valueOf(File.separatorChar))) {
            withFsSep = withFsSep.substring(1);
        }
        return withFsSep;
    }

    private String normalizeRelativePath(String value) {
        String normalized = normalizePath(value);
        if (normalized.isEmpty()) {
            return "";
        }
        try {
            String relative = Paths.get(normalized).normalize().toString();
            if (".".equals(relative)) {
                return "";
            }
            return relative.replace(File.separatorChar, '/');
        } catch (InvalidPathException ex) {
            return normalized.replace(File.separatorChar, '/');
        }
    }

    private String toClassRelativePath(String sourceRelativePath) {
        String rel = normalizePath(sourceRelativePath);
        if (!rel.toLowerCase(Locale.ROOT).endsWith(".java")) {
            return null;
        }
        return rel.substring(0, rel.length() - ".java".length()) + ".class";
    }

    private Path toNormalizedPath(String value) {
        if (value == null || value.trim().isEmpty()) {
            return null;
        }
        try {
            return Paths.get(value.trim()).toAbsolutePath().normalize();
        } catch (InvalidPathException ex) {
            return null;
        }
    }

    private List<SourceRoot> normalizeSourceRoots(
            List<String> sourcepaths,
            Map<String, String> sourceOutputs
    ) {
        List<SourceRoot> roots = new ArrayList<>();
        Set<String> seen = new HashSet<>();
        if (sourcepaths == null) {
            return roots;
        }
        int index = 0;
        for (String sourcepath : sourcepaths) {
            Path root = toNormalizedPath(sourcepath);
            if (root == null) {
                index++;
                continue;
            }
            String key = root.toString();
            if (seen.add(key)) {
                String output = sourceOutputs != null ? sourceOutputs.get(sourcepath) : null;
                roots.add(new SourceRoot(root, toNormalizedPath(output), index));
            }
            index++;
        }
        roots.sort((a, b) -> {
            int lengthCompare = Integer.compare(b.path.toString().length(), a.path.toString().length());
            return lengthCompare != 0 ? lengthCompare : Integer.compare(a.index, b.index);
        });
        return roots;
    }

    private boolean isAnalysisTargetFile(String name) {
        if (name == null) {
            return false;
        }
        String lower = name.toLowerCase(Locale.ROOT);
        return lower.endsWith(".class") || lower.endsWith(".jar") || lower.endsWith(".zip");
    }

    private boolean isClassFile(String name) {
        return name != null && name.toLowerCase(Locale.ROOT).endsWith(".class");
    }

    private boolean isJavaSourceFile(String name) {
        return name != null && name.toLowerCase(Locale.ROOT).endsWith(".java");
    }

    private void addIfNew(String path, List<String> out, Set<String> seen) {
        if (seen.add(path)) out.add(path);
    }

    private static void checkCanceled(IProgressMonitor monitor) {
        if (monitor != null && monitor.isCanceled()) {
            throw new CancellationException("Command cancelled");
        }
    }

    private static final class SourceRoot {
        private final Path path;
        private final Path outputRoot;
        private final int index;

        private SourceRoot(Path path, Path outputRoot, int index) {
            this.path = path;
            this.outputRoot = outputRoot;
            this.index = index;
        }
    }

    private static final class SourceMatch {
        private final String relativePath;
        private final Path outputRoot;

        private SourceMatch(String relativePath, Path outputRoot) {
            this.relativePath = relativePath;
            this.outputRoot = outputRoot;
        }
    }
}
